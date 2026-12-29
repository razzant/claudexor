import { setImmediate as yieldToAdmission } from "node:timers/promises";
import {
  createRetentionInventoryMemo,
  evaluateInventoryCommandRow,
  INVENTORY_COMMAND_COLUMNS,
  runRetentionInventorySlice,
  type InventoryCommandRecord,
  type InventoryCommandRow,
  type InventoryUncertainOwner,
  type ParsedDependencies,
  type RetentionInventoryCursor,
  type RetentionInventoryMemo,
  type UnsettledDeliveryHold,
} from "./retention-inventory-slices.js";
import { retentionPages } from "./retention-pages.js";
import type { DiskRetentionReferences } from "./retention-references.js";
import type { EngineStore } from "./store.js";

const storeMemos = new WeakMap<EngineStore, RetentionInventoryMemo>();

export function getStoreInventoryMemo(store: EngineStore): RetentionInventoryMemo {
  let memo = storeMemos.get(store);
  if (!memo) storeMemos.set(store, (memo = createRetentionInventoryMemo()));
  return memo;
}

export function evictStoreParamsMemo(store: EngineStore, sha: string): void {
  storeMemos.get(store)?.paramsBySha.delete(sha);
}

interface StoredRunRecord {
  firstRowid: number;
  maxRowid: number;
  retained: boolean;
  entry: DiskRetentionReferences["records"][number];
}

export function createCommandReferenceAccumulator(
  store: EngineStore,
  retained: (pid: number) => boolean,
  referencedRunIds = new Set<string>(),
  openRunIds = new Set<string>(),
) {
  const memo = getStoreInventoryMemo(store);
  const aliases = new Map<string, string>();
  const links: Array<[string, string]> = [];
  const records: DiskRetentionReferences["records"] = [];
  const byRun = new Map<string, StoredRunRecord>();
  const active = new Set<string>();
  const nativeRunDirs = new Set<string>();
  const nativeWatchRunDirs = new Set<string>();
  const uncertainNativeOwners = new Map<string, InventoryUncertainOwner>();
  const unsettledDeliveries = new Map<string, UnsettledDeliveryHold>();

  const add = (id: string | null | undefined, ended = false) => {
    for (const name of [id, id && aliases.get(id)]) {
      if (!name) continue;
      referencedRunIds.add(name);
      if (!ended) openRunIds.add(name);
    }
  };

  const addRecord = (incoming: InventoryCommandRecord) => {
    const next: DiskRetentionReferences["records"][number] = {
      runId: incoming.runId,
      state: incoming.state,
      ...(incoming.finishedAt !== undefined ? { finishedAt: incoming.finishedAt } : {}),
    };
    const previous = byRun.get(incoming.runId);
    if (!previous) {
      records.push(next);
      byRun.set(incoming.runId, {
        firstRowid: incoming.rowid,
        maxRowid: incoming.rowid,
        retained: incoming.retained,
        entry: next,
      });
      return;
    }
    previous.firstRowid = Math.min(previous.firstRowid, incoming.rowid);
    const wins =
      (incoming.retained && !previous.retained) ||
      (incoming.retained === previous.retained && incoming.rowid >= previous.maxRowid);
    if (wins) {
      previous.retained = incoming.retained;
      previous.maxRowid = Math.max(previous.maxRowid, incoming.rowid);
      previous.entry.state = incoming.state;
      if (incoming.finishedAt !== undefined) previous.entry.finishedAt = incoming.finishedAt;
      else delete previous.entry.finishedAt;
    }
  };

  /** An open chat keeps all that a thread export reaches from it, the runs as well as their
   * conversations: the export follows these links both ways (`readThreadClosure`), and one that
   * is gone makes it partial. */
  const openLinked = () => {
    const linked = new Map<string, string[]>();
    const link = (from: string, to: string) => {
      const known = linked.get(from);
      if (known) known.push(to);
      else linked.set(from, [to]);
    };
    for (const pair of links) {
      const [id, source] = pair.map((name) => aliases.get(name) ?? name) as [string, string];
      link(id, source);
      link(source, id);
    }
    const pending = [...openRunIds];
    for (let id = pending.pop(); id !== undefined; id = pending.pop())
      for (const next of linked.get(id) ?? []) {
        if (openRunIds.has(next)) continue;
        add(next);
        pending.push(next);
      }
  };

  const sink = {
    addReference: add,
    addLink: (id: string, source: string) => {
      links.push([id, source]);
    },
    addAlias: (id: string, runId: string) => {
      aliases.set(id, runId);
      if (referencedRunIds.has(id)) add(runId, !openRunIds.has(id));
    },
    addRecord,
    setActive: (id: string, isActive: boolean) => {
      if (isActive) active.add(id);
      else active.delete(id);
    },
    setUncertain: (id: string, entry: InventoryUncertainOwner | null) => {
      if (entry) uncertainNativeOwners.set(id, entry);
      else uncertainNativeOwners.delete(id);
    },
    addNativeRunDir: (dir: string, watch: boolean) => {
      nativeRunDirs.add(dir);
      if (watch) nativeWatchRunDirs.add(dir);
    },
    addUnsettledDelivery: (hold: UnsettledDeliveryHold) => {
      unsettledDeliveries.set(hold.id, hold);
    },
  };

  return {
    records,
    referencedRunIds,
    nativeRunDirs,
    nativeWatchRunDirs,
    unsettledDeliveries,
    evictParamsMemo(sha: string) {
      memo.paramsBySha.delete(sha);
    },
    ingestRow(row: InventoryCommandRow, changed = false) {
      evaluateInventoryCommandRow(
        row,
        { retained, sql: store, blobsDir: store.paths.blobs, memo, changed },
        sink,
      );
    },
    ingestSlice(slice: {
      aliases: ReadonlyArray<[string, string]>;
      referencedRunIds: readonly string[];
      endedReferences: readonly string[];
      links: ReadonlyArray<[string, string]>;
      records: readonly InventoryCommandRecord[];
      activeCommandIds: readonly string[];
      nativeRunDirs: readonly string[];
      nativeWatchRunDirs: readonly string[];
      uncertainOwners: readonly InventoryUncertainOwner[];
      unsettledDeliveries: readonly UnsettledDeliveryHold[];
      parsedParams?: ReadonlyArray<[string, ParsedDependencies]>;
    }) {
      for (const [sha, parsed] of slice.parsedParams ?? []) {
        if (!memo.paramsBySha.has(sha) && memo.paramsBySha.size < 65_536) {
          memo.paramsBySha.set(sha, parsed);
        }
      }
      for (const [id, runId] of slice.aliases) aliases.set(id, runId);
      for (const ref of slice.referencedRunIds) add(ref);
      for (const ref of slice.endedReferences) add(ref, true);
      for (const link of slice.links) links.push(link);
      for (const entry of slice.records) addRecord(entry);
      for (const id of slice.activeCommandIds) active.add(id);
      for (const dir of slice.nativeRunDirs) nativeRunDirs.add(dir);
      for (const dir of slice.nativeWatchRunDirs) nativeWatchRunDirs.add(dir);
      for (const owner of slice.uncertainOwners) uncertainNativeOwners.set(owner.id, owner);
      for (const hold of slice.unsettledDeliveries) unsettledDeliveries.set(hold.id, hold);
    },
    finalizeOrder() {
      records.sort((a, b) => byRun.get(a.runId)!.firstRowid - byRun.get(b.runId)!.firstRowid);
      for (const id of [...referencedRunIds]) add(id, !openRunIds.has(id));
      openLinked();
    },
    nativeReferenceError: () =>
      [...uncertainNativeOwners.values()]
        .sort((a, b) => a.rowid - b.rowid)
        .map((entry) => entry.message)
        .join("; ") || null,
    hasActiveCommands: () => active.size > 0,
    refresh(id: string): UnsettledDeliveryHold | undefined {
      active.delete(id);
      uncertainNativeOwners.delete(id);
      unsettledDeliveries.delete(id);
      const row = store
        .prepare(
          `SELECT rowid AS retention_rowid,${INVENTORY_COMMAND_COLUMNS} FROM command WHERE id=?`,
        )
        .get(id) as InventoryCommandRow | undefined;
      if (!row) return undefined;
      if (retained(row.pid) && row.kind === "product" && row.runId && !byRun.has(row.runId)) {
        add(row.runId);
      }
      evaluateInventoryCommandRow(
        row,
        { retained, sql: store, blobsDir: store.paths.blobs, memo, changed: true },
        sink,
      );
      return unsettledDeliveries.get(id);
    },
  };
}

