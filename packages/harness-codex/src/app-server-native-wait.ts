import type { HarnessEvent } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import { asObject, type JsonObject } from "./app-server-protocol.js";
import { observeCodexRootError } from "./app-server-threads.js";
import type { CodexParseState } from "./parse.js";

/** The declared range of Codex's `clock.sleep` tool (`duration_ms`, codex-cli 0.177.1). */
const CODEX_SLEEP_MAX_MS = 43_200_000;

type SleepWait = { turnId: string; itemId: string; durationMs: number };

type FrameTurns = { running: string | null | undefined; latest: string | null | undefined };

/**
 * A ROOT turn's native sleep frame and its identity, from the v2 `item/started`
 * / `item/completed` whose item is `{type: "sleep", id, durationMs}` (codex-cli
 * 0.177.1; the notification carries `threadId`/`turnId`); `durationMs` is null
 * outside the tool's range. Ordinary and Persistent turns report sleeps alike,
 * so a sleep is never evidence of a reasoning mode.
 */
function sleepFrame(notification: JsonObject) {
  const method = notification["method"];
  const phase =
    method === "item/started" ? "started" : method === "item/completed" ? "completed" : null;
  if (!phase) return null;
  const params = asObject(notification["params"]);
  const item = asObject(params?.["item"]);
  if (item?.["type"] !== "sleep") return null;
  const itemId = item["id"];
  const turnId = params?.["turnId"];
  const declared = item["durationMs"];
  if (
    typeof itemId !== "string" ||
    !itemId ||
    typeof turnId !== "string" ||
    !turnId ||
    typeof params?.["threadId"] !== "string"
  )
    return null;
  const durationMs =
    typeof declared === "number" &&
    Number.isSafeInteger(declared) &&
    declared >= 1 &&
    declared <= CODEX_SLEEP_MAX_MS
      ? declared
      : null;
  return { phase, turnId, itemId, durationMs };
}

/** One phase of a wait; the wait id names its turn, since item ids may repeat. */
function sleepEvent(
  sessionId: string,
  phase: "started" | "completed",
  wait: SleepWait,
): HarnessEvent {
  return {
    type: "status",
    session_id: sessionId,
    ts: nowIso(),
    text: `native sleep ${phase} (${wait.durationMs} ms)`,
    native_wait: {
      kind: "sleep",
      item_id: `${wait.turnId}/${wait.itemId}`,
      duration_ms: wait.durationMs,
      phase,
    },
    payload: { item_id: wait.itemId, native_turn_id: wait.turnId },
  };
}

/**
 * An exact-mode run's own root turns, decided in arrival order (the order the
 * run drains its queue). The proven turn (`bind`) becomes this run's at its own
 * `turn/started`; a root turn that starts after it (a goal continuation, an
 * authorized retry) supersedes it, and a root `turn/completed` of the running
 * turn, or one naming none, ends it. A turn starts once: a repeated
 * `turn/started` of an id that already started (a late duplicate, or a turn
 * that started before the proven one) changes nothing. Without a proven turn (a
 * resumed thread whose turn/start reply named none) no turn is this run's. A
 * frame counts only for the turn running where it arrived: never before its
 * turn's start, nor for an earlier, completed or superseded turn; frames of the
 * proven turn that arrived before the turn/start reply still count.
 *
 * A counted sleep is the typed `native_wait` the inactivity watchdog pauses for
 * until its item completes, its turn completes or is superseded, whichever
 * comes first; each completion reports the length its start declared, also
 * when the item reports none. A repeated frame, and any frame of a wait that
 * ended or did not count, changes nothing.
 */
export class CodexExactTurns {
  private readonly frames = new WeakMap<JsonObject, FrameTurns>();
  private readonly boundaries = new WeakSet<JsonObject>();
  private readonly started = new Set<string>();
  private readonly open = new Map<string, SleepWait>();
  private readonly ended = new Set<string>();
  private pending: JsonObject[] | null = [];
  private anchor: string | null = null;
  private currentTurns: FrameTurns = { running: undefined, latest: undefined };
  private told: string | null | undefined;
  private freshApproval: string | null | undefined;
  private negative: JsonObject | null = null;

  constructor(
    private readonly sessionId: string,
    /** Told the newest own turn (null: one without an id) before any event after it. */
    private readonly ownTurn?: (turnId: string | null) => void,
    private readonly parseState?: CodexParseState,
  ) {}

  /** Records one root notification; false is a previously seen start. */
  arrive(notification: JsonObject, identifiedRoot = false): boolean {
    const method = notification["method"];
    const turn = asObject(asObject(notification["params"])?.["turn"])?.["id"];
    if (method === "turn/started") {
      if (typeof turn === "string" && turn) {
        if (this.started.has(turn)) return false;
        this.started.add(turn);
      }
      this.freshApproval =
        this.freshApproval === null && identifiedRoot && typeof turn === "string" && turn
          ? turn
          : undefined;
      this.boundaries.add(notification);
    } else if (method === "turn/completed" && (!turn || turn === this.freshApproval)) {
      this.freshApproval = undefined;
    }
    if (this.pending) this.pending.push(notification);
    else this.record(notification);
    return true;
  }

