import { z } from "zod/v3";
import { NonBlankString } from "./primitives.js";

/** An exact native reasoning mode for one run; omission keeps ordinary effort routing. */
export const ReasoningMode = z
  .enum(["persistent"])
  .describe(
    "Exact native reasoning mode for one run on a harness that declares it. It is never ranked, clamped or dropped: a route that cannot prove the mode on the serving account and CLI refuses before any task is sent. Requires strictModel with one explicit harness and model and no effort or efforts; Exact Retry replays it, and a continuation runs without it unless restated.",
  );
export type ReasoningMode = z.infer<typeof ReasoningMode>;

export const ReasoningModeSupport = z
  .array(ReasoningMode)
  .optional()
  .describe(
    "Exact reasoning modes this adapter requests and verifies natively; a run asking for a mode outside the list (or with the list absent) is refused, never run at another level.",
  );

/** The exact mode is the singleton route's whole effort choice: it needs a
 * strict route (checked by `strictModelViolation`) and admits no competing effort. */
export function reasoningModeViolation(value: {
  reasoningMode?: ReasoningMode;
  strictModel?: boolean;
  effort?: string;
  efforts?: Readonly<Record<string, string>>;
}): string | null {
  if (value.reasoningMode === undefined) return null;
  if (value.strictModel !== true)
    return "reasoningMode requires strictModel with one explicit harness and model";
  if (value.effort !== undefined || Object.keys(value.efforts ?? {}).length > 0)
    return "reasoningMode cannot be combined with effort or efforts";
  return null;
}

/** A wait the harness itself reported as a typed item of the run's own turn. */
export const NativeWait = z
  .object({
    kind: z.literal("sleep"),
    item_id: NonBlankString,
    duration_ms: z.number().int().positive().describe("Declared duration of the wait."),
    phase: z.enum(["started", "completed"]),
  })
  .strict();
export type NativeWait = z.infer<typeof NativeWait>;

export const NativeWaitEventFields = {
  native_wait: NativeWait.optional().describe(
    "Set on the status event reporting a native wait of the run's own root turn. The inactivity watchdog pauses from its start for at most its declared duration and resumes at its completion; it is not progress, and no other event extends the pause.",
  ),
};
