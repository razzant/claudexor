/**
 * What the agent of a run asked the user, and what became of it (INV-137).
 *
 * An ordinary question asked in the middle of a turn and its answer are part of
 * the conversation, so a session that goes on without them is told them like
 * the user's own messages. Every way of handing over reads them here: the
 * record of a thread (`continuity.ts`), the evidence index of an in-run hop or
 * `continueFrom` (`continuation-evidence.ts`) and the note for a native session,
 * a later attempt or a replayed prompt (`askedNote`).
 *
 * Only a request that its adapter marked as such a question carries words
 * (`InteractionRequest.clarification`). What the user said to a request for
 * permission, an approval or an offer to retry was meant for that one action:
 * it is never told, a refusal included.
 */
import { basename, dirname } from "node:path";
import {
  InteractionAnswer,
  type InteractionQuestion,
  InteractionRequest,
  interactionAnswerContent,
  interactionAnswerText,
} from "@claudexor/schema";
import { byteEndsPreview, bytePreview } from "@claudexor/util";

/** UTF-8 bytes of one run's exchanges as a list; its closing note comes on top. */
export const EXCHANGES_BUDGET_BYTES = 2 * 1024;
export const INPUT_EVENT_ORDER =
  "Compare reply and message admission events within the same run. Higher numbers came later. Without both numbers their order is unknown.";
/** UTF-8 bytes of one run's exchanges within a one-line entry. */
const EXCHANGES_LINE_BYTES = 600;
/** No question or answer is cut below this. */
const SHORTEST_BYTES = 60;

/** One question and what the user said to it. */
export interface Exchange {
  /** The attempt that asked. */
  attempt: string;
  asked: string;
  header?: string;
  /** In the order offered. A free-text reply can refer to a choice by position. */
  options?: InteractionQuestion["options"];
  multiSelect?: true;
  /** The user's own choices and words, or that they were not kept; null when none are recorded. */
  answer: string | null;
  /** First record of the reply in this run's log, for comparison with live messages. */
  replySeq?: number;
  /** Set unless the agent is known to have the answer: it never got it (`no`), nothing proves
   * that it did (`unknown`), or it had gone on without one when the user replied (`late`). */
  reached?: "no" | "unknown" | "late" | "journal_failed" | "unrecorded" | "text_only" | "shared";
  /** Answered in 6.11.0 or older, whose event has only the number of answers. */
  unkept?: true;
}

/** The exchanges of one run, in journal order of replies (requests for unanswered questions). */
export interface RunExchanges {
  /** The run's event log, which holds them whole. */
  log: string;
  items: Exchange[];
  /** We could not check the log for questions or replies. */
  unread?: true;
}

/** Which of a run's exchanges are told, and to whom. */
export interface ExchangeScope {
  /** Only what these attempts asked (default: all). */
  attempts?: ReadonlySet<string>;
  /** The native session that goes on: what it is known to have already is left out. A new
   * session has nothing. */
  session?: string | null;
  /** Native session ids belong to their harness. */
  harness?: string;
  /** Processes of that session whose history was lost with an account transfer. */
  lost?: ReadonlyMap<string, unknown>;
}

type Row = Record<string, unknown>;

/** Only the event writer's sequence can be compared across projections of one log. */
export function journalSequence(row: Row): number | undefined {
  const seq = row["seq"];
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0 ? seq : undefined;
}

function objectOf(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : null;
}

const keyOf = (...parts: unknown[]): string => JSON.stringify(parts);

/** The question tools of 6.11.0 and older, whose requests have no mark. */
const UNMARKED_TOOLS: readonly unknown[] = ["AskUserQuestion", "request_user_input_async"];

/** A question as the log's rows tell it. */
interface Asked {
  attempt: string;
  request: InteractionRequest;
  order: number;
  /** The row with the answers; `answers` is null in a log that has only their number. */
  said?: { count: number; answers: InteractionAnswer[] | null };
  /** That row came after the agent had stopped waiting. */
  late?: boolean;
  ended?: "closed" | "withdrawn";
  journalFailed?: boolean;
  /** A row says that the answer did not get to the agent. */
  missed?: boolean;
  /** The successful result of the blocking call that asked. */
  returned?: boolean;
  /** The adapter's receipt for an async answer. An echo can precede this receipt. */
  steer?: { id: string; process: string; turn: unknown; delivered: boolean };
  /** An old request without a process id cannot distinguish competing receipts. */
  ambiguous?: boolean;
}

const NOT_SENT: readonly unknown[] = ["not_sent", "rejected", "not_active", "unsupported"];

