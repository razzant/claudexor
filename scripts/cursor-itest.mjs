#!/usr/bin/env node
/**
 * Cursor plugin integration test (scripted phases A/C/D and failure modes).
 * Manual phases B and E require a Cursor session. See docs/FEATURES.md.
 *
 * A installs in a temporary home. C uses the registered command from the
 * calling HOME if present, or A's fresh registration. Use a disposable HOME
 * for a checkout-only test. Each run uses its own config and fake harnesses.
 * Exit 1 on any failed check.
 */
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import expectedTools from "../packages/mcp-server/test-support/public-tools.json" with { type: "json" };

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "packages", "cli", "dist", "cli.js");
const results = [];
const check = (phase, name, ok, detail = {}) => {
  results.push({ phase, name, ok, detail });
  process.stdout.write(
    `${ok ? "PASS" : "FAIL"}  ${phase.padEnd(8)} ${name.padEnd(52)} ${JSON.stringify(detail).slice(0, 160)}\n`,
  );
};

// SHORT base path: the daemon's AF_UNIX socket lives under the config dir and
// macOS caps socket paths at 104 bytes — the default $TMPDIR (/var/folders/…)
// alone burns ~49 of them (the canary sandbox documents the same OS limit).
const scratch = mkdtempSync(join(realpathSync.native("/tmp"), "cxi-"));
const scratchHome = join(scratch, "home");
const fixtureRepo = join(scratch, "repo");
mkdirSync(scratchHome, { recursive: true });
mkdirSync(fixtureRepo, { recursive: true });
writeFileSync(
  join(fixtureRepo, "math.js"),
  "export function add(a, b) {\n  return a - b; // bug\n}\n",
);
spawnSync("git", ["init", "-q"], { cwd: fixtureRepo });
spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"], { cwd: fixtureRepo });
spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], {
  cwd: fixtureRepo,
});
const scratchEnv = {
  ...process.env,
  HOME: scratchHome,
  CLAUDEXOR_CONFIG_DIR: join(scratch, "config"),
};

function runCli(args, env, cwd = scratch) {
  const out = spawnSync(process.execPath, [cli, ...args], {
    env,
    cwd,
    encoding: "utf8",
    timeout: 180_000,
  });
  let json = null;
  try {
    json = JSON.parse(out.stdout);
  } catch {
    /* callers assert on json presence */
  }
  return { code: out.status, json, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
}

/** Newline JSON-RPC driver over an arbitrary spawned command. */
function jsonRpc(command, args, env, cwd) {
  const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const messages = [];
  let stderr = "";
  child.stderr.on("data", (c) => {
    stderr += String(c);
  });
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (l) => {
    if (l.trim()) {
      try {
        messages.push(JSON.parse(l));
      } catch {
        /* noise */
      }
    }
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  async function exitWithin(timeout) {
    let timer;
    try {
      return await Promise.race([
        closed,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve("timeout"), timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    send: (obj) => child.stdin.write(JSON.stringify(obj) + "\n"),
    waitFor: async (pred, timeout) => {
      const deadline = Date.now() + timeout;
      for (;;) {
        const hit = messages.find(pred);
        if (hit) return hit;
        if (Date.now() > deadline) return null;
        await new Promise((r) => setTimeout(r, 100));
      }
    },
    async close() {
      child.stdin.end();
      if ((await exitWithin(200)) === "timeout") child.kill();
    },
    exitWithin,
    stderrText: () => stderr,
    received: (id) => messages.some((message) => message.id === id),
  };
}

const initialize = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "cursor-itest", version: "1.0" },
  },
};
async function connect(srv, phase) {
  srv.send(initialize);
  const init = await srv.waitFor((m) => m.id === 0, 20_000);
  check(
    phase,
    "initialize negotiates 2025-06-18",
    !init?.error && init?.result?.protocolVersion === "2025-06-18",
    { serverInfo: init?.result?.serverInfo },
  );
  srv.send({ jsonrpc: "2.0", method: "notifications/initialized" });
}

function launchHandle(frame) {
  if (frame?.error || frame?.result?.isError) return null;
  const text = frame?.result?.content?.[0]?.text;
  const data = frame?.result?.structuredContent;
  if (!data?.summary?.trim() || !text?.startsWith(data.summary + "\n\n") || !data.jobId)
    return null;
  const trailer = text.slice(data.summary.length + 2).split("\n");
  if (data.runId) {
    if (!trailer.includes(`runId: ${data.runId}`)) return null;
  } else if (data.status !== "queued") return null;
  if (data.jobId !== data.runId && !trailer.includes(`jobId: ${data.jobId}`)) return null;
  return data;
}

/** Observe the accepted job, following its run once bound. Never relaunch. */
async function terminal(srv, launch, name, timeout) {
  if (!launch) return null;
  const deadline = Date.now() + timeout;
  let runId = launch.runId ?? launch.jobId;
  for (let id = 100; Date.now() < deadline; id++) {
    srv.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { runId } } });
    const frame = await srv.waitFor((m) => m.id === id, Math.min(30_000, deadline - Date.now()));
    const data = frame?.result?.structuredContent;
    if (frame?.error || frame?.result?.isError || !data?.runId || !data.status) return null;
    if (runId !== launch.jobId && data.runId !== runId) return null;
    runId = data.runId;
    if (data.status !== "running" && data.status !== "queued") return frame.result;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return null;
}

