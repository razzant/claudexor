import type {
  AccountObservationBinding,
  AccountObservationLedger,
  ModelCapabilityLedger,
} from "@claudexor/daemon";
import { redactSecrets } from "@claudexor/util";
import { codexAccountFingerprint } from "@claudexor/harness-codex";
import {
  AccountRules,
  BOUND_YIELD_OBSERVATION_KINDS,
  applicableCredentialUnusable,
  composeCredentialProfileEvidence,
  liveSoftObservationMarks,
  probeCredentialProfileStatus,
  profileStatusAdmits,
  staticRotationCandidates,
  type SoftObservationRecord,
  type VendorQuotaObservations,
} from "@claudexor/orchestrator";
import type {
  CredentialProfile,
  CredentialProfileStatus,
  CredentialUnusableObservation,
  GlobalConfig,
  ModelAccountChoice,
  ModelCallResult,
} from "@claudexor/schema";

/** Record substitution + quota/auth evidence for a settled model operation without
 * ever letting evidence maintenance erase an already-received model result. */
export function recordModelAttemptEvidence(args: {
  harnessId: string;
  sourceId: string;
  profileId: string;
  dispatched: boolean;
  result: ModelCallResult;
  observations: AccountObservationLedger;
  obsBinding: AccountObservationBinding;
  /** `ModelAdapter.statesModelMismatch`: only then does a null verdict prove a match. */
  statedModelMismatch?: boolean;
  evidence: {
    current: () => boolean;
    observe: (
      problem: ModelCallResult["problem"],
      usage: ModelCallResult["usage"] | undefined,
      model: string | null,
      dispatchedFailure: boolean,
      dispatched?: boolean,
      asRequested?: boolean,
    ) => void;
  };
  warn?: (message: string) => void;
}): void {
  const { result, evidence } = args;
  // The credential ledger hears the id that answered: an alias served on an
  // exact id is service of that id. The requested selector was served too only
  // when the adapter stated the match; a shared name or an unknown verdict
  // proves nothing. Soft ordering and capability evidence keep the selector
  // (model-capability-outcome.ts).
  const servedModel = result.route.model;
  const asRequested =
    args.statedModelMismatch === true &&
    result.modelMismatch === null &&
    result.outcome === "completed" &&
    result.problem === null;
  // Usage from a credential other than the managed login is no service of it.
  const usage = result.problem?.code === "credential_source_unconfirmed" ? undefined : result.usage;
  try {
    if (result.modelMismatch && evidence.current())
      args.observations.recordSubstitution(
        {
          harness_id: args.harnessId,
          profile_id: args.profileId,
          requested_model: result.modelMismatch.requested,
          account_fingerprint: result.route.accountFingerprint,
        },
        args.obsBinding,
      );
    if (
      result.route.source === args.sourceId &&
      result.route.credentialProfileId === args.profileId
    )
      evidence.observe(
        result.problem,
        usage,
        servedModel,
        args.dispatched && result.outcome === "failed",
        args.dispatched,
        asRequested,
      );
  } catch (error) {
    args.warn?.(`Model account evidence was not recorded: ${redactSecrets(String(error))}`);
  }
}

/** Return `account.preferredProfileId` only when it has no live capability, refusal, or server mark. */
export function boundPreferredProfileId(args: {
  account: ModelAccountChoice;
  harnessId: string;
  model: string | null;
  capabilities: ModelCapabilityLedger;
  observations: readonly SoftObservationRecord[];
  fingerprints: ReadonlyMap<string, string>;
}): string | null {
  if (args.account.mode !== "auto" || !args.account.preferredProfileId) return null;
  const preferredId = args.account.preferredProfileId;
  if (args.capabilities.state(args.harnessId, preferredId, args.model)) return null;
  const marks = liveSoftObservationMarks({
    observations: args.observations,
    harnessId: args.harnessId,
    model: args.model,
    now: Date.now(),
    fingerprints: args.fingerprints,
    kinds: BOUND_YIELD_OBSERVATION_KINDS,
  });
  return marks.isMarked(preferredId) ? null : preferredId;
}

/** Resolve one Auto pool pick, falling back to a soft-yielded preferred profile
 * if yielding it left the pool exhausted (e.g. restricted `rotation_eligible`). */
