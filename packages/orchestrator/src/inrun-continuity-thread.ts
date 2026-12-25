/** What a thread turn tells each lane it runs on (INV-137) and how the turn discloses it.
 * Thread disclosure is separate from publishing a session/checkpoint. */
import { join } from "node:path";
import type { ArtifactStore } from "@claudexor/artifact-store";
import type { HarnessAdapter } from "@claudexor/core";
import type {
  GlobalConfig,
  HarnessEvent,
  HarnessRunSpec,
  RunContinuityReceipt,
} from "@claudexor/schema";
import { writeText } from "@claudexor/util";
import {
  buildContinuation,
  type ContinuityDisclosureResult,
  type ContinuityRequest,
  type ResolvedSummary,
} from "./continuity.js";
import { resolveContinuitySummary, threadContinuityRequest } from "./continuity-facts.js";
import { packetContinuationPrompt } from "./continuity-notice.js";
import { observeNativeSessionEvent } from "./credential-profiles.js";
import type { RoutedAdapter, RunInput, ThreadContinuityContext } from "./orchestrator.js";
import type { ContinuedTry } from "./inrun-continuity-carrier.js";
import type { InRunContinuityDeps, TryFacts } from "./inrun-continuity-types.js";
import { boundElsewhere } from "./native-session-root.js";
import { deliverThreadPacket, type TurnContinuity } from "./prompt-framing.js";
import { writeSessionCapsule } from "./session-capsule.js";

/** The thread turn this run answers; null while a run that creates its own has none yet. */
function boundTurnId(input: RunInput): string | null {
  return input.threadTurnBinding?.turnId ?? input.threadContinuity?.turnId ?? null;
}

/** Whether the run starts several participants at once, each on a lane of its own; any other
 * run tries one lane after another. So does a repair loop, which makes no use of `n`. */
const sideBySide = ({ council, deepScan, untilClean, attempts, n }: RunInput): boolean =>
  Boolean(council || deepScan || (!untilClean && attempts == null && (n ?? 1) > 1));

/** What a turn can say about a lane, by weight: a record that failed, its packet (more turns
 * first), a moved session, a start without the thread, its own session. */
function weight({
  kind,
  packetTurns,
  laneSwitchedFrom,
  degraded,
}: ContinuityDisclosureResult): number {
  if (degraded) return Infinity;
  if (kind === "packet") return 3 + packetTurns + (laneSwitchedFrom ? 0.5 : 0);
  if (kind === "fresh") return 1;
  return laneSwitchedFrom ? 2 : 0;
}

type Participants = Map<string, ContinuityDisclosureResult>;

function weightiest(participants: Participants): ContinuityDisclosureResult | null {
  let most: ContinuityDisclosureResult | null = null;
  for (const lane of participants.values()) {
    if (!most || weight(lane) > weight(most)) most = lane;
  }
  return most;
}

/** What each participant (attempt) of a side-by-side run was told, by that run's thread facts. */
const told = new WeakMap<ThreadContinuityContext, Participants>();

/** Record on that turn how its lane was given the conversation. Side-by-side participants
 * resolve in any order, so their turn keeps the weightiest one; each has an event of its own.
 * A failed record is outweighed by no other participant, only replaced by its own next one. */
export function stampContinuity(
  input: RunInput,
  attemptId: string,
  disclosure: ContinuityDisclosureResult,
): void {
  const turnId = boundTurnId(input);
  if (!turnId) return;
  const thread = input.threadContinuity;
  let says = disclosure;
  if (thread && sideBySide(input)) {
    const participants: Participants = told.get(thread) ?? new Map();
    told.set(thread, participants);
    const before = weightiest(participants);
    const own = participants.get(attemptId);
    if (!own || own.degraded || weight(disclosure) > weight(own))
      participants.set(attemptId, disclosure);
    says = weightiest(participants) ?? disclosure;
    if (says === before) return;
  }
  input.onContinuityResolved?.(turnId, says);
}

