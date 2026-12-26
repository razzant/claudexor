/**
 * Pure reactive vendor-limit cooldown merging and per-constraint observation
 * timestamp tracking, split from quota-registry-support.ts (complexity ratchet).
 */
import {
  REACTIVE_COOLDOWN_SOURCE,
  REOPENING_UNKNOWN_COOLDOWN_ID,
  UNDATED_LIMIT_RECHECK_MS,
  isReopeningUnknownCooldownId,
  quotaSnapshotIdentity,
  vendorResetDayCooldownEnd,
  type CredentialRoute,
  type HarnessEvent,
  type QuotaConstraint,
  type QuotaSnapshot,
  type QuotaSource,
  type QuotaWindowSupersession,
} from "@claudexor/schema";
import { hashJson } from "@claudexor/util";

/** Snapshots older than this are pruned from every projection read (W17):
 * a day-old observation is not quota truth, just footer clutter. */
export const MAX_SNAPSHOT_AGE_MS = 24 * 60 * 60_000;

interface ReactiveCooldownInput {
  harness: string;
  credentialRoute: CredentialRoute;
  event: HarnessEvent;
  source: QuotaSource;
  /** The registry's current snapshots; this subject's own cooldown record is extended. */
  current: Iterable<QuotaSnapshot>;
  /** Per-constraint real observation times (`constraint.id -> ms`) for `existing`. */
  constraintObservedAt?: ReadonlyMap<string, number>;
  /** Instant (ms) of this subject's last credential replacement. It is the only
   * fact that excludes a late event as "from before the replacement"; an
   * ordinary measurement that happened to leave the record empty is not one. */
  replacedAt?: number;
}

/** Ended when every end the window states has passed: its effective release is
 * the LATER of `resets_at` and `cooldown_until` (`quotaSnapshotAvailability`:
 * a window blocks until every active condition lifts), whether or not it blocks
 * now. A window that states no end is unknown, never ended, and so is a refusal
 * with no reopening (#558): it stays as evidence, as no read retires it either
 * (`withoutSupersededQuotaConstraints`). */
function released(constraint: QuotaConstraint, now: number): boolean {
  if (isReopeningUnknownCooldownId(constraint.id)) return false;
  const ends = [constraint.resets_at, constraint.cooldown_until].flatMap((at) =>
    at ? [Date.parse(at)] : [],
  );
  return ends.length > 0 && ends.every((at) => Number.isFinite(at) && at <= now);
}

export function isExpiredScopedCooldown(
  source: QuotaSnapshot["source"],
  constraint: QuotaConstraint,
  now: number,
): boolean {
  // Every reactive cooldown source (the upsertCooldown producers), not a claude-only
  // name check: an expired scoped sibling never hides a newer active one (Q24 generalized).
  return (
    Object.values(REACTIVE_COOLDOWN_SOURCE).includes(source) &&
    constraint.id.startsWith("cooldown:") &&
    released(constraint, now)
  );
}

/** Merge a reactive vendor-limit event into this subject's existing cooldown
 * snapshot, ordering competing same-scope refusals by their real observation
 * time while keeping independent scopes and the newer snapshot timestamp. */
