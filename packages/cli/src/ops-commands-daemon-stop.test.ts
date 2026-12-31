import {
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
import {
  defaultProcessObservationReader,
  ProcessIdentityService,
  type KnownProcessIdentity,
  type ProcessIdentityReader,
} from "@claudexor/core";
import { describe, expect, it, vi } from "vitest";
import {
  acquireRootAuthority,
  awaitDaemonTermination,
  inspectDaemonWriterLease,
  recoverableWindowsWriterLease,
  writerLeaseTombstonePath,
  type DaemonWriterLeaseStatus,
} from "@claudexor/daemon";
import { stopDaemonForOperator } from "./ops-commands.js";

const IDENTITY = {
  status: "known",
  pid: 7331,
  platform: "linux",
  source: "procfs_stat",
  startToken: "linux:7331",
  processGroupId: 7331,
} as const;
const OWNER = { pid: IDENTITY.pid, token: "operator-stop-owner", identity: IDENTITY };
const OBSERVATION = {
  identity: IDENTITY,
  linuxState: "S",
} as const;
const CAPABLE_LEASE = {
  status: "owned",
  path: "/tmp/claudexord.sock.writer",
  owner: OWNER,
  capability: {
    status: "capable",
    reason: "identity_match",
    observation: OBSERVATION,
  },
} satisfies DaemonWriterLeaseStatus;

function tempStopDir(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

describe("ordinary daemon stop writer-owner pin", () => {
  it.runIf(process.platform === "win32")(
    "never signals a live identity copied over a different tagged generation",
    async () => {
      const dir = tempStopDir("writer-stop-");
      const socket = join(dir, "daemon");
      const grant = acquireRootAuthority({
        socketPath: socket,
        canonicalSocketPath: socket,
        version: "6.12.0",
      });
      const identity = { read: () => IDENTITY, self: () => IDENTITY };
      const kill = vi.fn();
      let clock = 0;
      try {
        writeFileSync(join(grant.lease.path, "owner.json"), JSON.stringify(OWNER));
        const result = await stopDaemonForOperator(socket, {
          inspectLease: (path) => inspectDaemonWriterLease(path, { identity }),
          shutdown: async () => grant.release(),
          awaitTermination: (path, options) =>
            awaitDaemonTermination(
              path,
              { ...options, deadlineMs: 2, killAfterMs: 0 },
              {
                identity,
                isAlive: () => true,
                kill,
                now: () => clock,
                sleep: async () => {
                  clock++;
                },
              },
            ),
        });
        expect(kill).not.toHaveBeenCalled();
        expect(result.outcome).toBe("still_alive");
        expect(inspectDaemonWriterLease(socket, { identity }).status).toBe("unknown");
      } finally {
        grant.release();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "waits for lock release after an accepted Stop when owner.json is zeroed or missing, without signal authority",
    async () => {
      for (const damage of ["zeroed", "missing"] as const) {
        const dir = tempStopDir("writer-stop-corrupt-");
        const socket = join(dir, "daemon");
        const grant = acquireRootAuthority({
          socketPath: socket,
          canonicalSocketPath: socket,
          version: "6.12.1",
        });
        const ownerFile = join(grant.lease.path, "owner.json");
        const kill = vi.fn();
        try {
          if (damage === "zeroed") writeFileSync(ownerFile, Buffer.alloc(149));
          else rmSync(ownerFile);

          let heldClock = 0;
          const held = await stopDaemonForOperator(socket, {
            inspectLease: (path) => inspectDaemonWriterLease(path),
            shutdown: async () => undefined,
            awaitTermination: (path, options) =>
              awaitDaemonTermination(
                path,
                { ...options, deadlineMs: 2, killAfterMs: 0, pollMs: 1 },
                {
                  kill,
                  now: () => heldClock,
                  sleep: async () => {
                    heldClock += 1;
                  },
                },
              ),
          });
          expect(held.outcome).toBe("still_alive");
          expect(kill).not.toHaveBeenCalled();

          let releaseClock = 0;
          const exited = await stopDaemonForOperator(socket, {
            inspectLease: (path) => inspectDaemonWriterLease(path),
            shutdown: async () => undefined,
            awaitTermination: (path, options) =>
              awaitDaemonTermination(
                path,
                { ...options, deadlineMs: 5, killAfterMs: 0, pollMs: 1 },
                {
                  kill,
                  now: () => releaseClock,
                  sleep: async () => {
                    releaseClock += 1;
                    if (releaseClock === 2) grant.release();
                  },
                },
              ),
          });
          expect(exited).toEqual({
            outcome: "exited",
            detail: "daemon released its Windows writer lock",
          });
          expect(releaseClock).toBe(2);
          expect(kill).not.toHaveBeenCalled();
        } finally {
          grant.release();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "refuses passive Stop completion on conflicting keys, ambiguous/non-canonical tags, non-regular owner.json, or tombstone coincidence under a held lock",
    async () => {
      for (const variant of [
        "single_pid",
        "single_token",
        "ambiguous_tag",
        "mixed_case_ambiguous_tag",
        "wrong_case_tag",
        "junction_owner",
        "occupied_tombstone_held_lock",
      ] as const) {
        const dir = tempStopDir("writer-stop-conflict-");
        const socket = join(dir, "daemon");
        const grant = acquireRootAuthority({
          socketPath: socket,
          canonicalSocketPath: socket,
          version: "6.12.1",
        });
        const ownerFile = join(grant.lease.path, "owner.json");
        const kill = vi.fn();
        let clock = 0;
        try {
          if (variant === "single_pid") {
            writeFileSync(ownerFile, JSON.stringify({ pid: grant.lease.owner.pid + 1 }));
          } else if (variant === "single_token") {
            writeFileSync(ownerFile, JSON.stringify({ token: "conflicting-token" }));
          } else if (variant === "occupied_tombstone_held_lock") {
            rmSync(ownerFile);
            mkdirSync(writerLeaseTombstonePath(grant.lease.path, grant.lease.owner));
          } else if (variant === "junction_owner") {
            rmSync(ownerFile);
            const target = join(dir, "owner-junction-target");
            mkdirSync(target);
            symlinkSync(target, ownerFile, "junction");
          } else if (variant === "wrong_case_tag") {
            rmSync(ownerFile);
            const tag = readdirSync(grant.lease.path).find((n) => n.startsWith("win32-lock-v1."))!;
            rmSync(join(grant.lease.path, tag));
            writeFileSync(
              join(
                grant.lease.path,
                `WIN32-LOCK-V1.${grant.lease.owner.pid}.${grant.lease.owner.token}`,
              ),
              "",
            );
          } else {
            rmSync(ownerFile);
            const prefix =
              variant === "mixed_case_ambiguous_tag" ? "WIN32-LOCK-V1" : "win32-lock-v1";
            writeFileSync(
              join(
                grant.lease.path,
                `${prefix}.${grant.lease.owner.pid}.00000000-0000-4000-8000-000000000000`,
              ),
              "",
            );
          }
          const shutdown =
            variant === "occupied_tombstone_held_lock"
              ? async () => undefined
              : async () => grant.release();
          const result = await stopDaemonForOperator(socket, {
            inspectLease: (path) => inspectDaemonWriterLease(path),
            shutdown,
            awaitTermination: (path, options) =>
              awaitDaemonTermination(
                path,
                { ...options, deadlineMs: 2, killAfterMs: 0, pollMs: 1 },
                {
                  kill,
                  now: () => clock,
                  sleep: async () => {
                    clock += 1;
                  },
                },
              ),
          });
          expect(result.outcome, variant).toBe("still_alive");
          expect(kill).not.toHaveBeenCalled();
        } finally {
          grant.release();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it("confirms Stop via lock release for unavailable-birth tags only", async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    if (process.platform !== "win32") {
      Object.defineProperty(process, "platform", { ...originalDescriptor, value: "win32" });
    }
    const winIdentity: KnownProcessIdentity = {
      status: "known",
      pid: process.pid,
      platform: "win32",
      source: "win32_process_times",
      startToken: "win32:133000000000000099",
      processGroupId: process.pid,
    };
    const unknownWin32 = (pid: number) => ({
      status: "unknown" as const,
      pid,
      platform: "win32",
      reason: "permission_denied" as const,
    });
    const unknownIdentity: ProcessIdentityReader = { self: () => winIdentity, read: unknownWin32 };
    const matchingIdentity: ProcessIdentityReader = {
      self: () => winIdentity,
      read: () => winIdentity,
    };
    let activeReader: ProcessIdentityReader = unknownIdentity;
    const protoRead = vi
      .spyOn(ProcessIdentityService.prototype, "read")
      .mockImplementation((pid) => activeReader.read(pid));
    const observeSpy = vi
      .spyOn(defaultProcessObservationReader, "observe")
      .mockImplementation((pid) => ({ identity: activeReader.read(pid), linuxState: null }));

    const runStop = (
      socket: string,
      reader: ProcessIdentityReader,
      probeDeps: Parameters<typeof inspectDaemonWriterLease>[1],
      deadlineMs: number,
      onSleep: (tick: number) => void = () => undefined,
    ) => {
      const kill = vi.fn();
      let clock = 0;
      activeReader = reader;
      return stopDaemonForOperator(socket, {
        inspectLease: (path) => inspectDaemonWriterLease(path, probeDeps),
        shutdown: async () => undefined,
        awaitTermination: (path, options) =>
          awaitDaemonTermination(
            path,
            { ...options, deadlineMs, killAfterMs: 10, pollMs: 1 },
            {
              identity: reader,
              isAlive: () => true,
              kill,
              now: () => clock,
              sleep: async () => {
                clock += 1;
                onSleep(clock);
              },
            },
          ),
      }).then((outcome) => ({ outcome, kill }));
    };

    try {
      for (const mode of [
        "identity_unavailable",
        "presence_unknown",
        "tagged_legacy_process_present",
      ] as const) {
        const dir = tempStopDir("writer-stop-unavail-");
        const socket = join(dir, "daemon");
        const grant = acquireRootAuthority({
          socketPath: socket,
          canonicalSocketPath: socket,
          version: "6.12.1",
          identity:
            mode === "tagged_legacy_process_present"
              ? { self: () => unknownWin32(process.pid), read: unknownWin32 }
              : unknownIdentity,
        });
        const slot = grant.lease.path;
        const ownerBytes = readFileSync(join(slot, "owner.json"));
        const tagName = readdirSync(slot).find((n) => n.startsWith("win32-lock-v1."))!;
        const probeDeps =
          mode === "presence_unknown"
            ? {
                identity: unknownIdentity,
                probeProcess: () => {
                  throw Object.assign(new Error("einval"), { code: "EINVAL" });
                },
              }
            : { identity: unknownIdentity, probeProcess: () => undefined };
        try {
          const held = await runStop(socket, unknownIdentity, probeDeps, 12);
          expect(held.outcome, mode).toMatchObject({
            outcome: "still_alive",
            detail: expect.stringContaining("SIGKILL withheld"),
          });
          expect(held.kill).not.toHaveBeenCalled();

          // Simulate unclean exit after accepting Stop: lock closes while tagged slot remains.
          const exited = await runStop(socket, unknownIdentity, probeDeps, 5, (tick) => {
            if (tick === 2) {
              grant.release();
              mkdirSync(slot);
              writeFileSync(join(slot, "owner.json"), ownerBytes);
              writeFileSync(join(slot, tagName), "");
            }
          });
          expect(exited.outcome, mode).toEqual({
            outcome: "exited",
            detail: "daemon released its Windows writer lock",
          });
          expect(exited.kill).not.toHaveBeenCalled();
        } finally {
          grant.release();
          rmSync(dir, { recursive: true, force: true });
        }
      }

      // A held grant that releases into a damaged slot with a different canonical tag
      // must be treated as a replacement generation rather than confirmed exited.
      {
        const dir = tempStopDir("writer-stop-replaced-");
        const socket = join(dir, "daemon");
        activeReader = unknownIdentity;
        const grant = acquireRootAuthority({
          socketPath: socket,
          canonicalSocketPath: socket,
          version: "6.12.1",
          identity: unknownIdentity,
        });
        const slot = grant.lease.path;
        const owner = grant.lease.owner;
        const nextTag = `win32-lock-v1.${owner.pid + 1}.00000000-0000-4000-8000-000000000000`;
        const deps = { identity: unknownIdentity };
        let replaced = false;
        try {
          const held = await runStop(socket, unknownIdentity, deps, 3, (tick) => {
            if (tick === 1) {
              grant.release();
              mkdirSync(slot);
              writeFileSync(join(slot, nextTag), "");
              replaced = true;
            }
          });
          expect(replaced).toBe(true);
          expect(held.outcome.outcome).toBe("still_alive");
          expect(held.kill).not.toHaveBeenCalled();
          const damaged = inspectDaemonWriterLease(socket, deps);
          expect(damaged).toMatchObject({ status: "unknown", reason: "owner_missing" });
          expect(recoverableWindowsWriterLease(socket, socket, damaged)).toBe(true);
          expect(recoverableWindowsWriterLease(socket, socket, damaged, owner)).toBe(false);
        } finally {
          grant.release();
          rmSync(dir, { recursive: true, force: true });
        }
      }

      // Negative controls after lock release: live identity_match (even if owner.json is damaged
      // between reads), untagged, missing lock, junction owner.json, and wrong-case tag.
      for (const negative of [
        "live_identity_match",
        "untagged_slot",
        "missing_lock",
        "junction_owner",
        "wrong_case_tag",
      ] as const) {
        const dir = tempStopDir("writer-stop-neg-");
        const socket = join(dir, "daemon");
        const reader = negative === "live_identity_match" ? matchingIdentity : unknownIdentity;
        activeReader = reader;
        const grant = acquireRootAuthority({
          socketPath: socket,
          canonicalSocketPath: socket,
          version: "6.12.1",
          identity: { self: () => winIdentity, read: reader.read },
        });
        const slot = grant.lease.path;
        const ownerRecord = grant.lease.owner;
        const ownerFile = join(slot, "owner.json");
        const tagName = readdirSync(slot).find((n) => n.startsWith("win32-lock-v1."))!;
        grant.release();
        mkdirSync(slot);
        writeFileSync(ownerFile, `${JSON.stringify(ownerRecord)}\n`);
        if (negative === "wrong_case_tag") {
          writeFileSync(join(slot, `WIN32-LOCK-V1.${ownerRecord.pid}.${ownerRecord.token}`), "");
        } else if (negative !== "untagged_slot") {
          writeFileSync(join(slot, tagName), "");
        }
        if (negative === "missing_lock") rmSync(join(dir, "root-writer-lock.sqlite"));
        if (negative === "junction_owner") {
          rmSync(ownerFile);
          const target = join(dir, "junction-target");
          mkdirSync(target);
          symlinkSync(target, ownerFile, "junction");
        }
        try {
          if (negative === "live_identity_match") {
            const liveObserved = inspectDaemonWriterLease(socket, { identity: matchingIdentity });
            writeFileSync(ownerFile, Buffer.alloc(32));
            expect(recoverableWindowsWriterLease(socket, socket, liveObserved, ownerRecord)).toBe(
              false,
            );
            writeFileSync(ownerFile, `${JSON.stringify(ownerRecord)}\n`);
          }
          const { outcome, kill } = await runStop(socket, reader, { identity: reader }, 2);
          expect(outcome.outcome, negative).toBe("still_alive");
          expect(kill).not.toHaveBeenCalled();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } finally {
      observeSpy.mockRestore();
      protoRead.mockRestore();
      Object.defineProperty(process, "platform", originalDescriptor);
    }
  });

  it("captures one strict capable owner before shutdown and passes that exact owner to the waiter", async () => {
    const events: string[] = [];
    await expect(
      stopDaemonForOperator("/tmp/claudexord.sock", {
        inspectLease: (path) => {
          expect(path).toBe("/tmp/claudexord.sock");
          events.push("inspect");
          return CAPABLE_LEASE;
        },
        shutdown: async () => {
          events.push("shutdown");
        },
        awaitTermination: async (path, options) => {
          events.push("wait");
          expect(path).toBe("/tmp/claudexord.sock");
          if (!options) throw new Error("expected termination options");
          expect(options).toEqual({
            allowSigkill: true,
            expectedOwner: OWNER,
            requireNoSuccessor: false,
          });
          expect(options.expectedOwner).toBe(OWNER);
          return { outcome: "exited", detail: "pinned owner exited" };
        },
      }),
    ).resolves.toEqual({ outcome: "exited", detail: "pinned owner exited" });
    expect(events).toEqual(["inspect", "shutdown", "wait"]);
  });

  it.each([
    ["physical absence", { status: "absent", path: "/tmp/claudexord.sock.writer" }],
    [
      "malformed authority",
      {
        status: "unknown",
        path: "/tmp/claudexord.sock.writer",
        reason: "owner_malformed",
      },
    ],
    [
      "unknown owner capability",
      {
        ...CAPABLE_LEASE,
        capability: {
          status: "unknown",
          reason: "identity_unavailable",
          observation: {
            identity: {
              status: "unknown",
              pid: OWNER.pid,
              platform: "linux",
              reason: "permission_denied",
            },
            linuxState: null,
          },
        },
      },
    ],
    [
      "proven-stale owner",
      {
        ...CAPABLE_LEASE,
        capability: {
          status: "proven_stale",
          reason: "process_missing",
          observation: {
            identity: { status: "missing", pid: OWNER.pid, platform: "linux" },
            linuxState: null,
          },
        },
      },
    ],
  ] satisfies readonly (readonly [string, DaemonWriterLeaseStatus])[])(
    "keeps %s passive and never grants SIGKILL authority",
    async (_label, lease) => {
      const events: string[] = [];
      const result = await stopDaemonForOperator("/tmp/claudexord.sock", {
        inspectLease: () => lease,
        shutdown: async () => {
          events.push("shutdown");
        },
        awaitTermination: async (path, options) => {
          events.push("wait");
          expect(path).toBe("/tmp/claudexord.sock");
          if (!options) throw new Error("expected termination options");
          expect(options).toEqual({ allowSigkill: false, requireNoSuccessor: false });
          expect(options.expectedOwner).toBeUndefined();
          return { outcome: "still_alive", detail: "passive confirmation only" };
        },
      });
      expect(events).toEqual(["shutdown", "wait"]);
      expect(result).toEqual({ outcome: "still_alive", detail: "passive confirmation only" });
    },
  );
});
