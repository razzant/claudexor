/**
 * An exact-mode run's own root turns in arrival order (CodexExactTurns): which
 * sleeps pause the inactivity watchdog, which turn a steer may reach and which
 * turn the run's effort telemetry describes. Frames follow the v2 schema of
 * codex-cli 0.177.1; every identifier is invented.
 */
import type { HarnessEvent } from "@claudexor/schema";
import { describe, expect, it } from "vitest";
import type { JsonObject } from "./app-server-protocol.js";
import { CodexExactTurns } from "./app-server-native-wait.js";

const turn = (method: "turn/started" | "turn/completed", id?: string): JsonObject => ({
  method,
  params: { threadId: "thread-1", turn: id === undefined ? {} : { id } },
});
const sleep = (
  phase: "started" | "completed",
  turnId: string,
  id: string,
  durationMs?: unknown,
): JsonObject => ({
  method: `item/${phase}`,
  params: {
    threadId: "thread-1",
    turnId,
    item: { type: "sleep", id, ...(durationMs === undefined ? {} : { durationMs }) },
  },
});
const wait = (itemId: string, durationMs: number, phase: "started" | "completed") => ({
  kind: "sleep",
  item_id: itemId,
  duration_ms: durationMs,
  phase,
});

/**
 * The run's order: the `early` frames arrived when the run binds its proven turn
 * (`anchor`, null when none is); it then drains them, and every later frame
 * arrives just before it is drained. A drained frame first passes the turn
 * transitions, then the wait mapper, as in app-server-run.ts.
 */
function exactRun(anchor: string | null, early: JsonObject[], later: JsonObject[] = []) {
  const told: Array<string | null> = [];
  const turns = new CodexExactTurns("session-exact", (turnId) => void told.push(turnId));
  const events: HarnessEvent[] = [];
  const steerable: Array<string | null> = [];
  const drain = (frame: JsonObject): void => {
    events.push(...turns.drained(frame), ...(turns.waitEvents(frame) ?? []));
    steerable.push(turns.current());
  };
  early.forEach((frame) => turns.arrive(frame));
  turns.bind(anchor);
  early.forEach(drain);
  for (const frame of later) {
    turns.arrive(frame);
    drain(frame);
  }
  const waits = events.flatMap((event) => (event.native_wait ? [event.native_wait] : []));
  return { told, waits, steerable };
}

