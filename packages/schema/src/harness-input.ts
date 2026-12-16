import { z } from "zod/v3";

/** Physical transport evidence, separate from a model's token/context window. */
const InputMeasure = z.object({
  scope: z
    .literal("turn_text")
    .describe("All text input items in one native turn; separate instructions are excluded."),
  unit: z.literal("unicode_scalars"),
  limit: z.number().int().positive().safe(),
  source: z.string().min(1),
});

export const HarnessInputLimit = InputMeasure.extend({
  verified_against: z
    .string()
    .min(1)
    .describe("Native runtime version against which the bound was observed."),
}).describe(
  "Adapter-owned observed input bound, not a predictive refusal or a model-window claim.",
);
export type HarnessInputLimit = z.infer<typeof HarnessInputLimit>;

export const HarnessRequestRefusal = z
  .discriminatedUnion("kind", [
    InputMeasure.extend({
      kind: z.literal("input_too_large"),
      limit: z.number().int().positive().safe().nullable(),
      actual: z.number().int().nonnegative().safe().nullable(),
      native_code: z.string().min(1),
    }),
    z.object({
      kind: z.literal("process_argument_too_large"),
      argument: z.enum(["--rules", "--json-schema"]),
      unit: z.enum(["utf8_bytes", "utf16_code_units"]),
      actual: z.number().int().positive().safe().describe("Argument value size including NUL."),
      limit: z.number().int().positive().safe().describe("Operating system limit including NUL."),
      source: z.enum(["linux_max_arg_strlen", "windows_create_process_w"]),
    }),
    z.object({
      kind: z.literal("vendor_cli_too_old"),
      native_code: z.literal("claude_code_version_too_old"),
      source: z.literal("claude_stdout"),
      binary_path: z.string().min(1).nullable(),
      installed_version: z.string().min(1).nullable(),
    }),
    z.object({
      kind: z.literal("credential_source_unconfirmed"),
      native_code: z.literal("grok_credential_source_unconfirmed"),
      source: z.literal("grok_init"),
      reported_source: z
        .string()
        .max(80)
        .describe("Redacted credential source the vendor's startup frame reported."),
    }),
    z.object({
      kind: z.literal("vendor_not_retryable"),
      source: z.literal("agy_stderr"),
      error_id: z
        .string()
        .min(1)
        .max(128)
        .nullable()
        .describe("The vendor's own error id from the same record, verbatim; null when absent."),
    }),
    z.object({
      kind: z.literal("delivery_unknown"),
      source: z.literal("raw_api_post"),
      reason: z
        .enum([
          "timeout",
          "aborted",
          "network",
          "unreadable_response",
          "http_status",
          "provider_error",
        ])
        .describe(
          "How the attempted POST ended without a usable answer: a timeout, a cancellation by the engine (inactivity watchdog, deadline; a Stop keeps its stopped outcome), a dropped connection, an unreadable answer or one without a choice, a gateway timeout/server error status, or a provider error inside an HTTP 200 answer.",
        ),
      http_status: z
        .number()
        .int()
        .optional()
        .describe("The HTTP status when `reason` is `http_status`."),
    }),
    z.object({
      kind: z.literal("provider_refused"),
      source: z.literal("raw_api_answer"),
      cause: z
        .enum(["explicit_refusal", "content_filter"])
        .describe(
          "How the answer declined: an explicit refusal field or part, or the provider's `content_filter` finish. Provider text is never copied here.",
        ),
    }),
  ])
  .describe(
    "Request refusal that stops retries and account rotation on its harness: a proved local process-argument overflow before launch, vendor-attested input, executable and credential-source causes and an explicit vendor not-retryable verdict, a raw API request carrying native media whose POST was attempted and may have reached the provider without a usable answer (it may have been processed and billed), or a raw API answer that is the provider's explicit refusal instead of the requested patch (its words are the attempt's final message and its usage is kept), each with its own evidence.",
  );
export type HarnessRequestRefusal = z.infer<typeof HarnessRequestRefusal>;

export const HarnessPermissionDenial = z
  .object({
    permission: z.string().min(1),
    source: z.string().min(1),
  })
  .strict()
  .describe(
    "Adapter-attested native tool permission refusal, not a claim inferred from model prose or empty output. Does not grant broader access.",
  );
export type HarnessPermissionDenial = z.infer<typeof HarnessPermissionDenial>;

export const CatalogInputLimit = HarnessInputLimit.extend({
  askPromptBudget: z
    .object({
      shape: z
        .literal("ordinary_initial_attempt")
        .describe(
          "Ordinary ASK initial attempt, including thread-turn continuity; excludes deep-scan and automatic continuation attempts.",
        ),
      engineOverheadMax: z.number().int().nonnegative().safe(),
    })
    .optional(),
});
export type CatalogInputLimit = z.infer<typeof CatalogInputLimit>;
