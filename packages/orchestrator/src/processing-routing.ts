import {
  type AdapterRegistry,
  assertFamilyEffortPlaceable,
  assertModelContextPlaceable,
  type DiagnosticGeneration,
  type HarnessAdapter,
  missingRouteModel,
  modelContextRefusal,
  ModelFamilyUnresolvedError,
  prepareHarnessProcessing,
  type PreparedHarnessProcessing,
  supportsModelContextSelectors,
  supportsModelFamilySelectors,
} from "@claudexor/core";
import { billingKnowledgeForAuthRoute, processingBillingKnowledge } from "@claudexor/budget";
import {
  isModelContextSelector,
  isModelFamilySelector,
  type BillingKnowledge,
  type CostEvidence,
  type GlobalConfig,
  type PaidBudget,
} from "@claudexor/schema";
import type { RoutedAdapter, RunInput } from "./orchestrator.js";
import type { ReviewerSpec } from "@claudexor/review";
import { withheldCostBasis } from "./auth-route-classification.js";
import { admittedLaneAuthPreference } from "./credential-profiles.js";
import { isDispatchRefusal } from "./modelGovernance.js";
import type { LaneAccountSubject } from "./lane-admission.js";
import { preparedLogin } from "./account-policy.js";
import {
  isFamilyUnservedRefusal,
  prepareFamilyAccount,
  reviewerFamilySeam,
  type FamilyAccountAdmission,
  type ReviewerFamilyAccounts,
} from "./family-account-admission.js";
import { accountPreparedSelector, selectorSentModel } from "./selector-sent-model.js";

/** A lane's run effort: its harness's (`efforts[id]`), else the run's, else the setting. */
function laneEffort(
  input: Pick<RunInput, "efforts" | "effort">,
  harnessId: string,
  setting: string | null | undefined,
): string | null {
  return input.efforts?.[harnessId] ?? input.effort ?? setting ?? null;
}

/** An explicitly selected lane whose `family/<key>` request no account could
 * place (its grammar, then its level) is refused before any readiness,
 * account or catalog read (`assertFamilyEffortPlaceable`); a placeable one is
 * still resolved by each account's own read. A `context/` selector is refused
 * the same way when malformed or contradicted by the lane's effort. */
export function assertExplicitFamilyLanesPlaceable(
  input: Pick<RunInput, "harnesses" | "models" | "efforts" | "effort">,
  registry: AdapterRegistry,
  settings: GlobalConfig["harnesses"],
): void {
  for (const id of input.harnesses ?? []) {
    const setting = settings[id];
    if (setting?.enabled === false) continue;
    const model = input.models?.[id] ?? setting?.default_model ?? null;
    const effort = laneEffort(input, id, setting?.effort);
    if (supportsModelFamilySelectors(registry.get(id)) && isModelFamilySelector(model))
      assertFamilyEffortPlaceable(model, effort);
    if (supportsModelContextSelectors(registry.get(id)) && isModelContextSelector(model))
      assertModelContextPlaceable(model, effort);
  }
}

/**
 * Why a pooled lane cannot be sent, judged from its strings alone (no catalog
 * read, account preparation or spawn): no model where one is required, or a
 * `context/` selector its grammar or the lane's effort refuses. An implicit
 * pool omits only that lane with this disclosure; an explicit lane was already
 * refused above with the same cause.
 */
export function laneModelRefusal(
  id: string,
  adapter: Pick<HarnessAdapter, "id" | "modelRequirement" | "modelContexts">,
  input: Pick<RunInput, "models" | "efforts" | "effort">,
  setting: GlobalConfig["harnesses"][string] | undefined,
): string | null {
  const model = input.models?.[id] ?? setting?.default_model;
  const missing = missingRouteModel(adapter, model);
  if (missing || !supportsModelContextSelectors(adapter) || !isModelContextSelector(model))
    return missing;
  const why = modelContextRefusal(model, laneEffort(input, id, setting?.effort));
  return why
    ? `${id} (model context selector "${model.trim()}" was refused before the task was sent: ${why})`
    : null;
}

