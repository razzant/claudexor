import { spawn } from "node:child_process";
import { getEventListeners, once } from "node:events";
import {
  readdirSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as http } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@claudexor/core";
import * as daemon from "@claudexor/daemon";
import { CLAUDEXOR_VERSION } from "@claudexor/util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bindRecoveryTransport } from "./daemon-startup.js";
import { parseArgs } from "./args.js";
import { profilesCommandWithDeps } from "./credential-commands.js";
import { defaultClaudexorTools } from "../../mcp-server/src/index.js";
import { daemonCommand, doctorCommand, followCommand } from "./ops-commands.js";
import { CliError } from "./cli-error.js";
import { assertAbsent, rotateStoppedDaemonToken } from "./daemon-probe.js";
import { captureText } from "./test-support/command-output.js";
import * as launch from "./daemon-launch.js";
import * as live from "./live.js";
import * as discovery from "./daemon-run.js";
import { mcpSurfaceRunner } from "./mcp-runner.js";
import { connectForObservation } from "./mcp-run-wait.js";

const { defaultSocketPath, ensureToken, readToken, writerLeasePath, DaemonTransportError } = daemon;
const { connectDaemonIfRunning: connectIfRunning, ensureDaemon } = discovery;
const attach = (ms = 500) => connectIfRunning(Date.now() + ms);
const launcher = () => vi.mocked(launch.launchDetachedDaemon);
const unexpectedLaunch = vi.fn(() => {
  throw new Error("unexpected launch");
});
const childExit = new CliError("operational", "child exited", { code: "daemon_start_failed" });
function child(exited = () => false, callerError = () => childExit): launch.DetachedDaemonLaunch {
  const failure = (): launch.DaemonLaunchFailure | null =>
    exited()
      ? { kind: "preclaim_exit", exitCode: 1, signal: null, stderr: { kind: "empty" } }
      : null;
  return {
    pid: 42,
    failure,
    callerError,
    waitForFailure: vi.fn(),
    closeCapture() {},
  };
}
const baseUrl = (port: number) => `http://127.0.0.1:${port}`;
let root: string;
let lease: ReturnType<typeof daemon.acquireDaemonWriterLease> | undefined;
const hold = () => (lease = daemon.acquireDaemonWriterLease(defaultSocketPath()));
function releaseWriter() {
  lease?.release();
  lease = undefined;
}
const received: string[] = [];

const sockets = new Set<Socket>();
const rpc = createServer();
const api = http();
const pointer = () => join(root, "daemon/control-api.json");
const publish = (port: number, host = "127.0.0.1") =>
  writeFileSync(pointer(), JSON.stringify({ host, port }));
const handshake = (servingMode = "normal") => ({
  protocolMajor: 3,
  compatible: true,
  operationsPath: "/v2/operations",
  engine: { version: CLAUDEXOR_VERSION, sha: "unknown", entry: "fixture" },
  servingMode,
});
const output = async (verb: string) => JSON.parse((await captureText(() => command(verb))).text);
const command = (verb: string) => daemonCommand(parseArgs(["daemon", verb]), true);
const start = () => command("start");
const mockHealth = () =>
  vi.spyOn(daemon.DaemonClient.prototype, "health").mockResolvedValue({ ok: true });

async function listen(delay?: number, stopping = false) {
  rpc.on("connection", (socket) => {
    sockets.add(socket);
    if (delay === undefined) return;
    socket.once("data", (line) => {
      const { id, token } = JSON.parse(String(line));
      received.push(token);
      const reply =
        delay < 0 ? { error: { message: "unauthorized" } } : { result: { ok: true, stopping } };
      setTimeout(() => socket.end(JSON.stringify({ id, ...reply }) + "\n"), Math.max(0, delay));
    });
  });
  await new Promise<void>((done) => rpc.listen(defaultSocketPath(), done));
}

const badAuth = { code: "unauthorized", retryable: false };
const missingSocket = () => new DaemonTransportError("health", "unavailable", { code: "ENOENT" });
const unavailable = { code: "daemon_unavailable", retryable: true };
const busy = { code: "daemon_busy", retryable: true };
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "probe-")));
  vi.stubEnv("CLAUDEXOR_CONFIG_DIR", root);
  vi.stubEnv("CLAUDEXOR_DAEMON_SOCK", undefined);
  vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", "standalone");
  ensureToken();
  vi.spyOn(launch, "launchDetachedDaemon").mockImplementation(unexpectedLaunch);
});
afterEach(async () => {
  expect.soft(unexpectedLaunch).not.toHaveBeenCalled();
  releaseWriter();
  received.length = 0;
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  api.closeAllConnections();
  if (api.listening) await new Promise<void>((done) => api.close(() => done()));
  if (rpc.listening) await new Promise<void>((done) => rpc.close(() => done()));
  rpc.removeAllListeners("connection");
  api.removeAllListeners("request");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it.each(["owner_missing", "owner_malformed"])(
  "only startup may finish a flat writer migration after %s",
  async (reason) => {
    vi.useFakeTimers();
    const socketPath = defaultSocketPath();
    const anchor = writerLeasePath(socketPath);
    mkdirSync(anchor, { mode: 0o700 });
    const auto = reason === "owner_missing";
    if (auto) writeFileSync(join(anchor, "owner.stale-1-fixture.json"), "preserved");
    else writeFileSync(join(anchor, "owner.json"), '{"rootAuthority":"migrating"}');
    expect(daemon.inspectDaemonWriterLease(socketPath)).toMatchObject({
      status: "unknown",
      reason,
    });
    const health = mockHealth().mockRejectedValue(missingSocket());
    await expect(rotateStoppedDaemonToken()).rejects.toMatchObject(busy);
    const absent = attach(200).catch((e) => e);
    await vi.advanceTimersByTimeAsync(200);
    expect(await absent).toMatchObject(busy);
    if (auto) rmSync(join(root, "daemon/token"));
    let grant: daemon.RootAuthorityGrant | undefined;
    launcher().mockImplementation(() => {
      grant = daemon.acquireRootAuthority({ socketPath, version: CLAUDEXOR_VERSION });
      ensureToken();
      publish(1);
      health.mockResolvedValue({ ok: true });
      return child();
    });
    stubControl();
    try {
      if (auto) await ensureDaemon(500);
      else expect((await captureText(start)).code).toBe(0);
      expect(grant?.record.state).toBe("vacant");
    } finally {
      grant?.release();
    }
  },
);

it.each([true, false])("preserves layout and floor on rotation (failure=%s)", async (fail) => {
  const dir = join(root, "daemon");
  const check = async () => {
    const before = readdirSync(dir, { recursive: true });
    if (fail)
      vi.spyOn(daemon, "rotateToken").mockImplementation(() => {
        throw new Error("replacement failed");
      });
    if (fail) await expect(rotateStoppedDaemonToken()).rejects.toThrow("replacement failed");
    else await rotateStoppedDaemonToken();
    expect(readdirSync(dir, { recursive: true })).toEqual(before);
  };
  await check();
  const grant = daemon.acquireRootAuthority({
    socketPath: defaultSocketPath(),
    version: CLAUDEXOR_VERSION,
  });
  grant.advanceFloor();
  grant.release();
  const marker = join(daemon.writerLeaseAnchorPath(defaultSocketPath()), "root-authority-v2.json");
  const before = readFileSync(marker, "utf8");
  await check();
  expect(readFileSync(marker, "utf8")).toBe(before);
});

it.skipIf(process.platform !== "darwin")(
  "a full Unix backlog is busy even when connect refuses",
  async () => {
    // The child owns the lease and blocks its own accept loop after listen.
    const source = `
   import {createServer} from "node:net";
   import {acquireDaemonWriterLease,defaultSocketPath} from "@claudexor/daemon";
   const path=defaultSocketPath(), lease=acquireDaemonWriterLease(path);
   const server=createServer(s=>s.destroy());
   server.listen(path,4,()=>{
     process.send("listening");
     Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,8000);
     server.close(()=>{lease.release();process.disconnect()});
   });
 `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
      cwd: new URL("../", import.meta.url),
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const exit = once(child, "exit");
    const sockets = [];
    try {
      expect((await Promise.race([once(child, "message"), exit]))[0]).toBe("listening");
      let refusal;
      for (let i = 0; i < 140; i++) {
        const socket = connect(defaultSocketPath());
        sockets.push(socket);
        try {
          await once(socket, "connect");
        } catch (error) {
          refusal = (error as NodeJS.ErrnoException).code;
          break;
        }
      }
      expect(sockets.length).toBeGreaterThan(1);
      expect(refusal).toBe("ECONNREFUSED");
      const outcome = await ensureDaemon(650).catch((e) => e);
      expect(outcome).toMatchObject(busy);
      expect(child.exitCode).toBeNull();
    } finally {
      for (const socket of sockets) socket.destroy();
      await exit;
    }
  },
  90_000,
);

it.each(["standalone", "external"])("closed socket with live owner (%s)", async (owner) => {
  vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", owner);
  hold();
  await expect(attach()).rejects.toMatchObject(busy);
  releaseWriter();
  await expect(connectIfRunning()).resolves.toBeNull();
});

it("corrupt ownership is inconclusive", async () => {
  mkdirSync(writerLeasePath(defaultSocketPath()));
  for (const read of [attach, ensureDaemon]) await expect(read(300)).rejects.toMatchObject(busy);
});

it.each(["status", "stop", "rotate-token"])(
  "%s waits for the first writer's token",
  async (verb) => {
    rmSync(join(root, "daemon/token"));
    hold();
    expect(await output(verb)).toMatchObject({ ...busy, exitCode: 1 });
    expect(readToken()).toBeNull();
  },
);

function windows() {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  return () => Object.defineProperty(process, "platform", platform);
}

it.each(["pid", "token", "unchanged"])(
  "Windows discovery uses only the observed writer generation (%s)",
  async (change) => {
    const restore = windows();
    try {
      const dir = writerLeasePath(defaultSocketPath());
      mkdirSync(dir, { mode: 0o700 });
      const publish = (pid: number, token: string) =>
        writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid, token }));
      publish(123, "first");
      const sync = vi.spyOn(core.defaultProcessIdentityService, "read");
      const asyncRead = vi
        .spyOn(core, "executeWin32ProcessTimesAsync")
        .mockImplementation(async () => {
          if (change === "pid") publish(456, "second");
          if (change === "token") publish(123, "second");
          return { status: 3, stdout: "", stderr: "" }; // Only the first writer is proven gone.
        });
      const { signal } = new AbortController();
      if (change === "unchanged") await expect(assertAbsent(signal)).resolves.toBeUndefined();
      else await expect(assertAbsent(signal)).rejects.toMatchObject(busy);
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
      expect(asyncRead).toHaveBeenCalledExactlyOnceWith(123);
      expect(sync).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  },
);