function mergeReactiveCooldown(
  input: ReactiveCooldownInput,
  now: Date,
): {
  snapshot: QuotaSnapshot;
  existing: QuotaSnapshot | undefined;
  accepted: boolean;
  observedAt: Map<string, number>;
} {
  const { harness, credentialRoute, event, source } = input;
  // The event's profile stamp scopes the cooldown to ITS subject (round-11):
  // a profiled limit never cools the default subject down (or vice versa).
  const profileId = event.credential_profile_id ?? null;
  const existing = [...input.current].find(
    (snapshot) =>
      snapshot.subject.harness === harness &&
      snapshot.subject.credential_route === credentialRoute &&
      (snapshot.subject.subject_id ?? null) === profileId &&
      snapshot.source === source,
  );
  const reset = event.rate_limit?.resets_at ?? null;
  const delay = event.rate_limit?.retry_delay_ms ?? null;
  const nowMs = now.getTime();
  // A day-granular vendor reset (A1 payload) bounds the cooldown at end-of-day UTC.
  const cooldownUntil =
    reset ??
    vendorResetDayCooldownEnd(event.payload) ??
    new Date(nowMs + (typeof delay === "number" ? delay : UNDATED_LIMIT_RECHECK_MS)).toISOString();
  // #558 / #819: a usage refusal with no reopening time keeps its provenance in
  // the cooldown's own engine-owned identity: no usage or reset is invented for
  // it. Qualify both unknown-reopening and unnamed timed limits by their model
  // scope so an account-wide Individual refusal and a scoped Third-party
  // refusal (or distinct Cursor members) never overwrite each other.
  const models = event.rate_limit?.applies_to_models;
  const prefixes = event.rate_limit?.applies_to_model_prefixes;
  const scopeSuffix = models?.length
    ? `model:${[...models].sort().join(",")}`
    : prefixes?.length
      ? `prefix:${[...prefixes].sort().join(",")}`
      : null;
  const constraintId =
    event.rate_limit?.reopening === "unknown"
      ? scopeSuffix
        ? `${REOPENING_UNKNOWN_COOLDOWN_ID}:${scopeSuffix}`
        : REOPENING_UNKNOWN_COOLDOWN_ID
      : event.rate_limit?.constraint_id
        ? `cooldown:${event.rate_limit.constraint_id}`
        : scopeSuffix
          ? `cooldown:${scopeSuffix}`
          : "cooldown";
  const incomingTs = Date.parse(event.ts);
  const existingTs = existing ? Date.parse(existing.observed_at) : Number.NaN;
  const observedAt =
    existing &&
    Number.isFinite(existingTs) &&
    (!Number.isFinite(incomingTs) || existingTs > incomingTs)
      ? existing.observed_at
      : event.ts;
  const priorConstraint = existing?.constraints.find((c) => c.id === constraintId);
  const trackedTs = input.constraintObservedAt?.get(constraintId);
  const priorObservedAt = trackedTs ?? (priorConstraint !== undefined ? existingTs : Number.NaN);
  const nextObservedAt = new Map<string, number>(input.constraintObservedAt);
  if (existing && Number.isFinite(existingTs)) {
    for (const c of existing.constraints) {
      if (!nextObservedAt.has(c.id)) nextObservedAt.set(c.id, existingTs);
    }
  }
  const incomingStaleForScope =
    Number.isFinite(priorObservedAt) && Number.isFinite(incomingTs) && incomingTs < priorObservedAt;
  const retiredBefore =
    input.replacedAt !== undefined &&
    Number.isFinite(input.replacedAt) &&
    Number.isFinite(incomingTs) &&
    incomingTs < input.replacedAt;
  if (existing && (incomingStaleForScope || retiredBefore)) {
    return { snapshot: existing, existing, accepted: false, observedAt: nextObservedAt };
  }
  if (Number.isFinite(incomingTs)) nextObservedAt.set(constraintId, incomingTs);
  const snapshot: QuotaSnapshot = {
    subject: existing?.subject ?? {
      harness,
      credential_route: credentialRoute,
      plan_label: null,
      subject_id: event.credential_profile_id ?? null,
    },
    source,
    observed_at: observedAt,
    freshness: "fresh",
    constraints: [
      ...(existing?.constraints.filter(
        (constraint) =>
          constraint.id !== constraintId && !isExpiredScopedCooldown(source, constraint, nowMs),
      ) ?? []),
      {
        id: constraintId,
        // #318: a Cursor billing refusal names itself in the readiness display
        // during the bounded recheck interval (quota-command and the app's
        // QuotaPresentation render the label). It says what happened on the
        // profile (a prior attempt got an invoice refusal), not that whoever is
        // signed in there now owes it. Additive: only the Cursor billing
        // classifier sets this payload flag, so every other provider's cooldown
        // keeps the generic label and the constraint id / reset / cooldown
        // semantics are unchanged.
        label:
          event.payload?.["cursor_billing_refusal"] === true
            ? "Profile recheck (prior Cursor invoice refusal)"
            : "Cooldown",
        ...(event.rate_limit?.applies_to_models !== undefined
          ? { applies_to_models: event.rate_limit.applies_to_models }
          : {}),
        ...(event.rate_limit?.applies_to_model_prefixes
          ? { applies_to_model_prefixes: event.rate_limit.applies_to_model_prefixes }
          : {}),
        ...(event.rate_limit?.applies_to_request_kinds
          ? { applies_to_request_kinds: event.rate_limit.applies_to_request_kinds }
          : {}),
        used_ratio: null,
        window_seconds: null,
        resets_at: reset,
        cooldown_until: cooldownUntil,
      },
    ],
  };
  return { snapshot, existing, accepted: true, observedAt: nextObservedAt };
}

