import { CodexCreditBindings, type CodexCreditBindingsOptions } from "./codex-credit-bindings.js";
import { AccountPolicyPolls } from "./account-policy-polls.js";
import {
  validatedRefreshBatches,
  refreshCoverage,
  refreshSubjects,
  refreshCycleCovers,
} from "./quota-refresh-batches.js";
import {
  replayQuotaJournal,
  restoreLegacySpending,
  RESOURCES_INVALIDATED,
  REMOVED,
  PROJECTION_UPDATED,
} from "./quota-registry-replay.js";
import type { EventLedger } from "./store-contracts.js";
import {
  ControlQuotaResponse,
  AccountResourceSnapshot,
  type AccountPolicyFact,
  type AccountResourceTarget,
  type AccountTarget,
  HarnessEvent,
  QUOTA_GAP_ABSENCE_REASONS,
  QuotaSnapshot as QuotaSnapshotSchema,
  QuotaWindowSupersession,
  REACTIVE_COOLDOWN_SOURCE,
  quotaSourceTraits,
  type CredentialRoute,
  type QuotaAbsence,
  type QuotaSnapshot,
  type QuotaSubject,
} from "@claudexor/schema";
import type { CredentialBindingScope } from "./credential-generation.js";
import { UndatedPolls } from "./undated-polls.js";
import {
  applyQuotaSnapshot,
  applyQuotaWindowSupersession,
  mergeSubjectReactiveCooldown,
  quotaEventSnapshot,
} from "./quota-reactive-cooldown.js";
import {
  buildRefresherLanes,
  derivePollPacedRows,
  foldAbsenceClaims,
  laneDemand,
  noteRefreshPacing,
  performPollSweep,
  recomputeScopeFor,
  selectCycleEntries,
  subjectCoverSets,
  type PacingLane,
  type QuotaRefresher,
  type QuotaVendorRefresher,
  type RefresherLanes,
} from "./quota-poll-lanes.js";
import type { QuotaPacerStateStore } from "./quota-poll-pacer.js";
import { QuotaRefreshCoordinator } from "./quota-refresh-coordinator.js";
import { quotaSubjectIdentity } from "./quota-refresh-demand.js";
import {
  applyResourceObservation,
  fenceRefreshBatch,
  recordRefreshResources,
  recordAccountUsageEvent,
  recordQuotaUpsert,
  removeQuotaSubject,
  resourceSnapshots,
  resourceQuotaSnapshots,
  quotaAdmissionRead,
  quotaFreshnessRead,
  quotaProjectionSignature,
  retireAccountResourceEvidence,
  retireReactiveCooldowns,
  type QuotaProjectionState,
} from "./quota-resources.js";
/** Registered subjects, including those without a snapshot or source claim. */
export type QuotaSubjectUniverse = () => QuotaSubject[];

/** Global-journal authority for vendor-owned quota snapshots. */
export class QuotaRegistry {
  private readonly policyPolls: AccountPolicyPolls;
  private readonly resourceCutoffs = new Map<string, string>();
  private readonly resources = new Map<string, AccountResourceSnapshot>();
  readonly codexCredits: CodexCreditBindings;
  private readonly undatedPolls: UndatedPolls;
  private refreshSerial = 0;
  private readonly snapshots = new Map<string, QuotaSnapshot>();
  private readonly cooldownObservedAt = new Map<string, Map<string, number>>();
  private readonly supersededWindows = new Map<string, QuotaWindowSupersession>();
  /** Absences describe this cycle only, so the journal never replays them. */
  private absences: QuotaAbsence[] = [];
  private lastPublishedProjectionSignature: string | null = null;
  private readonly refreshCoordinator = new QuotaRefreshCoordinator<
    Awaited<ReturnType<QuotaRegistry["performRefreshCycle"]>>
  >();
  private readonly refresherLanes: RefresherLanes;
  private pollSweepInFlight: Promise<boolean> | null = null;
  private recoveryMarkerPending = false;

