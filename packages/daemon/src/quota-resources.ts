import type { EventLedger } from "./store-contracts.js";
import {
  POLICY_POLL,
  usagePollRow,
  type AccountPolicyPolls,
  type PolicyPoll,
} from "./account-policy-polls.js";
import type { CodexCreditBindings } from "./codex-credit-bindings.js";
import type { QuotaRefreshResult, QuotaResourcePoll } from "./quota-poll-lanes.js";
import { CODEX_INCLUDED_USAGE, type CodexIncludedUsage } from "./codex-included-usage.js";
import { UNDATED_POLL, type UndatedPoll, type UndatedPolls } from "./undated-polls.js";
import {
  RESOURCES_INVALIDATED,
  RESOURCES_OBSERVED,
  WINDOW_SUPERSEDED,
} from "./quota-registry-replay.js";
import { sha256 } from "@claudexor/util";
import {
  activeQuotaSnapshots,
  activeQuotaSnapshotsWithConstraintFreshness,
  observationStaleAt,
  quotaSnapshotRecords,
  reactiveCooldownRetirement,
  reconcileQuotaSnapshot,
  sameQuotaEvidence,
  snapshotKey,
  staleAt,
  type ReactiveCooldownReplacementScope,
} from "./quota-registry-support.js";
import { applyQuotaSnapshot, applyQuotaWindowSupersession } from "./quota-reactive-cooldown.js";
import {
  ACCOUNT_RESOURCE_FACETS,
  AccountResourceSnapshot,
  ControlQuotaFreshnessResponse,
  QuotaSnapshot as QuotaSnapshotSchema,
  emptyResourceFacet,
  observedResourceFacet,
  withInheritedUnspecifiedModelScope,
  type AccountResourceObservation,
  type AccountResourceTarget,
  type AccountTarget,
  type HarnessEvent,
  type QuotaAbsence,
  type QuotaSnapshot,
  type QuotaWindowSupersession,
} from "@claudexor/schema";

export const resourceKey = (target: AccountResourceTarget) =>
  JSON.stringify([target.harness, target.profile_id]);
export function emptyResources(target: AccountResourceTarget): AccountResourceSnapshot {
  return {
    target,
    balances: emptyResourceFacet(),
    spending: emptyResourceFacet(),
    resets: emptyResourceFacet(),
    diagnostics: emptyResourceFacet(),
  };
}
/** Merge independently observed facets. A failed read preserves the successful
 * observation, including its original source and clock. A row read with
 * another API key starts empty: one key's figures never stand for another's. */
export function mergeResources(
  prior: AccountResourceSnapshot | undefined,
  update: AccountResourceObservation,
): AccountResourceSnapshot {
  const sameKey = prior?.credential_fingerprint === update.credential_fingerprint;
  const result = structuredClone(sameKey && prior ? prior : emptyResources(update.target));
  if (update.credential_fingerprint !== undefined)
    result.credential_fingerprint = update.credential_fingerprint;
  for (const key of ACCOUNT_RESOURCE_FACETS) {
    const next = update[key];
    if (!next) continue;
    const old = result[key];
    if (next.last_attempt_at && old.last_attempt_at && next.last_attempt_at < old.last_attempt_at)
      continue;
    // An absent facet from a complete bound Codex read, or a read that lost
    // payer attribution, is not a transport failure preserving old figures.
    const replaceMissingCodexFacet =
      update.target.harness === "codex" &&
      update.target.profile_id !== null &&
      key !== "diagnostics" &&
      next.source === "codex_app_server" &&
      (next.last_error === "payer_unconfirmed" ||
        next.last_error === "not_reported_for_confirmed_payer");
    if (key === "resets" && update.resets?.value && result.resets.value) {
      const reported = new Set(update.resets.value.map((offer) => offer.id));
      const resolved = new Set(update.resets_resolved_ids ?? []);
      const retained = result.resets.value.filter(
        (offer) => !reported.has(offer.id) && !resolved.has(offer.id),
      );
      if (retained.length) {
        result.resets = {
          ...update.resets,
          value: [...update.resets.value, ...retained],
          freshness: "stale",
          observed_at: result.resets.observed_at,
        };
        continue;
      }
    }
    Object.assign(result, {
      [key]:
        next.value === null && !replaceMissingCodexFacet
          ? {
              ...old,
              last_attempt_at: next.last_attempt_at,
              last_error: next.last_error,
              freshness: old.value === null ? "unknown" : "stale",
            }
          : next,
    });
  }
  return result;
}
export function ageResources(
  snapshot: AccountResourceSnapshot,
  now: number,
): AccountResourceSnapshot {
  const result = structuredClone(snapshot);
  for (const key of ACCOUNT_RESOURCE_FACETS) {
    const facet = result[key];
    const periodEnded =
      (key === "balances" || key === "spending") &&
      result[key].value?.some((row) => {
        const endsAt = Date.parse(row.period?.ends_at ?? "");
        return Number.isFinite(endsAt) && endsAt <= now;
      });
    if (facet.value === null) facet.freshness = "unknown";
    else if (
      facet.last_error !== null ||
      periodEnded ||
      facet.observed_at === null ||
      now - Date.parse(facet.observed_at) >= 300_000
    )
      facet.freshness = "stale";
  }
  return result;
}

