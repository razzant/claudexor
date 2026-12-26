/**
 * #882: an answer read late must not leave a session with the ordinary window.
 * The first suite stops this process's real event loop around real children,
 * because a stub stream does not reproduce Node's order of timers and pipe reads.
 * The second drives the same function on a fake clock for the long waits.
 */
import { spawn as spawnChild } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnProcess } from "@claudexor/core";
import { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { removeTree } from "@claudexor/util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { codexDefaultContextWindow } from "./app-server-context-window.js";
import type { CodexAppServerRunInput, JsonObject } from "./app-server-protocol.js";
import { runCodexAppServer } from "./app-server-run.js";
import { clearCodexEffortCache } from "./effort-probe.js";
import { readingDeadline } from "./reading-deadline.js";

/** Runs just before the version of the login file is read. */
const loginRead = vi.hoisted(() => ({ before: undefined as (() => void) | undefined }));
vi.mock("./profile-login-identity.js", async (load) => {
  const real = await load<typeof import("./profile-login-identity.js")>();
  return {
    ...real,
    codexFileVersion: (path: string) => {
      loginRead.before?.();
      return real.codexFileVersion(path);
    },
  };
});

const LONG = 872_000;
const ROW = { slug: "current", context_window: 272_000, max_context_window: LONG };
const CATALOG = JSON.stringify({ models: [ROW] });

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
        onExit: () => {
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
    return { completed: events.at(-1)!, stopMs: Date.now() - stoppedAt };
  }

  const expectLong = ({ completed }: Awaited<ReturnType<typeof run>>) => {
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
      expect(completed).toMatchObject({ aborted: true, payload: { code: "user_cancelled" } });
      expect(completed).not.toHaveProperty("native_context_window_default_reason");
      expect(stopMs).toBeLessThan(3_000);
      if (list) expect(() => process.kill(listPids()[0]!, 0)).toThrow();
    },
    15_000,
  );
});

