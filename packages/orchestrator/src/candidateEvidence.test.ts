import { describe, expect, it } from "vitest";
import type { AttemptTelemetry } from "./attemptTelemetry.js";
import {
  capturedNoGitChange,
  capturedNoGitChangeValue,
  convergenceOutcomeFacts,
  needsPostTurnFence,
  partitionCandidates,
} from "./candidateEvidence.js";
import type { CandidateRun } from "./candidateEvidence.js";
import { makeOutcomeFacts } from "@claudexor/schema";

function candidate(over: Partial<CandidateRun>): CandidateRun {
  return {
    attemptId: "a1",
    harnessId: "fake",
    diff: "",
    answerText: undefined,
    errored: false,
    errors: [],
    gates: [],
    telemetry: {} as AttemptTelemetry,
    ...over,
  } as CandidateRun;
}

describe("partitionCandidates (D-16 veto owner)", () => {
  it("noChanges is DIFF-AWARE: an interrupted candidate with a real partial diff is NOT no_changes", () => {
    const { working, facts } = partitionCandidates([
      candidate({ outcomeClass: "interrupted", diff: "diff --git a/x b/x\n+1\n" }),
    ]);
    expect(working).toEqual([]);
    expect(facts.lifecycle).toBe("interrupted");
    expect(facts.reason).toBe("context_capacity_exhausted");
    expect(facts.noChanges).toBe(false);
  });

  it("no_changes only when EVERY candidate produced neither diff nor answer", () => {
    const blank = candidate({ outcomeClass: "interrupted", diff: "  \n" });
    const answered = candidate({
      attemptId: "a2",
      outcomeClass: "interrupted",
      answerText: "partial answer",
    });
    expect(partitionCandidates([blank]).facts.noChanges).toBe(true);
    expect(partitionCandidates([blank, answered]).facts.noChanges).toBe(false);
  });

  it.each([
    {
      state: "interrupted",
      run: candidate({ outcomeClass: "interrupted", diff: "diff --git a/x b/x\n+1\n" }),
    },
    {
      state: "uncaptured",
      run: candidate({
        diff: "",
        errored: true,
        captureRefusal: {
          disposition: "discarded",
          detail: "uncaptured isolated candidate output was discarded with the candidate envelope",
        },
      }),
    },
  ])("reviews only the clean sibling of an $state candidate", ({ run }) => {
    const clean = candidate({ attemptId: "a2", diff: "diff --git a/y b/y\n+2\n" });
    expect(partitionCandidates([run, clean]).working).toEqual([clean]);
  });
});

const result = (base: string, candidate: string) =>
  ({ base_tree: base, candidate_tree: candidate }) as CandidateRun["result"];

describe("capturedNoGitChange (#502: the post-turn fence's only skip)", () => {
  const refusal = { disposition: "discarded", detail: "fixture" } as const;

  it("is true only for a complete Git capture whose trees agree", () => {
    expect(capturedNoGitChange(candidate({ result: result("t1", "t1") }))).toBe(true);
    expect(capturedNoGitChange(candidate({ result: result("t1", "t2") }))).toBe(false);
    expect(capturedNoGitChangeValue(candidate({ result: result("t1", "t1") }))).toBe(true);
    expect(capturedNoGitChangeValue(candidate({ result: result("t1", "t2") }))).toBe(false);
  });

  it.each([
    ["no capture", candidate({ diff: "", errored: true })],
    ["refused capture", candidate({ result: result("t1", "t1"), captureRefusal: refusal })],
    [
      "refused continuation",
      candidate({ result: result("t1", "t1"), continuationRefusal: { attemptId: "a2", refusal } }),
    ],
    [
      "directory result",
      candidate({
        result: result("t1", "t1"),
        files: { noChanges: true } as CandidateRun["files"],
      }),
    ],
  ] as const)("does not claim an unchanged Git tree for %s", (_name, run) => {
    expect(capturedNoGitChange(run)).toBe(false);
    expect(capturedNoGitChangeValue(run)).toBeNull();
  });
});

describe("needsPostTurnFence (#502)", () => {
  it("fences a changed or never-captured turn, and an empty roster as before", () => {
    expect(needsPostTurnFence([candidate({ result: result("t1", "t2") })])).toBe(true);
    expect(needsPostTurnFence([candidate({ diff: "", errored: true })])).toBe(true);
    expect(needsPostTurnFence([])).toBe(true);
  });
  it("skips the fence only for a refusal or when every capture is unchanged", () => {
    const unchanged = candidate({ result: result("t1", "t1") });
    const changed = candidate({ attemptId: "a2", result: result("t1", "t2") });
    const refused = candidate({ captureRefusal: { disposition: "discarded", detail: "d" } });
    expect(needsPostTurnFence([unchanged])).toBe(false);
    expect(needsPostTurnFence([unchanged, changed])).toBe(true);
    expect(needsPostTurnFence([refused])).toBe(false);
    expect(needsPostTurnFence([refused, changed])).toBe(false);
  });
});

describe("convergenceOutcomeFacts precedence", () => {
  const cancel = () => makeOutcomeFacts("cancelled");
  it("interrupted outranks stuck/cancel/budget and is never converged", () => {
    const facts = convergenceOutcomeFacts(
      {
        converged: false,
        interrupted: "context_capacity_exhausted",
        stuckNoProgress: true,
        aborted: true,
        exhausted: true,
      },
      cancel,
    );
    expect(facts.lifecycle).toBe("interrupted");
    expect(facts.reason).toBe("context_capacity_exhausted");
    const capped = { converged: false, stuckNoProgress: false, aborted: false, exhausted: false };
    expect(
      convergenceOutcomeFacts({ ...capped, interrupted: "turn_limit_reached" }, cancel),
    ).toMatchObject({ lifecycle: "interrupted", reason: "turn_limit_reached" });
  });
  it.each([
    [{ stuckNoProgress: true }, { lifecycle: "failed", reason: "stuck_no_progress" }],
    [
      { stuckNoProgress: true, aborted: true },
      { lifecycle: "failed", reason: "stuck_no_progress" },
    ],
    [{ aborted: true }, { lifecycle: "cancelled" }],
    [{ aborted: true, exhausted: true }, { lifecycle: "cancelled" }],
    [{ exhausted: true }, { lifecycle: "failed", reason: "budget_exhausted" }],
    [{}, { lifecycle: "failed", reason: "not_converged" }],
    [{ converged: true }, { lifecycle: "succeeded" }],
  ] as const)("resolves non-interrupted outcomes in priority order for %j", (active, expected) => {
    const state = {
      converged: false,
      interrupted: null,
      stuckNoProgress: false,
      aborted: false,
      exhausted: false,
      ...active,
    };
    expect(convergenceOutcomeFacts(state, cancel)).toMatchObject(expected);
  });

  it("reports an unavailable next route as failed without outranking a budget stop or cancellation", () => {
    const route = {
      converged: false,
      interrupted: null,
      stuckNoProgress: false,
      aborted: false,
      exhausted: false,
      routeUnavailable: true,
    };
    expect(convergenceOutcomeFacts(route, cancel)).toMatchObject({
      lifecycle: "failed",
      reason: "harness_failed",
    });
    expect(convergenceOutcomeFacts({ ...route, exhausted: true }, cancel).reason).toBe(
      "budget_exhausted",
    );
    expect(
      convergenceOutcomeFacts({ ...route, exhausted: true, aborted: true }, cancel).lifecycle,
    ).toBe("cancelled");
  });
});
