/**
 * Rows of the daemon's run-scope index (`run-scope-index.ts`): the entry
 * shape and strict row parsing live in `@claudexor/core` (`run-scope-entry.ts`,
 * also read by the run-deadline warden); this module keeps the summaries the
 * index persists and discloses and the order rules of its rows.
 */
import {
  birthEpochSeconds,
  NO_GROUP_BASIS,
  reapSources,
  type CapturedProcess,
  type RunScopeEntry,
  type RunScopeOutcomeSummary,
  type ScopeEvidence,
  type ScopeReapOptions,
  type ScopeReapOutcome,
} from "@claudexor/core";

export {
  parseEntry,
  reapSources,
  type RunScopeEntry,
  type RunScopeOutcomeSummary,
  type RunScopeRootGroup,
} from "@claudexor/core";

export type ScopeReap = (opts: ScopeReapOptions) => Promise<ScopeReapOutcome>;

/** Every writer passes observations on before the next attempt, even if this
 * one was stopped or failed. A look does not advance the first settlement time. */
export async function reapRow(
  entry: RunScopeEntry,
  reap: ScopeReap,
  options: Partial<ScopeReapOptions>,
): Promise<ScopeReapOutcome> {
  const sources = reapSources(entry);
  try {
    return await reap({ marker: entry.marker, ...options, ...sources });
  } finally {
    remember(entry, sources.evidence);
  }
}

/** A publication before a first signal may be the last one before a crash. */
function remember(entry: RunScopeEntry, evidence: ScopeEvidence): void {
  const { replaced, uncertain, markers, withdrawn } = evidence;
  if (replaced.size || withdrawn.size) {
    // A leader's duplicate would otherwise outlive the kernel evidence that
    // disproved it. The leader may have moved. Other births still stand.
    const aliases = new Set<string>();
    const ambiguous = new Map<number, string>();
    for (const root of entry.root_groups) {
      if (!replaced.has(root.pgid)) continue;
      if (root.leader_birth !== null) aliases.add(`${root.leader_pid}:${root.leader_birth}`);
      else if (root.leader_identity) ambiguous.set(root.leader_pid, replaced.get(root.pgid)!);
    }
    entry.captured = entry.captured.filter((row) => {
      const lost = withdrawn.get(row.pid);
      if (lost?.has(row.birth) || lost?.has("")) return false;
      if (aliases.has(`${row.pid}:${row.birth}`)) return false;
      // The kernel can disprove the root even when ps fails. Without either
      // second no pid-only alias can safely stand in for it after a restart.
      const conflict = ambiguous.get(row.pid);
      return row.pgid !== NO_GROUP_BASIS || (conflict !== "" && conflict !== row.birth);
    });
    entry.root_groups = entry.root_groups.filter((root) => !replaced.has(root.pgid));
    withdrawGroups(entry, new Set(replaced.keys()));
  }
  if (uncertain.size) entry.uncertain_leaders = [...uncertain];
  else delete entry.uncertain_leaders;
  if (markers.size) entry.marker_pids = [...markers];
  else delete entry.marker_pids;
}

/** A group proven gone no longer vouches for others. Keep each individual
 * birth, in the order an older host uses to find the current leader. */
export function withdrawGroups(entry: RunScopeEntry, groups: ReadonlySet<number>): void {
  for (const row of entry.captured) if (groups.has(row.pgid)) row.pgid = NO_GROUP_BASIS;
  orderCaptured(entry.captured);
}

/** Rows a reap added that no write has carried to disk yet. */
const unwritten = new WeakSet<CapturedProcess>();

/**
 * `reap` for the rows an earlier daemon life left. It keeps each process it proves on its scope's
 * row, by pid and birth alone, and signals it only once that is on disk. On its first signal the
 * process may drop the marker and leave the group it was found by, and nothing else would tell a
 * later attempt that it is the run's, the next daemon's after a crash included. Whatever group it
 * is in then proves nothing about anybody else. A write that failed leaves it to the next attempt,
 * which writes again. Nothing would last on a row that has left the index meanwhile, so what is
 * found for that one is not signalled: `entries` are the rows of the index at the moment asked.
 * This daemon's own runs are reaped without it, at their end and later: there a write that fails
 * must not keep a process running.
 */
export function keepingProven(
  reap: ScopeReap,
  entries: () => readonly RunScopeEntry[],
  publish: (what: string) => Promise<boolean>,
): ScopeReap {
  return (opts) =>
    reap({
      ...opts,
      onProven: (pid, birth) => {
        opts.proven?.add(pid);
        const entry = entries().find((item) => item.marker === opts.marker);
        if (!entry) return Promise.resolve(false); // no row to keep it on
        // A newly confirmed marker may belong to a replacement of the
        // very same second. Withdraw the old record before checking for it.
        const evidence = opts.evidence;
        if (evidence && (evidence.replaced.has(pid) || evidence.withdrawn.has(pid))) {
          remember(entry, evidence);
          // Only fresh proof can reach here for a withdrawn birth. The
          // replacement's new record must survive the final publication.
          evidence.withdrawn.get(pid)?.delete(birth);
          evidence.withdrawn.get(pid)?.delete("");
        }
        let row = entry.captured.find((item) => item.pid === pid && item.birth === birth);
        if (!row) {
          // A measured root is already recorded, even without lstart or
          // after a clock shift. Never mint a weaker alias for it.
          if (
            entry.root_groups.some(
              (root) =>
                root.leader_pid === pid && (root.leader_identity || root.leader_birth === birth),
            )
          )
            return undefined;
          const added = { pid, pgid: NO_GROUP_BASIS, birth };
          row = added;
          unwritten.add(added);
          // Do not feed a proposal back into the active scan as independent proof.
          entry.captured = [added, ...entry.captured];
          const claim = evidence?.pending.get(pid);
          if (claim && evidence) {
            claim.discard = () => {
              const at = entry.captured.indexOf(added);
              if (at < 0 || !entries().includes(entry)) return;
              entry.captured.splice(at, 1);
              remember(entry, evidence);
              // The publisher may already have serialized the previous revision.
              void publish(`withdraw process ${pid} of ${entry.run_id}`);
            };
          }
        }
        const kept = row;
        if (!unwritten.has(kept)) return undefined;
        if (opts.evidence) remember(entry, opts.evidence);
        return publish(`process ${pid} of ${entry.run_id}`).then((written) => {
          const lasts = written && entries().includes(entry) && entry.captured.includes(kept);
          if (lasts) unwritten.delete(kept);
          return lasts;
        });
      },
    });
}

