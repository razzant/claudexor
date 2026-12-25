/** Exact native-try receipts and model attestation, independent of carrier selection. */
import {
  RunContinuityReceipt as RunContinuityReceiptSchema,
  isModelFamilySelector,
  parseModelContextSelector,
  type ContinuityIdentityCheck,
  type HarnessEvent,
  type HarnessRunSpec,
  type RunContinuityReceipt,
} from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";
import { composedSendMismatch } from "./selector-sent-model.js";
import { noteMoveThreadCorrections } from "./continuation-evidence-io.js";
import type { ContinuedTry } from "./inrun-continuity-carrier.js";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";

/** A later flagged resume also deserves a receipt when it was the ordinary
 * first try of a thread turn, rather than a retry or Continue. */
export function consentedResumeReceipt(
  nativeTry: Pick<
    import("./inrun-native-try.js").NativeTry,
    "consentPassed" | "expected" | "started"
  >,
  memory: RunContinuityReceipt["memory"],
  spec: HarnessRunSpec,
): ContinuedTry | null {
  if (!nativeTry.consentPassed || !nativeTry.expected) return null;
  const profileId = spec.credential_profile?.profile_id ?? null;
  return {
    carrier: "native",
    cause: "other",
    memory,
    summarized: false,
    fromProfileId: profileId,
    toProfileId: profileId,
    inputDelivery: nativeTry.started ? "confirmed" : "uncertain",
  };
}

/**
 * The model a continued try's observation is compared with. A `family/<key>`
 * selector is engine vocabulary the vendor never received: it is compared
 * through the listed member this try's own preparation submitted, and without
 * that receipt the comparison stays unknown (null), never a false mismatch. A
 * `context/` selector is compared through its exact expansion once this try
 * submitted it. Anything else is compared as requested, exactly as before.
 */
export function continuityComparedModel(
  requested: string | null,
  submittedNative: string | null,
): string | null {
  const expansion = parseModelContextSelector(requested)?.nativeId;
  if (expansion && submittedNative === expansion) return expansion;
  return isModelFamilySelector(requested) ? submittedNative : requested;
}

/** One try's model evidence: its request, the native id its own preparation
 * submitted and the first observed model, as that try's events carry them. */
export class TryModels {
  private requested: string | null = null;
  private submitted: string | null = null;
  observed: string | null = null;
  /** The listed id the per-spawn gate proved for `observed`, from the SAME
   * event (its account catalog's exact label match); null = no proof. */
  observedCatalogId: string | null = null;
  begin(requested: string | null): void {
    this.requested = requested;
    this.submitted = null;
    this.observed = null;
    this.observedCatalogId = null;
  }
  observe(ev: HarnessEvent): void {
    if (this.observed === null && ev.observed_model) {
      this.observed = ev.observed_model;
      const match = ev.observed_model_catalog_match;
      this.observedCatalogId = match?.label === ev.observed_model ? match.id : null;
    }
    this.submitted ??= ev.processing?.submittedNative || null;
  }
  /** What the observation is compared with (`continuityComparedModel`). */
  get compared(): string | null {
    return continuityComparedModel(this.requested, this.submitted);
  }
  /** A `context/` pair's own verdict, which no label decides
   * (`composedSendMismatch`); undefined for any other request. */
  get composed(): boolean | null | undefined {
    return composedSendMismatch(
      this.requested,
      this.submitted,
      this.observed,
      this.observedCatalogId,
    );
  }
}

