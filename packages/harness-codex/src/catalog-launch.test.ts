/**
 * #882: the bounds on the waits for a late answer, whose earlier sizes may stand in for
 * a late model list, and the recorded reason. Fake time and fake processes; only the
 * login file and the program are real files. app-server-late-window.test.ts has the
 * real children.
 */
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { spawnProcess } from "@claudexor/core";
import { HarnessRunSpec } from "@claudexor/schema";
import { removeTree } from "@claudexor/util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { codexDefaultContextWindow } from "./app-server-context-window.js";
import type { CodexAppServerRunInput, JsonObject } from "./app-server-protocol.js";
import { CodexCatalogLaunch } from "./catalog-launch.js";
import { clearCodexEffortCache } from "./effort-probe.js";

/** The real reads of the login file in progress, and what further ones wait for first. */
const loginRead = vi.hoisted(() => ({
  pending: 0,
  withheld: undefined as Promise<void> | undefined,
}));
vi.mock("./profile-login-identity.js", async (load) => {
  const real = await load<typeof import("./profile-login-identity.js")>();
  return {
    ...real,
    codexFileVersion: async (path: string) => {
      if (loginRead.withheld) await loginRead.withheld;
      loginRead.pending += 1;
      try {
        return await real.codexFileVersion(path);
      } finally {
        loginRead.pending -= 1;
      }
    },
  };
});

const LONG = 872_000;
const ROW = { slug: "current", context_window: 272_000, max_context_window: LONG };
const CATALOG = JSON.stringify({ models: [ROW] });

/** An inert file that Windows accepts as a program (see core's runtime-env.test.ts). */
function windowsImage(size: number): Buffer {
  const bytes = Buffer.alloc(size);
  bytes.write("MZ", 0, "latin1");
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write("PE\0\0", 0x80, "latin1");
  return bytes;
}

