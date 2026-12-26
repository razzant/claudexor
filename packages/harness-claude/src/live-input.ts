import type { ChildStdin, CloseStdinIf, LiveMessageResult } from "@claudexor/core";
import type { HarnessEvent } from "@claudexor/schema";
import { nowIso, redactSecrets } from "@claudexor/util";
import { isClaudeRateLimitRefusal } from "./context-signals.js";
import { isResultFrame, isSuccessResultFrame, userMessageFrame } from "./interactive.js";
import { isClaudeRefusalResultFrame } from "./refusal-signals.js";

type Json = any;

/**
 * Live input into a running Claude Code stream-json session — the native
 * queue fold, recorded on Claude Code 2.1.283 (`--replay-user-messages`):
 *
 * - a user frame `{type:"user", message, parent_tool_use_id:null, uuid}` written
 *   to the live stdin while a tool runs is QUEUED at once
 *   (`{type:"command_lifecycle", command_uuid, state:"queued"}` within ~10 ms) and
 *   CONSUMED inside the same turn right after the current tool batch: the CLI
 *   echoes `{type:"user", isReplay:true, uuid}`, emits `command_lifecycle
 *   state:"started"`, the model acts, `state:"completed"` precedes the result,
 *   and `result.user_message_uuids` lists every consumed uuid;
 * - a frame that arrives while the model composes its FINAL text stays queued
 *   and runs as the NEXT native turn of the same process right after the first
 *   `result` — with stdin still open: a second `system/init`, the echo, a
 *   second `result`, then exit. `closeStdinOn` therefore holds stdin open
 *   while a message is `queued|started` or a run-owned background task is open
 *   (`system/task_started` … `system/task_notification`), and the parser folds
 *   the second turn into the same run (one `started`, cost delta per result);
 * - the initial prompt frame carries its own uuid (`onIo`'s `promptUuid`; the
 *   recorded result lists it, its `completed` follows). Once Claude Code shows
 *   it identifies commands by uuid (a lifecycle frame names the prompt, or a
 *   result names only commands this session never sent: a resumed session's
 *   earlier turn, #536, in either order), only a result naming the prompt or
 *   its own terminal lifecycle state ends it, and stdin stays open until then.
 *   An error result naming no command ends it as any first result did, and so
 *   does the first result of a CLI that never shows such identity. A success
 *   result naming no command does not end a prompt Claude Code identified; the
 *   run's own time limits bound that wait;
 * - a result that names only commands this session never sent, while the prompt
 *   still runs, belongs to that other turn and decides nothing about this run.
 *   Its spend stays on the run; everything else it reports becomes a
 *   `foreign_result` status, never this run's error, answer or context limit.
 *   A result naming the prompt or a live message keeps its meaning, and so does
 *   one naming no command or arriving once the prompt has ended, which may be
 *   this run's own later work;
 * - closing stdin ends writing, not the stream: the CLI still drains its queue
 *   and a background task may still report, so the session stays until the
 *   run's stream ends (`stream`, which forgets it on every path, cancellation
 *   and an exception included). Until then a message already written keeps its
 *   late receipts (acceptance, echo, lifecycle state, a result's uuid list),
 *   and a result keeps the owner the rules above give it whatever closed
 *   stdin: another turn's result stays a `foreign_result` (#627);
 * - the API's quota refusal of a command this session sent closes its input
 *   once (#627): when the prompt's or a live message's own result is the
 *   failed request with the typed HTTP status 429 (`is_error`,
 *   `api_error_status`) and the latest rate-limit frame of that native turn
 *   refused it (status `rejected|blocked`), no turn of this attempt can answer
 *   any more, so `closeStdinOn` closes stdin on that result whatever holds it
 *   (a queued message, a background task, the prompt), and a later message
 *   finds no live session. Only writing ends: what the CLI already read may
 *   still run, background work stays in the run's custody, and receipts follow
 *   until the stream ends. A warning frame, a refusal that a later frame of the
 *   same turn allows, an earlier turn's refusal, any other failure or success,
 *   another turn's result and a result naming no command once the prompt ended
 *   keep every hold.
 *
 * Receipts are typed from the adapter's own state, never from vendor prose
 * (INV-049): `accepted` = the `queued` lifecycle frame for this uuid;
 * `delivered` = the replay echo, `started`, `completed` or the result's
 * `user_message_uuids`; `delivery_unknown` = no `queued` within the acceptance
 * deadline (`response_timeout`; the message write is fire-and-forget, so a
 * dead pipe surfaces this way) or a session closed with the
 * message still unreceipted (`transport_lost`); `rejected` = a
 * `cancelled|discarded|refused` lifecycle state before consumption. A request
 * already answered `delivery_unknown` keeps that answer: a later `queued` frame
 * is one `live_input_accepted` status (acceptance only, never consumption, and
 * nothing is written again), later consumption still `live_input_delivered`.
 * A message never cancels or fails the run.
 */
