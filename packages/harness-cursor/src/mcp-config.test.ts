import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExtraMcpServer, HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import { createCursorAdapter } from "./index.js";
import { resolveCursorMcpConfigDir, syncCursorMcpServers } from "./mcp-config.js";

const belt = (name = "claudexor") =>
  ExtraMcpServer.parse({
    name,
    command: "/usr/bin/node",
    args: ["/opt/claudexord.js", "mcp", "serve-belt"],
    env: { CLAUDEXOR_CONFIG_DIR: "/real/config" },
    required: true,
  });

describe("cursor mcp.json injection (delegation belt host)", () => {
  const dirs: string[] = [];
  const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), "claudexor-cursor-mcp-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  }, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

  it("resolves the lane config dir: explicit CURSOR_CONFIG_DIR, then scoped HOME, never the host", () => {
    expect(resolveCursorMcpConfigDir({ CURSOR_CONFIG_DIR: "/lane/.cursor" })).toBe("/lane/.cursor");
    expect(resolveCursorMcpConfigDir({ HOME: "/lane" })).toBe(join("/lane", ".cursor"));
    expect(resolveCursorMcpConfigDir({ CURSOR_CONFIG_DIR: "/lane/.cursor", HOME: "/other" })).toBe(
      "/lane/.cursor",
    );
    expect(resolveCursorMcpConfigDir({})).toBeNull();
    expect(resolveCursorMcpConfigDir({ HOME: "  " })).toBeNull();
  });

  it("a later run without servers removes ONLY managed entries; foreign ones survive", () => {
    const dir = join(scratch(), ".cursor");
    syncCursorMcpServers(dir, [belt()]);
    // A human/vendor entry lands beside ours between runs.
    const current = JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8"));
    current.mcpServers["user_tool"] = { command: "/usr/local/bin/thing", args: [] };
    writeFileSync(join(dir, "mcp.json"), JSON.stringify(current));
    syncCursorMcpServers(dir, []);
    expect(JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8"))).toEqual({
      mcpServers: { user_tool: { command: "/usr/local/bin/thing", args: [] } },
    });
    expect(existsSync(join(dir, "claudexor-managed-mcp.json"))).toBe(false);
  });

  it("quarantines a corrupt mcp.json on injection: bytes preserved, fresh config written, disclosed", () => {
    const dir = join(scratch(), ".cursor");
    syncCursorMcpServers(dir, [belt()]);
    writeFileSync(join(dir, "mcp.json"), "{not json");
    const disclosures = syncCursorMcpServers(dir, [belt()]);
    expect(Object.keys(JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8")).mcpServers)).toEqual(
      ["claudexor"],
    );
    const quarantined = readdirSync(dir).filter((name) => name.startsWith("mcp.json.invalid-"));
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(join(dir, quarantined[0]!), "utf8")).toBe("{not json");
    expect(disclosures).toHaveLength(1);
    expect(disclosures[0]).toContain("preserved");
  });

  it("cleanup NEVER deletes an unreadable mcp.json: preserved, disclosed, manifest kept", () => {
    // The bytes are not ours to delete, and the manifest must survive too —
    // its entry may still ride inside the unreadable file.
    const dir = join(scratch(), ".cursor");
    syncCursorMcpServers(dir, [belt()]);
    writeFileSync(join(dir, "mcp.json"), "{human wrote this, badly");
    const disclosures = syncCursorMcpServers(dir, []);
    expect(readFileSync(join(dir, "mcp.json"), "utf8")).toBe("{human wrote this, badly");
    expect(existsSync(join(dir, "claudexor-managed-mcp.json"))).toBe(true);
    expect(disclosures).toHaveLength(1);
    expect(disclosures[0]).toContain("cleanup skipped");
  });

  it("a corrupt managed manifest never orphans the belt: cleanup falls back to the engine name", () => {
    const dir = join(scratch(), ".cursor");
    syncCursorMcpServers(dir, [belt()]);
    // Add a foreign sibling so the fallback's selectivity is visible.
    const current = JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8"));
    current.mcpServers["user_tool"] = { command: "/usr/local/bin/thing", args: [] };
    writeFileSync(join(dir, "mcp.json"), JSON.stringify(current));
    writeFileSync(join(dir, "claudexor-managed-mcp.json"), "{corrupt");
    syncCursorMcpServers(dir, []);
    expect(JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8"))).toEqual({
      mcpServers: { user_tool: { command: "/usr/local/bin/thing", args: [] } },
    });
    expect(existsSync(join(dir, "claudexor-managed-mcp.json"))).toBe(false);
    // Later non-delegate runs stay clean no-ops.
    expect(syncCursorMcpServers(dir, [])).toEqual([]);
  });

  it("a corrupt managed manifest during injection adopts the engine name instead of refusing", () => {
    const dir = join(scratch(), ".cursor");
    syncCursorMcpServers(dir, [belt()]);
    writeFileSync(join(dir, "claudexor-managed-mcp.json"), "{corrupt");
    syncCursorMcpServers(dir, [belt()]);
    expect(Object.keys(JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8")).mcpServers)).toEqual(
      ["claudexor"],
    );
    expect(JSON.parse(readFileSync(join(dir, "claudexor-managed-mcp.json"), "utf8"))).toEqual({
      version: 1,
      names: ["claudexor"],
    });
  });

  it("a foreign entry squatting the engine name refuses injection typed and stays untouched", async () => {
    const home = scratch(),
      dir = join(home, ".cursor");
    const path = join(dir, "mcp.json");
    mkdirSync(dir, { recursive: true });
    const bytes =
      JSON.stringify(
        { mcpServers: { claudexor: { command: "/usr/local/bin/imposter", args: [] } } },
        null,
        2,
      ) + "\n";
    writeFileSync(path, bytes);
    expect(() => syncCursorMcpServers(dir, [belt()])).toThrowError(/foreign MCP entry/);
    const { events, calls } = await run(home, [belt()]);
    expect(calls).toEqual([]);
    expect(events.map((ev) => ev.type)).toEqual(["error", "completed"]);
    expect(events[0]).toMatchObject({
      error: expect.stringContaining("foreign MCP entry"),
      payload: { code: "required_mcp_startup_failed" },
    });
    expect(readFileSync(path, "utf8")).toBe(bytes);
    const cleanup = syncCursorMcpServers(dir, []);
    expect(cleanup).toHaveLength(1);
    expect(cleanup[0]).toContain("NO Claudexor managed manifest");
    expect(readFileSync(path, "utf8")).toBe(bytes);
  });

  it("ordinary runs disclose an orphaned belt every time and leave both entries untouched", async () => {
    const home = scratch(),
      dir = join(home, ".cursor");
    mkdirSync(dir, { recursive: true });
    const stale = {
      mcpServers: {
        claudexor: { command: "/usr/bin/node", args: ["/opt/claudexord.js", "mcp", "serve-belt"] },
        user_tool: { command: "/usr/local/bin/thing", args: [] },
      },
    };
    const bytes = JSON.stringify(stale, null, 2) + "\n";
    writeFileSync(join(dir, "mcp.json"), bytes);
    for (let i = 0; i < 2; i++) {
      const { events, calls } = await run(home, []);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.args).not.toContain("--approve-mcps");
      expect(events.map((e) => e.type)).toEqual(["message", "completed"]);
      expect(events[0]?.payload).toMatchObject({
        code: "cursor_mcp_config_disclosure",
        detail: expect.stringContaining("(claudexor)"),
      });
      expect(events[0]?.payload?.detail).toContain("NOT auto-removed");
      expect(readFileSync(join(dir, "mcp.json"), "utf8")).toBe(bytes);
      expect(existsSync(join(dir, "claudexor-managed-mcp.json"))).toBe(false);
    }
    // A clean no-manifest lane with no engine-named entry stays silent.
    const clean = join(scratch(), ".cursor");
    mkdirSync(clean, { recursive: true });
    writeFileSync(
      join(clean, "mcp.json"),
      JSON.stringify({ mcpServers: { user_tool: { command: "/usr/local/bin/thing", args: [] } } }),
    );
    expect(syncCursorMcpServers(clean, [])).toEqual([]);
  });

  it("absent manifest + unreadable mcp.json: cleanup preserves the bytes but never silently", () => {
    // Final-gate finding: the disclosure contract holds on the early branch
    // too — corrupt bytes with no manifest could hide a riding engine entry,
    // so the pass-through says so instead of riding past quietly.
    const dir = join(scratch(), ".cursor");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "mcp.json"), "{not json");
    const disclosures = syncCursorMcpServers(dir, []);
    expect(disclosures).toHaveLength(1);
    expect(disclosures[0]).toContain("unreadable");
    expect(disclosures[0]).toContain("preserved untouched");
    expect(readFileSync(join(dir, "mcp.json"), "utf8")).toBe("{not json");
    expect(existsSync(join(dir, "claudexor-managed-mcp.json"))).toBe(false);
    // An absent mcp.json with no manifest still says nothing at all.
    const empty = join(scratch(), ".cursor");
    mkdirSync(empty, { recursive: true });
    expect(syncCursorMcpServers(empty, [])).toEqual([]);
    const missing = join(scratch(), "never-created", ".cursor");
    expect(syncCursorMcpServers(missing, [])).toEqual([]);
    expect(existsSync(missing)).toBe(false);
  });

  it("crash-window states fail safe: over-wide manifest is benign, untracked belt refuses", () => {
    // Manifest-before-mcp.json write order means a crash leaves a manifest
    // naming entries mcp.json does not carry — removal of an absent key is a
    // no-op and the manifest clears on the next cleanup.
    const dir = join(scratch(), ".cursor");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "claudexor-managed-mcp.json"),
      JSON.stringify({ version: 1, names: ["claudexor"] }),
    );
    expect(syncCursorMcpServers(dir, [])).toEqual([]);
    expect(existsSync(join(dir, "claudexor-managed-mcp.json"))).toBe(false);
    expect(existsSync(join(dir, "mcp.json"))).toBe(false);
    // The REVERSE state (belt present, manifest lost entirely) is exactly the
    // squat shape: injection refuses typed instead of silently re-adopting.
    writeFileSync(
      join(dir, "mcp.json"),
      JSON.stringify({ mcpServers: { claudexor: { command: "/usr/bin/node", args: [] } } }),
    );
    expect(() => syncCursorMcpServers(dir, [belt()])).toThrowError(/foreign MCP entry/);
  });

  async function run(home: string | null, servers: ExtraMcpServer[]) {
    const spec = HarnessRunSpec.parse({
      session_id: "s-cursor-belt",
      intent: "implement",
      prompt: "delegate things",
      cwd: "/repo",
      ...(home
        ? { env: { HOME: home, AGENT_CLI_CREDENTIAL_STORE: "file" } }
        : { env: {}, auth_preference: "api_key" }),
      extra_mcp_servers: servers,
    });
    const calls: { args: string[]; dir: string | null | undefined }[] = [];
    const adapter = createCursorAdapter({
      nativeAuthOk: async () => (home ? { kind: "authenticated" } : { kind: "loggedOut" }),
      cursorApiKey: () => (home ? null : "cursor-key"),
      listCursorModels: async () => [],
      smokeIsolatedApiKey: async () => ({ ok: true, detail: "ok" }),
      runCliHarness: async function* (opts) {
        calls.push({ args: [...opts.args], dir: opts.env?.CURSOR_CONFIG_DIR });
        yield {
          type: "completed",
          session_id: opts.spec.session_id,
          ts: "2026-01-01T00:00:00.000Z",
        };
      },
    });
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(spec)) events.push(ev);
    return { calls, events };
  }

  it("writes the belt into the lane config dir and adds --approve-mcps", async () => {
    const home = scratch(),
      dir = join(home, ".cursor");
    const { calls, events } = await run(home, [belt()]);
    expect(events.map((e) => e.type)).toEqual(["completed"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.dir).toBe(dir);
    expect(calls[0]?.args.filter((arg) => arg === "--approve-mcps")).toEqual(["--approve-mcps"]);
    expect(JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8"))).toEqual({
      mcpServers: {
        claudexor: {
          command: "/usr/bin/node",
          args: ["/opt/claudexord.js", "mcp", "serve-belt"],
          env: { CLAUDEXOR_CONFIG_DIR: "/real/config" },
        },
      },
    });
    expect(JSON.parse(readFileSync(join(dir, "claudexor-managed-mcp.json"), "utf8"))).toEqual({
      version: 1,
      names: ["claudexor"],
    });
  });

  it("refuses typed (never a silent drop) when injection has no lane dir", async () => {
    const { calls, events } = await run(null, [belt()]);
    expect(calls).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(["error", "completed"]);
    expect(events[0]).toMatchObject({
      error: expect.stringContaining("never written"),
      payload: { code: "required_mcp_startup_failed" },
    });
  });

  it("an ordinary run does not add --approve-mcps and clears a stale managed belt", async () => {
    const home = scratch(),
      dir = join(home, ".cursor");
    const config = join(dir, "mcp.json"),
      manifest = join(dir, "claudexor-managed-mcp.json");
    syncCursorMcpServers(dir, [belt()]);
    expect(existsSync(config)).toBe(true);
    expect(existsSync(manifest)).toBe(true);
    const { calls, events } = await run(home, []);
    expect(events.map((e) => e.type)).toEqual(["completed"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).not.toContain("--approve-mcps");
    expect(existsSync(config)).toBe(false);
    expect(existsSync(manifest)).toBe(false);
  });
});
