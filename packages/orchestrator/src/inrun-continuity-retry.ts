/** Carrier-neutral retry specs. A fresh replay and a carried try use different evidence gates. */
import { HarnessRunSpec as HarnessRunSpecSchema, type ResumableCause } from "@claudexor/schema";
import { emitTransientRetryPlan } from "./laneStreamEvents.js";
import { transientRetryDelayMs } from "./runSupport.js";
import { replayed } from "./inrun-continuity-answers.js";
import type { LimitEvidenceState } from "./inrun-continuity-carrier.js";
import type { AfterTryVerdict, InRunContinuityDeps, TryFacts } from "./inrun-continuity-types.js";
import { nonRotatingTypedLimitError } from "./quota-refusal-scope.js";
import { endingRefusal, retrySignal } from "./transientClassify.js";
import { noteRefusedBeforeProgress } from "./pre-progress-refusal.js";
import { inRunRotationArgs } from "./rotation-predicate.js";

export function noteStoppedTry(deps: InRunContinuityDeps, facts: TryFacts): void {
  if (deps.rotationEnabled && !facts.telemetry.contextExhausted)
    noteRefusedBeforeProgress({
      ...inRunRotationArgs(facts, false),
      spec: facts.runSpec,
      pinned: deps.pinned,
      notePreProgressRefusal: () => facts.refusal?.note(),
    });
}

export function resolveTryLimit(limit: LimitEvidenceState | null, facts: TryFacts) {
  return (
    limit ??
    (facts.sawTypedLimit && facts.lastLimit ? { ...facts.lastLimit, constraintId: null } : null)
  );
}

export function agyActionableLimit(
  deps: InRunContinuityDeps,
  limit: LimitEvidenceState | null,
  facts: TryFacts,
) {
  const observed = resolveTryLimit(limit, facts);
  return (
    deps.adapter.id === "agy" && Boolean(observed?.resetsAt || observed?.reopening === "unknown")
  );
}

export function nonRotatingTryLimit(
  deps: InRunContinuityDeps,
  { runSpec }: TryFacts,
  limit: LimitEvidenceState | null,
  afterProgress: boolean,
) {
  const harness = deps.adapter.id;
  return nonRotatingTypedLimitError({
    harness,
    profile: runSpec.credential_profile ?? null,
    defaultRouteWasVendorNative: deps.defaultRouteWasVendorNative,
    policy: deps.policy,
    pinned: deps.pinned,
    policyTerminal: harness === "agy",
    model: runSpec.model_hint,
    limit,
    afterProgress,
  });
}

/** Keep the login whose final refusal ended this try out of its chain's later choices. */
export function noteRefusedLogin(
  { route }: InRunContinuityDeps,
  { runSpec, newTransients }: TryFacts,
): void {
  const login = runSpec.credential_profile?.profile_id;
  if (login && endingRefusal(newTransients)) route?.refusedLogins?.add(login);
}

/** What a try that no other account took over ended on, before any work: a
 * refused login is no transport failure. */
export function preProgressCause(facts: TryFacts): ResumableCause {
  if (facts.sawTypedLimit) return "vendor_limit";
  return endingRefusal(facts.newTransients) ? "other" : "transport";
}

export async function legacyTransientRetry(
  deps: InRunContinuityDeps,
  facts: TryFacts,
  limit: LimitEvidenceState | null,
): Promise<AfterTryVerdict> {
  if (
    !facts.sawRetryable ||
    !facts.rawDeliverableEmpty ||
    limit?.reopening === "unknown" ||
    facts.nativeTry >= deps.retryPolicy.maxRetries
  )
    return { kind: "break" };
  const delayMs = emitTransientRetryPlan(
    (t, p) => deps.emit(t, p),
    deps.adapter.id,
    deps.attemptId,
    facts.telemetry,
    facts.nativeTry,
    deps.retryPolicy,
  );
  const spec = HarnessRunSpecSchema.parse({
    ...facts.runSpec,
    session_id: deps.newSessionId(),
    resume_session_id: facts.runSpec.resume_session_id ?? null,
    extra: { ...facts.runSpec.extra },
  });
  return { kind: "continue", spec: await replayed(deps, spec), delayMs };
}

export function transportRetry(
  deps: InRunContinuityDeps,
  facts: TryFacts,
  limit: LimitEvidenceState | null,
  retryIndex: number,
) {
  const spec = HarnessRunSpecSchema.parse({
    ...facts.runSpec,
    session_id: deps.newSessionId(),
    extra: { ...facts.runSpec.extra },
  });
  const delayMs = transientRetryDelayMs(
    retrySignal(facts.newTransients)?.retryDelayMs ?? limit?.retryDelayMs ?? null,
    deps.retryPolicy,
    retryIndex,
  );
  return { spec, delayMs };
}