/** Text only the rows have that `exchangesOf` reads: the questions, the receipts of their answers,
 * the results of Claude's asking tool, and which process ran which native session. */
export const EXCHANGE_ROWS: readonly string[] = [
  '"type":"interaction.',
  '"type":"message.',
  '"code":"interaction_answer_',
  '"code":"live_input_delivered"',
  '"name":"AskUserQuestion"',
  '"type":"started"',
  '"type":"run.continuity"',
];

/**
 * Pair the questions among a log's `rows` with what became of them. A question
 * that expired, was declined or was cut off has no answer recorded, and neither
 * has one that was still open when the turn of an agent that went on working
 * ended. A question that a waiting agent took back is left out.
 */
export function exchangesOf(rows: readonly Row[], scope: ExchangeScope = {}): Exchange[] {
  const all: Asked[] = [];
  /** By attempt and id. A later process can count its requests from the start again: a row is
   * about the newest question with its id. */
  const newest = new Map<string, Asked>();
  /** The processes that ran in `scope.session`. */
  const held = new Set<string>();
  // A tool-use id and a message id are separate namespaces, even in one process.
  const calls = new Map<string, Asked | null>();
  const echoes = new Map<string, { order: number; turn: unknown }>();
  const ordinary = new Set<string>();

  const interactionRow = (type: unknown, attempt: string, payload: Row, order: number): void => {
    const id = keyOf(attempt, payload["interaction_id"]);
    const discarded = type === "interaction.answer_discarded";
    const journalFailed = discarded && payload["reason"] === "journal_failed";
    if (type === "interaction.requested" || (journalFailed && !newest.has(id))) {
      const request = InteractionRequest.safeParse(payload).data;
      const previous = newest.get(id);
      newest.delete(id);
      if (!request || (!request.clarification && !UNMARKED_TOOLS.includes(request.source_tool)))
        return;
      const asked: Asked = { attempt, request, order };
      if (previous) {
        previous.ambiguous = true;
        asked.ambiguous = true;
      }
      newest.set(id, asked);
      all.push(asked);
      const by = request.clarification;
      if (request.delivery === "blocking" && by?.tool_use_id) {
        const call = keyOf(attempt, by.session_id, by.tool_use_id);
        calls.set(call, calls.has(call) ? null : asked);
      }
      if (!journalFailed) return;
    }
    const entry = newest.get(id);
    if (!entry) return;
    if (type === "interaction.withdrawn")
      entry.ended =
        payload["reason"] === "declined" || payload["reason"] === "run_cancelled"
          ? "closed"
          : "withdrawn";
    if (type === "interaction.timeout") entry.ended = "closed";
    if (journalFailed) entry.journalFailed = true;
    if (discarded) entry.missed = true;
    if (entry.said || !(discarded || type === "interaction.answered")) return;
    // The first record of an answer fixes its place. A later discard of that
    // same answer changes delivery only, even if other questions closed meanwhile.
    entry.order = order;
    entry.late = discarded && !journalFailed && payload["reason"] !== "run_cancelled";
    entry.said = {
      count: Number(payload["answer_count"]),
      answers: entry.request.clarification
        ? (InteractionAnswer.array().safeParse(payload["answers"]).data ?? null)
        : null,
    };
  };

  const harnessRow = (attempt: string, event: Row, order: number): void => {
    const process = event["session_id"];
    const detail = objectOf(event["payload"]) ?? {};
    const tool = objectOf(event["tool"]);
    const code = detail["code"];
    if (
      scope.session &&
      event["type"] === "started" &&
      (!scope.harness || event["harness_id"] === scope.harness) &&
      detail["native_session_id"] === scope.session
    )
      held.add(keyOf(attempt, process));
    if (
      event["type"] === "tool_result" &&
      tool?.["name"] === "AskUserQuestion" &&
      tool["status"] === "ok" &&
      tool["use_id"]
    ) {
      const asked = calls.get(keyOf(attempt, process, tool["use_id"]));
      if (asked?.said) asked.returned = true;
    }
    if (event["type"] !== "status") return;
    const message = detail["message_id"];
    const turn = detail["native_turn_id"];
    if (message && code === "live_input_delivered")
      echoes.set(keyOf(attempt, process, message), { order, turn });
    const entry = newest.get(keyOf(attempt, detail["interaction_id"]));
    const by = entry?.request.clarification;
    if (!entry || (by && by.session_id !== process)) return;
    if (code === "interaction_answer_unavailable") entry.missed = true;
    if (code !== "interaction_answer_steer" || entry.request.delivery !== "async") return;
    const outcome = detail["outcome"];
    if (NOT_SENT.includes(outcome)) entry.missed = true;
    if (!entry.said || typeof message !== "string" || !message) return;
    if (entry.steer) entry.ambiguous = true;
    if (typeof process !== "string" || !process) return;
    if (outcome === "delivered" || outcome === "accepted" || outcome === "delivery_unknown")
      entry.steer = { id: message, process, turn, delivered: outcome === "delivered" };
  };

  for (const [order, row] of rows.entries()) {
    const payload = objectOf(row["payload"]);
    if (!payload) continue;
    // Live-message admission precedes dispatch, has no attempt id, and uses
    // the caller's key verbatim. Even a "delivered" steer relies on that echo.
    const type = row["type"];
    const message = payload["message_id"];
    if (type === "message.accepted" || type === "message.delivered" || type === "message.refused") {
      if (typeof message === "string") ordinary.add(message);
      continue;
    }
    const attempt = payload["attempt_id"];
    if (typeof attempt !== "string" || (scope.attempts && !scope.attempts.has(attempt))) continue;
    if (type === "harness.event") harnessRow(attempt, payload, order);
    else interactionRow(type, attempt, payload, order);
  }

  const delivered = ({ attempt, order, request, steer, returned, ambiguous }: Asked) => {
    if (request.delivery === "blocking") return !!returned;
    if (!steer || ordinary.has(steer.id)) return false;
    // An older async request has no process mark. Only its own unambiguous
    // steer can identify the process whose echo counts, never a resumed session.
    if (!request.clarification && ambiguous) return false;
    if (steer.delivered) return true;
    const echo = echoes.get(keyOf(attempt, steer.process, steer.id));
    return !!echo && echo.order > order && (!steer.turn || steer.turn === echo.turn);
  };
  return all
    .sort((a, b) => a.order - b.order)
    .flatMap((entry) => {
      const { clarification: by, delivery } = entry.request;
      const waited = delivery !== "async";
      // An agent that went on working never takes its question back. Its adapter closes the
      // question when the turn ends, and the user may still answer it in the next message.
      if (entry.ended === "withdrawn" && !entry.said && waited) return [];
      const reached = reachedOf(entry, delivered(entry));
      const has =
        by && held.has(keyOf(entry.attempt, by.session_id)) && !scope.lost?.has(by.session_id);
      const items = itemsOf(entry, reached).filter((item) => !has || item.reached);
      const seq = entry.said && journalSequence(rows[entry.order]);
      for (const item of items) {
        if (seq && item.answer !== null) item.replySeq = seq;
      }
      return items;
    });
}

