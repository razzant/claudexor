/**
 * A machine of fakes for the check of a reused folder (#888): its processes exist only
 * here, and the ordinary scope reaper works on them. Nothing real is listed, read or
 * signalled. Next to it, the records and kept copies runs leave on disk.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  mintRunScopeMarker,
  ScopeReaper,
  type KnownProcessIdentity,
  type ProcessIdentity,
  type ProcessTableReader,
  type ScopeCensusReader,
  type ScopeReapOptions,
  type ScopeReapOutcome,
} from "@claudexor/core";
import { SessionCapsule, WorkspaceEnvelope } from "@claudexor/schema";
import { retainForContinuation } from "@claudexor/workspace";
import type { RunScopeEntry } from "../run-scope-index-rows.js";

export const FOLDER = "/work/project";
export const BIRTH = "Mon Oct 12 14:00:00 2026";
export const LATER = "Mon Oct 12 15:00:00 2026";

export function known(pid: number, token = "1", group = pid): KnownProcessIdentity {
  return {
    status: "known",
    pid,
    platform: "linux",
    source: "procfs_stat",
    startToken: `linux:${token}`,
    processGroupId: group,
  };
}

/** A row an earlier daemon life left. */
export function row(runId: string, over: Partial<RunScopeEntry> = {}): RunScopeEntry {
  return {
    marker: mintRunScopeMarker(),
    run_id: runId,
    owner: null,
    state: "unresolved",
    opened_at: "2026-10-12T14:00:00.000Z",
    scope_start: null,
    root_groups: [],
    captured: [],
    folders: [FOLDER],
    ...over,
  };
}

export function outcome(over: Partial<ScopeReapOutcome> = {}): ScopeReapOutcome {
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

interface FakeProcess {
  marker?: string;
  birth?: string;
  /** Its process group, when that is not its own. */
  group?: number;
  /** What a signal does to it: it ends (default), stays (and something else happens), or the
   * system refuses it. */
  on?: "ends" | "stays" | "EPERM" | (() => void);
}

/** A machine of fakes and the ordinary reaper working on it. */
export function machine(processes: Record<number, FakeProcess> = {}) {
  const alive = new Map(Object.entries(processes).map(([pid, it]) => [Number(pid), it]));
  const signals: string[] = [];
  const reads = { census: 0, snapshot: 0, confirm: 0, identity: 0 };
  const census: ScopeCensusReader = {
    census: async (markers) => {
      reads.census += 1;
      const carriers = (marker: string) =>
        [...alive].filter(([, it]) => it.marker === marker).map(([pid]) => pid);
      return {
        status: "ok",
        members: new Map(markers.map((marker) => [marker, carriers(marker)])),
        unreadable: 0,
      };
    },
    confirm: async (pid, marker) => {
      reads.confirm += 1;
      return alive.get(pid)?.marker === marker;
    },
  };
  const line = (pid: number, it: FakeProcess) => ({
    pid,
    ppid: 1,
    pgid: it.group ?? pid,
    birth: it.birth ?? BIRTH,
  });
  const table: ProcessTableReader = {
    snapshot: async () => {
      reads.snapshot += 1;
      return [...alive].map(([pid, it]) => line(pid, it));
    },
    row: async (pid) => (alive.has(pid) ? line(pid, alive.get(pid)!) : null),
  };
  const identity = {
    read: async (pid: number): Promise<ProcessIdentity> => {
      reads.identity += 1;
      return alive.has(pid) ? known(pid) : { status: "missing", pid, platform: "linux" };
    },
  };
  const signal = (pid: number, name: NodeJS.Signals): void => {
    signals.push(`${pid}:${name}`);
    const does = alive.get(pid)?.on ?? "ends";
    if (does === "EPERM") throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    if (does === "ends") alive.delete(pid);
    if (typeof does === "function") does();
  };
  const reap = (opts: ScopeReapOptions) =>
    new ScopeReaper().reap({
      ...opts,
      identity,
      signal,
      platform: "linux",
      graceMs: 20,
      probeIntervalMs: 5,
    });
  return { alive, signals, reads, census, table, reap };
}

/** What the runs of `project` left in its runtime folder. */
export function leftIn(runtime: string, project: string) {
  const runDir = (runId: string) => join(runtime, "runs", runId);
  return {
    runDir,
    /** A copy made for `taskId`, held by one run after another: the last one holds it now. */
    copy(taskId: string, ...holders: string[]): string {
      const base = join(runtime, "workspaces", taskId, "a01");
      const envelope = WorkspaceEnvelope.parse({
        id: `env-${taskId}`,
        task_id: taskId,
        attempt_id: "a01",
        repo_root: project,
        base_ref: "HEAD",
        worktree_path: join(base, "tree"),
        branch_name: null,
        home_dir: join(base, "home"),
        created_at: "2026-10-12T14:00:00.000Z",
      });
      mkdirSync(envelope.worktree_path, { recursive: true });
      for (const runId of holders)
        retainForContinuation(envelope, { runId, runDir: runDir(runId) }, "host_restart");
      return envelope.worktree_path;
    },
    /** The record of a session that a run started, or was about to go on with, in `cwd`. */
    session(runId: string, cwd: string): void {
      const attempt = join(runDir(runId), "attempts", "a01");
      const capsule = SessionCapsule.parse({
        harness: "fake-success",
        nativeSessionId: `session-${runId}`,
        holderProfileId: null,
        file: null,
        mtimeMs: null,
        cwd,
        requestedModel: null,
      });
      mkdirSync(attempt, { recursive: true });
      writeFileSync(join(attempt, "session-capsule.json"), JSON.stringify(capsule));
    },
  };
}
