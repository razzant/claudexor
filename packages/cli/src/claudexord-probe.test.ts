import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  type DaemonWriterLeaseStatus,
  type AwaitDaemonTerminationOptions,
} from "@claudexor/daemon";
import { CLAUDEXOR_VERSION, daemonHeapLaunch } from "@claudexor/util";
import { runProbeIfRequested } from "./claudexord-entry.js";
import {
  admitAndAwaitRuntimeReplacementStop,
  runStopIfRequested,
} from "./runtime-replacement-stop.js";

const EXPECTED_VERSION = "3.4.0";
const EXPECTED_BUILD_SHA = "b".repeat(40);
const STOP_ARGS = ["--stop", EXPECTED_VERSION, EXPECTED_BUILD_SHA];
const LEASE_OWNER = { pid: 4242, token: "lease-owner" };
const KNOWN_OBSERVATION = {
  identity: {
    status: "known",
    pid: LEASE_OWNER.pid,
    platform: "linux",
    source: "procfs_stat",
    startToken: "linux:4242",
    processGroupId: LEASE_OWNER.pid,
  },
  linuxState: "S",
} as const;
const CAPABLE_LEASE = {
  status: "owned",
  path: "/tmp/test-daemon.sock.writer",
  owner: LEASE_OWNER,
  capability: {
    status: "capable",
    reason: "legacy_process_present",
    observation: KNOWN_OBSERVATION,
  },
} satisfies DaemonWriterLeaseStatus;
const STALE_LEASE = {
  status: "owned",
  path: "/tmp/test-daemon.sock.writer",
  owner: LEASE_OWNER,
  capability: {
    status: "proven_stale",
    reason: "linux_zombie",
    observation: { ...KNOWN_OBSERVATION, linuxState: "Z" },
  },
} satisfies DaemonWriterLeaseStatus;
const ABSENT_LEASE = {
  status: "absent",
  path: "/tmp/test-daemon.sock.writer",
} satisfies DaemonWriterLeaseStatus;
const UNKNOWN_LEASE = {
  status: "unknown",
  path: "/tmp/test-daemon.sock.writer",
  reason: "owner_malformed",
} satisfies DaemonWriterLeaseStatus;
const UNKNOWN_ACTIVITY_LEASE = {
  status: "owned",
  path: "/tmp/test-daemon.sock.writer",
  owner: LEASE_OWNER,
  capability: {
    status: "unknown",
    reason: "identity_unavailable",
    observation: {
      identity: {
        status: "unknown",
        pid: LEASE_OWNER.pid,
        platform: "linux",
        reason: "permission_denied",
      },
      linuxState: null,
    },
  },
} satisfies DaemonWriterLeaseStatus;

describe("claudexord --probe (D-2 install probe)", () => {
  it("handles --probe and ignores a normal argv", () => {
    expect(runProbeIfRequested(["--probe"])).toBe(true);
    expect(runProbeIfRequested([])).toBe(false);
    expect(runProbeIfRequested(["--other"])).toBe(false);
    expect(runProbeIfRequested(["--probe", "setup"])).toBe(false);
    expect(runProbeIfRequested(["setup", "--probe"])).toBe(false);
  });

  it("prints one additive setup_attach role on the built entry and starts nothing durable", () => {
    const dist = resolve(import.meta.dirname, "../dist/claudexord.js");
    expect(existsSync(dist), "run pnpm build first").toBe(true);
    const config = resolve(process.env.CLAUDEXOR_CONFIG_DIR!, "probe-must-not-start");
    expect(existsSync(config)).toBe(false);
    const sha = "abcdef0123456789abcdef0123456789abcdef01";
    const out = execFileSync("node", [dist, "--probe"], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, CLAUDEXOR_BUILD_SHA: sha, CLAUDEXOR_CONFIG_DIR: config },
    });
    expect(existsSync(config)).toBe(false);
    const lines = out.split("\n");
    expect(lines).toEqual([expect.any(String), ""]);
    const parsed = JSON.parse(lines[0]!) as {
      version: string;
      buildSha: string;
      roles?: string[];
      launch?: ReturnType<typeof daemonHeapLaunch>;
    };
    expect(parsed.version).toBe(CLAUDEXOR_VERSION);
    expect(parsed.buildSha).toBe(sha);
    expect(parsed.roles).toEqual(["setup_attach"]);
    expect(parsed.launch).toEqual(daemonHeapLaunch());
  });
});