/** A thread turn's lane, when the lane is told what it has not seen. */
interface LaneTelling {
  input: RunInput;
  harnessId: string;
  adapter: HarnessAdapter | undefined;
  profileId: string | null;
  attemptId: string;
  /** Whether the lane's own native session is resumed. */
  resumes: boolean;
  store: ArtifactStore;
  contextDir: string;
  repoRoot: string;
  route: Pick<RoutedAdapter, "implementationTransport"> | undefined;
  emit: InRunContinuityDeps["emit"];
  /** The workspace as the attempt's start read it; unset, it is read here. */
  anchor?: TurnContinuity["anchor"];
  /** The packet file of a try over recorded work, which discloses itself once it starts. */
  path?: string;
  /** Prose for the older turns the packet collapses; null keeps their one-line entries. */
  summary: (req: ContinuityRequest) => Promise<ResolvedSummary | null>;
}

/**
 * Tell a thread turn's lane the turns it has not seen (INV-137): the delta since its
 * checkpoint, with prior outputs and the git anchor, as a packet in the attempt's own file.
 * Emits `session.continuity`, stamps the turn and returns the record for the prompt, empty
 * when the lane lacks nothing. Null outside a thread. Never throws: a packet that fails is
 * disclosed, and the turn runs without it.
 */
export async function tellLane(lane: LaneTelling): Promise<TurnContinuity | null> {
  const { input, harnessId, attemptId, store, contextDir, repoRoot, route, path } = lane;
  const { threadId, threadContinuity } = input;
  if (!threadId || !threadContinuity) return null;
  const disclose = (disclosure: ContinuityDisclosureResult, reason?: string) => {
    if (path) return;
    lane.emit("session.continuity", {
      thread_id: threadId,
      harness_id: harnessId,
      attempt_id: attemptId,
      kind: disclosure.kind,
      packet_turns: disclosure.packetTurns,
      summarized: disclosure.summarized,
      lane_switched_from: disclosure.laneSwitchedFrom,
      ...(disclosure.degraded ? { degraded: true, reason } : {}),
    });
    stampContinuity(input, attemptId, disclosure);
  };
  let { anchor } = lane;
  /** The lane this turn switched from, once the packet's facts show one. */
  let switchedFrom: ContinuityDisclosureResult["laneSwitchedFrom"] = null;
  try {
    const req = await threadContinuityRequest(
      threadContinuity,
      { harness: harnessId, profileId: lane.profileId },
      lane.resumes,
      store,
      repoRoot,
      boundElsewhere(lane.adapter, input.resumeSessions?.[harnessId], repoRoot),
      anchor,
    );
    anchor = req.anchor;
    req.cachedSummary = await lane.summary(req);
    const inline = route?.implementationTransport === "git_patch_envelope";
    const result = buildContinuation(req, inline);
    switchedFrom = result.disclosure.laneSwitchedFrom;
    const record = await deliverThreadPacket(store, contextDir, attemptId, result, route, path);
    // Disclose on every lane and stamp the turn (INV-137: never silent), once the packet
    // is in place: one that could not be written is told as degraded below, never here.
    disclose(result.disclosure);
    return { ...record, told: result.disclosure, whole: !lane.resumes, anchor };
  } catch (err) {
    // Continuity is best-effort — a packet-build failure must never fail the run — but it
    // is NEVER silent (INV-137): the turn is stamped fresh and degraded, because it honestly
    // ran WITHOUT the packet, and every surface says so. Only the event carries the reason.
    const told: ContinuityDisclosureResult = {
      kind: "fresh",
      packetTurns: 0,
      summarized: false,
      laneSwitchedFrom: switchedFrom,
      degraded: true,
    };
    const reason = err instanceof Error ? err.message : String(err);
    disclose(told, reason);
    return { pointerLine: null, told, anchor, degraded: true, reason };
  }
}

/**
 * The turn goes on with another account before any work on this one (INV-137). The lane left
 * behind has not seen the turn. The next one starts a new session, so it is told the whole
 * thread in place of what the first lane was told, which may be a part of it or nothing.
 * `framing` then holds that account's record, which may have failed as well.
 */
export async function takeTurnOver(
  deps: InRunContinuityDeps,
  left: Pick<TryFacts, "runSpec">,
  next: HarnessRunSpec,
): Promise<HarnessRunSpec> {
  deps.leaveThreadLane?.(left.runSpec);
  const { framing, seed, tellThread } = deps;
  // A seeded prompt is built from its predecessor's evidence, and a run in a thread has none.
  const record =
    framing?.record && !seed
      ? await tellThread?.(next.credential_profile?.profile_id ?? null, framing.record)
      : null;
  if (!framing || !record) return next;
  framing.record = record;
  return { ...next, prompt: framing.promptWith(record) };
}

