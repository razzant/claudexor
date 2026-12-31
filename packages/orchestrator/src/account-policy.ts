import {
  POLL_REPEATED_AT,
  USAGE_CONFIRMED_AT,
  quotaWindowFreshness,
  type AccountPolicyFact,
  type CredentialProfile,
  type QuotaAdmissionSnapshot,
  type QuotaRequestKind,
} from "@claudexor/schema";
import {
  applicableCredentialUnusable,
  type CredentialProfileEvidence,
} from "./account-evidence.js";
import { vendorCredentialObservation } from "./credential-profiles.js";
import { quotaRefusalBasis } from "./quota-refusal-scope.js";
import { registeredSubscriptions } from "./account-pool.js";
import { fullWeeklyHold, profileQuotaBlock, type QuotaBlock } from "./credential-cooldown.js";
import {
  limitSubjectRoute,
  profileHeadroomBreach,
  type HeadroomBreach,
  type ProfilePolicy,
} from "./credential-profile-rotation.js";
import {
  WEEK_SECONDS,
  compareWeeklyResets,
  ordersByWeeklyReset,
  pollAppliesToWeek,
  usageReadings,
  windowGoverns,
} from "./weekly-reset-order.js";

/**
 * INV-135: manual and known extra-usage exclusions yield only to a pin. A weekly
 * reserve also binds pins and requires a current week. Reserve rows rank last.
 * A proven shared allowance keeps the highest reserve across disabled logins.
 * Only enabled logins supply roles, usage and dates. Each keeps its own readiness
 * and consent. Without proof of sharing, each account stands alone.
 */
export interface AccountRule {
  role: "auto" | "manual" | "reserve";
  /** Percent of the week that new work must leave; 0 = none. */
  weeklyKeepPercent: number;
  /** The other enabled accounts on the same proven allowance. */
  sharedWith: readonly string[];
  /** All other registered names, including disabled ones, for disclosure only. */
  registeredPeers: readonly string[];
  bonusExpiresAt: string | null;
  extraUsageEnabled: boolean | null;
  /** Why no automatic choice may take this account, as its rejection label; a pin may. */
  excluded: "manual_only" | "extra_usage_enabled" | null;
}

const NO_RULE: AccountRule = {
  role: "auto",
  weeklyKeepPercent: 0,
  sharedWith: [],
  registeredPeers: [],
  bonusExpiresAt: null,
  extraUsageEnabled: null,
  excluded: null,
};

export interface AccountLimits {
  breach: HeadroomBreach | null;
  block: QuotaBlock | null;
}

/** One choice's local proof. Keep it on the selected object, outside the
 * serializable profile. A second choice of the same row has its own proof. */
export type LoginGeneration = (harness: string, profile: string) => number;
const selectedLogins = new WeakMap<CredentialProfile, number>();
const assignedAllowances = new WeakMap<CredentialProfile, string>();
// A ready binding outside the rotation list can veto spending on later
// hops. Keep that proof separate from the accounts eligible to take over.
interface CreditPool {
  pool?: Iterable<CredentialProfile>;
  binding?: CredentialProfile;
}
const creditPools = new WeakMap<CredentialProfile, CreditPool>();

export const creditBinding = (current: CredentialProfile | null) =>
  current ? creditPools.get(current)?.binding : undefined;

/** A login window reads as unknown (`NaN`); only two known, different
 * generations prove the login changed. */
export function loginGenerationChanged(before: number, after: number): boolean {
  return Number.isFinite(before) && Number.isFinite(after) && before !== after;
}

/** One account stopped by a typed limit in the current attempt: keeps the registration
 * and login epoch that met the limit, plus its confirmed shared allowance key once known. */
export interface LimitedAccount {
  readonly profile: CredentialProfile;
  readonly generation?: number;
  sharedKey?: string;
}

function sameRegistration(a: CredentialProfile, b: CredentialProfile): boolean {
  return (
    a.profile_id === b.profile_id &&
    a.harness_id === b.harness_id &&
    a.credential_kind === b.credential_kind &&
    a.created_at === b.created_at &&
    a.isolation_locator === b.isolation_locator &&
    a.secret_ref === b.secret_ref
  );
}