/** The receipt of a continued try (per-try model attestation, never borrowed). */
export function continuityReceipt(input: {
  deps: InRunContinuityDeps;
  continued: ContinuedTry;
  tryIndex: number;
  requestedModel: string | null;
  observedModel: string | null;
  /** The catalog-proven id of `observedModel` (same event), compared instead of the label. */
  observedCatalogId?: string | null;
  /** A composed `context/` send's own verdict (`TryModels.composed`), used as is. */
  composed?: boolean | null;
  nativeRejected: boolean;
  identity: ContinuityIdentityCheck;
  reingestedTokens: number | null;
}): RunContinuityReceipt {
  const { deps, continued, requestedModel: requested, observedModel: observed } = input;
  return RunContinuityReceiptSchema.parse({
    tryIndex: input.tryIndex,
    attemptId: deps.attemptId,
    carrier: continued.carrier,
    cause: continued.cause,
    from: {
      runId: continued.from?.runId ?? deps.runId,
      attemptId: continued.from?.attemptId ?? deps.attemptId,
      profileId: continued.fromProfileId,
    },
    to: { profileId: continued.toProfileId },
    workspace: continued.workspace ?? "same_root",
    // A resume store places a history by path and times; what the model was given stays unseen.
    memory:
      continued.memory === "full" &&
      (input.nativeRejected || (continued.carrier === "native" && deps.adapter.resumeStore))
        ? "unknown"
        : continued.memory,
    instructions: "as_sent",
    reingestedTokens: input.reingestedTokens,
    observedModel: observed,
    modelMismatch:
      input.composed !== undefined
        ? input.composed
        : requested !== null && observed !== null
          ? requested !== (input.observedCatalogId ?? observed)
          : null,
    identityCheck: continued.carrier === "packet" ? "not_applicable" : input.identity,
    inputDelivery:
      continued.pendingMove && continued.pendingMove.outcome !== "accepted"
        ? "uncertain"
        : continued.inputDelivery,
    ...(continued.sourceRetirement ? { sourceRetirement: continued.sourceRetirement } : {}),
  });
}

/** Keep the strict nested receipt wire-compatible; engine move disclosures
 * ride the existing open event payload, as do other run diagnostics. */
export function emitContinuedReceipt(
  deps: InRunContinuityDeps,
  continued: ContinuedTry,
  nativeTry: Pick<
    import("./inrun-native-try.js").NativeTry,
    "identity" | "inputTokens" | "models" | "consentPassed"
  >,
  attempt: { tryIndex: number; sessionId: string; nativeRejected: boolean },
): void {
  const move = continued.pendingMove;
  const note = move?.note ?? continued.moveNote;
  if (deps.thread && (move?.outcome === "kept" || move?.outcome === "reversed")) {
    try {
      noteMoveThreadCorrections(deps.runDir);
    } catch {
      /* The complete terminal receipt still carries the disposition. */
    }
  }
  deps.emit("run.continuity", {
    harness_id: deps.adapter.id,
    attempt_id: deps.attemptId,
    // The settled try's own process session joins this receipt to its start.
    session_id: attempt.sessionId,
    ...(nativeTry.consentPassed ? { account_switch_consent: "passed" } : {}),
    ...(move
      ? {
          move_outcome: move.outcome,
          ...(move.stopReason ? { move_stop_reason: move.stopReason } : {}),
          ...(move.note || move.outcome !== "accepted"
            ? {
                move_paths: {
                  sourceBackup: redactSecrets(move.paths.sourceBackup),
                  target: redactSecrets(move.paths.target),
                },
              }
            : {}),
        }
      : {}),
    ...(note
      ? {
          move_note: redactSecrets(note),
          ...(!move ? { move_outcome: "refused" } : {}),
          ...(continued.moveCode ? { move_code: continued.moveCode } : {}),
        }
      : {}),
    receipt: continuityReceipt({
      deps: deps,
      continued,
      tryIndex: attempt.tryIndex,
      requestedModel: nativeTry.models.compared,
      observedModel: nativeTry.models.observed,
      observedCatalogId: nativeTry.models.observedCatalogId,
      composed: nativeTry.models.composed,
      nativeRejected: attempt.nativeRejected,
      identity: nativeTry.identity,
      reingestedTokens: nativeTry.inputTokens,
    }),
  });
}
