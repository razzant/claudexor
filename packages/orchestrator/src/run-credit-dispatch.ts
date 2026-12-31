import { RoutingPreflightError } from "@claudexor/budget";
import { abortSignalFromSpec, type DiagnosticGeneration } from "@claudexor/core";
import {
  CreditAdmission,
  type CostEvidence,
  type CredentialProfile,
  type GlobalConfig,
  type HarnessModel,
  type HarnessRunSpec,
  type ProcessingCostBasis,
} from "@claudexor/schema";
import type { OrchestratorDeps, RunInput } from "./orchestrator.js";
import { effectivePaidBudget } from "./readiness-probe.js";
import { noteCreditUsageInterval } from "./attemptUsageCost.js";
import type { AttemptTelemetry } from "./attemptTelemetry.js";
import type { ModelGovernedRoute } from "./modelGovernance.js";
import { catalogModelsDiffer } from "./model-handoff.js";

export type RunCreditReader = (
  profile: CredentialProfile,
  model: string | null,
  actualAccountFingerprint?: string | null,
) => CreditAdmission | undefined;

export type ConfiguredRunCreditReader = (
  profile: CredentialProfile,
  model: string | null,
  config: GlobalConfig,
  actualAccountFingerprint?: string | null,
) => CreditAdmission | undefined;

export function runCreditReader(
  deps: Pick<OrchestratorDeps, "paidBudget" | "accountCredits">,
  input: RunInput,
  readConfig: () => GlobalConfig,
  mode: DiagnosticGeneration,
): RunCreditReader | undefined {
  const reader = deps.accountCredits;
  if (!reader || mode === "forbidden") return undefined;
  const config = readConfig();
  const budget = effectivePaidBudget(input, deps, config);
  if (config.routing.paid_fallback === "never" || (budget.kind === "finite" && budget.maxUsd === 0))
    return undefined;
  return (profile, model, fingerprint) => {
    const current = readConfig();
    // Late monetary admission belongs to the real lease, including after rotation.
    if (current.routing.paid_fallback === "never") return undefined;
    return reader(profile, model, current, fingerprint);
  };
}

export function creditCostBasis(spec?: HarnessRunSpec): ProcessingCostBasis {
  return {
    kind: "paid_credits",
    debit: "unobserved",
    source: "native-account-credits",
    nativeMode: spec?.processing_cost_basis?.nativeMode ?? null,
  };
}

export function creditCostEvidence(
  admission: CreditAdmission,
  basis = creditCostBasis(),
): CostEvidence {
  return {
    billing: "metered",
    knowledge: "unknown",
    estimatedUsd: null,
    source: basis.source,
    processing: basis,
    provenance: [`harness:${admission.harnessId}`, `profile:${admission.profileId}`],
  };
}

/** A typed routing refusal before a provider send, not a failed generation or
 * a quota-reset promise. In particular it is not account-rotation evidence. */
export class AccountCreditDispatchRefusal extends RoutingPreflightError {
  readonly category = "config_error";
  readonly retryable = false;
}

export const ROTATED_ACCOUNT_CREDIT = "rotatedAccountCredit";

export function selectedRunCredit(
  spec: HarnessRunSpec,
  account: { model?: string | null; credit?: CreditAdmission } | undefined,
): CreditAdmission | undefined {
  if (!account || (spec.model_hint ?? null) !== (account.model ?? null)) return undefined;
  const rotated = CreditAdmission.safeParse(spec.extra[ROTATED_ACCOUNT_CREDIT]);
  const credit = rotated.success ? rotated.data : account.credit;
  const profile = spec.credential_profile;
  if (
    profile &&
    credit?.harnessId === profile.harness_id &&
    credit.profileId === profile.profile_id
  )
    return credit;
  return undefined;
}

/** Bind a paid mode to its selected model, login and consent. The final callback
 * is synchronous at the actual native send, after local adapter preparation. */