it("aborts a stalled Windows identity read and removes the listener", async () => {
  const restore = windows();
  try {
    const dir = writerLeasePath(defaultSocketPath());
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: 123, token: "first" }));
    vi.spyOn(core, "executeWin32ProcessTimesAsync").mockImplementation(() => new Promise(() => {}));
    const host = new AbortController();
    const pending = assertAbsent(host.signal);
    expect(getEventListeners(host.signal, "abort")).toHaveLength(1);
    host.abort(new Error("detached"));
    await expect(pending).rejects.toBe(host.signal.reason);
    expect(getEventListeners(host.signal, "abort")).toHaveLength(0);
    const timeout = new AbortController();
    const expired = assertAbsent(timeout.signal);
    timeout.abort(new DOMException("expired", "TimeoutError"));
    await expect(expired).rejects.toMatchObject(busy);
    expect(getEventListeners(timeout.signal, "abort")).toHaveLength(0);
  } finally {
    restore();
  }
});

it.each(["spawn_error", "preclaim_exit"])(
  "keeps a %s unless another writer took over",
  async (kind) => {
    const failure = new Error("early launch failed");
    const health = vi.spyOn(daemon.DaemonClient.prototype, "health");
    launcher().mockImplementation(() => {
      if (kind === "spawn_error") hold();
      else {
        const dir = writerLeasePath(defaultSocketPath());
        mkdirSync(dir);
        writeFileSync(
          join(dir, "owner.json"),
          JSON.stringify({ pid: 2147483647, token: "fixture" }),
        );
      }
      return {
        pid: 42,
        failure: () => ({ kind }),
        closeCapture() {},
        callerError: () => failure,
      } as never;
    });
    await expect(ensureDaemon(2000)).rejects.toBe(failure);
    expect(health).toHaveBeenCalledOnce(); // Only the check before launch.
  },
);

it.each(["control_pointer_invalid", "daemon_busy"])(
  "keeps the winning writer's %s at the deadline",
  async (code) => {
    vi.useFakeTimers();
    hold();
    const health = mockHealth();
    if (code === "control_pointer_invalid") writeFileSync(pointer(), '{"host":');
    else health.mockResolvedValue({ ok: true, controlEndpoint: "pending" });
    const callerError = vi.fn(() => childExit);
    const result = discovery
      .waitForDaemonReady(
        2000,
        child(() => true, callerError),
      )
      .catch((e) => e);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toMatchObject({
      code,
      ...(code === "control_pointer_invalid" && { context: { pointer: pointer() } }),
    });
    expect(callerError).not.toHaveBeenCalled();
  },
);

it("uses only pre-deadline reads for a winning writer in recovery", async () => {
  vi.useFakeTimers();
  hold();
  mockHealth();
  publish(1);
  stubControl("recovery_only");
  const deadline = Date.now() + 1000;
  const token = vi.spyOn(daemon, "readToken");
  const owner = vi.spyOn(daemon, "inspectDaemonWriterLease");
  const pending = discovery.waitForDaemonReady(
    1000,
    child(() => true),
  );
  await vi.advanceTimersByTimeAsync(999);
  expect(owner).toHaveBeenCalled();
  const before = [owner.mock.calls.length, token.mock.calls.length];
  await vi.advanceTimersByTimeAsync(1);
  expect((await pending)?.engine.servingMode).toBe("recovery_only");
  expect(Date.now()).toBe(deadline);
  expect([owner.mock.calls.length, token.mock.calls.length]).toEqual(before);
});

