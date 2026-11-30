import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { SqlCommandPruner } from "./command-prune.js";
import { SqlEventLedger } from "./event-store.js";
import { bindIdempotencyInTx } from "./idempotency.js";
import { setGlobalGenerationInTx } from "./generations.js";
import { createPartition } from "./partitions.js";
import { payloadRef, readResourceRow, readUploadRow } from "./resource-rows.js";
import {
  INITIAL_MODEL_RECEIPT_CURSOR,
  MODEL_RECEIPT_EXPIRED_EXPIRY_PAGE_SQL,
  MODEL_RECEIPT_PAGE_SQL,
  MODEL_SETTLED_RECEIPT_RETENTION_MS,
  MODEL_UPLOAD_PAGE_SQL,
  modelReceiptCandidates,
  queryPlan,
  type ModelReceiptCursor,
} from "./retention.js";
import { createSqlDaemonServices } from "./sql-daemon-services.js";
import { EngineStore } from "./store.js";
import { chunks, uploadRequest } from "./test-support/resource-fixture.js";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";

const sqliteAvailable = await import("node:sqlite").then(
  () => true,
  () => false,
);
const describeStore = sqliteAvailable ? describe : describe.skip;

let root: string;
const stores: EngineStore[] = [];
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-model-receipts-")));
});
afterEachClosed(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  for (const store of stores.splice(0)) await store.close();
  return () => rmSync(root, { recursive: true, force: true });
});
async function openStore(now?: () => Date, manualTick = true): Promise<EngineStore> {
  const entry = resolve(import.meta.dirname, "../../dist/store/flusher-worker.js");
  if (!existsSync(entry)) throw new Error(`built worker missing at ${entry}; run pnpm build first`);
  const store = await EngineStore.open({
    daemonDir: join(root, "daemon"),
    workerEntry: entry,
    flusherHooks: { manualTick },
    ...(now ? { now } : {}),
  });
  stores.push(store);
  return store;
}

const NOW = new Date("2026-11-09T00:00:00.000Z");
const CUTOFF = new Date(NOW.getTime() - MODEL_SETTLED_RECEIPT_RETENTION_MS).toISOString();
const OLD = "2026-09-01T00:00:00.000Z";
const YOUNG = new Date(Date.parse(CUTOFF) + 1).toISOString();

interface ModelRow {
  id: string;
  pid: number;
  state?: string;
  finishedAt?: string | null;
  response?: string | null;
  responseExpiresAt?: string | null;
  request?: { id: string; state: string | null; releasedAt?: string | null };
  responseResource?: { id: string; state: string | null; releasedAt?: string | null };
  kind?: string;
  live?: 0 | 1;
  rowid?: number;
}
function seed(store: EngineStore, rows: readonly ModelRow[]): void {
  const command = store.prepare(
    `INSERT INTO command(rowid,id,pid,operation,state,created_at,finished_at,summary,params_sha,kind,live,
       response_state,response_expires_at,request_resource_id,response_resource_id)
     VALUES(?,?,?,'model.operation.create',?,?,?,x'7b7d',?,?,?,?,?,?,?)`,
  );
  const blob = store.prepare("INSERT OR IGNORE INTO blob(sha256,size,inline) VALUES(?,2,x'7b7d')");
  const resource = store.prepare(
    `INSERT INTO resource(id,purpose,kind,sha256,size_bytes,state,created_at,released_at,body)
     VALUES(?, 'model', 'file', 'sha', 1, ?, ?, ?, x'7b7d')`,
  );
  store.transaction(() => {
    for (const row of rows) {
      const finished = row.finishedAt === undefined ? OLD : row.finishedAt;
      blob.run(`params-${row.id}`);
      command.run(
        row.rowid ?? null,
        row.id,
        row.pid,
        row.state ?? "succeeded",
        finished ?? OLD,
        finished,
        `params-${row.id}`,
        row.kind ?? "model",
        row.live ?? 1,
        row.response === undefined ? "acknowledged" : row.response,
        row.responseExpiresAt ?? null,
        row.request?.id ?? null,
        row.responseResource?.id ?? null,
      );
      for (const owned of [row.request, row.responseResource])
        if (owned?.state)
          resource.run(owned.id, owned.state, finished ?? OLD, owned.releasedAt ?? null);
    }
  });
}