export async function resolveWithBoundFallback(args: {
  account: ModelAccountChoice;
  boundId: string | null;
  excluded: ReadonlySet<string>;
  signal: AbortSignal;
  isPoolExhausted: (error: unknown) => boolean;
  run: (boundProfileId: string | null) => Promise<CredentialProfile | null>;
}): Promise<CredentialProfile | null> {
  const yieldedPreferred =
    args.boundId === null &&
    args.account.mode === "auto" &&
    args.account.preferredProfileId &&
    !args.excluded.has(args.account.preferredProfileId)
      ? args.account.preferredProfileId
      : null;
  try {
    return await args.run(args.boundId);
  } catch (error) {
    args.signal.throwIfAborted();
    if (!yieldedPreferred || !args.isPoolExhausted(error)) throw error;
    return await args.run(yieldedPreferred);
  }
}

/** Pure local fingerprint reader for an owned profile store; zero network I/O. */
export function profileAccountFingerprint(profile: CredentialProfile): string | null {
  if (!profile.isolation_locator || profile.credential_kind !== "config_dir_login") return null;
  if (profile.harness_id === "codex") return codexAccountFingerprint(profile.isolation_locator);
  return null;
}

/** Populate missing verified fingerprints from owned local stores so alias pairs
 * share soft ordering marks on the very first overload without extra catalog I/O. */
export function seedProfileFingerprints(
  observations: AccountObservationLedger,
  profiles: readonly CredentialProfile[],
  harnessId?: string,
): void {
  for (const profile of profiles) {
    if (harnessId && profile.harness_id !== harnessId) continue;
    if (!profile.enabled || profile.credential_kind === "api_key") continue;
    if (observations.fingerprintOf(profile.harness_id, profile.profile_id) !== null) continue;
    const fp = profileAccountFingerprint(profile);
    if (fp) observations.noteFingerprint(profile.harness_id, profile.profile_id, fp);
  }
}

function candidateEligibleNow(args: {
  profile: CredentialProfile;
  harnessId: string;
  model: string;
  currentProfileId: string;
  currentFingerprint: string | null;
  headroomThreshold: number;
  rules: AccountRules;
  quota: VendorQuotaObservations;
  unusable: readonly CredentialUnusableObservation[];
  capabilities: ModelCapabilityLedger;
  observations: AccountObservationLedger;
  now: number;
}): boolean {
  const { profile, harnessId, model, headroomThreshold, rules, now } = args;
  if (!profile.enabled || profile.profile_id === args.currentProfileId) return false;
  // Neither an account no automatic choice may take, nor the current one's own allowance.
  const { excluded, sharedWith } = rules.of(profile.profile_id);
  if (excluded || sharedWith.includes(args.currentProfileId)) return false;
  const fingerprints = args.observations.fingerprintsFor(harnessId);
  const currentFp = args.currentFingerprint ?? fingerprints.get(args.currentProfileId) ?? null;
  const fp = fingerprints.get(profile.profile_id) ?? null;
  if (currentFp && fp === currentFp) return false;
  if (args.capabilities.state(harnessId, profile.profile_id, model) !== null) return false;
  const marks = liveSoftObservationMarks({
    observations: args.observations.live(),
    harnessId,
    model,
    now,
    fingerprints,
  });
  if (marks.isMarked(profile.profile_id, fp)) return false;
  if (
    applicableCredentialUnusable(
      { harness_id: harnessId, profile_id: profile.profile_id },
      { unusable: args.unusable, quota: args.quota, model, route: "vendor_native" },
    )
  )
    return false;
  const { snapshots } = args.quota;
  const { breach, block } = rules.limits({
    snapshots,
    profile,
    headroomThreshold,
    model,
    requestKind: "text",
    now,
  });
  return !breach && !block;
}

/**
 * Snapshot after an Auto overload/server_error: whether another distinct eligible
 * subscription account with no live mark or quota/auth block can serve now.
 * Reads live config/quota/marks before and after each probe await; returns `false`
 * with zero I/O when no unmarked non-alias candidate exists; stops on the first
 * verified ready sibling; returns `undefined` on indeterminate probe coverage or
 * shared catalog outage, and propagates caller cancellation.
 */
