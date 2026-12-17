/** Shared continuation controller for Agent and Ask. */
import { acceptedTryOutput } from "@claudexor/core";
import {
  type HarnessEvent,
  type HarnessRunSpec,
  type ResumableCause,
  type RunContinuityReceipt,
  type RunResumable,
  type SessionCapsule,
  type WorkState,
} from "@claudexor/schema";
import { errorCode, orderedAppender } from "@claudexor/util";
import type { AttemptOutputMarkers } from "./attemptOutputMarkers.js";
import {
  carriedRunAttempts,
  composeContinuedTry,
  pinnedPreProgressLimitApplies,
  relocateCapsule,
  resumableBlock,
  rotateAttemptProfile,
  uncertainInputFor,
  type ContinuedTry,
  type LimitEvidenceState,
} from "./inrun-continuity-carrier.js";
import { TYPED_REFUSALS, inRunRotationArgs, refusedBeforeOwnWork } from "./rotation-predicate.js";
import {
  legacyTransientRetry,
  nonRotatingTryLimit,
  transportRetry,
} from "./inrun-continuity-retry.js";
import { rotatedSpecInLaneHome } from "./orchestrator-credentials.js";
import { readSessionCapsule, writeSessionCapsule } from "./session-capsule.js";
import { consentedResumeReceipt, emitContinuedReceipt } from "./inrun-continuity-receipt.js";
import { NativeTry } from "./inrun-native-try.js";

import type { AfterTryVerdict, InRunContinuityDeps, TryFacts } from "./inrun-continuity-types.js";
import {
  discloseContinuedTry,
  moveThreadCheckpoint,
  settleThreadMove,
} from "./inrun-continuity-thread.js";
import {
  finishResumableCause,
  reasoningModeTerminal,
  type ContinuityTerminalFacts,
} from "./continuity-terminal.js";
import { RetainedAttemptOutput } from "./inrun-retained-output.js";
import { undeliveredInputs, type UncertainInput } from "./continuation-input.js";
import {
  noteRefusedBeforeProgress,
  type PreProgressRefusalSubject,
} from "./pre-progress-refusal.js";
import { PoolAttemptEvidence } from "./pool-attempt-evidence.js";
import { endsPendingLimit } from "./quota-refusal-scope.js";
import { stopUncertainPaidContinuation } from "./run-credit-dispatch.js";
import {
  moveDispatchContext,
  observedClaudeLaunch,
  unconfirmedMoveExit,
  vendorReset,
  type PendingMove,
} from "./moved-session.js";

