import { z } from "zod/v3";
import { CaptureChangeInventory } from "./capture-inventory.js";
import { HarnessRequestRefusal } from "./harness-input.js";
import { RawContextShortfall } from "./raw.js";
import { HarnessFailureCategory } from "./telemetry.js";

export const CLAUDE_RESUME_JOURNAL_UNAVAILABLE = "claude_native_resume_journal_unavailable";

/**
 * The typed run-failure contract, split out of `control.ts` for the reason the
 * complexity ratchet exists (INV-124): `control.ts` is the file every new
 * control-surface field lands in, and this family — the failure sub-code plus
 * the `RunFailure` record that carries it — is a self-contained unit with its
 * own consumers (budget classifier, quota refusal, CLI/MCP projections).
 * Re-exported through `index.ts` like the other `control-*` splits, so every
 * caller keeps importing it from `@claudexor/schema`.
 */
export const RunFailureCode = z
  .enum([
    "finite_zero",
    "hard_cap",
    "estimate_headroom",
    "unknown_paid_in_flight",
    "budget_overshoot",
    "cost_unverifiable",
    "delegation_child_drain_timeout",
    "subscription_window_exhausted",
    /* The WHOLE credential pool of a harness is blocked (every rotation
     * candidate spent/cooling/ineligible, the current subject included), so a
     * limit-triggered or structural failover has nowhere to go. resetsAt folds
     * the EARLIEST known release inside the pool — the first instant any
     * member reopens — or null when any member's reset is unknown. */
    "credential_pool_exhausted",
    "input_too_large",
    "process_argument_too_large",
    /* A raw-api packet refused before its request was sent (#147): a project
     * mandatory file is missing/unreadable/sensitive or absent from the bound
     * base tree, or the mandatory content cannot fit the model's KNOWN window. */
    "raw_context_mandatory_unavailable",
    "raw_context_exceeds_window",
    /* An explicit model whose authoritative live catalog read found no usable
     * credential or had it rejected (HTTP 401/403): refused with that typed
     * cause, never reported as absent. Other failed reads forward the model
     * unverified on the same key (#393, owner decision A). */
    "model_catalog_unavailable",
    /* A route whose request must name a model (#395) has no run, saved or
     * instance choice: nothing was sent, and no other model or route stands in. */
    "model_selection_required",
    /* The local journal could not land the launch record. No native resume was sent. */
    CLAUDE_RESUME_JOURNAL_UNAVAILABLE,
    /* A raw patch, or the evidence it needs, the engine refused (#551). The code
     * names what is wrong, never whether a request was sent or paid: a patch
     * intent without its packet is refused before any request, the others after
     * an answer. The attempt's own usage evidence says what was sent, and the
     * category says who can repair it. */
    "raw_patch_requires_isolation",
    "raw_patch_missing_evidence",
    "raw_patch_digest_mismatch",
    "raw_patch_base_mismatch",
    "raw_patch_path_traversal",
    "raw_patch_outside_scope",
    "raw_patch_stale_preimage",
    "raw_patch_binary_unsupported",
    "raw_patch_truncated",
    "raw_patch_apply_failed",
    "vendor_cli_too_old",
    /* The vendor's own startup frame reported a credential source other than
     * the session login a subscription route requires (Grok `apiKeySource`). */
    "credential_source_unconfirmed",
    /* The vendor's own machine record of the failed request marked it not
     * retryable (Antigravity's stderr `AGY_ERROR` line, `retryable: false`):
     * no retry, continuation or account rotation follows. */
    "vendor_not_retryable",
    /* Required native media refused before the run's media request. */
    "native_attachment_unavailable",
    /* Attempted delivery of native media without a usable answer; may have been
     * processed and billed. It is not re-sent automatically. */
    "delivery_unknown",
    /* An explicit provider refusal (raw API `refusal` / `content_filter` or
     * Claude CLI stdout terminal `stop_reason: "refusal"`): an answer, not a
     * transport failure, so no later round, retry or account repeats the
     * request. Raw API keeps its words in `final/retained-output.md`; Claude
     * stdout demotes refusal prose to a status event and requires failure-code
     * vocabulary 4 for full `requestRefusal` details. */
    "provider_refused",
    /* Active scoped-HOME/evidence refusals plus the historical confinement
     * decoder code. Attempt-loop failures must be listed here or
     * `declaredFailure` drops them to `code: null` and the terminal states less
     * than the thrower knew. See docs/DELEGATED_CONFINEMENT.md. */
    "delegated_home_unavailable",
    "delegated_confinement_unavailable",
    "delegated_evidence_incomplete",
    "access_profile_incompatible",
    "auxiliary_writable_roots_unsupported",
    "retired_access_profile",
    /* run-deadline/1: the server-enforced deadline passed before the run started. Only a
     * reader that sends X-Claudexor-Capabilities: 1 is answered this code; any other reads
     * it as null (a released client drops the whole RunFailure on it). */
    "run_deadline_expired",
  ])
  .describe(
    "Machine-readable failure sub-code within a RunFailure category, including historical delegated-run failures and active access-profile refusals.",
  );
