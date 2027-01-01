/** Shared continuation controller for Agent and Ask. */
import { acceptedTryOutput, RESUME_SESSION_MISSING } from "@claudexor/core";
import {
  type HarnessEvent,
  type HarnessRunSpec,
  type ResumableCause,
  type RunContinuityReceipt,
  type RunResumable,
  type WorkState,
} from "@claudexor/schema";
import { errorCode, orderedAppender, type AppendPacing } from "@claudexor/util";
import type { AttemptOutputMarkers } from "./attemptOutputMarkers.js";
import {
  composeContinuedTry,
  pinnedPreProgressLimitApplies,
  relocateCapsule,
  resumableBlock,
  rotateAttemptProfile,
  type ContinuedTry,
  type LimitEvidenceState,
} from "./inrun-continuity-carrier.js";
import { TYPED_REFUSALS, refusedBeforeOwnWork } from "./rotation-predicate.js";
import * as retry from "./inrun-continuity-retry.js";
import { rotatedSpecInLaneHome } from "./orchestrator-credentials.js";
import { readSessionCapsule, startedCapsule, writeSessionCapsule } from "./session-capsule.js";
import { consentedResumeReceipt, emitContinuedReceipt } from "./inrun-continuity-receipt.js";
import { NativeTry } from "./inrun-native-try.js";
import type { AfterTryVerdict, InRunContinuityDeps, TryFacts } from "./inrun-continuity-types.js";
import {
  discloseContinuedTry,
  moveThreadCheckpoint,
  recordThreadSession,
  settleThreadMove,
} from "./inrun-continuity-thread.js";
import {
  finishResumableCause,
  reasoningModeTerminal,
  type ContinuityTerminalFacts,
} from "./continuity-terminal.js";
import { RetainedAttemptOutput } from "./inrun-retained-output.js";
import { undeliveredInputs, type UncertainInput } from "./continuation-input.js";
import type { PreProgressRefusalSubject } from "./pre-progress-refusal.js";
import { recoverMissingThread, rotatedTry, settleRecoverySend } from "./missing-thread-session.js";
import { PoolAttemptEvidence } from "./pool-attempt-evidence.js";
import { endsPendingLimit } from "./quota-refusal-scope.js";
import { stopUncertainPaidContinuation } from "./run-credit-dispatch.js";
import { observedClaudeLaunch, vendorReset, type PendingMove } from "./moved-session.js";
import { claudeSourceWritersGone } from "./claude-writer-proof.js";

export class InRunContinuity {
  private capsule: ReturnType<typeof readSessionCapsule>;
  private acted = false;
  private worked = false; // the attempt's own tries, never a predecessor's
  private nativeRejected = false;
  private historyRefused = false; // rejected by more than the typed miss of the session itself
  private holderOnly = false;
  private holderRoute: HarnessEvent["credential_route"]; // as the capsule's `started` was stamped
  private holderLimit: LimitEvidenceState | null = null;
  private readonly triedProfiles = new Set<string>();
  private readonly inheritedRefusals: ReadonlySet<string>;
  private sameAccountTries = 0;
  private lastCause: ResumableCause | null = null;
  private limit: LimitEvidenceState | null = null;
  private tryLimit: ReturnType<typeof retry.captureTryLimit> = null;
  private limitRetired = false;
  private terminalCode: string | null = null;
  private permissionDenied = false;
  private tryIndex = 0;
  private tryAbort: AbortController | null = null;
  private startedAccepted = false;
  private readonly nativeTry = new NativeTry();
  private readonly inputAttempt = {}; // An opaque key shared only by this attempt's processes.
  private continued: ContinuedTry | null = null;
  private pending: ContinuedTry | null = null;
  private tryUsesPacket = false; // kept by a pre-progress replay
  private sessionMemory: RunContinuityReceipt["memory"]; // packet-born: partial even after a move
  private threadSwitch: { harness: string; profileId: string | null } | null = null;
  private readonly retainedOutput: RetainedAttemptOutput;
  private settledCarrier: RunContinuityReceipt["carrier"] | null = null;
  private unstartedInputs: UncertainInput[] | null = null;
  private refusal: PreProgressRefusalSubject | null = null;
  private readonly poolEvidence: PoolAttemptEvidence;
  private workspaceBefore: string | null | undefined; // the last settled try's tree identity
  private nextRotation: Record<string, unknown> | null = null;
  moveUnaccepted = false;
  moveStopped = false;

