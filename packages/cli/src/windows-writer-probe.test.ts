import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@claudexor/core";
import * as daemon from "@claudexor/daemon";
import { CLAUDEXOR_VERSION } from "@claudexor/util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "./args.js";
import { CliError } from "./cli-error.js";
import * as launch from "./daemon-launch.js";
import { probeDaemon, rotateStoppedDaemonToken } from "./daemon-probe.js";
import * as discovery from "./daemon-run.js";
import { CONTROL_PROTOCOL_MAJOR } from "./live.js";
import { daemonCommand } from "./ops-commands.js";
import { captureText } from "./test-support/command-output.js";

const SYNTHETIC_WIN32_IDENTITY: core.KnownProcessIdentity = {
  status: "known",
  pid: process.pid,
  platform: "win32",
  source: "win32_process_times",
  startToken: "win32:133000000000000001",
  processGroupId: process.pid,
};

const identityReader: core.ProcessIdentityReader = {
  read: (pid) => ({ ...SYNTHETIC_WIN32_IDENTITY, pid, processGroupId: pid }),
  self: () => SYNTHETIC_WIN32_IDENTITY,
};

function stubWin32Platform(): () => void {
  if (process.platform === "win32") return () => {};
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
  return () => Object.defineProperty(process, "platform", descriptor);
}

