/** Runtime custody: A remains the durable holder until B proves acceptance. */
import { join } from "node:path";
import type { ArtifactStore } from "@claudexor/artifact-store";
import { readRunEvents } from "@claudexor/event-log";
import type {
  HarnessRunContext,
  MovedSubscription,
  ReversibleSessionMove,
  SessionMoveSourceProof,
} from "@claudexor/core";
import type {
  CredentialProfile,
  HarnessEvent,
  HarnessRunSpec,
  SessionCapsule,
} from "@claudexor/schema";
import { RunProcessScopeLater, RunProcessScopeOutcome } from "@claudexor/schema";
import { sha256 } from "@claudexor/util";
import type { LimitEvidenceState } from "./inrun-continuity-carrier.js";
import type { InRunContinuityDeps, TryFacts } from "./inrun-continuity-types.js";
import { emitMoveCustodyStatus } from "./laneStreamEvents.js";
import { registryProfile, writeSessionCapsule } from "./session-capsule.js";

function binding(row: CredentialProfile | null | undefined): MovedSubscription | null {
  if (
    !row?.enabled ||
    row.harness_id !== "claude" ||
    (row.credential_kind !== "config_dir_login" && row.credential_kind !== "oauth_token")
  )
    return null;
  return {
    id: row.profile_id,
    binding: sha256(JSON.stringify([row.credential_kind, row.isolation_locator, row.secret_ref])),
  };
}

function currentRow(
  current: ReturnType<NonNullable<InRunContinuityDeps["claudeMovePolicy"]>> | undefined,
  stamp: MovedSubscription,
  spec?: HarnessRunSpec,
): boolean {
  if (!current?.allowed || (current.eligible?.length && !current.eligible.includes(stamp.id)))
    return false;
  return (
    binding(registryProfile(current.registry, stamp.id, "claude"))?.binding === stamp.binding &&
    (!spec ||
      (binding(spec.credential_profile)?.id === stamp.id &&
        binding(spec.credential_profile)?.binding === stamp.binding))
  );
}

/** Ordinary resumes can use only the holder proof left by an accepted engine handover. */
export function acceptedConsent(
  deps: InRunContinuityDeps,
  sessionId: string,
): HarnessRunContext | undefined {
  const read = deps.adapter.continuity?.acceptedSubscription;
  if (deps.adapter.id !== "claude" || !read) return undefined;
  return {
    mayConsentToAccountSwitch(spec) {
      if (spec.session_id !== sessionId || !spec.resume_session_id) return false;
      const stamp = read(spec.resume_session_id);
      return stamp !== null && currentRow(deps.claudeMovePolicy?.(), stamp, spec);
    },
  };
}

export function moveDispatchContext(
  deps: InRunContinuityDeps,
  move: PendingMove | undefined,
  sessionId: string,
  resumed: boolean,
  onConsent: () => void,
  onWriterGone: () => void,
): HarnessRunContext | undefined {
  const context = resumed
    ? (move?.dispatch(deps, sessionId) ?? acceptedConsent(deps, sessionId))
    : undefined;
  if (deps.adapter.id !== "claude") return context;
  return {
    ...context,
    movedResumeConsentPassed: onConsent,
    movedResumeWriterGone: () => {
      context?.movedResumeWriterGone?.();
      onWriterGone();
    },
  };
}

export class PendingMove {
  outcome?: "accepted" | "reversed" | "kept";
  note?: string;
  publicationFailed = false;
  private possibleLaunch = false;
  private observedReap = false;
  writerExitProven = false;
  private exitObserved = false;
  private terminationUnconfirmed = false;
  targetUsable = true;
  sourceProof?: SessionMoveSourceProof;
  stopReason?: "carried_state_rejected" | "custody_unresolved";

  /** One terminal 429, no work of B's own, and A's original preimage still present. */
  canHopAfterQuota(facts: TryFacts, before: string | null | undefined, quotaBeforeWork: boolean) {
    return (
      this.outcome === "reversed" &&
      this.sourceProof !== undefined &&
      facts.sawTypedLimit &&
      quotaBeforeWork &&
      (facts.workspaceIdentity === undefined
        ? before === undefined && !facts.workspaceDiffNonEmpty
        : facts.workspaceIdentity !== null && facts.workspaceIdentity === before)
    );
  }

  stoppedError(): Error {
    const message =
      this.outcome === "accepted" && this.stopReason === "carried_state_rejected"
        ? "Claude rejected the carried state after making progress; kept the target holder"
        : this.outcome === "reversed"
          ? "Claude did not accept the moved session; returned its original holder"
          : "Claude moved-session custody is unresolved; kept the session files";
    return new Error(this.note ? `${message}: ${this.note}` : message);
  }

