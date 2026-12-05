import { z } from "zod/v3";
import { HarnessSpeechOp } from "./harness-speech.js";

export const ControlTimelineEvent = z
  .object({
    type: z.string().describe("Run event type."),
    ts: z.string().optional().describe("Event timestamp."),
    harnessId: z.string().nullable().default(null).describe("Harness involved, when any."),
    attemptId: z.string().nullable().default(null).describe("Attempt involved, when any."),
    messageId: z
      .string()
      .nullable()
      .default(null)
      .describe(
        "Live-message id on message.* receipts and on the adapter's live-input status rows, when any.",
      ),
    outcome: z
      .string()
      .nullable()
      .default(null)
      .describe(
        "Typed live-message outcome on message.* rows (delivered | accepted | rejected | not_active | unsupported | delivery_unknown). An adapter's late queue receipt is accepted; its consumption receipt is delivered. Null elsewhere.",
      ),
    title: z.string().describe("Human-readable event title."),
    detail: z
      .string()
      .nullable()
      .default(null)
      .describe(
        "Human-readable event detail. For typed harness text, the complete text as journaled, with original whitespace; title may be abbreviated.",
      ),
    textKind: z
      .enum(["thinking", "message"])
      .nullable()
      .default(null)
      .describe(
        "Normalized harness text category; null for non-text or legacy rows. Read text from detail, not the abbreviated title.",
      ),
    textDelta: z
      .boolean()
      .default(false)
      .describe(
        "True only for adapter-declared text fragments. Consecutive deltas of the same textKind and attempt may be concatenated verbatim; complete messages and other events remain separate.",
      ),
    speechKey: z
      .string()
      .nullable()
      .default(null)
      .describe(
        "Adapter-issued key of the observed text block this row belongs to (the harness event's speech.key); compare by equality only. Null when no block lifecycle was exactly observed; such rows stay separate.",
      ),
    speechOp: HarnessSpeechOp.nullable()
      .default(null)
      .describe("The harness event's speech.op on keyed rows; null otherwise."),
    textFinal: z
      .boolean()
      .default(false)
      .describe(
        "True only on the harness's typed final-answer text row (the harness event's final flag). It carries a speech key only when the adapter proved the link; otherwise it is a separate terminal result.",
      ),
    severity: z
      .enum(["info", "warning", "error"])
      .default("info")
      .describe("Display severity of the event."),
    toolName: z.string().nullable().default(null).describe("Tool name for tool events."),
    target: z
      .string()
      .nullable()
      .default(null)
      .describe("Tool target for tool events, bounded, as the agent issued it."),
    errorSummary: z
      .string()
      .nullable()
      .default(null)
      .describe(
        "Error detail: a failed tool's own output, unmasked; for an error event, its masked diagnostic.",
      ),
    // Sparse typed facts of a harness.event row, sent only to a reader that asked
    // with includeTimelineFacts=true; each key is present only when the journaled
    // row reports the fact in a valid shape.
    harnessEventType: z
      .string()
      .optional()
      .describe(
        "Present on GET /v2/runs/:id with includeTimelineFacts=true, on harness.event rows only: the journaled normalized harness event type (tool_call, tool_result, file_change, status, context, …).",
      ),
    toolStatus: z
      .enum(["ok", "error", "cancelled", "denied"])
      .optional()
      .describe(
        "Present on GET /v2/runs/:id with includeTimelineFacts=true: the adapter-reported outcome of the row's tool call. Absent when unreported (never read as ok), and never ok for a command whose exit was not observed (background, timed out, unknown). A file_change row may repeat the outcome of a call that also has a tool_result row, once per changed path: count call outcomes on tool_result rows, changed files on file_change rows.",
      ),
    toolExitCode: z
      .number()
      .int()
      .optional()
      .describe(
        "Present on GET /v2/runs/:id with includeTimelineFacts=true: the reported exit code of a command tool. Absent when unreported or when the command's exit was not observed.",
      ),
    contextKind: z
      .enum(["compaction_started", "compaction_completed", "capacity_exhausted"])
      .optional()
      .describe(
        "Present on GET /v2/runs/:id with includeTimelineFacts=true: the journaled typed context signal (an observed compaction or capacity exhaustion); absent when the row carries none.",
      ),
    /** Unsupported per-harness knobs the selected route silently could not honor
     * (INV-105): the engine discloses them on `harness.started`, and this
     * projection carries them so the row can render a visible warning ("max_turns
     * was ignored") instead of an indistinguishable benign start (QA-070). Empty
     * for every event that dropped nothing. */
    ignoredSettings: z
      .array(z.string())
      .default([])
      .describe(
        "Unsupported per-harness knobs the route could not honor (INV-105), disclosed on harness.started; empty when nothing was dropped (QA-070).",
      ),
    rawRef: z
      .string()
      .nullable()
      .default(null)
      .describe("Reference to the raw underlying event/artifact."),
  })
  .describe("One projected timeline row of a run for display.");
export type ControlTimelineEvent = z.infer<typeof ControlTimelineEvent>;