export type RunFailureCode = z.infer<typeof RunFailureCode>;

/** Request header declaring the failure vocabulary the reader decodes. */
export const CONTROL_FAILURE_CODES_HEADER = "x-claudexor-failure-codes";
export const CONTROL_FAILURE_CODES_VERSION = "4";
export type FailureCodesVersion = "1" | "2" | "3" | "4";

export function readFailureCodesVersion(value: unknown): FailureCodesVersion | undefined {
  return value === "1" || value === "2" || value === "3" || value === CONTROL_FAILURE_CODES_VERSION
    ? value
    : undefined;
}

/** The failure codes, each also a `requestRefusal` kind, a reader without
 * `CONTROL_FAILURE_CODES_HEADER: 1` or later is answered as code null and no refusal. */
export const POST_6_6_4_FAILURE_CODES: ReadonlySet<string> = new Set([
  "delivery_unknown",
  "provider_refused",
  "process_argument_too_large",
]);

/** Run detail, history and route health use the same closed-vocabulary projection. */
export function knowsFailureCode(code: string, version?: FailureCodesVersion): boolean {
  if (code === "native_attachment_unavailable")
    return version === "3" || version === CONTROL_FAILURE_CODES_VERSION;
  if (code === CLAUDE_RESUME_JOURNAL_UNAVAILABLE)
    return version === "2" || version === "3" || version === CONTROL_FAILURE_CODES_VERSION;
  return version !== undefined || !POST_6_6_4_FAILURE_CODES.has(code);
}

/** A vendor's OWN typed failure, forwarded as evidence. `code` is opaque: no
 * consumer of this evidence may branch on its value; retry, rotation, cooldown
 * and credential verdicts never read it. Only the adapter that read the native
 * record may also translate a native code it knows into a typed signal on the
 * same event (Codex `usage_limit_exceeded` → `rate_limit.reopening: unknown`),
 * and decisions read that signal. `source` is an open vocabulary rather than
 * an enum because every surface projects the whole `RunFailure` parse-or-null:
 * a closed member list would make an older client drop the entire failure
 * record the day a second producer appears. */
export const VendorFailureEvidence = z
  .object({
    code: z
      .string()
      .min(1)
      .max(128)
      .nullable()
      .describe(
        "The vendor's own machine-readable failure code, verbatim; null when the vendor recorded an error without one.",
      ),
    message: z
      .string()
      .max(4000)
      .nullable()
      .describe(
        "The vendor's own words from the same record, verbatim (redacted); null when absent.",
      ),
    source: z
      .string()
      .min(1)
      .max(64)
      .describe(
        "Evidence channel the code was read from (codex: `codex_rollout`). An open vocabulary: consumers display it, never branch on it.",
      ),
  })
  .describe(
    "Vendor-typed failure evidence read from a vendor-owned machine-readable record, never parsed from prose.",
  );
export type VendorFailureEvidence = z.infer<typeof VendorFailureEvidence>;

