/** All reads and attempts are synthetic. No process inspection or signal delivery. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import {
  LINUX_CONCURRENCY,
  NO_GROUP_BASIS,
  type ProcessTableReader,
  type ScopeCensusReader,
  type ScopeReapOptions,
} from "@claudexor/core";
import type { RunScopeEntry } from "./run-scope-index-rows.js";
import { LateScopeSettlement } from "./run-scope-late-settlement.js";
import { recheckRows, type FolderRecheckDeps } from "./run-scope-recheck.js";
import { settleRowsAtStart } from "./run-scope-start.js";
import {
  BIRTH,
  FOLDER,
  known,
  LATER,
  machine,
  outcome,
  row,
} from "./test-support/scope-recheck-fakes.js";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  realpath: async (path: string) => path,
  stat: async () => ({ dev: 1n, ino: 1n, isDirectory: () => true }),
}));
afterEach(() => vi.restoreAllMocks());

const cut = outcome({ settled: false, incomplete: true });
const leader = { leader_pid: 70_000_001, pgid: 70_000_001, leader_birth: BIRTH };
const captured = { pid: 70_000_002, pgid: leader.pgid, birth: BIRTH };
const markerPid = 70_000_003;
const line = (pid: number, birth = BIRTH) => ({ pid, pgid: pid, ppid: 1, birth });
function readers() {
  const census: ScopeCensusReader = {
    census: async () => ({ status: "ok", members: new Map(), unreadable: 0 }),
    confirm: async () => null,
  };
  const table: ProcessTableReader = { snapshot: async () => [], row: async () => null };
  return { census, table };
}
function check(entries: RunScopeEntry[], deps: Partial<FolderRecheckDeps>) {
  const folder = resolve(FOLDER);
  for (const entry of entries) entry.folders = [folder];
  return recheckRows(entries, folder, {
    ...readers(),
    signal: new AbortController().signal,
    deadlineMs: 5_000,
    ownerLive: async () => false,
    entries: () => entries,
    reap: async () => outcome(),
    record: () => {},
    publish: async () => true,
    log: () => {},
    ...deps,
  });
}

describe("a shared first look (INV-144)", () => {
  it.each(["startup", "folder"])("keeps facts past the last reader slot at %s", async (where) => {
    const last = row("last", { root_groups: [leader], captured: [{ ...captured }] });
    const rows = Array.from({ length: LINUX_CONCURRENCY }, (_, i) => row(String(i)));
    rows.push(last);
    const { census, table } = readers();
    const scan = vi.spyOn(census, "census").mockResolvedValue({
      status: "ok",
      members: new Map([[last.marker, [markerPid]]]),
      unreadable: 0,
    });
    const list = vi
      .spyOn(table, "snapshot")
      .mockResolvedValue([line(leader.pgid, LATER), line(captured.pid), line(markerPid)]);
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const busy: string[] = [];
    const follow: string[] = [];
    const reap = async (opts: ScopeReapOptions) => {
      if (where === "startup" && !opts.lookOnly) {
        follow.push(opts.marker);
        return cut;
      }
      if (!opts.deadlineMs) return cut;
      if (opts.lookCensus) await opts.lookCensus(census, () => false);
      else await opts.census!.census([opts.marker]);
      await opts.table!.snapshot();
      busy.push(opts.marker);
      // Every slot stays occupied until the shared budget expires.
      await new Promise((resolve) => setImmediate(resolve));
      now += 30_001;
      return cut;
    };
    if (where === "startup") {
      await settleRowsAtStart(rows, {
        ownerLive: async () => false,
        table,
        reap,
        record: () => "kept",
      });
      expect(follow).toEqual([last.marker]);
    } else {
      const kept = await check(rows, { census, table, reap });
      expect(kept.at(-1)).toEqual({ runId: "last", pids: [captured.pid] });
    }
    expect(busy).toHaveLength(LINUX_CONCURRENCY);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(last).toMatchObject({
      marker_pids: [markerPid],
      root_groups: [],
      captured: [{ ...captured, pgid: NO_GROUP_BASIS }],
    });
  });

  it("keeps a sighting separate from proof and leaves live or unknown owners alone", async () => {
    const live = known(41);
    const unknown = known(42);
    const rows = [null, live, unknown].map((owner, i) =>
      row(String(i), {
        owner,
        root_groups: [{ ...leader, leader_identity: known(leader.pgid) }],
      }),
    );
    const { census, table } = readers();
    census.census = async () => ({
      status: "ok",
      members: new Map(rows.map(({ marker }) => [marker, [markerPid]])),
      unreadable: 0,
    });
    table.snapshot = async () => [line(leader.pgid, LATER), line(markerPid)];
    const reap = vi.fn(async (opts: ScopeReapOptions) => {
      await opts.census!.census([opts.marker]);
      await opts.table!.snapshot();
      return cut;
    });
    const kept = await check(rows, {
      census,
      table,
      ownerLive: async (owner) => (owner === unknown ? null : owner === live),
      reap,
    });
    expect(reap).toHaveBeenCalledTimes(1);
    expect(kept).toEqual([
      { runId: "0", pids: [] },
      { runId: "2", pids: [] },
    ]);
    expect(rows[0]).toMatchObject({
      marker_pids: [markerPid],
      uncertain_leaders: [leader.pgid],
      root_groups: [leader],
    });
    for (const untouched of rows.slice(1)) {
      expect(untouched.marker_pids).toBeUndefined();
      expect(untouched.uncertain_leaders).toBeUndefined();
      expect(untouched.root_groups).toHaveLength(1);
    }
  });

  it.each(["stopped", "failed", "waiting for the owner"])(
    "keeps a joined row's leader replacement when its writer is %s",
    async (state) => {
      const r = row("R", {
        scope_start: BIRTH,
        captured: [{ pid: leader.pgid, pgid: leader.pgid, birth: BIRTH }, { ...captured }],
      });
      const s = row("S");
      const stop = new AbortController();
      let proceed!: () => void;
      const seen = new Promise<void>((resolve) => (proceed = resolve));
      const peer = check([r], {
        signal: stop.signal,
        ownerLive: async () => {
          if (state === "waiting for the owner") {
            await seen;
            stop.abort();
          }
          return false;
        },
        reap: async () => {
          await seen;
          if (state === "failed") throw new Error("lost reader");
          stop.abort();
          return cut;
        },
      });
      // The replacement exits before R's fresh read. Its child stays behind.
      const pc = machine({ [markerPid]: { group: leader.pgid, birth: LATER } });
      const snapshot = vi
        .fn(pc.table.snapshot)
        .mockResolvedValueOnce([line(leader.pgid, LATER), line(captured.pid)]);
      const census = vi.fn(pc.census.census).mockResolvedValueOnce({
        status: "ok",
        members: new Map([[r.marker, [markerPid]]]),
        unreadable: 0,
      });
      const kept = await check([s, r], {
        ...pc,
        census: { ...pc.census, census },
        table: { ...pc.table, snapshot },
        reap: async (opts) => {
          if (opts.marker === r.marker) return pc.reap(opts);
          await opts.census!.census([opts.marker]);
          await opts.table!.snapshot();
          proceed();
          return outcome();
        },
      });
      await peer;
      expect(snapshot).toHaveBeenCalledTimes(state === "failed" ? 1 : 2);
      // The matching individual outlives the group's withdrawal. Only the
      // fresh look after a stop can tell that it has since gone.
      expect(kept).toEqual(state === "failed" ? [{ runId: "R", pids: [captured.pid] }] : []);
      expect(r.marker_pids).toBeUndefined();
      expect(r.captured.every(({ pgid }) => pgid === NO_GROUP_BASIS)).toBe(true);
      expect(await check([structuredClone(r)], pc)).toEqual([]);
      expect(pc.signals).toEqual([]);
    },
  );

  it.each(["owner gap", "fresh read", "fresh first", "proven exit", "later absence"])(
    "delivers a pending peer list once across a stopped writer (%s)",
    async (when) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.parse(LATER));
      vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
      const r = row("R", {
        owner: known(41),
        scope_start: BIRTH,
        captured: [{ pid: leader.pgid, pgid: leader.pgid, birth: BIRTH }, { ...captured }],
      });
      const stop = new AbortController();
      let started!: () => void;
      let release!: () => void;
      let delivered!: () => void;
      const pending = new Promise<void>((resolve) => (started = resolve));
      const ready = new Promise<void>((resolve) => (release = resolve));
      const seen = new Promise<void>((resolve) => (delivered = resolve));
      const writer = check([r], {
        signal: stop.signal,
        reap: async () => {
          await pending;
          stop.abort();
          return when === "proven exit"
            ? { ...cut, ended: [{ pid: captured.pid, startToken: "linux:1" }] }
            : cut;
        },
      });
      const pc = machine({ [markerPid]: { group: leader.pgid, birth: LATER, on: "EPERM" } });
      const snapshot = vi.fn(pc.table.snapshot).mockImplementationOnce(async () => {
        started();
        await ready;
        return [line(leader.pgid, LATER), line(captured.pid)];
      });
      if (when === "fresh first")
        snapshot.mockImplementationOnce(async () => {
          setImmediate(release);
          return null;
        });
      else if (when !== "later absence") snapshot.mockResolvedValueOnce(null);
      const kept = await check([row("S"), r], {
        ownerLive: async (owner) => {
          if (owner === r.owner && when === "owner gap") {
            release();
            await seen;
          }
          return false;
        },
        table: { ...pc.table, snapshot },
        census: {
          ...pc.census,
          census: async () => ({ status: "failed", reason: "marker scan failed" }),
        },
        reap: async (opts) => {
          if (opts.marker !== r.marker) {
            await opts.table!.snapshot();
            delivered();
            return outcome();
          }
          if (when !== "fresh first") {
            release();
            await seen;
          }
          return pc.reap(opts);
        },
      });
      await writer;
      const gone = when === "proven exit" || when === "later absence";
      expect(kept).toEqual([{ runId: "R", pids: gone ? [] : [captured.pid] }]);
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(r.captured.every(({ pgid }) => pgid === NO_GROUP_BASIS)).toBe(true);
      expect(pc.signals).toEqual([]);
    },
  );

  it("does not let a late list undo newer individual checks", async () => {
    const measured = (pid: number, birth: string | null) => ({
      pgid: pid,
      leader_pid: pid,
      leader_birth: birth,
      leader_identity: known(pid),
    });
    const roots = [measured(70_000_004, BIRTH), measured(70_000_005, null)];
    const r = row("R", { root_groups: [leader, ...roots], captured: [{ ...captured }] });
    const events: string[] = [];
    let release!: () => void;
    const later = new Promise<void>((resolve) => (release = resolve));
    const { table } = readers();
    table.snapshot = async () => {
      events.push("started");
      await later;
      return [line(leader.pgid), line(captured.pid), ...roots.map(({ pgid }) => line(pgid, LATER))];
    };
    const kept = await check([r, row("S")], {
      table,
      reap: async (opts) => {
        await opts.census!.census([opts.marker]);
        if (opts.marker !== r.marker) return outcome();
        const measure = opts.evidence!.measurements(opts);
        measure.kernel(leader.pgid, { status: "missing", pid: leader.pgid, platform: "linux" });
        measure.kernel(captured.pid, known(captured.pid), undefined, BIRTH);
        measure.kernel(captured.pid, known(captured.pid, "2"), undefined, LATER);
        for (const root of roots) measure.kernel(root.pgid, root.leader_identity);
        events.push("measured");
        release();
        await opts.table!.snapshot();
        events.push("listed");
        return cut;
      },
    });
    expect(events).toEqual(["started", "measured", "listed"]);
    expect(kept).toEqual([{ runId: "R", pids: [] }]);
    expect(r.uncertain_leaders).toBeUndefined();
  });

  it("retries an empty look when the clock beats the deadline signal", async () => {
    const r = row("R");
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const peer = check([r], {
      deadlineMs: 1_000,
      reap: async () => {
        now += 1_001;
        return cut;
      },
    });
    const reap = vi.fn(async () => outcome());
    expect(await check([r], { reap })).toEqual([]);
    await peer;
    expect(reap).toHaveBeenCalledTimes(1);
  });

  it("confirms an active row while another owner is still unread", async () => {
    const slow = known(41);
    const rows = Array.from({ length: LINUX_CONCURRENCY }, (_, i) => row(String(i)));
    rows.push(row("slow", { owner: slow }));
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const { census } = readers();
    const confirm = vi.spyOn(census, "confirm");
    const result = check(rows, {
      ownerLive: async (owner) => {
        if (owner === slow) await pending;
        return owner === slow;
      },
      census,
      reap: async (opts) => {
        await opts.census!.census([opts.marker]);
        await opts.census!.confirm(markerPid, opts.marker);
        return outcome();
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    const confirmed = confirm.mock.calls.length;
    release();
    await result;
    expect(confirmed).toBe(LINUX_CONCURRENCY);
  });

  it.each(["found", "unknown", "ended"])(
    "repeats both reads after a peer was stopped, within the same budget (%s)",
    async (state) => {
      const [r, s] = [row("R"), row("S")];
      const stop = new AbortController();
      let proceed!: () => void;
      const stale = new Promise<void>((resolve) => (proceed = resolve));
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const peer = check([r], {
        signal: stop.signal,
        reap: async ({ proven }) => {
          await stale;
          if (state !== "found") proven!.add(captured.pid);
          stop.abort();
          return cut;
        },
      });
      const { census, table } = readers();
      const scans = vi.spyOn(census, "census").mockImplementation(async () => ({
        status: "ok",
        members: new Map([[r.marker, stop.signal.aborted ? [markerPid] : []]]),
        unreadable: 0,
      }));
      const lists = vi
        .spyOn(table, "snapshot")
        .mockImplementation(async () => (stop.signal.aborted ? [line(captured.pid)] : []));
      const budgets: number[] = [];
      const kept = await check([s, r], {
        census,
        table,
        reap: async (opts) => {
          const scan = await opts.census!.census([opts.marker]);
          const rows = await opts.table!.snapshot();
          if (opts.marker === s.marker) {
            now += 100;
            proceed();
            return outcome();
          }
          budgets.push(opts.deadlineMs!);
          if (!rows?.length || scan.status !== "ok" || !scan.members.get(r.marker)?.length)
            return outcome(); // the stale reads would retire R
          if (state === "found")
            return { ...cut, survivors: [{ pid: captured.pid, startToken: "linux:1" }] };
          if (state === "ended")
            return { ...cut, ended: [{ pid: captured.pid, startToken: "linux:1" }] };
          return cut;
        },
      });
      await peer;
      expect(kept).toEqual([{ runId: "R", pids: state === "ended" ? [] : [captured.pid] }]);
      expect(budgets).toEqual([4_900]);
      expect(scans).toHaveBeenCalledTimes(2);
      expect(lists).toHaveBeenCalledTimes(2);
    },
  );
});

it.each(["failed", "closed"])("publishes only observations of a %s late check", async (how) => {
  const owner = known(70004);
  const entry = row("late", { owner, root_groups: [leader] });
  const saved: RunScopeEntry[] = [];
  const record = vi.fn(async () => {});
  const listener = vi.fn();
  const late = new LateScopeSettlement({
    entries: () => [entry],
    owner: async () => owner,
    reap: async ({ evidence }) => {
      evidence!.replaced.set(leader.pgid, LATER);
      evidence!.markers.add(markerPid);
      if (how === "failed") throw new Error("read failed");
      close();
      return outcome();
    },
    table: null,
    deadlineMs: 100,
    record,
    publish: async () => {
      saved.push(structuredClone(entry));
      return true;
    },
    log: () => {},
    now: () => 500,
    iso: () => new Date(500).toISOString(),
  });
  const close = late.subscribe(listener);
  await late.tick();
  expect(saved).toEqual([
    { ...entry, state: "unresolved", root_groups: [], marker_pids: [markerPid] },
  ]);
  expect(entry.late_attempts).toBeUndefined();
  expect(entry.last_attempt_at).toBeUndefined();
  expect(entry.outcome).toBeUndefined();
  expect(record).not.toHaveBeenCalled();
  expect(listener).not.toHaveBeenCalled();
});
