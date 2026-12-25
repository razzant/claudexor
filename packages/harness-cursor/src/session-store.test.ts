/**
 * #409: the engine resumes a Cursor chat only from the folder the next run will read. Each run
 * here goes through the real adapter and the environment its child would get; the process itself
 * is replaced by cursor-agent 2026.12.15's own path rule, so a launch env that drifts from the
 * looked-up folder fails. Nothing is spawned.
 */
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  composeSpawnEnv,
  CONTINUITY_PROFILE_LOCATOR_ENV,
  RunPreparationError,
  type EnvMap,
} from "@claudexor/core";
import { HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import { createCursorAdapter } from "./index.js";

const ID = "0b6c2a54-6f0e-4c1e-9a53-3a1d2c4b5e6f";
const store = createCursorAdapter().resumeStore!;
let root: string;
let cwd: string;
let account: string;
let laneHome: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "cursor-session-store-")));
  cwd = join(root, "project");
  mkdirSync(cwd);
  account = join(root, "engine", "profiles", "cursor-a");
  laneHome = join(root, "lane");
  vi.stubEnv("CLAUDEXOR_CONFIG_DIR", join(root, "engine"));
  vi.stubEnv("CLAUDEXOR_CURSOR_BIN", join(root, "never-started"));
  for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, join(root, "host"));
  for (const name of ["CURSOR_CONFIG_DIR", "XDG_CONFIG_HOME"]) vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

interface Run {
  /** On the account's login; otherwise on an API key. */
  login?: boolean;
  /** In a thread's lane: under its HOME, as an Ask turn is, or as an ordinary Agent turn,
   * which takes from the lane only what the store asks for. */
  lane?: "home" | "agent";
  over?: Record<string, unknown>;
}
const specEnv = ({ lane }: Run): Record<string, string> => {
  const env = { HOME: laneHome, XDG_CONFIG_HOME: join(laneHome, ".config") };
  return lane === "home" ? env : lane === "agent" ? store.laneEnv(env) : {};
};
/** What the engine looks this run's store up with. */
const storeEnv = (run: Run): EnvMap => ({
  ...specEnv(run),
  ...(run.login ? { [CONTINUITY_PROFILE_LOCATOR_ENV]: account } : {}),
});
const locate = (run: Run, at = cwd, nativeSessionId = ID) =>
  store.locate({ nativeSessionId, cwd: at }, storeEnv(run));

/** Where cursor-agent keeps the chat of a process started in `cwd` with this environment. */
function keptChat(env: NodeJS.ProcessEnv): string {
  const { CURSOR_CONFIG_DIR: named, XDG_CONFIG_HOME: xdg, HOME: home } = env;
  const config = named || (xdg ? join(xdg, "cursor") : join(String(home), ".cursor"));
  const folder = createHash("md5").update(cwd).digest("hex");
  const file = join(config, "chats", folder, ID, "store.db");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "chat");
  return realpathSync(file);
}

type During = (env: NodeJS.ProcessEnv) => void;

/** Runs the adapter: its events and the chat its process kept, if one started. */
async function launch(run: Run, during: During = () => {}) {
  let chat = "";
  const adapter = createCursorAdapter({
    detectVersion: async () => "fixture",
    nativeAuthOk: async () => ({ kind: "authenticated" }),
    cursorApiKey: () => "fixture-key",
    smokeIsolatedApiKey: async () => ({ ok: true, detail: "fixture" }),
    listCursorModels: async () => [],
    runCliHarness: async function* (opts) {
      const env = composeSpawnEnv(opts.spec.env_inheritance, opts.env);
      during(env);
      chat = keptChat(env);
      yield { type: "completed", session_id: opts.spec.session_id, ts: "2026-12-01T00:00:00.000Z" };
    },
  });
  const row = {
    profile_id: "a",
    harness_id: "cursor",
    display_name: "A",
    credential_kind: "config_dir_login",
    isolation_locator: account,
  };
  const spec = HarnessRunSpec.parse({
    session_id: "s",
    intent: "implement",
    prompt: "p",
    cwd,
    env: specEnv(run),
    ...(run.login ? { credential_profile: row } : {}),
    ...run.over,
  });
  const events: HarnessEvent[] = [];
  for await (const event of adapter.run(spec)) events.push(event);
  return { chat, events };
}