it("rejects saved Windows recovery if the child exits as the budget expires", async () => {
  vi.useFakeTimers();
  const restore = windows();
  try {
    const budget = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(budget.signal);
    const owner = vi.spyOn(daemon, "inspectRawDaemonWriterLease");
    mockHealth();
    publish(1);
    const fetch = stubControl("recovery_only");
    setTimeout(() => budget.abort(new DOMException("expired", "TimeoutError")), 1000);
    const result = discovery
      .waitForDaemonReady(
        1000,
        child(() => budget.signal.aborted),
      )
      .catch((e) => e);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalled();
    expect(await result).toMatchObject({ code: childExit.code });
    expect(owner).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

it("refused TCP while the root remains owned is busy", async () => {
  hold();
  await listen(0);
  await control();
  await new Promise<void>((done) => api.close(() => done()));
  await expect(attach()).rejects.toMatchObject(busy);
});

function attachedControl() {
  return stubControl()
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json(handshake()));
}

function stubControl(mode: string | (() => string) = "normal", delay = 0) {
  const fetch = vi.fn(async (url: string) => {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    if (url.endsWith("/healthz")) return Response.json({ ok: true });
    return Response.json(handshake(typeof mode === "string" ? mode : mode()));
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function control(
  stall?: "handshake" | "health" | "unauthorized" | "503" | "404" | "disconnect" | "renew",
) {
  let renew = stall === "renew";
  api.on("request", (req, res) => {
    if (stall === "disconnect") return res.destroy();
    if (stall === "404") return res.writeHead(404).end();
    if (req.url === "/healthz") {
      if (stall !== "health") res.writeHead(stall === "503" ? 503 : 200).end('{"ok":true}');
    } else if (stall === "unauthorized") res.writeHead(401).end('{"error":"unauthorized"}');
    else if (stall === "handshake") res.write("{");
    else {
      res.end(JSON.stringify(handshake(renew ? "recovery_only" : "normal")));
      if (renew) setTimeout(() => writeFileSync(join(root, "daemon/token"), "next-token\n"), 10);
      renew = false;
    }
  });
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
  publish((api.address() as { port: number }).port);
}

it.each([10_000, 90_000])(
  "accepts a seven-second handshake body once within %i ms",
  async (budget) => {
    await listen(0);
    await control();
    const requests: string[] = [];
    api.removeAllListeners("request");
    api.on("request", (req, res) => {
      requests.push(req.url!);
      if (req.url === "/healthz") return res.end('{"ok":true}');
      res.flushHeaders();
      const timer = setTimeout(
        () => res.end(JSON.stringify(handshake())),
        requests.length === 2 ? 7000 : 0,
      );
      res.once("close", () => clearTimeout(timer));
    });
    const conn = await attach(budget);
    expect(conn?.engine.servingMode).toBe("normal");
    expect(requests).toEqual(["/healthz", "/v2/handshake"]);
  },
);

it.each(["503", "closed"])("reports authenticated Stop with HTTP %s", async (state) => {
  await listen(0, true);
  await control("503");
  if (state === "closed") await new Promise<void>((done) => api.close(() => done()));
  const request = vi.fn();
  api.on("request", request);
  await expect(ensureDaemon(400)).rejects.toMatchObject({
    code: "daemon_stopping",
    retryable: true,
    requiredActions: ["reconnect"],
  });
  expect(request).not.toHaveBeenCalled();
});

it.each(["503", "closed", "pending"])(
  "does not restart an observed daemon after Stop during Control %s",
  async (stage) => {
    vi.useFakeTimers();
    publish(1);
    mockHealth()
      .mockResolvedValueOnce({
        ok: true,
        controlEndpoint: stage === "pending" ? "pending" : baseUrl(1),
      })
      .mockRejectedValue(missingSocket());
    const fetch = vi.fn(async () => {
      if (stage === "closed") throw new TypeError("closed");
      return new Response(null, { status: 503 });
    });
    vi.stubGlobal("fetch", fetch);
    const pending = ensureDaemon(1000).catch((error) => error);
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject({
      code: "daemon_unavailable",
      message: expect.stringContaining("stopped"),
    });
    expect(fetch).toHaveBeenCalledTimes(stage === "pending" ? 0 : 1);
    expect(launcher()).not.toHaveBeenCalled();
  },
);

it("allows explicit start after the observed daemon releases the root", async () => {
  vi.useFakeTimers();
  publish(1);
  hold();
  const health = mockHealth();
  const fetch = stubControl();
  fetch.mockImplementationOnce(async () => {
    releaseWriter();
    health.mockRejectedValueOnce(missingSocket());
    return new Response(null, { status: 503 });
  });
  launcher().mockReturnValue(child());
  const pending = output("start");
  await vi.advanceTimersByTimeAsync(200);
  expect(await pending).toMatchObject({ ready: true });
  expect(launcher()).toHaveBeenCalledOnce();
});

it("reports the last confirmed mode through repeated silence", async () => {
  vi.useFakeTimers();
  publish(1);
  mockHealth()
    .mockResolvedValueOnce({ ok: true })
    .mockRejectedValue(new DaemonTransportError("health", "timeout"));
  stubControl("recovery_only");
  const pending = captureText(start);
  await vi.advanceTimersByTimeAsync(90_000);
  const out = await pending;
  expect(JSON.parse(out.text)).toMatchObject({ ready: true, servingMode: "recovery_only" });
  expect(out.code).toBe(0);
});

it("accepts a slow socket without starting a neighbor", async () => {
  await listen(2_000);
  await control();
  expect((await ensureDaemon(5_000)).engine.servingMode).toBe("normal");
});

it.each(["missing", "404", "disconnect"] as const)(
  "MCP cannot infer no live runs from Control %s",
  async (failure) => {
    await listen(0);
    if (failure !== "missing") await control(failure);
    await expect(mcpSurfaceRunner()({ mode: "__runs_list" })).rejects.toMatchObject(unavailable);
  },
);

it.each(["vanished", "stalled", "unauthorized", "incompatible_protocol_major"])(
  "rechecks the pointer during discovery (%s)",
  async (change) => {
    mockHealth();
    publish(1);
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push(url);
      if (url.startsWith(baseUrl(1))) {
        if (change === "vanished") {
          rmSync(pointer());
          setTimeout(() => publish(2), 200);
        } else publish(2);
        if (change === "stalled")
          return new Promise<Response>((_, reject) =>
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
          );
      }
      if (url.endsWith("/healthz")) return Response.json({ ok: true });
      if (change === "vanished" || change === "stalled") return Response.json(handshake());
      // A simultaneous token change does not erase a received refusal.
      writeFileSync(join(root, "daemon/token"), "changed\n");
      const status = change === "unauthorized" ? 401 : 426;
      return Response.json({ code: change, message: "refused", retryable: false }, { status });
    });
    if (change === "vanished" || change === "stalled")
      expect((await attach(3500))?.addr.baseUrl).toBe(baseUrl(2));
    else await expect(ensureDaemon(3000)).rejects.toMatchObject({ code: change, retryable: false });
    expect(requests).toEqual([
      baseUrl(1) + "/healthz",
      baseUrl(2) + "/healthz",
      baseUrl(2) + "/v2/handshake",
    ]);
  },
);
it("recognizes the old control API's unauthorized reply", async () => {
  await listen(0);
  await control("unauthorized");
  await expect(connectIfRunning()).rejects.toMatchObject(badAuth);
});

it.each(["health", "handshake"] as const)(
  "bounds a stalled %s by the readiness deadline",
  async (stage) => {
    await listen(0);
    await control(stage);
    const watchdog = setTimeout(() => api.closeAllConnections(), 2_000);
    try {
      await expect(discovery.waitForDaemonReady(450)).rejects.toMatchObject(busy);
    } finally {
      clearTimeout(watchdog);
    }
  },
);

it.each(["silent", "legacy unauthorized"])("handles a %s socket across clients", async (kind) => {
  await listen(kind === "silent" ? undefined : -1);
  const expected = kind === "silent" ? busy : badAuth;
  const token = readToken();
  const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const commands =
    kind === "silent"
      ? ["rotate-token", "status", "stop"]
      : ["start", "rotate-token", "status", "stop"];
  const results = await Promise.allSettled([
    ensureDaemon(500),
    connectIfRunning(),
    mcpSurfaceRunner()({ mode: "__run_status", runId: "run-1" }),
    ...commands.map(command),
  ]);
  expect(readToken()).toBe(token);
  for (const result of results.slice(0, 3))
    expect(result).toMatchObject({ status: "rejected", reason: expected });
  for (const result of results.slice(3)) expect(result).toEqual({ status: "fulfilled", value: 1 });
  const replies = out.mock.calls.map(([line]) => JSON.parse(String(line)));
  expect(replies).toHaveLength(commands.length);
  for (const reply of replies) expect(reply).toMatchObject(expected);
  if (kind === "silent") {
    expect(results[2]).toMatchObject({
      reason: { message: expect.stringContaining("Retry the state read") },
    });
    const text = replies.map((r) => r.message).join(" ");
    expect(text).toContain("state is unknown");
    expect(text).toContain("daemon stop unconfirmed");
    expect(text).toContain("claudexor daemon status");
  }
});

it.each([12_000, Infinity])(
  "waits through a silent socket with a leftover token (%s ms)",
  async (readyAt) => {
    vi.useFakeTimers();
    publish(1);
    const since = Date.now();
    mockHealth().mockImplementation(async () => {
      if (Date.now() - since < readyAt) throw new DaemonTransportError("health", "timeout");
      return { ok: true };
    });
    stubControl();
    const pending = captureText(start).then((result) => ({
      ...result,
      elapsed: Date.now() - since,
    }));
    await vi.advanceTimersByTimeAsync(90_000);
    const result = await pending;
    expect(result.elapsed).toBeLessThanOrEqual(2 * daemon.DAEMON_RPC_TIMEOUT_MS);
    expect(JSON.parse(result.text)).toMatchObject(readyAt === Infinity ? busy : { ready: true });
  },
);

it.each(["stop", "status"])("reports proven absence for %s", async (verb) => {
  expect(await output(verb)).toMatchObject({
    ...unavailable,
    message: "daemon is not running",
    exitCode: 1,
  });
});

it("rotates only when no writer is live", async () => {
  const token = readToken();
  hold();
  expect(await output("rotate-token")).toMatchObject(busy);
  expect(readToken()).toBe(token);
  releaseWriter();
  expect(await output("rotate-token")).toMatchObject({ rotated: true });
  expect(readToken()).not.toBe(token);
});

it("removes a stale endpoint before listen and never sends it the bearer", async () => {
  const calls = vi.fn();
  const stale = http((req, res) => {
    calls(req);
    res.writeHead(503).end();
  });
  await new Promise<void>((resolve) => stale.listen(0, "127.0.0.1", resolve));
  const dir = join(root, "daemon");
  publish((stale.address() as { port: number }).port);
  let ready: ReturnType<typeof discovery.ensureDaemon> | undefined;
  try {
    await bindRecoveryTransport({
      daemonDir: dir,
      logPath: join(dir, "log"),
      socketPath: defaultSocketPath(),
      requested: () => false,
      server: {
        start: async () => {
          expect(readdirSync(dir)).not.toContain("control-api.json");
          await listen(0);
          ready = ensureDaemon(2000);
        },
      },
      control: {
        start: async () => {
          await new Promise((r) => setTimeout(r, 50));
          await control();
          rmSync(pointer());
          return { host: "127.0.0.1", port: (api.address() as { port: number }).port };
        },
      },
    });
    expect((await ready)?.engine.servingMode).toBe("normal");
    expect(calls).not.toHaveBeenCalled();
  } finally {
    stale.close();
  }
});

it("a bare health 503 cannot establish absence or receive a bearer", async () => {
  await listen(0);
  await control("503");
  const seen: unknown[] = [];
  api.on("request", (req) => seen.push(req.headers.authorization));
  await expect(attach(450)).rejects.toMatchObject(busy);
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.every((value) => value === undefined)).toBe(true);
});

it("waits for a competing first writer's token and reports only the winner", async () => {
  rmSync(join(root, "daemon/token"));
  let second: Promise<unknown> | undefined;
  launcher().mockImplementation(() => {
    hold();
    second = start();
    setTimeout(ensureToken, 30);
    return child(() => true);
  });
  await listen(0);
  await control();
  const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  expect(await start()).toBe(0);
  expect(await second).toBe(0);
  expect(launcher()).toHaveBeenCalledOnce();
  expect(out).toHaveBeenCalledTimes(2);
  for (const [line] of out.mock.calls)
    expect(JSON.parse(String(line))).toMatchObject({
      alreadyRunning: true,
      pid: null,
      ready: true,
    });
});

it("reports disabled Control immediately from a normal serving socket", async () => {
  const health = mockHealth().mockResolvedValue({
    ok: true,
    servingMode: "normal",
    controlEndpoint: null,
  });
  await expect(ensureDaemon(500)).rejects.toMatchObject({
    code: "daemon_unavailable",
    retryable: false,
    message: expect.stringContaining("CLAUDEXOR_NO_CONTROL_API=1"),
  });
  expect(health).toHaveBeenCalledOnce();
});

it.each(["recovery_only", undefined])(
  "waits for recovery Control during %s even with a stale pointer",
  async (servingMode) => {
    vi.useFakeTimers();
    publish(1);
    const health = mockHealth()
      .mockResolvedValueOnce({ ok: true, servingMode, controlEndpoint: null })
      .mockImplementation(async () => {
        publish(2);
        return { ok: true, servingMode: "recovery_only", controlEndpoint: baseUrl(2) };
      });
    const fetch = stubControl("recovery_only");
    const pending = attach();
    await vi.advanceTimersByTimeAsync(200);
    expect((await pending)?.engine.servingMode).toBe("recovery_only");
    expect(health).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      baseUrl(2) + "/healthz",
      baseUrl(2) + "/v2/handshake",
    ]);
  },
);

