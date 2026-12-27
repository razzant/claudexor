/**
 * Asynchronous process-table reads for the scope custodian: `pid`, `ppid`,
 * `pgid` and the kernel birth time of every live process in ONE `ps` call,
 * off the event loop. This is the second membership source of a run scope
 * (DIRECTIVE 1): macOS SIP hides the environment of Apple platform binaries
 * (`/bin/sleep`, `/bin/bash`, `/usr/bin/find`) from the marker census, so the
 * daemon also CAPTURES each live run's descendants (pid, pgid, birth) while
 * the parent chain is intact and ends them later by recorded group and birth.
 *
 * Birth here is `ps -o lstart=` under the C locale (`Mon Oct 12 14:08:47 2026`,
 * 1 s resolution — a disclosed limit) and is only ever compared with another
 * `lstart` reading from this reader, never with the proc-identity helper's
 * token: the two birth sources are kept apart on purpose.
 *
 * The pgid-reuse rule over one such snapshot (`capturedCandidates`) lives here too.
 */
import { execFile } from "node:child_process";
import type { KnownProcessIdentity } from "./process-identity.js";
import { psSelectionVanished, type PsRunFailure } from "./process-scope-readers.js";

export interface ProcessTableRow {
  pid: number;
  ppid: number;
  pgid: number;
  /** `lstart` text under the C locale; compared byte-for-byte with other rows. */
  birth: string;
}

/** One process recorded as the scope's own (persisted in the scope index): a descendant seen
 * while its run was live, or one that a reap proved (`ScopeReapOptions.onProven`). */
export interface CapturedProcess {
  pid: number;
  /** The process group it was seen in: a membership basis only above 1.
   * {@link NO_GROUP_BASIS} once that group was proven gone, and for what a reap proved. */
  pgid: number;
  birth: string;
}

/**
 * The `pgid` of a captured row that is no group basis and counts by its own pid
 * and birth alone: its group was proven empty (its leader closed by itself and
 * signal 0 answered ESRCH), its id was reused, or a reap proved the process, which may leave its
 * group on the reap's own signal. It is not an observed group: no process is in
 * group -1, and every reader of these rows, a host's included, takes group ids
 * only above 1 (0 can name kernel threads on Linux).
 */
export const NO_GROUP_BASIS = -1;

export interface ProcessTableReader {
  /** The whole table, or null when it could not be read completely. */
  snapshot(): Promise<ProcessTableRow[] | null>;
  /** One pid right now: its row, null when gone, "unreadable" on a read failure. */
  row(pid: number): Promise<ProcessTableRow | null | "unreadable">;
  /** Whether the last read failed because the host has no `ps`, or one that tells no births. */
  missing?(): boolean;
}

// `ps` resolved through the pinned child PATH (`/usr/bin:/bin`), exactly like
// `process-tree.ts`: both readers find or miss `ps` the same way (a host that
// keeps it elsewhere — NixOS — is a disclosed, consistent miss).
const PS_COMMAND = "ps";
const TABLE_TIMEOUT_MS = 5_000;
const ROW_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s*$/;

/** Parse one `ps -o pid=,ppid=,pgid=,lstart=` row; null for anything else. */
export function parseProcessTableRow(line: string): ProcessTableRow | null {
  const match = ROW_RE.exec(line);
  if (!match) return null;
  const pid = Number(match[1]);
  const ppid = Number(match[2]);
  const pgid = Number(match[3]);
  if (![pid, ppid, pgid].every(Number.isSafeInteger) || pid <= 0) return null;
  return { pid, ppid, pgid, birth: match[4]!.replace(/\s+/g, " ") };
}