function reachedOf(entry: Asked, proven: boolean): Exchange["reached"] {
  if (entry.journalFailed) return "journal_failed";
  // A failed append can leave just the question, even after client acceptance.
  if (!entry.said) return entry.request.clarification && !entry.ended ? "unrecorded" : undefined;
  if (entry.late) return "late";
  if (entry.missed) return "no";
  if (proven) return undefined;
  // An old log does not say which call asked, so nothing is claimed about an agent that waited.
  return entry.request.clarification || entry.request.delivery === "async" ? "unknown" : undefined;
}

function itemsOf({ attempt, request, said }: Asked, reached: Exchange["reached"]): Exchange[] {
  const { questions } = request;
  return questions.map(({ id, question, header, options, multi_select }): Exchange => {
    const asked = {
      attempt,
      asked: question,
      ...(header ? { header } : {}),
      ...(options.length ? { options } : {}),
      ...(multi_select ? { multiSelect: true as const } : {}),
    };
    const about = reached ? { reached } : {};
    if (said && !said.answers) {
      const { count } = said;
      const what =
        count < questions.length
          ? `${count} of these ${questions.length} questions ${count === 1 ? "was" : "were"} answered`
          : "answered";
      return { ...asked, answer: `${what}, but the words were not kept`, unkept: true, ...about };
    }
    const row = said?.answers?.find((answer) => answer.question_id === id);
    const answer = row ? interactionAnswerText(row) : "";
    if (!row || !answer)
      return { ...asked, answer: null, ...(reached === "unrecorded" ? about : {}) };
    // AskUserQuestion has one native answer slot per distinct question text.
    // A successful call cannot confirm the reply to each id sharing that slot.
    if (
      !reached &&
      request.source_tool === "AskUserQuestion" &&
      questions.some((other) => other.id !== id && other.question === question)
    )
      return { ...asked, answer, reached: "shared" };
    // Claude and Codex send only the free text when both are present. Even
    // a receipt for that send cannot establish delivery of the selected labels.
    const content = interactionAnswerContent(row);
    const textOnly = !reached && content?.freeText && content.labels.length > 0;
    return {
      ...asked,
      answer,
      ...(textOnly ? { reached: "text_only" as const } : about),
    };
  });
}

