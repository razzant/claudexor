import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { revertInPlaceFromAnchor } from "@claudexor/delivery";
import { EventLog } from "@claudexor/event-log";
import { projectRuntimeDir, sha256 } from "@claudexor/util";
import { WorkspaceManager } from "@claudexor/workspace";
import { git } from "../../workspace/test-support/git.js";
import type { CandidateRun } from "./candidateEvidence.js";
import { createAttemptTelemetry } from "./attemptTelemetry.js";
import {
  dominantRaceCandidateFailure,
  persistFailedInPlaceWorkProduct,
  raceSummaryDisclosure,
} from "./delegationFailure.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

describe("uncaptured in-place receipt", () => {
  it("publishes a failed live candidate's credential-shaped patch exactly, never a refusal (INV-146)", async () => {
    const repo = mkdtempSync(join(tmpdir(), "claudexor-failed-live-secretlike-"));
    dirs.push(repo, projectRuntimeDir(repo));
    const store = new ArtifactStore(repo, { claudexorDir: join(repo, "runtime") });
    const paths = store.createRun("run-failed-live");
    const log = new EventLog(paths.eventsPath, "run-failed-live", "task-failed-live");
    onTestFinished(() => log.dispose());
    // Assembled at runtime so no secret-shaped literal lives in this file.
    const token = ["sk", "w".repeat(24)].join("-");
    const diff =
      "diff --git a/LEAK.txt b/LEAK.txt\nnew file mode 100644\n--- /dev/null\n+++ b/LEAK.txt\n" +
      `@@ -0,0 +1 @@\n+${token}\n`;
    const run = {
      attemptId: "a01",
      harnessId: "claude",
      label: "Candidate A",
      diff,
      gates: [],
      cost: 0,
      errored: true,
      costEstimated: false,
      errors: ["delegation belt tool failed after injection"],
      telemetry: createAttemptTelemetry("auto", false),
    } satisfies CandidateRun;

    await persistFailedInPlaceWorkProduct({
      live: true,
      run,
      store,
      log,
      paths,
      execRoot: repo,
      projectRoot: repo,
      preTurnSha: null,
      postTurnSha: null,
      taskId: "task-failed-live",
      mode: "agent",
      kind: "patch",
    });

    expect(readFileSync(join(paths.finalDir, "patch.diff"), "utf8")).toBe(diff);
    const receipt = readFileSync(join(paths.finalDir, "work_product.yaml"), "utf8");
    expect(receipt).not.toContain("persisted_patch");
    expect(receipt).not.toContain("exact_patch_object");
    expect(receipt).toContain(`patch_sha256: ${sha256(diff)}`);
    expect(receipt).toContain("apply_state: applied_review_blocked");
  });

  it("without a post-turn snapshot takes its own beside the pre-turn one, never in the user's repository", async () => {
    const repo = mkdtempSync(join(tmpdir(), "claudexor-failed-live-snapshot-"));
    dirs.push(repo, projectRuntimeDir(repo));
    git(repo, ["init", "-q", "-b", "main"]);
    writeFileSync(join(repo, "file.txt"), "committed\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-qm", "base"]);
    writeFileSync(join(repo, "file.txt"), "the user's edit\n");
    const objects = () => readdirSync(join(repo, ".git", "objects"), { recursive: true }).sort();
    const before = objects();
    const store = new ArtifactStore(repo);
    const paths = store.createRun("run-failed-snapshot");
    const log = new EventLog(paths.eventsPath, "run-failed-snapshot", "task-failed-snapshot");
    onTestFinished(() => log.dispose());
    const preTurnSha = await new WorkspaceManager(repo, { runDir: paths.root }).turnSnapshot();
    writeFileSync(join(repo, "file.txt"), "the turn's\n");

    await persistFailedInPlaceWorkProduct({
      live: true,
      run: {
        attemptId: "a01",
        harnessId: "claude",
        label: "Candidate A",
        diff: "diff --git a/file.txt b/file.txt\n",
        gates: [],
        cost: 0,
        errored: true,
        costEstimated: false,
        errors: ["delegation belt tool failed after injection"],
        telemetry: createAttemptTelemetry("auto", false),
      },
      store,
      log,
      paths,
      execRoot: repo,
      projectRoot: repo,
      preTurnSha,
      taskId: "task-failed-snapshot",
      mode: "agent",
      kind: "patch",
    });

    const { meta } = store.readYaml<{ meta: Record<string, string> }>(
      join(paths.finalDir, "work_product.yaml"),
    )!;
    expect(meta["post_turn_sha"]).toMatch(/^[0-9a-f]{40}$/);
    expect(objects()).toEqual(before);
    expect(await revertInPlaceFromAnchor(repo, meta["revert_anchor_id"]!)).toMatchObject({
      reverted: true,
    });
    expect(readFileSync(join(repo, "file.txt"), "utf8")).toBe("the user's edit\n");
  });
});

