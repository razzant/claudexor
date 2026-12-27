/** What a thread turn tells each lane it runs on (INV-137) and how the turn discloses it.
 * Thread disclosure is separate from publishing a session/checkpoint. */
import { join } from "node:path";
import type { ArtifactStore } from "@claudexor/artifact-store";
import { countsAsAgentProgress, type HarnessAdapter } from "@claudexor/core";
import type {
  GlobalConfig,
  HarnessEvent,
  HarnessRunSpec,
  RunContinuityReceipt,
} from "@claudexor/schema";
import { writeText } from "@claudexor/util";
import type { AttemptTelemetry } from "./attemptTelemetry.js";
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
import { replayed } from "./inrun-continuity-answers.js";
import type { ContinuedTry } from "./inrun-continuity-carrier.js";
import type { InRunContinuityDeps, StartedSession } from "./inrun-continuity-types.js";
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
      lane.resumes ? input.resumeSessions?.[harnessId]?.sessionId : null,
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
 * The turn goes on with another account before any work on this one (INV-137). The next one starts
 * a new session, so it is told the whole thread in place of what the first lane was told, which may
 * be a part of it or nothing. `framing` then holds that account's record, which may have failed as
 * well. A question asked before that work goes along, inside a thread or not.
 */
export async function takeTurnOver(
  deps: InRunContinuityDeps,
  next: HarnessRunSpec,
): Promise<HarnessRunSpec> {
  const { framing, seed, tellThread } = deps;
  // A seeded prompt is built from its predecessor's evidence, and a run in a thread has none.
  const record =
    framing?.record && !seed
      ? await tellThread?.(next.credential_profile?.profile_id ?? null, framing.record)
      : null;
  if (!framing || !record) return replayed(deps, next);
  framing.record = record;
  return replayed(deps, { ...next, prompt: framing.promptWith(record) });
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

/** An attempt's lane of the thread, as its native sessions are recorded there. */
export interface ThreadLane {
  input: RunInput;
  harness: string;
  telemetry: Pick<AttemptTelemetry, "keepSession" | "moveLaneOn">;
  /** Another attempt at this turn goes on in the lane's own session at the same time. This one's is
   * recorded only when it gives the final answer: after a Stop the thread goes on in its own. */
  beside?: boolean;
}

/** Record a started session on the thread. When another account has taken over the thread's own
 * session, the run's facts follow it there: a later attempt resumes it on that account and is told
 * what this session has not seen, whatever that account's earlier one had. */
function recordStart(lane: ThreadLane, event: HarnessEvent, originCwd?: string): boolean {
  const { input, harness, beside } = lane;
  if (beside) return true;
  if (!observeNativeSessionEvent(input, harness, event, originCwd)) return false;
  const { resumeSessions: sessions, threadContinuity: thread } = input;
  const own = sessions?.[harness];
  const holder = event.credential_profile_id ?? null;
  if (!own || own.sessionId !== event.payload?.["native_session_id"] || own.profileId === holder)
    return true;
  sessions[harness] = { ...own, profileId: holder };
  if (!thread) return true;
  type Mark = (typeof thread.laneCheckpoints)[number];
  const marks = (account: string | null) => (mark: Mark) =>
    mark.harness === harness && (mark.profileId ?? null) === account;
  // The mark moves with its session and keeps its place in the order of the answers.
  thread.laneCheckpoints = thread.laneCheckpoints
    .filter((mark) => !marks(holder)(mark))
    .map((mark) => (marks(own.profileId)(mark) ? { ...mark, profileId: holder } : mark));
  return true;
}

/** Whether the session has begun to answer or work: a refused request leaves none of this. */
const answersOrWorks = (event: HarnessEvent): boolean =>
  countsAsAgentProgress(event) &&
  event.payload?.["api_error_message"] !== true &&
  event.payload?.["auth_switched"] !== true;

/**
 * A native session has started on a thread lane: record it (INV-137). The thread's own is recorded
 * at once, and so is one that `moved`, for it has worked. A new one is recorded when it begins to
 * answer or work, or else with its final answer. Refused before that, it holds nothing the next one
 * would not be told, and its CLI may not have kept it: resumed from the thread, it would fail the
 * next message.
 *
 * Being recorded says nothing yet about this turn: the store leaves the lane at the last turn the
 * session had seen. Only the winner's published answer advances it, after child drain and
 * terminal commit. A stopped or failed turn is told again. False if recording failed.
 */
export function observeThreadSession(
  lane: ThreadLane,
  event: HarnessEvent,
  { originCwd, moved }: StartedSession,
): boolean {
  const { input, harness, telemetry, beside } = lane;
  const sid = event.type === "started" && event.payload?.["native_session_id"];
  if (!sid) return false;
  let recorded = false;
  const record = () => (recorded = recordStart(lane, event, originCwd));
  if (moved || sid === input.resumeSessions?.[harness]?.sessionId) {
    if (!record()) return false;
  } else {
    telemetry.keepSession = (later) => {
      if (!answersOrWorks(later)) return;
      delete telemetry.keepSession;
      record();
    };
  }
  telemetry.moveLaneOn = () => {
    if ((beside || !recorded) && !observeNativeSessionEvent(input, harness, event, originCwd))
      return;
    const { onSessionAnswered: onSessionObserved } = input;
    observeNativeSessionEvent({ onSessionObserved }, harness, event, originCwd);
  };
  return true;
}

/**
 * A native session has started without this turn's record (INV-137), so its lane does not move on:
 * the next turn is told everything since. The thread goes on from its own session, wherever that
 * is now; one that the turn opened is not recorded. False when the thread's own could not be.
 */
export function observeUntoldSession(
  lane: ThreadLane,
  event: HarnessEvent,
  { originCwd }: StartedSession,
): boolean {
  if (event.type !== "started") return false;
  const own = lane.input.resumeSessions?.[lane.harness]?.sessionId;
  return own !== event.payload?.["native_session_id"] || recordStart(lane, event, originCwd);
}

type ThreadPublication = Pick<
  InRunContinuityDeps,
  "framing" | "thread" | "publishThreadSession" | "publishUntoldSession"
>;

/** How a session of this attempt reaches the thread: as one that holds the whole conversation,
 * as one without this turn's record, or not at all: one born from a packet of the work so far.
 * A record that failed only for such a packet takes nothing back from the lane's own session. */
function threadPublisher(deps: ThreadPublication, full: boolean) {
  if (full) return deps.publishThreadSession;
  return deps.framing?.record?.told?.degraded ? deps.publishUntoldSession : undefined;
}

/** A try's session has started on the lane: tell the thread, by what the session holds. */
export function recordThreadSession(
  deps: InRunContinuityDeps,
  event: HarnessEvent,
  session: StartedSession,
  memory: RunContinuityReceipt["memory"],
): void {
  threadPublisher(deps, memory === "full")?.(event, session);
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

/** Forget this exact resume for later attempts and let the store retire the same binding.
 * A different profile, a fresh session or a concurrent replacement is not evidence against it. */
export function rejectThreadSession(input: RunInput, harness: string, spec: HarnessRunSpec): void {
  const sid = spec.resume_session_id;
  const profile = spec.credential_profile?.profile_id ?? null;
  const sessions = input.resumeSessions;
  const own = sessions?.[harness];
  if (!sid || !sessions || own?.sessionId !== sid || own.profileId !== profile) return;
  delete sessions[harness];
  try {
    input.onSessionRejected?.(harness, profile, sid);
  } catch {
    // The observer cannot replace the vendor's failure or cause another dispatch.
  }
}

export function continuityThreadServices(
  input: RunInput | undefined,
  adapter: HarnessAdapter,
  publish: boolean,
  config: () => Pick<GlobalConfig, "harnesses" | "credential_profiles"> | undefined,
  attempt: Pick<ThreadLane, "telemetry" | "beside"> &
    Pick<LaneTelling, "attemptId" | "store" | "contextDir" | "repoRoot" | "route" | "emit">,
): Pick<
  InRunContinuityDeps,
  | "publishThreadSession"
  | "publishUntoldSession"
  | "claudeMovePolicy"
  | "thread"
  | "withholdNativeSession"
  | "tellThread"
> {
  const harness = adapter.id;
  const bindings = input?.resumeSessions;
  const records = publish && input?.onSessionObserved;
  const lane = input && records ? { ...attempt, input, harness } : undefined;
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
    withholdNativeSession: (sid) => {
      if (bindings?.[harness]?.sessionId === sid) delete bindings[harness];
    },
    publishThreadSession: lane && ((event, started) => observeThreadSession(lane, event, started)),
    publishUntoldSession: lane && ((event, started) => observeUntoldSession(lane, event, started)),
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
          rejectResume: (spec) => rejectThreadSession(input, harness, spec),
          canRecoverMove: (sid, full) =>
            !attempt.beside && (full || bindings?.[harness]?.sessionId === sid),
          get turnId() {
            return boundTurnId(input);
          },
          onContinuityResolved: (_turnId, disclosure) =>
            stampContinuity(input, attempt.attemptId, disclosure),
        }
      : null,
  };
}

/** Recovery needs the turn even when its packet failed. It records only the new holder,
 * never the answer. A side-by-side candidate or a packet-born session has no such claim. */
export function moveThreadCheckpoint(deps: ThreadPublication, full: boolean, sid: string) {
  const thread = deps.thread;
  return thread?.turnId && threadPublisher(deps, full) && thread.canRecoverMove?.(sid, full)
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
            { ...native.started, credential_profile_id: move.target.holderProfileId ?? undefined },
            { moved: true },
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
