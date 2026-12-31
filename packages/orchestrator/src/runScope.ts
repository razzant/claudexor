/**
 * Per-run process custody: mint one scope marker before the first launch,
 * carry it (plus the host facts a scoped HOME owes the child) in every harness
 * `spec.env` the run builds, and end the marker's members at the whole-run
 * terminal barrier on every terminal — the engine side of "a finished
 * delegated run ends every OS process it left" (owner 1A).
 *
 * The durable discovery index lives in the daemon data root and is injected as
 * a {@link RunScopeCustodian} (the daemon wires {@link DaemonRunScopeIndex};
 * tests inject a temp one). An embedder without one still gets in-process
 * custody — a minted marker, carried and reaped at the barrier — but no
 * crash-recovery index, which is disclosed here rather than silently absent.
 */
import { join } from "node:path";
import {
  harnessHostFactsEnv,
  mintRunScopeMarker,
  reapScopeMembers,
  scopeMarkerEnv,
  type ScopeReapOptions,
  type ScopeReapOutcome,
} from "@claudexor/core";
import { emitBestEffort } from "@claudexor/event-log";
import {
  processScopeDescendantsStopped,
  RunProcessScopeOutcome,
  WINDOWS_JOB_DESCENDANTS_STOPPED_REASON,
  type RunProcessScopeOutcome as RunProcessScopeOutcomeType,
} from "@claudexor/schema";
import { withScopeMarker } from "@claudexor/workspace";
import type { AnnouncedRunContext } from "./runTerminalContext.js";
import type { ResolvedRouteContext } from "./routeContext.js";

export interface RunScopeCustodian {
  /**
   * Mint and durably record the run's scope marker BEFORE its first launch.
   * Returns the marker NAME to carry in every spec env. Must not throw for a
   * recoverable POSIX persistence failure. Windows requires durable placement.
   */
  open(runId: string): Promise<{ marker: string }>;
  /**
   * End every live process carrying the run's marker and retire/disclose the
   * durable entry. Idempotent per run.
   */
  settle(runId: string, marker: string): Promise<ScopeReapOutcome>;
  /**
   * Durably record a folder the run works in that a later start may be given, before an
   * agent works there. Windows refuses launch on failure. Absent, or nothing returned:
   * nobody looks for this run after a crash, and there is nothing to wait for.
   */
  recordFolder?(marker: string, folder: string): Promise<void> | undefined;
  /**
   * Windows Job path only: durably record every workspace folder touched by this run
   * (execution root and each created envelope, including non-singleton paths) before
   * commands execute in it. No-op on POSIX.
   */
  recordWindowsFolder?(marker: string, folder: string): Promise<void> | undefined;
  /**
   * Windows Job path only: recheck and record an uninitialized repository root before
   * auto-init mutates it (`git init`/baseline commit). No-op on POSIX and never called
   * on an already-healthy Git repository.
   */
  beforeAutoInit?(marker: string, folder: string, signal?: AbortSignal): Promise<void>;
}

/**
 * The default custodian for an embedder/test with no daemon index: it mints
 * and reaps in process (no durable crash-recovery record), remembering each
 * marker's opening time so the census can skip processes older than the
 * scope. The reaper's own per-marker coalescing makes repeat settles safe.
 */
export function createInProcessRunScopeCustodian(
  reap: (opts: ScopeReapOptions) => Promise<ScopeReapOutcome> = reapScopeMembers,
): RunScopeCustodian {
  const openedAt = new Map<string, string>();
  return {
    async open() {
      const marker = mintRunScopeMarker();
      openedAt.set(marker, new Date().toISOString());
      return { marker };
    },
    async settle(_runId, marker) {
      const scopeStartAt = openedAt.get(marker) ?? null;
      openedAt.delete(marker);
      return reap({ marker, scopeStartAt });
    },
  };
}

export const inProcessRunScopeCustodian: RunScopeCustodian = createInProcessRunScopeCustodian();

/**
 * Add the run's scope marker (and, when the env is a scoped native-state HOME,
 * the host facts) to a harness spec env WITHOUT overwriting the existing
 * HOME/config/auth patch. The marker is applied last so it always survives.
 * `baseEnv` may be absent (an in-place run that inherits the operator env):
 * the marker still applies so the run can end what it leaves. Returns
 * `undefined` only when there is no marker (custody disabled).
 */
export function scopedSpecEnv(
  marker: string | undefined,
  baseEnv: Record<string, string> | undefined,
  options: { source?: NodeJS.ProcessEnv } = {},
): Record<string, string> | undefined {
  if (!marker) return baseEnv;
  return {
    ...(baseEnv ?? {}),
    ...harnessHostFactsEnv(baseEnv, options),
    ...scopeMarkerEnv(marker),
  };
}

