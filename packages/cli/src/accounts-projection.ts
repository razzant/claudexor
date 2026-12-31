/**
 * Per-harness POOL AUTHORITY projection of the unified account model
 * (INV-135): every account is a named registry row; `accountPools` carries
 * the routing facts (the first candidate in ordinary pool order), computed ONCE on
 * the server by the same pool owner run admission uses so no surface
 * re-derives it. The legacy `harnessAccounts` carrier stays on the wire as
 * `[]` for strict old clients; its native "CLI login" pseudo-row is gone —
 * detected default-store logins are auto-registered as ordinary rows at
 * daemon start.
 */
import type {
  AccountIdentity,
  AccountPolicyFact,
  ControlHarnessAccountPool,
  CredentialProfile,
  CredentialProfileStatus,
  CredentialUnusableObservation,
  QuotaSnapshot,
} from "@claudexor/schema";
import { estimateEffectiveAuthRoute, profilePolicySupport } from "@claudexor/schema";
import { loadConfig } from "@claudexor/config";
import {
  AccountRules,
  accountPoolRows,
  effectiveAuthPreference,
  composeCredentialProfileEvidence,
  heldByRule,
  probeCredentialProfileStatus,
  profileStatusAdmits,
  selectFromAccountPool,
  usageRefusalText,
  weeklyResetAt,
  type VendorQuotaObservations,
} from "@claudexor/orchestrator";
import type { HarnessStatus } from "@claudexor/gateway";
import type { AccountEvidence, QuotaRegistry } from "@claudexor/daemon";
import { credentialProfilePolicyState } from "@claudexor/core";
import type { ModelLoginReadiness } from "./model-login-readiness.js";
import {
  displayAccountObservation,
  profileAccountIdentity,
  type DisplayRead,
} from "./account-observations.js";
import { seedProfileFingerprints } from "./model-clean-sibling.js";
import { buildGateway, buildRegistry } from "./registry.js";
import { WEEKLY_ORDER_HARNESSES } from "./settings-service.js";

/** The same shared limits as raw model discovery, including current text denials. */
export function accountCatalogQuota(registry: QuotaRegistry, accounts: AccountEvidence) {
  return { ...registry.read(), ...registry.readAdmission(), honored: accounts.unusable.honored() };
}

/**
 * Doctor readiness projection for one credential profile (INV-135) — the ONE
 * live probe the accounts response and the profile mutation receipts share.
 * Adapters without profile support report an honest unknown. Like an Accounts
 * refresh, its refusal retires a dated sign-in confirmation (#793).
 */
export async function profileDoctorStatus(
  profile: CredentialProfile,
  platform: NodeJS.Platform = process.platform,
  readiness?: ModelLoginReadiness,
): Promise<CredentialProfileStatus> {
  const adapter = buildRegistry().get(profile.harness_id);
  const policy = credentialProfilePolicyState({ adapter, registry: [profile], platform });
  if (!profile.enabled && disabledProfileSharesOsUserCredential(policy)) {
    return inactiveProfileStatus(profile, "This profile is disabled and was not probed.");
  }
  const probe =
    adapter?.probeCredentialProfile &&
    (readiness?.runStartProbe(adapter, true) ?? adapter.probeCredentialProfile.bind(adapter));
  return probeCredentialProfileStatus(profile, probe);
}

function inactiveProfileStatus(
  profile: CredentialProfile,
  detail: string,
): CredentialProfileStatus {
  return {
    profile_id: profile.profile_id,
    harness_id: profile.harness_id,
    availability: "unavailable",
    verification: "not_run",
    verification_source: "local_store",
    detail,
    last_verified_at: null,
  };
}

export function disabledProfileSharesOsUserCredential(
  state: ReturnType<typeof credentialProfilePolicyState>,
): boolean {
  return state.policy.identity_scope === "os_user";
}

/**
 * Accounts projection for one named profile. A rich adapter owns readiness and
 * identity in ONE call; adapters without it keep the existing doctor + owned-
 * store identity path. A malformed rich receipt loses identity and fails
 * closed through the shared readiness wrapper. Only a row that read carries
 * `later` (#793), its newest refusal since (`Read.later`); no wire object may carry it.
 */
export async function profileAccountProjection(
  profile: CredentialProfile,
  registry: readonly CredentialProfile[] = [profile],
  platform: NodeJS.Platform = process.platform,
  fresh = false,
  readiness?: ModelLoginReadiness,
): Promise<{
  profile: CredentialProfile;
  status: CredentialProfileStatus;
  identity: AccountIdentity | null;
  later?: DisplayRead["later"];
}> {
  const adapter = buildRegistry().get(profile.harness_id);
  const cardinality = credentialProfilePolicyState({ adapter, registry, platform });
  if (!profile.enabled && disabledProfileSharesOsUserCredential(cardinality)) {
    return {
      profile,
      status: inactiveProfileStatus(profile, "This profile is disabled and was not probed."),
      identity: profileAccountIdentity(profile),
    };
  }
  if (profile.enabled && cardinality.ambiguous) {
    return {
      profile,
      status: inactiveProfileStatus(
        profile,
        `${profile.harness_id} has ${cardinality.enabledProfileCount} enabled bindings on ${cardinality.platform}; disable extra profiles before this OS-user-scoped credential can be selected or probed.`,
      ),
      identity: profileAccountIdentity(profile),
    };
  }
  return {
    profile,
    ...(await displayAccountObservation(profile, adapter, fresh, undefined, readiness)),
  };
}

