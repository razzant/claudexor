import { measureWork, processTiming } from "@claudexor/util";
import { unlinkSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { BlobFiles } from "./blob-files.js";
import { StoreCorruptError, StoreError } from "./errors.js";
import { STORE_WORKER_DATA_KEY, resolveStoreWorkerEntry } from "./flusher-protocol.js";
import type { EngineStore } from "./store.js";
import type { ThreadClosure } from "./thread-closure.js";
import type {
  RetentionInventorySliceInput,
  RetentionInventorySliceResult,
} from "./retention-inventory-slices.js";
import type {
  RunFileRows,
  RunFilesRead,
  RunFilesReader,
  RunFilesTarget,
} from "@claudexor/workspace";
import type { RepeatedRequestPage, StoredEventCursor } from "./accepted-copies.js";
import { cleanupUploadPart } from "./uploads.js";
// Static import: the worker module must be part of this module graph so the
// single-file daemon bundle embeds it (its self-start is inert on the main thread).
import "./maintenance-worker.js";

export interface MaintenanceWorkerData {
  [STORE_WORKER_DATA_KEY]: "maintenance";
  dbPath: string;
  clock: BigInt64Array;
  hooks?: MaintenanceWorkerHooks;
}

/** Test seams, inert unless set (the flusher's `FlusherHooks` precedent). */
export interface MaintenanceWorkerHooks {
  /** A closure read parks here inside its snapshot, once the snapshot is fixed and
   * before any closure row is read: slot 0 counts arrivals, and a read goes on once
   * slot 1 reaches its own arrival number. */
  closureBarrier?: SharedArrayBuffer;
}

/** Requests are a discriminated union: the importer (PR-D) adds its kind here
 * and a handler in the worker; nothing else changes. */
export type MaintenanceRequest =
  | { id: number; kind: "integrity_check" }
  | { id: number; kind: "vacuum_into"; target: string }
  | {
      id: number;
      kind: "sweep_candidates";
      blobsDir: string;
      uploadsDir: string;
      /** Files whose mtime is at or after this epoch-ms instant are left alone. */
      olderThanMs: number;
    }
  | {
      id: number;
      kind: "thread_closure";
      threadId: string;
      /** The store the snapshot must prove it reads. */
      storeId: string | null;
    }
  | {
      id: number;
      kind: "retention_inventory_step";
      input: RetentionInventorySliceInput;
    }
  | { id: number; kind: "run_files_step"; read: RunFilesRead; runs: readonly RunFilesTarget[] }
  | { id: number; kind: "repeated_requests_step"; blobsDir: string; after: StoredEventCursor };

export interface IntegrityReport {
  ok: boolean;
  problems: string[];
  durationMs: number;
}

export interface ExportReport {
  target: string;
  bytes: number;
  durationMs: number;
}

/** What the worker enumerates (R5_AMENDMENTS A4/C2); the decision is made on main. */
export type SweepCandidate =
  | { kind: "blob"; path: string; sha: string }
  | { kind: "part"; path: string; uploadId: string }
  | { kind: "tmp"; path: string };

export interface SweepCandidates {
  scanned: number;
  keptYoung: number;
  keptOwned: number;
  candidates: SweepCandidate[];
  durationMs: number;
}

export interface SweepReport extends Omit<SweepCandidates, "candidates"> {
  removedBlobs: string[];
  removedTemps: string[];
  removedParts: string[];
  keptBlobs: string[];
  keptParts: string[];
  decisionMs: number;
}

export type MaintenanceResponse =
  | {
      id: number;
      ok: true;
      result:
        | IntegrityReport
        | ExportReport
        | SweepCandidates
        | ThreadClosure
        | RetentionInventorySliceResult
        | Array<RunFileRows[RunFilesRead]>
        | RepeatedRequestPage
        | null;
    }
  | { id: number; ok: false; error: string; code?: "store_corrupt" };

export interface MaintenanceControllerOptions {
  workerEntry?: string;
  log?: (line: string) => void;
  /** Epoch ms of this process's start: the sweep's deterministic age bound. */
  processStartedAt?: number;
  /** The store's blob owner (one per store: it holds the unref generations). */
  blobs?: BlobFiles;
  hooks?: MaintenanceWorkerHooks;
}

interface Pending {
  request: MaintenanceRequest;
  resolve: (value: never) => void;
  reject: (error: unknown) => void;
}

/**
 * Maintenance (SYNTHESIS_R5 §2, §6.5, §7 p.6; R5_AMENDMENTS A4, C2, C9):
 * long operations that must not touch the flusher's pass — `integrity_check`
 * after admission and on request, `VACUUM INTO` export, and the orphan sweep.
 * The worker owns a separate read-only connection, never shares a thread or
 * connection with the flusher, never writes a row, and only ENUMERATES sweep
 * candidates older than the process start; every removal is decided on the
 * main thread through the one owner-generation unlink rule (C10). Its snapshot
 * also answers a thread's closure for an export's observation; every decision
 * reads the closure again on the writer, inside the deciding transaction. The
 * files of retained runs are read here on the same terms: rows out, no verdict.
 */
export class MaintenanceController {
  private readonly entry: string;
  private readonly processStartedAt: number;
  private readonly blobs: BlobFiles;
  private worker: Worker | null = null;
  private readonly clock = new BigInt64Array(
    new SharedArrayBuffer(2 * BigInt64Array.BYTES_PER_ELEMENT),
  );
  private readonly queue: Pending[] = [];
  private inFlight: Pending | null = null;
  private nextId = 1;
  private closing = false;

  constructor(
    private readonly store: EngineStore,
    private readonly options: MaintenanceControllerOptions = {},
  ) {
    this.entry =
      options.workerEntry ?? resolveStoreWorkerEntry(import.meta.url, "maintenance-worker.js");
    this.processStartedAt =
      options.processStartedAt ?? Date.now() - Math.round(process.uptime() * 1000);
    this.blobs = options.blobs ?? new BlobFiles(store);
  }

  /** `PRAGMA integrity_check` on the worker; the verdict becomes the `integrity` fact. */
  async integrityCheck(): Promise<IntegrityReport> {
    const report = await this.run<IntegrityReport>({ id: 0, kind: "integrity_check" });
    this.store.recordIntegrity(report.ok ? "ok" : "failed", report.problems.join("; "));
    return report;
  }

  /** `VACUUM INTO target`: a consistent snapshot copy, written by the worker. */
  exportTo(target: string): Promise<ExportReport> {
    return this.run<ExportReport>({ id: 0, kind: "vacuum_into", target });
  }

  /**
   * The thread's closure as one read-only snapshot holds it, read on the worker so
   * the writer's thread stays free. An observation only: retirement reads it again
   * inside its own transaction. `signal` ends the caller's wait alone. A read the
   * worker has not taken leaves the queue; one it has taken keeps the worker until
   * it ends, and its answer is dropped.
   */
  threadClosure(threadId: string, signal?: AbortSignal): Promise<ThreadClosure | null> {
    return this.run<ThreadClosure | null>(
      { id: 0, kind: "thread_closure", threadId, storeId: this.store.storeId ?? null },
      signal,
    );
  }

  /** One bounded autocommit page of cold retention inventory on the read-only worker. */
  retentionInventoryStep(
    input: RetentionInventorySliceInput,
    signal?: AbortSignal,
  ): Promise<RetentionInventorySliceResult> {
    return this.run<RetentionInventorySliceResult>(
      { id: 0, kind: "retention_inventory_step", input },
      signal,
    );
  }

  /** One bounded page of retained-run files: facts for a retention pass, which decides. */
  readonly runFiles: RunFilesReader = (read, runs, signal) =>
    this.run({ id: 0, kind: "run_files_step", read, runs }, signal);

  /** One bounded page of stored acceptances that repeat a request their command still owns. */
  readonly repeatedRequests = (after: StoredEventCursor): Promise<RepeatedRequestPage> =>
    this.run({ id: 0, kind: "repeated_requests_step", blobsDir: this.store.paths.blobs, after });

  /** The worker's candidate list for files older than the process start (test seam). */
  sweepCandidates(): Promise<SweepCandidates> {
    return this.run<SweepCandidates>({
      id: 0,
      kind: "sweep_candidates",
      blobsDir: this.store.paths.blobs,
      uploadsDir: this.store.paths.uploads,
      olderThanMs: this.processStartedAt,
    });
  }

  /**
   * Enumerate on the worker, decide on main: a blob goes through `gc(sha)`
   * (barrier + synchronous owner recheck); a `.part` stays while its upload
   * is open/uploaded/finalizing or its publish obligation is open, goes when
   * the upload is published and unobligated, and — with no `upload` row —
   * goes only through the owner-generation unlink rule (a barrier covering the
   * latest change of its row still shows no row, C10); a `.tmp` older than
   * the process start goes at once.
   */
  async sweepOrphans(): Promise<SweepReport> {
    const listed = await this.sweepCandidates();
    const started = performance.now();
    const report: SweepReport = {
      scanned: listed.scanned,
      keptYoung: listed.keptYoung,
      keptOwned: listed.keptOwned,
      durationMs: listed.durationMs,
      removedBlobs: [],
      removedTemps: [],
      removedParts: [],
      keptBlobs: [],
      keptParts: [],
      decisionMs: 0,
    };
    for (const candidate of listed.candidates) {
      if (candidate.kind === "tmp") {
        unlinkTolerant(candidate.path);
        report.removedTemps.push(candidate.path);
        continue;
      }
      if (candidate.kind === "blob") {
        const outcome = await this.blobs.gc(candidate.sha);
        (outcome === "removed" ? report.removedBlobs : report.keptBlobs).push(candidate.sha);
        continue;
      }
      const decision = await cleanupUploadPart(this.store, candidate.uploadId, candidate.path);
      (decision === "removed" ? report.removedParts : report.keptParts).push(candidate.path);
    }
    if (report.removedTemps.length > 0 || report.removedParts.length > 0) {
      this.store.registerExternal(this.store.paths.uploads);
      this.store.registerExternal(this.store.paths.blobs);
    }
    report.decisionMs = performance.now() - started;
    return report;
  }

  async stop(): Promise<void> {
    this.closing = true;
    const failure = new StoreError("store_closed", 503, false, "engine store is closing");
    for (const pending of this.queue.splice(0)) pending.reject(failure);
    this.inFlight?.reject(failure);
    this.inFlight = null;
    const worker = this.worker;
    this.worker = null;
    if (worker) await worker.terminate();
  }

  private run<T>(request: MaintenanceRequest, signal?: AbortSignal): Promise<T> {
    if (this.closing) {
      return Promise.reject(new StoreError("store_closed", 503, false, "engine store is closing"));
    }
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
      const leave = () => {
        const queued = this.queue.indexOf(pending);
        if (queued >= 0) this.queue.splice(queued, 1);
        reject(signal!.reason);
      };
      const settled = () => signal?.removeEventListener("abort", leave);
      const pending: Pending = {
        request: { ...request, id: this.nextId++ },
        resolve: (value) => {
          settled();
          resolve(value);
        },
        reject: (error) => {
          settled();
          reject(error);
        },
      };
      signal?.addEventListener("abort", leave, { once: true });
      this.queue.push(pending);
      this.pump();
    });
  }

  private pump(): void {
    while (!this.inFlight && this.queue.length && !this.closing) {
      const pending = this.queue.shift()!;
      this.inFlight = pending;
      try {
        const worker = this.ensureWorker();
        processTiming.trackMaintenance(this.clock, pending.request.kind);
        worker.postMessage(pending.request);
      } catch (error) {
        // Startup or structured clone failed. No reply will release this slot.
        processTiming.finishMaintenance(this.clock);
        this.inFlight = null;
        pending.reject(error);
      }
    }
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const data: MaintenanceWorkerData = {
      [STORE_WORKER_DATA_KEY]: "maintenance",
      dbPath: this.store.paths.database,
      clock: this.clock,
      ...(this.options.hooks ? { hooks: this.options.hooks } : {}),
    };
    const worker = new Worker(this.entry, {
      workerData: data,
      name: "claudexor-store-maintenance",
    });
    this.worker = worker;
    worker.on("message", (response: MaintenanceResponse) => {
      const current = this.inFlight;
      if (!current || current.request.id !== response.id) return;
      processTiming.finishMaintenance(this.clock);
      this.inFlight = null;
      if (response.ok) current.resolve(response.result as never);
      else {
        const error =
          response.code === "store_corrupt"
            ? new StoreCorruptError(response.error)
            : new StoreError("store_maintenance_failed", 503, true, response.error);
        current.reject(this.store.failure(error, "maintenance worker"));
      }
      this.pump();
    });
    worker.on("error", (error) => {
      if (this.worker !== worker || this.closing) return;
      const failure = this.store.failure(error, "maintenance worker");
      if (failure instanceof StoreCorruptError) {
        this.inFlight?.reject(failure);
        this.inFlight = null;
      }
      this.options.log?.(`store maintenance worker error: ${error.message}`);
    });
    worker.on("exit", (code) => {
      processTiming.finishMaintenance(this.clock);
      if (this.worker !== worker) return;
      this.worker = null;
      if (this.closing) return;
      const failure = new StoreError(
        "store_maintenance_unavailable",
        503,
        true,
        `the maintenance worker exited with code ${code}`,
      );
      this.inFlight?.reject(failure);
      this.inFlight = null;
      // The next request spawns a fresh worker; queued requests continue on it.
      this.pump();
    });
    return worker;
  }
}

function unlinkTolerant(path: string): void {
  try {
    measureWork({ operation: "store.unlink", site: "maintenance" }, () => unlinkSync(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