/**
 * The env patch for a deterministic command the run itself launches (its
 * candidate gates, final verification and adoption): the scope marker alone, so
 * whatever the command leaves running is ended at the whole-run barrier. The
 * gate keeps its own HOME and allowlist; nothing is cleaned up per command.
 */
export function runScopeGateEnv(marker: string | undefined): Record<string, string> | undefined {
  return marker ? scopeMarkerEnv(marker) : undefined;
}

/** The persisted record of one settlement outcome (terminal or later, #613). */
export function runScopeFacts(
  marker: string,
  outcome: ScopeReapOutcome,
): RunProcessScopeOutcomeType {
  return RunProcessScopeOutcome.parse({
    marker,
    coverage: outcome.coverage,
    census: outcome.census,
    census_failure: outcome.censusFailure,
    restricted: outcome.restricted,
    ended: outcome.ended.map((m) => ({ pid: m.pid, start_token: m.startToken })),
    survivors: outcome.survivors.map((m) => ({ pid: m.pid, start_token: m.startToken })),
    unreadable: outcome.unreadable.map((u) => ({ pid: u.pid, reason: u.reason })),
    reused_groups: outcome.reusedGroups,
    settled: outcome.settled,
    completeness: outcome.completeness,
    completeness_reason: outcome.completenessReason,
    incomplete: outcome.incomplete,
  });
}

/** The outcome written when the custodian itself failed: unknown, never clean. */
export function failedScopeOutcome(reason: string): ScopeReapOutcome {
  return {
    coverage: "marker",
    census: "failed",
    censusFailure: reason,
    ended: [],
    survivors: [],
    unreadable: [],
    reusedGroups: [],
    settled: false,
    incomplete: false,
    completeness: "not_provable",
    completenessReason: reason,
    restricted: process.platform === "darwin",
    durationMs: 0,
  };
}

/**
 * Write the scope outcome to its OWN terminal artifact (`final/process_scope.yaml`)
 * so it survives the record rewrites and projections the immutable RunFacts
 * receipt goes through. Best-effort: a write failure never fails an
 * already-terminal run (the reap itself already happened). Awaited off the
 * main thread (#688).
 */
export async function writeRunScopeFacts(
  ctx: AnnouncedRunContext,
  marker: string,
  outcome: ScopeReapOutcome,
): Promise<RunProcessScopeOutcomeType | null> {
  try {
    const facts = runScopeFacts(marker, outcome);
    await ctx.store.writeYamlAsync(join(ctx.paths.finalDir, "process_scope.yaml"), facts);
    return facts;
  } catch {
    return null;
  }
}

/**
 * The route-admitting readiness probe and the run must share the EXACT env
 * (W3.3 / TZ-1 §B: evidence gathered in one env while the run executes in
 * another is not evidence). The marker and host facts therefore join the
 * route context itself, so the probe, the model inventory and the spawn all
 * see one env; `scopedSpecEnv` on the eventual spec is then idempotent.
 */
export function scopedRouteContext(
  ctx: ResolvedRouteContext,
  marker: string | undefined,
): ResolvedRouteContext {
  if (!marker) return ctx;
  const envForHarness = ctx.envForHarness;
  return {
    ...ctx,
    env: scopedSpecEnv(marker, ctx.env) ?? ctx.env,
    ...(envForHarness
      ? {
          envForHarness: (harnessId: string) => {
            const lane = envForHarness(harnessId);
            return lane ? (scopedSpecEnv(marker, lane) ?? lane) : null;
          },
        }
      : {}),
  };
}

/**
 * The per-run custody wiring of `Orchestrator.run()` (owner 1A, #449): the
 * marker minted and recorded BEFORE the first launch, the announced context
 * holding its terminal (the existing deferred-terminal mechanism) until the
 * barrier has settled custody, settlement memoised so the barrier, the
 * terminalization fallback and the never-announced path agree on ONE outcome,
 * and the typed facts recorded exactly once. A settlement that throws is
 * disclosed as a failed outcome, never as a run failure. Without a custodian
 * (an embedder), custody is in-process only.
 */
export interface RunScopeCustody {
  readonly marker: string;
  /** Wrap `announce`: remember the context and hold its terminal for the barrier. */
  announced(announce: (a: AnnouncedRunContext) => void): (a: AnnouncedRunContext) => void;
  /** The whole-run barrier body: `drain` first; settle and record in `finally`. */
  barrier(drain: () => Promise<void>): Promise<void>;
  /** Idempotent fallback for a path that never reached the barrier. */
  record(): Promise<void>;
  /** A run that never announced launched nothing, but its marker was recorded: settle it. */
  settleUnannounced(): Promise<void>;
  /** The run input carrying this scope: its marker, and the run's private
   * preparation carrier — a stop derived from the run's own (one per run, also
   * when the run has none) that only preparation Git, snapshots and copies are
   * given: their children join the scope, the unconfirmed stops they leave and
   * the resources held after them are recorded on it (a held base is released
   * once the scope settled). The run's own `signal` stays the same object. */
  scope<T extends { signal?: AbortSignal }>(
    input: T,
  ): T & { runScopeMarker: string; preparationSignal: AbortSignal };
}