describe("an exact run's own root turns, in arrival order", () => {
  it("only a fresh post-dispatch start with explicit root identity can correlate early approvals", () => {
    const told: Array<string | null> = [];
    const turns = new CodexExactTurns("session-exact", (id) => void told.push(id));
    turns.arrive(turn("turn/started", "pre-dispatch"), true);
    expect(turns.approvalTurn()).toBeNull();
    turns.admitFreshApproval();
    turns.arrive(turn("turn/started", "pre-dispatch"), true);
    expect(turns.approvalTurn()).toBeNull();
    turns.arrive(turn("turn/started", "live"), true);
    expect(turns.approvalTurn()).toBe("live");
    expect(turns.current()).toBeNull();
    expect(told).toEqual([]);
    turns.bind("live");
    expect(turns.approvalTurn()).toBe("live");
    expect(told).toEqual(["live"]);

    const unidentified = new CodexExactTurns("session-no-thread-id");
    unidentified.admitFreshApproval();
    unidentified.arrive(turn("turn/started", "unidentified"));
    expect(unidentified.approvalTurn()).toBeNull();
  });

  it.each([true, false])(
    "visits buffered review material only in its original owned turn (proof: %s)",
    (proven) => {
      const turns = new CodexExactTurns("session-exact");
      const review = (id: string, reviewId: string): JsonObject => ({
        method: "item/autoApprovalReview/completed",
        params: { threadId: "thread-1", turnId: id, reviewId },
      });
      [
        turn("turn/started", "old"),
        review("old", "earlier turn"),
        review("owned", "before start"),
        turn("turn/started", "owned"),
        review("owned", "own first"),
        turn("turn/completed", "owned"),
        review("owned", "after completion"),
        turn("turn/started", "successor"),
        review("owned", "superseded"),
        review("successor", "own later"),
      ].forEach((frame) => turns.arrive(frame, true));
      const visited: [JsonObject, string | null][] = [];
      turns.bind(proven ? "owned" : null, (frame) => visited.push([frame, turns.current()]));
      expect(visited).toEqual(
        proven
          ? [
              [review("owned", "own first"), "owned"],
              [review("successor", "own later"), "successor"],
            ]
          : [],
      );
    },
  );

  it("count a sleep only for the proven turn running where it arrived, ending each with its declared length", () => {
    const { told, waits } = exactRun(
      "turn-1",
      [
        // A resumed thread's earlier turn, and a frame naming the proven turn before its start.
        turn("turn/started", "turn-old"),
        sleep("started", "turn-old", "sleep-old", 60_000),
        sleep("started", "turn-1", "sleep-early", 60_000),
        turn("turn/started", "turn-1"),
        // The proven turn's own frames that arrived before its turn/start reply.
        sleep("started", "turn-1", "sleep-pre", 15_000),
        sleep("completed", "turn-1", "sleep-pre", 15_000),
      ],
      [
        sleep("started", "turn-1", "sleep-1", 60_000),
        sleep("started", "turn-1", "sleep-1", 60_000),
        sleep("started", "turn-1", "sleep-zero", 0),
        sleep("started", "turn-1", "sleep-2", 30_000),
        sleep("completed", "turn-1", "sleep-2", 0),
        sleep("completed", "turn-1", "sleep-1"),
        // The earlier turn's completion does not end the running one.
        turn("turn/completed", "turn-old"),
        sleep("started", "turn-1", "sleep-3", 45_000),
        sleep("completed", "turn-1", "sleep-early", 60_000),
        turn("turn/completed", "turn-1"),
        sleep("started", "turn-1", "sleep-late", 10_000),
        sleep("completed", "turn-1", "sleep-3", 45_000),
      ],
    );
    expect(waits).toEqual([
      wait("turn-1/sleep-pre", 15_000, "started"),
      wait("turn-1/sleep-pre", 15_000, "completed"),
      wait("turn-1/sleep-1", 60_000, "started"),
      wait("turn-1/sleep-2", 30_000, "started"),
      wait("turn-1/sleep-2", 30_000, "completed"),
      wait("turn-1/sleep-1", 60_000, "completed"),
      wait("turn-1/sleep-3", 45_000, "started"),
      // Ended by its turn's completion; the late item completion changes nothing.
      wait("turn-1/sleep-3", 45_000, "completed"),
    ]);
    expect(told).toEqual(["turn-1"]);
  });

  it("let each later root turn supersede the running one, told in drain order and never ahead", () => {
    const { told, waits, steerable } = exactRun(
      "turn-1",
      // A fresh thread's start, and a goal continuation, arrived before the run bound its turn.
      [
        turn("turn/started", "turn-1"),
        sleep("started", "turn-1", "sleep-a", 1_000),
        turn("turn/completed", "turn-1"),
        turn("turn/started", "turn-2"),
        sleep("started", "turn-2", "sleep-b", 2_000),
      ],
      [
        turn("turn/started", "turn-3"),
        sleep("started", "turn-2", "sleep-stale", 500),
        sleep("completed", "turn-2", "sleep-b", 2_000),
        sleep("started", "turn-3", "sleep-c", 3_000),
        turn("turn/completed", "turn-3"),
      ],
    );
    expect(waits).toEqual([
      wait("turn-1/sleep-a", 1_000, "started"),
      wait("turn-1/sleep-a", 1_000, "completed"),
      wait("turn-2/sleep-b", 2_000, "started"),
      wait("turn-2/sleep-b", 2_000, "completed"),
      wait("turn-3/sleep-c", 3_000, "started"),
      wait("turn-3/sleep-c", 3_000, "completed"),
    ]);
    expect(told).toEqual(["turn-1", "turn-2", "turn-3"]);
    // A steer reaches the own turn running at the newest arrival, and none once it completed.
    expect(steerable).toEqual([...Array(5).fill("turn-2"), ...Array(4).fill("turn-3"), null]);
  });

  it("start each turn once: a late repeated start neither revives a superseded turn nor adopts an earlier one", () => {
    const { told, waits, steerable } = exactRun(
      "turn-1",
      [turn("turn/started", "turn-old"), turn("turn/started", "turn-1")],
      [
        turn("turn/started", "turn-2"),
        turn("turn/started", "turn-1"),
        sleep("started", "turn-1", "sleep-1", 60_000),
        turn("turn/started", "turn-old"),
        sleep("started", "turn-old", "sleep-old", 60_000),
        sleep("started", "turn-2", "sleep-2", 60_000),
      ],
    );
    expect(told).toEqual(["turn-1", "turn-2"]);
    expect(waits).toEqual([wait("turn-2/sleep-2", 60_000, "started")]);
    expect(steerable).toEqual(["turn-1", "turn-1", ...Array(6).fill("turn-2")]);
  });

  it("bind no turn without proof: nothing counts, nothing is told and nothing is steerable", () => {
    const { told, waits, steerable } = exactRun(
      null,
      [turn("turn/started", "turn-old"), turn("turn/started", "turn-1")],
      [
        sleep("started", "turn-1", "sleep-1", 60_000),
        sleep("completed", "turn-1", "sleep-1", 60_000),
        turn("turn/started", "turn-2"),
        sleep("started", "turn-2", "sleep-2", 60_000),
      ],
    );
    expect(told).toEqual([]);
    expect(waits).toEqual([]);
    expect(steerable).toEqual(Array(6).fill(null));
  });

  it("take a root turn without an id as a newer own turn whose identity is unknown", () => {
    const { told, waits, steerable } = exactRun(
      "turn-1",
      [turn("turn/started", "turn-1")],
      [
        sleep("started", "turn-1", "sleep-1", 60_000),
        turn("turn/started"),
        sleep("started", "turn-1", "sleep-2", 60_000),
        turn("turn/completed"),
      ],
    );
    expect(told).toEqual(["turn-1", null]);
    expect(waits).toEqual([
      wait("turn-1/sleep-1", 60_000, "started"),
      wait("turn-1/sleep-1", 60_000, "completed"),
    ]);
    expect(steerable).toEqual(["turn-1", "turn-1", null, null, null]);
  });
});
