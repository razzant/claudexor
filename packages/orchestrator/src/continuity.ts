/**
 * Continuation-packet builder (INV-137, V9b) — PURE.
 *
 * A lane is a (thread, harness, profile) triple. When a turn runs on a lane
 * whose checkpoint lags the thread head — a lane switch (A→B→A) or a gap — the
 * new lane has no native memory of the missed turns, so the engine hydrates it
 * with a bounded MECHANICAL continuation packet: recent delta turns verbatim,
 * older ones collapsed to one-line entries when the budget is exceeded, plus
 * the active plan pointer and a workspace anchor.
 *
 * A cached LLM summary (V9c) can replace the prefix that collapses without
 * counting clarifications; the caller asks `planContinuation` which turns those
 * are. It never contains the clarifications: a turn that has them, or has no
 * final answer (#405), keeps its one-liner beside it, and so does a turn that
 * their bytes pushed out. Either form discloses `summarized`.
 *
 * This module takes fully-resolved structured data (the daemon supplies thread
 * facts; the orchestrator reads prior outputs + git anchor) and returns the
 * disclosure + the packet body. No I/O, no clock — trivially unit-testable.
 */
import { bytePreview, sha256 } from "@claudexor/util";
import { OTHER_FOLDER_LINE } from "./continuation-evidence.js";
import { splitOpenQuestions } from "./planQuestions.js";
import { exchangeLine, exchangeList, type RunExchanges } from "./run-exchanges.js";

/** Per delta turn: verbatim budget (user prompt + primary output). */
export const PER_TURN_BUDGET_BYTES = 8 * 1024;
/** Whole-packet verbatim budget; older turns collapse past this. */
export const TOTAL_BUDGET_BYTES = 24 * 1024;
/**
 * One-line collapsed entry keeps up to this many UTF-16 code units of each
 * field; a cut ends on a whole character and adds "…" outside the allowance.
 */
export const COLLAPSE_PREFIX_CHARS = 200;
/** One-line entries of collapsed turns carried inline; THREAD.md keeps all. */
export const COLLAPSED_BUDGET_BYTES = 8 * 1024;
/** UTF-8 bytes of conversation-summary prose: the summariser keeps at most this much
 * of its answer, and a packet's inline copy carries no more of a cached one. */
export const SUMMARY_BUDGET_BYTES = 8 * 1024;

export interface ContinuityTurn {
  /** Turn id (checkpoint math keys off this). */
  id: string;
  /** The user's message for the turn, exactly as sent (INV-146). */
  prompt: string;
  /** The turn's primary output text (final/answer.md, a Deep Scan's final/report.md or a
   * Plan's final/plan.md), "" when none, and "" for a turn the lane's native session
   * already holds: no packet renders it. */
  outputText: string;
  /** #405: no final answer was recorded, and `outputText` is the turn's retained
   * output, never an answer. `ended`: its run did not succeed; `unknown`: its
   * outcome could not be read, so nothing is claimed about how it ended; `unread`:
   * the file named in `outputSource` is there and could not be read. */
  noFinalAnswer?: "ended" | "unknown" | "unread";
  /** Something the run recorded could not be read this time: a later read may tell more,
   * so no summary made from this turn is kept. */
  incomplete?: true;
  /** The run's own copy of the plan this turn was sent to implement. */
  implementedPlan?: string;
  /** What the assistant asked the user during the turn and this lane may not know. */
  exchanges?: RunExchanges;
  /** The file `outputText` is read exactly from, or rendered from (its run's
   * event log). Where the packet cuts the output, it names this file. For a turn
   * without a final answer or any text: its event log, where its commands are. */
  outputSource?: string;
}

const NO_FINAL_ANSWER = {
  ended: { lead: "The turn ended without a final answer.", note: "ended without a final answer" },
  unknown: {
    lead: "No final answer is recorded for this turn, and its outcome could not be read.",
    note: "no final answer recorded; outcome could not be read",
  },
  unread: {
    lead: "What this turn recorded could not be read.",
    note: "recorded output could not be read",
  },
} as const;

