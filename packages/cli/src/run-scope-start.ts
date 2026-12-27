/**
 * The daemon start's pass over the run-scope index (`run-scope-index.ts`): settle or
 * disclose every row whose owner is not provably live, before anything is admitted.
 *
 * A life may leave hundreds of rows with nothing running any more. One look at the
 * processes answers for all of them; only a row it finds somebody alive for is reaped,
 * one after another, each with a settlement deadline of its own. Where the look could
 * not finish and saw nobody, the row is left for the next start.
 */
import {
  LINUX_CONCURRENCY,
  mapBounded,
  recordedGroups,
  rootAlias,
  scopeAgeSeconds,
  tableVerdict,
  type KnownProcessIdentity,
  type ProcessTableReader,
  type ScopeCensusReader,
  type ScopeCensusResult,
  type ScopeReapOptions,
  type ScopeReapOutcome,
} from "@claudexor/core";
import { reapRow, type RunScopeEntry, type ScopeReap } from "./run-scope-index-rows.js";

/** The look's budget: the rows share its few reads, which end sooner by their own limits. */
const LOOK_DEADLINE_MS = 30_000;

// Order reads by dispatch. A shared snapshot can start well before a row
// asks for it, and finish after a newer read, including across a takeover.
let readOrder = 0;

/** A peer's positive counts for waiters, never for signalling. Only a newer
 * complete table can dismiss it by absence. The reaper owns all direct proof
 * and can also tell of an individual exit before a peer's list arrives. */
export class RowProof extends Set<number> {
  private readonly peers = new Map<number, number>();
  private readonly gone = new Map<number, number>();

  override add(pid: number): this {
    this.peers.delete(pid);
    return super.add(pid);
  }

  override delete(pid: number): boolean {
    this.gone.set(pid, readOrder);
    this.peers.delete(pid);
    return super.delete(pid);
  }

  peer(pid: number, order: number): void {
    if (order <= (this.gone.get(pid) ?? 0)) return;
    if (this.has(pid) && !this.peers.has(pid)) return;
    this.peers.set(pid, Math.max(order, this.peers.get(pid) ?? 0));
    super.add(pid);
  }

  listed(order: number, opts: ScopeReapOptions, present: { has(pid: number): boolean }): void {
    const check = (pid: number) => {
      if (present.has(pid)) return;
      // A still pending peer may also have seen this recorded pid.
      this.gone.set(pid, Math.max(order, this.gone.get(pid) ?? 0));
      const seen = this.peers.get(pid);
      if (seen !== undefined && seen < order) {
        this.peers.delete(pid);
        super.delete(pid);
      }
    };
    for (const { pid } of opts.captured ?? []) check(pid);
    for (const { leaderPid } of opts.rootGroups ?? []) check(leaderPid);
  }

  fromPeer(pid: number): boolean {
    return this.peers.has(pid);
  }
}

/** Only the eligible writer of this look or its takeover can consume a peer's
 * list. While the owner is being checked, hold the list off the index row. */
export interface RowObserver {
  active?: ScopeReapOptions;
  waiting: Set<(opts: ScopeReapOptions) => void>;
  pending: Set<Promise<unknown>>;
  proven: RowProof;
}

/** Reserve every row's evidence before starting individual reads, but let only
 * a bounded number of those rows use their readers at once. */
export function boundedRows() {
  const waiting: Array<() => void> = [];
  let next = 0;
  let free = LINUX_CONCURRENCY;
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (free) free--;
    else await new Promise<void>((ready) => waiting.push(ready));
    try {
      return await work();
    } finally {
      if (next < waiting.length) waiting[next++]!();
      else free++;
    }
  };
}

/** Give every participating row the facts of both bulk reads as they arrive.
 * A row may never get time for a single-pid read. A marker is only a hint;
 * matching recorded births also count for waiters until disproved. */
