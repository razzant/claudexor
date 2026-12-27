import { once } from "node:events";
import { identify, endIdentified, publishedPid } from "./test-support/process-fixtures.js";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DARWIN_COMPLETENESS_LIMIT,
  ScopeReaper,
  reapScopeMembers,
  type ScopeReapOptions,
} from "./process-scope-census.js";
import {
  LINUX_CONCURRENCY,
  createLinuxScopeCensusReader,
  createScopeCensusReader,
  darwinLineCarriesMarker,
  environCarriesMarker,
  parseDarwinCensusLine,
  type ScopeCensusReader,
  type ScopeCensusResult,
} from "./process-scope-readers.js";
import { mintRunScopeMarker } from "./process-scope.js";
import {
  capturedCandidates,
  createProcessTableReader,
  descendantProcessRows,
  type CapturedProcess,
  type ProcessTableReader,
  type ProcessTableRow,
} from "./process-table.js";
import {
  createAsyncProcessIdentityReader,
  type AsyncProcessIdentityReader,
  type KnownProcessIdentity,
  type ProcessIdentity,
} from "./process-identity.js";

const A = mintRunScopeMarker();
const B = mintRunScopeMarker();

/** A `/proc/<pid>/stat` with the state of the main thread and the number of threads left as
 * `told`: "Z 1" of a process that ended as a whole. */
const statText = (pid: number, told: string): string => {
  const [state, threads] = told.split(" ");
  return `${pid} (a) b) ${state} 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 ${threads} 0 1 0 0 0\n`;
};

/**
 * Deterministic fake kernel: processes carry a marker and a birth token; the
 * census and identity readers answer from it; signals are recorded and
 * SIGKILL (or a cooperative TERM when `coopLethal`) removes a process.
 */
function fakeWorld(opts: {
  procs: Array<{ pid: number; marker: string; token?: string }>;
  immortal?: number[];
  coopLethal?: boolean;
  identityUnreadable?: number[];
  membershipUnreadable?: number[];
  censusFailure?: string;
  /** Processes born when the clock passes `at`. */
  forks?: Array<{ at: number; pid: number; marker: string }>;
  /** Processes that move to a new process group (`setsid`) on TERM and survive it. */
  regroupOnTerm?: number[];
  /** Processes that move to a new process group while their membership is confirmed. */
  regroupOnConfirm?: number[];
}) {
  const alive = new Map(
    opts.procs.map((p) => [
      p.pid,
      { marker: p.marker, token: `linux:${p.token ?? p.pid}`, pgid: p.pid },
    ]),
  );
  const immortal = new Set(opts.immortal ?? []);
  const identityUnreadable = new Set(opts.identityUnreadable ?? []);
  const membershipUnreadable = new Set(opts.membershipUnreadable ?? []);
  const regroupOnTerm = new Set(opts.regroupOnTerm ?? []);
  const regroupOnConfirm = new Set(opts.regroupOnConfirm ?? []);
  const forks = [...(opts.forks ?? [])];
  const signals: Array<{ pid: number; signal: string }> = [];
  let t = 0;
  let censuses = 0;
  let firstKill: number | undefined;
  const census: ScopeCensusReader = {
    async census(markers): Promise<ScopeCensusResult> {
      censuses += 1;
      if (opts.censusFailure) return { status: "failed", reason: opts.censusFailure };
      const members = new Map<string, number[]>();
      for (const marker of markers) {
        members.set(
          marker,
          [...alive].filter(([, p]) => p.marker === marker).map(([pid]) => pid),
        );
      }
      return { status: "ok", members, unreadable: 0 };
    },
    async confirm(pid, marker) {
      if (membershipUnreadable.has(pid)) return null;
      const proc = alive.get(pid);
      if (proc && regroupOnConfirm.has(pid)) proc.pgid = pid + 90_000;
      return proc ? proc.marker === marker : false;
    },
  };
  const identity: AsyncProcessIdentityReader = {
    async read(pid): Promise<ProcessIdentity> {
      if (identityUnreadable.has(pid))
        return { status: "unknown", pid, platform: "linux", reason: "permission_denied" };
      const proc = alive.get(pid);
      if (!proc) return { status: "missing", pid, platform: "linux" };
      return {
        status: "known",
        pid,
        platform: "linux",
        source: "procfs_stat",
        startToken: proc.token,
        processGroupId: proc.pgid,
      };
    },
  };
  return {
    census,
    identity,
    signals,
    signal: (pid: number, signal: NodeJS.Signals) => {
      signals.push({ pid, signal });
      if (signal === "SIGKILL") firstKill ??= t;
      const proc = alive.get(pid);
      if (!proc) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      if (signal === "SIGTERM" && regroupOnTerm.has(pid)) proc.pgid = pid + 90_000;
      const lethal = signal === "SIGKILL" || (opts.coopLethal && signal === "SIGTERM");
      if (lethal && !immortal.has(pid)) alive.delete(pid);
    },
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
      for (const fork of forks.splice(0)) {
        if (fork.at <= t)
          alive.set(fork.pid, { marker: fork.marker, token: `linux:${fork.pid}`, pgid: fork.pid });
        else forks.push(fork);
      }
    },
    isAlive: (pid: number) => alive.has(pid),
    censuses: () => censuses,
    firstKill: () => firstKill,
  };
}

function reapWith(world: ReturnType<typeof fakeWorld>, marker: string, extra = {}) {
  return new ScopeReaper().reap({
    marker,
    census: world.census,
    identity: world.identity,
    signal: world.signal,
    now: world.now,
    sleep: world.sleep,
    graceMs: 1_000,
    deadlineMs: 3_000,
    probeIntervalMs: 250,
    excludePids: [1, 4242],
    platform: "linux",
    ...extra,
  });
}

describe("census line matchers", () => {
  it("extracts the pid and matches only a whole NAME=1 token in a ps -E line", () => {
    const line = `  4711 /bin/sleep 30 PATH=/usr/bin ${A}=1 HOME=/x`;
    expect(parseDarwinCensusLine(line, [A])).toBe(4711);
    expect(darwinLineCarriesMarker(line, A)).toBe(true);
    expect(darwinLineCarriesMarker(line, B)).toBe(false);
    expect(darwinLineCarriesMarker(`4711 x ${A}=10 y`, A)).toBe(false);
    expect(darwinLineCarriesMarker(`4711 x X${A}=1 y`, A)).toBe(false);
    expect(darwinLineCarriesMarker(`4711 ${A}=1`, A)).toBe(true);
    expect(parseDarwinCensusLine("garbage", [A])).toBeNull();
  });

  it("matches the exact NUL-delimited environ entry only", () => {
    expect(environCarriesMarker(`PATH=/usr/bin\0${A}=1\0HOME=/x\0`, A)).toBe(true);
    expect(environCarriesMarker(`${A}=10\0`, A)).toBe(false);
    expect(environCarriesMarker(`X${A}=1\0`, A)).toBe(false);
    expect(environCarriesMarker(``, A)).toBe(false);
  });

  it("linux census reads every numeric /proc entry with the exact entry match and counts unreadable ones", async () => {
    const files = new Map<string, string>([
      [`/proc/10/environ`, `${A}=1\0PATH=/x\0`],
      [`/proc/11/environ`, `${B}=1\0`],
      [`/proc/12/environ`, `${A}=1`],
    ]);
    const reader = createLinuxScopeCensusReader({
      listProc: async () => ["1", "10", "11", "12", "13", "self", "cpuinfo"],
      readTextFile: async (path) => {
        if (path === "/proc/1/environ")
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        if (path === "/proc/13/environ") throw Object.assign(new Error("gone"), { code: "ENOENT" });
        const text = files.get(path);
        if (text === undefined) throw Object.assign(new Error("gone"), { code: "ENOENT" });
        return text;
      },
      // Hermetic uid facts: the unreadable pid 1 belongs to this test's uid,
      // whatever the host's real /proc says (Linux CI runs as uid 1001 while
      // its /proc/1 is root's; macOS has no /proc at all).
      statUid: async (pid) => (pid === 1 ? 1_000 : null),
      selfUid: 1_000,
    });
    const result = await reader.census([A, B]);
    expect(result).toEqual({
      status: "ok",
      members: new Map([
        [A, [10, 12]],
        [B, [11]],
      ]),
      unreadable: 1,
    });
    expect(await reader.confirm(10, A)).toBe(true);
    expect(await reader.confirm(11, A)).toBe(false);
    expect(await reader.confirm(13, A)).toBe(false);
    expect(await reader.confirm(1, A)).toBeNull();
  });
});

