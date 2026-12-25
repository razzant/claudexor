import { z } from "zod/v3";
import { Id } from "./primitives.js";

/**
 * Run continuation contract ("continue from the break point"): the serializable
 * DATA shapes shared by the in-run continuation ladder, the `continueFrom` run
 * chain and the thread store's projection. Split out of `harness.ts` for the
 * reason the complexity ratchet exists (INV-124); re-exported through
 * `index.ts`, so every consumer imports it from `@claudexor/schema`.
 *
 * Vocabulary: a CARRIER is how done work reaches the next vendor process; a
 * CAUSE is the typed reason the previous process stopped (copied from the
 * terminal, never inferred from prose); a CAPSULE is the durable per-attempt
 * record of the native vendor session and the concrete file that holds it.
 */

/** Why the previous process stopped. Typed terminal facts only (INV-049). */
export const ResumableCause = z
  .enum([
    "vendor_limit",
    "pool_exhausted",
    "pinned_limit",
    "transport",
    "permission_denied",
    "context_exhausted",
    "turn_limit",
    "wall_clock",
    "cancelled",
    "host_restart",
    "input_required",
    "other",
  ])
  .describe(
    "Typed reason the previous process stopped: a vendor limit (next account eligible), the whole pool spent, a pinned account's limit, an error without a typed cause (`transport`: a crash, an inactivity timeout or a harness-reported error; not proof that a process died or the network failed), a confirmed native tool permission refusal, context exhaustion, the run's max-turns cap, the wall-clock deadline, a cancel, a daemon/host restart, a model that asked for input, or another typed cause.",
  );
export type ResumableCause = z.infer<typeof ResumableCause>;

/** How done work reaches the next vendor process. */
export const ContinuityCarrier = z
  .enum(["native", "native_moved", "packet", "fresh"])
  .describe(
    "Carrier of a continued try: native (the vendor's own session, same account), native_moved (the session file made visible in the next account's store, then resumed there), packet (a fresh session re-grounded by an evidence index), or fresh (nothing to carry — a replay of the original prompt).",
  );
export type ContinuityCarrier = z.infer<typeof ContinuityCarrier>;

/** The carriers a stopped run can still be continued with (never `fresh`). */
export const ResumableCarrier = z
  .enum(["native", "native_moved", "packet"])
  .describe("A continuity representation still available for a stopped run.");
export type ResumableCarrier = z.infer<typeof ResumableCarrier>;

/** Quality of the typed vendor-limit evidence that ended the work. */
export const LimitEvidence = z
  .enum(["window", "unspecified"])
  .describe(
    "window: the vendor named the spent window (a reset instant or a constraint id); unspecified: a typed limit without a window — a bare backoff frame is transport, not a limit.",
  );
export type LimitEvidence = z.infer<typeof LimitEvidence>;

export const ContinuityIdentityCheck = z
  .enum([
    "matched_before_effects",
    "mismatch_before_effects",
    "mismatch_after_possible_effects",
    "not_applicable",
  ])
  .describe(
    "Whether the session id reported by a resumed try was the one requested, judged when the session starts (for example codex thread/resume before turn/start, claude system/init) or from a later frame (an agy result). matched_before_effects: the requested id was reported, which alone does not show that the earlier history was loaded; mismatch_before_effects: another id, with no recorded sign that the try had acted; mismatch_after_possible_effects: another id, and the try may have acted; not_applicable: no resume was requested, no session id was confirmed, or a harness without the continuity capability started a session under another id and reported no mismatch.",
  );
export type ContinuityIdentityCheck = z.infer<typeof ContinuityIdentityCheck>;

export const ContinuityInputDelivery = z
  .enum(["confirmed", "uncertain", "not_applicable"])
  .describe(
    "Whether the predecessor's last input (its turn prompt or an admitted steering message) is known to be in the vendor history: confirmed, uncertain (carried in the notice as a reference to reconcile, never replayed blindly), or not applicable.",
  );
export type ContinuityInputDelivery = z.infer<typeof ContinuityInputDelivery>;

/**
 * ONE durable record per attempt of the native vendor session: written by the
 * orchestrator when `started` reports a native session id (every try, every
 * envelope kind, standalone runs included), re-located after the try settles
 * (the history file can be written after `started`). The holder is the
 * concrete file `locate` found — a session has one holder at a time; a move
 * copies it into the next account's store and retires the source.
 */
export const SessionCapsule = z
  .object({
    harness: Id.describe("Harness that owns the session."),
    nativeSessionId: z.string().min(1).describe("The vendor's own session/thread id."),
    holderProfileId: Id.nullable().describe(
      "Current holder's credential profile ID. Null means no profile ID was recorded; it does not identify the store or payment route.",
    ),
    file: z
      .string()
      .nullable()
      .describe("Absolute path of the located history file (the holder); null until located."),
    mtimeMs: z
      .number()
      .nullable()
      .describe(
        "Modification time of the located file (newest wins on a tie); null until located.",
      ),
    sidecars: z
      .array(z.string())
      .default([])
      .describe(
        "Absolute paths of sibling state a move must carry (claude `<sid>/` tool-results and subagents; codex rollout parts).",
      ),
    cwd: z
      .string()
      .describe("Working directory the session was last started in; `locate` searches from it."),
    requestedModel: z
      .string()
      .nullable()
      .describe("The model the spec requested; null = the harness default."),
  })
  .strict()
  .describe("Durable per-attempt record of the native vendor session and its holder file.");
