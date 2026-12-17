/** Agent and Ask share one per-attempt continuation owner. Once any try acts,
 * later tries never replay the work order: quota and account-only hop refusals
 * move the session or a packet; transport resumes under max_retries. Pins never
 * rotate. See ARCHITECTURE "In-run continuation" for carrier and evidence rules. */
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
  emitContinuedReceipt,
  pinnedPreProgressLimitApplies,
  relocateCapsule,
  resumableBlock,
  rotateAttemptProfile,
  uncertainInputFor,
  type ContinuedTry,
  type LimitEvidenceState,
} from "./inrun-continuity-carrier.js";
import { TYPED_REFUSALS, inRunRotationArgs, refusedBeforeOwnWork } from "./rotation-predicate.js";
import { legacyTransientRetry, transportRetry } from "./inrun-continuity-retry.js";
import { rotatedSpecInLaneHome } from "./orchestrator-credentials.js";
import { readSessionCapsule, writeSessionCapsule } from "./session-capsule.js";
import { NativeTry } from "./inrun-native-try.js";

import type { AfterTryVerdict, InRunContinuityDeps, TryFacts } from "./inrun-continuity-types.js";
import { discloseContinuedTry, settleThreadMove } from "./inrun-continuity-thread.js";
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
import { endsPendingLimit, nonRotatingTypedLimitError } from "./quota-refusal-scope.js";
import { stopUncertainPaidContinuation } from "./run-credit-dispatch.js";

export class InRunContinuity {
  private capsule: SessionCapsule | null;
  private acted = false;
  private nativeRejected = false;
  private holderLimit: LimitEvidenceState | null = null;
  private readonly triedProfiles = new Set<string>();
  private sameAccountTries = 0;
  private lastCause: ResumableCause | null = null;
  private limit: LimitEvidenceState | null = null;
  /** A later typed non-quota failure of this try retired its quota signal. */
  private limitRetired = false;
  private terminalCode: string | null = null;
  private permissionDenied = false;
  private tryIndex = 0;
  private tryAbort: AbortController | null = null;
  /** Some try of this attempt started with an accepted handshake (it carries work). */
  private startedAccepted = false;
  private trySessionId: string | null = null;
  private readonly nativeTry = new NativeTry();
  private continued: ContinuedTry | null = null;
  private pending: ContinuedTry | null = null;
  /** History quality of the capsule's session: packet-born stays partial, a seeded
   * native carrier keeps its predecessor's recorded quality. */
  private sessionMemory: RunContinuityReceipt["memory"];
  private threadSwitch: { harness: string; profileId: string | null } | null = null;
  private readonly retainedOutput: RetainedAttemptOutput;
  /** Carrier of the try that just settled (null = the first try or a fresh replay). */
  private settledCarrier: RunContinuityReceipt["carrier"] | null = null;
  private unstartedInputs: UncertainInput[] = [];
  private refusal: PreProgressRefusalSubject | null = null;
  private readonly poolEvidence: PoolAttemptEvidence;
  private workspaceBefore: string | null | undefined; // the last settled try's tree identity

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