/** The chat a run that went well kept. */
async function chatOf(run: Run, during?: During): Promise<string> {
  const { chat, events } = await launch(run, during);
  for (const event of events) expect(event).not.toHaveProperty("error");
  return chat;
}

const key = { auth_preference: "api_key" };
const clean = { env_inheritance: "clean" };
const mcp = { extra_mcp_servers: [{ name: "fixture", command: "/fixture/mcp" }] };
const context = { model_hint: "context/1m/gemini-4-neon-xhigh" };

describe("where a run's chat is looked up", () => {
  const rows: { run: string; how: Run; host?: string; config: () => string }[] = [
    {
      run: "a login in its own store",
      how: { login: true },
      config: () => join(account, ".cursor"),
    },
    {
      run: "a login in a lane",
      how: { login: true, lane: "home" },
      config: () => join(laneHome, ".cursor"),
    },
    {
      run: "a thread's Agent on a login",
      how: { login: true, lane: "agent" },
      config: () => join(laneHome, ".cursor"),
    },
    {
      run: "a thread's Agent on a login and a context model",
      how: { login: true, lane: "agent", over: context },
      config: () => join(laneHome, ".cursor"),
    },
    // One lane, one folder: with XDG_CONFIG_HOME set, a plain run used to keep its chats apart.
    {
      run: "a key in a lane",
      how: { lane: "home", over: key },
      config: () => join(laneHome, ".cursor"),
    },
    {
      run: "a key with injected MCP in a lane",
      how: { lane: "home", over: { ...key, ...mcp } },
      config: () => join(laneHome, ".cursor"),
    },
    {
      run: "a key on a context model in a lane",
      how: { lane: "home", over: { ...key, ...context } },
      config: () => join(laneHome, ".cursor"),
    },
    { run: "a key outside any lane", how: {}, config: () => join(root, "host", ".cursor") },
    {
      run: "a key outside any lane under the host's XDG_CONFIG_HOME",
      how: {},
      host: "XDG_CONFIG_HOME",
      config: () => join(root, "elsewhere", "cursor"),
    },
  ];
  it.each(rows)("is where $run keeps it", async ({ how, host, config }) => {
    if (host) vi.stubEnv(host, join(root, "elsewhere"));
    expect(await locate(how)).toEqual({ found: false });
    const file = await chatOf(how);
    expect(file.startsWith(join(config(), "chats"))).toBe(true);
    expect(await chatOf({ ...how, over: { ...how.over, ...clean } })).toBe(file);
    const { mtimeMs } = statSync(file);
    expect(await locate(how)).toEqual({ found: true, file, mtimeMs, sidecars: [] });
    // In any other folder the CLI would begin an empty chat under this id.
    expect(await locate(how, root)).toEqual({ found: false });
  });

  it("is one place for every turn of a thread, and another for its account outside it", async () => {
    const turns: Run[] = [
      { login: true, lane: "agent" },
      { login: true, lane: "home" },
    ];
    const kept = await chatOf(turns[0]!);
    for (const turn of [...turns, ...turns]) {
      expect(await locate(turn)).toMatchObject({ found: true, file: kept });
      expect(await chatOf(turn)).toBe(kept);
    }
    const own = { login: true };
    expect(await locate(own)).toEqual({ found: false });
    const apart = await chatOf(own);
    expect(apart).not.toBe(kept);
    expect(await locate(own)).toMatchObject({ file: apart });
    for (const turn of turns) expect(await locate(turn)).toMatchObject({ file: kept });
  });

  it("is unknown when only the host names the folder: a clean run is not told", async () => {
    vi.stubEnv("CURSOR_CONFIG_DIR", join(root, "elsewhere"));
    const mirrored = await chatOf({});
    expect(mirrored.startsWith(join(root, "elsewhere", "chats"))).toBe(true);
    const untold = await chatOf({ over: clean });
    expect(untold.startsWith(join(root, "host", ".cursor", "chats"))).toBe(true);
    expect(await locate({})).toEqual({ found: false });
    // An account and a lane name their own folder, whatever the host says.
    const named: Run[] = [
      { login: true },
      { login: true, lane: "home" },
      { login: true, lane: "agent" },
      { lane: "home", over: key },
    ];
    for (const run of named) {
      const file = await chatOf(run);
      expect(await locate(run)).toMatchObject({ found: true, file });
    }
  });

  it.skipIf(process.platform === "win32")("follows a linked working folder", async () => {
    const file = await chatOf({ login: true });
    symlinkSync(cwd, join(root, "link"));
    expect(await locate({ login: true }, join(root, "link"))).toMatchObject({ found: true, file });
  });

  it("takes neither an emptied file nor a folder for a chat", async () => {
    const file = await chatOf({ login: true });
    expect(await locate({ login: true })).toMatchObject({ found: true, file });
    truncateSync(file);
    expect(await locate({ login: true })).toEqual({ found: false });
    rmSync(file);
    mkdirSync(file);
    expect(await locate({ login: true })).toEqual({ found: false });
  });

  it("never leaves the store by the id, and an unreadable account is not a missing chat", async () => {
    await chatOf({ login: true });
    expect(await locate({ login: true }, cwd, `../${ID}`)).toEqual({ found: false });
    account = join(root, "outside");
    for (const lane of [undefined, "agent"] as const)
      await expect(locate({ login: true, lane })).rejects.toThrow(/must live under/);
  });
});

