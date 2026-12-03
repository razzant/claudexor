import { z } from "zod/v3";

const Tokens = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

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
};