export function selectLogin(
  profile: CredentialProfile,
  generation?: LoginGeneration,
  credit?: CreditPool,
) {
  if ((!generation && !credit?.pool && !credit?.binding) || profile.credential_kind === "api_key")
    return profile;
  const selected = { ...profile };
  if (credit) creditPools.set(selected, credit);
  if (generation) selectedLogins.set(selected, generation(profile.harness_id, profile.profile_id));
  return selected;
}

/** Embedders may supply a ready seat or route without going through the
 * pool. Bind that choice before even its first asynchronous preparation. */
export function preparedLogin(
  profile: CredentialProfile,
  current?: () => LoginGeneration | undefined,
) {
  return profile.credential_kind !== "api_key" && !selectedLogins.has(profile)
    ? selectLogin(profile, current?.(), creditPools.get(profile))
    : profile;
}

/** Schema parsing copies the row. Carry the choice across that copy only
 * when it names the same recipient. A rotation supplies its own choice. */
export function carrySelectedLogin(
  actual: CredentialProfile | null | undefined,
  selected: CredentialProfile | null | undefined,
  current?: () => LoginGeneration | undefined,
) {
  if (!actual || actual.credential_kind === "api_key") return;
  const same =
    selected?.profile_id === actual.profile_id && selected.harness_id === actual.harness_id;
  const pool = same && creditPools.get(selected);
  if (pool) creditPools.set(actual, pool);
  const epoch =
    (same ? selectedLogins.get(selected) : undefined) ??
    selectedLogins.get(actual) ??
    current?.()?.(actual.harness_id, actual.profile_id);
  if (epoch !== undefined) selectedLogins.set(actual, epoch);
}

export class AccountRules {
  private readonly creditEvidence?: () => CredentialProfileEvidence;
  private readonly rows = new Map<string, AccountRule>();
  private readonly facts: ReadonlyMap<string, AccountPolicyFact>;
  private readonly registered: CredentialProfile[];
  private readonly eligible: readonly string[];
  readonly bindingGeneration?: LoginGeneration;
  private readonly harnessId: string;
  /** Opt-in: an account whose week resets soon goes earlier. */
  readonly weeklyFirst: boolean;
  /** Opt-in: an account whose bonus reset expires soon goes earlier. */
  readonly bonusFirst: boolean;

  /** `registry` is the harness's whole registry, so a sharer outside the asked rows counts. */
  constructor(args: {
    registry: readonly CredentialProfile[];
    harnessId: string;
    policy?: Partial<ProfilePolicy>;
    facts?: readonly AccountPolicyFact[];
    bindingGeneration?: LoginGeneration;
    creditEvidence?: () => CredentialProfileEvidence;
  }) {
    const { harnessId, policy } = args;
    this.harnessId = harnessId;
    this.weeklyFirst = ordersByWeeklyReset(policy?.order, harnessId);
    this.bonusFirst = policy?.prioritize_expiring_bonus === true;
    const saved = new Map(Object.entries(policy?.accounts ?? {}));
    const facts = new Map(
      (args.facts ?? [])
        .filter((fact) => fact.harness_id === harnessId)
        .map((fact) => [fact.profile_id, fact]),
    );
    this.facts = facts;
    this.bindingGeneration = args.bindingGeneration;
    this.creditEvidence = args.creditEvidence;
    this.eligible = policy?.rotation_eligible ?? [];
    const registered = registeredSubscriptions(args.registry, harnessId);
    this.registered = registered;
    for (const row of registered) {
      if (!row.enabled) continue;
      const id = row.profile_id;
      const key = facts.get(id)?.shared_key;
      const allowance = key
        ? registered.filter((other) => facts.get(other.profile_id)?.shared_key === key)
        : [row];
      const group = allowance.filter((other) => other.enabled).map((other) => other.profile_id);
      const roles = group.map((member) => saved.get(member)?.role);
      const role = roles.includes("manual")
        ? "manual"
        : roles.includes("reserve")
          ? "reserve"
          : "auto";
      const extra = group.flatMap((member) => facts.get(member)?.extra_usage_enabled ?? []);
      const extraUsageEnabled = extra.length > 0 ? extra.includes(true) : null;
      const [bonusExpiresAt = null] = group
        .flatMap((member) => facts.get(member)?.bonus_expires_at ?? [])
        .sort((a, b) => Date.parse(a) - Date.parse(b));
      this.rows.set(id, {
        role,
        weeklyKeepPercent: Math.max(
          ...allowance.map((member) => saved.get(member.profile_id)?.weekly_keep_percent ?? 0),
        ),
        sharedWith: group.filter((member) => member !== id),
        registeredPeers: allowance.flatMap((other) =>
          other.profile_id === id ? [] : [other.profile_id],
        ),
        bonusExpiresAt,
        extraUsageEnabled,
        excluded:
          role === "manual"
            ? "manual_only"
            : policy?.skip_extra_usage && extraUsageEnabled
              ? "extra_usage_enabled"
              : null,
      });
    }
  }

