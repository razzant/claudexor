import { z } from "zod/v3";
import { Id } from "./primitives.js";

/**
 * How a live message can enter an ALREADY RUNNING harness session (the
 * `POST /v2/runs/:id/messages` capability). `mid_turn`: the harness consumes
 * the message inside the active turn (Codex `turn/steer`). `next_tool_boundary`:
 * queued and consumed at the next tool boundary of the same turn. `none`: no
 * truthful live-input channel; the engine answers `unsupported` without any
 * native write. Declared per adapter; the POST is the run's truth.
 */
export const LiveInputCapability = z
  .enum(["mid_turn", "next_tool_boundary", "none"])
  .describe(
    "How a live message enters a running session: mid_turn (consumed inside the active turn), next_tool_boundary (queued until the same turn's next tool boundary), none (no truthful channel; the engine answers unsupported).",
  );
export type LiveInputCapability = z.infer<typeof LiveInputCapability>;

/**
 * One multiple-choice option of an interactive question (AskUserQuestion-style).
 */
export const InteractionOption = z
  .object({
    label: z.string().describe("Option label shown to the user."),
    description: z
      .string()
      .nullable()
      .default(null)
      .describe("Optional longer explanation of the option."),
  })
  .describe("One multiple-choice option of an interactive question.");
export type InteractionOption = z.infer<typeof InteractionOption>;

export const InteractionQuestion = z
  .object({
    id: Id.describe("Question id."),
    question: z.string().describe("The question text."),
    /** Short chip/header text some harnesses attach to a question. */
    header: z
      .string()
      .nullable()
      .default(null)
      .describe("Short chip/header text some harnesses attach to a question."),
    options: z
      .array(InteractionOption)
      .default([])
      .describe("Selectable options; empty for free-text-only questions."),
    multi_select: z.boolean().default(false).describe("Whether multiple options may be selected."),
  })
  .describe("One question of an interactive user-input request.");
export type InteractionQuestion = z.infer<typeof InteractionQuestion>;

/**
 * How the asking agent waits for an answer. `blocking`: its native tool call
 * waits until the question is answered, declined, expired or released, so the
 * run is held on it. `async`: the agent keeps working; the question is
 * attention only, and an answer reaches the agent later as its next user
 * message. Silence, expiry and the run's end never answer either kind.
 */
export const InteractionDelivery = z
  .enum(["blocking", "async"])
  .describe(
    "How the asking agent waits for the answer: blocking (its native tool call waits until the question is answered, declined, expired or released) or async (the agent keeps working and an answer reaches it later as its next user message). Silence, expiry and the run's end never answer either kind.",
  );
export type InteractionDelivery = z.infer<typeof InteractionDelivery>;

/**
 * The mark of an ordinary question to the user, and who asked it. Such a
 * question and its answer are part of the conversation (INV-137): a session
 * that goes on without them is told them. Only the adapter knows what its agent
 * asks for, so only the adapter sets the mark, and no reader guesses it from an
 * option's wording. A request for permission, a command or MCP
 * approval, an MCP elicitation and an offer to retry never carry it: what the
 * user said to one of those was meant for that one action. In a log of 6.11.0
 * or older, which has no mark, the exact names of the two asking tools stand in.
 */
export const InteractionClarification = z
  .object({
    session_id: Id.describe("Engine session id of the harness process that asked."),
    tool_use_id: z
      .string()
      .nullable()
      .describe("Native id of the asking tool call, whose result proves the answer arrived."),
  })
  .describe(
    "Marks an ordinary question to the user and names the process and tool call that asked.",
  );
export type InteractionClarification = z.infer<typeof InteractionClarification>;

/**
 * A live request for user input raised by an interactive harness session.
 * Carried on `interaction_requested` HarnessEvents and projected into
 * `interaction.requested` RunEvents.
 */
export const InteractionRequest = z
  .object({
    interaction_id: Id.describe("Interaction id used to correlate the answer set."),
    questions: z
      .array(InteractionQuestion)
      .default([])
      .describe("Questions the harness wants answered."),
    /** Native tool that raised the request (e.g. "AskUserQuestion"). */
    source_tool: z
      .string()
      .nullable()
      .default(null)
      .describe('Native tool that raised the request (e.g. "AskUserQuestion").'),
    delivery: InteractionDelivery.default("blocking"),
    clarification: InteractionClarification.optional().describe(
      "Set only for an ordinary question to the user; absent for a request for permission or approval, an MCP elicitation and an offer to retry.",
    ),
  })
  .describe("A live request for user input raised by an interactive harness session.");
export type InteractionRequest = z.infer<typeof InteractionRequest>;

export const InteractionAnswer = z
  .object({
    question_id: Id.describe("Id of the question being answered."),
    selected_labels: z.array(z.string()).default([]).describe("Labels of the selected options."),
    free_text: z
      .string()
      .nullable()
      .default(null)
      .describe("Free-text answer; null when only options were selected."),
  })
  .describe("The user's answer to one interactive question.");
export type InteractionAnswer = z.infer<typeof InteractionAnswer>;

export const InteractionAnswerSet = z
  .object({
    interaction_id: Id.describe("Interaction this answer set responds to."),
    answers: z.array(InteractionAnswer).default([]).describe("Answers, one per question."),
  })
  .describe("Typed answers delivered back into a live interactive harness session.");
export type InteractionAnswerSet = z.infer<typeof InteractionAnswerSet>;

/**
 * What one answer row says: its selected labels and its free text, each kept
 * byte-exact and counted only when it has a non-whitespace character. Null
 * when the row carries neither, so it answers nothing.
 */
export function interactionAnswerContent(
  answer: InteractionAnswer,
): { labels: string[]; freeText: string | null } | null {
  const labels = answer.selected_labels.filter((label) => label.trim().length > 0);
  const freeText =
    answer.free_text !== null && answer.free_text.trim().length > 0 ? answer.free_text : null;
  return labels.length > 0 || freeText !== null ? { labels, freeText } : null;
}

/** What one answer row says, as text: its selected labels, then its free text. "" when it
 * answers nothing. */
export function interactionAnswerText(answer: InteractionAnswer): string {
  const content = interactionAnswerContent(answer);
  return [content?.labels.join(", "), content?.freeText].filter(Boolean).join("; ");
}

/**
 * Why an answer set cannot answer this request, or null when it can: every row
 * names a distinct question of the request and carries an answer. Answering a
 * subset of the questions is valid, and an empty set is the caller's explicit
 * decline, which adapters turn into their benign decline. Selected labels are
 * not checked against the options or counted: each harness gives them meaning
 * (Codex approves only one exact approval label and declines anything else).
 * The daemon refuses a violating set before it consumes the pending question;
 * adapters never translate one.
 */
export function interactionAnswerSetViolation(
  request: Pick<InteractionRequest, "interaction_id" | "questions">,
  answers: InteractionAnswerSet,
): string | null {
  if (answers.interaction_id !== request.interaction_id)
    return `the answers name interaction '${answers.interaction_id}', not '${request.interaction_id}'`;
  const known = new Set(request.questions.map((question) => question.id));
  const answered = new Set<string>();
  for (const answer of answers.answers) {
    if (!known.has(answer.question_id))
      return `question '${answer.question_id}' is not part of this interaction`;
    if (answered.has(answer.question_id))
      return `question '${answer.question_id}' is answered more than once`;
    answered.add(answer.question_id);
    if (!interactionAnswerContent(answer))
      return `question '${answer.question_id}' has neither a selected label nor free text`;
  }
  return null;
}