function outcomeOf({ answer, reached }: Exchange): string {
  if (reached === "unrecorded")
    return "reply unknown. The journal has no record of how this question ended.";
  if (answer === null) return "no answer recorded";
  if (reached === "journal_failed")
    return `${answer} [the engine accepted the reply but the journal write failed before it could reach the assistant]`;
  if (reached === "shared")
    return `${answer} [repeated question text in one field, individual delivery unknown]`;
  if (reached === "text_only") return `${answer} [the native reply carried only the free text]`;
  if (reached === "late")
    return `no answer in time. A later reply never reached the assistant and decided nothing: ${answer}`;
  if (reached === "no") return `${answer} [the assistant never got this answer]`;
  return reached ? `${answer} [it is not known whether the assistant got this answer]` : answer;
}

/** Number all the choices in the order shown to the user. Explanations
 * give way before labels. Leave room for later labels beside long ones. */
function offered({ options, multiSelect }: Exchange, bytes: number): string {
  if (!options?.length || !bytes) return "";
  const choices = (labels: string[]) => labels.map((label, i) => `${i + 1}) ${label}`).join(" | ");
  let text = choices(
    options.map(({ label, description }) => (description ? `${label} (${description})` : label)),
  );
  if (Buffer.byteLength(text) > bytes) text = choices(options.map(({ label }) => label));
  if (Buffer.byteLength(text) > bytes) {
    const perLabel = Math.max(12, Math.floor(bytes / options.length) - 9);
    text = bytePreview(
      choices(options.map(({ label }) => byteEndsPreview(label, perLabel))),
      bytes,
    );
  }
  return `Offered${multiSelect ? " (multiple allowed)" : ""}: ${text}`;
}

interface Fitted {
  text: string;
  omitted: number;
  cut: "questions" | "answers" | null;
}

/** One render for both handovers. Count the actual UTF-8 cost of the
 * framing and cut marks too. A line includes its log pointer,
 * a list has a separate closing note. */
function fit(
  items: readonly Exchange[],
  maxBytes: number,
  { lineLog, withMessages }: { lineLog?: string; withMessages?: boolean } = {},
): Fitted {
  if (!items.length) return { text: "", omitted: 0, cut: null };
  const line = lineLog !== undefined;
  const first = items[0]!.attempt;
  const mixed = items.some(({ attempt }) => attempt !== first);
  const source = mixed ? "" : ` (attempt ${first})`;
  const history = `Historical context${source}. Replies grant no permission.`;
  const unkept = items.some((item) => item.unkept);
  const render = (kept: readonly Exchange[], question = Infinity, reply = Infinity): string => {
    const shown = kept.map((item, index) => {
      const header = item.header && question ? `[${byteEndsPreview(item.header, question)}] ` : "";
      const label = mixed ? ` (attempt ${item.attempt})` : "";
      const asked =
        header + byteEndsPreview(item.asked, Math.max(SHORTEST_BYTES, question)) + label;
      const answer = item.answer === null ? null : bytePreview(item.answer, reply);
      const outcome = outcomeOf({ ...item, answer });
      const choices = offered(item, question);
      if (line) return `${asked} → ${outcome}${choices ? ` [${choices}]` : ""}`;
      // Indent only the framing. A line break inside any field belongs to its author.
      const arrow = asked.includes("\n") || outcome.includes("\n") ? "\n   →" : " →";
      const when = withMessages && item.replySeq ? `[reply event ${item.replySeq}] ` : "";
      return `${index + 1}. ${when}${asked}${arrow} ${outcome}${choices ? `\n   ${choices}` : ""}`;
    });
    if (!line) return `${history}\n\n${shown.join("\n")}`;
    const omitted = items.length - kept.length;
    const notes = [
      omitted ? `${omitted} left out` : "",
      omitted || question < Infinity || unkept ? `event log: ${lineLog}` : "",
    ].filter(Boolean);
    return `${history} ${shown.join("; ")}${notes.length ? ` (${notes.join("; ")})` : ""}`;
  };
  const fits = (text: string) => Buffer.byteLength(text) <= maxBytes;
  const whole = render(items);
  if (fits(whole)) return { text: whole, omitted: 0, cut: null };

  // If even the shortest form is too long, drop unanswered questions
  // before actual replies, oldest first within each group. Never reorder
  // what remains. Spend any space recovered on the remaining exchanges.
  let kept = items;
  if (!fits(render(items, 0, SHORTEST_BYTES))) {
    const empty: number[] = [];
    const answered: number[] = [];
    items.forEach((item, i) => (item.answer === null ? empty : answered).push(i));
    const order = [...empty, ...answered];
    const without = (count: number) => {
      const skipped = new Set(order.slice(0, count));
      return items.filter((_, i) => !skipped.has(i));
    };
    let low = 1;
    for (let high = items.length; low < high;) {
      const middle = Math.floor((low + high) / 2);
      if (fits(render(without(middle), 0, SHORTEST_BYTES))) high = middle;
      else low = middle + 1;
    }
    kept = without(low);
  }
  const omitted = items.length - kept.length;
  if (omitted) {
    const remaining = render(kept);
    if (fits(remaining)) return { text: remaining, omitted, cut: null };
  }

  // Keep full replies if possible. Trim questions in the middle (the
  // actual question may be at either end) and then shorten the replies.
  const largest = (text: (cut: number) => string, low: number): string | null => {
    if (!fits(text(low))) return null;
    for (let high = maxBytes; low < high;) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(text(middle))) low = middle;
      else high = middle - 1;
    }
    return text(low);
  };
  const questions = largest((cut) => render(kept, cut), 0);
  if (questions) return { text: questions, omitted, cut: "questions" };
  const minimum = fits(render(kept, SHORTEST_BYTES, SHORTEST_BYTES)) ? SHORTEST_BYTES : 0;
  // The omission pass established that at least SHORTEST_BYTES fits with this minimum.
  const answers = largest((cut) => render(kept, minimum, cut), SHORTEST_BYTES)!;
  return { text: answers, omitted, cut: "answers" };
}

