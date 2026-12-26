import {
  attemptCostEvidence,
  billingKnowledgeForAuthRoute,
  routeCostEvidence,
  RoutingPreflightError,
  type BudgetLedger,
} from "@claudexor/budget";
import {
  abortSignalFromSpec,
  admitPreparedProcessing,
  type PreparedHarnessProcessing,
  type ProcessingAdmission,
} from "@claudexor/core";
import type {
  BillingKnowledge,
  BudgetLease,
  CostEvidence,
  CreditAdmission,
  HarnessRunSpec,
} from "@claudexor/schema";
import type { ReviewerSpec } from "@claudexor/review";
import type { AttemptUsageCost } from "./attemptUsageCost.js";
import type { BudgetDenial } from "./budgetFailure.js";
import { processingCostEvidence } from "./processing-routing.js";
import {
  admittedAuthSource,
  holdNativeOnlySend,
  pinnedNativeSpawn,
  withheldCostBasis,
} from "./auth-route-classification.js";
import type { ModelGovernedRoute } from "./modelGovernance.js";
import { AccountCreditDispatchRefusal, creditCostEvidence } from "./run-credit-dispatch.js";

/** Compose initial lease evidence once from the admitted account and processing. */
export function processingAttemptCostEvidence(
  harnessId: string,
  attemptId: string,
  estimatedUsd: number | undefined,
  billing: BillingKnowledge,
  processing: PreparedHarnessProcessing | undefined,
  credit?: CreditAdmission,
): CostEvidence {
  if (credit) return creditCostEvidence(credit);
  return attemptCostEvidence(
    harnessId,
    attemptId,
    estimatedUsd,
    billing,
    processingCostEvidence(processing, billing, [`harness:${harnessId}`]),
  );
}

/** A budget refusal before native dispatch, never an adapter or auth failure. */
export class ProcessingBudgetAdmissionError extends Error {
  readonly retryable = false;
  readonly category = "budget";
  readonly code: BudgetDenial["code"];
  constructor(readonly denial: BudgetDenial) {
    super(denial.reason);
    this.code = denial.code;
    this.name = "ProcessingBudgetAdmissionError";
  }
}

function preparedCost(spec: HarnessRunSpec, harnessId: string): CostEvidence | undefined {
  const resolver = spec.extra["routeBillingKnowledge"];
  const resolved =
    typeof resolver === "function"
      ? (resolver as (actual: HarnessRunSpec) => unknown)(spec)
      : resolver;
  const ordinary =
    spec.credential_profile?.credential_kind === "api_key"
      ? "metered"
      : resolved === "metered" || resolved === "subscription_entitlement" || resolved === "unknown"
        ? resolved
        : spec.credential_profile
          ? "unknown"
          : spec.auth_preference === "api_key"
            ? "metered"
            : spec.auth_preference === "subscription"
              ? "subscription_entitlement"
              : "unknown";
  const provenance = [
    `harness:${harnessId}`,
    `profile:${spec.credential_profile?.profile_id ?? "default"}`,
  ];
  const processing =
    spec.processing && spec.processing_cost_basis
      ? processingCostEvidence(
          {
            model: spec.model_hint,
            receipt: spec.processing,
            costBasis: spec.processing_cost_basis,
          },
          ordinary,
          provenance,
        )
      : undefined;
  // Ordinary dispatches also re-admit the exact row after a rotation. A withheld $0 send, an Auto
  // send admitted on the API key and one held to the login carry their own profileless verdict
  // (admitCurrentProfileDispatch), so no earlier lease stands for them. No processing controls are
  // required to consume account billing evidence.
  return (
    processing ??
    (resolver !== undefined && (spec.credential_profile || typeof resolver !== "function")
      ? routeCostEvidence({
          billing: ordinary,
          knowledge: ordinary === "subscription_entitlement" ? "exact" : "unknown",
          source: spec.credential_profile
            ? "credential-profile-verification"
            : ordinary === "metered"
              ? "api-key-admission"
              : "native-pin-verification",
          provenance,
        })
      : undefined)
  );
}

function reprice(
  ledger: BudgetLedger,
  leaseId: string,
  cost: CostEvidence,
  harnessId: string,
  attemptId: string | null,
  onDenied?: (denial: BudgetDenial) => void,
): void {
  const result = ledger.repriceReservedLease(leaseId, cost);
  if (result.granted) return;
  const denial: BudgetDenial = {
    code: result.denied!,
    reason: result.reason!,
    harnessId,
    attemptId,
  };
  onDenied?.(denial);
  throw new ProcessingBudgetAdmissionError(denial);
}