it.each(["", '{"host":"127.0.0.1","port":'])(
  "re-reads a legacy descriptor after a partial write (%s)",
  async (partial) => {
    vi.useFakeTimers();
    vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", "external");
    writeFileSync(pointer(), partial);
    const health = mockHealth();
    const fetch = stubControl();
    const pending = attach();
    await vi.advanceTimersByTimeAsync(149);
    expect(fetch).not.toHaveBeenCalled();
    publish(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending)?.addr.baseUrl).toBe(baseUrl(1));
    expect(health).toHaveBeenCalledTimes(2);
  },
);

it("preserves permanent pointer corruption at the original deadline", async () => {
  vi.useFakeTimers();
  writeFileSync(pointer(), '{"host":');
  mockHealth();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const error = ensureDaemon(400).catch((e) => e);
  await vi.advanceTimersByTimeAsync(400);
  expect(await error).toMatchObject({
    code: "control_pointer_invalid",
    retryable: false,
    context: { pointer: pointer() },
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("uses one observation timeout and closes the in-flight health read", async () => {
  vi.useFakeTimers();
  publish(1);
  mockHealth();
  const stopped = vi.fn();
  vi.stubGlobal(
    "fetch",
    (_url: string, init: RequestInit) =>
      new Promise((_, reject) => {
        init.signal!.addEventListener("abort", () => {
          stopped();
          reject(init.signal!.reason);
        });
      }),
  );
  const pending = connectForObservation().catch((e) => e);
  await vi.advanceTimersByTimeAsync(4999);
  expect(stopped).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toMatchObject({ code: "run_observation_timeout", retryable: true });
  expect(stopped).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([undefined, 99])(
  "a winning socket (PID %s) does not report the still-exiting child's PID",
  async (pid) => {
    mockHealth().mockRejectedValueOnce(missingSocket()).mockResolvedValue({ ok: true, pid });
    launcher().mockImplementation(() => {
      publish(1234);
      return child();
    });
    stubControl();
    expect(await output("start")).toMatchObject({ alreadyRunning: true, pid: null, ready: true });
    expect(launcher()).toHaveBeenCalledOnce();
  },
);

it("renews RPC credentials after recovery changes the token", async () => {
  await listen(0);
  const first = ensureToken();
  await control("renew");
  const conn = await ensureDaemon(3000);
  expect(conn.addr.token).toBe("next-token");
  await conn.client.status("job");
  expect(received[0]).toBe(first);
  expect(received.at(-1)).toBe("next-token");
});

it("standalone follow refuses absent or stopping daemons without launching", async () => {
  const health = mockHealth().mockRejectedValueOnce(missingSocket());
  await expect(followCommand("run-1", true)).rejects.toMatchObject({
    code: "daemon_unavailable",
    message: expect.stringContaining("claudexor daemon start"),
  });
  health.mockResolvedValue({ ok: true, stopping: true });
  await expect(followCommand("run-1", true)).rejects.toMatchObject({ code: "daemon_stopping" });
  expect(launcher()).not.toHaveBeenCalled();
});

it.each(["missing", "empty"])(
  "standalone follow waits for a %s legacy localhost pointer",
  async (state) => {
    vi.useFakeTimers();
    mockHealth();
    if (state === "empty") writeFileSync(pointer(), "");
    const fetch = stubControl();
    const pending = captureText(() => followCommand("run-1", true));
    await vi.advanceTimersByTimeAsync(149);
    expect(fetch).not.toHaveBeenCalled();
    publish(1, "localhost");
    fetch
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json(handshake()))
      .mockResolvedValueOnce(
        new Response(
          'data: {"run_id":"run-1","type":"run.completed","payload":{"lifecycle":"succeeded"}}\n\nevent: end\ndata: {}\n\n',
        ),
      );
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).code).toBe(0);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "http://localhost:1/healthz",
      "http://localhost:1/v2/handshake",
      "http://localhost:1/v2/runs/run-1/events",
    ]);
  },
);

it("refuses a non-loopback pointer or a port the socket did not confirm", async () => {
  const health = mockHealth();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  publish(1, "example.org");
  await expect(connectIfRunning()).rejects.toMatchObject({
    code: "control_pointer_invalid",
  });
  health.mockResolvedValue({ ok: true, controlEndpoint: baseUrl(2) });
  publish(1);
  await expect(ensureDaemon(300)).rejects.toMatchObject(busy);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ["claudexor_run", "healthz"],
  ["claudexor_run", "projects"],
  ["claudexor_run_cancel", "healthz"],
  ["claudexor_answer_interaction", "healthz"],
])("does not send a cancelled MCP call (%s during %s)", async (name, stage) => {
  publish(1234);
  mockHealth();
  const caller = new AbortController();
  const posts: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/" + stage)) caller.abort();
    if (url.endsWith("/healthz")) return Response.json({ ok: true });
    if (url.endsWith("/handshake")) return Response.json(handshake());
    if (init.method === "POST") posts.push(new URL(url).pathname);
    return Response.json({ jobId: "job-1", state: "queued" }, { status: 202 });
  });
  const tool = defaultClaudexorTools(mcpSurfaceRunner()).find((t) => t.name === name)!;
  const result = await tool
    .handler(
      { prompt: "hello", runId: "run-1", interactionId: "q", answers: [] },
      { signal: caller.signal },
    )
    .catch((e) => e);
  expect(caller.signal.aborted).toBe(true);
  expect(posts).toEqual(stage === "projects" ? ["/v2/projects"] : []);
  expect(result).toBeInstanceOf(Error);
});