  constructor(
    readonly source: SessionCapsule,
    readonly target: SessionCapsule,
    readonly custody: ReversibleSessionMove,
    readonly sourceLimit: LimitEvidenceState | null,
  ) {}

  private subscriptions(
    deps: InRunContinuityDeps,
  ): [MovedSubscription, MovedSubscription] | undefined {
    if (deps.pinned || deps.adapter.id !== "claude") return undefined;
    const source = binding(registryProfile(deps.registry, this.source.holderProfileId, "claude"));
    const target = binding(registryProfile(deps.registry, this.target.holderProfileId, "claude"));
    if (
      source &&
      target &&
      source.id !== target.id &&
      [source, target].every(
        ({ id }) =>
          !deps.policy.rotation_eligible.length || deps.policy.rotation_eligible.includes(id),
      )
    )
      return [source, target];
    return undefined;
  }

  bind(deps: InRunContinuityDeps): void {
    const subscriptions = this.subscriptions(deps);
    const thread = deps.thread;
    this.custody.bind?.({
      attemptId: deps.attemptId,
      runDir: deps.runDir,
      source: this.source,
      target: this.target,
      sourceLimit: this.sourceLimit,
      ...(thread?.turnId ? { thread: { threadId: thread.threadId, turnId: thread.turnId } } : {}),
      ...(subscriptions ? { subscriptions } : {}),
    });
  }

  /** No public spec field can request consent. The checked invocation must
   * still use the moved session, the same two subscription rows and their
   * original credential bindings at actual dispatch. */
  dispatch(deps: InRunContinuityDeps, sessionId: string): HarnessRunContext {
    return {
      beforeMovedResume: (env, store) => {
        this.custody.beforeLaunch?.(env, store, sessionId);
        this.possibleLaunch = true;
      },
      movedResumeWriterGone: () => {
        this.observedReap = true;
      },
      mayConsentToAccountSwitch: (spec: HarnessRunSpec) => {
        const rows = this.subscriptions(deps);
        if (
          !rows ||
          this.outcome ||
          spec.session_id !== sessionId ||
          spec.resume_session_id !== this.target.nativeSessionId
        )
          return false;
        const current = deps.claudeMovePolicy?.();
        return currentRow(current, rows[0]) && currentRow(current, rows[1], spec);
      },
    };
  }

  get paths() {
    return this.custody.recoveryPaths;
  }

  observe(ev: HarnessEvent): void {
    if (ev.type !== "completed") return;
    if (unconfirmedMoveExit(ev)) this.terminationUnconfirmed = true;
    else this.exitObserved ||= observedWriterExit(ev);
  }

