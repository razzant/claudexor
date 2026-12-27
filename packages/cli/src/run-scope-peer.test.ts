/** Concurrent folder checks (INV-144). Only the shared recheck and reaper are real. */
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  NO_GROUP_BASIS,
  scopeReapDeadlineMs,
  type ProcessTableReader,
  type RunScopeEntry,
  type ScopeReapOutcome,
} from "@claudexor/core";
import { recheckRows } from "./run-scope-recheck.js";
import { BIRTH, FOLDER, known, LATER, machine, row } from "./test-support/scope-recheck-fakes.js";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  realpath: async (path: string) => path,
  stat: async () => ({ dev: 1n, ino: 1n, isDirectory: () => true }),
}));
afterEach(() => vi.restoreAllMocks(), 0);

function checks(r: RunScopeEntry, pc: ReturnType<typeof machine>) {
  const s = row("S");
  const folder = resolve(FOLDER);
  r.folders = s.folders = [folder];
  const deadlineMs = scopeReapDeadlineMs();
  let now = Date.parse(LATER);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);

  let resume!: () => void;
  const listed = new Promise<void>((ready) => (resume = ready));
  const recorded: { runId: string; outcome: ScopeReapOutcome }[] = [];
  const published: number[] = [];
  const check = (rows: RunScopeEntry[], table: ProcessTableReader) =>
    recheckRows(rows, folder, {
      signal: new AbortController().signal,
      deadlineMs,
      entries: () => rows,
      ownerLive: async () => false,
      table,
      census: pc.census,
      reap: (opts) =>
        pc.reap({
          ...opts,
          excludePids: [1, 999],
          sleep: async (ms) => {
            now += ms;
          },
        }),
      record: (entry, outcome) => {
        recorded.push({ runId: entry.run_id, outcome });
        if (entry === s) resume();
      },
      publish: async () => {
        published.push(...r.captured.map(({ pid }) => pid));
        return true;
      },
      log: () => {},
    });

  // Start the peer inside R's pending read. S can finish only after its shared list
  // has reached the joined R. Waiting for the whole peer here would wait on R itself.
  let peer: ReturnType<typeof recheckRows> | undefined;
  const join = () => {
    peer ??= check([s, r], pc.table);
    return listed;
  };
  const both = async (table: ProcessTableReader) => {
    const writer = await check([r], table);
    const waiter = await peer;
    expect(recorded).toMatchObject([{ runId: "S", outcome: { settled: true } }, { runId: "R" }]);
    return { answers: [writer, waiter], outcome: recorded[1]!.outcome };
  };
  return { both, join, published, expire: () => (now += deadlineMs) };
}

it("withdraws group authority while the writer is reading an unrecorded member", async () => {
  const r = row("R", { scope_start: BIRTH, captured: [{ pid: 200, pgid: 200, birth: BIRTH }] });
  const pc = machine({ 200: { birth: LATER }, 201: { birth: LATER, group: 200 } });
  const { both, join, published } = checks(r, pc);
  const { answers, outcome } = await both({
    // Only the peer's list sees the replacement leader.
    snapshot: async () => [{ pid: 201, ppid: 1, pgid: 200, birth: LATER }],
    row: async (pid) => {
      if (pid === 201) await join();
      return pc.table.row(pid);
    },
  });
  expect(outcome).toMatchObject({ incomplete: false, reusedGroups: [200] });
  expect.soft(pc.signals).toEqual([]);
  expect.soft(published).not.toContain(201);
  expect(r.captured.some(({ pid, pgid }) => pid === 201 || pgid === 200)).toBe(false);
  expect(answers).toEqual([[], []]);
});

it.each(["failed", "expired", "exited", "older empty list"])(
  "both starts retain a peer's matching birth until a newer read proves exit (%s)",
  async (state) => {
    const pid = 70_000_210;
    const r = row("R", {
      owner: known(41),
      captured: [pid, pid + 1].map((pid) => ({ pid, pgid: NO_GROUP_BASIS, birth: BIRTH })),
    });
    const pc = machine({ [pid]: { birth: BIRTH }, [pid + 1]: { birth: LATER } });
    const { both, join, expire } = checks(r, pc);
    const { answers, outcome } = await both({
      ...pc.table,
      snapshot: async () => {
        await join();
        if (state === "expired") expire();
        if (state === "older empty list") return [];
        if (state === "exited" && pc.alive.has(pid)) {
          const rows = await pc.table.snapshot();
          pc.alive.delete(pid); // the targeted read sees the exit, then the rescan fails
          return rows;
        }
        return null;
      },
    });
    expect(outcome).toMatchObject({
      settled: false,
      census: state === "older empty list" ? "ok" : "failed",
      incomplete: state === "expired",
    });
    expect(pc.signals).toEqual([]);
    const kept = [{ runId: "R", pids: state === "exited" ? [] : [pid] }];
    expect(answers).toEqual([kept, kept]);
  },
);