let root: string;
let home: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "claudexor-catalog-launch-"));
  home = join(root, "home");
  mkdirSync(home);
});
afterAll(() => removeTree(root));
beforeEach(() => {
  clearCodexEffortCache();
  writeFileSync(join(home, "auth.json"), "{}");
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

describe("bounded waits, earlier sizes and the recorded reason", () => {
  let clock = 0;
  beforeEach(() => {
    clock = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(performance, "now").mockImplementation(() => clock);
  });
  afterEach(() => {
    loginRead.withheld = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const CONFIG = { model: "current", model_provider: null, model_context_window: null };
  type ListOptions = NonNullable<Parameters<typeof spawnProcess>[2]>;
  const aborted = ({ abortSignal }: ListOptions) =>
    new Promise((resolve) => abortSignal!.addEventListener("abort", resolve));

  /** Real turns of the loop, and every read of the login file they started: fake time
   * must not outrun the real `stat` of a busy machine. */
  const settleReads = async () => {
    for (let turn = 0; turn < 3 || loginRead.pending > 0; turn += 1)
      await new Promise((next) => setImmediate(next));
  };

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
      /** Replaces the list process as a whole. */
      listProcess?: (opts: ListOptions) => ReturnType<typeof spawnProcess>;
      bin?: string;
      cwd?: string;
      version?: string;
      /** The reads of the login file that wait for this: from the launch, or after it. */
      withheld?: { from: "launch" | "discovery"; until: Promise<void> };
      onSettings?: () => void;
      /** Turns of the loop before an app-server answer, and what each turn takes by the clock. */
      answerTurns?: number;
      turnMs?: number;
      at?: { ms: number; run: (stop: AbortController) => void };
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
        if (options.listProcess) {
          yield* options.listProcess(opts);
          return;
        }
        if (options.list === undefined) {
          await aborted(opts);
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
    if (options.cwd) input.spec.cwd = options.cwd;
    const replies: Record<string, JsonObject> = {
      "config/read": { config: { ...CONFIG, ...options.config } },
      "thread/read": { thread: { id: "root", modelProvider: "openai" } },
    };
    const { withheld } = options;
    if (withheld?.from === "launch") loginRead.withheld = withheld.until;
    const launch = new CodexCatalogLaunch(input, home);
    await settleReads();
    await launch.initialized(options.version ?? "0.179.0");
    if (withheld) loginRead.withheld = withheld.until;
    const stop = new AbortController();
    let settled = false;
    const startedAt = clock;
    const choice = codexDefaultContextWindow(
      input,
      launch,
      async (method) => {
        if (method === "config/read") options.onSettings?.();
        if (method === options.silent) await new Promise(() => {});
        if (options.answerTurns)
          await new Promise((resolve) => setTimeout(resolve, options.answerTurns! * 100));
        return replies[method]!;
      },
      stop.signal,
      () => !stop.signal.aborted,
      () => {},
    ).finally(() => (settled = true));
    for (let ms = 0; !settled && ms < 60_000; ms += 100) {
      await settleReads();
      if (options.at?.ms === ms) {
        options.at.run(stop);
        await settleReads();
      }
      if (settled) break;
      clock += options.turnMs ?? 100;
      vi.advanceTimersByTime(100);
    }
    return { choice: await choice, ms: clock - startedAt, killed, launches };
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

  const listing = (window: number) =>
    JSON.stringify({ models: [{ ...ROW, max_context_window: window }] });

  it("prefers the list it can read now to the earlier one", async () => {
    await choose({ list: CATALOG });
    expect((await choose({ list: listing(900_000) })).choice).toBe(900_000);
  });

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  it.each([
    [
      "a failed list whose cleanup is still going on",
      "not_established",
      async function* (opts: ListOptions) {
        opts.onExit?.(1, null);
        await pause(6_000);
        yield { type: "exit" as const, code: 1, signal: null };
      },
    ],
    [
      "a list over the size limit whose cleanup is still going on",
      "not_established",
      async function* () {
        for (let row = 0; row < 5; row += 1)
          yield { type: "stdout" as const, line: "x".repeat(1024 * 1024) };
        await pause(6_000);
        yield { type: "exit" as const, code: null, signal: "SIGKILL" as const };
      },
    ],
    [
      "a malformed list that ended as it was given up on",
      "not_established",
      async function* (opts: ListOptions) {
        await aborted(opts);
        yield { type: "stdout" as const, line: "{" };
        yield { type: "exit" as const, code: 0, signal: null };
      },
    ],
    [
      "a complete list that ended as it was given up on",
      900_000,
      async function* (opts: ListOptions) {
        await aborted(opts);
        yield { type: "stdout" as const, line: listing(900_000) };
        yield { type: "exit" as const, code: 0, signal: null };
      },
    ],
  ])("takes %s over the earlier sizes", async (_label, expected, listProcess) => {
    await choose({ list: CATALOG });
    expect((await choose({ listProcess })).choice).toBe(expected);
  });

  it("ends the whole discovery within one clock bound, the earlier sizes included", async () => {
    await choose({ list: CATALOG });
    // Two answers that take 17 seconds each leave the list one second.
    const slow = { resume: true, answerTurns: 17, turnMs: 1_000 };
    const reused = await choose(slow);
    expect({ choice: reused.choice, launches: reused.launches }).toEqual({
      choice: LONG,
      launches: 1,
    });
    clearCodexEffortCache();
    const none = await choose(slow);
    expect(none.choice).toBe("model_list_late");
    for (const { ms } of [reused, none]) {
      expect(ms).toBeGreaterThanOrEqual(35_000);
      expect(ms).toBeLessThanOrEqual(40_000);
    }
  });

  it("starts no list process once the clock bound is spent", async () => {
    await choose({ list: CATALOG });
    // The second answer arrives in the last tick, a second past the bound.
    const spent = { resume: true, answerTurns: 18, turnMs: 1_000 };
    expect(await choose(spent)).toMatchObject({ choice: LONG, launches: 0 });
    clearCodexEffortCache();
    expect(await choose(spent)).toMatchObject({ choice: "model_list_late", launches: 0 });
  });

  describe("when the login file does not answer", () => {
    /** Reads that wait for `release`, as on a network volume that went away. */
    const withhold = (from: "launch" | "discovery") => {
      let release!: () => void;
      const until = new Promise<void>((resolve) => (release = resolve));
      return { withheld: { from, until }, release };
    };
    const LATER = { list: listing(999_000) };

    it("uses the list it reads, and stores nothing once the file answers after all", async () => {
      const { withheld, release } = withhold("discovery");
      const { choice, ms } = await choose({ ...LATER, withheld });
      expect(choice).toBe(999_000);
      expect(ms).toBeLessThanOrEqual(2_000);
      release();
      loginRead.withheld = undefined;
      await settleReads();
      expect((await choose()).choice).toBe("model_list_late");
    });

    it("ends a silent list at its own limit without the earlier sizes", async () => {
      await choose({ list: CATALOG });
      const { withheld } = withhold("discovery");
      const { choice, ms, killed } = await choose({ withheld });
      expect({ choice, killed }).toEqual({ choice: "model_list_late", killed: true });
      expect(ms).toBeLessThanOrEqual(23_000);
    });

    it("waits for nothing when it was already so at the launch", async () => {
      await choose({ list: CATALOG });
      const { withheld, release } = withhold("launch");
      expect(await choose({ ...LATER, withheld })).toMatchObject({ choice: 999_000, ms: 0 });
      release();
      loginRead.withheld = undefined;
      await settleReads();
      expect((await choose()).choice).toBe(LONG); // Still the first list.
    });

    it.each([
      ["after the list was read", LATER, 200],
      ["while an earlier size is looked up", {}, 5_200],
    ])("is released at once by Stop %s", async (_label, options, ms) => {
      await choose({ list: CATALOG });
      const { withheld } = withhold("discovery");
      const at = { ms, run: (stop: AbortController) => stop.abort() };
      const stopped = await choose({ ...options, withheld, at });
      expect(stopped).toMatchObject({ launches: 1, ms });
    });
  });

  const relogin = () => writeFileSync(join(home, "auth.json"), '{"account":"other"}');
  it.each([
    ["the daemon reported a login change", () => clearCodexEffortCache(), {}],
    ["the login file changed", relogin, {}],
    ["the login changed during the wait", () => {}, { at: { ms: 3_000, run: relogin } }],
    ["the program reports another version", () => {}, { version: "0.180.0" }],
    ["the program reports no version", () => {}, { version: "" }],
    [
      "another service address is set",
      () => {},
      { config: { chatgpt_base_url: "https://example.test/" } },
    ],
    ["the service address is not readable", () => {}, { config: { openai_base_url: 1 } }],
  ])("does not reuse earlier sizes when %s", async (_label, change, options) => {
    await choose({ list: CATALOG });
    change();
    expect((await choose(options)).choice).toBe("model_list_late");
  });

  it("does not reuse the sizes of another program, or of one replaced during the wait", async () => {
    const bin = join(root, "other-codex.exe");
    writeFileSync(bin, windowsImage(512), { mode: 0o755 });
    await choose({ list: CATALOG });
    expect((await choose({ bin })).choice).toBe("model_list_late");
    await choose({ bin, list: listing(900_000) });
    expect((await choose({ bin })).choice).toBe(900_000);
    const replace = () => writeFileSync(bin, windowsImage(1_024), { mode: 0o755 });
    expect((await choose({ bin, at: { ms: 3_000, run: replace } })).choice).toBe("model_list_late");
  });

  it("tells apart the programs that one relative name means in two working directories", async () => {
    const bin = "./codex.exe";
    for (const name of ["daemon", "job1", "job2"]) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, bin), windowsImage(512), { mode: 0o755 });
    }
    const daemonCwd = process.cwd();
    process.chdir(join(root, "daemon"));
    try {
      await choose({ bin, cwd: join(root, "job1"), list: CATALOG });
      expect((await choose({ bin, cwd: join(root, "job1") })).choice).toBe(LONG);
      expect((await choose({ bin, cwd: join(root, "job2") })).choice).toBe("model_list_late");
    } finally {
      process.chdir(daemonCwd);
    }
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
    // The app-server already runs under the first login when the other one replaces it.
    swap();
    expect((await choose({ onSettings: swap })).choice).toBe("model_list_late");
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