export function resourceSnapshots(
  values: Iterable<AccountResourceSnapshot>,
  cutoffs: ReadonlyMap<string, string>,
  now: number,
) {
  return [...values].map((value) => {
    const row = ageResources(value, now);
    const cutoff = cutoffs.get(resourceKey(row.target));
    if (cutoff)
      for (const facet of ACCOUNT_RESOURCE_FACETS) {
        if (
          row[facet].value !== null &&
          (!row[facet].observed_at || row[facet].observed_at! < cutoff)
        )
          row[facet].freshness = "stale";
      }
    return row;
  });
}

function beforeResourceCutoff(snapshot: QuotaSnapshot, cutoffs: ReadonlyMap<string, string>) {
  const subject = snapshot.subject;
  const cutoff =
    subject.subject_id === null
      ? undefined
      : cutoffs.get(resourceKey({ harness: subject.harness, profile_id: subject.subject_id }));
  return Boolean(cutoff && snapshot.observed_at < cutoff);
}

/** Evidence from before an account reset is historical. Display calls it stale.
 * Admission calls it unknown: a stale poll may still date a started week
 * (INV-135), and a reset moves that date. Live blocks do not read freshness.
 * A stored row is stale only because a reset retired it, which also tells the
 * two sides of a reset apart when they share its millisecond. */
export function resourceQuotaSnapshots(
  values: Iterable<QuotaSnapshot>,
  cutoffs: ReadonlyMap<string, string>,
  now: number,
  admission = false,
): QuotaSnapshot[] {
  const age = admission ? observationStaleAt : staleAt;
  const freshness = admission ? "unknown" : "stale";
  return activeQuotaSnapshots([...values], now, (snapshot, at) =>
    snapshot.freshness === "stale" || beforeResourceCutoff(snapshot, cutoffs)
      ? { ...snapshot, freshness }
      : age(snapshot, at),
  );
}

/** The admission read of the stored readings, with the times the weekly reserve alone reads. */
export function quotaAdmissionRead(state: QuotaProjectionState, now: number): QuotaSnapshot[] {
  const readings = state.policyPolls.confirm(state.snapshots.values(), now);
  return withInheritedUnspecifiedModelScope(
    resourceQuotaSnapshots(readings, state.resourceCutoffs, now, true),
  );
}

/** The opt-in display read: evidence observed before an account reset is
 * historical for every window, exactly as for the aggregate snapshot. */
export function quotaFreshnessRead(
  values: ReadonlyMap<string, QuotaSnapshot>,
  cutoffs: ReadonlyMap<string, string>,
  absences: QuotaAbsence[],
  now: number,
): ControlQuotaFreshnessResponse {
  const snapshots = activeQuotaSnapshotsWithConstraintFreshness([...values.values()], now);
  return ControlQuotaFreshnessResponse.parse({
    snapshots: snapshots.map((snapshot) =>
      beforeResourceCutoff(snapshot, cutoffs)
        ? {
            ...snapshot,
            freshness: "stale",
            constraints: snapshot.constraints.map((item) => ({ ...item, freshness: "stale" })),
          }
        : snapshot,
    ),
    absences,
    refreshed_at: null,
  });
}