export async function prepareRoutedProcessing(
  routes: RoutedAdapter[],
  input: RunInput,
  cwd: string,
  config: GlobalConfig,
  paidBudget: PaidBudget,
  envFor: ((id: string) => Record<string, string> | undefined) | undefined,
  /** The mode the readiness admission probed under; never re-derived from the budget alone. */
  diagnosticGeneration: DiagnosticGeneration,
  /**
   * Moves a `family/<key>` (or Cursor `context/`) lane off an account that
   * cannot serve it (family-account-admission.ts).
   */
  familyAccounts?: FamilyAccountAdmission,
): Promise<Array<{ routed: RoutedAdapter; error: unknown }>> {
  const refused: Array<{ routed: RoutedAdapter; error: unknown }> = [];
  await Promise.all(
    routes.map(async (route) => {
      const harnessId = route.adapter.id;
      if (familyAccounts)
        route.familyMemberBlock = familyAccounts.memberBlock(
          harnessId,
          route.authRouteEstimate,
          route.authModes,
        );
      const chosen = route.quotaAdmission?.profile;
      if (chosen && route.familyMemberBlock?.loginGeneration)
        route.quotaAdmission.profile = preparedLogin(
          chosen,
          route.familyMemberBlock.loginGeneration,
        );
      if (!input.processingPreference && !route.adapter.prepareProcessing) return;
      route.processingAllowPaid =
        config.routing.paid_fallback !== "never" &&
        !(paidBudget.kind === "finite" && paidBudget.maxUsd === 0) &&
        diagnosticGeneration !== "forbidden";
      // The preference this lane's send carries, read from its current account
      // admission (a family move re-admits it): its catalog is read for that route.
      const sendAuthPreference = () =>
        admittedLaneAuthPreference(route.quotaAdmission, input.authPreference, config, harnessId);
      const prepare = () =>
        prepareHarnessProcessing(route.adapter, {
          preference: input.processingPreference,
          model: route.quotaAdmission.model,
          effort: laneEffort(input, harnessId, route.settings?.effort),
          cwd,
          // Stop ends the account's catalog read now, not at its own limit.
          ...(input.signal ? { abortSignal: input.signal } : {}),
          env: envFor?.(harnessId),
          credentialProfile: route.quotaAdmission.profile,
          // Read at each call: a native pin or the pool key is the route its send rides.
          authPreference: sendAuthPreference(),
          allowPaid: route.processingAllowPaid,
          diagnosticGeneration,
          // Exact Retry keeps its source's inherited intent, like a later try does.
          ...(!input.processingPreference && input.processingIntent?.[harnessId]
            ? { chosen: input.processingIntent[harnessId] }
            : {}),
        });
      // A family selector is prepared on each account it may run on; one no
      // account's list offers is refused by the lane's own spawn gate, as that
      // attempt's typed failure; a spent member on every account it may use is
      // returned as the lane's account refusal, like an ordinary preflight's.
      const first = subjectOf(route);
      // A context selector is moved the same way, judged by its exact expansion.
      const prepared = accountPreparedSelector(route.adapter, route.quotaAdmission.model)
        ? await prepareFamilyAccount({
            harnessId,
            model: route.quotaAdmission.model,
            defaultRoute: route.authRouteEstimate,
            authPreference: sendAuthPreference,
            declared: route.authModes,
            admission: () => route.quotaAdmission,
            admit: async (profile) =>
              void Object.assign(route, await familyAccounts!.subject(route, profile)),
            restore: () => void Object.assign(route, first),
            prepare,
            seam: familyAccounts,
            signal: input.signal,
          }).catch((error: unknown) => {
            // Stop wins: a verdict over the accounts tried before it is no refusal.
            if (input.signal?.aborted) return undefined;
            if (!isFamilyUnservedRefusal(error)) throw error;
            refused.push({ routed: route, error });
            return undefined;
          })
        : await prepare().catch((error: unknown) => {
            if (input.signal?.aborted) return undefined;
            throw error;
          });
      // A preparation that Stop ended read no catalog: nothing is recorded for
      // the lane (no intent, no member), and its own dispatch sees the Stop.
      if (!prepared || input.signal?.aborted) return;
      route.processing = prepared;
      // A withheld $0 Ask reads an "included" class only on the lane's own proof: a named row's
      // vendor verification (the router's own rule) or the verified native pin. The initial lease
      // and the ranking read this; every send repeats it on its own spec (modelGovernance.ts).
      const admission = route.quotaAdmission;
      const entitled = admission.profile
        ? billingKnowledgeForAuthRoute({
            route: admission.route,
            verification: admission.profileVerification ?? "not_run",
          }) === "subscription_entitlement"
        : admission.pinnedNative === true || admission.autoNativeOnly === "verified";
      const basis = withheldCostBasis(
        admission.autoNativeOnly ? "forbidden" : diagnosticGeneration,
        entitled,
        route.processing.costBasis,
      );
      if (basis !== route.processing.costBasis)
        route.processing = { ...route.processing, costBasis: basis };
      // The lane's intent is the earliest typed selection: the Exact Retry
      // original when given, else this routing-time receipt.
      if (!input.processingPreference)
        route.processingIntent =
          input.processingIntent?.[route.adapter.id] ?? route.processing.receipt;
    }),
  );
  return refused;
}