/** The reactive vendor-limit cooldown snapshot for a harness event: the
 * existing subject's constraints minus the superseded/expired cooldown, plus
 * the new bounded cooldown window. Pure: it only reads the snapshots it is handed. */
export function reactiveCooldownSnapshot(input: ReactiveCooldownInput, now: Date): QuotaSnapshot {
  return mergeReactiveCooldown(input, now).snapshot;
}

/** Merge a harness rate-limit event against the registry's indexed snapshot
 * and per-constraint observation map for that subject. */
export function mergeSubjectReactiveCooldown(
  harness: string,
  credentialRoute: CredentialRoute,
  event: HarnessEvent,
  snapshots: ReadonlyMap<string, QuotaSnapshot>,
  cooldownObservedAt: ReadonlyMap<string, Map<string, number>>,
  supersededWindows: ReadonlyMap<string, QuotaWindowSupersession>,
  now: Date,
) {
  const source = REACTIVE_COOLDOWN_SOURCE[harness] ?? "codex_rollout";
  const key = quotaSnapshotIdentity({
    subject: {
      harness,
      credential_route: credentialRoute,
      plan_label: null,
      subject_id: event.credential_profile_id ?? null,
    },
    source,
    constraints: [],
  });
  const existing = snapshots.get(key);
  return mergeReactiveCooldown(
    {
      harness,
      credentialRoute,
      event,
      source,
      current: existing ? [existing] : [],
      constraintObservedAt: cooldownObservedAt.get(key),
      ...(supersededWindows.has(key)
        ? { replacedAt: Date.parse(supersededWindows.get(key)!.observed_at) }
        : {}),
    },
    now,
  );
}

/** Build the normalized snapshot carried by a typed harness `quota` event. */
export function quotaEventSnapshot(
  harnessId: string,
  credentialRoute: CredentialRoute,
  event: HarnessEvent,
  snapshots: ReadonlyMap<string, QuotaSnapshot>,
  now: number,
): QuotaSnapshot | null {
  const quota = event.quota;
  if (!quota) return null;
  const snapshot: QuotaSnapshot = {
    subject: {
      harness: harnessId,
      credential_route: credentialRoute,
      plan_label: quota.plan_label,
      // Reconcile the subject with the event's Claudexor profile stamp
      // (round-17 #2): a profiled run's quota must never register as the
      // engine-default subject just because the vendor record carries no
      // subject of its own. The profile stamp is the binding key used for
      // routing and quota attribution, not a claim about physical custody.
      subject_id: event.credential_profile_id ?? quota.subject_id ?? null,
    },
    constraints: quota.constraints,
    source: quota.source,
    observed_at: event.ts,
    freshness: "fresh",
  };
  // Codex rollout usage and reactive refusals share a full-snapshot slot.
  // Usage replaces measurements only. Retain the refusal's own timestamps.
  if (quota.source === "codex_rollout" && harnessId === "codex") {
    const prior = snapshots.get(quotaSnapshotIdentity(snapshot));
    const retained = prior?.constraints.filter(
      (c) => isReactiveCooldownConstraint(c) && !released(c, now),
    );
    if (retained?.length)
      snapshot.constraints = [
        ...quota.constraints.filter((c) => !retained.some((r) => r.id === c.id)),
        ...retained,
      ];
  }
  return snapshot;
}

/** Apply a snapshot into registry state while keeping per-constraint reactive
 * observation timestamps synchronized for live updates and journal replay. */
export function applyQuotaSnapshot(
  snapshots: Map<string, QuotaSnapshot>,
  supersededWindows: ReadonlyMap<string, QuotaWindowSupersession>,
  cooldownObservedAt: Map<string, Map<string, number>>,
  snapshot: QuotaSnapshot,
  constraintObservedAt?: ReadonlyMap<string, number>,
): void {
  const key = quotaSnapshotIdentity(snapshot);
  const cutoff = supersededWindows.get(key);
  if (cutoff && Date.parse(snapshot.observed_at) < Date.parse(cutoff.observed_at)) return;
  const previous = snapshots.get(key);
  snapshots.set(key, snapshot);
  syncCooldownObservedAt(cooldownObservedAt, key, previous, snapshot, constraintObservedAt);
}

