import { expect, it } from "vitest";
import { InteractionRequest, interactionAnswerText } from "./index.js";

it("gives an answer as text: the labels, then the free text, and nothing for an empty one", () => {
  const said = (selected_labels: string[], free_text: string | null = null) =>
    interactionAnswerText({ question_id: "q1", selected_labels, free_text });
  expect(said(["CSV", "JSON"], " without a header\n")).toBe("CSV, JSON;  without a header\n");
  expect(said(["CSV"])).toBe("CSV");
  expect(said([], "UTC")).toBe("UTC");
  expect(said([], "  ")).toBe("");
});

it("marks an ordinary question only when its adapter did", () => {
  const questions = [{ id: "q1", question: "Which port?" }];
  const parse = (more: object) =>
    InteractionRequest.parse({ interaction_id: "i1", questions, ...more });
  expect(parse({ source_tool: "AskUserQuestion" })).not.toHaveProperty("clarification");
  const clarification = { session_id: "ses-1", tool_use_id: null };
  expect(parse({ clarification }).clarification).toEqual(clarification);
});