export function sharedLook(
  entries: readonly RunScopeEntry[],
  table: ProcessTableReader | null,
  left: () => number,
  expiry?: Promise<void>,
) {
  const active = new Set<ScopeReapOptions>();
  const joined = new Set<RowObserver>();
  const limited = boundedRows();
  const markers = entries.map((entry) => entry.marker);
  const age = entries.reduce<number | undefined>((oldest, entry) => {
    const seconds = scopeAgeSeconds(entry.opened_at);
    return oldest === undefined || seconds === undefined ? undefined : Math.max(oldest, seconds);
  }, 0);
  let sighted: ScopeCensusResult | undefined;
  let births: Map<number, string> | undefined;
  let order: number;
  const included = (pid: number) => pid > 1 && pid !== process.pid;
  const sightings = (marker: string) =>
    sighted?.status === "ok" ? (sighted.members.get(marker) ?? []) : [];
  const noteMarkers = ({ evidence, marker }: ScopeReapOptions) => {
    for (const pid of sightings(marker)) if (included(pid)) evidence?.markers.add(pid);
  };
  const noteTable = (opts: ScopeReapOptions, peer = false) => {
    const listed = births;
    if (!listed || !opts.evidence) return;
    const { captured = [], rootGroups = [], proven } = opts;
    const { evidence } = opts;
    const measure = evidence.measurements(opts);
    const groups = recordedGroups(captured, rootGroups);
    const match = (pid: number, birth: string | null) => {
      if (birth === null || !included(pid) || listed.get(pid) !== birth) return;
      if (evidence.stale(pid, birth)) return;
      if (peer && proven instanceof RowProof) proven.peer(pid, order);
      else proven?.add(pid);
    };
    for (const [pid, group] of groups) {
      const { root } = group;
      const birth = listed.get(pid);
      // The list can finish after a newer single-pid check. A shifted
      // table birth cannot cast doubt on an already measured root.
      if (birth !== undefined && !measure.verified(pid)) {
        // A peer can contradict a group or report an exact recorded
        // individual, but its older list cannot clear a leader doubt.
        const canConfirm = !peer && !evidence.stale(pid, birth);
        const undated = root?.leaderIdentity && root.leaderBirth === null;
        if (canConfirm || undated || tableVerdict(group.births, birth) !== "same")
          measure.table(pid, birth);
      }
      if (!root || evidence.replaced.has(pid)) continue;
      match(root.leaderPid, root.leaderBirth);
    }
    for (const item of captured) {
      const { pid, birth } = item;
      if (evidence.replaced.has(pid) && rootAlias(item, groups.get(pid)?.root)) continue;
      match(pid, birth);
    }
  };
  const notePeer = (opts: ScopeReapOptions) => noteTable(opts, true);
  const join = (writer: RowObserver) => {
    if (!births) joined.add(writer);
    else if (writer.active) notePeer(writer.active);
    else writer.waiting.add(notePeer);
  };
  let census: ReturnType<ScopeCensusReader["census"]> | undefined;
  let snapshot: ReturnType<ProcessTableReader["snapshot"]> | undefined;
  const list = () => {
    if (snapshot) return snapshot;
    order = ++readOrder;
    snapshot = table!.snapshot().then((rows) => {
      if (rows && entries.length > 1 && left() > 0) {
        births = new Map(rows.map(({ pid, birth }) => [pid, birth]));
        for (const opts of active) noteTable(opts);
        for (const writer of joined) join(writer);
      }
      joined.clear();
      return rows;
    });
    // All peers register synchronously before the first owner read returns.
    // A takeover can finish its fresh snapshot first. Keep the older list
    // available until its own start stops or expires, never await a peer reap.
    if (joined.size && expiry) {
      const pending = Promise.race([snapshot, expiry]).catch(() => {});
      for (const writer of joined) {
        writer.pending.add(pending);
        void pending.then(() => writer.pending.delete(pending));
      }
    }
    return snapshot;
  };
  const reader = (writer: RowObserver, repeat: boolean): ProcessTableReader => {
    let shared = !repeat;
    return {
      row: (pid) => table!.row(pid),
      missing: table!.missing?.bind(table),
      async snapshot() {
        const opts = writer.active;
        const pending = shared ? list() : undefined;
        shared = false;
        const started = pending ? order : ++readOrder;
        try {
          const rows = await (pending ?? table!.snapshot());
          if (rows && opts && opts === writer.active && left() > 0) {
            const present = (pending && births) || new Set(rows.map(({ pid }) => pid));
            writer.proven.listed(started, opts, present);
          }
          return rows;
        } finally {
          if (repeat && writer.pending.size && expiry && left() > 0)
            await Promise.race([Promise.all(writer.pending), expiry]);
        }
      },
    };
  };
  let ready!: () => void;
  const available = new Promise<void>((resolve) => (ready = resolve));
  const scan = (reader: ScopeCensusReader, expired: () => boolean) =>
    (census ??= reader.census(markers, age, expired).then((result) => {
      ready();
      if (left() > 0) {
        sighted = result;
        for (const opts of active) noteMarkers(opts);
        // Start the shared table before marker confirmation can spend the budget.
        // A slow table must not hold up confirmation. Each row still awaits it.
        if (table && entries.length > 1 && left() > 0) void list().catch(() => {});
      }
      return result;
    }));
  const run =
    (reap: ScopeReap, writer?: RowObserver, repeat = false): ScopeReap =>
    async (opts) => {
      try {
        if (writer) {
          writer.active = opts;
          for (const note of writer.waiting) note(opts);
          writer.waiting.clear();
        }
        if (!repeat) {
          active.add(opts);
          noteMarkers(opts);
          noteTable(opts);
        }
        return await limited(() => {
          const deadlineMs = left();
          if (!deadlineMs && !repeat) {
            // No kernel comparison will reach this row. A later disappearance
            // cannot vouch for the group of an unidentified leader.
            for (const root of opts.rootGroups ?? [])
              if (root.leaderIdentity && births?.has(root.pgid))
                opts.evidence?.uncertain.add(root.pgid);
          }
          if (!deadlineMs && !opts.lookOnly) throw new Error("folder check expired");
          return reap({ ...opts, deadlineMs });
        });
      } finally {
        active.delete(opts);
        if (writer) delete writer.active;
      }
    };
  const sawMarker = (marker: string) => sightings(marker).some(included);
  return { scan, list, reader, run, join, available, sawMarker };
}