describe("a thread's Agent turn on an account", () => {
  const agent: Run = { login: true, lane: "agent" };
  const own = {
    "cli-config.json": '{"model":"own","permissions":{"allow":["Shell(ls)"]}}',
    "mcp.json": '{"mcpServers":{"own":{"command":"/fixture/own"}}}',
    "permissions.json": '{"autoRun":["ls"]}',
  };
  const textsIn = (dir: string) =>
    Object.fromEntries(
      Object.keys(own).map((name) => [name, readFileSync(join(dir, name), "utf8")]),
    );
  let settings: string;
  beforeEach(() => {
    settings = join(account, ".cursor");
    mkdirSync(settings, { recursive: true });
    for (const [name, text] of Object.entries(own)) writeFileSync(join(settings, name), text);
  });

  it("reads its account's settings beside its thread's chats and changes neither's", async () => {
    // What the thread's Ask and Plan turns read.
    const lane = join(laneHome, ".cursor");
    mkdirSync(lane, { recursive: true });
    writeFileSync(join(lane, "cli-config.json"), '{"model":"lane"}');
    await chatOf(agent, (env) => {
      expect([env["HOME"], env["CURSOR_DATA_DIR"]]).toEqual([account, settings]);
      const config = env["CURSOR_CONFIG_DIR"]!;
      expect(textsIn(config)).toEqual(own);
      // As `--model` does.
      writeFileSync(join(config, "cli-config.json"), '{"model":"asked","maxMode":true}');
    });
    expect(textsIn(settings)).toEqual(own);
    expect(readFileSync(join(lane, "cli-config.json"), "utf8")).toBe('{"model":"lane"}');
    // The run's own folder is gone, and the account was left no chat.
    expect(readdirSync(laneHome)).toEqual([".cursor"]);
    expect(readdirSync(lane).sort()).toEqual(["chats", "cli-config.json"]);
    expect(readdirSync(settings).sort()).toEqual(Object.keys(own));
  });

  it("gets injected MCP servers among its account's, for that run alone", async () => {
    const servers = async (over: Record<string, unknown>) => {
      const read: string[][] = [];
      await chatOf({ ...agent, over }, (env) => {
        // cursor-agent takes user MCP from HOME; the run's config folder says the same.
        for (const dir of [join(env["HOME"]!, ".cursor"), env["CURSOR_CONFIG_DIR"]!]) {
          const { mcpServers } = JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8"));
          read.push(Object.keys(mcpServers).sort());
        }
      });
      return read;
    };
    const both = ["fixture", "own"];
    expect(await servers(mcp)).toEqual([both, both]);
    expect(await servers({})).toEqual([["own"], ["own"]]);
  });

  it("does not start when its account's rules cannot be read", async () => {
    rmSync(join(settings, "permissions.json"));
    mkdirSync(join(settings, "permissions.json"));
    const started = vi.fn();
    const refusal = await launch(agent, started).catch((error: unknown) => error);
    // Typed, so the engine neither repeats it nor runs the turn on another account.
    expect(refusal).toBeInstanceOf(RunPreparationError);
    expect(String(refusal)).toMatch(/permissions\.json could not be copied .*nothing was spawned/);
    expect(started).not.toHaveBeenCalled();
    expect(readdirSync(laneHome)).toEqual([".cursor"]);
  });
});