describe("reapScopeMembers (fake kernel)", () => {
  it("ends every member on the cooperative signal and settles with their birth tokens", async () => {
    const world = fakeWorld({
      procs: [
        { pid: 100, marker: A, token: "7" },
        { pid: 200, marker: A, token: "8" },
      ],
      coopLethal: true,
    });
    const outcome = await reapWith(world, A);
    expect(outcome.settled).toBe(true);
    expect(outcome.census).toBe("ok");
    expect(outcome.coverage).toBe("marker");
    expect(outcome.ended).toEqual([
      { pid: 100, startToken: "linux:7" },
      { pid: 200, startToken: "linux:8" },
    ]);
    expect(outcome.survivors).toEqual([]);
    expect(world.signals.every((s) => s.signal === "SIGTERM")).toBe(true);
  });

  it("escalates to SIGKILL after the grace and then proves the member gone", async () => {
    const world = fakeWorld({ procs: [{ pid: 100, marker: A }] });
    const outcome = await reapWith(world, A);
    expect(outcome.settled).toBe(true);
    expect(outcome.ended.map((m) => m.pid)).toEqual([100]);
    expect(world.signals.map((s) => s.signal)).toEqual(["SIGTERM", "SIGKILL"]);
    expect(world.firstKill()).toBe(1000);
  });

  it("reports an immortal member as a SURVIVOR instead of declaring the scope clean", async () => {
    const world = fakeWorld({ procs: [{ pid: 100, marker: A }], immortal: [100] });
    const outcome = await reapWith(world, A);
    expect(outcome.settled).toBe(false);
    expect(outcome.survivors).toEqual([{ pid: 100, startToken: "linux:100" }]);
    expect(outcome.ended).toEqual([]);
    expect(outcome.durationMs).toBeGreaterThanOrEqual(3_000);
  });

  it("a member that leaves its process group on TERM stays the same process: KILL, then proven gone", async () => {
    // setsid/setpgid changes the group, never the pid or its kernel birth.
    const world = fakeWorld({ procs: [{ pid: 100, marker: A }], regroupOnTerm: [100] });
    const outcome = await reapWith(world, A);
    expect(world.signals.map((s) => s.signal)).toEqual(["SIGTERM", "SIGKILL"]);
    expect(world.isAlive(100)).toBe(false);
    expect(outcome.ended).toEqual([{ pid: 100, startToken: "linux:100" }]);
    expect(outcome.settled).toBe(true);
  });

  it("a regrouped member that survives every signal is a SURVIVOR, never ended or settled", async () => {
    const world = fakeWorld({
      procs: [{ pid: 100, marker: A }],
      regroupOnTerm: [100],
      immortal: [100],
    });
    const outcome = await reapWith(world, A);
    expect(world.isAlive(100)).toBe(true);
    expect(outcome.survivors).toEqual([{ pid: 100, startToken: "linux:100" }]);
    expect(outcome.ended).toEqual([]);
    expect(outcome.settled).toBe(false);
  });

  it("identity bracket: a member that changes group between its two birth reads is still admitted", async () => {
    const world = fakeWorld({
      procs: [{ pid: 100, marker: A }],
      regroupOnConfirm: [100],
      coopLethal: true,
    });
    const outcome = await reapWith(world, A);
    expect(world.signals).toEqual([{ pid: 100, signal: "SIGTERM" }]);
    expect(world.isAlive(100)).toBe(false);
    expect(outcome.ended).toEqual([{ pid: 100, startToken: "linux:100" }]);
    expect(outcome.settled).toBe(true);
  });

  it("never signals a member whose identity is unreadable and reports it separately", async () => {
    const world = fakeWorld({
      procs: [
        { pid: 100, marker: A },
        { pid: 101, marker: A },
      ],
      identityUnreadable: [101],
      coopLethal: true,
    });
    const outcome = await reapWith(world, A);
    expect(outcome.settled).toBe(false);
    expect(outcome.unreadable).toEqual([
      { pid: 101, reason: "identity_permission_denied", confirmed: true },
    ]);
    expect(outcome.ended.map((m) => m.pid)).toEqual([100]);
    expect(world.signals.some((s) => s.pid === 101)).toBe(false);
  });

  it("never signals a member whose membership cannot be re-read before the signal", async () => {
    const world = fakeWorld({ procs: [{ pid: 100, marker: A }], membershipUnreadable: [100] });
    const outcome = await reapWith(world, A);
    expect(outcome.unreadable).toEqual([{ pid: 100, reason: "membership_unreadable" }]);
    expect(world.signals).toEqual([]);
    expect(outcome.settled).toBe(false);
  });

  it("a census failure is UNKNOWN: nothing is signalled and the scope is not settled", async () => {
    const world = fakeWorld({ procs: [{ pid: 100, marker: A }], censusFailure: "ps exceeded" });
    const outcome = await reapWith(world, A);
    expect(outcome.census).toBe("failed");
    expect(outcome.censusFailure).toBe("ps exceeded");
    expect(outcome.settled).toBe(false);
    expect(world.signals).toEqual([]);
    expect(world.isAlive(100)).toBe(true);
  });

  it("an empty census of a healthy table settles cleanly ('already gone' is not 'ended')", async () => {
    const world = fakeWorld({ procs: [{ pid: 300, marker: B }] });
    const outcome = await reapWith(world, A);
    expect(outcome).toMatchObject({
      settled: true,
      coverage: "marker",
      ended: [],
      survivors: [],
      unreadable: [],
    });
    expect(world.signals).toEqual([]);
  });

  it("catches a member that forked during the grace through the bounded rescan", async () => {
    const world = fakeWorld({
      procs: [{ pid: 100, marker: A }],
      forks: [{ at: 500, pid: 150, marker: A }],
    });
    const outcome = await reapWith(world, A);
    expect(outcome.settled).toBe(true);
    expect(outcome.ended.map((m) => m.pid).sort()).toEqual([100, 150]);
    expect(world.isAlive(150)).toBe(false);
  });

  it("spares a concurrent scope's members and the excluded pids", async () => {
    const world = fakeWorld({
      procs: [
        { pid: 100, marker: A },
        { pid: 300, marker: B },
        { pid: 1, marker: A },
        { pid: 4242, marker: A },
      ],
      coopLethal: true,
    });
    const outcome = await reapWith(world, A);
    expect(outcome.ended.map((m) => m.pid)).toEqual([100]);
    expect(world.isAlive(300)).toBe(true);
    expect(world.isAlive(1)).toBe(true);
    expect(world.isAlive(4242)).toBe(true);
    expect(world.signals.map((s) => s.pid)).toEqual([100]);
    // The other scope is reachable through its own marker.
    const other = await reapWith(world, B);
    expect(other.ended.map((m) => m.pid)).toEqual([300]);
  });

  it("identity bracket: a pid reused between the census and the signal is never signalled; an unchanged identity is accepted", async () => {
    const replaced = fakeWorld({
      procs: [{ pid: 100, marker: A, token: "old" }],
      coopLethal: true,
    });
    const trace: string[] = [];
    const confirm = replaced.census.confirm;
    let token = "linux:old";
    replaced.census.confirm = async (pid, marker) => {
      const member = await confirm(pid, marker);
      trace.push("confirm");
      token = "linux:new";
      return member;
    };
    replaced.identity.read = async (pid) => {
      trace.push(token);
      return {
        status: "known",
        pid,
        platform: "linux",
        source: "procfs_stat",
        startToken: token,
        processGroupId: pid,
      };
    };
    const outcome = await reapWith(replaced, A);
    expect(trace).toEqual(["linux:old", "confirm", "linux:new"]);
    expect(replaced.signals).toEqual([]);
    expect(outcome.ended).toEqual([]);
    // Unchanged identity across the bracket: accepted and ended as before.
    const steady = fakeWorld({ procs: [{ pid: 100, marker: A, token: "7" }], coopLethal: true });
    const accepted = await reapWith(steady, A);
    expect(accepted.ended).toEqual([{ pid: 100, startToken: "linux:7" }]);
  });

  it("shares one scan and its settlement recheck between concurrent reaps of a marker", async () => {
    const world = fakeWorld({ procs: [{ pid: 100, marker: A }], coopLethal: true });
    const reaper = new ScopeReaper();
    const opts = {
      marker: A,
      census: world.census,
      identity: world.identity,
      signal: world.signal,
      now: world.now,
      sleep: world.sleep,
      graceMs: 1_000,
      probeIntervalMs: 250,
      platform: "linux",
    };
    const concurrent = [reaper.reap(opts), reaper.reap(opts)];
    expect(world.censuses()).toBe(1);
    const [one, two] = await Promise.all(concurrent);
    expect(world.censuses()).toBe(2);
    expect(one).toBe(two);
    expect(world.signals.filter((s) => s.pid === 100 && s.signal === "SIGTERM")).toHaveLength(1);
    // A later request after settlement starts a fresh ladder.
    const three = await reaper.reap(opts);
    expect(three).not.toBe(one);
    expect(world.censuses()).toBe(3);
  });

  it("completeness: complete only with a readable census on a non-darwin host; not provable on darwin, on failure, and without a census", async () => {
    const clean = fakeWorld({ procs: [], coopLethal: true });
    const linux = await reapWith(clean, A);
    expect(linux.settled).toBe(true);
    expect(linux.completeness).toBe("complete");
    const darwin = await reapWith(clean, A, { platform: "darwin" });
    expect(darwin.settled).toBe(true); // settled, but...
    expect(darwin.completeness).toBe("not_provable");
    expect(darwin.completenessReason).toMatch(/SIP|platform-binary/);
    const failed = await reapWith(fakeWorld({ procs: [], censusFailure: "ps exceeded" }), A);
    expect(failed.completeness).toBe("not_provable");
    expect(failed.completenessReason).toMatch(/census failed/);
    const win = await new ScopeReaper().reap({ marker: A, platform: "win32" });
    expect(win.completeness).toBe("not_provable");
  });

  it("refuses a name outside the grammar before touching any process", async () => {
    const world = fakeWorld({ procs: [] });
    await expect(
      reapScopeMembers({
        marker: "NOT_A_MARKER",
        platform: "linux",
        census: world.census,
        identity: world.identity,
        signal: world.signal,
      }),
    ).rejects.toThrow(/grammar/);
    expect(world.censuses()).toBe(0);
    expect(world.signals).toEqual([]);
  });

  it("win32 has no environment census: coverage tree_only, disclosed, never a failure", async () => {
    const outcome = await new ScopeReaper().reap({ marker: A, platform: "win32" });
    expect(outcome).toMatchObject({
      coverage: "tree_only",
      census: "unsupported",
      settled: false,
      ended: [],
      survivors: [],
      unreadable: [],
    });
    expect(createScopeCensusReader("win32")).toBeNull();
  });
});

/**
 * Fake table for the RECORDED sources: processes whose environment is
 * invisible (platform binaries on macOS) and are reachable only by the
 * (pid, pgid, birth) rows the daemon captured. The marker census sees nothing.
 */
function tableWorld(opts: {
  rows: ProcessTableRow[];
  immortal?: number[];
  coopLethal?: boolean;
  unreadable?: number[];
  snapshotFails?: boolean;
}) {
  const rows = new Map(opts.rows.map((row) => [row.pid, { ...row }]));
  const immortal = new Set(opts.immortal ?? []);
  const unreadable = new Set(opts.unreadable ?? []);
  const signals: Array<{ pid: number; signal: string }> = [];
  let t = 0;
  const table: ProcessTableReader = {
    async snapshot() {
      return opts.snapshotFails ? null : [...rows.values()];
    },
    async row(pid) {
      if (unreadable.has(pid)) return "unreadable";
      return rows.get(pid) ?? null;
    },
  };
  const emptyCensus: ScopeCensusReader = {
    async census(markers) {
      return { status: "ok", members: new Map(markers.map((m) => [m, []])), unreadable: 0 };
    },
    async confirm() {
      return false;
    },
  };
  // Given to every reap of this world: left out, the reader of the machine the test runs on would
  // be asked instead, and on Linux that one looks these made-up pids up in the real `/proc`.
  const identity: AsyncProcessIdentityReader = {
    read: async (pid) => {
      throw new Error(`pid ${pid} is told by the table alone`);
    },
  };
  return {
    table,
    census: emptyCensus,
    identity,
    signals,
    signal: (pid: number, signal: NodeJS.Signals) => {
      signals.push({ pid, signal });
      if (!rows.has(pid)) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      const lethal = signal === "SIGKILL" || (opts.coopLethal && signal === "SIGTERM");
      if (lethal && !immortal.has(pid)) rows.delete(pid);
    },
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    isAlive: (pid: number) => rows.has(pid),
  };
}

const T0 = "Mon Oct 12 14:00:00 2026";
const T1 = "Mon Oct 12 14:00:05 2026";
const T2 = "Mon Oct 12 14:00:09 2026";
const EARLIER = "Mon Oct 12 13:00:00 2026";

function reapCaptured(
  world: ReturnType<typeof tableWorld>,
  captured: CapturedProcess[],
  scopeStart: string | null = T0,
  settledAt?: string,
  extra: Partial<ScopeReapOptions> = {},
) {
  return new ScopeReaper().reap({
    marker: A,
    census: world.census,
    identity: world.identity,
    table: world.table,
    captured,
    scopeStart,
    settledAt,
    signal: world.signal,
    now: world.now,
    sleep: world.sleep,
    graceMs: 1_000,
    deadlineMs: 3_000,
    probeIntervalMs: 250,
    excludePids: [1, 4242],
    platform: "darwin",
    ...extra,
  });
}

