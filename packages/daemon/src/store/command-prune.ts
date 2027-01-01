import { existsSync } from "node:fs";
import { join } from "node:path";
import { measureWork, processTiming } from "@claudexor/util";
import {
  RETAINED_ENVELOPE_POINTER,
  holdsRetainedSources,
  retainedEnvelopeOfRun,
} from "@claudexor/workspace";
import type { BlobFiles } from "./blob-files.js";
import { deleteTargetIdempotencyInTx } from "./idempotency.js";
import { requireTransaction, runMutation, type SqlWriteContext } from "./mutation.js";
import {
  COMMAND_RETENTION_BATCH,
  INITIAL_MODEL_RECEIPT_CURSOR,
  INITIAL_MODEL_UPLOAD_CURSOR,
  isInitialModelReceiptCursor,
  isInitialModelUploadCursor,
  commandRetentionCandidates,
  deleteEventKeysInTx,
  modelReceiptCandidates,
  pruneModelUploads,
  terminalCommandCount,
  type ModelReceiptCursor,
  type ModelUploadCursor,
} from "./retention.js";
import { RETENTION_AGE_REVISIT_MS } from "./retention-pages.js";
import { StartClaimPruner } from "./start-claim-retention.js";
import type { EngineStore } from "./store.js";
import { collectReleasedBodies } from "./event-store.js";
import { dropResourceUsesInTx } from "./resource-uses.js";

export const PRUNE_HISTORY_BUDGET_MS = 25;
const MODEL_RECEIPT_SLICE = 25;
const MODEL_RECEIPT_MAX = 100;
const MODEL_UPLOAD_SLICE = 50;
const MODEL_UPLOAD_MAX = 200;
const MODEL_SLICE_ROUNDS = 4;

type Phase = "product" | "receipts" | "uploads" | "events" | "claims";

/** Split the elapsed sample by phase, including SQL and accumulating repeated slices. */
function measurePruneSync<T>(body: (enter: (phase: Phase) => void) => T): T {
  const phases = { product: 0, receipts: 0, uploads: 0, events: 0, claims: 0 };
  const start = performance.now();
  let since = start;
  let phase: Phase = "product";
  const enter = (next: Phase) => {
    const now = performance.now();
    phases[phase] += now - since;
    since = now;
    phase = next;
  };
  try {
    return body(enter);
  } finally {
    enter(phase);
    processTiming.recordSync("prune.terminal", since - start, { phasesMs: phases });
  }
}

type PruneRow = {
  id: string;
  pid: number;
  run_id: string | null;
  scope_root: string | null;
  params_sha: string;
  result_sha: string | null;
};

/** Remove decisions and their bindings/events atomically; conversation turns
 * remain retained and therefore keep their independent turn bindings. Return
 * released digests for the caller's final, pre-COMMIT owner cleanup. */
export function applyCommandPruneInTx(sql: SqlWriteContext, rows: readonly PruneRow[]): string[] {
  requireTransaction(sql);
  const released: string[] = [];
  for (const row of rows) {
    if (draftRetainsCommand(sql, row.id) || ownsTerminalFiles(sql, row.run_id)) continue;
    const keys = [`c:${row.id}:a`, `c:${row.id}:u`];
    const drafts = sql
      .prepare(
        "DELETE FROM deferred_message WHERE pid=? AND predecessor_job_id=? AND state IN ('cleared','dispatched') RETURNING id,body_sha",
      )
      .all(row.pid, row.id) as Array<{ id: string; body_sha: string | null }>;
    for (const draft of drafts) {
      keys.push(`draft:${draft.id}`);
      if (draft.body_sha) released.push(draft.body_sha);
      released.push(...dropResourceUsesInTx(sql, { owner: "deferred_message", id: draft.id }));
      deleteTargetIdempotencyInTx(sql, "deferred_message", row.pid, draft.id);
    }
    if (row.run_id) {
      keys.push(
        `r:${row.run_id}:c`,
        `r:${row.run_id}:live`,
        `r:${row.run_id}:t`,
        `d:${row.run_id}`,
      );
      // Node 24.15 truncates TEXT at NUL; decode the full runId\0interactionId from bytes.
      const interactions = sql
        .prepare(
          "DELETE FROM interaction WHERE run_id=? AND pid=? RETURNING CAST(id AS BLOB) AS id",
        )
        .all(row.run_id, row.pid) as Array<{ id: Uint8Array }>;
      for (const interaction of interactions) {
        const id = Buffer.from(interaction.id).toString("utf8");
        keys.push(`i:${row.run_id}:${id.slice(row.run_id.length + 1)}`);
      }
      sql
        .prepare("DELETE FROM operator_decision WHERE run_id=? AND pid=?")
        .run(row.run_id, row.pid);
      sql.prepare("DELETE FROM run_terminal WHERE run_id=? AND pid=?").run(row.run_id, row.pid);
      deleteTargetIdempotencyInTx(sql, "decision", row.pid, row.run_id);
    }
    released.push(...deleteEventKeysInTx(sql, row.pid, keys), row.params_sha);
    if (row.result_sha) released.push(row.result_sha);
    // Its managed attachments lose this holder; a released ID's bytes may now go.
    released.push(...dropResourceUsesInTx(sql, { owner: "command", id: row.id }));
    deleteTargetIdempotencyInTx(sql, "command", row.pid, row.id);
    sql.prepare("DELETE FROM command WHERE id=? AND pid=?").run(row.id, row.pid);
    if (row.scope_root)
      sql.prepare("INSERT OR IGNORE INTO pruned_root(root) VALUES(?)").run(row.scope_root);
  }
  return released;
}

