import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { stampCredentialProfileSelection, type CliRunLoopOptions } from "@claudexor/core";
import { ExtraMcpServer, HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import { createCursorAdapter } from "./index.js";
import { resolveCursorMcpConfigDir } from "./mcp-config.js";
import { resolveCursorRunRoute } from "./profile.js";
import { smokeIsolatedApiKey } from "./smoke.js";
import type { CursorStatusRead } from "./status-cache.js";

/**
 * A scoped HOME owns Cursor's Windows user folders in the key route's run,
 * model inventory and smoke alike (INV-067/135). Portable: the adapter reads
 * `process.platform`, reported here for the duration of each call. Nothing is
 * spawned: the run loop, lister and smoke capture are injected.
 */
type Env = Record<string, string | null | undefined>;

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

async function onPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: platform });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

function lane(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cursor scoped env ")));
  roots.push(root);
  return root;
}

/** The adapter over injected seams; `runs` and `lists` receive each env. */
function adapterFor(
  cwd: string,
  runs: Env[],
  lists: Env[],
  args: string[][] = [],
  nativeAuthOk: CursorStatusRead = async () => ({ kind: "loggedOut" }),
) {
  // An absent override: the key smoke's program observation selects nothing,
  // so no installed Cursor CLI is ever asked for its version.
  vi.stubEnv("CLAUDEXOR_CURSOR_BIN", join(cwd, "never-started"));
  return createCursorAdapter({
    detectVersion: async () => "fixture",
    nativeAuthOk,
    cursorApiKey: () => "fixture-key",
    smokeIsolatedApiKey: async () => ({ ok: true, detail: "fixture" }),
    listCursorModels: async (listed) => {
      lists.push({ ...listed });
      return [];
    },
    runCliHarness: async function* (opts: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
      runs.push({ ...opts.env });
      args.push([...opts.args]);
      yield { type: "completed", session_id: opts.spec.session_id, ts: "2026-01-01T00:00:00.000Z" };
    },
  });
}

/** The env each injected seam received, for one key-route run and one inventory read. */
async function keyRoute(
  platform: NodeJS.Platform,
  env: Env,
  cwd: string,
  servers: ExtraMcpServer[] = [],
) {
  const runs: Env[] = [];
  const lists: Env[] = [];
  const args: string[][] = [];
  const adapter = adapterFor(cwd, runs, lists, args);
  const spec = HarnessRunSpec.parse({
    session_id: "s-scoped",
    intent: "review",
    prompt: "fixture",
    cwd,
    auth_preference: "api_key",
    env,
    extra_mcp_servers: servers,
  });
  const events: HarnessEvent[] = [];
  await onPlatform(platform, async () => {
    for await (const event of adapter.run(spec)) events.push(event);
    await adapter.models!({ env, authPreference: "api_key", cwd });
  });
  expect(events.at(-1)?.type).toBe("completed");
  expect(runs).toHaveLength(1);
  expect(lists).toHaveLength(1);
  return { run: runs[0]!, list: lists[0]!, args: args[0]!, events };
}

/** A run pinned to an account with a login of its own. */
function loginSpec(cwd: string, profileHome: string, env: Env, over: object = {}): HarnessRunSpec {
  const spec = HarnessRunSpec.parse({
    session_id: "s-profile",
    intent: "review",
    prompt: "fixture",
    cwd,
    auth_preference: "subscription",
    credential_profile: {
      profile_id: "fixture",
      harness_id: "cursor",
      display_name: "Fixture",
      credential_kind: "config_dir_login",
      isolation_locator: profileHome,
      secret_ref: null,
      enabled: true,
      created_at: null,
    },
    env,
    ...over,
  });
  stampCredentialProfileSelection(spec, { pinned: true });
  return spec;
}

const owned = (home: string) => ({
  USERPROFILE: home,
  APPDATA: join(home, "AppData", "Roaming"),
  CURSOR_CONFIG_DIR: join(home, ".cursor"),
  CURSOR_DATA_DIR: join(home, ".cursor"),
});