describe("Windows writer-lock discovery and #929 probe gating", () => {
  let root = "";
  let restorePlatform: () => void = () => {};
  const activeGrants: daemon.RootAuthorityGrant[] = [];
  const busy = { code: "daemon_busy", retryable: true };
  const childExit = new CliError("operational", "child exited before claim", {
    code: "daemon_start_failed",
  });
  const unexpectedLaunch = vi.fn((): launch.DetachedDaemonLaunch => {
    throw new Error("unexpected detached daemon launch");
  });

  const missingSocket = () =>
    new daemon.DaemonTransportError("health", "unavailable", { code: "ENOENT" });

  function mockChild(pid = 4242, exited = () => false): launch.DetachedDaemonLaunch {
    return {
      pid,
      failure: () =>
        exited()
          ? { kind: "preclaim_exit", exitCode: 1, signal: null, stderr: { kind: "empty" } }
          : null,
      callerError: () => childExit,
      waitForFailure: vi.fn(),
      closeCapture() {},
    };
  }

  function stubControlNormal(port = 43123) {
    daemon.readToken() ?? daemon.ensureToken();
    writeFileSync(
      join(root, "daemon/control-api.json"),
      JSON.stringify({ host: "127.0.0.1", port }),
    );
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/healthz")) return Response.json({ ok: true });
      return Response.json({
        protocolMajor: CONTROL_PROTOCOL_MAJOR,
        compatible: true,
        operationsPath: "/v2/operations",
        engine: { version: CLAUDEXOR_VERSION, sha: "5".repeat(40), entry: "fixture" },
        servingMode: "normal",
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function acquireGrant() {
    const grant = daemon.acquireRootAuthority({
      socketPath: daemon.defaultSocketPath(),
      version: CLAUDEXOR_VERSION,
      identity: identityReader,
    });
    activeGrants.push(grant);
    return grant;
  }

  beforeEach(() => {
    restorePlatform = stubWin32Platform();
    root = mkdtempSync(join(realpathSync(tmpdir()), "win-probe-"));
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", root);
    vi.stubEnv("CLAUDEXOR_DAEMON_SOCK", undefined);
    vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", "standalone");
    daemon.ensureDaemonRuntimeRoot();
    daemon.ensureToken();
    unexpectedLaunch.mockClear();
    vi.spyOn(launch, "launchDetachedDaemon").mockImplementation(unexpectedLaunch);
    vi.spyOn(core, "executeWin32ProcessTimesAsync").mockResolvedValue({
      status: 3,
      stdout: "",
      stderr: "",
    });
  });

  afterEach(() => {
    for (const grant of activeGrants.splice(0)) {
      try {
        grant.release();
      } catch {
        /* already released */
      }
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    restorePlatform();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("attaches without launching when a live daemon answers with zeroed owner.json", async () => {
    const liveGrant = acquireGrant();
    writeFileSync(join(liveGrant.lease.path, "owner.json"), Buffer.alloc(149));
    stubControlNormal();
    vi.spyOn(daemon.DaemonClient.prototype, "health").mockResolvedValue({
      ok: true,
      pid: process.pid,
      servingMode: "normal",
      controlEndpoint: "http://127.0.0.1:43123",
    });

    const started = await captureText(() => daemonCommand(parseArgs(["daemon", "start"]), true));
    expect(started.code, started.text).toBe(0);
    expect(JSON.parse(started.text)).toMatchObject({
      ready: true,
      alreadyRunning: true,
      pid: null,
      servingMode: "normal",
    });
    expect(unexpectedLaunch).not.toHaveBeenCalled();
  });

  it.each(["zeroed", "missing"] as const)(
    "allows daemon start and ensureDaemon to recover %s tagged owner under a free existing lock while keeping passive reads and rotate-token fail-closed",
    async (damage) => {
      const first = acquireGrant();
      const slot = first.lease.path;
      const firstOwner = first.lease.owner;
      const ownerPath = join(slot, "owner.json");
      if (damage === "zeroed") writeFileSync(ownerPath, Buffer.alloc(149));
      else rmSync(ownerPath);
      first.release();

      const health = vi
        .spyOn(daemon.DaemonClient.prototype, "health")
        .mockRejectedValue(missingSocket());

      // Passive reads, rotate-token, passive readiness wait, status/stop, and external mode stay busy.
      await expect(discovery.connectDaemonIfRunning(Date.now() + 40)).rejects.toMatchObject(busy);
      await expect(discovery.waitForDaemonReady(40)).rejects.toMatchObject(busy);
      await expect(rotateStoppedDaemonToken()).rejects.toMatchObject(busy);

      const statusOut = await captureText(() =>
        daemonCommand(parseArgs(["daemon", "status"]), true),
      );
      expect(JSON.parse(statusOut.text)).toMatchObject({ ...busy, exitCode: 1 });

      vi.spyOn(daemon.DaemonClient.prototype, "shutdown").mockRejectedValue(missingSocket());
      const stopOut = await captureText(() => daemonCommand(parseArgs(["daemon", "stop"]), true));
      expect(JSON.parse(stopOut.text)).toMatchObject({ ...busy, exitCode: 1 });

      vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", "external");
      await expect(discovery.ensureDaemon(40)).rejects.toMatchObject(busy);
      vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", "standalone");
      expect(unexpectedLaunch).not.toHaveBeenCalled();

      // Active startup (`daemon start` for zeroed, `ensureDaemon` for missing) proceeds to launch
      // and re-verifies under acquireRootAuthority, quarantining the damaged tagged slot.
      let recovered: daemon.RootAuthorityGrant | undefined;
      vi.mocked(launch.launchDetachedDaemon).mockImplementation(() => {
        recovered = acquireGrant();
        stubControlNormal();
        health.mockResolvedValue({
          ok: true,
          pid: 4242,
          servingMode: "normal",
          controlEndpoint: "http://127.0.0.1:43123",
        });
        return mockChild(4242);
      });

      if (damage === "zeroed") {
        const started = await captureText(() =>
          daemonCommand(parseArgs(["daemon", "start"]), true),
        );
        expect(started.code, started.text).toBe(0);
        const body = JSON.parse(started.text) as Record<string, unknown>;
        expect(body).toMatchObject({
          ready: true,
          pid: 4242,
          servingMode: "normal",
        });
        expect(body.alreadyRunning).toBeUndefined();
      } else {
        rmSync(join(root, "daemon/token"));
        const conn = await discovery.ensureDaemon(2_000);
        expect(conn.engine.servingMode).toBe("normal");
      }

      expect(recovered).toBeDefined();
      const tombstone = daemon.writerLeaseTombstonePath(slot, firstOwner);
      expect(existsSync(tombstone)).toBe(true);
      if (damage === "zeroed") {
        expect(readFileSync(join(tombstone, "owner.json"))).toEqual(Buffer.alloc(149));
      }
    },
  );

  it.each([
    "held_lock",
    "missing_lock",
    "single_conflicting_pid",
    "single_conflicting_token",
    "ambiguous_tag",
    "untagged_slot",
    "corrupt_barrier",
    "junction_slot",
  ] as const)("blocks start probe and ensureDaemon on %s without launching", async (hazard) => {
    const first = acquireGrant();
    const slot = first.lease.path;
    const ownerPath = join(slot, "owner.json");
    const lockFile = join(root, "daemon/root-writer-lock.sqlite");

    if (hazard === "held_lock") {
      writeFileSync(ownerPath, Buffer.alloc(64));
    } else if (hazard === "missing_lock") {
      rmSync(ownerPath);
      first.release();
      rmSync(lockFile);
    } else if (hazard === "single_conflicting_pid") {
      writeFileSync(ownerPath, JSON.stringify({ pid: first.lease.owner.pid + 1 }));
      first.release();
    } else if (hazard === "single_conflicting_token") {
      writeFileSync(ownerPath, JSON.stringify({ token: "conflicting-token" }));
      first.release();
    } else if (hazard === "ambiguous_tag") {
      rmSync(ownerPath);
      const dup = `win32-lock-v1.${first.lease.owner.pid}.00000000-0000-4000-8000-000000000000`;
      writeFileSync(join(slot, dup), "");
      first.release();
    } else if (hazard === "untagged_slot") {
      first.release();
      mkdirSync(slot);
      writeFileSync(ownerPath, Buffer.alloc(64));
    } else if (hazard === "corrupt_barrier") {
      rmSync(ownerPath);
      first.release();
      writeFileSync(join(first.anchorPath, daemon.ROOT_AUTHORITY_MARKER_FILE), "{corrupt\n");
    } else {
      first.release();
      const target = join(root, "junction-target");
      mkdirSync(target);
      symlinkSync(target, slot, "junction");
    }

    vi.spyOn(daemon.DaemonClient.prototype, "health").mockRejectedValue(missingSocket());

    await expect(probeDaemon(Date.now() + 40, { purpose: "start" })).rejects.toMatchObject(busy);
    await expect(discovery.ensureDaemon(40)).rejects.toMatchObject(busy);
    expect(unexpectedLaunch).not.toHaveBeenCalled();
  });

  it("re-verifies under the lock on launch and skips sync PowerShell in recovery probe", async () => {
    const syncWin32 = vi.spyOn(core, "executeWin32ProcessTimes");
    const syncDefault = vi.spyOn(core.defaultProcessIdentityService, "read");

    const first = acquireGrant();
    const slot = first.lease.path;
    const intactOwner = first.lease.owner;
    const ownerPath = join(slot, "owner.json");
    rmSync(ownerPath);
    first.release();

    // Even if an intact owner record races into the slot, recoverableWindowsWriterLease
    // uses raw inspection only and never spawns synchronous PowerShell.
    writeFileSync(ownerPath, `${JSON.stringify(intactOwner)}\n`);
    expect(daemon.recoverableWindowsWriterLease(daemon.defaultSocketPath())).toBe(false);
    expect(syncWin32).not.toHaveBeenCalled();
    expect(syncDefault).not.toHaveBeenCalled();
    rmSync(ownerPath);

    vi.spyOn(daemon.DaemonClient.prototype, "health").mockRejectedValue(missingSocket());
    vi.mocked(launch.launchDetachedDaemon).mockImplementation(() => {
      writeFileSync(ownerPath, JSON.stringify({ token: "late-conflict" }));
      let exited = false;
      try {
        acquireGrant();
      } catch {
        exited = true;
      }
      expect(exited).toBe(true);
      return mockChild(4242, () => exited);
    });

    await expect(discovery.ensureDaemon(1_000)).rejects.toBe(childExit);
    expect(readFileSync(ownerPath, "utf8")).toBe(JSON.stringify({ token: "late-conflict" }));
  });
});
