import { Thread, type GcHold } from "@claudexor/schema";
import { setImmediate as yieldToAdmission } from "node:timers/promises";
import { access } from "node:fs/promises";
import { measureSection, oneShotRuntimeDir, projectRuntimeDir } from "@claudexor/util";
import type { RunFilesReader } from "@claudexor/workspace";
import type { EngineStore } from "./store.js";
import type { MaintenanceController } from "./maintenance.js";
import { decodeBody } from "./thread-rows.js";
import { isServedPid } from "./generations.js";
import { retentionPages } from "./retention-pages.js";
import { retentionChanges } from "./retention-changes.js";
import { RetentionReferenceReader } from "./retention-reference-reader.js";
import {
  createCommandReferenceAccumulator,
  getStoreInventoryMemo,
} from "./retention-command-references.js";
import { retentionGenerations } from "./retention-generations.js";
import { refreshDeferredRetentionRow } from "./deferred-retention.js";
import {
  runRetentionInventorySlice,
  type RetentionInventoryCursor,
  type RetentionInventorySliceInput,
  type RetentionInventorySliceResult,
  type UnsettledDeliveryHold,
} from "./retention-inventory-slices.js";

export type RetentionInventoryWorker = Pick<
  MaintenanceController,
  "retentionInventoryStep" | "runFiles"
>;

export interface DiskRetentionReferences {
  /** Legacy exact inventory witness; current retirement rechecks changed owners. */
  isCurrent: () => boolean;
  /** Cooperatively absorb changed owners, then synchronously recheck before expiry. */
  refresh?: () => Promise<void>;
  recheck?: () => boolean;
  /** Latched changed-owner cause when the proof is no longer current. */
  held?: () => string | null;
  /** Native callers absorb the same changed owners before per-file rechecks. */
  nativeCurrent?: () => boolean;
  /** Pass-local ownership, refreshed synchronously at each lane sweep boundary. */
  laneThreadIds?: (root: string) => Set<string>;
  nativeRunDirs?: ReadonlySet<string>;
  nativeWatchRunDirs?: ReadonlySet<string>;
  nativeReferenceError?: () => string | null;
  hasActiveCommands?: () => boolean;
  /** Runtime namespaces whose registration (root, status, generation) changed during
   * the pass: their keep-last and ownership are unknown until a fresh pass (#503). */
  deferredRuntimes?: () => ReadonlySet<string>;
  /** Runtime namespaces held from the start of the pass by unsettled non-message deliveries. */
  heldRuntimes?: () => ReadonlySet<string>;
  /** Reads run files on the maintenance worker, when the caller has one. */
  readRunFiles?: RunFilesReader;
  /** Caller releases the observation after all deletions, including error paths. */
  close?: () => void;
  /** Recovery holds are receipt facts; completed quarantine is not a hold. */
  blocked?: string;
  errors?: string[];
  holds?: GcHold[];
  projectRoots: string[];
  /** Retained active/archived registrations; thread root names alone are not ownership. */
  registeredProjectRoots: Set<string>;
  /** Archived-only registrations need an extant root to own recent history. */
  archivedProjectRoots?: Set<string>;
  protectedProjectRoots: Set<string>;
  referencedRunIds: Set<string>;
  /** Runs that a chat, a waiting question or unfinished work names, with all that is linked to
   * them by continuation or delegation. */
  openRunIds?: ReadonlySet<string>;
  nativeSessions: Map<string, Set<string>>;
  records: Array<{ runId: string; state: string; finishedAt?: string }>;
}

const measureInventory = <T>(body: () => T): T => measureSection("retention.inventory", body);

/** Maintenance's served thread listing, including unfinished purges. Unlike
 * public synchronous listing it does not stat every registered project root. */
export async function diskRetentionThreads(
  store: EngineStore,
  signal?: AbortSignal,
): Promise<Thread[]> {
  const result: Thread[] = [];
  const served = new Map<number, boolean>();
  const roots = new Map(
    (
      store
        .prepare(
          `SELECT current_pid AS pid,root FROM project WHERE status='active'
       AND pid=CAST((SELECT value FROM meta WHERE key='global_pid') AS INTEGER)`,
        )
        .all() as Array<{ pid: number; root: string }>
    ).map((row) => [row.pid, row.root]),
  );
  for await (const rows of retentionPages<{ id: string; pid: number; body: Uint8Array }>(
    store,
    "thread",
    "id,pid,body",
    signal,
  )) {
    for (const row of rows) {
      await yieldToAdmission();
      signal?.throwIfAborted();
      if (!served.has(row.pid)) served.set(row.pid, isServedPid(store, row.pid));
      if (!served.get(row.pid)) continue;
      let thread: Thread;
      try {
        thread = Thread.parse(decodeBody(row));
      } catch (error) {
        throw new Error(`retention thread ${row.id} in partition ${row.pid}: ${String(error)}`, {
          cause: error,
        });
      }
      const root = roots.get(row.pid);
      if (
        thread.state !== "purged" &&
        root &&
        !(await access(root).then(
          () => true,
          () => false,
        ))
      )
        continue;
      result.push(thread);
    }
  }
  return result;
}