/** How a turn without a final answer is described (`lead` sentence, short `note`);
 * null for an answered turn. */
export function noFinalAnswerText(
  turn: Pick<ContinuityTurn, "noFinalAnswer">,
): { lead: string; note: string } | null {
  return turn.noFinalAnswer ? NO_FINAL_ANSWER[turn.noFinalAnswer] : null;
}

export interface ContinuityLane {
  harness: string;
  profileId: string | null;
}

export interface ContinuityPlanPointer {
  /** Absolute path to the thread's latest plan.md, approved or not. */
  path: string;
  /** derivePlanReadiness state: ready | needs_answers | unverified. */
  readiness: string;
  planRunId: string;
}

export interface ContinuityAnchor {
  /** Null means unread or unavailable, not a proven unborn tree. */
  headSha: string | null;
  /** Null means unread or unavailable; zero is an observed clean status. */
  dirtyCount: number | null;
}

export interface ContinuityRequest {
  /** This turn's resolved lane. */
  lane: ContinuityLane;
  /** All prior turns of the thread, in order (EXCLUDES the current turn). */
  priorTurns: ContinuityTurn[];
  /** The last turn id this lane has seen, or null when the lane never ran. */
  laneCheckpointTurnId: string | null;
  /** True when the lane can resume its OWN native vendor session in place. */
  nativeResumeAvailable: boolean;
  /** The lane that produced the prior head turn, when known (for laneSwitchedFrom). */
  priorHeadLane: ContinuityLane | null;
  /** Active plan pointer to append, when any. */
  activePlan: ContinuityPlanPointer | null;
  /** Workspace anchor to append, when available. */
  anchor: ContinuityAnchor | null;
  /** The recorded work was, or may have been, done in another folder. */
  otherFolder?: boolean;
  /**
   * A resolved LLM summary of the collapsed older prefix (V9c). Applied ONLY
   * when it was made from exactly the plan's `summaryPrefix`; otherwise, or
   * when absent, the mechanical one-liner collapse renders.
   */
  cachedSummary?: ResolvedSummary | null;
  /** Uncertain input from a reversed try, even if the original turn has a checkpoint. */
  correctionEvidence?: { source: string; text: string }[];
  /** Answers the user gave in the checkpoint's own turn, older than every told one, that its
   * session may lack; `source` is that run's event log. */
  unheardAnswers?: { source: string; text: string };
}

/** A summary of the collapsed older prefix. */
export interface ResolvedSummary {
  /** `summaryKey` of the turns the summary was made from. */
  key: string;
  /** The summary prose to render in place of the collapsed one-liners (see
   * `besideSummary` for those that stay). */
  text: string;
}

/** Raise it when a turn's output is read by another rule: a summary made by the old one may lack
 * what is told now. 2: a Deep Scan's report and a plan are answers, and a long answer's open
 * questions are kept. */
const SUMMARY_FORMAT = 2;

/** What a summary is saved and applied by: every turn it was made from, in order.
 * Its last turn alone does not tell: a lane told only what it missed and one told
 * the whole thread can collapse up to the same turn. */
export function summaryKey(turns: readonly Pick<ContinuityTurn, "id">[]): string {
  const made = [SUMMARY_FORMAT, ...turns.map((turn) => turn.id)];
  return sha256(JSON.stringify(made)).replace(/^sha256:/, "");
}

/**
 * The mechanical collapse plan for a request — WHICH delta turns are carried and
 * which would collapse under the budget — computed WITHOUT rendering so the
 * caller can resolve a summary for the collapsed prefix before building the
 * packet. Pure and cheap (the same math `buildContinuation` uses internally).
 */
export interface ContinuityPlan {
  kind: "native_resume" | "packet" | "fresh";
  /** All delta turns this lane must be told about (after its checkpoint). */
  delta: ContinuityTurn[];
  /** The oldest delta turns that collapse under the budget (empty = none). */
  collapsedPrefix: ContinuityTurn[];
  /** Those of them that collapse even without anyone's `exchanges`: the turns a summary is made
   * from and saved by. A clarification changes neither, so it never costs a model call. */
  summaryPrefix: ContinuityTurn[];
}

