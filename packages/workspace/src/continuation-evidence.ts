/** Shared evidence facts for admission and the successor's carrier planner. */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as yamlParse } from "yaml";
import { RunResumable, RunTelemetry, SessionCapsule, type RunEvent } from "@claudexor/schema";
import { RETAINED_OUTPUT_PATH, readRunEvents, retainedOutput } from "@claudexor/event-log";
import { CONTINUITY_IDENTITY_MISMATCH_CODE } from "@claudexor/core";
import { readTextSafe } from "@claudexor/util";
import {
  carryingAttempt,
  recordedCredential,
  recordedSessionMemory,
  resumedFrom,
  runExecutionFacts,
  uncoveredAttempts,
  type RunExecutionFacts,
} from "./continuation-facts.js";
import { readContinuationSources } from "./continuation-sources.js";

export { runFilesExpired } from "./run-expiry.js";

/** A capsule with the real folder its session was created in, known only for a harness whose
 * resumed session keeps running there. The folder is stored beside the capsule: older engines
 * parse the capsule strictly, their crash recovery included. */
export type LocatedCapsule = SessionCapsule & { originCwd?: string };
export const SESSION_ORIGIN_FILE = "session-origin.json";

export function readSessionCapsule(attemptDir: string): LocatedCapsule | null {
  try {
    const text = readTextSafe(join(attemptDir, "session-capsule.json"));
    if (text === null) return null;
    const capsule = SessionCapsule.parse(JSON.parse(text));
    const originCwd = sessionOrigin(attemptDir, capsule);
    return originCwd === undefined ? capsule : { ...capsule, originCwd };
  } catch {
    return null;
  }
}

/** The folder recorded for exactly this session; a missing, torn or foreign record is unknown. */
function sessionOrigin(attemptDir: string, capsule: SessionCapsule): string | undefined {
  try {
    const origin = JSON.parse(readTextSafe(join(attemptDir, SESSION_ORIGIN_FILE)) ?? "null");
    return origin?.harness === capsule.harness &&
      origin.nativeSessionId === capsule.nativeSessionId &&
      typeof origin.originCwd === "string"
      ? origin.originCwd
      : undefined;
  } catch {
    return undefined;
  }
}

function yaml(path: string): unknown {
  const text = readTextSafe(path);
  if (text === null) return null;
  try {
    return yamlParse(text);
  } catch {
    return null;
  }
}

interface HeldSession {
  attemptId: string;
  capsule: LocatedCapsule;
}

function sessionCapsules(runDir: string): HeldSession[] {
  const attemptsDir = join(runDir, "attempts");
  return existsSync(attemptsDir)
    ? readdirSync(attemptsDir).flatMap((attemptId) => {
        const capsule = readSessionCapsule(join(attemptsDir, attemptId));
        return capsule ? [{ attemptId, capsule }] : [];
      })
    : [];
}

/**
 * The session that carries a run's work and the attempt that speaks for it,
 * by one rule for every reader. The run's declared terminal source decides,
 * serial or concurrent: its `resumable` block's session (none when the block
 * names none), else the completed run's final attempt. Only a run without
 * either (a host restart, an old run) falls back to its recorded execution
 * facts: the carrying attempt; without any start, the seeded native first try
 * or the run's only capsule. Never mtime or directory order. `facts` is
 * asked only when the terminal records leave the choice to the recorded facts.
 */
function selectCarrier(
  resumable: RunResumable | undefined,
  telemetry: RunTelemetry | undefined,
  sessions: readonly HeldSession[],
  facts: () => RunExecutionFacts,
): { held: HeldSession | null; source: string | null } {
  const ofAttempt = (id: string | null | undefined) =>
    sessions.find((entry) => entry.attemptId === id) ?? null;
  if (resumable) {
    const id = resumable.session?.nativeSessionId;
    const named = sessions.filter((entry) => entry.capsule.nativeSessionId === id);
    const started = (entry: HeldSession) =>
      facts().accepted.some(
        (start) => start.attemptId === entry.attemptId && start.nativeSessionId === id,
      );
    const held = (named.length > 1 ? named.find(started) : undefined) ?? named[0] ?? null;
    return { held, source: held?.attemptId ?? null };
  }
  const final = telemetry?.final_attempt_id;
  if (final) return { held: ofAttempt(final), source: final };
  const carrier = carryingAttempt(facts());
  if (carrier) return { held: ofAttempt(carrier), source: carrier };
  const seeded = facts().receipts.find(
    ({ receipt }) => receipt.tryIndex === 0 && receipt.carrier.startsWith("native"),
  );
  const held = ofAttempt(seeded?.attemptId) ?? (sessions.length === 1 ? sessions[0]! : null);
  return { held, source: held?.attemptId ?? null };
}

