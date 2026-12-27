/** Successive observations of one scope. All tables, clocks, identities,
 * publications and signal decisions belong to the fixture. */
import { describe, expect, it } from "vitest";
import {
  createLinuxScopeCensusReader,
  LINUX_CONCURRENCY,
  NO_GROUP_BASIS,
  ScopeReaper,
  type ProcessIdentity,
  type ProcessTableRow,
  type ScopeCensusReader,
  type ScopeReapOptions,
  type ScopeReapOutcome,
} from "@claudexor/core";
import {
  keepingProven,
  parseEntry,
  reapRow,
  reapSources,
  retireOrKeepRow,
  type RunScopeEntry,
  type ScopeReap,
} from "./run-scope-index-rows.js";
import { RowProof, settleRowsAtStart, sharedLook } from "./run-scope-start.js";
import { BIRTH, known, LATER, row } from "./test-support/scope-recheck-fakes.js";

const line = (pid: number, pgid = pid, birth = LATER): ProcessTableRow => ({
  pid,
  pgid,
  ppid: 1,
  birth,
});
const root = { pgid: 200, leader_pid: 200, leader_birth: BIRTH };
const leader = line(200);
const child = line(201, 200);
const marked = line(300);
const settledAt = new Date(Date.parse(LATER) + 1000).toISOString();
const entry = (over: Partial<RunScopeEntry> = {}) =>
  row("old", {
    state: "open",
    scope_start: BIRTH,
    root_groups: [root],
    captured: [{ pid: 200, pgid: 200, birth: BIRTH }],
    ...over,
  });
const reload = (before: RunScopeEntry) => parseEntry(JSON.parse(JSON.stringify(before)))!;

interface Frame {
  rows: ProcessTableRow[];
  marker?: number;
  confirmed?: boolean;
  unreadable?: boolean;
  failed?: boolean;
  leader?: ProcessIdentity;
}

/** Each full census starts the next frame. A targeted confirmation stays in that frame. */
function history(old: RunScopeEntry, frames: Frame[], extra: Partial<ScopeReapOptions> = {}) {
  const decisions: number[] = [];
  const writes: RunScopeEntry[] = [];
  const retired: RunScopeEntry[] = [];
  const outcomes: ScopeReapOutcome[] = [];
  const entries = [old];
  const reads = { scans: 0, snapshots: 0, confirmed: [] as number[] };
  let frame = frames[0]!;
  let now = 0;
  const table = {
    snapshot: async () => {
      reads.snapshots++;
      return frame.rows;
    },
    row: async (pid: number) => frame.rows.find((r) => r.pid === pid) ?? null,
  };
  const read = async (pid: number): Promise<ProcessIdentity> => {
    if (pid === 200 && frame.leader) return frame.leader;
    return frame.rows.some((r) => r.pid === pid)
      ? known(pid)
      : { status: "missing", pid, platform: "linux" };
  };
  const census: ScopeCensusReader = {
    census: async (markers) => {
      frame = frames[Math.min(reads.scans++, frames.length - 1)]!;
      if (frame.failed) return { status: "failed", reason: "fixture" };
      return {
        status: "ok",
        members: new Map(markers.map((marker) => [marker, frame.marker ? [frame.marker] : []])),
        unreadable: frame.unreadable ? 1 : 0,
      };
    },
    confirm: async (pid) => {
      reads.confirmed.push(pid);
      return frame.confirmed ?? (frame.unreadable ? null : !!frame.marker);
    },
  };
  const inspect: ScopeReap = async (opts) => {
    const result = await new ScopeReaper().reap({
      ...opts,
      table: opts.table ?? table,
      census,
      identity: { read, readRunning: read },
      excludePids: [1, 999],
      platform: "linux",
      now: () => now,
      deadlineTimer: () => new Promise<void>(() => {}),
      sleep: async (ms) => {
        now += ms;
        await new Promise((resolve) => setImmediate(resolve));
      },
      signal: (pid) => {
        decisions.push(pid);
        throw Object.assign(new Error("fixture"), { code: "EPERM" });
      },
      ...extra,
    });
    outcomes.push(result);
    return result;
  };
  const reap = keepingProven(
    inspect,
    () => entries,
    async () => {
      writes.push(reload(old));
      return true;
    },
  );
  const record = (item: RunScopeEntry, result: ScopeReapOutcome) =>
    retireOrKeepRow(entries, item, result, () => settledAt, [(copy) => retired.push(copy)]);
  const start = async () => {
    const actions = await settleRowsAtStart([...entries], {
      ownerLive: async () => false,
      reap,
      table,
      record,
    });
    expect(actions.join(" ")).not.toMatch(/reap failed/);
  };
  const next = async () => {
    const result = await reapRow(old, reap, { table });
    record(old, result);
    return result;
  };
  return { start, next, inspect, reap, entries, decisions, reads, writes, retired, outcomes };
}