/** A run's exchanges as a numbered list, and whether anything of them is missing. What is
 * cut or was never kept is said below the list, with the log. */
export function exchangeList(
  run: RunExchanges,
  withMessages = false,
): { text: string; cut: boolean } {
  const { log, items, unread } = run;
  if (unread) return { text: `[They could not be read. Event log: ${log}]`, cut: true };
  const { text, omitted, cut } = fit(items, EXCHANGES_BUDGET_BYTES, { withMessages });
  const notes = [
    omitted ? `${omitted} left out.` : "",
    cut
      ? `Long questions ${cut === "answers" ? "and answers " : ""}are shortened; the log has them whole.`
      : "",
    items.some((item) => item.unkept)
      ? "The version that ran this kept only the number of answers; the result of the asking tool may have a shortened copy."
      : "",
  ].filter(Boolean);
  return {
    text: notes.length ? `${text}\n\n[${notes.join(" ")} Event log: ${log}]` : text,
    cut: omitted > 0 || cut !== null,
  };
}

/** A run's exchanges within a one-line entry. Name the log on any cut. */
export function exchangeLine({ log, items, unread }: RunExchanges): string {
  const flat = (text: string) => text.replace(/\s+/g, " ").trim();
  const path = byteEndsPreview(flat(log), EXCHANGES_LINE_BYTES / 3);
  if (unread) return `(could not be read; event log: ${path})`;
  const entries = items.map((item) => ({
    ...item,
    asked: flat(item.asked),
    answer: item.answer === null ? null : flat(item.answer),
    header: item.header && flat(item.header),
    options: item.options?.map(({ label, description }) => ({
      label: flat(label),
      description: description && flat(description),
    })),
  }));
  return fit(entries, EXCHANGES_LINE_BYTES, { lineLog: path }).text;
}

/** Sequence numbers refer to this run's journal only. */
export function exchangeHeading(run: RunExchanges): string {
  return `### ${basename(dirname(run.log))}\n\n`;
}

/** What goes with the prompt of a process that may lack a run's exchanges; "" without any. */
export function askedNote(run: RunExchanges, withMessages = false): string {
  if (run.unread)
    return `Earlier questions and replies could not be checked. Event log: ${run.log}`;
  if (!run.items.length) return "";
  const order = withMessages ? `${INPUT_EVENT_ORDER}\n\n${exchangeHeading(run)}` : "";
  return `Earlier, while the assistant was working, the user was asked the following, and your history may lack it. ${order}${exchangeList(run, withMessages).text}`;
}
