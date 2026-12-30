import { lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { isMainThread, parentPort, workerData, type MessagePort } from "node:worker_threads";
import { readRunFilesPage } from "@claudexor/workspace";
import { readRepeatedRequests } from "./accepted-copies.js";
import { BLOB_OWNER_PREDICATE } from "./blob-files.js";
import { mapStoreError, sqlitePrimaryCode, StoreCorruptError } from "./errors.js";
import { STORE_WORKER_DATA_KEY } from "./flusher-protocol.js";
import { loadEngineRuntime } from "./runtime.js";
import { runLegacyImport } from "./importer.js";
import { discoverLegacyPartitions } from "./import-discovery.js";
import type { LegacyImportWorkerData } from "./import-worker.js";
import { readThreadClosure, type ThreadClosure } from "./thread-closure.js";
import {
  createRetentionInventoryMemo,
  runRetentionInventorySlice,
  SLICE_BUDGET_MS,
} from "./retention-inventory-slices.js";
import type {
  ExportReport,
  IntegrityReport,
  MaintenanceRequest,
  MaintenanceResponse,
  MaintenanceWorkerData,
  SweepCandidate,
  SweepCandidates,
} from "./maintenance.js";

const BLOB_NAME = /^[0-9a-f]{64}$/;
const PART_NAME = /^(.+)\.part$/;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/** Read-only snapshot pre-filter: a blob file is owned only when a reverse
 * index or an open publish obligation points at it (A3/A4). A bare `blob`
 * row is NOT an owner — the file and its row go together through the C10 loop. */
const SWEEP_OWNER_SQL = `SELECT (${BLOB_OWNER_PREDICATE}) AS owned`;

function integrityCheck(db: DatabaseSync): IntegrityReport {
  const started = performance.now();
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
    const problems = rows.map((row) => row.integrity_check).filter((text) => text !== "ok");
    return {
      ok: rows.length === 1 && problems.length === 0,
      problems,
      durationMs: performance.now() - started,
    };
  } catch (error) {
    // A malformed page can abort the check itself: that IS the failed verdict.
    const primary = sqlitePrimaryCode(error);
    if (primary !== SQLITE_CORRUPT && primary !== SQLITE_NOTADB) throw error;
    return {
      ok: false,
      problems: [error instanceof Error ? error.message : String(error)],
      durationMs: performance.now() - started,
    };
  }
}

function vacuumInto(db: DatabaseSync, target: string): ExportReport {
  const started = performance.now();
  db.prepare("VACUUM INTO ?").run(target);
  return { target, bytes: statSync(target).size, durationMs: performance.now() - started };
}

/** Enumerate files older than the process start that no row in this snapshot owns. Decisions happen on main. */
function sweepCandidates(
  db: DatabaseSync,
  request: Extract<MaintenanceRequest, { kind: "sweep_candidates" }>,
): SweepCandidates {
  const started = performance.now();
  const owned = db.prepare(SWEEP_OWNER_SQL);
  const result: SweepCandidates = {
    scanned: 0,
    keptYoung: 0,
    keptOwned: 0,
    candidates: [],
    durationMs: 0,
  };
  const entries = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  const oldRegularFile = (path: string): boolean => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) return false;
    if (stat.mtimeMs >= request.olderThanMs) {
      result.keptYoung += 1;
      return false;
    }
    return true;
  };
  const push = (candidate: SweepCandidate): void => void result.candidates.push(candidate);
  for (const name of entries(request.blobsDir)) {
    result.scanned += 1;
    const path = join(request.blobsDir, name);
    if (name.endsWith(".tmp")) {
      if (oldRegularFile(path)) push({ kind: "tmp", path });
      continue;
    }
    if (!BLOB_NAME.test(name) || !oldRegularFile(path)) continue;
    if (Number((owned.get(name) as { owned: number | bigint }).owned) === 1) {
      result.keptOwned += 1;
      continue;
    }
    push({ kind: "blob", path, sha: name });
  }
  for (const name of entries(request.uploadsDir)) {
    result.scanned += 1;
    const path = join(request.uploadsDir, name);
    if (name.endsWith(".tmp")) {
      if (oldRegularFile(path)) push({ kind: "tmp", path });
      continue;
    }
    const part = PART_NAME.exec(name);
    if (!part || !oldRegularFile(path)) continue;
    push({ kind: "part", path, uploadId: part[1]! });
  }
  result.durationMs = performance.now() - started;
  return result;
}

/**
 * One thread's closure in one read-only snapshot. Its first read fixes the snapshot
 * and proves which store it is; every closure row then comes from that snapshot, so
 * no commit in between can tear it. It writes nothing and always ends here, so the
 * WAL is never held past this request.
 */
