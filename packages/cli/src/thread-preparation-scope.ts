/**
 * The short process scope of a thread turn's worktree preparation, which runs
 * before any run exists (#694 r10). It is opened durably before its first
 * spawn (a failed record refuses) and settled once (memoized here):
 * - an ordinary POSIX turn opens it only when the tree is made or recovered,
 *   or a ready tree's project must be initialized; the preparation settles it
 *   on success before the tree is handed over (an unsettled scope holds the
 *   tree instead) and after a failure before what it made is released;
 * - Windows Git preparation and jobs with a deadline open it before preflight,
 *   including a ready tree's checks. A deadline's warden takes the marker
 *   before the first child;
 * - every successful preparation settles a scope it opened that the tree's
 *   preparation did not take over (`withinPreparationScope`), so no turn leaves
 *   an open row in the run-scope index.
 * Settlement ends what the scope still holds by measured identity (background
 * hook and filter processes included); the preparation's one release then
 * frees its resources, or the turn is refused with what stays held and its next
 * attempt releases them once a read proves the end (`ensureThreadWorktree`).
 * `closeAfter` settles a scope whose turn failed before a run existed.
 */
import { join } from "node:path";
import { daemonDir } from "@claudexor/daemon";
import {
  GitInitializationError,
  noteCleanupFault,
  PreparationHeld,
  probeGitCapability,
  type PreparationCleanupRunner,
  type PreparationQuietRead,
} from "@claudexor/workspace";
import {
  pendingWindowsJobs,
  preparationQuiet,
  WINDOWS_JOB_UNCONFIRMED,
  withinRunScope,
  type ScopeReapOutcome,
} from "@claudexor/core";
import type { RunScopeEntry } from "./run-scope-index-rows.js";
import type { DaemonRunScopeIndex } from "./run-scope-index.js";
import { reapSources } from "./run-scope-index-rows.js";

/** The release criterion with the scope's index row while it exists (r10 B). */
export function daemonPreparationQuiet(index: DaemonRunScopeIndex): PreparationQuietRead {
  return preparationQuietFor(
    index,
    index.windowsJobsDir?.() ??
      (process.platform === "win32" ? join(daemonDir(), "windows-jobs") : undefined),
  );
}

/** The same over anything that lists the index's entries. */
export function preparationQuietFor(
  index: { list(): RunScopeEntry[] },
  windowsJobs?: string,
): PreparationQuietRead {
  return async (facts) => {
    // The ticket outlives its index row. Neither an operator confirmation nor
    // a saved cleanup basis can override a pending or unreadable Job record.
    if (windowsJobs && facts.marker) {
      const pending = await pendingWindowsJobs(windowsJobs).catch(() => null);
      if (!pending || pending.has(facts.marker))
        return { status: "held", reasons: [WINDOWS_JOB_UNCONFIRMED] };
    }
    const entry = facts.marker
      ? index.list().find((item) => item.marker === facts.marker)
      : undefined;
    return preparationQuiet(facts, entry ? { sources: reapSources(entry) } : {});
  };
}

/** Such a scope's id in the index: the turn's job, since no run exists yet. */
const PREPARATION_ID = "thread-preparation:";
export const isPreparationId = (id: string): boolean => id.startsWith(PREPARATION_ID);

export interface ThreadPreparationScope {
  openScope: () => Promise<{ marker: string }>;
  /** Settle the scope (once; null when none was opened): the preparation calls
   * it before handing the tree over, and after a failure before its release. */
  settleScope: () => Promise<ScopeReapOutcome | null>;
  quiet: PreparationQuietRead;
  /** Record a folder this preparation touches (before or after scope opening). */
  noteFolder?: (folder: string) => Promise<void>;
  /** Windows only: run failed-checkout cleanup inside a placed Job and confirm settlement. */
  runCleanup?: PreparationCleanupRunner;
  /** True when a settled preparation or cleanup Job had to force-stop descendants. */
  prunedDescendants: () => boolean;
  /** Settle a refused turn and report any unconfirmed Job alongside its error. */
  closeAfter(error: unknown): Promise<unknown>;
}