function terminalRecords(runDir: string) {
  const finalDir = join(runDir, "final");
  return {
    resumable: RunResumable.safeParse(yaml(join(finalDir, "resumable.yaml"))).data,
    telemetry: RunTelemetry.safeParse(yaml(join(finalDir, "telemetry.yaml"))).data,
  };
}

/**
 * Recorded assistant output that what a run carries forward does not
 * represent, each block once under its attempt and native try (its process
 * session). The represented try is the last accepted try of
 * `representedAttempt`, whose answer or report is carried: only its last typed
 * final (AnswerAssembly's answer) is left out, as one block with its own keyed
 * and exact adjacent streamed forms; its other narration and earlier
 * native-turn finals stay (with no typed final its joined narration is the
 * carried answer, so the whole try is left out). Identity decides, never text:
 * equal or contained words elsewhere stay, and without a represented try
 * nothing is left out. Read from events the caller already holds.
 *
 * `_carried`, the carried text earlier callers pass, is accepted so they still
 * compile and is ignored: that prose identifies no recorded event (#568).
 */
export function unrepresentedOutput(
  events: readonly RunEvent[],
  facts: RunExecutionFacts,
  representedAttempt: string | null,
  _carried?: string,
): string | null {
  const session = facts.accepted
    .filter((start) => start.attemptId === representedAttempt)
    .at(-1)?.sessionId;
  const represented =
    representedAttempt !== null && session ? { attempt: representedAttempt, session } : undefined;
  const harness = events.filter((event) => event.type === "harness.event");
  // Remove only the projection's final LF, keeping the last message verbatim.
  const output = retainedOutput(harness, 0, false, represented ? { represented } : {});
  return output?.replace(/\n$/, "") ?? null;
}

/**
 * Whether a run is its own continuation source: it declared a terminal block,
 * holds a carrying session or recorded its own work. The successor's planner
 * and the status projection stop their walk up a chain at the first such run;
 * only a run with none of these defers to its ancestors.
 */
export function ownsContinuationSource(evidence: {
  resumable: RunResumable | undefined;
  held: HeldSession | null;
  hasEvidence: boolean;
}): boolean {
  return evidence.resumable !== undefined || evidence.held !== null || evidence.hasEvidence;
}

function readNonblank(path: string): string {
  const text = readTextSafe(path);
  return text?.trim() ? text : "";
}

/**
 * A run's recorded assistant output, by one rule for every reader that carries
 * it forward (a `continueFrom` successor, a thread's next lane): its
 * `final/retained-output.md` exactly as stored, else the same projection of its
 * event log, for a run whose terminal never wrote that file (an engine restart
 * interrupted it, or the write failed). `source` is the file the text is read
 * or rendered from; null when neither holds any output.
 */
export function recordedOutput(
  runDir: string,
  log: () => { events: RunEvent[]; malformed: number } = () =>
    readRunEvents(join(runDir, "events.jsonl")),
): { text: string; source: string } | null {
  const stored = join(runDir, RETAINED_OUTPUT_PATH);
  const text = readNonblank(stored);
  if (text) return { text, source: stored };
  const { events, malformed } = log();
  const rendered = retainedOutput(events, malformed);
  return rendered ? { text: rendered, source: join(runDir, "events.jsonl") } : null;
}

/** A run's own work outside its events: the source attempt's patch, its final answer and retained output. */
function sourceFiles(runDir: string, attemptId: string) {
  const finalDir = join(runDir, "final");
  return {
    patch:
      readTextSafe(join(runDir, "attempts", attemptId, "patch.diff")) ??
      readTextSafe(join(finalDir, "patch.diff")) ??
      "",
    answer: readNonblank(join(finalDir, "answer.md")),
    retained: readNonblank(join(runDir, RETAINED_OUTPUT_PATH)),
  };
}

/** The run recorded work of its own: a patch, a final or retained output, or work in
 * its events, which are asked only when no file shows it. */
function hasOwnWork(
  files: ReturnType<typeof sourceFiles>,
  facts: () => RunExecutionFacts,
): boolean {
  return !!files.patch.trim() || !!files.answer || !!files.retained || facts().recordedWork;
}

/**
 * The source a status projection names, by the planner's own rule: the
 * carrying session and whether the run is its own source. A declared terminal
 * block or a carrying session decides without the run's events; only otherwise
 * are they asked for, from `facts` when the caller holds them (run detail's
 * bounded fold), else by reading the log once.
 */
export function continuationSource(
  runDir: string,
  facts?: () => RunExecutionFacts,
): { held: HeldSession | null; owns: boolean } {
  let recorded: RunExecutionFacts | undefined;
  const lazy = () =>
    (recorded ??= facts
      ? facts()
      : runExecutionFacts(readRunEvents(join(runDir, "events.jsonl")).events));
  const { resumable, telemetry } = terminalRecords(runDir);
  const { held, source } = selectCarrier(resumable, telemetry, sessionCapsules(runDir), lazy);
  const owns = ownsContinuationSource({
    resumable,
    held,
    get hasEvidence() {
      return hasOwnWork(sourceFiles(runDir, source ?? carryingAttempt(lazy()) ?? "a01"), lazy);
    },
  });
  return { held, owns };
}

