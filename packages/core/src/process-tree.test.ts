import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { measureWork, processTiming } from "@claudexor/util";
import { ProcessIdentityService } from "./process-identity.js";
import {
  descendantProcessGroupIds,
  killWindowsProcessTree,
  processGroupServiceWithWindowsSupport,
  readProcessTable,
  reapProcessTree,
  resolveKillTreeStrategy,
  WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE,
  type ProcessTreeNode,
  type ProcessTreeReader,
} from "./process-tree.js";
import { ProcessGroupService } from "./process-group.js";
import type {
  KnownProcessIdentity,
  ProcessIdentity,
  ProcessIdentityReader,
} from "./process-identity.js";

/**
 * Deterministic fake kernel: a set of live pgids (each led by pid==pgid), a
 * controllable clock, recorded signals, and a scriptable process-tree snapshot.
 * SIGKILL removes a group from the live set so the death proof can converge
 * without any wall-clock waiting.
 */
function fakeWorld(opts: {
  alive: number[];
  /** Snapshot returned each time the tree is read (defaults to alive leaders). */
  snapshots?: ProcessTreeNode[][];
  /** pgids that ignore SIGKILL (stay alive forever) — for the unconfirmed case. */
  immortal?: number[];
  /** When true, a cooperative SIGTERM also kills (models a child that obeys it). */
  coopLethal?: boolean;
}) {
  const alive = new Set(opts.alive);
  const immortal = new Set(opts.immortal ?? []);
  const coopLethal = opts.coopLethal ?? false;
  const signals: Array<{ pgid: number; signal: string }> = [];
  let t = 0;
  let firstKill: number | undefined;
  const snapshots = opts.snapshots ? [...opts.snapshots] : null;

  const identity: ProcessIdentityReader = {
    read(pid: number): ProcessIdentity {
      if (alive.has(pid)) {
        return {
          status: "known",
          pid,
          platform: "linux",
          source: "procfs_stat",
          startToken: `linux:${pid}`,
          processGroupId: pid,
        };
      }
      return { status: "missing", pid, platform: "linux" };
    },
    self(): ProcessIdentity {
      return { status: "missing", pid: 1, platform: "linux" };
    },
  };

  const groups = new ProcessGroupService({
    platform: "linux",
    identity,
    probeProcessGroup: (negPgid: number) => {
      const pgid = -negPgid;
      if (!alive.has(pgid)) {
        throw Object.assign(new Error("no such group"), { code: "ESRCH" });
      }
    },
    signalProcessGroup: (negPgid: number, signal: NodeJS.Signals) => {
      const pgid = -negPgid;
      signals.push({ pgid, signal });
      if (signal === "SIGKILL") firstKill ??= t;
      const lethal = signal === "SIGKILL" || (coopLethal && signal === "SIGTERM");
      if (lethal && !immortal.has(pgid)) alive.delete(pgid);
    },
  });

  const defaultSnapshot = (): ProcessTreeNode[] =>
    [...alive].map((pid) => ({ pid, ppid: pid === 1 ? 0 : 1, pgid: pid }));

  const tree: ProcessTreeReader = {
    snapshot: () => (snapshots && snapshots.length > 0 ? snapshots.shift()! : defaultSnapshot()),
  };

  return {
    groups,
    tree,
    signals,
    isAlive: (pgid: number) => alive.has(pgid),
    firstKill: () => firstKill,
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

describe("descendantProcessGroupIds", () => {
  it("collects the escaped grandchild pgid even when it left the parent group", () => {
    // root 100 (pgid 100) -> cli 200 (pgid 100) -> tool 300 which setsid'd into
    // its own pgid 300.
    const nodes: ProcessTreeNode[] = [
      { pid: 100, ppid: 1, pgid: 100 },
      { pid: 200, ppid: 100, pgid: 100 },
      { pid: 300, ppid: 200, pgid: 300 },
      { pid: 999, ppid: 1, pgid: 999 }, // unrelated
    ];
    expect(descendantProcessGroupIds(100, nodes).sort((a, b) => a - b)).toEqual([100, 300]);
    expect(descendantProcessGroupIds(100, nodes.slice(-1))).toEqual([]);
  });
});

describe("readProcessTable", () => {
  it("times the synchronous ps, identity and taskkill calls once, even on failure", () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const run = () => {
      now += 5;
      throw new Error("private probe name");
    };
    const identity = new ProcessIdentityService({
      platform: "darwin",
      darwinHelperPath: "private-path",
      runDarwinHelper: run,
    });
    try {
      processTiming.roll(1, new Date(0).toISOString());
      measureWork("process.launch", () => {
        now += 2;
        expect(
          new ProcessGroupService({ platform: "darwin", identity }).captureLeader(123),
        ).toMatchObject({ status: "unknown" });
      });
      expect(readProcessTable(run)).toEqual([]);
      expect(killWindowsProcessTree(123, run, () => true).status).toBe("failed");
      processTiming.roll(17, new Date(17).toISOString());
      expect(processTiming.windowSections()).toMatchObject({
        ioWork: { "process.sync": { count: 3, totalMs: 15, maxMs: 5, site: "taskkill" } },
        work: { "process.launch": { count: 1, totalMs: 7, maxMs: 7 } },
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("parses pid/ppid/pgid triples and skips malformed lines", () => {
    const nodes = readProcessTable(() => ({
      status: 0,
      stdout: "  100   1   100\n 200 100 100\nbad line\n 300 200 300\n",
    }));
    expect(nodes).toEqual([
      { pid: 100, ppid: 1, pgid: 100 },
      { pid: 200, ppid: 100, pgid: 100 },
      { pid: 300, ppid: 200, pgid: 300 },
    ]);
  });

  it("fails closed to [] on a non-zero ps exit", () => {
    expect(readProcessTable(() => ({ status: 1, stdout: "" }))).toEqual([]);
    expect(readProcessTable(() => ({ status: 1, stdout: "100 1 100\n" }))).toEqual([]);
  });
});

// The POSIX ladder is exercised against a simulated POSIX world; on a real
// win32 host `reapProcessTree` dispatches to the taskkill leg below instead,
// which has its own suite.
describe.runIf(process.platform !== "win32")("reapProcessTree", () => {
  it("confirms death after the direct group exits on the cooperative signal", async () => {
    const world = fakeWorld({ alive: [100], coopLethal: true });
    const outcome = await reapProcessTree({
      rootPid: 100,
      groups: world.groups,
      tree: world.tree,
      now: world.now,
      sleep: world.sleep,
      graceMs: 1_000,
      cooperativeSignal: "SIGTERM",
      probeIntervalMs: 50,
    });
    expect(outcome.state).toBe("confirmed");
    expect(world.isAlive(100)).toBe(false);
    // Never escalated: the cooperative signal was enough.
    expect(world.signals.every((s) => s.signal === "SIGTERM")).toBe(true);
  });

  it("KILLS an ESCAPED descendant group, not only the direct group", async () => {
    // Direct group 100 plus a tool that escaped into pgid 300. A group-kill of
    // 100 alone would leak 300 — the QA-027 orphan. The tree snapshot exposes
    // both; both must be signalled and proven dead.
    const world = fakeWorld({
      alive: [100, 300],
      snapshots: [
        // captured while the chain is intact
        [
          { pid: 100, ppid: 1, pgid: 100 },
          { pid: 200, ppid: 100, pgid: 100 },
          { pid: 300, ppid: 200, pgid: 300 },
        ],
      ],
    });
    const outcome = await reapProcessTree({
      rootPid: 100,
      groups: world.groups,
      tree: world.tree,
      now: world.now,
      sleep: world.sleep,
      graceMs: 100,
      cooperativeSignal: "SIGTERM",
      probeIntervalMs: 50,
    });
    expect(outcome.state).toBe("confirmed");
    expect(world.isAlive(100)).toBe(false);
    expect(world.isAlive(300)).toBe(false);
    const killed = world.signals.filter((s) => s.signal === "SIGKILL").map((s) => s.pgid);
    expect(killed).toContain(100);
    expect(killed).toContain(300); // the escaped group got the hard signal
  });

  it("sends the cooperative signal first and escalates to SIGKILL only after grace", async () => {
    const world = fakeWorld({ alive: [100] });
    await reapProcessTree({
      rootPid: 100,
      groups: world.groups,
      tree: world.tree,
      now: world.now,
      sleep: world.sleep,
      graceMs: 200,
      cooperativeSignal: "SIGTERM",
      probeIntervalMs: 50,
    });
    // First signal is cooperative; SIGKILL appears only once the clock passed grace.
    expect(world.signals[0]).toEqual({ pgid: 100, signal: "SIGTERM" });
    expect(world.signals.some((s) => s.signal === "SIGKILL")).toBe(true);
    expect(world.firstKill()).toBe(200);
  });

  it("captures a descendant group that forks AFTER the first signal (fixed point)", async () => {
    // First snapshot has only the direct group; a later snapshot reveals a
    // freshly forked escaped group 400 (alive in the kernel from the start but
    // not yet visible in the tree). The fixed-point re-scan must catch it.
    const world = fakeWorld({
      alive: [100, 400],
      snapshots: [
        [{ pid: 100, ppid: 1, pgid: 100 }],
        [{ pid: 100, ppid: 1, pgid: 100 }],
        [
          { pid: 100, ppid: 1, pgid: 100 },
          { pid: 400, ppid: 100, pgid: 400 },
        ],
      ],
    });
    const outcome = await reapProcessTree({
      rootPid: 100,
      groups: world.groups,
      tree: world.tree,
      now: world.now,
      sleep: world.sleep,
      graceMs: 50,
      cooperativeSignal: "SIGTERM",
      probeIntervalMs: 25,
    });
    expect(outcome.state).toBe("confirmed");
    expect(world.isAlive(400)).toBe(false);
    expect(world.signals.filter((s) => s.signal === "SIGKILL").map((s) => s.pgid)).toContain(400);
  });

  it("reports UNCONFIRMED with survivors when a group survives the bounded escalation", async () => {
    const world = fakeWorld({
      alive: [100, 300],
      immortal: [300],
      snapshots: [
        [
          { pid: 100, ppid: 1, pgid: 100 },
          { pid: 200, ppid: 100, pgid: 100 },
          { pid: 300, ppid: 200, pgid: 300 },
        ],
      ],
    });
    const outcome = await reapProcessTree({
      rootPid: 100,
      groups: world.groups,
      tree: world.tree,
      now: world.now,
      sleep: world.sleep,
      graceMs: 100,
      deadlineMs: 500,
      cooperativeSignal: "SIGTERM",
      probeIntervalMs: 50,
    });
    expect(outcome.state).toBe("unconfirmed");
    if (outcome.state === "unconfirmed") {
      expect(outcome.survivors).toContain(300);
      expect(outcome.survivors).not.toContain(100); // the killable group did die
    }
  });

  // Round-2 #3: the group LEADER exited between the ps snapshot and captureLeader
  // (status='missing'), but a non-leader member is still alive under that pgid.
  // The old code dropped the pgid entirely -> reapProcessTree returned
  // `confirmed` while the group survived. A raw signal-0 probe must keep it
  // `unresolved` until it is proven gone.
  it("keeps a leaderless-but-alive group unresolved instead of falsely confirming (round-2 #3)", async () => {
    // The escaped group 300's leader (pid 300) is NOT alive, but member 200 is
    // still running under pgid 300. Only the direct group 100 has a live leader.
    const world = fakeWorld({
      alive: [100],
      coopLethal: true, // group 100 dies on the cooperative signal
      snapshots: [
        [
          { pid: 100, ppid: 1, pgid: 100 },
          { pid: 200, ppid: 100, pgid: 300 }, // member of pgid 300; leader 300 gone
        ],
      ],
    });
    const liveGroups = new Set([300]); // raw probe still sees 300 alive
    const outcome = await reapProcessTree({
      rootPid: 100,
      groups: world.groups,
      tree: world.tree,
      now: world.now,
      sleep: world.sleep,
      graceMs: 10,
      deadlineMs: 40,
      probeIntervalMs: 5,
      probeGroupAlive: (pgid) => liveGroups.has(pgid),
    });
    expect(outcome.state).toBe("unconfirmed");
    if (outcome.state === "unconfirmed") {
      expect(outcome.survivors).toEqual([]); // 100 died; 300 was never signalled
      expect(outcome.unresolved.map((u) => u.pgid)).toContain(300);
      expect(outcome.unresolved.find((u) => u.pgid === 300)?.reason).toBe(
        "leader_exited_group_alive",
      );
    }
  });

  // Round-4 #2: the fixed-point rescan discovers descendants from the numeric
  // rootPid. If the root exits and its PID is REUSED mid-deadline, a later
  // snapshot shows an UNRELATED process tree under the same pid — the rescan must
  // NOT enroll and signal that impostor's descendant groups. A root-identity
  // binding stops new discovery the instant the root's identity differs.
  const ORIG_ROOT: KnownProcessIdentity = {
    status: "known",
    pid: 100,
    platform: "linux",
    source: "procfs_stat",
    startToken: "linux:orig-100",
    processGroupId: 100,
  };
  // Root re-verify reader (used ONLY by reapProcessTree's root check, distinct
  // from the group service's identity): the first observation is the original
  // root; every subsequent observation is a different process that reused pid 100.
  function reusingRootChecker(): ProcessIdentityReader {
    let reads = 0;
    return {
      read(pid: number): ProcessIdentity {
        if (pid !== 100) return { status: "missing", pid, platform: "linux" };
        reads += 1;
        return {
          status: "known",
          pid: 100,
          platform: "linux",
          source: "procfs_stat",
          startToken: reads <= 1 ? "linux:orig-100" : "linux:impostor-100",
          processGroupId: 100,
        };
      },
      self: () => ({ status: "missing", pid: 1, platform: "linux" }),
    };
  }

  it.each([true, false])(
    "stops following a reused root PID only with a recorded identity (bound %s)",
    async (bound) => {
      // The later snapshot adds 500 to a different process with the same pid.
      const world = fakeWorld({
        alive: [100, 300, 500],
        snapshots: [
          [
            { pid: 100, ppid: 1, pgid: 100 },
            { pid: 200, ppid: 100, pgid: 100 },
            { pid: 300, ppid: 200, pgid: 300 },
          ],
          [
            { pid: 100, ppid: 1, pgid: 100 },
            { pid: 500, ppid: 100, pgid: 500 },
          ],
          [
            { pid: 100, ppid: 1, pgid: 100 },
            { pid: 500, ppid: 100, pgid: 500 },
          ],
        ],
      });
      const outcome = await reapProcessTree({
        rootPid: 100,
        ...(bound ? { rootIdentity: ORIG_ROOT } : {}),
        identity: reusingRootChecker(),
        groups: world.groups,
        tree: world.tree,
        now: world.now,
        sleep: world.sleep,
        graceMs: 100,
        cooperativeSignal: "SIGTERM",
        probeIntervalMs: 50,
      });
      expect(outcome.state).toBe("confirmed");
      // The originally-valid tree was reaped to death...
      expect(world.isAlive(100)).toBe(false);
      expect(world.isAlive(300)).toBe(false);
      expect(world.signals.some((s) => s.pgid === 500)).toBe(!bound);
      expect(world.isAlive(500)).toBe(bound);
    },
  );
});

describe("resolveKillTreeStrategy", () => {
  it("dispatches win32 to taskkill and every POSIX platform to process groups", () => {
    expect(resolveKillTreeStrategy("win32")).toBe("windows_taskkill");
    expect(resolveKillTreeStrategy("linux")).toBe("posix_process_group");
    expect(resolveKillTreeStrategy("darwin")).toBe("posix_process_group");
    // An unknown platform keeps the POSIX default (no outcome special-casing).
    expect(resolveKillTreeStrategy("freebsd")).toBe("posix_process_group");
  });
});

describe("killWindowsProcessTree", () => {
  const run =
    (status: number | null, stderr = "") =>
    (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      return { status, stdout: "", stderr };
    };
  let calls: Array<{ cmd: string; args: string[] }> = [];

  it("invokes taskkill /PID <pid> /T /F from System32 and reports killed on exit 0", () => {
    calls = [];
    vi.stubEnv("SystemRoot", "D:\\Fixture");
    try {
      const result = killWindowsProcessTree(4242, run(0), () => true);
      expect(result).toEqual({ status: "killed", pid: 4242 });
      expect(calls).toEqual([
        { cmd: "D:\\Fixture\\System32\\taskkill.exe", args: ["/PID", "4242", "/T", "/F"] },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports not_found only when the root is absent before taskkill", () => {
    calls = [];
    expect(killWindowsProcessTree(4242, run(0), () => false)).toEqual({
      status: "not_found",
      pid: 4242,
    });
    expect(calls).toHaveLength(0);
  });

  it.each([128, 255])(
    "uses the live root postcondition after aggregate taskkill exit %i",
    (status) => {
      calls = [];
      const probes = [true, false];
      expect(killWindowsProcessTree(4242, run(status), () => probes.shift() ?? false)).toEqual({
        status: "killed",
        pid: 4242,
      });

      const failed = killWindowsProcessTree(4242, run(status), () => true);
      expect(failed.status).toBe("failed");
      expect(failed.status === "failed" && failed.detail).toContain(`taskkill exited ${status}`);
    },
  );

  it("reports failed with detail on any other live-root exit and on a thrown spawn", () => {
    calls = [];
    const failed = killWindowsProcessTree(4242, run(1, "Access is denied."), () => true);
    expect(failed.status).toBe("failed");
    expect(failed.status === "failed" && failed.detail).toContain("Access is denied.");
    const thrown = killWindowsProcessTree(
      4242,
      () => {
        throw new Error("spawn blew up");
      },
      () => true,
    );
    expect(thrown).toEqual({ status: "failed", pid: 4242, detail: "spawn blew up" });
  });

  it("refuses an invalid pid without ever spawning", () => {
    calls = [];
    expect(killWindowsProcessTree(0, run(0)).status).toBe("failed");
    expect(killWindowsProcessTree(-5, run(0)).status).toBe("failed");
    expect(calls).toHaveLength(0);
  });
});

describe("reapProcessTree on win32 (taskkill leg)", () => {
  /** Poisoned POSIX machinery: the win32 leg must never touch ps or pgids. */
  const poisonedTree: ProcessTreeReader = {
    snapshot: () => {
      throw new Error("the win32 reap must not read the POSIX process table");
    },
  };

  function windowsWorld(opts: { probesUntilDead: number | "never"; killStatus?: number }) {
    let t = 0;
    let probes = 0;
    const kills: number[] = [];
    return {
      kills,
      now: () => t,
      sleep: (ms: number) => {
        t += ms;
        return Promise.resolve();
      },
      probePidAlive: (_pid: number) => {
        probes += 1;
        if (opts.probesUntilDead === "never") return true;
        return probes <= opts.probesUntilDead;
      },
      windowsKillTree: (pid: number) => {
        kills.push(pid);
        const status = opts.killStatus ?? 0;
        if (status === 0) return { status: "killed" as const, pid };
        return { status: "failed" as const, pid, detail: `taskkill exited ${status}` };
      },
    };
  }

  it("kills the tree once and settles as the typed no-death-proof disclosure, never confirmed", async () => {
    const world = windowsWorld({ probesUntilDead: 2 });
    const outcome = await reapProcessTree({
      rootPid: 4242,
      platform: "win32",
      tree: poisonedTree,
      ...world,
    });
    expect(world.kills).toEqual([4242]);
    // D21: the absent mechanism (no group ESRCH probe on Windows) is a typed
    // disclosure on the outcome — the reap must NOT overclaim `confirmed`.
    expect(outcome).toEqual({
      state: "unconfirmed",
      survivors: [],
      unresolved: [{ pgid: 4242, reason: WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE }],
    });
  });

  it("reports the root as a SURVIVOR when it outlives the bounded deadline", async () => {
    const world = windowsWorld({ probesUntilDead: "never" });
    const outcome = await reapProcessTree({
      rootPid: 4242,
      platform: "win32",
      tree: poisonedTree,
      graceMs: 100,
      deadlineMs: 500,
      probeIntervalMs: 50,
      ...world,
    });
    expect(world.kills).toEqual([4242]);
    expect(world.now()).toBe(500);
    expect(outcome).toEqual({ state: "unconfirmed", survivors: [4242], unresolved: [] });
  });

  it("reports the root as a survivor immediately when taskkill itself failed", async () => {
    const world = windowsWorld({ probesUntilDead: "never", killStatus: 1 });
    const outcome = await reapProcessTree({
      rootPid: 4242,
      platform: "win32",
      tree: poisonedTree,
      ...world,
    });
    expect(world.kills).toEqual([4242]);
    expect(world.now()).toBe(0);
    expect(outcome).toEqual({ state: "unconfirmed", survivors: [4242], unresolved: [] });
  });

  it("never issues a kill for a root that already probes dead (PID-reuse guard)", async () => {
    const world = windowsWorld({ probesUntilDead: 0 });
    const outcome = await reapProcessTree({
      rootPid: 4242,
      platform: "win32",
      tree: poisonedTree,
      ...world,
    });
    expect(world.kills).toEqual([]);
    expect(outcome.state).toBe("unconfirmed");
  });

  it("POSIX platforms never dispatch to the taskkill leg", async () => {
    let windowsKills = 0;
    const emptyTree: ProcessTreeReader = { snapshot: () => [] };
    const outcome = await reapProcessTree({
      rootPid: 4242,
      platform: "linux",
      tree: emptyTree,
      windowsKillTree: (pid: number) => {
        windowsKills += 1;
        return { status: "killed", pid };
      },
      probeGroupAlive: () => false,
    });
    expect(windowsKills).toBe(0);
    expect(outcome.state).toBe("confirmed");
  });
});

describe("processGroupServiceWithWindowsSupport", () => {
  it("is the ordinary process-group service off win32", async () => {
    expect(processGroupServiceWithWindowsSupport("linux").captureLeader(process.pid)).toEqual(
      new ProcessGroupService({ platform: "linux" }).captureLeader(process.pid),
    );
    if (process.platform === "win32") return;
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},5000)"], {
      detached: true,
      stdio: "ignore",
    });
    await once(child, "spawn");
    const closed = once(child, "close");
    try {
      expect(processGroupServiceWithWindowsSupport().captureLeader(child.pid!)).toMatchObject({
        status: "known",
        handle: { pgid: child.pid, leader: { pid: child.pid, platform: process.platform } },
      });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    }
  });

  it("captures a real win32 leader on Windows and stays unprovable elsewhere", () => {
    // The live proof of the birth-time reader: on Windows it must resolve this
    // very process; on any other host the reader cannot run, so identity stays
    // unprovable and nothing is ever signalled.
    const capture = processGroupServiceWithWindowsSupport("win32").captureLeader(process.pid);
    if (process.platform !== "win32") {
      expect(capture.status).toBe("unknown");
      return;
    }
    expect(capture).toMatchObject({
      status: "known",
      handle: {
        pgid: process.pid,
        leader: { platform: "win32", source: "win32_process_times", pid: process.pid },
      },
    });
    if (capture.status !== "known") throw new Error("unreachable");
    // A birth token, not the pid dressed up as one.
    expect(capture.handle.leader.startToken).not.toBe(`win32:${process.pid}`);
  });
});
