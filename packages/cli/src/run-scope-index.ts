/**
 * The daemon's durable run-scope index (`daemon/run-scopes.json`): the
 * discovery record a crashed daemon's next life needs to end what its runs
 * left running, and the live-capture store the directive's second membership
 * source writes to.
 *
 * Open before launch; publish durable ownership and capture descendants
 * on the daemon pids tick. Retain unresolved rows across shutdown. See
 * docs/ARCHITECTURE.md, Run process scope, for retirement and host limits.
 */
import { join } from "node:path";
import {
  compareProcessBirth,
  compareProcessIdentity,
  openWindowsJobs,
  recoverWindowsJobs,
  WINDOWS_JOB_UNCONFIRMED,
  settleWindowsJobs,
  pendingWindowsJobs,
  createProcessTableReader,
  createScopeCensusReader,
  defaultAsyncProcessIdentityReader,
  descendantProcessRows,
  liveChildProcesses,
  mintRunScopeMarker,
  NO_GROUP_BASIS,
  onChildGroupRetired,
  onChildProcessRegistered,
  reapScopeMembers,
  scopeReapDeadlineMs,
  type AsyncProcessIdentityReader,
  type KnownProcessIdentity,
  type LiveChildProcess,
  type ProcessTableReader,
  type ScopeReapOutcome,
} from "@claudexor/core";
import type { RunScopeCustodian } from "@claudexor/orchestrator";
import {
  earlierBirth,
  keepingProven,
  orderCaptured,
  reapRow,
  retireOrKeepRow,
  withdrawGroups,
  type RunScopeEntry,
  type RunScopeRootGroup,
  type ScopeReap,
} from "./run-scope-index-rows.js";
import {
  loadRunScopeIndex,
  runScopeIndexBody,
  RunScopeIndexPublisher,
} from "./run-scope-index-file.js";
import { RunScopeOwner } from "./run-scope-owner.js";
import { settleRowsAtStart } from "./run-scope-start.js";
import { nameFolder, recheckRows, type PlaceUnrecorded } from "./run-scope-recheck.js";
import { LateScopeSettlement, type LaterSettlementListener } from "./run-scope-late-settlement.js";
import { daemonDir, logPath } from "@claudexor/daemon";
import { logLine } from "./log-line.js";
import { ScopeSeeds } from "./run-scope-seeds.js";
import { checkWindowsTickets } from "./windows-job-reuse.js";

export const RUN_SCOPE_INDEX_FILE = "run-scopes.json";

export interface DaemonRunScopeIndexOptions {
  path: string;
  /** The daemon's own measured identity (memoised once known; null is asked again). */
  owner?: () => Promise<KnownProcessIdentity | null>;
  identity?: AsyncProcessIdentityReader;
  table?: ProcessTableReader;
  reap?: ScopeReap;
  /** Live harness roots with their markers (default: the process registry,
   * whose registrations also seed each root's group at spawn). */
  roots?: () => ReadonlyArray<LiveChildProcess>;
  /** The one settlement deadline (ms) a `settle` is bounded by: the wait for
   * in-flight seeds and the reap share it. Default: the reap's own. */
  deadlineMs?: number;
  log?: (message: string) => void;
  now?: () => string;
  /** Later bounded attempts for finished runs this daemon owns (#613); the daemon index sets it. */
  laterAttempts?: boolean;
  /** Production Windows daemon only. No Job is inferred from an inherited marker. */
  windowsJobs?: string;
}