export function quotaProjectionSignature(
  response: import("@claudexor/schema").ControlQuotaResponse,
  resources: AccountResourceSnapshot[],
): string {
  // refreshed_at is request metadata, not projection identity. Snapshot
  // freshness and absence coverage are logical facts and remain included.
  // The marker carries the digest, never the projection: consumers only
  // compare signatures for equality (a legacy JSON-string marker simply
  // differs once, publishing one extra clock-transition marker).
  return sha256(
    JSON.stringify({
      snapshots: response.snapshots,
      absences: response.absences,
      ...(resources.length ? { resources } : {}),
    }),
  );
}

/** The journal order disambiguates observations sharing a millisecond with
 * reset. Existing facts become historical; a later successful read may renew
 * them at the same clock tick. The timestamp floor also covers late old polls. */
export function retireAccountResourceEvidence(
  target: AccountTarget,
  at: string,
  cutoffs: Map<string, string>,
  snapshots: Map<string, QuotaSnapshot>,
  resources: Map<string, AccountResourceSnapshot>,
): void {
  const key = resourceKey(target);
  cutoffs.set(key, at);
  for (const [id, snapshot] of snapshots) {
    if (
      snapshot.subject.harness === target.harness &&
      snapshot.subject.subject_id === target.profile_id
    )
      snapshots.set(id, { ...snapshot, freshness: "stale" });
  }
  const row = resources.get(key);
  if (row) {
    const retired = structuredClone(row);
    for (const facet of ACCOUNT_RESOURCE_FACETS)
      if (retired[facet].value !== null) retired[facet].freshness = "stale";
    resources.set(key, retired);
  }
}

export function applyResourceObservation(
  resources: Map<string, AccountResourceSnapshot>,
  observation: AccountResourceObservation,
): void {
  const key = resourceKey(observation.target);
  // Journal writes contain the completed merge. Re-merging a full snapshot
  // would resurrect resolved-absent offers in an unfolded journal. Legacy
  // partial payloads remain deltas; complete rows install exactly as written.
  const snapshot = AccountResourceSnapshot.safeParse(observation);
  resources.set(
    key,
    snapshot.success ? snapshot.data : mergeResources(resources.get(key), observation),
  );
}
/** The existing quota journal stores a complete resource row so its fold slot
 * cannot lose an older independently observed facet. */
export function recordAccountResourceObservation(
  journal: EventLedger,
  resources: Map<string, AccountResourceSnapshot>,
  observation: AccountResourceObservation,
): void {
  writeAccountResourceSnapshot(
    journal,
    resources,
    mergeResources(resources.get(resourceKey(observation.target)), observation),
  );
}

export function writeAccountResourceSnapshot(
  journal: EventLedger,
  resources: Map<string, AccountResourceSnapshot>,
  snapshot: AccountResourceSnapshot,
  policy: PolicyPoll[] = [],
): void {
  const payload = { version: 1, observation: snapshot };
  if (policy.length)
    journal.appendBatch([
      { type: RESOURCES_OBSERVED, payload },
      ...policy.map((payload) => ({ type: POLICY_POLL, payload })),
    ]);
  else journal.append(RESOURCES_OBSERVED, payload);
  resources.set(resourceKey(snapshot.target), snapshot);
}

/** A late first poll can identify a reset payer. Preserve the association
 * together with the cutoff, even if writing the historical readings fails. */
export function fenceRefreshBatch(
  journal: EventLedger,
  polls: AccountPolicyPolls,
  batch: Required<QuotaRefreshResult>,
  now: number,
  retire: (target: AccountTarget, at: string) => void,
): void {
  const aliases = polls.markHistorical(batch, now);
  if (!aliases.length) return;
  journal.appendBatch(
    aliases.flatMap((mark) => [
      { type: POLICY_POLL, payload: mark },
      {
        type: RESOURCES_INVALIDATED,
        payload: { version: 1, target: mark.target, observed_at: mark.observed_at },
      },
    ]),
  );
  for (const mark of aliases) {
    polls.set(mark);
    retire(mark.target, mark.observed_at);
  }
}

