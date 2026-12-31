import type {
  AccountPolicyFact,
  AuthPreference,
  CredentialProfile,
  CredentialProfileStatus,
  CredentialUnusableObservation,
  HarnessEvent,
  QuotaAbsence,
  QuotaSnapshot,
} from "@claudexor/schema";
import {
  CredentialProfileStatus as CredentialProfileStatusSchema,
  isUnsupportedLocationStatus,
  quotaSourceTraits,
} from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";
import type { CredentialHonoredObservation, EnvMap, HarnessAdapter } from "@claudexor/core";
import type { EventLog } from "@claudexor/event-log";
import { emitMoveCustodyStatus } from "./laneStreamEvents.js";
import { discloseRootRefusal, resumeRootRefusal } from "./native-session-root.js";
import {
  applicableCredentialUnusable,
  composeCredentialProfileEvidence,
} from "./account-evidence.js";
export {
  effectiveLimitAction,
  limitSubjectRoute,
  nextEligibleProfile,
  planReactiveRotation,
  profileHeadroomBreach,
  rotateSpecOnTypedLimit,
  rotationRetryEligible,
  staticRotationCandidates,
  type ProfilePolicy,
} from "./credential-profile-rotation.js";
export { preflightDefaultSubject } from "./credential-preflight.js";

/**
 * The ONE resolve owner for credential profiles (INV-135): explicit id →
 * durable registry entry for exactly this harness. Unknown, disabled, or
 * harness-mismatched ids throw a typed refusal — an explicit profile must
 * never silently become the default credential ladder.
 */
export function resolveCredentialProfile(
  registry: readonly CredentialProfile[],
  wanted: string,
  harnessId: string,
): CredentialProfile {
  const match = registry.find((p) => p.profile_id === wanted && p.harness_id === harnessId);
  if (!match) {
    throw new Error(`credential profile "${wanted}" is not registered for harness "${harnessId}"`);
  }
  if (!match.enabled) {
    throw new Error(`credential profile "${wanted}" (${harnessId}) is disabled`);
  }
  return match;
}

/** credentialStreamRefusal stores the adapter code in detail. Poller and
 * probe observations use the same field for free text. */
export function pinnedVerificationSuffix(observation: CredentialUnusableObservation): string {
  return observation.harness_id === "claude" &&
    observation.source === "attempt_stream" &&
    observation.code === "capability_refused" &&
    observation.detail === "verification_required"
    ? ": verification_required"
    : "";
}

