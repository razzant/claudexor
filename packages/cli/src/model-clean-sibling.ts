import type { AccountObservationLedger, ModelCapabilityLedger } from "@claudexor/daemon";
import { codexAccountFingerprint } from "@claudexor/harness-codex";
import {
  BOUND_YIELD_OBSERVATION_KINDS,
  applicableCredentialUnusable,
  composeCredentialProfileEvidence,
  limitSubjectRoute,
  liveSoftObservationMarks,
  probeCredentialProfileStatus,
  profileHeadroomBreach,
  profileQuotaBlock,
  profileStatusAdmits,
  staticRotationCandidates,
  type SoftObservationRecord,
  type VendorQuotaObservations,
} from "@claudexor/orchestrator";
import type {
  CredentialProfile,
  CredentialProfileStatus,
  CredentialUnusableObservation,
  ModelAccountChoice,
} from "@claudexor/schema";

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
): void {
  for (const profile of profiles) {
    if (!profile.enabled || profile.credential_kind === "api_key") continue;
    if (observations.fingerprintOf(profile.harness_id, profile.profile_id) !== null) continue;
    const fp = profileAccountFingerprint(profile);
    if (fp) observations.noteFingerprint(profile.harness_id, profile.profile_id, fp);
  }
}

/**
 * Snapshot after an Auto overload/server_error: whether another distinct eligible
 * subscription account with no live mark or quota/auth block can serve now.
 * Returns `false` with zero I/O when no unmarked non-alias candidate exists;
 * stops on the first verified ready sibling; returns `undefined` on incomplete
 * probe coverage and propagates caller cancellation.
 */
export async function otherCleanAccountsAvailable(args: {
  harnessId: string;
  model: string;
  currentProfileId: string;
  currentFingerprint: string | null;
  catalogOutage?: Error;
  profiles: readonly CredentialProfile[];
  policy: Parameters<typeof staticRotationCandidates>[0]["policy"];
  probe?: (profile: CredentialProfile) => Promise<CredentialProfileStatus>;
  quota: VendorQuotaObservations;
  unusable: readonly CredentialUnusableObservation[];
  capabilities: ModelCapabilityLedger;
  observations: AccountObservationLedger;
  signal: AbortSignal;
}): Promise<boolean | undefined> {
  args.signal.throwIfAborted();
  if (args.catalogOutage) return false;
  seedProfileFingerprints(args.observations, args.profiles);
  const fingerprints = args.observations.fingerprintsFor(args.harnessId);
  const now = Date.now();
  const marks = liveSoftObservationMarks({
    observations: args.observations.live(),
    harnessId: args.harnessId,
    model: args.model,
    now,
    fingerprints,
  });

  const candidates = staticRotationCandidates({
    registry: args.profiles,
    harnessId: args.harnessId,
    policy: args.policy,
    current: null,
    excluded: new Set([args.currentProfileId]),
  }).filter((profile) => {
    const fp = fingerprints.get(profile.profile_id) ?? null;
    if (args.currentFingerprint && fp === args.currentFingerprint) return false;
    if (args.capabilities.state(args.harnessId, profile.profile_id, args.model) !== null)
      return false;
    if (marks.isMarked(profile.profile_id, fp)) return false;
    if (
      applicableCredentialUnusable(
        { harness_id: args.harnessId, profile_id: profile.profile_id },
        {
          unusable: args.unusable,
          quota: args.quota,
          model: args.model,
          route: "vendor_native",
        },
      )
    )
      return false;
    if (
      profileHeadroomBreach(
        args.quota.snapshots,
        args.harnessId,
        profile.profile_id,
        args.policy.headroom_threshold,
        args.model,
        "text",
        now,
      )
    )
      return false;
    if (
      profileQuotaBlock(
        args.quota.snapshots,
        args.harnessId,
        profile.profile_id,
        limitSubjectRoute(profile),
        args.model,
        undefined,
        "text",
      )
    )
      return false;
    return true;
  });

  if (candidates.length === 0) return false;

  let incomplete = false;
  for (const candidate of candidates) {
    args.signal.throwIfAborted();
    try {
      const raw = await probeCredentialProfileStatus(candidate, args.probe);
      args.signal.throwIfAborted();
      const status = composeCredentialProfileEvidence(raw, {
        quota: args.quota,
        unusable: args.unusable,
        model: args.model,
        route: "vendor_native",
      });
      if (profileStatusAdmits(candidate, status, { unpinned: true })) return true;
    } catch (error) {
      args.signal.throwIfAborted();
      void error;
      incomplete = true;
    }
  }
  return incomplete ? undefined : false;
}