export type SessionCapsule = z.infer<typeof SessionCapsule>;

/** Harnesses whose CLI answers a missing session with a new, empty one (harness-cursor
 * `resumeStore`), for readers that hold no adapter: the run status. Where an adapter is at
 * hand, its own declaration decides. */
const RESUME_STORE_HARNESSES: ReadonlySet<string> = new Set(["cursor"]);

/** Whether a harness resumes a session only from the history file its capsule names: without
 * one, a continuation starts a new session. */
export function resumeNeedsRecordedFile(harnessId: string): boolean {
  return RESUME_STORE_HARNESSES.has(harnessId);
}

/**
 * Terminal block of a run whose WORK is unfinished and can be continued:
 * present on non-success lifecycles and on `succeeded` runs whose work state
 * is `needs_input`/`incomplete`. Decided by the work outcome, never by the
 * lifecycle word alone. `resetsAt` comes only from a vendor window signal.
 */
export const RunResumable = z
  .object({
    cause: ResumableCause,
    resetsAt: z
      .string()
      .nullable()
      .describe(
        "When the spent vendor window reopens, only from a vendor signal; never fabricated.",
      ),
    limitWindow: z
      .string()
      .nullable()
      .describe(
        "The vendor's own name for the spent window (e.g. five_hour, seven_day_opus), when known.",
      ),
    limitEvidence: LimitEvidence.nullable(),
    carriers: z
      .array(ResumableCarrier)
      .describe(
        "Continuity representations still available (NOT quota readiness; readiness is described by the limit facts).",
      ),
    limitCode: z
      .string()
      .nullable()
      .describe("The typed vendor limit code that ended the work, when any."),
    session: z
      .object({
        harness: Id,
        nativeSessionId: z.string().min(1),
        holderProfileId: Id.nullable(),
      })
      .nullable()
      .describe(
        "The native session that carried the work, when one is on record; a continuation resumes it only while `carriers` lists a native one.",
      ),
    workspace: z
      .object({
        kind: z.enum(["in_place", "retained_envelope", "none"]),
        root: z.string().nullable(),
      })
      .describe("Where the stopped work's tree is: the live root, a retained envelope, or gone."),
  })
  .strict()
  .describe(
    "Terminal facts of a stopped run that can be continued: cause, limit evidence, available carriers, the native session and the workspace.",
  );
export type RunResumable = z.infer<typeof RunResumable>;

/** Per-try receipt of a continued try (event `run.continuity`). */
export const RunContinuityReceipt = z
  .object({
    tryIndex: z
      .number()
      .int()
      .nonnegative()
      .describe("Native try within the attempt; joins the receipt to its try."),
    attemptId: Id,
    carrier: ContinuityCarrier,
    cause: ResumableCause,
    from: z.object({
      runId: Id,
      attemptId: Id,
      profileId: Id.nullable(),
    }),
    to: z.object({ profileId: Id.nullable() }),
    workspace: z
      .enum(["same_root", "different_root"])
      .describe("Whether the continued try runs in the predecessor's execution root."),
    memory: z
      .enum(["full", "partial", "unknown"])
      .describe(
        "Its own fact: a native resume carries the whole history (full), or unknown when only its file's place and times could be checked; a packet re-brief is partial; a native resume that lost history (e.g. a rejected compacted item) is partial/unknown.",
      ),
    instructions: z
      .enum(["as_sent", "vendor_snapshot"])
      .describe(
        "as_sent: the successor's instructions equal the predecessor's; vendor_snapshot: they differ, and the vendor may resend its recorded system prompt instead (claude records it on the first request).",
      ),
    reingestedTokens: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .describe("Input + cache-creation tokens of the first resumed request, when known."),
    observedModel: z
      .string()
      .nullable()
      .describe("THIS try's attested model (never borrowed from another try)."),
    modelMismatch: z.boolean().nullable(),
    identityCheck: ContinuityIdentityCheck,
    inputDelivery: ContinuityInputDelivery,
    sourceRetirement: z
      .enum(["retired", "not_confirmed"])
      .optional()
      .describe(
        "Source-copy retirement evidence after a native move: retired (the adapter removed the source copy) or not_confirmed (retirement was not established). Absent = no retirement evidence for this try.",
      ),
  })
  .strict()
  .describe("Receipt of one continued try: carrier, cause, accounts, memory, model attestation.");
export type RunContinuityReceipt = z.infer<typeof RunContinuityReceipt>;