/** What a turn disclosed of the thread's earlier turns with a prompt. */
export type ToldThread = NonNullable<TurnContinuity["told"]>;

/**
 * The prompt of a try that starts a new session over recorded work: the active prompt, the notice
 * and the evidence index. That session knows only what its prompt says of the thread (INV-137).
 * So a prompt without every earlier turn, because the session left behind held the rest or because
 * its record had failed, is given the whole thread first. If that fails too, the prompt stands and
 * the turn says so. The files are the attempt's own, so parallel attempts never share one.
 */
export async function rebriefedPrompt(
  { framing, tellThread, attemptDir }: InRunContinuityDeps,
  tryIndex: number,
  profileId: string | null,
  brief: Omit<Parameters<typeof packetContinuationPrompt>[0], "evidencePath">,
): Promise<{ prompt: string; told: ToldThread | null }> {
  const dir = join(attemptDir, "continuation");
  const evidencePath = join(dir, `evidence-index-try${tryIndex}.md`);
  writeText(evidencePath, brief.evidenceMarkdown);
  if (framing?.record && !framing.record.whole) {
    const said = framing.record;
    const record = await tellThread?.(profileId, said, join(dir, `thread-try${tryIndex}.md`));
    if (record?.degraded) framing.record = { ...said, degraded: true, reason: record.reason };
    else if (record) framing.record = record;
  }
  const record = framing?.record ?? null;
  const originalPrompt = framing && record ? framing.promptWith(record) : brief.originalPrompt;
  const prompt = packetContinuationPrompt({ ...brief, originalPrompt, evidencePath });
  return { prompt, told: record?.told ?? null };
}

/** The last turn that the session a lane resumed had seen; null when none is known. `resumed` is
 * the account that session was recorded on; undefined when the lane opened a new one. */
function lastSeen(
  input: RunInput,
  harness: string,
  resumed: string | null | undefined,
): string | null {
  const own = input.threadContinuity?.laneCheckpoints.find(
    (c) => c.harness === harness && (c.profileId ?? null) === resumed,
  );
  return own?.turnId ?? null;
}

/** The lane has not seen this turn (INV-137): it goes back to the last one it has, if any. */
function leaveLane(
  input: RunInput,
  harness: string,
  profileId: string | null,
  seenTurnId: string | null,
): void {
  try {
    input.onLaneLeft?.(harness, profileId, seenTurnId);
  } catch {
    /* like recording a session, this must never fail the run */
  }
}

/**
 * A native session has started without this turn's record (INV-137), so its lane has not seen
 * the turn. The thread's own session keeps its place, and the next turn is told everything
 * since; a session that the turn opened is not gone on from. Only a move of the thread's own to
 * another account is recorded, or the thread would look for it where it no longer is. One write
 * names the session and its place, so the lane it moves to never stands at this turn. False
 * when that could not be recorded.
 */
export function observeUntoldSession(
  input: RunInput,
  harness: string,
  event: HarnessEvent,
  movedFrom?: string | null,
  originCwd?: string,
): boolean {
  if (event.type !== "started") return false;
  const own = input.resumeSessions?.[harness];
  const resumed = own?.sessionId === event.payload?.["native_session_id"] ? own : undefined;
  const seen = lastSeen(input, harness, resumed?.profileId);
  const moved = resumed !== undefined && movedFrom !== undefined;
  if (moved && observeNativeSessionEvent(input, harness, event, movedFrom, originCwd, seen))
    return true;
  // Takes back what an earlier attempt of this turn recorded on the same lane.
  leaveLane(input, harness, event.credential_profile_id ?? null, seen);
  return !moved;
}

/** How a session of this attempt reaches the thread: as one that holds the whole conversation,
 * as one without this turn's record, or not at all: one born from a packet of the work so far.
 * A record that failed only for such a packet takes nothing back from the lane's own session. */
function threadPublisher(deps: InRunContinuityDeps, full: boolean) {
  if (full) return deps.publishThreadSession;
  return deps.framing?.record?.told?.degraded ? deps.publishUntoldSession : undefined;
}

/** A try's session has started on the lane: tell the thread, by what the session holds. */
export function recordThreadSession(
  deps: InRunContinuityDeps,
  event: HarnessEvent,
  { originCwd }: { originCwd?: string },
  continued: ContinuedTry | null,
  memory: RunContinuityReceipt["memory"],
): void {
  const full = memory === "full";
  const movedFrom =
    !full && continued?.carrier === "native_moved" ? continued.fromProfileId : undefined;
  threadPublisher(deps, full)?.(event, movedFrom, originCwd);
}