/** The legacy attempt aggregate kept the first label across tries. Read only
 * the last accepted process's settled receipt or its own unambiguous stream. */
function legacyContinuationModel(
  events: readonly RunEvent[],
  facts: RunExecutionFacts,
  attemptId: string,
): string | null {
  const starts = facts.accepted.filter((start) => start.attemptId === attemptId);
  const last = starts.at(-1);
  if (!last?.sessionId) return null;
  const receipt = facts.receiptOf(last);
  let observed: string | null = null;
  let streamEnded = false;
  for (const [index, { type, payload }] of events.entries()) {
    if (type === "run.completed" || type === "run.failed" || type === "run.blocked") break;
    if (index < last.index || payload["attempt_id"] !== attemptId) continue;
    if (type === "harness.completed") {
      if (payload["status"] === "cancelled") return null;
      if (receipt && receipt.index < index) return receipt.receipt.observedModel;
      return observed;
    }
    if (
      type === "route.profile.rotated" ||
      type === "route.transient.retry_scheduled" ||
      type === "harness.started"
    )
      return null;
    if (type !== "harness.event") continue;
    const { type: kind, session_id: session, observed_model: model, after_stop: stopped } = payload;
    if (index > last.index && kind === "started") return null;
    if (session !== last.sessionId) continue;
    const nested = payload["payload"] as Record<string, unknown> | null | undefined;
    if (kind === "error" && nested?.["code"] === CONTINUITY_IDENTITY_MISMATCH_CODE) return null;
    if (stopped === true || streamEnded) continue;
    if (typeof model === "string" && model.trim()) {
      if (observed !== null && observed !== model) return null;
      observed = model;
    }
    if (kind === "completed") streamEnded = true;
  }
  return null;
}

export function readContinuationEvidence(runDir: string) {
  const events = readRunEvents(join(runDir, "events.jsonl"));
  const facts = runExecutionFacts(events.events);
  const { resumable, telemetry } = terminalRecords(runDir);
  const { held, source } = selectCarrier(
    resumable,
    telemetry,
    sessionCapsules(runDir),
    () => facts,
  );
  const attemptId = source ?? carryingAttempt(facts) ?? "a01";
  // Only the selected attempt's last accepted process speaks for the held conversation.
  const agyStart =
    held?.capsule.harness === "agy"
      ? facts.accepted.findLast((start) => start.attemptId === attemptId)
      : undefined;
  const files = sourceFiles(runDir, attemptId);
  const { patch, answer, retained } = files;
  const hasEvidence = hasOwnWork(files, () => facts);
  const sessionMemory = held
    ? recordedSessionMemory(
        facts,
        { attemptId: held.attemptId, nativeSessionId: held.capsule.nativeSessionId },
        readContinuationSources(runDir).length > 0,
      )
    : null;
  const attempt = telemetry?.attempts.find((entry) => entry.attempt_id === attemptId);
  // The final answer speaks for the run; the recorded output it does not
  // represent (other attempts, the winner's earlier native tries and its
  // winning try's other narration and earlier native-turn finals) stays beside
  // it as evidence, once under its attempt and try.
  const winner = telemetry?.final_attempt_id ?? null;
  const unrepresented = answer ? unrepresentedOutput(events.events, facts, winner) : null;
  const gap = answer.endsWith("\n") ? "\n" : "\n\n";
  const output = answer
    ? unrepresented
      ? `Final answer (final/answer.md${winner ? `, attempt ${winner}` : ""}):\n\n${answer}${gap}${unrepresented}`
      : answer
    : retained || recordedOutput(runDir, () => events)?.text || "";
  return {
    resumable,
    held,
    ownInputUnread:
      agyStart?.ownInputUnread === true &&
      agyStart.nativeSessionId === held?.capsule.nativeSessionId,
    sessionMemory,
    // Null profile ids alone do not name the account that started the session.
    credential: held
      ? recordedCredential(facts, { attemptId: held.attemptId, ...held.capsule })
      : null,
    // A session this run resumed but never started: the exact run and attempt it came from.
    resumedFrom: held
      ? resumedFrom(events, facts, { attemptId: held.attemptId, ...held.capsule })
      : null,
    attemptId,
    // Every attempt with recorded events, each its own attributed evidence.
    attempts: facts.attempts.length > 0 ? facts.attempts : [attemptId],
    // The attempts whose work the held session never received.
    uncovered: held ? uncoveredAttempts(facts, held.attemptId) : [],
    attempt,
    observedModel:
      attempt?.last_native_model !== undefined
        ? (attempt.last_native_model?.observed ?? null)
        : events.malformed === 0
          ? legacyContinuationModel(events.events, facts, attemptId)
          : null,
    patch,
    output,
    hasEvidence,
  };
}