export const CLAUDE_LIVE_ACCEPT_DEADLINE_MS = 2_000;

/** The one consumption receipt; the same code Codex emits for its steer echo. */
export const LIVE_INPUT_DELIVERED = "live_input_delivered";
export const LIVE_INPUT_REFUSED = "live_input_refused";
/** The native acceptance of a message whose request was answered `delivery_unknown`. */
export const LIVE_INPUT_ACCEPTED = "live_input_accepted";
/** The diagnostic status code of a result that answered another turn. */
export const FOREIGN_RESULT = "foreign_result";

/** The typed HTTP status (`api_error_status`) of a request the API refused for
 * quota; the orchestrator gives the same status the same reading. */
const QUOTA_REFUSAL_HTTP_STATUS = 429;

type PendingState = "sent" | "queued" | "started" | "consumed" | "refused";
/** Native lifecycle only. Settling the request on timeout does not advance it. */
const RANK: Record<PendingState, number> = {
  sent: 0,
  queued: 1,
  started: 2,
  consumed: 3,
  refused: 3,
};

interface Pending {
  state: PendingState;
  /** The request settles once. Native evidence can keep arriving on the stream. */
  requestOutcome: LiveMessageResult["outcome"] | null;
  settle: (result: LiveMessageResult) => void;
  /** The single `live_input_delivered` status event was emitted. */
  announced: boolean;
}

/** The initial prompt this process answers: the uuid of its stdin frame. */
interface CurrentPrompt {
  uuid: string;
  /** Claude Code identifies commands by uuid here (its lifecycle named the
   * prompt, or a result named only foreign commands), so it will name this one. */
  reported: boolean;
  /** A result named it, its lifecycle reached a terminal state, or an error
   * result named no command at all. */
  ended: boolean;
}

interface LiveSession {
  /** `null` once stdin closed: writing ended, while the stream may go on. */
  io: ChildStdin | null;
  closeStdinIf?: CloseStdinIf;
  pending: Map<string, Pending>;
  resultsSeen: number;
  openBackgroundTasks: Set<string>;
  prompt: CurrentPrompt | null;
  /** The latest rate-limit frame of the current native turn refused the
   * request; reset when the turn's `system/init` or result arrives, so it is
   * evidence about that turn's own result only. */
  turnRefusedByRateLimit: boolean;
  /** A command this session sent ended on the API's quota refusal (#627): its
   * input closes, whatever would hold it. */
  quotaRefused: boolean;
}

/** Lifecycle states after which a stdin command runs no more. */
const COMMAND_END_STATES = new Set(["completed", "cancelled", "discarded", "refused"]);