describe("a recorded group across observations (INV-144)", () => {
  it("shares the startup census and snapshot while bounding individual reads", async () => {
    const ids = Array.from({ length: LINUX_CONCURRENCY * 3 }, (_, n) => n + 200);
    const entries = ids.map((pid) =>
      entry({
        captured: [],
        root_groups: [
          { pgid: pid, leader_pid: pid, leader_birth: BIRTH, leader_identity: known(pid) },
        ],
      }),
    );
    let scans = 0;
    let snapshots = 0;
    let peak = 0;
    let reading = 0;
    let measured = 0;
    const actions = await settleRowsAtStart(entries, {
      ownerLive: async () => false,
      table: {
        snapshot: async () => {
          snapshots++;
          return ids.map((pid) => line(pid));
        },
        row: async () => "unreadable",
      },
      reap: (opts) =>
        new ScopeReaper().reap({
          ...opts,
          census: {
            census: async (markers) => {
              scans++;
              expect(markers).toEqual(entries.map((item) => item.marker));
              return { status: "ok", members: new Map(), unreadable: 0 };
            },
            confirm: async () => false,
          },
          identity: {
            read: async (pid) => {
              peak = Math.max(peak, ++reading);
              measured++;
              await new Promise((resolve) => setImmediate(resolve));
              reading--;
              return known(pid, "2");
            },
          },
          signal: () => {
            throw new Error("unexpected signal");
          },
        }),
      record: (_, result) => (result.settled ? "settled" : "unresolved"),
    });
    expect(actions).toEqual(ids.map(() => "settled"));
    expect([scans, snapshots, measured, peak]).toEqual([1, 1, ids.length, LINUX_CONCURRENCY]);
  });

  it.each(["root", "captured", "probe"] as const)(
    "remembers a replacement seen only in a single table read (%s)",
    async (when) => {
      const old = entry(when === "captured" ? { root_groups: [] } : {});
      const initial = line(200, 200, BIRTH);
      let reads = 0;
      let snapshots = 0;
      const sent: number[] = [];
      const h = history(old, [{ rows: [initial] }], {
        // Only ps can identify the replacement in this fixture.
        identity: { read: async (pid) => known(pid) },
        table: {
          snapshot: async () => (snapshots++ ? [child] : [initial]),
          row: async (pid) => {
            if (pid !== 200) return child;
            if (when === "probe" && !reads++) return initial;
            return leader; // only ever seen here, gone at the next snapshot
          },
        },
        signal: (pid) => void sent.push(pid),
      });
      const result = await h.next();
      expect(snapshots).toBeGreaterThan(1);
      expect(sent).toEqual(when === "probe" ? [200] : []);
      expect(result).toMatchObject({ settled: true, reusedGroups: [200] });
      expect(old.root_groups).toEqual([]);
      expect(old.captured.every((row) => row.pgid === NO_GROUP_BASIS)).toBe(true);
      const later = history(reload(old), [{ rows: [child] }]);
      await later.next();
      expect(later.decisions).toEqual([]);
    },
  );

  it.each(["before", "after", "probe"] as const)(
    "keeps the kernel change at the marker bracket or following probe (%s)",
    async (when) => {
      const initial = line(200, 200, BIRTH);
      const old = entry({ root_groups: [{ ...root, leader_identity: known(200) }] });
      let reads = 0;
      let scans = 0;
      const sent: number[] = [];
      const beforeSignal = when === "before" || when === "after";
      const read = async (pid: number) => {
        if (pid !== 200) return known(pid);
        const changed = when === "before" ? 1 : when === "after" ? 2 : 3;
        return known(pid, ++reads >= changed ? "2" : "1");
      };
      const h = history(old, [{ rows: [initial] }], {
        census: {
          census: async () => ({
            status: "ok",
            members: new Map([[old.marker, scans++ === 0 ? [200] : []]]),
            unreadable: 0,
          }),
          confirm: async () => when !== "before",
        },
        table: {
          snapshot: async () => (beforeSignal || scans > 1 ? [child] : []),
          row: async (pid) => (pid === 200 ? initial : child),
        },
        identity: { read, readRunning: read },
        signal: (pid) => void sent.push(pid),
      });
      const result = await h.next();
      expect(sent).toEqual(beforeSignal ? [] : [200]);
      expect(result).toMatchObject({ settled: true, reusedGroups: [200] });
      expect(old.root_groups).toEqual([]);
      expect(old.captured).toEqual([]);
    },
  );

  it("retains a kernel replacement when the table probe fails after the first signal", async () => {
    const old = entry({ root_groups: [{ ...root, leader_identity: known(200) }] });
    const initial = line(200, 200, BIRTH);
    const sent: number[] = [];
    const h = history(old, [{ rows: [initial] }], {
      table: {
        snapshot: async () => (sent.length ? [child] : [initial]),
        row: async (pid) => (pid === 201 ? child : sent.length ? "unreadable" : initial),
      },
      identity: {
        read: async (pid) => known(pid),
        readRunning: async (pid) => known(pid, "2"),
      },
      signal: (pid) => void sent.push(pid),
    });
    expect(await h.next()).toMatchObject({ settled: true, reusedGroups: [200] });
    expect(sent).toEqual([200]);
    expect(old.root_groups).toEqual([]);
  });

  it.each([NO_GROUP_BASIS, 200, 700])(
    "keeps the independently captured generation of a reused pid (group %s)",
    async (pgid) => {
      const old = entry({ root_groups: [{ ...root, leader_identity: known(200) }] });
      old.captured.push({ pid: 200, pgid, birth: LATER });
      const proven = new Set<number>();
      let during: number[] = [];
      const h = history(old, [{ rows: [leader, child] }], {
        proven,
        identity: {
          read: async (pid) => {
            during = [...proven];
            return known(pid, "2");
          },
        },
      });
      expect((await h.next()).unreadable).toEqual([
        { pid: 200, reason: "signal_failed:EPERM", confirmed: true },
      ]);
      expect(during).toEqual([200]);
      expect([...proven]).toEqual([200]);
      expect(h.decisions).toEqual([200]);
      expect(reload(old).captured).toEqual([
        { pid: 200, pgid: pgid === 200 ? NO_GROUP_BASIS : pgid, birth: LATER },
      ]);
    },
  );

  it.each([NO_GROUP_BASIS, 200, 700])(
    "disproves the root duplicate in group %s even on a stale copy and after reload",
    async (pgid) => {
      const old = entry({
        root_groups: [{ ...root, leader_identity: known(200) }],
        captured: [{ pid: 200, pgid, birth: BIRTH }],
      });
      const stale = reload(old);
      const sameSecond = line(200, 700, BIRTH);
      const proven = new Set<number>();
      const h = history(old, [{ rows: [sameSecond, child], leader: known(200, "2") }], { proven });
      expect((await h.next()).settled).toBe(true);
      expect([...proven]).toEqual([]);
      expect(h.decisions).toEqual([]);
      expect(reload(old).captured).toEqual([]);
      const next = history(reload(old), [{ rows: [sameSecond, child] }]);
      await next.next();
      expect(next.decisions).toEqual([]);
      const opts = { marker: old.marker, ...reapSources(stale) };
      const changed = async (pid: number) => known(pid, "2");
      await opts.evidence.candidates(opts, [sameSecond], changed);
      const found = await opts.evidence.candidates(opts, [sameSecond, child], changed);
      expect([...found.candidates]).toEqual([]);
    },
  );

  it.each([null, BIRTH])(
    "does not recapture a measured root under another lstart (recorded %s)",
    async (leader_birth) => {
      const old = entry({
        root_groups: [{ ...root, leader_birth, leader_identity: known(200) }],
        captured: [],
      });
      const alive = history(old, [{ rows: [leader] }]);
      await alive.next();
      expect(alive.decisions).toEqual([200]);
      expect(alive.writes).toEqual([]);
      expect(old.captured).toEqual([]);
      const reused = history(reload(old), [{ rows: [leader, child], leader: known(200, "2") }]);
      await reused.start();
      expect(reused.decisions).toEqual([]);
      const later = history(reload(reused.retired[0]!), [{ rows: [leader, child] }]);
      await later.next();
      expect(later.decisions).toEqual([]);
    },
  );

  it("discards only the conflicting pid-only copy when the root has no lstart", async () => {
    const previous = { pid: 200, pgid: NO_GROUP_BASIS, birth: BIRTH };
    const old = entry({
      root_groups: [{ ...root, leader_birth: null, leader_identity: known(200) }],
      captured: [previous, { ...previous, birth: LATER }],
    });
    const h = history(old, [{ rows: [leader], leader: known(200, "2") }]);
    expect((await h.next()).settled).toBe(true);
    expect(h.decisions).toEqual([]);
    expect(reload(old).captured).toEqual([previous]);
    const again = history(reload(old), [{ rows: [leader, child] }]);
    await again.next();
    expect(again.decisions).toEqual([]);
  });

  it.each([false, true])(
    "withdraws a kernel-only root's legacy alias if the snapshot fails (marker %s)",
    async (confirmed) => {
      const independent = { pid: 200, pgid: 700, birth: LATER };
      const old = entry({
        root_groups: [{ ...root, leader_birth: null, leader_identity: known(200) }],
        captured: [{ pid: 200, pgid: NO_GROUP_BASIS, birth: BIRTH }, independent],
      });
      let reads = 0;
      const h = history(old, [{ rows: [], marker: 200, confirmed }], {
        identity: { read: async (pid) => known(pid, confirmed && !reads++ ? "1" : "2") },
        table: { snapshot: async () => null, row: async () => "unreadable" },
      });
      expect(await h.next()).toMatchObject({ census: "failed", reusedGroups: [200] });
      expect(reload(old)).toMatchObject({ root_groups: [], captured: [independent] });
      const stranger = history(reload(old), [{ rows: [line(200, 200, BIRTH), child] }]);
      await stranger.next();
      expect(stranger.decisions).toEqual([]);
      const own = history(reload(old), [{ rows: [leader] }]);
      await own.next();
      expect(own.decisions).toEqual([200]);
    },
  );

  it("records a new marker proof even when the discarded leader had the same lstart", async () => {
    const old = entry({ root_groups: [{ ...root, leader_identity: known(200) }] });
    const current = line(200, 700, BIRTH);
    const h = history(old, [{ rows: [current, child], leader: known(200, "2") }], {
      census: {
        census: async () => ({
          status: "ok",
          members: new Map([[old.marker, [200]]]),
          unreadable: 0,
        }),
        confirm: async () => true,
      },
    });
    await h.next();
    expect(h.decisions).toEqual([200]);
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0]).toMatchObject({
      root_groups: [],
      captured: [{ pid: 200, pgid: NO_GROUP_BASIS, birth: BIRTH }],
    });
    const later = history(reload(old), [{ rows: [current, child, line(701, 700)] }]);
    await later.next();
    expect(later.decisions).toEqual([200]);
  });

  it.each(["root", "captured", "same second"] as const)(
    "withdraws only the reused group before the second look and retirement (%s)",
    async (kind) => {
      const old = entry();
      if (kind === "captured") old.root_groups = [];
      if (kind === "same second") old.root_groups = [{ ...root, leader_identity: known(200) }];
      const other = { ...root, pgid: 400, leader_pid: 400 };
      old.root_groups.push(other);
      const current = { pid: 210, pgid: 400, birth: LATER };
      const former = { pid: 210, pgid: 200, birth: BIRTH };
      old.captured.push(current, former);
      const holder = kind === "same second" ? line(200, 200, BIRTH) : leader;
      const h = history(old, [
        { rows: [holder, child, marked], marker: 300, leader: known(200, "2") },
        { rows: kind === "same second" ? [holder, child] : [child] },
      ]);
      await h.start();
      expect(h.decisions).toEqual([]);
      expect(h.reads).toMatchObject({ scans: 2, snapshots: 2 });
      expect(h.writes).toEqual([]);
      expect(h.entries).toEqual([]);
      const kept = reload(h.retired[0]!);
      expect(kept.root_groups).toEqual([other]);
      expect(kept.captured.map((c) => c.pgid)).not.toContain(200);
      expect(kept.captured.slice(-2)).toEqual([{ ...former, pgid: NO_GROUP_BASIS }, current]);
      expect(kept.outcome?.reused_groups).toEqual([200]);
      // A moved individual and a child of a different group still count.
      const later = history(kept, [{ rows: [child, line(210, 700, BIRTH), line(401, 400)] }]);
      await later.next();
      expect(later.decisions.sort()).toEqual([210, 401]);
    },
  );

  it("keeps a proven withdrawal when the census failed and the entry was reloaded", async () => {
    const old = entry();
    const h = history(old, [{ rows: [leader, child], failed: true }]);
    await h.start();
    expect(h.entries).toHaveLength(1);
    const later = history(reload(old), [{ rows: [child] }]);
    expect((await later.next()).settled).toBe(true);
    expect(later.decisions).toEqual([]);
  });

  it("a second pass over a retired copy cannot restore a disproved basis", async () => {
    const old = entry();
    const read = async (pid: number) => known(pid);
    const first = reapSources(reload(old));
    const opts = { marker: old.marker, ...first };
    await first.evidence.candidates(opts, [leader, child], read);
    const again = reapSources(reload(old), first.evidence);
    const later = await again.evidence.candidates({ marker: old.marker, ...again }, [child], read);
    expect(later.candidates.size).toBe(0);
  });

  it("reports a known birth to waiters before measuring another group's leader", async () => {
    const old = entry({
      root_groups: [{ ...root, leader_identity: known(200) }],
      captured: [{ pid: 210, pgid: NO_GROUP_BASIS, birth: BIRTH }],
    });
    const opts = { marker: old.marker, ...reapSources(old) };
    const proven = new Set<number>();
    const rows = [leader, child, line(210, 700, BIRTH)];
    await opts.evidence.candidates(
      opts,
      rows,
      async (pid) => {
        expect([...proven]).toEqual([210]);
        return known(pid);
      },
      (pid) => proven.add(pid),
    );
    expect([...proven]).toEqual([210, 200]);
  });

  it("does not turn an unreadable leader into group authority when it vanishes", async () => {
    const old = entry({ root_groups: [{ ...root, leader_identity: known(200) }] });
    const h = history(old, [
      { rows: [leader, child], leader: { status: "missing", pid: 200, platform: "linux" } },
      { rows: [child] },
    ]);
    await h.start();
    expect(h.decisions).toEqual([]);
    expect(reload(old)).toMatchObject({ uncertain_leaders: [200], state: "unresolved" });
    const later = history(reload(old), [{ rows: [child] }]);
    expect((await later.next()).unreadable).toEqual([
      { pid: 201, reason: "group_membership_unproven" },
    ]);
    expect(later.decisions).toEqual([]);
    const empty = history(reload(old), [{ rows: [] }]);
    await empty.start();
    expect(empty.entries).toEqual([]);
    expect(empty.reads.scans).toBe(1);
  });

  it.each([
    "helper_unavailable",
    "helper_failed",
    "permission_denied",
    "throws",
    "deadline",
  ] as const)(
    "reports an exact recorded birth while the kernel helper is unavailable (%s)",
    async (reason) => {
      const old = entry({ root_groups: [{ ...root, leader_identity: known(200) }] });
      const proven = new Set<number>();
      let expire!: () => void;
      const expiry = new Promise<void>((resolve) => (expire = resolve));
      let during: number[] = [];
      const h = history(old, [{ rows: [line(200, 700, BIRTH), child] }], {
        proven,
        deadlineTimer: () => expiry,
        identity: {
          async read(pid) {
            during = [...proven];
            if (reason === "throws") throw new Error("helper failed");
            if (reason === "deadline") {
              expire();
              return new Promise<ProcessIdentity>(() => {});
            }
            return { status: "unknown", pid, platform: "darwin", reason };
          },
        },
      });
      const result = await h.next();
      expect(during).toEqual([200]);
      expect([...proven]).toEqual([200]);
      expect(result).toMatchObject({ settled: false, incomplete: reason === "deadline" });
      expect(result.unreadable.filter((item) => item.confirmed).map((item) => item.pid)).toEqual([
        200,
      ]);
      expect(h.decisions).toEqual([]);
      expect(old.uncertain_leaders).toEqual([200]);
    },
  );

  it("can still reach children when a matching leader exits during its kernel read", async () => {
    const old = entry({ root_groups: [{ ...root, leader_identity: known(200) }] });
    const h = history(old, [
      {
        rows: [line(200, 200, BIRTH), child],
        leader: { status: "missing", pid: 200, platform: "linux" },
      },
      { rows: [child] },
    ]);
    await h.start();
    expect(h.decisions).toEqual([201]);
    expect(old.uncertain_leaders).toBeUndefined();
    expect(h.writes[0]?.captured).toContainEqual({ pid: 201, pgid: NO_GROUP_BASIS, birth: LATER });
  });

  it.each(["before", "after", "probe"] as const)(
    "a cut marker read or probe leaves the previous leader verdict intact (%s)",
    async (when) => {
      const old = entry({
        root_groups: [{ ...root, leader_identity: known(200) }],
        uncertain_leaders: [200],
      });
      let expire!: () => void;
      const deadline = new Promise<void>((resolve) => (expire = resolve));
      const interrupted = () => {
        expire();
        return new Promise<ProcessIdentity>(() => {});
      };
      let reads = 0;
      const sent: number[] = [];
      const h = history(old, [{ rows: [line(200, 200, BIRTH)], marker: 200 }], {
        deadlineTimer: () => deadline,
        identity: {
          read: async (pid) =>
            when === "before" || (when === "after" && ++reads === 2) ? interrupted() : known(pid),
          readRunning: interrupted,
        },
        signal: (pid) => void sent.push(pid),
      });
      expect(await h.next()).toMatchObject({ incomplete: true, settled: false });
      expect(sent).toEqual(when === "probe" ? [200] : []);
      expect(old.uncertain_leaders).toEqual(when === "before" ? [200] : undefined);
      const later = history(reload(old), [{ rows: [child] }]);
      await later.next();
      expect(later.decisions).toEqual(when === "before" ? [] : [201]);
    },
  );

  it("does not hold an empty captured group for an unrelated process with its number", async () => {
    const old = entry({ root_groups: [], captured: [{ pid: 211, pgid: 200, birth: BIRTH }] });
    const h = history(old, [{ rows: [line(200, 700)] }]);
    await h.start();
    expect(h.entries).toEqual([]);
    expect(h.reads.scans).toBe(1);
    expect(h.decisions).toEqual([]);
  });

  it("excludes an unknown holder older than the scope from possible members", async () => {
    const old = entry({ root_groups: [{ ...root, leader_identity: known(200) }] });
    const h = history(old, [
      {
        rows: [line(200, 200, "Sun Oct 11 10:00:00 2026"), child],
        leader: { status: "unknown", pid: 200, platform: "linux", reason: "permission_denied" },
      },
    ]);
    expect((await h.next()).unreadable).toEqual([
      { pid: 201, reason: "group_membership_unproven" },
    ]);
    expect(h.decisions).toEqual([]);
  });

  it("a shifted lstart cannot disprove an unchanged kernel birth", async () => {
    const old = entry({
      root_groups: [{ ...root, leader_identity: known(200) }],
      uncertain_leaders: [200],
    });
    const h = history(old, [{ rows: [leader, child] }]);
    await h.next();
    expect(h.decisions.sort()).toEqual([200, 201]);
    expect(old.uncertain_leaders).toBeUndefined();
    expect(old.root_groups).toHaveLength(1);
  });

  it.each(["live", "exited", "undated exit"])("checks a late peer list (%s)", async (state) => {
    const old = entry({ root_groups: [{ ...root, leader_identity: known(200) }] });
    const opts = { marker: old.marker, ...reapSources(old) };
    const { evidence } = opts;
    const peer = sharedLook(
      [old, row("other")],
      { snapshot: async () => [leader], row: async () => null },
      () => 500,
    );
    peer.join({ active: opts, waiting: new Set(), pending: new Set(), proven: new RowProof() });
    const measure = evidence.measurements(opts);
    measure.kernel(200, known(200), undefined, BIRTH);
    if (state === "undated exit") evidence.beginScan();
    if (state !== "live") measure.kernel(200, { status: "missing", platform: "linux", pid: 200 });
    evidence.beginScan();
    await peer.list();
    expect(evidence.uncertain.has(200)).toBe(state !== "live");
    const seen = await evidence.candidates(opts, [child], async (pid) => known(pid));
    expect(seen.candidates.has(201)).toBe(state === "live");
  });

  it("holds the child if its verified leader becomes unreadable during publication", async () => {
    const old = entry({ root_groups: [{ ...root, leader_identity: known(200) }] });
    const proven = new Set<number>();
    let writing!: () => void;
    const publication = new Promise<void>((resolve) => (writing = resolve));
    let reads = 0;
    const read = async (pid: number): Promise<ProcessIdentity> => {
      if (pid !== 200 || !reads++) return known(pid);
      await publication;
      return { status: "unknown", pid, platform: "linux", reason: "io_error" };
    };
    const h = history(old, [{ rows: [line(200, 200, BIRTH), child] }], {
      identity: { read, readRunning: read },
    });
    const reap = keepingProven(
      h.inspect,
      () => [old],
      async () => {
        writing();
        await new Promise((resolve) => setImmediate(resolve));
        return true;
      },
    );
    const result = await reapRow(old, reap, { proven });
    await new Promise((resolve) => setImmediate(resolve)); // let the delayed publication finish
    expect(h.decisions).toEqual([]);
    expect(proven.has(201)).toBe(true);
    expect(result.unreadable).toContainEqual({
      pid: 201,
      reason: "group_membership_unproven",
      confirmed: true,
    });
    expect(old.uncertain_leaders).toEqual([200]);
    const later = history(reload(old), [{ rows: [line(201, 700), line(202, 200)] }]);
    await later.next();
    expect(later.decisions).toEqual([201]);
  });

  it.each(["different", "unknown"])("keeps a %s leader verdict on rescan", async (kind) => {
    const old = entry({ root_groups: [{ ...root, leader_identity: known(200) }] });
    const sent: number[] = [];
    const who: ProcessIdentity =
      kind === "different"
        ? known(200, "2")
        : { status: "unknown", reason: "io_error", pid: 200, platform: "linux" };
    const h = history(
      old,
      [{ rows: [leader, child, marked], marker: 300, leader: who }, { rows: [child] }],
      {
        signal: (pid) => {
          sent.push(pid);
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        },
      },
    );
    const result = await h.next();
    expect(h.reads.scans).toBeGreaterThan(1);
    expect(sent).toEqual([300]);
    expect(result.settled).toBe(kind === "different");
  });
});