/** Epoch seconds of an `lstart` reading (local time, C locale); null if unparseable. */
export function birthEpochSeconds(birth: string): number | null {
  const ms = Date.parse(birth);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export interface ScopeRootGroup {
  pgid: number;
  leaderPid: number;
  /** `lstart` text of the leader when a table read confirmed it; null if the root never got one. */
  leaderBirth: string | null;
  /** The leader's spawn-time measured identity (proc identity token). */
  leaderIdentity?: KnownProcessIdentity;
}

/** Whether the live process under a recorded leader's pid is still that leader, by its birth. */
export type GroupLeaderVerdict = "same" | "different" | "unknown";

/** Facts carried from one snapshot to the next. A skipped group alone tells neither. */
interface GroupEvidence {
  replaced: ReadonlyMap<number, string>;
  uncertain: ReadonlySet<number>;
  current?(rows: readonly ProcessTableRow[]): readonly ProcessTableRow[];
}

export function tableVerdict(births: readonly string[], observed: string): GroupLeaderVerdict {
  if (births.includes(observed)) return "same";
  if (!births.length || birthEpochSeconds(observed) === null) return "unknown";
  return births.every((birth) => birthEpochSeconds(birth) !== null) ? "different" : "unknown";
}

/** A root can occur twice, even after a move. Without a verified table
 * birth a pid-only copy cannot distinguish it from a same-second reuse. */
export function rootAlias(row: CapturedProcess, root?: ScopeRootGroup): boolean {
  return (
    root?.leaderPid === row.pid &&
    (root.leaderBirth === row.birth ||
      (root.leaderBirth === null && !!root.leaderIdentity && row.pgid === NO_GROUP_BASIS))
  );
}

export interface RecordedGroup {
  root?: ScopeRootGroup;
  births: string[];
}

/** Index the active bases for both snapshots and single-pid rechecks.
 * Only a capture of the leader in its own group can vouch for that group. */
export function recordedGroups(
  captured: readonly CapturedProcess[],
  roots: readonly ScopeRootGroup[],
) {
  const groups = new Map<number, RecordedGroup>();
  const rootByPid = new Map(roots.map((root) => [root.leaderPid, root]));
  for (const { pgid, pid, birth } of captured) {
    if (pgid <= 1) continue;
    const root = rootByPid.get(pid);
    if (root?.leaderBirth === birth && root.pgid !== pgid) continue;
    const group = groups.get(pgid) ?? { births: [] as string[] };
    if (pid === pgid) group.births.push(birth);
    groups.set(pgid, group);
  }
  for (const root of roots) {
    if (root.pgid <= 1) continue;
    const births = root.leaderBirth === null ? groups.get(root.pgid)?.births : [root.leaderBirth];
    groups.set(root.pgid, { root, births: births ?? [] });
  }
  return groups;
}

/** The epoch-seconds floor of a scope: the earlier of its `lstart` and wall-clock floors. */
export function scopeFloorSeconds(
  scopeStart: string | null | undefined,
  scopeStartAt: string | null | undefined,
): number | null {
  const fromBirth = scopeStart ? birthEpochSeconds(scopeStart) : null;
  const fromClock = scopeStartAt ? Math.floor(Date.parse(scopeStartAt) / 1000) : null;
  const floors = [fromBirth, fromClock].filter(
    (v): v is number => v !== null && Number.isFinite(v),
  );
  return floors.length ? Math.min(...floors) : null;
}

/**
 * The candidates of the recorded sources against one fresh table snapshot:
 * every individually captured pid and every root group's leader still alive with
 * its recorded birth, whatever group it is in by now, plus
 * every live member of a recorded group G under the pgid-reuse rule — POSIX
 * does not reuse a pid as a group id while that group has members, so G is
 * still ours when (i) every live member of G was born at or after the scope
 * and (ii) a live process with pid == G has the birth we recorded for G's
 * leader — the root group's own record first, else a captured row that IS that
 * leader (pid == pgid == G; a row without a group basis is an earlier
 * generation and vouches for nothing); a later reap also requires a member born
 * by the first settlement.
 * Otherwise G is skipped entirely. A live process with pid == G of
 * ANOTHER birth proves the recorded group gone. Any other skip (no floor, a
 * birth that cannot be read, a member older than the scope, a leader that cannot
 * be told) proves nothing: `unproven` lists the live members that could still be
 * ours, never signalled, keeping the reap from settling. Pure.
 */
export function capturedCandidates(
  captured: readonly CapturedProcess[],
  rows: readonly ProcessTableRow[],
  scopeStart: string | null | undefined,
  options: {
    scopeStartAt?: string | null;
    settledAt?: string | null;
    rootGroups?: ReadonlyArray<ScopeRootGroup>;
    /** The kernel birth comparison, where a spawn-time identity was recorded. */
    leaderVerdict?: ReadonlyMap<number, GroupLeaderVerdict>;
    evidence?: GroupEvidence;
  } = {},
): {
  candidates: Map<number, string>;
  /** Pids that still depend entirely on the group in this snapshot. */
  byGroup: Map<number, number>;
  /** Individual proof, including a matching table birth awaiting a kernel check. */
  recorded: Set<number>;
  reusedGroups: number[];
  /** The judgement on each live leader, separate from skips for age or lack of a floor. */
  leaders: Map<number, GroupLeaderVerdict>;
  unproven: number[];
} {
  // An individual read can be newer than the shared table. Keep group
  // bases, but never admit a stale holder through any of its aliases.
  rows = options.evidence?.current?.(rows) ?? rows;
  const byPid = new Map(rows.map((row) => [row.pid, row] as const));
  const candidates = new Map<number, string>();
  const byGroup = new Map<number, number>();
  const reusedGroups: number[] = [];
  const leaders = new Map<number, GroupLeaderVerdict>();
  const unproven: number[] = [];
  const groups = recordedGroups(captured, options.rootGroups ?? []);
  const measured = (pid: number): GroupLeaderVerdict | undefined => {
    if (options.evidence?.replaced.has(pid)) return "different";
    const verdict = options.leaderVerdict?.get(pid);
    const root = groups.get(pid)?.root;
    if (verdict || !root?.leaderIdentity) return verdict;
    // A table-only reader can recognize a matching lstart. A mismatch cannot
    // disprove a kernel identity, and an interrupted measurement is unknown.
    if (
      options.leaderVerdict ||
      options.evidence?.uncertain.has(pid) ||
      root.leaderBirth !== byPid.get(pid)?.birth
    )
      return "unknown";
  };
  const recorded = new Set<number>();
  const withheld = new Set<number>();
  for (const item of captured) {
    const { pid, birth } = item;
    const current = byPid.get(pid);
    if (!current) continue;
    // A prior pass may have paired the captured leader with a kernel
    // birth. That same process still counts after a clock or group change.
    if (pid === item.pgid && !groups.get(pid)?.root && measured(pid) === "same") {
      recorded.add(pid);
      candidates.set(pid, current.birth);
      continue;
    }
    if (current.birth !== birth) continue;
    // The root owns its own duplicate, in any group. A different generation
    // captured by this same run stands on its own.
    if (rootAlias(item, groups.get(pid)?.root)) {
      const verdict = measured(pid);
      if (verdict === "unknown") recorded.add(pid);
      if (verdict === "different" || verdict === "unknown") withheld.add(pid);
      continue;
    }
    recorded.add(pid);
    candidates.set(pid, birth);
  }
  for (const { root } of groups.values()) {
    if (!root) continue;
    const { leaderPid, leaderBirth } = root;
    const row = byPid.get(leaderPid);
    if (!row) continue;
    const verdict = measured(leaderPid);
    if (row.birth === leaderBirth && (verdict === "different" || verdict === "unknown"))
      withheld.add(leaderPid);
    if (verdict === "different") continue;
    if (verdict !== "same" && row.birth !== leaderBirth) continue;
    recorded.add(leaderPid);
    if (verdict !== "unknown") candidates.set(leaderPid, row.birth);
  }
  const floor = scopeFloorSeconds(scopeStart, options.scopeStartAt);
  const settlement = scopeFloorSeconds(null, options.settledAt);
  const age = (row: ProcessTableRow): "older" | "in_scope" | "unknown" => {
    const at = birthEpochSeconds(row.birth);
    if (floor === null || at === null) return "unknown";
    return at < floor ? "older" : "in_scope";
  };
  for (const [group, { root, births }] of groups) {
    if (options.evidence?.replaced.has(group)) continue;
    const members = rows.filter((row) => row.pgid === group);
    const liveLeader = byPid.get(group);
    // A process holding pid G decides even if it has changed groups. Losing
    // sight of an unidentified holder cannot make the group ours again.
    if (liveLeader) leaders.set(group, measured(group) ?? tableVerdict(births, liveLeader.birth));
    const leader = leaders.get(group);
    if (leader === "different") {
      reusedGroups.push(group);
      continue;
    }
    const leaderUntold =
      leader === "unknown" || (!liveLeader && options.evidence?.uncertain.has(group));
    // A root can still be ours after moving away. An unrelated holder of
    // a captured group number is no member merely by holding that number.
    const possibleRoot =
      liveLeader &&
      root?.leaderPid === group &&
      leaderUntold &&
      (recorded.has(group) || age(liveLeader) !== "older");
    if (members.length === 0 && !possibleRoot) continue;
    const onlyNewMembers =
      settlement !== null &&
      members.every((row) => {
        const at = birthEpochSeconds(row.birth);
        return at !== null && at > settlement;
      });
    if (leaderUntold || onlyNewMembers || !members.every((row) => age(row) === "in_scope")) {
      reusedGroups.push(group);
      if (possibleRoot && !candidates.has(group)) unproven.push(group);
      for (const row of members) {
        if (row.pid === group && possibleRoot) continue;
        if (age(row) !== "older" && !candidates.has(row.pid)) unproven.push(row.pid);
      }
      continue;
    }
    for (const row of members) {
      if (withheld.has(row.pid)) continue;
      if (!recorded.has(row.pid)) byGroup.set(row.pid, group);
      candidates.set(row.pid, row.birth);
    }
  }
  return { candidates, byGroup, recorded, reusedGroups, unproven, leaders };
}

function runPsRows(
  args: string[],
): Promise<{ rows: ProcessTableRow[]; failure: PsRunFailure | null }> {
  return new Promise((resolve) => {
    execFile(
      PS_COMMAND,
      args,
      {
        encoding: "utf8",
        timeout: TABLE_TIMEOUT_MS,
        maxBuffer: 32 * 1024 * 1024,
        env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
      },
      (error, stdout, stderr) => {
        const rows: ProcessTableRow[] = [];
        for (const line of (stdout ?? "").split("\n")) {
          const row = parseProcessTableRow(line);
          if (row) rows.push(row);
        }
        if (error) {
          const code = (error as NodeJS.ErrnoException & { code?: unknown }).code;
          const reason = `ps exited ${String(code ?? error.message)}`;
          resolve({ rows, failure: { status: "failed", reason, stderr: (stderr ?? "").trim() } });
          return;
        }
        resolve({ rows, failure: null });
      },
    );
  });
}

/** The live reader (POSIX). Windows has no `ps`; the caller never asks there. */
export function createProcessTableReader(): ProcessTableReader {
  let missing = false;
  const read = async (...selected: string[]) => {
    const told = await runPsRows([...selected, "-o", "pid=,ppid=,pgid=,lstart="]);
    const { reason, stderr = "" } = told.failure ?? {};
    // BusyBox's `ps` has no such columns: it answers with its usage.
    missing = reason === "ps exited ENOENT" || /\busage:/i.test(stderr);
    return told;
  };
  return {
    async snapshot() {
      const { rows, failure } = await read("-A");
      return failure ? null : rows;
    },
    async row(pid) {
      const { rows, failure } = await read("-p", String(pid));
      const row = rows.find((r) => r.pid === pid);
      if (row) return row;
      return failure && !psSelectionVanished(failure, false) ? "unreadable" : null;
    },
    missing: () => missing,
  };
}

/**
 * `rootPid` and every transitive descendant in `rows` (BFS by ppid). Taken
 * while the chain is intact, so a shell that `setsid`-ed into its own group
 * is still found through its parent link.
 */
export function descendantProcessRows(
  rootPid: number,
  rows: readonly ProcessTableRow[],
): ProcessTableRow[] {
  const byPpid = new Map<number, ProcessTableRow[]>();
  const byPid = new Map<number, ProcessTableRow>();
  for (const row of rows) {
    byPid.set(row.pid, row);
    const bucket = byPpid.get(row.ppid);
    if (bucket) bucket.push(row);
    else byPpid.set(row.ppid, [row]);
  }
  const out: ProcessTableRow[] = [];
  const seen = new Set<number>();
  const queue = [rootPid];
  const root = byPid.get(rootPid);
  if (root) out.push(root);
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const child of byPpid.get(pid) ?? []) {
      if (child.pid === pid) continue;
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}