  constructor(
    private readonly journal: EventLedger,
    refreshers: readonly (QuotaRefresher | QuotaVendorRefresher)[] = [],
    private readonly now: () => Date = () => new Date(),
    private readonly subjects?: QuotaSubjectUniverse,
    pacerStore?: QuotaPacerStateStore,
    credits?: CodexCreditBindingsOptions,
  ) {
    this.policyPolls = new AccountPolicyPolls(credits?.log);
    this.codexCredits = new CodexCreditBindings(
      () => this.quotaState(),
      () => this.now().getTime(),
      credits,
      journal,
    );
    this.undatedPolls = new UndatedPolls(journal, this.codexCredits, credits?.log);
    const replay = replayQuotaJournal(journal, {
      apply: (snapshot) => this.apply(snapshot),
      applyWindowSupersession: (value) =>
        applyQuotaWindowSupersession(this.supersededWindows, this.snapshots, value),
      applyResources: (observation) => applyResourceObservation(this.resources, observation),
      invalidateResources: (target, at) => this.retireResourceEvidence(target, at),
      remove: (harness, id, resources) => this.remove(harness, id, resources),
      restoreIncludedUsage: (value) => this.codexCredits.restoreIncludedUsage(value),
      restoreCreditRetirement: (value) => this.codexCredits.restorePendingRetirement(value),
      restoreUndatedPoll: (value) => this.undatedPolls.set(value),
      restorePolicyPoll: (value) => this.policyPolls.set(value),
    });
    restoreLegacySpending(journal, this.policyPolls, this.resources.values(), this.now);
    this.lastPublishedProjectionSignature = replay.projectionSignature;
    this.validateProjection();
    this.recoveryMarkerPending = replay.rawMutationAfterMarker;
    this.refresherLanes = buildRefresherLanes(refreshers, pacerStore);
  }

  /** Publish the recovered projection boundary only after bootstrap activation. */
  recoverAfterStartup(): void {
    if (!this.recoveryMarkerPending) return;
    this.appendProjectionMarker("recovery", this.now().toISOString());
    this.recoveryMarkerPending = false;
  }

  read() {
    const now = this.now().getTime();
    return ControlQuotaResponse.parse({
      snapshots: this.activeSnapshots(now),
      absences: this.activeAbsences(now),
      refreshed_at: null,
    });
  }

  /** Admission read: windows age individually at the deciding reader (quotaWindowFreshness). */
  readAdmissionSnapshots(now = this.now().getTime()) {
    const snapshots = quotaAdmissionRead(this.quotaState(), now);
    return this.undatedPolls.project(this.codexCredits.projectAdmission(snapshots, now), now);
  }

  readAdmission(now = this.now().getTime()) {
    const accountFacts = this.readAccountPolicyFacts(now);
    return {
      snapshots: this.readAdmissionSnapshots(now),
      ...(accountFacts.length ? { accountFacts } : {}),
    };
  }

  readAccountPolicyFacts(now = this.now().getTime()): readonly AccountPolicyFact[] {
    return this.policyPolls.read(now);
  }

  /** Opt-in display read, never used for routing, demand, or journal signatures. */
  readConstraintFreshness(now = this.now().getTime()) {
    return quotaFreshnessRead(this.snapshots, this.resourceCutoffs, this.activeAbsences(now), now);
  }

  readResources(now = this.now().getTime()) {
    return resourceSnapshots(this.resources.values(), this.resourceCutoffs, now).map((row) =>
      this.codexCredits.projectBalance(row),
    );
  }

  /** A reset makes prior usage/inventory historical, not a fabricated new count. */
  invalidateAccountResources(target: AccountTarget): void {
    const observed_at = this.now().toISOString();
    const group = this.policyPolls.group(target);
    this.journal.appendBatch(
      group.map((target) => ({
        type: RESOURCES_INVALIDATED,
        payload: { version: 1, target, observed_at },
      })),
    );
    for (const row of group) this.retireResourceEvidence(row, observed_at);
    this.appendProjectionMarker("direct_mutation", observed_at);
  }

