import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StatementSync } from "node:sqlite";
import {
  isTerminalLifecycle,
  RecordedControlRunStartRequest,
  RunLifecycle,
  type ContinuationSources,
} from "@claudexor/schema";
import { readContinuationSources } from "@claudexor/workspace";
import { sha256Hex } from "./blob-files.js";
import { StoreError } from "./errors.js";
import { SERVED_PIDS_SQL } from "./generations.js";
import type { RetentionInventoryCursor } from "./retention-inventory-slices.js";

export interface InventorySqlReader {
  prepare(sql: string): Pick<StatementSync, "get" | "all">;
}

const Dependencies = RecordedControlRunStartRequest.pick({
  continueFrom: true,
  retryOf: true,
  planRef: true,
  planRunId: true,
}).strip();

type ParsedDependencies = ReturnType<typeof Dependencies.parse>;
export type { ParsedDependencies };

const MEMO_CAP = 65_536;
const SLICE_BUDGET_MS = 50;
const COMMAND_PAGE_LIMIT = 200;
const PARTITION_WINDOW_LIMIT = 1_000;

export interface RetentionInventoryMemo {
  readonly paramsBySha: Map<string, ParsedDependencies>;
  readonly continuationsByRunDir: Map<string, ContinuationSources>;
}

export function createRetentionInventoryMemo(): RetentionInventoryMemo {
  return {
    paramsBySha: new Map(),
    continuationsByRunDir: new Map(),
  };
}

function memoSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MEMO_CAP) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export interface UnsettledDeliveryHold {
  id: string;
  pid: number;
  operation: string;
  scopeRoot: string | null;
}

export interface InventoryCommandRecord {
  runId: string;
  state: string;
  finishedAt?: string;
  retained: boolean;
  rowid: number;
}

export interface InventoryUncertainOwner {
  id: string;
  rowid: number;
  message: string;
}

export interface InventoryCommandRow {
  retention_rowid: number | bigint;
  id: string;
  pid: number;
  kind: string;
  operation: string;
  scope_root: string | null;
  runId: string | null;
  runDir: string | null;
  state: string;
  finishedAt: string | null;
  continue_from: string | null;
  delegated_from: string | null;
  created_at: string;
  params_sha: string;
}

export interface InventoryCommandSink {
  /** `ended`: named only as what a finished run went on from. */
  addReference: (id: string | null | undefined, ended?: boolean) => void;
  /** A run that went on from another or was delegated by it. */
  addLink: (id: string, source: string) => void;
  addAlias: (id: string, runId: string) => void;
  addRecord: (entry: InventoryCommandRecord) => void;
  setActive: (id: string, active: boolean) => void;
  setUncertain: (id: string, entry: InventoryUncertainOwner | null) => void;
  addNativeRunDir: (dir: string, watch: boolean) => void;
  addUnsettledDelivery: (hold: UnsettledDeliveryHold) => void;
  addParsedParams?: (sha: string, parsed: ParsedDependencies) => void;
}

export const INVENTORY_COMMAND_COLUMNS =
  "id,pid,kind,operation,scope_root,run_id AS runId,run_dir AS runDir,state,finished_at AS finishedAt,continue_from,delegated_from,created_at,params_sha";

export const INVENTORY_LIVE_PRODUCT_FIRST_SQL = `SELECT rowid AS retention_rowid,${INVENTORY_COMMAND_COLUMNS}
  FROM command INDEXED BY command_list
  WHERE live = 1 AND kind = 'product'
  ORDER BY created_at DESC, id DESC LIMIT ?1`;

export const INVENTORY_LIVE_PRODUCT_NEXT_SQL = `SELECT rowid AS retention_rowid,${INVENTORY_COMMAND_COLUMNS}
  FROM command INDEXED BY command_list
  WHERE live = 1 AND kind = 'product' AND (created_at, id) < (?1, ?2)
  ORDER BY created_at DESC, id DESC LIMIT ?3`;

export const INVENTORY_LIVE_DELIVERY_SQL = `SELECT rowid AS retention_rowid,${INVENTORY_COMMAND_COLUMNS}
  FROM command INDEXED BY command_active
  WHERE live = 1 AND state IN ('queued','running') AND state = ?1 AND kind = 'delivery'
    AND (pid > ?2 OR (pid = ?2 AND rowid > ?3))
  ORDER BY pid, rowid LIMIT ?4`;

export const INVENTORY_NONLIVE_PARTITION_SQL = `SELECT * FROM (
  SELECT rowid AS retention_rowid,${INVENTORY_COMMAND_COLUMNS}
  FROM command INDEXED BY command_partition
  WHERE pid = ?1 AND rowid > ?2
  ORDER BY rowid LIMIT ?3
)`;