describe("a descendant's kernel birth and its one-second table birth (INV-144)", () => {
  const original = { pid: 200, pgid: 200, birth: BIRTH };
  const holder = line(200, 200, BIRTH);
  const another = { pid: 200, pgid: NO_GROUP_BASIS, birth: LATER };
  const initial = { rows: [holder, child], marker: 200 };
  const unmarked = { rows: initial.rows };
  const changedAt = (n: number) => {
    let reads = 0;
    const read = async (pid: number) => known(pid, pid === 200 && ++reads >= n ? "2" : "1");
    return { read, readRunning: read };
  };

  it.each([200, NO_GROUP_BASIS, 700])(
    "withdraws a contradicted birth in group %s before admission, retirement and reload",
    async (pgid) => {
      const old = entry({ root_groups: [], captured: [{ ...original, pgid }, another] });
      const proven = new Set<number>();
      const h = history(old, [initial, unmarked], { identity: changedAt(2), proven });
      expect(await h.next()).toMatchObject({
        settled: true,
        reusedGroups: pgid === 200 ? [200] : [],
      });
      expect([...proven]).toEqual([]);
      expect(h.decisions).toEqual([]);
      expect(h.writes).toEqual([]);
      expect(h.retired[0]?.captured).toEqual([another]);
      const later = history(reload(old), [unmarked]);
      await later.next();
      expect(later.decisions).toEqual([]);
      const separate = history(reload(old), [{ rows: [leader, child] }]);
      await separate.next();
      expect(separate.decisions).toEqual([200]);
    },
  );

  it("can record the new holder on fresh marker proof, without its group", async () => {
    const old = entry({
      root_groups: [],
      captured: [original, { ...original, pgid: NO_GROUP_BASIS }],
    });
    const h = history(old, [initial, initial], { identity: changedAt(2) });
    await h.next();
    expect(h.reads.confirmed).toEqual([200, 200]);
    expect(h.decisions).toEqual([200]);
    const fresh = [{ ...original, pgid: NO_GROUP_BASIS }];
    expect(h.writes.map((w) => w.captured)).toEqual([fresh]);
    expect(reload(old).captured).toEqual(fresh);
  });

  it("keeps a kernel-only contradiction across repeated reads of a stale copy", async () => {
    const old = entry({
      root_groups: [],
      captured: [original, { ...original, pgid: NO_GROUP_BASIS }, another],
    });
    const opts = { marker: old.marker, ...reapSources(old) };
    const { evidence } = opts;
    evidence.measurements(opts).kernel(200, known(200, "2"), known(200));
    const read = async (pid: number) => known(pid, "2");
    const recorded = new Set<number>();
    for (const rows of [initial.rows, initial.rows, [leader, child]]) {
      const copy = { ...opts, ...reapSources(reload(old), evidence) };
      const seen = await evidence.candidates(copy, rows, read, (pid) => recorded.add(pid));
      const expected = rows[0] === leader ? [200] : [];
      expect([...seen.candidates.keys()]).toEqual(expected);
      expect([...recorded]).toEqual(expected);
    }
  });

  it("checks a change after a lost marker before trusting the captured group", async () => {
    const old = entry({ root_groups: [] });
    const h = history(old, [{ ...initial, confirmed: false }, unmarked], {
      identity: changedAt(2),
    });
    expect(await h.next()).toMatchObject({ settled: true, reusedGroups: [200] });
    expect(h.decisions).toEqual([]);
    expect(old.captured).toEqual([]);
  });

  it("keeps a separate capture when both generations were measured", async () => {
    const old = entry({
      root_groups: [{ ...root, leader_identity: known(200) }],
      captured: [original, another],
    });
    const opts = { marker: old.marker, ...reapSources(old) };
    const { evidence } = opts;
    await evidence.candidates(opts, [holder], async (pid) => known(pid));
    const next = async (pid: number) => known(pid, "2");
    const found = await evidence.candidates(opts, [leader, child], next);
    expect([...found.candidates]).toEqual([[200, LATER]]);
    expect([...(await evidence.candidates(opts, initial.rows, next)).candidates]).toEqual([]);
  });

  it.each(["admission", "probe", "probe without a marker"] as const)(
    "compares the kernel birth again at table %s",
    async (when) => {
      const old = entry({ root_groups: [], captured: [{ ...original, pgid: NO_GROUP_BASIS }] });
      const sent: number[] = [];
      const first = when === "probe without a marker" ? unmarked : { ...initial, confirmed: false };
      const h = history(old, [first, unmarked], {
        identity: changedAt(when === "probe" ? 3 : 2),
        signal: (pid) => void sent.push(pid),
      });
      expect(await h.next()).toMatchObject({ settled: true });
      expect(sent).toEqual(when === "admission" ? [] : [200]);
      expect(reload(old).captured).toEqual([]);
    },
  );

  it("drops the record if the kernel birth changes while it is being written", async () => {
    const old = entry({ root_groups: [], captured: [] });
    const h = history(old, [initial, unmarked], { identity: changedAt(3) });
    expect(await h.next()).toMatchObject({ settled: true });
    expect(h.writes[0]?.captured).toEqual([{ ...original, pgid: NO_GROUP_BASIS }]);
    expect(h.decisions).toEqual([]);
    expect(reload(old).captured).toEqual([]);
  });

  it("detaches a vanished group claim before a marker proves the same pid again", async () => {
    const old = entry();
    const proven = new Set<number>();
    let checks = 0;
    let contradict!: () => void;
    const next = line(201, 700);
    const h = history(old, [{ rows: [child] }, { rows: [next], marker: 201 }], {
      identity: {
        read: async (pid) => known(pid, checks ? "2" : "1"),
        readRunning: async (pid) => {
          if (!checks++) return { status: "missing", pid, platform: "linux" };
          // The old group changes hands while the marker's new record is being checked.
          contradict();
          expect(proven.has(201)).toBe(true);
          return known(pid, "2");
        },
      },
    });
    const check: ScopeReap = (opts) => {
      contradict = () => opts.evidence!.measurements(opts).table(200, LATER);
      return h.reap(opts);
    };
    const result = await reapRow(old, check, { proven });
    expect(h.decisions).toEqual([201]);
    expect(result.reusedGroups).toEqual([200]);
    expect(reload(old).captured).toEqual([{ pid: 201, pgid: NO_GROUP_BASIS, birth: LATER }]);
    const later = history(reload(old), [{ rows: [next, line(202, 200)] }]);
    await later.next();
    expect(later.decisions).toEqual([201]);
  });

  it.each(["rescan", "last probe"])(
    "withdraws a group-only TERM before KILL on contradiction at the %s",
    async (when) => {
      const old = entry();
      const proven = new Set<number>();
      const sent: string[] = [];
      let snapshots = 0;
      let contradict!: () => void;
      const h = history(old, [{ rows: [child] }], {
        graceMs: 0,
        signal: (_, name) => void sent.push(name),
        table: {
          snapshot: async () => (++snapshots > 1 && when === "rescan" ? [leader, child] : [child]),
          row: async () => {
            if (snapshots > 1 && when === "last probe") contradict();
            return child;
          },
        },
      });
      const check: ScopeReap = (opts) => {
        contradict = () => opts.evidence!.measurements(opts).table(200, LATER);
        return h.reap(opts);
      };
      const result = await reapRow(old, check, { proven });
      expect(sent).toEqual(["SIGTERM"]);
      expect(result).toMatchObject({
        settled: true,
        reusedGroups: [200],
        survivors: [],
        ended: [],
      });
      expect([...proven]).toEqual([]);
      expect(reload(old).captured).toEqual([]);
    },
  );

  it("keeps independent marker confirmation when the group behind TERM is disproved", async () => {
    const old = entry();
    const sent: string[] = [];
    const proven = new Set<number>();
    let first = true;
    const h = history(old, [{ rows: [child], marker: 201 }, { rows: [leader, child] }], {
      identity: {
        read: async (pid) => {
          if (!first) return known(pid);
          first = false;
          return { status: "unknown", pid, platform: "linux", reason: "io_error" };
        },
        readRunning: async (pid) => known(pid),
      },
      signal: (_, name) => void sent.push(name),
    });
    const result = await reapRow(old, h.reap, { proven });
    expect(sent).toEqual(["SIGTERM"]);
    expect([...proven]).toEqual([201]);
    expect(result.unreadable).toEqual([{ pid: 201, reason: "identity_io_error", confirmed: true }]);
    expect(result.settled).toBe(false);
  });

  it.each(["write", "final read"])(
    "withdraws only a pending group discovery when the leader changes during the %s",
    async (when) => {
      const individual = line(202, 200);
      const old = entry({ captured: [original, { pid: 202, pgid: 200, birth: LATER }] });
      const proven = new Set<number>();
      const saved: RunScopeEntry[] = [];
      const rows = [child, individual];
      const h = history(old, [{ rows }]);
      const check: ScopeReap = (opts) => {
        const contradict = () => opts.evidence!.measurements(opts).table(200, LATER);
        const reap = keepingProven(
          h.inspect,
          () => [old],
          async () => {
            saved.push(reload(old));
            if (saved.length === 1 && when === "write") {
              await Promise.resolve();
              contradict();
            }
            return true;
          },
        );
        return reap({
          ...opts,
          table: {
            snapshot: async () => rows,
            row: async (pid) => {
              if (pid === 201 && saved.length && when === "final read") contradict();
              return rows.find((row) => row.pid === pid) ?? null;
            },
          },
        });
      };
      const result = await reapRow(old, check, { proven });
      expect(h.decisions).toEqual([202]);
      expect([...proven]).toEqual([202]);
      expect(result.unreadable.map(({ pid }) => pid)).toEqual([202]);
      expect(saved[0]?.captured).toContainEqual({ pid: 201, pgid: NO_GROUP_BASIS, birth: LATER });
      expect(saved.at(-1)).toMatchObject({
        root_groups: [],
        captured: [{ pid: 202, pgid: NO_GROUP_BASIS, birth: LATER }],
      });
      const later = history(reload(old), [{ rows }]);
      await later.next();
      expect(later.decisions).toEqual([202]);
    },
  );

  it("does not revive an exited leader from a stale table or abandon its child", async () => {
    const old = entry({ root_groups: [] });
    let reads = 0;
    const h = history(old, [initial, unmarked], {
      identity: {
        read: async (pid) =>
          pid === 200 && reads++ ? { status: "missing", pid, platform: "linux" } : known(pid),
      },
    });
    expect((await h.next()).reusedGroups).toEqual([]);
    expect(h.decisions).toEqual([201]);
  });

  it("keeps the snapshot conflict when a captured leader vanishes mid-read", async () => {
    const old = entry({ root_groups: [] });
    let reads = 0;
    const h = history(
      old,
      [{ rows: [leader, child], marker: 200, confirmed: false }, { rows: [child] }],
      {
        identity: {
          read: async (pid) =>
            pid === 200 && reads++ ? { status: "missing", pid, platform: "linux" } : known(pid),
        },
      },
    );
    expect(await h.next()).toMatchObject({ settled: true, reusedGroups: [200] });
    expect(reads).toBe(2);
    expect(h.decisions).toEqual([]);
    const later = history(reload(old), [{ rows: [child] }]);
    await later.next();
    expect(later.decisions).toEqual([]);
  });

  it("rejects a leader that reappears in the same scan with the same lstart", async () => {
    const old = entry({ root_groups: [] });
    let reads = 0;
    const h = history(old, [initial, unmarked], {
      identity: {
        read: async (pid) =>
          pid === 200 && !reads++ ? { status: "missing", pid, platform: "linux" } : known(pid),
      },
    });
    expect(await h.next()).toMatchObject({ settled: true, reusedGroups: [200] });
    expect(h.decisions).toEqual([]);
    expect(reload(old).captured).toEqual([]);
  });

  it("keeps probing an individual after TERM when only its lstart changes", async () => {
    const old = entry({ root_groups: [], captured: [{ ...original, pgid: NO_GROUP_BASIS }] });
    const sent: string[] = [];
    const current = () => (sent.length ? leader : holder);
    const h = history(old, [unmarked], {
      table: { snapshot: async () => [current()], row: async () => current() },
      signal: (_, name) => void sent.push(name),
    });
    expect(await h.next()).toMatchObject({
      settled: false,
      ended: [],
      survivors: [{ pid: 200 }],
    });
    expect(sent).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it.each(["clock shift", "same-second replacement"])(
    "checks the captured leader's token before expanding its group after TERM (%s)",
    async (change) => {
      const old = entry({ root_groups: [] });
      const shifted = change === "clock shift";
      const sent: string[] = [];
      const h = history(
        old,
        [
          { rows: [holder] },
          { rows: [shifted ? leader : holder, child], leader: known(200, shifted ? "1" : "2") },
        ],
        { signal: (pid, name) => void sent.push(`${pid}:${name}`) },
      );
      const result = await h.inspect({ marker: old.marker, ...reapSources(old) });
      expect(result.reusedGroups).toEqual(shifted ? [] : [200]);
      expect(sent).toEqual(
        shifted ? ["200:SIGTERM", "201:SIGKILL", "200:SIGKILL"] : ["200:SIGTERM"],
      );
    },
  );

  it.each(["token", "exit"])(
    "keeps the warden's newly recorded leader and child after an older individual's %s",
    async (prior) => {
      const old = entry({
        root_groups: [],
        captured: [
          { ...original, pgid: NO_GROUP_BASIS },
          { pid: 300, pgid: NO_GROUP_BASIS, birth: LATER },
        ],
      });
      const h = history(old, [
        {
          rows: [holder, marked],
          leader:
            prior === "exit" ? { status: "missing", pid: 200, platform: "linux" } : known(200),
        },
        { rows: [leader, child], leader: known(200, "2") },
      ]);
      const { marker } = old;
      const sources = reapSources(old);
      expect((await h.inspect({ marker, ...sources })).settled).toBe(false);
      expect(h.decisions.splice(0).sort()).toEqual(prior === "exit" ? [300] : [200, 300]);
      const fresh = reload(old);
      fresh.captured.push({ ...original, birth: LATER });
      const result = await h.inspect({ marker, ...reapSources(fresh, sources.evidence) });
      expect(h.decisions.sort()).toEqual([200, 201]);
      expect(result.reusedGroups).toEqual([]);
      expect(sources.evidence.stale(200, BIRTH)).toBe(true);
      expect(sources.evidence.stale(200, LATER)).toBe(false);
    },
  );

  it.each(["previous scan", "different holder"])(
    "does not borrow the lstart of a %s for a kernel-only exit",
    (prior) => {
      const old = entry({ root_groups: [], captured: [{ ...original, pgid: NO_GROUP_BASIS }] });
      const opts = { marker: old.marker, ...reapSources(old) };
      const measure = opts.evidence.measurements(opts);
      measure.kernel(200, known(200), undefined, BIRTH);
      if (prior === "previous scan") opts.evidence.beginScan();
      else measure.kernel(200, known(200, "2"));
      measure.kernel(200, { status: "missing", pid: 200, platform: "linux" });
      expect(opts.evidence.exited.get(200)).toBe("");
    },
  );

  it.each(["before", "after"])("rechecks another birth after an exit %s TERM", async (when) => {
    const old = entry({
      root_groups: [],
      captured: [{ ...original, pgid: NO_GROUP_BASIS }, another],
    });
    const sent: string[] = [];
    let pass = 0;
    const h = history(old, [{ rows: [holder] }, { rows: [leader], leader: known(200, "2") }], {
      table: {
        snapshot: async () => [pass++ ? leader : holder],
        row: async () => (pass > 1 ? leader : when === "before" || sent.length ? null : holder),
      },
      signal: (_, name) => {
        sent.push(`${pass}:${name}`);
        if (pass > 1) throw Object.assign(new Error("fixture"), { code: "EPERM" });
      },
    });
    expect((await h.next()).unreadable).toEqual([
      { pid: 200, reason: "signal_failed:EPERM", confirmed: true },
    ]);
    expect(sent).toEqual(when === "before" ? ["2:SIGTERM"] : ["1:SIGTERM", "2:SIGTERM"]);
  });

  it.each(["exit", "unpaired token", "uncaptured conflict", "same second", "marked same second"])(
    "compares only evidence for the warden's current capture after %s",
    async (previous) => {
      const byMarker = previous === "marked same second";
      const same = byMarker || previous === "same second";
      // A second member keeps the first pass unresolved, so the warden looks again.
      const other = { pid: 300, pgid: NO_GROUP_BASIS, birth: LATER };
      const old = entry({ root_groups: [], captured: same ? [other, another] : [other] });
      const changed = previous === "uncaptured conflict";
      const first = same
        ? { rows: [marked, leader], marker: byMarker ? 200 : undefined }
        : { rows: [marked], marker: 200, confirmed: changed };
      const frames = [first, { rows: [leader], leader: known(200, "2") }];
      const identity = changedAt(byMarker ? 3 : 2);
      const h = history(old, frames, previous === "exit" ? {} : { identity });
      const { marker } = old;
      const sources = reapSources(old);
      expect((await h.inspect({ marker, ...sources })).settled).toBe(false);
      expect(h.decisions.sort()).toEqual(same ? [200, 300] : [300]);
      const updated = { ...reload(old), captured: [other, another] };
      const result = await h.inspect({ marker, ...reapSources(updated, sources.evidence) });
      expect(h.decisions.sort()).toEqual([200, 300]);
      expect(result.settled).toBe(same);
    },
  );

  it("finds a new group member under the pid of an expired marker hint", async () => {
    const old = entry({ marker_pids: [201] });
    const h = history(old, [{ rows: [holder] }, { rows: [child] }]);
    const opts = { marker: old.marker, ...reapSources(old) };
    expect((await h.inspect(opts)).settled).toBe(false);
    expect((await h.inspect(opts)).settled).toBe(false);
    expect(h.decisions).toEqual([200, 201]);
  });

  it("a zombie still in the table after a marker hint leaves its group intact", async () => {
    const old = entry({ root_groups: [], marker_pids: [200] });
    const h = history(old, [unmarked], {
      identity: {
        read: async (pid) => known(pid),
        readRunning: async (pid) =>
          pid === 200 ? { status: "missing", pid, platform: "linux" } : known(pid),
      },
    });
    expect((await h.next()).reusedGroups).toEqual([]);
    expect(h.decisions).toEqual([201]);
  });
});

describe("a marker is a reason to look again, never authority", () => {
  it.each(["gone", "replaced"])(
    "clears an unconfirmed sighting when the marker is absent and the process is %s",
    async (state) => {
      const replaced = state === "replaced";
      const old = entry({
        root_groups: replaced ? [{ ...root, leader_identity: known(200) }] : [],
        captured: [],
      });
      const first = { rows: replaced ? [leader, child] : [], marker: 200, confirmed: false };
      let reads = 0;
      const h = history(old, [first, { rows: [] }], {
        identity: {
          read: async (pid) =>
            reads++
              ? known(pid, "2")
              : { status: "unknown", reason: "io_error", platform: "linux", pid },
        },
      });
      expect(await h.next()).toMatchObject({ settled: true, unreadable: [] });
      expect(h.decisions).toEqual([]);
    },
  );

  it("retains a sighting across Linux EIO, another failed scan and a restart", async () => {
    const old = entry();
    let scan = 0;
    let reads = 0;
    const census = createLinuxScopeCensusReader({
      listProc: async () => {
        scan++;
        return ["300"];
      },
      selfUid: 10,
      statUid: async () => 10,
      readTextFile: async () => {
        reads++;
        if (scan === 1) return old.marker + "=1\0";
        throw Object.assign(new Error("fixture"), { code: "EIO" });
      },
    });
    const h = history(old, [{ rows: [marked] }], { census });
    await h.start();
    expect([scan, reads]).toEqual([2, 3]);
    expect(h.decisions).toEqual([]);
    expect(h.writes).toEqual([]);
    expect(h.outcomes.at(-1)).toMatchObject({
      settled: false,
      censusUnreadable: 1,
      unreadable: [{ pid: 300, reason: "membership_unreadable" }],
    });
    const failed = history(reload(h.entries[0]!), [{ failed: true, rows: [marked] }]);
    await failed.next();
    const saved = reload(failed.entries[0]!);
    expect(saved.marker_pids).toEqual([300]);
    const recovered = history(saved, [{ rows: [marked] }]);
    expect((await recovered.next()).settled).toBe(true);
    expect(recovered.reads.confirmed).toEqual([300]);
    expect(recovered.decisions).toEqual([]);
  });

  it("retains a confirmed marker without carrying a refusal into the next check", async () => {
    const old = entry();
    const h = history(old, [{ rows: [marked], marker: 300 }], {
      table: { snapshot: async () => [marked], row: async () => "unreadable" },
    });
    await h.next();
    expect(h.outcomes[0]?.unreadable).toEqual([
      { pid: 300, reason: "birth_unreadable", confirmed: true },
    ]);
    const later = history(reload(old), [{ rows: [marked], unreadable: true }]);
    expect((await later.next()).unreadable).toEqual([
      { pid: 300, reason: "membership_unreadable" },
    ]);
    expect(later.decisions).toEqual([]);
    const empty = history(reload(old), [{ rows: [] }]);
    await empty.start();
    expect(empty.reads.scans).toBe(1);
    expect(empty.entries).toEqual([]);
  });

  it("clears a stale hint at startup without another full scan", async () => {
    const h = history(entry({ marker_pids: [300] }), [{ rows: [marked] }]);
    await h.start();
    expect(h.reads).toEqual({ scans: 1, snapshots: 1, confirmed: [300] });
    expect(h.entries).toEqual([]);
    expect(h.decisions).toEqual([]);
  });

  it("rechecks a missed marker under the same birth bracket before recording it", async () => {
    const hint = { marker_pids: [300] };
    const missed = { rows: [marked], unreadable: true, confirmed: true };
    const found = history(entry(hint), [missed]);
    await found.next();
    expect(found.decisions).toEqual([300]);
    expect(found.writes[0]?.captured).toContainEqual({
      pid: 300,
      pgid: NO_GROUP_BASIS,
      birth: LATER,
    });
    let token = 0;
    const changed = history(entry(hint), [missed, { rows: [] }], {
      identity: { read: async (pid) => known(pid, String(++token)) },
    });
    await changed.next();
    expect(changed.decisions).toEqual([]);
    expect(changed.writes).toEqual([]);
  });

  it("still settles an anonymous read error and rejects malformed evidence", async () => {
    const h = history(entry(), [{ rows: [marked], unreadable: true }]);
    await h.start();
    expect(h.entries).toEqual([]);
    expect(h.reads.confirmed).toEqual([]);
    expect(h.reads.scans).toBe(1);
    expect(parseEntry({ ...entry(), marker_pids: [0] })).toBeNull();
    expect(parseEntry({ ...entry(), uncertain_leaders: "200" })).toBeNull();
  });
});
