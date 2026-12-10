import { z } from "zod/v3";

/** Closed adapter- and engine-owned classification of a model failure. */
export const ModelFailureCause = z
  .enum([
    "overload",
    "server_error",
    "rate_limit",
    "quota",
    "auth",
    "billing",
    "capability",
    "content_refusal",
    "context_overflow",
    "bad_request",
    "transport_not_delivered",
    "transport_unknown",
    "unknown",
  ])
  .describe("Adapter- and engine-owned failure cause; never inferred from display prose.");
export type ModelFailureCause = z.infer<typeof ModelFailureCause>;

export const ModelFailureScope = z
  .enum(["request", "account", "model", "provider", "unknown"])
  .describe("What layer the failure applies to when proven; unknown when uncertain.");
export type ModelFailureScope = z.infer<typeof ModelFailureScope>;

export const ModelFailureGeneration = z
  .enum(["not_started", "started", "unknown"])
  .describe("Whether provider generation had started before the failure settled.");
export type ModelFailureGeneration = z.infer<typeof ModelFailureGeneration>;

/** Typed failure fact carried additively under `ControlProblem.context.failure`. */
export const ModelFailureFact = z
  .object({
    cause: ModelFailureCause,
    scope: ModelFailureScope,
    generation: ModelFailureGeneration,
    retryAfterMs: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        "Finite nonnegative vendor pacing delay in milliseconds, anchored once at the physical response; never a quota reset.",
      ),
    otherCleanAccountsAvailable: z
      .boolean()
      .optional()
      .describe(
        "Auto-mode snapshot after recording this failure: whether another distinct eligible subscription account with no live mark or quota/auth block remains.",
      ),
  })
  .strict()
  .describe("Adapter- and engine-owned typed classification of a model failure.");
export type ModelFailureFact = z.infer<typeof ModelFailureFact>;

/** Machine-readable RFC-9457-style control-plane error details. */
export const ControlProblem = z
  .object({
    code: z.string().min(1),
    message: z.string(),
    retryable: z.boolean(),
    fieldErrors: z.record(z.string(), z.array(z.string())).default({}),
    requiredActions: z.array(z.string().min(1)).default([]),
    evidenceRefs: z.array(z.string().min(1)).default([]),
    context: z
      .record(z.string(), z.unknown())
      .default({})
      .describe("Typed route-specific recovery context; never a duplicate error message."),
  })
  .strict();
export type ControlProblem = z.infer<typeof ControlProblem>;