  private retireResourceEvidence(target: AccountTarget, at: string): void {
    this.policyPolls.reset(target, at);
    this.codexCredits.invalidate(target);
    retireAccountResourceEvidence(target, at, this.resourceCutoffs, this.snapshots, this.resources);
  }

  private activeSnapshots(now: number): QuotaSnapshot[] {
    return resourceQuotaSnapshots(this.snapshots.values(), this.resourceCutoffs, now);
  }

  async refresh(target?: AccountResourceTarget, afterCurrent = false) {
    return (await this.refreshCycle(true, undefined, target, afterCurrent)).response;
  }

  /** Fresh quota plus the exact global-journal fence for snapshot-then-SSE.
   * The cursor is captured inside refreshCycle, synchronously with `response`,
   * so a later append can never be skipped by a client resuming from it.
   * `admission` is the same state's per-window routing read (readAdmission). */
  async refreshWithCursor(
    target?: AccountResourceTarget,
    afterCurrent = false,
    invalidateBeforeRead = false,
  ) {
    const { response, quotaEventCursor, resources, admission } = await this.refreshCycle(
      true,
      undefined,
      target,
      afterCurrent,
      invalidateBeforeRead,
    );
    return { response, quotaEventCursor, resources, admission };
  }

  async refreshResources(
    target?: AccountResourceTarget,
    afterCurrent = false,
    invalidateBeforeRead = false,
  ) {
    const { response, resources } = await this.refreshWithCursor(
      target,
      afterCurrent,
      invalidateBeforeRead,
    );
    return { ...response, resources };
  }

  /** Polls may join a full refresh. Full callers joining a poll must then run
   * a full cycle. After a reset the cycle must also cover the new boundary. */
  private async refreshCycle(
    followCredentialChanges = true,
    scope?: PacingLane,
    target?: AccountResourceTarget,
    afterCurrent = false,
    invalidateBeforeRead = false,
  ): Promise<Awaited<ReturnType<QuotaRegistry["performRefreshCycle"]>>> {
    const afterSerial = afterCurrent ? this.refreshSerial : -1;
    for (;;) {
      const cycle = await this.refreshCoordinator
        .run((credentialGeneration) => {
          // Drain the previous cycle before moving the reset cutoff. Even an old
          // source stamped at delivery cannot renew history after this boundary.
          if (target?.profile_id && invalidateBeforeRead)
            this.invalidateAccountResources({ ...target, profile_id: target.profile_id });
          return this.performRefreshCycle(credentialGeneration, scope ?? null, target);
        }, followCredentialChanges)
        .catch((error) => {
          if (afterCurrent && this.refreshSerial <= afterSerial) return null;
          throw error;
        });
      if (cycle === null) continue;
      const covered = refreshCycleCovers(cycle, target, scope);
      if (covered && cycle.serial > afterSerial) return cycle;
    }
  }

