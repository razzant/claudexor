import {
  compareProcessBirth,
  type AsyncProcessIdentityReader,
  type KnownProcessIdentity,
  type ProcessIdentity,
} from "./process-identity.js";
import { LINUX_CONCURRENCY, mapBounded, type ScopeCensusReader } from "./process-scope-readers.js";
import {
  capturedCandidates,
  recordedGroups,
  rootAlias,
  tableVerdict,
  type CapturedProcess,
  type GroupLeaderVerdict,
  type ProcessTableReader,
  type ProcessTableRow,
  type RecordedGroup,
  type ScopeRootGroup,
} from "./process-table.js";

/** The settlement deadline won a race against a read. */
export const DEADLINE: unique symbol = Symbol("deadline");

export interface ScopeReapOptions {
  marker: string;
  /** In and out: the same scope's observations, shared only by successive reads. */
  evidence?: ScopeEvidence;
  /** Who is currently known to be ours, for folder waiters whose deadline comes first.
   * Never a membership source. */
  proven?: Set<number>;
  census?: ScopeCensusReader | null;
  identity?: AsyncProcessIdentityReader;
  /**
   * The scope's recorded descendants (DIRECTIVE 1 sources b and c). Present —
   * even empty — means the daemon captured for this scope: coverage is
   * `marker+capture`. Absent: marker census only.
   */
  captured?: readonly CapturedProcess[];
  /** Birth floor of the scope (the harness root's `lstart` at first capture). */
  scopeStart?: string | null;
  /** Wall-clock floor (ISO) known from the moment the scope was opened; used
   * when no `lstart` floor exists yet (a root that exited within milliseconds). */
  scopeStartAt?: string | null;
  /** First settlement bounds expansion of recorded groups on later reaps. */
  settledAt?: string | null;
  /**
   * The harness roots' own process groups, recorded SYNCHRONOUSLY at spawn
   * from the registry handle: pgid plus the leader's measured identity, and
   * the leader's `lstart` once a table read confirmed it (null until then).
   */
  rootGroups?: ReadonlyArray<ScopeRootGroup>;
  table?: ProcessTableReader;
  /** Per-pid signal delivery (default `process.kill`). */
  signal?: (pid: number, signal: NodeJS.Signals) => void;
  /** Cooperative grace before KILL (default 1000ms). */
  graceMs?: number;
  /** Overall bound (default graceMs + 4000). */
  deadlineMs?: number;
  /** Probe cadence (default 250ms). */
  probeIntervalMs?: number;
  /** The real-time deadline timer (injectable; default an unref'd setTimeout). */
  deadlineTimer?: (ms: number) => Promise<void>;
  /** Never signalled whatever the census says (default pid 1 and this process). */
  excludePids?: readonly number[];
  /** Puts a process proven the scope's on record, by its pid and `lstart` birth, for later reaps
   * to be given as `captured`: on its first signal it may drop the marker and leave the group
   * it was found by. Undefined for one on record already, which is signalled at once. Any other
   * is signalled only after the promise told true, for a record that survives this process. */
  onProven?: (pid: number, birth: string) => Promise<boolean> | undefined;
  /**
   * One look instead of a reap: a single scan, and no member it finds is measured,
   * signalled or waited for. It checks live group leaders and can dismiss old
   * marker hints. Possible members are listed as `unreadable` for a fresh reap.
   */
  lookOnly?: boolean;
  /** Startup shares one census across the bounded batches of entries. */
  lookCensus?: (
    reader: ScopeCensusReader,
    expired: () => boolean,
  ) => ReturnType<ScopeCensusReader["census"]>;
  platform?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface Holder {
  identity: KnownProcessIdentity;
  birth: string;
  ended?: boolean;
}

export interface GroupProof {
  group: number;
  /** The kernel confirmed the recorded leader after the snapshot listing this member. */
  matched: boolean;
}

interface GroupClaim extends GroupProof {
  revoke(hold: boolean): void;
  discard?(): void;
  held?: boolean;
}

/**
 * One scope's observations across reads. Neither a doubtful group nor a marker
 * sighting authorizes a signal. The index removes a replaced group from the
 * sources themselves, even for hosts that know nothing about these observations.
 */
export class ScopeEvidence {
  /** Withdrawn group id and replacement lstart, empty on a kernel-only reading. */
  readonly replaced = new Map<number, string>();
  readonly uncertain = new Set<number>();
  readonly markers = new Set<number>();
  /** Two live readings disagreed. A matching lstart cannot vouch for that
   * individual again, even from an older copy or under a different group. */
  readonly withdrawn = new Map<number, Set<string>>();
  private readonly observed = new Map<number, Holder>();
  private readonly paired = new Map<number, Holder>();
  /** Captures already on record when two tokens disagreed without a table birth. */
  private readonly unresolvedCaptures = new Map<number, Set<string>>();
  /** A missing process can still appear in ps (a Linux zombie or a stale
   * snapshot). Suppress that birth, without withdrawing its group's basis. */
  readonly exited = new Map<number, string>();
  /** A peer can disprove a group even between TERM and KILL. */
  readonly pending = new Map<number, GroupClaim>();

