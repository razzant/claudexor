import { stopUncertainPaidContinuation } from "./run-credit-dispatch.js";
/** Agent and Ask share one per-attempt continuation owner. Before progress,
 * existing fresh-retry/rotation rules apply. After progress, limits move the
 * session to another account (or a packet), as does a hop target's proven account
 * refusal before work of its own; transport resumes the same account bounded by
 * max_retries. Other typed refusals and the max-turns cap stop. Pins never rotate.
 *
 * Acted is sticky across every try (answer, activity, file change or diff): a
 * silent resumed try never reopens the fresh rung. The capsule, per-try receipts,
 * typed terminal cause and retained output preserve what happened. Hops are
 * bounded by triedProfiles; work never silently becomes a fresh prompt replay.
 * Full mechanism and carrier rationale: ARCHITECTURE "In-run continuation". */
import { CONTINUITY_IDENTITY_MISMATCH_CODE, acceptedTryOutput } from "@claudexor/core";
import {
  HarnessRunSpec as HarnessRunSpecSchema,
  type ContinuityIdentityCheck,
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
  TryModels,
  continuityReceipt,
  pinnedPreProgressLimitApplies,
  relocateCapsule,
  resumableBlock,
  rotateAttemptProfile,
  uncertainInputFor,
  type ContinuedTry,
  type LimitEvidenceState,
} from "./inrun-continuity-carrier.js";
import { TYPED_REFUSALS, inRunRotationArgs, refusedBeforeOwnWork } from "./rotation-predicate.js";
import { emitTransientRetryPlan } from "./laneStreamEvents.js";
import { rotatedSpecInLaneHome } from "./orchestrator-credentials.js";
import { transientRetryDelayMs } from "./runSupport.js";
import { readSessionCapsule, writeSessionCapsule } from "./session-capsule.js";

import type { AfterTryVerdict, InRunContinuityDeps, TryFacts } from "./inrun-continuity-types.js";
import { discloseContinuedTry } from "./inrun-continuity-thread.js";
import { finishResumableCause, type ContinuityTerminalFacts } from "./continuity-terminal.js";
import { RetainedAttemptOutput } from "./inrun-retained-output.js";
import { undeliveredInputs, type UncertainInput } from "./continuation-input.js";
import {
  noteRefusedBeforeProgress,
  type PreProgressRefusalSubject,
} from "./pre-progress-refusal.js";
import { PoolAttemptEvidence } from "./pool-attempt-evidence.js";
import { endsPendingLimit, nonRotatingTypedLimitError } from "./quota-refusal-scope.js";