describe("one look instead of a reap", () => {
  it("lists what is alive after a single scan, measures and signals nothing, and never joins a reap", async () => {
    const world = fakeWorld({ procs: [{ pid: 10, marker: A }], immortal: [10] });
    const row: ProcessTableRow = { pid: 20, ppid: 1, pgid: 20, birth: "x" };
    // Another process got the number of a recorded group whose leader has no known birth.
    const reused: ProcessTableRow = { pid: 40, ppid: 1, pgid: 40, birth: "x" };
    const leader = (token: string) =>
      ({
        status: "known",
        pid: 40,
        platform: "linux",
        source: "procfs_stat",
        startToken: `linux:${token}`,
        processGroupId: 40,
      }) as const;
    let confirms = 0;
    let tableRows = 0;
    const reaper = new ScopeReaper();
    const look = (marker: string, captured: CapturedProcess[]) =>
      reaper.reap({
        marker,
        captured,
        rootGroups: [{ pgid: 40, leaderPid: 40, leaderBirth: null, leaderIdentity: leader("1") }],
        lookOnly: true,
        census: {
          ...world.census,
          confirm: async () => {
            confirms += 1;
            return true;
          },
        },
        identity: {
          read: async (pid) => {
            if (pid !== 40) throw new Error("a look measures no member");
            return leader("2");
          },
        },
        table: {
          snapshot: async () => [row, reused],
          row: async () => {
            tableRows += 1;
            return row;
          },
        },
        signal: () => {
          throw new Error("a look signals nobody");
        },
        platform: "linux",
        sleep: async () => {
          throw new Error("a look waits for nobody");
        },
      });
    // A reap of the same scope is under way: its answer is not the look's.
    const reap = reaper.reap({
      marker: A,
      census: world.census,
      identity: world.identity,
      signal: world.signal,
      sleep: world.sleep,
      now: world.now,
      platform: "linux",
    });
    const seen = await look(A, [{ pid: 20, pgid: 20, birth: "x" }]);
    expect(seen).toMatchObject({ settled: false, incomplete: false, survivors: [], ended: [] });
    expect(seen.unreadable.map((u) => u.pid)).toEqual([10, 20]);
    expect((await reap).survivors.map((m) => m.pid)).toEqual([10]);
    // Nothing alive: that is an answer too, and here it is the whole of it.
    expect(await look(B, [{ pid: 30, pgid: 30, birth: "x" }])).toMatchObject({
      settled: true,
      unreadable: [],
      reusedGroups: [40],
    });
    expect([confirms, tableRows]).toEqual([0, 0]);
  });
});

describe("capturedCandidates (DIRECTIVE 1 rule 2, pure)", () => {
  // Harness root 100 (own group), its setsid shell 200 (pgid 200), the shell's
  // child 210 (pgid 200). Captured while the chain was intact.
  const captured: CapturedProcess[] = [
    { pid: 100, pgid: 100, birth: T0 },
    { pid: 200, pgid: 200, birth: T1 },
    { pid: 210, pgid: 200, birth: T1 },
  ];

  it("ends a leaderless group member by recorded group: the orphaned child of a dead shell", () => {
    // The shell (200) was killed by the model; 210 was reparented to pid 1 and
    // kept pgid 200. Nothing owns pid 200 now.
    const rows: ProcessTableRow[] = [{ pid: 210, ppid: 1, pgid: 200, birth: T1 }];
    const found = capturedCandidates(
      captured.filter((p) => p.pid !== 210),
      rows,
      T0,
    );
    expect(capturedCandidates(captured.slice(0, 1), rows, T0).candidates.size).toBe(0);
    expect([...found.candidates]).toEqual([[210, T1]]);
    expect(found.reusedGroups).toEqual([]);
  });

  it("keeps a leftover's later child but never signals a leaderless group reused after settlement", async () => {
    const settledAt = new Date(Date.parse(T1) + 1_000).toISOString();
    const rows: ProcessTableRow[] = [
      { pid: 210, ppid: 1, pgid: 200, birth: T1 },
      { pid: 230, ppid: 210, pgid: 200, birth: T2 }, // never individually captured
    ];
    const found = capturedCandidates(captured, rows, T0, { settledAt });
    expect([...found.candidates.keys()].sort()).toEqual([210, 230]);
    expect(found.reusedGroups).toEqual([]);
    const leftover = tableWorld({ rows });
    const ended = await reapCaptured(leftover, captured, T0, settledAt);
    expect(ended.ended.map((member) => member.pid).sort()).toEqual([210, 230]);
    expect(leftover.signals).toEqual([
      { pid: 210, signal: "SIGTERM" },
      { pid: 230, signal: "SIGTERM" },
      { pid: 210, signal: "SIGKILL" },
      { pid: 230, signal: "SIGKILL" },
    ]);

    // The old group emptied and its new leader has already exited: only a stranger remains.
    const strangers: ProcessTableRow[] = [{ pid: 300, ppid: 1, pgid: 200, birth: T2 }];
    const reused = capturedCandidates(captured, strangers, T0, { settledAt });
    expect(reused.reusedGroups).toEqual([200]);
    expect(reused.candidates.size).toBe(0);
    const stranger = tableWorld({ rows: strangers });
    const skipped = await reapCaptured(stranger, captured, T0, settledAt);
    expect(skipped.reusedGroups).toEqual([200]);
    expect(skipped.settled).toBe(false);
    expect(skipped.unreadable).toContainEqual({ pid: 300, reason: "group_membership_unproven" });
    expect(stranger.signals).toEqual([]);
    expect(stranger.isAlive(300)).toBe(true);
  });

  it("skips a group whose id is now owned by a process with another birth (pid reused as leader)", () => {
    const rows: ProcessTableRow[] = [
      { pid: 200, ppid: 1, pgid: 200, birth: T2 }, // a stranger reusing pid 200
      { pid: 210, ppid: 1, pgid: 200, birth: T1 },
    ];
    const found = capturedCandidates(captured, rows, T0);
    expect(found.candidates.has(200)).toBe(false);
    expect(found.reusedGroups).toEqual([200]);
    // 210 is still individually captured with its own birth, so it is ended
    // on its own evidence — never through the group.
    expect([...found.candidates]).toEqual([[210, T1]]);
  });

  it("keeps a group whose live leader still has the recorded birth", () => {
    const rows: ProcessTableRow[] = [
      { pid: 200, ppid: 100, pgid: 200, birth: T1 },
      { pid: 210, ppid: 200, pgid: 200, birth: T1 },
      { pid: 220, ppid: 200, pgid: 200, birth: T2 },
    ];
    const found = capturedCandidates(captured, rows, T0);
    expect([...found.candidates.keys()].sort()).toEqual([200, 210, 220]);
    expect(found.reusedGroups).toEqual([]);
  });

  it("another birth at the group id proves the recorded group gone: nothing stays unproven", () => {
    const rows: ProcessTableRow[] = [
      { pid: 200, ppid: 1, pgid: 200, birth: T2 },
      { pid: 300, ppid: 200, pgid: 200, birth: T2 },
    ];
    const found = capturedCandidates(captured, rows, T0);
    expect(found.reusedGroups).toEqual([200]);
    expect(found.unproven).toEqual([]);
    expect(found.candidates.size).toBe(0);
  });

  it("every other skip leaves its possible members unproven and never candidates", () => {
    const fork: ProcessTableRow = { pid: 230, ppid: 1, pgid: 200, birth: T2 };
    // A member older than the scope: it is not ours, the younger uncaptured one could be.
    const older = capturedCandidates(
      captured,
      [
        { pid: 210, ppid: 1, pgid: 200, birth: T1 },
        fork,
        { pid: 7, ppid: 1, pgid: 200, birth: EARLIER },
      ],
      T0,
    );
    expect(older.reusedGroups).toEqual([200]);
    expect(older.unproven).toEqual([230]);
    expect([...older.candidates.keys()]).toEqual([210]);
    // No birth floor at all, then a birth that cannot be read.
    const noFloor = capturedCandidates(
      captured,
      [{ pid: 210, ppid: 1, pgid: 200, birth: T1 }, fork],
      null,
    );
    expect(noFloor.reusedGroups).toEqual([200]);
    expect(noFloor.unproven).toEqual([230]);
    expect([...noFloor.candidates]).toEqual([[210, T1]]);
    const garbled = capturedCandidates(captured, [{ ...fork, birth: "not a date" }], T0);
    expect(garbled.reusedGroups).toEqual([200]);
    expect(garbled.unproven).toEqual([230]);
    // A live leader nobody recorded or measured: the group proves nothing either way.
    const leaderless: CapturedProcess[] = [{ pid: 210, pgid: 200, birth: T1 }];
    const untold = capturedCandidates(
      leaderless,
      [{ pid: 200, ppid: 1, pgid: 200, birth: T1 }, fork],
      T0,
    );
    expect(untold.reusedGroups).toEqual([200]);
    expect(untold.unproven).toEqual([200, 230]);
    expect(untold.candidates.size).toBe(0);
  });

  it("drops an individually captured pid whose birth changed (reused) and a group that emptied", () => {
    const rows: ProcessTableRow[] = [{ pid: 210, ppid: 1, pgid: 999, birth: T2 }];
    const found = capturedCandidates(captured, rows, T0);
    expect(found.candidates.size).toBe(0);
    expect(found.reusedGroups).toEqual([]);
  });
});