export class DaemonRunScopeIndex implements RunScopeCustodian {
  private entries: RunScopeEntry[] | null = null;
  /** Rows this engine cannot parse, kept verbatim in the file (unknown obligations). */
  private unrecognized: Array<{ index: number; value: unknown }> = [];
  private readonly publisher: RunScopeIndexPublisher;
  private readonly late: LateScopeSettlement;
  private readonly owner: RunScopeOwner;
  private capturing: Promise<void> | null = null;
  private readonly identity: AsyncProcessIdentityReader;
  private readonly table: ProcessTableReader | null;
  private readonly reap: ScopeReap;
  private readonly roots: () => ReadonlyArray<LiveChildProcess>;
  private readonly deadlineMs: number;
  private readonly seeds = new ScopeSeeds();
  /** Registrations whose own group was proven empty (in memory): a late seed adds nothing. */
  private readonly emptied = new WeakSet<LiveChildProcess>();
  /** Per capture pass in flight: the groups proven empty since its snapshot began. */
  private readonly capturePasses = new Set<Set<number>>();
  private unsubscribe: (() => void) | null = null;
  readonly checksFolders: boolean;
  private readonly activeJobs = new Set<string>();
  private jobBoot?: string;
  /** Observers of rows retired once settled (run-deadline/1 keeps them in the run's record). */
  private readonly retiredListeners = new Set<(entry: RunScopeEntry) => void>();
  /** Set when the index file had to be preserved aside; surfaced as a startup action. */
  private unreadableNotice: string | null = null;
  private readonly log: (message: string) => void;
  private readonly now: () => string;