/** Capture evidence is separate from native harness failure and never inferred from prose. */
export const WorkspaceCaptureFailure = z.object({
  code: z.enum([
    "capture_output_exceeded",
    "capture_output_incomplete",
    "capture_preview_truncated",
    "capture_space_insufficient",
    "capture_git_stalled",
    "capture_git_signal",
    "capture_read_failed",
    "capture_object_missing",
    "capture_failed",
  ]),
  message: z.string(),
  causeCode: z.string().optional(),
  bufferBudgetBytes: z.number().int().nonnegative().optional(),
  stream: z.enum(["stdout", "stderr"]).optional(),
  drain: z.literal("truncated").optional(),
  requiredBytes: z.number().int().nonnegative().optional(),
  availableBytes: z.number().int().nonnegative().optional(),
  signal: z.string().max(32).optional(),
  stallMs: z.number().int().nonnegative().optional(),
  cleanup: z.object({ code: z.string().nullable(), message: z.string() }).optional(),
  inventory: CaptureChangeInventory.optional(),
});
export type WorkspaceCaptureFailure = z.infer<typeof WorkspaceCaptureFailure>;

/** One actual execution try that ended in an error, attributed to the account it
 * ran on. Diagnostic evidence only: retry, rotation and routing never read it,
 * and a selected successor that never started has no row. */
export const PoolAttemptFailure = z
  .object({
    lastVendorError: z
      .string()
      .max(1000)
      .optional()
      .describe("Last vendor diagnostic line, bounded and redacted; never classified."),
    harnessId: z.string().min(1).describe("Harness the try ran on."),
    profileId: z
      .string()
      .nullable()
      .describe("Account row the try ran on; null = the harness default route."),
    profileDisplayName: z
      .string()
      .nullable()
      .describe("The row's display name at try time (redacted); null for the default route."),
    requestedModel: z
      .string()
      .nullable()
      .describe("Model the try asked for; null = the harness default model."),
    attemptId: z.string().min(1).describe("Attempt the try belongs to."),
    tryIndex: z.number().int().nonnegative().describe("Zero-based try index within the attempt."),
    observedAt: z
      .string()
      .datetime({ offset: true })
      .describe("When the try's first error was observed."),
    phase: z
      .enum(["pre_start", "pre_progress", "after_progress"])
      .describe(
        "How far the try got: before a typed session start, after start but before agent progress, or after progress.",
      ),
    category: HarnessFailureCategory.describe(
      "Typed failure category of the try; untyped errors are unknown_harness_error.",
    ),
    error: z
      .string()
      .describe("The try's own error text with its original wording and whitespace, redacted."),
    vendorFailure: VendorFailureEvidence.nullable().describe(
      "The vendor's own typed failure for this try, when the adapter attached one.",
    ),
  })
  .describe("Per-try account attribution of a failed execution try (diagnostic evidence only).");
export type PoolAttemptFailure = z.infer<typeof PoolAttemptFailure>;

/** Admission can also refuse a protected account when its week is unknown. */
export const QuotaRefusalBasis = z.enum(["owner_reserve", "provider_window", "provider_cooldown"]);
export type QuotaRefusalBasis = z.infer<typeof QuotaRefusalBasis>;

export const QuotaRefusal = z
  .object({
    basis: QuotaRefusalBasis.describe(
      "owner_reserve means usage reached the harness or account reserve, or a current reading could not confirm the account's weekly reserve (constraintId and usedRatio are null). provider_window means the provider reports a spent window. provider_cooldown means a provider rate-limit cooldown is in force.",
    ),
    constraintId: z.string().nullable().describe("The refusing quota window, when known."),
    usedRatio: z.number().min(0).max(1).nullable().describe("Its observed usage, when known."),
    threshold: z
      .number()
      .nullable()
      .describe(
        "Usage ratio at the cutoff, or null if no threshold applied. This is the harness headroom_threshold or (100 - weekly_keep_percent) / 100 for an account's weekly reserve, even when weekly usage is unknown.",
      ),
  })
  .describe(
    "Machine-readable basis of a quota-admission refusal; it is not an authentication or billing verdict.",
  );
export type QuotaRefusal = z.infer<typeof QuotaRefusal>;

/** The typed category axis of a run failure, shared by the failure record and
 * the route-health groups that count failures by it. Described at each use. */
