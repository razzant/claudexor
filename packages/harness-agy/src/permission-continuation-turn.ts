import type { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { StreamEcho, nowIso } from "@claudexor/util";
import { assertProcessingBindingCurrent } from "@claudexor/core";
import type { AgyOwnInputWatch } from "./own-input.js";
import { createAgyNativeCompletion } from "./native-completion.js";
import { createAgyTurnParser, parseAgyUsage, refusedActionsNote } from "./parse.js";

export type AgyProcessLaunch = {
  args: string[];
  input: string;
  spec: HarnessRunSpec;
  parseEvent: (obj: unknown, sessionId: string) => HarnessEvent[] | null;
  observeStderr: (text: string) => void;
  parseStderrFailure: (tail: string, sessionId: string) => HarnessEvent | null;
  /** Set only for an in-call continuation: the launcher runs it right before
   * spawn, after its own async preparation (`runCliHarness` `beforeSpawn`). */
  beforeSpawn?: () => void;
};

export type AgyUsage = NonNullable<HarnessEvent["usage"]>;

export type AgyUsageStore = {
  get: (profileId: string, conversationId: string) => AgyUsage | null;
  set: (profileId: string, conversationId: string, usage: AgyUsage) => void;
};

/** Bounded in-memory cumulative usage baseline per `(profileId, conversationId)` for separate resumes. */
export function createAgyUsageStore(maxEntries = 256): AgyUsageStore {
  const entries = new Map<string, AgyUsage>();
  const key = (profileId: string, conversationId: string) => `${profileId}\0${conversationId}`;
  return {
    get: (profileId, conversationId) => entries.get(key(profileId, conversationId)) ?? null,
    set: (profileId, conversationId, usage) => {
      const k = key(profileId, conversationId);
      entries.delete(k);
      entries.set(k, { ...usage });
      if (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
    },
  };
}

export type AgyTurnOptions = {
  ownInput?: AgyOwnInputWatch;
  turnIndex: number;
  spec: HarnessRunSpec;
  args: readonly string[];
  input: string;
  stopSignals: readonly AbortSignal[];
  launch: (process: AgyProcessLaunch) => AsyncIterable<HarnessEvent>;
  expectedConversation: string | null;
  requestedConversation: string | null;
  previousUsage: AgyUsage | null;
  priorRefused: readonly string[];
  speechKey: string | null;
};

export type AgyTurnOutcome = {
  completed: HarnessEvent | null;
  ownAborted: boolean;
  confirmed: boolean;
  mismatch: string | null;
  sawUnconfirmedOutput: boolean;
  reportedConversation: string | null;
  seenFrameConversation: string | null;
  cut: HarnessEvent | null;
  rateLimited: boolean;
  notRetryable: boolean;
  independentTerminal: boolean;
  confirmedUsage: AgyUsage | null;
  /** The model the `init` that confirmed this turn's conversation reported. */
  observedModel: string | null;
  toolCalls: number;
  wrote: boolean;
  abandonSpeech: (reasonText: string) => Generator<HarnessEvent>;
  flushEvidence: () => Generator<HarnessEvent>;
};

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function nestedConversationId(parent: Record<string, unknown>, key: string): unknown {
  const child = parent[key];
  return child !== null && typeof child === "object" && !Array.isArray(child)
    ? (child as Record<string, unknown>)["conversation_id"]
    : null;
}

/** Collect every distinct non-empty conversation id carried by a parsed frame (outer and nested). */
function frameConversationIds(obj: unknown): string[] {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  const r = obj as Record<string, unknown>;
  const ids: string[] = [];
  for (const raw of [
    r["conversation_id"],
    nestedConversationId(r, "init"),
    nestedConversationId(r, "step_update"),
    nestedConversationId(r, "result"),
  ]) {
    const id = nonEmptyString(raw);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

const USAGE_KEYS = ["input_tokens", "output_tokens", "cached_input_tokens"] as const;
type AgyUsageKey = (typeof USAGE_KEYS)[number];

const isNonNegativeCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Continued usage is cumulative (1.5.25). For each counter subtract a
 * monotonic confirmed baseline, else use its reliable step sum or omit it. */
function resolveResumedUsage(
  current: AgyUsage,
  previous: AgyUsage | null,
  stepTotal: AgyUsage | null,
): { usage: AgyUsage | null; unknownKeys: AgyUsageKey[] } {
  const out: AgyUsage = {};
  const unknownKeys: AgyUsageKey[] = [];
  for (const key of USAGE_KEYS) {
    const now = current[key];
    if (!isNonNegativeCount(now)) continue;
    const prev = previous?.[key];
    if (isNonNegativeCount(prev) && now >= prev) {
      out[key] = now - prev;
      continue;
    }
    const step = stepTotal?.[key];
    if (isNonNegativeCount(step) && step <= now) {
      out[key] = step;
      continue;
    }
    unknownKeys.push(key);
  }
  return { usage: Object.keys(out).length > 0 ? out : null, unknownKeys };
}

function recordStepUsage(obj: unknown, byIndex: Map<number, AgyUsage>, extra: AgyUsage[]): void {
  if (!obj || typeof obj !== "object") return;
  const r = obj as Record<string, unknown>;
  if (r["event"] !== "step_update" || !r["step_update"] || typeof r["step_update"] !== "object")
    return;
  const step = r["step_update"] as Record<string, unknown>;
  const usage = parseAgyUsage(step["usage"]);
  const hasIndex = typeof step["step_index"] === "number" && Number.isInteger(step["step_index"]);
  if (usage) {
    if (hasIndex) byIndex.set(step["step_index"] as number, usage);
    else extra.push(usage);
    return;
  }
  // A finished agent_response step without usage makes per-step sums for this turn incomplete.
  if (step["step_type"] === "agent_response" && step["state"] === "DONE") {
    if (hasIndex) {
      if (!byIndex.has(step["step_index"] as number)) byIndex.set(step["step_index"] as number, {});
    } else {
      extra.push({});
    }
  }
}

function sumStepUsages(
  byIndex: Map<number, AgyUsage>,
  extra: readonly AgyUsage[],
): AgyUsage | null {
  const items = [...byIndex.values(), ...extra];
  if (items.length === 0) return null;
  const out: AgyUsage = {};
  for (const key of USAGE_KEYS) {
    let total = 0;
    let complete = true;
    for (const item of items) {
      const value = item[key];
      if (!isNonNegativeCount(value)) {
        complete = false;
        break;
      }
      total += value;
    }
    if (complete) out[key] = total;
  }
  return Object.keys(out).length > 0 ? out : null;
}

const isVendorOutputEvent = (ev: HarnessEvent, fromVendorFrame: WeakSet<HarnessEvent>): boolean =>
  fromVendorFrame.has(ev) ||
  ev.type === "message" ||
  ev.type === "tool_call" ||
  ev.type === "tool_result" ||
  ev.type === "file_change" ||
  ev.type === "thinking" ||
  (ev.type === "error" &&
    (Boolean(ev.permission_denial) ||
      Boolean(ev.request_refusal) ||
      ev.payload?.own_input_unread === true ||
      Boolean(ev.payload?.["vendor_failure"])));

/** Per-turn speech keying and exact-echo tracking for review transcripts. */
class TurnSpeechProjection {
  private readonly echo: StreamEcho | null;
  private completedKey = false;
  private emittedFragment = false;
  private readonly evidence: HarnessEvent[] = [];

  constructor(
    private readonly key: string | null,
    private readonly sessionId: string,
  ) {
    this.echo = key ? new StreamEcho() : null;
  }

  interrupt(): void {
    this.echo?.interrupt();
  }

  projectMessage(
    ev: HarnessEvent,
    priorRefused: readonly string[],
    turnIndex: number,
  ): { events: HarnessEvent[]; wroteDelta: boolean } {
    if (ev.payload?.["non_success_result"] === true && this.key) {
      this.evidence.push(ev);
      return { events: [], wroteDelta: false };
    }
    if (ev.payload?.["delta"] === true) {
      const wroteDelta = Boolean(ev.text?.trim());
      if (this.echo && typeof ev.text === "string" && ev.text.length > 0)
        this.echo.fragment(ev.text);
      if (this.key) this.emittedFragment = true;
      return {
        events: [this.key ? { ...ev, speech: { key: this.key, op: "fragment" } } : ev],
        wroteDelta,
      };
    }
    if (ev.final === true) {
      const speech = this.completeSpeech(ev, true);
      if (priorRefused.length > 0) {
        const currentRefused = Array.isArray(ev.payload?.["refused_actions"])
          ? (ev.payload["refused_actions"] as string[])
          : [];
        return {
          events: [
            refusedActionsNote(
              ev.session_id,
              ev.ts,
              priorRefused,
              "the model answered in a continued turn",
              { continuations: turnIndex },
            ),
            {
              ...ev,
              ...(speech ? { speech } : {}),
              payload: {
                ...ev.payload,
                refused_actions: [...new Set([...priorRefused, ...currentRefused])],
              },
            },
          ],
          wroteDelta: false,
        };
      }
      return { events: [speech ? { ...ev, speech } : ev], wroteDelta: false };
    }
    return { events: [ev], wroteDelta: false };
  }

  *abandon(text: string): Generator<HarnessEvent> {
    if (!this.key) {
      yield* this.evidence;
      return;
    }
    for (const ev of this.evidence) yield { ...ev, speech: { key: this.key, op: "fragment" } };
    if (this.emittedFragment || this.evidence.length > 0) {
      yield {
        type: "status",
        session_id: this.sessionId,
        ts: nowIso(),
        text,
        speech: { key: this.key, op: "abandoned" },
        payload: { code: "speech_abandoned" },
      };
    }
  }

  *flushEvidence(): Generator<HarnessEvent> {
    for (const ev of this.evidence) {
      const speech = this.completeSpeech(ev, false);
      yield speech ? { ...ev, speech } : ev;
    }
  }

  private completeSpeech(ev: HarnessEvent, final: boolean): HarnessEvent["speech"] {
    if (
      !this.echo ||
      this.completedKey ||
      typeof ev.text !== "string" ||
      ev.text.length === 0 ||
      this.echo.complete(ev.text, { buffered: ev.payload?.["buffered"] === true, final }) === null
    ) {
      return undefined;
    }
    this.completedKey = true;
    return { key: this.key!, op: "complete" };
  }
}

/** Run ONE vendor process through its parser and native completion, projecting
 * its events (except `completed`) and returning the turn's typed outcome. */
export async function* runAgyTurn(
  options: AgyTurnOptions,
): AsyncGenerator<HarnessEvent, AgyTurnOutcome> {
  const { turnIndex, spec, expectedConversation, requestedConversation } = options;
  const isContinuation = turnIndex > 0;
  const expected = isContinuation ? expectedConversation : requestedConversation;
  const isResumed = isContinuation || requestedConversation !== null;
  const own = new AbortController();
  const processSpec: HarnessRunSpec = {
    ...spec,
    extra: {
      ...spec.extra,
      abortSignal: AbortSignal.any([...options.stopSignals, own.signal]),
    },
  };
  const completion = createAgyNativeCompletion();
  const speech = new TurnSpeechProjection(options.speechKey, spec.session_id);
  const rawParse = createAgyTurnParser();
  const observeInput = options.ownInput?.turn();
  const fromVendorFrame = new WeakSet<HarnessEvent>();
  const stepUsagesByIndex = new Map<number, AgyUsage>();
  const unindexedStepUsages: AgyUsage[] = [];

  let completed: HarnessEvent | null = null;
  let cut: HarnessEvent | null = null;
  let notRetryable = false;
  let rateLimited = false;
  // One irreversible conversation identity state per process: once rejected
  // (mismatch, conflict, or premature vendor output), no later `init` can confirm it.
  let identity: "pending" | "confirmed" | "rejected" = expected !== null ? "pending" : "confirmed";
  let mismatch: string | null = null;
  let reportedConversation: string | null = null;
  let seenFrameConversation: string | null = null;
  let unconfirmedReported = false;
  let sawUnconfirmedOutput = false;
  let independentTerminal = false;
  let confirmedUsage: AgyUsage | null = null;
  let observedModel: string | null = null;
  let toolCalls = 0;
  let wrote = false;

  const rejectIdentity = (badId: string | null): void => {
    if (badId !== null && mismatch === null) mismatch = badId;
    identity = "rejected";
    own.abort();
  };

  const parseEvent = (obj: unknown, sessionId: string): HarnessEvent[] | null => {
    const parsed = rawParse(obj, sessionId);
    if (parsed === null) return null;
    const frameIds = frameConversationIds(obj);
    for (const ev of parsed) fromVendorFrame.add(ev);
    if (frameIds.length > 0) {
      let anchor = expected ?? seenFrameConversation;
      for (const frameId of frameIds) {
        if (anchor === null) {
          seenFrameConversation = frameId;
          anchor = frameId;
        } else if (frameId !== anchor) {
          rejectIdentity(frameId);
          break;
        }
      }
    }
    if (identity === "confirmed") observeInput?.(obj);
    if (identity !== "rejected") recordStepUsage(obj, stepUsagesByIndex, unindexedStepUsages);
    return parsed;
  };

  const stream = options.launch({
    args: [...options.args],
    input: options.input,
    spec: processSpec,
    parseEvent,
    observeStderr: completion.observeStderr,
    parseStderrFailure: completion.parseStderrFailure,
    // Admission preceded the launcher's async preparation: recheck the binding at spawn.
    ...(isContinuation ? { beforeSpawn: () => assertProcessingBindingCurrent(spec) } : {}),
  });

  const settled = completion.wrap(stream);
  for await (const ev of options.ownInput?.settle(settled) ?? settled) {
    if (ev.type === "completed") {
      completed = ev;
      continue;
    }
    if (ev.type === "started") {
      const reported = nonEmptyString(ev.payload?.["native_session_id"]);
      if (expected !== null) {
        if (
          identity === "pending" &&
          reported === expected &&
          mismatch === null &&
          !sawUnconfirmedOutput
        ) {
          identity = "confirmed";
          reportedConversation = expected;
          observedModel = nonEmptyString(ev.observed_model);
          speech.interrupt();
          yield isContinuation
            ? {
                ...ev,
                type: "status",
                text: `agy continuation ${turnIndex} resumed conversation ${expected}`,
                payload: {
                  code: "native_turn_started",
                  turn: turnIndex + 1,
                  continuation: turnIndex,
                  native_session_id: expected,
                  reason: "agy_permission_continuation",
                },
              }
            : ev;
        } else {
          const bad = reported !== expected ? (reported ?? "none") : null;
          rejectIdentity(bad);
          if (isContinuation && !unconfirmedReported) {
            unconfirmedReported = true;
            const { observed_model: _model, observed_model_catalog_match: _match, ...rest } = ev;
            yield {
              ...rest,
              type: "status",
              text:
                mismatch !== null
                  ? `agy continuation ${turnIndex} reported conversation ${mismatch}, not ${expected}; it was stopped`
                  : `agy continuation ${turnIndex} emitted frames before confirming conversation ${expected}; it was stopped`,
              payload: {
                code:
                  mismatch !== null
                    ? "agy_permission_continuation_mismatch"
                    : "agy_permission_continuation_unconfirmed",
                continuation: turnIndex,
                native_session_id: mismatch ?? reported,
              },
            };
          }
        }
        continue;
      }
      if (identity === "confirmed") {
        const anchor: string | null = reportedConversation ?? seenFrameConversation;
        if (reported !== null && anchor !== null && reported !== anchor) {
          rejectIdentity(reported);
        } else {
          if (reportedConversation === null) reportedConversation = reported;
          if (seenFrameConversation === null) seenFrameConversation = reported;
          observedModel ??= nonEmptyString(ev.observed_model);
          speech.interrupt();
          yield ev;
        }
        continue;
      }
      // Fresh turn already rejected by a conflicting frame before `init`: ignore `started`.
      continue;
    }
    if (identity !== "confirmed" || mismatch !== null) {
      if (ev.type === "usage" && ev.usage) {
        // Unconfirmed or mismatched conversation: emit raw spend, never subtract or update baseline.
        yield ev;
        continue;
      }
      if (
        mismatch === null &&
        !sawUnconfirmedOutput &&
        ev.type === "message" &&
        ev.payload?.["non_success_result"] === true
      ) {
        continue;
      }
      if (
        mismatch === null &&
        ev.type === "error" &&
        (Boolean(ev.rate_limit) ||
          (!sawUnconfirmedOutput &&
            (Boolean(ev.request_refusal) ||
              (Boolean(ev.payload?.["vendor_failure"]) && !ev.permission_denial))))
      ) {
        if (ev.rate_limit) rateLimited = true;
        independentTerminal = true;
        yield ev;
        continue;
      }
      if (isVendorOutputEvent(ev, fromVendorFrame)) {
        sawUnconfirmedOutput = true;
        rejectIdentity(null);
        if (isContinuation && !unconfirmedReported) {
          unconfirmedReported = true;
          yield {
            type: "status",
            session_id: spec.session_id,
            ts: ev.ts,
            text:
              mismatch !== null
                ? `agy continuation ${turnIndex} reported conversation ${mismatch}, not ${expected}; it was stopped`
                : `agy continuation ${turnIndex} emitted frames before confirming conversation ${expected}; it was stopped`,
            payload: {
              code:
                mismatch !== null
                  ? "agy_permission_continuation_mismatch"
                  : "agy_permission_continuation_unconfirmed",
              continuation: turnIndex,
              native_session_id: mismatch,
            },
          };
        }
        continue;
      }
      // Preserve runloop process/cleanup errors (spawn_failed, termination_unconfirmed, etc.).
      yield ev;
      continue;
    }
    if (ev.type === "error" && (ev.permission_denial || ev.payload?.own_input_unread === true)) {
      cut = ev;
      if (ev.rate_limit) rateLimited = true;
      continue;
    }
    if (ev.rate_limit) rateLimited = true;
    if (ev.request_refusal) notRetryable = true;
    if (ev.type === "usage" && ev.usage) {
      speech.interrupt();
      confirmedUsage = ev.usage;
      if (!isResumed) {
        yield ev;
      } else {
        const stepTotal = sumStepUsages(stepUsagesByIndex, unindexedStepUsages);
        const { usage, unknownKeys } = resolveResumedUsage(
          ev.usage,
          options.previousUsage,
          stepTotal,
        );
        if (usage !== null) {
          yield { ...ev, usage };
        }
        if (unknownKeys.length > 0) {
          // Resumed conversation with cumulative counter(s) lacking a confirmed baseline or
          // reliable per-step total: never bill cumulative spend as new and never fabricate zero.
          yield {
            type: "status",
            session_id: ev.session_id,
            ts: ev.ts,
            text:
              usage !== null
                ? `agy resumed conversation reported cumulative usage without a confirmed baseline or per-step usage for ${unknownKeys.join(", ")}; those counters are unknown`
                : "agy resumed conversation reported cumulative usage without a confirmed baseline or per-step usage; current-turn usage is unknown",
            payload: {
              code: "agy_resumed_usage_cumulative_unbaselined",
              ...(reportedConversation ? { native_session_id: reportedConversation } : {}),
              unknown_fields: unknownKeys,
              cumulative_usage: ev.usage,
            },
          };
        }
      }
      continue;
    }
    if (ev.type === "tool_call") toolCalls += 1;
    if (ev.type !== "message" || ev.payload?.["auth_switched"] === true) {
      speech.interrupt();
      yield ev;
      continue;
    }
    const projected = speech.projectMessage(ev, options.priorRefused, turnIndex);
    if (projected.wroteDelta) wrote = true;
    yield* projected.events;
  }

  if (identity === "confirmed" && reportedConversation)
    options.ownInput?.confirmConversation(reportedConversation);
  return {
    completed,
    ownAborted: own.signal.aborted,
    confirmed: identity === "confirmed",
    mismatch,
    sawUnconfirmedOutput,
    reportedConversation,
    seenFrameConversation,
    cut,
    rateLimited,
    notRetryable,
    independentTerminal,
    confirmedUsage,
    observedModel,
    toolCalls,
    wrote,
    abandonSpeech: (reasonText) => speech.abandon(reasonText),
    flushEvidence: () => speech.flushEvidence(),
  };
}