// ---------- Phase A: install lifecycle (scratch HOME) ----------
async function phaseA() {
  const install = runCli(["plugin", "install", "cursor", "--json"], scratchEnv);
  check("A", "install cursor (scratch HOME)", install.code === 0 && install.json?.ok === true, {
    state: install.json?.results?.[0]?.state,
  });
  const artifacts = [
    ".cursor-plugin/plugin.json",
    "skills/claudexor/SKILL.md",
    "commands/claudexor.md",
    "mcp.json",
    "README.md",
  ];
  const pluginRoot = join(scratchHome, ".cursor", "plugins", "local", "claudexor");
  const allOwned = artifacts.every(
    (a) =>
      existsSync(join(pluginRoot, a)) &&
      readFileSync(join(pluginRoot, a), "utf8").includes("claudexor:managed"),
  );
  check("A", "5 artifacts exist with ownership marker", allOwned, { pluginRoot });
  const rerun = runCli(["plugin", "install", "cursor", "--json"], scratchEnv);
  check(
    "A",
    "idempotent rerun (changed:false)",
    rerun.code === 0 && rerun.json?.ok === true && rerun.json.results?.[0]?.changed === false,
  );
  const doctor = runCli(["plugin", "doctor", "cursor", "--json"], scratchEnv);
  const mcpAction = (doctor.json?.results?.[0]?.actions ?? []).some((a) =>
    a.includes("MCP initialize/tools-list self-test passed"),
  );
  check("A", "doctor MCP self-test passes", doctor.code === 0 && mcpAction, {});
  // Collision: an UNOWNED artifact blocks install even with --force. Fresh
  // HOME *and* fresh config dir — plugin state is config-dir-scoped, and a
  // shared state file would surface as a state-path error instead of the
  // ownership block this case pins.
  const collisionHome = join(scratch, "collision-home");
  const collision = join(
    collisionHome,
    ".cursor",
    "plugins",
    "local",
    "claudexor",
    "skills",
    "claudexor",
    "SKILL.md",
  );
  mkdirSync(dirname(collision), { recursive: true });
  writeFileSync(collision, "user file\n");
  const blocked = runCli(["plugin", "install", "cursor", "--force", "--json"], {
    ...scratchEnv,
    HOME: collisionHome,
    CLAUDEXOR_CONFIG_DIR: join(scratch, "config-collision"),
  });
  check(
    "A",
    "unowned SKILL.md blocks install (even --force)",
    blocked.code === 1 &&
      blocked.json?.ok === false &&
      /not Claudexor-owned/.test(blocked.stdout + blocked.stderr) &&
      readFileSync(collision, "utf8") === "user file\n",
    {},
  );
}