describe("root groups known by leader identity (fix round 2 item 10)", () => {
  const T_OPEN = "2026-10-12T14:00:00.000Z";
  const identity = (pid: number, token: string) => ({
    status: "known" as const,
    pid,
    platform: "linux" as const,
    source: "procfs_stat" as const,
    startToken: `linux:${token}`,
    processGroupId: pid,
  });
  it("ends a same-group member of a root that never got an lstart, using the opened_at floor; a reused leader pid skips the group", () => {
    // The root (pid 100) exited within ms; its child 150 stays in pgid 100.
    const rows: ProcessTableRow[] = [
      { pid: 150, ppid: 1, pgid: 100, birth: "Mon Oct 12 17:00:05 2026" },
    ];
    const rootGroups = [
      { pgid: 100, leaderPid: 100, leaderBirth: null, leaderIdentity: identity(100, "100") },
    ];
    const found = capturedCandidates([], rows, null, {
      scopeStartAt: new Date("Mon Oct 12 17:00:00 2026").toISOString(),
      rootGroups,
    });
    expect([...found.candidates.keys()]).toEqual([150]);
    // A live process with pid == 100 that is NOT the spawn-time leader: reused.
    const reusedRows: ProcessTableRow[] = [
      { pid: 100, ppid: 1, pgid: 100, birth: "Mon Oct 12 17:00:09 2026" },
      ...rows,
    ];
    const reused = capturedCandidates([], reusedRows, null, {
      scopeStartAt: new Date("Mon Oct 12 17:00:00 2026").toISOString(),
      rootGroups,
      leaderVerdict: new Map([[100, "different"]]),
    });
    expect(reused.reusedGroups).toEqual([100]);
    expect(reused.candidates.size).toBe(0);
    // The same live leader confirmed as the spawn-time identity: admitted.
    const same = capturedCandidates([], reusedRows, null, {
      scopeStartAt: new Date("Mon Oct 12 17:00:00 2026").toISOString(),
      rootGroups,
      leaderVerdict: new Map([[100, "same"]]),
    });
    expect([...same.candidates.keys()].sort()).toEqual([100, 150]);
    // A leader verdict that could not be told proves nothing: unproven, never admitted.
    const untold = capturedCandidates([], reusedRows, null, {
      scopeStartAt: new Date("Mon Oct 12 17:00:00 2026").toISOString(),
      rootGroups,
      leaderVerdict: new Map([[100, "unknown"]]),
    });
    expect(untold.reusedGroups).toEqual([100]);
    expect(untold.unproven).toEqual([100, 150]);
    expect(untold.candidates.size).toBe(0);
    // Without any floor, groups are still skipped.
    expect(capturedCandidates([], rows, null, { rootGroups }).reusedGroups).toEqual([100]);
    void T_OPEN;
  });

  it("takes a verdict for the process it was measured on, also in a damaged record", () => {
    const damaged = { pgid: 100, leaderPid: 300, leaderBirth: null };
    const found = capturedCandidates([], [{ pid: 300, ppid: 1, pgid: 300, birth: T1 }], T0, {
      rootGroups: [{ ...damaged, leaderIdentity: identity(100, "100") }],
      leaderVerdict: new Map([[100, "same"]]),
    });
    expect([...found.candidates, ...found.recorded]).toEqual([]);
  });

  describe("through the reap", () => {
    const opened = new Date("Mon Oct 12 17:00:00 2026").toISOString();
    const leader = identity(100, "100");
    const rows: ProcessTableRow[] = [
      { pid: 100, ppid: 1, pgid: 100, birth: "Mon Oct 12 17:00:09 2026" },
      { pid: 150, ppid: 100, pgid: 100, birth: "Mon Oct 12 17:00:09 2026" },
    ];
    const reap = (world: ReturnType<typeof tableWorld>, read: ProcessIdentity) =>
      new ScopeReaper().reap({
        marker: A,
        census: world.census,
        table: world.table,
        scopeStartAt: opened,
        rootGroups: [{ pgid: 100, leaderPid: 100, leaderBirth: null, leaderIdentity: leader }],
        identity: { read: async () => read },
        signal: world.signal,
        now: world.now,
        sleep: world.sleep,
        graceMs: 1_000,
        deadlineMs: 3_000,
        probeIntervalMs: 250,
        excludePids: [1, 4242],
        platform: "darwin",
      });

    it("settles past a leader of another birth without touching the new group", async () => {
      const world = tableWorld({ rows });
      const outcome = await reap(world, identity(100, "999"));
      expect(outcome.reusedGroups).toEqual([100]);
      expect(outcome.unreadable).toEqual([]);
      expect(outcome.settled).toBe(true);
      expect(world.signals).toEqual([]);
    });

    it("never settles or signals a group whose leader could not be read", async () => {
      const world = tableWorld({ rows });
      const outcome = await reap(world, {
        status: "unknown",
        pid: 100,
        platform: "linux",
        reason: "helper_failed",
      });
      expect(outcome.reusedGroups).toEqual([100]);
      expect(outcome.unreadable).toEqual([
        { pid: 100, reason: "group_membership_unproven" },
        { pid: 150, reason: "group_membership_unproven" },
      ]);
      expect(outcome.settled).toBe(false);
      expect(world.signals).toEqual([]);
    });

    it("ends a leader that moved away with the group whose id it holds, and nobody of its new group", async () => {
      const stranger = { ...rows[0]!, pid: 700, pgid: 700 };
      const moved = { ...rows[0]!, pgid: 700 };
      const world = tableWorld({ rows: [rows[1]!, moved, stranger], coopLethal: true });
      const outcome = await reap(world, { ...leader, processGroupId: 700 });
      expect(outcome.reusedGroups).toEqual([]);
      expect(world.signals.map((sent) => sent.pid).sort()).toEqual([100, 150]);
      expect(outcome.ended.map((m) => m.pid).sort()).toEqual([100, 150]);
      expect(outcome.settled).toBe(true);

      // Alone, with its group empty: found by its identity, never taken for ended.
      const alone = tableWorld({ rows: [moved], immortal: [100] });
      const kept = await reap(alone, { ...leader, processGroupId: 700 });
      expect(kept.survivors.map((m) => m.pid)).toEqual([100]);
      expect(kept.settled).toBe(false);
      const other = tableWorld({ rows: [moved] });
      expect((await reap(other, identity(100, "999"))).settled).toBe(true);
      expect(other.signals).toEqual([]);
    });
  });
});

describe("reapScopeMembers with recorded sources (fake table)", () => {
  const captured: CapturedProcess[] = [
    { pid: 100, pgid: 100, birth: T0 },
    { pid: 200, pgid: 200, birth: T1 },
  ];

  it("ends an env-invisible orphan through its recorded group and reports marker+capture coverage", async () => {
    const world = tableWorld({
      rows: [{ pid: 210, ppid: 1, pgid: 200, birth: T1 }],
      coopLethal: true,
    });
    const outcome = await reapCaptured(world, captured);
    expect(outcome.coverage).toBe("marker+capture");
    expect(outcome.settled).toBe(true);
    expect(outcome.ended).toEqual([{ pid: 210, startToken: `ps:${T1}` }]);
    expect(world.isAlive(210)).toBe(false);
  });

  it("re-measures the birth immediately before signalling and never signals a reused pid", async () => {
    const world = tableWorld({ rows: [{ pid: 210, ppid: 1, pgid: 200, birth: T1 }] });
    // Swap the pid for a stranger between the snapshot and the signal.
    const snapshot = world.table.snapshot.bind(world.table);
    world.table.snapshot = async () => {
      const rows = await snapshot();
      queueMicrotask(() => {
        world.table.row = async () => ({ pid: 210, ppid: 1, pgid: 210, birth: T2 });
      });
      return rows;
    };
    const outcome = await reapCaptured(world, captured);
    expect(world.signals).toEqual([]);
    expect(outcome.ended).toEqual([]);
    expect(outcome.settled).toBe(true);
  });

  it("escalates a recorded member to SIGKILL and reports an immortal one as a survivor", async () => {
    const world = tableWorld({
      rows: [
        { pid: 210, ppid: 1, pgid: 200, birth: T1 },
        { pid: 220, ppid: 1, pgid: 200, birth: T1 },
      ],
      immortal: [220],
    });
    const outcome = await reapCaptured(world, captured);
    expect(outcome.ended.map((m) => m.pid)).toEqual([210]);
    expect(outcome.survivors).toEqual([{ pid: 220, startToken: `ps:${T1}` }]);
    expect(outcome.settled).toBe(false);
    expect(world.signals.filter((s) => s.pid === 210).map((s) => s.signal)).toEqual([
      "SIGTERM",
      "SIGKILL",
    ]);
  });

  it("an unreadable process table is a census failure: nothing is claimed settled", async () => {
    const world = tableWorld({
      rows: [{ pid: 210, ppid: 1, pgid: 200, birth: T1 }],
      snapshotFails: true,
    });
    const outcome = await reapCaptured(world, captured);
    expect(outcome.census).toBe("failed");
    expect(outcome.censusFailure).toBe("process table unreadable");
    expect(outcome.settled).toBe(false);
    expect(world.signals).toEqual([]);
  });

  it("a positively reused group proves the old one gone and does not hold the scope open", async () => {
    const world = tableWorld({
      rows: [
        { pid: 200, ppid: 1, pgid: 200, birth: T2 },
        { pid: 300, ppid: 200, pgid: 200, birth: T2 },
      ],
    });
    const outcome = await reapCaptured(world, captured);
    expect(outcome.reusedGroups).toEqual([200]);
    expect(world.signals).toEqual([]);
    expect(world.isAlive(300)).toBe(true);
    expect(outcome.unreadable).toEqual([]);
    expect(outcome.settled).toBe(true);
  });

  it("an unproven group member holds the reap open, unsignalled, until a later reap sees it gone", async () => {
    const stranger: ProcessTableRow = { pid: 7, ppid: 1, pgid: 200, birth: EARLIER };
    const maybeOurs: ProcessTableRow = { pid: 230, ppid: 1, pgid: 200, birth: T2 };
    const held = tableWorld({ rows: [stranger, maybeOurs] });
    const outcome = await reapCaptured(held, captured);
    expect(outcome.reusedGroups).toEqual([200]);
    expect(outcome.unreadable).toEqual([{ pid: 230, reason: "group_membership_unproven" }]);
    expect(outcome.survivors).toEqual([]);
    expect(outcome.settled).toBe(false);
    expect(held.signals).toEqual([]);
    expect(held.isAlive(230)).toBe(true);

    const later = await reapCaptured(tableWorld({ rows: [stranger] }), captured);
    expect(later.reusedGroups).toEqual([200]);
    expect(later.unreadable).toEqual([]);
    expect(later.settled).toBe(true);
  });

  it("an unproven member that left during the reap stops holding it open", async () => {
    const world = tableWorld({
      rows: [
        { pid: 7, ppid: 1, pgid: 200, birth: EARLIER },
        { pid: 230, ppid: 1, pgid: 200, birth: T2 },
        { pid: 240, ppid: 1, pgid: 240, birth: T2 },
      ],
      coopLethal: true,
    });
    const snapshot = world.table.snapshot.bind(world.table);
    let reads = 0;
    world.table.snapshot = async () => {
      const rows = await snapshot();
      return reads++ === 0 ? rows : (rows ?? []).filter((row) => row.pid !== 230);
    };
    const outcome = await reapCaptured(world, [...captured, { pid: 240, pgid: 240, birth: T2 }]);
    expect(reads).toBeGreaterThan(1);
    expect(outcome.ended.map((m) => m.pid)).toEqual([240]);
    expect(outcome.unreadable).toEqual([]);
    expect(outcome.settled).toBe(true);
  });

  it("the reaping daemon itself never counts as an unproven member", async () => {
    for (const pid of [4242, process.pid]) {
      const world = tableWorld({ rows: [{ pid, ppid: 1, pgid: 200, birth: T2 }] });
      const outcome =
        pid === 4242
          ? await reapCaptured(world, captured, null)
          : await new ScopeReaper().reap({
              marker: A,
              census: world.census,
              identity: world.identity,
              table: world.table,
              signal: world.signal,
              captured,
              platform: "darwin",
              now: world.now,
              sleep: world.sleep,
            });
      expect(outcome.reusedGroups).toEqual([200]);
      expect(outcome.unreadable).toEqual([]);
      expect(outcome.settled).toBe(true);
      expect(world.signals).toEqual([]);
    }
  });
});

/** A read that never answers, and the settlement deadline that passes while it is awaited. */
function hungRead() {
  let expire!: () => void;
  const expired = new Promise<void>((resolve) => (expire = resolve));
  const read = <T>(): Promise<T> => {
    expire();
    return new Promise<T>(() => {});
  };
  return { read, deadlineTimer: () => expired };
}