  private async performRefreshCycle(
    credentialGeneration: number,
    scope: PacingLane | null,
    target?: AccountResourceTarget,
  ) {
    const serial = ++this.refreshSerial;
    this.policyPolls.startCycle();
    if (this.refresherLanes.entries.length === 0) {
      throw Object.assign(new Error("no live vendor-owned quota refresh source is available"), {
        code: "quota_refresh_unavailable",
        status: 503,
      });
    }
    // Foreground cycles honor each vendor lane's rate-limit cooldown; the
    // skips serve last-known registry data and are disclosed additively.
    const { running, skipped } = selectCycleEntries(
      this.refresherLanes,
      scope,
      this.now().getTime(),
      () => this.refreshCoordinator.isCurrent(credentialGeneration),
      refreshSubjects(this.subjects?.(), target),
      this.activeSnapshots(this.now().getTime()),
      target,
      this.readResources(),
    );
    const settled = await Promise.allSettled(running.map(async ({ refresh }) => refresh()));
    const batches = validatedRefreshBatches(settled, target);
    // Fence the synchronous commit before writing any retired credential evidence.
    if (!this.refreshCoordinator.isCurrent(credentialGeneration)) {
      throw new Error("quota refresh superseded by a credential change");
    }
    const claims: QuotaAbsence[] = [];
    for (const batch of batches) {
      if (batch === null) continue;
      const at = this.now().getTime();
      fenceRefreshBatch(this.journal, this.policyPolls, batch, at, (target, when) =>
        this.retireResourceEvidence(target, when),
      );
      const recovery = this.codexCredits.recoveryEvidence(batch.codexCreditPayers);
      const accepted = batch.snapshots.filter((snapshot) => {
        const fact = this.codexCredits.includedUsageRecord(snapshot, batch.codexCreditPayers);
        return this.recordUpsert(snapshot, undefined, recovery, fact);
      });
      const state = this.quotaState();
      recordRefreshResources(this.journal, state, this.codexCredits, batch, accepted, at);
      claims.push(...batch.absences);
    }
    const now = this.now().getTime();
    if (running.length > 0) this.recomputeAbsences(claims, now, recomputeScopeFor(running), target);
    noteRefreshPacing(
      this.refresherLanes.lanes,
      batches.flatMap((batch) => batch?.snapshots ?? []),
      claims,
      skipped,
      now,
      batches.flatMap((batch) => batch?.resources ?? []),
    );
    const refreshedAt = this.now().toISOString();
    const response = ControlQuotaResponse.parse({
      snapshots: this.activeSnapshots(now),
      absences: this.activeAbsences(now),
      refreshed_at: refreshedAt,
      ...(skipped.length > 0 ? { refresh_skipped: skipped } : {}),
    });
    // Publish even absence-only and identical refreshes, synchronously with the response.
    const resources = this.readResources(now);
    const cursor = this.appendProjectionMarker("refresh", refreshedAt, response, resources);
    // scoped: an unscoped joiner re-runs a full cycle on it (join semantics).
    return {
      response,
      quotaEventCursor: cursor,
      resources,
      admission: this.readAdmission(now),
      scopeVendor: scope?.vendor ?? null,
      target,
      serial,
      coveredTargets: refreshCoverage(batches, skipped),
    };
  }

  /** Fold claims per (harness, subject_id). Only fresh snapshots silence gaps.
   * Lane polls rebuild that vendor and refresherless subjects (no_source),
   * preserving siblings' typed reasons. Null scope rebuilds every vendor. */
  private recomputeAbsences(
    claims: readonly QuotaAbsence[],
    now: number,
    scope: ReadonlySet<string> | null = null,
    target?: AccountResourceTarget,
  ): void {
    const laneVendors = new Set(
      this.refresherLanes.lanes.map((lane) => lane.vendor).filter((vendor) => vendor !== null),
    );
    const rebuilt = (harness: string, subjectId: string | null): boolean =>
      target
        ? target.harness === harness && target.profile_id === subjectId
        : scope === null || scope.has(harness) || !laneVendors.has(harness);
    // Auth revocation and platform ambiguity retire cached evidence before projection.
    for (const claim of claims) {
      if (claim.reason !== "auth_revoked" && claim.reason !== "credential_profile_ambiguous")
        continue;
      const { harness, subject_id } = claim.subject;
      const present = [...this.snapshots.values()].some(
        (s) => s.subject.harness === harness && s.subject.subject_id === subject_id,
      );
      if (!present && !(subject_id && this.policyPolls.has({ harness, profile_id: subject_id })))
        continue;
      // Write first so replay cannot resurrect a revoked window (f-dace28127b7a).
      this.journal.append(REMOVED, { harness, subject_id, preserve_resources: true });
      this.remove(harness, subject_id, false);
    }
    const { covered, freshCovered } = subjectCoverSets(this.activeSnapshots(now));
    this.absences = foldAbsenceClaims({
      claims,
      prior: this.absences,
      rebuilt,
      covered,
      freshCovered,
      subjects: this.subjects?.() ?? [],
      now,
    });
  }