export interface StartSettlementDeps {
  /** Null when that cannot be read: no proof of life either. */
  ownerLive: (owner: KnownProcessIdentity | null) => Promise<boolean | null>;
  reap: (opts: ScopeReapOptions) => Promise<ScopeReapOutcome>;
  table: ProcessTableReader | null;
  /** Retire or keep the row by its outcome; returns the disclosure. */
  record: (entry: RunScopeEntry, outcome: ScopeReapOutcome) => string;
}

/** Returns what was done with each row, in their order. */
export async function settleRowsAtStart(
  entries: readonly RunScopeEntry[],
  { ownerLive, reap, table, record }: StartSettlementDeps,
): Promise<string[]> {
  const attempt = async (
    entry: RunScopeEntry,
    options: Partial<ScopeReapOptions>,
  ): Promise<ScopeReapOutcome | string> => {
    try {
      return await reapRow(entry, options.lookOnly ? first.run(reap) : reap, options);
    } catch (error) {
      return `reap failed (${error instanceof Error ? error.message : String(error)}); kept`;
    }
  };
  // Share the two bulk reads even when an old index holds more rows
  // than can safely ask about individual leaders and markers at once.
  const owners = await mapBounded(entries, LINUX_CONCURRENCY, async (entry) => ({
    entry,
    live: await ownerLive(entry.owner),
  }));
  const pending = owners.filter(({ live }) => !live).map(({ entry }) => entry);
  const until = Date.now() + LOOK_DEADLINE_MS;
  const first = sharedLook(pending, table, () => Math.max(0, until - Date.now()));
  const look: Partial<ScopeReapOptions> = {
    lookOnly: true,
    lookCensus: first.scan,
    ...(table && { table: { row: (pid) => table.row(pid), snapshot: first.list } }),
  };
  const looks = await Promise.all(
    owners.map(async ({ entry, live }) => {
      const proven = new Set<number>();
      const seen = live
        ? `owner ${entry.owner?.pid} is live; untouched`
        : await attempt(entry, { ...look, proven });
      return { entry, seen, proven };
    }),
  );
  const actions: string[] = [];
  for (const { entry, seen, proven } of looks) {
    const alive =
      typeof seen !== "string" &&
      (seen.unreadable.length > 0 ||
        (seen.incomplete && (proven.size > 0 || first.sawMarker(entry.marker))));
    let outcome = alive ? await attempt(entry, table ? { table } : {}) : seen;
    if (alive && typeof outcome !== "string" && seen.reusedGroups.length)
      outcome = {
        ...outcome,
        reusedGroups: [...new Set([...seen.reusedGroups, ...outcome.reusedGroups])],
      };
    actions.push(
      typeof outcome === "string"
        ? `scope ${entry.marker.slice(-8)} of run ${entry.run_id}: ${outcome}`
        : record(entry, outcome),
    );
  }
  return actions;
}