/** Indexed command reference inventory; `where === null` runs the unfiltered page oracle for equivalence tests. */
export async function commandRetentionReferences(
  store: EngineStore,
  retained: (pid: number) => boolean,
  referencedRunIds = new Set<string>(),
  signal?: AbortSignal,
  where: string | null = "indexed",
) {
  const accumulator = createCommandReferenceAccumulator(store, retained, referencedRunIds);
  if (where === null) {
    for await (const rows of retentionPages<InventoryCommandRow>(
      store,
      "command",
      INVENTORY_COMMAND_COLUMNS,
      signal,
    )) {
      for (const row of rows) {
        await yieldToAdmission();
        signal?.throwIfAborted();
        accumulator.ingestRow(row, false);
      }
    }
  } else {
    const memo = getStoreInventoryMemo(store);
    const allPids = (
      store.prepare("SELECT id FROM partition ORDER BY id").all() as Array<{ id: number }>
    ).map((row) => row.id);
    const retainedPids = allPids.filter((pid) => retained(pid));
    let cursor: RetentionInventoryCursor | null = {
      phase: "commands_live_product",
      before: null,
    };
    while (cursor !== null) {
      signal?.throwIfAborted();
      const slice = runRetentionInventorySlice(
        store,
        {
          storeId: store.storeId ?? null,
          blobsDir: store.paths.blobs,
          retainedPids,
          quarantinedPids: [],
          ignoreThreadIds: [],
          cursor,
        },
        memo,
      );
      accumulator.ingestSlice(slice);
      cursor = slice.nextCursor;
      await yieldToAdmission();
    }
  }
  accumulator.finalizeOrder();
  return accumulator;
}