/** Bind once when the logical lease and spec meet. Copies/retries preserve the
 * callback, which receives each actual prepared profile/model before spawn. */
export function processingAdmissionForLease(
  ledger: BudgetLedger,
  lease: BudgetLease,
  harnessId: string,
  attemptId: string | null,
  onDenied?: (denial: BudgetDenial) => void,
): ProcessingAdmission {
  // A positive reservation floor is independent of account entitlement. Never
  // carry an old included/zero verdict into a newly unknown or metered route.
  const estimate = lease.cost.estimatedUsd;
  return (actual) => {
    if (abortSignalFromSpec(actual)?.aborted) return;
    const prepared = preparedCost(actual, harnessId);
    if (!prepared) return;
    const cost: CostEvidence =
      prepared.knowledge === "unknown" &&
      prepared.estimatedUsd === null &&
      estimate != null &&
      estimate > 0
        ? { ...prepared, estimatedUsd: estimate, knowledge: "estimated" }
        : prepared;
    if (
      actual.extra["paidFallback"] === "never" &&
      cost.billing !== "subscription_entitlement" &&
      cost.billing !== "proven_zero"
    ) {
      // Rotation must preserve the original paid-fallback policy as well as
      // the monetary cap. Reuse the routing refusal taxonomy, not auth failure.
      throw Object.assign(
        new RoutingPreflightError(
          `paid_fallback: never refused ${harnessId} profile ${actual.credential_profile?.profile_id ?? "default"} with ${cost.billing} billing before dispatch`,
        ),
        { category: "config_error" },
      );
    }
    reprice(ledger, lease.lease_id, cost, harnessId, attemptId, onDenied);
  };
}

export function bindProcessingAdmission(
  spec: HarnessRunSpec,
  ledger: BudgetLedger,
  lease: BudgetLease,
  harnessId: string,
  attemptId: string | null,
  onDenied?: (denial: BudgetDenial) => void,
  admission?: ProcessingAdmission,
): ProcessingAdmission {
  const bound =
    admission ?? processingAdmissionForLease(ledger, lease, harnessId, attemptId, onDenied);
  spec.extra["processingAdmission"] = bound;
  spec.extra["markPhysicalDispatchStarted"] = () =>
    ledger.markPhysicalDispatchStarted(lease.lease_id);
  // Purchased credits have no cash estimate: even on a parallel reservation
  // path, a generic estimate floor must not exempt this send from the existing
  // single unknown-paid lease rule.
  spec.extra["reserveAccountCredit"] = (
    credit: CreditAdmission,
    models: readonly (string | null)[],
  ) => {
    if (
      models.some((model) =>
        ledger.cooldownActive(
          harnessId,
          "vendor_native",
          credit.profileId,
          Date.now(),
          model,
          credit,
        ),
      )
    )
      throw new AccountCreditDispatchRefusal(
        "A vendor quota or cooldown still blocks the account. No request was sent.",
      );
    reprice(ledger, lease.lease_id, creditCostEvidence(credit), harnessId, attemptId, onDenied);
  };
  return bound;
}

/** One panel owns one lease. A later slot must not erase another slot's paid
 * prospective class; observed panel hold/debt stays in the same ledger. */
export function reviewerProcessingAdmission(
  ledger: BudgetLedger,
  leaseId: string,
  reviewers: ReviewerSpec[],
  attemptId: string | null,
  onDenied?: (denial: BudgetDenial) => void,
): (index: number, spec: HarnessRunSpec) => void {
  const costs = reviewers.map((reviewer) =>
    processingCostEvidence(reviewer.processing, "unknown", [`harness:${reviewer.adapter.id}`]),
  );
  let paidOrUnknownSeen = false;
  return (index, spec) => {
    const current = preparedCost(spec, reviewers[index]!.adapter.id);
    if (!current) return;
    costs[index] = current;
    const currentPaid =
      current.billing !== "proven_zero" && current.billing !== "subscription_entitlement";
    paidOrUnknownSeen ||= currentPaid;
    // A later included route must not erase the paid/unknown class already
    // admitted for this panel lease. The marker remains until settle/cancel.
    if (!currentPaid && paidOrUnknownSeen) return;
    // No receipt on an unvisited ordinary row is not unknown-price evidence.
    // Keep every declared Processing cost and every actual dispatch observation.
    const knownCosts = costs.filter((cost): cost is CostEvidence => cost !== undefined);
    const included = knownCosts.every(
      (cost) => cost.billing === "subscription_entitlement" || cost.billing === "proven_zero",
    );
    const cost: CostEvidence = {
      billing: included
        ? "subscription_entitlement"
        : knownCosts.some((c) => c.billing === "metered")
          ? "metered"
          : "unknown",
      knowledge: included ? "exact" : "unknown",
      estimatedUsd: null,
      source: "review-processing-dispatch",
      provenance: knownCosts.flatMap((c) => c.provenance),
    };
    reprice(ledger, leaseId, cost, "review-panel", attemptId, onDenied);
  };
}