/** Retirement reads all retained generations, including archived projects. Public
 * listing/admission remains served-generation-only. Any unreadable reference throws. */
export async function diskRetentionReferences(
  store: EngineStore,
  ignoreThreadIds: ReadonlySet<string> = new Set(),
  signal?: AbortSignal,
  worker?: RetentionInventoryWorker,
): Promise<DiskRetentionReferences> {
  const changesObserved = retentionChanges(store);
  try {
    const changes = store.prepare("SELECT total_changes() AS n");
    const version = (changes.get() as { n: number }).n;
    const isCurrent = () => (changes.get() as { n: number }).n === version;
    const generations = measureInventory(() => retentionGenerations(store));
    const deferred = new Set<string>();
    const heldRuntimes = new Set<string>();
    const runtimeByRoot = new Map<string, string>();
    const runtimeOf = (root: string): string => {
      let runtime = runtimeByRoot.get(root);
      if (!runtime) {
        runtime = projectRuntimeDir(root);
        runtimeByRoot.set(root, runtime);
      }
      return runtime;
    };
    const deferRoots = (changedRoots: ReadonlySet<string>) => {
      for (const root of changedRoots) deferred.add(runtimeOf(root));
    };
    const { registeredProjectRoots, archivedProjectRoots, protectedProjectRoots, errors } =
      generations;
    const roots = new Set([...registeredProjectRoots, ...protectedProjectRoots]);
    const retained = generations.blocked ? () => false : generations.retained;
    const reader = new RetentionReferenceReader(store, ignoreThreadIds, retained);
    // Keep pending and materialized files until the flusher clears their owner.
    for (const row of store
      .prepare("SELECT key FROM effect_obligation WHERE kind='terminal_files'")
      .all() as { key: string }[])
      reader.add(row.key);
    const commands = createCommandReferenceAccumulator(
      store,
      retained,
      reader.runs,
      reader.openRuns,
    );
    const recordedDeliveryHolds = new Set<string>();
    let deliveryBlocked: string | undefined;

    const resolveDeliveryScope = (
      hold: UnsettledDeliveryHold,
    ): { resolvedRoot: string | null; isGlobalPartition: boolean } => {
      const partitionRow = store
        .prepare(
          "SELECT q.name, p.root FROM partition q LEFT JOIN project p ON p.id = q.project_id WHERE q.id = ?",
        )
        .get(hold.pid) as { name: string; root: string | null } | undefined;
      return {
        resolvedRoot: hold.scopeRoot ?? partitionRow?.root ?? null,
        isGlobalPartition: partitionRow?.name === "global",
      };
    };

    const recordDeliveryHold = (hold: UnsettledDeliveryHold, afterInventory: boolean) => {
      const { resolvedRoot, isGlobalPartition } = resolveDeliveryScope(hold);
      const key = `${hold.id}\0${hold.operation}\0${resolvedRoot ?? ""}\0${isGlobalPartition ? "1" : "0"}`;
      if (resolvedRoot !== null) {
        const targetSet = afterInventory ? deferred : heldRuntimes;
        targetSet.add(runtimeOf(resolvedRoot));
        if (isGlobalPartition) targetSet.add(oneShotRuntimeDir());
        if (!recordedDeliveryHolds.has(key)) {
          recordedDeliveryHolds.add(key);
          generations.holds.push({
            class: "cleanup_suppressed",
            count: 1,
            example: `namespace ${resolvedRoot} kept: delivery command ${hold.id} (${hold.operation}) is unsettled`,
          });
        }
        return;
      }
      const reason = `delivery command ${hold.id} (${hold.operation}) in partition ${hold.pid} is unsettled`;
      if (!recordedDeliveryHolds.has(key)) {
        recordedDeliveryHolds.add(key);
        generations.holds.push({ class: "cleanup_suppressed", count: 1, example: reason });
      }
      if (afterInventory) changesObserved.hold(reason);
      else deliveryBlocked ??= reason;
    };

    const { retainedPids, quarantinedPids } = measureInventory(() => {
      const quarantinedRows = store
        .prepare(
          `SELECT q.id FROM partition q
           LEFT JOIN project p ON p.id=q.project_id LEFT JOIN partition g ON g.id=p.pid
           WHERE q.status='quarantined' OR g.status='quarantined' ORDER BY q.id`,
        )
        .all() as Array<{ id: number }>;
      const qPids = quarantinedRows.map((row) => row.id);
      if (generations.blocked) return { retainedPids: [] as number[], quarantinedPids: qPids };
      const rows = store.prepare("SELECT id FROM partition ORDER BY id").all() as Array<{
        id: number;
      }>;
      return {
        retainedPids: rows.map((row) => row.id).filter((pid) => retained(pid)),
        quarantinedPids: qPids,
      };
    });

    let cursor: RetentionInventoryCursor | null = {
      phase: "interactions",
      afterPid: -1,
      afterRunId: "",
      afterRowid: -1,
    };
    const ignoredList = [...ignoreThreadIds];
    while (cursor !== null) {
      signal?.throwIfAborted();
      const input: RetentionInventorySliceInput = {
        storeId: store.storeId ?? null,
        blobsDir: store.paths.blobs,
        retainedPids,
        quarantinedPids,
        ignoreThreadIds: ignoredList,
        cursor,
      };
      const slice: RetentionInventorySliceResult = worker
        ? await worker.retentionInventoryStep(input, signal)
        : measureInventory(() =>
            runRetentionInventorySlice(store, input, getStoreInventoryMemo(store)),
          );
      measureInventory(() => {
        for (const id of slice.laneThreadIds) reader.laneThreadIds.add(id);
        for (const root of slice.roots) reader.roots.add(root);
        for (const runId of slice.referencedRunIds) reader.add(runId);
        for (const [harness, ids] of slice.nativeSessions) {
          let existing = reader.sessions.get(harness);
          if (!existing) reader.sessions.set(harness, (existing = new Set()));
          for (const id of ids) existing.add(id);
        }
        commands.ingestSlice(slice);
      });
      cursor = slice.nextCursor;
      if (!worker) await yieldToAdmission();
    }

    measureInventory(() => {
      commands.finalizeOrder();
      for (const hold of commands.unsettledDeliveries.values()) {
        recordDeliveryHold(hold, false);
      }
    });

    const refreshDraft = (id: string) =>
      refreshDeferredRetentionRow(store, retained, reader.add, id);

    const readChange = ({
      table,
      id,
      roots: changedRoots,
    }: Parameters<Parameters<typeof changesObserved.current>[0]>[0]) =>
      measureInventory(() => {
        if (table === "command") {
          const owned = store
            .prepare(
              "SELECT key FROM effect_obligation WHERE kind='terminal_files' AND key=(SELECT run_id FROM command WHERE id=?)",
            )
            .get(id) as { key: string } | undefined;
          if (owned) reader.add(owned.key);
          const hold = commands.refresh(id);
          if (hold) recordDeliveryHold(hold, true);
        } else if (table === "deferred_message") refreshDraft(id);
        else if (table === "blob") {
          commands.evictParamsMemo(id);
          const owner = store
            .prepare(
              "SELECT c.id,c.pid FROM command c JOIN partition q ON q.id=c.pid WHERE params_sha=? AND q.status IN ('ready','archived') LIMIT 1",
            )
            .get(id) as { id: string; pid: number } | undefined;
          if (owner)
            throw new Error(
              `immutable retention command ${owner.id} in partition ${owner.pid}: params blob ${id} changed during inventory`,
            );
        } else if (table === "project") {
          deferRoots(changedRoots);
          generations.refreshProject(id);
        } else if (table === "partition") {
          const reason = generations.changed(Number(id));
          if (reason) changesObserved.hold(reason);
          reader.addQuarantinedLaneThreadIds(Number(id));
        } else reader.refresh(table, id);
      });

    const activeBlock = () => generations.blocked ?? deliveryBlocked;
    const recheck = () => changesObserved.current(readChange) && !activeBlock();
    const refresh = () => changesObserved.refresh(readChange, signal);
    await refresh();
    for (const root of reader.roots) roots.add(root);
    return {
      isCurrent,
      refresh,
      recheck,
      held: changesObserved.held,
      nativeCurrent: recheck,
      laneThreadIds: () => {
        if (!recheck())
          throw new Error("lane ownership changed; a fresh retention pass must resume");
        return reader.laneThreadIds;
      },
      nativeRunDirs: commands.nativeRunDirs,
      nativeWatchRunDirs: commands.nativeWatchRunDirs,
      nativeReferenceError: commands.nativeReferenceError,
      hasActiveCommands: commands.hasActiveCommands,
      deferredRuntimes: () => deferred,
      heldRuntimes: () => heldRuntimes,
      ...(worker ? { readRunFiles: worker.runFiles } : {}),
      close: changesObserved.close,
      get blocked() {
        return activeBlock();
      },
      errors,
      holds: generations.holds,
      projectRoots: [...roots],
      registeredProjectRoots,
      archivedProjectRoots,
      protectedProjectRoots,
      referencedRunIds: reader.runs,
      openRunIds: reader.openRuns,
      records: commands.records,
      nativeSessions: reader.sessions,
    };
  } catch (error) {
    changesObserved.close();
    throw error;
  }
}