describe("a member a reap could not end (#888)", () => {
  const known = (pid: number, token = "1"): ProcessIdentity => ({
    status: "known",
    pid,
    platform: "linux",
    source: "procfs_stat",
    startToken: `linux:${token}`,
    processGroupId: pid,
  });
  const failed = async (pid: number): Promise<ProcessIdentity> => ({
    status: "unknown",
    pid,
    platform: "linux",
    reason: "helper_failed",
  });
  /** A harness root recorded at its spawn: its group, and its leader's identity. */
  const rootGroups = [
    {
      pgid: 100,
      leaderPid: 100,
      leaderBirth: null,
      leaderIdentity: known(100) as KnownProcessIdentity,
    },
  ];
  /** The marker census that saw 210, and what a fresh read of its marker then says. */
  const seenWith = (carries: boolean): ScopeCensusReader => ({
    census: async (markers) => ({
      status: "ok",
      members: new Map(markers.map((marker) => [marker, [210]])),
      unreadable: 0,
    }),
    confirm: async () => carries,
  });
  type World = Pick<ReturnType<typeof fakeWorld>, "identity">;
  /** The world's identity reader, whose `n`th read is answered by `odd`. */
  const nthRead = (world: World, n: number, odd: AsyncProcessIdentityReader["read"]) => {
    let reads = 0;
    const read = (pid: number) => (++reads === n ? odd(pid) : world.identity.read(pid));
    return { identity: { read } };
  };

  it.each<[string, (world: World) => Partial<ScopeReapOptions>, string, string[]]>([
    [
      "its second birth read fails",
      (world) => nthRead(world, 2, failed),
      "identity_helper_failed",
      [],
    ],
    [
      "its second birth read runs out of time",
      (world) => {
        const { read, deadlineTimer } = hungRead();
        return { ...nthRead(world, 2, read), deadlineTimer };
      },
      "identity_unread_in_time",
      [],
    ],
    [
      "its birth cannot be read after the signal",
      (world) => nthRead(world, 3, failed),
      "identity_unreadable",
      ["SIGTERM"],
    ],
    [
      "the system refuses the signal",
      () => ({
        signal: () => {
          throw Object.assign(new Error("not permitted"), { code: "EPERM" });
        },
      }),
      "signal_failed:EPERM",
      [],
    ],
  ])("is proven the scope's when %s", async (_when, over, reason, signals) => {
    const world = fakeWorld({ procs: [{ pid: 100, marker: A }] });
    const outcome = await reapWith(world, A, over(world));
    expect(outcome.unreadable).toEqual([{ pid: 100, reason, confirmed: true }]);
    expect(outcome.settled).toBe(false);
    expect(world.signals.map((sent) => sent.signal)).toEqual(signals);
  });

  it.each([null, false, "nothing in time"])(
    "is only a sighting when its birth is unreadable and its marker read says %s",
    async (carries) => {
      const world = fakeWorld({ procs: [{ pid: 100, marker: A }], identityUnreadable: [100] });
      const { read, deadlineTimer } = hungRead();
      const outOfTime = typeof carries === "string";
      const confirm = async () => (outOfTime ? read<boolean>() : carries);
      const outcome = await reapWith(world, A, {
        census: { ...world.census, confirm },
        ...(outOfTime ? { deadlineTimer } : {}),
      });
      expect(outcome.unreadable).toEqual([{ pid: 100, reason: "identity_permission_denied" }]);
      expect(world.signals).toEqual([]);
    },
  );

  it("is waited for to the deadline and no longer", async () => {
    const world = fakeWorld({ procs: [{ pid: 100, marker: A }], immortal: [100] });
    const outcome = await reapWith(world, A, { graceMs: 600, deadlineMs: 600 });
    expect(outcome).toMatchObject({ incomplete: true, survivors: [{ pid: 100 }] });
    expect(world.now()).toBe(600);
    // The hard signal was due at that very moment: a deadline comes before it.
    expect(world.signals.map((sent) => sent.signal)).toEqual(["SIGTERM"]);
  });

  describe("and was recorded for the scope", () => {
    const mine: ProcessTableRow = { pid: 210, ppid: 1, pgid: 200, birth: T1 };
    const captured: CapturedProcess[] = [
      { pid: 200, pgid: 200, birth: T1 },
      { pid: 210, pgid: 200, birth: T1 },
    ];
    const withRow = (world: ReturnType<typeof tableWorld>, row: ProcessTableReader["row"]) => ({
      table: { ...world.table, row },
    });

    it("is proven by its own birth, a member known by its group alone is not", async () => {
      const world = tableWorld({ rows: [mine], unreadable: [210] });
      expect((await reapCaptured(world, captured)).unreadable).toEqual([
        { pid: 210, reason: "birth_unreadable", confirmed: true },
      ]);
      expect((await reapCaptured(world, captured.slice(0, 1))).unreadable).toEqual([
        { pid: 210, reason: "birth_unreadable" },
      ]);
      expect(world.signals).toEqual([]);
    });

    it("stays proven when time runs out before it is read again", async () => {
      const world = tableWorld({ rows: [mine] });
      const { read, deadlineTimer } = hungRead();
      const late = { ...withRow(world, () => read()), deadlineTimer };
      const outcome = await reapCaptured(world, captured, T0, undefined, late);
      expect(outcome.unreadable).toEqual([
        { pid: 210, reason: "birth_unread_in_time", confirmed: true },
      ]);
      expect(world.signals).toEqual([]);
    });

    it("stays proven when time runs out while a group's leader is read", async () => {
      const leader: ProcessTableRow = { pid: 100, ppid: 1, pgid: 100, birth: T1 };
      const child: ProcessTableRow = { pid: 150, ppid: 100, pgid: 100, birth: T1 };
      const world = tableWorld({ rows: [leader, child, mine] });
      const { read, deadlineTimer } = hungRead();
      const outcome = await reapCaptured(world, captured, T0, undefined, {
        rootGroups,
        identity: { read },
        deadlineTimer,
      });
      // Whose the group is stays unknown: nothing is said about its members.
      expect(outcome).toMatchObject({ incomplete: true, reusedGroups: [], survivors: [] });
      expect(outcome.unreadable).toEqual([
        { pid: 210, reason: "birth_unread_in_time", confirmed: true },
      ]);
      expect(world.signals).toEqual([]);
    });

    it("is proven by the identity recorded for a root, its group's members are not", async () => {
      const leader: ProcessTableRow = { pid: 100, ppid: 1, pgid: 100, birth: T1 };
      const child: ProcessTableRow = { pid: 150, ppid: 100, pgid: 100, birth: T1 };
      const root = { rootGroups, identity: { read: async (pid: number) => known(pid) } };
      const slow = tableWorld({ rows: [leader, child] });
      const { read, deadlineTimer } = hungRead();
      const cut = await reapCaptured(slow, [], T0, undefined, {
        ...root,
        ...withRow(slow, () => read()),
        deadlineTimer,
      });
      expect(cut.unreadable).toEqual([
        { pid: 100, reason: "birth_unread_in_time", confirmed: true },
      ]);
      const broken = tableWorld({ rows: [leader, child], unreadable: [100, 150] });
      expect((await reapCaptured(broken, [], T0, undefined, root)).unreadable).toEqual([
        { pid: 100, reason: "birth_unreadable", confirmed: true },
        { pid: 150, reason: "birth_unreadable" },
      ]);
      expect([...slow.signals, ...broken.signals]).toEqual([]);
    });

    it.each<[string, boolean, AsyncProcessIdentityReader["read"]]>([
      ["the marker it was seen with is gone at an exec", false, async (pid) => known(pid)],
      ["its identity cannot be read", true, failed],
      ["both prove it", true, async (pid) => known(pid)],
    ])("is ended by its recorded birth, with one signal, when %s", async (_when, carries, read) => {
      const world = tableWorld({ rows: [mine], coopLethal: true });
      const outcome = await reapCaptured(world, captured, T0, undefined, {
        census: seenWith(carries),
        identity: {
          read: async (pid) =>
            world.isAlive(pid) ? read(pid) : { status: "missing", pid, platform: "linux" },
        },
      });
      expect(world.signals).toEqual([{ pid: 210, signal: "SIGTERM" }]);
      expect(outcome).toMatchObject({ settled: true, ended: [{ pid: 210 }], unreadable: [] });
    });

    it("stays proven by its marker when its recorded birth cannot be read again", async () => {
      const world = tableWorld({ rows: [{ ...mine, birth: T2 }], unreadable: [210] });
      const outcome = await reapCaptured(world, captured.slice(0, 1), T0, undefined, {
        census: seenWith(true),
        identity: { read: failed },
      });
      expect(outcome.unreadable).toEqual([
        { pid: 210, reason: "identity_helper_failed", confirmed: true },
      ]);
      expect(world.signals).toEqual([]);
    });
  });

  // On its first signal a process may drop the marker and leave the group it was found by. What
  // was on disk by then is all that a later reap, the next daemon's included, knows it by.
  describe("because it is not on record yet", () => {
    const line: ProcessTableRow = { pid: 210, ppid: 1, pgid: 200, birth: T1 };
    const awaits = { pid: 210, reason: "signal_awaits_record", confirmed: true };
    /** What could go on by itself has gone on. */
    const settled = () => new Promise((resolve) => setImmediate(resolve));
    /** A reap that finds 210 by its marker alone, or by its recorded group alone. */
    const reapBy = (
      by: "marker" | "group",
      world: ReturnType<typeof tableWorld>,
      over: Partial<ScopeReapOptions>,
    ) =>
      reapCaptured(
        world,
        by === "group" ? [{ pid: 200, pgid: 200, birth: T1 }] : [],
        T0,
        undefined,
        {
          ...(by === "marker" ? { census: seenWith(true) } : {}),
          identity: {
            read: async (pid) =>
              world.isAlive(pid) ? known(pid) : { status: "missing", pid, platform: "linux" },
          },
          sleep: async (ms) => {
            await world.sleep(ms);
            await settled();
          },
          ...over,
        },
      );

    it.each(["marker", "group"] as const)(
      "is signalled once it is, by the birth it was found with (by its %s)",
      async (by) => {
        const world = tableWorld({ rows: [line] });
        const told: unknown[] = [];
        const sent: unknown[] = [];
        let written!: (written: boolean) => void;
        const outcome = await reapBy(by, world, {
          onProven: (...process) => {
            told.push(process);
            return new Promise((resolve) => (written = resolve));
          },
          signal: (pid, signal) => {
            sent.push([pid, signal, world.now()]);
            world.signal(pid, signal);
          },
          sleep: async (ms) => {
            await world.sleep(ms);
            if (world.now() === 1_500) written(true);
            await settled();
          },
        });
        expect(told).toEqual([[210, T1]]);
        // The write outlasted the grace of a second, and takes nothing from the process's own.
        expect(sent).toEqual([
          [210, "SIGTERM", 1_500],
          [210, "SIGKILL", 2_500],
        ]);
        expect(outcome).toMatchObject({ settled: true, ended: [{ pid: 210 }], unreadable: [] });
      },
    );

    it.each(["fails", "breaks", "comes too late"])(
      "is left alone, and holds the reap open, when the write %s",
      async (how) => {
        const world = tableWorld({ rows: [line], coopLethal: true });
        let write!: (written: boolean) => void;
        const outcome = await reapBy("marker", world, {
          onProven: () =>
            new Promise((resolve, reject) => {
              write = resolve;
              if (how === "fails") resolve(false);
              if (how === "breaks") reject(new Error("no space left"));
            }),
        });
        expect(outcome).toMatchObject({ settled: false, survivors: [], unreadable: [awaits] });
        write(true);
        await settled();
        expect(world.signals).toEqual([]);
      },
    );

    /** 210 runs until the step `last`; from then on its child 211 does, and 210 is nobody's number
     * or, `reused`, a stranger's. */
    const forking = (last: string, reused: boolean) => {
      const world = tableWorld({ rows: [line, { ...line, pid: 211 }], coopLethal: true });
      let forked = false;
      const reached = (step: string) => void (forked ||= step === last);
      const holder = (pid: number): ProcessTableRow | null => {
        if (world.isAlive(pid) && forked === (pid === 211)) return { ...line, pid };
        return reused && forked && pid === 210 ? { ...line, pgid: 210, birth: T2 } : null;
      };
      const ours = (pid: number) => holder(pid)?.birth === T1;
      const told: number[] = [];
      const census: ScopeCensusReader = {
        census: async (markers) => ({
          status: "ok",
          members: new Map(markers.map((marker) => [marker, [210, 211].filter(ours)])),
          unreadable: 0,
        }),
        confirm: async (pid) => {
          reached("marker read");
          return ours(pid);
        },
      };
      const read = async (pid: number): Promise<ProcessIdentity> => {
        reached("first read");
        const row = holder(pid);
        return row ? known(pid, row.birth) : { status: "missing", pid, platform: "linux" };
      };
      const table: ProcessTableReader = {
        // The first look is over last: the process is gone by then, and nobody waits.
        snapshot: async () => {
          await settled();
          return [210, 211].flatMap((pid) => holder(pid) ?? []);
        },
        row: async (pid) => {
          reached("birth read");
          return holder(pid);
        },
      };
      const onProven = async (pid: number) => {
        told.push(pid);
        reached("record");
        return true;
      };
      return { world, told, census, over: { identity: { read }, table, onProven } };
    };

    it.each(
      [false, true].flatMap((reused) =>
        (
          [
            ["marker", "first read", [211]],
            ["marker", "marker read", [211]],
            ["marker", "birth read", [211]],
            ["marker", "record", [210, 211]],
            ["group", "birth read", [211]],
            ["group", "record", [210, 211]],
          ] as const
        ).map(([by, last, recorded]) => ({ by, last, reused, recorded })),
      ),
    )(
      "found by its $by is gone at its $last (number reused: $reused): what it forked is looked for all the same",
      async ({ by, last, reused, recorded }) => {
        const { world, told, census, over } = forking(last, reused);
        const outcome = await reapBy(by, world, by === "marker" ? { ...over, census } : over);
        expect(told).toEqual(recorded);
        expect(world.signals).toEqual([{ pid: 211, signal: "SIGTERM" }]);
        expect(outcome).toMatchObject({ settled: true, ended: [{ pid: 211 }], unreadable: [] });
      },
    );

    it("whose birth cannot be read has lost its marker: it stays a sighting, its child is ended", async () => {
      const { world, census, over } = forking("marker read", true);
      const read = (pid: number) => (pid === 210 ? failed(pid) : over.identity.read(pid));
      const outcome = await reapBy("marker", world, { ...over, census, identity: { read } });
      expect(world.signals).toEqual([{ pid: 211, signal: "SIGTERM" }]);
      expect(outcome).toMatchObject({ settled: false, ended: [{ pid: 211 }] });
      expect(outcome.unreadable).toEqual([{ pid: 210, reason: "identity_helper_failed" }]);
    });

    it("shows no marker for a moment, at an exec: the next look takes it up", async () => {
      const world = tableWorld({ rows: [line], coopLethal: true });
      let reads = 0;
      const outcome = await reapBy("marker", world, {
        census: {
          census: async (markers) => ({
            status: "ok",
            members: new Map(markers.map((marker) => [marker, [210].filter(world.isAlive)])),
            unreadable: 0,
          }),
          confirm: async () => ++reads > 1,
        },
        onProven: async () => true,
      });
      expect(world.signals).toEqual([{ pid: 210, signal: "SIGTERM" }]);
      expect(outcome).toMatchObject({ settled: true, ended: [{ pid: 210 }], unreadable: [] });
    });

    it.each([
      ["leaves the reap open", async () => true, 2],
      ["is nothing to a reap that keeps no record", undefined, 1],
    ])("gone again at every look, it %s", async (_what, onProven, looks) => {
      let next = 300;
      const outcome = await reapBy("marker", tableWorld({ rows: [] }), {
        census: {
          ...seenWith(true),
          census: async (markers) => ({
            status: "ok",
            members: new Map(markers.map((marker) => [marker, [next++]])),
            unreadable: 0,
          }),
        },
        onProven,
      });
      expect(next - 300).toBe(looks);
      expect(outcome).toMatchObject({ settled: !onProven, survivors: [], unreadable: [] });
    });

    it("holds up nobody who is", async () => {
      const world = tableWorld({ rows: [line, { ...line, pid: 220 }] });
      const outcome = await reapBy("group", world, {
        onProven: (pid) => (pid === 210 ? new Promise(() => {}) : undefined),
      });
      expect(world.signals).toEqual([
        { pid: 220, signal: "SIGTERM" },
        { pid: 220, signal: "SIGKILL" },
      ]);
      expect(outcome).toMatchObject({ ended: [{ pid: 220 }], unreadable: [awaits] });
    });

    it.each<[string, boolean, string[], unknown[]]>([
      ["ended all the same on a host without `ps`", true, ["SIGTERM"], []],
      ["left alone else", false, [], [{ ...awaits, reason: "birth_unreadable" }]],
    ])("and `ps` does not tell its birth: %s", async (_what, missing, signals, unreadable) => {
      const world = tableWorld({ rows: [line], unreadable: [210], coopLethal: true });
      const onProven = vi.fn(async () => true);
      const table = { ...world.table, missing: () => missing };
      const outcome = await reapBy("marker", world, { table, onProven });
      expect(world.signals.map(({ signal }) => signal)).toEqual(signals);
      expect(outcome.unreadable).toEqual(unreadable);
      expect(onProven).not.toHaveBeenCalled();
    });
  });

  // A container whose pid 1 collects nobody keeps every ended orphan as a zombie for good. `Z`
  // is told of the main thread alone, though: the others may go on and change files.
  describe("because it had ended and nobody collected it", () => {
    /** The Linux reader, and what the kernel tells it of each process. */
    const linux = (told: (pid: number) => string) => ({
      identity: createAsyncProcessIdentityReader({
        platform: "linux",
        readTextFile: async (path) => {
          const pid = Number(path.split("/")[2]);
          return statText(pid, told(pid));
        },
      }),
    });
    const line: ProcessTableRow = { pid: 100, ppid: 1, pgid: 100, birth: T1 };

    it.each([
      ["no thread is left", ["S 3", "Z 1"], ["SIGTERM"], { settled: true, ended: [{ pid: 100 }] }],
      [
        "the others end by the hard signal",
        ["S 3", "Z 2", "Z 1"],
        ["SIGTERM", "SIGKILL"],
        { settled: true, ended: [{ pid: 100 }] },
      ],
      [
        "the others go on",
        ["S 3", "Z 2"],
        ["SIGTERM", "SIGKILL"],
        { settled: false, ended: [], survivors: [{ pid: 100 }] },
      ],
    ])("is ended only with all its threads: %s", async (_when, afterSignals, signals, result) => {
      const seen = fakeWorld({ procs: [{ pid: 100, marker: A }], immortal: [100] });
      const recorded = tableWorld({ rows: [line], immortal: [100] });
      const told = (world: { signals: unknown[] }) =>
        linux(() => afterSignals[Math.min(world.signals.length, afterSignals.length - 1)]!);
      expect(await reapWith(seen, A, told(seen))).toMatchObject(result);
      expect(await reapCaptured(recorded, [line], T0, undefined, told(recorded))).toMatchObject(
        result,
      );
      for (const world of [seen, recorded])
        expect(world.signals.map((sent) => sent.signal)).toEqual(signals);
    });

    it("still vouches for the live members of its group", async () => {
      const world = tableWorld({
        rows: [line, { ...line, pid: 150 }],
        immortal: [100],
        coopLethal: true,
      });
      const outcome = await reapCaptured(world, [], T0, undefined, {
        rootGroups,
        ...linux((pid) => (pid === 100 ? "Z 1" : "S 1")),
      });
      expect(outcome).toMatchObject({ settled: true, survivors: [] });
      expect(outcome.ended.map(({ pid }) => pid).sort()).toEqual([100, 150]);
      expect(world.signals.map(({ pid }) => pid).sort()).toEqual([100, 150]);
      expect(world.signals.map((sent) => sent.signal)).toEqual(["SIGTERM", "SIGTERM"]);
    });

    it("counts a marker member once if only its unmarked zombie remains in the group", async () => {
      const child = { ...line, pid: 201, pgid: 200 };
      const world = tableWorld({ rows: [child], immortal: [201] });
      const group = [{ pid: 200, pgid: 200, birth: T1 }];
      const result = await reapCaptured(world, group, T0, undefined, {
        ...linux(() => (world.signals.length ? "Z 1" : "S 1")),
        census: {
          census: async () => ({
            status: "ok",
            members: new Map([[A, world.signals.length ? [] : [201]]]),
            unreadable: 0,
          }),
          confirm: async () => !world.signals.length,
        },
      });
      expect(world.signals).toEqual([{ pid: 201, signal: "SIGTERM" }]);
      expect(result).toMatchObject({ settled: true, ended: [{ pid: 201 }], unreadable: [] });
    });
  });
});

