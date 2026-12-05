import type { HarnessEvent } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import { asObject, type JsonObject } from "./app-server-protocol.js";
import { ownsNotification } from "./app-server-threads.js";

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
 * that precede it have arrived.
 */
export class CodexCompactionObserver {
  private readonly seen = new Set<string>();
  private readonly started: string[] = [];
  private anchorTurn: string | null = null;
  private readonly sessionId: string;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  /** Records a root `turn/started` on arrival. */
  turnStarted(turnId: string): void {
    this.started.push(turnId);
  }

  /** Binds this run's confirmed turn (`native_turn_id` of the started event) and returns the event unchanged. */
  anchor(started: HarnessEvent): HarnessEvent {
    this.anchorTurn = nonEmpty(started.payload?.["native_turn_id"]);
    return started;
  }

  /** Maps one drained root notification; null leaves it to the next mapper. */
  events(notification: JsonObject): HarnessEvent[] | null {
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
        ? this.events(notification)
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