export async function selectedProfileAvailability(input: {
  registry: readonly CredentialProfile[];
  profileId?: string | null;
  harnessId: string;
  probe?: (profile: CredentialProfile) => Promise<CredentialProfileStatus>;
  /** The quota poller's authenticated vendor evidence, when the caller holds
   * it. Omitting it admits on the LOCAL store alone — which is the reading of
   * `verification: passed` that let a run dispatch into a revoked token. */
  quota?: VendorQuotaObservations | null;
  /** Live typed credential failures are stronger than a local LKG status.
   * Admission must reject the row before probing or dispatching it. */
  unusable?: readonly CredentialUnusableObservation[];
  model?: string | null;
  /** Only an already selected profile (explicit pin or durable binding) may
   * consume the adapter's bounded stale observation. Pool/rotation selection
   * remains fresh-only for it. */
  allowStale?: boolean;
  /** This choice is not an explicit pin (a durable binding or a pool row):
   * it may consume a `last_positive_after_timeout` stale basis (INV-135 #363). */
  unpinned?: boolean;
}): Promise<string | null> {
  if (!input.profileId) return null;
  let profile: CredentialProfile;
  try {
    profile = resolveCredentialProfile(input.registry, input.profileId, input.harnessId);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const evidence = {
    quota: input.quota,
    unusable: input.unusable,
    model: input.model,
    route:
      profile.credential_kind === "api_key"
        ? ("managed_api_key" as const)
        : ("vendor_native" as const),
  };
  const dead = applicableCredentialUnusable(
    { harness_id: input.harnessId, profile_id: profile.profile_id },
    evidence,
  );
  if (dead) {
    return (
      `credential profile "${profile.profile_id}" credential is unusable (${dead.code})` +
      (input.unpinned ? "" : pinnedVerificationSuffix(dead))
    );
  }
  if (!input.probe) return `harness "${input.harnessId}" has no profile probe`;
  const result = composeCredentialProfileEvidence(
    await probeCredentialProfileStatus(profile, input.probe),
    evidence,
  );
  return profileStatusAdmits(profile, result, {
    allowStale: input.allowStale === true,
    unpinned: input.unpinned === true,
  })
    ? "available"
    : (result.detail ?? `${result.availability}/${result.verification}`);
}

/** What the quota poller's last authenticated vendor contact says about ONE
 * credential subject's liveness. Null = the poller has no verdict to offer. */
export type VendorCredentialObservation =
  | { outcome: "honored"; observed_at: string }
  | { outcome: "revoked"; observed_at: string; detail: string };

/**
 * The poller's verdict for one profile, if it has one (INV-135 honesty).
 *
 * The quota poller ALREADY calls the vendor once a minute with each profile's
 * own token; a fresh snapshot from such a call means the credential was
 * honored, and a typed `auth_revoked` absence means it was rejected. Reading
 * that existing evidence is why profile verification can be live without a
 * probe run — a config-dir login has no cheaper liveness test than spending
 * quota on a mini-run, so building one would cost exactly what it measures.
 */
export function vendorCredentialObservation(
  quota: VendorQuotaObservations,
  harnessId: string,
  profileId: string | null,
): VendorCredentialObservation | null {
  const owns = (subject: QuotaSnapshot["subject"]): boolean =>
    subject.harness === harnessId && (subject.subject_id ?? null) === profileId;
  // A rejection outranks a cached success. The registry retires a snapshot the
  // vendor has contradicted, but snapshots and absences are read through two
  // separate calls, so a cycle landing between them can still hand this one
  // subject both. Reading the older success first is what made a revoked
  // credential report as honored; the fail-closed order is the honest one.
  const revoked = quota.absences.find(
    (item) => owns(item.subject) && item.reason === "auth_revoked",
  );
  const honored = quota.honored
    ?.filter(
      (item) =>
        item.harness_id === harnessId &&
        item.profile_id === profileId &&
        item.model === null &&
        (!revoked || item.credential_route === revoked.subject.credential_route) &&
        (!revoked || Date.parse(item.observed_at) > Date.parse(revoked.observed_at)),
    )
    .sort((a, b) => Date.parse(b.observed_at) - Date.parse(a.observed_at))[0];
  const snapshot = quota.snapshots.find(
    (item) =>
      owns(item.subject) &&
      quotaSourceTraits(item.source).vendorAuthenticated &&
      (!revoked || item.subject.credential_route === revoked.subject.credential_route) &&
      (!revoked || Date.parse(item.observed_at) > Date.parse(revoked.observed_at)),
  );
  if (revoked && !honored && !snapshot) {
    return {
      outcome: "revoked",
      observed_at: revoked.observed_at,
      detail: revoked.detail ?? "the vendor rejected this profile's credential",
    };
  }
  return honored
    ? { outcome: "honored", observed_at: honored.observed_at }
    : snapshot
      ? { outcome: "honored", observed_at: snapshot.observed_at }
      : null;
}

/** #793: a vendor location refusal dated strictly after the quota read's
 * rejection of the same profile is the newer answer for its diagnosis. An
 * equal, older or undated one is not, nor is any other status. */
export function refusalOutdatesRevocation(
  status: CredentialProfileStatus,
  observation: Pick<VendorCredentialObservation, "outcome" | "observed_at"> | null,
): boolean {
  return (
    observation?.outcome === "revoked" &&
    isUnsupportedLocationStatus(status) &&
    Date.parse(status.last_verified_at ?? "") > Date.parse(observation.observed_at)
  );
}

/** A newer location refusal supersedes an earlier failed check or poll, never
 * a stream refusal. Use the same marks for the probe and both pool diagnoses. */
export function poolCredentialMarks(
  marks: readonly CredentialUnusableObservation[] | undefined,
  status?: CredentialProfileStatus,
) {
  if (!status || !isUnsupportedLocationStatus(status)) return marks;
  const at = Date.parse(status.last_verified_at ?? "");
  return marks?.filter((mark) => {
    if (mark.profile_id !== status.profile_id || mark.harness_id !== status.harness_id) return true;
    const poll = mark.source === "vendor_poller" && mark.code === "auth_revoked";
    const probe = mark.source === "local_probe" && mark.code === "verification_failed";
    return !((poll || probe) && at > Date.parse(mark.observed_at));
  });
}

/**
 * Overlay the vendor's verdict onto a locally-probed profile status, so
 * `verification` means what a router assumes it means.
 *
 * The overlay may DOWNGRADE freely — a rejected credential is a fact the local
 * store cannot see, and it is exactly the case that made a `passed` profile
 * fail a run one minute later. It may not UPGRADE: a local probe that already
 * said "this dir is logged in under the wrong method" knows something the usage
 * endpoint does not, so a successful vendor call only re-stamps provenance on
 * an already-passing verdict. Absent a verdict the status is returned
 * untouched, still declaring `local_store`.
 */
export function withVendorCredentialObservation(
  status: CredentialProfileStatus,
  observation: VendorCredentialObservation | null,
): CredentialProfileStatus {
  if (!observation || refusalOutdatesRevocation(status, observation)) return status;
  if (observation.outcome === "revoked") {
    // The revocation replaces the verdict, so no earlier typed reason (#793) survives it.
    const { verification_reason: _reason, ...probed } = status;
    return {
      ...probed,
      verification: "failed",
      verification_source: "vendor",
      detail: redactSecrets(observation.detail),
      last_verified_at: observation.observed_at,
    };
  }
  if (status.verification !== "passed") return status;
  return {
    ...status,
    verification_source: "vendor",
    last_verified_at: observation.observed_at,
  };
}

/** The quota poller's evidence for every subject: what an authenticated vendor
 *  call last returned, and which subjects it could not answer for. */
export interface VendorQuotaObservations {
  snapshots: readonly QuotaSnapshot[];
  absences: readonly QuotaAbsence[];
  honored?: readonly CredentialHonoredObservation[];
  /** What the same polls proved about single accounts, read only by `AccountRules`. Absent from
   * a source without them: accounts then stand alone, with extra usage and bonuses unknown. */
  accountFacts?: readonly AccountPolicyFact[];
}

/**
 * The vendor-verified reading of ONE probed profile status — the single
 * composition behind every consumer of `profileStatusAdmits`: run admission,
 * rotation readiness, and the accounts projection. Keeping the overlay in one
 * place is the point: applying it on the listing branch alone is what let the
 * Accounts card say `revoked` while the router dispatched into the same token.
 *
 * `probeCredentialProfileStatus` guarantees the status carries its own
 * profile's identity, so the subject is read from the status itself. Without
 * quota evidence the local verdict stands untouched.
 */
export function vendorVerifiedProfileStatus(
  status: CredentialProfileStatus,
  quota: VendorQuotaObservations | null | undefined,
): CredentialProfileStatus {
  if (!quota) return status;
  return withVendorCredentialObservation(
    status,
    vendorCredentialObservation(quota, status.harness_id, status.profile_id),
  );
}

/**
 * One readiness predicate shared by run admission and accounts projection.
 * Fresh readiness admits every caller. A stale observation (always
 * unknown/not_run on a config-dir row) admits only by its basis: the generic
 * last-known-good grace keeps an already selected route alive (`allowStale`:
 * pin or durable binding), while a `last_positive_after_timeout` basis admits
 * an UNPINNED choice alone — binding, pool, rotation, `next_up` — and never an
 * explicit pin (owner-approved INV-135 amendment, #363).
 */
export function profileStatusAdmits(
  profile: Pick<CredentialProfile, "credential_kind">,
  result: { availability: string; verification: string; stale?: boolean; stale_basis?: string },
  options: { allowStale?: boolean; unpinned?: boolean } = {},
): boolean {
  const verificationAdmits =
    result.verification === "passed" ||
    (profile.credential_kind === "api_key" && result.verification === "not_run");
  const staleConfigDir =
    profile.credential_kind === "config_dir_login" &&
    result.stale === true &&
    result.availability === "unknown" &&
    result.verification === "not_run";
  const staleAdmits =
    staleConfigDir &&
    (result.stale_basis === "last_positive_after_timeout"
      ? options.unpinned === true
      : options.allowStale === true);
  return (result.availability === "available" && verificationAdmits) || staleAdmits;
}

/** One fail-closed profile doctor wrapper shared by Accounts and runtime
 * selection. Probe failures are readiness facts, never selector exceptions. */
export async function probeCredentialProfileStatus(
  profile: CredentialProfile,
  probe?: (profile: CredentialProfile) => Promise<CredentialProfileStatus>,
): Promise<CredentialProfileStatus> {
  if (!probe) {
    return {
      profile_id: profile.profile_id,
      harness_id: profile.harness_id,
      availability: "unknown",
      verification: "not_run",
      verification_source: "local_store",
      detail: `harness "${profile.harness_id}" has no profile probe`,
      last_verified_at: null,
    };
  }
  try {
    const result = CredentialProfileStatusSchema.parse(await probe(profile));
    if (result.profile_id !== profile.profile_id || result.harness_id !== profile.harness_id) {
      throw new Error("profile readiness probe returned status for a different profile");
    }
    return {
      ...result,
      ...(result.detail === undefined ? {} : { detail: redactSecrets(result.detail) }),
    };
  } catch (error) {
    return {
      profile_id: profile.profile_id,
      harness_id: profile.harness_id,
      availability: "unknown",
      verification: "not_run",
      verification_source: "local_store",
      detail: `profile readiness probe failed: ${redactSecrets(
        error instanceof Error ? error.message : String(error),
      )}`,
      last_verified_at: null,
    };
  }
}

/** Same precedence used by run admission: the first explicit route wins;
 * `auto` means fall through rather than shadow a more general setting. */
export function effectiveAuthPreference(
  ...values: Array<AuthPreference | null | undefined>
): AuthPreference {
  return (
    values.find((value) => value !== undefined && value !== null && value !== "auto") ?? "auto"
  );
}

/** The preference for a lane's send and the reads it uses. A verified native
 * pin selects `subscription`; a paid admission implements an explicit election.
 * Absent either, keep the effective preference even with an API-key estimate. */
export function laneSendAuthPreference(
  lane: { forcedApiKeyRoute: boolean; pinnedNative: boolean },
  run: AuthPreference | undefined,
  config:
    | {
        harnesses?: Record<string, { auth_preference?: AuthPreference | null } | undefined>;
        routing?: { auth_preference?: AuthPreference | null };
      }
    | undefined,
  harnessId: string,
): AuthPreference {
  const requested = effectiveAuthPreference(
    run,
    config?.harnesses?.[harnessId]?.auth_preference,
    config?.routing?.auth_preference,
  );
  if (lane.pinnedNative) return "subscription";
  // An estimated paid route is not an explicit election. Keep Auto on the wire
  // so the adapter can prove the source and disclose any permitted switch.
  return lane.forcedApiKeyRoute && requested !== "auto" ? "api_key" : requested;
}

/** `laneSendAuthPreference` for a lane whose send names its admitted model. */
export function admittedLaneAuthPreference(
  admission: {
    profile: CredentialProfile | null;
    route: "vendor_native" | "managed_api_key" | null;
    pinnedNative?: true;
  },
  run: AuthPreference | undefined,
  config: Parameters<typeof laneSendAuthPreference>[2],
  harnessId: string,
): AuthPreference {
  return laneSendAuthPreference(
    {
      forcedApiKeyRoute: admission.profile === null && admission.route === "managed_api_key",
      pinnedNative: admission.profile === null && admission.pinnedNative === true,
    },
    run,
    config,
    harnessId,
  );
}

/** A recorded vendor session a lane may resume. `originCwd` is the only folder it can
 * resume in (`resumeKeepsCreationCwd`); for any other harness it is absent. */
export interface ResumableSession {
  sessionId: string;
  profileId: string | null;
  originCwd?: string;
}

/** Records a native session for later resume. profileId = the row holding it now: rotation or an
 * accepted move makes it differ from the requested one; originCwd as in `ResumableSession`.
 * Return false if the write was skipped. A void observer acknowledges by returning normally. */
export type SessionObserver = (
  harnessId: string,
  nativeSessionId: string,
  observedModel?: string | null,
  profileId?: string | null,
  originCwd?: string,
) => boolean | void;

/**
 * INV-135 at the engine boundary: a cached vendor session resumes ONLY under
 * exactly the profile it was recorded with (null-default equality included) —
 * regardless of what the caller's map claims. Preflight rotation changing the
 * profile therefore starts fresh.
 */
export function resumeSessionForProfile(
  cached: ResumableSession | undefined,
  profile: CredentialProfile | null,
): string | null {
  if (!cached) return null;
  return (cached.profileId ?? null) === (profile?.profile_id ?? null) ? cached.sessionId : null;
}

/** Where one send's child looks for its thread's session (`claudeResumeScope`). */
export interface ResumeScope {
  cwd: string;
  /** Names the store to the adapter (`storeEnvFor`). */
  env: EnvMap;
  /** Different stores share the same thread binding when there is no account row. */
  requireTranscript: boolean;
}

/** The cached binding is a candidate, not permission to open pending custody or to
 * resume away from the folder a session is bound to (`cwd` is where this send works).
 * Deciding before the thread packet is built keeps its prior turns available.
 * A null scope is a home that keeps no session (a Deep Scan scout on a token or
 * key): it starts fresh, which is no custody problem to report. */
export async function resumeReadySessionForProfile(
  cached: ResumableSession | undefined,
  profile: CredentialProfile | null,
  adapter: HarnessAdapter | undefined,
  log: Pick<EventLog, "emit"> | undefined,
  cwd: string,
  scope?: ResumeScope | null,
): Promise<string | null> {
  const id = resumeSessionForProfile(cached, profile);
  if (!id || !adapter) return id;
  const elsewhere = resumeRootRefusal(adapter, cached?.originCwd, cwd);
  if (elsewhere) {
    if (log) discloseRootRefusal((type, data) => log.emit(type, data), adapter.id, elsewhere);
    return null;
  }
  if (!adapter.continuity?.resumeBlocked) return id;
  if (scope === null) return null;
  let invalidStore = false;
  let reason: string | null;
  try {
    reason = await adapter.continuity.resumeBlocked(id, scope);
  } catch (error) {
    invalidStore = true;
    reason = error instanceof Error ? error.message : String(error);
  }
  if (!reason) return id;
  if (log)
    emitMoveCustodyStatus((type, data) => log.emit(type, data), adapter.id, reason, {
      code: invalidStore ? "native_session_store_unverified" : "native_session_move_unresolved",
    });
  return null;
}

/**
 * Record a harness-emitted native session id for future thread resume; the
 * observer never fails the run. profileId is the adapter's per-event stamp —
 * the EFFECTIVE profile (rotation makes it differ from the requested id).
 */
export function observeNativeSessionEvent(
  input: { onSessionObserved?: SessionObserver } | undefined,
  harnessId: string,
  ev: HarnessEvent,
  originCwd?: string,
): boolean {
  if (!input?.onSessionObserved || ev.type !== "started") return false;
  const nid = ev.payload?.["native_session_id"];
  if (typeof nid === "string" && nid.length > 0) {
    try {
      const recorded = input.onSessionObserved(
        harnessId,
        nid,
        ev.observed_model ?? null,
        ev.credential_profile_id ?? null,
        ...(originCwd === undefined ? [] : [originCwd]),
      );
      return recorded !== false;
    } catch {
      /* observer errors must never fail the run */
    }
  }
  return false;
}
