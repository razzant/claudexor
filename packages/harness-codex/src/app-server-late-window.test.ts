/**
 * #882: an answer read late must not leave a session with the ordinary window.
 * This suite stops this process's real event loop around real children, because a
 * stub stream does not reproduce Node's order of timers and pipe reads. The long
 * waits and the earlier sizes run on a fake clock in catalog-launch.test.ts.
 */
import { spawn as spawnChild } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnProcess } from "@claudexor/core";
import { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { removeTree } from "@claudexor/util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "./app-server-protocol.js";
import { runCodexAppServer } from "./app-server-run.js";
import { clearCodexEffortCache } from "./effort-probe.js";
import { readingDeadline } from "./reading-deadline.js";

const LONG = 872_000;
const ROW = { slug: "current", context_window: 272_000, max_context_window: LONG };

// `debug models` prints one line of the size a real catalog has; the other mode answers
// just enough of the app-server protocol for one completed turn. With `tail` the list
// process leaves its output to a helper, which writes the rest once that process is gone.
const FIXTURE = String.raw`
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
const { FIXTURE_LIST = "", FIXTURE_DELAY = "0", FIXTURE_SILENT = "", FIXTURE_PIDS } = process.env;
const row = ${JSON.stringify(ROW)};
const list = JSON.stringify({ models: [row, { slug: "padding", text: "x".repeat(858_000) }] });
if (process.argv[2] === "tail") {
  const parent = Number(process.argv[3]);
  const poll = setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch {
      clearInterval(poll);
      setTimeout(() => process.stdout.write(list.slice(1_000) + "\n"), 200);
    }
  }, 20);
} else if (process.argv.includes("debug")) {
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {});
  appendFileSync(FIXTURE_PIDS, process.pid + "\n");
  if (FIXTURE_LIST === "hang") {
    process.stdout.write(list.slice(0, 200_000));
    setInterval(() => {}, 1_000);
  } else if (FIXTURE_LIST) {
    const args = [fileURLToPath(import.meta.url), FIXTURE_LIST, String(process.pid)];
    const stdio = ["ignore", "inherit", "inherit"];
    spawn(process.execPath, args, { stdio, windowsHide: true });
    process.stdout.write(list.slice(0, 1_000), () => process.exit(0));
  } else setTimeout(() => process.stdout.write(list + "\n"), Number(FIXTURE_DELAY));
} else {
  const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
  const turn = { id: "turn", status: "completed" };
  const results = {
    initialize: { userAgent: "codex/0.179.0" },
    "config/read": { config: { model: "current", model_provider: null, model_context_window: null } },
    "thread/read": { thread: { id: "root", modelProvider: "openai", status: { type: "idle" } } },
    "thread/start": { thread: { id: "root" } },
    "thread/resume": { thread: { id: "root" } },
    "turn/start": { turn: { id: "turn" } },
    "thread/goal/get": { goal: null },
    "thread/backgroundTerminals/list": { terminals: [] },
  };
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line);
    if (id === undefined || method === FIXTURE_SILENT) return;
    send({ id, result: results[method] ?? {} });
    if (method !== "turn/start") return;
    send({ method: "turn/started", params: { threadId: "root", turn: { id: "turn" } } });
    const item = { type: "agentMessage", id: "message", text: "answer" };
    send({ method: "item/completed", params: { threadId: "root", turnId: "turn", item } });
    send({ method: "turn/completed", params: { threadId: "root", turn } });
  }).on("close", () => process.exit(0));
}
`;

const cell = new Int32Array(new SharedArrayBuffer(4));
/** Stop the event loop of this process, as a busy daemon does. */
const block = (ms: number): void => void Atomics.wait(cell, 0, 0, ms);

let root: string;
let home: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "claudexor-late-window-"));
  home = join(root, "home");
  mkdirSync(home);
  writeFileSync(join(root, "fixture.mjs"), FIXTURE);
});
afterAll(() => removeTree(root));
beforeEach(() => {
  clearCodexEffortCache();
  writeFileSync(join(home, "auth.json"), "{}");
  writeFileSync(join(root, "pids"), "");
});

const spec = (resume = false) =>
  HarnessRunSpec.parse({
    session_id: "late-window",
    intent: "implement",
    prompt: "work",
    cwd: root,
    access: "readonly",
    model_hint: "current",
    resume_session_id: resume ? "root" : undefined,
  });