  constructor(private readonly deps: InRunContinuityDeps) {
    this.poolEvidence =
      deps.poolEvidence ?? new PoolAttemptEvidence(deps.adapter.id, deps.attemptId);
    this.retainedOutput = new RetainedAttemptOutput(deps.runDir, deps.attemptId);
    this.capsule = readSessionCapsule(deps.attemptDir);
    this.holderRoute = deps.seed?.holderRoute;
    this.acted = deps.seed?.acted === true;
    this.inheritedRefusals = new Set(deps.route?.refusedLogins);
    this.pending = deps.seed?.continued ?? null;
    this.sessionMemory =
      this.pending?.carrier === "fresh" && !this.pending.freshAfterMove
        ? "full"
        : (this.pending?.memory ?? "full");
  }

  beginTry(
    runSpec: HarnessRunSpec,
    nativeTry: number,
    abort: AbortController,
  ): PreProgressRefusalSubject | null {
    if (this.deps.adapter.id === "agy") runSpec.extra.agyInputAttempt = this.inputAttempt;
    this.poolEvidence.begin(runSpec, nativeTry);
    const { runId, attemptId } = this.deps;
    this.refusal = this.deps.bindRefusal(runSpec, { runId, attemptId, tryIndex: nativeTry });
    this.limit = null;
    this.tryLimit = null;
    this.limitRetired = false;
    this.lastCause = null;
    this.terminalCode = null;
    this.permissionDenied = false;
    this.moveUnaccepted = false;
    this.tryIndex = nativeTry;
    this.tryAbort = abort;
    this.continued = this.pending;
    this.pending = null;
    if (nativeTry === 0 || this.continued)
      this.tryUsesPacket =
        this.continued?.carrier === "packet" || this.continued?.freshAfterMove === true;
    this.nativeTry.begin(runSpec, this.deps.adapter);
    if (this.continued) {
      if (this.continued.fromProfileId !== this.continued.toProfileId)
        this.threadSwitch ??= {
          harness: this.deps.adapter.id,
          profileId: this.continued.fromProfileId,
        };
      if (!this.continued.pendingMove)
        discloseContinuedTry(this.deps, this.continued, this.threadSwitch);
    }
    return this.refusal;
  }

