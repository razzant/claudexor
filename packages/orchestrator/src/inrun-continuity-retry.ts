/** Carrier-neutral retry specs. A fresh replay and a carried try use different evidence gates. */
import { HarnessRunSpec as HarnessRunSpecSchema } from "@claudexor/schema";
import { emitTransientRetryPlan } from "./laneStreamEvents.js";
import { transientRetryDelayMs } from "./runSupport.js";
import type { LimitEvidenceState } from "./inrun-continuity-carrier.js";
import type { ContinuityResult } from "./continuity.js";
import type { AfterTryVerdict, InRunContinuityDeps, TryFacts } from "./inrun-continuity-types.js";
import { nonRotatingTypedLimitError } from "./quota-refusal-scope.js";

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

export function legacyTransientRetry(
  deps: InRunContinuityDeps,
  facts: TryFacts,
  limit: LimitEvidenceState | null,
): AfterTryVerdict {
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
  return { kind: "continue", spec, delayMs };
}

/** The previous turn opened a native session whose writer was not proved gone.
 * A retry can proceed via the evidence carrier only; null means stop. */
export async function planWithheldResumeRetry(
  deps: InRunContinuityDeps,
  facts: TryFacts,
  limit: LimitEvidenceState | null,
): Promise<{ retry: AfterTryVerdict; packet?: ContinuityResult | null } | null> {
  if (!facts.sawRetryable) return null;
  if (!facts.rawDeliverableEmpty || facts.nativeTry >= deps.retryPolicy.maxRetries)
    return { retry: { kind: "break" } };
  const packet = await deps.readThreadPacket?.(facts.runSpec).catch(() => null);
  if (!packet?.packetMarkdown && !deps.seed?.evidenceSources?.length) return null;
  return { retry: legacyTransientRetry(deps, facts, limit), packet };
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
    facts.newTransients.at(-1)?.retryDelayMs ?? limit?.retryDelayMs ?? null,
    deps.retryPolicy,
    retryIndex,
  );
  return { spec, delayMs };
}
