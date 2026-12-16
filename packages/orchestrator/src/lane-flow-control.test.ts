import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultHighWaterMark } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import type { HarnessAdapter } from "@claudexor/core";
import { runCapture } from "@claudexor/core";
import { ConformanceReport, HarnessManifest, type RunEvent } from "@claudexor/schema";
import { holdJournalWrites } from "../test-support/held-journal.js";
import { Orchestrator } from "./orchestrator.js";

// Flow control (#688, D11): a lane loop queues each harness event's lines on
// the ordered appender, and once a file it writes is full it reads the next
// event only after that file drains. Here every write under the run directory
// is held as soon as the harness starts; each message fills half the
// runtime's high-water mark, so the second one fills the run's journal.

const reapDirs: string[] = [];
afterAll(() => {
  for (const dir of reapDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

async function initRepo(): Promise<string> {
  const repo = mkdtempSync(join(tmpdir(), "claudexor-lane-flow-"));
  reapDirs.push(repo);
  await runCapture("git", ["-C", repo, "init", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "# repo\n");
  await runCapture("git", ["-C", repo, "add", "-A"]);
  await runCapture("git", [
    "-C",
    repo,
    ...["-c", "user.email=t@t.dev", "-c", "user.name=t"],
    ...["commit", "-m", "init"],
  ]);
  return repo;
}

type Lane = "agent" | "ask" | "plan";

const MESSAGES = 10;
const half = getDefaultHighWaterMark(false) / 2;

/** A harness of `MESSAGES` messages; `start` runs before the first one. */
function streamingAdapter(
  lane: Lane,
  start: () => void,
  progress: { pulled: number; finished: boolean },
): HarnessAdapter {
  const id = "stub";
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: "local",
        capabilities:
          lane === "agent" ? { implement: true } : { plan: true, review: true, read_files: true },
        access_profiles_supported: [lane === "agent" ? "workspace_write" : "readonly"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: lane === "agent" ? ["implement"] : ["explain", "audit", "plan", "review"],
      });
    },
    async *run(spec) {
      const ts = new Date().toISOString();
      start();
      for (let index = 0; index < MESSAGES; index += 1) {
        progress.pulled += 1;
        yield {
          type: "message",
          session_id: spec.session_id,
          ts,
          text: String(index).repeat(half),
        };
      }
      yield { type: "message", session_id: spec.session_id, ts, text: "done", final: true };
      yield { type: "completed", session_id: spec.session_id, ts };
      progress.finished = true;
    },
  };
}

/** A harness of two messages that fill the run journal, then silence until the
 * watchdog aborts it; `aborted` gets the time of the abort itself. */
function silentAfterTwo(
  lane: Lane,
  start: () => void,
  aborted: (at: number) => void,
): HarnessAdapter {
  const base = streamingAdapter(lane, start, { pulled: 0, finished: false });
  return {
    ...base,
    async *run(spec) {
      const ts = new Date().toISOString();
      const abort = spec.extra?.["abortSignal"] as AbortSignal | undefined;
      // Heard when the watchdog fires, not when this generator next resumes.
      const stopped = new Promise<void>((resolve) => {
        if (abort?.aborted) return resolve();
        abort?.addEventListener(
          "abort",
          () => {
            aborted(performance.now());
            resolve();
          },
          { once: true },
        );
      });
      start();
      for (let index = 0; index < 2; index += 1)
        yield {
          type: "message",
          session_id: spec.session_id,
          ts,
          text: String(index).repeat(half),
        };
      await stopped;
    },
  };
}

/** Runs `body` with the inactivity window set to `ms` milliseconds. */
async function withInactivityWindow<T>(ms: number, body: () => Promise<T>): Promise<T> {
  const saved = process.env["CLAUDEXOR_HARNESS_INACTIVITY_TIMEOUT_MS"];
  process.env["CLAUDEXOR_HARNESS_INACTIVITY_TIMEOUT_MS"] = String(ms);
  try {
    return await body();
  } finally {
    if (saved === undefined) delete process.env["CLAUDEXOR_HARNESS_INACTIVITY_TIMEOUT_MS"];
    else process.env["CLAUDEXOR_HARNESS_INACTIVITY_TIMEOUT_MS"] = saved;
  }
}

// Wide enough that a loaded runner's pause between two reads stays inside it.
const WINDOW_MS = 2_000;
/** Held well past the window, as a slow disk would hold the journal. */
const HOLD_MS = 5_000;

async function withHeldJournal(
  lane: Lane,
  runId: string,
  makeAdapter: (start: () => void) => HarnessAdapter,
  beforeRelease?: () => void,
) {
  const repo = await initRepo();
  const runDir = new ArtifactStore(repo).runPaths(runId).root;
  const eventsPath = join(runDir, "events.jsonl");
  const hold = holdJournalWrites(runDir);
  const adapter = makeAdapter(hold.start);
  let releasedAt = 0;
  const result = await withInactivityWindow(WINDOW_MS, async () => {
    const running = new Orchestrator({
      registry: new Map([["stub", adapter]]),
      reviewers: [],
    }).run({
      repoRoot: repo,
      prompt: lane === "ask" ? "explain the fixture" : "do it",
      mode: lane,
      harnesses: ["stub"],
      runId,
    });
    let finished;
    try {
      await hold.waitUntilFull(eventsPath);
      await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
      beforeRelease?.();
    } finally {
      releasedAt = performance.now();
      hold.release();
      finished = await running;
    }
    return finished;
  });
  return { result, runDir, eventsPath, releasedAt };
}

describe("a lane's wait for its full journal is not the harness's silence (#704)", () => {
  it.each(["agent", "ask", "plan"] as const)(
    "%s: a productive harness behind a journal slower than the window reads every event",
    async (lane) => {
      const progress = { pulled: 0, finished: false };
      const { result, runDir, eventsPath } = await withHeldJournal(
        lane,
        `run-window-${lane}`,
        (start) => streamingAdapter(lane, start, progress),
        () => expect(progress.pulled).toBe(2),
      );
      expect(result.runDir).toBe(runDir);
      expect(progress.pulled).toBe(MESSAGES);
      expect(progress.finished).toBe(true);
      const texts = readFileSync(eventsPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as RunEvent)
        .filter((event) => event.type === "harness.event" && event.payload["type"] === "message")
        .map((event) => String(event.payload["text"]).slice(0, 1));
      expect(texts).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "d"]);
      expect(result.summary).not.toContain("inactivity watchdog");
    },
  );

  it.each(["agent", "ask", "plan"] as const)(
    "%s: a harness silent after the journal drains still times out, one window later",
    async (lane) => {
      let abortedAt: number | null = null;
      const { result, eventsPath, releasedAt } = await withHeldJournal(
        lane,
        `run-silent-${lane}`,
        (start) =>
          silentAfterTwo(lane, start, (at) => {
            abortedAt ??= at;
          }),
      );
      // The first abort gets a full fresh window after the journal is freed.
      // Allow the same timer tolerance as core's interaction-resume test.
      expect(abortedAt).not.toBeNull();
      expect(abortedAt! - releasedAt).toBeGreaterThanOrEqual(WINDOW_MS - 15);
      // Direction 2: its silence after that still ended the run.
      expect(result.lifecycle).not.toBe("succeeded");
      expect(readFileSync(eventsPath, "utf8")).toContain("inactivity watchdog");
    },
  );
});
