import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as daemon from "@claudexor/daemon";
import { CLAUDEXOR_VERSION } from "@claudexor/util";
import { parseArgs } from "./args.js";
import { DAEMON_START_READY_TIMEOUT_MS, ensureDaemon } from "./daemon-run.js";
import { daemonCommand } from "./ops-commands.js";
import { captureText } from "./test-support/command-output.js";
import {
  CLI_DAEMON_LAUNCH_SOURCES,
  DAEMON_LAUNCH_SOURCE_ENV,
  capturePreAuthorityStderr,
  daemonLaunchEnvironment,
  launchDetachedDaemon,
} from "./daemon-launch.js";

// Keep the real process and its close event observable after the launcher's readiness handoff.
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const roots: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function root(): string {
  const value = mkdtempSync(join(tmpdir(), "claudexor-daemon-launch-"));
  roots.push(value);
  return value;
}

async function waitForFile(path: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
    await delay(20);
  }
}

async function waitForFileContent(
  path: string,
  expected: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path) || readFileSync(path, "utf8") !== expected) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path} = ${expected}`);
    await delay(20);
  }
}

describe("bounded caller-side daemon launch adapter", () => {
  it.each([
    ["socket", "socket_wait", 800],
    ["endpoint", "control_api_wait", 20_000],
    ["missing", "control_api_wait", 800],
    ["missing", "control_api_wait", 20_000],
    ["missing", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["partial", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["repaired", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["empty", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["busy", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["late exit", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["repair then silence", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["repair then exit", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["takeover", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["late close", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["winner gone then exit", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["uncertain second lease", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["lost", "normal_admission_wait", 800],
    ["reset", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["winner reset", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["recovery", "normal_admission_wait", 800],
    ["socket", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["token", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["recovery", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
    ["exit", "socket_wait", 800],
    ["disabled", "control_api_wait", 800],
    ["disabled", "readiness_wait", DAEMON_START_READY_TIMEOUT_MS],
  ] as const)("startup evidence for %s during %s (%i ms)", async (scenario, stage, budget) => {
    vi.useFakeTimers();
    const dir = realpathSync(root()),
      entry = join(dir, "daemon.cjs");
    writeFileSync(entry, "");
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", dir);
    vi.stubEnv("CLAUDEXOR_DAEMON_ENTRY", entry);
    vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", "standalone");
    vi.stubEnv("CLAUDEXOR_DAEMON_SOCK", undefined);
    const explicit = stage === "readiness_wait";
    const timeoutMs = scenario === "missing" && !explicit ? Math.min(budget, 10000) : budget;
    const gone = scenario === "winner gone then exit";
    const uncertain = scenario === "uncertain second lease";
    const takeover = scenario === "takeover" || scenario === "late close" || gone || uncertain;
    const repair = scenario.startsWith("repair then");
    const inspect = vi.spyOn(daemon, "inspectDaemonWriterLease");
    const child = Object.assign(new EventEmitter(), {
      pid: takeover ? process.pid + 1 : process.pid, // The test process owns the live lease.
      stderr: new PassThrough(),
      unref() {},
    });
    let lease: daemon.DaemonWriterLease | undefined;
    vi.mocked(spawn).mockImplementationOnce(() => {
      const path = daemon.ensureDaemonRuntimeRoot();
      const claim = () =>
        (lease = daemon.acquireDaemonWriterLease(daemon.canonicalDefaultSocketPath()));
      if (takeover) {
        // The successor has the lease but hasn't opened its socket or replaced the pointer.
        setTimeout(claim, budget - (gone || uncertain ? 1100 : 100));
        if (gone || uncertain) setTimeout(() => lease?.release(), budget - 100);
        if (uncertain) {
          const alternate = join(dir, "alternate.sock");
          vi.stubEnv("CLAUDEXOR_DAEMON_SOCK", alternate);
          mkdirSync(daemon.writerLeasePath(alternate));
        }
        setTimeout(
          () => child.emit("close", 17, null),
          budget - (scenario === "takeover" ? 90 : 1),
        );
      } else claim();
      inspect.mockClear();
      if (scenario === "token") setTimeout(daemon.ensureToken, 200);
      else daemon.ensureToken();
      const pointer = join(path, "control-api.json");
      const publish = () => writeFileSync(pointer, '{"host":"127.0.0.1","port":1}');
      if (scenario === "empty") writeFileSync(pointer, "");
      else if (["partial", "repaired", "busy", "late exit"].includes(scenario)) {
        writeFileSync(pointer, '{"host":');
        if (scenario === "repaired") setTimeout(publish, budget - 200);
        if (scenario === "late exit") setTimeout(() => child.emit("close", 17, null), budget - 1);
      } else if (scenario !== "missing") publish();
      if (repair) {
        setTimeout(() => writeFileSync(pointer, '{"host":'), 100);
        setTimeout(publish, 500);
        if (scenario === "repair then exit")
          setTimeout(() => child.emit("close", 17, null), budget - 1);
      }
      queueMicrotask(() => child.stderr.write("still starting"));
      return child as never;
    });
    const deadline = Date.now() + budget;
    const probe = vi.spyOn(daemon.DaemonClient.prototype, "health").mockImplementation(async () => {
      if (takeover && lease) {
        if (scenario !== "takeover")
          throw new daemon.DaemonTransportError("health", "unavailable", { code: "ENOENT" });
        throw new daemon.DaemonTransportError("health", "timeout");
      }
      if (scenario === "disabled")
        return { ok: true, servingMode: "normal", controlEndpoint: null };
      if (scenario === "exit") {
        setImmediate(() => child.emit("close", 17, null));
        throw new daemon.DaemonTransportError("health", "unavailable");
      }
      if (scenario === "busy" && probe.mock.calls.length > 1)
        throw new daemon.DaemonTransportError("health", "timeout");
      if (scenario === "socket" || scenario === "token")
        throw new daemon.DaemonTransportError("health", "timeout");
      if (scenario.endsWith("reset") && deadline - Date.now() <= 50) {
        child.emit("close", 17, null);
        throw new daemon.DaemonTransportError("health", "unavailable", { code: "ECONNRESET" });
      }
      return { ok: true, pid: scenario === "winner reset" ? child.pid + 1 : child.pid };
    });
    let recovering = false;
    vi.stubGlobal("fetch", async (url: string) => {
      if (scenario === "endpoint" || (recovering && (scenario === "lost" || repair)))
        throw new DOMException("timeout", "TimeoutError");
      if (url.endsWith("/healthz")) return Response.json({ ok: true });
      recovering = true;
      return Response.json({
        protocolMajor: 3,
        compatible: true,
        operationsPath: "/v2/operations",
        engine: { version: CLAUDEXOR_VERSION, sha: "unknown", entry },
        servingMode: scenario === "repaired" ? "normal" : "recovery_only",
      });
    });
    try {
      const since = Date.now();
      const pending = explicit
        ? captureText(() => daemonCommand(parseArgs(["daemon", "start"]), true)).then(
            ({ code, text }) => ({ ...JSON.parse(text), commandExit: code }),
          )
        : ensureDaemon(budget).catch((error) => error);
      const elapsed = pending.then(() => Date.now() - since);
      await vi.advanceTimersByTimeAsync(timeoutMs);
      const result = await pending;
      if (["missing", "partial", "empty", "busy", "late exit"].includes(scenario))
        expect(await elapsed).toBe(timeoutMs);
      if (takeover) {
        expect(inspect).toHaveBeenCalledTimes(uncertain ? 3 : gone ? 2 : 1);
        expect(inspect.mock.results[0]?.value).toMatchObject({
          owner: { pid: process.pid },
          capability: { status: "capable" },
        });
        if (gone || uncertain)
          expect(inspect.mock.results[1]?.value).toMatchObject({ status: "absent" });
        if (uncertain) expect(inspect.mock.results[2]?.value).toMatchObject({ status: "unknown" });
      }
      if (takeover && !gone) {
        expect(result).toMatchObject({
          ready: false,
          commandExit: 1,
          code: "daemon_busy",
          context: { lastKnownServingMode: "recovery_only" },
        });
      } else if (scenario === "partial" || scenario === "busy") {
        expect(result).toMatchObject({
          pid: child.pid,
          ready: false,
          commandExit: 1,
          code: "control_pointer_invalid",
          retryable: false,
          context: { pointer: join(dir, "daemon", "control-api.json") },
        });
        expect(result.message).toContain("not valid JSON");
        expect(result.message).toContain("claudexor daemon start");
      } else if (scenario === "repaired") {
        expect(result).toMatchObject({ ready: true, servingMode: "normal", commandExit: 0 });
        expect(await elapsed).toBeLessThan(budget);
      } else if (scenario === "disabled") {
        expect(result).toMatchObject({
          ...(explicit && { ready: false, commandExit: 1 }),
          code: "daemon_unavailable",
          retryable: false,
          message: expect.stringContaining("CLAUDEXOR_NO_CONTROL_API"),
        });
      } else if (scenario === "winner reset") {
        expect(result).toMatchObject({
          alreadyRunning: true,
          ready: true,
          servingMode: "recovery_only",
          commandExit: 0,
        });
      } else if (scenario === "recovery" || scenario === "lost") {
        expect(result).toMatchObject(
          explicit
            ? { pid: child.pid, ready: true, servingMode: "recovery_only", commandExit: 0 }
            : { code: "daemon_recovery_only", retryable: true },
        );
        // Allow a last probe in addition to the backoff.
        expect(probe.mock.calls.length).toBeLessThanOrEqual(Math.ceil(budget / 250) + 1);
      } else {
        const stderr = { kind: "retained", message: "still starting" };
        const failure =
          scenario.endsWith("exit") || scenario === "reset"
            ? { kind: "preclaim_exit", exitCode: 17, stderr }
            : { kind: "startup_timeout", stderr };
        expect(result).toMatchObject({
          ...(explicit && { pid: child.pid, ready: false, commandExit: 1 }),
          code: "daemon_start_failed",
          context: { stage, timeoutMs, failure },
        });
        expect(result.requiredActions.join(" ")).toContain("daemon logs");
        if (scenario === "exit") expect(probe).toHaveBeenCalledOnce();
        if (scenario === "reset" || repair || gone)
          expect(result.context.lastKnownServingMode).toBe("recovery_only");
      }
      expect(spawn).toHaveBeenCalledOnce();
      expect(child.stderr.destroyed).toBe(true);
    } finally {
      lease?.release();
      child.stderr.destroy();
    }
  });

  it.each([false, true])(
    "sets daemon provenance and preserves the parent environment (scope markers: %s)",
    (markers) => {
      const run = `CLAUDEXOR_RUN_SCOPE_${"a".repeat(32)}`;
      const install = `OURO_INSTALL_SCOPE_${"b".repeat(32)}`;
      const base = { HOME: "/tmp/home", KEEP_ME: "yes" };
      const parent = markers ? { ...base, [run]: "1", [install]: "1" } : base;
      const before = { ...parent };
      const env = daemonLaunchEnvironment(parent, CLI_DAEMON_LAUNCH_SOURCES.ensureDaemon);
      expect(env).toStrictEqual({
        ...base,
        ...(markers ? { [install]: "1" } : {}),
        [DAEMON_LAUNCH_SOURCE_ENV]: "cli_ensure_daemon",
      });
      expect(parent).toEqual(before);
    },
  );

  it("retains stderr after the parent-side data handler observes it", async () => {
    const stream = new PassThrough();
    const capture = capturePreAuthorityStderr(stream);
    const observed = new Promise<void>((resolve) => stream.once("data", () => resolve()));

    stream.write("parent-observed stderr\n");
    await observed;

    expect(capture.evidence()).toMatchObject({
      kind: "retained",
      message: expect.stringContaining("parent-observed stderr"),
    });
    capture.destroyAndDiscard();
  });

  it("makes a real missing-module import failure visible without forging the daemon-owned log", async () => {
    const dataRoot = root();
    const entry = join(dataRoot, "exit-before-claim.mjs");
    const sourceReceipt = join(dataRoot, "launch-source.txt");
    writeFileSync(
      entry,
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(sourceReceipt)}, process.env.CLAUDEXOR_DAEMON_LAUNCH_SOURCE || "missing");`,
        'await import("./missing-preclaim-module.mjs");',
      ].join("\n"),
    );

    const launch = launchDetachedDaemon({
      entryPath: entry,
      launchSource: CLI_DAEMON_LAUNCH_SOURCES.explicitStart,
      env: { ...process.env, CLAUDEXOR_CONFIG_DIR: dataRoot },
    });
    const failure = await launch.waitForFailure();

    expect(failure).toMatchObject({
      kind: "preclaim_exit",
      exitCode: 1,
      stderr: {
        kind: "retained",
        message: expect.stringMatching(/ERR_MODULE_NOT_FOUND|Cannot find module/),
      },
    });
    expect(JSON.stringify(failure)).toContain("missing-preclaim-module.mjs");
    expect(readFileSync(sourceReceipt, "utf8")).toBe("cli_explicit_start");
    expect(() => readFileSync(join(dataRoot, "daemon", "claudexord.log"), "utf8")).toThrow();
    const error = launch.callerError("startup_wait", 15_000);
    expect(error.code).toBe("daemon_start_failed");
    expect(error.requiredActions?.join(" ")).toContain("daemon logs");
    expect(error.requiredActions?.join(" ")).toMatch(/fixed runtime|eligible/i);
    expect(JSON.stringify(error.context)).toContain("preclaim_exit");
    expect(error.message).toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module/);
  });

  it("redacts a secret crossing the 2k projection boundary before bounding stderr", async () => {
    const dataRoot = root();
    const entry = join(dataRoot, "secret-stderr.cjs");
    const token = `sk-${"a".repeat(40)}`;
    const raw = `${"p".repeat(1_984)} ${token} TAIL`;
    writeFileSync(entry, `process.stderr.write(${JSON.stringify(raw)}); process.exitCode = 9;\n`);

    const launch = launchDetachedDaemon({
      entryPath: entry,
      launchSource: CLI_DAEMON_LAUNCH_SOURCES.ensureDaemon,
      env: { ...process.env, CLAUDEXOR_CONFIG_DIR: dataRoot },
    });
    const failure = await launch.waitForFailure();
    expect(failure).toMatchObject({
      kind: "preclaim_exit",
      stderr: { kind: "retained", message: expect.stringContaining("[redacted]") },
    });
    const projected = JSON.stringify(failure);
    expect(projected).not.toContain(token);
    expect(projected).not.toContain(token.slice(0, 15));
    const error = launch.callerError("socket_wait", 30_000);
    expect(error.message).not.toContain(token);
    expect(JSON.stringify(error.context)).not.toContain(token);
  });

  it("discards every raw stderr byte on overflow and exposes only the typed marker", async () => {
    const dataRoot = root();
    const entry = join(dataRoot, "oversize-stderr.cjs");
    const rawBytes = 64 * 1_024 + 1;
    writeFileSync(
      entry,
      `process.stderr.write("RAW-BEGIN|" + "x".repeat(${rawBytes}) + "|RAW-END"); process.exitCode = 11;\n`,
    );

    const launch = launchDetachedDaemon({
      entryPath: entry,
      launchSource: CLI_DAEMON_LAUNCH_SOURCES.ensureDaemon,
      env: { ...process.env, CLAUDEXOR_CONFIG_DIR: dataRoot },
    });
    const failure = await launch.waitForFailure();
    const stderr = { kind: "oversize_discarded", observedBytes: rawBytes + 18, limitBytes: 65536 };
    expect(failure).toEqual({ kind: "preclaim_exit", exitCode: 11, signal: null, stderr });
    const error = launch.callerError("socket_wait", 30_000);
    expect(error.context).toMatchObject({ failure: { kind: "preclaim_exit", stderr } });
    expect(error.message).toContain("oversize_discarded");
    const projected = JSON.stringify({ message: error.message, context: error.context });
    for (const text of ["RAW-BEGIN", "RAW-END", "x".repeat(12)])
      expect(projected).not.toContain(text);
  });

  it.each(["ready", "timeout"])(
    "closes real stderr and observes the child close after %s",
    async (stage) => {
      const dataRoot = root();
      const entry = join(dataRoot, "child-stderr.cjs");
      const started = join(dataRoot, "started.txt");
      const pipeClosed = join(dataRoot, "pipe-closed.txt");
      writeFileSync(
        entry,
        [
          'const fs = require("node:fs");',
          `process.stderr.on("error", (error) => { fs.writeFileSync(${JSON.stringify(pipeClosed)}, error.code || "error"); process.exit(0); });`,
          `fs.writeFileSync(${JSON.stringify(started)}, "started");`,
          'setInterval(() => process.stderr.write("waiting for readiness\\n"), 10);',
          "setTimeout(() => process.exit(2), 5000);",
        ].join("\n"),
      );
      const launch = launchDetachedDaemon({
        entryPath: entry,
        launchSource:
          stage === "ready"
            ? CLI_DAEMON_LAUNCH_SOURCES.explicitStart
            : CLI_DAEMON_LAUNCH_SOURCES.ensureDaemon,
        env: { ...process.env, CLAUDEXOR_CONFIG_DIR: dataRoot },
      });
      const child = vi.mocked(spawn).mock.results[0]!.value;
      const closed = once(child, "close");
      const observed = once(child.stderr!, "data");
      try {
        expect(child.pid).toBe(launch.pid);
        await waitForFile(started);
        await observed;
        if (stage === "ready") launch.closeCapture();
        else {
          const error = launch.callerError("socket_wait", 1);
          const failure = {
            kind: "startup_timeout",
            timeoutMs: 1,
            stderr: { kind: "retained", message: expect.stringContaining("waiting for readiness") },
          };
          expect(launch.failure()).toMatchObject(failure);
          expect(error.context).toMatchObject({ failure });
        }
        await waitForFileContent(pipeClosed, "EPIPE");
        expect(readFileSync(pipeClosed, "utf8")).toBe("EPIPE");
        expect(await closed).toEqual([0, null]);
        if (stage === "ready") expect(launch.failure()).toBeNull();
        else expect(launch.failure()?.kind).toBe("startup_timeout");
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await closed;
      }
    },
  );

  it("bounds and types a spawn refusal before any daemon authority exists", async () => {
    const dataRoot = root();
    const entry = join(dataRoot, "entry.cjs");
    writeFileSync(entry, "setInterval(() => {}, 1000);\n");
    const launch = launchDetachedDaemon({
      entryPath: entry,
      launchSource: CLI_DAEMON_LAUNCH_SOURCES.ensureDaemon,
      env: { ...process.env, CLAUDEXOR_CONFIG_DIR: dataRoot },
      nodePath: join(dataRoot, `missing-node-${"x".repeat(5000)}`),
    });
    const failure = await launch.waitForFailure();
    expect(failure?.kind).toBe("spawn_error");
    const error = launch.callerError("spawn", 30_000);
    expect(error.code).toBe("daemon_start_failed");
    expect(error.message.length).toBeLessThanOrEqual(2_000);
    expect(JSON.stringify(error.context).length).toBeLessThan(8_192);
  });

  it("refuses a missing entry as an actionable typed pre-spawn error", () => {
    const dataRoot = root();
    expect(() =>
      launchDetachedDaemon({
        entryPath: join(dataRoot, "missing-claudexord.js"),
        launchSource: CLI_DAEMON_LAUNCH_SOURCES.ensureDaemon,
        env: { ...process.env, CLAUDEXOR_CONFIG_DIR: dataRoot },
      }),
    ).toThrow(
      expect.objectContaining({
        code: "daemon_entry_missing",
        retryable: false,
        requiredActions: [
          expect.stringMatching(/reinstall.*rebuild/i),
          expect.stringContaining("eligible fixed runtime"),
        ],
      }),
    );
  });
});