export async function otherCleanAccountsAvailable(args: {
  harnessId: string;
  model: string;
  currentProfileId: string;
  currentFingerprint: string | null;
  catalogOutage?: Error;
  config: () => GlobalConfig;
  probe?: (profile: CredentialProfile) => Promise<CredentialProfileStatus>;
  readQuota: () => VendorQuotaObservations;
  readUnusable: () => readonly CredentialUnusableObservation[];
  capabilities: ModelCapabilityLedger;
  observations: AccountObservationLedger;
  signal: AbortSignal;
}): Promise<boolean | undefined> {
  args.signal.throwIfAborted();
  // Under a shared endpoint outage we cannot prove every sibling is unavailable
  // (another account may still hold a dated catalog), nor can we sweep them.
  if (args.catalogOutage) return undefined;

  const readLive = () => {
    const cfg = args.config();
    const harnessCfg = cfg.harnesses[args.harnessId];
    const policy = harnessCfg?.profile_policy ?? {
      limit_action: "auto" as const,
      headroom_threshold: 1,
      rotation_eligible: [],
    };
    const profiles = cfg.credential_profiles.filter(
      (p) => p.harness_id === args.harnessId && p.credential_kind === "config_dir_login",
    );
    const quota = args.readQuota();
    return {
      harnessEnabled: harnessCfg?.enabled !== false,
      policy,
      profiles,
      rules: new AccountRules({
        registry: cfg.credential_profiles,
        harnessId: args.harnessId,
        policy,
        facts: quota.accountFacts,
      }),
      quota,
      unusable: args.readUnusable(),
    };
  };

  const initial = readLive();
  if (!initial.harnessEnabled) return false;
  seedProfileFingerprints(args.observations, initial.profiles, args.harnessId);
  const now = Date.now();
  const candidates = staticRotationCandidates({
    registry: initial.profiles,
    harnessId: args.harnessId,
    policy: initial.policy,
    current: null,
    excluded: new Set([args.currentProfileId]),
    rules: initial.rules,
  }).filter((profile) =>
    candidateEligibleNow({
      profile,
      harnessId: args.harnessId,
      model: args.model,
      currentProfileId: args.currentProfileId,
      currentFingerprint: args.currentFingerprint,
      headroomThreshold: initial.policy.headroom_threshold,
      rules: initial.rules,
      quota: initial.quota,
      unusable: initial.unusable,
      capabilities: args.capabilities,
      observations: args.observations,
      now,
    }),
  );

  if (candidates.length === 0) return false;

  let incomplete = false;
  for (const candidate of candidates) {
    args.signal.throwIfAborted();
    try {
      const raw = await probeCredentialProfileStatus(candidate, args.probe);
      args.signal.throwIfAborted();
      // Recheck only the probed candidate's live facts after the await (INV-135).
      const live = readLive();
      if (!live.harnessEnabled) return false;
      const currentRow = live.profiles.find((p) => p.profile_id === candidate.profile_id);
      if (!currentRow) continue;
      if (
        live.policy.rotation_eligible.length > 0 &&
        !live.policy.rotation_eligible.includes(currentRow.profile_id)
      )
        continue;
      if (
        !candidateEligibleNow({
          profile: currentRow,
          harnessId: args.harnessId,
          model: args.model,
          currentProfileId: args.currentProfileId,
          currentFingerprint: args.currentFingerprint,
          headroomThreshold: live.policy.headroom_threshold,
          rules: live.rules,
          quota: live.quota,
          unusable: live.unusable,
          capabilities: args.capabilities,
          observations: args.observations,
          now: Date.now(),
        })
      )
        continue;
      const status = composeCredentialProfileEvidence(raw, {
        quota: live.quota,
        unusable: live.unusable,
        model: args.model,
        route: "vendor_native",
      });
      if (profileStatusAdmits(currentRow, status, { unpinned: true })) return true;
      // probeCredentialProfileStatus converts thrown errors and missing probes into
      // unknown/not_run rather than throwing; treat indeterminate readiness as incomplete.
      if (status.availability === "unknown" && status.verification === "not_run") {
        incomplete = true;
      }
    } catch {
      args.signal.throwIfAborted();
      incomplete = true;
    }
  }
  return incomplete ? undefined : false;
}