export interface ContinuityDisclosureResult {
  kind: "native_resume" | "packet" | "fresh";
  packetTurns: number;
  summarized: boolean;
  laneSwitchedFrom: ContinuityLane | null;
  /** The lane ran without what it had not seen: its record failed (`TurnContinuity.degraded`). */
  degraded?: true;
}

export interface ContinuityResult {
  disclosure: ContinuityDisclosureResult;
  /** The THREAD.md packet body, or null when no packet is delivered. */
  packetMarkdown: string | null;
  /** The packet as a prompt carries it inline, null exactly when `packetMarkdown`
   * is. However long the thread, its summary prose stays within
   * SUMMARY_BUDGET_BYTES and the one-line entries beside it within
   * COLLAPSED_BUDGET_BYTES. The same limit applies to the mechanical
   * prefix. Older lines are counted as omitted. THREAD.md keeps them all. */
  inlineMarkdown: string | null;
}

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Truncate to at most `maxBytes` UTF-8 bytes on a safe char boundary; a cut ends with `mark`. */
function boundBytes(text: string, maxBytes: number, mark = "\n…[truncated]"): string {
  return bytePreview(text, maxBytes, mark);
}

/** The longest end of `text` within `maxBytes` UTF-8 bytes, starting on a whole character. */
export function tailBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  let start = Math.max(0, buf.length - maxBytes);
  // A continuation byte (10xxxxxx) lies inside a character: start after it.
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

/**
 * An answer within `maxBytes`: its start and its open questions, the block `questions.json` is
 * read from, each half of the allowance when both are long: the next message may answer them.
 * What follows the questions gets what is left. `mark` stands, outside the allowance, wherever
 * something was cut.
 */
