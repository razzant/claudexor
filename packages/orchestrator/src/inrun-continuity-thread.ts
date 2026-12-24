/** Thread disclosure is separate from publishing a session/checkpoint. */
import type { GlobalConfig } from "@claudexor/schema";
import type { ContinuityDisclosureResult } from "./continuity.js";
import { observeNativeSessionEvent } from "./credential-profiles.js";
import type { RunInput, ThreadContinuityContext } from "./orchestrator.js";
import type { ContinuedTry } from "./inrun-continuity-carrier.js";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";
import { writeSessionCapsule } from "./session-capsule.js";

/** The thread turn this run answers; null while a run that creates its own has none yet. */
function boundTurnId(input: RunInput): string | null {
  return input.threadTurnBinding?.turnId ?? input.threadContinuity?.turnId ?? null;
}

/** Whether the run starts several participants at once, each on a lane of its own; any other
 * run tries one lane after another. So does a repair loop, which makes no use of `n`. */
const sideBySide = ({ council, deepScan, untilClean, attempts, n }: RunInput): boolean =>
  Boolean(council || deepScan || (!untilClean && attempts == null && (n ?? 1) > 1));

/** What a turn can say about a lane, by weight: its packet (more turns first), a moved
 * session, a start without the thread, its own session. */
function weight({ kind, packetTurns, laneSwitchedFrom }: ContinuityDisclosureResult): number {
  if (kind === "packet") return 3 + packetTurns + (laneSwitchedFrom ? 0.5 : 0);
  if (kind === "fresh") return 1;
  return laneSwitchedFrom ? 2 : 0;
}

/** What the turn of a side-by-side run says so far, by the thread facts that run was given. */
const stamped = new WeakMap<ThreadContinuityContext, ContinuityDisclosureResult>();

/** Record on that turn how its lane was given the conversation. Side-by-side participants
 * resolve in any order, so their turn keeps the weightiest one; each has an event of its own. */
export function stampContinuity(input: RunInput, disclosure: ContinuityDisclosureResult): void {
  const turnId = boundTurnId(input);
  if (!turnId) return;
  const thread = input.threadContinuity;
  if (thread && sideBySide(input)) {
    const before = stamped.get(thread);
    if (before && weight(before) >= weight(disclosure)) return;
    stamped.set(thread, disclosure);
  }
  input.onContinuityResolved?.(turnId, disclosure);
}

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
    attempt_id: deps.attemptId,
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
  input: RunInput | undefined,
  harness: string,
  publish: boolean,
  config: () => Pick<GlobalConfig, "harnesses" | "credential_profiles"> | undefined,
): Pick<
  InRunContinuityDeps,
  "publishThreadSession" | "claudeMovePolicy" | "thread" | "withholdNativeSession"
> {
  const bindings = input?.resumeSessions;
  return {
    withholdNativeSession: (sid) => {
      if (bindings?.[harness]?.sessionId === sid) delete bindings[harness];
    },
    publishThreadSession:
      publish && input?.onSessionObserved
        ? (event, movedFrom, originCwd) =>
            observeNativeSessionEvent(input, harness, event, movedFrom, originCwd)
        : undefined,
    claudeMovePolicy: () => {
      const global = config();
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
            return boundTurnId(input);
          },
          onContinuityResolved: (_turnId, disclosure) => stampContinuity(input, disclosure),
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
