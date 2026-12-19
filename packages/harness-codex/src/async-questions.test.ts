import { describe, expect, it } from "vitest";
import type { InteractionRequest, InteractionAnswerSet } from "@claudexor/schema";
import {
  codexAsyncAnswer,
  codexAsyncQuestion,
  isCodexAsyncAgentMessage,
} from "./async-questions.js";

const QUESTION = "Who should receive the launch update?";

/** The item the rust-v0.162.1 handler emits for the scenario's function call
 * `audience-question` (id = call_id, prose text = title plus "- option" lines),
 * in the app-server v2 field layout of the recorded 0.156.1/0.162.1 fixtures. */
function nativeItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "agentMessage",
    id: "audience-question",
    text: `${QUESTION}\n- Internal team\n- Customers`,
    phase: "final_answer",
    memoryCitation: null,
    delivery: "async",
    questions: [{ title: QUESTION, options: ["Internal team", "Customers"] }],
    ...overrides,
  };
}

function askedRequest(item: unknown = nativeItem()): InteractionRequest {
  const result = codexAsyncQuestion(item, "interaction-1");
  if (result.kind !== "question") throw new Error(`expected a question, got ${result.kind}`);
  return result.request;
}

function answers(rows: InteractionAnswerSet["answers"]): InteractionAnswerSet {
  return { interaction_id: "interaction-1", answers: rows };
}

/** The desktop recognizer's acceptance rule (async_question_reply.rs): the whole
 * trimmed text is one envelope around a JSON array or object of replies. */
function desktopReplies(text: string): Array<Record<string, unknown>> | null {
  const trimmed = text.trim();
  const open = "<send_user_message_question_reply>";
  const close = "</send_user_message_question_reply>";
  if (!trimmed.startsWith(open) || !trimmed.endsWith(close)) return null;
  const parsed: unknown = JSON.parse(trimmed.slice(open.length, -close.length));
  return Array.isArray(parsed) ? parsed : [parsed as Record<string, unknown>];
}

describe("Codex async question carrier", () => {
  it.each(["agentMessage", "agent_message"])(
    "preserves native question ids, free text and options for %s",
    (type) => {
      const long = `Context line one\nline two ${"ü".repeat(600)}`;
      const request = askedRequest(
        nativeItem({
          type,
          questions: [{ title: long }, { title: "Pick", options: ["A, B", "C"] }],
        }),
      );
      expect(request.interaction_id).toBe("interaction-1");
      expect(request.delivery).toBe("async");
      expect(request.questions.map((question) => question.id)).toEqual([
        '["request_user_input_async","audience-question",0]',
        '["request_user_input_async","audience-question",1]',
      ]);
      expect(request.questions[0]!.question).toBe(long);
      expect(request.questions[0]!.options).toEqual([]);
      expect(request.questions[1]!.options.map((option) => option.label)).toEqual(["A, B", "C"]);
    },
  );

  it("leaves ordinary agent messages and other items alone", () => {
    for (const item of [
      nativeItem({ delivery: null, questions: null }),
      nativeItem({ delivery: null }),
      { type: "userMessage", id: "u", delivery: "async", questions: [{ title: "x" }] },
      null,
      "text",
      [],
    ]) {
      expect(codexAsyncQuestion(item, "i")).toEqual({ kind: "none" });
    }
    expect(isCodexAsyncAgentMessage(nativeItem({ delivery: null, questions: null }))).toBe(false);
  });
});

describe("Codex async answer envelope", () => {
  it("batches answered questions in question order and omits unanswered ones", () => {
    const request = askedRequest(
      nativeItem({
        questions: [
          { title: "First?" },
          { title: "Second?", options: ["Yes"] },
          { title: "Third?" },
        ],
      }),
    );
    const [first, second, third] = request.questions.map((question) => question.id);
    const reply = codexAsyncAnswer(
      request,
      answers([
        { question_id: third!, selected_labels: [], free_text: "later" },
        { question_id: first!, selected_labels: ["Yes", "No"], free_text: null },
      ]),
    );
    expect(reply.kind).toBe("steer");
    expect(desktopReplies((reply as { text: string }).text)).toEqual([
      { answer: "Yes, No", question: "First?", questionItemId: first },
      { answer: "later", question: "Third?", questionItemId: third },
    ]);
    expect((reply as { questionIds: string[] }).questionIds).toEqual([first, third]);
    expect(second).toBeDefined();
  });

  it("lets free text win over a selected label, as every adapter does", () => {
    const request = askedRequest();
    const reply = codexAsyncAnswer(
      request,
      answers([
        {
          question_id: request.questions[0]!.id,
          selected_labels: ["Customers"],
          free_text: "Customers and partners",
        },
      ]),
    );
    expect(desktopReplies((reply as { text: string }).text)?.[0]?.["answer"]).toBe(
      "Customers and partners",
    );
  });

  it("refuses a set the request cannot accept instead of guessing", () => {
    const request = askedRequest();
    expect(
      codexAsyncAnswer(
        request,
        answers([{ question_id: "unknown", selected_labels: ["A"], free_text: null }]),
      ),
    ).toEqual({
      kind: "refused",
      reason: "question 'unknown' is not part of this interaction",
    });
    expect(
      codexAsyncAnswer(request, {
        interaction_id: "other",
        answers: [
          { question_id: request.questions[0]!.id, selected_labels: ["A"], free_text: null },
        ],
      }).kind,
    ).toBe("refused");
  });

  it.each([
    ["", 164],
    ["!", 164],
    ["!!", 163],
  ] as const)(
    "frames a multi-line question on the last whole UTF-8 character (padding %j)",
    (padding, count) => {
      const title = `Line one\r\nline two ${padding}${"€".repeat(200)}`;
      const request = askedRequest(nativeItem({ questions: [{ title }] }));
      const reply = codexAsyncAnswer(
        request,
        answers([{ question_id: request.questions[0]!.id, selected_labels: [], free_text: "ok" }]),
      );
      const framed = desktopReplies((reply as { text: string }).text)![0]!["question"] as string;
      // The 164th three-byte character ends at byte 511, 512 or 513.
      expect(framed).toBe(`Line one  line two ${padding}${"€".repeat(count)}`);
      expect(request.questions[0]!.question).toBe(title);
    },
  );

  it("falls back to the plain reply when a question identity exceeds the native bound", () => {
    const request = askedRequest(nativeItem({ id: "x".repeat(600) }));
    const reply = codexAsyncAnswer(
      request,
      answers([
        { question_id: request.questions[0]!.id, selected_labels: ["Customers"], free_text: null },
      ]),
    );
    expect(reply).toEqual({
      kind: "steer",
      text: `> ${QUESTION}\n\nCustomers`,
      questionIds: [request.questions[0]!.id],
    });
  });

  it("refuses a reply larger than the Codex input limit instead of sending a truncated one", () => {
    const request = askedRequest();
    const reply = codexAsyncAnswer(
      request,
      answers([
        {
          question_id: request.questions[0]!.id,
          selected_labels: [],
          free_text: "a".repeat(1_048_576),
        },
      ]),
    );
    expect(reply.kind).toBe("refused");
    expect((reply as { reason: string }).reason).toMatch(/at most 1048576$/);
  });

  it("replaces a lone surrogate so the envelope stays valid JSON for serde_json", () => {
    const request = askedRequest();
    const reply = codexAsyncAnswer(
      request,
      answers([
        { question_id: request.questions[0]!.id, selected_labels: [], free_text: "a\uD800b" },
      ]),
    );
    expect(desktopReplies((reply as { text: string }).text)?.[0]?.["answer"]).toBe("a�b");
  });
});