  of(profileId: string): AccountRule {
    return this.rows.get(profileId) ?? NO_RULE;
  }

  /** A missing rule is harmless. A missing recipient is not. Compare only the
   * registration coordinates used for account service, never the display name. */
  current(profile: CredentialProfile): boolean {
    const row = this.registered.find((p) => p.profile_id === profile.profile_id);
    return (
      !!row?.enabled &&
      profile.enabled &&
      profile.harness_id === this.harnessId &&
      sameRegistration(row, profile)
    );
  }

  /** Whether `profile` is still the same registration and on the same known login generation. */
  private sameLogin(profile: CredentialProfile, generation?: number): boolean {
    const row = this.registered.find((p) => p.profile_id === profile.profile_id);
    if (!row || !sameRegistration(row, profile)) return false;
    if (!this.bindingGeneration) return true;
    if (generation === undefined || !Number.isFinite(generation)) return false;
    const current = this.bindingGeneration(this.harnessId, profile.profile_id);
    return Number.isFinite(current) && current === generation;
  }

  eligibleForAuto(id: string, bound?: string | null): boolean {
    return id === bound || !this.eligible.length || this.eligible.includes(id);
  }

  /** Re-read the selected login only. A pin can override its role, a usable
   * binding can override pool membership, neither can use a replacement. */
  assignmentHold(
    profile: CredentialProfile,
    { pinned, bound }: { pinned: boolean; bound?: string | null },
  ): string | null {
    if (!this.current(profile)) return "subscription disabled, removed or replaced";
    const id = profile.profile_id;
    if (this.bindingGeneration) {
      const epoch = this.bindingGeneration(this.harnessId, id);
      const selected = selectedLogins.get(profile);
      if (selected === undefined || (!Number.isFinite(selected) && Number.isFinite(epoch)))
        selectedLogins.set(profile, epoch);
      else if (loginGenerationChanged(selected, epoch)) return "subscription login changed";
      // An unrelated sign-in can hide the epoch while policy still knows this
      // login's allowance. Remember it on the actual recipient before dispatch.
      const key = this.facts.get(id)?.shared_key;
      if (key) assignedAllowances.set(profile, key);
      else assignedAllowances.delete(profile);
    }
    if (pinned) return null;
    if (!this.eligibleForAuto(id, bound)) return "no longer eligible for automatic selection";
    // Only a role exclusion ends assignment here. The quota check owns reserves.
    const rule = this.of(id);
    return rule.excluded ? heldByRule(rule, null) : null;
  }

  /** Snapshot one typed-limit stop for this run, latching its confirmed shared allowance if known. */
  limitSnapshot(profile: CredentialProfile): LimitedAccount {
    const generation =
      selectedLogins.get(profile) ?? this.bindingGeneration?.(this.harnessId, profile.profile_id);
    const entry: LimitedAccount = generation === undefined ? { profile } : { profile, generation };
    const assigned = assignedAllowances.get(profile);
    if (assigned) entry.sharedKey = assigned;
    else this.confirmLimit(entry);
    return entry;
  }

