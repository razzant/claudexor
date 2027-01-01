import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  createLinuxScopeCensusReader,
  mintRunScopeMarker,
  observeRunOwnedLaunches,
  reapScopeMembers,
  spawnProcess,
  type KnownProcessIdentity,
  type LiveChildProcess,
  parseProcessGroupHandle,
  type ProcessIdentity,
  type ProcessTableReader,
  type ProcessTableRow,
  type ScopeReapOptions,
  type ScopeReapOutcome,
} from "@claudexor/core";
import { DaemonRunScopeIndex, RUN_SCOPE_INDEX_FILE } from "./run-scope-index.js";
import {
  allAlive,
  allEnded,
  identify,
  publishedPid,
  endIdentified,
  type Identity,
} from "../../core/src/test-support/process-fixtures.js";
import { runStartupCrashGc } from "./daemon-lifecycle.js";
import { ensureThreadWorktree } from "@claudexor/workspace";
import { threadPreparationScope } from "./thread-preparation-scope.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "claudexor-scope-index-"));
  dirs.push(dir);
  return dir;
}

const T0 = "Mon Oct 12 14:00:00 2026";
const T1 = "Mon Oct 12 14:00:05 2026";

function known(pid: number, token: string): KnownProcessIdentity {
  return {
    status: "known",
    pid,
    platform: "linux",
    source: "procfs_stat",
    startToken: `linux:${token}`,
    processGroupId: pid,
  };
}

function settledOutcome(over: Partial<ScopeReapOutcome> = {}): ScopeReapOutcome {
  return {
    coverage: "marker+capture",
    census: "ok",
    censusFailure: null,
    ended: [],
    survivors: [],
    unreadable: [],
    reusedGroups: [],
    settled: true,
    incomplete: false,
    completeness: "complete",
    completenessReason: null,
    restricted: false,
    durationMs: 1,
    ...over,
  };
}

/** A fake reaper that records every marker it was asked to end. */
function fakeReaper(outcomes: Record<string, ScopeReapOutcome> = {}) {
  const calls: ScopeReapOptions[] = [];
  return {
    calls,
    reap: async (opts: ScopeReapOptions) => {
      calls.push(opts);
      return outcomes[opts.marker] ?? settledOutcome();
    },
  };
}

function fakeTable(rows: ProcessTableRow[]): ProcessTableReader {
  return {
    async snapshot() {
      return rows;
    },
    async row(pid) {
      return rows.find((r) => r.pid === pid) ?? null;
    },
  };
}

/** A registry root as `liveChildProcesses()` reports it: pid, marker and the spawn-time handle. */
function fakeRoot(pid: number, scopeMarker: string): LiveChildProcess {
  const leader = known(pid, String(pid));
  return {
    pid,
    cmd: "harness",
    scopeMarker,
    processGroup: parseProcessGroupHandle({ schemaVersion: 1, pgid: pid, leader }),
  };
}

function fakeIdentity(live: Record<number, KnownProcessIdentity>) {
  return {
    async read(pid: number): Promise<ProcessIdentity> {
      return live[pid] ?? { status: "missing", pid, platform: "linux" };
    },
  };
}

function readIndex(root: string) {
  return JSON.parse(readFileSync(join(root, RUN_SCOPE_INDEX_FILE), "utf8")) as {
    entries: Array<Record<string, unknown>>;
  };
}

