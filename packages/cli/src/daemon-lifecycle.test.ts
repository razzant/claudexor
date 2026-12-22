import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loopFacts } from "@claudexor/daemon";
import { claudeModelScratchRoot } from "@claudexor/harness-claude";
import { armDaemonLifecycle, runStartupCrashGc } from "./daemon-lifecycle.js";
import { rmSync as __rmSyncReap } from "node:fs";
import { afterAll as __afterAllReap } from "vitest";

// W-h: reap every temp dir this suite creates so the gate stops leaking tmpdirs.
const __reapDirs: string[] = [];
function reapMk(...args: Parameters<typeof mkdtempSync>): string {
  const dir = mkdtempSync(...args);
  __reapDirs.push(dir);
  return dir;
}
__afterAllReap(() => {
  for (const dir of __reapDirs.splice(0)) __rmSyncReap(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

describe("armDaemonLifecycle", () => {
  it("leaves a previous life's pids.json byte-untouched until snapshots are armed; crash-GC consumes it on the normal start (C2)", async () => {
    vi.useFakeTimers();
    try {
      const root = reapMk(join(tmpdir(), "claudexor-lifecycle-"));
      const pidsPath = join(root, "pids.json");
      // A crashed previous life's reap list: one dead process group recorded
      // with full birth identity (the only record of surviving children).
      const previousLife = `${JSON.stringify({
        pids: [
          {
            pid: 999_999_990,
            cmd: "crashed-previous-life-harness",
            processGroup: {
              schemaVersion: 1,
              pgid: 999_999_990,
              leader: {
                status: "known",
                pid: 999_999_990,
                platform: "darwin",
                source: "proc_pidinfo",
                startToken: "darwin:1:000001",
                processGroupId: 999_999_990,
              },
            },
          },
        ],
      })}\n`;
      writeFileSync(pidsPath, previousLife, { mode: 0o600 });
      const signals = new EventEmitter() as EventEmitter & Pick<NodeJS.Process, "on" | "off">;
      const lifecycle = armDaemonLifecycle({
        daemonDir: root,
        logPath: join(root, "daemon.log"),
        signals,
        beginShutdown: async () => {},
      });
      // Recovery-only serving: crash-GC never ran, so the previous file must
      // survive every snapshot interval AND the shutdown finalizer.
      vi.advanceTimersByTime(10_000);
      expect(readFileSync(pidsPath, "utf8")).toBe(previousLife);
      // The armed lifecycle measures loop windows from the start, and its
      // finalizer stops them.
      expect(loopFacts()).not.toBeNull();
      await lifecycle.finalize();
      expect(loopFacts()).toBeNull();
      expect(readFileSync(pidsPath, "utf8")).toBe(previousLife);
      // The later NORMAL start's crash-GC consumes the reap list.
      await runStartupCrashGc({
        daemonDir: root,
        logPath: join(root, "daemon.log"),
        knownProjectRoots: () => [],
      });
      expect(existsSync(pidsPath)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("routes lifecycle messages through the post-authority diagnostic sink with exact stages", async () => {
    const root = reapMk(join(tmpdir(), "claudexor-lifecycle-"));
    const signals = new EventEmitter() as EventEmitter & Pick<NodeJS.Process, "on" | "off">;
    const records: Array<{ stage: string; message: string }> = [];
    const lifecycle = armDaemonLifecycle({
      daemonDir: root,
      diagnostics: {
        record: (record) => {
          records.push({ stage: record.stage, message: record.message });
          return true;
        },
      },
      signals,
      snapshot: () => {
        throw new Error("snapshot failed");
      },
      beginShutdown: async () => {},
    });

    signals.emit("SIGTERM");
    await new Promise<void>((resolve) => setImmediate(resolve));
    lifecycle.beginPidSnapshots();
    await lifecycle.finalize();

    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: "shutdown_signal",
          message: expect.stringContaining("SIGTERM"),
        }),
        expect.objectContaining({
          stage: "pid_snapshot",
          message: expect.stringContaining("snapshot failed"),
        }),
      ]),
    );
    expect(() => readFileSync(join(root, "daemon.log"), "utf8")).toThrow();
  });

  it("coalesces SIGTERM and SIGINT into ONE state-machine entry and finalizes idempotently", async () => {
    const root = reapMk(join(tmpdir(), "claudexor-lifecycle-"));
    const signals = new EventEmitter() as EventEmitter & Pick<NodeJS.Process, "on" | "off">;
    const reasons: string[] = [];
    let snapshots = 0;
    const lifecycle = armDaemonLifecycle({
      daemonDir: root,
      logPath: join(root, "daemon.log"),
      signals,
      snapshot: () => {
        snapshots += 1;
      },
      beginShutdown: async (reason) => {
        expect(existsSync(join(root, "daemon.log"))).toBe(false);
        reasons.push(reason);
        throw new Error("drain failed"); // the machine owns failure handling
      },
    });

    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reasons).toEqual(["SIGTERM"]);
    expect(signals.listenerCount("SIGTERM")).toBe(1);
    const log = readFileSync(join(root, "daemon.log"), "utf8");
    expect(log).toContain("SIGTERM received; stopping daemon");
    lifecycle.beginPidSnapshots();
    await lifecycle.finalize();
    await lifecycle.finalize();
    expect(signals.listenerCount("SIGTERM")).toBe(0);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(snapshots).toBe(1);
  });

  it("snapshots children off the loop, and finalizes only after an in-flight write settles", async () => {
    vi.useFakeTimers();
    try {
      const root = reapMk(join(tmpdir(), "claudexor-lifecycle-"));
      const signals = new EventEmitter() as EventEmitter & Pick<NodeJS.Process, "on" | "off">;
      const order: string[] = [];
      const captureTick = vi.fn(async () => {});
      let settle!: () => void;
      const inflight = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const lifecycle = armDaemonLifecycle({
        daemonDir: root,
        logPath: join(root, "daemon.log"),
        signals,
        snapshot: () => order.push("final"),
        scopeCapture: { captureTick },
        pidsWriter: {
          refresh: () => {
            order.push("refresh");
            return inflight;
          },
          settled: () => inflight.then(() => void order.push("settled")),
        },
        beginShutdown: async () => {},
      });
      vi.advanceTimersByTime(5_000);
      expect(order).toEqual([]);
      expect(captureTick).not.toHaveBeenCalled();
      lifecycle.beginPidSnapshots();
      vi.advanceTimersByTime(4_000);
      expect(order).toEqual(["refresh", "refresh"]);
      vi.advanceTimersByTime(100);
      expect(captureTick).toHaveBeenCalledTimes(2);
      const finalized = lifecycle.finalize();
      await Promise.resolve();
      // The final synchronous snapshot waits for the periodic write in flight.
      expect(order).toEqual(["refresh", "refresh"]);
      settle();
      await finalized;
      expect(order).toEqual(["refresh", "refresh", "settled", "final"]);
      vi.advanceTimersByTime(4_000);
      expect(order).toHaveLength(4);
      expect(captureTick).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let diagnostic log or snapshot failures suppress shutdown", async () => {
    const root = reapMk(join(tmpdir(), "claudexor-lifecycle-"));
    const signals = new EventEmitter() as EventEmitter & Pick<NodeJS.Process, "on" | "off">;
    let entered = false;
    const snapshot = vi.fn(() => {
      throw new Error("snapshot failed");
    });
    const lifecycle = armDaemonLifecycle({
      daemonDir: root,
      // A directory cannot be append-opened as a log file.
      logPath: root,
      signals,
      snapshot,
      beginShutdown: async () => {
        entered = true;
      },
    });

    lifecycle.beginPidSnapshots();
    signals.emit("SIGTERM");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(entered).toBe(true);
    await expect(lifecycle.finalize()).resolves.toBeUndefined();
    expect(snapshot).toHaveBeenCalledExactlyOnceWith(join(root, "pids.json"));
  });
});

describe("runStartupCrashGc", () => {
  it("reclaims a crashed life's Claude prompt directory, never this life's own", async () => {
    const scratch = claudeModelScratchRoot();
    // Synthetic residue: an owner pid no process holds, and this process's own.
    const crashed = join(scratch, "call-999999990-aB3dE9");
    const own = join(scratch, `call-${process.pid}-aB3dE9`);
    for (const dir of [crashed, own]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "system-prompt.txt"), "synthetic prompt");
    }
    const records: string[] = [];
    try {
      await runStartupCrashGc({
        daemonDir: reapMk(join(tmpdir(), "claudexor-lifecycle-")),
        diagnostics: {
          record: (record) => {
            records.push(`${record.stage}:${record.message}`);
            return true;
          },
        },
        knownProjectRoots: () => [],
      });
      expect(existsSync(crashed)).toBe(false);
      expect(existsSync(join(own, "system-prompt.txt"))).toBe(true);
      expect(records).toContain("crash_gc_claude_scratch:claude: call-999999990-aB3dE9: removed");
    } finally {
      rmSync(own, { recursive: true, force: true });
      rmSync(crashed, { recursive: true, force: true });
    }
  });
});