  /** Return `entry`'s confirmed shared allowance key, allowing late proof only for the same
   * registration and login generation. */
  confirmLimit(entry: LimitedAccount): string | undefined {
    if (entry.sharedKey) return entry.sharedKey;
    if (!this.sameLogin(entry.profile, entry.generation)) return undefined;
    const key = this.facts.get(entry.profile.profile_id)?.shared_key ?? undefined;
    if (key) entry.sharedKey = key;
    return key;
  }

  /** Record a typed-limit stop for `profile`, keeping any earlier confirmed entry for it. */
  recordLimited(
    limited: Set<LimitedAccount>,
    profile: CredentialProfile,
    captured?: LimitedAccount | null,
  ): LimitedAccount {
    for (const entry of limited) {
      if (sameRegistration(entry.profile, profile)) {
        if (!entry.sharedKey && captured?.sharedKey) entry.sharedKey = captured.sharedKey;
        this.confirmLimit(entry);
        return entry;
      }
    }
    const entry =
      captured && sameRegistration(captured.profile, profile)
        ? captured
        : this.limitSnapshot(profile);
    this.confirmLimit(entry);
    limited.add(entry);
    return entry;
  }

  /** The enabled accounts that share a proven exhausted allowance with these. */
  sharersOf(limited: Iterable<LimitedAccount>): string[] {
    const entries = [...limited];
    const keys = new Set<string>();
    for (const entry of entries) {
      const key = this.confirmLimit(entry);
      if (key) keys.add(key);
    }
    if (keys.size === 0) return [];
    return this.registered.flatMap((row) => {
      if (!row.enabled) return [];
      const key = this.facts.get(row.profile_id)?.shared_key;
      if (!key || !keys.has(key)) return [];
      if (entries.some((entry) => entry.profile.profile_id === row.profile_id)) return [];
      return [row.profile_id];
    });
  }

  /** The usage readings that speak for this account: on a shared allowance every sharer's
   * reads as its own. For quota questions only, never for a login or a credential refusal. */
  readings(
    snapshots: readonly QuotaAdmissionSnapshot[],
    profileId: string | null,
  ): readonly QuotaAdmissionSnapshot[] {
    const sharedWith = profileId === null ? [] : this.of(profileId).sharedWith;
    if (sharedWith.length === 0) return snapshots;
    return snapshots.map((snapshot) =>
      snapshot.subject.harness === this.harnessId &&
      snapshot.subject.credential_route === "vendor_native" &&
      sharedWith.includes(snapshot.subject.subject_id ?? "")
        ? { ...snapshot, subject: { ...snapshot.subject, subject_id: profileId } }
        : snapshot,
    );
  }

  /**
   * Whether usage refuses this account a new assignment: a live provider block, and the
   * breach of the collective threshold or of the account's own weekly reserve. A spent
   * window outranks the reserve (#318), and the reserve outranks the softer threshold,
   * whose window may reopen days earlier. An unreadable week says nothing beside a
   * refusal that is known.
   */
  limits(args: {
    snapshots: readonly QuotaAdmissionSnapshot[];
    profile: Pick<CredentialProfile, "harness_id" | "profile_id" | "credential_kind">;
    headroomThreshold: number;
    model?: string | null;
    requestKind?: QuotaRequestKind;
    now?: number;
    continuing?: boolean;
  }): AccountLimits & { readings: readonly QuotaAdmissionSnapshot[] } {
    const { profile, model, requestKind, now = Date.now() } = args;
    const { harness_id: harnessId, profile_id: profileId } = profile;
    const snapshots = this.readings(args.snapshots, profileId);
    const block = profileQuotaBlock(
      snapshots,
      harnessId,
      profileId,
      limitSubjectRoute(profile),
      model,
      new Date(now),
      requestKind,
    );
    const usage = profileHeadroomBreach(
      snapshots,
      harnessId,
      profileId,
      args.headroomThreshold,
      model,
      requestKind,
      now,
    );
    const keepPercent = args.continuing ? 0 : this.of(profileId).weeklyKeepPercent;
    if (keepPercent === 0 || (usage?.used_ratio ?? 0) >= 1)
      return { breach: usage, block, readings: snapshots };
    const week = weeklyKeepBreach({ ...args, snapshots, keepPercent, now });
    const outranked = week === null || (week.used_ratio === null && (usage ?? block) !== null);
    return { breach: outranked ? usage : week, block, readings: snapshots };
  }