  /** An unpaired reading only describes the pid during this scan. A warden
   * can receive new captures before its next pass. Keep paired readings so
   * that a second process born in the same second cannot use the first's row. */
  beginScan(): void {
    for (const [pid, holder] of this.observed) if (holder.birth) this.paired.set(pid, holder);
    this.observed.clear();
    for (const [pid, birth] of this.exited) if (!birth) this.exited.delete(pid);
  }

  exit(pid: number, birth = ""): void {
    this.exited.set(pid, birth || this.observed.get(pid)?.birth || "");
    // Preserve the token for reuse comparisons, never as proof of life.
    // Even an undated exit outlives this scan for that particular token.
    const last = this.observed.get(pid) ?? this.paired.get(pid);
    if (last) last.ended = true;
  }

  /** Return the birth that was contradicted (empty when unidentified).
   * A bracket's table reading belongs to its first holder only. */
  private changed(
    pid: number,
    holder: KnownProcessIdentity,
    birth: string,
    previous?: KnownProcessIdentity,
  ): string | undefined {
    const paired = this.paired.get(pid);
    const old = this.observed.get(pid) ?? (paired?.birth ? paired : undefined);
    const last = previous ?? old?.identity;
    const exited = this.exited.get(pid);
    this.exited.delete(pid);
    const changed = last ? compareProcessBirth(last, holder) === "different" : exited !== undefined;
    const prior =
      old && (!previous || compareProcessBirth(old.identity, previous) === "same") ? old.birth : "";
    this.observed.set(pid, {
      identity: holder,
      birth: changed ? (previous ? "" : birth) : prior || birth,
    });
    if (!changed) return;
    this.paired.delete(pid);
    // With both seconds known, withdraw the old one. The new one may
    // itself have been captured under the same pid.
    const lost = (exited ?? prior) || birth;
    const births = this.withdrawn.get(pid) ?? new Set<string>();
    births.add(lost);
    this.withdrawn.set(pid, births);
    return lost;
  }

  /** A kernel-only observation may precede the first available lstart. */
  private identify(pid: number, birth: string): void {
    if (this.replaced.get(pid) === "") this.replaced.set(pid, birth);
    const withdrawn = this.withdrawn.get(pid);
    if (withdrawn?.delete("") && this.unresolvedCaptures.get(pid)?.has(birth)) withdrawn.add(birth);
    this.unresolvedCaptures.delete(pid);
  }

  stale(pid: number, birth: string): boolean {
    const lost = this.withdrawn.get(pid);
    const exit = this.exited.get(pid);
    return exit === "" || exit === birth || !!(lost?.has(birth) || lost?.has(""));
  }

  current(rows: readonly ProcessTableRow[]): readonly ProcessTableRow[] {
    if (!this.exited.size && !this.withdrawn.size) return rows;
    return rows.filter(({ pid, birth }) => !this.stale(pid, birth));
  }

  private note(pid: number, verdict: GroupLeaderVerdict, birth: string): void {
    if (this.replaced.has(pid)) return;
    if (verdict === "unknown") this.uncertain.add(pid);
    else this.uncertain.delete(pid);
    if (verdict === "different") this.replaced.set(pid, birth);
    if (verdict !== "same") this.revokeGroup(pid);
  }

  private revokeGroup(group: number): void {
    for (const [pid, claim] of this.pending) {
      if (claim.group !== group) continue;
      // A failed later read stops delivery but cannot undo a positive
      // match after the list. Keep that member on record unless disproved.
      if (claim.matched && this.uncertain.has(group)) {
        claim.held = true;
        claim.revoke(true);
        continue;
      }
      this.pending.delete(pid);
      claim.revoke(false);
      claim.discard?.();
    }
  }

