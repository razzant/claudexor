import { z } from "zod/v3";

const Tokens = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** Why a generation kept the client's ordinary window. The `_late` values name the
 * answer that was not read in time; everything without a value of its own is
 * `not_established`. */
const DefaultReason = z.enum([
  "settings_late",
  "session_late",
  "default_model_late",
  "model_list_late",
  "explicit_window",
  "no_longer_window",
  "not_established",
]);

/** A physical native generation's request and observation; neither stands in for the other. */
export const NativeContextWindowFields = {
  native_context_window: z
    .object({
      requested_tokens: Tokens.nullable().describe(
        "Raw context-window override confirmed by a local write or matching native RPC reply; null if no override dispatch was confirmed.",
      ),
      observed_tokens: Tokens.nullable().describe(
        "Usable model window reported by the native client on the current root turn, or null if unknown.",
      ),
    })
    .strict()
    .optional(),
  // A sibling, not a member: released readers reject an unknown key inside the
  // strict receipt and drop one beside it.
  native_context_window_default_reason: DefaultReason.optional().describe(
    "Why Claudexor requested no longer window: settings_late, session_late, default_model_late and model_list_late name the answer not read in time; explicit_window means the settings already name a size; no_longer_window means the model announces none; not_established covers every other case. Absent when one was requested, when the run ended before the choice, or when unreported.",
  ),
};