  /** A late weekly hold in the ready pool must not turn included work into a paid
   * Auto send. Recheck only these registrations, without another login or catalog read. */
  creditHold(
    selected: CredentialProfile,
    snapshots: () => readonly QuotaAdmissionSnapshot[],
    model: string | null,
    pool: Iterable<CredentialProfile> | undefined = creditPools.get(selected)?.pool,
    bound?: string | null,
  ): string | null {
    if (!pool) return null;
    let readings: readonly QuotaAdmissionSnapshot[] | undefined;
    let evidence: CredentialProfileEvidence | undefined;
    for (const profile of pool) {
      const id = profile.profile_id;
      const rule = this.of(id);
      if (
        !rule.weeklyKeepPercent ||
        rule.excluded ||
        !this.current(profile) ||
        !this.eligibleForAuto(id, bound)
      )
        continue;
      const { breach, block } = this.limits({
        snapshots: (readings ??= snapshots()),
        profile,
        model,
        requestKind: "text",
        headroomThreshold: 1,
      });
      if (quotaRefusalBasis(breach, block)?.basis !== "owner_reserve") continue;
      // A confirmed refusal can supersede the earlier login probe. A failed catalog alone cannot.
      evidence ??= this.creditEvidence?.();
      if (
        evidence &&
        (applicableCredentialUnusable(profile, { ...evidence, model, route: "vendor_native" }) ||
          (evidence.quota &&
            vendorCredentialObservation(evidence.quota, this.harnessId, id)?.outcome === "revoked"))
      )
        continue;
      return `account "${id}": ${heldByRule(rule, breach)}`;
    }
    return null;
  }

  /** The bound at which native credits may take over: only a wholly spent allowance, so an
   * account with a weekly reserve never reaches it (no paid way around a protective rule). */
  creditThreshold(profileId: string, headroomThreshold: number): number {
    return Math.min(headroomThreshold, usedAt(this.of(profileId).weeklyKeepPercent));
  }

  /** The date that orders this account: the end of its week when the caller's order reads
   * one, the last day of its bonus reset under `prioritize_expiring_bonus`, or the sooner. */
  deadline(profileId: string, weeklyReset: number | null | undefined, now: number): number | null {
    const bonus = this.bonusFirst ? Date.parse(this.of(profileId).bonusExpiresAt ?? "") : NaN;
    const dates = [weeklyReset ?? NaN, bonus].filter((at) => at > now);
    return dates.length > 0 ? Math.min(...dates) : null;
  }
}

/** The used share of the week at which a reserve of this percent is reached. */
const usedAt = (keepPercent: number) => (100 - keepPercent) / 100;

/** Providers that state the remaining share are read as `1 - remaining`; that rounding
 * must not carry an account past its exact boundary. */
const ROUNDING = 1e-9;

/** After a restart the journal may have only the time of the poll that last gave these figures.
 * It takes the place of the repeat noted for the weekly dates, which can be an earlier one. */
const asConfirmed = (reading: QuotaAdmissionSnapshot): QuotaAdmissionSnapshot => {
  const at = reading[USAGE_CONFIRMED_AT];
  return at && reading.freshness !== "unknown"
    ? { ...reading, observed_at: at, freshness: "fresh", [POLL_REPEATED_AT]: undefined }
    : reading;
};

/**
 * The breach of an account's weekly reserve, or null when its latest usage poll shows
 * more left in every weekly window of this request. Only that poll can show it. Any fresh
 * reading can show the reserve reached, an earlier one too: two accounts on one allowance
 * are polled apart, and the stricter answer holds. So can the latest poll, or a run's later
 * reading, that has only aged while its window has not reset, since usage only grows inside
 * a window (a reading from before a bonus reset is `unknown`, not aged). Anything less
 * leaves the week unknown (`used_ratio: null`), and a protected account then takes no new
 * work. The poll that opens the week has to pass the collective threshold as well.
 */
