/**
 * A finished run ends what it left (INV-144). Unlike the fast cancel path
 * in process-tree.ts this reaches reparented processes and new sessions:
 * POSIX membership is the union of marker members, recorded individuals
 * and recorded groups under the pgid-reuse rule (process-table.ts).
 *
 * Remeasure birth before TERM and KILL, with bounded rescans for forks.
 * A failed or incomplete census cannot establish settlement.
 *
 * macOS mixes argv and environment. A literal `NAME=1` argument could
 * match, though NAME contains a random 128-bit id.
 *
 * Windows reports tree_only coverage.
 */
import {
  compareProcessBirth,
  defaultAsyncProcessIdentityReader,
  readRunningProcess,
  type KnownProcessIdentity,
} from "./process-identity.js";
import { isScopeMarkerName } from "./process-scope.js";
import {
  createScopeCensusReader,
  LINUX_CONCURRENCY,
  mapBounded,
  scopeAgeSeconds,
} from "./process-scope-readers.js";
import { createProcessTableReader } from "./process-table.js";
import { DEADLINE, ScopeEvidence, type ScopeReapOptions } from "./process-scope-evidence.js";
import type { GroupProof } from "./process-scope-evidence.js";

export { ScopeEvidence, type ScopeReapOptions } from "./process-scope-evidence.js";

export interface ScopeMemberRecord {
  pid: number;
  /** The measured birth token the member was signalled under. */
  startToken: string;
}

export interface ScopeUnreadableRecord {
  pid: number;
  reason: string;
  /** Membership was confirmed, exit was not. A caller may refuse on it, never signal by it. */
  confirmed?: true;
}

/** What one reap of one marker found and did. Pids and birth tokens only. */
export interface ScopeReapOutcome {
  /** POSIX census with or without recorded sources, or Windows tree only. */
  coverage: "marker+capture" | "marker" | "tree_only";
  census: "ok" | "failed" | "unsupported";
  censusFailure: string | null;
  /** Members found alive, signalled and proven gone. */
  ended: ScopeMemberRecord[];
  /** Members still alive (same identity) when the bounded ladder ended. */
  survivors: ScopeMemberRecord[];
  /** Known or possible members that could not be read or stopped. */
  unreadable: ScopeUnreadableRecord[];
  /** Skipped groups. Only a different leader proves reuse. Other skips
   * leave possible members unreadable and prevent settlement. */
  reusedGroups: number[];
  /** True only when every census source succeeded and nothing survived or stayed unreadable. */
  settled: boolean;
  /** The single settlement deadline stopped all further reads and signals.
   * Disclose what is known as incomplete, without changing the verdict. */
  incomplete: boolean;
  /** A settled reap proves emptiness only with all sources and every
   * same-uid environment read. See reapCompleteness for host limits. */
  completeness: "complete" | "not_provable";
  completenessReason: string | null;
  /** macOS SIP hides Apple platform-binary environments from the census. */
  restricted: boolean;
  durationMs: number;
  /** Same-uid process environments the marker census could not read (absent: none counted). */
  censusUnreadable?: number;
  /** Windows Job descendants remained after command exit and were force-stopped. */
  prunedDescendants?: boolean;
}

type MemberBirth =
  | { kind: "identity"; identity: KnownProcessIdentity; lstart: string | null }
  | { kind: "table"; lstart: string; identity?: KnownProcessIdentity };

interface LiveMember {
  pid: number;
  birth: MemberBirth;
  startToken: string;
  hardAt: number; // its grace is over then, and the hard signal due
  /** The hard signal was delivered under the recorded identity. */
  killed: boolean;
}

function unsupportedOutcome(durationMs: number): ScopeReapOutcome {
  return {
    coverage: "tree_only",
    census: "unsupported",
    censusFailure: null,
    ended: [],
    survivors: [],
    unreadable: [],
    reusedGroups: [],
    settled: false,
    incomplete: false,
    completeness: "not_provable",
    completenessReason: "no environment census exists on this platform",
    restricted: false,
    durationMs,
  };
}

export const DARWIN_COMPLETENESS_LIMIT =
  "macOS hides Apple platform-binary environments (SIP): a system binary started in the background by a shell that exited before any capture cannot be ruled out";