it("gives a scoped HOME the Windows user folders for the key route's run and inventory", async () => {
  const home = lane();
  const { run, list } = await keyRoute("win32", { HOME: home }, home);
  for (const env of [run, list]) {
    expect(env).toMatchObject({ HOME: home, ...owned(home), CURSOR_API_KEY: "fixture-key" });
    // The installed program stays reachable where the daemon finds it.
    expect(env).not.toHaveProperty("LOCALAPPDATA");
  }
});

it("keeps the caller's own values, in any case, without a second spelling", async () => {
  const home = lane();
  const config = join(home, "own-config");
  const env = { HOME: home, userprofile: join(home, "own-profile"), CURSOR_CONFIG_DIR: config };
  const { run, list } = await keyRoute("win32", env, home);
  for (const seen of [run, list]) {
    expect(seen).toMatchObject({
      userprofile: join(home, "own-profile"),
      CURSOR_CONFIG_DIR: config,
      APPDATA: join(home, "AppData", "Roaming"),
      CURSOR_DATA_DIR: join(home, ".cursor"),
    });
    expect(seen).not.toHaveProperty("USERPROFILE");
  }
});

it("leaves the unscoped route unchanged and tells a POSIX run its config folder alone", async () => {
  const home = lane();
  const unscoped = await keyRoute("win32", { FIXTURE_ONLY: "1" }, home);
  // A lane sets XDG_CONFIG_HOME, which the CLI would follow away from `<HOME>/.cursor` (#409).
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
  const posix = await keyRoute("linux", env, home);
  const { CURSOR_CONFIG_DIR, ...rest } = owned(home);
  for (const seen of [unscoped.run, unscoped.list, posix.list])
    expect(seen).not.toHaveProperty("CURSOR_CONFIG_DIR");
  for (const seen of [unscoped.run, unscoped.list, posix.run, posix.list])
    for (const key of Object.keys(rest)) expect(seen).not.toHaveProperty(key);
  expect(posix.run).toMatchObject({ ...env, CURSOR_CONFIG_DIR, CURSOR_API_KEY: "fixture-key" });
});

it("reads a scoped HOME in any Windows spelling, while POSIX names stay exact", async () => {
  const home = lane();
  const { run, list } = await keyRoute("win32", { Home: home }, home);
  for (const env of [run, list]) {
    expect(env).toMatchObject({ Home: home, ...owned(home), CURSOR_API_KEY: "fixture-key" });
    expect(env).not.toHaveProperty("HOME");
  }
  const configDir = (platform: NodeJS.Platform) =>
    onPlatform(platform, async () => resolveCursorMcpConfigDir({ Home: home }));
  expect(await configDir("win32")).toBe(join(home, ".cursor"));
  expect(await configDir("linux")).toBeNull();
});

