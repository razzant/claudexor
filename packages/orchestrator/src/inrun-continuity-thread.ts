/** Thread disclosure is separate from publishing a session/checkpoint. */
import type { ArtifactStore } from "@claudexor/artifact-store";
import type { GlobalConfig } from "@claudexor/schema";
import { observeNativeSessionEvent } from "./credential-profiles.js";
import { threadContinuityRequest } from "./continuity-facts.js";
import { buildContinuation } from "./continuity.js";
import type { RunInput } from "./orchestrator.js";
import type { ContinuedTry } from "./inrun-continuity-carrier.js";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";
import { writeSessionCapsule } from "./session-capsule.js";

export function discloseContinuedTry(
  deps: InRunContinuityDeps,
  continued: ContinuedTry,
  laneSwitch: { harness: string; profileId: string | null } | null,
): void {
  const thread = deps.thread;
  if (!thread || (continued.carrier !== "packet" && continued.carrier !== "native_moved")) return;
  const kind = continued.carrier === "packet" ? "packet" : "native_resume";
  const packetTurns = continued.packetTurns ?? 0;
  deps.emit("session.continuity", {
    thread_id: thread.threadId,
    harness_id: deps.adapter.id,
    kind,
    packet_turns: packetTurns,
    summarized: continued.summarized,
    ...(laneSwitch ? { lane_switched_from: laneSwitch } : {}),
    ...(continued.carrier === "native_moved" ? { moved: true } : {}),
  });
  if (thread.turnId)
    thread.onContinuityResolved?.(thread.turnId, {
      kind,
      packetTurns,
      summarized: continued.summarized,
      laneSwitchedFrom: laneSwitch,
    });
}

export function continuityThreadServices(
  input: RunInput | undefined,
  harness: string,
  publish: boolean,
  resources: {
    config: () => Pick<GlobalConfig, "harnesses" | "credential_profiles"> | undefined;
    store: (input: RunInput) => ArtifactStore;
  },
): Pick<
  InRunContinuityDeps,
  | "publishThreadSession"
  | "claudeMovePolicy"
  | "thread"
  | "withholdNativeSession"
  | "readThreadPacket"
> {
  const bindings = input?.resumeSessions;
  const context = input?.threadContinuity;
  return {
    withholdNativeSession: (sid) => {
      if (bindings?.[harness]?.sessionId === sid) delete bindings[harness];
    },
    readThreadPacket:
      context && input?.threadId
        ? async (spec) =>
            buildContinuation(
              await threadContinuityRequest(
                context,
                { harness, profileId: spec.credential_profile?.profile_id ?? null },
                false,
                resources.store(input),
                spec.cwd,
              ),
            )
        : undefined,
    publishThreadSession:
      publish && input?.onSessionObserved
        ? (event, movedFrom) => observeNativeSessionEvent(input, harness, event, movedFrom)
        : undefined,
    claudeMovePolicy: () => {
      const global = resources.config();
      return {
        allowed: global?.harnesses?.claude?.allow_account_switch !== false,
        registry: global?.credential_profiles ?? [],
        eligible: global?.harnesses?.claude?.profile_policy?.rotation_eligible,
      };
    },
    thread: input?.threadId
      ? {
          threadId: input.threadId,
          get turnId() {
            return input.threadTurnBinding?.turnId ?? input.threadContinuity?.turnId ?? null;
          },
          onContinuityResolved: input.onContinuityResolved,
        }
      : null,
  };
}

/** Only a complete publishing lane can advance the thread checkpoint. */
export function moveThreadCheckpoint(deps: InRunContinuityDeps, full: boolean) {
  const thread = deps.thread;
  return full && deps.publishThreadSession && thread?.turnId
    ? { threadId: thread.threadId, turnId: thread.turnId }
    : undefined;
}

/** Use the ordinary publication seam only when the lane and history allow it. */
export async function settleThreadMove(
  deps: InRunContinuityDeps,
  continued: ContinuedTry,
  move: import("./moved-session.js").PendingMove,
  native: import("./inrun-native-try.js").NativeTry,
  state: {
    accepted: boolean;
    limit: import("./inrun-continuity-carrier.js").LimitEvidenceState | null;
    thread?: { threadId: string; turnId: string };
    full: boolean;
    laneSwitch: { harness: string; profileId: string | null } | null;
  },
) {
  const publish = state.full ? deps.publishThreadSession : undefined;
  await move.settle(
    state.accepted,
    () => {
      writeSessionCapsule(deps.attemptDir, move.target);
      return (
        !publish ||
        (native.started !== null &&
          publish(
            {
              ...native.started,
              credential_profile_id: move.target.holderProfileId ?? undefined,
            },
            move.source.holderProfileId,
          ))
      );
    },
    state.limit,
    state.thread,
  );
  if (move.outcome === "accepted") {
    discloseContinuedTry(deps, continued, state.laneSwitch);
    if (move.custody.kind !== "same_store")
      continued.sourceRetirement = move.note ? "not_confirmed" : "retired";
  }
}