export class InRunContinuity {
  private capsule: SessionCapsule | null;
  private acted = false;
  private nativeRejected = false;
  private holderLimit: LimitEvidenceState | null = null;
  private readonly triedProfiles = new Set<string>();
  private sameAccountTries = 0;
  private lastCause: ResumableCause | null = null;
  private limit: LimitEvidenceState | null = null;
  private limitRetired = false;
  private terminalCode: string | null = null;
  private permissionDenied = false;
  private tryIndex = 0;
  private tryAbort: AbortController | null = null;
  private startedAccepted = false;
  private trySessionId: string | null = null;
  private readonly nativeTry = new NativeTry();
  private continued: ContinuedTry | null = null;
  private pending: ContinuedTry | null = null;
  /** Packet-born history stays partial even after a native move. */
  private sessionMemory: RunContinuityReceipt["memory"];
  private threadSwitch: { harness: string; profileId: string | null } | null = null;
  private readonly retainedOutput: RetainedAttemptOutput;
  private settledCarrier: RunContinuityReceipt["carrier"] | null = null;
  private unstartedInputs: UncertainInput[] = [];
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
    this.acted = deps.seed?.acted === true;
    this.pending = deps.seed?.continued ?? null;
    const seeded = this.pending?.carrier;
    this.sessionMemory =
      seeded === "native" || seeded === "native_moved" ? this.pending!.memory : "full";
  }

  beginTry(
    runSpec: HarnessRunSpec,
    nativeTry: number,
    abort: AbortController,
  ): PreProgressRefusalSubject | null {
    this.poolEvidence.begin(runSpec, nativeTry);
    const { runId, attemptId } = this.deps;
    this.refusal = this.deps.bindRefusal(runSpec, { runId, attemptId, tryIndex: nativeTry });
    this.limit = null;
    this.limitRetired = false;
    this.lastCause = null;
    this.terminalCode = null;
    this.permissionDenied = false;
    this.moveUnaccepted = false;
    this.tryIndex = nativeTry;
    this.tryAbort = abort;
    this.trySessionId = runSpec.session_id;
    this.continued = this.pending;
    this.pending = null;
    this.nativeTry.begin(runSpec);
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
      this.limit = {
        resetsAt: ev.rate_limit.resets_at ?? null,
        retryDelayMs: ev.rate_limit.retry_delay_ms ?? null,
        constraintId: ev.rate_limit.constraint_id ?? null,
        reopening: ev.rate_limit.reopening ?? null,
      };
      this.limitRetired = false;
    } else if (endsPendingLimit(ev)) {
      this.limit = null;
      this.limitRetired = true;
    }
    const move = this.continued?.pendingMove;
    const before = this.nativeTry.progressedUnderMatch;
    const { mismatch, rejected } = this.nativeTry.observe(ev, runSpec, this.deps, markers, move);
    if (!before && this.nativeTry.progressedUnderMatch)
      move?.custody.observeProgress?.(
        moveThreadCheckpoint(this.deps, this.sessionMemory === "full"),
      );
    if (rejected) this.nativeRejected = true;
    if (mismatch) {
      this.tryAbort?.abort();
      return mismatch;
    }
    if (ev.type !== "started" || move) return null;
    this.startedAccepted = true;
    const nid = ev.payload?.["native_session_id"];
    if (typeof nid !== "string" || !nid) return null;
    if (this.continued?.carrier === "packet") this.sessionMemory = "partial";
    else if (this.capsule?.nativeSessionId !== nid) this.sessionMemory = "full";
    this.nativeRejected = false;
    const holder = ev.credential_profile_id ?? runSpec.credential_profile?.profile_id ?? null;
    if (this.capsule?.holderProfileId !== holder || this.capsule?.nativeSessionId !== nid)
      this.holderLimit = null;
    const same = this.capsule?.nativeSessionId === nid;
    this.saveCapsule({
      harness: this.deps.adapter.id,
      nativeSessionId: nid,
      holderProfileId: holder,
      file: same ? this.capsule!.file : null,
      mtimeMs: same ? this.capsule!.mtimeMs : null,
      sidecars: same ? this.capsule!.sidecars : [],
      cwd: runSpec.cwd,
      requestedModel: runSpec.model_hint ?? null,
    });
    if (this.sessionMemory === "full" && !this.nativeTry.identity.startsWith("mismatch"))
      this.deps.publishThreadSession?.(ev);
    return null;
  }

  dispatchContext() {
    const sessionId = this.trySessionId;
    if (!sessionId || !this.nativeTry.expected) return undefined;
    return moveDispatchContext(this.deps, this.continued?.pendingMove, sessionId, () => {
      if (this.trySessionId === sessionId) this.nativeTry.consentPassed = true;
    });
  }

  observeCustody(ev: HarnessEvent): void {
    if (this.nextRotation && observedClaudeLaunch(ev)) {
      this.deps.emit("route.profile.rotated", this.nextRotation);
      this.nextRotation = null;
    }
    this.nativeTry.consentPassed ||=
      ev.type === "status" && ev.payload?.["account_switch_consent"] === "passed";
    this.continued?.pendingMove?.observe(ev);
    this.nativeTry.writerUnconfirmed ||=
      this.deps.adapter.id === "claude" && unconfirmedMoveExit(ev);
  }
  hasPendingMove(): boolean {
    return this.continued?.pendingMove !== undefined;
  }

  private saveCapsule(capsule: SessionCapsule): void {
    this.capsule = capsule;
    writeSessionCapsule(this.deps.attemptDir, capsule);
  }

  private async settleMove(facts?: TryFacts) {
    const continued = this.continued;
    const move = continued?.pendingMove;
    if (!continued || !move || move.outcome) return move?.outcome;
    await settleThreadMove(this.deps, continued, move, this.nativeTry, {
      accepted: this.nativeTry.acceptsMove(facts),
      limit: this.nativeTry.terminalQuota ? vendorReset(this.limit) : null,
      thread: moveThreadCheckpoint(this.deps, this.sessionMemory === "full"),
      full: this.sessionMemory === "full",
      laneSwitch: this.threadSwitch,
    });
    this.moveUnaccepted = move.outcome !== "accepted";
    if (move.outcome !== "reversed" && !move.targetUsable) move.stopReason = "custody_unresolved";
    else if (this.nativeRejected) move.stopReason = "carried_state_rejected";
    // B's refusal vetoes another dispatch; it does not reject A's restored holder.
    this.nativeRejected = move.outcome !== "reversed" && move.stopReason !== undefined;
    this.moveStopped ||= move.stopReason !== undefined;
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
      this.tryIndex = this.trySessionId === null ? 0 : this.tryIndex + 1;
      this.trySessionId = spec.session_id;
      this.nativeTry.begin(spec);
    }
    if (this.continued?.pendingMove) {
      await this.settleMove();
      this.emitReceipt(spec);
    }
  }

  settleTry(facts: Parameters<PoolAttemptEvidence["settle"]>[0]): void {
    this.poolEvidence.settle(facts);
  }

  async afterTry(settled: TryFacts & { singleNativeTry?: true }): Promise<AfterTryVerdict> {
    this.poolEvidence.settle(settled);
    const move = this.continued?.pendingMove;
    const moveOutcome = await this.settleMove(settled);
    const facts =
      this.limitRetired || (move && !this.nativeTry.terminalQuota)
        ? { ...settled, sawTypedLimit: false, lastLimit: null }
        : settled;
    if (move && !facts.sawTypedLimit) this.limit = null;
    this.retainedOutput.add(facts.runSpec.session_id, facts.answer, this.nativeTry.identity);
    const accepted = acceptedTryOutput(facts.answer, facts.harnessErrored);
    this.acted ||=
      accepted.length > 0 ||
      facts.markers.sawAgentProgress ||
      facts.markers.fileChanges > 0 ||
      facts.workspaceDiffNonEmpty === true;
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
      this.unstartedInputs = [];
    else if (this.tryIndex === 0) this.unstartedInputs = undeliveredInputs(this.deps);
    if (!move && this.capsule && this.nativeTry.writerUnconfirmed)
      this.moveStopped = this.nativeRejected = true;
    if (facts.budgetStopped) return this.breakWith("other");
    if (facts.aborted) return { kind: "break" };
    if (!move && this.moveStopped)
      return this.breakWith(facts.sawTypedLimit ? "vendor_limit" : "other");
    if (move?.mustStopWithError(facts.harnessErrored))
      return this.stopMove(move, facts.sawTypedLimit ? "vendor_limit" : "other");
    if (move && this.moveUnaccepted && !facts.harnessErrored && !facts.stopped)
      return this.stopMove(move);
    if (!facts.harnessErrored) return { kind: "break" };
    if (facts.stopped) {
      if (this.deps.rotationEnabled && !this.acted && !facts.telemetry.contextExhausted)
        noteRefusedBeforeProgress({
          ...inRunRotationArgs(facts, false),
          spec: facts.runSpec,
          pinned: this.deps.pinned,
          notePreProgressRefusal: () => facts.refusal?.note(),
        });
      return { kind: "break" };
    }
    if (stopUncertainPaidContinuation(facts)) return this.breakWith("other");
    if (facts.requestRefused || facts.telemetry.billingRefused) return this.breakWith("other");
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
    if (facts.telemetry.contextExhausted) return this.breakWith("context_exhausted");
    if (facts.telemetry.turnLimitReached) return this.breakWith("turn_limit"); // #299
    if (move && this.moveUnaccepted) {
      if (
        !facts.singleNativeTry &&
        move.canHopAfterQuota(facts, previousWorkspace, this.nativeTry.quotaRefusalBeforeWork())
      )
        return this.afterLimit(facts, move);
      return this.stopMove(move, facts.sawTypedLimit ? "vendor_limit" : "other");
    }
    if (facts.singleNativeTry) {
      if (facts.sawTypedLimit && (this.deps.pinned || this.agyActionableLimit(facts))) {
        const stopped = this.nonRotatingTerminal(facts, this.acted);
        if (stopped) return stopped;
      }
      return this.breakWith(facts.sawTypedLimit ? "vendor_limit" : "other");
    }
    if (!this.acted) return this.legacy(facts);
    if (facts.newTransients.some((t) => TYPED_REFUSALS.has(t.category) || t.accountScoped))
      return hopRefused ? this.hopWithWork(facts, "other") : this.breakWith("other");
    // An unscoped backoff on a known session is a transport retry (A11).
    const backoffOnly =
      this.limit !== null &&
      !this.limit.resetsAt &&
      !this.limit.constraintId &&
      this.limit.retryDelayMs !== null;
    if (facts.sawTypedLimit && (!backoffOnly || this.capsule === null)) {
      return this.afterLimit(facts);
    }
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
      nativeRejected: this.nativeRejected,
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

  private resolvedLimit(facts: TryFacts): LimitEvidenceState | null {
    return (
      this.limit ??
      (facts.sawTypedLimit && facts.lastLimit ? { ...facts.lastLimit, constraintId: null } : null)
    );
  }

  /** Null permits rotation; pinned and AGY terminals keep their typed cause. */
  private nonRotatingTerminal(facts: TryFacts, afterProgress: boolean): AfterTryVerdict | null {
    this.limit ??= this.resolvedLimit(facts);
    const stopped = nonRotatingTryLimit(this.deps, facts, this.limit, afterProgress);
    if (!stopped) return null;
    this.lastCause = stopped.cause;
    if (!stopped.error) return { kind: "break" };
    this.terminalCode = errorCode(stopped.error) ?? null;
    return { kind: "terminal", error: stopped.error };
  }

  private agyActionableLimit(facts: TryFacts): boolean {
    const limit = this.resolvedLimit(facts);
    return (
      this.deps.adapter.id === "agy" && Boolean(limit?.resetsAt || limit?.reopening === "unknown")
    );
  }

  private async legacy(facts: TryFacts): Promise<AfterTryVerdict> {
    if (pinnedPreProgressLimitApplies(this.deps, facts)) {
      const stopped = this.nonRotatingTerminal(facts, false);
      if (stopped) return stopped;
    }
    const rotated = await this.rotate(facts, false);
    if (rotated && "poolExhausted" in rotated) {
      return this.poolTerminal(rotated.poolExhausted);
    }
    if (rotated) {
      return { kind: "continue", spec: this.inLaneHome(facts.runSpec, rotated), delayMs: 0 };
    }
    // AGY fail/ask stops on a vendor window, including unknown reopening.
    if (facts.sawTypedLimit && this.agyActionableLimit(facts))
      return this.nonRotatingTerminal(facts, false) ?? this.breakWith("vendor_limit");
    this.lastCause = facts.sawTypedLimit ? "vendor_limit" : "transport";
    return legacyTransientRetry(this.deps, facts, this.limit);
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
    return this.prepareContinuedTry(
      facts,
      this.inLaneHome(facts.runSpec, rotated),
      "vendor_limit",
      0,
    );
  }

  /** Same-account retry via native state or a packet, under the same bound. */
  private async afterTransport(facts: TryFacts): Promise<AfterTryVerdict> {
    this.lastCause = "transport";
    // An unused packet may hop without repeating an effect.
    const packetDiedUnused =
      this.capsule === null &&
      this.settledCarrier === "packet" &&
      !facts.sawRetryable &&
      !facts.markers.sawAgentProgress &&
      facts.markers.fileChanges === 0;
    if (packetDiedUnused) return this.hopWithWork(facts, "transport");
    if (this.sameAccountTries >= this.deps.retryPolicy.maxRetries) return { kind: "break" };
    const retryIndex = this.sameAccountTries;
    this.sameAccountTries += 1;
    const { spec, delayMs } = transportRetry(this.deps, facts, this.limit, retryIndex);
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
      triedProfiles: this.triedProfiles,
      limit: this.limit,
      poolEvidence: this.poolEvidence,
      forceEligible,
      onClaudeRotation: (payload) => {
        this.nextRotation = payload;
      },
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
  ): Promise<AfterTryVerdict> {
    if (
      cause === "vendor_limit" &&
      this.deps.adapter.id === "claude" &&
      this.capsule?.holderProfileId === (facts.runSpec.credential_profile?.profile_id ?? null)
    )
      this.holderLimit = vendorReset(this.resolvedLimit(facts)) ?? this.holderLimit;
    const composed = await composeContinuedTry(
      {
        deps: this.deps,
        capsule: this.capsule,
        acted: this.acted,
        nativeRejected: this.nativeRejected,
        sourceLimit: this.holderLimit,
        tryIndex: this.tryIndex,
        uncertainInput: uncertainInputFor(
          this.deps.runDir,
          this.unstartedInputs,
          carriedRunAttempts(this.deps),
        ),
        retainedOutput: () => this.retainedOutput.text(),
        sessionMemory: this.sessionMemory,
      },
      facts,
      base,
      cause,
      delayMs,
    );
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
      sessionId: this.trySessionId ?? runSpec.session_id,
      nativeRejected: this.nativeRejected || this.nativeTry.carriedStateRejected,
    });
    this.nativeTry.consentPassed = false;
  }
}
