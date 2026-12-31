/**
 * The orchestrator's credential-resolution cluster (INV-135 unified account
 * model), split from the orchestrator god-file to a smaller owner (complexity
 * ratchet): the strict-pin resolver, the per-run paid-route flags, the
 * A7-aware rotation-readiness epoch, the sibling differential-probe wiring,
 * and the thin wrapper over the ONE account-resolution owner
 * (account-resolution.ts). No run/lane state lives here — only per-decision
 * reads over the host's config and deps.
 */
import type {
  AccountPolicyFact,
  AuthPreference,
  CredentialProfile,
  CredentialUnusableObservation,
  HarnessRunSpec,
  QuotaAbsence,
  QuotaAdmissionSnapshot,
} from "@claudexor/schema";
import type { loadConfig } from "@claudexor/config";
import type { EventLog } from "@claudexor/event-log";
import type {
  AdapterRegistry,
  CredentialEvidenceAuthority,
  CredentialExecutionObserverFactory,
  HarnessAdapter,
} from "@claudexor/core";
import type { PreProgressRefusalMemory } from "./pre-progress-refusal.js";
export { AdmissionProfileProbes } from "./account-admission-probes.js";
import type { ProfileProbe } from "./account-admission-probes.js";
import { applicableCredentialUnusable } from "./account-evidence.js";
import type { OrchestratorDeps, RoutedAdapter, RunInput } from "./orchestrator.js";
import { OrchestratorCredentials } from "./orchestrator-credentials-cluster.js";

export { OrchestratorCredentials };
/** Model-first reviewer account resolution input, without a fabricated RunInput. */
export interface ReviewerProfileResolutionInput {
  repoRoot: string;
  harnessId: string;
  model: string | null;
  authPreference: AuthPreference;
  credentialProfileId: string | null;
  excludedProfileIds?: ReadonlySet<string>;
  /** The run's cancellation, under which an explicit seat's pin waits (#532). */
  signal?: AbortSignal;
}

export function reviewerProfileResolver(
  credentials: OrchestratorCredentials,
  repoRoot: string,
  signal?: AbortSignal,
): (
  input: Omit<ReviewerProfileResolutionInput, "repoRoot" | "signal">,
) => Promise<CredentialProfile | null> {
  return (input) => credentials.preflightReviewerProfile({ repoRoot, signal, ...input });
}

/** What a lane's admission tells its spawn about the account (`laneAccount`). */
export type AdmittedLane = RoutedAdapter["quotaAdmission"] &
  Pick<RoutedAdapter, "diagnosticGeneration" | "refusedLogins">;

/** The lane of one chain of attempts, which keeps the logins the vendor refused in it, with or
 * without the cross-run ledger. A sibling, a synthesis or a new run has a chain of its own. */
export function chainLane(lane: RoutedAdapter): RoutedAdapter {
  return { ...lane, refusedLogins: new Set() };
}

/** The lane of a race's synthesis: free of what the candidates' chains saw, it goes by the
 * cross-run ledger as a new run does. While that ledger holds the refusal of the login this lane
 * was admitted on, the synthesis takes a fresh choice without it; a newer sign-in clears that. */
export function synthesisLane(
  lane: RoutedAdapter,
  credentials: Pick<OrchestratorCredentials, "vendorQuotaObservations">,
  deps: Pick<OrchestratorDeps, "credentialUnusable">,
): RoutedAdapter {
  const refusedLogins = new Set<string>();
  const { profile, model, route } = lane.quotaAdmission;
  const quota = credentials.vendorQuotaObservations();
  const unusable = deps.credentialUnusable?.();
  if (profile && applicableCredentialUnusable(profile, { quota, unusable, model, route }))
    refusedLogins.add(profile.profile_id);
  return { ...lane, refusedLogins };
}

/** The account a lane spawns on: the one `model` was admitted on or, for another model and once
 * the vendor refused that login in this chain, a fresh choice without the refused ones. */
