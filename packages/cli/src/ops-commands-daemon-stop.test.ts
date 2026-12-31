import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  acquireRootAuthority,
  awaitDaemonTermination,
  inspectDaemonWriterLease,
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

describe("ordinary daemon stop writer-owner pin", () => {
  it.runIf(process.platform === "win32")(
    "never signals a live identity copied over a different tagged generation",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "writer-stop-"));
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
        const dir = mkdtempSync(join(tmpdir(), "writer-stop-corrupt-"));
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

          // While the daemon still holds root-writer-lock.sqlite past the deadline,
          // Stop stays still_alive and never derives a signal target from the tag.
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

          // Once the daemon finishes shutdown and closes the root lock on tick 2,
          // passive confirmation observes the released lock and reports exited.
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
    "refuses passive Stop completion on conflicting keys, ambiguous tags, or tombstone coincidence under a held lock",
    async () => {
      for (const variant of [
        "single_pid",
        "single_token",
        "ambiguous_tag",
        "occupied_tombstone_held_lock",
      ] as const) {
        const dir = mkdtempSync(join(tmpdir(), "writer-stop-conflict-"));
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
          } else {
            rmSync(ownerFile);
            if (variant === "occupied_tombstone_held_lock") {
              mkdirSync(writerLeaseTombstonePath(grant.lease.path, grant.lease.owner));
            }
            writeFileSync(
              join(
                grant.lease.path,
                `win32-lock-v1.${grant.lease.owner.pid}.00000000-0000-4000-8000-000000000000`,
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
          expect(result.outcome).toBe("still_alive");
          expect(kill).not.toHaveBeenCalled();
        } finally {
          grant.release();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );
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