/** The completeness verdict of one reap (see `ScopeReapOutcome.completeness`). */
export function reapCompleteness(
  platform: string,
  censusFailure: string | null,
  incomplete = false,
  censusUnreadable = 0,
): Pick<ScopeReapOutcome, "completeness" | "completenessReason"> {
  if (censusFailure !== null)
    return { completeness: "not_provable", completenessReason: `census failed: ${censusFailure}` };
  if (incomplete)
    return {
      completeness: "not_provable",
      completenessReason: "settlement deadline expired before every source was read",
    };
  if (platform === "darwin")
    return { completeness: "not_provable", completenessReason: DARWIN_COMPLETENESS_LIMIT };
  if (censusUnreadable > 0)
    return {
      completeness: "not_provable",
      completenessReason: `${censusUnreadable} same-uid process environment(s) were unreadable (other uids cannot inherit our environment through ordinary spawn and are not counted; setuid binaries are a disclosed residual)`,
    };
  return { completeness: "complete", completenessReason: null };
}

/** Default grace between TERM and KILL (ms). */
export const SCOPE_REAP_GRACE_MS = 1_000;

/** One deadline for reads, signals and waits including in-flight seed refinement (ms). */
export function scopeReapDeadlineMs(graceMs: number = SCOPE_REAP_GRACE_MS): number {
  return graceMs + 4_000;
}