export interface ClaudeLiveInput {
  /**
   * runloop `session.onIo` seam: the live handle after spawn (the initial
   * frames are written by then; `promptUuid` is the uuid of that prompt frame),
   * `null` once stdin closed.
   */
  onIo(
    io: ChildStdin | null,
    sessionId: string,
    promptUuid?: string,
    closeStdinIf?: CloseStdinIf,
  ): void;
  /**
   * Stream observer (runs inside the adapter's parseEvent): correlates the
   * receipts and lifecycle facts of this session and appends the typed
   * receipt/refusal status events to the parser's events. The events of a
   * result that answered another turn come back rebuilt as diagnostics.
   */
  observe(
    obj: Json,
    events: HarnessEvent[] | null,
    sessionId: string,
    forCustody?: boolean,
  ): HarnessEvent[] | null;
  /** runloop `session.closeStdinOn`: true when nothing keeps the session open,
   * or once its own command met the API's quota refusal (#627). */
  closeStdinOn(sessionId: string, obj: Json): boolean;
  /** `HarnessAdapter.message` for this adapter. */
  message(
    sessionId: string,
    input: { messageId: string; text: string },
  ): Promise<LiveMessageResult>;
  /**
   * The run's whole event stream: the session's correlations last until it
   * ends (closing stdin ends writing only), and then the session is forgotten,
   * on completion, cancellation or an exception alike. `promptUuid` names this
   * run, so a later run's session under the same id is never ended by it.
   */
  stream(
    sessionId: string,
    promptUuid: string,
    events: AsyncIterable<HarnessEvent>,
  ): AsyncIterable<HarnessEvent>;
}

export interface ClaudeLiveInputOptions {
  /** Bound on the `queued` lifecycle frame after the write (tests shorten it). */
  acceptDeadlineMs?: number;
}

function lifecycleUuid(obj: Json): string | null {
  return typeof obj?.command_uuid === "string" ? obj.command_uuid : null;
}

function taskId(obj: Json): string | null {
  return typeof obj?.task_id === "string" ? obj.task_id : null;
}

function commandsNamed(obj: Json): string[] {
  const uuids: unknown[] = Array.isArray(obj.user_message_uuids) ? obj.user_message_uuids : [];
  return uuids.filter((uuid): uuid is string => typeof uuid === "string");
}

/** A result whose API request the vendor refused for quota, read from its
 * typed fields only, never its prose (INV-049). */
function isQuotaRefusedResult(obj: Json): boolean {
  return obj.is_error === true && obj.api_error_status === QUOTA_REFUSAL_HTTP_STATUS;
}

/** One event of a result that answered another turn: usage stays this run's
 * accounting; the rest is rebuilt as a plain status, so no field of it can be
 * read as this run's failure, answer, work report, retry class or context
 * limit. An error's text is a diagnostic and stays masked (INV-146). */
function foreignResultEvent(event: HarnessEvent, commands: string[]): HarnessEvent {
  if (event.type === "usage") return event;
  return {
    type: "status",
    session_id: event.session_id,
    ts: event.ts,
    text:
      event.type === "error"
        ? redactSecrets(event.error ?? event.text ?? "error result")
        : (event.text ?? event.context?.cause ?? event.type),
    payload: { code: FOREIGN_RESULT, event_type: event.type, user_message_uuids: commands },
  };
}