function readBlobVerified(sql: InventorySqlReader, blobsDir: string, sha256: string): Buffer {
  const row = sql.prepare("SELECT size, inline FROM blob WHERE sha256 = ?").get(sha256) as
    { size: number | bigint; inline: Uint8Array | null } | undefined;
  if (!row) throw new StoreError("blob_not_found", 404, false, `no blob ${sha256}`);
  let bytes: Buffer;
  if (row.inline) {
    bytes = Buffer.from(row.inline);
  } else {
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      throw new StoreError("blob_digest_mismatch", 409, false, "blob digest is not a hex sha256");
    }
    try {
      bytes = readFileSync(join(blobsDir, sha256));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new StoreError("blob_unavailable", 409, false, `blob file ${sha256} is missing`);
      }
      throw error;
    }
  }
  if (bytes.byteLength !== Number(row.size) || sha256Hex(bytes) !== sha256) {
    throw new StoreError(
      "blob_digest_mismatch",
      409,
      false,
      `blob ${sha256} does not match its digest`,
    );
  }
  return bytes;
}

export function evaluateInventoryCommandRow(
  row: InventoryCommandRow,
  context: {
    retained: (pid: number) => boolean;
    sql: InventorySqlReader;
    blobsDir: string;
    memo: RetentionInventoryMemo;
    changed: boolean;
  },
  sink: InventoryCommandSink,
): void {
  try {
    const rowid = Number(row.retention_rowid);
    if (!context.retained(row.pid)) {
      if (row.kind === "product" && isTerminalLifecycle(row.state) && row.runId) {
        sink.addRecord({
          runId: row.runId,
          state: row.state,
          finishedAt: row.finishedAt ?? undefined,
          retained: false,
          rowid,
        });
      }
      return;
    }
    if (row.kind === "delivery") {
      if (row.operation === "delivery.run.message" || isTerminalLifecycle(row.state)) return;
      sink.addUnsettledDelivery({
        id: row.id,
        pid: row.pid,
        operation: row.operation,
        scopeRoot: row.scope_root,
      });
      return;
    }
    if (row.kind !== "product") return;
    const terminal = isTerminalLifecycle(row.state);
    sink.setActive(row.id, !terminal);
    if (!RunLifecycle.safeParse(row.state).success) {
      sink.setUncertain(row.id, {
        id: row.id,
        rowid,
        message: `native ownership unknown for command ${row.id} in partition ${row.pid}: ${row.state}, run directory ${row.runDir ?? "unbound"}`,
      });
    } else {
      sink.setUncertain(row.id, null);
    }
    if (row.runDir) {
      sink.addNativeRunDir(row.runDir, !terminal || context.changed);
      let sources =
        terminal && !context.changed
          ? context.memo.continuationsByRunDir.get(row.runDir)
          : undefined;
      if (sources && sources.length > 0 && existsSync(join(row.runDir, "tombstone.yaml"))) {
        sources = [];
        memoSet(context.memo.continuationsByRunDir, row.runDir, sources);
      }
      if (!sources) {
        sources = existsSync(join(row.runDir, "tombstone.yaml"))
          ? []
          : readContinuationSources(row.runDir, { strict: true });
        if (terminal) memoSet(context.memo.continuationsByRunDir, row.runDir, sources);
      }
      for (const source of sources) sink.addReference(source.runId, terminal);
    }
    let params = context.memo.paramsBySha.get(row.params_sha);
    if (!params) {
      const bytes = readBlobVerified(context.sql, context.blobsDir, row.params_sha);
      params = Dependencies.parse(JSON.parse(bytes.toString("utf8")));
      memoSet(context.memo.paramsBySha, row.params_sha, params);
      sink.addParsedParams?.(row.params_sha, params);
    }
    if ((params.continueFrom ?? null) !== row.continue_from) {
      throw new Error(`command ${row.id} retention predecessor disagrees`);
    }
    for (const ref of [
      row.continue_from,
      params.retryOf,
      params.planRef?.runId,
      params.planRunId,
    ]) {
      sink.addReference(ref, terminal);
    }
    for (const source of [row.continue_from, row.delegated_from])
      if (source) sink.addLink(row.id, source);
    if (row.runId !== null) {
      sink.addAlias(row.id, row.runId);
      sink.addRecord({
        runId: row.runId,
        state: row.state,
        finishedAt: row.finishedAt ?? undefined,
        retained: true,
        rowid,
      });
    }
  } catch (error) {
    throw new Error(
      `retention command ${row.id} in partition ${row.pid}, params ${row.params_sha}: ${String(error)}`,
      { cause: error },
    );
  }
}