it.each([
  ["start", undefined, "daemon_unavailable"],
  ["ensure", "", "daemon_unavailable"],
  ["ensure", '{"port":', "control_pointer_invalid"],
  ["start", "bad", "control_pointer_invalid"],
  ["ensure", undefined, "daemon_unavailable", "recovery_only"],
  ["start", undefined, "daemon_unavailable", "recovery_only"],
] as const)(
  "bounds %s on an existing legacy socket with pointer %s (%s, %s)",
  async (verb, raw, code, servingMode?: string) => {
    vi.useFakeTimers();
    const since = Date.now();
    mockHealth().mockImplementation(async () => ({ ok: true, servingMode }));
    if (raw !== undefined) writeFileSync(pointer(), raw);
    const result = (verb === "start" ? output("start") : ensureDaemon().catch((e) => e)).then(
      (error) => ({ error, ms: Date.now() - since }),
    );
    await vi.advanceTimersByTimeAsync(90000);
    const { error, ms } = await result;
    expect(ms).toBe(10_000);
    expect(error).toMatchObject({ code });
  },
);

it("projects an RPC auth refusal through follow --json", async () => {
  mockHealth().mockRejectedValue(Object.assign(new Error("unauthorized"), badAuth));
  await expect(followCommand("run-1", true)).rejects.toMatchObject({
    ...badAuth,
    message: expect.stringContaining("was not sent"),
  });
});

it("doctor never starts a replacement between catalog and route health", async () => {
  publish(1234);
  mockHealth().mockResolvedValueOnce({ ok: true }).mockRejectedValue(missingSocket());
  attachedControl()
    .mockResolvedValueOnce(Response.json({ harnesses: [] }))
    .mockRejectedValueOnce(new TypeError("stopped"));
  const out = await captureText(() => doctorCommand(parseArgs(["doctor"]), true));
  expect(JSON.parse(out.text).route_health_problem).toContain("stopped");
  expect(launcher()).not.toHaveBeenCalled();
});

it.each([404, 500, "refused"])(
  "reports an existing Control failure promptly (%s)",
  async (failure) => {
    vi.useFakeTimers();
    publish(1234);
    mockHealth();
    const since = Date.now();
    vi.stubGlobal("fetch", async () => {
      if (typeof failure === "number") return new Response(null, { status: failure });
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    });
    const pending = ensureDaemon().catch((e) => ({ e, elapsed: Date.now() - since }));
    await vi.advanceTimersByTimeAsync(90000);
    const { e, elapsed } = (await pending) as { e: Error; elapsed: number };
    expect.soft(elapsed).toBeLessThanOrEqual(5000);
    expect(e).toMatchObject(unavailable);
  },
);

it.each([
  ["claudexor_journal_recovery", { action: "validate", partition: "fixture" }],
  ["claudexor_journal_recovery", { action: "export", partition: "fixture" }],
  ["claudexor_accounts", { fresh: true }],
  ["claudexor_status", {}],
  ["claudexor_capabilities", {}],
  ["claudexor_run_event_read", { runId: "run-1", seq: 1 }],
  ["claudexor_thread_turn", { threadId: "thread", prompt: "go" }],
  ["claudexor_thread_create", { repoPath: "/fixture" }],
  ["claudexor_run_continue", { runId: "run-1" }],
  [
    "claudexor_run_time_limit",
    { runId: "run-1", action: "extend", seconds: 10, expectedRevision: 0 },
  ],
  ["claudexor_account_resources", { refresh: true }],
  [
    "claudexor_account_reset",
    { target: { harness: "claude", profile_id: "work" }, offer_id: "a", idempotency_key: "b" },
  ],
  [
    "claudexor_quarantine_journal",
    {
      partition: "fixture",
      expectedFingerprint: "a".repeat(64),
      confirmation: "quarantine_and_start_fresh",
    },
  ],
] as const)("sends no request after discovery cancellation for %s %j", async (name, args) => {
  publish(1234);
  mockHealth();
  const caller = new AbortController();
  const send = vi.fn(() => Response.json({}));
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/healthz")) {
      caller.abort();
      return Response.json({ ok: true });
    }
    if (url.endsWith("/handshake")) return Response.json(handshake());
    return send();
  });
  const tool = defaultClaudexorTools(mcpSurfaceRunner()).find((t) => t.name === name)!;
  await tool.handler(args, { signal: caller.signal }).catch(() => null);
  expect(caller.signal.aborted).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it("a post-login check cannot undo Stop", async () => {
  publish(1234);
  const health = mockHealth();
  const id = { profile_id: "work", harness_id: "claude" };
  const profile = {
    ...id,
    display_name: "work",
    credential_kind: "config_dir_login",
    isolation_locator: join(root, "profiles", "claude-work"),
  };
  const status = { ...id, availability: "unknown", verification: "not_run" };
  const job = (state: "waiting_for_input" | "succeeded") => ({
    jobId: "setup-1",
    harness: "claude",
    action: "login",
    transport: "client_pty",
    profileId: "work",
    state,
    phase: state === "succeeded" ? "completed" : "launching",
    command: "claude auth login",
    guideUrl: null,
    message: state,
    createdAt: "2026-09-30T00:00:00.000Z",
    startedAt: "2026-09-30T00:00:00.000Z",
    finishedAt: state === "succeeded" ? "2026-09-30T00:00:01.000Z" : null,
    authCapability: {
      attemptId: "attempt-1",
      challengeDigest: "d".repeat(64),
      requestDigest: "e".repeat(64),
      disclosure: {
        schemaVersion: 1,
        protocolVersion: 1,
        harness: "claude",
        requested: "subscription",
        requiredRoute: "vendor_native",
        requiredSource: "native_session",
        networkScope: "selected_harness_only",
        billingKnowledge: "unknown",
        incrementalCostKnowledge: "unknown",
        mayConsumeQuota: true,
        generatedAt: "2026-09-30T00:00:00.000Z",
      },
      state: "disclosed",
    },
    ...(state === "succeeded" ? { outcome: { reason: "completed" } } : {}),
  });
  attachedControl()
    .mockResolvedValueOnce(Response.json({ profiles: [{ profile, status }] }))
    .mockResolvedValueOnce(Response.json(job("waiting_for_input")))
    .mockImplementationOnce(async () => {
      health.mockRejectedValue(missingSocket());
      return Response.json(job("succeeded"));
    })
    .mockRejectedValue(new TypeError("stopped"));
  const attachLogin = vi.fn(async () => 0);
  await expect(
    captureText(() =>
      profilesCommandWithDeps(parseArgs(["profiles", "login", "claude", "work"]), false, {
        attach: attachLogin,
        receiptExists: () => true,
      }),
    ),
  ).rejects.toMatchObject({ code: "daemon_unavailable" });
  expect(attachLogin).toHaveBeenCalledOnce();
  expect(launcher()).not.toHaveBeenCalled();
});

it.each([
  ["run-1", "running", 0, true],
  ["other", "running", 1, true],
  ["run-1", "failed", 1, true],
  ["run-1", "failed", 1, false],
] as const)(
  "checks the standalone job binding for terminal %s (%s, exit %s, json %s)",
  async (run_id, state, expected, json) => {
    mockHealth();
    publish(1);
    vi.spyOn(daemon.DaemonClient.prototype, "status").mockResolvedValue({
      id: "job-1",
      runId: "run-1",
      state,
    });
    const event = { run_id, type: "run.completed", payload: { lifecycle: "succeeded" } };
    attachedControl().mockResolvedValueOnce(
      new Response(`data: ${JSON.stringify(event)}\n\nevent: end\ndata: {}\n\n`),
    );
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const { code, text } = await captureText(() => followCommand("job-1", json));
    expect(code).toBe(expected);
    if (!json) {
      expect(text).toContain("failed");
      expect(text).not.toContain("succeeded");
    } else if (run_id === "run-1") expect(JSON.parse(text)).toEqual(event);
    else {
      expect(text).toBe("");
      expect(err).toHaveBeenCalled();
    }
  },
);

it.each(["timeout", "host", "address", "token", "observation"])(
  "settles a complete handshake at the deadline (%s)",
  async (reason) => {
    vi.useFakeTimers();
    const host = new AbortController();
    const budget = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(budget.signal);
    mockHealth();
    publish(1);
    const response = Response.json(handshake());
    const read = response.json.bind(response);
    vi.spyOn(response, "json").mockImplementation(async () => {
      const body = await read();
      if (reason === "host") host.abort(new Error("cancelled"));
      if (reason === "address") publish(2);
      if (reason === "token") writeFileSync(join(root, "daemon/token"), "changed");
      if (reason === "observation") vi.advanceTimersByTime(5000);
      else budget.abort(new DOMException("expired", "TimeoutError"));
      return body;
    });
    stubControl()
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(response);
    const result = await (
      reason === "observation"
        ? connectForObservation(host.signal)
        : connectIfRunning(undefined, { signal: host.signal })
    ).catch((e) => e);
    if (reason === "host") expect(result).toBe(host.signal.reason);
    else if (reason === "address" || reason === "token") expect(result).toMatchObject(busy);
    else expect(result).toMatchObject({ engine: { servingMode: "normal" } });
  },
);