  private record(notification: JsonObject): void {
    const method = notification["method"];
    const params = asObject(notification["params"]);
    const completed = asObject(params?.["turn"]);
    const id = completed?.["id"];
    const turn = typeof id === "string" && id ? id : null;
    const status = completed?.["status"];
    const negative = status === "failed" || status === "interrupted";
    const { running, latest } = this.currentTurns;
    if (
      method === "turn/started" &&
      (latest !== undefined || (turn !== null && turn === this.anchor))
    ) {
      this.currentTurns = { running: turn, latest: turn };
      this.negative = null;
    } else if (
      method === "turn/completed" &&
      ((running !== undefined && (turn === null || turn === running)) ||
        (negative && turn !== null && turn === latest))
    ) {
      this.boundaries.add(notification);
      this.currentTurns = { running: undefined, latest };
      if (completed && negative && (status === "failed" || !this.negative))
        this.negative = completed;
    } else if (
      method === "thread/status/changed" &&
      asObject(params?.["status"])?.["type"] === "systemError"
    ) {
      this.currentTurns = { running: undefined, latest };
    }
    if (
      method === "error" &&
      typeof latest === "string" &&
      typeof params?.["threadId"] === "string" &&
      params["turnId"] === latest
    )
      this.boundaries.add(notification);
    // Pre-reply frames reach here only after binding, in the same order as live frames.
    if (
      this.parseState &&
      this.boundaries.has(notification) &&
      this.currentTurns.latest !== undefined
    )
      observeCodexRootError(this.parseState, method, params, true);
    this.frames.set(notification, this.currentTurns);
  }

  /** Binds the proven turn (null when none is) once its start arrived; later
   * own turns are told as the run drains their starts, so telling never runs ahead. */
  bind(turnId: string | null): void {
    this.anchor = turnId;
    this.freshApproval = undefined;
    for (const notification of this.pending ?? []) this.record(notification);
    this.pending = null;
    this.tell(turnId ?? undefined);
  }

  /** The own turn running now: the only one a steer may reach. */
  current(): string | null {
    return this.currentTurns.running ?? null;
  }

  latest(): string | null {
    return this.currentTurns.latest ?? null;
  }

  /** The first identified start after dispatch on a fresh thread may ask for an
   * approval while turn/start itself is still waiting for that answer. This
   * identity is for the approval channel, never for steering or mode evidence. */
  admitFreshApproval(): void {
    if (this.pending) this.freshApproval = null;
  }

  approvalTurn(): string | null {
    return this.freshApproval ?? this.current();
  }

  failure(): JsonObject | null {
    return this.negative;
  }

  /** Own starts and completions affect finality; root errors must name the latest own turn.
   * Without a proven anchor, retain the existing lifecycle fallback, never failure evidence. */
  acceptsBoundary(notification: JsonObject): boolean {
    const method = notification["method"];
    if (method === "turn/started")
      return (
        this.boundaries.has(notification) &&
        (this.anchor === null || this.frames.get(notification)?.latest !== undefined)
      );
    if (method === "turn/completed")
      return this.anchor === null || this.boundaries.has(notification);
    if (method === "error") return this.boundaries.has(notification);
    return true;
  }

  /** Maps one drained root sleep frame; null leaves it to the next mapper. */
  waitEvents(notification: JsonObject): HarnessEvent[] | null {
    const frame = sleepFrame(notification);
    if (!frame) return null;
    const key = `${frame.turnId}\u0000${frame.itemId}`;
    if (this.ended.has(key)) return [];
    const wait = this.open.get(key);
    if (frame.phase === "completed") {
      this.ended.add(key);
      return wait ? this.end([wait]) : null;
    }
    if (wait) return [];
    const { turnId, itemId, durationMs } = frame;
    if (durationMs === null || this.frames.get(notification)?.running !== turnId) {
      this.ended.add(key);
      return null;
    }
    this.open.set(key, { turnId, itemId, durationMs });
    return [sleepEvent(this.sessionId, "started", { turnId, itemId, durationMs })];
  }

  /** A drained root turn transition: tells the newest own turn, then ends the
   * waits of every turn no longer running. */
  drained(notification: JsonObject): HarnessEvent[] {
    const method = notification["method"];
    const frame = this.frames.get(notification);
    if (
      !frame ||
      (method !== "turn/started" &&
        method !== "turn/completed" &&
        method !== "thread/status/changed")
    )
      return [];
    const { running, latest } = frame;
    this.tell(latest);
    return this.end([...this.open.values()].filter((wait) => wait.turnId !== running));
  }

  /** After process drain, publish the newest arrived identity before any terminal
   * decoration. No sleep can still be running in this stream. */
  finish(): HarnessEvent[] {
    this.tell(this.currentTurns.latest);
    return this.end([...this.open.values()]);
  }

  private end(waits: SleepWait[]): HarnessEvent[] {
    return waits.map((wait) => {
      const key = `${wait.turnId}\u0000${wait.itemId}`;
      this.open.delete(key);
      this.ended.add(key);
      return sleepEvent(this.sessionId, "completed", wait);
    });
  }

  private tell(turn: string | null | undefined): void {
    if (turn === undefined || turn === this.told) return;
    this.told = turn;
    this.ownTurn?.(turn);
  }
}