/** Run input hook: the recorded scope, handed over BEFORE the first launch. */
export interface RunScopeOpenedHook {
  /**
   * Called once with the run's scope marker after it is recorded and before
   * anything is launched (run-deadline/1 starts its warden here). A throw
   * settles the never-announced scope and refuses the run.
   */
  onRunScopeOpened?: (scope: { marker: string }) => Promise<void>;
  /** True when successful thread preparation pruned surviving Windows Job descendants. */
  preparationPrunedDescendants?: boolean;
}

export async function openRunScopeCustody(
  custodian: RunScopeCustodian | undefined,
  runId: string,
  onOpened?:
    | RunScopeOpenedHook["onRunScopeOpened"]
    | (RunScopeOpenedHook & { executionRoot?: string; repoRoot?: string }),
): Promise<RunScopeCustody> {
  const hook = typeof onOpened === "function" ? { onRunScopeOpened: onOpened } : onOpened;
  const preparationPruned = hook?.preparationPrunedDescendants === true;
  const initialFolder = hook?.executionRoot ?? hook?.repoRoot;
  const custody = custodian ?? inProcessRunScopeCustodian;
  const { marker } = await custody.open(runId);
  if (hook?.onRunScopeOpened || initialFolder) {
    try {
      if (initialFolder) await custody.recordWindowsFolder?.(marker, initialFolder);
      await hook?.onRunScopeOpened?.({ marker });
    } catch (error) {
      await custody.settle(runId, marker).catch(() => {});
      throw error;
    }
  }
  let announcedContext: AnnouncedRunContext | null = null;
  let settlement: Promise<ScopeReapOutcome> | null = null;
  const settle = (): Promise<ScopeReapOutcome> => {
    settlement ??= custody
      .settle(runId, marker)
      .catch((error: unknown) =>
        failedScopeOutcome(
          `scope settlement failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    return settlement;
  };
  // Preparation resources held after an unproven stop: released (each by its own
  // read-only check) once the scope settled; otherwise the startup sweep reads them.
  const held: Array<() => Promise<void>> = [];
  const releaseHeld = async (outcome: ScopeReapOutcome): Promise<void> => {
    if (!outcome.settled) return;
    for (const release of held.splice(0)) await release().catch(() => {});
  };
  let recorded = false;
  const record = async (): Promise<void> => {
    const outcome = await settle();
    await releaseHeld(outcome);
    if (!announcedContext || recorded) return;
    recorded = true;
    const pruned = outcome.prunedDescendants || preparationPruned;
    // The preparation may have stopped descendants even if a different
    // Job lost supervision later. Keep both reasons in the existing receipt.
    const completenessReason = pruned
      ? [
          outcome.incomplete ? outcome.completenessReason : null,
          WINDOWS_JOB_DESCENDANTS_STOPPED_REASON,
        ]
          .filter(Boolean)
          .join("\n")
      : outcome.completenessReason;
    await writeRunScopeFacts(announcedContext, marker, { ...outcome, completenessReason });
    if (pruned && !announcedContext.log.terminalCommitted()) {
      try {
        emitBestEffort(announcedContext.log, "harness.event", processScopeDescendantsStopped());
      } catch {
        // Best effort: never fail an already-terminal run on notice emission.
      }
    }
  };
  return {
    marker,
    announced: (announce) => (a) => {
      announcedContext = a;
      announce(a);
      a.log.deferTerminal();
    },
    barrier: async (drain) => {
      try {
        await drain();
      } finally {
        await record();
      }
    },
    record,
    settleUnannounced: async () => {
      if (!announcedContext) await releaseHeld(await settle());
    },
    scope: (input) => ({
      ...input,
      runScopeMarker: marker,
      preparationSignal: withScopeMarker(input.signal, marker, (release) => held.push(release)),
    }),
  };
}

/** The stop preparation Git, snapshots and copies of a run are given: its private
 * carrier (`RunScopeCustody.scope`), else (outside `run()`) the run's own stop. */
export function prepSignal(input: {
  signal?: AbortSignal;
  preparationSignal?: AbortSignal;
}): AbortSignal | undefined {
  return input.preparationSignal ?? input.signal;
}