  /** Detach the old admission before this number can be proved afresh. */
  forget(pid: number, beforeSignal: boolean): void {
    const claim = this.pending.get(pid);
    this.pending.delete(pid);
    if (beforeSignal) claim?.discard?.();
  }

  propose(pid: number, proof: GroupProof, revoke: GroupClaim["revoke"]): () => boolean {
    const claim: GroupClaim = { ...proof, revoke };
    this.pending.set(pid, claim);
    const { group } = proof;
    return () => {
      if (this.pending.get(pid) !== claim || claim.held) return false;
      if (!this.replaced.has(group) && !this.uncertain.has(group)) return true;
      this.revokeGroup(group);
      return false;
    };
  }

  /** A token paired with an earlier, individual-only capture cannot
   * identify a later leader that the warden now sees under the same pid. */
  private leader(pid: number, group?: RecordedGroup): KnownProcessIdentity | undefined {
    if (group?.root?.leaderIdentity) return group.root.leaderIdentity;
    const previous = this.paired.get(pid);
    if (previous?.birth && group?.births.includes(previous.birth)) return previous.identity;
  }

  private lostLeader(group: RecordedGroup, lost: string | undefined): boolean {
    return lost !== undefined && (!lost || group.births.includes(lost));
  }

  /** A single-pid read can be the only sight of a replacement before it exits.
   * Keep the same group rules through marker confirmation, admission and probes. */
  measurements(opts: ScopeReapOptions) {
    const groups = recordedGroups(opts.captured ?? [], opts.rootGroups ?? []);
    return {
      leader: (pid: number) => this.leader(pid, groups.get(pid)),
      known: (pid: number, birth?: string) => {
        const current = this.observed.get(pid);
        if (current) return current.identity;
        const previous = this.paired.get(pid);
        return birth && previous?.birth === birth ? previous.identity : undefined;
      },
      verified: (pid: number) => {
        const leader = this.leader(pid, groups.get(pid));
        const last = this.observed.get(pid) ?? this.paired.get(pid);
        if (!leader || !last || last.ended || this.exited.has(pid)) return false;
        return compareProcessBirth(leader, last.identity) === "same";
      },
      table: (pid: number, birth: string, previous?: string) => {
        this.identify(pid, birth);
        const group = groups.get(pid);
        if (!group) return;
        if (this.leader(pid, group)) {
          // A shifted clock alone is inconclusive. A following kernel match clears it.
          const shifted = previous ? previous !== birth : !group.births.includes(birth);
          if (shifted || (previous === undefined && group.root?.leaderBirth === null))
            this.note(pid, "unknown", birth);
        } else {
          const changed = previous && tableVerdict([previous], birth) === "different";
          this.note(pid, changed ? "different" : tableVerdict(group.births, birth), birth);
        }
      },
      kernel: (
        pid: number,
        observed: ProcessIdentity | typeof DEADLINE,
        previous?: KnownProcessIdentity,
        birth = "",
      ) => {
        const group = groups.get(pid);
        const leader = this.leader(pid, group);
        // Bounded reads can expire before even starting. The snapshot
        // still owns its own uncertainty about an unverified live leader.
        if (observed === DEADLINE) return;
        if (observed.status === "unknown") {
          if (leader) this.note(pid, "unknown", birth);
          return;
        }
        if (observed.status === "missing") {
          this.exit(pid, birth);
          return;
        }
        const lost = this.changed(pid, observed, birth, previous);
        if (lost === "") {
          // The root has its own alias rule. An unbound disagreement
          // about it cannot also invalidate unrelated captures.
          const root = group?.root?.leaderIdentity;
          if (root && previous && compareProcessBirth(root, previous) === "same")
            this.withdrawn.get(pid)?.delete("");
          else {
            const rows = opts.captured?.filter((row) => row.pid === pid);
            this.unresolvedCaptures.set(pid, new Set(rows?.map((row) => row.birth)));
          }
        }
        if (leader) {
          const same = compareProcessBirth(leader, observed) === "same";
          if (same) this.paired.set(pid, this.observed.get(pid)!);
          this.note(pid, same ? "same" : "different", birth);
        } else if (group && this.lostLeader(group, lost)) this.note(pid, "different", birth);
      },
    };
  }