function threadClosure(
  db: DatabaseSync,
  prepare: (sql: string) => StatementSync,
  request: Extract<MaintenanceRequest, { kind: "thread_closure" }>,
  barrier: SharedArrayBuffer | undefined,
): ThreadClosure | null {
  db.exec("BEGIN");
  try {
    const identity = prepare("SELECT value FROM meta WHERE key='store_id'").get() as
      { value: string } | undefined;
    if ((identity?.value ?? null) !== request.storeId)
      throw new Error("the maintenance snapshot does not read this engine store");
    if (barrier) parkAtBarrier(barrier);
    return readThreadClosure({ prepare, storeId: request.storeId ?? undefined }, request.threadId);
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

/** Test seam (`MaintenanceWorkerHooks.closureBarrier`): wait for this arrival's release. */
function parkAtBarrier(buffer: SharedArrayBuffer): void {
  const slots = new Int32Array(buffer);
  const arrival = Atomics.add(slots, 0, 1) + 1;
  Atomics.notify(slots, 0);
  for (let released = Atomics.load(slots, 1); released < arrival; released = Atomics.load(slots, 1))
    Atomics.wait(slots, 1, released);
}

/** `node:sqlite` is imported lazily: the daemon package must load on a Node without it. */
export async function runMaintenanceWorker(
  port: MessagePort,
  data: MaintenanceWorkerData,
): Promise<void> {
  const { sqlite } = await loadEngineRuntime();
  const db: DatabaseSync = new sqlite.DatabaseSync(data.dbPath, { readOnly: true, timeout: 0 });
  // Cached per SQL text for the connection's life, as the writer caches its own.
  const statements = new Map<string, StatementSync>();
  const prepare = (sql: string): StatementSync => {
    let statement = statements.get(sql);
    if (!statement) statements.set(sql, (statement = db.prepare(sql)));
    return statement;
  };
  const inventoryMemo = createRetentionInventoryMemo();
  port.on("message", (request: MaintenanceRequest) => {
    let response: MaintenanceResponse;
    Atomics.store(data.clock, 0, process.hrtime.bigint());
    try {
      switch (request.kind) {
        case "integrity_check":
          response = { id: request.id, ok: true, result: integrityCheck(db) };
          break;
        case "vacuum_into":
          response = { id: request.id, ok: true, result: vacuumInto(db, request.target) };
          break;
        case "sweep_candidates":
          response = { id: request.id, ok: true, result: sweepCandidates(db, request) };
          break;
        case "thread_closure":
          response = {
            id: request.id,
            ok: true,
            result: threadClosure(db, prepare, request, data.hooks?.closureBarrier),
          };
          break;
        case "retention_inventory_step":
          response = {
            id: request.id,
            ok: true,
            result: runRetentionInventorySlice({ prepare }, request.input, inventoryMemo),
          };
          break;
        case "run_files_step":
          response = {
            id: request.id,
            ok: true,
            result: readRunFilesPage(request.read, request.runs, SLICE_BUDGET_MS),
          };
          break;
        case "repeated_requests_step":
          response = {
            id: request.id,
            ok: true,
            result: readRepeatedRequests(
              { prepare },
              request.blobsDir,
              request.after,
              SLICE_BUDGET_MS,
            ),
          };
          break;
      }
    } catch (error) {
      const mapped = mapStoreError(error, "maintenance worker");
      response = {
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        ...(mapped instanceof StoreCorruptError ? { code: "store_corrupt" as const } : {}),
      };
    } finally {
      Atomics.store(data.clock, 1, process.hrtime.bigint());
    }
    port.postMessage(response);
  });
}

const spawnData = workerData as
  Partial<MaintenanceWorkerData & LegacyImportWorkerData> | null | undefined;
if (!isMainThread && parentPort && spawnData?.[STORE_WORKER_DATA_KEY] === "maintenance") {
  const port = parentPort;
  const task = spawnData.import
    ? Promise.resolve()
        .then(() =>
          runLegacyImport({
            ...spawnData.import!,
            partitions:
              spawnData.import!.partitions ??
              discoverLegacyPartitions(spawnData.import!.journalRoot),
            onProgress: (progress) => port.postMessage({ type: "progress", progress }),
          }),
        )
        .then((receipt) => {
          port.postMessage({ type: "imported", receipt });
          port.close();
        })
    : runMaintenanceWorker(port, spawnData as MaintenanceWorkerData);
  void task.catch((error: unknown) => {
    if (spawnData.import) {
      const failure = error as { code?: string; status?: number; retryable?: boolean };
      port.postMessage({
        type: "import_failed",
        error: {
          message: String(error),
          code: failure.code,
          status: failure.status,
          retryable: failure.retryable,
        },
      });
      port.close();
      return;
    }
    throw error;
  });
}