describe("fix round 2: deadline, census readability, fork rescan", () => {
  it("one settlement deadline bounds slow census reads, stops signalling and discloses incomplete (both directions)", async () => {
    const signals: number[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reading = false;
    const slowCensus: ScopeCensusReader = {
      async census(markers) {
        reading = true;
        await held;
        reading = false;
        return { status: "ok", members: new Map(markers.map((m) => [m, [100]])), unreadable: 0 };
      },
      async confirm() {
        return true;
      },
    };
    const identity: AsyncProcessIdentityReader = {
      async read(pid) {
        return {
          status: "known",
          pid,
          platform: "linux",
          source: "procfs_stat",
          startToken: "linux:1",
          processGroupId: pid,
        };
      },
    };
    // A broken reaper that waits for the read still returns for the assertion.
    const fallback = setTimeout(release, 800);
    const started = Date.now();
    const outcome = await new ScopeReaper().reap({
      marker: A,
      census: slowCensus,
      identity,
      signal: (pid) => {
        signals.push(pid);
      },
      graceMs: 100,
      deadlineMs: 200,
      probeIntervalMs: 50,
      platform: "linux",
    });
    const elapsed = Date.now() - started;
    clearTimeout(fallback);
    const stillReading = reading;
    release();
    expect(stillReading).toBe(true);
    expect(elapsed).toBeLessThan(1000);
    expect(outcome.incomplete).toBe(true);
    expect(outcome.settled).toBe(false);
    expect(outcome.completeness).toBe("not_provable");
    expect(outcome.completenessReason).toMatch(/deadline/);
    expect(outcome.census).toBe("ok"); // not a failed census: an incomplete one
    // The slow census resolves after the deadline: still no late signal.
    await new Promise((resolve) => setImmediate(resolve));
    expect(reading).toBe(false);
    expect(signals).toEqual([]);
    // Fast census: complete settlement, not incomplete.
    const fast = fakeWorld({ procs: [{ pid: 100, marker: A }], coopLethal: true });
    const settled = await reapWith(fast, A);
    expect(settled.incomplete).toBe(false);
    expect(settled.settled).toBe(true);
  }, 10_000);

  it("starts no identity, membership or table read once the deadline passed; known members stay survivors", async () => {
    // A fake clock and the real deadline mechanism: the deadline fires when the
    // clock crosses it, inside a sleep or inside a slow read.
    const DEADLINE_MS = 300;
    const world = (slowFirstRead: boolean) => {
      let t = 0;
      let fire: (() => void) | null = null;
      const late: string[] = [];
      const advance = (ms: number): void => {
        t += ms;
        if (t >= DEADLINE_MS) fire?.();
      };
      const started = (kind: string): void => {
        if (t >= DEADLINE_MS) late.push(`${kind}@${t}`);
      };
      let reads = 0;
      const census: ScopeCensusReader = {
        async census(markers) {
          started("census");
          return { status: "ok", members: new Map(markers.map((m) => [m, [100]])), unreadable: 0 };
        },
        async confirm() {
          started("confirm");
          return true;
        },
      };
      const identity: AsyncProcessIdentityReader = {
        async read(pid) {
          started("identity");
          reads += 1;
          if (slowFirstRead && reads === 1) advance(400); // the deadline passes during this read
          return {
            status: "known",
            pid,
            platform: "linux",
            source: "procfs_stat",
            startToken: "linux:1",
            processGroupId: pid,
          };
        },
      };
      const table: ProcessTableReader = {
        async snapshot() {
          started("snapshot");
          return [{ pid: 210, ppid: 1, pgid: 200, birth: T1 }];
        },
        async row(pid) {
          started("row");
          return pid === 210 ? { pid: 210, ppid: 1, pgid: 200, birth: T1 } : null;
        },
      };
      const signals: string[] = [];
      return {
        late,
        signals,
        opts: {
          marker: A,
          census,
          identity,
          table,
          captured: [{ pid: 210, pgid: 200, birth: T1 }],
          scopeStart: T0,
          signal: (pid: number, signal: NodeJS.Signals) => {
            signals.push(`${pid}:${signal}@${t}`);
          },
          now: () => t,
          sleep: async (ms: number) => advance(ms),
          deadlineTimer: () =>
            new Promise<void>((resolve) => {
              fire = resolve;
            }),
          graceMs: 1_000,
          deadlineMs: DEADLINE_MS,
          probeIntervalMs: 250,
          platform: "linux",
        },
      };
    };
    // The deadline passes during the probe sleep: both admitted members (one by
    // marker, one by recorded group) are known and must stay survivors.
    const sleeping = world(false);
    const afterSleep = await new ScopeReaper().reap(sleeping.opts);
    expect(sleeping.late).toEqual([]);
    expect(afterSleep.incomplete).toBe(true);
    expect(afterSleep.settled).toBe(false);
    expect(afterSleep.survivors.map((m) => m.pid).sort()).toEqual([100, 210]);
    expect(afterSleep.ended).toEqual([]);
    expect(sleeping.signals).toEqual(["100:SIGTERM@0", "210:SIGTERM@0"]);
    // The deadline passes during the first identity read: nothing more starts.
    const reading = world(true);
    const duringRead = await new ScopeReaper().reap(reading.opts);
    expect(reading.late).toEqual([]);
    expect(duringRead.incomplete).toBe(true);
    expect(duringRead.settled).toBe(false);
    expect(reading.signals).toEqual([]);
  });

  it("a same-uid process with an unreadable environment makes completeness not provable; another uid's does not", async () => {
    const reader = (uidOf: Record<number, number>) =>
      createLinuxScopeCensusReader({
        listProc: async () => ["10", "11"],
        readTextFile: async (path) => {
          if (path === "/proc/10/environ")
            throw Object.assign(new Error("denied"), { code: "EACCES" });
          if (path === "/proc/11/environ") return "PATH=/x\0";
          throw Object.assign(new Error("gone"), { code: "ENOENT" });
        },
        statUid: async (pid) => uidOf[pid] ?? null,
        selfUid: 501,
      });
    const sameUid = await new ScopeReaper().reap({
      marker: A,
      census: reader({ 10: 501, 11: 501 }),
      platform: "linux",
      graceMs: 10,
      probeIntervalMs: 5,
    });
    expect(sameUid.settled).toBe(true);
    expect(sameUid.completeness).toBe("not_provable");
    expect(sameUid.completenessReason).toMatch(/same-uid/);
    const otherUid = await new ScopeReaper().reap({
      marker: A,
      census: reader({ 10: 0, 11: 501 }),
      platform: "linux",
      graceMs: 10,
      probeIntervalMs: 5,
    });
    expect(otherUid.completeness).toBe("complete");
    expect(otherUid.completenessReason).toBeNull();
  });

  it("linux: past the deadline the census starts no further /proc read and never passes off what it read as complete (both directions)", async () => {
    const world = (holding: boolean) => {
      const log: string[] = [];
      const held: Array<() => void> = [];
      const reader = createLinuxScopeCensusReader({
        listProc: async () => {
          log.push("list");
          return Array.from({ length: 20 }, (_, i) => String(100 + i));
        },
        readTextFile: async (path) => {
          log.push(path);
          if (holding) await new Promise<void>((resolve) => held.push(resolve));
          if (path === "/proc/100/environ")
            throw Object.assign(new Error("denied"), { code: "EACCES" });
          return "PATH=/x\0";
        },
        statUid: async (pid) => {
          log.push(`uid ${pid}`);
          return 501;
        },
        selfUid: 501,
      });
      const open = (): void => {
        holding = false;
        for (const resume of held.splice(0)) resume();
      };
      return { log, held, reader, open };
    };
    const late = world(true);
    let fire!: () => void;
    const outcome = new ScopeReaper().reap({
      marker: A,
      census: late.reader,
      deadlineTimer: () => new Promise<void>((resolve) => (fire = resolve)),
      deadlineMs: 60_000,
      graceMs: 10,
      probeIntervalMs: 5,
      platform: "linux",
    });
    await vi.waitFor(() => expect(late.held).toHaveLength(LINUX_CONCURRENCY));
    fire();
    expect(await outcome).toMatchObject({ incomplete: true, settled: false });
    late.open(); // the reads in flight answer after the deadline
    // A live caller queued behind that scan is served only once it finished.
    expect(await late.reader.census([A])).toMatchObject({ status: "ok", unreadable: 1 });
    const expired = late.log.slice(0, late.log.indexOf("list", 1));
    expect(expired).toEqual([
      "list",
      ...Array.from({ length: LINUX_CONCURRENCY }, (_, i) => `/proc/${100 + i}/environ`),
    ]);
    // Asked directly with an expiry, the scan's answer is unknown, never a partial `ok`.
    const direct = world(true);
    let gone = false;
    const answer = direct.reader.census([A], undefined, () => gone);
    await vi.waitFor(() => expect(direct.held).toHaveLength(LINUX_CONCURRENCY));
    gone = true;
    direct.open();
    expect(await answer).toMatchObject({ status: "failed" });
    expect(direct.log).toHaveLength(1 + LINUX_CONCURRENCY);
    // Nothing expired: every environment is read, the unreadable one's owner too.
    const timely = world(false);
    expect(await timely.reader.census([A], undefined, () => false)).toMatchObject({
      status: "ok",
      unreadable: 1,
    });
    expect(timely.log.filter((entry) => entry.startsWith("/proc/"))).toHaveLength(20);
    expect(timely.log).toContain("uid 100");
  });

  it("when the first pass ended members that were already gone, one more rescan catches a later fork", async () => {
    // First census lists 100 (already gone by the time it is signalled:
    // ESRCH); the rescan lists 150, a fork after the first snapshot.
    let calls = 0;
    const alive = new Set([150]);
    const census: ScopeCensusReader = {
      async census(markers) {
        calls += 1;
        const pids = calls === 1 ? [100] : [...alive];
        return { status: "ok", members: new Map(markers.map((m) => [m, pids])), unreadable: 0 };
      },
      async confirm(pid) {
        return pid === 100 || alive.has(pid);
      },
    };
    const identity: AsyncProcessIdentityReader = {
      async read(pid) {
        if (pid === 100 || alive.has(pid))
          return {
            status: "known",
            pid,
            platform: "linux",
            source: "procfs_stat",
            startToken: `linux:${pid}`,
            processGroupId: pid,
          };
        return { status: "missing", pid, platform: "linux" };
      },
    };
    const signalled: number[] = [];
    const outcome = await new ScopeReaper().reap({
      marker: A,
      census,
      identity,
      signal: (pid) => {
        signalled.push(pid);
        if (pid === 100) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        alive.delete(pid);
      },
      graceMs: 100,
      deadlineMs: 2_000,
      probeIntervalMs: 10,
      platform: "linux",
    });
    expect(outcome.ended.map((m) => m.pid).sort()).toEqual([100, 150]);
    expect(signalled).toEqual([100, 150]);
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});

const posix = process.platform === "darwin" || process.platform === "linux";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Whether this host shows `entry` in the environment of `pid`, read without
 * the census code: the raw `/proc/<pid>/environ` on Linux, the raw text of
 * `/bin/ps -E` on macOS.
 */
function environmentShows(pid: number, entry: string): boolean {
  if (process.platform === "linux")
    return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(entry);
  const args = ["-E", "-ww", "-o", "command=", "-p", String(pid)];
  return execFileSync("/bin/ps", args, { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" })
    .split(/\s+/)
    .includes(entry);
}

/**
 * Start a long-lived grandchild whose parent exits at once, so the grandchild
 * is reparented to pid 1 in a leaderless process group — the #449 orphan shape.
 * The grandchild is a managed-`node` process on purpose: its marker is readable
 * on every supported host (Linux `/proc/<pid>/environ`, and macOS `ps -E`,
 * which — unlike for an Apple *platform* binary — exposes a non-platform
 * binary's environment under SIP). A platform-binary orphan on macOS is the
 * disclosed residual exercised by the limitation test below.
 */
function orphanNode(marker: string, detached = true): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        "const {spawn}=require('node:child_process');" +
          `const c=spawn(process.execPath,['-e','setTimeout(()=>{},600000)'],{detached:${detached},stdio:'ignore',env:process.env});` +
          "c.unref();process.stdout.write(String(c.pid));",
      ],
      {
        env: { ...process.env, [marker]: "1" },
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.once("error", reject);
    child.once("close", () => {
      const pid = Number(out.trim());
      Number.isSafeInteger(pid) && pid > 1 ? resolve(pid) : reject(new Error(`no pid: ${out}`));
    });
  });
}

describe.runIf(posix)("reapScopeMembers on real processes", () => {
  it("ends a reparented, leaderless orphan by marker and spares a concurrent scope's orphan", async () => {
    const markerA = mintRunScopeMarker();
    const markerB = mintRunScopeMarker();
    const orphanA = await orphanNode(markerA, false);
    const own = await identify([orphanA]);
    try {
      const orphanB = await orphanNode(markerB);
      own.push(...(await identify([orphanB])));
      const table = createProcessTableReader();
      const member = await table.row(orphanA);
      expect(member).toMatchObject({ pid: orphanA, pgid: expect.any(Number) });
      if (member && member !== "unreadable") {
        expect(member.pgid).not.toBe(orphanA);
        expect(await table.row(member.pgid)).toBeNull();
      }
      expect(await table.row(orphanB)).toMatchObject({ pgid: orphanB });
      expect(alive(orphanA)).toBe(true);
      expect(alive(orphanB)).toBe(true);
      const census = createScopeCensusReader()!;
      expect(await census.confirm(orphanA, markerA)).toBe(true);
      expect(await census.confirm(orphanA, markerB)).toBe(false);
      const outcome = await reapScopeMembers({ marker: markerA, graceMs: 1_000 });
      expect(outcome.census).toBe("ok");
      expect(outcome.settled).toBe(true);
      expect(outcome.ended.map((m) => m.pid)).toEqual([orphanA]);
      expect(alive(orphanA)).toBe(false);
      expect(alive(orphanB)).toBe(true);
      const other = await reapScopeMembers({ marker: markerB, graceMs: 1_000 });
      expect(other.ended.map((m) => m.pid)).toEqual([orphanB]);
      expect(other.restricted).toBe(process.platform === "darwin");
      expect(alive(orphanB)).toBe(false);
      expect(await census.confirm(orphanA, markerA)).toBe(false);
    } finally {
      await endIdentified(own);
    }
  }, 20_000);

  it("ends a marked orphan that setsid()s on TERM: a new group is the same process, not a death", async () => {
    // A non-platform python3 (its environment is readable by the census on
    // macOS and Linux) orphaned inside the leaderless group of an exited
    // parent, which it may therefore leave. On TERM it calls setsid() and
    // keeps running: same pid, same kernel birth, another process group.
    const dir = mkdtempSync(join(tmpdir(), "claudexor-regroup-"));
    const marker = mintRunScopeMarker();
    const script = [
      "import os, signal, sys, time",
      "d = sys.argv[1]",
      "def publish(name):",
      "    path = os.path.join(d, name)",
      "    with open(path + '.tmp', 'w') as f:",
      "        f.write('%d %d' % (os.getpid(), os.getpgrp()))",
      "    os.replace(path + '.tmp', path)",
      "def moved(*_):",
      "    os.setsid()",
      "    publish('moved')",
      "signal.signal(signal.SIGTERM, moved)",
      "publish('ready')",
      "end = time.time() + 120",
      "while time.time() < end:",
      "    time.sleep(0.02)",
    ].join("\n");
    const childPid = await new Promise<string>((resolve, reject) => {
      const parent = spawn(
        process.execPath,
        [
          "-e",
          "const {spawn}=require('node:child_process');" +
            "const c=spawn('python3',['-c',process.argv[1],process.argv[2]],{stdio:'ignore',env:process.env});" +
            "c.unref();process.stdout.write(String(c.pid));",
          script,
          dir,
        ],
        {
          env: { ...process.env, [marker]: "1" },
          detached: true,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      let out = "";
      parent.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
      parent.once("error", reject);
      parent.once("close", () => resolve(out.trim()));
    });
    const orphan = publishedPid(childPid, "regroup child");
    const own = await identify([orphan]);
    try {
      for (let i = 0; i < 200 && !existsSync(join(dir, "ready")); i += 1)
        await new Promise((resolve) => setTimeout(resolve, 25));
      const readPair = (name: string) => {
        const fields = readFileSync(join(dir, name), "utf8").split(" ");
        expect(fields).toHaveLength(2);
        return fields.map((field) => publishedPid(field, name));
      };
      const [pidBefore, groupBefore] = readPair("ready");
      expect(pidBefore).toBe(orphan);
      expect(groupBefore).not.toBe(orphan); // a group member, not a leader: setsid() is allowed
      const outcome = await reapScopeMembers({ marker, graceMs: 500 });
      const [pidAfter, groupAfter] = readPair("moved");
      expect(pidAfter).toBe(orphan);
      expect(groupAfter).toBe(orphan); // the TERM really moved it to a new group
      expect(alive(orphan)).toBe(false);
      expect(outcome.ended.map((m) => m.pid)).toEqual([orphan]);
      expect(outcome.survivors).toEqual([]);
      expect(outcome.settled).toBe(true);
    } finally {
      try {
        await endIdentified(own);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 20_000);

  it("a platform-binary orphan: the census agrees with an independent read of its environment, never confirms a foreign marker, and darwin stays restricted and not provable even where it is shown", async () => {
    const marker = mintRunScopeMarker();
    const foreign = mintRunScopeMarker();
    // An Apple *platform* binary (/bin/sleep) reparented to pid 1: the #449
    // orphan shape. Whether its environment can be read is a fact about the
    // host, not the census: Linux /proc shows it; macOS can withhold it or
    // expose it depending on the host. So this host is measured
    // without the census code, the census is held to that measurement, and
    // the darwin disclosure must not depend on it.
    const orphan = await new Promise<number>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "-e",
          "const {spawn}=require('node:child_process');" +
            "const c=spawn('/bin/sleep',['600'],{detached:true,stdio:'ignore',env:process.env});" +
            "c.unref();process.stdout.write(String(c.pid));",
        ],
        {
          env: { ...process.env, [marker]: "1" },
          detached: true,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      let out = "";
      child.stdout.on("data", (c: Buffer) => (out += c.toString()));
      child.once("error", reject);
      child.once("close", () => {
        const pid = Number(out.trim());
        Number.isSafeInteger(pid) && pid > 1 ? resolve(pid) : reject(new Error(`no pid: ${out}`));
      });
    });
    const own = await identify([orphan]);
    try {
      expect(alive(orphan)).toBe(true);
      const identity = createAsyncProcessIdentityReader();
      const born = await identity.read(orphan);
      expect(born.status).toBe("known");
      const birth = born.status === "known" ? born.startToken : null;
      const shown = environmentShows(orphan, `${marker}=1`);
      expect(environmentShows(orphan, `${foreign}=1`)).toBe(false);
      if (process.platform === "linux") expect(shown).toBe(true);
      const census = createScopeCensusReader()!;
      expect(await census.confirm(orphan, marker)).toBe(shown);
      expect(await census.confirm(orphan, foreign)).toBe(false);
      const outcome = await reapScopeMembers({ marker, graceMs: 1_000 });
      expect(outcome).toMatchObject({
        coverage: "marker",
        census: "ok",
        settled: true,
        incomplete: false,
        survivors: [],
        unreadable: [],
        restricted: process.platform === "darwin",
      });
      if (process.platform === "darwin") {
        expect(outcome).toMatchObject({
          completeness: "not_provable",
          completenessReason: DARWIN_COMPLETENESS_LIMIT,
        });
      } else {
        expect(outcome.completenessReason).not.toBe(DARWIN_COMPLETENESS_LIMIT);
      }
      if (shown) {
        // Readable here: the marker census alone ends it, under its measured birth.
        expect(outcome.ended).toEqual([{ pid: orphan, startToken: birth }]);
        expect(alive(orphan)).toBe(false);
      } else {
        // Withheld here: the marker census cannot see it, so the reap settles
        // while the same process lives on — the disclosed residual that keeps
        // darwin not provable (the recorded-group test below reaches it).
        expect(outcome.ended).toEqual([]);
        expect(await identity.read(orphan)).toMatchObject({ status: "known", startToken: birth });
      }
    } finally {
      await endIdentified(own);
    }
  }, 20_000);

  it.each([true, false])(
    "ends a platform-binary child through the recorded group (child captured: %s)",
    async (fullCapture) => {
      const marker = mintRunScopeMarker();
      // Hold the detached shell until the capture tick. Only the background
      // sleep inherits its pgid. The second row leaves no other evidence.
      const shell = spawn(
        "/bin/sh",
        ["-c", '/bin/sleep 600 </dev/null >/dev/null 2>&1 & echo "$!"; exec 1>&-; read hold || :'],
        {
          env: fullCapture ? { ...process.env, [marker]: "1" } : process.env,
          detached: true,
          stdio: ["pipe", "pipe", "ignore"],
        },
      );
      const closed = once(shell, "close");
      const own: Awaited<ReturnType<typeof identify>> = [];
      try {
        let text = "";
        for await (const chunk of shell.stdout) text += chunk;
        const child = publishedPid(text.trim(), "background sleep");
        own.push(...(await identify([child])));
        const shellPid = shell.pid!;
        const table = createProcessTableReader();
        const rows = descendantProcessRows(shellPid, (await table.snapshot()) ?? []);
        const leader = rows.find((row) => row.pid === shellPid)!;
        expect(rows.find((row) => row.pid === child)).toMatchObject({ pgid: shellPid });
        const captured = (fullCapture ? rows : [leader]).map(({ pid, pgid, birth }) => ({
          pid,
          pgid,
          birth,
        }));
        shell.stdin.end();
        await closed;
        expect(alive(child)).toBe(true);
        if (!fullCapture)
          expect(await createScopeCensusReader()!.confirm(child, marker)).toBe(false);
        const outcome = await reapScopeMembers({
          marker,
          captured,
          scopeStart: leader.birth,
          graceMs: 1000,
        });
        expect(outcome).toMatchObject({ coverage: "marker+capture", census: "ok", settled: true });
        expect(outcome.ended.map((m) => m.pid)).toContain(child);
        expect(alive(child)).toBe(false);
      } finally {
        shell.stdin.end();
        await closed;
        await endIdentified(own);
      }
    },
    20_000,
  );

  it("reads identity asynchronously with the synchronous reader's exact vocabulary", async () => {
    const reader = createAsyncProcessIdentityReader();
    const self = await reader.read(process.pid);
    expect(self.status).toBe("known");
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    const pid = child.pid!;
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    expect((await reader.read(pid)).status).toBe("missing");
    expect((await reader.read(0)).status).toBe("unknown");
  });
});

describe("createAsyncProcessIdentityReader seams", () => {
  it("maps the darwin helper's exits like the synchronous service", async () => {
    const at = (status: number, stdout = "") =>
      createAsyncProcessIdentityReader({
        platform: "darwin",
        darwinHelperPath: "/helper",
        runDarwinHelper: async () => ({ status, stdout, stderr: "" }),
      }).read(77);
    expect((await at(3)).status).toBe("missing");
    expect(await at(4)).toMatchObject({ status: "unknown", reason: "permission_denied" });
    expect(await at(9)).toMatchObject({ status: "unknown", reason: "helper_failed" });
    expect(await at(0, "claudexor-process-identity-v2\t77\t77\t12\t000001\n")).toMatchObject({
      status: "known",
      startToken: "darwin:12:000001",
      processGroupId: 77,
    });
    const noHelper = createAsyncProcessIdentityReader({
      platform: "darwin",
      darwinHelperPath: null,
    });
    expect(await noHelper.read(77)).toMatchObject({
      status: "unknown",
      reason: "helper_unavailable",
    });
  });

  it("stays unsupported on win32 and reads /proc on linux", async () => {
    expect(await createAsyncProcessIdentityReader({ platform: "win32" }).read(5)).toMatchObject({
      status: "unknown",
      reason: "unsupported_platform",
    });
    const linux = createAsyncProcessIdentityReader({
      platform: "linux",
      readTextFile: async (path) => {
        if (path === "/proc/5/stat") throw Object.assign(new Error("x"), { code: "ENOENT" });
        if (path === "/proc/6/stat") throw Object.assign(new Error("x"), { code: "EACCES" });
        return "7 (a) S 1 7 7 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 4242 0 0 0\n";
      },
    });
    expect((await linux.read(5)).status).toBe("missing");
    expect(await linux.read(6)).toMatchObject({ status: "unknown", reason: "permission_denied" });
    expect(await linux.read(7)).toMatchObject({ status: "known", startToken: "linux:4242" });
  });

  it("misses a Linux process that ended as a whole, not one whose main thread did (#888)", async () => {
    const asked: string[] = [];
    const reader = (answer: () => string, platform = "linux") =>
      createAsyncProcessIdentityReader({
        platform,
        readTextFile: async (path) => {
          asked.push(path);
          return answer();
        },
      });
    const running = (answer: () => string) => reader(answer).readRunning!(6);
    expect(await running(() => statText(6, "Z 1"))).toMatchObject({ status: "missing" });
    // Other threads are left, or that is not told for certain.
    for (const told of ["Z 2", "Z 0", "Z 01", "Z x", "S 1"])
      expect(await running(() => statText(6, told))).toMatchObject({ status: "known" });
    expect(await running(() => statText(7, "Z 1"))).toMatchObject({ status: "unknown" });
    const fails = (code: string) => () => {
      throw Object.assign(new Error("x"), { code });
    };
    expect(await running(fails("ENOENT"))).toMatchObject({ status: "missing" });
    expect(await running(fails("EIO"))).toMatchObject({ reason: "io_error" });

    // It is one read, and the ordinary one still tells the birth of a zombie.
    asked.length = 0;
    const zombie = reader(() => statText(6, "Z 1"));
    await zombie.readRunning!(6);
    expect(asked).toEqual(["/proc/6/stat"]);
    expect(await zombie.read(6)).toMatchObject({ status: "known", startToken: "linux:1" });
    expect(await zombie.readRunning!(0)).toMatchObject({ reason: "invalid_pid" });
    // macOS tells no such thing here, so nothing more is asked there.
    expect(reader(() => "", "darwin").readRunning).toBeUndefined();
  });
});