  /** Observe a frame; abort immediately on native identity mismatch. */
  observe(ev: HarnessEvent, runSpec: HarnessRunSpec, markers: AttemptOutputMarkers): string | null {
    this.poolEvidence.observe(ev);
    if (ev.permission_denial) this.permissionDenied = true;
    this.refusal?.observe(ev, markers);
    if (ev.rate_limit) {
      this.limit = retry.rateLimitEvidence(ev.rate_limit);
      this.tryLimit = retry.captureTryLimit(this.deps, runSpec.credential_profile);
      this.limitRetired = false;
    } else if (endsPendingLimit(ev)) {
      this.limit = null;
      this.tryLimit = null;
      this.limitRetired = true;
    }
    const move = this.continued?.pendingMove;
    const before = this.nativeTry.progressedUnderMatch;
    const { mismatch, rejected } = this.nativeTry.observe(ev, runSpec, this.deps, markers, move);
    if (move && !before && this.nativeTry.progressedUnderMatch)
      move.custody.observeProgress?.(
        moveThreadCheckpoint(this.deps, this.sessionMemory === "full", move.target.nativeSessionId),
      );
    if (rejected) this.nativeRejected = true;
    this.historyRefused ||= !!rejected && ev.payload?.["code"] !== RESUME_SESSION_MISSING;
    if (mismatch) {
      this.tryAbort?.abort();
      return mismatch;
    }
    if (ev.type !== "started" || move) return null;
    this.startedAccepted = true;
    const nid = ev.payload?.["native_session_id"];
    if (typeof nid !== "string" || !nid) return null;
    if (this.tryUsesPacket || this.deps.framing?.record?.degraded) this.sessionMemory = "partial";
    else if (this.capsule?.nativeSessionId !== nid) this.sessionMemory = "full";
    this.nativeRejected = false;
    const holder = ev.credential_profile_id ?? runSpec.credential_profile?.profile_id ?? null;
    if (this.capsule?.holderProfileId !== holder || this.capsule?.nativeSessionId !== nid)
      this.holderLimit = null;
    this.capsule = this.nativeTry.openRecord(this.deps, this.capsule, nid, holder, runSpec);
    this.holderRoute = ev.credential_route;
    writeSessionCapsule(this.deps.attemptDir, this.capsule);
    const { originCwd } = this.capsule;
    const moved = this.continued?.carrier === "native_moved"; // its history is on this account now
    if (!this.nativeTry.identity.startsWith("mismatch"))
      recordThreadSession(this.deps, ev, { originCwd, moved }, this.sessionMemory);
    return null;
  }

  dispatchContext(spec: HarnessRunSpec, pacing: AppendPacing) {
    return this.nativeTry.dispatchContext(
      this.deps,
      spec,
      pacing,
      this.continued?.pendingMove,
      (sid) => {
        this.capsule ??= startedCapsule(
          null,
          sid,
          spec.credential_profile?.profile_id ?? null,
          this.nativeTry.launch,
          spec,
        );
        this.holderOnly = true;
      },
    );
  }

  observeCustody(ev: HarnessEvent): void {
    if (this.nextRotation && observedClaudeLaunch(ev)) {
      this.deps.emit("route.profile.rotated", this.nextRotation);
      this.nextRotation = null;
    }
    this.nativeTry.observeCustody(ev, this.continued?.pendingMove);
  }
  hasPendingMove(): boolean {
    return this.continued?.pendingMove !== undefined;
  }

  private async settleMove(facts?: TryFacts) {
    const continued = this.continued;
    const move = continued?.pendingMove;
    if (!continued || !move || move.outcome) return move?.outcome;
    const full = this.sessionMemory === "full";
    await settleThreadMove(this.deps, continued, move, this.nativeTry, {
      accepted: this.nativeTry.acceptsMove(facts),
      limit: this.nativeTry.terminalQuota ? vendorReset(this.limit) : null,
      thread: moveThreadCheckpoint(this.deps, full, move.target.nativeSessionId),
      full,
      laneSwitch: this.threadSwitch,
    });
    this.moveUnaccepted = move.outcome !== "accepted";
    if (move.outcome !== "reversed" && !move.targetUsable) move.stopReason = "custody_unresolved";
    else if (this.nativeRejected) move.stopReason = "carried_state_rejected";
    // B's refusal vetoes another dispatch; it does not reject A's restored holder.
    this.nativeRejected = move.outcome !== "reversed" && move.stopReason !== undefined;
    this.moveStopped ||= this.moveUnaccepted || move.stopReason !== undefined;
    this.holderLimit = this.moveUnaccepted ? move.sourceLimit : null;
    this.capsule = this.moveUnaccepted ? move.source : move.target;
    if (this.moveUnaccepted) this.threadSwitch = null;
    this.startedAccepted ||= move.outcome === "accepted";
    return move.outcome;
  }