export async function laneAccount(
  credentials: Pick<OrchestratorCredentials, "preflightProfile" | "poolApiKeyRoute">,
  admission: AdmittedLane | undefined,
  lane: {
    input: RunInput;
    harnessId: string;
    model: string | null;
    log: EventLog | undefined;
    defaultRoute: "local_session" | "api_key" | null;
  },
): Promise<{ profile: CredentialProfile | null; forcedApiKeyRoute: boolean }> {
  const { input, harnessId, model } = lane;
  const refused = admission?.refusedLogins;
  // Q3=A: the PAID api_key route serves ONLY the EXPLICIT api_key preference (the
  // user's paid election, or the sole permitted service of an empty/exhausted pool),
  // never silently under auto, which terminalizes typed instead; the admission's
  // route carries the verdict.
  if (admission?.model === model && !refused?.has(admission.profile?.profile_id ?? "")) {
    const { profile, route } = admission;
    return { profile, forcedApiKeyRoute: profile === null && route === "managed_api_key" };
  }
  const profile = await credentials.preflightProfile(
    input,
    harnessId,
    model,
    lane.log,
    lane.defaultRoute,
    admission?.diagnosticGeneration,
    undefined,
    undefined,
    refused,
  );
  const forcedApiKeyRoute = profile === null && credentials.poolApiKeyRoute(input, harnessId);
  return { profile, forcedApiKeyRoute };
}

/** The slice of the Orchestrator this cluster reads; accessor functions so the
 * host can defer to deps assigned after this field initializes. */
export interface CredentialResolutionHost {
  config(repoRoot: string): ReturnType<typeof loadConfig>;
  registry(): AdapterRegistry;
  quotaSnapshots(): readonly QuotaAdmissionSnapshot[];
  quotaAbsences(): readonly QuotaAbsence[];
  /** What the same quota authority knows of each account's sharing, bonus reset and paid
   * extra usage (account-policy.ts); absent = nothing known. */
  accountFacts?(): readonly AccountPolicyFact[];
  credentialUnusable(): readonly CredentialUnusableObservation[];
  recordCredentialUnusable(obs: CredentialUnusableObservation): void;
  credentialObserverFactory?(): CredentialExecutionObserverFactory | undefined;
  credentialEvidence?(): CredentialEvidenceAuthority | undefined;
  /** #363 cross-run pre-progress refusal memory (absent = nothing remembered). */
  preProgressRefusals(): PreProgressRefusalMemory | undefined;
  /** Run-start login probes through the dated positive owner (INV-135), or a
   * physical rotation check that can only retire a positive. Absent: physical. */
  runStartProbe?(adapter: HarnessAdapter, rotation?: true): ProfileProbe | undefined;
  authPreferenceForHarness(
    repoRoot: string,
    harnessId: string,
    runPreference: RunInput["authPreference"],
  ): NonNullable<RunInput["authPreference"]>;
}

/**
 * INV-137: a mid-attempt credential rotation must move the spec's LANE home
 * with it. The lane env is keyed by the RESOLVED profile, so a rotated spec
 * that kept the pre-rotation env would write the rotated row's native session
 * into the PREVIOUS row's lane store while the session record points at the
 * rotated row — the next turn then provisions a fresh lane for that row and
 * its `--resume` silently starts over. Only a spec that actually RUNS in a
 * lane home is re-keyed: an isolated envelope keeps its disposable scoped
 * home. An ordinary in-place Agent keeps its native HOME; the resolver supplies
 * only what that account's session store takes from its lane (`laneConfigEnv`).
 * What the previous lane gave goes, even when the next account takes nothing:
 * a key must not start in the store of the login before it.
 */
export function rotatedSpecInLaneHome(
  previous: HarnessRunSpec,
  rotated: HarnessRunSpec,
  /** The caller's lane-env resolver, keyed by the resolved account (null =
   * this run has no lane home — non-thread one-shots). */
  laneEnvFor: (resolvedProfileId: string | null) => Record<string, string> | null,
  /** The spec build's pin fallback key (the run's requested profile id). */
  requestedProfileId: string | null,
): HarnessRunSpec {
  // The same key the spec build used (record and resume share one home).
  const previousLane = laneEnvFor(previous.credential_profile?.profile_id ?? requestedProfileId);
  if (!previousLane || previous.env?.["HOME"] !== previousLane["HOME"]) return rotated;
  const rotatedLane = laneEnvFor(rotated.credential_profile?.profile_id ?? null);
  if (!rotatedLane) return rotated;
  const kept = Object.entries(rotated.env ?? {}).filter(
    ([key, value]) => previousLane[key] !== value,
  );
  return { ...rotated, env: { ...Object.fromEntries(kept), ...rotatedLane } };
}