/** Pair facts within one validated source batch, before merging the
 * independently aged spending and reset facets. */
export function recordRefreshResources(
  journal: EventLedger,
  state: QuotaProjectionState,
  credits: CodexCreditBindings,
  batch: Required<QuotaRefreshResult>,
  accepted: QuotaSnapshot[],
  now: number,
): void {
  const primary = new Map<string, QuotaSnapshot>();
  for (const poll of accepted) {
    const row = usagePollRow(poll);
    if (row) primary.set(resourceKey(row), poll);
  }
  const { resources, resourceCutoffs, policyPolls } = state;
  const updates = (key: string, row: QuotaResourcePoll) =>
    policyPolls.updates(
      policyPolls.observation(
        row,
        primary.get(key),
        batch.codexCreditPayers,
        now,
        resourceCutoffs.get(key),
      ),
      row.resets,
    );
  for (const observation of batch.resources) {
    const key = resourceKey(observation.target);
    const row = credits.projectBalance(observation, batch.codexCreditPayers);
    const policy = updates(key, row);
    writeAccountResourceSnapshot(
      journal,
      resources,
      mergeResources(resources.get(key), row),
      policy,
    );
    for (const mark of policy) policyPolls.set(mark);
    credits.record(row, batch.codexCreditPayers, primary.get(key));
    primary.delete(key);
  }
  // A verified poll can establish a common allowance even without a resource facet.
  for (const [key, poll] of primary) {
    const target = { harness: poll.subject.harness, profile_id: poll.subject.subject_id };
    const policy = updates(key, { target });
    if (!policy.length) continue;
    journal.appendBatch(policy.map((payload) => ({ type: POLICY_POLL, payload })));
    for (const mark of policy) policyPolls.set(mark);
  }
}

export function recordAccountUsageEvent(
  journal: EventLedger,
  resources: Map<string, AccountResourceSnapshot>,
  harness: string,
  event: HarnessEvent,
): boolean {
  if (
    !event.account_usage ||
    !event.credential_profile_id ||
    event.credential_route !== "vendor_native"
  )
    return false;
  recordAccountResourceObservation(journal, resources, {
    target: { harness, profile_id: event.credential_profile_id },
    diagnostics: observedResourceFacet(
      event.account_usage,
      "claude_rate_limit_event",
      new Date(event.ts),
    ),
  });
  return true;
}

export interface QuotaProjectionState {
  policyPolls: AccountPolicyPolls;
  resources: Map<string, AccountResourceSnapshot>;
  resourceCutoffs: Map<string, string>;
  supersededWindows: Map<string, QuotaWindowSupersession>;
  snapshots: Map<string, QuotaSnapshot>;
  cooldownObservedAt: Map<string, Map<string, number>>;
  undatedPolls: UndatedPolls;
}

function commitSnapshotBatch(
  journal: EventLedger,
  state: Pick<QuotaProjectionState, "snapshots" | "supersededWindows" | "cooldownObservedAt">,
  updates: readonly QuotaSnapshot[],
  supersessions: readonly QuotaWindowSupersession[],
  observedAtFor: (snapshot: QuotaSnapshot) => ReadonlyMap<string, number> | undefined,
  includedUsage?: CodexIncludedUsage,
  undated?: UndatedPoll,
): void {
  const records = [
    ...updates.flatMap(quotaSnapshotRecords),
    ...supersessions.map((payload) => ({ type: WINDOW_SUPERSEDED, payload })),
    ...(includedUsage ? [{ type: CODEX_INCLUDED_USAGE, payload: includedUsage }] : []),
    ...(undated ? [{ type: UNDATED_POLL, payload: undated }] : []),
  ];
  if (records.length === 1) journal.append(records[0]!.type, records[0]!.payload);
  else journal.appendBatch(records);
  for (const update of updates) {
    applyQuotaSnapshot(
      state.snapshots,
      state.supersededWindows,
      state.cooldownObservedAt,
      update,
      observedAtFor(update),
    );
  }
  for (const supersession of supersessions) {
    applyQuotaWindowSupersession(state.supersededWindows, state.snapshots, supersession);
  }
}