describe("claudexord --stop (runtime replacement admission)", () => {
  it("projects a typed busy refusal without waiting for termination", async () => {
    const previousExitCode = process.exitCode;
    const output: string[] = [];
    let terminationChecks = 0;
    try {
      process.exitCode = undefined;
      const handled = await runStopIfRequested(STOP_ARGS, {
        socketPath: () => "/tmp/test-daemon.sock",
        readToken: () => "test-token",
        socketAlive: async () => true,
        inspectLease: () => CAPABLE_LEASE,
        client: () => ({
          shutdownForRuntimeReplacement: async () => {
            throw Object.assign(new Error("work became active"), {
              code: "runtime_replacement_busy",
              status: 409,
              retryable: true,
            });
          },
        }),
        awaitTermination: async () => {
          terminationChecks += 1;
          return { outcome: "still_alive", detail: "must not be consulted" };
        },
        write: (line) => output.push(line),
      });

      expect(handled).toBe(true);
      expect(terminationChecks).toBe(0);
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(output.join(""))).toEqual({
        stopped: false,
        code: "runtime_replacement_busy",
        retryable: true,
        detail: "work became active",
      });
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("uses termination proof when an accepted response is lost", async () => {
    const previousExitCode = process.exitCode;
    const output: string[] = [];
    let allowSigkill: boolean | undefined;
    try {
      process.exitCode = undefined;
      await runStopIfRequested(STOP_ARGS, {
        socketPath: () => "/tmp/test-daemon.sock",
        readToken: () => "test-token",
        socketAlive: async () => true,
        inspectLease: () => CAPABLE_LEASE,
        client: () => ({
          shutdownForRuntimeReplacement: async () => {
            throw new Error("daemon connection closed");
          },
        }),
        awaitTermination: async (_path, options) => {
          allowSigkill = options.allowSigkill;
          expect(options.expectedOwner).toBe(LEASE_OWNER);
          expect(options.requireNoSuccessor).toBe(true);
          return { outcome: "exited", detail: "lease released" };
        },
        write: (line) => output.push(line),
      });

      expect(process.exitCode).toBeUndefined();
      expect(allowSigkill).toBe(false);
      expect(JSON.parse(output.join(""))).toEqual({
        stopped: true,
        outcome: "exited",
        detail: "lease released",
      });
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it.each([
    ["unknown method: claudexor.shutdownForRuntimeReplacement", "old daemon still owns its lease"],
    ["admission response lost", "pinned daemon exited but successor owns the lease"],
  ])("refuses ambiguous admission without signalling: %s", async (message, detail) => {
    const previousExitCode = process.exitCode;
    const output: string[] = [];
    const wait = vi.fn(async (_path: string, _options: AwaitDaemonTerminationOptions) => ({
      outcome: "still_alive" as const,
      detail,
    }));
    try {
      process.exitCode = undefined;
      await runStopIfRequested(STOP_ARGS, {
        socketPath: () => "/tmp/test-daemon.sock",
        readToken: () => "test-token",
        socketAlive: async () => true,
        inspectLease: () => CAPABLE_LEASE,
        client: () => ({
          shutdownForRuntimeReplacement: async () => {
            throw new Error(message);
          },
        }),
        awaitTermination: wait,
        write: (line) => output.push(line),
      });

      expect(wait.mock.calls[0]?.[1].expectedOwner).toBe(LEASE_OWNER);
      expect(wait).toHaveBeenCalledExactlyOnceWith("/tmp/test-daemon.sock", {
        expectedOwner: LEASE_OWNER,
        requireNoSuccessor: true,
        allowSigkill: false,
      });
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(output.join(""))).toMatchObject({
        stopped: false,
        code: "runtime_activity_unknown",
        retryable: true,
      });
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("grants signal authority only after an exact fenced admission receipt", async () => {
    const previousExitCode = process.exitCode;
    const output: string[] = [];
    let allowSigkill: boolean | undefined;
    try {
      process.exitCode = undefined;
      await runStopIfRequested(STOP_ARGS, {
        socketPath: () => "/tmp/test-daemon.sock",
        readToken: () => "test-token",
        socketAlive: async () => true,
        inspectLease: () => CAPABLE_LEASE,
        client: () => ({
          shutdownForRuntimeReplacement: async (expected) => {
            expect(expected).toEqual({
              version: EXPECTED_VERSION,
              buildSha: EXPECTED_BUILD_SHA,
              leaseOwner: { pid: LEASE_OWNER.pid, token: LEASE_OWNER.token },
            });
            return { ok: true, fenced: true, targetBound: true };
          },
        }),
        awaitTermination: async (_path, options) => {
          allowSigkill = options.allowSigkill;
          return { outcome: "killed", detail: "identity-verified SIGKILL" };
        },
        write: (line) => output.push(line),
      });

      expect(allowSigkill).toBe(true);
      expect(process.exitCode).toBeUndefined();
      expect(JSON.parse(output.join(""))).toMatchObject({ stopped: true, outcome: "killed" });
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it.each([
    { ok: true, fenced: true },
    { ok: true, targetBound: true },
    { fenced: true, targetBound: true },
  ])("allows an incomplete receipt only to prove natural exit: %j", async (receipt) => {
    let allowSigkill: boolean | undefined;
    await expect(
      admitAndAwaitRuntimeReplacementStop(
        async () => receipt,
        async (options) => {
          allowSigkill = options.allowSigkill;
          return { outcome: "exited", detail: "legacy daemon exited naturally" };
        },
        LEASE_OWNER,
      ),
    ).resolves.toMatchObject({ outcome: "exited" });
    expect(allowSigkill).toBe(false);
  });

  it("fails closed when a legacy fenced receipt outlives the passive deadline", async () => {
    const wait = vi.fn(async () => ({
      outcome: "still_alive" as const,
      detail: "legacy daemon remained alive",
    }));
    await expect(
      admitAndAwaitRuntimeReplacementStop(
        async () => ({ ok: true, fenced: true }),
        wait,
        LEASE_OWNER,
      ),
    ).rejects.toMatchObject({
      code: "runtime_activity_unknown",
      retryable: true,
      message: expect.stringContaining("legacy daemon remained alive"),
    });
    expect(wait).toHaveBeenCalledExactlyOnceWith({
      allowSigkill: false,
      expectedOwner: LEASE_OWNER,
      requireNoSuccessor: true,
    });
  });

  it.each([
    ["absent", false, null, ABSENT_LEASE, true],
    ["stale", false, "unused", STALE_LEASE, true],
    ["booting", false, "test-token", CAPABLE_LEASE, false],
    ["unknown activity", false, "unused", UNKNOWN_ACTIVITY_LEASE, false],
    ["malformed", false, "unused", UNKNOWN_LEASE, false],
    ["reachable, no owner", true, null, ABSENT_LEASE, false],
    ["reachable, no token", true, null, CAPABLE_LEASE, false],
    ["reachable, stale", true, "test-token", STALE_LEASE, false],
  ] as const)(
    "checks stop without verified control: %s",
    async (_name, alive, token, lease, stopped) => {
      const previousExitCode = process.exitCode;
      const output: string[] = [];
      const client = vi.fn(() => {
        throw new Error("must not construct a client");
      });
      const wait = vi.fn(async () => ({
        outcome: "exited" as const,
        detail: "must not be consulted",
      }));
      try {
        process.exitCode = undefined;
        const handled = await runStopIfRequested(STOP_ARGS, {
          socketPath: () => "/tmp/test-daemon.sock",
          readToken: () => token,
          socketAlive: async () => alive,
          inspectLease: () => lease,
          client,
          awaitTermination: wait,
          write: (line) => output.push(line),
        });
        expect(handled).toBe(true);
        expect(client).not.toHaveBeenCalled();
        expect(wait).not.toHaveBeenCalled();
        const result = JSON.parse(output.join(""));
        if (stopped) {
          expect(process.exitCode).toBeUndefined();
          expect(result).toEqual({ stopped: true, alreadyStopped: true });
        } else {
          expect(process.exitCode).toBe(1);
          expect(result).toMatchObject({
            stopped: false,
            code: "runtime_activity_unknown",
            retryable: true,
          });
        }
      } finally {
        process.exitCode = previousExitCode;
      }
    },
  );

  it("rejects a stop invocation without exact identity before probing daemon state", async () => {
    const previousExitCode = process.exitCode;
    const output: string[] = [];
    const touched = vi.fn();
    const client = vi.fn(() => {
      throw new Error("must not construct a client");
    });
    try {
      process.exitCode = undefined;
      await runStopIfRequested(["--stop"], {
        socketPath: () => {
          touched("path");
          return "/tmp/test-daemon.sock";
        },
        readToken: () => {
          touched("token");
          return null;
        },
        socketAlive: async () => {
          touched("socket");
          return false;
        },
        inspectLease: () => {
          touched("lease");
          return ABSENT_LEASE;
        },
        client,
        awaitTermination: async () => {
          touched("wait");
          return { outcome: "exited", detail: "unused" };
        },
        write: (line) => output.push(line),
      });

      expect(touched).not.toHaveBeenCalled();
      expect(client).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(output.join(""))).toMatchObject({
        stopped: false,
        code: "runtime_activity_unknown",
      });
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});