  /** The loop calls this before each try spawns; `abort` is THIS try's controller.
   * Returns the try's #363 subject, bound now so a credential change mid-try voids it. */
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
      // A moved session is disclosed for its target only once the target
      // accepted it; until then the source remains the thread's holder.
      if (!this.continued.pendingMove)
        discloseContinuedTry(this.deps, this.continued, this.threadSwitch);
    }
    return this.refusal;
  }

  /**
   * Observe one stream event. Returns the typed error that STOPS the try now
   * (the resumed session is not the one requested — a mismatch caught before
   * effects when no agent progress was seen yet; the child is aborted), else
   * null.
   */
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
      // The vendor's own typed non-quota failure ends the try for its cause.
      this.limit = null;
      this.limitRetired = true;
    }
    const move = this.continued?.pendingMove;
    const { mismatch, rejected } = this.nativeTry.observe(ev, runSpec, this.deps, markers, move);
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
    this.publishSession(ev);
    return null;
  }

  /** One publication entry point for an ordinary start and a confirmed move. */
  private publishSession(ev: HarnessEvent, movedFrom?: string | null): boolean {
    if (
      this.nativeTry.identity.startsWith("mismatch") ||
      this.sessionMemory !== "full" ||
      !this.deps.publishThreadSession
    )
      return false;
    return this.deps.publishThreadSession(ev, movedFrom);
  }

  dispatchContext() {
    return this.trySessionId
      ? this.continued?.pendingMove?.dispatch(this.deps, this.trySessionId)
      : undefined;
  }

  observeCustody(ev: HarnessEvent): void {
    const move = this.continued?.pendingMove;
    if (move && ev.type === "completed" && ev.payload?.["termination_unconfirmed"])
      move.terminationUnconfirmed = true;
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
      accepted: this.nativeTry.acceptsMove(facts) && !this.limitRetired,
      full: this.sessionMemory === "full",
      laneSwitch: this.threadSwitch,
    });
    const reversed = move.outcome === "reversed";
    this.nativeRejected = !reversed && move.outcome !== "accepted" && !move.targetUsable;
    this.holderLimit = reversed ? move.sourceLimit : null;
    if (reversed) this.saveCapsule(move.source);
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
    const facts = this.limitRetired
      ? { ...settled, sawTypedLimit: false, lastLimit: null }
      : settled;
    this.retainedOutput.add(facts.runSpec.session_id, facts.answer, this.nativeTry.identity);
    const accepted = acceptedTryOutput(facts.answer, facts.harnessErrored);
    this.acted ||=
      accepted.length > 0 ||
      facts.markers.sawAgentProgress ||
      facts.markers.fileChanges > 0 ||
      facts.workspaceDiffNonEmpty === true;
    await this.relocate(facts.runSpec);
    this.settledCarrier = this.continued?.carrier ?? null;
    // Judged before the receipt clears `continued`: did the hop's target refuse first?
    const hopRefused = refusedBeforeOwnWork(facts, this.continued, this.workspaceBefore);
    this.workspaceBefore = facts.workspaceIdentity;
    this.emitReceipt(facts.runSpec);
    await orderedAppender.settledUnder(this.deps.runDir);
    // A mismatched handshake delivered nothing, exactly like a try that never started.
    if (
      this.nativeTry.started &&
      !this.nativeTry.identity.startsWith("mismatch") &&
      (moveOutcome === undefined || moveOutcome === "accepted")
    )
      this.unstartedInputs = [];
    else if (this.tryIndex === 0) this.unstartedInputs = undeliveredInputs(this.deps);
    if (facts.budgetStopped) return this.breakWith("other");
    if (facts.aborted) return { kind: "break" };
    if (moveOutcome === "reversed" && !facts.harnessErrored && !facts.stopped)
      return this.stopAfterReversal();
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
    const modeRefusal = reasoningModeTerminal(facts.runSpec, facts.telemetry.effortResolution);
    if (modeRefusal) {
      this.limit = null;
      return { kind: "terminal", error: modeRefusal };
    }
    // A known permission refusal is not repaired by replaying the same rights
    // or rotating accounts. Keep its answer and ordinary continuation evidence.
    if (this.permissionDenied) return this.breakWith("permission_denied");
    if (facts.telemetry.contextExhausted) return this.breakWith("context_exhausted");
    if (facts.telemetry.turnLimitReached) return this.breakWith("turn_limit"); // #299
    if (moveOutcome === "kept") return this.breakWith("other");
    if (
      moveOutcome === "reversed" &&
      (!move?.cleanTarget ||
        (!hopRefused &&
          !facts.sawTypedLimit &&
          (!this.nativeTry.retryableTerminal || facts.newTransients.at(-1)?.retryable !== true)))
    )
      return this.stopAfterReversal();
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
    // A11: a bare backoff frame (a delay, no reset, no constraint) is transport —
    // the same session is simply resumed — when a session exists to resume;
    // without one the typed limit still hops (nothing to resume on this account).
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
    // A continued try whose attempt ended on a loop exit that skipped
    // `afterTry` (a processing refusal) still owes its receipt.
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
    const facts = { poolAttempts: this.poolEvidence.snapshot(), started: this.startedAccepted };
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
      limit: this.limit,
      holderLimit: this.holderLimit,
      terminalCode: this.terminalCode,
      workspace: this.deps.workspace,
    });
  }

  private stopAfterReversal(): AfterTryVerdict {
    this.lastCause = "other";
    return {
      kind: "terminal",
      error: new Error("Claude did not accept the moved session; restored its original holder"),
    };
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

  /** A strict pin, or AGY under `limit_action: fail | ask`, stops on its typed
   * limit; other harnesses under `fail | ask` keep the plain break. Null: rotate. */
  private nonRotatingTerminal(facts: TryFacts, afterProgress: boolean): AfterTryVerdict | null {
    const limit = this.resolvedLimit(facts);
    if (limit && !this.limit) this.limit = limit;
    const stopped = nonRotatingTypedLimitError({
      harness: this.deps.adapter.id,
      profile: facts.runSpec.credential_profile ?? null,
      defaultRouteWasVendorNative: this.deps.defaultRouteWasVendorNative,
      policy: this.deps.policy,
      pinned: this.deps.pinned,
      policyTerminal: this.deps.adapter.id === "agy",
      model: facts.runSpec.model_hint,
      limit,
      afterProgress,
    });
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

  /** Today's rules for an attempt that did not act: typed-limit / structural
   * rotation onto a fresh session, then the same-profile transient gate. */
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
      this.hopped(rotated);
      return { kind: "continue", spec: this.inLaneHome(facts.runSpec, rotated), delayMs: 0 };
    }
    // AGY only: a refusal with a vendor window (or none ever) is not cured by a
    // same-account replay, so `fail`/`ask` end it here, typed.
    if (facts.sawTypedLimit && this.agyActionableLimit(facts))
      return this.nonRotatingTerminal(facts, false) ?? this.breakWith("vendor_limit");
    this.lastCause = facts.sawTypedLimit ? "vendor_limit" : "transport";
    return legacyTransientRetry(this.deps, facts, this.limit);
  }

  /** A typed vendor limit ended a try that acted: hop with the session (2A) or a packet (1B). */
  private async afterLimit(facts: TryFacts): Promise<AfterTryVerdict> {
    const stopped = this.nonRotatingTerminal(facts, true);
    if (stopped) return stopped;
    const rotated = await this.rotate(facts, true);
    if (rotated && "poolExhausted" in rotated) {
      return this.poolTerminal(rotated.poolExhausted);
    }
    if (!rotated) return this.breakWith("vendor_limit");
    this.hopped(rotated);
    this.lastCause = "vendor_limit";
    return this.prepareContinuedTry(
      facts,
      this.inLaneHome(facts.runSpec, rotated),
      "vendor_limit",
      0,
    );
  }

  /** An untyped error ended a try after progress: the same account resumes its
   * session (bounded), or re-briefs once a typed fact rejected it. With no
   * session recorded at all (the harness never reported one) the same account
   * continues on a new session re-briefed by the evidence index (owner 1B),
   * under the same bound. */
  private async afterTransport(facts: TryFacts): Promise<AfterTryVerdict> {
    this.lastCause = "transport";
    // A packet try that died before doing anything replayed no effect: the
    // structural branch hops it to the next account with the same packet
    // (today's pre-progress failover, now on the packet carrier).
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

  /** Carry acted work on to the next eligible account after a try that did none of its own,
   * ended by its own terminal failure: a transient it recovered from earlier is no retry. */
  private async hopWithWork(facts: TryFacts, cause: ResumableCause): Promise<AfterTryVerdict> {
    const rotated = await this.rotate({ ...facts, sawRetryable: false }, true);
    if (rotated && "poolExhausted" in rotated) return this.poolTerminal(rotated.poolExhausted);
    if (!rotated) return this.breakWith(cause);
    this.hopped(rotated);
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
    });
  }

  private hopped(rotated: HarnessRunSpec): void {
    if (rotated.credential_profile) this.triedProfiles.add(rotated.credential_profile.profile_id);
    this.sameAccountTries = 0;
  }

  private inLaneHome(previous: HarnessRunSpec, rotated: HarnessRunSpec): HarnessRunSpec {
    return rotatedSpecInLaneHome(
      previous,
      rotated,
      this.deps.laneEnvFor,
      this.deps.requestedProfileId,
    );
  }

  /** Plan and prepare the carrier for the next try, then compose its spec. */
  private async prepareContinuedTry(
    facts: TryFacts,
    base: HarnessRunSpec,
    cause: ResumableCause,
    delayMs: number,
  ): Promise<AfterTryVerdict> {
    const composed = await composeContinuedTry(
      {
        deps: this.deps,
        capsule: this.capsule,
        acted: this.acted,
        nativeRejected: this.nativeRejected,
        sourceLimit:
          this.capsule?.holderProfileId === (facts.runSpec.credential_profile?.profile_id ?? null)
            ? (this.resolvedLimit(facts) ?? this.holderLimit)
            : this.holderLimit,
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
    if (composed.capsule) this.capsule = composed.capsule;
    return composed.verdict;
  }

  private async relocate(runSpec: HarnessRunSpec): Promise<void> {
    if (this.capsule) this.capsule = await relocateCapsule(this.deps, this.capsule, runSpec);
  }

  private emitReceipt(runSpec: HarnessRunSpec): void {
    const continued = this.continued;
    if (!continued) return;
    this.continued = null;
    emitContinuedReceipt(this.deps, continued, this.nativeTry, {
      tryIndex: this.tryIndex,
      sessionId: this.trySessionId ?? runSpec.session_id,
      nativeRejected: this.nativeRejected,
    });
  }
}