describeStore("model receipt and transport retention (1A, INV-064)", () => {
  it("selects only 24h settled terminal receipts via command_expiry and skips ready/product rows", async () => {
    const store = await openStore();
    const pid = store.transaction(() => createPartition(store, "global").pid);
    const released = (id: string, releasedAt: string | null = OLD) => ({
      id,
      state: "released",
      releasedAt,
    });
    seed(store, [
      {
        id: "e-acknowledged",
        pid,
        request: released("rq-1"),
        responseResource: released("rs-1"),
      },
      {
        id: "e-expired",
        pid,
        state: "failed",
        response: "expired",
        responseResource: { id: "rs-2", state: "expired", releasedAt: OLD },
      },
      {
        id: "e-expired-nonnull",
        pid,
        state: "failed",
        response: "expired",
        responseExpiresAt: OLD,
      },
      { id: "e-absent-unknown", pid, state: "interrupted", response: "absent" },
      {
        id: "e-no-result",
        pid,
        state: "cancelled",
        response: null,
        request: { id: "gone", state: null },
      },
      { id: "e-boundary", pid, finishedAt: CUTOFF },
      // Kept: young finishedAt, recent ACK on multi-day ready result, ready, running, etc.
      { id: "k-young", pid, finishedAt: YOUNG },
      {
        id: "k-late-ack",
        pid,
        finishedAt: OLD,
        request: released("rq-late", OLD),
        responseResource: released("rs-late", YOUNG),
      },
      {
        id: "k-ready-unreconciled",
        pid,
        response: "ready",
        responseExpiresAt: OLD,
        responseResource: { id: "rs-3", state: "ready" },
      },
      { id: "k-running", pid, state: "running", finishedAt: null, response: null },
      { id: "k-queued", pid, state: "queued", finishedAt: null, response: null },
      { id: "k-unknown-lifecycle", pid, state: "mystery" },
      { id: "k-unknown-response", pid, response: "mystery" },
      { id: "k-shared-request", pid, request: { id: "rq-live", state: "ready" } },
      { id: "k-unknown-resource", pid, responseResource: { id: "rs-odd", state: "mystery" } },
      { id: "k-archived", pid, live: 0 },
      { id: "k-product", pid, kind: "product" },
      { id: "account-reset-k", pid, kind: "account_reset" },
    ]);
    const selection = modelReceiptCandidates(store, { now: NOW });
    expect(selection.ids.sort()).toEqual(
      [
        "e-acknowledged",
        "e-expired",
        "e-expired-nonnull",
        "e-absent-unknown",
        "e-no-result",
        "e-boundary",
      ].sort(),
    );
    expect(selection.next).toEqual(INITIAL_MODEL_RECEIPT_CURSOR);

    for (const sql of [MODEL_RECEIPT_PAGE_SQL, MODEL_RECEIPT_EXPIRED_EXPIRY_PAGE_SQL]) {
      const plan = queryPlan(store, sql).join("\n");
      expect(plan).toContain("SEARCH command USING INDEX command_expiry");
      expect(plan).not.toMatch(/SCAN command|TEMP B-TREE/);
    }
    const uploadPlan = queryPlan(store, MODEL_UPLOAD_PAGE_SQL).join("\n");
    expect(uploadPlan).toContain("SEARCH upload USING INTEGER PRIMARY KEY");
    expect(uploadPlan).toContain("COVERING INDEX command_request_resource");
    expect(uploadPlan).toContain("COVERING INDEX command_response_resource");
  });

  it("bounds each call to one examined window on command_expiry and wraps to revisit late-ACKed older rowids", async () => {
    const store = await openStore();
    const pid = store.transaction(() => createPartition(store, "global").pid);
    // Rowid 1 sits `ready` while 250 young acknowledged and 150 aged acknowledged follow it.
    seed(store, [
      {
        id: "late-ready-at-rowid-1",
        pid,
        rowid: 1,
        finishedAt: OLD,
        response: "ready",
        responseExpiresAt: "2026-11-25T00:00:00.000Z",
        responseResource: { id: "rs-rowid-1", state: "ready" },
      },
      ...Array.from({ length: 250 }, (_, n) => ({
        id: `young-${n}`,
        pid,
        finishedAt: YOUNG,
      })),
      ...Array.from({ length: 150 }, (_, n) => ({
        id: `old-${String(n).padStart(3, "0")}`,
        pid,
      })),
    ]);

    let cursor: ModelReceiptCursor = INITIAL_MODEL_RECEIPT_CURSOR;
    const victims: string[] = [];
    for (let call = 0; call < 5; call++) {
      const step = modelReceiptCandidates(store, { now: NOW, cursor, window: 100 });
      expect(step.ids.length).toBeLessThanOrEqual(100);
      victims.push(...step.ids);
      cursor = step.next;
    }
    expect(victims).toHaveLength(150);

    // Advance cursor partway through young acknowledged rows (past rowid 1), THEN ACK rowid 1!
    cursor = modelReceiptCandidates(store, {
      now: NOW,
      cursor: INITIAL_MODEL_RECEIPT_CURSOR,
      window: 100,
    }).next;
    expect(cursor.afterRowid).toBeGreaterThan(1);
    const ackTime = new Date(NOW.getTime() - 5 * 60 * 1000).toISOString();
    store.transaction(() => {
      store
        .prepare(
          "UPDATE command SET response_state='acknowledged', response_expires_at=NULL WHERE id='late-ready-at-rowid-1'",
        )
        .run();
      store
        .prepare("UPDATE resource SET state='released', released_at=? WHERE id='rs-rowid-1'")
        .run(ackTime);
    });

    // Five minutes after ACK: wrapping revisits rowid 1, and Concept-Check #2 keeps it for 24h from ACK!
    for (let call = 0; call < 6; call++) {
      const step = modelReceiptCandidates(store, { now: NOW, cursor, window: 100 });
      expect(step.ids).not.toContain("late-ready-at-rowid-1");
      cursor = step.next;
    }

    // Exactly 24h after ACK: wrapping finds and selects rowid 1!
    const afterAckWindow = new Date(Date.parse(ackTime) + MODEL_SETTLED_RECEIPT_RETENTION_MS);
    const revisited: string[] = [];
    for (let call = 0; call < 6; call++) {
      const step = modelReceiptCandidates(store, { now: afterAckWindow, cursor, window: 100 });
      revisited.push(...step.ids);
      cursor = step.next;
    }
    expect(revisited).toContain("late-ready-at-rowid-1");
  });

  it("publishModel creates 0 idempotency rows and pruneHistory sweeps settled model upload+resource+binding rows", async () => {
    let clock = Date.parse("2026-11-01T00:00:00.000Z");
    const store = await openStore(() => new Date(clock), false);
    const pid = store.transaction(() => {
      const g = createPartition(store, "global");
      setGlobalGenerationInTx(store, g.pid);
      return g.pid;
    });
    const graph = createSqlDaemonServices(store, { purgeFiles: async () => [] });
    cleanups.push(() => graph.close());

    // 1. Caller prompt upload (creates 2 idempotency rows + 1 upload + 1 resource).
    const created = graph.resources.create(uploadRequest, "caller-create");
    await graph.resources.write(created.uploadId, chunks("test"));
    const promptRes = graph.resources.finalize(created.uploadId, undefined, "caller-finalize");

    // 2. Internal response publishModel (creates 0 idempotency rows + 1 upload + 1 resource).
    const responseRef = graph.resources.publishModel(Buffer.from('{"ok":true}'));
    expect(
      store.prepare("SELECT count(*) AS n FROM idempotency WHERE owner='upload'").get(),
    ).toEqual({ n: 2 });

    // 3. Ordinary attachment upload (purpose undefined -> never swept by model upload pruner).
    const ordinaryCreated = graph.resources.create(
      { kind: "file", mime: "text/plain", name: "note.txt", sizeBytes: 4 },
      "ord-create",
    );
    await graph.resources.write(ordinaryCreated.uploadId, chunks("note"));
    const ordinaryRes = graph.resources.finalize(ordinaryCreated.uploadId, undefined, "ord-fin");

    // Bind model command + stream events; command sits ready for 29.8 days, then ACKed!
    const ledger = new SqlEventLedger(store, graph.blobs, { pid, name: "global", epoch: "e" });
    store.transaction(() => {
      bindIdempotencyInTx(store, {
        owner: "command",
        pid,
        keyDigest: "cmd-key",
        requestDigest: "req",
        operation: "model.operation.create",
        targetId: "model-1",
        createdAt: new Date(clock).toISOString(),
      });
    });
    seed(store, [
      {
        id: "model-1",
        pid,
        finishedAt: new Date(clock).toISOString(),
        response: "ready",
        responseExpiresAt: new Date(clock + 30 * 86_400_000).toISOString(),
        request: { id: promptRes.resourceId, state: null },
        responseResource: { id: responseRef.resourceId, state: null },
      },
    ]);
    ledger.append("command.accepted", { record: { id: "model-1" } });
    graph.resources.releaseModel(payloadRef(promptRes));

    // Advance 29.8 days -> ACK the response!
    clock += Math.floor(29.8 * 86_400_000);
    const ackAt = new Date(clock).toISOString();
    store.transaction(() => {
      store
        .prepare(
          "UPDATE command SET response_state='acknowledged', response_expires_at=NULL WHERE id='model-1'",
        )
        .run();
    });
    graph.resources.releaseModel(responseRef);
    expect(readResourceRow(store, responseRef.resourceId)?.releasedAt).toBe(ackAt);

    // At 30.1 days from creation (only ~7.2h after ACK!): neither model-1, its stream event, nor its response resource goes!
    const pruner = new SqlCommandPruner(store, graph.blobs);
    clock += Math.floor(0.3 * 86_400_000);
    expect(pruner.pruneHistory(500, 30 * 86_400_000, clock)).toEqual([]);
    expect(store.prepare("SELECT count(*) AS n FROM event").get()).toEqual({ n: 1 });
    expect(readResourceRow(store, responseRef.resourceId)).toBeDefined();
    // Prompt resource is still referenced by live `model-1` command, so it also stays!
    expect(readResourceRow(store, promptRes.resourceId)).toBeDefined();

    // Wait for the flusher barrier so `publish_blob` obligations clear, just like normal serving.
    await store.flushed();
    expect(
      store.prepare("SELECT count(*) AS n FROM effect_obligation WHERE kind='publish_blob'").get(),
    ).toEqual({ n: 0 });

    // At exactly 24h after ACK: model-1, its stream event, its command idempotency, AND both model upload+resource pairs go!
    clock = Date.parse(ackAt) + MODEL_SETTLED_RECEIPT_RETENTION_MS;
    expect(pruner.pruneHistory(500, 30 * 86_400_000, clock)).toEqual(["model-1"]);
    expect(store.prepare("SELECT count(*) AS n FROM command").get()).toEqual({ n: 0 });
    expect(store.prepare("SELECT count(*) AS n FROM event").get()).toEqual({ n: 0 });
    expect(readResourceRow(store, promptRes.resourceId)).toBeUndefined();
    expect(readResourceRow(store, responseRef.resourceId)).toBeUndefined();
    expect(readUploadRow(store, created.uploadId)).toBeUndefined();
    expect(
      store.prepare("SELECT count(*) AS n FROM idempotency WHERE owner='upload'").get(),
    ).toEqual({ n: 2 }); // only ord-create + ord-fin remain!
    expect(readResourceRow(store, ordinaryRes.resourceId)).toBeDefined();
  });
});