  /** Own moves even if the next beginTry never happens, or capture throws. */
  async cleanupMove(spec: HarnessRunSpec): Promise<void> {
    if (this.pending?.pendingMove) {
      this.continued = this.pending;
      this.pending = null;
      this.tryIndex = this.nativeTry.sessionId === null ? 0 : this.tryIndex + 1;
      this.nativeTry.begin(spec, this.deps.adapter);
    }
    if (this.continued?.pendingMove) {
      await this.settleMove();
      this.emitReceipt(spec);
    }
  }

  async afterTry(settled: TryFacts & { singleNativeTry?: true }): Promise<AfterTryVerdict> {
    this.poolEvidence.settle(settled);
    this.tryLimit = retry.refreshTryLimit(this.deps, settled, this.limitRetired, this.tryLimit);
    const move = this.continued?.pendingMove;
    const moveOutcome = await this.settleMove(settled);
    const facts =
      this.limitRetired || (move && !this.nativeTry.terminalQuota)
        ? { ...settled, sawTypedLimit: false, lastLimit: null }
        : settled;
    if (!facts.sawTypedLimit) this.limit = this.tryLimit = null;
    else retry.commitTryLimit(this.deps, facts, this.tryLimit);
    this.retainedOutput.add(facts.runSpec.session_id, facts.answer, this.nativeTry.identity);
    const accepted = acceptedTryOutput(facts.answer, facts.harnessErrored);
    const { sawAgentProgress, fileChanges } = facts.markers;
    const worked = accepted.length > 0 || sawAgentProgress || fileChanges > 0;
    this.worked ||= worked;
    this.acted ||= this.worked || facts.workspaceDiffNonEmpty === true;
    retry.noteRefusedLogin(this.deps, facts);
    await this.relocate(facts.runSpec);
    this.settledCarrier = this.continued?.carrier ?? null;
    const hopRefused = refusedBeforeOwnWork(facts, this.continued, this.workspaceBefore);
    const previousWorkspace = this.workspaceBefore;
    this.workspaceBefore = facts.workspaceIdentity;
    this.emitReceipt(facts.runSpec);
    await orderedAppender.settledUnder(this.deps.runDir);
    if (
      this.nativeTry.started &&
      !this.nativeTry.identity.startsWith("mismatch") &&
      (moveOutcome === undefined || moveOutcome === "accepted")
    )
      this.unstartedInputs = null;
    else if (this.tryIndex === 0) this.unstartedInputs = undeliveredInputs(this.deps);
    if (facts.budgetStopped) return this.breakWith("other");
    if (facts.aborted) return { kind: "break" };
    if (move && this.moveUnaccepted && !facts.harnessErrored && !facts.stopped)
      return this.stopMove(move);
    const stopRecovery = settleRecoverySend(facts, accepted);
    if (!facts.harnessErrored) return { kind: "break" };
    if (facts.stopped) {
      if (!this.acted) retry.noteStoppedTry(this.deps, facts);
      return { kind: "break" };
    }
    if (stopUncertainPaidContinuation(facts)) return this.breakWith("other");
    if (facts.requestRefused || facts.telemetry.billingRefused) return this.breakWith("other");
    // A mode refusal can mask a resume miss. Re-prove the exact mode on the new server before send.
    const missing = facts.telemetry.missingResume && !this.deps.seed && this.deps.thread;
    if (missing && !move && !this.historyRefused && !this.permissionDenied && facts.nativeTry === 0)
      return recoverMissingThread(this.deps, facts);
    const modeRefusal = reasoningModeTerminal(
      facts.runSpec,
      facts.telemetry.effortResolution,
      move !== undefined,
    );
    if (modeRefusal) {
      this.limit = null;
      this.moveStopped ||= move !== undefined;
      return { kind: "terminal", error: modeRefusal };
    }
    if (this.permissionDenied) return this.breakWith("permission_denied");
    if (facts.newTransients.some((f) => f.ownInputUnread)) return this.breakWith("other");
    if (facts.telemetry.contextExhausted) return this.breakWith("context_exhausted");
    if (facts.telemetry.turnLimitReached) return this.breakWith("turn_limit"); // #299
    if (move?.stopReason)
      return this.stopMove(move, facts.sawTypedLimit ? "vendor_limit" : "other");
    if (move && this.moveUnaccepted) {
      if (
        !facts.singleNativeTry &&
        move.canHopAfterQuota(facts, previousWorkspace, this.nativeTry.quotaRefusalBeforeWork())
      )
        return this.afterLimit(facts, move);
      return this.stopMove(move, facts.sawTypedLimit ? "vendor_limit" : "other");
    }
    if (facts.singleNativeTry || stopRecovery) {
      if (
        facts.sawTypedLimit &&
        (this.deps.pinned || retry.agyActionableLimit(this.deps, this.limit, facts))
      ) {
        const stopped = this.nonRotatingTerminal(facts, this.acted);
        if (stopped) return stopped;
      }
      return stopRecovery ?? this.breakWith(facts.sawTypedLimit ? "vendor_limit" : "other");
    }
    // An unscoped backoff on a known session is a transport retry (A11).
    const backoffOnly =
      this.limit !== null &&
      !this.limit.resetsAt &&
      !this.limit.constraintId &&
      this.limit.retryDelayMs !== null;
    if (!this.acted) return this.legacy(facts);
    if (facts.newTransients.some((t) => TYPED_REFUSALS.has(t.category) || t.accountScoped))
      return hopRefused ? this.hopWithWork(facts, "other") : this.breakWith("other");
    if (facts.sawTypedLimit && (!backoffOnly || this.capsule === null))
      return this.afterLimit(facts);
    return this.afterTransport(facts);
  }