  async settle(
    acceptedByTry: boolean,
    publish?: () => boolean,
    targetLimit: LimitEvidenceState | null = null,
    thread?: { threadId: string; turnId: string },
  ): Promise<void> {
    if (this.outcome) return;
    try {
      const observedGone = this.observedReap || (this.exitObserved && !this.terminationUnconfirmed);
      if (this.possibleLaunch && observedGone) this.custody.observeExit?.();
      const writerGone =
        observedGone ||
        (!this.terminationUnconfirmed &&
          (!this.possibleLaunch || (await this.custody.writerGone?.()) === true));
      this.writerExitProven = writerGone;
      if (acceptedByTry && this.custody.targetContinued()) {
        this.custody.accepted?.(targetLimit, thread);
        this.outcome = "accepted";
        if (publish?.() === false) {
          this.publicationFailed = true;
          this.note =
            "Target accepted the history, but publication is unconfirmed; kept the source backup.";
        } else if (writerGone) {
          this.note = (await this.custody.retire()) ?? undefined;
          return;
        } else
          this.note =
            "Target continued; process termination is unconfirmed, so custody files were retained.";
      } else if (writerGone) {
        const result = await this.custody.reverse();
        this.outcome = result.restored ? "reversed" : "kept";
        this.targetUsable = result.targetUsable;
        this.sourceProof = result.sourceVerified === true ? result.sourceProof : undefined;
        this.note = result.note || undefined;
        return;
      } else this.note = "Target process termination could not be confirmed; retained both paths.";
    } catch (error) {
      this.note = `Move settlement I/O failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    this.custody.retain?.();
    this.outcome ??= "kept";
    this.targetUsable = false;
  }
}

/** A legacy thread with no bound turn may re-brief on another profile but must not move its history. */
export function claudeMovePreference(
  deps: InRunContinuityDeps,
  source: SessionCapsule | null,
  targetId: string | null,
  preferred: "auto" | "packet",
) {
  return deps.adapter.id === "claude" &&
    deps.thread &&
    !deps.thread.turnId &&
    source &&
    source.holderProfileId !== targetId
    ? "packet"
    : preferred;
}

export function vendorReset(limit: LimitEvidenceState | null): LimitEvidenceState | null {
  return limit?.resetsAt && Number.isFinite(Date.parse(limit.resetsAt)) ? limit : null;
}

export function unprovedWriterError(deps: InRunContinuityDeps): Error {
  const error = new Error(UNCONFIRMED_WRITER_NOTE);
  emitMoveCustodyStatus(
    deps.emit,
    deps.adapter.id,
    error.message,
    {
      code: "native_session_writer_unconfirmed",
    },
    deps.attemptId,
  );
  return error;
}

export const UNCONFIRMED_WRITER_NOTE =
  "Claude writer termination is unconfirmed; retained the original session holder";

/** Continue may transfer a predecessor's transcript only on retained evidence
 * of the writer's exit. A capsule names a file, not the process that wrote it. */
export function recordedClaudeWriterGone(
  store: ArtifactStore,
  runDir: string,
  attemptId: string,
  nativeSessionId: string,
): boolean {
  const { events, malformed } = readRunEvents(join(runDir, "events.jsonl"));
  if (malformed !== 0) return false;
  let bound = false;
  let writer: string | null = null;
  let exited = false;
  let unconfirmed = false;
  for (const { type, payload } of events) {
    if (type !== "harness.event" || payload["harness_id"] !== "claude") continue;
    const session = payload["session_id"];
    const kind = payload["type"];
    const frame = payload["payload"] as HarnessEvent["payload"];
    if (typeof session !== "string" || !session || typeof kind !== "string") continue;
    if (kind === "started" && frame?.["native_session_id"] === nativeSessionId) {
      // A subsequent writer of this same transcript can't borrow the earlier
      // exit, including a later attempt that didn't become the held attempt.
      writer = payload["attempt_id"] === attemptId ? session : null;
      bound ||= writer !== null;
      exited = unconfirmed = false;
    } else if (writer && session !== writer) {
      // Another try could have resumed it before reporting its own init.
      writer = null;
    } else if (writer && kind === "completed" && payload["attempt_id"] === attemptId) {
      exited ||= observedWriterExit({ type: "completed", payload: frame });
      unconfirmed ||= unconfirmedMoveExit({ type: "completed", payload: frame });
    }
  }
  if (writer && exited && !unconfirmed) return true;
  // Only a writer actually seen using the offered id belongs to this run's
  // scope. An inherited capsule from a pre-launch failure proves no such tie.
  if (!bound) return false;
  for (const [file, parse] of [
    ["process_scope.yaml", (value: unknown) => RunProcessScopeOutcome.safeParse(value).data],
    [
      "process_scope_later.yaml",
      (value: unknown) => RunProcessScopeLater.safeParse(value).data?.outcome,
    ],
  ] as const) {
    try {
      const scope = parse(store.readYaml(join(runDir, "final", file)));
      if (scope?.settled && !scope.incomplete && scope.completeness === "complete") return true;
    } catch {
      // Missing or unreadable settlement evidence proves nothing.
    }
  }
  return false;
}

/** A direct exit with a truncated drain alone cannot settle file custody. */
export function unconfirmedMoveExit(ev: Pick<HarnessEvent, "type" | "payload">): boolean {
  return (
    ev.type === "completed" &&
    Boolean(ev.payload?.["termination_unconfirmed"] || ev.payload?.["output_drain"] === "truncated")
  );
}

export function observedClaudeLaunch(ev: HarnessEvent): boolean {
  return ev.type === "started" || observedWriterExit(ev);
}

export function observedWriterExit(ev: Pick<HarnessEvent, "type" | "payload">): boolean {
  return (
    ev.type === "completed" &&
    ev.payload?.["spawn_failed"] !== true &&
    (ev.payload?.["process_exit_observed"] === true ||
      typeof ev.payload?.["exit_code"] === "number" ||
      typeof ev.payload?.["exit_signal"] === "string")
  );
}

/** Record custody before returning the prepared spec to either loop. If a later
 * preparation step throws before the controller owns it, undo the move here. */
export async function prepareMovedSpec<T>(
  deps: InRunContinuityDeps,
  move: PendingMove | undefined,
  prepare: () => T | Promise<T>,
): Promise<T> {
  try {
    if (move) {
      move.bind(deps);
      writeSessionCapsule(deps.attemptDir, move.source);
    }
    return await prepare();
  } catch (error) {
    if (move) {
      await move.settle(false);
      emitMoveCustodyStatus(
        deps.emit,
        deps.adapter.id,
        move.note ?? `Session move ${move.outcome} before dispatch`,
        { native_session_move: move.outcome, ...move.paths },
        deps.attemptId,
      );
    }
    throw error;
  }
}