/** Streamed amounts share the same lease as admission. Included subscription
 * valuation never becomes a paid hold; unresolved potentially paid amounts do. */
export function updateProcessingStreamHold(
  spec: HarnessRunSpec,
  usage: AttemptUsageCost,
  ledger: BudgetLedger,
  leaseId: string,
  harnessId: string,
  attemptId: string,
): BudgetDenial | null {
  if (!spec.processing) return null;
  const amount = usage.cashUsd + (usage.unknownPaidUsd ?? usage.unknownUsd);
  if (!(amount > 0)) return null;
  ledger.updateHold(leaseId, amount);
  return ledger.tier() === "hard"
    ? {
        code: "hard_cap",
        reason: "The paid budget cap was reached during processing",
        harnessId,
        attemptId,
      }
    : null;
}

/** Refresh account evidence and admit one send without replacing captured Processing. */
export async function admitCurrentProfileDispatch(
  routed: Pick<ModelGovernedRoute, "billingVerificationForProfile" | "paidFallback"> &
    Partial<Pick<ModelGovernedRoute, "diagnosticGeneration" | "quotaAdmission">> & {
      singleNativeDispatch?: boolean;
    },
  spec: HarnessRunSpec,
  deferDispatchMarker = false,
): Promise<void> {
  if (spec.credential_profile && routed.billingVerificationForProfile) {
    // The dispatched row can differ from admission after rotation/model fallback.
    // Default-store readiness and the original row's entitlement never follow it.
    spec.extra["routeBillingKnowledge"] = billingKnowledgeForAuthRoute({
      route:
        spec.credential_profile.credential_kind === "api_key" ? "managed_api_key" : "vendor_native",
      verification: await routed.billingVerificationForProfile(spec.credential_profile),
    });
  }
  const nativeOnly = holdNativeOnlySend(routed.quotaAdmission, spec);
  // A withheld $0 Ask (readiness-probe.ts) prices THIS send by its own proof only: a named row by
  // its fresh verification above, a profileless one by the verified native pin while it still
  // spawns strictly on that login. Neither preference, history nor a receipt's "included" class
  // stands for anything else, and preparedCost reprices even a send that carries no receipt.
  if (routed.diagnosticGeneration === "forbidden" || nativeOnly) {
    if (!spec.credential_profile)
      spec.extra["routeBillingKnowledge"] =
        pinnedNativeSpawn(routed.quotaAdmission, spec) ||
        (nativeOnly && routed.quotaAdmission?.autoNativeOnly === "verified")
          ? "subscription_entitlement"
          : "unknown";
    if (spec.processing_cost_basis)
      spec.processing_cost_basis = withheldCostBasis(
        "forbidden",
        spec.extra["routeBillingKnowledge"] === "subscription_entitlement",
        spec.processing_cost_basis,
      );
  } else if (admittedAuthSource(routed.quotaAdmission, spec) === "api_key_env") {
    // This Auto send was admitted on the API key, so it is metered whatever route the harness's
    // last attempt settled on, receipt or none.
    spec.extra["routeBillingKnowledge"] = "metered";
  }
  spec.extra["paidFallback"] = routed.paidFallback;
  // A readiness-timeout or single-send admission spends its one native send here (agy continuation, #818).
  if (routed.quotaAdmission?.recentTimeout || routed.singleNativeDispatch)
    spec.extra["singleNativeDispatch"] = true;
  else delete spec.extra["singleNativeDispatch"];
  await admitPreparedProcessing(spec);
  // A run cancelled during the awaits above is not sent: no physical-send mark.
  if (!deferDispatchMarker && !abortSignalFromSpec(spec)?.aborted) markProfileDispatchStarted(spec);
}

export function markProfileDispatchStarted(spec: HarnessRunSpec): void {
  const markStarted = spec.extra["markPhysicalDispatchStarted"];
  if (typeof markStarted === "function") (markStarted as () => void)();
}