  async finish(input: {
    runSpec: HarnessRunSpec;
    errored: boolean;
    nonSuccess?: boolean;
    aborted: boolean;
    cancelReason: string | null;
    workState: WorkState | null | undefined;
  }): Promise<RunResumable | null> {
    // Processing refusals can leave before afterTry.
    await this.cleanupMove(input.runSpec);
    this.emitReceipt(input.runSpec);
    await this.relocate(input.runSpec);
    const cause = finishResumableCause({
      ...input,
      hasSessionOrWork: this.acted || this.capsule !== null,
      lastCause: this.lastCause,
    });
    return cause ? this.resumable(cause) : null;
  }

  terminalFacts(resumable: RunResumable | null, captureRefused = false): ContinuityTerminalFacts {
    const facts: ContinuityTerminalFacts = {
      poolAttempts: this.poolEvidence.snapshot(),
      started: this.startedAccepted,
      worked: this.worked,
      ...(this.moveStopped ? { moveStopped: true } : {}),
    };
    if (resumable) return { ...facts, resumable };
    return (this.acted || this.capsule) && !captureRefused
      ? { ...facts, resumableOnFailure: this.resumable("other") }
      : facts;
  }

  resumable(cause: ResumableCause): RunResumable {
    return resumableBlock({
      deps: this.deps,
      cause,
      capsule: this.capsule,
      holderRoute: this.holderRoute,
      nativeRejected: this.nativeRejected,
      holderOnly: this.holderOnly,
      acted: this.acted,
      limit: this.moveUnaccepted ? null : this.limit,
      holderLimit: this.holderLimit,
      terminalCode: this.terminalCode,
      workspace: this.deps.workspace,
    });
  }

  private stopMove(move: PendingMove, cause: ResumableCause = "other"): AfterTryVerdict {
    this.moveStopped = true;
    this.lastCause = cause;
    return { kind: "terminal", error: move.stoppedError() };
  }

  private poolTerminal(error: Error): AfterTryVerdict {
    this.lastCause = "pool_exhausted";
    this.terminalCode = errorCode(error) ?? null;
    const resetsAt = (error as { resetsAt?: unknown }).resetsAt;
    this.limit = {
      resetsAt: typeof resetsAt === "string" ? resetsAt : null,
      constraintId: this.limit?.constraintId ?? null,
      retryDelayMs: this.limit?.retryDelayMs ?? null,
    };
    return { kind: "terminal", error };
  }

