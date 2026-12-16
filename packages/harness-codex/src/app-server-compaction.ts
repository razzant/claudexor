import type { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import { asObject, type JsonObject } from "./app-server-protocol.js";
import { CodexExactTurns } from "./app-server-native-wait.js";
import { observeCodexRootError, ownsNotification } from "./app-server-threads.js";
import type { CodexParseState } from "./parse.js";

/** Status code of the observed Codex compaction (a disclosure, never a control). */
const CODEX_CONTEXT_COMPACTION_CODE = "context_compaction_completed";

const nonEmpty = (value: unknown): string | null =>
  typeof value === "string" && value ? value : null;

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
  private readonly exact: CodexExactTurns | null;

  constructor(
    spec: Pick<HarnessRunSpec, "session_id" | "reasoning_mode">,
    ownTurn?: (turnId: string | null) => void,
    private readonly parseState?: CodexParseState,
  ) {
    this.sessionId = spec.session_id;
    this.exact = spec.reasoning_mode
      ? new CodexExactTurns(spec.session_id, ownTurn, parseState)
      : null;
  }

  /** Records a root notification on arrival. */
  arrived(notification: JsonObject, rootThreadId: string | null): boolean {
    const params = asObject(notification["params"]);
    if (!ownsNotification(params, rootThreadId)) return false;
    if (this.exact && !this.exact.arrive(notification, params?.["threadId"] === rootThreadId))
      return false;
    if (!this.exact && this.parseState)
      observeCodexRootError(this.parseState, notification["method"], params);
    if (notification["method"] !== "turn/started") return true;
    const turnId = nonEmpty(asObject(params?.["turn"])?.["id"]);
    if (turnId) this.started.push(turnId);
    return true;
  }

  /** Binds this run's turn (`native_turn_id` of the started event) and returns
   * the event unchanged; an exact run binds it only when `confirmed` proved it. */
  anchor(started: HarnessEvent, confirmed: boolean): HarnessEvent {
    this.anchorTurn =
      !this.exact || confirmed ? nonEmpty(started.payload?.["native_turn_id"]) : null;
    this.exact?.bind(this.anchorTurn);
    return started;
  }

  /** Maps one drained root notification; null leaves it to the next mapper. */
  events(notification: JsonObject): HarnessEvent[] | null {
    return this.compactions(notification) ?? this.exact?.waitEvents(notification) ?? null;
  }

  /** An exact run's waits ended by a drained root turn transition. */
  drained(notification: JsonObject, rootThreadId: string | null): HarnessEvent[] {
    return this.exact && ownsNotification(asObject(notification["params"]), rootThreadId)
      ? this.exact.drained(notification)
      : [];
  }

  /** Native control reaches the exact run's running own turn, else the legacy target. */
  controlTurn(activeTurnId: () => string | null): () => string | null {
    const exact = this.exact;
    return exact ? () => exact.current() : activeTurnId;
  }

  admitFreshApproval(): void {
    this.exact?.admitFreshApproval();
  }

  approvalTurn(activeTurnId: () => string | null): string | null {
    return this.exact ? this.exact.approvalTurn() : activeTurnId();
  }

  failure(): JsonObject | null {
    return this.exact?.failure() ?? null;
  }

  terminalTurn(activeTurnId: () => string | null): string | null {
    return this.exact ? this.exact.latest() : activeTurnId();
  }

  acceptsBoundary(notification: JsonObject): boolean {
    return this.exact?.acceptsBoundary(notification) ?? true;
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
      this.ownTurn(turnId),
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
