import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "@claudexor/artifact-store";
import { EventLog } from "@claudexor/event-log";
import { makeOutcomeFacts, type WorkspaceEnvelope } from "@claudexor/schema";
import { orderedAppender } from "@claudexor/util";
import {
  WorkspaceManager,
  envelopeBaseOf,
  readEnvelopeCustody,
  releaseEnvelopeCustody,
} from "@claudexor/workspace";
import { afterAll, describe, expect, it, vi } from "vitest";
import { forRun } from "./continuation-custody.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0);

function initRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-release-started-")));
  dirs.push(dir);
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "config", "user.email", "t@t"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "t"]);
  writeFileSync(join(dir, "a.txt"), "a\n");
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "commit", "-qm", "init"]);
  return dir;
}

/** A real run directory and journal, as the daemon-owned engine writes them. */
function realRun(name: string) {
  const repo = initRepo();
  const store = new ArtifactStore(repo);
  const paths = store.createRun(name);
  // The daemon's journal queues its appends; the queue is what the wait observes.
  const log = new EventLog(paths.eventsPath, name, "task-1", undefined, undefined, undefined, {
    queued: true,
  });
  const wsm = new WorkspaceManager(repo);
  return { repo, paths, log, wsm };
}

/** What is durable in the journal file (what a replaying client reads), not the writer's memory. */
const landed = (paths: {
  eventsPath: string;
}): { type: string; payload: Record<string, unknown> }[] =>
  existsSync(paths.eventsPath)
    ? readFileSync(paths.eventsPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const releaseLines = (paths: { eventsPath: string }) =>
  landed(paths).filter(
    (event) =>
      event.type === "harness.event" &&
      event.payload["source"] === "claudexor" &&
      event.payload["phase"] === "workspace.release_started",
  );

describe("workspace.release_started", () => {
  it("is on the journal while the release is still running, before the run has any terminal", async () => {
    const { repo, paths, log, wsm } = realRun("run-release-live");
    const kept = forRun({}, false, "run-release-live", paths, log);
    const env = await kept.envelope(wsm, {
      taskId: "task-1",
      attemptId: "a01",
      baseRef: "HEAD",
      inPlace: true,
    });
    // Interception, not a replacement: the line still goes through the real log,
    // and the state is captured as facts inside the spy — asserts run after settle,
    // never inside the writer (its catch would swallow them).
    const realEmitAside = log.emitAside.bind(log);
    const atTheLine: Record<string, unknown> = {};
    vi.spyOn(log, "emitAside").mockImplementation((type, payload, landing) => {
      if (
        type === "harness.event" &&
        (payload as Record<string, unknown>)["phase"] === "workspace.release_started"
      )
        Object.assign(atTheLine, {
          baseExists: existsSync(envelopeBaseOf(env)), // cleanup started, not finished
          terminalCommitted: log.terminalCommitted(),
          landedTerminals: landed(paths).filter(
            (e) => e.type === "run.completed" || e.type === "run.failed",
          ).length,
        });
      return realEmitAside(type, payload, landing);
    });
    await kept.settle(wsm, env, []);
    await orderedAppender.settledUnder(paths.root);
    expect(Object.keys(atTheLine)).toHaveLength(3); // the release announced, through the real path
    expect(atTheLine["baseExists"]).toBe(true);
    expect(atTheLine["terminalCommitted"]).toBe(false);
    expect(atTheLine["landedTerminals"]).toBe(0);
    const seen = releaseLines(paths);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.payload).toMatchObject({
      type: "status",
      source: "claudexor",
      phase: "workspace.release_started",
      released_attempt_id: "a01",
      envelope_id: env.id,
    });
    // The attempt travels only under released_attempt_id: a payload attempt_id
    // would fold this line into an attempt's history it never belonged to.
    expect(seen[0]!.payload["attempt_id"]).toBeUndefined();
    expect(existsSync(envelopeBaseOf(env))).toBe(false);
    expect(existsSync(join(repo, "a.txt"))).toBe(true); // the live tree is never the release's target
    vi.restoreAllMocks();
  });

  it("is a diagnostic only: a journal that refuses it neither delays nor fails the release", async () => {
    const { paths, log, wsm } = realRun("run-release-refused");
    const kept = forRun({}, false, "run-release-refused", paths, log);
    const env = await kept.envelope(wsm, { taskId: "task-1", attemptId: "a01", baseRef: "HEAD" });
    const refusing = {
      ...log,
      emitAside() {
        throw new Error("journal refused the diagnostic");
      },
    } as unknown as EventLog;
    const refusingKept = forRun({}, false, "run-release-refused", paths, refusing);
    await expect(refusingKept.settle(wsm, env, [])).resolves.toBeUndefined();
    expect(existsSync(envelopeBaseOf(env))).toBe(false);
    expect(releaseLines(paths)).toHaveLength(0);
  });

  it("a release that fails still surfaces its own error, with the line already written", async () => {
    const { paths, log, wsm } = realRun("run-release-fails");
    const kept = forRun({}, false, "run-release-fails", paths, log);
    const env = await kept.envelope(wsm, { taskId: "task-1", attemptId: "a01", baseRef: "HEAD" });
    wsm.dispose = async (env: WorkspaceEnvelope, onReleaseStarted?: () => void) => {
      // The release announces its start from inside dispose, then fails.
      onReleaseStarted?.();
      throw new Error("injected release failure");
    };
    await expect(kept.settle(wsm, env, [])).rejects.toThrow("injected release failure");
    await orderedAppender.settledUnder(paths.root);
    expect(releaseLines(paths)).toHaveLength(1);
  });

  it("is not announced when the envelope is kept: a no-op disposal claims no release", async () => {
    const { paths, log, wsm } = realRun("run-release-kept");
    const kept = forRun({}, false, "run-release-kept", paths, log);
    const env = await kept.envelope(wsm, { taskId: "task-1", attemptId: "a01", baseRef: "HEAD" });
    wsm.retainEnvelope(env); // the only copy of the candidate bytes stays on disk
    await kept.settle(wsm, env, []);
    await orderedAppender.settledUnder(paths.root);
    expect(releaseLines(paths)).toHaveLength(0);
    expect(existsSync(envelopeBaseOf(env))).toBe(true);
  });

  it("a non-live custody record still takes the dispose path with its release line, never the retain path", async () => {
    // A custody record that no longer names this envelope (an explicit
    // disposition won the race while the run still held it) must settle via
    // dispose, marker first — even when the tree changed and a naive
    // fall-through past the custody check would keep the envelope. This
    // pins the settleCandidateEnvelope custody branch on real disk.
    const { repo, paths, log, wsm } = realRun("run-release-custody-gone");
    const kept = forRun(
      { continuation: { retain: true } },
      true,
      "run-release-custody-gone",
      paths,
      log,
    );
    const env = await kept.envelope(wsm, { taskId: "task-1", attemptId: "a01", baseRef: "HEAD" });
    expect(readEnvelopeCustody(envelopeBaseOf(env))?.state).toBe("live");
    writeFileSync(join(env.worktree_path, "changed.txt"), "change\n"); // worth keeping: the tree differs from its base
    releaseEnvelopeCustody(envelopeBaseOf(env)); // custody ended before the settle
    await kept.settle(wsm, env, []);
    await kept.finish(makeOutcomeFacts("failed"));
    await orderedAppender.settledUnder(paths.root);
    expect(releaseLines(paths)).toHaveLength(1); // the dispose path announced the release
    expect(landed(paths).map((event) => event.type)).not.toContain("workspace.retained");
    expect(existsSync(envelopeBaseOf(env))).toBe(false); // the release acted
    expect(existsSync(join(repo, "a.txt"))).toBe(true); // the live tree is never the release's target
  });
});