/** The account subject a family move replaces whole, and a restore puts back. */
function subjectOf(route: RoutedAdapter): LaneAccountSubject {
  return {
    quotaAdmission: route.quotaAdmission,
    paidFallback: route.paidFallback,
    billingVerificationForProfile: route.billingVerificationForProfile,
    assertCurrentAskReadiness: route.assertCurrentAskReadiness,
    readAccountCredits: route.readAccountCredits,
  };
}

/**
 * The model quota windows judge this route by. A `family/<key>` request is
 * judged by the listed member its account's routing-time preparation chose (a
 * window spent on that native id refuses it; one spent on a sibling level does
 * not); an unresolved selector stays the selector, which only a family-wide
 * window governs. A native id is judged as requested, exactly as before.
 */
export function quotaAdmissionModel(
  route: Pick<RoutedAdapter, "quotaAdmission" | "processing">,
): string | null {
  return quotaJudgedModel(route.quotaAdmission.model, route.processing?.receipt.submittedNative);
}

/** The same rule for any request: the prepared member of a `family/<key>`
 * selector, the prepared exact expansion of a `context/` selector, else the
 * request as given. */
export function quotaJudgedModel<T extends string | null | undefined>(
  requested: T,
  submittedNative: string | null | undefined,
): T | string {
  return selectorSentModel(requested, submittedNative) ?? requested;
}

/** Routing-time preparation is an estimate: a `family/<key>` selector it cannot
 * resolve is refused where the spawn happens (`runModelGovernedRoute`, reviewer
 * dispatch), which re-prepares with the account that will actually run. Every
 * other error is rethrown. */
function deferFamilyRefusal(error: unknown): undefined {
  if (error instanceof ModelFamilyUnresolvedError) return undefined;
  throw error;
}

/** A diff review has no candidate spend to protect: a seat's ordinary preparation
 * failure (native or `family/<key>` branch) is left to that seat's own dispatch,
 * which records it as the seat's incomplete evidence while another seat still
 * answers. A typed quota, budget or configuration refusal, and a family no
 * account serves (`isFamilyUnservedRefusal`, e.g. its pool verdict), still
 * refuse the panel. */
function deferToSeat(error: unknown): undefined {
  if (isDispatchRefusal(error) || isFamilyUnservedRefusal(error)) throw error;
  return undefined;
}

export function processingCostEvidence(
  prepared: PreparedHarnessProcessing | undefined,
  ordinary: BillingKnowledge,
  provenance: string[],
): CostEvidence | undefined {
  if (
    !prepared ||
    prepared.receipt.reason === "processing_control_unavailable" ||
    (prepared.receipt.requested === null &&
      prepared.receipt.submitted === null &&
      prepared.receipt.reason !== "native_explicit" &&
      !prepared.receipt.reason?.startsWith("paid_processing_"))
  )
    return undefined;
  const costBasis =
    prepared.costBasis.kind === "unknown" &&
    prepared.receipt.submitted === "standard" &&
    ordinary === "subscription_entitlement"
      ? { ...prepared.costBasis, kind: "included" as const }
      : prepared.costBasis;
  const billing = processingBillingKnowledge(costBasis, ordinary);
  return {
    billing,
    knowledge:
      billing === "subscription_entitlement" || billing === "proven_zero" ? "exact" : "unknown",
    estimatedUsd: null,
    source: prepared.costBasis.source,
    provenance,
    processing: costBasis,
  };
}

/** What a reviewer panel's resolution and its seats' admission read from the run. */
export type ReviewerRun = Pick<
  RunInput,
  | "repoRoot"
  | "authPreference"
  | "signal"
  | "effort"
  | "efforts"
  | "reviewerEffort"
  | "processingPreference"
  | "paidBudget"
>;

/** One seat prepared and family-admitted exactly as a whole panel is, so an
 * explicit, automatic or injected seat passes the same admission. */
export function reviewerSeatAdmission(
  run: Pick<RunInput, "processingPreference" | "repoRoot" | "signal">,
  config: GlobalConfig,
  budget: PaidBudget,
  families?: ReviewerFamilyAccounts,
  ordinaryFailure: SeatPreparationFailure = "refuse",
): (spec: ReviewerSpec) => Promise<ReviewerSpec> {
  return async (spec) =>
    (await prepareReviewerProcessing([spec], run, config, budget, families, ordinaryFailure))[0]!;
}