export const RunFailureCategory = z.enum([
  "validation",
  "project",
  "auth",
  "harness_unavailable",
  "harness_error",
  "config_error",
  "budget",
  "policy",
  "cancelled",
  "internal",
  "unknown",
]);
export type RunFailureCategory = z.infer<typeof RunFailureCategory>;

export const RunFailure = z
  .object({
    lastVendorError: z.string().max(1000).nullable().optional(),
    requestRefusal: HarnessRequestRefusal.optional(),
    rawContextShortfall: RawContextShortfall.optional().describe(
      "Typed sizes behind code raw_context_exceeds_window: the window, the request's parts and every mandatory file, so surfaces never read them from safeMessage.",
    ),
    captureFailure: WorkspaceCaptureFailure.optional(),
    phase: z.string().default("unknown").describe("Pipeline phase where the failure happened."),
    category: RunFailureCategory.default("unknown").describe(
      "Typed failure category (validation, project, auth, harness, config, budget, policy, cancelled, internal, unknown). config_error is a settings/routing misconfiguration (e.g. quality routing with no comparable tier), corrected by changing configuration, not by re-auth or waiting for a harness.",
    ),
    code: RunFailureCode.nullable()
      .default(null)
      .describe(
        "Machine-readable failure sub-code within the category; null when the category alone is sufficient. Surfaces choose remediation from this, never by parsing safeMessage.",
      ),
    harnessId: z
      .string()
      .nullable()
      .default(null)
      .describe("Harness involved in the failure, when known."),
    attemptId: z
      .string()
      .nullable()
      .default(null)
      .describe("Attempt involved in the failure, when known."),
    safeMessage: z.string().describe("Redacted human-readable failure message."),
    rawDetailRef: z
      .string()
      .nullable()
      .default(null)
      .describe("Artifact path holding the raw (redacted) failure detail."),
    logRefs: z
      .array(z.string())
      .default([])
      .describe("Log artifact paths relevant to the failure."),
    eventRefs: z
      .array(z.string())
      .default([])
      .describe("Event references relevant to the failure."),
    runDir: z.string().nullable().default(null).describe("Run artifact directory."),
    /** STRUCTURAL reset time. A refusal that only says "resets 2026-08-02T…"
     * inside safeMessage forces every caller to parse prose to decide when to
     * come back — the thing typed contracts exist to prevent. */
    resetsAt: z
      .string()
      .datetime({ offset: true })
      .nullable()
      .default(null)
      .describe(
        "When the refused window reopens (a spent subscription quota window), or null when the failure has no such time. Callers schedule a retry off this field, never off safeMessage.",
      ),
    quotaRefusal: QuotaRefusal.optional().describe(
      "Present when quota admission or a typed provider limit refused the account: with code subscription_window_exhausted it separates the owner's saved reserve from provider exhaustion; with a null code the provider refused usage and no reopening time is known, so no timer is implied. Absent on other failures and on records written before this field existed.",
    ),
    credentialReadiness: z
      .object({
        state: z.literal("unknown"),
        retryable: z.literal(true),
      })
      .optional()
      .describe(
        "A login readiness check was inconclusive; retry can check again. This is neither a quota refusal nor a promise of a reopening time.",
      ),
    attemptIsAuthor: z
      .literal(true)
      .optional()
      .describe(
        "Present when attemptId names the attempt whose own failure this record states. Several failed candidates or scouts name no author (attemptId null; rawDetailRef and eventRefs stay the diagnostic links). Absent on records written before this field existed: readers bind their attemptId to a route only when it is the run's sole recorded attempt.",
      ),
    vendorFailure: VendorFailureEvidence.nullable()
      .default(null)
      .describe(
        "The vendor's own typed failure for the attempt this record speaks for, or null when no vendor-typed evidence exists (every harness without such a channel, and any unreadable record). Facts only: carries no remedy.",
      ),
    poolAttempts: z
      .array(PoolAttemptFailure)
      .default([])
      .describe(
        "Every failed execution try in order, each with its own account and error text; empty when no try failed (and for records written before this field existed).",
      ),
    nextActions: z.array(z.string()).default([]).describe("Suggested operator next actions."),
  })
  .describe(
    "Typed failure record for a run: phase, category, evidence references, and suggested next actions.",
  );
export type RunFailure = z.infer<typeof RunFailure>;