it.each(["start", "ensure"])(
  "keeps %s waiting through explicit pending past ten seconds",
  async (verb) => {
    vi.useFakeTimers();
    const since = Date.now();
    const health = mockHealth().mockImplementation(async () => ({
      ok: true,
      controlEndpoint: Date.now() - since < 12000 ? "pending" : baseUrl(1),
    }));
    const fetch = stubControl();
    setTimeout(() => publish(1), 12000);
    const pending = verb === "start" ? output("start") : ensureDaemon().catch((e) => e);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(await pending).toMatchObject(
      verb === "start" ? { ready: true } : { engine: { servingMode: "normal" } },
    );
    expect(health.mock.calls.length).toBeLessThan(20);
    expect(fetch).toHaveBeenCalledTimes(2);
  },
);

it.each(["pending", "missing", "partial", "empty", "socket", "recovery", "legacy retry"])(
  "observes late %s publication before the startup deadline",
  async (state) => {
    vi.useFakeTimers();
    const deadline = Date.now() + 90_000;
    const late = () => Date.now() >= deadline - 100;
    if (state === "empty") writeFileSync(pointer(), "");
    if (state === "partial" || state === "legacy retry") writeFileSync(pointer(), '{"host":');
    if (state === "recovery") publish(1);
    else setTimeout(() => publish(1), state === "legacy retry" ? 89_970 : 89_900);
    const health = mockHealth().mockImplementation(async () => {
      if (state === "socket" && !late()) throw missingSocket();
      return {
        ok: true,
        pid: 42,
        controlEndpoint: state === "pending" ? (late() ? baseUrl(1) : "pending") : undefined,
      };
    });
    const fetch = stubControl(
      () => (late() ? "normal" : "recovery_only"),
      state === "legacy retry" ? 5 : 0,
    );
    const pending = discovery
      .waitForDaemonReady(90_000, child())
      .catch((e) => e)
      .then((result) => ({ result, at: Date.now() }));
    await vi.advanceTimersByTimeAsync(90_020);
    const { result, at } = await pending;
    expect(result).toMatchObject({ engine: { servingMode: "normal" } });
    expect(at).toBeLessThan(deadline);
    expect(fetch).toHaveBeenCalledTimes(state === "recovery" ? health.mock.calls.length * 2 : 2);
    expect(health.mock.calls.length).toBeLessThan(100);
  },
);

it("brackets the IPv6 loopback address before the handshake", async () => {
  mockHealth();
  publish(1, "::1");
  const fetch = stubControl();
  expect((await attach())?.addr.baseUrl).toBe("http://[::1]:1");
  expect(fetch.mock.calls[0]?.[0]).toBe("http://[::1]:1/healthz");
});

it("reads a published address before reserving the final handshake", async () => {
  vi.useFakeTimers();
  mockHealth();
  const since = Date.now();
  const fetch = stubControl();
  setTimeout(() => publish(1), 500);
  const result = attach(2000).then((c) => ({ addr: c?.addr, elapsed: Date.now() - since }));
  await vi.advanceTimersByTimeAsync(2000);
  expect((await result).addr?.baseUrl).toBe(baseUrl(1));
  expect((await result).elapsed).toBe(1050);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each(["start", "existing", "ensure"])(
  "only explicit launch waits for a legacy address published at 12s (%s)",
  async (action) => {
    vi.useFakeTimers();
    const health = mockHealth().mockResolvedValue({
      ok: true,
      pid: 42,
      servingMode: "recovery_only",
    });
    if (action !== "existing") health.mockRejectedValueOnce(missingSocket());
    launcher().mockReturnValue(child());
    const fetch = stubControl();
    setTimeout(() => publish(1), 12_000);
    const since = Date.now();
    const pending = (action === "ensure" ? ensureDaemon().catch((e) => e) : output("start")).then(
      (result) => ({ result, elapsed: Date.now() - since }),
    );
    await vi.advanceTimersByTimeAsync(90_000);
    const { result, elapsed } = await pending;
    expect(launcher()).toHaveBeenCalledTimes(action === "existing" ? 0 : 1);
    if (action === "start") {
      expect(result).toMatchObject({ ready: true, pid: 42, servingMode: "normal" });
      expect(result).not.toHaveProperty("alreadyRunning");
      expect(elapsed).toBeGreaterThanOrEqual(12_000);
      expect(elapsed).toBeLessThan(90_000);
      expect(fetch).toHaveBeenCalledTimes(2);
    } else {
      expect(elapsed).toBe(10_000);
      expect(result.code).toBe(action === "ensure" ? "daemon_start_failed" : "daemon_unavailable");
      expect(fetch).not.toHaveBeenCalled();
    }
  },
);

it.each([
  ["address"],
  ["token"],
  ["removal"],
  ["empty"],
  ["partial"],
  ["{}", true],
  ['{"host":"127.0.0.1","port":0}', true],
  ['{"host":', true, true],
] as const)(
  "invalidates saved recovery after a final %s change",
  async (change, invalid?, modern?) => {
    vi.useFakeTimers();
    const health = mockHealth();
    if (modern) health.mockResolvedValue({ ok: true, controlEndpoint: baseUrl(1) });
    publish(1);
    const fetch = stubControl("recovery_only");
    // 601 ms left after the third handshake. Even a 2 ms slip used to skip the check.
    const pending = discovery.waitForDaemonReady(1051).catch((e) => e);
    await vi.advanceTimersByTimeAsync(950);
    if (change === "address") publish(2);
    else if (change === "token") writeFileSync(join(root, "daemon/token"), "changed");
    else if (change === "removal") rmSync(pointer());
    else writeFileSync(pointer(), invalid ? change : change === "empty" ? "" : '{"host":');
    vi.setSystemTime(Date.now() + 2);
    await vi.advanceTimersByTimeAsync(150);
    expect(await pending).toMatchObject({
      ...(invalid ? { code: "control_pointer_invalid", retryable: false } : busy),
      context: { lastKnownServingMode: "recovery_only", ...(invalid && { pointer: pointer() }) },
      message: expect.stringContaining(
        invalid ? "claudexor daemon start" : "Last confirmed mode: recovery_only",
      ),
    });
    expect(fetch).toHaveBeenCalledTimes(6);
    expect((await pending).message).toContain("Last confirmed mode: recovery_only");
  },
);

const recovery = { engine: { servingMode: "recovery_only" } };
const invalidated = {
  context: { lastKnownServingMode: "recovery_only" },
  message: expect.stringContaining("Last confirmed mode: recovery_only"),
};

it.each(["malformed", "repaired", "missing", "departed", "silent"])(
  "uses the latest address evidence through silence (%s)",
  async (state) => {
    vi.useFakeTimers();
    const health = mockHealth();
    const fetch = stubControl("recovery_only");
    if (state === "malformed") writeFileSync(pointer(), '{"host":');
    else publish(1);
    const pending = discovery.waitForDaemonReady(1500).catch((e) => e);
    await vi.advanceTimersByTimeAsync(100);
    const timeout = new DaemonTransportError("health", "timeout");
    if (state === "repaired" || state === "missing") {
      // The first poll invalidates recovery, the next reads the incomplete file.
      if (state === "missing") rmSync(pointer());
      else writeFileSync(pointer(), '{"host":');
      await vi.advanceTimersByTimeAsync(400);
      publish(1);
      fetch.mockRejectedValue(new DOMException("timeout", "TimeoutError"));
    } else {
      if (state === "departed") health.mockRejectedValueOnce(missingSocket());
      health.mockRejectedValue(timeout);
    }
    await vi.advanceTimersByTimeAsync(1400);
    const result = await pending;
    if (state === "malformed") {
      expect(fetch).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        code: "control_pointer_invalid",
        retryable: false,
        context: { pointer: pointer() },
        message: expect.stringContaining("claudexor daemon start"),
      });
    } else if (state === "silent") expect(result).toMatchObject(recovery);
    else {
      if (state !== "departed") expect(fetch.mock.calls.length).toBeGreaterThan(2);
      expect(result).toMatchObject({ ...busy, ...invalidated });
      expect(result.context).not.toHaveProperty("pointer");
    }
  },
);