  /** Refresh gaps coexist with stale snapshots and are silenced by fresh ones.
   * Other absences require no active snapshot. Floor-suppressed subjects gain
   * derived `poll_paced` rows (see derivePollPacedRows). */
  private activeAbsences(now: number): QuotaAbsence[] {
    const { covered, freshCovered } = subjectCoverSets(this.activeSnapshots(now));
    const rows = this.absences.filter(
      (absence) =>
        !(QUOTA_GAP_ABSENCE_REASONS.has(absence.reason) ? freshCovered : covered).has(
          quotaSubjectIdentity(absence.subject),
        ),
    );
    const subjects = this.subjects?.() ?? [];
    const lanes = this.refresherLanes.lanes;
    return rows.concat(derivePollPacedRows(lanes, subjects, rows, freshCovered, now));
  }

  /** Credential/routability change: drop demand backoff. A `replaced` binding durably loses its
   * reactive cooldowns; after a `login` its polls keep every block and date no week (INV-135). */
  noteCredentialChange(replaced?: CredentialBindingScope, login?: CredentialBindingScope): void {
    this.refreshCoordinator.retireCredentialGeneration();
    for (const lane of this.refresherLanes.lanes) lane.pacer.noteCredentialChange();
    if (login) this.undatedPolls.noteLogin(login, this.snapshots.values());
    const scope = login ?? replaced;
    if (scope) this.policyPolls.login(this.journal, scope, this.now().toISOString());
    if (!replaced) return;
    const at = this.now().toISOString();
    if (retireReactiveCooldowns(this.journal, this.quotaState(), replaced, at)) {
      this.appendProjectionMarker("direct_mutation", at);
    }
  }

  /** One sweep in vendor order, independent lane backoff. True if any lane refreshed. */
  pollStale(): Promise<boolean> {
    if (this.pollSweepInFlight) return this.pollSweepInFlight;
    const sweep = performPollSweep(this.refresherLanes.lanes, {
      now: this.now,
      publishClockTransition: () => this.publishClockTransitionIfNeeded(),
      laneDemand: (vendor, now, dueBefore, since) =>
        laneDemand(
          vendor,
          this.activeSnapshots(now),
          this.subjects?.(),
          now,
          dueBefore,
          since,
          this.refresherLanes.lanes,
          this.readResources(now),
        ),
      currentGeneration: () => this.refreshCoordinator.currentGeneration(),
      isCurrentGeneration: (generation) => this.refreshCoordinator.isCurrent(generation),
      runLaneCycle: (lane) => this.refreshCycle(false, lane),
    }).finally(() => {
      if (this.pollSweepInFlight === sweep) this.pollSweepInFlight = null;
    });
    this.pollSweepInFlight = sweep;
    return sweep;
  }

  ingest(harnessId: string, value: unknown, codexPayerId?: string): void {
    const event = HarnessEvent.safeParse(value);
    if (!event.success) return;
    const credentialRoute = event.data.credential_route;
    const depleted =
      harnessId === "codex" &&
      codexPayerId &&
      this.codexCredits.observeDepletion(event.data, codexPayerId);
    const resourcesChanged =
      recordAccountUsageEvent(this.journal, this.resources, harnessId, event.data) || depleted;
    const eventSnapshot = credentialRoute
      ? quotaEventSnapshot(
          harnessId,
          credentialRoute,
          event.data,
          this.snapshots,
          this.now().getTime(),
        )
      : null;
    if (eventSnapshot) this.upsert(eventSnapshot);
    else if (resourcesChanged)
      this.appendProjectionMarker("direct_mutation", this.now().toISOString());
    if (event.data.rate_limit && credentialRoute && harnessId in REACTIVE_COOLDOWN_SOURCE) {
      this.upsertCooldown(harnessId, credentialRoute, event.data);
    }
  }

  upsert(value: QuotaSnapshot): void {
    const snapshot = QuotaSnapshotSchema.parse(value);
    if (quotaSourceTraits(snapshot.source).snapshotMode === "window") {
      for (const constraint of snapshot.constraints) {
        this.recordUpsert({ ...snapshot, constraints: [constraint] });
      }
    } else {
      this.recordUpsert(snapshot);
    }
    this.appendProjectionMarker("direct_mutation", this.now().toISOString());
  }