// ---------- Phase C: protocol truth over the REGISTERED command ----------
async function phaseC() {
  // Prefer the REAL installed mcp.json (the exact command Cursor launches);
  // fall back to the scratch install for machines without a real install.
  const realMcpJson = join(homedir(), ".cursor", "plugins", "local", "claudexor", "mcp.json");
  const mcpJsonPath = existsSync(realMcpJson)
    ? realMcpJson
    : join(scratchHome, ".cursor", "plugins", "local", "claudexor", "mcp.json");
  const cfg = JSON.parse(readFileSync(mcpJsonPath, "utf8"));
  const server = cfg.mcpServers?.claudexor;
  check("C", "registered command parses", Boolean(server?.command && Array.isArray(server?.args)), {
    source: mcpJsonPath === realMcpJson ? "real" : "scratch",
  });
  const srv = jsonRpc(
    server.command,
    server.args,
    { ...process.env, ...(server.env ?? {}), CLAUDEXOR_CONFIG_DIR: join(scratch, "config-c") },
    fixtureRepo,
  );
  try {
    await connect(srv, "C");
    srv.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = await srv.waitFor((m) => m.id === 1, 15_000);
    const list = tools?.result?.tools ?? [];
    // Independent public names, shared with the SDK and managed-host tests.
    const names = list.map((t) => t.name);
    const missing = expectedTools.filter((n) => !names.includes(n));
    const extra = names.filter((n) => !expectedTools.includes(n));
    const race = list.find((t) => t.name === "claudexor_best_of");
    check(
      "C",
      "registered tools match the public name set",
      missing.length === 0 && extra.length === 0 && names.length === expectedTools.length,
      { count: names.length, missing, extra },
    );
    check("C", "best_of n.minimum=2", race?.inputSchema?.properties?.n?.minimum === 2);
    const runSchema = list.find((t) => t.name === "claudexor_run")?.inputSchema?.properties ?? {};
    const requiredControls = [
      "prompt",
      "repoPath",
      "model",
      "effort",
      "web",
      "review",
      "reviewerPanel",
    ];
    check(
      "C",
      "run schema exposes 0.14+ controls",
      requiredControls.every((k) => k in runSchema),
      { present: Object.keys(runSchema).length },
    );
    // Invalid args are isError tool results (SDK contract), runner untouched.
    srv.send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "claudexor_run", arguments: { prompt: "x", repoPath: "relative/path" } },
    });
    const invalid = await srv.waitFor((m) => m.id === 2, 15_000);
    const reason = invalid?.result?.content?.[0]?.text;
    check(
      "C",
      "invalid args -> isError result",
      !invalid?.error &&
        invalid?.result?.isError === true &&
        reason?.includes("repoPath must be an absolute path"),
      { head: reason?.slice(0, 80) },
    );
    // Live fake ask through the registered command + ping DURING it.
    srv.send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "claudexor_ask",
        arguments: { prompt: "what is 2+2?", repoPath: fixtureRepo, harness: "fake-success" },
      },
    });
    srv.send({ jsonrpc: "2.0", id: 4, method: "ping" });
    const ping = await srv.waitFor((m) => m.id === 4, 10_000);
    check(
      "C",
      "ping succeeds alongside the ask",
      !ping?.error && isDeepStrictEqual(ping?.result, {}),
    );
    const ask = await srv.waitFor((m) => m.id === 3, 120_000);
    const launch = launchHandle(ask);
    check("C", "ask returns text and the matching launch handle", Boolean(launch), {
      runId: launch?.runId,
      jobId: launch?.jobId,
    });
  } finally {
    await srv.close();
  }
}

// ---------- Phase D: run lifecycle + artifacts ----------
async function phaseD() {
  const configDir = join(scratch, "config-d");
  const env = { ...scratchEnv, CLAUDEXOR_CONFIG_DIR: configDir };
  const srv = jsonRpc(process.execPath, [cli, "mcp", "serve"], env, fixtureRepo);
  try {
    await connect(srv, "D");
    srv.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "claudexor_run",
        arguments: {
          prompt: "fix add() so it adds",
          repoPath: fixtureRepo,
          harness: "fake-implement",
          // Canonical typed argv (schema TestCommandInvocation): explicit
          // program + args, no implicit shell parsing.
          tests: [{ program: "node", args: ["-e", "process.exit(0)"] }],
        },
      },
    });
    const call = await srv.waitFor((m) => m.id === 1, 180_000);
    const launch = launchHandle(call);
    check("D", "write run returns the matching launch handle", Boolean(launch), {
      runId: launch?.runId,
      jobId: launch?.jobId,
    });
    const result = await terminal(srv, launch, "claudexor_run_status", 180_000);
    const { status, runId } = result?.structuredContent ?? {};
    check(
      "D",
      "run_status polls to succeeded terminal",
      status === "succeeded" && runId !== launch?.jobId,
      { status, runId },
    );
    // Artifact correlation BY ID (the old mtime hack is retired): inspect works.
    const inspect = runCli(["inspect", runId ?? "missing", "--json"], env, fixtureRepo);
    check(
      "D",
      "inspect resolves the MCP-started run",
      inspect.code === 0 && Boolean(runId) && inspect.json?.runId === runId,
      {},
    );
    // Artifacts are PROJECT-scoped in the external runtime namespace. The
    // daemon/inspect projection is the authority for the absolute location.
    const runDir = inspect.json?.runDir;
    check(
      "D",
      "run artifacts live outside the project repo",
      typeof runDir === "string" &&
        resolve(runDir) !== resolve(fixtureRepo) &&
        !resolve(runDir).startsWith(resolve(fixtureRepo) + "/") &&
        existsSync(join(runDir, "context", "task.yaml")),
      { runDir },
    );
    const patchPath = typeof runDir === "string" ? join(runDir, "final", "patch.diff") : "";
    const patch = existsSync(patchPath) ? readFileSync(patchPath, "utf8") : "";
    check("D", "patch.diff captured", patch.length > 0, { bytes: patch.length });
  } finally {
    await srv.close();
  }
}

