/** A rejected resume is not a failed send. Only the adapter can establish both
 * non-dispatch and absence in the store that actually served this try. */
import { abortSignalFromSpec, RESUME_SESSION_MISSING } from "@claudexor/core";
import type { HarnessRunSpec } from "@claudexor/schema";
import type { AttemptTelemetry } from "./attemptTelemetry.js";
import { rejectThreadSession, takeTurnOver } from "./inrun-continuity-thread.js";
import type { AfterTryVerdict, InRunContinuityDeps, TryFacts } from "./inrun-continuity-types.js";
import { emitMoveCustodyStatus } from "./laneStreamEvents.js";
import type { RunInput } from "./orchestrator.js";
import type { TurnContinuity } from "./prompt-framing.js";
import { TYPED_REFUSALS } from "./rotation-predicate.js";
import { tryFailures } from "./transientClassify.js";

/** A partial workspace capture and work from an earlier try cannot confirm
 * this send. Only a started turn with its own progress can continue on error. */
export function settleRecoverySend(facts: TryFacts, accepted: string): AfterTryVerdict | null {
  const { telemetry, markers } = facts;
  if (!telemetry.recoverySend) return null;
  const progressed =
    markers.sawSessionStart && (accepted.length > 0 || telemetry.recoverySend.sawRootProgress);
  if (progressed) telemetry.recoveryTurn = "progressed";
  if (
    progressed ||
    !facts.harnessErrored ||
    facts.sawTypedLimit ||
    facts.newTransients.some((failure) => TYPED_REFUSALS.has(failure.category))
  ) {
    delete telemetry.recoverySend;
    return null;
  }
  const reason = markers.sawSessionStart
    ? "The turn started, but its progress is unknown."
    : "Delivery of this turn is unconfirmed.";
  return {
    kind: "terminal",
    error: new ThreadRecoveryError(
      `${reason} Check the run result and any file changes before continuing.`,
      facts.originalError,
    ),
  };
}

/** Ask's fallback repeats the request. Convergence revises work already done. */
export function stopsThreadReplay(
  t: AttemptTelemetry,
  next: "fallback" | "repair" = "fallback",
): boolean {
  const replay = next === "fallback" && t.recoveryTurn === "progressed";
  return !!(t.missingResume || t.recoverySend || t.recoveryTurn === "packet_failed" || replay);
}

function unsent(spec: HarnessRunSpec, telemetry: AttemptTelemetry): boolean {
  const missing = telemetry.missingResume;
  const markers = telemetry.outputMarkers;
  return (
    spec.auth_preference !== "api_key" &&
    spec.credential_profile?.credential_kind !== "api_key" &&
    missing?.tryId === spec.session_id &&
    missing.sessionId === spec.resume_session_id &&
    missing.profileId === (spec.credential_profile?.profile_id ?? null) &&
    !markers.sawSessionStart &&
    !markers.sawAgentProgress &&
    !markers.fileChanges &&
    !telemetry.requestRefusal &&
    !telemetry.billingRefused &&
    !telemetry.contextExhausted &&
    !telemetry.turnLimitReached &&
    !telemetry.delegationBelt.failed &&
    !tryFailures(telemetry).length &&
    !abortSignalFromSpec(spec)?.aborted
  );
}

/** Keep the decision and remedy together within the CLI's attempt preview. In a pool of
 * planners the next one may still get the request, so the remedy waits for that. */
function nextTurn(telemetry: AttemptTelemetry, pool = false): string {
  const reason = "The saved local chat is missing. No message was sent";
  const action = "Send a new message in this thread";
  if (telemetry.missingResume?.defer)
    return `${reason}. Windows could not confirm that the whole process tree stopped. ${action}.`;
  return pool
    ? `${reason} to this planner. ${action} if no other planner answers.`
    : `${reason}. ${action} to continue from its recorded turns.`;
}

/** The recovery decision and next step lead the native diagnostic. */
export class ThreadRecoveryError extends Error {
  readonly category = "harness_error";
  readonly nextActions: string[];