it.each([
  "silence",
  "reset",
  "absence",
  "empty",
  "deleted",
  "pending",
  "bad host",
  "deadline",
  "corrupt again",
  "corrupt after silence",
])("keeps only current evidence after malformed JSON (%s)", async (state) => {
  vi.useFakeTimers();
  publish(1);
  const health = mockHealth();
  const fetch = stubControl("recovery_only");
  const extra = state === "corrupt after silence" ? 1000 : 0;
  const pending = discovery.waitForDaemonReady(1500 + extra).catch((e) => e);
  await vi.advanceTimersByTimeAsync(100);
  writeFileSync(pointer(), '{"host":');
  // Lose the handshake at 150 ms and diagnose the malformed file at 450 ms.
  await vi.advanceTimersByTimeAsync(400);
  health.mockRejectedValue(new DaemonTransportError("health", "timeout"));
  if (state === "reset")
    health.mockRejectedValueOnce(
      new DaemonTransportError("health", "unavailable", { code: "ECONNRESET" }),
    );
  if (state === "absence") health.mockRejectedValueOnce(missingSocket());
  if (state === "pending") health.mockResolvedValueOnce({ ok: true, controlEndpoint: "pending" });
  const corrupt = state.startsWith("corrupt");
  const late = state === "deadline" || corrupt;
  if (corrupt) {
    // The empty file replaces the first diagnosis before the last poll.
    // With extra time, one poll in between meets silence.
    writeFileSync(pointer(), "");
    health.mockResolvedValueOnce({ ok: true });
  }
  if (late) await vi.advanceTimersByTimeAsync(900 + extra);
  if (corrupt || ["empty", "deleted", "bad host", "deadline"].includes(state)) {
    if (state === "deleted" || state === "deadline") rmSync(pointer());
    else if (corrupt) writeFileSync(pointer(), '{"host":');
    else writeFileSync(pointer(), state === "empty" ? "" : "{}");
    health.mockResolvedValueOnce({ ok: true });
  }
  if (late) {
    // The last poll already read the file. Its scheduled re-read misses the deadline.
    await vi.advanceTimersByTimeAsync(50);
    vi.setSystemTime(Date.now() + 60);
  }
  await vi.advanceTimersByTimeAsync(1000);
  const result = await pending;
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject(invalidated);
  if (corrupt || ["silence", "reset", "bad host"].includes(state)) {
    expect(result).toMatchObject({
      code: "control_pointer_invalid",
      retryable: false,
      context: { pointer: pointer() },
      message: expect.stringContaining(state === "bad host" ? "bad host" : "not valid JSON"),
    });
    expect(result.message).toContain("claudexor daemon start");
  } else {
    expect(result).toMatchObject(state === "deadline" ? unavailable : busy);
    expect(result.context).not.toHaveProperty("pointer");
    expect(result.message).not.toContain("claudexor daemon start");
  }
});

it.each(["same lease", "new lease", "new socket", "new handshake"])(
  "ties recovery to the responding writer (%s)",
  async (state) => {
    vi.useFakeTimers();
    const pid = state === "same lease" ? process.pid : process.pid + 1;
    publish(1);
    const health = mockHealth().mockResolvedValue({ ok: true, pid });
    const fetch = stubControl("recovery_only");
    const pending = discovery.waitForDaemonReady(1000).catch((e) => e);
    await vi.advanceTimersByTimeAsync(100);
    hold();
    health.mockRejectedValue(missingSocket());
    if (state === "new socket" || state === "new handshake") {
      if (state === "new handshake") health.mockRejectedValueOnce(missingSocket());
      else {
        fetch.mockRejectedValue(new DOMException("timeout", "TimeoutError"));
        health.mockRejectedValue(new DaemonTransportError("health", "timeout"));
      }
      health.mockResolvedValueOnce({ ok: true, pid: process.pid });
    }
    await vi.advanceTimersByTimeAsync(900);
    expect(await pending).toMatchObject(
      state === "same lease" || state === "new handshake"
        ? { ...recovery, pid: process.pid }
        : { ...busy, ...invalidated },
    );
  },
);

it("rejects a normal reply superseded by a new lease during handshake", async () => {
  vi.useFakeTimers();
  publish(1);
  let exited = false;
  const launched = child(() => exited);
  const health = mockHealth().mockResolvedValue({ ok: true, pid: launched.pid });
  stubControl(() => {
    exited = true;
    hold();
    health.mockRejectedValue(new DaemonTransportError("health", "timeout"));
    return "normal";
  });
  const pending = discovery.waitForDaemonReady(1000, launched).catch((e) => e);
  await vi.advanceTimersByTimeAsync(1000);
  expect(await pending).toMatchObject(busy);
});

it("stops without another probe when a timer oversleeps during recovery", async () => {
  vi.useFakeTimers();
  mockHealth();
  publish(1);
  stubControl("recovery_only");
  const pending = discovery.waitForDaemonReady(100).catch((e) => e);
  await vi.advanceTimersByTimeAsync(50);
  const token = vi.spyOn(daemon, "readToken");
  vi.setSystemTime(Date.now() + 100);
  await vi.advanceTimersByTimeAsync(50);
  expect(await pending).toMatchObject(recovery);
  expect(token).not.toHaveBeenCalled();
});

