/**
 * The Codex app-server producer of an observed context compaction. Frames
 * follow the v2 app-server schema (codex-cli 0.169/0.174: `item/completed`
 * with `item = {type: "contextCompaction", id}` beside `threadId`/`turnId`);
 * every identifier, command and text here is invented.
 */
import type { spawnProcess } from "@claudexor/core";
import { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { describe, expect, it } from "vitest";
import { runCodexAppServer } from "./app-server-run.js";

type Frame = { method: string; params?: Record<string, unknown> };

const item = (threadId: string, turnId: string, value: Record<string, unknown>): Frame => ({
  method: "item/completed",
  params: { threadId, turnId, item: value, completedAtMs: 1 },
});
const turnStarted = (turnId: string): Frame => ({
  method: "turn/started",
  params: { threadId: "thread-1", turn: { id: turnId } },
});
const answer = (turnId: string): Frame =>
  item("thread-1", turnId, { id: `msg-${turnId}`, type: "agentMessage", text: "Done." });
const turnCompleted = (turnId: string): Frame => ({
  method: "turn/completed",
  params: { threadId: "thread-1", turn: { id: turnId, status: "completed" } },
});
const compaction = (id: string, threadId = "thread-1", turnId = "turn-1") =>
  item(threadId, turnId, { type: "contextCompaction", id });

interface Script {
  /** Root frames inside this run's turn `turn-1`. */
  inTurn?: Frame[];
  /** Reported with the thread reply, before this run dispatched `turn/start`. */
  beforeTurn?: Frame[];
  /** Reported after `turn/start` was dispatched, before its reply confirmed `turn-1`. */
  beforeReply?: Frame[];
  /** Reported after `turn-1` completed (a goal continuation). */
  afterTurn?: Frame[];
  /** Accepted just before the last lifecycle reply, while the terminal is being decided. */
  atLifecycle?: Frame[];
  /** The server exits once the run reads the thread lifecycle. */
  exitOnLifecycle?: boolean;
  /** `turn/start` is refused after the `beforeReply` frames: this run never confirms a turn. */
  refuseTurn?: boolean;
  resume?: boolean;
}

/** Scripted app-server: answers the adapter's requests in order and emits the script's frames. */
function scriptedCodex(script: Script): typeof spawnProcess {
  return async function* (_bin, _args, options = {}) {
    const replies: string[] = [];
    const atLifecycle = [...(script.atLifecycle ?? [])];
    let wake: (() => void) | undefined;
    let stopped = false;
    const push = (...messages: unknown[]): void => {
      for (const message of messages) replies.push(JSON.stringify(message));
      wake?.();
      wake = undefined;
    };
    options.onSpawn?.({
      write(data) {
        const { id, method } = JSON.parse(data) as { id?: number; method: string };
        if (method === "initialize") push({ id, result: {} });
        else if (method === "thread/start" || method === "thread/resume")
          push({ id, result: { thread: { id: "thread-1" } } }, ...(script.beforeTurn ?? []));
        else if (method === "turn/start" && script.refuseTurn)
          push(...(script.beforeReply ?? []), {
            id,
            error: { code: -32600, message: "Fixture turn refused." },
          });
        else if (method === "turn/start")
          push(
            ...(script.beforeReply ?? []),
            { id, result: { turn: { id: "turn-1" } } },
            turnStarted("turn-1"),
            ...(script.inTurn ?? []),
            answer("turn-1"),
            turnCompleted("turn-1"),
            ...(script.afterTurn ?? []),
          );
        else if (method === "thread/read" && script.exitOnLifecycle) {
          stopped = true;
          wake?.();
          wake = undefined;
        } else if (method === "thread/read")
          push({ id, result: { thread: { status: { type: "idle" } } } });
        else if (method === "thread/goal/get") push({ id, result: { goal: null } });
        else if (method === "thread/backgroundTerminals/list")
          push(...atLifecycle.splice(0), { id, result: { data: [] } });
      },
      end() {
        stopped = true;
        wake?.();
      },
      closed: Promise.resolve(),
    });
    while (!stopped || replies.length) {
      if (replies.length) yield { type: "stdout", line: replies.shift()! };
      else await new Promise<void>((resolve) => (wake = resolve));
    }
    yield { type: "exit", code: 0, signal: null, durationMs: 0 };
  };
}

async function collect(script: Script): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  for await (const event of runCodexAppServer({
    bin: "codex",
    args: [],
    env: {},
    pollIntervalMs: 0,
    spawn: scriptedCodex(script),
    spec: HarnessRunSpec.parse({
      session_id: "session-compaction",
      intent: "explain",
      prompt: "Fixture prompt",
      cwd: process.cwd(),
      access: "readonly",
      ...(script.resume ? { resume_session_id: "thread-1" } : {}),
    }),
  }))
    events.push(HarnessEvent.parse(event));
  return events;
}