/** Where a seat's ordinary (untyped) preparation failure lands: Agent review
 * refuses the panel before any candidate spends; diff review leaves it to the seat. */
export type SeatPreparationFailure = "refuse" | "per_seat";

export async function prepareReviewerProcessing(
  reviewers: ReviewerSpec[],
  input: Pick<RunInput, "processingPreference" | "repoRoot" | "signal">,
  config: GlobalConfig,
  budget: PaidBudget,
  /** Moves an unpinned `family/<key>` seat off an account that cannot serve it. */
  families?: ReviewerFamilyAccounts,
  ordinaryFailure: SeatPreparationFailure = "refuse",
): Promise<ReviewerSpec[]> {
  return Promise.all(
    reviewers.map(async (original) => {
      const rules = families?.accountRules;
      if (original.credentialProfile && rules) {
        const profile = preparedLogin(
          original.credentialProfile,
          () => rules(original.adapter.id).bindingGeneration,
        );
        original = { ...original, credentialProfile: profile };
      }
      let reviewer = original;
      const preference = reviewer.processingPreference ?? input.processingPreference;
      if (!preference && !reviewer.adapter.prepareProcessing) return reviewer;
      const allowPaid =
        config.routing.paid_fallback !== "never" &&
        !(budget.kind === "finite" && budget.maxUsd === 0);
      const prepare = () =>
        prepareHarnessProcessing(reviewer.adapter, {
          preference,
          model: reviewer.requestedModel ?? null,
          effort: reviewer.requestedEffort ?? null,
          cwd: input.repoRoot,
          credentialProfile: reviewer.credentialProfile,
          authPreference: reviewer.authPreference ?? undefined,
          allowPaid,
          ...(input.signal ? { abortSignal: input.signal } : {}),
        });
      // A family seat is prepared on each account it may run on (the same
      // admission as a lane's); its effort, preference and paid policy never change.
      const seam = families && reviewerFamilySeam(families, reviewer);
      const processing = await (
        seam && accountPreparedSelector(reviewer.adapter, reviewer.requestedModel)
          ? prepareFamilyAccount({
              harnessId: reviewer.adapter.id,
              model: reviewer.requestedModel ?? null,
              defaultRoute: null,
              authPreference: reviewer.authPreference,
              declared: reviewer.authModes,
              admission: () => ({ profile: reviewer.credentialProfile ?? null }),
              admit: async (profile) => {
                reviewer = { ...reviewer, credentialProfile: profile, profilePinned: false };
              },
              restore: () => (reviewer = original),
              prepare,
              seam,
              signal: input.signal,
              // A spent member already known here refuses the panel before any
              // candidate spends (resolveReviewersWithArtifacts), not at dispatch.
              unserved: "refuse",
            })
          : prepare().catch(deferFamilyRefusal)
      ).catch((error: unknown) => {
        if (input.signal?.aborted) {
          reviewer = original;
          return undefined;
        }
        if (ordinaryFailure === "refuse") throw error;
        // Native and family branches alike: the seat keeps its own account and
        // its dispatch re-prepares there.
        reviewer = original;
        return deferToSeat(error);
      });
      // The reviewer's own dispatch preparation resolves it on the account that
      // runs (or refuses it before its spawn) under the SAME preference and paid
      // policy this pass computed: a catalog that recovers by dispatch never
      // turns an explicit Fast into Standard, nor a paid_fallback "never" into Fast.
      if (!processing)
        return { ...reviewer, processingPreference: preference, processingAllowPaid: allowPaid };
      return {
        ...reviewer,
        processingPreference: preference,
        processing,
        processingAllowPaid: allowPaid,
      };
    }),
  );
}

export function reviewerProcessingCost(reviewers: ReviewerSpec[]): CostEvidence | undefined {
  if (!reviewers.some((r) => r.processing)) return undefined;
  const costs = reviewers.map((r) =>
    processingCostEvidence(r.processing, "unknown", [`harness:${r.adapter.id}`]),
  );
  const included = costs.every(
    (c) => c?.billing === "subscription_entitlement" || c?.billing === "proven_zero",
  );
  return {
    billing: included
      ? "subscription_entitlement"
      : costs.some((c) => c?.billing === "metered")
        ? "metered"
        : "unknown",
    knowledge: included ? "exact" : "unknown",
    estimatedUsd: null,
    source: "review-processing-preflight",
    provenance: costs.flatMap((c) => c?.provenance ?? ["processing:unknown"]),
  };
}