// ---------- Failure modes ----------
async function failureModes() {
  // Mode 1: the launch is an acknowledgement. The result carries the routing failure.
  const env = { ...scratchEnv, CLAUDEXOR_CONFIG_DIR: join(scratch, "config-f1") };
  const srv = jsonRpc(process.execPath, [cli, "mcp", "serve"], env, fixtureRepo);
  try {
    await connect(srv, "F");
    srv.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "claudexor_ask",
        arguments: { prompt: "x", repoPath: fixtureRepo, harness: "no-such-harness" },
      },
    });
    const bad = await srv.waitFor((m) => m.id === 1, 60_000);
    const result = await terminal(srv, launchHandle(bad), "claudexor_run_result", 60_000);
    const { status, failure } = result?.structuredContent ?? {};
    const reason = "unknown harness 'no-such-harness'";
    check(
      "F",
      "unknown harness fails in the terminal result",
      status === "failed" &&
        failure?.phase === "routing" &&
        failure.category === "harness_unavailable" &&
        failure.safeMessage?.includes(reason) &&
        result.content?.[0]?.text?.includes(reason),
      { status, phase: failure?.phase, category: failure?.category },
    );
  } finally {
    await srv.close();
  }
  // Mode 2: stale cliPath in mcp.json -> the registered command fails to boot (host-visible).
  const staleCmd = jsonRpc(
    process.execPath,
    [join(scratch, "nonexistent-cli.js"), "mcp", "serve"],
    scratchEnv,
    scratch,
  );
  const exitCode = await staleCmd.exitWithin(10_000);
  check(
    "F",
    "stale cliPath fails to boot (nonzero exit)",
    Number.isInteger(exitCode) && exitCode !== 0,
    { exitCode },
  );
  await staleCmd.close();
  // Mode 3: an old plugin version alone must cause a pre-handshake refusal.
  const skew = jsonRpc(
    process.execPath,
    [cli, "mcp", "serve"],
    {
      ...scratchEnv,
      CLAUDEXOR_PLUGIN_VERSION: "0.0.1",
      CLAUDEXOR_CONFIG_DIR: join(scratch, "config-f3"),
      CLAUDEXOR_ROOT_MODE: "explicit",
    },
    scratch,
  );
  skew.send(initialize);
  const code = await skew.exitWithin(15_000);
  const stderr = skew.stderrText();
  check(
    "F",
    "skew refuses before handshake with repair guidance",
    Number.isInteger(code) &&
      code !== 0 &&
      !skew.received(0) &&
      stderr.includes("plugin_artifact_skew") &&
      stderr.includes("plugin artifacts are version 0.0.1") &&
      stderr.includes("claudexor plugin repair all"),
    { code },
  );
  await skew.close();
}

await phaseA();
await phaseC();
await phaseD();
await failureModes();

const failed = results.filter((r) => !r.ok);
process.stdout.write(`\nRESULT PASS=${results.length - failed.length} FAIL=${failed.length}\n`);
process.stdout.write(
  "Manual phases B (Cursor discovery after reload) and E (agent-in-the-loop) remain separate. See docs/FEATURES.md.\n",
);
process.exit(failed.length > 0 ? 1 : 0);