const isCompaction = (event: HarnessEvent) => event.context?.kind === "compaction_completed";
const compactions = (events: HarnessEvent[]) => events.filter(isCompaction);
const itemIds = (events: HarnessEvent[]) =>
  compactions(events).map((event) => event.payload?.["item_id"]);
const dropped = (events: HarnessEvent[]) =>
  events.find((event) => event.type === "completed")?.payload?.["dropped_unrecognized_events"];

describe("Codex observed context compaction", () => {
  it("emits a repeated item once and leaves the deprecated alias and sub-agent threads unmapped", async () => {
    const events = await collect({
      inTurn: [
        compaction("compact-1"),
        compaction("compact-1"),
        { method: "thread/compacted", params: { threadId: "thread-1", turnId: "turn-1" } },
        compaction("compact-sub", "thread-sub", "turn-sub"),
        compaction("compact-2"),
      ],
    });
    expect(itemIds(events)).toEqual(["compact-1", "compact-2"]);
    // The alias and the sub-agent item stay the unrecognized frames they were.
    expect(dropped(events)).toBe(2);
    expect(events.some((event) => event.payload?.["native_thread_id"] === "thread-sub")).toBe(
      false,
    );
  });

  it("emits nothing for a frame without explicit item, thread and turn identity", async () => {
    const bare = (params: Record<string, unknown>): Frame => ({ method: "item/completed", params });
    const events = await collect({
      inTurn: [
        bare({ turnId: "turn-1", item: { type: "contextCompaction", id: "no-thread" } }),
        bare({ threadId: "thread-1", item: { type: "contextCompaction", id: "no-turn" } }),
        bare({
          threadId: "thread-1",
          turnId: "turn-1",
          item: { type: "contextCompaction", id: "" },
        }),
        // The same item id in another (goal-continuation) turn is another compaction.
        compaction("compact-1", "thread-1", "turn-1"),
        turnStarted("turn-2"),
        compaction("compact-1", "thread-1", "turn-2"),
      ],
    });
    expect(compactions(events).map((event) => event.payload?.["native_turn_id"])).toEqual([
      "turn-1",
      "turn-2",
    ]);
    expect(dropped(events)).toBe(3);
  });

  it("on a resumed thread keeps only the confirmed turn and the turns that started after it", async () => {
    const events = await collect({
      resume: true,
      // History reported before this run dispatched its turn.
      beforeTurn: [turnStarted("turn-old"), compaction("compact-old", "thread-1", "turn-old")],
      // A turn already in flight that starts after dispatch, before the reply names turn-1.
      beforeReply: [
        turnStarted("turn-inflight"),
        compaction("compact-inflight", "thread-1", "turn-inflight"),
      ],
      inTurn: [
        // A turn whose start this connection never saw.
        compaction("compact-unseen", "thread-1", "turn-unseen"),
        compaction("compact-now"),
      ],
      // The goal continuation after turn-1 completed.
      afterTurn: [
        turnStarted("turn-2"),
        compaction("compact-next", "thread-1", "turn-2"),
        answer("turn-2"),
        turnCompleted("turn-2"),
      ],
    });
    expect(itemIds(events)).toEqual(["compact-now", "compact-next"]);
    expect(dropped(events)).toBe(3);
  });

  it("reports no inherited compaction when this run's turn/start is refused", async () => {
    const events = await collect({
      resume: true,
      beforeReply: [
        turnStarted("turn-inflight"),
        compaction("compact-inflight", "thread-1", "turn-inflight"),
      ],
      refuseTurn: true,
    });
    // The failure path drains the queue, but no turn of this run was confirmed.
    expect(compactions(events)).toEqual([]);
    expect(events.some((event) => event.type === "error")).toBe(true);
  });

  it("emits a compaction still queued when the completed run tears down, before the terminal", async () => {
    const events = await collect({ atLifecycle: [compaction("compact-teardown")] });
    expect(itemIds(events)).toEqual(["compact-teardown"]);
    expect(events.findIndex(isCompaction)).toBeLessThan(
      events.findIndex((event) => event.type === "completed"),
    );
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(events.at(-1)?.payload).not.toHaveProperty("harness_reported_error");
  });

  it("emits a goal turn's queued compaction once on the failure path, before the error terminal", async () => {
    const events = await collect({
      afterTurn: [turnStarted("turn-2"), compaction("compact-late", "thread-1", "turn-2")],
      exitOnLifecycle: true,
    });
    expect(itemIds(events)).toEqual(["compact-late"]);
    expect(events.findIndex(isCompaction)).toBeLessThan(
      events.findIndex((event) => event.type === "error"),
    );
    expect(events.at(-1)?.type).toBe("completed");
  });
});
