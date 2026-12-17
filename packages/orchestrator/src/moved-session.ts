/** Runtime custody only: the capsule already names B, while A is set aside. */
import type { HarnessRunContext, ReversibleSessionMove } from "@claudexor/core";
import type { HarnessRunSpec, SessionCapsule } from "@claudexor/schema";
import type { LimitEvidenceState } from "./inrun-continuity-carrier.js";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";
import { emitMoveCustodyStatus } from "./laneStreamEvents.js";
import { registryProfile, writeSessionCapsule } from "./session-capsule.js";

export class PendingMove {
  outcome?: "accepted" | "reversed" | "kept";
  note?: string;
  consentPassed = false;
  publicationFailed = false;
  terminationUnconfirmed = false;
  targetUsable = true;
  cleanTarget = false;

  constructor(
    readonly source: SessionCapsule,
    readonly target: SessionCapsule,
    readonly custody: ReversibleSessionMove,
    readonly sourceLimit: LimitEvidenceState | null,
  ) {}

  /** No public spec field can request consent. The checked invocation must
   * still use the moved session, the same two subscription rows and their
   * original credential bindings at actual dispatch. */
  dispatch(deps: InRunContinuityDeps, sessionId: string): HarnessRunContext {
    return {
      beforeMovedResume: (env) => this.custody.beforeLaunch?.(env),
      mayConsentToAccountSwitch: (spec: HarnessRunSpec) => {
        if (
          deps.pinned ||
          this.outcome ||
          deps.adapter.id !== "claude" ||
          spec.session_id !== sessionId ||
          spec.resume_session_id !== this.target.nativeSessionId ||
          !spec.credential_profile ||
          spec.credential_profile.profile_id !== this.target.holderProfileId ||
          this.source.holderProfileId === this.target.holderProfileId
        )
          return false;
        const current = deps.claudeMovePolicy?.();
        if (current?.allowed !== true) return false;
        return [this.source.holderProfileId, this.target.holderProfileId].every((id) => {
          const before = registryProfile(deps.registry, id, "claude");
          const now = registryProfile(current.registry, id, "claude");
          // Both are known subscriptions of the current Claude pool, and
          // neither binding changed since the engine obtained custody.
          return (
            before?.enabled === true &&
            now?.enabled === true &&
            (now.credential_kind === "config_dir_login" || now.credential_kind === "oauth_token") &&
            now.credential_kind === before.credential_kind &&
            now.isolation_locator === before.isolation_locator &&
            now.secret_ref === before.secret_ref &&
            (id !== this.target.holderProfileId ||
              (spec.credential_profile?.credential_kind === now.credential_kind &&
                spec.credential_profile?.secret_ref === now.secret_ref &&
                spec.credential_profile?.isolation_locator === now.isolation_locator))
          );
        });
      },
    };
  }

  get paths() {
    return this.custody.recoveryPaths;
  }

  async settle(acceptedByTry: boolean, publish?: () => boolean): Promise<void> {
    if (this.outcome) return;
    try {
      if (!this.terminationUnconfirmed) {
        if (acceptedByTry && this.custody.targetContinued()) {
          this.custody.accepted?.();
          this.outcome = "accepted";
          if (publish?.() === false) {
            this.publicationFailed = true;
            this.note =
              "Target accepted the history, but the thread transaction is unconfirmed; kept the source backup.";
            this.custody.retain?.();
          } else this.note = (await this.custody.retire()) ?? undefined;
          return;
        }
        const result = await this.custody.reverse();
        this.outcome = result.restored ? "reversed" : "kept";
        this.targetUsable = result.targetUsable;
        this.cleanTarget = result.cleanTarget === true;
        this.note = result.note || undefined;
        return;
      }
      this.note = "Target process termination could not be confirmed; retained both paths.";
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
    if (move) writeSessionCapsule(deps.attemptDir, move.target);
    return await prepare();
  } catch (error) {
    if (move) {
      await move.settle(false);
      if (move.outcome === "reversed") writeSessionCapsule(deps.attemptDir, move.source);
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
