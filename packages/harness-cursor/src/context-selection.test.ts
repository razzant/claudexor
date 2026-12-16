import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelSelectionRequiredError, type CliRunLoopOptions } from "@claudexor/core";
import { HarnessModel, HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import { runCursorContextSelection } from "./context-run.js";
import { createCursorAdapter } from "./index.js";
import { parseCursorEvent } from "./parse.js";
import { applyCursorRunProcessing, prepareCursorProcessing } from "./processing.js";

const SELECTOR = "context/1m/gemini-4-neon-xhigh";
const NATIVE = "gemini-4-neon[context=1m,reasoning_effort=xhigh]";
const rows = (...ids: string[]) => ids.map((id) => HarnessModel.parse({ id }));
// A flat list that someday lists the bracket id itself and a Fast pair of it.
const PAIRED = rows(NATIVE, `${NATIVE}-fast`, "gemini-4-neon-xhigh", "gemini-4-neon-xhigh-fast");
const USER_MCP = '{"mcpServers":{"user_tools":{"command":"/fixture/user-tools"}}}';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const scratch = () => {
  const root = mkdtempSync(join(tmpdir(), "cursor-context-"));
  roots.push(root);
  return root;
};
const spec = (over: Record<string, unknown> = {}) =>
  HarnessRunSpec.parse({
    session_id: "context-run",
    intent: "explain",
    cwd: tmpdir(),
    prompt: "fixture",
    model_hint: SELECTOR,
    ...over,
  });

describe("a context selector's processing", () => {
  it("sends its exact expansion even when the list offers that id with a Fast pair", () => {
    for (const preference of [undefined, "fast", "standard", "economy"] as const) {
      for (const allowPaid of [true, false]) {
        const prepared = prepareCursorProcessing(preference, SELECTOR, PAIRED, allowPaid, "xhigh");
        expect(prepared.model).toBe(NATIVE);
        // An explicit native choice of unknown price, with a preference or without
        // one: never the ordinary included service, and no tier is claimed.
        expect(prepared.receipt).toMatchObject({
          requested: preference ?? null,
          submitted: null,
          submittedNative: NATIVE,
          reason: "native_explicit",
          source: "cursor_context_selector",
        });
        expect(prepared.costBasis).toMatchObject({ nativeMode: NATIVE, kind: "unknown" });
        expect(prepared.effort).toMatchObject({ submitted: "xhigh", resolution: "exact" });
      }
    }
    // The ordinary id keeps its listed pair exactly as before.
    expect(prepareCursorProcessing("fast", "gemini-4-neon-xhigh", PAIRED).model).toBe(
      "gemini-4-neon-xhigh-fast",
    );
  });

  it("refuses a contradicting effort before any list read and adds no argument", async () => {
    const args: string[] = [];
    let reads = 0;
    const listModels = async () => (reads++, PAIRED);
    await expect(
      applyCursorRunProcessing(spec({ effort_hint: "high" }), listModels, {}, args),
    ).rejects.toBeInstanceOf(ModelSelectionRequiredError);
    expect([reads, args]).toEqual([0, []]);
  });

  it("records unknown pricing for the literal native expansion without reinterpreting its effort or argv", async () => {
    const args: string[] = [];
    let reads = 0;
    const listModels = async () => (reads++, PAIRED);
    const prepared = await applyCursorRunProcessing(
      spec({ model_hint: NATIVE }),
      listModels,
      {},
      args,
    );
    expect([reads, args]).toEqual([0, ["--model", NATIVE]]);
    expect(prepared.limitScopeModel).toBe(NATIVE);
    expect(prepared.spec?.processing).toMatchObject({
      requested: null,
      submitted: null,
      submittedNative: NATIVE,
      reason: "native_explicit",
      source: "cursor_native_model_id",
    });
    expect(prepared.spec?.processing_cost_basis).toMatchObject({
      nativeMode: NATIVE,
      kind: "unknown",
    });

    // Manual effort does not acquire selector validation. The ordinary
    // processing pair can still select its Fast id where it used to.
    expect(prepareCursorProcessing("standard", NATIVE, PAIRED, false, "high")).toMatchObject({
      model: NATIVE,
      receipt: { submitted: null, reason: "native_explicit" },
      effort: { resolution: "omitted" },
    });
    expect(prepareCursorProcessing("fast", NATIVE, PAIRED).model).toBe(`${NATIVE}-fast`);
  });

  it("sends the expansion without a list read, and refuses a carried id that is not it", async () => {
    let reads = 0;
    const listModels = async () => (reads++, PAIRED);
    const args: string[] = [];
    const fresh = await applyCursorRunProcessing(spec(), listModels, {}, args);
    expect(args).toEqual(["--model", NATIVE]);
    expect(fresh.limitScopeModel).toBe(NATIVE);
    // With no preference the run still records the pair's price as unknown.
    expect(fresh.spec?.processing).toMatchObject({ requested: null, reason: "native_explicit" });
    expect(fresh.spec?.processing_cost_basis).toMatchObject({ kind: "unknown" });
    const receipt = (submittedNative: string | null) => ({
      requested: "fast" as const,
      submitted: null,
      submittedNative,
      observed: "unknown" as const,
      observedNative: [],
      reason: null,
      source: "fixture",
    });
    const carried: string[] = [];
    await applyCursorRunProcessing(spec({ processing: receipt(NATIVE) }), listModels, {}, carried);
    expect(carried).toEqual(["--model", NATIVE]);
    for (const wrong of [`${NATIVE}-fast`, "gemini-4-neon-xhigh", null]) {
      const none: string[] = [];
      await expect(
        applyCursorRunProcessing(spec({ processing: receipt(wrong) }), listModels, {}, none),
      ).rejects.toThrow(/instead of its own expansion/);
      expect(none).toEqual([]);
    }
    expect(reads).toBe(0);
  });
});

/** A lane as a Claudexor account row leaves it: config, rules, a credential,
 * user MCP and an unrelated folder. */
function lane(root: string) {
  const home = join(root, "home");
  const dir = join(home, ".cursor");
  mkdirSync(join(dir, "projects"), { recursive: true });
  writeFileSync(
    join(dir, "cli-config.json"),
    '{"maxMode":false,"permissions":{"allow":["Read(**)"]}}',
  );
  writeFileSync(join(dir, "permissions.json"), '{"permissions":{"allow":["Shell(ls)"]}}');
  writeFileSync(join(dir, "auth.json"), '{"secret":"fixture"}');
  writeFileSync(join(dir, "mcp.json"), USER_MCP);
  return { home, dir };
}
const options = (env: CliRunLoopOptions["env"], model = SELECTOR): CliRunLoopOptions => ({
  bin: "cursor-agent",
  args: [],
  spec: spec({ model_hint: model }),
  env,
  parseEvent: () => [],
});
const drain = async (events: AsyncIterable<HarnessEvent>) => {
  const seen: HarnessEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
};
const error = (text: string): HarnessEvent => ({
  type: "error",
  session_id: "context-run",
  ts: new Date(0).toISOString(),
  error: text,
});

describe("a context selector's config folder", () => {
  it("keeps the run's model and Max Mode writes out of the lane, and its session in it", async () => {
    const root = scratch();
    const { home, dir } = lane(root);
    const before = readFileSync(join(dir, "cli-config.json"), "utf8");
    const env = { HOME: home, CURSOR_DATA_DIR: join(root, "data") };
    let seen: CliRunLoopOptions["env"];
    const events = await drain(
      runCursorContextSelection(async function* (opts) {
        seen = opts.env;
        const config = opts.env!["CURSOR_CONFIG_DIR"]!;
        // Only the proven inputs are there: no credential or other entry.
        expect(readdirSync(config).sort()).toEqual([
          "chats",
          "cli-config.json",
          "mcp.json",
          "permissions.json",
        ]);
        // Here the lane IS HOME's `.cursor`, so both MCP readings (HOME's
        // `.cursor`, the config folder) see the lane's set; see the
        // separate-folder case below for a profile route.
        expect(readFileSync(join(opts.env!["HOME"]!, ".cursor", "mcp.json"), "utf8")).toBe(
          USER_MCP,
        );
        expect(readFileSync(join(config, "mcp.json"), "utf8")).toBe(USER_MCP);
        writeFileSync(
          join(config, "cli-config.json"),
          '{"maxMode":true,"maxModeAutoEnabled":true}',
        );
        writeFileSync(join(config, "permissions.json"), "{}");
        writeFileSync(join(config, "statsig-cache.json"), "{}");
        mkdirSync(join(config, "chats", "cwd", "session"), { recursive: true });
        writeFileSync(join(config, "chats", "cwd", "session", "store.db"), "chat");
        yield error("cursor-agent exited with code 1: Cannot use this model: x");
      }, options(env)),
    );
    expect(seen).toMatchObject({ HOME: home, CURSOR_DATA_DIR: join(root, "data") });
    expect(seen!["CURSOR_CONFIG_DIR"]).not.toBe(dir);
    expect(readFileSync(join(dir, "cli-config.json"), "utf8")).toBe(before);
    expect(readFileSync(join(dir, "permissions.json"), "utf8")).toContain("Shell(ls)");
    expect(readFileSync(join(dir, "chats", "cwd", "session", "store.db"), "utf8")).toBe("chat");
    expect(existsSync(join(dir, "statsig-cache.json"))).toBe(false);
    expect(readdirSync(home).sort()).toEqual([".cursor"]);
    expect(events[0]?.error).toContain(`was sent as "${NATIVE}"`);
  });

  it("keeps its folder when the chats link was replaced, never reaching into the lane", async () => {
    const root = scratch();
    const { home, dir } = lane(root);
    mkdirSync(join(dir, "chats", "old"), { recursive: true });
    await drain(
      runCursorContextSelection(
        async function* (opts) {
          const chats = join(opts.env!["CURSOR_CONFIG_DIR"]!, "chats");
          expect(lstatSync(chats).isSymbolicLink()).toBe(true);
          rmSync(chats);
          mkdirSync(join(chats, "new"), { recursive: true });
          yield* [];
        },
        options({ HOME: home }),
      ),
    );
    expect(existsSync(join(dir, "chats", "old"))).toBe(true);
    expect(readdirSync(home).filter((name) => name.includes("-context-"))).toHaveLength(1);
  });

  it("names the pair when the refusal arrives as a failed result's prose, on that result's error", async () => {
    const { home } = lane(scratch());
    const result = (prose: string) =>
      parseCursorEvent(
        { type: "result", subtype: "error", is_error: true, result: prose },
        "context-run",
      )!;
    const replay = (frame: HarnessEvent[]) =>
      drain(
        runCursorContextSelection(
          async function* () {
            yield* frame;
          },
          options({ HOME: home }),
        ),
      );
    const refused = result(`Cannot use this model: ${NATIVE}`);
    expect(refused.map((event) => event.type)).toEqual(["status", "error"]);
    const events = await replay(refused);
    // The vendor's prose stays as it came; its terminal error carries the
    // diagnosis and keeps every other field.
    expect(events[0]).toEqual(refused[0]);
    expect(events[1]).toEqual({
      ...refused[1],
      error: expect.stringMatching(/^result subtype: error; context selector "context\/1m\//),
    });
    expect(events[1]!.error).toContain(`was sent as "${NATIVE}"`);
    // Any other failed result is left exactly as it came.
    const other = result("Internal error, please try again");
    expect(await replay(other)).toEqual(other);
  });

  it("keeps the run's own outcome when its folder will not go", async () => {
    for (const fails of [false, true]) {
      const { home } = lane(scratch());
      let locked = "";
      try {
        const run = drain(
          runCursorContextSelection(
            async function* (opts) {
              // An entry its parent may not delete (ignored when run as root).
              locked = join(opts.env!["CURSOR_CONFIG_DIR"]!, "locked");
              mkdirSync(locked);
              writeFileSync(join(locked, "state.json"), "{}");
              chmodSync(locked, 0o500);
              if (fails) throw new Error("vendor failed");
              yield { type: "completed", session_id: "context-run", ts: new Date(0).toISOString() };
            },
            options({ HOME: home }),
          ),
        );
        if (fails) await expect(run).rejects.toThrow("vendor failed");
        else expect((await run).map((event) => event.type)).toEqual(["completed"]);
      } finally {
        if (existsSync(locked)) chmodSync(locked, 0o700);
      }
    }
  });

  it("refuses, typed and before the spawn, when a lane entry cannot be copied", async () => {
    const root = scratch();
    const { home, dir } = lane(root);
    rmSync(join(dir, "permissions.json"));
    mkdirSync(join(dir, "permissions.json"));
    let runs = 0;
    const run = async function* () {
      runs++;
      yield* [];
    };
    const refused = drain(runCursorContextSelection(run, options({ HOME: home })));
    await expect(refused).rejects.toBeInstanceOf(ModelSelectionRequiredError);
    await expect(refused).rejects.toThrow(/permissions\.json could not be copied/);
    expect(runs).toBe(0);
    expect(readdirSync(home)).toEqual([".cursor"]);
  });

  it("refuses without a Claudexor-owned lane and leaves other models untouched", async () => {
    let runs = 0;
    const run = async function* (opts: CliRunLoopOptions) {
      runs++;
      expect(opts.env).toEqual({ HOME: "/fixture" });
      yield* [];
    };
    await expect(drain(runCursorContextSelection(run, options({})))).rejects.toBeInstanceOf(
      ModelSelectionRequiredError,
    );
    expect(runs).toBe(0);
    await drain(
      runCursorContextSelection(run, options({ HOME: "/fixture" }, "gemini-4-neon-xhigh")),
    );
    expect(runs).toBe(1);
    expect(existsSync("/fixture")).toBe(false);
  });
});

describe("the adapter's prepared carrier", () => {
  it("prepares and sends the exact expansion with a Fast preference without a list read", async () => {
    const root = scratch();
    const { home } = lane(root);
    const sent: CliRunLoopOptions[] = [];
    const mcp: string[] = [];
    let flatReads = 0;
    const adapter = createCursorAdapter({
      cursorApiKey: () => "fixture-key",
      smokeIsolatedApiKey: async () => ({ ok: true, detail: "fixture" }),
      listCursorModels: async () => {
        flatReads++;
        throw new Error("no inventory available");
      },
      runCliHarness: async function* (opts) {
        sent.push(opts);
        for (const dir of [join(opts.env!["HOME"]!, ".cursor"), opts.env!["CURSOR_CONFIG_DIR"]!])
          mcp.push(readFileSync(join(dir, "mcp.json"), "utf8"));
        yield {
          type: "completed",
          session_id: opts.spec.session_id,
          ts: new Date(0).toISOString(),
        };
      },
    });
    const prepared = await adapter.prepareProcessing!({
      model: SELECTOR,
      effort: "xhigh",
      preference: "fast",
      cwd: root,
      env: { HOME: home },
      authPreference: "api_key",
    });
    expect(prepared.model).toBe(NATIVE);
    const run = spec({
      auth_preference: "api_key",
      env: { HOME: home },
      processing_preference: "fast",
      processing: prepared.receipt,
      effort_hint: "xhigh",
      extra_mcp_servers: [{ name: "fixture", command: "/fixture/mcp" }],
    });
    await drain(adapter.run(run));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.args[sent[0]!.args.indexOf("--model") + 1]).toBe(NATIVE);
    expect(sent[0]!.spec.model_hint).toBe(SELECTOR);
    expect(sent[0]!.env!["CURSOR_CONFIG_DIR"]).toMatch(/\.cursor-context-/);
    expect(sent[0]!.args).toContain("--approve-mcps");
    // Both MCP readings carry the injected set and the lane's own server.
    expect(mcp[0]).toBe(mcp[1]);
    expect(Object.keys(JSON.parse(mcp[0]!).mcpServers).sort()).toEqual(["fixture", "user_tools"]);
    expect(flatReads).toBe(0);
  });

  it("keeps a profile route's two MCP readings apart: HOME's file as is, the lane's reconciled", async () => {
    // An account row: HOME is the profile (credentials, user MCP read by
    // cursor-agent from `homedir()/.cursor/mcp.json`), CURSOR_CONFIG_DIR the
    // lane in a separate state folder (the engine's injection target).
    const root = scratch();
    const profile = join(root, "profile");
    const PROFILE_MCP = '{"mcpServers":{"profile_tools":{"command":"/fixture/profile"}}}';
    mkdirSync(join(profile, ".cursor"), { recursive: true });
    writeFileSync(join(profile, ".cursor", "mcp.json"), PROFILE_MCP);
    const { dir: laneDir } = lane(join(root, "state"));
    const env = { HOME: profile, CURSOR_CONFIG_DIR: laneDir };
    const seen: Array<{ config: string; entries: string[]; home: string; lane: string[] }> = [];
    const adapter = createCursorAdapter({
      cursorApiKey: () => "fixture-key",
      smokeIsolatedApiKey: async () => ({ ok: true, detail: "fixture" }),
      listCursorModels: async () => PAIRED,
      runCliHarness: async function* (opts) {
        const config = opts.env!["CURSOR_CONFIG_DIR"]!;
        expect(opts.env!["HOME"]).toBe(profile);
        seen.push({
          config,
          entries: readdirSync(config).sort(),
          home: readFileSync(join(profile, ".cursor", "mcp.json"), "utf8"),
          lane: Object.keys(
            JSON.parse(readFileSync(join(config, "mcp.json"), "utf8")).mcpServers,
          ).sort(),
        });
        yield {
          type: "completed",
          session_id: opts.spec.session_id,
          ts: new Date(0).toISOString(),
        };
      },
    });
    const send = async (extra: Array<{ name: string; command: string }>) => {
      const prepared = await adapter.prepareProcessing!({
        model: SELECTOR,
        effort: "xhigh",
        cwd: root,
        env,
        authPreference: "api_key",
      });
      const run = spec({
        auth_preference: "api_key",
        env,
        processing: prepared.receipt,
        effort_hint: "xhigh",
        extra_mcp_servers: extra,
      });
      await drain(adapter.run(run));
    };
    await send([{ name: "fixture", command: "/fixture/mcp" }]);
    await send([]);
    expect(seen).toHaveLength(2);
    for (const run of seen) {
      // The run's folder sits next to the lane in the state folder, never in
      // the profile HOME, and carries no credential of either.
      expect(dirname(run.config)).toBe(dirname(laneDir));
      expect(run.entries).toEqual(["chats", "cli-config.json", "mcp.json", "permissions.json"]);
      // HOME's reading is the profile's own file, byte for byte: nothing is
      // merged into it or copied from it.
      expect(run.home).toBe(PROFILE_MCP);
    }
    // The config-folder reading is the lane's set as reconciled in the lane:
    // injected on the first run, removed again by the second (stale belt).
    expect(seen[0]!.lane).toEqual(["fixture", "user_tools"]);
    expect(seen[1]!.lane).toEqual(["user_tools"]);
    const after = JSON.parse(readFileSync(join(laneDir, "mcp.json"), "utf8"));
    expect(Object.keys(after.mcpServers)).toEqual(["user_tools"]);
    expect(readdirSync(profile)).toEqual([".cursor"]);
    expect(readdirSync(join(profile, ".cursor"))).toEqual(["mcp.json"]);
    expect(readdirSync(dirname(laneDir)).filter((name) => name.includes("-context-"))).toEqual([]);
  });
});
