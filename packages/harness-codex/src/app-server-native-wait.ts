import type { HarnessEvent } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import { asObject, type JsonObject } from "./app-server-protocol.js";
import { codexSystemError, observeCodexRootError } from "./app-server-threads.js";
import type { CodexParseState } from "./parse.js";

/** The declared range of Codex's `clock.sleep` tool (`duration_ms`, codex-cli 0.177.1). */
const CODEX_SLEEP_MAX_MS = 43_200_000;

type SleepWait = { turnId: string; itemId: string; durationMs: number };

type FrameTurns = {
  running: string | null | undefined;
  latest: string | null | undefined;
  /** Root systemError was bound to this turn, not to a later one. */
  systemError?: boolean;
};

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
 * Root turns in arrival order, used by all runs for failure attribution and
 * by exact runs for waits, controls and answers. The proven turn (`bind`) becomes this run's at its own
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
  private frames = new WeakMap<JsonObject, FrameTurns>();
  private boundaries = new WeakSet<JsonObject>();
  private readonly identifiedRoot = new WeakSet<JsonObject>();
  private readonly started = new Set<string>();
  private readonly open = new Map<string, SleepWait>();
  private readonly ended = new Set<string>();
  private pending: JsonObject[] | null = [];
  private anchor: string | null = null;
  private currentTurns: FrameTurns = { running: undefined, latest: undefined };
  private told: string | null | undefined;
  private freshApproval: string | null | undefined;
  private negative: JsonObject | null = null;
  private failureTurnId: string | null = null;
  private handback = false;
  private awaitingHandbackStart: string | null = null;

  get strictBoundaries(): boolean {
    return this.handback;
  }

  get bindingHandback(): boolean {
    return this.handback && this.pending !== null;
  }

  constructor(
    private readonly sessionId: string,
    /** Told the newest own turn (null: one without an id) before any event after it. */
    private readonly ownTurn?: (turnId: string | null) => void,
    private readonly parseState?: CodexParseState,
  ) {}

  /** Records one root notification; false is a previously seen start. */
  arrive(notification: JsonObject, identifiedRoot = false): boolean {
    if (identifiedRoot) this.identifiedRoot.add(notification);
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
    if (this.handback && (method === "turn/started" || method === "turn/completed")) {
      if (!turn || !this.identifiedRoot.has(notification)) return;
      if (this.awaitingHandbackStart !== null) {
        if (turn !== this.awaitingHandbackStart) return;
        this.started.add(turn);
        this.awaitingHandbackStart = null;
        // The correlated reply opened this turn. A delayed start is not a second transition.
        if (method === "turn/started") return;
      } else if (method === "turn/started" && (turn === this.anchor || turn === latest)) {
        // The start can already be buffered behind this retry's completion and its successor.
        return;
      }
    }
    if (
      method === "turn/started" &&
      (latest !== undefined || (turn !== null && turn === this.anchor))
    ) {
      this.currentTurns = { running: turn, latest: turn };
      this.negative = null;
      this.failureTurnId = this.identifiedRoot.has(notification) ? turn : null;
      if (this.parseState) this.parseState.rootFailure = undefined;
    } else if (
      method === "turn/completed" &&
      ((running !== undefined && (turn === null || turn === running)) ||
        (negative && turn !== null && turn === latest))
    ) {
      this.boundaries.add(notification);
      this.currentTurns = { ...this.currentTurns, running: undefined };
      if (completed && negative && (status === "failed" || !this.negative))
        this.negative = completed;
    } else if (codexSystemError(notification)) {
      this.recordSystemError(this.identifiedRoot.has(notification) ? this.failureTurnId : null);
    }
    if (
      method === "error" &&
      typeof latest === "string" &&
      typeof params?.["threadId"] === "string" &&
      params["turnId"] === latest
    )
      this.boundaries.add(notification);
    // Pre-reply frames reach here only after binding, in the same order as live frames.
    const errorTurn = method === "error" ? params?.["turnId"] : turn;
    if (
      this.parseState &&
      this.failureTurnId !== null &&
      this.identifiedRoot.has(notification) &&
      this.boundaries.has(notification) &&
      errorTurn === this.failureTurnId
    )
      observeCodexRootError(this.parseState, method, params);
    this.frames.set(notification, this.currentTurns);
  }

  /** Binds the proven turn (null when none is) once its start arrived. An
   * observer sees owned material at its original position, before later
   * completion or another turn advances the current identity. */
  bind(turnId: string | null, visit?: (notification: JsonObject) => void): void {
    this.anchor = turnId;
    this.freshApproval = undefined;
    for (const notification of this.pending ?? []) {
      this.record(notification);
      if (visit && this.acceptsAnswer(notification)) visit(notification);
    }
    this.pending = null;
    this.tell(turnId ?? undefined);
  }

  /** The next admitted physical send retires every authority of the preceding turn. */
  admitHandback(): void {
    const previous = this.currentTurns.latest;
    if (previous) this.started.add(previous);
    this.handback = true;
    this.pending = [];
    // Old frames may already be queued but not drained. Their arrival facts no longer own anything.
    this.frames = new WeakMap();
    this.boundaries = new WeakSet();
    this.freshApproval = undefined;
    this.currentTurns = { running: undefined, latest: undefined };
    this.failureTurnId = this.negative = this.awaitingHandbackStart = null;
    if (this.parseState) {
      this.parseState.rootFailure = undefined;
      this.parseState.lastAgentMessage = undefined;
    }
    this.tell(null);
  }

  /** The correlated reply can prove the turn even if the start notification is late or absent. */
  confirmHandback(
    turnId: string,
    visit: (notification: JsonObject) => void,
    started: () => void,
  ): void {
    const pending = this.pending ?? [];
    // A repeated start never entered pending. A start seen before the send cannot prove it.
    if (this.started.has(turnId) && !pending.some((frame) => this.isIdentifiedStart(frame, turnId)))
      throw new Error("Codex named a previous turn for its native authorization retry");
    this.anchor = this.awaitingHandbackStart = this.failureTurnId = turnId;
    this.currentTurns = { running: turnId, latest: turnId };
    this.pending = null;
    this.freshApproval = undefined;
    this.tell(turnId);
    started();
    for (const notification of pending) {
      // This buffer starts at the admitted write. A terminal thread status can
      // accompany a keyed error; the status alone never establishes a refusal.
      this.record(notification);
      if (this.acceptsBoundary(notification)) visit(notification);
    }
  }

  private isIdentifiedStart(frame: JsonObject, id: string): boolean {
    return (
      frame["method"] === "turn/started" &&
      asObject(asObject(frame["params"])?.["turn"])?.["id"] === id &&
      this.identifiedRoot.has(frame)
    );
  }

  /** The own turn running now: the only one a steer may reach. */
  current(): string | null {
    return this.currentTurns.running ?? null;
  }

  latest(): string | null {
    return this.currentTurns.latest ?? null;
  }

  /** A status without an identified turn closes control but proves no failure identity. */
  recordSystemError(observedTurn: string | null): void {
    if (observedTurn !== null && observedTurn !== this.failureTurnId) return;
    this.currentTurns = {
      ...this.currentTurns,
      running: undefined,
      systemError: this.currentTurns.systemError || observedTurn !== null,
    };
  }

  /** A thread-only fatal status may supply evidence only for the turn it observed. */
  failureTurn(requireTerminal = false): string | null {
    const id = this.failureTurnId;
    return !requireTerminal || this.currentTurns.systemError || this.negative?.["id"] === id
      ? id
      : null;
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
    if (this.bindingHandback) return false;
    if (method === "turn/started")
      return (
        this.boundaries.has(notification) &&
        (this.anchor === null || this.frames.get(notification)?.latest !== undefined)
      );
    if (method === "turn/completed")
      return (!this.handback && this.anchor === null) || this.boundaries.has(notification);
    if (method === "error") return this.boundaries.has(notification);
    return true;
  }

  /** Answer material must name the own root turn running when it arrived. */
  acceptsAnswer(notification: JsonObject): boolean {
    const params = asObject(notification["params"]);
    const turnId = params?.["turnId"];
    return (
      typeof params?.["threadId"] === "string" &&
      typeof turnId === "string" &&
      this.frames.get(notification)?.running === turnId
    );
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