export function createClaudeLiveInput(options: ClaudeLiveInputOptions = {}): ClaudeLiveInput {
  const acceptDeadlineMs = options.acceptDeadlineMs ?? CLAUDE_LIVE_ACCEPT_DEADLINE_MS;
  const sessions = new Map<string, LiveSession>();

  const advance = (pending: Pending, state: PendingState): boolean => {
    if (RANK[state] <= RANK[pending.state]) return false;
    pending.state = state;
    return true;
  };

  const deliveredEvent = (sessionId: string, messageId: string): HarnessEvent => ({
    type: "status",
    session_id: sessionId,
    ts: nowIso(),
    text: `live message ${messageId} consumed by the running turn`,
    payload: { code: LIVE_INPUT_DELIVERED, message_id: messageId },
  });

  /** Consumption observed (echo / started / completed / result uuid): settle
   * a still-open promise as delivered and announce exactly once. */
  const consumed = (
    session: LiveSession,
    sessionId: string,
    messageId: string,
    state: "started" | "consumed",
    receipts: HarnessEvent[],
  ): void => {
    const pending = session.pending.get(messageId);
    if (!pending || pending.state === "refused") return;
    advance(pending, state);
    pending.settle({ outcome: "delivered" });
    if (pending.announced) return;
    pending.announced = true;
    receipts.push(deliveredEvent(sessionId, messageId));
  };

  const hasPendingTurnWork = (session: LiveSession): boolean => {
    // The prompt is still running: a result that does not name it (a resumed
    // session's earlier turn) is not its own result.
    if (session.prompt?.reported && !session.prompt.ended) return true;
    for (const pending of session.pending.values()) {
      if (pending.requestOutcome === null) return true;
      if (pending.state === "queued" || pending.state === "started") return true;
    }
    return false;
  };

  const shouldCloseStdin = (session: LiveSession): boolean => {
    if (!session.io || session.quotaRefused) return true;
    if (session.resultsSeen === 0) return false;
    return !hasPendingTurnWork(session) && session.openBackgroundTasks.size === 0;
  };

  /** Nothing more can be written: a message still awaiting its `queued` frame
   * may have landed (the CLI drains its queue past EOF), so its request is
   * answered unknown; a late receipt may still follow on the stream. */
  const loseTransport = (session: LiveSession): void => {
    for (const pending of session.pending.values())
      pending.settle({ outcome: "delivery_unknown", reason: "transport_lost" });
  };

  return {
    onIo(io, sessionId, promptUuid, closeStdinIf) {
      if (io) {
        sessions.set(sessionId, {
          io,
          closeStdinIf,
          pending: new Map(),
          resultsSeen: 0,
          openBackgroundTasks: new Set(),
          prompt: promptUuid ? { uuid: promptUuid, reported: false, ended: false } : null,
          turnRefusedByRateLimit: false,
          quotaRefused: false,
        });
        return;
      }
      // stdin is closed, the stream is not: the session stays until `stream` ends.
      const session = sessions.get(sessionId);
      if (!session) return;
      session.io = null;
      loseTransport(session);
    },

    observe(obj, events, sessionId, forCustody) {
      const session = sessions.get(sessionId);
      if (!session) return events;
      const receipts: HarnessEvent[] = [];
      const type = obj?.type;
      if (type === "command_lifecycle") {
        const uuid = lifecycleUuid(obj);
        const pending = uuid ? session.pending.get(uuid) : undefined;
        const state = obj.state;
        const prompt = session.prompt;
        if (prompt && uuid === prompt.uuid) {
          prompt.reported = true;
          if (COMMAND_END_STATES.has(state)) prompt.ended = true;
        }
        if (pending && uuid && pending.state !== "refused") {
          if (state === "queued" && advance(pending, "queued")) {
            pending.settle({ outcome: "accepted" });
            // The request was answered unknown: its late acceptance is a status.
            if (pending.requestOutcome === "delivery_unknown") {
              receipts.push({
                type: "status",
                session_id: sessionId,
                ts: nowIso(),
                text: `live message ${uuid} queued by the running session after an unknown delivery`,
                payload: { code: LIVE_INPUT_ACCEPTED, message_id: uuid },
              });
            }
          } else if (state === "started") {
            consumed(session, sessionId, uuid, "started", receipts);
          } else if (state === "completed") {
            consumed(session, sessionId, uuid, "consumed", receipts);
          } else if (
            (state === "cancelled" || state === "discarded" || state === "refused") &&
            advance(pending, "refused")
          ) {
            // The command no longer holds stdin. Its earlier delivery still stands.
            if (pending.announced) return events;
            // An explicit vendor refusal of THIS submission; a promise already
            // settled as accepted keeps its receipt (the refusal is the status).
            pending.settle({ outcome: "rejected", reason: "rpc_refused" });
            receipts.push({
              type: "status",
              session_id: sessionId,
              ts: nowIso(),
              text: `live message ${uuid} ${String(state)} by the running session`,
              payload: { code: LIVE_INPUT_REFUSED, message_id: uuid, state },
            });
          }
        }
      } else if (type === "user" && obj.isReplay === true) {
        // The replay echo of a stdin user frame: a pending uuid is consumed; the
        // initial prompt's echo (or any foreign uuid) is not ours to receipt.
        if (typeof obj.uuid === "string")
          consumed(session, sessionId, obj.uuid, "started", receipts);
      } else if (type === "rate_limit_event") {
        // The turn's latest rate-limit status decides whether it refused.
        session.turnRefusedByRateLimit = isClaudeRateLimitRefusal(obj);
      } else if (type === "system" && obj.subtype === "init") {
        // A native turn starts: an earlier refusal is no evidence about it.
        session.turnRefusedByRateLimit = false;
      } else if (type === "system" && obj.subtype === "task_started") {
        // A run-owned BACKGROUND task keeps the session open past the result;
        // foreground tools emit the same frame with is_backgrounded:false.
        const id = taskId(obj);
        // Only the CLI's explicit claim holds: task types other than local_bash /
        // local_agent omit the field entirely (monitor, workflow, …) and must
        // never strand a finished run on an open stdin.
        if (id && obj.is_backgrounded === true) session.openBackgroundTasks.add(id);
      } else if (type === "system" && obj.subtype === "task_notification") {
        const id = taskId(obj);
        if (id) session.openBackgroundTasks.delete(id);
      } else if (type === "result") {
        session.resultsSeen += 1;
        const named = commandsNamed(obj);
        const prompt = session.prompt;
        // The result of a command this session sent: its prompt or a live message.
        let own =
          (prompt !== null && named.includes(prompt.uuid)) ||
          named.some((uuid) => session.pending.has(uuid));
        if (prompt && (!prompt.ended || forCustody) && named.length > 0 && !own) {
          prompt.reported = true;
          return events?.length
            ? events.map((event) => foreignResultEvent(event, named))
            : [
                {
                  type: "status",
                  session_id: sessionId,
                  ts: nowIso(),
                  payload: { code: FOREIGN_RESULT },
                },
              ];
        }
        // Ownership follows the stream, never whether stdin is still open (#627).
        if (prompt && !prompt.ended) {
          if (named.includes(prompt.uuid)) prompt.ended = true;
          else if (named.length === 0 && !isSuccessResultFrame(obj)) {
            // An error naming no command ends the prompt: it is the prompt's own.
            prompt.ended = true;
            own = true;
          }
        }
        if (
          session.io &&
          own &&
          ((session.turnRefusedByRateLimit && isQuotaRefusedResult(obj)) ||
            isClaudeRefusalResultFrame(obj))
        )
          session.quotaRefused = true;
        // An unnamed result can end a native turn unless an identified prompt still awaits its own.
        if (own || (named.length === 0 && (!prompt?.reported || prompt.ended)))
          session.turnRefusedByRateLimit = false;
        for (const uuid of named) consumed(session, sessionId, uuid, "consumed", receipts);
      }
      if (receipts.length === 0) return events;
      return [...(events ?? []), ...receipts];
    },

    closeStdinOn(sessionId, obj) {
      const session = sessions.get(sessionId);
      return session ? shouldCloseStdin(session) : isResultFrame(obj);
    },

    message(sessionId, input) {
      const session = sessions.get(sessionId);
      if (!session?.io)
        return Promise.resolve({ outcome: "not_active", reason: "no_live_session" });
      const io = session.io;
      return new Promise<LiveMessageResult>((resolve) => {
        let timer: NodeJS.Timeout | null = null;
        const pending: Pending = {
          state: "sent",
          requestOutcome: null,
          announced: false,
          settle: (result) => {
            if (pending.requestOutcome !== null) return;
            pending.requestOutcome = result.outcome;
            if (timer) clearTimeout(timer);
            resolve(result);
          },
        };
        // Registered BEFORE the write: an echo that beats `queued` still correlates.
        session.pending.set(input.messageId, pending);
        timer = setTimeout(() => {
          pending.settle({ outcome: "delivery_unknown", reason: "response_timeout" });
          // The loop may already have read a result and be waiting for stdout
          // while the CLI waits for EOF. Recheck this run's remaining holds.
          if (session.resultsSeen > 0)
            session.closeStdinIf?.(
              () => sessions.get(sessionId) === session && shouldCloseStdin(session),
            );
        }, acceptDeadlineMs);
        try {
          io.write(userMessageFrame(input.text, input.messageId));
        } catch {
          pending.settle({ outcome: "delivery_unknown", reason: "transport_lost" });
        }
      });
    },

    async *stream(sessionId, promptUuid, events) {
      try {
        yield* events;
      } finally {
        const session = sessions.get(sessionId);
        // A later run's session under the same id is not this stream's to end.
        if (session && (session.prompt === null || session.prompt.uuid === promptUuid)) {
          loseTransport(session);
          sessions.delete(sessionId);
        }
      }
    },
  };
}
