import type { DiagnosticGeneration } from "@claudexor/core";
import type {
  AuthSourceReadiness,
  CredentialProfile,
  HarnessRunSpec,
  PaidFallback,
} from "@claudexor/schema";
import type { AdmissionProfileProbes } from "./account-admission-probes.js";
import { AskReadinessRefusal, unknownAskReadiness } from "./account-admission-refusal.js";
import { pinnedNativeAdmission } from "./auth-route-classification.js";
import type { OrchestratorCredentials } from "./orchestrator-credentials.js";
import type { RoutedAdapter, RunInput } from "./orchestrator.js";

/** Everything a lane's admission decides about the account it will spawn on. */
export type LaneAccountSubject = Pick<
  RoutedAdapter,
  "quotaAdmission" | "paidFallback" | "billingVerificationForProfile" | "assertCurrentAskReadiness"
>;

export interface LaneAdmissionContext {
  input: RunInput;
  credentials: Pick<
    OrchestratorCredentials,
    "selectedProfileBillingVerification" | "assertRecentAskDispatch" | "poolApiKeyRoute"
  >;
  probes: AdmissionProfileProbes;
  diagnosticGeneration: DiagnosticGeneration;
  authSources: (harnessId: string) => readonly AuthSourceReadiness[];
  paidFallback: PaidFallback;
  migrationGate?: (harnessId: string) => { reason: string } | null;
}

/**
 * The one admitted subject of a lane on ONE account: its route, that account's
 * billing verification, the verified native pin, and — when the ordinary choice
 * picked a dated login after a local timeout — that login's one-attempt Ask
 * readiness (its stillCurrent recheck and the run-wide single handoff). A
 * family lane moved to another account (`prepareFamilyAccount`) is re-admitted
 * here, so no field of the first account's admission survives the move.
 * `assertCurrentAskReadiness` is always present as a key so an assignment
 * clears a previous account's callback.
 */
export async function admitLaneAccount(
  ctx: LaneAdmissionContext,
  routed: Pick<RoutedAdapter, "adapter" | "authRouteEstimate">,
  model: string | null,
  profile: CredentialProfile | null,
): Promise<LaneAccountSubject> {
  const harnessId = routed.adapter.id;
  const route = profile
    ? profile.credential_kind === "api_key"
      ? ("managed_api_key" as const)
      : ("vendor_native" as const)
    : // The explicitly-opted PAID route (Q3=A) classifies as managed_api_key.
      ctx.credentials.poolApiKeyRoute(ctx.input, harnessId)
      ? ("managed_api_key" as const)
      : routed.authRouteEstimate === "api_key"
        ? ("managed_api_key" as const)
        : routed.authRouteEstimate === "local_session"
          ? ("vendor_native" as const)
          : null;
  const profileVerification = profile
    ? await ctx.credentials.selectedProfileBillingVerification(profile, ctx.probes)
    : null;
  const pin = pinnedNativeAdmission(
    ctx.diagnosticGeneration,
    profile,
    route,
    ctx.authSources(harnessId),
  );
  const recent = ctx.probes.recentSelection(profile);
  return {
    quotaAdmission: {
      model,
      profile,
      route,
      profileVerification,
      ...pin,
      ...(recent ? { recentTimeout: true as const } : {}),
    },
    paidFallback: ctx.paidFallback,
    billingVerificationForProfile: (actual: CredentialProfile) =>
      recent
        ? Promise.resolve("not_run" as const)
        : ctx.credentials.selectedProfileBillingVerification(actual),
    assertCurrentAskReadiness:
      recent && profile
        ? async (spec: HarnessRunSpec) => {
            await ctx.credentials.assertRecentAskDispatch(ctx.input, profile, recent, spec);
            const migrationBlock = ctx.migrationGate?.(harnessId);
            if (migrationBlock)
              throw new AskReadinessRefusal(migrationBlock.reason, {
                nextActions: ["Check the accounts migration state before retrying."],
              });
            if (!ctx.probes.takeRecentHandoff())
              throw unknownAskReadiness(harnessId, "the dated Ask attempt was already used");
          }
        : undefined,
  };
}