export function discloseContinuedTry(
  deps: InRunContinuityDeps,
  continued: ContinuedTry,
  laneSwitch: { harness: string; profileId: string | null } | null,
): void {
  const thread = deps.thread;
  const { carrier, told } = continued;
  if (!thread || (carrier !== "packet" && carrier !== "native_moved")) return;
  const kind = carrier === "packet" ? "packet" : "native_resume";
  const packetTurns = told?.packetTurns ?? 0;
  const summarized = continued.summarized || told?.summarized === true;
  // A try that stays on its lane keeps the switch that the record in its prompt named.
  const laneSwitchedFrom = laneSwitch ?? told?.laneSwitchedFrom ?? null;
  // The packet resends the active prompt, and a moved session began with it: where the last
  // record failed, this try is without it too, so the turn keeps saying so.
  const { degraded, reason } = deps.framing?.record ?? {};
  deps.emit("session.continuity", {
    thread_id: thread.threadId,
    harness_id: deps.adapter.id,
    attempt_id: deps.attemptId,
    kind,
    packet_turns: packetTurns,
    summarized,
    ...(laneSwitchedFrom ? { lane_switched_from: laneSwitchedFrom } : {}),
    ...(carrier === "native_moved" ? { moved: true } : {}),
    ...(degraded ? { degraded, reason } : {}),
  });
  if (thread.turnId)
    thread.onContinuityResolved?.(thread.turnId, {
      kind,
      packetTurns,
      summarized,
      laneSwitchedFrom,
      ...(degraded ? { degraded } : {}),
    });
}

export function continuityThreadServices(
  input: RunInput | undefined,
  adapter: HarnessAdapter,
  publish: boolean,
  config: () => Pick<GlobalConfig, "harnesses" | "credential_profiles"> | undefined,
  attempt: Pick<LaneTelling, "attemptId" | "store" | "contextDir" | "repoRoot" | "route" | "emit">,
): Pick<
  InRunContinuityDeps,
  | "publishThreadSession"
  | "publishUntoldSession"
  | "claudeMovePolicy"
  | "thread"
  | "withholdNativeSession"
  | "tellThread"
  | "leaveThreadLane"
> {
  const harness = adapter.id;
  const bindings = input?.resumeSessions;
  return {
    tellThread: input
      ? (profileId, said, path) =>
          tellLane({
            ...attempt,
            input,
            harnessId: harness,
            adapter,
            profileId,
            resumes: false,
            path,
            // Once the attempt has worked, the tree holds that work, so it is not read again:
            // the evidence index describes it.
            anchor: said.anchor ?? (path ? null : undefined),
            // Without an adapter only a saved summary is read: a hop asks no model of its own.
            summary: (req) =>
              resolveContinuitySummary({
                req,
                threadId: input.threadId,
                projectRoot: input.repoRoot,
                cwd: attempt.repoRoot,
                adapter: undefined,
                credentialProfile: null,
                authPreference: "auto",
                laneEnv: {},
                envInheritance: "mirror_native",
              }),
          })
      : undefined,
    leaveThreadLane:
      publish && input?.onLaneLeft
        ? ({ credential_profile, resume_session_id }) => {
            const profileId = credential_profile?.profile_id ?? null;
            const seen = lastSeen(input, harness, resume_session_id ? profileId : undefined);
            leaveLane(input, harness, profileId, seen);
          }
        : undefined,
    withholdNativeSession: (sid) => {
      if (bindings?.[harness]?.sessionId === sid) delete bindings[harness];
    },
    publishThreadSession:
      publish && input?.onSessionObserved
        ? (event, movedFrom, originCwd) =>
            observeNativeSessionEvent(input, harness, event, movedFrom, originCwd)
        : undefined,
    publishUntoldSession:
      publish && input?.onSessionObserved && input.onLaneLeft
        ? (event, movedFrom, originCwd) =>
            observeUntoldSession(input, harness, event, movedFrom, originCwd)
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
          onContinuityResolved: (_turnId, disclosure) =>
            stampContinuity(input, attempt.attemptId, disclosure),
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
  const publish = threadPublisher(deps, state.full);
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