/** At most one batch per admission/terminal, over the global live command set.
 * File GC is asynchronous and uses the existing shared C10 owner generations.
 * Settled model receipts and payloads follow their 24h post-settlement rule (`1A`). */
export class SqlCommandPruner {
  moreBacklogPending = false;
  private readonly claims: StartClaimPruner;
  private eventCursor = { time: "", pid: 0, seq: 0 };
  private productCursor: [string, string] = ["", ""];
  private productCursorSetAt: number | null = null;
  private lastProductCap: number | null = null;
  private lastProductRetentionMs: number | null = null;
  private modelCursor: ModelReceiptCursor = INITIAL_MODEL_RECEIPT_CURSOR;
  private modelUploadCursor: ModelUploadCursor = INITIAL_MODEL_UPLOAD_CURSOR;
  private uploadsNeedResweep = false;
  private uploadSweepCleanSinceStart = false;
  private preferUploadsFirst = false;
  private pendingEventsCheck = false;
  /** Per-drain-cycle completion latches: a phase that wrapped to initial does not restart
   * within the same multi-call drain cycle while sibling cursors finish (avoids LCM loops). */
  private cycleReceiptDone = false;
  private cycleUploadDone = false;
  private cycleEventsDone = false;
  constructor(
    private readonly store: EngineStore,
    private readonly blobs: BlobFiles,
    private readonly options: {
      log?: (message: string) => void;
      retainedEnvelope?: typeof retainedEnvelopeOfRun;
      maxCallMs?: number;
      nowPerf?: () => number;
    } = {},
  ) {
    this.claims = new StartClaimPruner(store);
  }

  hasMoreBacklog(): boolean {
    return this.moreBacklogPending;
  }