async function reapOnce(opts: ScopeReapOptions): Promise<ScopeReapOutcome> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const platform = opts.platform ?? process.platform;
  const start = now();
  const census = opts.census === undefined ? createScopeCensusReader(platform) : opts.census;
  if (!census) return unsupportedOutcome(now() - start);
  const identity = opts.identity ?? defaultAsyncProcessIdentityReader;
  const evidence = opts.evidence ?? new ScopeEvidence();
  const measure = evidence.measurements(opts);
  const captured = opts.captured;
  const table = opts.table ?? (captured || opts.rootGroups ? createProcessTableReader() : null);
  const deliver = opts.signal ?? ((pid, signal) => process.kill(pid, signal));
  const graceMs = opts.graceMs ?? SCOPE_REAP_GRACE_MS;
  const deadlineMs = opts.deadlineMs ?? scopeReapDeadlineMs(graceMs);
  const probeIntervalMs = Math.max(1, opts.probeIntervalMs ?? 250);
  const excluded = new Set(opts.excludePids ?? [1, process.pid]);
  const restricted = platform === "darwin";

  // All reads race the same deadline. Expiry also stops signals.
  let expired = false;
  const deadlineTimer =
    opts.deadlineTimer ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
      }));
  const expiry = deadlineTimer(deadlineMs).then(() => {
    expired = true;
  });
  void expiry.catch(() => {});
  const pastDeadline = (): boolean => expired || now() - start >= deadlineMs;
  // Lazy: no read (on macOS a helper or `ps` process) STARTS past the deadline.
  const bounded = <T>(work: () => Promise<T>): Promise<T | typeof DEADLINE> =>
    pastDeadline()
      ? Promise.resolve<T | typeof DEADLINE>(DEADLINE)
      : Promise.race<T | typeof DEADLINE>([work(), expiry.then(() => DEADLINE)]);
  let censusUnreadable = 0;

  const live = new Map<number, LiveMember>();
  const ended: ScopeMemberRecord[] = [];
  const endedBefore = (pid: number) => ended.some((item) => item.pid === pid);
  const readHolder = (pid: number) =>
    endedBefore(pid) || evidence.exited.has(pid)
      ? readRunningProcess(identity, pid)
      : identity.read(pid);
  const unreadable = new Map<number, ScopeUnreadableRecord>();
  const negativeMarkers = new Set<number>();
  const clearNegative = (pid: number): void => {
    if (negativeMarkers.delete(pid) && !unreadable.get(pid)?.confirmed) unreadable.delete(pid);
  };
  const unread = (pid: number, reason: string, confirmed = false): void => {
    // What was proven of a process stands, whatever a later read of it cannot tell.
    if (!confirmed && unreadable.get(pid)?.confirmed) return;
    if (confirmed) opts.proven?.add(pid);
    unreadable.set(pid, confirmed ? { pid, reason, confirmed } : { pid, reason });
  };
  const reusedGroups = new Set<number>();
  // From the latest table read: a member that left no longer holds the reap open.
  let unproven: ScopeUnreadableRecord[] = [];
  // Each source gets a look. The two together can admit a pid only once.
  const seen = { marker: new Set<number>(), table: new Set<number>() };
  const admitted = new Set<number>();
  const waiting = new Set<LiveMember>(); // publication never holds up another member
  const births = opts.onProven ? table : null; // tells the `lstart` a marker member is recorded by
  const idle = (): boolean => live.size === 0 && waiting.size === 0;
  let escalated = false; // past the grace: who is found now gets the hard signal at once
  let vanished = false; // one found since the latest look began was gone before any signal
  /** Another process can now have the number. Ask about forks if it vanished before a signal. */
  const rescan = (pid: number, beforeSignal = true): void => {
    if (beforeSignal && births) vanished = true;
    for (const looked of [seen.marker, seen.table, admitted]) looked.delete(pid);
  };
  const gone = (pid: number, beforeSignal = true): void => {
    evidence.forget(pid, beforeSignal);
    opts.proven?.delete(pid);
    evidence.markers.delete(pid);
    unreadable.delete(pid);
    rescan(pid, beforeSignal);
  };
  const endedMember = ({ pid, startToken }: LiveMember): void => {
    gone(pid, false);
    ended.push({ pid, startToken });
  };

  const signalMember = (member: LiveMember, hard: boolean): void => {
    if (pastDeadline() || live.get(member.pid) !== member) return;
    member.killed = hard;
    try {
      deliver(member.pid, hard ? "SIGKILL" : "SIGTERM");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      live.delete(member.pid);
      if (code !== "ESRCH") return unread(member.pid, `signal_failed:${code ?? "unknown"}`, true);
      evidence.exit(member.pid, member.birth.lstart ?? "");
      endedMember(member);
    }
  };

  /** Whether this pid is to be admitted now; to a look its sight alone is the answer. */
  const firstSight = (pid: number, source: Set<number>): boolean => {
    if (excluded.has(pid) || admitted.has(pid) || source.has(pid)) return false;
    source.add(pid);
    if (opts.lookOnly) unread(pid, "seen_not_measured");
    return !opts.lookOnly;
  };

  /** Proven alive and the scope's, with the birth to put it on record by. Until that record is
   * written it stays unresolved, and it is signalled only if a read made then still shows it. */
  const admit = (pid: number, birth: MemberBirth, token: string, proof?: GroupProof): void => {
    const hardAt = start + graceMs;
    const member: LiveMember = { pid, birth, startToken: token, hardAt, killed: false };
    const late = escalated;
    const firstSignal = (): void => {
      unreadable.delete(pid);
      live.set(pid, member);
      signalMember(member, late);
    };
    const prior = unreadable.get(pid);
    const proven = opts.proven?.has(pid);
    const revoke = (hold: boolean) => {
      waiting.delete(member);
      live.delete(pid);
      if (prior) unreadable.set(pid, prior);
      else unreadable.delete(pid);
      if (hold) {
        if (!prior?.confirmed) unread(pid, "group_membership_unproven", true);
        return;
      }
      admitted.delete(pid);
      seen.table.delete(pid);
      if (!proven) opts.proven?.delete(pid);
      if (proof && !evidence.replaced.has(proof.group)) unread(pid, "group_membership_unproven");
    };
    admitted.add(pid);
    const valid = proof ? evidence.propose(pid, proof, revoke) : () => true;
    if (!valid()) return;
    opts.proven?.add(pid);
    const written = birth.lstart === null ? undefined : opts.onProven?.(pid, birth.lstart);
    if (!valid()) return;
    if (!written) return firstSignal();
    unread(pid, "signal_awaits_record", true);
    waiting.add(member);
    const recorded = async (): Promise<void> => {
      const saved = await bounded(() => written);
      if (!valid() || saved !== true) return;
      const state = await stillSame(member);
      if (!valid()) return;
      if (state === "unreadable") return unread(pid, "identity_unreadable", true);
      if (state === "gone") return gone(pid);
      member.hardAt = now() + graceMs; // a slow write takes nothing from its grace
      if (!pastDeadline()) firstSignal();
    };
    const over = (): void => void waiting.delete(member);
    void recorded().then(over, over);
  };

  /** Admit a censused pid: confirm membership + measure identity, then signal. */
  const admitMarker = async (pid: number, sighted: boolean): Promise<void> => {
    if (!firstSight(pid, seen.marker)) return;
    // Only the same process on both sides of `confirm` can be admitted by marker.
    const fresh = sighted && !endedBefore(pid);
    const before = await bounded(() =>
      fresh ? identity.read(pid) : readRunningProcess(identity, pid),
    );
    measure.kernel(pid, before);
    if (before === DEADLINE) return;
    if (before.status === "missing") return gone(pid, fresh);
    const member = await bounded(() => census.confirm(pid, opts.marker));
    clearNegative(pid);
    if (member === true) opts.proven?.add(pid);
    if (member === false) {
      // An absent marker ends this lead. It cannot prove the exit of
      // somebody a concurrent start had already confirmed.
      evidence.markers.delete(pid);
      if (!sighted) return;
      if (before.status === "unknown") negativeMarkers.add(pid);
      rescan(pid);
    }
    // Without a birth it is never signalled; its exact marker still tells whose it is.
    if (before.status === "unknown")
      return unread(pid, `identity_${before.reason}`, member === true);
    if (member === DEADLINE || member === false) return;
    if (member === null) return unread(pid, "membership_unreadable");
    const row = births && (await bounded(() => births.row(pid)));
    const lstart = row && typeof row === "object" ? row.birth : null;
    if (lstart) measure.table(pid, lstart);
    const observed = await bounded(() => identity.read(pid));
    measure.kernel(pid, observed, before, lstart ?? "");
    if (observed === DEADLINE) return unread(pid, "identity_unread_in_time", true);
    if (observed.status === "missing") return gone(pid); // gone after confirm
    if (observed.status === "unknown") return unread(pid, `identity_${observed.reason}`, true);
    if (compareProcessBirth(before, observed) !== "same") return gone(pid); // reused meanwhile
    // Where no `ps` tells births there is no record, but no reap settles either: none is lost.
    if (births && !lstart && !births.missing?.()) return unread(pid, "birth_unreadable", true);
    admit(pid, { kind: "identity", identity: observed, lstart }, observed.startToken);
  };

  /** Admit a recorded candidate: re-measure its birth right before the signal. One `recorded`
   * itself is the scope's own even if it cannot be read again: the table just showed it. */
  const admitCaptured = async (
    pid: number,
    birth: string,
    proof: GroupProof | undefined,
    leader?: KnownProcessIdentity,
  ): Promise<void> => {
    if (!table || evidence.stale(pid, birth) || !firstSight(pid, seen.table)) return;
    const recorded = !proof;
    const row = await bounded(() => table.row(pid));
    if (row === DEADLINE) return recorded ? unread(pid, "birth_unread_in_time", true) : undefined;
    if (row === "unreadable") return unread(pid, "birth_unreadable", recorded);
    if (!row) {
      evidence.exit(pid, birth);
      return gone(pid);
    }
    measure.table(pid, row.birth, birth);
    if (!leader && row.birth !== birth) {
      evidence.exit(pid, birth);
      return gone(pid);
    }
    // Keep the holder measured before a failed marker confirmation. Where
    // probes read the running process, take a token to compare them with.
    const previous = leader ?? measure.known(pid, birth);
    if (previous || identity.readRunning) {
      const observed = await bounded(() => readHolder(pid));
      measure.kernel(pid, observed, previous, birth);
      const needsToken = previous || endedBefore(pid);
      if (observed === DEADLINE || (needsToken && observed.status === "unknown"))
        return unread(pid, "identity_unreadable", recorded);
      if (previous && compareProcessBirth(previous, observed) === "different") return gone(pid);
      if (evidence.stale(pid, birth)) return gone(pid);
    }
    const token = leader?.startToken ?? `ps:${birth}`;
    admit(pid, { kind: "table", lstart: row.birth, identity: measure.known(pid) }, token, proof);
  };

  const scanMarker = async (): Promise<string | null> => {
    const ageSeconds = scopeAgeSeconds(opts.scopeStartAt);
    const result = await bounded(() =>
      opts.lookOnly && opts.lookCensus
        ? opts.lookCensus(census, pastDeadline)
        : census.census([opts.marker], ageSeconds, pastDeadline),
    );
    if (result === DEADLINE || pastDeadline()) return null; // incomplete, never a failed census
    if (result.status !== "ok") return result.reason;
    censusUnreadable = Math.max(censusUnreadable, result.unreadable);
    const sighted = new Set(result.members.get(opts.marker));
    for (const pid of sighted)
      if (!excluded.has(pid) && !admitted.has(pid)) evidence.markers.add(pid);
    // A later census can omit a marked process on an environment read error.
    // Ask that pid directly, under the same deadline and identity bracket.
    // A stale hint alone never causes a fork rescan.
    const pids = opts.lookOnly ? sighted : evidence.markers;
    await mapBounded([...pids], LINUX_CONCURRENCY, (pid) => admitMarker(pid, sighted.has(pid)));
    return null;
  };

  const scanCaptured = async (): Promise<string | null> => {
    if ((!captured && !opts.rootGroups) || !table || pastDeadline()) return null;
    const rows = await bounded(() => table.snapshot());
    if (rows === DEADLINE) return null;
    if (rows === null) return "process table unreadable";
    // An unconfirmed sighting whose marker was absent and whose pid
    // disappeared from the table no longer holds the scope open.
    for (const pid of negativeMarkers) if (!rows.some((row) => row.pid === pid)) clearNegative(pid);
    if (opts.lookOnly && evidence.markers.size)
      await mapBounded([...evidence.markers], 1, async (pid) => {
        if (seen.marker.has(pid) || excluded.has(pid)) return;
        // A hint from before the restart may now name a stranger. No extra
        // full scan if the shared table or a targeted negative clears it.
        const missing = !rows.some((row) => row.pid === pid);
        if (missing || (await bounded(() => census.confirm(pid, opts.marker))) === false)
          evidence.markers.delete(pid);
        else firstSight(pid, seen.marker);
      });
    if (!captured?.length && !opts.rootGroups?.length) return null;
    const onRecorded = (pid: number) => {
      if (!excluded.has(pid) && !admitted.has(pid)) opts.proven?.add(pid);
    };
    const found = await evidence.candidates(
      opts,
      rows,
      (pid) => bounded(() => readHolder(pid)),
      opts.proven ? onRecorded : undefined,
      (pid) => {
        clearNegative(pid);
        if (!admitted.has(pid) && !unreadable.get(pid)?.confirmed) opts.proven?.delete(pid);
      },
    );
    for (const pid of found.exited) {
      if (opts.lookOnly) firstSight(pid, seen.table);
      else if (!admitted.has(pid)) rescan(pid);
    }
    if (!found.cut) for (const group of found.reusedGroups) reusedGroups.add(group);
    unproven = [];
    for (const pid of found.unproven) {
      if (excluded.has(pid)) continue;
      if (found.recorded.has(pid))
        unproven.push({ pid, reason: "identity_unreadable", confirmed: true });
      else if (!found.cut) unproven.push({ pid, reason: "group_membership_unproven" });
    }
    await mapBounded([...found.candidates], LINUX_CONCURRENCY, ([pid, birth]) => {
      const leader = found.leaders.get(pid) === "same" ? measure.leader(pid) : undefined;
      return admitCaptured(pid, birth, found.groupProof(pid), leader);
    });
    return null;
  };

  const scan = async (): Promise<string | null> => {
    evidence.beginScan();
    vanished = false; // this look sees what whoever was gone before it had forked
    const markerFailure = await scanMarker();
    const capturedFailure = await scanCaptured();
    return markerFailure ?? capturedFailure;
  };

  /** Is it still the process we signalled, and running? Its birth decides, not its group. */
  const stillSame = async (member: LiveMember): Promise<"same" | "gone" | "unreadable"> => {
    if (member.birth.kind === "identity") {
      const observed = await bounded(() => readRunningProcess(identity, member.pid));
      measure.kernel(member.pid, observed, member.birth.identity, member.birth.lstart ?? "");
      if (observed === DEADLINE) return "same"; // out of time: still a survivor, never a false "gone"
      const comparison = compareProcessBirth(member.birth.identity, observed);
      if (comparison === "same") return "same";
      if (comparison === "unknown") return "unreadable";
      return "gone"; // missing, or a different process now owns the pid
    }
    if (!table) return "unreadable";
    // The table lists such a process like any other, so the host is asked where it tells.
    const row = await bounded(() => table.row(member.pid));
    if (row === DEADLINE) return "same";
    if (row === null) {
      evidence.exit(member.pid, member.birth.lstart);
      return "gone";
    }
    const { lstart, identity: kernel } = member.birth;
    const running = await bounded(async () =>
      kernel ? readRunningProcess(identity, member.pid) : identity.readRunning?.(member.pid),
    );
    const match = kernel && running && running !== DEADLINE && compareProcessBirth(kernel, running);
    if (row !== "unreadable" && match !== "same") measure.table(member.pid, row.birth, lstart);
    if (running) measure.kernel(member.pid, running, kernel, lstart);
    if (running === DEADLINE || match === "same") return "same";
    if (match === "different" || running?.status === "missing") return "gone";
    if (match === "unknown" || row === "unreadable") return "unreadable";
    if (running?.status === "known") member.birth.identity = running;
    if (row.birth === lstart) return "same";
    evidence.exit(member.pid, lstart);
    return "gone";
  };

  const probe = async (member: LiveMember): Promise<boolean> => {
    const state = await stillSame(member);
    if (live.get(member.pid) !== member) return false;
    if (state === "same") return true;
    live.delete(member.pid);
    if (state === "unreadable") unread(member.pid, "identity_unreadable", true);
    else endedMember(member);
    return false;
  };

  const outcome = (censusFailure: string | null): ScopeReapOutcome => {
    evidence.pending.clear();
    const unknown = new Map(unreadable);
    for (const item of unproven)
      if (!live.has(item.pid) && (!unknown.has(item.pid) || item.confirmed))
        unknown.set(item.pid, item);
    const nobodyLeft = live.size === 0 && unknown.size === 0 && !vanished;
    return {
      coverage: captured || opts.rootGroups ? "marker+capture" : "marker",
      census: censusFailure === null ? "ok" : "failed",
      censusFailure,
      ended,
      survivors: [...live.values()].map((m) => ({ pid: m.pid, startToken: m.startToken })),
      unreadable: [...unknown.values()],
      reusedGroups: [...new Set([...reusedGroups, ...evidence.replaced.keys()])],
      settled: censusFailure === null && !pastDeadline() && nobodyLeft,
      incomplete: pastDeadline(),
      ...reapCompleteness(platform, censusFailure, pastDeadline(), censusUnreadable),
      restricted,
      durationMs: now() - start,
      ...(censusUnreadable > 0 ? { censusUnreadable } : {}),
    };
  };

  let censusFailure = await scan();
  if (idle()) {
    // Members that were already gone at the first signal (ESRCH) count as ended; what one of them,
    // or one that never got a signal, forked after that snapshot is missed without one more look.
    if ((vanished || ended.length > 0) && !pastDeadline()) censusFailure ??= await scan();
    if (idle()) return outcome(censusFailure);
  }

  let rescans = 0;
  for (;;) {
    if (pastDeadline()) return outcome(censusFailure);
    await sleep(Math.min(probeIntervalMs, deadlineMs - (now() - start)));
    if (pastDeadline()) return outcome(censusFailure); // members stay survivors; no probe starts
    await mapBounded([...live.values()], LINUX_CONCURRENCY, probe);
    if (pastDeadline()) return outcome(censusFailure);
    const elapsed = now() - start;
    if (elapsed >= graceMs && !escalated) {
      escalated = true;
      // One bounded rescan for forks before the hard signal; late arrivals get KILL.
      rescans += 1;
      censusFailure ??= await scan();
    }
    for (const member of live.values()) {
      if (member.killed || now() < member.hardAt) continue;
      if (await probe(member)) signalMember(member, true);
    }
    if (idle()) {
      if (rescans < 2) {
        rescans += 1;
        censusFailure ??= await scan();
        if (idle()) return outcome(censusFailure);
      } else return outcome(censusFailure);
    }
    if (pastDeadline()) return outcome(censusFailure);
  }
}

/**
 * Scope reaper with per-marker coalescing: a second request for a marker
 * whose reap is in flight shares that promise instead of starting a second
 * ladder (different markers keep separate authority and deadlines).
 */
export class ScopeReaper {
  private readonly inflight = new Map<string, Promise<ScopeReapOutcome>>();

  reap(opts: ScopeReapOptions): Promise<ScopeReapOutcome> {
    if (!isScopeMarkerName(opts.marker)) {
      return Promise.reject(new Error("scope marker name does not match the grammar"));
    }
    // A look ends nothing: it neither joins a ladder nor stands in for one.
    if (opts.lookOnly) return reapOnce(opts);
    const pending = this.inflight.get(opts.marker);
    if (pending) return pending;
    const job = reapOnce(opts).finally(() => {
      if (this.inflight.get(opts.marker) === job) this.inflight.delete(opts.marker);
    });
    this.inflight.set(opts.marker, job);
    return job;
  }
}

export const defaultScopeReaper = new ScopeReaper();

/** End every live process of the scope (see the module doc). */
export function reapScopeMembers(opts: ScopeReapOptions): Promise<ScopeReapOutcome> {
  return defaultScopeReaper.reap(opts);
}
