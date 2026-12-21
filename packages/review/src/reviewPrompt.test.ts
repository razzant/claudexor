import { describe, expect, expectTypeOf, it } from "vitest";
import type { ReviewCandidateInput } from "./reviewEngine.js";
import { buildReviewPrompt } from "./reviewPrompt.js";

const patch = {
  diffPath: "/evidence/DIFF.patch",
  summaryPath: "/evidence/DIFF_SUMMARY.md",
  diffSha256: "sha256:test",
  summary: "(code review)",
};

const CODE_GROUNDING = "grounded in the current patch or in artifacts under Candidate root";

// Review accepts only code. The retired Plan subject is absent from both entry points.
expectTypeOf<ReviewCandidateInput>().not.toHaveProperty("reviewSubject");
expectTypeOf<6>().not.toExtend<Parameters<typeof buildReviewPrompt>["length"]>();

describe("finding-discipline rules (pinned clause by clause)", () => {
  for (const [name, built] of [
    ["code", buildReviewPrompt("Cand", "/candidate", "/evidence", patch)],
    ["sealed code", buildReviewPrompt("Cand", "/candidate", "/evidence", patch, true)],
  ] as const) {
    it(`tells the ${name} reviewer the machine decides from typed fields, not prose`, () => {
      // "the ONLY field the consumer reads" would be false: isBlocking also
      // weighs attached evidence, and the same prompt tells the reviewer that
      // BLOCK without evidence is not allowed.
      expect(built).toContain("The machine consumer decides from typed fields, never from prose");
      expect(built).toContain("attached evidence is what lets BLOCK or FIX_FIRST stand");
      expect(built).toContain(
        "A hedge, caveat, or withdrawal written inside claim or proposed_fix",
      );
      // The non-blocking set is named outright, and every blocking severity is
      // listed — an earlier wording said "below BLOCK/FIX_FIRST", which reads
      // NEEDS_HUMAN and INSUFFICIENT_EVIDENCE as safe landing spots.
      expect(built).toContain("non-blocking severity — WARN, NIT, or OUT_OF_SCOPE");
      expect(built).toContain("BLOCK, FIX_FIRST, NEEDS_HUMAN, and INSUFFICIENT_EVIDENCE all block");
    });

    it(`tells the ${name} reviewer not to re-raise one root cause as two findings`, () => {
      expect(built).toContain("One root cause is one finding");
      expect(built).toContain("under different wording");
    });

    it(`grounds the ${name} reviewer's findings in the reviewed code`, () => {
      expect(built).toContain(CODE_GROUNDING);
      expect(built).toContain("Do not manufacture a finding from");
      expect(built).toContain("that contradiction is itself the finding");
    });

    it(`tells the ${name} reviewer to state checkable reasoning for the human reader`, () => {
      expect(built).toContain("The prose is for the human, not for the machine");
      expect(built).toContain(
        "State the reasoning that makes the claim true, not only the conclusion",
      );
      // The two rules divide labor rather than contradict: the machine acts on
      // the typed fields, the human reads the reasoning.
      expect(built).toContain(
        "the consumer never weighs that reasoning, it acts on the typed fields above",
      );
      expect(built).toContain("neither substitutes for the other");
      expect(built).toContain(
        "proposed_fix whose own justification does not survive checking is worse than no finding",
      );
    });
  }
});
