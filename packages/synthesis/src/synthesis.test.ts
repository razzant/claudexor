import { describe, expect, it } from "vitest";
import type { CandidateEvidence } from "@claudexor/arbitration";
import {
  DEEP_SCAN_REDUCER_MARKER,
  buildDeepScanReducerPrompt,
  buildSynthesisPlan,
  decideSynthesis,
} from "./index.js";

describe("buildDeepScanReducerPrompt", () => {
  it("opens with the reducer marker and points to each scout's report by absolute path", () => {
    const prompt = buildDeepScanReducerPrompt("map auth", [
      { attemptId: "a01", harnessId: "codex", absPath: "/runs/r1/findings/a01.md" },
      { attemptId: "a02", harnessId: "claude", absPath: "/runs/r1/findings/a02.md" },
    ]);
    // The fake harness recognizes this exact marker independently of the prompt builder.
    expect(DEEP_SCAN_REDUCER_MARKER).toBe("DEEP-SCAN SYNTHESIS REDUCER");
    expect(prompt.startsWith(`You are the ${DEEP_SCAN_REDUCER_MARKER}.`)).toBe(true);
    expect(prompt).toContain("a01 (codex): /runs/r1/findings/a01.md");
    expect(prompt).toContain("a02 (claude): /runs/r1/findings/a02.md");
    // The instructed merge contract: dedup, surface disagreements w/ attribution,
    // preserve omissions, stay read-only.
    expect(prompt.toLowerCase()).toContain("deduplicate");
    expect(prompt.toLowerCase()).toContain("disagree");
    expect(prompt.toLowerCase()).toContain("read-only");
  });
});

function gate(id: string, passed: boolean): CandidateEvidence["gates"][number] {
  return {
    id,
    command: id,
    exit_code: passed ? 0 : 1,
    status: passed ? "passed" : "failed",
    duration_ms: 1,
    required: true,
    stdout_tail: null,
    stderr_tail: null,
    output_truncated: false,
  };
}

function cand(label: string, over: Partial<CandidateEvidence> = {}): CandidateEvidence {
  return {
    attemptId: label,
    label,
    gates: [gate("t", true)],
    acceptanceCovered: ["AC-1"],
    acceptanceTotal: 1,
    findings: [],
    testsPassed: 10,
    testsTotal: 10,
    finalReviewClean: true,
    diffSize: 50,
    ...over,
  };
}

describe("decideSynthesis", () => {
  it("disables synthesis even with a full field and forces it only with multiple candidates", () => {
    const a = cand("A"),
      b = cand("B");
    for (const candidates of [
      [a, b],
      [a, b, cand("C")],
    ])
      expect(decideSynthesis(candidates, "never")).toMatchObject({
        synthesize: false,
        sources: [],
      });
    expect(decideSynthesis([a], "auto").synthesize).toBe(false);
    expect(decideSynthesis([a], "always").synthesize).toBe(false);
    expect(decideSynthesis([a, b], "always")).toMatchObject({
      synthesize: true,
      sources: ["A", "B"],
    });
  });

  it("does NOT synthesize when one candidate clearly dominates", () => {
    const a = cand("A", { testsPassed: 10, testsTotal: 10, diffSize: 10 });
    const b = cand("B", { testsPassed: 8, testsTotal: 10, diffSize: 100 });
    const c = cand("C", { testsPassed: 6, diffSize: 150 });
    expect(decideSynthesis([b, c, a], "auto")).toMatchObject({ synthesize: false, sources: ["A"] });
  });

  it("auto does NOT synthesize on best-of-2 (n<3): it just picks the winner", () => {
    // Same complementary inputs that DO synthesize at n>=3 (below).
    const a = cand("A", { testsPassed: 10, testsTotal: 10, diffSize: 100 });
    const b = cand("B", { testsPassed: 8, testsTotal: 10, diffSize: 10 });
    const d = decideSynthesis([a, b], "auto");
    expect(d.synthesize).toBe(false);
    expect(d.reason).toContain("best-of-2");
  });

  it("synthesizes on complementary strengths at n>=3 (top wins tests, second is simpler)", () => {
    const a = cand("A", { testsPassed: 10, testsTotal: 10, diffSize: 100 });
    const b = cand("B", { testsPassed: 8, testsTotal: 10, diffSize: 10 });
    const c = cand("C", { testsPassed: 5, testsTotal: 10, diffSize: 200 });
    const d = decideSynthesis([a, b, c], "auto");
    expect(d.synthesize).toBe(true);
    expect(d.reason).toContain("complementary");
  });

  it("an errored candidate (harness pseudo-gate only) is never a green complementary runner-up", () => {
    // Zero-configured-gate errored run: the configured-gates axis is vacuously
    // passing, so only the pseudo-gate marks the failure — a smaller diff from
    // it must not trigger synthesis against a clear winner.
    const a = cand("A", { testsPassed: 10, testsTotal: 10, diffSize: 100 });
    const errored = cand("B", {
      gates: [gate("harness", false)],
      testsPassed: 0,
      testsTotal: 0,
      finalReviewClean: false,
      diffSize: 10,
    });
    const c = cand("C", {
      gates: [gate("t", false)],
      // Ranked BELOW the errored candidate (acceptance 0 < 1) so the errored
      // run really is the runner-up the complementary guard evaluates —
      // otherwise this test never reaches the branch it names.
      acceptanceCovered: [],
      testsPassed: 0,
      testsTotal: 10,
      diffSize: 200,
    });
    const d = decideSynthesis([a, errored, c], "auto");
    expect(d.synthesize).toBe(false);
    expect(d.sources).toEqual(["A"]);
  });

  it("an errored candidate with passed configured gates never outranks a healthy one", () => {
    const erroredTop = cand("A", {
      gates: [gate("t", true), gate("harness", false)],
      diffSize: 10,
    });
    const b = cand("B", { testsPassed: 5, testsTotal: 10, diffSize: 200 });
    // Both healthy candidates outrank A. B has stronger evidence than C.
    const c = cand("C", { acceptanceCovered: [], testsPassed: 4, testsTotal: 10, diffSize: 300 });
    const d = decideSynthesis([erroredTop, b, c], "auto");
    expect(d).toMatchObject({ synthesize: false, sources: ["B"] });
  });

  it("builds a plan: base = overall winner, borrow tests from the best-tests candidate", () => {
    // A wins overall (required gate passes), but B has stronger tests despite a failing gate.
    const a = cand("A", { testsPassed: 8, testsTotal: 10 });
    const b = cand("B", {
      gates: [gate("t", false)],
      testsPassed: 10,
      testsTotal: 10,
    });
    for (const candidates of [
      [a, b],
      [b, a],
    ]) {
      const plan = buildSynthesisPlan(candidates);
      expect(plan.baseFrom).toBe("A");
      expect(plan.borrowTestsFrom).toBe("B");
    }
  });
});