export function boundAnswer(text: string, maxBytes: number, mark: string): string {
  if (bytes(text) <= maxBytes) return text;
  const { before, asked, after } = splitOpenQuestions(text);
  const rest = bytes(before) + bytes(after);
  const kept = Math.min(bytes(asked), Math.max(maxBytes / 2, maxBytes - rest));
  const remaining = Math.max(0, maxBytes - kept - bytes(before));
  return [
    boundBytes(before, maxBytes - kept, mark),
    boundBytes(asked, kept, mark),
    // The section separator already starts a new line when only the cut mark fits.
    boundBytes(after, remaining, remaining === 0 ? mark.replace(/^\n/, "") : mark),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * A verbatim entry's output within `maxBytes` (#405): an answer by `boundAnswer`. A
 * turn without a final answer keeps its end, where its newest recorded output is (its
 * retained file opens with a fixed preamble). The cut mark sits outside the allowance
 * and names the file holding the whole output.
 */
function boundOutput(turn: ContinuityTurn, maxBytes: number): string {
  const text = turn.outputText;
  if (bytes(text) <= maxBytes) return text;
  const whole = turn.outputSource
    ? `; the whole output is ${bytes(text)} bytes, complete in ${turn.outputSource}`
    : "";
  if (turn.noFinalAnswer)
    return `[earlier output truncated${whole}]\n…${tailBytes(text, maxBytes)}`;
  return boundAnswer(text, maxBytes, `\n…[truncated${whole}]`);
}

/** One line of at most COLLAPSE_PREFIX_CHARS UTF-16 units: the start of `text`,
 * or its end when `keepEnd`. A cut is marked "…" outside the allowance and
 * names `source`, the file holding the whole text, when given. */
function oneLine(text: string, keepEnd = false, source?: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= COLLAPSE_PREFIX_CHARS) return flat;
  const whole = source ? ` (whole output: ${source})` : "";
  // A cut between a surrogate pair's halves would leave a lone surrogate, which
  // becomes U+FFFD in THREAD.md; drop that character whole instead (#577).
  if (keepEnd) {
    const tail = flat.slice(-COLLAPSE_PREFIX_CHARS);
    return `…${/^\p{Surrogate}/u.test(tail) ? tail.slice(1) : tail}${whole}`;
  }
  const head = flat.slice(0, COLLAPSE_PREFIX_CHARS);
  return `${/\p{Surrogate}$/u.test(head) ? head.slice(0, -1) : head}…${whole}`;
}

/** Delta turns for this lane: everything AFTER the checkpoint (all prior when
 * the lane never ran / has no reachable native session to trust). */
export function deltaTurns<T extends { id: string }>(
  req: Pick<ContinuityRequest, "laneCheckpointTurnId" | "nativeResumeAvailable"> & {
    priorTurns: T[];
  },
): T[] {
  // Without a reachable native session the lane starts blank — carry the whole
  // prior conversation regardless of any stale checkpoint.
  if (!req.nativeResumeAvailable) return req.priorTurns;
  if (!req.laneCheckpointTurnId) return req.priorTurns;
  const idx = req.priorTurns.findIndex((t) => t.id === req.laneCheckpointTurnId);
  // Checkpoint not among the retained prior turns → carry everything (safe).
  return idx < 0 ? req.priorTurns : req.priorTurns.slice(idx + 1);
}

/** What stands where a turn has no output text. A turn that stopped may still have run
 * commands: its event log is named, and none of them is called done. */
function withoutText(turn: ContinuityTurn): string {
  if (turn.noFinalAnswer === "unread")
    return `it is missing here; its file is ${turn.outputSource}`;
  return turn.noFinalAnswer && turn.outputSource
    ? `no text was recorded; any commands it ran are in ${turn.outputSource}, and one without a recorded result may not have finished`
    : "no recorded output";
}

function verbatimEntry(turn: ContinuityTurn, index: number): string {
  const prompt = boundBytes(turn.prompt, PER_TURN_BUDGET_BYTES / 2);
  const output = turn.outputText.trim()
    ? boundOutput(turn, PER_TURN_BUDGET_BYTES / 2)
    : `_(${withoutText(turn)})_`;
  const missing = noFinalAnswerText(turn);
  const said = missing
    ? `**${missing.lead} The assistant's recorded output (not a completion verdict):**`
    : "**The assistant answered:**";
  const plan = turn.implementedPlan
    ? `_(The turn was sent to implement the plan in ${turn.implementedPlan}.)_\n\n`
    : "";
  const asked = turn.exchanges
    ? `**${turn.exchanges.unread ? "Possible clarifications" : "While working, the assistant asked the user"}:**\n\n${exchangeList(turn.exchanges).text}\n\n`
    : "";
  return `### Turn ${index + 1}\n\n**User asked:**\n\n${prompt}\n\n${plan}${asked}${said}\n\n${output}\n`;
}

function collapsedEntry(turn: ContinuityTurn, index: number): string {
  const prompt = oneLine(turn.prompt) || "(empty)";
  const missing = noFinalAnswerText(turn);
  // An unfinished turn's line keeps the end of its output and names the file (#405).
  const output = !turn.outputText.trim()
    ? `(${withoutText(turn)})`
    : missing
      ? oneLine(turn.outputText, true, turn.outputSource)
      : answerLine(turn);
  const speaker = missing ? `assistant (${missing.note})` : "assistant";
  const plan = turn.implementedPlan ? ` (implements the plan in ${turn.implementedPlan})` : "";
  const asked = turn.exchanges
    ? ` · ${turn.exchanges.unread ? "possible clarifications" : "assistant asked"}: ${exchangeLine(turn.exchanges)}`
    : "";
  return `- Turn ${index + 1} — user: ${prompt}${plan}${asked} · ${speaker}: ${output}`;
}

/** The start of an answer in one line. Open questions past it follow in a line of their own
 * allowance, which names the file where it is cut. */
function answerLine({ outputText, outputSource }: ContinuityTurn): string {
  const start = oneLine(outputText);
  const { asked } = start.endsWith("…") ? splitOpenQuestions(outputText.trim()) : { asked: "" };
  if (!asked) return start;
  const questions = asked.slice(asked.indexOf("\n") + 1);
  return `${start} · open questions: ${oneLine(questions, false, outputSource)}`;
}

/**
 * How many of the OLDEST delta turns collapse to one-liners: grow the collapsed
 * prefix from the oldest until the verbatim total fits the budget. Pure — the
 * single owner of the collapse decision for both planning and rendering.
 */
function collapseCount(delta: ContinuityTurn[]): number {
  const sizes = delta.map((t, i) => bytes(verbatimEntry(t, i)));
  let remaining = sizes.reduce((sum, size) => sum + size, 0);
  let collapsed = 0;
  let prefix = 0;
  while (collapsed < delta.length && remaining + prefix > TOTAL_BUDGET_BYTES) {
    remaining -= sizes[collapsed];
    if (prefix < COLLAPSED_BUDGET_BYTES)
      prefix = Math.min(
        prefix + bytes(collapsedEntry(delta[collapsed], collapsed)),
        COLLAPSED_BUDGET_BYTES,
      );
    collapsed += 1;
  }
  return collapsed;
}

/** How many of the OLDEST `lines` fall outside COLLAPSED_BUDGET_BYTES when the newest
 * are kept first, one newline each. */
function oldestPastBudget(lines: string[]): number {
  let kept = 0;
  let used = 0;
  while (kept < lines.length) {
    const size = bytes(lines[lines.length - 1 - kept]) + 1;
    if (used + size > COLLAPSED_BUDGET_BYTES) break;
    used += size;
    kept += 1;
  }
  return lines.length - kept;
}

/** The end of the line that stands for `gone`, the turns whose entries a packet omits. When their
 * exchanges go too, it names the log with the newest of those. */
function omission(gone: ContinuityTurn[]): string {
  const log = gone.findLast((turn) => turn.exchanges)?.exchanges?.log;
  const asked = log ? ` Their newest questions to the user are in the event log ${log}` : "";
  return `omitted from this packet to keep it within its size bound.${asked}`;
}

/** The newest one-line `lines` within COLLAPSED_BUDGET_BYTES, after a line naming the oldest turns
 * the packet omits, if any: `gone`, numbered from `first`. */
function boundedCollapse(lines: string[], gone: ContinuityTurn[], first = 1): string[] {
  if (gone.length === 0) return lines;
  return [
    `- Turns ${first}–${first + gone.length - 1}: ${omission(gone)}`,
    ...lines.slice(gone.length),
  ];
}

/**
 * The one-line entries beside a summary of the first `covered` turns, in turn order. A covered turn
 * keeps its own when it asked the user something, which the prose was made without, or has no final
 * answer: the prose may omit its output and never names its file (#405). The turns after them, up
 * to `collapsed`, made way for exchanges and have nothing else. Inline, the newest within
 * COLLAPSED_BUDGET_BYTES follow a line that counts the older ones; `omitted` counts only turns
 * that the prose does not cover either.
 */
function besideSummary(
  delta: ContinuityTurn[],
  covered: number,
  collapsed: number,
  inline: boolean,
): { parts: string[]; omitted: number } {
  const beside = delta
    .slice(0, collapsed)
    .map((turn, i) => ({ turn, n: i + 1, line: collapsedEntry(turn, i) }))
    .filter(({ turn, n }) => n > covered || turn.exchanges || turn.noFinalAnswer);
  const cut = inline ? oldestPastBudget(beside.map(({ line }) => line)) : 0;
  const kept = beside.filter(({ n }) => n <= covered);
  const gone = kept.slice(0, cut);
  const omitted = cut - gone.length;
  const parts: string[] = [];
  if (kept.length > 0) {
    const asked = kept.some(({ turn }) => turn.exchanges);
    parts.push(
      asked
        ? "The summary was made without the questions to the user below. A reply is as old as its numbered turn: the summary or a later turn may have changed it. Output of a turn without a final answer is not a completion verdict:"
        : "Recorded output of the summarized turns that have no final answer (not a completion verdict):",
      "",
    );
    if (gone.length > 0) {
      const which = `${asked ? "with questions to the user or " : ""}without a final answer`;
      const [first, last] = [gone[0].n, gone[gone.length - 1].n];
      const what =
        gone.length === 1
          ? `1 older turn ${which} (Turn ${first})`
          : `${gone.length} older turns ${which} (between Turn ${first} and Turn ${last})`;
      parts.push(`- ${what}: ${omission(gone.map(({ turn }) => turn))}`);
    }
    parts.push(...kept.slice(gone.length).map(({ line }) => line), "");
  }
  if (collapsed > covered) {
    const lines = beside.slice(kept.length).map(({ line }) => line);
    parts.push(
      "One-line entries of the turns after the summarized ones:",
      "",
      ...boundedCollapse(lines, delta.slice(covered, covered + omitted), covered + 1),
      "",
    );
  }
  return { parts, omitted };
}

/**
 * Assemble the packet body: what the checkpoint's turn left `unheard`, then the delta turns,
 * collapsing the OLDEST while the verbatim total exceeds the budget. A `summary` of the plan's
 * `summaryPrefix` REPLACES their one-liners with real prose (`besideSummary` keeps some).
 * Otherwise the mechanical one-liner collapse renders (always works). `inline`
 * renders the copy a prompt carries (`ContinuityResult.inlineMarkdown`).
 */
function renderPacket(
  { activePlan, anchor, otherFolder }: ContinuityRequest,
  { delta, collapsedPrefix, summaryPrefix }: ContinuityPlan,
  summary: ResolvedSummary | null,
  unheard: string,
  inline: boolean,
): { markdown: string; omitted: number } {
  const collapsedCount = collapsedPrefix.length;
  let omitted = 0;
  const intro = `# Thread continuation packet\n\nYou are continuing an existing Claudexor conversation. Your own session may lack the earlier turns below, or hold only a part of them — read them before answering the new prompt.${otherFolder ? `\n\n${OTHER_FOLDER_LINE}` : ""}`;

  const parts: string[] = [];
  if (collapsedCount > 0) {
    parts.push(
      summary
        ? "> The oldest turns are condensed into the cached conversation summary below; the most recent turns are verbatim."
        : "> The older turns are condensed to one-line entries below (a cached conversation summary was unavailable for this turn). The most recent turns are verbatim.",
      "",
    );
  }
  if (summary) {
    const text = summary.text.trim();
    // A cached file is read as found, so its inline copy is cut where the summariser cuts.
    const prose = inline ? boundBytes(text, SUMMARY_BUDGET_BYTES) : text;
    const beside = besideSummary(delta, summaryPrefix.length, collapsedCount, inline);
    omitted = beside.omitted;
    parts.push("## Earlier conversation (summary)", "", prose, "", ...beside.parts);
    parts.push("## Recent turns", "");
  } else {
    parts.push("## Earlier turns", "");
    if (collapsedCount > 0) {
      const lines = collapsedPrefix.map(collapsedEntry);
      omitted = inline ? oldestPastBudget(lines) : 0;
      parts.push(...boundedCollapse(lines, delta.slice(0, omitted)), "");
    }
  }
  for (let i = collapsedCount; i < delta.length; i += 1) parts.push(verbatimEntry(delta[i], i));

  if (activePlan) {
    parts.push(
      "## Active plan",
      "",
      `The thread's latest plan is at: ${activePlan.path} (readiness: ${activePlan.readiness}). Re-read it as needed. It is not necessarily the one approved: a turn sent to implement a plan names its own.`,
      "",
    );
  }
  if (anchor) {
    const changes =
      anchor.dirtyCount === null
        ? "Uncommitted file count unknown"
        : `${anchor.dirtyCount} file(s) with uncommitted changes`;
    parts.push(
      "## Workspace anchor",
      "",
      `HEAD ${anchor.headSha ?? "(unknown)"} · ${changes} at the start of this turn.`,
      "",
    );
  }
  // Each section supplies its final newline. Whitespace inside the fields belongs to the turn.
  return { markdown: `${intro}${unheard}\n\n${parts.join("\n")}`, omitted };
}

/** Size the packet with all exchanges included, and the turns to summarize without them. */
export function planContinuation(req: ContinuityRequest): ContinuityPlan {
  const delta = deltaTurns(req);
  const kind = !req.priorTurns.length ? "fresh" : delta.length ? "packet" : "native_resume";
  const collapsedPrefix = delta.slice(0, collapseCount(delta));
  // Exchanges only add bytes: without them the same turns collapse, or fewer of the newest.
  const summaryPrefix =
    collapsedPrefix.length && delta.some((turn) => turn.exchanges)
      ? delta.slice(0, collapseCount(delta.map((turn) => ({ ...turn, exchanges: undefined }))))
      : collapsedPrefix;
  return { kind, delta, collapsedPrefix, summaryPrefix };
}

/** Compute the continuity disclosure + packet body for a resolved lane. */
export function buildContinuation(req: ContinuityRequest, includeInline = true): ContinuityResult {
  const plan = planContinuation(req);
  const { delta, collapsedPrefix, summaryPrefix } = plan;
  const older = delta.length
    ? ", before Turn 1 below. The turns below are newer and may have changed these replies"
    : "";
  const unheard = req.unheardAnswers
    ? `\n\n## Answers possibly missing from the retained history\n\n${req.unheardAnswers.text}\n\n[From the last turn that history is known to hold${older}. Source: ${req.unheardAnswers.source}]`
    : "";
  const corrections = (inline: boolean) => {
    const items = req.correctionEvidence ?? [];
    if (!items.length) return "";
    const body = items.map(({ text, source }) => `Source: ${source}\n\n${text}`).join("\n\n");
    return `\n\n## User messages possibly missing from the retained history\n\nThese messages have uncertain delivery after a Claude session transfer. Reconcile them against the retained history and workspace before acting. Do not replay them automatically.\n\n${inline ? boundBytes(body, PER_TURN_BUDGET_BYTES, "\n[more in the complete thread packet]") : body}\n`;
  };
  const laneSwitchedFrom =
    req.priorHeadLane &&
    (req.priorHeadLane.harness !== req.lane.harness ||
      (req.priorHeadLane.profileId ?? null) !== (req.lane.profileId ?? null))
      ? req.priorHeadLane
      : null;

  if (plan.kind === "fresh") {
    return {
      disclosure: { kind: "fresh", packetTurns: 0, summarized: false, laneSwitchedFrom: null },
      packetMarkdown: null,
      inlineMarkdown: null,
    };
  }

  if (plan.kind === "native_resume") {
    // The lane's own native session already holds everything up to the head.
    const note = (inline: boolean) =>
      `${unheard}${corrections(inline) || (unheard && "\n")}`.trimStart() || null;
    return {
      disclosure: {
        kind: "native_resume",
        packetTurns: 0,
        summarized: false,
        laneSwitchedFrom: null,
      },
      packetMarkdown: note(false),
      inlineMarkdown: includeInline ? note(true) : null,
    };
  }

  const summary =
    summaryPrefix.length && req.cachedSummary?.key === summaryKey(summaryPrefix)
      ? req.cachedSummary
      : null;
  const render = (inline: boolean) => renderPacket(req, plan, summary, unheard, inline);
  const inline = includeInline ? render(true) : null;
  return {
    disclosure: {
      kind: "packet",
      packetTurns: delta.length - (inline?.omitted ?? 0),
      summarized: collapsedPrefix.length > 0,
      laneSwitchedFrom,
    },
    packetMarkdown: render(false).markdown + corrections(false),
    inlineMarkdown: inline ? inline.markdown + corrections(true) : null,
  };
}