export function summarize(outcome: ScopeReapOutcome): RunScopeOutcomeSummary {
  return {
    coverage: outcome.coverage,
    census: outcome.census,
    census_failure: outcome.censusFailure,
    ended: outcome.ended.length,
    survivors: outcome.survivors.map((m) => m.pid),
    unreadable: outcome.unreadable.map((u) => u.pid),
    reused_groups: outcome.reusedGroups,
    restricted: outcome.restricted,
    completeness: outcome.completeness,
    incomplete: outcome.incomplete,
    completeness_reason: outcome.completenessReason,
    duration_ms: outcome.durationMs,
  };
}

/**
 * Keep the one order of `captured` a host of any age relies on: among the rows of
 * one pid, a row without a group basis (`pgid` not above 1: an earlier generation
 * whose group was proven empty) never follows a row with one. A host built before
 * `NO_GROUP_BASIS` takes the LAST row of a pid as that pid's birth when a captured
 * group's leader must vouch for it; with this order that is the live generation's
 * row, so a newly captured leader keeps its group's members. Stable otherwise.
 */
export function orderCaptured(captured: CapturedProcess[]): void {
  const firstBased = new Map<number, number>(); // pid -> index of its first row with a basis
  for (let i = 0; i < captured.length; i += 1) {
    const row = captured[i]!;
    if (row.pgid > 1) {
      if (!firstBased.has(row.pid)) firstBased.set(row.pid, i);
      continue;
    }
    const at = firstBased.get(row.pid);
    if (at === undefined) continue;
    captured.splice(i, 1);
    captured.splice(at, 0, row);
    for (const [pid, index] of firstBased) if (index >= at) firstBased.set(pid, index + 1);
  }
}

/** The earlier of two `lstart` readings (the scope floor keeps the minimum). */
export function earlierBirth(current: string | null, candidate: string): string | null {
  if (current === null) return candidate;
  const a = birthEpochSeconds(current);
  const b = birthEpochSeconds(candidate);
  if (a === null) return candidate;
  if (b === null) return current;
  return b < a ? candidate : current;
}

export function describe(entry: RunScopeEntry, outcome: ScopeReapOutcome): string {
  return (
    `scope ${entry.marker.slice(-8)} of run ${entry.run_id}: ` +
    `${outcome.settled ? "settled" : "UNRESOLVED"} (${outcome.coverage}, census ${outcome.census}` +
    `${outcome.censusFailure ? `: ${outcome.censusFailure}` : ""}; ended ${outcome.ended.length}, ` +
    `survivors ${outcome.survivors.map((m) => m.pid).join(",") || "-"}, ` +
    `unreadable ${outcome.unreadable.map((u) => u.pid).join(",") || "-"}` +
    `${outcome.reusedGroups.length ? `, reused groups ${outcome.reusedGroups.join(",")}` : ""})`
  );
}

/**
 * Retire or keep a settled-or-not row; returns the disclosure, which names a
 * retirement without proof. A row whose settlement was proven is retired and
 * handed (a copy, with its outcome) to every `retired` observer: a deadline
 * warden still needs its recorded groups once it left the index.
 */
export function retireOrKeepRow(
  entries: RunScopeEntry[],
  entry: RunScopeEntry,
  outcome: ScopeReapOutcome,
  now: () => string,
  retired: Iterable<(row: RunScopeEntry) => void>,
): string {
  // A host with no census at all (`unsupported`, Windows) can never settle
  // an entry: keeping it would re-reap it at every start and grow the file
  // without bound, so it is retired once its outcome has been disclosed.
  if (outcome.settled || outcome.census === "unsupported") {
    const at = entries.indexOf(entry);
    if (at >= 0) entries.splice(at, 1);
    if (outcome.settled)
      for (const listener of retired)
        try {
          const settledAt = entry.settled_at ?? now();
          listener({
            ...structuredClone(entry),
            settled_at: settledAt,
            outcome: summarize(outcome),
          });
        } catch {
          /* an observer never changes the index */
        }
    return outcome.settled
      ? describe(entry, outcome)
      : `${describe(entry, outcome)}; retired without proof (no environment census on this platform)`;
  }
  entry.state = "unresolved";
  entry.settled_at ??= now();
  entry.outcome = summarize(outcome);
  return describe(entry, outcome);
}