  private breakWith(cause: ResumableCause): AfterTryVerdict {
    this.lastCause = cause;
    return { kind: "break" };
  }

  /** Null permits rotation; pinned and AGY terminals keep their typed cause. */
  private nonRotatingTerminal(facts: TryFacts, afterProgress: boolean): AfterTryVerdict | null {
    this.limit ??= retry.resolveTryLimit(this.limit, facts);
    const stopped = retry.nonRotatingTryLimit(this.deps, facts, this.limit, afterProgress);
    if (!stopped) return null;
    this.lastCause = stopped.cause;
    if (!stopped.error) return { kind: "break" };
    this.terminalCode = errorCode(stopped.error) ?? null;
    return { kind: "terminal", error: stopped.error };
  }

  private async legacy(facts: TryFacts): Promise<AfterTryVerdict> {
    if (pinnedPreProgressLimitApplies(this.deps, facts)) {
      const stopped = this.nonRotatingTerminal(facts, false);
      if (stopped) return stopped;
    }
    const rotated = await this.rotate(facts, false);
    if (rotated && "poolExhausted" in rotated) return this.poolTerminal(rotated.poolExhausted);
    if (rotated) return rotatedTry(this.deps, facts, this.inLaneHome(facts.runSpec, rotated));
    // AGY fail/ask stops on a vendor window, including unknown reopening.
    if (facts.sawTypedLimit && retry.agyActionableLimit(this.deps, this.limit, facts))
      return this.nonRotatingTerminal(facts, false) ?? this.breakWith("vendor_limit");
    this.lastCause = retry.preProgressCause(facts);
    return retry.legacyTransientRetry(this.deps, facts, this.limit);
  }

  private async afterLimit(facts: TryFacts, reversedMove?: PendingMove): Promise<AfterTryVerdict> {
    const stopped = this.nonRotatingTerminal(facts, true);
    if (stopped) return reversedMove ? this.stopMove(reversedMove, "vendor_limit") : stopped;
    const rotated = await this.rotate(facts, true);
    if (rotated && "poolExhausted" in rotated) {
      this.moveStopped ||= reversedMove !== undefined;
      return this.poolTerminal(rotated.poolExhausted);
    }
    if (!rotated)
      return reversedMove
        ? this.stopMove(reversedMove, "vendor_limit")
        : this.breakWith("vendor_limit");
    this.lastCause = "vendor_limit";
    const verdict = await this.prepareContinuedTry(
      facts,
      this.inLaneHome(facts.runSpec, rotated),
      "vendor_limit",
      0,
      reversedMove,
    );
    if (reversedMove) {
      this.moveStopped = verdict.kind !== "continue";
      this.nativeRejected ||= this.moveStopped && !this.holderOnly;
    }
    return verdict;
  }

  /** Bound same-account retries; an unused packet may hop without repeating an effect. */
  private async afterTransport(facts: TryFacts): Promise<AfterTryVerdict> {
    this.lastCause = "transport";
    const packetDiedUnused =
      this.capsule === null &&
      this.settledCarrier === "packet" &&
      !facts.sawRetryable &&
      !facts.markers.sawAgentProgress &&
      facts.markers.fileChanges === 0;
    if (packetDiedUnused) return this.hopWithWork(facts, "transport");
    if (this.sameAccountTries >= this.deps.retryPolicy.maxRetries) return { kind: "break" };
    const { spec, delayMs } = retry.transportRetry(
      this.deps,
      facts,
      this.limit,
      this.sameAccountTries,
    );
    this.sameAccountTries += 1;
    return this.prepareContinuedTry(facts, spec, "transport", delayMs);
  }