  constructor(notice: string, diagnostic?: string | null) {
    super(diagnostic ? `${notice} ${diagnostic}` : notice);
    this.nextActions = [notice];
  }

  /** Each fresh launch during recovery needs its own whole-thread packet,
   * including a new account or Ask's fallback after a failed launch. */
  static packetError(
    telemetry: AttemptTelemetry,
    record: TurnContinuity | null | undefined,
    diagnostic?: string | null,
  ): ThreadRecoveryError | null {
    if (record?.whole && record.told?.kind === "packet" && !record.degraded) return null;
    telemetry.recoveryTurn = "packet_failed";
    return new ThreadRecoveryError(
      "Could not restore the recorded thread. No further message was sent. Open diagnostics and check events.jsonl for a session.continuity error.",
      diagnostic,
    );
  }
}

/** Before work, an ordinary account switch can still proceed with a disclosed
 * packet failure. A missing-chat recovery must stop on that failure. */
export async function rotatedTry(
  deps: InRunContinuityDeps,
  facts: TryFacts,
  next: HarnessRunSpec,
): Promise<AfterTryVerdict> {
  const spec = await takeTurnOver(deps, next);
  const error =
    facts.telemetry.recoveryTurn === "pending" &&
    ThreadRecoveryError.packetError(facts.telemetry, deps.framing?.record, facts.originalError);
  return error ? { kind: "terminal", error } : { kind: "continue", spec, delayMs: 0 };
}

/** Plan permits one native try. Leave that try failed and invalidate only
 * the exact rejected binding, so a later turn receives the conversation. */
export function deferMissingPlanSession(
  input: RunInput,
  harness: string,
  spec: HarnessRunSpec,
  telemetry: AttemptTelemetry,
  error: string | null,
): string | null {
  if (!error || input.signal?.aborted || !unsent(spec, telemetry)) return null;
  rejectThreadSession(input, harness, spec);
  if (!telemetry.missingResume?.defer) telemetry.resumeSettled = true;
  return nextTurn(telemetry, input.harnesses?.length !== 1);
}

/** Agent and Ask use the ordinary attempt loop and all its admission gates.
 * Build a whole-thread packet without a model call. Only a new session that
 * actually works or answers replaces the old binding (observeThreadSession). */
export async function recoverMissingThread(
  deps: InRunContinuityDeps,
  facts: TryFacts & { singleNativeTry?: true },
): Promise<AfterTryVerdict> {
  const { thread, framing } = deps;
  const { runSpec, telemetry } = facts;
  if (
    facts.nativeTry !== 0 ||
    !thread ||
    deps.seed ||
    facts.answer.machineText() ||
    facts.sawTypedLimit ||
    (facts.refusal && !facts.refusal.current()) ||
    !unsent(runSpec, telemetry)
  )
    return { kind: "break" };
  // With no named account Auto could elect a different source on another launch.
  if (
    telemetry.missingResume?.defer ||
    facts.singleNativeTry ||
    runSpec.extra["singleNativeDispatch"] === true ||
    (!runSpec.credential_profile && runSpec.auth_preference !== "subscription")
  ) {
    thread.rejectResume?.(runSpec);
    return {
      kind: "terminal",
      error: new ThreadRecoveryError(nextTurn(telemetry), facts.originalError),
    };
  }
  const spec = await takeTurnOver(deps, { ...runSpec, resume_session_id: null });
  if (abortSignalFromSpec(runSpec)?.aborted || (facts.refusal && !facts.refusal.current()))
    return { kind: "break" };
  const error = ThreadRecoveryError.packetError(telemetry, framing?.record, facts.originalError);
  if (error) return { kind: "terminal", error };
  emitMoveCustodyStatus(
    deps.emit,
    deps.adapter.id,
    "The saved local chat is missing. Starting a new session on this account with the recorded thread.",
    { code: RESUME_SESSION_MISSING },
    deps.attemptId,
  );
  return { kind: "continue", spec, delayMs: 0 };
}