/** Durably retire affected reactive cooldowns and record their replacement cutoff. */
export function retireReactiveCooldowns(
  journal: EventLedger,
  state: Pick<QuotaProjectionState, "snapshots" | "supersededWindows" | "cooldownObservedAt">,
  scope: ReactiveCooldownReplacementScope,
  retiredAt: string,
): boolean {
  const { updates, supersessions } = reactiveCooldownRetirement(state.snapshots, scope, retiredAt);
  if (updates.length === 0) return false;
  // One atomic fact: the emptied record AND its replacement cutoff.
  commitSnapshotBatch(journal, state, updates, supersessions, () => new Map());
  return true;
}

/** Persist and apply a quota snapshot or reconciled incremental window update. */
export function recordQuotaUpsert(
  journal: EventLedger,
  state: QuotaProjectionState,
  value: QuotaSnapshot,
  now: Date,
  incomingConstraintObservedAt?: ReadonlyMap<string, number>,
  includedUsageDenied?: (observation: QuotaSnapshot) => boolean,
  includedUsage?: CodexIncludedUsage,
): boolean {
  const valueSnapshot = QuotaSnapshotSchema.parse(value);
  const key = snapshotKey(valueSnapshot);
  const cutoff = state.supersededWindows.get(key);
  if (cutoff && Date.parse(cutoff.observed_at) > Date.parse(valueSnapshot.observed_at))
    return false;
  const current = state.snapshots.get(key);
  if (current && Date.parse(current.observed_at) > Date.parse(valueSnapshot.observed_at))
    return false;
  const { snapshot, updates, supersessions, reconciled } = reconcileQuotaSnapshot(
    valueSnapshot,
    [...state.snapshots.values()],
    now,
    state.cooldownObservedAt,
    incomingConstraintObservedAt,
    includedUsageDenied,
  );
  const { undatedPolls } = state;
  if (!reconciled && !includedUsage && current && sameQuotaEvidence(current, snapshot)) {
    applyQuotaSnapshot(
      state.snapshots,
      state.supersededWindows,
      state.cooldownObservedAt,
      snapshot,
      incomingConstraintObservedAt,
    );
    undatedPolls.noteRepeat(snapshot, current, state.snapshots.values(), includedUsageDenied);
    state.policyPolls.repeats.add(value);
    return true;
  }
  const undated = includedUsage ? undefined : undatedPolls.denial(snapshot, includedUsageDenied);
  commitSnapshotBatch(
    journal,
    state,
    updates,
    supersessions,
    (update) => (snapshotKey(update) === key ? incomingConstraintObservedAt : undefined),
    includedUsage,
    undated,
  );
  if (undated) undatedPolls.set(undated);
  return true;
}

export function removeQuotaSubject(
  harness: string,
  subjectId: string | null,
  removeResources: boolean,
  state: QuotaProjectionState,
): number {
  if (subjectId !== null) state.undatedPolls.delete({ harness, profile_id: subjectId });
  if (subjectId !== null) state.policyPolls.delete({ harness, profile_id: subjectId });
  if (subjectId !== null && removeResources) {
    state.resources.delete(resourceKey({ harness, profile_id: subjectId }));
    state.resourceCutoffs.delete(resourceKey({ harness, profile_id: subjectId }));
  }
  for (const [key, value] of state.supersededWindows) {
    if (value.subject.harness === harness && value.subject.subject_id === subjectId) {
      state.supersededWindows.delete(key);
    }
  }
  let removed = 0;
  for (const [key, snapshot] of state.snapshots) {
    if (snapshot.subject.harness === harness && snapshot.subject.subject_id === subjectId) {
      state.snapshots.delete(key);
      state.cooldownObservedAt.delete(key);
      removed += 1;
    }
  }
  return removed;
}
