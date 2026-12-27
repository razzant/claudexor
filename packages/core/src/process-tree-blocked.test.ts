// The reap while its synchronous identity and `ps` reads are slow or fail. First the
// consumer it broke (#882): a stopped read whose real child was dead but not collected
// yet. Then, on a fake kernel, everything that must not be signalled or looked up again.
import { beforeEach, describe, expect, it } from "vitest";
import { spawnProcess, type ProcEvent } from "./proc.js";
import { ProcessGroupService } from "./process-group.js";
import type { ProcessIdentity, ProcessIdentityReader } from "./process-identity.js";
import { reapProcessTree, type ProcessTreeNode } from "./process-tree.js";

const known = (pid: number, startToken = `linux:${pid}`): ProcessIdentity => ({
  status: "known",
  pid,
  platform: "linux",
  source: "procfs_stat",
  startToken,
  processGroupId: pid,
});
const unread = (pid: number): ProcessIdentity => ({
  status: "unknown",
  pid,
  platform: "linux",
  reason: "helper_failed",
});
const self = (): ProcessIdentity => ({ status: "missing", pid: 1, platform: "linux" });

describe.runIf(process.platform !== "win32")("a stopped read on a blocked event loop", () => {
  // A tenth of the real times: reads of 0.9 s, or of 1.5 s when they fail, against 4 s.
  it.each([
    { name: "every read is slow", readMs: 90, failing: 0 },
    { name: "the first four reads time out", readMs: 150, failing: 4 },
  ])(
    "ends with the child's own exit when $name",
    async ({ readMs, failing }) => {
      const cell = new Int32Array(new SharedArrayBuffer(4));
      let stopped = false;
      let reads = 0;
      const read = (): boolean => {
        if (!stopped) return true;
        reads += 1;
        if (failing === 0 || reads <= failing) Atomics.wait(cell, 0, 0, readMs);
        return reads > failing;
      };
      const identity: ProcessIdentityReader = {
        read: (pid) => (read() ? known(pid) : unread(pid)),
        self,
      };
      const signals: NodeJS.Signals[] = [];
      const groups = new ProcessGroupService({
        platform: "linux",
        identity,
        signalProcessGroup: (group, signal) => {
          signals.push(signal);
          process.kill(group, signal);
        },
      });
      const stop = new AbortController();
      const events: ProcEvent[] = [];
      // The catalog read's own options; the child also ends by itself after 30 seconds.
      for await (const event of spawnProcess("/bin/sh", ["-c", "echo ready; exec sleep 30"], {
        abortSignal: stop.signal,
        cancelSignal: "SIGKILL",
        cancelKillDelayMs: 0,
        cancelDeadlineMs: 400,
        allowUnconfirmedReadEnd: true,
        processGroups: groups,
        reap: (options) => {
          const outcome = reapProcessTree({
            ...options,
            groups,
            identity,
            tree: {
              snapshot: () =>
                read() ? [{ pid: options.rootPid, ppid: process.pid, pgid: options.rootPid }] : [],
            },
          });
          // Not scaled: the caller's own signal check, longer than the last probes' half second.
          Atomics.wait(cell, 0, 0, 600);
          return outcome;
        },
      })) {
        events.push(event);
        if (event.type !== "stdout") continue;
        stopped = true;
        stop.abort();
      }
      expect(events.map(({ type }) => type)).toEqual(["stdout", "exit"]);
      expect(events[1]).toMatchObject({ code: null, signal: "SIGKILL" });
      expect(new Set(signals)).toEqual(new Set(["SIGKILL"]));
    },
    15_000,
  );
});