// #563 owner decision A: in a directory race, a candidate whose isolated copy
// could not be retained durably is excluded, never fatal for a healthy sibling.
// Every other dominant failure keeps its precedence.
describe("race precedence of a capture refusal", () => {
  const candidate = (
    attemptId: string,
    captureRefusal?: CandidateRun["captureRefusal"],
    telemetry = createAttemptTelemetry("auto", false),
  ) =>
    ({
      attemptId,
      harnessId: `h-${attemptId}`,
      label: `Candidate ${attemptId}`,
      diff: "",
      gates: [],
      cost: 0,
      errored: captureRefusal !== undefined,
      costEstimated: false,
      errors: captureRefusal ? [captureRefusal.detail] : [],
      telemetry,
      ...(captureRefusal ? { captureRefusal } : {}),
    }) satisfies CandidateRun;
  const retentionFailed = {
    disposition: "manual_cleanup" as const,
    phase: "artifact_security" as const,
    sourceRoot: "/runtime/workspaces/task/a01/tree",
    detail:
      "Directory output capture failed … held by this process only (durable retention could not be recorded).",
    retentionFailure: { code: "capture_failed" as const, message: "ENOTEMPTY: rename" },
  };
  const healthy = candidate("a02");

  it("excludes a directory copy whose retention failed instead of failing the race", () => {
    expect(
      dominantRaceCandidateFailure([candidate("a01", retentionFailed), healthy], {
        workspaceKind: "directory",
      }),
    ).toBeUndefined();
  });

  it("keeps a Git source whose retention failed race-fatal (unchanged)", () => {
    const git = candidate("a01", { ...retentionFailed, phase: "workspace" });
    expect(dominantRaceCandidateFailure([git, healthy], { workspaceKind: "git" })).toBe(git);
    expect(dominantRaceCandidateFailure([git, healthy], {})).toBe(git);
  });

  it("keeps an in-place directory refusal race-fatal (unchanged)", () => {
    const live = candidate("a01", {
      disposition: "manual_cleanup",
      phase: "artifact_security",
      detail: "Directory output capture failed … Direct effects require inspection.",
    });
    expect(dominantRaceCandidateFailure([live, healthy], { workspaceKind: "directory" })).toBe(
      live,
    );
  });

  it("lets an injected Delegate belt failure lead over every capture refusal (unchanged)", () => {
    const telemetry = createAttemptTelemetry("auto", false);
    telemetry.delegationBelt.requested = true;
    telemetry.delegationBelt.failed = true;
    const belt = candidate("a03", undefined, telemetry);
    const live = candidate("a04", {
      disposition: "manual_cleanup",
      phase: "artifact_security",
      detail: "live inspection",
    });
    const ordinary = [candidate("a01", retentionFailed), healthy, live];
    expect(dominantRaceCandidateFailure(ordinary, { workspaceKind: "directory" })).toBe(live);
    expect(dominantRaceCandidateFailure([...ordinary, belt], { workspaceKind: "directory" })).toBe(
      belt,
    );
  });

  it("names every excluded sibling's exact receipt beside the winner in the summary", () => {
    const refused = candidate("a01", retentionFailed);
    const other = candidate("a03", { disposition: "retained", detail: "held for inspection" });
    expect(raceSummaryDisclosure(healthy, [refused, healthy, other])).toBe(
      `- Excluded Candidate a01 (a01, h-a01): ${retentionFailed.detail}\n- Excluded Candidate a03 (a03, h-a03): held for inspection`,
    );
    expect(raceSummaryDisclosure(healthy, [healthy])).toBeNull();
  });

  it("names an errored winner's own cause first, and never a loser's (#621)", () => {
    const telemetry = createAttemptTelemetry("auto", false);
    telemetry.vendorFailure = { code: "server_overloaded", message: "at capacity", source: "x" };
    const failed = {
      ...candidate("a01", undefined, telemetry),
      errored: true,
      errors: ["stopped"],
    };
    const loser = { ...candidate("a03"), errored: true, errors: ["the loser's own error"] };
    const refused = candidate("a02", retentionFailed);
    expect(raceSummaryDisclosure(failed, [refused, failed, loser])).toBe(
      `- Failure: a01/h-a01: stopped (vendor x: server_overloaded, "at capacity")\n- Excluded Candidate a02 (a02, h-a02): ${retentionFailed.detail}`,
    );
    expect(raceSummaryDisclosure(healthy, [loser, healthy])).toBeNull();
  });
});
