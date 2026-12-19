/**
 * run-deadline/1: a warden after a normal terminal still has the run's
 * recorded process groups once the run-scope row left the index. Through the
 * real index: the custody settles the row and retires it, the retirement
 * observer hands the row to the deadline registry, which keeps it in the
 * run's record; the warden reads it there. A failed index read with no kept
 * copy gives marker-only coverage, which never releases early.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  parseProcessGroupHandle,
  reapScopeMembers,
  type KnownProcessIdentity,
  type ScopeReapOptions,
} from "@claudexor/core";
import { RunDeadlines, runWarden } from "@claudexor/daemon";
import { DaemonRunScopeIndex, RUN_SCOPE_INDEX_FILE } from "./run-scope-index.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0);
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "claudexor-retired-scope-"));
  dirs.push(dir);
  return dir;
};

const SEC = 1_000_000_000n;
const START = 1_000n * SEC;
const DEADLINE = START + 60n * SEC;
/** The record as the warden reads it (state and the kept rows). */
const readRecord = (path: string) =>
  JSON.parse(readFileSync(path, "utf8")) as { state: string; scopes?: Array<{ marker: string }> };
const me: KnownProcessIdentity = {
  status: "known",
  pid: process.pid,
  platform: "linux",
  source: "procfs_stat",
  startToken: "linux:7",
  processGroupId: process.pid,
};

const leader = { ...me, pid: 4242, processGroupId: 4242, startToken: "linux:9" };
const emptyTable = { snapshot: async () => [], row: async () => null };

// Read the supplied scope sources as production does. No host processes are consulted.
function emptyScope(options: ScopeReapOptions, unreadable: number) {
  return reapScopeMembers({
    ...options,
    platform: "linux",
    table: emptyTable,
    census: {
      census: async () => ({ status: "ok" as const, members: new Map(), unreadable }),
      confirm: async () => false,
    },
    signal: () => {
      throw new Error("unexpected member of the empty scope");
    },
  });
}

/** A finished run with a deadline: its row settled and retired from the real index. */
async function finishedRun(keepRetired: boolean) {
  const root = temp();
  const indexPath = join(root, RUN_SCOPE_INDEX_FILE);
  const clock = {
    kind: "boottime" as const,
    bootId: () => "boot",
    hostNow: () => START,
    wallNow: () => Date.parse("2026-11-22T12:00:00.000Z"),
  };
  const deadlines = new RunDeadlines({
    dir: join(root, "run-deadlines"),
    runScopesPath: indexPath,
    clock,
    spawnWarden: async () => ({ pid: 1 }),
    platform: "linux",
  });
  const index = new DaemonRunScopeIndex({
    path: indexPath,
    owner: async () => me,
    identity: {
      read: async (pid) =>
        pid === leader.pid
          ? leader
          : pid === me.pid
            ? me
            : { status: "missing", platform: "linux", pid },
    },
    reap: (options) => emptyScope(options, 0),
    table: emptyTable,
    roots: () => [],
  });
  if (keepRetired) index.onRetired((row) => deadlines.keepRetiredScope(row));
  await deadlines.stage("job", {
    own: deadlines.toPoint(new Date(clock.wallNow() + 60_000).toISOString()),
    successorOf: null,
    parentJobId: null,
  });
  deadlines.admit("job");
  const { marker } = await index.open("run-1");
  await deadlines.attachScope("job", marker);
  // The custody settles the run's row (recorded groups proven empty) and retires it.
  await index.seedRoot({
    pid: leader.pid,
    cmd: "fixture",
    scopeMarker: marker,
    processGroup: parseProcessGroupHandle({ schemaVersion: 1, pgid: leader.pid, leader }),
  });
  await index.settle("run-1", marker);
  expect(
    index.list().some((entry) => entry.marker === marker),
    "the row was retired",
  ).toBe(false);
  deadlines.close("job"); // the normal terminal
  await deadlines.dispose();
  return {
    recordPath: join(root, "run-deadlines", "job.json"),
    indexPath,
    marker,
  };
}

/** The warden over the finished run; a census that cannot read every same-user env. */
async function warden(recordPath: string) {
  const seen: Array<{ at: bigint; probe: boolean; options: ScopeReapOptions }> = [];
  let host = START;
  const reason = await runWarden(recordPath, {
    platform: "linux",
    now: () => (host += SEC),
    sleep: async () => {},
    cgroup: { populated: async () => false, kill: async () => true, remove: async () => {} },
    reap: async (opts) => {
      seen.push({ at: host, probe: opts.signal !== undefined, options: opts });
      return emptyScope(opts, 1);
    },
  });
  return { reason, seen };
}

describe("run-deadline/1: the warden after a normal terminal, through the real run-scope index", () => {
  it("reads the retired row the registry kept in the record and leaves at once", async () => {
    const run = await finishedRun(true);
    const record = readRecord(run.recordPath);
    expect(record.state).toBe("closed");
    expect(record.scopes?.map((s) => s.marker)).toEqual([run.marker]);
    const { reason, seen } = await warden(run.recordPath);
    expect(reason).toBe("released");
    expect(seen).toMatchObject([
      {
        probe: true,
        options: {
          marker: run.marker,
          rootGroups: [{ pgid: 4242, leaderPid: 4242, leaderIdentity: leader }],
        },
      },
    ]);
    expect(seen[0]!.at).toBeLessThan(DEADLINE);
  });

  it("without the kept row (an unreadable index, nothing in the record) it never releases early", async () => {
    const run = await finishedRun(false);
    writeFileSync(run.indexPath, "{ torn");
    const record = readRecord(run.recordPath);
    expect(record.scopes ?? []).toEqual([]);
    const { reason, seen } = await warden(run.recordPath);
    // Marker-only coverage: it waits for the deadline and only then stops and leaves.
    expect(reason).toBe("unresolved");
    expect(seen[0]).toMatchObject({ probe: true, options: { marker: run.marker } });
    expect(seen[0]!.options.rootGroups ?? []).toEqual([]);
    expect(seen[0]!.at).toBeLessThan(DEADLINE);
    const firstStop = seen.find((pass) => !pass.probe);
    expect(firstStop).toBeDefined();
    expect(firstStop!.at).toBeGreaterThanOrEqual(DEADLINE);
  });
});