it.each(["win32", "linux"] as const)(
  "resolves mixed-case HOME for named-profile run, inventory and MCP state on %s",
  async (platform) => {
    const root = lane();
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", root);
    const profileHome = join(root, "profiles", "cursor-fixture");
    const laneHome = join(root, "run-lane");
    const scoped = platform === "win32";
    const stateDir = join(scoped ? laneHome : profileHome, ".cursor");
    const otherDir = join(scoped ? profileHome : laneHome, ".cursor");
    const command = join(root, "unused-mcp");
    const env = { Home: laneHome };
    const spec = loginSpec(root, profileHome, env, {
      extra_mcp_servers: [{ name: "fixture", command }],
    });
    const runs: Env[] = [];
    const lists: Env[] = [];
    const args: string[][] = [];
    const nativeAuthOk = vi.fn<CursorStatusRead>(async () => ({ kind: "authenticated" }));
    const adapter = adapterFor(root, runs, lists, args, nativeAuthOk);
    await onPlatform(platform, async () => {
      const route = await resolveCursorRunRoute(
        spec,
        { nativeAuthOk, resolveProfileSecret: () => null },
        async () => {
          throw new Error("named profile unexpectedly used the default route");
        },
        undefined,
        { admitLastPositive: false, pinned: true },
      );
      expect(route).toMatchObject({ route: "local_session", scopedHome: scoped });
      for await (const event of adapter.run(spec)) expect(event.type).not.toBe("error");
      await adapter.models!({ env, credentialProfile: spec.credential_profile!, cwd: root });
    });
    expect(runs).toHaveLength(1);
    expect(lists).toHaveLength(1);
    expect(nativeAuthOk).toHaveBeenCalledTimes(3);
    for (const seen of [...runs, ...lists, ...nativeAuthOk.mock.calls.map(([probe]) => probe)]) {
      expect(seen).toMatchObject({
        HOME: profileHome,
        ...owned(profileHome),
        XDG_CONFIG_HOME: join(profileHome, ".config"),
        CURSOR_CONFIG_DIR: stateDir,
        CURSOR_DATA_DIR: stateDir,
        AGENT_CLI_CREDENTIAL_STORE: "file",
        CURSOR_API_KEY: null,
      });
    }
    expect(args[0]).toContain("--approve-mcps");
    expect(JSON.parse(readFileSync(join(stateDir, "mcp.json"), "utf8"))).toEqual({
      mcpServers: { fixture: { command, args: [] } },
    });
    expect(existsSync(join(otherDir, "mcp.json"))).toBe(false);
  },
);

it("gives a thread's Agent its account's Windows folders and its thread's chats (#409)", async () => {
  const root = lane();
  vi.stubEnv("CLAUDEXOR_CONFIG_DIR", root);
  const profileHome = join(root, "profiles", "cursor-fixture");
  const laneHome = join(root, "thread-lane");
  const runs: Env[] = [];
  const adapter = adapterFor(root, runs, [], [], async () => ({ kind: "authenticated" }));
  await onPlatform("win32", async () => {
    const env = adapter.resumeStore!.laneEnv({ HOME: laneHome });
    for await (const event of adapter.run(loginSpec(root, profileHome, env)))
      expect(event.type).not.toBe("error");
  });
  expect(runs).toEqual([
    expect.objectContaining({
      HOME: profileHome,
      ...owned(profileHome),
      CURSOR_CONFIG_DIR: expect.stringContaining(join(laneHome, ".cursor-run-")),
    }),
  ]);
  expect(existsSync(join(laneHome, ".cursor", "chats"))).toBe(true);
});

it("writes MCP servers to the caller's own config dir, under its spelling alone", async () => {
  const home = lane();
  const config = join(home, "own-config");
  const belt = ExtraMcpServer.parse({
    name: "claudexor",
    command: "/usr/bin/node",
    args: ["/opt/claudexord.js", "mcp", "serve-belt"],
  });
  const env = { HOME: home, cursor_config_dir: config };
  const { run, args } = await keyRoute("win32", env, home, [belt]);
  expect(args).toContain("--approve-mcps");
  const written = JSON.parse(readFileSync(join(config, "mcp.json"), "utf8"));
  expect(Object.keys(written.mcpServers)).toEqual(["claudexor"]);
  expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);
  expect(run).toMatchObject({ cursor_config_dir: config });
  expect(run).not.toHaveProperty("CURSOR_CONFIG_DIR");
});

const syntheticMarker = "ghp_" + "b2".repeat(18);