  /** Only the last failure can trigger this hop, never an earlier recovered transient. */
  private async hopWithWork(facts: TryFacts, cause: ResumableCause): Promise<AfterTryVerdict> {
    const rotated = await this.rotate({ ...facts, sawRetryable: false }, true);
    if (rotated && "poolExhausted" in rotated) return this.poolTerminal(rotated.poolExhausted);
    if (!rotated) return this.breakWith(cause);
    this.lastCause = cause;
    return this.prepareContinuedTry(facts, this.inLaneHome(facts.runSpec, rotated), cause, 0);
  }

  private rotate(facts: TryFacts, forceEligible: boolean) {
    return rotateAttemptProfile({
      deps: this.deps,
      facts,
      accounts: {
        triedProfiles: this.triedProfiles,
        limitedProfiles: (facts.telemetry.limitedProfiles ??= new Set()),
      },
      refusedLogins: this.inheritedRefusals,
      limit: this.limit,
      poolEvidence: this.poolEvidence,
      forceEligible,
      onClaudeRotation: forceEligible
        ? (payload) => {
            this.nextRotation = payload;
          }
        : undefined,
    });
  }

  private inLaneHome(previous: HarnessRunSpec, rotated: HarnessRunSpec): HarnessRunSpec {
    if (rotated.credential_profile) this.triedProfiles.add(rotated.credential_profile.profile_id);
    this.sameAccountTries = 0;
    const { laneEnvFor, requestedProfileId } = this.deps;
    return rotatedSpecInLaneHome(previous, rotated, laneEnvFor, requestedProfileId);
  }

  private async prepareContinuedTry(
    facts: TryFacts,
    base: HarnessRunSpec,
    cause: ResumableCause,
    delayMs: number,
    reversedMove?: PendingMove,
  ): Promise<AfterTryVerdict> {
    const sourceLimit =
      cause === "vendor_limit" &&
      this.deps.adapter.id === "claude" &&
      this.capsule?.holderProfileId === (facts.runSpec.credential_profile?.profile_id ?? null)
        ? (vendorReset(retry.resolveTryLimit(this.limit, facts)) ?? this.holderLimit)
        : this.holderLimit;
    const composed = await composeContinuedTry(
      {
        deps: this.deps,
        capsule: this.capsule,
        acted: this.acted,
        nativeRejected: this.nativeRejected,
        sourceLimit,
        sourceWritersGone: (capsule) => claudeSourceWritersGone(this.deps, capsule),
        expectedMoveSource: reversedMove?.sourceProof,
        tryIndex: this.tryIndex,
        unstartedInputs: this.unstartedInputs,
        retainedOutput: () => this.retainedOutput.text(),
        sessionMemory: this.sessionMemory,
      },
      facts,
      base,
      cause,
      delayMs,
    );
    if (composed.stopBeforeMove) {
      this.moveStopped = true;
      // A later transfer still needs fresh proof that the holder's writers exited.
      this.holderOnly = composed.stopBeforeMove === "writer_unconfirmed";
      this.nativeRejected ||= !this.holderOnly;
      this.holderLimit = sourceLimit;
      this.lastCause = cause;
    }
    this.pending = composed.continued;
    if (composed.capsule && !this.pending?.pendingMove) this.capsule = composed.capsule;
    return composed.verdict;
  }

  private async relocate(runSpec: HarnessRunSpec): Promise<void> {
    if (this.capsule) this.capsule = await relocateCapsule(this.deps, this.capsule, runSpec);
  }

  private emitReceipt(runSpec: HarnessRunSpec): void {
    const continued =
      this.continued ?? consentedResumeReceipt(this.nativeTry, this.sessionMemory, runSpec);
    if (!continued) return;
    this.continued = null;
    emitContinuedReceipt(this.deps, continued, this.nativeTry, {
      tryIndex: this.tryIndex,
      sessionId: this.nativeTry.sessionId ?? runSpec.session_id,
      nativeRejected: this.nativeRejected || this.nativeTry.carriedStateRejected,
    });
    this.nativeTry.consentPassed = false;
  }
}
