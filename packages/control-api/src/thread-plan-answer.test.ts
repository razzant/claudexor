import { describe, expect, it } from "vitest";
import {
  assertPlanAnswerQuestionsArtifact,
  assertPlanAnswerSubmission,
} from "./thread-plan-answer.js";

describe("plan-answer turn admission", () => {
  const base = {
    sourcePlanRunId: "run-plan",
    implementPlanRunId: null,
    mode: "plan",
    headRunId: "run-plan",
    threadRunIds: ["run-plan"],
    turns: [] as Array<Record<string, unknown>>,
  };

  it("accepts the current plan and refuses wrong-mode, stale or conflicting answers", () => {
    expect(() => assertPlanAnswerSubmission(base)).not.toThrow();
    for (const [change, code] of [
      [{ mode: "agent" }, "plan_answers_mode_invalid"],
      [{ headRunId: "run-newer" }, "plan_answers_stale"],
      [{ threadRunIds: ["run-other"] as string[] }, "plan_answers_source_invalid"],
      [{ implementPlanRunId: "run-plan" }, "plan_answers_action_conflict"],
    ] as const) {
      expect(() => assertPlanAnswerSubmission({ ...base, ...change })).toThrow(
        expect.objectContaining({ code }),
      );
    }
  });
});

describe("plan-answer source artifact admission", () => {
  it("accepts only a parsed artifact with open questions", () => {
    const questions = [
      {
        id: "q1",
        kind: "single",
        prompt: "Which store?",
        options: [{ id: "a", label: "SQLite" }],
        allow_text: true,
      },
    ];
    expect(() =>
      assertPlanAnswerQuestionsArtifact(JSON.stringify({ parse: "found", questions })),
    ).not.toThrow();
    for (const artifact of [
      null,
      "not json",
      JSON.stringify({ parse: "none_found", questions: [] }),
      JSON.stringify({ parse: "found", questions: [] }),
      JSON.stringify({ parse: "none_found", questions }),
    ]) {
      expect(() => assertPlanAnswerQuestionsArtifact(artifact)).toThrow(
        expect.objectContaining({ code: "plan_answers_source_not_open", status: 400 }),
      );
    }
  });
});