it("masks the MCP disclosure without changing the selected path or file data", async () => {
  const home = lane();
  const config = join(home, syntheticMarker);
  const mcpPath = join(config, "mcp.json");
  const original = `{"fixture":"${syntheticMarker}"\r\n`;
  const command = join(home, "unused-mcp");
  const server = ExtraMcpServer.parse({ name: "fixture", command, args: [syntheticMarker] });
  mkdirSync(config);
  writeFileSync(mcpPath, original);
  const { run, events } = await keyRoute("win32", { HOME: home, cursor_config_dir: config }, home, [
    server,
  ]);
  const notice = events.find((event) => event.payload?.["code"] === "cursor_mcp_config_disclosure");
  expect(notice?.type).toBe("message");
  expect(notice?.payload?.["detail"]).toContain("was unreadable; original bytes preserved");
  expect(notice?.payload?.["detail"]).toContain(join(home, "[redacted]", "mcp.json"));
  expect(notice?.payload?.["detail"]).not.toContain(syntheticMarker);
  expect(run["cursor_config_dir"]).toBe(config);
  expect(JSON.parse(readFileSync(mcpPath, "utf8"))).toEqual({
    mcpServers: { fixture: { command, args: [syntheticMarker] } },
  });
  const backups = readdirSync(config).filter((name) => name.startsWith("mcp.json.invalid-"));
  expect(backups).toHaveLength(1);
  expect(readFileSync(join(config, backups[0]!), "utf8")).toBe(original);
});

it("gives a Windows folder left undefined its scoped value and keeps a removal", async () => {
  const home = lane();
  const lists: Env[] = [];
  const adapter = adapterFor(home, [], lists);
  const env: Env = { HOME: home, appdata: undefined, CURSOR_DATA_DIR: null };
  await onPlatform("win32", () => adapter.models!({ env, authPreference: "api_key", cwd: home }));
  expect(lists).toHaveLength(1);
  expect(lists[0]).toMatchObject({
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    CURSOR_CONFIG_DIR: join(home, ".cursor"),
    CURSOR_DATA_DIR: null,
  });
  expect(lists[0]).not.toHaveProperty("appdata");
});

it("gives the key smoke the same folders under its own throwaway HOME", async () => {
  const base = lane();
  // The bin is never started: the capture below stands in for the spawn.
  vi.stubEnv("CLAUDEXOR_CURSOR_BIN", join(base, "never-started.cmd"));
  let smokeEnv: Env | undefined;
  const result = await onPlatform("win32", () =>
    smokeIsolatedApiKey("fixture-key", {
      makeBaseDir: () => base,
      cleanupBase: async () => {},
      runCapture: async (_bin, _args, opts) => {
        smokeEnv = { ...opts?.env };
        return {
          code: 0,
          signal: null,
          stdout:
            `${JSON.stringify({ type: "system", apiKeySource: "env" })}\n` +
            `${JSON.stringify({ type: "result", result: "OK" })}\n`,
          stderr: "",
        };
      },
    }),
  );
  expect(result.ok).toBe(true);
  const home = join(base, "home");
  expect(smokeEnv).toMatchObject({ HOME: home, ...owned(home), CURSOR_API_KEY: "fixture-key" });
  expect(smokeEnv).not.toHaveProperty("LOCALAPPDATA");
});

it("masks a thrown key smoke diagnostic while preserving its cause and cleanup", async () => {
  const base = lane();
  vi.stubEnv("CLAUDEXOR_CURSOR_BIN", join(base, "never-started.cmd"));
  const runCapture = vi.fn(async () => {
    throw new Error(`fixture capture unavailable: ${syntheticMarker}\nloses no first-line context`);
  });
  const cleanupBase = vi.fn(async (_base: string) => {});
  const result = await onPlatform("win32", () =>
    smokeIsolatedApiKey("fixture-key", { makeBaseDir: () => base, runCapture, cleanupBase }),
  );
  expect(runCapture).toHaveBeenCalledTimes(1);
  expect(result).toEqual({
    ok: false,
    detail: "isolated cursor-agent API-key smoke failed (fixture capture unavailable: [redacted])",
  });
  expect(cleanupBase).toHaveBeenCalledTimes(1);
  expect(cleanupBase).toHaveBeenCalledWith(base);
});