export function threadPreparationScope(
  index: DaemonRunScopeIndex,
  jobId: string,
  /** run-deadline/1: hand the marker to the run's warden before the first Git child. */
  onOpened?: (marker: string) => Promise<void>,
  /** Known folders this preparation may touch (recorded durably before first launch). */
  initialFolders: readonly string[] = [],
): ThreadPreparationScope {
  const scopeId = `${PREPARATION_ID}${jobId}`;
  const quiet = daemonPreparationQuiet(index);
  // POSIX preparations own their hold via preparation.json and never place folders in the
  // scope index (#888); Windows Job tickets outlive preparation.json so folders are placed there.
  const tracksFolders = Boolean(index.windowsJobsDir?.());
  const noted = new Set<string>(tracksFolders ? initialFolders.filter(Boolean) : []);
  let marker: string | null = null;
  let opened: Promise<{ marker: string }> | null = null;
  let settlement: Promise<ScopeReapOutcome | null> | null = null;
  let pruned = false;
  let cleanupSeq = 0;
  const settle = (): Promise<ScopeReapOutcome | null> => {
    if (marker === null) return Promise.resolve(null);
    settlement ??= index.settle(scopeId, marker).then((outcome) => {
      if (outcome.prunedDescendants) pruned = true;
      return outcome;
    });
    return settlement;
  };
  return {
    quiet,
    settleScope: settle,
    prunedDescendants: () => pruned,
    noteFolder: tracksFolders
      ? async (folder: string) => {
          if (!folder) return;
          if (marker) await index.recordFolder(marker, folder);
          noted.add(folder);
        }
      : undefined,
    runCleanup: tracksFolders
      ? async (work, folders) => {
          const cleanupId = `${scopeId}:cleanup:${++cleanupSeq}`;
          const { marker: cleanupMarker } = await index.open(cleanupId, { requireDurable: true });
          const allFolders = new Set([...noted, ...folders.filter(Boolean)]);
          try {
            for (const folder of allFolders) await index.recordFolder(cleanupMarker, folder);
            await onOpened?.(cleanupMarker);
          } catch (error) {
            await index.settle(cleanupId, cleanupMarker).catch(() => {});
            throw error;
          }
          let failed = false;
          let workError: unknown;
          try {
            await withinRunScope(cleanupMarker, () =>
              work(cleanupMarker, (folder) => index.recordFolder(cleanupMarker, folder)),
            );
          } catch (error) {
            failed = true;
            workError = error;
          }
          const outcome = await index.settle(cleanupId, cleanupMarker).catch((cause: unknown) => {
            const refusal = new Error(WINDOWS_JOB_UNCONFIRMED, { cause });
            if (failed) noteCleanupFault(refusal, workError);
            throw refusal;
          });
          if (outcome.prunedDescendants) pruned = true;
          // A concurrent Git failure cannot authorize a later platform-limit
          // release. The record owner needs the Job verdict first.
          if (outcome.completenessReason === WINDOWS_JOB_UNCONFIRMED)
            throw new Error(WINDOWS_JOB_UNCONFIRMED, { cause: workError });
          if (failed) throw workError;
        }
      : undefined,
    // Once: the turn's Git preflight may open it before the worktree preparation.
    openScope: () =>
      (opened ??= (async () => {
        ({ marker } = await index.open(scopeId, { requireDurable: true }));
        for (const folder of noted) await index.recordFolder(marker, folder);
        await onOpened?.(marker);
        return { marker };
      })()),
    closeAfter: async (error) => {
      const outcome = await settle().catch((fault: unknown) => {
        noteCleanupFault(error, fault);
        return null;
      });
      if (
        outcome?.completenessReason === WINDOWS_JOB_UNCONFIRMED &&
        !(error instanceof PreparationHeld)
      )
        return jobHold(error);
      return error;
    },
  };
}

function jobHold(error?: unknown): PreparationHeld {
  const held = new PreparationHeld(
    `No agent started: ${WINDOWS_JOB_UNCONFIRMED} after workspace preparation`,
    { unresolved: [WINDOWS_JOB_UNCONFIRMED] },
    { reason: "scope_unsettled", groups: [] },
  );
  if (error instanceof Error) held.message = `${error.message}. ${held.message}`;
  if (error instanceof GitInitializationError)
    held.context.project_git_initialization = error.context.project_git_initialization;
  noteCleanupFault(held, error);
  return held;
}

/**
 * The preparation of a thread turn, from its Git preflight to the handed-over
 * workspace. With openFirst (Windows Git or a deadline) the whole
 * preparation runs inside it; any failure settles the scope before it is
 * thrown again; success settles a scope the tree's preparation did not take
 * over (its settlement is memoized, so a settled one is not reaped twice).
 */
export async function withinPreparationScope<T>(
  preparation: Pick<ThreadPreparationScope, "openScope" | "settleScope" | "closeAfter">,
  openFirst: boolean,
  work: () => Promise<T>,
): Promise<T> {
  let result: T;
  try {
    if (openFirst) {
      const { marker } = await preparation.openScope();
      result = await withinRunScope(marker, work);
    } else result = await work();
  } catch (error) {
    throw await preparation.closeAfter(error);
  }
  const outcome = await preparation.settleScope();
  if (outcome?.completenessReason === WINDOWS_JOB_UNCONFIRMED) throw jobHold();
  return result;
}

/**
 * A thread turn's Git preflight as the preparation's first child: the scope is
 * opened first (a deadline's warden takes it over), the probe's Git child
 * carries its marker (and so enters a run cgroup where one is proven), and the
 * job's abort stops it.
 */
export function preparationGitCapability(
  preparation: Pick<ThreadPreparationScope, "openScope">,
  signal: AbortSignal,
  probe: typeof probeGitCapability = probeGitCapability,
): () => ReturnType<typeof probeGitCapability> {
  return async () => {
    const { marker } = await preparation.openScope();
    return withinRunScope(marker, () => probe({ abortSignal: signal }));
  };
}