describe("the deadline on readable time", () => {
  it.each([
    [300, 1_500],
    [100, 1_000], // One tick: only the poll after it separates the answer from the end.
  ])("%i ms: an answer that arrived during a stop of %i ms is read first", async (ms, stopMs) => {
    const echo = 'process.stdin.once("data", () => process.stdout.write("answer")); console.log(1)';
    const child = spawnChild(process.execPath, ["-e", echo], { windowsHide: true });
    const order: string[] = [];
    try {
      await once(child.stdout, "data"); // Ready: only the question and the answer remain.
      child.stdout.once("data", () => order.push("answer"));
      const expired = new Promise<void>((resolve) => {
        child.stdin.write("question");
        readingDeadline(ms, () => {
          order.push("expired");
          resolve();
        });
      });
      block(stopMs);
      await expired;
      expect(order).toEqual(["answer", "expired"]);
    } finally {
      child.kill("SIGKILL");
    }
  });

  describe("by the clock", () => {
    let clock = 0;
    beforeEach(() => {
      clock = 0;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.spyOn(performance, "now").mockImplementation(() => clock);
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    /** One tick whose turn of the loop took `extraMs` longer than it should. */
    const tick = async (extraMs = 0) => {
      clock += 100 + extraMs;
      vi.advanceTimersByTime(100);
      await new Promise((next) => setImmediate(next));
    };

    it("does not wait for minutes when every turn of the loop is slow", async () => {
      let expired = false;
      readingDeadline(20_000, () => (expired = true));
      for (let turn = 0; turn < 200 && !expired; turn += 1) await tick(350);
      expect(expired).toBe(true);
      expect(clock).toBeGreaterThanOrEqual(40_000);
      expect(clock).toBeLessThanOrEqual(41_000);
    });

    it.each([
      [10_000, 20_000, 12_000, 50], // One app-server answer, with seconds left after the stop.
      [5_000, 5_000, 12_000, 1], // Longer than the whole bound: one tick to read what is queued.
    ])("%i ms, %i by the clock: a stop of %i ms leaves %i ticks", async (ms, wall, stop, ticks) => {
      let expired = false;
      const disarm = readingDeadline(ms, () => (expired = true), wall);
      await tick(stop);
      for (let turn = 1; turn < ticks; turn += 1) await tick();
      expect(expired).toBe(false);
      disarm();
    });
  });
});

describe("a blocked event loop around real Codex children", () => {
  const listPids = () => readFileSync(join(root, "pids"), "utf8").trim().split("\n").map(Number);

  async function run(
    options: {
      env?: Record<string, string>;
      resume?: boolean;
      /** Stop the loop for `ms` right after this request was written and its limit armed. */
      blockAfter?: { method: string; ms: number };
      blockOnListExitMs?: number;
      stopWhen?: () => boolean;
    } = {},
  ) {
    const stop = new AbortController();
    const spawn: typeof spawnProcess = (bin, args, opts = {}) =>
      spawnProcess(bin, args, {
        ...opts,
        onExit: (code, signal) => {
          opts.onExit?.(code, signal);
          if (args.includes("debug") && options.blockOnListExitMs)
            queueMicrotask(() => block(options.blockOnListExitMs!));
        },
        onSpawn: (io) =>
          opts.onSpawn?.({
            ...io,
            write(data) {
              io.write(data);
              const { method } = JSON.parse(data) as JsonObject;
              if (method === options.blockAfter?.method)
                queueMicrotask(() => block(options.blockAfter!.ms));
            },
          }),
      });
    const input = spec(options.resume);
    input.extra["abortSignal"] = stop.signal;
    let stoppedAt = 0;
    const poll = setInterval(() => {
      if (stop.signal.aborted || !options.stopWhen?.()) return;
      stoppedAt = Date.now();
      stop.abort();
    }, 20);
    const events: HarnessEvent[] = [];
    try {
      for await (const event of runCodexAppServer({
        bin: process.execPath,
        args: [join(root, "fixture.mjs")],
        spec: input,
        env: { CODEX_HOME: home, FIXTURE_PIDS: join(root, "pids"), ...options.env },
        managedSubscription: true,
        spawn,
      }))
        events.push(HarnessEvent.parse(event));
    } finally {
      clearInterval(poll);
    }
    return { events, completed: events.at(-1)!, stopMs: Date.now() - stoppedAt };
  }

  const expectLong = ({ events, completed }: Awaited<ReturnType<typeof run>>) => {
    expect(events.filter(({ final }) => final).map(({ text }) => text)).toEqual(["answer"]);
    expect(events.some(({ type }) => type === "error")).toBe(false);
    expect(completed).toMatchObject({ type: "completed" });
    expect(completed).not.toHaveProperty("aborted");
    expect(completed.native_context_window?.requested_tokens).toBe(LONG);
    expect(completed).not.toHaveProperty("native_context_window_default_reason");
  };

  it.each([
    ["config/read", 1_600, false],
    ["config/read", 2_500, false],
    ["thread/read", 1_600, true],
  ] as const)(
    "reads the %s answer that arrived while the loop stood still for %i ms",
    async (method, ms, resume) => {
      expectLong(await run({ resume, blockAfter: { method, ms } }));
    },
    15_000,
  );

  it("waits for a model list that is six seconds late", async () => {
    expectLong(await run({ env: { FIXTURE_DELAY: "6000" } }));
  }, 20_000);

  it("reuses the sizes an earlier run of the same program read, from the first run on", async () => {
    // The program's version is learned only during the first run.
    expectLong(await run());
    expectLong(await run({ env: { FIXTURE_LIST: "hang" } }));
    expect(listPids()).toHaveLength(2);
  }, 25_000);

  it("keeps a model list whose end arrives while the loop stands still at the exit", async () => {
    // The helper writes that end only after the exit, so it is unread at any machine speed.
    expectLong(await run({ env: { FIXTURE_LIST: "tail" }, blockOnListExitMs: 2_500 }));
  }, 20_000);

  it.each([
    ["the settings", { FIXTURE_SILENT: "config/read" }],
    ["the model list", { FIXTURE_LIST: "hang" }],
  ])(
    "stops at once while it waits for %s and leaves no list process",
    async (_label, env) => {
      const list = "FIXTURE_LIST" in env;
      const startedAt = Date.now();
      const { completed, stopMs } = await run({
        env,
        stopWhen: () => (list ? listPids()[0]! > 0 : Date.now() - startedAt > 500),
      });
      // Windows cannot prove a whole tree dead, so a Stop there says so instead.
      const windows = process.platform === "win32";
      const code = windows ? "codex_control_loss" : "user_cancelled";
      expect(completed).toMatchObject({ aborted: true, payload: { code } });
      if (windows) expect(completed.payload?.["termination_unconfirmed"]).toBeTruthy();
      else expect(completed.payload).not.toHaveProperty("termination_unconfirmed");
      expect(completed).not.toHaveProperty("native_context_window_default_reason");
      expect(stopMs).toBeLessThan(5_000);
      if (list) expect(() => process.kill(listPids()[0]!, 0)).toThrow();
    },
    15_000,
  );
});