/** Record an incremental-window supersession cutoff and drop older window rows. */
export function applyQuotaWindowSupersession(
  supersededWindows: Map<string, QuotaWindowSupersession>,
  snapshots: Map<string, QuotaSnapshot>,
  value: QuotaWindowSupersession,
): void {
  const current = supersededWindows.get(value.snapshot_id);
  if (current && Date.parse(current.observed_at) >= Date.parse(value.observed_at)) return;
  supersededWindows.set(value.snapshot_id, value);
  const snapshot = snapshots.get(value.snapshot_id);
  if (snapshot && Date.parse(snapshot.observed_at) < Date.parse(value.observed_at)) {
    snapshots.delete(value.snapshot_id);
  }
}

export interface ReactiveCooldownReplacementScope {
  harnessId: string;
  profileId?: string | null;
}

function isReactiveCooldownConstraint(constraint: QuotaConstraint): boolean {
  return constraint.id === "cooldown" || constraint.id.startsWith("cooldown:");
}

/** Build durable empty-cooldown retirement snapshots for reactive cooldown
 * records affected by a credential replacement (login or binding change).
 * Non-cooldown constraints stay intact and `observed_at` advances to the
 * replacement instant; the registry journals that instant as the record's
 * replacement cutoff (`reactiveCooldownRetirement`), which alone rejects late
 * pre-replacement events. */
export function retiredReactiveCooldownSnapshots(
  snapshots: ReadonlyMap<string, QuotaSnapshot>,
  scope: ReactiveCooldownReplacementScope,
  retiredAt: string,
): QuotaSnapshot[] {
  const source = REACTIVE_COOLDOWN_SOURCE[scope.harnessId];
  if (!source) return [];
  const retiredMs = Date.parse(retiredAt);
  const updates: QuotaSnapshot[] = [];
  for (const snapshot of snapshots.values()) {
    if (snapshot.subject.harness !== scope.harnessId || snapshot.source !== source) continue;
    if (
      scope.profileId !== undefined &&
      scope.profileId !== null &&
      (snapshot.subject.subject_id ?? null) !== scope.profileId
    ) {
      continue;
    }
    // A record with no cooldown left (an ordinary measurement emptied it) still
    // takes the cutoff: a late event of the replaced account must not revive it.
    const remaining = snapshot.constraints.filter((c) => !isReactiveCooldownConstraint(c));
    const prevMs = Date.parse(snapshot.observed_at);
    const observed_at =
      Number.isFinite(prevMs) && (!Number.isFinite(retiredMs) || prevMs > retiredMs)
        ? new Date(prevMs + 1).toISOString()
        : retiredAt;
    updates.push({
      ...snapshot,
      constraints: remaining,
      observed_at,
      freshness: "fresh",
    });
  }
  return updates;
}

/** Maintain per-constraint observation timestamps for merged reactive cooldown
 * snapshots so competing same-scope refusals and interleaved primary reads
 * judge each constraint by its own real observation time. */
function syncCooldownObservedAt(
  tracked: Map<string, Map<string, number>>,
  key: string,
  previous: QuotaSnapshot | undefined,
  snapshot: QuotaSnapshot,
  explicit?: ReadonlyMap<string, number>,
): void {
  if (REACTIVE_COOLDOWN_SOURCE[snapshot.subject.harness] !== snapshot.source) return;
  const snapTs = Date.parse(snapshot.observed_at);
  const map = new Map<string, number>(explicit ?? tracked.get(key));
  if (!explicit && Number.isFinite(snapTs)) {
    const prevById = new Map((previous?.constraints ?? []).map((c) => [c.id, c]));
    for (const constraint of snapshot.constraints) {
      const prior = prevById.get(constraint.id);
      if (!prior || hashJson(prior) !== hashJson(constraint) || !map.has(constraint.id)) {
        map.set(constraint.id, snapTs);
      }
    }
  }
  const activeIds = new Set(snapshot.constraints.map((c) => c.id));
  if (Number.isFinite(snapTs)) {
    for (const [id, at] of map) {
      if (!activeIds.has(id) && snapTs - at > MAX_SNAPSHOT_AGE_MS) map.delete(id);
    }
  }
  tracked.set(key, map);
}
