import type { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import { asObject, type JsonObject } from "./app-server-protocol.js";
import { CodexExactTurns } from "./app-server-native-wait.js";
import {
  codexSystemError,
  codexTeardownFailed,
  codexTerminalEvents,
  ownsNotification,
} from "./app-server-threads.js";
import type { CodexParseState } from "./parse.js";

/** Status code of the observed Codex compaction (a disclosure, never a control). */
const CODEX_CONTEXT_COMPACTION_CODE = "context_compaction_completed";

const nonEmpty = (value: unknown): string | null =>
  typeof value === "string" && value ? value : null;

const workFrame = (method: unknown) =>
  method === "item/started" || method === "item/completed" || method === "turn/plan/updated";

/**
 * The ROOT thread's completed history compaction, from the non-deprecated v2
 * `item/completed` whose `item.type` is `contextCompaction` (codex-cli 0.169
 * and 0.174 app-server schema: the item is `{type, id}` and the notification
 * carries `threadId`/`turnId`). The item says THAT the history was compacted,
 * not what it freed, so trigger and token counts stay null; the deprecated
 * `thread/compacted` alias is left unmapped to avoid a second row.
 *
 * It rides a `status` event carrying the typed `context` signal. The
 * inactivity watchdog counts only a `context`-typed completion as progress, so
 * the observation reaches the journal and the timeline without changing any
 * decision made before it was mapped (it used to be a dropped frame). Callers
 * hand only root-thread notifications here; sub-agent threads keep their
 * former mapping. `seen` is the run's own set: a repeated (turn, item) pair
 * yields no second row.
 */
function codexCompactionEvents(
  notification: JsonObject,
  sessionId: string,
  seen: Set<string>,
  /** True only for a turn of this run's own work (see CodexCompactionObserver). */
  ownTurn: (turnId: string) => boolean,
): HarnessEvent[] | null {
  if (notification["method"] !== "item/completed") return null;
  const params = asObject(notification["params"]);
  const item = asObject(params?.["item"]);
  if (item?.["type"] !== "contextCompaction") return null;
  // v2 requires all three; a frame without explicit identity stays unrecognized.
  const itemId = nonEmpty(item["id"]);
  const turnId = nonEmpty(params?.["turnId"]);
  if (!itemId || !turnId || !nonEmpty(params?.["threadId"])) return null;
  if (!ownTurn(turnId)) return null;
  const key = `${turnId}\u0000${itemId}`;
  if (seen.has(key)) return [];
  seen.add(key);
  return [
    {
      type: "status",
      session_id: sessionId,
      ts: nowIso(),
      text: "context compaction completed",
      context: {
        kind: "compaction_completed",
        cause: "unknown",
        native_code: null,
        trigger: null,
        pre_tokens: null,
      },
      payload: { code: CODEX_CONTEXT_COMPACTION_CODE, item_id: itemId, native_turn_id: turnId },
    },
  ];
}

/**
 * One run's observer. This run's work is the turn that `turn/start` confirmed
 * (the anchor) and every root turn that started after it on the stream: goal
 * continuations. A turn that started earlier, or whose start this connection
 * never saw (a resumed thread's turn already in flight), is not this run's.
 * Root `turn/started` frames are recorded in arrival order, which is the
 * queue order the run drains, so the anchor can be bound after the frames
 * that precede it have arrived. Only an exact reasoning mode's run also maps
 * native sleeps; it decides them, its steer target and its newest own turn in
 * strict arrival order from a turn/start reply or fresh thread that proved its
 * turn (CodexExactTurns). An ordinary run leaves sleep items unmapped.
 */
export class CodexCompactionObserver {
  private readonly seen = new Set<string>();
  private readonly started: string[] = [];
  private anchorTurn: string | null = null;
  private readonly sessionId: string;
  private readonly turns: CodexExactTurns;
  private readonly exact: CodexExactTurns | null;
  private readonly recovering: boolean;

  constructor(
    spec: Pick<HarnessRunSpec, "session_id" | "reasoning_mode" | "extra">,
    ownTurn: ((turnId: string | null) => void) | undefined,
    private readonly parseState: CodexParseState,
  ) {
    this.sessionId = spec.session_id;
    this.recovering = typeof spec.extra["observeRecoverySend"] === "function";
    this.turns = new CodexExactTurns(
      spec.session_id,
      spec.reasoning_mode ? ownTurn : undefined,
      parseState,
    );
    this.exact = spec.reasoning_mode ? this.turns : null;
  }

  /** Records a root notification, then visits its live consumers if applicable. */
  observeArrival(
    notification: JsonObject,
    rootThreadId: string | null,
    visit: (notification: JsonObject) => void,
  ): void {
    const params = asObject(notification["params"]);
    if (!ownsNotification(params, rootThreadId)) return;
    const method = notification["method"];
    if (
      this.exact ||
      this.handedBack ||
      (this.recovering && workFrame(method)) ||
      method === "turn/started" ||
      method === "turn/completed" ||
      method === "error" ||
      method === "thread/status/changed"
    ) {
      const accepted = this.turns.arrive(notification, params?.["threadId"] === rootThreadId);
      if ((this.exact || this.handedBack) && !accepted) return;
    }
    if (method === "turn/started") {
      const turnId = nonEmpty(asObject(params?.["turn"])?.["id"]);
      if (turnId) this.started.push(turnId);
    }
    if (this.acceptsBoundary(notification) || codexSystemError(notification)) visit(notification);
  }

  /** Binds this run's turn (`native_turn_id` of the started event) and returns
   * the event unchanged; an exact run binds it only when `confirmed` proved it. */
  anchor(
    started: HarnessEvent,
    confirmed: boolean,
    review: (notification: JsonObject) => void,
  ): HarnessEvent {
    this.anchorTurn =
      !this.exact || confirmed ? nonEmpty(started.payload?.["native_turn_id"]) : null;
    this.turns.bind(confirmed ? this.anchorTurn : null, this.exact ? review : undefined);
    return started;
  }

  /** Maps one drained root notification; null leaves it to the next mapper. */
  events(notification: JsonObject): HarnessEvent[] | null {
    const mapped = this.compactions(notification) ?? this.exact?.waitEvents(notification);
    if (mapped) return mapped;
    // The queue can predate the start reply. During recovery only work of the
    // root turn running at arrival can justify continuing a disconnected send.
    if (
      this.recovering &&
      workFrame(notification["method"]) &&
      !this.turns.acceptsAnswer(notification)
    )
      return [];
    return null;
  }

  /** An exact run's waits ended by a drained root turn transition. */
  drained(notification: JsonObject, rootThreadId: string | null): HarnessEvent[] {
    return this.exact && ownsNotification(asObject(notification["params"]), rootThreadId)
      ? this.exact.drained(notification)
      : [];
  }

  /** Native control reaches the exact run's running own turn, else the legacy target. */
  controlTurn(activeTurnId: () => string | null): () => string | null {
    return () => (this.exact || this.handedBack ? this.turns.current() : activeTurnId());
  }

  admitFreshApproval(): void {
    this.exact?.admitFreshApproval();
  }

  approvalTurn(activeTurnId: () => string | null): string | null {
    return this.exact || this.handedBack ? this.turns.approvalTurn() : activeTurnId();
  }

  get handedBack(): boolean {
    return this.turns.strictBoundaries;
  }

  admitHandback(contextReset: () => void): void {
    this.turns.admitHandback();
    contextReset();
  }

  confirmHandback(
    result: JsonObject,
    started: (id: string) => void,
    visit: (notification: JsonObject) => void,
    rememberItem: (item: JsonObject) => void,
  ): JsonObject {
    const id = nonEmpty(asObject(result["turn"])?.["id"]);
    if (!id) throw new Error("Codex did not confirm its native authorization retry turn");
    this.turns.confirmHandback(
      id,
      (frame) => {
        if (frame["method"] === "item/started") rememberItem(frame);
        visit(frame);
      },
      () => started(id),
    );
    return result;
  }

  terminalEvents(
    pendingTerminal: JsonObject | null,
    systemError: boolean,
    pushedSystemError: boolean,
  ) {
    return codexTerminalEvents({
      pendingTerminal,
      systemError,
      pushedSystemError,
      sessionId: this.sessionId,
      parseState: this.parseState,
      exact: this.exact !== null,
      requireAnswer: this.handedBack,
    });
  }

  failure(systemError = false): JsonObject | null {
    return this.exact || systemError || this.handedBack ? this.turns.failure() : null;
  }

  attributeFailure(
    terminal: JsonObject | null,
    aborted: boolean,
    systemError: boolean,
  ): string | null {
    if (aborted) return null;
    const id = this.turns.failureTurn();
    const status = terminal?.["status"];
    if (id && terminal?.["id"] === id && (status === "failed" || status === "interrupted"))
      return id;
    return systemError ? this.turns.failureTurn(true) : null;
  }

  /** thread/read has no turn id; use only the proven turn at the start of this read. */
  observeLifecycleFailure(observedTurn: string | null): void {
    if (observedTurn !== null) this.turns.recordSystemError(observedTurn);
  }

  /** Identity for failure evidence only, never the ordinary steer/approval target. */
  failureTurn(requireTerminal: boolean): string | null {
    return this.turns.failureTurn(requireTerminal);
  }

  probesSettlement(notification: JsonObject, root: string): boolean {
    if (codexSystemError(notification)) return true;
    // The authorized retry can settle without a completion frame. An idle
    // notification asks for a fresh lifecycle read; it does not prove finality.
    if (!this.handedBack || notification["method"] !== "thread/status/changed") return false;
    const params = asObject(notification["params"]);
    return params?.["threadId"] === root && asObject(params["status"])?.["type"] === "idle";
  }

  /** A missing answer is a local failure on a known turn, not a vendor refusal. */
  identity(
    terminal: JsonObject | null,
    failed: boolean,
    failureTurn: string | null,
    legacy: string | null,
  ): JsonObject {
    const id = terminal?.["id"];
    if (!failed)
      return {
        native_turn_id: this.exact || this.handedBack ? this.turns.latest() : (id ?? legacy),
      };
    if (
      !failureTurn &&
      terminal?.["status"] === "completed" &&
      id &&
      id === this.turns.failureTurn()
    )
      return { native_turn_id: id, native_failure_unproven: true };
    return { native_turn_id: failureTurn };
  }

  invalidated(queue: JsonObject[], root: string, checkAnswer: boolean): boolean {
    if ((this.exact || this.handedBack) && this.queuedStart(queue, root)) return true;
    return checkAnswer && codexTeardownFailed(queue, root, (frame) => this.acceptsBoundary(frame));
  }

  acceptsBoundary(notification: JsonObject): boolean {
    return (!this.exact && !this.handedBack) || this.turns.acceptsBoundary(notification);
  }

  acceptsAnswer(notification: JsonObject): boolean {
    return (!this.exact && !this.handedBack) || this.turns.acceptsAnswer(notification);
  }

  deferSettlement(queue: JsonObject[], root: string, hasCompletion: boolean): boolean {
    return (this.handedBack && !hasCompletion && queue.length > 0) || this.queuedStart(queue, root);
  }

  queuedStart(queue: JsonObject[], rootThreadId: string | null): boolean {
    return queue.some(
      (item) =>
        item["method"] === "turn/started" &&
        ownsNotification(asObject(item["params"]), rootThreadId) &&
        this.acceptsBoundary(item),
    );
  }

  finish(): HarnessEvent[] {
    return this.exact?.finish() ?? [];
  }

  private compactions(notification: JsonObject): HarnessEvent[] | null {
    return codexCompactionEvents(notification, this.sessionId, this.seen, (turnId) =>
      this.handedBack ? this.turns.acceptsAnswer(notification) : this.ownTurn(turnId),
    );
  }

  /**
   * At the terminal, the root compactions still queued (accepted, never
   * drained) in queue order; they leave the queue, everything else stays.
   */
  takeQueued(queue: JsonObject[], rootThreadId: string | null): HarnessEvent[] {
    const events: HarnessEvent[] = [];
    for (let index = 0; index < queue.length;) {
      const notification = queue[index]!;
      const mapped = ownsNotification(asObject(notification["params"]), rootThreadId)
        ? this.compactions(notification)
        : null;
      if (mapped) {
        queue.splice(index, 1);
        events.push(...mapped);
      } else index += 1;
    }
    return events;
  }

  private ownTurn(turnId: string): boolean {
    if (this.anchorTurn === null) return false;
    if (turnId === this.anchorTurn) return true;
    const anchorAt = this.started.indexOf(this.anchorTurn);
    return anchorAt >= 0 && this.started.indexOf(turnId) > anchorAt;
  }
}