it.each([49, 51, 100])(
  "keeps a silent handshake begun with %i ms left during recovery",
  async (ms) => {
    vi.useFakeTimers();
    publish(1);
    mockHealth();
    const fetch = stubControl("recovery_only");
    const budget = 2050 + Math.max(ms, 50);
    const end = Date.now() + budget;
    const pending = discovery.waitForDaemonReady(budget).catch((e) => e);
    await vi.advanceTimersByTimeAsync(2000);
    if (ms < 50) vi.setSystemTime(Date.now() + 50 - ms);
    const started: number[] = [];
    fetch.mockImplementation(async (url) => {
      if (url.endsWith("/healthz")) return Response.json({ ok: true });
      started.push(end - Date.now());
      await new Promise((done) => setTimeout(done, ms));
      throw new DOMException("expired", "TimeoutError");
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(started).toEqual([ms]);
    expect(await pending).toMatchObject(recovery);
  },
);

it.each([
  "token",
  "address",
  "socket",
  "before HTTP",
  "changed token",
  "changed address",
  "pending",
  "changed endpoint",
  "absent",
])("observes evidence at the deadline during recovery (%s)", async (stage) => {
  vi.useFakeTimers();
  publish(1);
  const health = mockHealth();
  const fetch = stubControl("recovery_only");
  const deadline = Date.now() + 100;
  const pending = discovery.waitForDaemonReady(100).catch((e) => e);
  await vi.advanceTimersByTimeAsync(50);
  const expire = () => vi.setSystemTime(deadline);
  const address = live.controlApiAddress;
  const read = vi.spyOn(live, "controlApiAddress");
  if (stage.endsWith("address") || stage === "before HTTP") {
    if (stage === "before HTTP") read.mockImplementationOnce(address);
    read.mockImplementationOnce((legacy) => {
      if (stage === "changed address") publish(2);
      const addr = address(legacy);
      expire();
      return addr;
    });
  } else if (stage.endsWith("token")) {
    // The first token comes from the address check, the next from the socket probe.
    vi.spyOn(daemon, "readToken")
      .mockImplementationOnce(readToken)
      .mockImplementationOnce(() => {
        expire();
        return stage === "changed token" ? "other" : readToken();
      });
  } else if (stage === "absent") {
    health.mockRejectedValue(missingSocket());
    vi.spyOn(daemon, "inspectDaemonWriterLease").mockImplementation(() => {
      expire();
      return { status: "absent" } as never;
    });
  } else {
    health.mockImplementation(async () => {
      expire();
      return {
        ok: true,
        controlEndpoint:
          stage === "pending" ? "pending" : stage === "changed endpoint" ? baseUrl(2) : baseUrl(1),
      };
    });
  }
  await vi.advanceTimersByTimeAsync(100);
  const refused = stage.startsWith("changed") || stage === "pending" || stage === "absent";
  expect(await pending).toMatchObject(refused ? invalidated : recovery);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(health).toHaveBeenCalledTimes(
    stage.endsWith("address") || stage.endsWith("token") ? 1 : 2,
  );
});

it.each([
  "health 503",
  "handshake 503",
  "handshake 200",
  "health without ok",
  "store_busy",
  "stopping",
])("distinguishes rejection and silence during recovery (%s)", async (stage) => {
  vi.useFakeTimers();
  const budget = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(budget.signal);
  publish(1);
  const health = mockHealth();
  const fetch = stubControl("recovery_only");
  const pending = discovery.waitForDaemonReady(100).catch((e) => e);
  await vi.advanceTimersByTimeAsync(50);
  const expired = new DOMException("expired", "TimeoutError");
  setTimeout(() => budget.abort(expired), 50);
  const stall = vi.fn(
    () =>
      new Promise<never>((_, reject) => {
        budget.signal.addEventListener("abort", () => reject(expired));
      }),
  );
  if (stage === "store_busy")
    health.mockRejectedValue(daemon.daemonRpcError({ code: "store_busy", message: "busy" }));
  else if (stage === "stopping") health.mockResolvedValue({ ok: true, stopping: true });
  else if (stage === "health without ok") fetch.mockResolvedValue(Response.json({ ok: false }));
  else if (stage === "health 503") {
    const response = new Response("busy", { status: 503 });
    vi.spyOn(response.body!, "cancel").mockImplementation(stall);
    fetch.mockResolvedValue(response);
  } else {
    const response = new Response("partial", { status: stage.endsWith("503") ? 503 : 200 });
    vi.spyOn(response, "json").mockImplementation(stall);
    fetch.mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(response);
  }
  await vi.advanceTimersByTimeAsync(50);
  if (stage.endsWith("503") || stage.endsWith("200")) expect(stall).toHaveBeenCalledOnce();
  expect(await pending).toMatchObject(
    stage === "handshake 200"
      ? recovery
      : { ...invalidated, code: stage === "stopping" ? "daemon_stopping" : "daemon_busy" },
  );
});

it.each(["reset", "uncertain lease", "busy then silent", "reconfirmed", "normal"])(
  "tracks successive replies during recovery (%s)",
  async (scenario) => {
    vi.useFakeTimers();
    publish(1);
    const health = mockHealth();
    const fetch = stubControl("recovery_only");
    const pending = discovery.waitForDaemonReady(2500).catch((e) => e);
    await vi.advanceTimersByTimeAsync(100);
    const timeout = new DaemonTransportError("health", "timeout");
    if (scenario === "uncertain lease") {
      mkdirSync(writerLeasePath(defaultSocketPath()));
      health.mockRejectedValue(missingSocket());
    } else if (scenario === "reset")
      health.mockRejectedValue(
        new DaemonTransportError("health", "unavailable", { code: "ECONNRESET" }),
      );
    else {
      health
        .mockResolvedValueOnce({ ok: true, controlEndpoint: "pending" })
        .mockRejectedValue(timeout);
      if (scenario !== "busy then silent") {
        publish(2);
        health.mockResolvedValueOnce({ ok: true, controlEndpoint: baseUrl(2) });
        if (scenario === "normal")
          fetch
            .mockResolvedValueOnce(Response.json({ ok: true }))
            .mockResolvedValueOnce(Response.json(handshake()));
      }
    }
    await vi.advanceTimersByTimeAsync(2400);
    const result = await pending;
    if (scenario === "busy then silent") expect(result).toMatchObject({ ...busy, ...invalidated });
    else
      expect(result).toMatchObject({
        engine: { servingMode: scenario === "normal" ? "normal" : "recovery_only" },
        addr: { baseUrl: baseUrl(scenario === "reconfirmed" || scenario === "normal" ? 2 : 1) },
      });
    expect(health.mock.calls.length).toBeGreaterThan(2);
  },
);

it.each(["start", "ensure"])(
  "handles legacy store_busy followed by shutdown (%s)",
  async (action) => {
    vi.useFakeTimers();
    publish(1);
    mockHealth()
      .mockRejectedValueOnce(
        daemon.daemonRpcError({
          code: "store_busy",
          status: 503,
          retryable: true,
          message: "busy",
        }),
      )
      .mockRejectedValueOnce(missingSocket());
    launcher().mockReturnValue(child());
    stubControl();
    const pending = action === "start" ? output("start") : ensureDaemon(1000).catch((e) => e);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject(action === "start" ? { ready: true } : unavailable);
    expect(launcher()).toHaveBeenCalledTimes(action === "start" ? 1 : 0);
  },
);

it.each(["socket", "handshake"])("keeps recovery through a final %s timeout", async (stage) => {
  vi.useFakeTimers();
  publish(1);
  const health = mockHealth();
  const fetch = stubControl("recovery_only");
  const pending = discovery.waitForDaemonReady(100).catch((e) => e);
  await vi.advanceTimersByTimeAsync(50);
  if (stage === "socket") health.mockRejectedValue(new DaemonTransportError("health", "timeout"));
  else
    fetch
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockRejectedValue(new DOMException("timeout", "TimeoutError"));
  await vi.advanceTimersByTimeAsync(50);
  expect(await pending).toMatchObject({ engine: { servingMode: "recovery_only" } });
  expect(health).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledTimes(stage === "socket" ? 2 : 4);
});

it.each([99, 42, undefined])(
  "settles a child exit during handshake by socket PID %s",
  async (pid) => {
    vi.useFakeTimers();
    mockHealth().mockResolvedValue({ ok: true, pid });
    publish(1);
    const owner = vi.spyOn(daemon, "inspectDaemonWriterLease");
    const token = vi.spyOn(daemon, "readToken");
    const deadline = Date.now() + 1000;
    const launched = child(() => Date.now() >= deadline);
    stubControl(() => {
      token.mockClear();
      vi.setSystemTime(deadline);
      return "normal";
    });
    const result = await discovery.waitForDaemonReady(1000, launched).catch((e) => e);
    if (pid === 99) expect(result).toMatchObject({ pid, engine: { servingMode: "normal" } });
    else expect(result).toBe(childExit);
    expect(token).not.toHaveBeenCalled();
    expect(owner).not.toHaveBeenCalled();
  },
);

it.each(["ECONNRESET", "EPIPE"])("does not rotate on a %s socket failure", async (code) => {
  const before = readToken();
  const health = mockHealth().mockRejectedValue(
    new DaemonTransportError("health", "unavailable", { code }),
  );
  await expect(rotateStoppedDaemonToken()).rejects.toMatchObject({ code: "daemon_unavailable" });
  expect(health).toHaveBeenCalledOnce();
  expect(readToken()).toEqual(before);
});

it.each(
  [undefined, "ECONNRESET", "EPIPE"].flatMap((code) =>
    ["absent", "closed again", "owned", "unknown", "ready"].map((owner) => ({ owner, code })),
  ),
)("rechecks a closed read-only socket once ($owner, $code)", async ({ owner, code }) => {
  vi.useFakeTimers();
  if (owner === "owned") hold();
  if (owner === "unknown") mkdirSync(writerLeasePath(defaultSocketPath()));
  const health = mockHealth().mockRejectedValueOnce(
    new DaemonTransportError("health", "unavailable", code && { code }),
  );
  if (owner === "ready") {
    publish(1);
    stubControl();
  } else
    health.mockRejectedValue(
      new DaemonTransportError(
        "health",
        "unavailable",
        owner === "closed again" ? code && { code } : { code: "ENOENT" },
      ),
    );
  const result = connectIfRunning().catch((e) => e);
  await vi.advanceTimersByTimeAsync(10_000);
  const value = await result;
  expect(health).toHaveBeenCalledTimes(2);
  if (owner === "absent") expect(value).toBeNull();
  else if (owner === "ready") expect(value).toMatchObject({ engine: { servingMode: "normal" } });
  else expect(value).toMatchObject(busy);
});

it.each(["published", "just in time", "silent"])(
  "checks the last second of address publication (%s)",
  async (state) => {
    vi.useFakeTimers();
    const since = Date.now();
    const health = mockHealth().mockImplementation(async () => {
      if (state === "silent" && Date.now() - since > 9000)
        throw new DaemonTransportError("health", "timeout");
      return { ok: true };
    });
    stubControl();
    if (state !== "silent") setTimeout(() => publish(1), state === "published" ? 9300 : 9999);
    const pending = ensureDaemon()
      .catch((e) => e)
      .then((value) => ({ value, elapsed: Date.now() - since }));
    await vi.advanceTimersByTimeAsync(20_000);
    const { value, elapsed } = await pending;
    expect(value).toMatchObject(state !== "silent" ? { engine: { servingMode: "normal" } } : busy);
    expect(elapsed).toBeLessThanOrEqual(10_000);
    expect(health.mock.calls.length).toBeLessThanOrEqual(14);
  },
);