describe("bounded waits, earlier sizes and the recorded reason", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => {
    loginRead.before = undefined;
    vi.useRealTimers();
  });

  const CONFIG = { model: "current", model_provider: null, model_context_window: null };

  /** The choice and the fake time it took. `list` is what `codex debug models` prints; without
   * one the process stays silent until it is killed, which the reader reports as a cut frame. */
  async function choose(
    options: {
      silent?: string;
      config?: JsonObject;
      resume?: boolean;
      list?: string;
      listAfterMs?: number;
      onList?: () => void;
      bin?: string;
      at?: { ms: number; run: () => void };
      live?: () => boolean;
    } = {},
  ) {
    let killed = false;
    let launches = 0;
    const input: CodexAppServerRunInput = {
      bin: options.bin ?? process.execPath,
      args: [],
      spec: spec(options.resume),
      env: { CODEX_HOME: home },
      managedSubscription: true,
      spawn: async function* (_bin, _args, opts = {}) {
        launches += 1;
        options.onList?.();
        if (options.list === undefined) {
          await new Promise((resolve) => opts.abortSignal!.addEventListener("abort", resolve));
          killed = true;
          throw new Error("stdout ended with a truncated frame");
        }
        if (options.listAfterMs)
          await new Promise((resolve, reject) => {
            setTimeout(resolve, options.listAfterMs);
            opts.abortSignal!.addEventListener("abort", reject);
          });
        yield { type: "stdout", line: options.list };
        yield { type: "exit", code: 0, signal: null };
      },
    };
    if (options.config?.["model"] === null) input.spec.model_hint = null;
    const replies: Record<string, JsonObject> = {
      "config/read": { config: { ...CONFIG, ...options.config } },
      "thread/read": { thread: { id: "root", modelProvider: "openai" } },
    };
    let settled = false;
    const choice = codexDefaultContextWindow(
      input,
      (method) =>
        method === options.silent ? new Promise(() => {}) : Promise.resolve(replies[method]!),
      new AbortController().signal,
      options.live ?? (() => true),
      () => {},
    ).finally(() => (settled = true));
    let ms = 0;
    for (; !settled && ms < 60_000; ms += 100) {
      // Real turns between the fake ticks let immediates and file reads finish.
      for (let turn = 0; turn < 3; turn += 1) await new Promise((next) => setImmediate(next));
      if (options.at?.ms === ms) options.at.run();
      if (!settled) vi.advanceTimersByTime(100);
    }
    return { choice: await choice, ms, killed, launches };
  }

  it.each([
    ["settings_late", { silent: "config/read" }, 10_000],
    ["session_late", { silent: "thread/read", resume: true }, 10_000],
    ["default_model_late", { silent: "model/list", config: { model: null } }, 10_000],
    ["model_list_late", {}, 20_000],
  ] as const)("gives up on a silent Codex with %s", async (reason, options, bound) => {
    const { choice, ms } = await choose(options);
    expect(choice).toBe(reason);
    expect(ms).toBeGreaterThanOrEqual(bound);
    expect(ms).toBeLessThan(bound + 1_000);
  });

  it("uses an earlier list of the same login and program when this one is late", async () => {
    expect((await choose({ list: CATALOG })).choice).toBe(LONG);
    const { choice, ms, killed } = await choose();
    expect({ choice, killed }).toEqual({ choice: LONG, killed: true });
    expect(ms).toBeGreaterThanOrEqual(5_000);
    expect(ms).toBeLessThan(6_000);
  });

  it("waits on when the earlier list does not have the selected model", async () => {
    await choose({ list: JSON.stringify({ models: [{ ...ROW, slug: "older" }] }) });
    const fresh = await choose({ list: CATALOG, listAfterMs: 8_000 });
    expect(fresh.choice).toBe(LONG);
    clearCodexEffortCache();
    await choose({ list: JSON.stringify({ models: [{ ...ROW, slug: "older" }] }) });
    const { choice, ms } = await choose();
    expect(choice).toBe("model_list_late");
    expect(ms).toBeGreaterThanOrEqual(20_000);
  });

  it("reads on when the earlier list named no longer window for the model", async () => {
    const without = JSON.stringify({ models: [{ ...ROW, max_context_window: null }] });
    expect((await choose({ list: without })).choice).toBe("no_longer_window");
    expect((await choose({ list: CATALOG, listAfterMs: 8_000 })).choice).toBe(LONG);
    clearCodexEffortCache();
    await choose({ list: without });
    expect((await choose()).choice).toBe("model_list_late");
  });

  it("launches no list process when Stop comes while the login file is read", async () => {
    let live = true;
    loginRead.before = () => (live = false);
    expect((await choose({ list: CATALOG, live: () => live })).launches).toBe(0);
  });

  it("prefers the list it can read now to the earlier one", async () => {
    await choose({ list: CATALOG });
    const next = JSON.stringify({ models: [{ ...ROW, max_context_window: 900_000 }] });
    expect((await choose({ list: next })).choice).toBe(900_000);
  });

  const relogin = () => writeFileSync(join(home, "auth.json"), '{"account":"other"}');
  it.each([
    ["the daemon reported a login change", () => clearCodexEffortCache(), {}],
    ["the login file changed", relogin, {}],
    ["the login changed during the wait", () => {}, { at: { ms: 3_000, run: relogin } }],
    ["another program is used", () => {}, { bin: "/synthetic/other-codex" }],
    [
      "another service address is set",
      () => {},
      { config: { chatgpt_base_url: "https://example.test/" } },
    ],
  ])("does not reuse earlier sizes when %s", async (_label, change, options) => {
    await choose({ list: CATALOG });
    change();
    expect((await choose(options)).choice).toBe("model_list_late");
  });

  // Moving the whole home keeps the version of the login file inside it.
  const away = () => renameSync(home, join(root, "away"));
  const back = () => renameSync(join(root, "away"), home);

  it("reads the list of a login it cannot identify, and neither keeps nor replaces it", async () => {
    await choose({ list: CATALOG });
    away();
    try {
      expect((await choose({ list: CATALOG })).choice).toBe(LONG);
      const { choice } = await choose({ at: { ms: 3_000, run: back } });
      expect(choice).toBe("model_list_late");
    } finally {
      mkdirSync(home, { recursive: true });
    }
  });

  it("does not take the sizes of the login that replaced this one during the wait", async () => {
    const other = join(root, "other");
    const swap = () => {
      away();
      renameSync(other, home);
      renameSync(join(root, "away"), other);
    };
    mkdirSync(other);
    writeFileSync(join(other, "auth.json"), '{"account":"other"}');
    swap();
    expect((await choose({ list: CATALOG })).choice).toBe(LONG);
    swap();
    expect((await choose({ at: { ms: 3_000, run: swap } })).choice).toBe("model_list_late");
    // The other login itself still has them.
    expect((await choose()).choice).toBe(LONG);
  });

  it.each([
    ["the daemon's clear", () => clearCodexEffortCache()],
    ["a new login file", relogin],
  ])("remembers nothing from a list read across %s", async (_label, onList) => {
    expect((await choose({ list: CATALOG, onList })).choice).toBe(LONG);
    expect((await choose()).choice).toBe("model_list_late");
  });
});