  constructor(private readonly options: DaemonRunScopeIndexOptions) {
    this.checksFolders = !!options.windowsJobs || createScopeCensusReader() !== null;
    this.identity = options.identity ?? defaultAsyncProcessIdentityReader;
    this.table =
      options.table ?? (process.platform === "win32" ? null : createProcessTableReader());
    this.reap = options.reap ?? reapScopeMembers;
    this.roots = options.roots ?? liveChildProcesses;
    this.deadlineMs = options.deadlineMs ?? scopeReapDeadlineMs();
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => new Date().toISOString());
    this.publisher = new RunScopeIndexPublisher(
      options.path,
      () => runScopeIndexBody({ entries: this.load(), unrecognized: this.unrecognized }),
      this.log,
    );
    this.owner = new RunScopeOwner(this.identity, () => this.load(), options.owner);
    this.late = new LateScopeSettlement({
      entries: () => this.load(),
      owner: () => this.owner.self(),
      reap: (opts) => this.reap(opts),
      table: this.table,
      deadlineMs: this.deadlineMs,
      publish: this.persistQuietly,
      record: async (entry, outcome) => {
        const before = entry.outcome;
        const message = this.retireOrKeep(entry, outcome);
        // Timing/attempt counters remain publication facts, not repeated diagnostics.
        const diagnostic = (value: typeof before) => value && { ...value, duration_ms: 0 };
        if (
          outcome.settled ||
          JSON.stringify(diagnostic(before)) !== JSON.stringify(diagnostic(entry.outcome))
        )
          this.log(`${message}; later attempt ${entry.late_attempts}`);
        await this.persistQuietly(`later settlement of ${entry.run_id}`);
      },
      log: this.log,
      now: Date.now,
      iso: this.now,
    });
    // Production: every harness root the engine spawns seeds its own group the
    // moment it is registered; tests inject `roots` and call `seedRoot` directly.
    if (!options.roots) {
      const registered = onChildProcessRegistered((child) => {
        if (child.scopeMarker) void this.seedRoot(child);
      });
      const retired = onChildGroupRetired((child) => {
        if (child.scopeMarker) void this.retireRootGroup(child);
      });
      this.unsubscribe = () => {
        registered();
        retired();
      };
    }
  }

  /** Observe later settlement attempts of finished runs (#613); returns the unsubscribe. */
  onLaterSettlement(listener: LaterSettlementListener): () => void {
    return this.late.subscribe(listener);
  }

  /**
   * Observe every row retired because its settlement was proven (a copy, with
   * its outcome): a deadline warden still needs the recorded groups after the
   * row leaves the index. Returns the unsubscribe.
   */
  onRetired(listener: (entry: RunScopeEntry) => void): () => void {
    this.retiredListeners.add(listener);
    return () => this.retiredListeners.delete(listener);
  }

  /** Stop observing registrations (tests; the daemon's index lives as long as the daemon). */
  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /**
   * A root that closed by itself left its own group proven empty (the registry's
   * ESRCH probe): that group stops being a membership basis for this engine and
   * for a host of any age reading the file, so the basis is REMOVED, not flagged.
   * Only THIS registration's row (pid, group, spawn-time leader identity) goes; a
   * later one under the same numbers, or a row with no measured identity, stays.
   * Captured rows naming the group keep pid and birth and lose the group
   * (`NO_GROUP_BASIS`); an older snapshot's pass may add such rows, never the
   * group. The index holds the bases in force, not a history. Changed in memory
   * at once (before anything is awaited); resolves once persisted.
   */
  async retireRootGroup(child: LiveChildProcess): Promise<void> {
    this.emptied.add(child);
    const entry = this.load().find((item) => item.marker === child.scopeMarker);
    const pgid = child.processGroup.pgid;
    const at =
      entry?.root_groups.findIndex(
        (g) =>
          g.leader_pid === child.pid &&
          g.pgid === pgid &&
          g.leader_identity !== undefined &&
          compareProcessIdentity(g.leader_identity, child.processGroup.leader) === "same",
      ) ?? -1;
    if (!entry || at < 0) return;
    entry.root_groups.splice(at, 1);
    withdrawGroups(entry, new Set([pgid]));
    for (const pass of this.capturePasses) pass.add(pgid);
    await this.persistQuietly(`emptied group of ${child.pid}`);
  }

  /**
   * Record a freshly spawned harness root's own process group (pgid, leader
   * pid, leader birth) and the scope floor BEFORE any capture tick, so a root
   * that exits within milliseconds still leaves its group on record and a
   * same-group leftover (a platform binary started with `&` by that shell) is
   * ended at the barrier. The root's measured identity is checked against the
   * registry's spawn-time handle first; a pid that no longer is that process
   * seeds nothing. Resolves once the seed is persisted (or found impossible).
   */
  seedRoot(child: LiveChildProcess): Promise<void> {
    const job = (async () => {
      try {
        if (!child.scopeMarker || this.emptied.has(child)) return;
        const entry = this.load().find((item) => item.marker === child.scopeMarker);
        if (!entry || entry.state !== "open") return;
        // SYNCHRONOUS seed from the registry handle (fix round 2 item 10): the
        // group id and the leader's measured identity are known the moment
        // the root is registered, so a root that exits within milliseconds
        // still leaves its group on record; the floor is `opened_at` until a
        // birth is known.
        // This registration's row: the same pid AND leader identity (a row from an
        // older engine has none). A later root under a reused pid gets its own row.
        const group: RunScopeRootGroup = entry.root_groups.find(
          (g) =>
            g.leader_pid === child.pid &&
            (g.leader_identity === undefined ||
              compareProcessIdentity(g.leader_identity, child.processGroup.leader) === "same"),
        ) ?? {
          pgid: child.processGroup.pgid,
          leader_pid: child.pid,
          leader_birth: null,
          leader_identity: child.processGroup.leader,
        };
        if (!entry.root_groups.includes(group)) {
          entry.root_groups.push(group);
          await this.persistQuietly(`root group of ${child.pid}`);
        }
        if (!this.table) return;
        // Refinement: the leader's lstart, read only while it is still the
        // spawn-time leader BEFORE and AFTER the table read (item 8), and only
        // while this run's settlement still waits for it: past that point no
        // read starts and nothing more is recorded (the group above stands).
        // After every wait it must still be THIS registration's row: one whose
        // group was proven empty is gone, and a late read never brings it back.
        const marker = child.scopeMarker;
        const waited = (): boolean =>
          this.seeds.waiting(marker) &&
          !this.emptied.has(child) &&
          entry.root_groups.includes(group);
        if (!waited() || !(await this.rootStillSame(child)) || !waited()) return;
        const row = await this.table.row(child.pid);
        if (row === null || row === "unreadable") return; // exited already, or unreadable
        if (!waited() || !(await this.rootStillSame(child)) || !waited()) return;
        group.leader_birth ??= row.birth;
        if (group.leader_birth !== row.birth) return; // same kernel birth under a shifted clock
        if (!entry.captured.some((c) => c.pid === row.pid && c.birth === row.birth))
          entry.captured.push({ pid: row.pid, pgid: row.pgid, birth: row.birth });
        entry.scope_start = earlierBirth(entry.scope_start, row.birth);
        await this.persistQuietly(`root birth of ${child.pid}`);
      } catch (error) {
        this.log(
          `run-scope index: seeding root ${child.pid} failed (${
            error instanceof Error ? error.message : String(error)
          })`,
        );
      }
    })();
    this.seeds.track(child.scopeMarker, job);
    return job;
  }

  private readonly persistQuietly = async (what: string): Promise<boolean> => {
    try {
      await this.persist();
      return true;
    } catch (error) {
      this.log(
        `run-scope index: ${what} could not be persisted (${
          error instanceof Error ? error.message : String(error)
        })`,
      );
      return false;
    }
  };

  /** The registry handle's measured leader identity still owns the pid. */
  private async rootStillSame(child: LiveChildProcess): Promise<boolean> {
    const observed = await this.identity.read(child.pid);
    return compareProcessIdentity(child.processGroup.leader, observed) === "same";
  }

  /** The entries as last loaded/written (a fresh read on first use). */
  list(): RunScopeEntry[] {
    return [...this.load()];
  }

  async open(
    runId: string,
    options: { requireDurable?: boolean } = {},
  ): Promise<{ marker: string }> {
    const marker = mintRunScopeMarker();
    const owner = await this.owner.self();
    if (this.options.windowsJobs) {
      await openWindowsJobs(marker, this.options.windowsJobs, this.activeJobs, this.jobBoot);
      this.activeJobs.add(marker);
    }
    const entry = this.owner.own({
      marker,
      run_id: runId,
      owner,
      state: "open",
      opened_at: this.now(),
      scope_start: null,
      root_groups: [],
      captured: [],
    });
    this.load().push(entry);
    // Durable BEFORE the first launch. A persistence failure degrades to
    // in-process custody for this run (the barrier still reaps) and is
    // disclosed in the daemon log; it never fails the run.
    try {
      await this.persist();
    } catch (error) {
      // A preparation scope promises its record before its first spawn: without
      // it, nothing is spawned (the entry is withdrawn and the refusal thrown).
      if (options.requireDurable) {
        if (this.activeJobs.delete(marker)) await settleWindowsJobs(marker, 0);
        this.entries = this.load().filter((item) => item.marker !== marker);
        throw error;
      }
      this.log(
        `run-scope index: could not record scope for ${runId} before launch (${
          error instanceof Error ? error.message : String(error)
        }); crash recovery will not know this run's leftovers`,
      );
    }
    return { marker };
  }

  async settle(runId: string, marker: string): Promise<ScopeReapOutcome> {
    // One deadline for this run's Jobs, seed refinements, then census and
    // signals. Never wait for another run's seeds.
    const started = Date.now();
    let pruned = false;
    const jobsEmpty =
      !this.activeJobs.delete(marker) ||
      (await settleWindowsJobs(marker, this.deadlineMs, () => {
        pruned = true;
      }));
    await this.seeds.wait(marker, Math.max(0, this.deadlineMs - (Date.now() - started)));
    const entry = this.load().find((item) => item.marker === marker);
    const options = {
      deadlineMs: Math.max(0, this.deadlineMs - (Date.now() - started)),
      ...(this.table ? { table: this.table } : {}),
    };
    const outcome = await (entry
      ? reapRow(entry, this.reap, options)
      : this.reap({ marker, ...options }));
    if (pruned)
      outcome.completenessReason =
        "Windows Job descendants were stopped after command exit; work may be partial; no environment census";
    if (!jobsEmpty) {
      outcome.incomplete = true;
      outcome.settled = false;
      outcome.completeness = "not_provable";
      outcome.completenessReason = WINDOWS_JOB_UNCONFIRMED;
    }
    if (entry) {
      if (!jobsEmpty) {
        entry.state = "unresolved";
        this.log(`Windows Job termination not confirmed for ${runId}`);
      } else this.log(this.retireOrKeep(entry, outcome));
      try {
        await this.persist();
      } catch (error) {
        this.log(
          `run-scope index: could not record settlement of ${runId} (${
            error instanceof Error ? error.message : String(error)
          })`,
        );
      }
    }
    return outcome;
  }

  /**
   * One capture pass (the daemon's pids tick calls it): record every live
   * harness root's descendants into its run's entry. Coalesced: a tick that
   * arrives while one runs is skipped, never queued.
   */
  captureTick(): Promise<void> {
    // A later settlement attempt rides the same tick but is never waited for here.
    if (this.options.laterAttempts) void this.late.tick();
    this.publisher.repeat();
    if (this.capturing) return this.capturing;
    // A group proven empty after this pass's snapshot began is no basis for what
    // that snapshot still shows in it: such rows are recorded by pid and birth only.
    const emptiedSince = new Set<number>();
    this.capturePasses.add(emptiedSince);
    this.capturing = this.captureOnce(emptiedSince).finally(() => {
      this.capturePasses.delete(emptiedSince);
      this.capturing = null;
    });
    return this.capturing;
  }

  private async captureOnce(emptiedSince: ReadonlySet<number>): Promise<void> {
    if (!this.table) return;
    const roots = this.roots().filter((root) => root.scopeMarker);
    if (roots.length === 0) return;
    const entries = this.load();
    const rows = await this.table.snapshot();
    if (rows === null) return; // unreadable table: nothing recorded, nothing erased
    let changed = false;
    for (const root of roots) {
      const entry = entries.find(
        (item) => item.marker === root.scopeMarker && item.state === "open",
      );
      if (!entry) continue;
      // A root whose measured identity no longer matches its spawn-time handle
      // (pid freed and reused) must not have a stranger's tree captured: the
      // identity is checked before AND after the snapshot (items 7/8).
      if (!(await this.rootStillSame(root))) continue;
      const walked = descendantProcessRows(root.pid, rows);
      if (!(await this.rootStillSame(root))) continue;
      const known = new Set(entry.captured.map((c) => `${c.pid}:${c.birth}`));
      for (const row of walked) {
        if (row.pid === root.pid) {
          const floor = earlierBirth(entry.scope_start, row.birth);
          if (floor !== entry.scope_start) {
            entry.scope_start = floor;
            changed = true;
          }
          const group = entry.root_groups.find(
            (g) =>
              g.leader_pid === root.pid &&
              (g.leader_identity === undefined ||
                compareProcessIdentity(g.leader_identity, root.processGroup.leader) === "same"),
          );
          if (group && group.leader_birth === null) {
            group.leader_birth = row.birth;
            changed = true;
          }
          if (group && group.leader_birth !== row.birth) continue;
        }
        const key = `${row.pid}:${row.birth}`;
        if (known.has(key)) continue;
        known.add(key);
        entry.captured.push({
          pid: row.pid,
          pgid: emptiedSince.has(row.pgid) ? NO_GROUP_BASIS : row.pgid,
          birth: row.birth,
        });
        changed = true;
      }
    }
    if (!changed) return;
    for (const entry of entries) orderCaptured(entry.captured); // a stale row never follows a live one
    await this.persistQuietly("capture");
  }

  /** Under root authority, settle or disclose indexed scopes without a
   * provably live owner. Outstanding Windows tickets outlive the daemon
   * and even the index; they still hold their workspaces. */
  async settleDeadOwners(): Promise<string[]> {
    const actions: string[] = [];
    const entries = this.load();
    if (this.unreadableNotice) actions.push(this.unreadableNotice);
    if (entries.length === 0) return actions;
    const pending = this.options.windowsJobs
      ? await pendingWindowsJobs(this.options.windowsJobs)
      : new Set<string>();
    if (pending.size)
      actions.push(
        `Windows Job cleanup pending for ${pending.size} scope(s); their workspaces are held`,
      );
    actions.push(
      ...(await settleRowsAtStart(
        entries.filter((entry) => !pending.has(entry.marker)),
        {
          ownerLive: this.owner.liveness(),
          reap: keepingProven(this.reap, () => this.load(), this.persistQuietly),
          table: this.table,
          record: (entry, outcome) => this.retireOrKeep(entry, outcome),
        },
      )),
    );
    try {
      await this.persist();
    } catch (error) {
      actions.push(
        `run-scope index could not be rewritten (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    return actions;
  }

  /** Record a folder that the run works in and a later start may be given. */
  recordFolder(marker: string, folder: string): Promise<void> | undefined {
    const entry = this.checksFolders && this.load().find((item) => item.marker === marker);
    return entry ? nameFolder(entry, folder, this.persistQuietly) : undefined;
  }

  async recoverJobTickets(): Promise<void> {
    if (this.options.windowsJobs)
      this.jobBoot = await recoverWindowsJobs(this.options.windowsJobs, this.log);
  }

  /** Undefined off the Windows Job path; false still requires custody recovery. */
  async hasPendingWindowsJobs(): Promise<boolean | undefined> {
    if (!this.options.windowsJobs) return undefined;
    try {
      const pending = await pendingWindowsJobs(this.options.windowsJobs);
      return [...pending].some((marker) => !this.activeJobs.has(marker));
    } catch {
      return true;
    }
  }

  /** Another agent is about to get `folder`: end what a dead daemon's runs left in it. */
  recheckFolder(folder: string, signal: AbortSignal, place?: PlaceUnrecorded) {
    if (this.options.windowsJobs)
      return checkWindowsTickets(
        this.options.windowsJobs,
        folder,
        signal,
        this.load(),
        this.activeJobs,
      );
    return recheckRows(this.owner.earlier(), folder, {
      signal,
      deadlineMs: this.deadlineMs,
      place,
      ownerLive: this.owner.liveness(compareProcessBirth),
      entries: () => this.load(),
      reap: this.options.reap,
      table: this.table,
      record: (entry, outcome) => {
        this.log(this.retireOrKeep(entry, outcome));
        void this.persistQuietly(`recheck of ${entry.run_id}`);
      },
      publish: this.persistQuietly,
      log: this.log,
    });
  }

  /** Retire or keep the entry (`retireOrKeepRow`); returns the disclosure. */
  private retireOrKeep(entry: RunScopeEntry, outcome: ScopeReapOutcome): string {
    return retireOrKeepRow(this.load(), entry, outcome, this.now, this.retiredListeners);
  }

  private load(): RunScopeEntry[] {
    if (this.entries) return this.entries;
    const loaded = loadRunScopeIndex(this.options.path, this.log);
    this.entries = loaded.entries;
    this.unrecognized = loaded.unrecognized;
    this.unreadableNotice = loaded.notice;
    return this.entries;
  }

  /** Compact coalesced publication; resolves once a write carrying THIS change landed. */
  private persist(): Promise<void> {
    this.load();
    return this.publisher.publish(this.publisher.changed());
  }
}

let shared: DaemonRunScopeIndex | null = null;

/** The one index of this daemon (lazily bound to the daemon data root). */
export function daemonRunScopeIndex(): DaemonRunScopeIndex {
  shared ??= new DaemonRunScopeIndex({
    path: join(daemonDir(), RUN_SCOPE_INDEX_FILE),
    ...(process.platform === "win32" ? { windowsJobs: join(daemonDir(), "windows-jobs") } : {}),
    log: (message) => logLine(logPath(), message),
    laterAttempts: true,
  });
  return shared;
}
