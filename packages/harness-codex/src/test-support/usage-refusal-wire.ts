import type { spawnProcess } from "@claudexor/core";
import { HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import { runCodexAppServer } from "../app-server-run.js";

type Frame = Record<string, unknown>;
export const THREAD = "thread-usage";
export const TURN = "turn-usage";

/**
 * The vendor process is the only fake. It answers the adapter's own requests;
 * `afterTurn` follows `turn/start`, `duringWait` arrives with the first
 * background read, and `closing` arrives only after the adapter closed stdin.
 */
export function vendor(opts: {
  threadId?: string;
  turnId?: string;
  afterTurn: Frame[];
  beforeStart?: Frame[];
  replyLast?: boolean;
  status: "idle" | "systemError";
  closing?: Frame[];
  /** Owned background reads that still report the command before it is gone. */
  backgroundReads?: number;
  duringWait?: Frame[];
}) {
  const { threadId = THREAD, turnId = TURN } = opts;
  const replies: string[] = [];
  let wake: (() => void) | undefined;
  let stop = false;
  let reads = 0;
  const push = (...frames: Frame[]): void => {
    for (const frame of frames) replies.push(JSON.stringify(frame));
    wake?.();
    wake = undefined;
  };
  // The adapter stops a settled run by abort, then stdin close: whichever comes
  // first is the shutdown, and what the process writes then still reaches it.
  const shutdown = (): void => {
    if (!stop) push(...(opts.closing ?? []));
    stop = true;
    wake?.();
  };
  const spawn: typeof spawnProcess = async function* (_bin, _args, options = {}) {
    options.onSpawn?.({
      write(data) {
        const request = JSON.parse(data) as { id?: number; method: string };
        const reply = (result: Frame) => push({ id: request.id, result });
        if (request.method === "initialize" || request.method === "config/read") reply({});
        if (request.method === "thread/start") reply({ thread: { id: threadId } });
        if (request.method === "turn/start") {
          if (!opts.replyLast) reply({ turn: { id: turnId } });
          push(...(opts.beforeStart ?? []));
          push({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
          push(...opts.afterTurn);
          if (opts.replyLast) reply({ turn: { id: turnId } });
        }
        if (request.method === "thread/read") reply({ thread: { status: { type: opts.status } } });
        if (request.method === "thread/goal/get") reply({ goal: null });
        if (request.method === "thread/backgroundTerminals/list") {
          const holding = reads < (opts.backgroundReads ?? 0);
          if (reads === 0 && opts.duringWait) push(...opts.duringWait);
          reads += 1;
          reply({ data: holding ? [{ itemId: "cmd-bg", processId: "process-bg" }] : [] });
        }
      },
      end: shutdown,
      closed: Promise.resolve(),
    });
    options.abortSignal?.addEventListener("abort", shutdown, { once: true });
    while (!stop || replies.length) {
      if (replies.length) yield { type: "stdout", line: replies.shift()! };
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  };
  return { spawn, reads: () => reads };
}

const spec = HarnessRunSpec.parse({
  session_id: "session-usage",
  intent: "implement",
  prompt: "work",
  cwd: process.cwd(),
});

export async function wire(server: ReturnType<typeof vendor>): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  for await (const event of runCodexAppServer({
    bin: "codex",
    args: [],
    spec,
    env: {},
    spawn: server.spawn,
    pollIntervalMs: 0,
  }))
    events.push(event);
  return events;
}
