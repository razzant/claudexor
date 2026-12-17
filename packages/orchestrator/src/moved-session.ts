/** Runtime custody: A remains the durable holder until B proves acceptance. */
import type { HarnessRunContext, MovedSubscription, ReversibleSessionMove } from "@claudexor/core";
import type {
  CredentialProfile,
  HarnessEvent,
  HarnessRunSpec,
  SessionCapsule,
} from "@claudexor/schema";
import { sha256 } from "@claudexor/util";
import type { LimitEvidenceState } from "./inrun-continuity-carrier.js";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";
import { emitMoveCustodyStatus } from "./laneStreamEvents.js";
import { registryProfile, writeSessionCapsule } from "./session-capsule.js";
import { credentialPoolExhausted } from "./credential-cooldown.js";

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

export function stoppedMovedTry(move: PendingMove, limit: LimitEvidenceState | null) {
  const message =
    move.outcome === "reversed"
      ? "Claude did not accept the moved session; restored its original holder"
      : "Claude moved-session custody is unresolved; kept the session files";
  if (!limit || move.outcome !== "reversed") return new Error(message);
  const error = credentialPoolExhausted({
    harnessId: "claude",
    profileId: move.source.holderProfileId,
    reason: "vendor_limit_rejected",
    candidates: [],
    subjectLimit: { resets_at: limit.resetsAt },
  });
  error.message += `; ${message}`;
  return error;
}

export class PendingMove {
  outcome?: "accepted" | "reversed" | "kept";
  note?: string;
  consentPassed = false;
  publicationFailed = false;
  private possibleLaunch = false;
  private exitObserved = false;
  private terminationUnconfirmed = false;
  targetUsable = true;
  cleanTarget = false;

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
    this.custody.bind?.({
      attemptId: deps.attemptId,
      source: this.source,
      target: this.target,
      sourceLimit: this.sourceLimit,
      ...(subscriptions ? { subscriptions } : {}),
    });
  }

  /** No public spec field can request consent. The checked invocation must
   * still use the moved session, the same two subscription rows and their
   * original credential bindings at actual dispatch. */
  dispatch(deps: InRunContinuityDeps, sessionId: string): HarnessRunContext {
    return {
      beforeMovedResume: (env, store) => {
        this.custody.beforeLaunch?.(env, store);
        this.possibleLaunch = true;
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
    if (ev.type === "status" && ev.payload?.["account_switch_consent"] === "passed")
      this.consentPassed = true;
    if (ev.type !== "completed") return;
    if (ev.payload?.["termination_unconfirmed"]) this.terminationUnconfirmed = true;
    else if (
      ev.payload?.["process_exit_observed"] === true ||
      typeof ev.payload?.["exit_code"] === "number" ||
      typeof ev.payload?.["exit_signal"] === "string"
    )
      this.exitObserved = true;
  }

  async settle(
    acceptedByTry: boolean,
    publish?: () => boolean,
    targetLimit: LimitEvidenceState | null = null,
    thread?: { threadId: string; turnId: string },
  ): Promise<void> {
    if (this.outcome) return;
    try {
      if (this.possibleLaunch && this.exitObserved && !this.terminationUnconfirmed)
        this.custody.observeExit?.();
      const writerGone =
        !this.terminationUnconfirmed &&
        (!this.possibleLaunch || this.exitObserved || (await this.custody.writerGone?.()) === true);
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
        this.cleanTarget = result.cleanTarget === true;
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