export function runCommandInventoryPhase(
  sql: InventorySqlReader,
  blobsDir: string,
  retained: (pid: number) => boolean,
  cursor: Exclude<RetentionInventoryCursor, { phase: "interactions" | "threads" | "deferred" }>,
  memo: RetentionInventoryMemo,
  sink: InventoryCommandSink,
  started: number,
): RetentionInventoryCursor | null {
  const nonServedPids = () =>
    (
      sql
        .prepare(`SELECT id FROM partition WHERE id NOT IN (${SERVED_PIDS_SQL}) ORDER BY id`)
        .all() as unknown as Array<{ id: number }>
    ).map((row) => row.id);

  if (cursor.phase === "commands_live_product") {
    const rows = (cursor.before === null
      ? sql.prepare(INVENTORY_LIVE_PRODUCT_FIRST_SQL).all(COMMAND_PAGE_LIMIT)
      : sql
          .prepare(INVENTORY_LIVE_PRODUCT_NEXT_SQL)
          .all(
            cursor.before[0],
            cursor.before[1],
            COMMAND_PAGE_LIMIT,
          )) as unknown as InventoryCommandRow[];
    let processed = 0;
    let lastKey: [string, string] | null = cursor.before;
    for (const row of rows) {
      evaluateInventoryCommandRow(row, { retained, sql, blobsDir, memo, changed: false }, sink);
      lastKey = [row.created_at, row.id];
      processed += 1;
      if (performance.now() - started >= SLICE_BUDGET_MS) break;
    }
    return processed === rows.length && rows.length < COMMAND_PAGE_LIMIT
      ? { phase: "commands_live_delivery", stateIndex: 0, afterPid: 0, afterRowid: 0 }
      : { phase: "commands_live_product", before: lastKey };
  }

  if (cursor.phase === "commands_live_delivery") {
    const states = ["queued", "running"] as const;
    const state = states[cursor.stateIndex];
    if (!state) {
      const pids = nonServedPids();
      return pids.length === 0
        ? null
        : { phase: "commands_nonlive_partitions", pids, pidIndex: 0, afterRowid: 0 };
    }
    const rows = sql
      .prepare(INVENTORY_LIVE_DELIVERY_SQL)
      .all(
        state,
        cursor.afterPid,
        cursor.afterRowid,
        COMMAND_PAGE_LIMIT,
      ) as unknown as InventoryCommandRow[];
    for (const row of rows) {
      evaluateInventoryCommandRow(row, { retained, sql, blobsDir, memo, changed: false }, sink);
    }
    if (rows.length < COMMAND_PAGE_LIMIT) {
      const nextState = cursor.stateIndex + 1;
      if (nextState >= states.length) {
        const pids = nonServedPids();
        return pids.length === 0
          ? null
          : { phase: "commands_nonlive_partitions", pids, pidIndex: 0, afterRowid: 0 };
      }
      return { phase: "commands_live_delivery", stateIndex: nextState, afterPid: 0, afterRowid: 0 };
    }
    const last = rows[rows.length - 1]!;
    return {
      phase: "commands_live_delivery",
      stateIndex: cursor.stateIndex,
      afterPid: last.pid,
      afterRowid: Number(last.retention_rowid),
    };
  }

  const pid = cursor.pids[cursor.pidIndex];
  if (pid === undefined) return null;
  const windowRows = sql
    .prepare(INVENTORY_NONLIVE_PARTITION_SQL)
    .all(pid, cursor.afterRowid, PARTITION_WINDOW_LIMIT) as unknown as InventoryCommandRow[];
  const maxRowid =
    windowRows.length > 0 ? Number(windowRows[windowRows.length - 1]!.retention_rowid) : 0;
  const actedRows =
    windowRows.length === 0
      ? []
      : (sql
          .prepare(
            `SELECT rowid AS retention_rowid,${INVENTORY_COMMAND_COLUMNS}
             FROM command INDEXED BY command_partition
             WHERE pid = ?1 AND rowid > ?2 AND rowid <= ?3
               AND live = 0 AND kind IN ('product','delivery')
             ORDER BY rowid`,
          )
          .all(pid, cursor.afterRowid, maxRowid) as unknown as InventoryCommandRow[]);
  let processedRowid = maxRowid;
  let stoppedEarly = false;
  for (let i = 0; i < actedRows.length; i++) {
    const row = actedRows[i]!;
    evaluateInventoryCommandRow(row, { retained, sql, blobsDir, memo, changed: false }, sink);
    if (i + 1 < actedRows.length && performance.now() - started >= SLICE_BUDGET_MS) {
      processedRowid = Number(row.retention_rowid);
      stoppedEarly = true;
      break;
    }
  }
  if (!stoppedEarly && windowRows.length < PARTITION_WINDOW_LIMIT) {
    const nextPidIndex = cursor.pidIndex + 1;
    return nextPidIndex >= cursor.pids.length
      ? null
      : {
          phase: "commands_nonlive_partitions",
          pids: cursor.pids,
          pidIndex: nextPidIndex,
          afterRowid: 0,
        };
  }
  return {
    phase: "commands_nonlive_partitions",
    pids: cursor.pids,
    pidIndex: cursor.pidIndex,
    afterRowid: processedRowid,
  };
}