describe("DaemonRunScopeIndex", () => {
  it("records the scope durably BEFORE returning the marker, with the daemon's identity as owner", async () => {
    const root = tempRoot();
    const me = known(process.pid, "7");
    const index = new DaemonRunScopeIndex({
      path: join(root, RUN_SCOPE_INDEX_FILE),
      owner: async () => me,
      identity: fakeIdentity({ [me.pid]: me }),
      reap: fakeReaper().reap,
      table: fakeTable([]),
      roots: () => [],
    });
    const { marker } = await index.open("run-1");
    const file = readIndex(root);
    expect(file.entries).toHaveLength(1);
    expect(file.entries[0]).toMatchObject({
      marker,
      run_id: "run-1",
      state: "open",
      owner: me,
      captured: [],
      scope_start: null,
    });
    const path = join(root, RUN_SCOPE_INDEX_FILE);
    const inode = lstatSync(path).ino;
    await index.settleDeadOwners(); // reaches the publisher, with nothing changed
    expect(lstatSync(path).ino).toBe(inode);
    await index.open("run-2");
    expect(lstatSync(path).ino).not.toBe(inode);
    expect(readIndex(root).entries).toHaveLength(2);
  });

  it.runIf(process.platform !== "win32")(
    "a preparation scope whose record cannot be written refuses: no entry stays and nothing is spawned (#694)",
    async () => {
      const root = tempRoot();
      const dir = join(root, "daemon");
      mkdirSync(dir);
      const me = known(process.pid, "7");
      const index = new DaemonRunScopeIndex({
        path: join(dir, RUN_SCOPE_INDEX_FILE),
        owner: async () => me,
        identity: fakeIdentity({ [me.pid]: me }),
        reap: fakeReaper().reap,
        table: fakeTable([]),
        roots: () => [],
        log: () => {},
      });
      const launch = vi.fn();
      const unsubscribe = observeRunOwnedLaunches(launch);
      const failure = { code: "EACCES", path: expect.stringContaining(dir) };
      chmodSync(dir, 0o500);
      try {
        await expect(
          index.open("thread-preparation:job-1", { requireDurable: true }),
        ).rejects.toMatchObject(failure);
        expect(index.list()).toEqual([]);
        // An ordinary run's scope still degrades to in-process custody (unchanged).
        await expect(index.open("run-1")).resolves.toMatchObject({ marker: expect.any(String) });
        // The thread preparation through the runner's scope: refused before its first
        // Git step — the folder that would need initializing is never touched.
        const project = join(root, "project");
        mkdirSync(project);
        writeFileSync(join(project, "a.txt"), "a\n");
        const prep = threadPreparationScope(index, "job-2");
        await expect(
          ensureThreadWorktree(project, "th-1", {
            openScope: prep.openScope,
            settleScope: prep.settleScope,
            quiet: prep.quiet,
          }),
        ).rejects.toMatchObject(failure);
        expect(launch).not.toHaveBeenCalled();
        expect(existsSync(join(project, ".git"))).toBe(false);
        expect(index.list().map((entry) => entry.run_id)).toEqual(["run-1"]);
      } finally {
        unsubscribe();
        chmodSync(dir, 0o700);
      }
    },
  );

  it("drains a running snapshot before disposal and admits no further checks", async () => {
    const root = tempRoot();
    const path = join(root, RUN_SCOPE_INDEX_FILE);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const snapshot = vi.fn(async () => {
      await gate;
      return [{ pid: 100, ppid: 1, pgid: 100, birth: T0 }];
    });
    const index = new DaemonRunScopeIndex({
      path,
      owner: async () => known(process.pid, "7"),
      table: { snapshot, row: async () => null },
      identity: fakeIdentity({ 100: known(100, "100") }),
      roots: () => [fakeRoot(100, marker)],
    });
    const { marker } = await index.open("run-capture");
    const capture = index.captureTick();
    const closed = index.dispose();
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    await Promise.all([closed, capture]);
    const next = new DaemonRunScopeIndex({ path, roots: () => [] });
    expect(next.list()[0]?.captured).toEqual([{ pid: 100, pgid: 100, birth: T0 }]);
    await index.captureTick();
    expect(snapshot).toHaveBeenCalledOnce();
    await expect(index.recheckFolder(root, new AbortController().signal)).rejects.toThrow(/closed/);
    await next.dispose();
  });

  it("captures a live root's descendants (pid, pgid, birth) and the scope start on the tick, persisted", async () => {
    const root = tempRoot();
    const rows: ProcessTableRow[] = [
      { pid: 100, ppid: process.pid, pgid: 100, birth: T0 },
      { pid: 200, ppid: 100, pgid: 200, birth: T1 }, // a setsid shell
      { pid: 210, ppid: 200, pgid: 200, birth: T1 }, // its tool
      { pid: 999, ppid: 1, pgid: 999, birth: T0 }, // unrelated
    ];
    const index = new DaemonRunScopeIndex({
      path: join(root, RUN_SCOPE_INDEX_FILE),
      owner: async () => known(process.pid, "7"),
      reap: fakeReaper().reap,
      table: fakeTable(rows),
      identity: fakeIdentity({ 100: known(100, "100") }),
      roots: () => [fakeRoot(100, marker)],
    });
    const { marker } = await index.open("run-1");
    const captured = [
      { pid: 100, pgid: 100, birth: T0 },
      { pid: 200, pgid: 200, birth: T1 },
      { pid: 210, pgid: 200, birth: T1 },
    ];
    for (let tick = 0; tick < 2; tick++) {
      await index.captureTick();
      const expected = { captured, scope_start: T0 };
      expect(index.list()[0]).toMatchObject(expected);
      expect(readIndex(root).entries[0]).toMatchObject(expected);
    }
  });

  it.each([
    { name: "already reused", first: "999", last: "999", birth: T1, expected: [] },
    { name: "unchanged", first: "100", last: "100", birth: T1, expected: [100, 200] },
    { name: "reused during the walk", first: "100", last: "999", birth: T0, expected: [] },
  ])(
    "revalidates the root identity around the descendant walk ($name)",
    async ({ first, last, birth, expected }) => {
      const root = tempRoot();
      let reads = 0;
      const index = new DaemonRunScopeIndex({
        path: join(root, RUN_SCOPE_INDEX_FILE),
        owner: async () => known(process.pid, "7"),
        reap: fakeReaper().reap,
        table: fakeTable([
          { pid: 100, ppid: 1, pgid: 100, birth },
          { pid: 200, ppid: 100, pgid: 200, birth: T1 },
        ]),
        identity: { read: async (pid) => known(pid, reads++ === 0 ? first : last) },
        roots: () => [fakeRoot(100, marker)],
      });
      const { marker } = await index.open("run-capture");
      await index.captureTick();
      expect(index.list()[0]!.captured.map((child) => child.pid)).toEqual(expected);
    },
  );

  it("settle hands the recorded rows to the reaper, retires a settled entry and keeps an unresolved one with its outcome", async () => {
    const root = tempRoot();
    const path = join(root, RUN_SCOPE_INDEX_FILE);
    const reaper = fakeReaper();
    const index = new DaemonRunScopeIndex({
      path,
      owner: async () => known(process.pid, "7"),
      reap: reaper.reap,
      table: fakeTable([{ pid: 100, ppid: process.pid, pgid: 100, birth: T0 }]),
      identity: fakeIdentity({ 100: known(100, "100") }),
      roots: () => [fakeRoot(100, marker)],
    });
    const { marker } = await index.open("run-1");
    await index.captureTick();
    const outcome = await index.settle("run-1", marker);
    expect(outcome.settled).toBe(true);
    expect(reaper.calls[0]).toMatchObject({
      marker,
      scopeStart: T0,
      captured: [{ pid: 100, pgid: 100, birth: T0 }],
    });
    expect(readIndex(root).entries).toEqual([]);

    // An unsettled reap keeps the entry as unresolved with its outcome summary.
    const survivor = settledOutcome({
      settled: false,
      survivors: [{ pid: 4711, startToken: "ps:x" }],
      reusedGroups: [77],
    });
    const second = new DaemonRunScopeIndex({
      path,
      owner: async () => known(process.pid, "7"),
      reap: fakeReaper({}).reap,
      table: fakeTable([]),
      roots: () => [],
    });
    const { marker: m2 } = await second.open("run-2");
    const kept = new DaemonRunScopeIndex({
      path,
      owner: async () => known(process.pid, "7"),
      reap: fakeReaper({ [m2]: survivor }).reap,
      table: fakeTable([]),
      roots: () => [],
    });
    await kept.settle("run-2", m2);
    expect(readIndex(root).entries[0]).toMatchObject({
      marker: m2,
      state: "unresolved",
      outcome: { survivors: [4711], reused_groups: [77], ended: 0 },
    });
  });

  it("settle hands the reaper the entry's opening time as scopeStartAt (the census skips older processes); a row without opened_at hands null, the full census (round 5)", async () => {
    const root = tempRoot();
    const path = join(root, RUN_SCOPE_INDEX_FILE);
    const reaper = fakeReaper();
    const index = new DaemonRunScopeIndex({
      path,
      owner: async () => known(process.pid, "7"),
      reap: reaper.reap,
      table: fakeTable([]),
      identity: fakeIdentity({}),
      roots: () => [],
    });
    const before = Date.now();
    const { marker } = await index.open("run-1");
    const openedAt = readIndex(root).entries[0]?.["opened_at"];
    expect(typeof openedAt).toBe("string");
    expect(Date.parse(openedAt as string)).toBeGreaterThanOrEqual(before - 1);
    await index.settle("run-1", marker);
    expect(reaper.calls).toHaveLength(1);
    expect(reaper.calls[0]?.scopeStartAt).toBe(openedAt);

    // A startup settlement of an entry recorded without an opening time keeps
    // the full census: the reaper is handed no age.
    const legacyPath = join(root, "legacy.json");
    const legacyMarker = mintRunScopeMarker();
    const shortMarker = mintRunScopeMarker();
    writeFileSync(
      legacyPath,
      JSON.stringify({
        schema_version: 1,
        entries: [
          {
            marker: shortMarker,
            run_id: "run-short",
            owner: known(4242, "4242"),
            state: "open",
            opened_at: "x",
            scope_start: null,
            root_groups: [],
            captured: [],
          },
          {
            marker: legacyMarker,
            run_id: "run-legacy",
            owner: known(4242, "4242"),
            state: "open",
            scope_start: null,
            root_groups: [],
            captured: [],
          },
        ],
      }),
    );
    const legacy = new DaemonRunScopeIndex({
      path: legacyPath,
      identity: fakeIdentity({}),
      reap: reaper.reap,
      table: fakeTable([]),
      roots: () => [],
    });
    await legacy.settleDeadOwners();
    expect(reaper.calls.map((c) => c.marker)).toEqual([marker, shortMarker, legacyMarker]);
    expect(reaper.calls[2]?.scopeStartAt).toBeNull();
    expect(reaper.calls[1]).toMatchObject({
      marker: shortMarker,
      captured: [],
      rootGroups: [],
      scopeStart: null,
    });
    expect(JSON.parse(readFileSync(legacyPath, "utf8")).entries).toEqual([]);
  });

  it("start: reaps a dead generation's scopes, spares a live owner's, never touches an unindexed marker, treats a missing file as empty and an unreadable one as unknown (preserved aside)", async () => {
    const root = tempRoot();
    const path = join(root, RUN_SCOPE_INDEX_FILE);
    const deadDaemon = known(4242, "4242");
    const liveDaemon = known(5151, "5151");
    const deadMarker = mintRunScopeMarker();
    const liveMarker = mintRunScopeMarker();
    const strangerMarker = mintRunScopeMarker(); // grammar-shaped, NOT in the index
    writeFileSync(
      path,
      JSON.stringify({
        schema_version: 1,
        entries: [
          {
            marker: deadMarker,
            run_id: "run-dead",
            owner: deadDaemon,
            state: "open",
            opened_at: "x",
            scope_start: T0,
            root_groups: [],
            captured: [{ pid: 210, pgid: 200, birth: T1 }],
          },
          {
            marker: liveMarker,
            run_id: "run-live",
            owner: liveDaemon,
            state: "open",
            opened_at: "x",
            scope_start: null,
            root_groups: [],
            captured: [],
          },
        ],
      }),
    );
    const reaper = fakeReaper();
    const index = new DaemonRunScopeIndex({
      path,
      identity: fakeIdentity({ 5151: liveDaemon }), // 4242 is gone (or recycled)
      reap: reaper.reap,
      table: fakeTable([]),
      roots: () => [],
    });
    const actions = await index.settleDeadOwners();
    expect(reaper.calls.map((c) => c.marker)).toEqual([deadMarker]);
    expect(reaper.calls[0]).toMatchObject({
      scopeStart: T0,
      captured: [{ pid: 210, pgid: 200, birth: T1 }],
    });
    expect(reaper.calls.some((c) => c.marker === strangerMarker)).toBe(false);
    expect(actions.join("\n")).toMatch(/run-dead: settled/);
    expect(actions.join("\n")).toMatch(/run-live: owner 5151 is live; untouched/);
    const after = readIndex(root).entries;
    expect(after.map((e) => e["marker"])).toEqual([liveMarker]);

    // Crash before the first index write: no file, nothing to do.
    const empty = new DaemonRunScopeIndex({
      path: join(root, "absent.json"),
      reap: reaper.reap,
      table: fakeTable([]),
      roots: () => [],
    });
    expect(await empty.settleDeadOwners()).toEqual([]);
    // Corrupt file: UNKNOWN, not empty — disclosed, preserved aside, index usable.
    const corruptPath = join(root, "corrupt.json");
    writeFileSync(corruptPath, "{not json");
    const disclosures: string[] = [];
    const corrupt = new DaemonRunScopeIndex({
      path: corruptPath,
      reap: reaper.reap,
      table: fakeTable([]),
      roots: () => [],
      log: (message) => disclosures.push(message),
    });
    // The disclosure is also a startup action (crash_gc_scopes), not only a log line.
    const corruptActions = await corrupt.settleDeadOwners();
    expect(corruptActions).toHaveLength(1);
    expect(corruptActions[0]).toMatch(/unreadable .*parse failed.*preserved as .*UNKNOWN/);
    expect(disclosures.join("\n")).toMatch(/unreadable .*parse failed.*UNKNOWN/);
    const aside = readdirSync(root).find((name) => name.startsWith("corrupt.json.unreadable-"));
    expect(aside).toBeDefined();
    expect(readFileSync(join(root, aside!), "utf8")).toBe("{not json");
    // The index stays usable: a new run is recorded in a fresh file.
    await corrupt.open("run-after-corrupt");
    expect(JSON.parse(readFileSync(corruptPath, "utf8")).entries).toHaveLength(1);
    // A readable, well-formed file is never moved aside; a missing one is simply empty.
    expect(disclosures).toHaveLength(1);
  });

  it("settle is bounded by ONE deadline: a seed hung on its table read cannot extend it; a fast seed leaves the reap the remainder (fix round 3)", async () => {
    const root = mkdtempSync(join(tmpdir(), "cx-scope-"));
    const hungRow = new Promise<never>(() => {});
    const hung = fakeReaper();
    const index = new DaemonRunScopeIndex({
      path: join(root, RUN_SCOPE_INDEX_FILE),
      owner: async () => known(process.pid, "self"),
      reap: hung.reap,
      table: { snapshot: async () => [], row: () => hungRow },
      identity: fakeIdentity({ 100: known(100, "100") }),
      roots: () => [fakeRoot(100, "x")],
      deadlineMs: 200,
    });
    const { marker } = await index.open("run-hung");
    void index.seedRoot(fakeRoot(100, marker)); // the refinement never returns from `ps -p`
    const started = Date.now();
    const outcome = await index.settle("run-hung", marker);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(outcome.settled).toBe(true);
    // The reap received what was left of the one deadline, not a fresh one.
    expect(hung.calls[0]?.deadlineMs).toBeGreaterThanOrEqual(0);
    expect(hung.calls[0]?.deadlineMs).toBeLessThanOrEqual(10);
    // The synchronous seed landed before the hang: the group is on record.
    expect(hung.calls[0]?.rootGroups?.map((g) => g.pgid)).toEqual([100]);

    const fast = fakeReaper();
    const quick = new DaemonRunScopeIndex({
      path: join(root, "quick-" + RUN_SCOPE_INDEX_FILE),
      owner: async () => known(process.pid, "self"),
      reap: fast.reap,
      table: fakeTable([{ pid: 100, ppid: process.pid, pgid: 100, birth: T0 }]),
      identity: fakeIdentity({ 100: known(100, "100") }),
      roots: () => [fakeRoot(100, "x")],
      // A production-sized budget keeps the margin far above scheduling
      // delay on a loaded host; a fast seed spends almost none of it.
      deadlineMs: 5_000,
    });
    const quickMarker = (await quick.open("run-fast")).marker;
    void quick.seedRoot(fakeRoot(100, quickMarker));
    await quick.settle("run-fast", quickMarker);
    expect(fast.calls[0]?.deadlineMs).toBeGreaterThan(2_500);
    expect(fast.calls[0]?.deadlineMs).toBeLessThanOrEqual(5_000);
  }, 15_000);

  it("a seed refinement still pending when settlement stops waiting for it starts no read and records nothing afterwards; the spawn-time group and the kept entry stand (both directions)", async () => {
    const run = async (late: boolean) => {
      const root = tempRoot();
      const path = join(root, RUN_SCOPE_INDEX_FILE);
      const reads: string[] = [];
      let answer!: () => void;
      const tableAnswer = new Promise<void>((resolve) => (answer = resolve));
      const calls: ScopeReapOptions[] = [];
      const index = new DaemonRunScopeIndex({
        path,
        owner: async () => known(process.pid, "self"),
        reap: async (opts) => {
          calls.push(opts);
          // What the real reap reports when the seed wait left it no budget.
          return late
            ? settledOutcome({
                settled: false,
                incomplete: true,
                completeness: "not_provable",
                completenessReason: "settlement deadline expired before every source was read",
              })
            : settledOutcome();
        },
        identity: {
          async read(pid: number): Promise<ProcessIdentity> {
            reads.push(`identity ${pid}`);
            return known(100, "100");
          },
        },
        table: {
          snapshot: async () => [],
          async row(pid) {
            reads.push(`row ${pid}`);
            await tableAnswer;
            return { pid: 100, ppid: process.pid, pgid: 100, birth: T0 };
          },
        },
        roots: () => [],
        deadlineMs: late ? 100 : 5_000,
      });
      const { marker } = await index.open("run-seed");
      const seeding = index.seedRoot(fakeRoot(100, marker));
      await vi.waitFor(() => expect(reads).toEqual(["identity 100", "row 100"]));
      if (!late) answer(); // the table answers while the settlement still waits
      await index.settle("run-seed", marker);
      const recorded = readFileSync(path, "utf8");
      if (late) answer(); // ...or only after the settlement stopped waiting
      await seeding;
      return { reads, calls, recorded, after: readFileSync(path, "utf8"), entries: index.list() };
    };
    const late = await run(true);
    // The group recorded at spawn was handed to the reap, and the entry keeps its obligation.
    expect(late.calls[0]?.rootGroups).toEqual([
      { pgid: 100, leaderPid: 100, leaderBirth: null, leaderIdentity: known(100, "100") },
    ]);
    expect(late.entries).toMatchObject([
      { state: "unresolved", root_groups: [{ pgid: 100, leader_birth: null }], captured: [] },
    ]);
    // The late answer started no second identity read and refined nothing.
    expect(late.reads).toEqual(["identity 100", "row 100"]);
    expect(late.after).toBe(late.recorded);
    // In time, the same answer refines the group before the reap.
    const timely = await run(false);
    expect(timely.reads).toEqual(["identity 100", "row 100", "identity 100"]);
    expect(timely.calls[0]?.rootGroups?.[0]?.leaderBirth).toBe(T0);
  }, 15_000);

  it("settlement never waits for ANOTHER run's seed: a slow refinement elsewhere leaves this run its whole budget, which starts at settlement entry (round 4, Astra R3)", async () => {
    const root = mkdtempSync(join(tmpdir(), "cx-scope-"));
    const never = new Promise<never>(() => {});
    const reaper = fakeReaper();
    // Astra's shape taken to its limit: the OTHER run's refinement never
    // returns from its identity or table read. A settlement that waited for
    // it would spend this run's whole production-sized budget (5 s) and hand
    // the reap nothing; the margins below stay far above scheduling delay on
    // a loaded host.
    const index = new DaemonRunScopeIndex({
      path: join(root, RUN_SCOPE_INDEX_FILE),
      owner: async () => known(process.pid, "self"),
      reap: reaper.reap,
      table: { snapshot: async () => [], row: () => never },
      identity: { read: () => never },
      roots: () => [],
      deadlineMs: 5_000,
    });
    const other = await index.open("run-other");
    void index.seedRoot(fakeRoot(100, other.marker)); // a refinement that never ends
    const mine = await index.open("run-mine");
    const started = Date.now();
    const outcome = await index.settle("run-mine", mine.marker);
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(outcome.settled).toBe(true);
    const call = reaper.calls.find((c) => c.marker === mine.marker);
    // The reap received (almost) the whole budget: nothing was spent waiting
    // for the other run's seed.
    expect(call?.deadlineMs).toBeGreaterThan(2_500);
    expect(call?.deadlineMs).toBeLessThanOrEqual(5_000);
  }, 15_000);

  it("an entry whose census is unsupported (Windows) is retired after disclosure, never kept forever", async () => {
    const root = tempRoot();
    const path = join(root, RUN_SCOPE_INDEX_FILE);
    const unsupported = settledOutcome({
      coverage: "tree_only",
      census: "unsupported",
      settled: false,
    });
    const index = new DaemonRunScopeIndex({
      path,
      owner: async () => known(process.pid, "7"),
      reap: fakeReaper({}).reap,
      table: fakeTable([]),
      roots: () => [],
    });
    const { marker } = await index.open("run-win");
    const log = vi.fn();
    const retiring = new DaemonRunScopeIndex({
      path,
      log,
      owner: async () => known(process.pid, "7"),
      reap: fakeReaper({ [marker]: unsupported }).reap,
      table: fakeTable([]),
      roots: () => [],
    });
    const outcome = await retiring.settle("run-win", marker);
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(
        /run-win: UNRESOLVED \(tree_only, census unsupported.*retired without proof/,
      ),
    );
    expect(outcome.settled).toBe(false);
    expect(readIndex(root).entries).toEqual([]);
  });

  it("start: one look at the processes settles a long list, and only a row with somebody alive is reaped, on its own", async () => {
    const path = join(tempRoot(), RUN_SCOPE_INDEX_FILE);
    const markers = Array.from({ length: 120 }, () => mintRunScopeMarker());
    const busy = markers[70]!;
    const captured = markers[90]!;
    const dead = known(4242, "4242");
    const rows: ProcessTableRow[] = [800, 900].map((pid) => ({
      pid,
      ppid: 1,
      pgid: pid,
      birth: T1,
    }));
    const environs: Record<number, string> = { 800: `${busy}=1\0`, 900: "PATH=/x\0" };
    writeFileSync(
      path,
      JSON.stringify({
        schema_version: 1,
        entries: markers.map((marker, i) => ({
          marker,
          run_id: `run-${i}`,
          owner: i % 2 ? dead : null, // measured or not, that daemon is gone
          state: "unresolved",
          opened_at: "2026-10-12T00:00:00.000Z",
          scope_start: T0,
          root_groups: [],
          captured: marker === captured ? [{ pid: 900, pgid: 900, birth: T1 }] : [],
        })),
      }),
    );
    const reads = { scans: 0, tables: 0, owner: 0 };
    const signalled: number[] = [];
    const reaps: string[] = [];
    let running = 0;
    const census = createLinuxScopeCensusReader({
      listProc: async () => {
        reads.scans += 1;
        return Object.keys(environs);
      },
      readTextFile: async (file) => {
        const environ = environs[Number(file.split("/")[2])];
        if (environ === undefined) throw Object.assign(new Error("gone"), { code: "ENOENT" });
        return environ;
      },
      selfUid: 501,
    });
    const identity = {
      async read(pid: number): Promise<ProcessIdentity> {
        if (pid === dead.pid) reads.owner += 1;
        return pid in environs
          ? known(pid, String(pid))
          : { status: "missing", pid, platform: "linux" };
      },
    };
    const index = new DaemonRunScopeIndex({
      path,
      identity,
      table: {
        snapshot: async () => {
          reads.tables += 1;
          return [...rows];
        },
        row: async (pid) => rows.find((row) => row.pid === pid) ?? null,
      },
      reap: async (opts) => {
        if (!opts.lookOnly) {
          reaps.push(opts.marker);
          expect(running++).toBe(0); // one ladder at a time, each with its own deadline
          expect(opts.deadlineMs).toBeUndefined();
        }
        const outcome = await reapScopeMembers({
          ...opts,
          census,
          identity,
          platform: "linux",
          probeIntervalMs: 1,
          signal: (pid) => {
            expect(opts.lookOnly).toBeUndefined();
            signalled.push(pid);
            delete environs[pid];
            rows.splice(0, rows.length, ...rows.filter((row) => row.pid !== pid));
          },
        });
        if (!opts.lookOnly) running -= 1;
        return outcome;
      },
      roots: () => [],
    });

    const actions = await index.settleDeadOwners();

    expect(actions).toHaveLength(markers.length);
    markers.forEach((marker, i) => {
      const ended = marker === busy || marker === captured ? 1 : 0;
      expect(actions[i]).toMatch(new RegExp(`of run run-${i}: settled .*ended ${ended},`));
    });
    expect(reaps).toEqual([busy, captured]);
    expect(signalled).toEqual([800, 900]);
    expect(index.list()).toEqual([]);
    // The look's few reads and the two ladders' own, where each row used to take its own.
    expect(reads.owner).toBe(1);
    expect(reads.scans).toBeLessThan(12);
    expect(reads.tables).toBeLessThan(12);
  });

  it("start: a look that could not finish leaves the rows it saw nobody for to the next start, and only a row with somebody is reaped", async () => {
    const path = join(tempRoot(), RUN_SCOPE_INDEX_FILE);
    const cut = settledOutcome({ settled: false, incomplete: true });
    const failed = settledOutcome({ settled: false, census: "failed", censusFailure: "ps failed" });
    const marked = Array.from({ length: 4 }, () => mintRunScopeMarker());
    const [first, second, , seen] = marked as [string, string, string, string];
    const reaper = fakeReaper({ [first]: cut, [second]: failed });
    const reap = async (opts: ScopeReapOptions) => {
      const outcome = await reaper.reap(opts);
      return opts.marker === seen && opts.lookOnly
        ? { ...cut, unreadable: [{ pid: 7, reason: "seen_not_measured" }] }
        : outcome;
    };
    const make = () =>
      new DaemonRunScopeIndex({
        path,
        identity: fakeIdentity({}),
        reap,
        table: fakeTable([]),
        roots: () => [],
      });
    writeFileSync(
      path,
      JSON.stringify({
        schema_version: 1,
        entries: marked.map((marker, i) => ({
          marker,
          run_id: `run-${i}`,
          owner: null,
          state: "open",
          opened_at: "2026-10-12T00:00:00.000Z",
          scope_start: null,
          root_groups: [],
          captured: [],
        })),
      }),
    );
    const actions = await make().settleDeadOwners();
    expect(actions.map((action) => /settled|UNRESOLVED/.exec(action)?.[0])).toEqual([
      "UNRESOLVED",
      "UNRESOLVED",
      "settled",
      "settled",
    ]);
    expect(reaper.calls.map((call) => [call.marker, call.lookOnly])).toEqual([
      ...marked.map((marker) => [marker, true]),
      [seen, undefined],
    ]);
    expect(make().list()).toMatchObject([
      { run_id: "run-0", state: "unresolved", outcome: { incomplete: true } },
      { run_id: "run-1", state: "unresolved", outcome: { census: "failed" } },
    ]);
  });

  it("start: retiring a census-less (Windows) entry says so: unresolved, retired without proof", async () => {
    const root = tempRoot();
    const path = join(root, RUN_SCOPE_INDEX_FILE);
    const dead = new DaemonRunScopeIndex({
      path,
      owner: async () => known(4_000_000, "7"),
      reap: fakeReaper().reap,
      table: fakeTable([]),
      roots: () => [],
    });
    const { marker } = await dead.open("run-win-crash");
    const unsupported = settledOutcome({
      coverage: "tree_only",
      census: "unsupported",
      settled: false,
    });
    const next = new DaemonRunScopeIndex({
      path,
      owner: async () => known(process.pid, "8"),
      identity: fakeIdentity({}),
      reap: fakeReaper({ [marker]: unsupported }).reap,
      table: fakeTable([]),
      roots: () => [],
    });
    const [action] = await next.settleDeadOwners();
    expect(action).toMatch(/UNRESOLVED \(tree_only, census unsupported/);
    expect(action).toMatch(/retired without proof/);
    expect(readIndex(root).entries).toEqual([]);
  });

  it("a malformed row stays in the index verbatim, disclosed UNKNOWN, while recognized rows keep their custody (#613)", async () => {
    const root = tempRoot();
    const path = join(root, RUN_SCOPE_INDEX_FILE);
    const row = (runId: string, over: Record<string, unknown> = {}) => ({
      marker: mintRunScopeMarker(),
      run_id: runId,
      owner: null,
      state: "open",
      opened_at: "x",
      scope_start: null,
      root_groups: [],
      captured: [],
      ...over,
    });
    const valid = row("recognized");
    // A malformed captured row makes only ITS row unknown, never the whole file.
    const malformed = row("unknown", { captured: [{ pid: "not-a-number" }] });
    writeFileSync(path, JSON.stringify({ schema_version: 1, entries: [null, valid, malformed] }));
    const disclosures: string[] = [];
    const reaper = fakeReaper();
    const index = new DaemonRunScopeIndex({
      path,
      identity: fakeIdentity({}),
      reap: reaper.reap,
      table: fakeTable([]),
      roots: () => [],
      log: (message) => disclosures.push(message),
    });
    expect(index.list().map((entry) => entry.run_id)).toEqual(["recognized"]);
    const actions = await index.settleDeadOwners();
    // Only the recognized row is settled; an unknown row is never reaped or erased.
    expect(reaper.calls.map((call) => call.marker)).toEqual([valid.marker]);
    expect(actions.join("\n")).toMatch(/2 unrecognized row\(s\) \(first #0\).*UNKNOWN/);
    expect(disclosures.join("\n")).toMatch(/unrecognized row/);
    expect(readdirSync(root).some((name) => name.includes(".unreadable-"))).toBe(false);
    // The rewrite keeps the unknown rows for the host's Panic view; it is compact.
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain("\n");
    expect(JSON.parse(text)).toEqual({ schema_version: 1, entries: [null, malformed] });
  });

  it("a PRESENT but malformed membership container (captured or root_groups not an array) stays an unknown row and is disclosed; a missing one keeps the compatibility default (round 4)", async () => {
    const root = tempRoot();
    const row = (over: Record<string, unknown>) => ({
      marker: mintRunScopeMarker(),
      run_id: "r",
      owner: null,
      state: "open",
      opened_at: "x",
      scope_start: null,
      root_groups: [],
      captured: [],
      ...over,
    });
    const reaper = fakeReaper();
    const make = (name: string, entry: Record<string, unknown>) => {
      const path = join(root, name);
      const original = JSON.stringify({ schema_version: 1, entries: [entry] });
      writeFileSync(path, original);
      const index = new DaemonRunScopeIndex({
        path,
        identity: fakeIdentity({}),
        reap: reaper.reap,
        table: fakeTable([]),
        roots: () => [],
        log: () => {},
      });
      return { path, original, index };
    };
    // Object-valued `captured` carrying a real pid/pgid/birth: unknown, never [].
    const captured = make("captured.json", row({ captured: { pid: 100, pgid: 100, birth: T0 } }));
    expect((await captured.index.settleDeadOwners()).join("\n")).toMatch(
      /1 unrecognized row\(s\) \(first #0\)/,
    );
    expect(captured.index.list()).toEqual([]);
    // Opening another run afterwards never drops the unknown row silently.
    await captured.index.open("run-after");
    const after = JSON.parse(readFileSync(captured.path, "utf8")) as { entries: unknown[] };
    expect(after.entries[0]).toEqual(JSON.parse(captured.original).entries[0]);
    expect(after.entries[1]).toMatchObject({ run_id: "run-after", state: "open" });
    // Object-valued `root_groups`: the same path.
    const groups = make(
      "groups.json",
      row({ root_groups: { pgid: 100, leader_pid: 100, leader_birth: null } }),
    );
    expect((await groups.index.settleDeadOwners()).join("\n")).toMatch(/unrecognized row/);
    expect(groups.index.list()).toEqual([]);
    // A MISSING container is the compatibility default: the row loads as-is.
    const legacy = row({});
    delete (legacy as Record<string, unknown>)["captured"];
    delete (legacy as Record<string, unknown>)["root_groups"];
    const missing = make("missing.json", legacy);
    expect(missing.index.list()).toMatchObject([{ run_id: "r", root_groups: [], captured: [] }]);
    expect((await missing.index.settleDeadOwners()).join("\n")).not.toMatch(/unrecognized/);
    expect(readdirSync(root).some((n) => n.startsWith("missing.json.unreadable-"))).toBe(false);
  });

  it("scope_start keeps the EARLIEST birth when a later-born root is seeded first (NIT)", async () => {
    const root = tempRoot();
    const rows: ProcessTableRow[] = [
      { pid: 100, ppid: process.pid, pgid: 100, birth: T1 }, // born later, seeded first
      { pid: 300, ppid: process.pid, pgid: 300, birth: T0 }, // born earlier
      { pid: 400, ppid: process.pid, pgid: 400, birth: T1 },
    ];
    const index = new DaemonRunScopeIndex({
      path: join(root, RUN_SCOPE_INDEX_FILE),
      owner: async () => known(process.pid, "7"),
      reap: fakeReaper().reap,
      table: fakeTable(rows),
      identity: fakeIdentity({
        100: known(100, "100"),
        300: known(300, "300"),
        400: known(400, "400"),
      }),
      roots: () => [fakeRoot(100, marker), fakeRoot(300, marker), fakeRoot(400, marker)],
    });
    const { marker } = await index.open("run-floor");
    await index.seedRoot(fakeRoot(100, marker));
    expect(index.list()[0]!.scope_start).toBe(T1);
    await index.seedRoot(fakeRoot(300, marker));
    expect(index.list()[0]!.scope_start).toBe(T0);
    await index.seedRoot(fakeRoot(400, marker));
    expect(index.list()[0]!.scope_start).toBe(T0);
    expect(index.list()[0]!.root_groups).toEqual([
      { pgid: 100, leader_pid: 100, leader_birth: T1, leader_identity: known(100, "100") },
      { pgid: 300, leader_pid: 300, leader_birth: T0, leader_identity: known(300, "300") },
      { pgid: 400, leader_pid: 400, leader_birth: T1, leader_identity: known(400, "400") },
    ]);
  });
});

/** The shell leaves a real sleep in its group. For the restart case keep the leader
 * alive until its measured birth is durable. Track the sleep before any wait. */
async function shortRootLeavingSleep(
  marker: string,
  own: Identity[],
  tail: "short" | "immediate" | (() => Promise<unknown>),
) {
  const hold = typeof tail === "function";
  const suffix = hold ? "; read line" : tail === "short" ? "; /bin/sleep 0.1" : "";
  let release = () => {};
  for await (const event of spawnProcess(
    "/bin/sh",
    ["-c", "/bin/sleep 600 & echo sleep:$!" + suffix],
    {
      env: { [marker]: "1" },
      keepStdinOpen: hold,
      onSpawn: (io) => {
        release = () => io.end();
      },
    },
  )) {
    if (event.type !== "stdout" || !event.line.startsWith("sleep:")) continue;
    try {
      const pid = publishedPid(event.line.slice(6), "background sleep");
      own.push(...(await identify([pid])));
      if (hold) await tail();
    } finally {
      if (hold) release();
    }
  }
  expect(own).toHaveLength(1);
  expect(await allAlive(own)).toBe(true);
  return own[0]!.pid;
}

describe.runIf(process.platform !== "win32")(
  "root group seeded at spawn (fix round 1 item 2)",
  () => {
    it("a short root that exits before the first tick still leaves its group on record, and its background /bin/sleep is ended at the barrier", async () => {
      const root = tempRoot();
      const index = new DaemonRunScopeIndex({ path: join(root, RUN_SCOPE_INDEX_FILE) });
      const own: Identity[] = [];
      try {
        const { marker } = await index.open("run-short");
        const sleepPid = await shortRootLeavingSleep(marker, own, "short");
        const entry = index.list()[0]!;
        expect(entry.root_groups).toHaveLength(1);
        expect(entry.root_groups[0]!.leader_identity?.status).toBe("known");
        // No captureTick was ever called: only the spawn-time seed exists.
        const outcome = await index.settle("run-short", marker);
        expect(outcome.ended.map((m) => m.pid)).toContain(sleepPid);
        expect(outcome.settled).toBe(true);
        expect(allEnded(own)).toBe(true);
      } finally {
        index.dispose();
        await endIdentified(own);
      }
    }, 30_000);

    it("a root that exits within milliseconds still leaves its group on record (synchronous seed) and its background /bin/sleep is ended (item 10)", async () => {
      const root = tempRoot();
      const index = new DaemonRunScopeIndex({ path: join(root, RUN_SCOPE_INDEX_FILE) });
      const own: Identity[] = [];
      try {
        const { marker } = await index.open("run-ms");
        // No `/bin/sleep 0.1` tail this time: the shell exits as soon as it has
        // started the background sleep — before any table read could land.
        const sleepPid = await shortRootLeavingSleep(marker, own, "immediate");
        const entry = index.list()[0]!;
        expect(entry.root_groups).toHaveLength(1);
        expect(entry.root_groups[0]!.leader_identity?.status).toBe("known");
        const outcome = await index.settle("run-ms", marker);
        expect(outcome.ended.map((m) => m.pid)).toContain(sleepPid);
        expect(allEnded(own)).toBe(true);
      } finally {
        index.dispose();
        await endIdentified(own);
      }
    }, 30_000);

    it("a daemon that crashed before the first tick: the next start settles the seeded group and ends the leftover", async () => {
      const root = tempRoot();
      const path = join(root, RUN_SCOPE_INDEX_FILE);
      const dying = new DaemonRunScopeIndex({ path });
      const own: Identity[] = [];
      try {
        const { marker } = await dying.open("run-crashed");
        // The root lives until its spawn-time seed is on disk WITH the leader's
        // birth (only a live leader's birth can be read), then exits; the
        // daemon then "crashes" (no tick, no settle).
        await shortRootLeavingSleep(marker, own, () =>
          vi.waitFor(() => expect(readIndex(root).entries[0]?.["scope_start"]).toBeTruthy(), {
            timeout: 10_000,
          }),
        );
        dying.dispose();
        const persisted = readIndex(root).entries[0]!;
        expect((persisted["root_groups"] as unknown[]).length).toBe(1);
        expect(persisted["scope_start"]).toBeTruthy();
        // Next daemon life: the previous owner's identity is gone.
        const next = new DaemonRunScopeIndex({ path, identity: fakeIdentity({}), roots: () => [] });
        const actions = await next.settleDeadOwners();
        expect(actions.join("\n")).toMatch(/run-crashed: settled/);
        expect(allEnded(own)).toBe(true);
        expect(readIndex(root).entries).toEqual([]);
      } finally {
        dying.dispose();
        await endIdentified(own);
      }
    }, 30_000);
  },
);

describe("daemon lifecycle wiring", () => {
  it("startup crash GC settles scopes BEFORE the workspace sweep and discloses each action", async () => {
    const root = tempRoot();
    const order: string[] = [];
    // A store the sweep refuses to walk: its one action marks when the sweep ran.
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", root);
    writeFileSync(join(root, "projects"), "");
    await runStartupCrashGc({
      daemonDir: root,
      diagnostics: {
        record: (record) => {
          order.push(`${record.stage}:${record.message}`);
          return true;
        },
      },
      runScopes: {
        settleDeadOwners: async () => [
          "scope abc of run r: settled (marker+capture, census ok)",
          "scope def of run s: UNRESOLVED (marker, census failed)",
        ],
      },
    }).finally(() => vi.unstubAllEnvs());
    expect(
      order.filter((event) =>
        /^crash_gc_scopes:|^crash_gc_sweep:sweep: kept namespace/.test(event),
      ),
    ).toEqual([
      "crash_gc_scopes:scopes: scope abc of run r: settled (marker+capture, census ok)",
      "crash_gc_scopes:scopes: scope def of run s: UNRESOLVED (marker, census failed)",
      `crash_gc_sweep:sweep: kept namespace ${join(root, "projects")}: not a plain directory`,
    ]);
  });
});