  private recordUpsert(
    value: QuotaSnapshot,
    incomingConstraintObservedAt?: ReadonlyMap<string, number>,
    includedUsageDenied = this.codexCredits.recoveryEvidence(),
    includedUsage?: ReturnType<CodexCreditBindings["includedUsageRecord"]>,
  ): boolean {
    const committed = recordQuotaUpsert(
      this.journal,
      this.quotaState(),
      value,
      this.now(),
      incomingConstraintObservedAt,
      includedUsageDenied,
      includedUsage,
    );
    if (committed && includedUsage) this.codexCredits.restoreIncludedUsage(includedUsage);
    return committed;
  }

  /** `subjectId: null` retires a harness's legacy default/native subject —
   * the unified-accounts migration's quota step (no replay alias: the new row
   * refreshes fresh, legacy null evidence is removed here or ages out). */
  removeSubject(harness: string, subjectId: string | null): number {
    // Fence held official work at the earliest credential-deletion boundary.
    this.noteCredentialChange();
    this.journal.append(REMOVED, { harness, subject_id: subjectId });
    const removed = this.remove(harness, subjectId);
    this.appendProjectionMarker("direct_mutation", this.now().toISOString());
    return removed;
  }

  private appendProjectionMarker(
    reason: "refresh" | "direct_mutation" | "recovery" | "clock_transition",
    observedAt: string,
    response = this.read(),
    resources = this.readResources(),
  ): string {
    const projectionSignature = quotaProjectionSignature(response, resources);
    this.policyPolls.save(this.journal);
    const marker = this.journal.append(PROJECTION_UPDATED, {
      reason,
      observed_at: observedAt,
      projection_signature: projectionSignature,
    });
    this.lastPublishedProjectionSignature = projectionSignature;
    this.undatedPolls.save(); // the journal takes writes again: retry what it did not take before
    return this.journal.cursorFor(marker);
  }

  private publishClockTransitionIfNeeded(): void {
    const response = this.read();
    const resources = this.readResources();
    const signature = quotaProjectionSignature(response, resources);
    if (signature === this.lastPublishedProjectionSignature) return;
    this.appendProjectionMarker("clock_transition", this.now().toISOString(), response, resources);
  }

  validateProjection(): void {
    for (const row of this.resources.values()) AccountResourceSnapshot.parse(row);
    for (const snapshot of this.snapshots.values()) QuotaSnapshotSchema.parse(snapshot);
  }

  private upsertCooldown(
    harness: string,
    credentialRoute: CredentialRoute,
    event: ReturnType<typeof HarnessEvent.parse>,
  ): void {
    const merged = mergeSubjectReactiveCooldown(
      harness,
      credentialRoute,
      event,
      this.snapshots,
      this.cooldownObservedAt,
      this.supersededWindows,
      this.now(),
    );
    if (!merged.accepted) return;
    this.recordUpsert(merged.snapshot, merged.observedAt);
    this.appendProjectionMarker("direct_mutation", this.now().toISOString());
  }

  private apply(snapshot: QuotaSnapshot, constraintObservedAt?: ReadonlyMap<string, number>): void {
    applyQuotaSnapshot(
      this.snapshots,
      this.supersededWindows,
      this.cooldownObservedAt,
      snapshot,
      constraintObservedAt,
    );
  }

  private quotaState(): QuotaProjectionState {
    return {
      resources: this.resources,
      resourceCutoffs: this.resourceCutoffs,
      supersededWindows: this.supersededWindows,
      snapshots: this.snapshots,
      cooldownObservedAt: this.cooldownObservedAt,
      undatedPolls: this.undatedPolls,
      policyPolls: this.policyPolls,
    };
  }

  private remove(harness: string, subjectId: string | null, removeResources = true): number {
    this.codexCredits.invalidate({ harness, profile_id: subjectId }, removeResources);
    return removeQuotaSubject(harness, subjectId, removeResources, this.quotaState());
  }
}