  pruneHistory(cap: number, retentionMs: number, now: number): string[] {
    return measureWork("prune.terminal", () =>
      measurePruneSync((enter) => {
        const nowPerf = this.options.nowPerf ?? (() => performance.now());
        const budgetMs = this.options.maxCallMs ?? PRUNE_HISTORY_BUDGET_MS;
        const callStartMs = nowPerf();
        const overBudget = () => nowPerf() - callStartMs >= budgetMs;

        if (!this.moreBacklogPending) {
          this.cycleReceiptDone = false;
          this.cycleUploadDone = false;
          this.cycleEventsDone = false;
        }

        if (
          cap !== this.lastProductCap ||
          retentionMs !== this.lastProductRetentionMs ||
          (this.productCursorSetAt !== null &&
            (now < this.productCursorSetAt ||
              now - this.productCursorSetAt >= RETENTION_AGE_REVISIT_MS))
        ) {
          this.productCursor = ["", ""];
          this.productCursorSetAt = null;
        }
        this.lastProductCap = cap;
        this.lastProductRetentionMs = retentionMs;
        const selection = commandRetentionCandidates(this.store, {
          now: new Date(now),
          retentionMs,
          cap,
          maxExamined: COMMAND_RETENTION_BATCH,
          after: this.productCursor,
          exempt: (candidate) =>
            draftRetainsCommand(this.store, candidate.id) ||
            ownsTerminalFiles(this.store, candidate.runId) ||
            !!(
              candidate.runDir &&
              candidate.runId &&
              ((this.options.retainedEnvelope ?? retainedEnvelopeOfRun)(
                candidate.runDir,
                candidate.runId,
              ) ||
                holdsRetainedSources(candidate.runDir, candidate.runId, (error) =>
                  this.options.log?.(
                    `command retention kept ${candidate.id}: retained sources of run ${candidate.runId} are unreadable: ${error instanceof Error ? error.message : String(error)}`,
                  ),
                ) ||
                // Its copy went by age alone: the run can be continued while it is there.
                existsSync(join(candidate.runDir, RETAINED_ENVELOPE_POINTER)))
            ),
        });
        const productIds = selection.victims.map((row) => row.id);
        this.prune(productIds);
        if (selection.leadingExempt !== null) {
          this.productCursor = selection.leadingExempt;
          this.productCursorSetAt ??= now;
        }
        const productTarget = Math.min(selection.excess, COMMAND_RETENTION_BATCH);
        const productMorePending =
          selection.excess > 0 &&
          !selection.exhausted &&
          (selection.victims.length < productTarget ||
            terminalCommandCount(this.store, cap, 1) > cap);

        const modelIds: string[] = [];
        let receiptsExamined = 0;
        let receiptsPruned = 0;
        let uploadsExamined = 0;
        let hitBudget = false;
        let didSlice = productIds.length > 0 || selection.visited > 0;
        let ranEventsThisCall = false;
        if (this.pendingEventsCheck && !this.cycleEventsDone && (!didSlice || !overBudget())) {
          this.pendingEventsCheck = false;
          ranEventsThisCall = true;
          enter("events");
          const moreEvents = this.pruneReceiptEvents(now);
          if (!moreEvents) this.cycleEventsDone = true;
          if (moreEvents) didSlice = true;
        }

        const runReceiptSlice = () => {
          if (
            this.cycleReceiptDone ||
            receiptsExamined >= MODEL_RECEIPT_MAX ||
            receiptsPruned >= MODEL_RECEIPT_MAX
          )
            return;
          if (didSlice && overBudget()) {
            hitBudget = true;
            return;
          }
          enter("receipts");
          const step = modelReceiptCandidates(this.store, {
            now: new Date(now),
            cursor: this.modelCursor,
            batch: Math.min(MODEL_RECEIPT_SLICE, MODEL_RECEIPT_MAX - receiptsPruned),
            window: Math.min(MODEL_RECEIPT_SLICE, MODEL_RECEIPT_MAX - receiptsExamined),
          });
          if (step.examined > 0 || step.ids.length > 0) didSlice = true;
          this.prune(step.ids);
          if (step.ids.length > 0) {
            this.uploadSweepCleanSinceStart = false;
            if (!isInitialModelUploadCursor(this.modelUploadCursor) || this.cycleUploadDone) {
              this.uploadsNeedResweep = true;
              this.cycleUploadDone = false;
            }
          }
          // Scan progress, not authority: a failed prune above leaves it unchanged.
          this.modelCursor = step.next;
          modelIds.push(...step.ids);
          receiptsExamined += step.examined;
          receiptsPruned += step.ids.length;
          if (isInitialModelReceiptCursor(step.next)) this.cycleReceiptDone = true;
        };

        const runUploadSlice = () => {
          if (this.cycleUploadDone || uploadsExamined >= MODEL_UPLOAD_MAX) return;
          if (didSlice && overBudget()) {
            hitBudget = true;
            return;
          }
          enter("uploads");
          const startedAtZero = isInitialModelUploadCursor(this.modelUploadCursor);
          const up = pruneModelUploads(this.store, this.blobs, {
            now,
            cursor: this.modelUploadCursor,
            batch: Math.min(MODEL_UPLOAD_SLICE, MODEL_UPLOAD_MAX - uploadsExamined),
            log: this.options.log,
          });
          if (up.examined > 0 || up.removed > 0) didSlice = true;
          this.modelUploadCursor = up.next;
          uploadsExamined += up.examined;
          if (startedAtZero) this.uploadSweepCleanSinceStart = true;
          if (isInitialModelUploadCursor(up.next)) {
            if (this.uploadSweepCleanSinceStart) this.uploadsNeedResweep = false;
            this.uploadSweepCleanSinceStart = false;
            if (!this.uploadsNeedResweep) this.cycleUploadDone = true;
          }
        };

        for (let round = 0; round < MODEL_SLICE_ROUNDS && !hitBudget; round++) {
          if (this.preferUploadsFirst) {
            runUploadSlice();
            if (!hitBudget) runReceiptSlice();
          } else {
            runReceiptSlice();
            if (!hitBudget) runUploadSlice();
          }
          if (
            (this.cycleReceiptDone ||
              receiptsExamined >= MODEL_RECEIPT_MAX ||
              receiptsPruned >= MODEL_RECEIPT_MAX) &&
            (this.cycleUploadDone || uploadsExamined >= MODEL_UPLOAD_MAX)
          ) {
            break;
          }
        }
        if (hitBudget) this.preferUploadsFirst = !this.preferUploadsFirst;

        if (!this.cycleEventsDone && !ranEventsThisCall) {
          if (didSlice && overBudget()) {
            hitBudget = true;
            this.pendingEventsCheck = true;
          } else {
            enter("events");
            const moreEvents = this.pruneReceiptEvents(now);
            if (!moreEvents) this.cycleEventsDone = true;
          }
        }

        // Give claims one bounded page even if the model phases used their slice budget.
        enter("claims");
        const claimsMorePending = this.claims.prune(now, retentionMs);
        this.moreBacklogPending =
          productMorePending ||
          claimsMorePending ||
          !this.cycleReceiptDone ||
          !this.cycleUploadDone ||
          !this.cycleEventsDone ||
          this.uploadsNeedResweep;

        return [...productIds, ...modelIds];
      }),
    );
  }