export async function admitRunCreditDispatch(
  route: ModelGovernedRoute,
  spec: HarnessRunSpec,
  plan: CreditAdmission,
  telemetry: AttemptTelemetry | undefined,
  catalog: readonly HarnessModel[] = [],
): Promise<void> {
  const deny = (reason?: string): never => {
    if (telemetry) telemetry.creditContinuationStopped = true;
    throw new AccountCreditDispatchRefusal(
      `${reason ?? `Account credits for ${plan.harnessId}/${plan.profileId} are no longer admissible.`} The pending turn was not sent.`,
    );
  };
  const profile = spec.credential_profile;
  const model = spec.model_hint ?? null;
  if (
    !profile ||
    !telemetry ||
    route.paidFallback === "never" ||
    spec.auth_preference === "api_key"
  )
    return deny();
  const verify = (modelToCheck: string | null, fingerprint?: string | null) => {
    if (telemetry.lastCreditSessionId !== spec.session_id) {
      const held = route.familyMemberBlock?.(profile, modelToCheck, {
        credit: true,
        limitedProfiles: telemetry.limitedProfiles,
      });
      if (held) return deny(held.message);
    }
    let current: CreditAdmission | undefined;
    try {
      current = route.readAccountCredits?.(profile, modelToCheck, fingerprint);
    } catch {
      return deny();
    }
    if (
      current?.client !== plan.client ||
      current.harnessId !== plan.harnessId ||
      current.profileId !== plan.profileId ||
      current.payerId !== plan.payerId
    )
      return deny();
    return current;
  };
  const status = await route.billingVerificationForProfile?.(profile);
  const stop = abortSignalFromSpec(spec);
  if (stop?.aborted) return;
  if (status !== "passed") return deny();
  verify(model);
  const reserve = spec.extra["reserveAccountCredit"];
  const started = spec.extra["markPhysicalDispatchStarted"];
  if (typeof reserve !== "function" || typeof started !== "function") return deny();
  const basis = creditCostBasis(spec);
  spec.processing_cost_basis = basis;
  spec.extra["beforeAccountCreditSend"] = (
    fingerprint: string | null,
    confirmedModel: string | null,
  ) => {
    stop?.throwIfAborted();
    if (!fingerprint) return deny();
    const actual = confirmedModel?.trim() ? confirmedModel : model;
    if (
      model !== null &&
      actual !== null &&
      catalogModelsDiffer(model, actual, catalog, profile.profile_id)
    )
      return deny();
    const current = verify(actual, fingerprint);
    // A vendor alias or unexplained spelling does not retire limits on the request's id.
    const models = model !== null && actual !== model ? [actual, model] : [actual];
    if (models.length > 1) verify(model, fingerprint);
    const refusal = route.checkCreditPolicy?.(current);
    if (refusal) return deny(refusal.message);
    try {
      (reserve as (credit: CreditAdmission, models: readonly (string | null)[]) => void)(
        current,
        models,
      );
    } catch (error) {
      telemetry.creditContinuationStopped = true;
      throw error;
    }
    (started as () => void)();
    (telemetry.creditAdmissions ??= []).push({
      client: current.client,
      harness_id: current.harnessId,
      profile_id: current.profileId,
      payer_id: current.payerId,
    });
    telemetry.processingCostBasis = basis;
    telemetry.lastCreditSessionId = spec.session_id;
    noteCreditUsageInterval(telemetry.usageCost, spec.session_id, basis);
  };
}

/** Do not replay a send that may have generated or spent credits. A typed
 * window refusal can keep the existing native carrier without replaying work. */
export function stopUncertainPaidContinuation(facts: {
  telemetry: AttemptTelemetry;
  runSpec: HarnessRunSpec;
  sawTypedLimit: boolean;
}): boolean {
  if (facts.telemetry.lastCreditSessionId !== facts.runSpec.session_id || facts.sawTypedLimit)
    return false;
  facts.telemetry.creditContinuationStopped = true;
  return true;
}
