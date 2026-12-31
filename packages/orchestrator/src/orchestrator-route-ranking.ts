import {
  billingKnowledgeForAuthRoute,
  type BudgetLedger,
  type RouteAuthEvidence,
  type RouterCandidate,
  type loadHarnessMetrics,
} from "@claudexor/budget";
import type { AuthSourceReadiness, AuthPreference, GlobalConfig } from "@claudexor/schema";
import {
  authModeForCredentialRoute,
  authModeForPreference,
  authRouteEvidenceFor,
} from "./auth-route-classification.js";
import { processingCostEvidence, quotaAdmissionModel } from "./processing-routing.js";
import { creditCostEvidence } from "./run-credit-dispatch.js";
import type { RoutedAdapter, RunInput } from "./orchestrator.js";

/** Repair exhaustion and stall rotation judge the selected profile, model and
 * funding mode together, just as initial ranking does. This is eligibility for
 * another round; the physical dispatch still rechecks consent and its lease. */
export function quotaLedgerView(ledger: BudgetLedger, routes: readonly RoutedAdapter[]) {
  const byId = new Map(routes.map((route) => [route.adapter.id, route]));
  return {
    bindingPaceSlack: (id: string) => {
      const route = byId.get(id);
      return route
        ? ledger.bindingPaceSlack(
            id,
            route.quotaAdmission.route ?? undefined,
            route.quotaAdmission.profile?.profile_id ?? null,
            Date.now(),
            quotaAdmissionModel(route),
            route.quotaAdmission.sharedWith,
          )
        : ledger.bindingPaceSlack(id);
    },
    cooldownActive: (id: string) => {
      const route = byId.get(id);
      return route
        ? ledger.cooldownActive(
            id,
            route.quotaAdmission.route ?? undefined,
            route.quotaAdmission.profile?.profile_id ?? null,
            Date.now(),
            quotaAdmissionModel(route),
            route.quotaAdmission.credit,
          )
        : ledger.cooldownActive(id);
    },
  };
}

/** The harnesses a stalled repair may move to: outside a credit policy's refusal
 * and never one whose login the vendor finally refused in this run (`denied`). */
export function repairRotation(
  quota: ReturnType<typeof quotaLedgerView>,
  refusal: { ordinaryHarnesses?: readonly string[] } | undefined,
  denied: ReadonlySet<string>,
) {
  const ordinary = refusal?.ordinaryHarnesses;
  return {
    ...quota,
    cooldownActive: (id: string) =>
      denied.has(id) || ordinary?.includes(id) === false || quota.cooldownActive(id),
  };
}

export function laneCostEvidence(route: RoutedAdapter, authRoute: RouteAuthEvidence | undefined) {
  const credit = route.quotaAdmission.credit;
  return credit
    ? creditCostEvidence(credit)
    : processingCostEvidence(
        route.processing,
        authRoute ? billingKnowledgeForAuthRoute(authRoute) : "unknown",
        [
          `harness:${route.adapter.id}`,
          `profile:${route.quotaAdmission.profile?.profile_id ?? "default"}`,
        ],
      );
}

/** Project resolved account and billing separately into the budget router. */
export function laneRankingCandidates(
  pool: readonly RoutedAdapter[],
  input: Pick<RunInput, "reasoningMode" | "efforts" | "effort">,
  config: GlobalConfig,
  metrics: ReturnType<typeof loadHarnessMetrics>,
  statusFor: (id: string) =>
    | {
        manifest?: { auth_modes?: readonly string[] } | null;
        authSources?: readonly AuthSourceReadiness[];
      }
    | undefined,
  authPreference: (id: string) => AuthPreference,
): RouterCandidate[] {
  return pool.map((r) => {
    const status = statusFor(r.adapter.id);
    const authModes = status?.manifest?.auth_modes ?? [];
    const metric = metrics[r.adapter.id];
    // Prefer the last settled route: manifest auth_modes declare capability, not actual use.
    const guessedAuthMode = authModes.includes("local_session")
      ? ("local_session" as const)
      : authModes.includes("api_key")
        ? ("api_key" as const)
        : ("unknown" as const);
    // The FROZEN quota-admission route decides outright (round-18 #2):
    // the admitted profile's credential_kind when a profile exists, else
    // the config-aware estimate — an api_key lane must never inherit a
    // subscription classification from the default store's metric. With
    // no route fact, the RESOLVED preference (per-run > per-harness
    // config > global config) speaks, never the raw run input (#121);
    // only then the last settled metric / manifest guess.
    const authMode =
      authModeForCredentialRoute(r.quotaAdmission.route) ??
      authModeForPreference(authPreference(r.adapter.id)) ??
      metric?.last_auth_mode ??
      guessedAuthMode;
    // The exact quota subject selected before ranking: profile id or the
    // engine default. Profile A's cooldown never excludes profile B or the
    // default on the same harness and route.
    const credentialSubjectId = r.quotaAdmission.profile?.profile_id ?? null;
    // QA-034: the typed auth-route evidence (the admitted profile's own
    // verification, else doctor source verification, x the resolved route)
    // is AUTHORITATIVE for billing knowledge in the router — a VERIFIED
    // native route proves subscription_entitlement, so it survives
    // paid_fallback:never and ranks with a real economy tuple instead of
    // reading as unknown/paid. Absent (unknown route) falls back to the
    // metric-derived billingKnowledge below.
    const authRoute = authRouteEvidenceFor(
      authMode,
      status?.authSources ?? [],
      r.quotaAdmission.profileVerification,
    );
    r.rankingAuthRoute = authRoute;
    const accountCredit = r.quotaAdmission.credit;
    const processingCost = laneCostEvidence(r, authRoute);
    return {
      harnessId: r.adapter.id,
      available: true,
      model: r.quotaAdmission.model,
      quotaModel: quotaAdmissionModel(r),
      effort:
        input.reasoningMode ??
        input.efforts?.[r.adapter.id] ??
        input.effort ??
        config.harnesses[r.adapter.id]?.effort ??
        undefined,
      billingKnowledge: authMode === "api_key" ? "metered" : "unknown",
      costEvidence: processingCost,
      accountCredit,
      incrementalCostUsd: processingCost
        ? processingCost.estimatedUsd
        : authMode === "api_key"
          ? (metric?.avg_cost_usd ?? null)
          : null,
      credentialRoute:
        r.quotaAdmission.route ??
        (authMode === "api_key"
          ? "managed_api_key"
          : authMode === "local_session"
            ? "vendor_native"
            : undefined),
      ...(authRoute ? { authRoute } : {}),
      credentialSubjectId,
      sharedWith: r.quotaAdmission.sharedWith,
    };
  });
}