  async candidates(
    opts: ScopeReapOptions,
    rows: readonly ProcessTableRow[],
    read: (pid: number) => Promise<ProcessIdentity | typeof DEADLINE>,
    onRecorded?: (pid: number) => void,
    onGone?: (pid: number) => void,
  ) {
    const leaderVerdict = new Map<number, GroupLeaderVerdict>();
    const present = new Map(rows.map((row) => [row.pid, row.birth] as const));
    // As in capturedCandidates, the latest registration owns a reused number.
    const groups = recordedGroups(opts.captured ?? [], opts.rootGroups ?? []);
    // A marker read may have disproved a leader before the table could
    // identify the conflicting second for a legacy pid-only copy.
    for (const pid of [...this.replaced.keys(), ...this.withdrawn.keys()])
      if (present.has(pid)) this.identify(pid, present.get(pid)!);
    // A waiter may expire during the very first kernel read. The snapshot
    // already proves each matching pid and birth, subject to contrary evidence.
    const independent = new Set<number>();
    for (const item of opts.captured ?? []) {
      const { pid, birth } = item;
      if (present.get(pid) !== birth) continue;
      if (this.exited.get(pid) === "") this.exit(pid, birth);
      if (this.stale(pid, birth)) continue;
      // A marker admission can have pre-empted the individual table read.
      // The holder it measured still guards this exact capture on a later pass.
      const holder = this.observed.get(pid);
      if (holder && !holder.birth) holder.birth = birth;
      if (!rootAlias(item, groups.get(pid)?.root)) independent.add(pid);
      else if (this.replaced.has(pid)) continue;
      onRecorded?.(pid);
    }
    for (const { root } of groups.values())
      if (
        root &&
        !this.replaced.has(root.pgid) &&
        !this.stale(root.leaderPid, root.leaderBirth ?? "") &&
        present.get(root.leaderPid) === root.leaderBirth
      )
        onRecorded?.(root.leaderPid);
    const exited = new Set<number>();
    let cut = false;
    const concurrency = opts.lookOnly ? 1 : LINUX_CONCURRENCY;
    await mapBounded([...groups], concurrency, async ([pid, group]) => {
      if (cut || !present.has(pid) || this.replaced.has(pid)) return;
      const birth = present.get(pid)!;
      const { root, births } = group;
      const leader = this.leader(pid, group);
      // The snapshot may be the only sight of a new leader. Keep its
      // contradiction before a targeted read can remove it from the table.
      if (!leader) {
        const verdict = tableVerdict(births, birth);
        if (verdict !== "same") this.note(pid, verdict, birth);
      }
      // A marker may have identified a captured group leader too. Compare
      // that holder before expanding its group, even after a negative confirm.
      if (!leader && !this.observed.has(pid) && !this.paired.has(pid) && !this.exited.has(pid))
        return;
      // lstart can shift with the wall clock or coincide for two births in
      // one second. Use the kernel token whenever the root has one.
      const untold = () => {
        leaderVerdict.set(pid, "unknown");
        // A stale holder will be omitted from the candidates below.
        // Its group still needs the doubt about who holds the id now.
        if (this.exited.has(pid)) this.note(pid, "unknown", birth);
      };
      let observed: ProcessIdentity | typeof DEADLINE;
      try {
        observed = await read(pid);
      } catch {
        return untold();
      }
      if (observed === DEADLINE) {
        cut = true;
        return untold();
      }
      if (observed.status === "missing") {
        if (!this.stale(pid, birth)) exited.add(pid);
        this.exit(pid, birth);
        onGone?.(pid);
        // A known leader exiting between reads leaves its group behind.
        // An unidentified holder disappearing cannot clear a prior doubt.
        if (root ? birth !== root.leaderBirth : leader && !births.includes(birth))
          this.note(pid, "unknown", birth);
        return;
      }
      if (observed.status === "unknown") return untold();
      const lost = this.changed(pid, observed, birth);
      const same = leader && compareProcessBirth(leader, observed) === "same";
      if (leader ? !same : this.lostLeader(group, lost)) {
        this.note(pid, "different", birth);
        if (!independent.has(pid) || this.stale(pid, birth)) onGone?.(pid);
        return;
      }
      if (!same) return;
      if (!root || root.leaderPid === pid) onRecorded?.(pid);
      leaderVerdict.set(pid, "same");
    });
    const found = capturedCandidates(opts.captured ?? [], rows, opts.scopeStart, {
      ...opts,
      evidence: this,
      leaderVerdict,
    });
    for (const [group, verdict] of found.leaders) this.note(group, verdict, present.get(group)!);
    const groupProof = (pid: number): GroupProof | undefined => {
      const group = found.byGroup.get(pid);
      if (group !== undefined) return { group, matched: leaderVerdict.get(group) === "same" };
    };
    return { ...found, groupProof, cut, exited };
  }
}
