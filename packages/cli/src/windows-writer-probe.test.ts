import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import { assertAbsent, probeDaemon, rotateStoppedDaemonToken } from "./daemon-probe.js";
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

  function stubControlNormal(port = 43123, servingMode = "normal") {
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
        servingMode,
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
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "win-probe-")));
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
    vi.useRealTimers();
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
    "shared_locked_sqlite",
    "missing_lock",
    "live_identity_match",
    "single_conflicting_pid",
    "single_conflicting_token",
    "ambiguous_tag",
    "mixed_case_ambiguous_tag",
    "wrong_case_tag",
    "untagged_slot",
    "untagged_identity_unavailable",
    "untagged_legacy_process_present",
    "junction_owner",
    "directory_owner",
    "corrupt_barrier",
    "junction_slot",
  ] as const)("blocks start probe and ensureDaemon on %s without launching", async (hazard) => {
    const first = acquireGrant();
    const slot = first.lease.path;
    const firstOwner = first.lease.owner;
    const ownerPath = join(slot, "owner.json");
    const lockFile = join(root, "daemon/root-writer-lock.sqlite");
    const tagName = readdirSync(slot).find((name) => name.startsWith("win32-lock-v1."))!;
    let sharedReader: { close(): void } | undefined;

    try {
      if (hazard === "held_lock") {
        writeFileSync(ownerPath, Buffer.alloc(64));
      } else if (hazard === "shared_locked_sqlite") {
        rmSync(ownerPath);
        first.release();
        const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
        const db = new DatabaseSync(lockFile, { readOnly: true });
        db.exec("BEGIN; SELECT count(*) FROM sqlite_master");
        sharedReader = db;
      } else if (hazard === "missing_lock") {
        rmSync(ownerPath);
        first.release();
        rmSync(lockFile);
      } else if (hazard === "live_identity_match") {
        first.release();
        mkdirSync(slot);
        writeFileSync(ownerPath, `${JSON.stringify(firstOwner)}\n`);
        writeFileSync(join(slot, tagName), "");
        vi.mocked(core.executeWin32ProcessTimesAsync).mockResolvedValue({
          status: 0,
          stdout: `claudexor-process-identity-win32-v1\t${firstOwner.pid}\t133000000000000001\r\n`,
          stderr: "",
        });
      } else if (hazard === "single_conflicting_pid") {
        writeFileSync(ownerPath, JSON.stringify({ pid: firstOwner.pid + 1 }));
        first.release();
      } else if (hazard === "single_conflicting_token") {
        writeFileSync(ownerPath, JSON.stringify({ token: "conflicting-token" }));
        first.release();
      } else if (hazard === "ambiguous_tag" || hazard === "mixed_case_ambiguous_tag") {
        rmSync(ownerPath);
        const prefix = hazard === "mixed_case_ambiguous_tag" ? "WIN32-LOCK-V1" : "win32-lock-v1";
        const dup = `${prefix}.${firstOwner.pid}.00000000-0000-4000-8000-000000000000`;
        writeFileSync(join(slot, dup), "");
        first.release();
      } else if (hazard === "wrong_case_tag") {
        rmSync(ownerPath);
        rmSync(join(slot, tagName));
        writeFileSync(join(slot, `WIN32-LOCK-V1.${firstOwner.pid}.${firstOwner.token}`), "");
        first.release();
      } else if (hazard === "untagged_slot") {
        first.release();
        mkdirSync(slot);
        writeFileSync(ownerPath, Buffer.alloc(64));
      } else if (hazard === "untagged_identity_unavailable") {
        first.release();
        mkdirSync(slot);
        writeFileSync(ownerPath, `${JSON.stringify(firstOwner)}\n`);
        vi.mocked(core.executeWin32ProcessTimesAsync).mockResolvedValue({
          status: 4,
          stdout: "",
          stderr: "access denied",
        });
      } else if (hazard === "untagged_legacy_process_present") {
        first.release();
        mkdirSync(slot);
        writeFileSync(
          ownerPath,
          `${JSON.stringify({ pid: process.pid, token: firstOwner.token })}\n`,
        );
        vi.mocked(core.executeWin32ProcessTimesAsync).mockResolvedValue({
          status: 4,
          stdout: "",
          stderr: "",
        });
      } else if (hazard === "junction_owner") {
        rmSync(ownerPath);
        const target = join(root, "owner-junction-target");
        mkdirSync(target);
        symlinkSync(target, ownerPath, "junction");
        first.release();
      } else if (hazard === "directory_owner") {
        rmSync(ownerPath);
        mkdirSync(ownerPath);
        first.release();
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
    } finally {
      sharedReader?.close();
    }
  });

  it.each(["identity_unavailable", "presence_unknown", "tagged_legacy_process_present"] as const)(
    "allows daemon start and ensureDaemon to recover matching tagged %s under a free existing lock while keeping passive paths fail-closed",
    async (mode) => {
      const first = acquireGrant();
      const slot = first.lease.path;
      const firstOwner = first.lease.owner;
      const ownerPath = join(slot, "owner.json");
      const tagName = readdirSync(slot).find((name) => name.startsWith("win32-lock-v1."))!;
      first.release();

      mkdirSync(slot);
      const seededOwner =
        mode === "tagged_legacy_process_present"
          ? { pid: firstOwner.pid, token: firstOwner.token }
          : firstOwner;
      writeFileSync(ownerPath, `${JSON.stringify(seededOwner)}\n`);
      writeFileSync(join(slot, tagName), "");

      vi.mocked(core.executeWin32ProcessTimesAsync).mockResolvedValue({
        status: 4,
        stdout: "",
        stderr: "unavailable",
      });
      if (mode === "presence_unknown") {
        vi.spyOn(process, "kill").mockImplementation(() => {
          throw Object.assign(new Error("einval"), { code: "EINVAL" });
        });
      }

      const health = vi
        .spyOn(daemon.DaemonClient.prototype, "health")
        .mockRejectedValue(missingSocket());

      // Passive discovery, readiness wait, rotate-token, status, stop, and external mode stay busy
      // without ever attempting an exclusive lock check in passive onLease.
      const recSpy = vi.spyOn(daemon, "recoverableWindowsWriterLease");
      await expect(discovery.connectDaemonIfRunning(Date.now() + 40)).rejects.toMatchObject(busy);
      await expect(discovery.waitForDaemonReady(40)).rejects.toMatchObject(busy);
      await expect(rotateStoppedDaemonToken()).rejects.toMatchObject(busy);
      expect(recSpy).not.toHaveBeenCalled();
      recSpy.mockRestore();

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

      // If a launched child exits before claiming over a recoverable tagged legacy_process_present
      // slot, startup reports the launch failure rather than attributing another live writer.
      if (mode === "tagged_legacy_process_present") {
        vi.mocked(launch.launchDetachedDaemon).mockImplementationOnce(() =>
          mockChild(4242, () => true),
        );
        await expect(discovery.ensureDaemon(400)).rejects.toBe(childExit);
      }

      const unknownWin32 = (pid: number) => ({
        status: "unknown" as const,
        pid,
        platform: "win32",
        reason: "permission_denied" as const,
      });
      const unknownTakeoverIdentity: core.ProcessIdentityReader = {
        self: () => SYNTHETIC_WIN32_IDENTITY,
        read: unknownWin32,
      };
      let recovered: daemon.RootAuthorityGrant | undefined;
      vi.mocked(launch.launchDetachedDaemon).mockImplementation(() => {
        recovered = daemon.acquireRootAuthority({
          socketPath: daemon.defaultSocketPath(),
          version: CLAUDEXOR_VERSION,
          identity: unknownTakeoverIdentity,
          ...(mode === "presence_unknown"
            ? {
                deps: {
                  probeProcess: () => {
                    throw Object.assign(new Error("einval"), { code: "EINVAL" });
                  },
                },
              }
            : {}),
        });
        activeGrants.push(recovered);
        stubControlNormal();
        health.mockResolvedValue({
          ok: true,
          pid: 4242,
          servingMode: "normal",
          controlEndpoint: "http://127.0.0.1:43123",
        });
        return mockChild(4242);
      });

      if (mode === "identity_unavailable") {
        const started = await captureText(() =>
          daemonCommand(parseArgs(["daemon", "start"]), true),
        );
        expect(started.code, started.text).toBe(0);
        expect(JSON.parse(started.text)).toMatchObject({
          ready: true,
          pid: 4242,
          servingMode: "normal",
        });
      } else {
        const conn = await discovery.ensureDaemon(2_000);
        expect(conn.engine.servingMode).toBe("normal");
      }

      expect(recovered).toBeDefined();
      expect(existsSync(daemon.writerLeaseTombstonePath(slot, firstOwner))).toBe(true);
    },
  );

  it.each(["start", "ensure", "cancel"] as const)(
    "uses a positive 21s tagged birth check within the startup deadline (%s)",
    async (action) => {
      vi.useFakeTimers();
      const grant = acquireGrant();
      const slot = grant.lease.path;
      const ownerPath = join(slot, "owner.json");
      const owner = readFileSync(ownerPath);
      const tag = readdirSync(slot).find((name) => name.startsWith("win32-lock-v1."))!;
      grant.release();
      mkdirSync(slot);
      writeFileSync(ownerPath, owner);
      writeFileSync(join(slot, tag), "");
      const health = vi
        .spyOn(daemon.DaemonClient.prototype, "health")
        .mockRejectedValue(missingSocket());
      vi.mocked(core.executeWin32ProcessTimesAsync).mockImplementationOnce(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ status: 4, stdout: "", stderr: "" }), 21_000),
          ),
      );
      vi.mocked(launch.launchDetachedDaemon).mockImplementationOnce(() => {
        stubControlNormal();
        health.mockResolvedValue({
          ok: true,
          pid: 4242,
          servingMode: "normal",
          controlEndpoint: "http://127.0.0.1:43123",
        });
        return mockChild();
      });

      const stop = new AbortController();
      const pending =
        action === "start"
          ? captureText(() => daemonCommand(parseArgs(["daemon", "start"]), true))
          : discovery.ensureDaemon(90_000, stop.signal).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(20_500);
      expect(launch.launchDetachedDaemon).not.toHaveBeenCalled();
      if (action === "cancel") stop.abort(childExit);
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await pending;
      if (action === "cancel") {
        expect(result).toBe(childExit);
        expect(launch.launchDetachedDaemon).not.toHaveBeenCalled();
      } else {
        expect(result).toMatchObject(action === "start" ? { code: 0 } : { pid: 4242 });
        expect(launch.launchDetachedDaemon).toHaveBeenCalledTimes(1);
      }
    },
  );

  it("validates raw owner pre-PowerShell, aborts races, and rechecks generation", async () => {
    const protoRead = vi.spyOn(core.ProcessIdentityService.prototype, "read");
    const first = acquireGrant();
    const slot = first.lease.path;
    const firstOwner = first.lease.owner;
    const ownerPath = join(slot, "owner.json");
    const tagName = readdirSync(slot).find((name) => name.startsWith("win32-lock-v1."))!;
    first.release();

    const asyncSpy = vi.mocked(core.executeWin32ProcessTimesAsync);
    asyncSpy.mockClear();
    protoRead.mockClear();
    vi.spyOn(daemon.DaemonClient.prototype, "health").mockRejectedValue(missingSocket());

    // 1. `{ pid, token, identity: null }` is malformed under strict raw inspection:
    // async PowerShell is never spawned, passive connect stays busy, and active start recovers.
    mkdirSync(slot);
    writeFileSync(
      ownerPath,
      JSON.stringify({ pid: firstOwner.pid, token: firstOwner.token, identity: null }),
    );
    writeFileSync(join(slot, tagName), "");

    await expect(assertAbsent(new AbortController().signal)).rejects.toMatchObject(busy);
    await expect(assertAbsent(new AbortController().signal, "start")).resolves.toBe(
      "tagged_recovery",
    );
    expect(asyncSpy).not.toHaveBeenCalled();

    // 2. Conflicting key with `identity: null` never spawns async PowerShell and blocks startup.
    writeFileSync(
      ownerPath,
      JSON.stringify({ pid: firstOwner.pid + 1, token: firstOwner.token, identity: null }),
    );
    await expect(assertAbsent(new AbortController().signal, "start")).rejects.toMatchObject(busy);
    expect(asyncSpy).not.toHaveBeenCalled();

    // 3. Single-pass discovery races fail closed with zero synchronous identity reads.
    for (const race of [
      "identity_changed",
      "tag_removed",
      "owner_deleted",
      "vanished_then_replaced",
    ] as const) {
      rmSync(slot, { recursive: true, force: true });
      mkdirSync(slot);
      writeFileSync(ownerPath, `${JSON.stringify(firstOwner)}\n`);
      writeFileSync(join(slot, tagName), "");
      if (race === "vanished_then_replaced") {
        const origRaw = daemon.inspectRawDaemonWriterLease;
        let calls = 0;
        const rawSpy = vi.spyOn(daemon, "inspectRawDaemonWriterLease").mockImplementation((p) => {
          calls += 1;
          if (calls === 2) return { status: "absent", path: slot };
          return origRaw(p);
        });
        await expect(assertAbsent(new AbortController().signal, "start")).rejects.toMatchObject(
          busy,
        );
        rawSpy.mockRestore();
      } else {
        asyncSpy.mockImplementationOnce(async () => {
          if (race === "identity_changed") {
            writeFileSync(
              ownerPath,
              `${JSON.stringify({
                ...firstOwner,
                identity: { ...SYNTHETIC_WIN32_IDENTITY, startToken: "win32:133000000000000999" },
              })}\n`,
            );
          } else if (race === "tag_removed") {
            rmSync(join(slot, tagName));
          } else {
            rmSync(ownerPath);
          }
          return { status: 4, stdout: "", stderr: "" };
        });
        await expect(assertAbsent(new AbortController().signal, "start")).rejects.toMatchObject(
          busy,
        );
      }
    }

    // 4. An intact owner racing into an initially absent slot also fails closed without sync reads.
    rmSync(slot, { recursive: true, force: true });
    vi.spyOn(daemon, "inspectRawDaemonWriterLease").mockImplementationOnce(() => {
      mkdirSync(slot);
      writeFileSync(ownerPath, `${JSON.stringify(firstOwner)}\n`);
      writeFileSync(join(slot, tagName), "");
      return { status: "absent", path: slot };
    });
    await expect(assertAbsent(new AbortController().signal, "start")).rejects.toMatchObject(busy);
    expect(protoRead).not.toHaveBeenCalled();
  });

  it("waits on a held Windows lock after preclaim_exit and handshakes winner", async () => {
    const health = vi
      .spyOn(daemon.DaemonClient.prototype, "health")
      .mockRejectedValue(missingSocket());

    // Losing autostart exits preclaim while the winner holds root-writer-lock.sqlite
    // in its birth-read window (before publishing active.writer/owner.json).
    let winner: daemon.RootAuthorityGrant | undefined;
    let postLaunchPolls = 0;
    vi.mocked(launch.launchDetachedDaemon).mockImplementationOnce(() => {
      winner = acquireGrant();
      writeFileSync(
        join(winner.lease.path, "owner.json"),
        `${JSON.stringify({
          ...winner.lease.owner,
          pid: 7777,
          identity: { ...SYNTHETIC_WIN32_IDENTITY, pid: 7777, processGroupId: 7777 },
        })}\n`,
      );
      rmSync(
        join(
          winner.lease.path,
          readdirSync(winner.lease.path).find((n) => n.startsWith("win32-lock-v1."))!,
        ),
      );
      writeFileSync(join(winner.lease.path, `win32-lock-v1.7777.${winner.lease.owner.token}`), "");
      // Hold the root lock without active.writer published yet during Poll 1.
      const savedOwner = readFileSync(join(winner.lease.path, "owner.json"));
      const savedTag = `win32-lock-v1.7777.${winner.lease.owner.token}`;
      const livePath = winner.lease.path;
      rmSync(livePath, { recursive: true, force: true });
      health.mockImplementation(async () => {
        postLaunchPolls += 1;
        if (postLaunchPolls === 1) {
          setTimeout(() => {
            mkdirSync(livePath);
            writeFileSync(join(livePath, "owner.json"), savedOwner);
            writeFileSync(join(livePath, savedTag), "");
            stubControlNormal();
          }, 10);
          throw missingSocket();
        }
        return {
          ok: true,
          pid: 7777,
          servingMode: "normal",
          controlEndpoint: "http://127.0.0.1:43123",
        };
      });
      return mockChild(4242, () => true);
    });

    vi.mocked(core.executeWin32ProcessTimesAsync).mockResolvedValue({
      status: 0,
      stdout: "claudexor-process-identity-win32-v1\t7777\t133000000000000001\r\n",
      stderr: "",
    });
    const conn = await discovery.ensureDaemon(2_000);
    expect(conn.engine.servingMode).toBe("normal");
    expect(conn.pid).toBe(7777);
    expect(postLaunchPolls).toBeGreaterThanOrEqual(2);
    winner?.release();
    rmSync(join(root, "daemon/control-api.json"), { force: true });
    rmSync(daemon.writerLeasePath(daemon.defaultSocketPath()), { recursive: true, force: true });

    // Negative control: an unheld or corrupt lock file never suppresses preclaim_exit.
    health.mockRejectedValue(missingSocket());
    vi.mocked(launch.launchDetachedDaemon).mockImplementationOnce(() =>
      mockChild(4242, () => true),
    );
    await expect(discovery.ensureDaemon(400)).rejects.toBe(childExit);
    writeFileSync(join(root, "daemon/root-writer-lock.sqlite"), "corrupt");
    await expect(
      probeDaemon(Date.now() + 400, {
        purpose: "ensure",
        launch: mockChild(4242, () => true),
        timeoutMs: 400,
      }),
    ).rejects.toBe(childExit);
  });

  it.each([true, false])(
    "keeps the refused recovery handshake only if the damaged writer lock is still held (%s)",
    async (released) => {
      vi.useFakeTimers();
      const winner = acquireGrant();
      const ownerPath = join(winner.lease.path, "owner.json");
      stubControlNormal(43123, "recovery_only");
      let refused = false;
      vi.spyOn(daemon.DaemonClient.prototype, "health")
        .mockResolvedValueOnce({
          ok: true,
          pid: winner.lease.owner.pid,
          servingMode: "recovery_only",
          controlEndpoint: "http://127.0.0.1:43123",
        })
        .mockImplementation(async () => {
          if (!refused) {
            refused = true;
            writeFileSync(ownerPath, Buffer.alloc(64));
            if (released) winner.release();
          }
          throw missingSocket();
        });
      const pending = discovery
        .waitForDaemonReady(
          1_000,
          mockChild(process.pid + 1, () => refused),
        )
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toMatchObject(
        released
          ? { code: "daemon_start_failed", context: { lastKnownServingMode: "recovery_only" } }
          : { engine: { servingMode: "recovery_only" } },
      );
      expect(unexpectedLaunch).not.toHaveBeenCalled();
      expect(readFileSync(ownerPath)).toEqual(Buffer.alloc(64));
      expect(
        existsSync(daemon.writerLeaseTombstonePath(winner.lease.path, winner.lease.owner)),
      ).toBe(false);
    },
  );

  it("re-verifies under the lock on launch and skips sync identity reads", async () => {
    const protoRead = vi.spyOn(core.ProcessIdentityService.prototype, "read");
    const obsSpy = vi.spyOn(core.defaultProcessObservationReader, "observe");

    const first = acquireGrant();
    const slot = first.lease.path;
    const intactOwner = first.lease.owner;
    const ownerPath = join(slot, "owner.json");
    rmSync(ownerPath);
    first.release();

    // Even if an intact owner record races into the slot without observedLease,
    // recoverableWindowsWriterLease uses raw inspection only and never runs sync identity reads.
    writeFileSync(ownerPath, `${JSON.stringify(intactOwner)}\n`);
    expect(daemon.recoverableWindowsWriterLease(daemon.defaultSocketPath())).toBe(false);
    expect(protoRead).not.toHaveBeenCalled();
    expect(obsSpy).not.toHaveBeenCalled();
    rmSync(ownerPath);
    expect(daemon.recoverableWindowsWriterLease(daemon.defaultSocketPath())).toBe(true);
    expect(protoRead).not.toHaveBeenCalled();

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
    expect(protoRead).not.toHaveBeenCalled();
    expect(obsSpy).not.toHaveBeenCalled();

    // Positive control: synchronous inspectDaemonWriterLease with a real win32
    // ProcessIdentityService routes through ProcessIdentityService.prototype.read.
    writeFileSync(ownerPath, `${JSON.stringify(intactOwner)}\n`);
    const winService = new core.ProcessIdentityService({
      platform: "win32",
      runWin32Reader: () => ({
        status: 0,
        stdout: `claudexor-process-identity-win32-v1\t${intactOwner.pid}\t133000000000000001\n`,
        stderr: "",
      }),
    });
    expect(
      daemon.inspectDaemonWriterLease(daemon.defaultSocketPath(), { identity: winService }),
    ).toMatchObject({
      status: "owned",
      capability: { status: "capable", reason: "identity_match" },
    });
    expect(protoRead).toHaveBeenCalledWith(intactOwner.pid);
  });

  it.runIf(process.platform === "win32")(
    "blocks start probe and ensureDaemon across case-aliased socket and config paths while the lock is held",
    async () => {
      const heldGrant = acquireGrant();
      writeFileSync(join(heldGrant.lease.path, "owner.json"), Buffer.alloc(64));
      vi.spyOn(daemon.DaemonClient.prototype, "health").mockRejectedValue(missingSocket());

      vi.stubEnv("CLAUDEXOR_DAEMON_SOCK", String.raw`\\.\pipe\ClaudexorCaseAliasProbe`);
      await expect(probeDaemon(Date.now() + 40, { purpose: "start" })).rejects.toMatchObject(busy);
      vi.stubEnv("CLAUDEXOR_DAEMON_SOCK", String.raw`\\.\pipe\claudexorcasealiasprobe`);
      await expect(discovery.ensureDaemon(40)).rejects.toMatchObject(busy);

      vi.stubEnv("CLAUDEXOR_DAEMON_SOCK", undefined);
      vi.stubEnv("CLAUDEXOR_CONFIG_DIR", root.toUpperCase());
      await expect(probeDaemon(Date.now() + 40, { purpose: "start" })).rejects.toMatchObject(busy);
      await expect(discovery.ensureDaemon(40)).rejects.toMatchObject(busy);
      expect(unexpectedLaunch).not.toHaveBeenCalled();
    },
  );
});
