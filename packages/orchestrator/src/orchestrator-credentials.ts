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
  AuthPreference,
  CredentialProfile,
  CredentialUnusableObservation,
  HarnessRunSpec,
  QuotaAbsence,
  QuotaAdmissionSnapshot,
} from "@claudexor/schema";
import type { loadConfig } from "@claudexor/config";
import type {
  AdapterRegistry,
  CredentialEvidenceAuthority,
  CredentialExecutionObserverFactory,
  HarnessAdapter,
} from "@claudexor/core";
import type { PreProgressRefusalMemory } from "./pre-progress-refusal.js";
export { AdmissionProfileProbes } from "./account-admission-probes.js";
import type { ProfileProbe } from "./account-admission-probes.js";
import type { RunInput } from "./orchestrator.js";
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

/** The slice of the Orchestrator this cluster reads; accessor functions so the
 * host can defer to deps assigned after this field initializes. */
export interface CredentialResolutionHost {
  config(repoRoot: string): ReturnType<typeof loadConfig>;
  registry(): AdapterRegistry;
  quotaSnapshots(): readonly QuotaAdmissionSnapshot[];
  quotaAbsences(): readonly QuotaAbsence[];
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
 * home (sessions are never retained there), and an in-place agent turn keeps
 * the native environment (adapters derive per-row state homes from the
 * resolved profile itself).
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
  return rotatedLane ? { ...rotated, env: { ...rotated.env, ...rotatedLane } } : rotated;
}