function weeklyKeepBreach(args: {
  snapshots: readonly QuotaAdmissionSnapshot[];
  profile: Pick<CredentialProfile, "harness_id" | "profile_id">;
  keepPercent: number;
  headroomThreshold: number;
  model?: string | null;
  requestKind?: QuotaRequestKind;
  now: number;
}): HeadroomBreach | null {
  const { profile, keepPercent, now } = args;
  const governs = windowGoverns(profile.harness_id, args.model, args.requestKind);
  const confirmed = args.snapshots.map(asConfirmed);
  // The collective threshold reads the stored times, so after a restart it misses what a repeated
  // poll shows. If that poll shows a window spent, the stored times decide here too: a confirmed
  // time never turns the owner's refusal into the provider's, which may lead to paid credits.
  const over = profileHeadroomBreach(
    confirmed,
    profile.harness_id,
    profile.profile_id,
    args.headroomThreshold,
    args.model,
    args.requestKind,
    now,
  );
  const spent = (over?.used_ratio ?? 0) >= 1;
  const { own, poll, askedAt } = usageReadings(spent ? args.snapshots : confirmed, profile);
  const threshold = usedAt(keepPercent);
  let shown = false;
  for (const reading of own) {
    if (!pollAppliesToWeek(reading, args.requestKind) || !(Date.parse(reading.observed_at) <= now))
      continue;
    const latest = reading === poll || Date.parse(reading.observed_at) > askedAt;
    const weeks = reading.constraints.filter(
      (window) => window.window_seconds === WEEK_SECONDS && governs(window),
    );
    const fresh = (window: (typeof weeks)[number]) =>
      quotaWindowFreshness(reading, window, now) === "fresh";
    const reached = weeks.find(
      (window) =>
        window.used_ratio !== null &&
        window.used_ratio >= threshold - ROUNDING &&
        (fresh(window) ||
          (latest && reading.freshness === "stale" && Date.parse(window.resets_at ?? "") > now)),
    );
    if (reached)
      return {
        constraint_id: reached.id,
        used_ratio: reached.used_ratio,
        threshold,
        resets_at: keepPercent === 100 ? null : reached.resets_at,
        weekly_keep_percent: keepPercent,
      };
    if (reading === poll && askedAt <= now)
      shown =
        weeks.length > 0 && weeks.every((window) => window.used_ratio !== null && fresh(window));
  }
  if (shown && !spent) return over;
  return {
    constraint_id: null,
    used_ratio: null,
    threshold,
    resets_at: null,
    weekly_keep_percent: keepPercent,
  };
}

/** What a person reads about an account its own rules hold back, or null when none does. */
export function heldByRule(
  rule: Pick<AccountRule, "excluded"> & { weeklyKeepPercent?: number },
  breach: HeadroomBreach | null,
): string | null {
  if (rule.weeklyKeepPercent === 100 || breach?.weekly_keep_percent === 100)
    return fullWeeklyHold.held;
  if (rule.excluded === "manual_only") return "manual only; pin it to use it";
  if (rule.excluded === "extra_usage_enabled") return "paid extra usage is on; pin it to use it";
  if (!breach?.weekly_keep_percent) return null;
  return breach.used_ratio === null
    ? `current weekly usage is unknown, so its ${breach.weekly_keep_percent}% weekly reserve cannot be checked`
    : `weekly reserve of ${breach.weekly_keep_percent}% reached${breach.resets_at ? `; resets ${breach.resets_at}` : ""}`;
}

/** One eligible account's place among those of its harness. */
export interface AccountOrderKey {
  /** Known to be refused: behind every account that is not. */
  last: boolean;
  reserve: boolean;
  /** A live soft mark (a recent refusal, substitution or overload for this model). */
  marked: boolean;
  deadline: number | null;
}

/**
 * The order of automatic choices inside one harness, for the pool and for rotation alike:
 * ordinary accounts before reserve ones, unmarked before marked, then the soonest opted-in
 * date; 0 leaves the caller's own order.
 */
export function compareAccountOrder(a: AccountOrderKey, b: AccountOrderKey): number {
  return (
    Number(a.last) - Number(b.last) ||
    Number(a.reserve) - Number(b.reserve) ||
    Number(a.marked) - Number(b.marked) ||
    compareWeeklyResets(a.deadline, b.deadline)
  );
}
