/** Thread disclosure is separate from publishing a session/checkpoint. */
import type { GlobalConfig } from "@claudexor/schema";
import { observeNativeSessionEvent } from "./credential-profiles.js";
import type { RunInput } from "./orchestrator.js";
import type { ContinuedTry } from "./inrun-continuity-carrier.js";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";

export function discloseContinuedTry(
  deps: InRunContinuityDeps,
  continued: ContinuedTry,
  laneSwitch: { harness: string; profileId: string | null } | null,
): void {
  const thread = deps.thread;
  if (!thread || (continued.carrier !== "packet" && continued.carrier !== "native_moved")) return;
  const kind = continued.carrier === "packet" ? "packet" : "native_resume";
  deps.emit("session.continuity", {
    thread_id: thread.threadId,
    harness_id: deps.adapter.id,
    kind,
    packet_turns: 0,
    summarized: continued.summarized,
    ...(laneSwitch ? { lane_switched_from: laneSwitch } : {}),
    ...(continued.carrier === "native_moved" ? { moved: true } : {}),
  });
  if (thread.turnId)
    thread.onContinuityResolved?.(thread.turnId, {
      kind,
      packetTurns: 0,
      summarized: continued.summarized,
      laneSwitchedFrom: laneSwitch,
    });
}

export function continuityThreadServices(
  input:
    | Pick<RunInput, "threadId" | "threadContinuity" | "onSessionObserved" | "onContinuityResolved">
    | undefined,
  harness: string,
  publish: boolean,
  config: () => Pick<GlobalConfig, "harnesses" | "credential_profiles"> | undefined,
): Pick<InRunContinuityDeps, "publishThreadSession" | "claudeMovePolicy" | "thread"> {
  return {
    publishThreadSession:
      publish && input?.onSessionObserved
        ? (event, movedFrom) => observeNativeSessionEvent(input, harness, event, movedFrom)
        : undefined,
    claudeMovePolicy: () => {
      const global = config();
      return {
        allowed: global?.harnesses?.claude?.allow_account_switch !== false,
        registry: global?.credential_profiles ?? [],
      };
    },
    thread: input?.threadId
      ? {
          threadId: input.threadId,
          turnId: input.threadContinuity?.turnId ?? null,
          onContinuityResolved: input.onContinuityResolved,
        }
      : null,
  };
}

/** Use the ordinary publication seam only when the lane and history allow it. */
export async function settleThreadMove(
  deps: InRunContinuityDeps,
  continued: ContinuedTry,
  move: import("./moved-session.js").PendingMove,
  native: import("./inrun-native-try.js").NativeTry,
  state: {
    accepted: boolean;
    full: boolean;
    laneSwitch: { harness: string; profileId: string | null } | null;
  },
) {
  const publish = state.full ? deps.publishThreadSession : undefined;
  await move.settle(
    state.accepted,
    publish
      ? () =>
          native.started !== null &&
          publish(
            {
              ...native.started,
              credential_profile_id: move.target.holderProfileId ?? undefined,
            },
            move.source.holderProfileId,
          )
      : undefined,
  );
  if (move.outcome === "accepted" && publish && !move.publicationFailed)
    discloseContinuedTry(deps, continued, state.laneSwitch);
  continued.sourceRetirement =
    move.outcome === "accepted" && !move.note ? "retired" : "not_confirmed";
}