describe("what a late reap must not do", () => {
  const ROOT = 100;
  const row: ProcessTreeNode = { pid: ROOT, ppid: 1, pgid: ROOT };
  let clock = 0;
  let readMs = 0;
  let reads = 0;
  let alive = true;
  let signals: string[] = [];
  let snapshots: ProcessTreeNode[][] = [];
  beforeEach(() => {
    clock = readMs = reads = 0;
    alive = true;
    signals = [];
    snapshots = [];
  });

  // Nothing here reaches a real process: identity, `ps`, probes and signals are all fake.
  const read = (): void => {
    reads += 1;
    clock += readMs;
  };
  const identity: ProcessIdentityReader = {
    read: (pid) => {
      read();
      return known(pid);
    },
    self,
  };
  const groups = new ProcessGroupService({
    platform: "linux",
    identity,
    probeProcessGroup: () => {
      if (!alive) throw Object.assign(new Error("no such group"), { code: "ESRCH" });
    },
    signalProcessGroup: (_group, signal) => void signals.push(signal),
  });
  const reap = (sleep = async (ms: number) => void (clock += ms)) =>
    reapProcessTree({
      rootPid: ROOT,
      platform: "linux",
      identity,
      groups,
      tree: {
        snapshot: () => {
          read();
          return snapshots.shift() ?? [row];
        },
      },
      probeGroupAlive: () => alive,
      cooperativeSignal: "SIGKILL",
      graceMs: 0,
      now: () => clock,
      sleep,
    });
  const survivor = { state: "unconfirmed", survivors: [ROOT], unresolved: [] };

  it("only probes after a deadline that its reads used up, for half a second", async () => {
    readMs = 1_400;
    const outcome = reap();
    const before = { reads, clock, signals: signals.length };
    expect(before.clock).toBeGreaterThanOrEqual(4_000);
    expect(await outcome).toEqual(survivor);
    expect({ reads, signals: signals.length }).toEqual({ reads: before.reads, signals: 1 });
    expect(clock - before.clock).toBe(500);
  });

  it.each([
    [400, 800], // Each sleep of 50 ms takes 400: the second one crosses the half second.
    [3_000, 3_000],
  ])("ends those probes by the clock when each sleep takes %i ms", async (slept, total) => {
    readMs = 1_400;
    let turns = 0;
    const outcome = reap(async () => {
      turns += 1;
      clock += slept;
    });
    const before = { reads, clock };
    expect(await outcome).toEqual(survivor);
    expect(clock - before.clock).toBe(total);
    expect({ reads, signals, turns }).toEqual({
      reads: before.reads,
      signals: ["SIGKILL"],
      turns: total / slept,
    });
  });

  it("gives a child that is dead but not collected one turn of the loop first", async () => {
    readMs = 1_400;
    setImmediate(() => (alive = false)); // Collected in the first turn after the reads.
    const outcome = reap(() => Promise.reject(new Error("no sleep is needed")));
    expect(await outcome).toEqual({ state: "confirmed", pgids: [] });
  });

  it("waits for a poll before its half second, however long the caller blocks first", async () => {
    readMs = 1_400;
    // As from a poll: the first immediate comes too early, the second after Node collected.
    setImmediate(() => setImmediate(() => (alive = false)));
    const outcome = reap(() => Promise.reject(new Error("no sleep is needed")));
    const before = reads;
    clock += 900; // The caller's own signal check, before the loop turns at all.
    expect(await outcome).toEqual({ state: "confirmed", pgids: [] });
    expect({ reads, signals }).toEqual({ reads: before, signals: ["SIGKILL"] });
  });

  it("keeps the exact deadline when the reads are quick", async () => {
    expect(await reap()).toEqual(survivor);
    expect(clock).toBe(4_000);
  });

  it.each([true, false])(
    "does not call an uncaptured group gone, nor look its pid up again (dies: %s)",
    async (dies) => {
      snapshots = [[]]; // `ps` failed once; a later one would show whoever has the pid then.
      const outcome = await reap(async (ms) => {
        clock += ms;
        if (dies && clock >= 1_000) alive = false;
      });
      expect(outcome).toEqual(
        dies
          ? { state: "confirmed", pgids: [] }
          : {
              state: "unconfirmed",
              survivors: [],
              unresolved: [{ pgid: ROOT, reason: "group_not_captured" }],
            },
      );
      expect(clock).toBe(dies ? 1_000 : 4_000);
      expect({ reads, signals }).toEqual({ reads: 1, signals: [] });
    },
  );
});