  prune(ids: readonly string[], pid?: number): void {
    if (ids.length === 0) return;
    const rows = this.store
      .prepare(
        `SELECT id,pid,run_id,scope_root,params_sha,result_sha FROM command
      WHERE id IN (SELECT value FROM json_each(?))${pid === undefined ? "" : " AND pid=?"}`,
      )
      .all(JSON.stringify(ids), ...(pid === undefined ? [] : [pid])) as PruneRow[];
    const released = runMutation(this.store, (tx) => {
      const digests = applyCommandPruneInTx(tx, rows);
      tx.changes.blobChanged(...digests);
      return digests;
    });
    this.collect(released);
  }

  /** A bounded keyset scan of aged command copies. The cursor is disposable
   * scan progress, not retention authority; every decision rechecks the command
   * kind. This avoids rescanning exempt product history on every pass. */
  private pruneReceiptEvents(now: number): boolean {
    const cursor = this.eventCursor;
    const rows = this.store
      .prepare(
        `SELECT pid,seq,time,slot_key,group_key FROM event INDEXED BY event_command_age
      WHERE type IN ('command.accepted','command.updated') AND time <= ?
      AND (time,pid,seq) > (?,?,?) ORDER BY time,pid,seq LIMIT ?`,
      )
      .all(
        new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString(),
        cursor.time,
        cursor.pid,
        cursor.seq,
        COMMAND_RETENTION_BATCH,
      ) as Array<{
      pid: number;
      seq: number;
      time: string;
      slot_key: string | null;
      group_key: string | null;
    }>;
    if (rows.length === 0) {
      this.eventCursor = { time: "", pid: 0, seq: 0 };
      return false;
    }
    const moreRemaining = rows.length >= COMMAND_RETENTION_BATCH;
    const last = rows[rows.length - 1]!;
    const nextCursor = moreRemaining
      ? { time: last.time, pid: last.pid, seq: last.seq }
      : { time: "", pid: 0, seq: 0 };
    const released = runMutation(this.store, (tx) => {
      const digests: string[] = [];
      for (const row of rows) {
        const key = row.slot_key ?? row.group_key;
        if (!key || !key.startsWith("c:") || (!key.endsWith(":a") && !key.endsWith(":u"))) continue;
        const owner = tx
          .prepare("SELECT kind, live FROM command WHERE id=? AND pid=?")
          .get(key.slice(2, -2), row.pid) as { kind: string; live: number | bigint } | undefined;
        // Account resets keep their command receipt and age stream copies at 30 days.
        // Model events go with their command; only an orphan event with no command row goes here.
        if (owner !== undefined && (owner.kind !== "account_reset" || Number(owner.live) !== 1))
          continue;
        const deleted = tx
          .prepare("DELETE FROM event WHERE pid=? AND seq=? RETURNING payload_sha")
          .get(row.pid, row.seq) as { payload_sha: string | null } | undefined;
        if (deleted?.payload_sha) digests.push(deleted.payload_sha);
      }
      tx.changes.blobChanged(...digests);
      tx.changes.afterCommit(() => {
        this.eventCursor = nextCursor;
      });
      return digests;
    });
    this.collect(released);
    return moreRemaining;
  }

  private collect(digests: readonly string[]): void {
    collectReleasedBodies(this.store, this.blobs, digests, this.options.log);
  }
}

function ownsTerminalFiles(sql: Pick<SqlWriteContext, "prepare">, runId?: string | null): boolean {
  return (
    !!runId &&
    !!sql
      .prepare("SELECT 1 FROM effect_obligation WHERE kind='terminal_files' AND key=?")
      .get(runId)
  );
}

function draftRetainsCommand(sql: Pick<SqlWriteContext, "prepare">, id: string): boolean {
  return !!sql
    .prepare(
      `SELECT 1 FROM deferred_message WHERE predecessor_job_id=? AND state IN ('waiting','held')
    UNION ALL SELECT 1 FROM deferred_message WHERE successor_job_id=? LIMIT 1`,
    )
    .get(id, id);
}