export class InRunContinuity {
  private capsule: SessionCapsule | null;
  private acted = false;
  private nativeRejected = false;
  private readonly triedProfiles = new Set<string>();
  private sameAccountTries = 0;
  private lastCause: ResumableCause | null = null;
  private limit: LimitEvidenceState | null = null;
  /** A later typed non-quota failure of this try retired its quota signal. */
  private limitRetired = false;
  private terminalCode: string | null = null;
  private permissionDenied = false;
  // Per-try state.
  private tryIndex = 0;
  private tryAbort: AbortController | null = null;
  private tryStarted = false;
  /** Some try of this attempt started with an accepted handshake (it carries work). */
  private startedAccepted = false;
  private trySessionId: string | null = null;
  private expectedSessionId: string | null = null;
  private readonly tryModels = new TryModels();
  private tryIdentity: ContinuityIdentityCheck = "not_applicable";
  private tryFirstInputTokens: number | null = null;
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
    this.tryStarted = false;
    this.trySessionId = runSpec.session_id;
    this.continued = this.pending;
    this.pending = null;
    if (this.continued) {
      if (this.continued.fromProfileId !== this.continued.toProfileId)
        this.threadSwitch ??= {
          harness: this.deps.adapter.id,
          profileId: this.continued.fromProfileId,
        };
      discloseContinuedTry(this.deps, this.continued, this.threadSwitch);
    }
    this.expectedSessionId = runSpec.resume_session_id ?? null;
    this.tryModels.begin(runSpec.model_hint ?? null);
    this.tryIdentity = "not_applicable";
    this.tryFirstInputTokens = null;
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
    this.tryModels.observe(ev);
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
    if (ev.type === "usage" && this.expectedSessionId && this.tryFirstInputTokens === null) {
      const input = ev.usage?.input_token_usage?.total_tokens ?? ev.usage?.input_tokens ?? null;
      if (input !== null) this.tryFirstInputTokens = input;
    }
    if (
      ev.type === "error" &&
      this.expectedSessionId &&
      ev.payload?.["code"] === CONTINUITY_IDENTITY_MISMATCH_CODE
    ) {
      // The adapter compared the recovered handle at its earliest handshake,
      // before any action (codex thread/resume precedes turn/start).
      this.tryIdentity = "mismatch_before_effects";
      this.nativeRejected = true;
      this.tryAbort?.abort();
      return ev.error ?? "recovered native session differs from the requested session";
    }
    if (this.expectedSessionId && this.deps.adapter.continuity?.rejectsCarriedState?.(ev)) {
      this.nativeRejected = true;
    }
    if (ev.type !== "started") return null;
    this.tryStarted = true;
    const nid = ev.payload?.["native_session_id"];
    if (typeof nid !== "string" || nid.length === 0) {
      this.startedAccepted = true;
      return null;
    }
    // Only an adapter with the `continuity` capability promises that a resume
    // keeps the session id; on any other harness a new id after a resume is the
    // vendor's own answer and is recorded as the session, as before.
    if (this.expectedSessionId && nid !== this.expectedSessionId && this.deps.adapter.continuity) {
      this.tryIdentity = markers.sawAgentProgress
        ? "mismatch_after_possible_effects"
        : "mismatch_before_effects";
      this.nativeRejected = true;
      this.tryAbort?.abort();
      void this.deps.adapter.cancel?.(runSpec.session_id)?.catch(() => {});
      return `resumed native session ${nid} is not the requested ${this.expectedSessionId}; the try was stopped${markers.sawAgentProgress ? " (effects may have occurred)" : " before any effect"}`;
    }
    this.startedAccepted = true;
    if (this.expectedSessionId && nid === this.expectedSessionId)
      this.tryIdentity = "matched_before_effects";
    // Packet-born history lacks earlier thread turns, even on later native resumes.
    if (this.continued?.carrier === "packet") this.sessionMemory = "partial";
    else if (this.capsule?.nativeSessionId !== nid) this.sessionMemory = "full";
    // A new native session (or the resumed one) is the attempt's capsule now.
    this.nativeRejected = false;
    this.capsule = {
      harness: this.deps.adapter.id,
      nativeSessionId: nid,
      holderProfileId: ev.credential_profile_id ?? runSpec.credential_profile?.profile_id ?? null,
      file: this.capsule?.nativeSessionId === nid ? this.capsule.file : null,
      mtimeMs: this.capsule?.nativeSessionId === nid ? this.capsule.mtimeMs : null,
      sidecars: this.capsule?.nativeSessionId === nid ? this.capsule.sidecars : [],
      cwd: runSpec.cwd,
      requestedModel: runSpec.model_hint ?? null,
    };
    writeSessionCapsule(this.deps.attemptDir, this.capsule);
    return null;
  }

  /** Both loops consult this only after the controller accepts the handshake. */
  get mayPublishSession(): boolean {
    return (
      this.tryStarted && !this.tryIdentity.startsWith("mismatch") && this.sessionMemory === "full"
    );
  }

  /** Record the try's account row from its own facts, before workspace capture can throw. */
  settleTry(facts: Parameters<PoolAttemptEvidence["settle"]>[0]): void {
    this.poolEvidence.settle(facts);
  }

  /** Decide what the attempt does after a settled try. */
  async afterTry(settled: TryFacts & { singleNativeTry?: true }): Promise<AfterTryVerdict> {
    this.poolEvidence.settle(settled);
    const facts = this.limitRetired
      ? { ...settled, sawTypedLimit: false, lastLimit: null }
      : settled;
    this.retainedOutput.add(facts.runSpec.session_id, facts.answer, this.tryIdentity);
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
    // The carrier and input readers below read the run's journals raw: they land first.
    await orderedAppender.settledUnder(this.deps.runDir);
    // A mismatched handshake delivered nothing, exactly like a try that never started.
    if (this.tryStarted && !this.tryIdentity.startsWith("mismatch")) this.unstartedInputs = [];
    else if (this.tryIndex === 0) this.unstartedInputs = undeliveredInputs(this.deps);
    if (facts.budgetStopped) return this.breakWith("other");
    if (!facts.harnessErrored || facts.aborted) return { kind: "break" };
    // Stop ends selection; a try that never acted can still record its own #363 refusal.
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
    // A known permission refusal is not repaired by replaying the same rights
    // or rotating accounts. Keep its answer and ordinary continuation evidence.
    if (this.permissionDenied) return this.breakWith("permission_denied");
    if (facts.telemetry.contextExhausted) return this.breakWith("context_exhausted");
    if (facts.telemetry.turnLimitReached) return this.breakWith("turn_limit"); // #299
    if (facts.singleNativeTry) {
      if (facts.sawTypedLimit && (this.deps.pinned || this.agyActionableLimit(facts))) {
        const stopped = this.nonRotatingTerminal(facts, this.acted);
        if (stopped) return stopped;
      }
      return this.breakWith(facts.sawTypedLimit ? "vendor_limit" : "other");
    }
    if (!this.acted) return this.legacy(facts);
    // A typed refusal, or the account's own before any send (never a transport retry
    // it refuses again), stops, unless the hop's target refused before any work of its own.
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

  /** Receipts, capsule relocation and the terminal `resumable` block once the attempt ends. */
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
    this.emitReceipt(input.runSpec);
    await this.relocate(input.runSpec);
    const cause = finishResumableCause({
      ...input,
      hasSessionOrWork: this.acted || this.capsule !== null,
      lastCause: this.lastCause,
    });
    return cause ? this.resumable(cause) : null;
  }

  /** Snapshot for gates/review/arbitration failing later; a capture refusal skips those. */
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
      terminalCode: this.terminalCode,
      workspace: this.deps.workspace,
    });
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
    if (
      !facts.sawRetryable ||
      !facts.rawDeliverableEmpty ||
      this.limit?.reopening === "unknown" ||
      facts.nativeTry >= this.deps.retryPolicy.maxRetries
    )
      return { kind: "break" };
    const delayMs = emitTransientRetryPlan(
      (t, p) => this.deps.emit(t, p),
      this.deps.adapter.id,
      this.deps.attemptId,
      facts.telemetry,
      facts.nativeTry,
      this.deps.retryPolicy,
    );
    const spec = HarnessRunSpecSchema.parse({
      ...facts.runSpec,
      session_id: this.deps.newSessionId(),
      resume_session_id: facts.runSpec.resume_session_id ?? null,
      extra: { ...facts.runSpec.extra },
    });
    return { kind: "continue", spec, delayMs };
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
    const spec = HarnessRunSpecSchema.parse({
      ...facts.runSpec,
      session_id: this.deps.newSessionId(),
      extra: { ...facts.runSpec.extra },
    });
    const delayMs = transientRetryDelayMs(
      facts.newTransients.at(-1)?.retryDelayMs ?? this.limit?.retryDelayMs ?? null,
      this.deps.retryPolicy,
      retryIndex,
    );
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

  /** The receipt of a continued try, emitted when the try settles (per-try model attestation). */
  private emitReceipt(runSpec: HarnessRunSpec): void {
    const continued = this.continued;
    if (!continued) return;
    this.continued = null;
    this.deps.emit("run.continuity", {
      harness_id: this.deps.adapter.id,
      attempt_id: this.deps.attemptId,
      // The settled try's own process session joins this receipt to its start.
      session_id: this.trySessionId ?? runSpec.session_id,
      receipt: continuityReceipt({
        deps: this.deps,
        continued,
        tryIndex: this.tryIndex,
        requestedModel: this.tryModels.compared,
        observedModel: this.tryModels.observed,
        observedCatalogId: this.tryModels.observedCatalogId,
        nativeRejected: this.nativeRejected,
        identity: this.tryIdentity,
        reingestedTokens: this.tryFirstInputTokens,
      }),
    });
  }
}