/**
 * The per-harness pool routing verdict (`GET /v2/account-pools` and the
 * additive `accountPools` key of the credential-profiles response). Routing
 * facts ONLY — account facts live on the profile rows. The API-key ROUTE
 * appears exclusively here (`api_key_route`) so legacy strict `next_up`
 * decoders never see an unknown kind.
 */
export async function accountPoolsProjection(
  repoRoot: string,
  accounts: AccountEvidence,
  quotaSnapshots: readonly QuotaSnapshot[] = [],
  snapshot?: {
    statuses?: readonly HarnessStatus[];
    profiles?: readonly { profile: CredentialProfile; status: CredentialProfileStatus }[];
    quota?: VendorQuotaObservations;
    unusable?: readonly CredentialUnusableObservation[];
    /** The account facts of the same admission read as `quotaSnapshots`. */
    accountFacts?: readonly AccountPolicyFact[];
  },
): Promise<ControlHarnessAccountPool[]> {
  const cfg = loadConfig(repoRoot).global;
  const harnessIds = [...buildRegistry({ includeFakes: false }).keys()].sort();
  let statuses: readonly HarnessStatus[] = snapshot?.statuses ?? [];
  if (!snapshot?.statuses) {
    try {
      statuses = await buildGateway({ includeFakes: false }).statusAll(
        { cwd: repoRoot },
        harnessIds,
      );
    } catch {
      statuses = [];
    }
  }
  const statusById = new Map(statuses.map((status) => [status.id, status]));
  const unusable = snapshot?.unusable ?? accounts.unusable.live();
  const profiles = (snapshot?.profiles ?? []).map((entry) => ({
    ...entry,
    status: composeCredentialProfileEvidence(entry.status, {
      quota: snapshot?.quota ?? {
        snapshots: quotaSnapshots,
        absences: [],
        honored: accounts.unusable.honored(),
      },
      unusable,
      model: cfg.harnesses[entry.profile.harness_id]?.default_model ?? null,
      route: entry.profile.credential_kind === "api_key" ? "managed_api_key" : "vendor_native",
    }),
  }));
  const readyProfiles = new Map<string, Set<string>>();
  for (const entry of profiles) {
    // next_up is an unpinned pool verdict: the same admission as pool routing.
    if (
      !entry.profile.enabled ||
      !profileStatusAdmits(entry.profile, entry.status, { unpinned: true })
    )
      continue;
    const ready = readyProfiles.get(entry.profile.harness_id) ?? new Set<string>();
    ready.add(entry.profile.profile_id);
    readyProfiles.set(entry.profile.harness_id, ready);
  }
  seedProfileFingerprints(accounts.observations, cfg.credential_profiles);
  const supported = profilePolicySupport();
  return harnessIds.map((harnessId): ControlHarnessAccountPool => {
    const h = cfg.harnesses[harnessId];
    const headroomThreshold = h?.profile_policy?.headroom_threshold ?? 1;
    const model = h?.default_model ?? null;
    // One value picks the account and is reported beside it, so a reader never
    // has to join next_up with settings of another moment (INV-135).
    const order = WEEKLY_ORDER_HARNESSES.has(harnessId) ? h?.profile_policy?.order : undefined;
    const rules = new AccountRules({
      registry: cfg.credential_profiles,
      harnessId,
      policy: h?.profile_policy,
      facts: snapshot?.accountFacts,
    });
    const rotationEligible = h?.profile_policy?.rotation_eligible ?? [];
    const inRotation = (id: string) =>
      rotationEligible.length === 0 || rotationEligible.includes(id);
    const now = Date.now();
    const judged = accountPoolRows(cfg.credential_profiles, harnessId).map((profile) => {
      const id = profile.profile_id;
      const rule = rules.of(id);
      const request = { profile, headroomThreshold, model, now };
      const limits = rules.limits({ ...request, snapshots: quotaSnapshots });
      const week = weeklyResetAt({ ...request, snapshots: limits.readings });
      const outside = inRotation(id) ? null : "outside the saved rotation list (rotation_eligible)";
      return { id, rule, limits, outside, week, held: heldByRule(rule, limits.breach) };
    });
    const policy = {
      accounts: judged.map(({ id, rule, outside, week, held }) => ({
        profile_id: id,
        role: rule.role,
        weekly_keep_percent: rule.weeklyKeepPercent,
        shared_with: [...rule.registeredPeers],
        weekly_resets_at: week === null ? null : new Date(week).toISOString(),
        bonus_expires_at: rule.bonusExpiresAt,
        extra_usage_enabled: rule.extraUsageEnabled,
        excluded_reason: outside ?? held,
      })),
      prioritize_expiring_bonus: rules.bonusFirst,
      skip_extra_usage: h?.profile_policy?.skip_extra_usage === true,
    };
    const pool = {
      harness_id: harnessId,
      order: order ?? "default",
      ...(Object.hasOwn(supported, harnessId) ? { policy } : {}),
    } as const;
    if (h?.enabled === false) {
      return {
        ...pool,
        next_up: {
          kind: "none",
          reason: `harness is disabled in settings (harnesses.${harnessId}.enabled=false)`,
        },
      };
    }
    const cardinality = credentialProfilePolicyState({
      adapter: buildRegistry({ includeFakes: false }).get(harnessId),
      registry: cfg.credential_profiles,
    });
    if (cardinality.ambiguous) {
      return {
        ...pool,
        next_up: {
          kind: "none",
          reason: `${harnessId} has an ambiguous enabled profile set; disable extra profiles before routing`,
        },
      };
    }
    // next_up must never advertise a row the runtime would not select: a
    // NON-EMPTY rotation_eligible list restricts the runtime's candidates
    // (staticRotationCandidates), so the projection applies the same filter.
    const ready = readyProfiles.get(harnessId) ?? new Set<string>();
    const eligibleReady =
      rotationEligible.length > 0 ? new Set([...ready].filter(inRotation)) : ready;
    const selection = selectFromAccountPool({
      registry: cfg.credential_profiles,
      harnessId,
      snapshots: quotaSnapshots,
      readyProfileIds: eligibleReady,
      headroomThreshold,
      order,
      rules,
      model,
      // Same pool owner as run admission, so a row with a live refusal or
      // overload mark is not advertised ahead of its clean siblings, and the
      // row that last served the default model leads its unknown-headroom ties.
      observations: accounts.observations.live().filter((row) => row.kind !== "substituted"),
      fingerprints: accounts.observations.fingerprintsFor(harnessId),
      lastService: accounts.services,
    });
    if (selection.outcome === "selected") {
      return {
        ...pool,
        next_up: { kind: "profile", profileId: selection.candidate.profile.profile_id },
      };
    }
    // Pool exhaustion is the typed `credential_pool_exhausted` terminal at
    // run time (owner Q3=A): the paid API-key ROUTE serves it ONLY under the
    // EXPLICIT api_key preference — never silently under auto — so next_up
    // advertises the paid route exactly when the runtime would take it.
    const preference = effectiveAuthPreference(h?.auth_preference, cfg.routing.auth_preference);
    const status = statusById.get(harnessId);
    const keyRouteReady =
      preference === "api_key" &&
      status !== undefined &&
      estimateEffectiveAuthRoute("api_key", status.authSources) === "api_key";
    if (keyRouteReady) {
      return { ...pool, next_up: { kind: "api_key_route" } };
    }
    // Enabled rows that are registered but not ready are named with what their
    // probe observed: an unanswered probe is unknown, never "not signed in".
    const unready = profiles.filter(
      (entry) =>
        entry.profile.harness_id === harnessId &&
        entry.profile.enabled &&
        entry.profile.credential_kind !== "api_key" &&
        !profileStatusAdmits(entry.profile, entry.status, { unpinned: true }),
    );
    // Once a rule holds an account back, no one sentence is true of all of them: each says
    // its own reason, in the order the pool terminal judges them.
    const whyNot = ({ id, rule, limits, outside, held }: (typeof judged)[number]): string => {
      if (outside) return outside;
      const status = unready.find((entry) => entry.profile.profile_id === id)?.status;
      return (
        heldByRule(rule, null) ??
        (status && (status.detail ?? `${status.availability}/${status.verification}`)) ??
        (limits.block ? null : held) ??
        usageRefusalText(limits.breach, limits.block) ??
        "not ready"
      );
    };
    return {
      ...pool,
      next_up: {
        kind: "none",
        // The rotation list alone keeps the existing readiness or exhaustion explanation.
        reason: judged.some(({ held }) => held !== null)
          ? `no enabled account can be chosen automatically (${judged.map((row) => `${row.id}: ${whyNot(row)}`).join("; ")})`
          : selection.outcome === "exhausted"
            ? selection.reopening === "unknown"
              ? "every enabled account is unavailable, and the vendor refused further usage on at least one with no reopening time named, so no reset is known (the paid API-key route requires the explicit api_key preference)"
              : `${selection.reserveOnly ? `every enabled account has reached its saved quota reserve (headroom_threshold ${Math.round(headroomThreshold * 100)}%) while the provider still reports quota left` : "every enabled account is over its quota window"}${selection.resets_at ? ` (earliest reset ${selection.resets_at})` : ""}; unpinned runs wait for the reset (the paid API-key route requires the explicit api_key preference)`
            : unready.length > 0
              ? `no enabled account is ready (${unready
                  .map(
                    ({ profile, status }) =>
                      `${profile.profile_id}: ${status.detail ?? `${status.availability}/${status.verification}`}`,
                  )
                  .join("; ")})`
              : "no enabled account is signed in for this harness; connect an account or pin one per-run (--profile)",
      },
    };
  });
}
