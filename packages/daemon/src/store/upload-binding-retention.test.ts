import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as timers from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { hashJson, processTiming } from "@claudexor/util";
import { payloadRef, putResourceInTx, readResourceRow } from "./resource-rows.js";
import { ImportContext } from "./import-context.js";
import { prepareImportRecords } from "./import-records.js";
import { prepareImportResources } from "./import-resources.js";
import { createPartition, partitionById } from "./partitions.js";
import {
  globalGeneration,
  setGlobalGenerationInTx,
  quarantineGenerationInTx,
} from "./generations.js";
import { observeReads } from "./test-support/observed-reads.js";
import { queryPlan } from "./retention.js";
import { RETENTION_AGE_REVISIT_MS } from "./retention-pages.js";
import {
  MODEL_UPLOAD_BINDING_RETENTION_MS,
  parseLegacyUploadBinding,
  UPLOAD_BINDING_RETENTION_MS,
  UPLOAD_BINDING_WINDOW_END_SQL,
  UPLOAD_BINDING_WINDOW_SQL,
  UploadBindings,
  uploadKeyDigest,
} from "./upload-binding-retention.js";
import { SqlCommandPruner } from "./command-prune.js";
import { lookupIdempotency } from "./idempotency.js";
import { SqlUploads } from "./uploads.js";
import { runMutation } from "./mutation.js";
import { putUploadInTx, readUploadRow } from "./resource-rows.js";
import { ResourceStore as FrozenResourceStore } from "./test-support/fixtures/legacy/daemon/resource-store.js";
import {
  chunks,
  resourceFixture,
  uploaded,
  uploadRequest,
  type ResourceFixture,
  uploadBindingCount as bindings,
} from "./test-support/resource-fixture.js";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    readdirSync: vi.fn(actual.readdirSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});
// The scan's yield, counted: one call per window it read.
vi.mock("node:timers/promises", async (original) => {
  const actual = await original<typeof import("node:timers/promises")>();
  return { ...actual, setImmediate: vi.fn(actual.setImmediate) };
});
const roots: string[] = [];
const fixtures: ResourceFixture[] = [];
let clock = Date.parse("2026-10-10T10:00:00Z");
function root() {
  const path = fs.mkdtempSync(join(tmpdir(), "cx-binding-retention-"));
  roots.push(path);
  return path;
}
async function open(path = root()) {
  const f = await resourceFixture(path, { now: () => new Date(clock) });
  fixtures.push(f);
  return f;
}
afterEachClosed(async () => {
  // This test's entries, taken before its closes: a later test never removes them.
  const ownedRoots = roots.splice(0);
  vi.mocked(fs.readdirSync).mockReset();
  vi.mocked(fs.readFileSync).mockReset();
  // Reset, not clear: a one-off yield a test queued and did not use must not reach the next test.
  vi.mocked(timers.setImmediate).mockReset();
  for (const f of fixtures.splice(0)) await f.close();
  return () => {
    for (const path of ownedRoots) fs.rmSync(path, { recursive: true, force: true });
    clock = Date.parse("2026-10-10T10:00:00Z");
  };
});
/** A scan that reached the last key and deleted `removed` bindings. */
const finished = (removed: number) => ({ removed, interrupted: false });
function legacyMarker(f: ResourceFixture, value: string) {
  f.store.transaction(() =>
    f.store
      .prepare(
        "INSERT INTO meta(key,value) VALUES('legacy_idempotency_dir',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(value),
  );
}
/** The refusal names its operation, digest and reason, never the raw key. */
function refusal(
  operation: "create" | "finalize",
  key: string,
  reason: "read_failed" | "invalid",
  errno?: string,
) {
  const keyDigest = uploadKeyDigest(operation, key);
  return expect.objectContaining({
    code: "legacy_upload_binding_unavailable",
    status: 503,
    retryable: true,
    message: expect.not.stringContaining(key),
    context: { operation, keyDigest, reason, ...(errno ? { errno } : {}) },
    requiredActions: [
      expect.stringContaining(`resource-store/idempotency/${keyDigest}.json`),
      expect.stringContaining("same Idempotency-Key"),
    ],
  });
}

const day = 24 * 60 * 60 * 1000;
describe("upload binding retention and legacy point replay", () => {
  it("uses exactly sha256(operation NUL raw key) and validates legacy records without inventing fields", () => {
    expect(uploadKeyDigest("create", "key")).toBe(
      "b1349c0393c10640d69f9073d21f9ff22afc650b9430d4dcf9ba411f2f14c842",
    );
    const saved = {
      operation: "create",
      key: "k",
      requestDigest: "saved",
      result: { uploadId: "upl-1", state: "open", receivedBytes: 0, expectedBytes: 4 },
    };
    expect(parseLegacyUploadBinding(saved, "create", "k")?.requestDigest).toBe("saved");
    for (const invalid of [
      { ...saved, operation: "finalize" },
      { ...saved, result: {} },
      { ...saved, operation: "finalize", result: {} },
    ]) {
      expect(parseLegacyUploadBinding(invalid, "create", "k")).toBeUndefined();
    }
  });

  it("expires model keys at 24h after release while keeping ordinary managed upload bindings for 30 days", async () => {
    const f = await open();
    const first = await uploaded(f);
    const a = await f.resources.finalize(first.uploadId, undefined, "finalize");
    const second = await uploaded(f, "second");
    const b = await f.resources.finalize(second.uploadId, undefined, "second-finalize");
    const managedImport = await f.resources.importUpload(
      {
        expectedStoreId: f.store.storeId!,
        kind: "file",
        mime: "text/plain",
        name: "doc.txt",
        lifetime: "managed",
        content: {
          sizeBytes: 4,
          sha256: `sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08`,
        },
      },
      "managed-import",
    );
    await f.resources.write(managedImport.uploadId, chunks("test"));
    const managedReady = await f.resources.importUpload(
      {
        expectedStoreId: f.store.storeId!,
        kind: "file",
        mime: "text/plain",
        name: "doc.txt",
        lifetime: "managed",
      },
      "managed-import",
    );
    expect(managedReady.state).toBe("ready");
    clock += 90 * 24 * 60 * 60 * 1_000;
    expect(await f.resources.pruneUploadBindings()).toEqual(finished(0));
    f.resources.releaseModel(payloadRef(a));
    f.resources.releaseResource(managedReady.resource!.resourceId, {
      expectedStoreId: f.store.storeId!,
      sha256: managedReady.resource!.sha256,
    });
    const released = clock;
    clock = released + day - 1;
    expect(f.resources.create(uploadRequest, "create")).toEqual(first);
    expect(await f.resources.finalize(first.uploadId, undefined, "finalize")).toEqual(a);
    expect(await f.resources.pruneUploadBindings()).toEqual(finished(0));
    clock += 1;
    // UploadBindings.prune() keeps its fast 30-day pre-join guard (#683), while
    // lookup() enforces exact 24h model expiry on read and pruneModelUploads
    // sweeps settled model uploads/resources/bindings at 24h.
    expect(await new UploadBindings(f.store).prune()).toEqual(finished(0));
    expect(f.resources.readModel(payloadRef(b)).toString()).toBe("test");
    expect(f.resources.create(uploadRequest, "create").uploadId).not.toBe(first.uploadId);
    await expect(f.resources.finalize(first.uploadId, undefined, "finalize")).rejects.toThrow(
      /no such upload/,
    );
    expect(bindings(f)).toBe(4); // newly minted create (1) + second (2) + managed-import (1)
    expect(readResourceRow(f.store, a.resourceId)?.releasedAt).toBe(
      new Date(released).toISOString(),
    );
    await f.tick();
    new SqlCommandPruner(f.store, f.blobs).pruneHistory(500, UPLOAD_BINDING_RETENTION_MS, clock);
    expect(readResourceRow(f.store, a.resourceId)).toBeUndefined();
    clock = released + 30 * day - 1;
    expect(await new UploadBindings(f.store).prune()).toEqual(finished(0));
    clock++;
    expect(await new UploadBindings(f.store).prune()).toEqual(finished(1));
    await f.resources.drainCleanup();
    expect(f.logs).toEqual([]);
  });

  it("honors known expiry timestamps, leaves unknown legacy release and cancelled uploads unexpired", async () => {
    const f = await open();
    const initial = await uploaded(f);
    const resource = await f.resources.finalize(initial.uploadId, undefined, "f");
    f.resources.expireModel(payloadRef(resource), new Date(clock).toISOString());
    clock += UPLOAD_BINDING_RETENTION_MS;
    expect(await f.resources.pruneUploadBindings()).toEqual(finished(2));
    const cancelled = f.resources.create(uploadRequest, "cancelled");
    f.resources.cancel(cancelled.uploadId);
    const second = await uploaded(f, "unknown");
    const other = await f.resources.finalize(second.uploadId, undefined, "unknown-finalize");
    f.store.transaction(() =>
      putResourceInTx(f.store, {
        resource: other,
        state: "released",
        releasedAt: null,
        expiresAt: null,
      }),
    );
    clock += UPLOAD_BINDING_RETENTION_MS * 10;
    expect(await f.resources.pruneUploadBindings()).toEqual(finished(0));
    expect(f.resources.create(uploadRequest, "cancelled")).toEqual(cancelled);
    expect(await f.resources.finalize(second.uploadId, undefined, "unknown-finalize")).toEqual(
      other,
    );
  });

  it("adopts only addressed legacy create/finalize JSON and never resurrects them after SQL cleanup", async () => {
    const path = root();
    const legacyRoot = join(path, "daemon", "resource-store");
    const old = new FrozenResourceStore(legacyRoot);
    const initial = old.create(uploadRequest, "old-create");
    await old.write(initial.uploadId, chunks("test"));
    const resource = old.finalize(initial.uploadId, undefined, "old-finalize");
    const originalCreate = fs.readFileSync(
      join(legacyRoot, "idempotency", `${uploadKeyDigest("create", "old-create")}.json`),
    );
    const f = await open(path);
    f.store.transaction(() =>
      putResourceInTx(f.store, { resource, state: "ready", releasedAt: null, expiresAt: null }),
    );
    legacyMarker(f, "present");
    const scan = vi
      .mocked(fs.readdirSync)
      .mockClear()
      .mockImplementation(() => {
        throw new Error("no directory scans");
      });
    const reads = vi.mocked(fs.readFileSync).mockClear();
    expect(f.resources.create(uploadRequest, "old-create")).toEqual(initial);
    expect(await f.resources.finalize(initial.uploadId, undefined, "old-finalize")).toEqual(
      resource,
    );
    expect(bindings(f)).toBe(2);
    expect(scan).not.toHaveBeenCalled();
    expect(reads.mock.calls.map(([name]) => String(name))).toEqual([
      join(legacyRoot, "idempotency", `${uploadKeyDigest("create", "old-create")}.json`),
      join(legacyRoot, "idempotency", `${uploadKeyDigest("finalize", "old-finalize")}.json`),
    ]);
    f.resources.releaseModel(payloadRef(resource));
    clock += UPLOAD_BINDING_RETENTION_MS;
    expect(await f.resources.pruneUploadBindings()).toEqual(finished(2));
    // Even after SqlCommandPruner sweeps model uploads, legacy files never resurrect!
    new SqlCommandPruner(f.store, f.blobs).pruneHistory(500, 30 * 86_400_000, clock);
    await expect(f.resources.finalize(initial.uploadId, undefined, "old-finalize")).rejects.toThrow(
      /no such upload/,
    );
    expect(f.resources.create(uploadRequest, "old-create").uploadId).not.toBe(initial.uploadId);
    expect(
      fs.readFileSync(
        join(legacyRoot, "idempotency", `${uploadKeyDigest("create", "old-create")}.json`),
      ),
    ).toEqual(originalCreate);
    expect(scan).not.toHaveBeenCalled();
  });

  it("never resurrects an unadopted pre-SQL model finalize JSON whose resource row was pruned, and avoids SCAN upload on SqlUploads boot", async () => {
    const path = root();
    const legacyRoot = join(path, "daemon", "resource-store");
    const old = new FrozenResourceStore(legacyRoot);
    const initial = old.create(uploadRequest, "unadopted-create");
    await old.write(initial.uploadId, chunks("test"));
    const resource = old.finalize(initial.uploadId, undefined, "unadopted-finalize");
    const f = await open(path);
    legacyMarker(f, "present");
    // Simulate a pruned SQL `resource` row (absent from `resource` and `upload` tables) past 24h:
    clock = Date.parse(resource.createdAt) + MODEL_UPLOAD_BINDING_RETENTION_MS;
    await expect(
      f.resources.finalize(initial.uploadId, undefined, "unadopted-finalize"),
    ).rejects.toThrow(/no such upload/);
    expect(bindings(f)).toBe(0);

    // Seed an interrupted `uploading` row and verify `new SqlUploads` runs only the O(1) LIMIT 1 rootpage probe
    // (leaving open/uploading rows unmutated at boot), then lazily normalizes `uploading -> open` on addressed access.
    const crashed = f.resources.create(uploadRequest, "crashed-stream");
    const crashedRow = readUploadRow(f.store, crashed.uploadId)!;
    runMutation(f.store, (tx) =>
      putUploadInTx(tx, {
        ...crashedRow,
        status: { ...crashedRow.status, state: "uploading", receivedBytes: 3 },
      }),
    );
    const preparedSql: string[] = [];
    const origPrepare = f.store.prepare.bind(f.store);
    const spy = vi.spyOn(f.store, "prepare").mockImplementation((sql: string) => {
      preparedSql.push(sql);
      return origPrepare(sql);
    });
    const booted = new SqlUploads(f.store, () => {});
    expect(preparedSql.filter((sql) => /\bupload\b/i.test(sql))).toEqual([
      "SELECT state FROM upload NOT INDEXED LIMIT 1",
    ]);
    spy.mockRestore();
    expect(readUploadRow(f.store, crashed.uploadId)?.status).toMatchObject({
      state: "uploading",
      receivedBytes: 3,
    });
    expect(booted.status(crashed.uploadId)).toMatchObject({ state: "open", receivedBytes: 0 });
  });

  it("mints a fresh writable upload even when v6.6.0 had already adopted the SQL create key before retirement (Astra C1-1a)", async () => {
    const path = root();
    const legacyRoot = join(path, "daemon", "resource-store");
    const old = new FrozenResourceStore(legacyRoot);
    const legacyAdopted = old.create(uploadRequest, "v660-adopted-create-key");
    const legacyUnadopted = old.create(uploadRequest, "migrated-create-key");
    const f = await open(path);
    legacyMarker(f, "present");

    // Simulate v6.6.0-imported open uploads (`legacy` and `sql` both omitted!), where v6.6.0 ALSO
    // replayed and adopted `v660-adopted-create-key` into SQL `idempotency` without setting `legacy: true`!
    for (const st of [legacyAdopted, legacyUnadopted]) {
      runMutation(f.store, (tx) =>
        putUploadInTx(tx, {
          request: uploadRequest,
          status: st,
          state: "open",
          finalizeSha: null,
        }),
      );
    }
    // Simulate v6.6.0's legacy create lookup: inserts SQL idempotency binding while leaving upload unflagged!
    f.store.transaction(() => {
      f.store
        .prepare(
          `INSERT INTO idempotency(owner,pid,key_digest,operation,request_digest,target_id,result,created_at)
           VALUES('upload',0,?,'create',?,?,?,?)`,
        )
        .run(
          uploadKeyDigest("create", "v660-adopted-create-key"),
          hashJson(uploadRequest),
          legacyAdopted.uploadId,
          Buffer.from(JSON.stringify(legacyAdopted)),
          new Date(clock).toISOString(),
        );
    });

    for (const [st, finKey] of [
      [legacyAdopted, "v660-adopted-finalize-key"],
      [legacyUnadopted, "migrated-finalize-key"],
    ] as const) {
      await f.resources.write(st.uploadId, chunks("test"));
      const resource = await f.resources.finalize(st.uploadId, undefined, finKey);
      await f.tick();
      f.resources.releaseModel(payloadRef(resource));
    }

    clock += MODEL_UPLOAD_BINDING_RETENTION_MS + 1;
    new SqlCommandPruner(f.store, f.blobs).pruneHistory(500, 30 * 86_400_000, clock);
    expect(readUploadRow(f.store, legacyAdopted.uploadId)).toBeUndefined();
    expect(readUploadRow(f.store, legacyUnadopted.uploadId)).toBeUndefined();

    // Replay BOTH original pre-SQL `create` keys: BOTH must mint NEW open, writable uploads!
    for (const [key, oldId] of [
      ["v660-adopted-create-key", legacyAdopted.uploadId],
      ["migrated-create-key", legacyUnadopted.uploadId],
    ] as const) {
      const fresh = f.resources.create(uploadRequest, key);
      expect(fresh.uploadId).not.toBe(oldId);
      expect(fresh.state).toBe("open");
      expect(f.resources.status(fresh.uploadId)).toMatchObject({
        uploadId: fresh.uploadId,
        state: "open",
      });
      await expect(f.resources.write(fresh.uploadId, chunks("test"))).resolves.toMatchObject({
        uploadId: fresh.uploadId,
        state: "uploaded",
      });
      expect(
        f.store.prepare("SELECT count(*) AS n FROM idempotency WHERE target_id = ?").get(oldId),
      ).toEqual({ n: 0 });
    }
    await f.resources.drainCleanup();
    expect(f.logs).toEqual([]);
  });

  it("replays descriptor-free pre-SQL create/finalize during command custody and expires both cleanly when the command retires (Astra C1-1b & C1-2)", async () => {
    const path = root();
    const legacyRoot = join(path, "daemon", "resource-store");
    const old = new FrozenResourceStore(legacyRoot);
    // Pair A: replayed DURING command custody, then retired.
    const custCreate = old.create(uploadRequest, "custody-create");
    await old.write(custCreate.uploadId, chunks("test"));
    const custRes = old.finalize(custCreate.uploadId, undefined, "custody-finalize");
    old.releaseModel(payloadRef(custRes));
    // Pair B: first replayed ONLY AFTER command retirement.
    const postCreate = old.create(uploadRequest, "post-retire-create");
    await old.write(postCreate.uploadId, chunks("test"));
    const postRes = old.finalize(postCreate.uploadId, undefined, "post-retire-finalize");
    old.releaseModel(payloadRef(postRes));

    // Align simulated clock after FrozenResourceStore's real-wall-clock resource.createdAt!
    const day1 = Math.max(Date.parse(custRes.createdAt), Date.parse(postRes.createdAt)) + 1_000;
    const day5 = day1 + 4 * 86_400_000;
    const day31 = day1 + 30 * 86_400_000;
    clock = day1;

    const f = await open(path);
    const sqlCtx = new ImportContext(f.store.db, f.store.paths.blobs);
    const preparedRes = prepareImportResources(legacyRoot);
    const importReceipt = sqlCtx.transaction(() => preparedRes.apply(sqlCtx));
    expect(importReceipt).toMatchObject({
      uploads: 0,
      resources: 0,
      legacyIdempotency: "present",
    });

    const pid = f.store.transaction(() => {
      const g = createPartition(f.store, "global");
      setGlobalGenerationInTx(f.store, g.pid);
      return g.pid;
    });
    const day1Iso = new Date(day1).toISOString();
    const day5Iso = new Date(day5).toISOString();
    const day31Iso = new Date(day31).toISOString();
    const frameBase = {
      partition: "global",
      epoch: "e",
      previousFrameHash: "0",
      frameHash: "1",
      byteOffset: 0,
    };
    const respRef = {
      resourceId: "res-resp-gone",
      sha256: `sha256:${"b".repeat(64)}`,
      sizeBytes: 12,
    };
    const mkFrames = (seqStart: number, cmdId: string, reqRes: typeof custRes) => [
      {
        ...frameBase,
        seq: seqStart,
        time: day1Iso,
        type: "command.accepted" as const,
        payload: {
          keyDigest: `kd-${cmdId}`,
          requestDigest: `rd-${cmdId}`,
          record: {
            id: cmdId,
            state: "queued" as const,
            createdAt: day1Iso,
            params: { kind: "model", request: payloadRef(reqRes) },
          },
        },
      },
      {
        ...frameBase,
        seq: seqStart + 1,
        time: day1Iso,
        type: "command.updated" as const,
        payload: {
          record: {
            id: cmdId,
            state: "succeeded" as const,
            createdAt: day1Iso,
            finishedAt: day1Iso,
            result: {
              lifecycle: "succeeded",
              dispatch: { state: "response_received", startedAt: day1Iso, route: null },
              response: { state: "ready", ref: respRef, readyAt: day1Iso, expiresAt: day31Iso },
              usage: {},
              cost: null,
              problem: null,
            },
          },
        },
      },
      {
        ...frameBase,
        seq: seqStart + 2,
        time: day5Iso,
        type: "command.updated" as const,
        payload: {
          record: {
            id: cmdId,
            state: "succeeded" as const,
            createdAt: day1Iso,
            finishedAt: day1Iso,
            result: {
              lifecycle: "succeeded",
              dispatch: { state: "response_received", startedAt: day1Iso, route: null },
              response: { state: "acknowledged", ref: respRef, releasedAt: day5Iso },
              usage: {},
              cost: null,
              problem: null,
            },
          },
        },
      },
    ];
    const applyBatch = prepareImportRecords(sqlCtx, [
      ...mkFrames(1, "cmd-custody", custRes),
      ...mkFrames(4, "cmd-post", postRes),
    ]);
    sqlCtx.transaction(() => {
      applyBatch(pid);
      sqlCtx.prepare("UPDATE command SET live = 1 WHERE pid = ?").run(pid);
    });

    // Same-day post-migration custody: Pair A adopts both create and finalize cleanly during custody!
    clock = day1 + 5 * 60_000;
    expect(f.resources.create(uploadRequest, "custody-create")).toEqual(custCreate);
    expect(await f.resources.finalize(custCreate.uploadId, undefined, "custody-finalize")).toEqual(
      custRes,
    );
    expect(bindings(f)).toBe(2);

    // Even 4 days later (day5 + 5m), while cmd-custody is still under custody, Pair A replays cleanly!
    clock = day5 + 5 * 60_000;
    const pruner = new SqlCommandPruner(f.store, f.blobs);
    const postBinding = () =>
      lookupIdempotency(
        f.store,
        { owner: "command", pid, keyDigest: "kd-cmd-post" },
        "rd-cmd-post",
      );
    expect(f.store.prepare("SELECT count(*) AS n FROM resource").get()).toEqual({ n: 0 });
    expect(pruner.pruneHistory(500, 0, clock)).toEqual([]);
    expect(postBinding()?.targetId).toBe("cmd-post");
    expect(f.resources.create(uploadRequest, "custody-create")).toEqual(custCreate);
    expect(await f.resources.finalize(custCreate.uploadId, undefined, "custody-finalize")).toEqual(
      custRes,
    );

    // These imported receipts have no resource row. A fresh sweep still has
    // to honor the release in the persisted result, not the older finish time.
    clock = day5 + 86_400_000 - 1;
    expect(new SqlCommandPruner(f.store, f.blobs).pruneHistory(500, 0, clock)).toEqual([]);
    expect(postBinding()?.targetId).toBe("cmd-post");
    // At ACK + 24h both commands retire and the synthetic upload is reclaimable.
    clock += 1;
    expect(pruner.pruneHistory(500, 0, clock).sort()).toEqual(["cmd-custody", "cmd-post"]);
    expect(postBinding()).toBeUndefined();
    // Ensure the upload sweep runs after command deletion (one more pass if upload ran before receipt slice).
    expect(pruner.pruneHistory(500, 0, clock + 1)).toEqual([]);
    expect(bindings(f)).toBe(0);
    expect(readUploadRow(f.store, custCreate.uploadId)).toBeUndefined();

    // Even 32 days later: finalize on BOTH pairs throws 404 upload_not_found, and create on BOTH pairs
    // mints a fresh, open, writable upload!
    clock += 32 * 86_400_000;
    await expect(
      f.resources.finalize(custCreate.uploadId, undefined, "custody-finalize"),
    ).rejects.toThrow(/no such upload/);
    await expect(
      f.resources.finalize(postCreate.uploadId, undefined, "post-retire-finalize"),
    ).rejects.toThrow(/no such upload/);

    for (const [key, oldId] of [
      ["custody-create", custCreate.uploadId],
      ["post-retire-create", postCreate.uploadId],
    ] as const) {
      const fresh = f.resources.create(uploadRequest, key);
      expect(fresh.uploadId).not.toBe(oldId);
      expect(f.resources.status(fresh.uploadId)).toMatchObject({
        uploadId: fresh.uploadId,
        state: "open",
      });
      await expect(f.resources.write(fresh.uploadId, chunks("test"))).resolves.toMatchObject({
        uploadId: fresh.uploadId,
        state: "uploaded",
      });
    }
  });

  it("never leaks unrelated staggered-command custody on descriptor-free creates and retires v6.6.0-adopted synthetic finalize rows (Astra C1-1b & C1-2)", async () => {
    const path = root();
    const legacyRoot = join(path, "daemon", "resource-store");
    const old = new FrozenResourceStore(legacyRoot);
    // Staggered owners:
    // - A1 (untouched create) & A2 (create-only adopted before retirement): ACKed day 5 -> retired at day 6 + 1ms
    // - B (still LIVE at day 6 + 1ms): ACKed day 6 -> retires at day 7 + 1ms
    // - V1, V2, V3: adopted using exact v6.6.0 synthetic published row shape (no legacy, no legacyResourceCreatedAt)
    const mkLegacy = async (tag: string) => {
      const created = old.create(uploadRequest, `${tag}-create`);
      await old.write(created.uploadId, chunks("test"));
      const res = old.finalize(created.uploadId, undefined, `${tag}-finalize`);
      old.releaseModel(payloadRef(res));
      return { created, res };
    };
    const a1 = await mkLegacy("stagger-a1");
    const a2 = await mkLegacy("stagger-a2");
    const b = await mkLegacy("stagger-b");
    const v1 = await mkLegacy("v660-v1");
    const v2 = await mkLegacy("v660-v2");
    const v3 = await mkLegacy("v660-v3");

    const day1 =
      Math.max(...[a1, a2, b, v1, v2, v3].map((x) => Date.parse(x.res.createdAt))) + 1_000;
    const day5 = day1 + 4 * 86_400_000;
    const day6 = day5 + 86_400_000;
    const day31 = day1 + 30 * 86_400_000;
    clock = day1;

    const f = await open(path);
    const sqlCtx = new ImportContext(f.store.db, f.store.paths.blobs);
    const preparedRes = prepareImportResources(legacyRoot);
    const importReceipt = sqlCtx.transaction(() => preparedRes.apply(sqlCtx));
    expect(importReceipt).toMatchObject({ uploads: 0, resources: 0, legacyIdempotency: "present" });

    const pid = f.store.transaction(() => {
      const g = createPartition(f.store, "global");
      setGlobalGenerationInTx(f.store, g.pid);
      return g.pid;
    });
    const day1Iso = new Date(day1).toISOString();
    const day31Iso = new Date(day31).toISOString();
    const frameBase = {
      partition: "global",
      epoch: "e",
      previousFrameHash: "0",
      frameHash: "1",
      byteOffset: 0,
    };
    const respRef = {
      resourceId: "res-resp-stagger",
      sha256: `sha256:${"c".repeat(64)}`,
      sizeBytes: 12,
    };
    const mkFrames = (seqStart: number, cmdId: string, reqRes: typeof a1.res, ackMs: number) => [
      {
        ...frameBase,
        seq: seqStart,
        time: day1Iso,
        type: "command.accepted" as const,
        payload: {
          keyDigest: `kd-${cmdId}`,
          requestDigest: `rd-${cmdId}`,
          record: {
            id: cmdId,
            state: "queued" as const,
            createdAt: day1Iso,
            params: { kind: "model", request: payloadRef(reqRes) },
          },
        },
      },
      {
        ...frameBase,
        seq: seqStart + 1,
        time: day1Iso,
        type: "command.updated" as const,
        payload: {
          record: {
            id: cmdId,
            state: "succeeded" as const,
            createdAt: day1Iso,
            finishedAt: day1Iso,
            result: {
              lifecycle: "succeeded",
              dispatch: { state: "response_received", startedAt: day1Iso, route: null },
              response: { state: "ready", ref: respRef, readyAt: day1Iso, expiresAt: day31Iso },
              usage: {},
              cost: null,
              problem: null,
            },
          },
        },
      },
      {
        ...frameBase,
        seq: seqStart + 2,
        time: new Date(ackMs).toISOString(),
        type: "command.updated" as const,
        payload: {
          record: {
            id: cmdId,
            state: "succeeded" as const,
            createdAt: day1Iso,
            finishedAt: day1Iso,
            result: {
              lifecycle: "succeeded",
              dispatch: { state: "response_received", startedAt: day1Iso, route: null },
              response: {
                state: "acknowledged",
                ref: respRef,
                releasedAt: new Date(ackMs).toISOString(),
              },
              usage: {},
              cost: null,
              problem: null,
            },
          },
        },
      },
    ];
    const applyBatch = prepareImportRecords(sqlCtx, [
      ...mkFrames(1, "cmd-a1", a1.res, day5),
      ...mkFrames(4, "cmd-a2", a2.res, day5),
      ...mkFrames(7, "cmd-b", b.res, day6),
      ...mkFrames(10, "cmd-v1", v1.res, day5),
      ...mkFrames(13, "cmd-v2", v2.res, day5),
      ...mkFrames(16, "cmd-v3", v3.res, day5),
    ]);
    sqlCtx.transaction(() => {
      applyBatch(pid);
      sqlCtx.prepare("UPDATE command SET live = 1 WHERE pid = ?").run(pid);
    });

    // Adopt A2 create-only at day 1 (finalize never called!)
    expect(f.resources.create(uploadRequest, "stagger-a2-create")).toEqual(a2.created);

    // Seed exact v6.6.0-adopted synthetic published upload rows + SQL create/finalize bindings for V1, V2, V3
    // (no `legacy`, no `legacyResourceCreatedAt`, no `finalization`).
    const seedV660Adopted = (pair: typeof v1, tag: string) => {
      runMutation(f.store, (tx) => {
        putUploadInTx(tx, {
          request: {
            kind: pair.res.kind,
            mime: pair.res.mime,
            name: pair.res.name,
            sizeBytes: pair.res.sizeBytes,
            purpose: pair.res.purpose,
          },
          status: {
            uploadId: pair.created.uploadId,
            state: "uploaded",
            receivedBytes: pair.res.sizeBytes,
            expectedBytes: pair.res.sizeBytes,
          },
          state: "published",
          finalizeSha: null,
          resourceId: pair.res.resourceId,
        });
        const ins = tx.prepare(
          `INSERT INTO idempotency(owner,pid,key_digest,operation,request_digest,target_id,result,created_at)
           VALUES('upload',0,?,?,?,?,?,?)`,
        );
        ins.run(
          uploadKeyDigest("create", `${tag}-create`),
          "create",
          hashJson(uploadRequest),
          pair.created.uploadId,
          Buffer.from(JSON.stringify(pair.created)),
          day1Iso,
        );
        ins.run(
          uploadKeyDigest("finalize", `${tag}-finalize`),
          "finalize",
          hashJson({ uploadId: pair.created.uploadId, expectedSha256: null }),
          pair.created.uploadId,
          Buffer.from(JSON.stringify(pair.res)),
          day1Iso,
        );
      });
    };
    seedV660Adopted(v1, "v660-v1");
    seedV660Adopted(v2, "v660-v2");
    seedV660Adopted(v3, "v660-v3");

    // During custody (day 5 + 1h): v6.6.0-adopted rows replay cleanly.
    clock = day5 + 60 * 60_000;
    expect(f.resources.create(uploadRequest, "v660-v1-create")).toEqual(v1.created);
    expect(await f.resources.finalize(v1.created.uploadId, undefined, "v660-v1-finalize")).toEqual(
      v1.res,
    );

    // 0. Isolate V3 point lookup BEFORE any sweep runs (Astra Low): V3 upload + 2 SQL bindings exist before,
    //    and direct point lookup alone deletes the synthetic row + both bindings!
    clock = day6 + 1;
    f.store.transaction(() => {
      f.store.prepare("DELETE FROM command WHERE id IN ('cmd-v2','cmd-v3')").run();
    });
    expect(readUploadRow(f.store, v3.created.uploadId)).toBeDefined();
    expect(
      f.store
        .prepare("SELECT count(*) AS n FROM idempotency WHERE target_id = ?")
        .get(v3.created.uploadId),
    ).toEqual({ n: 2 });
    await expect(
      f.resources.finalize(v3.created.uploadId, undefined, "v660-v3-finalize"),
    ).rejects.toThrow(/no such upload/);
    expect(readUploadRow(f.store, v3.created.uploadId)).toBeUndefined();
    expect(
      f.store
        .prepare("SELECT count(*) AS n FROM idempotency WHERE target_id = ?")
        .get(v3.created.uploadId),
    ).toEqual({ n: 0 });
    const freshV3 = f.resources.create(uploadRequest, "v660-v3-create");
    expect(freshV3.uploadId).not.toBe(v3.created.uploadId);
    await expect(f.resources.write(freshV3.uploadId, chunks("test"))).resolves.toMatchObject({
      uploadId: freshV3.uploadId,
      state: "uploaded",
    });
    // Astra Major #2: reusing the expired legacy finalize key on the NEW written upload succeeds!
    const republishedV3 = await f.resources.finalize(
      freshV3.uploadId,
      undefined,
      "v660-v3-finalize",
    );
    expect(republishedV3.resourceId).not.toBe(v3.res.resourceId);

    // At day 6 + 1ms: A1, A2, V1 retire via pruner while Command B stays LIVE!
    const pruner = new SqlCommandPruner(f.store, f.blobs);
    expect(pruner.pruneHistory(500, 0, clock).sort()).toEqual(["cmd-a1", "cmd-a2", "cmd-v1"]);
    // Command B is still alive!
    expect(f.store.prepare("SELECT id FROM command WHERE id='cmd-b'").get()).toEqual({
      id: "cmd-b",
    });

    // 1. Live Command B's finalize STILL proves exact per-resource custody and replays cleanly!
    expect(await f.resources.finalize(b.created.uploadId, undefined, "stagger-b-finalize")).toEqual(
      b.res,
    );
    expect(f.resources.create(uploadRequest, "stagger-b-create")).toEqual(b.created);

    // 2. Retired A1 (untouched) & A2 (create-only adopted) MUST mint fresh writable uploads even while B is LIVE,
    //    and reusing their expired finalize keys on those fresh uploads must publish cleanly (Astra Major #2)!
    for (const [tag, pair] of [
      ["stagger-a1", a1],
      ["stagger-a2", a2],
    ] as const) {
      const fresh = f.resources.create(uploadRequest, `${tag}-create`);
      expect(fresh.uploadId).not.toBe(pair.created.uploadId);
      expect(f.resources.status(fresh.uploadId)).toMatchObject({
        uploadId: fresh.uploadId,
        state: "open",
      });
      await expect(f.resources.write(fresh.uploadId, chunks("test"))).resolves.toMatchObject({
        uploadId: fresh.uploadId,
        state: "uploaded",
      });
      const republished = await f.resources.finalize(fresh.uploadId, undefined, `${tag}-finalize`);
      expect(republished.resourceId).not.toBe(pair.res.resourceId);
      expect(
        f.store
          .prepare("SELECT count(*) AS n FROM idempotency WHERE target_id = ?")
          .get(pair.created.uploadId),
      ).toEqual({ n: 0 });
    }
    // Astra W2-1 3rd-generation reuse: after the replacement SQL upload for stagger-a1 releases and
    // expires at +24h+1ms, reusing stagger-a1-create with a DIFFERENT request (changed name) mints
    // a new upload instead of hitting 409 against the superseded pre-SQL JSON receipt!
    const a1ReplBinding = f.store
      .prepare("SELECT target_id FROM idempotency WHERE owner='upload' AND pid=0 AND key_digest=?")
      .get(uploadKeyDigest("create", "stagger-a1-create")) as { target_id: string };
    const a1ReplUpload = readUploadRow(f.store, a1ReplBinding.target_id)!;
    const a1ReplRes = readResourceRow(f.store, a1ReplUpload.resourceId!)!.resource;
    f.resources.releaseModel(payloadRef(a1ReplRes));
    const savedClock = clock;
    clock += MODEL_UPLOAD_BINDING_RETENTION_MS + 1;
    const thirdGen = f.resources.create(
      { ...uploadRequest, name: "renamed-third-gen.json" },
      "stagger-a1-create",
    );
    expect(thirdGen.uploadId).not.toBe(a1.created.uploadId);
    expect(thirdGen.uploadId).not.toBe(a1ReplBinding.target_id);
    expect(f.resources.status(thirdGen.uploadId)).toMatchObject({
      uploadId: thirdGen.uploadId,
      state: "open",
    });
    clock = savedClock;

    // 3. v6.6.0-adopted V1 (pruned by SqlCommandPruner) expires cleanly and allows full create->write->finalize reuse!
    pruner.pruneHistory(500, 0, clock);
    expect(readUploadRow(f.store, v1.created.uploadId)).toBeUndefined();
    await expect(
      f.resources.finalize(v1.created.uploadId, undefined, "v660-v1-finalize"),
    ).rejects.toThrow(/no such upload/);
    const freshV1 = f.resources.create(uploadRequest, "v660-v1-create");
    expect(freshV1.uploadId).not.toBe(v1.created.uploadId);
    await expect(f.resources.write(freshV1.uploadId, chunks("test"))).resolves.toMatchObject({
      uploadId: freshV1.uploadId,
      state: "uploaded",
    });
    expect(
      (await f.resources.finalize(freshV1.uploadId, undefined, "v660-v1-finalize")).resourceId,
    ).not.toBe(v1.res.resourceId);
    expect(
      f.store
        .prepare("SELECT count(*) AS n FROM idempotency WHERE target_id = ?")
        .get(v1.created.uploadId),
    ).toEqual({ n: 0 });

    // Recreate both legacy bindings to exercise the binding sweep in isolation.
    const v2Keys = () =>
      f.store
        .prepare(
          "SELECT operation,key_digest FROM idempotency WHERE owner='upload' AND pid=0 AND target_id=? ORDER BY operation",
        )
        .all(v2.created.uploadId);
    expect(v2Keys()).toEqual([]);
    seedV660Adopted(v2, "v660-v2-sweep");
    expect(v2Keys()).toEqual([
      { operation: "create", key_digest: uploadKeyDigest("create", "v660-v2-sweep-create") },
      { operation: "finalize", key_digest: uploadKeyDigest("finalize", "v660-v2-sweep-finalize") },
    ]);
    clock = day1 + 40 * 86_400_000;
    const sweepScan = await new UploadBindings(f.store).prune();
    expect(sweepScan.removed).toBeGreaterThanOrEqual(2);
    expect(readUploadRow(f.store, v2.created.uploadId)).toBeUndefined();
    expect(v2Keys()).toEqual([]);
    await expect(
      f.resources.finalize(v2.created.uploadId, undefined, "v660-v2-finalize"),
    ).rejects.toThrow(/no such upload/);
    const freshV2 = f.resources.create(uploadRequest, "v660-v2-create");
    expect(freshV2.uploadId).not.toBe(v2.created.uploadId);
    expect(f.resources.status(freshV2.uploadId)).toMatchObject({
      uploadId: freshV2.uploadId,
      state: "open",
    });

    // B stayed live in the first pass. At day 1 + 40 days it is well past expiry.
    expect(pruner.pruneHistory(500, 0, clock)).toEqual(["cmd-b"]);
    pruner.pruneHistory(500, 0, clock);
    await expect(
      f.resources.finalize(b.created.uploadId, undefined, "stagger-b-finalize"),
    ).rejects.toThrow(/no such upload/);
  });

  it("refuses cross-purpose model takeover of live ordinary attachment keys and sweeps v6.6.0 resource-backed synthetic model rows (Opus L-1, Astra Critical #2 & Major #1)", async () => {
    const path = root();
    const legacyRoot = join(path, "daemon", "resource-store");
    const old = new FrozenResourceStore(legacyRoot);
    const ordReq = {
      kind: "file" as const,
      mime: "text/plain",
      name: "ordinary.txt",
      sizeBytes: 4,
    };
    const ordModelMismatch = { ...ordReq, purpose: "model" as const };

    // 1. Two ordinary attachments finalized pre-SQL (resources still ready; no upload rows in SQL).
    const ordUntouched = old.create(ordReq, "ord-untouched");
    await old.write(ordUntouched.uploadId, chunks("test"));
    const ordUntouchedRes = old.finalize(ordUntouched.uploadId, undefined, "ord-untouched-fin");

    const ordAdopted = old.create(ordReq, "ord-adopted");
    await old.write(ordAdopted.uploadId, chunks("test"));
    const ordAdoptedRes = old.finalize(ordAdopted.uploadId, undefined, "ord-adopted-fin");

    // 2. One model resource finalized pre-SQL (resource still ready -> imported into SQL), adopted by v6.6.0!
    const modCreate = old.create(uploadRequest, "v660-res-backed-create");
    await old.write(modCreate.uploadId, chunks("test"));
    const modRes = old.finalize(modCreate.uploadId, undefined, "v660-res-backed-fin");

    const day1 =
      Math.max(
        Date.parse(ordUntouchedRes.createdAt),
        Date.parse(ordAdoptedRes.createdAt),
        Date.parse(modRes.createdAt),
      ) + 1_000;
    clock = day1;
    const f = await open(path);
    const sqlCtx = new ImportContext(f.store.db, f.store.paths.blobs);
    const preparedRes = prepareImportResources(legacyRoot);
    sqlCtx.transaction(() => preparedRes.apply(sqlCtx));

    // Simulate v6.6.0 SQL adoption of `ord-adopted` (create-only, no upload row) and `v660-res-backed` (synthetic published row, no `legacy`, no `finalization`, WITH imported resource row).
    const day1Iso = new Date(day1).toISOString();
    f.store.transaction(() => {
      const ins = f.store.prepare(
        `INSERT INTO idempotency(owner,pid,key_digest,operation,request_digest,target_id,result,created_at)
         VALUES('upload',0,?,?,?,?,?,?)`,
      );
      ins.run(
        uploadKeyDigest("create", "ord-adopted"),
        "create",
        hashJson(ordReq),
        ordAdopted.uploadId,
        Buffer.from(JSON.stringify(ordAdopted)),
        day1Iso,
      );
      putUploadInTx(f.store, {
        request: uploadRequest,
        status: {
          uploadId: modCreate.uploadId,
          state: "uploaded",
          receivedBytes: modRes.sizeBytes,
          expectedBytes: modRes.sizeBytes,
        },
        state: "published",
        finalizeSha: null,
        resourceId: modRes.resourceId,
      });
      ins.run(
        uploadKeyDigest("create", "v660-res-backed-create"),
        "create",
        hashJson(uploadRequest),
        modCreate.uploadId,
        Buffer.from(JSON.stringify(modCreate)),
        day1Iso,
      );
      ins.run(
        uploadKeyDigest("finalize", "v660-res-backed-fin"),
        "finalize",
        hashJson({ uploadId: modCreate.uploadId, expectedSha256: null }),
        modCreate.uploadId,
        Buffer.from(JSON.stringify(modRes)),
        day1Iso,
      );
    });

    // At SQL age 2 days: mismatched `purpose: "model"` retry MUST throw 409 idempotency_conflict on BOTH ordinary keys,
    // and the original ordinary create request MUST continue replaying its original upload!
    clock = day1 + 2 * 86_400_000;
    for (const [key, expected] of [
      ["ord-untouched", ordUntouched],
      ["ord-adopted", ordAdopted],
    ] as const) {
      expect(() => f.resources.create(ordModelMismatch, key)).toThrow(/idempotency key/);
      expect(f.resources.create(ordReq, key)).toEqual(expected);
    }

    // Release the v6.6.0 resource-backed synthetic model upload and advance 24h + 1ms:
    // pruneModelUploads MUST sweep upload, resource, and bindings cleanly!
    f.resources.releaseModel(payloadRef(modRes));
    clock += MODEL_UPLOAD_BINDING_RETENTION_MS + 1;
    new SqlCommandPruner(f.store, f.blobs, { maxCallMs: 10_000 }).pruneHistory(
      500,
      30 * 86_400_000,
      clock,
    );
    expect(readUploadRow(f.store, modCreate.uploadId)).toBeUndefined();
    expect(readResourceRow(f.store, modRes.resourceId)).toBeUndefined();
    expect(
      f.store
        .prepare("SELECT count(*) AS n FROM idempotency WHERE target_id = ?")
        .get(modCreate.uploadId),
    ).toEqual({ n: 0 });
    await expect(
      f.resources.finalize(modCreate.uploadId, undefined, "v660-res-backed-fin"),
    ).rejects.toThrow(/no such upload/);
    const freshMod = f.resources.create(uploadRequest, "v660-res-backed-create");
    expect(freshMod.uploadId).not.toBe(modCreate.uploadId);
    await expect(f.resources.write(freshMod.uploadId, chunks("test"))).resolves.toMatchObject({
      uploadId: freshMod.uploadId,
      state: "uploaded",
    });
    expect(
      (await f.resources.finalize(freshMod.uploadId, undefined, "v660-res-backed-fin")).resourceId,
    ).not.toBe(modRes.resourceId);
    await f.resources.drainCleanup();
    expect(f.logs).toEqual([]);
  });

  it("runs zero table scans on legacy create lookup and never floods retired_legacy_uploads when pruning v4.0-v6.6.0 SQL uploads (Opus P1)", async () => {
    const path = root();
    const legacyRoot = join(path, "daemon", "resource-store");
    const old = new FrozenResourceStore(legacyRoot);
    const hitReq = { ...uploadRequest, sizeBytes: 4242 };
    const staleHit = old.create(hitReq, "stale-p1-hit");
    await old.write(staleHit.uploadId, chunks("x".repeat(4242)));
    const staleHitRes = old.finalize(staleHit.uploadId, undefined, "stale-p1-hit-fin");
    old.releaseModel(payloadRef(staleHitRes));

    // Store created 3 days before `clock` (simulating upgraded v4.0-v6.6.0 store).
    const createdAt = Date.parse(staleHitRes.createdAt) + 1_000;
    clock = createdAt;
    const f = await open(path);
    legacyMarker(f, "present");

    // Seed 1 pre-existing real retired legacy ID + 600 v4.0-v6.6.0-shaped SQL uploads (no `$.sql`, no uploads/*.json)
    // + 1 unrelated live `ready` model resource of size 4242.
    const releasedAt = new Date(createdAt + 1_000).toISOString();
    f.store.transaction(() => {
      f.store
        .prepare(
          "INSERT INTO meta(key,value) VALUES('retired_legacy_uploads',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(JSON.stringify({ pinned: ["upl-pinned-real"], recent: ["upl-recent-real"] }));
      // Unrelated live ready resource matching sizeBytes=4242:
      putResourceInTx(f.store, {
        resource: {
          resourceId: "res-unrelated-4242",
          purpose: "model",
          kind: "file",
          mime: "application/json",
          name: "other.json",
          sha256: `sha256:${"a".repeat(64)}`,
          sizeBytes: 4242,
          createdAt: releasedAt,
          deduplicated: false,
        },
        state: "ready",
        releasedAt: null,
        expiresAt: null,
      });
      const insUpload = f.store.prepare(
        "INSERT INTO upload(id,state,received_bytes,expected_bytes,finalize_sha,body) VALUES(?,'published',4,4,NULL,?)",
      );
      const insRes = f.store.prepare(
        "INSERT INTO resource(id,purpose,kind,sha256,size_bytes,state,created_at,released_at,body) VALUES(?,'model','file',?,4,'released',?,?,?)",
      );
      for (let i = 0; i < 600; i++) {
        const uid = `upl-v660-sql-${i}`;
        const rid = `res-v660-sql-${i}`;
        const sha = `${String(i).padStart(8, "0")}${"e".repeat(56)}`;
        const resObj = {
          resourceId: rid,
          purpose: "model",
          kind: "file",
          mime: "application/json",
          name: "request.json",
          sha256: `sha256:${sha}`,
          sizeBytes: 4,
          createdAt: releasedAt,
          deduplicated: false,
        };
        insRes.run(rid, sha, releasedAt, releasedAt, Buffer.from(JSON.stringify(resObj)));
        insUpload.run(
          uid,
          Buffer.from(
            JSON.stringify({
              request: uploadRequest,
              status: { uploadId: uid, state: "uploaded", receivedBytes: 4, expectedBytes: 4 },
              resourceId: rid,
              finalization: {
                keyDigest: `kd-${i}`,
                requestDigest: "req",
                result: resObj,
              },
            }),
          ),
        );
      }
    });

    clock = createdAt + 3 * 86_400_000;

    // 1. Replaying stale-p1-hit must run ZERO upload/resource/command scans and mint a fresh writable upload
    // despite the unrelated live ready resource of size 4242!
    const {
      result: fresh,
      reads,
      prepared: preparedSql,
    } = observeReads(f.store, () => f.resources.create(hitReq, "stale-p1-hit"));
    const plans = reads.map((read) => read.plan()).join("\n");
    expect(plans).toContain("SEARCH upload USING INDEX");
    expect(plans).not.toMatch(/\bSCAN (?!CONSTANT ROW)/i);
    expect(fresh.uploadId).not.toBe(staleHit.uploadId);
    expect(f.resources.status(fresh.uploadId)).toMatchObject({
      uploadId: fresh.uploadId,
      state: "open",
    });
    await expect(
      f.resources.write(fresh.uploadId, chunks("x".repeat(4242))),
    ).resolves.toMatchObject({ uploadId: fresh.uploadId, state: "uploaded" });
    expect(
      preparedSql.filter((sql) =>
        /\bFROM\s+(?:upload|resource|command)\b.*\bORDER BY\b/i.test(sql),
      ),
    ).toEqual([]);

    // 2. Pruning all 600 v4.0-v6.6.0-shaped SQL uploads must NOT flood or evict retired_legacy_uploads!
    const pruner = new SqlCommandPruner(f.store, f.blobs, { maxCallMs: 10_000 });
    for (let pass = 0; pass < 5; pass++) {
      pruner.pruneHistory(500, 30 * 86_400_000, clock);
    }
    expect(
      Number(
        (
          f.store
            .prepare("SELECT count(*) AS n FROM upload WHERE id LIKE 'upl-v660-sql-%'")
            .get() as { n: number }
        ).n,
      ),
    ).toBe(0);
    const retiredRow = f.store
      .prepare("SELECT value FROM meta WHERE key='retired_legacy_uploads'")
      .get() as { value: string };
    expect(JSON.parse(retiredRow.value)).toEqual({
      pinned: ["upl-pinned-real"],
      recent: ["upl-recent-real", staleHit.uploadId],
    });
  });

  it("keeps pid0 bindings across global quarantine and disables legacy reads when marked absent", async () => {
    const f = await open();
    const original = f.store.transaction(() => {
      const global = createPartition(f.store, "global");
      setGlobalGenerationInTx(f.store, global.pid);
      return global;
    });
    const initial = await uploaded(f);
    const resource = await f.resources.finalize(initial.uploadId, undefined, "f");
    const next = f.store.transaction(() =>
      quarantineGenerationInTx(f.store, original.pid, {
        epoch: "d".repeat(32),
        createdAt: new Date(clock).toISOString(),
      }),
    );
    expect(partitionById(f.store, original.pid)?.status).toBe("quarantined");
    expect(next.pid).not.toBe(original.pid);
    expect(globalGeneration(f.store)?.pid).toBe(next.pid);
    expect(f.resources.create(uploadRequest, "create")).toEqual(initial);
    expect(await f.resources.finalize(initial.uploadId, undefined, "f")).toEqual(resource);
    legacyMarker(f, "absent");
    const reads = vi.mocked(fs.readFileSync).mockClear();
    f.resources.create(uploadRequest, "new");
    expect(reads).not.toHaveBeenCalled();
    legacyMarker(f, "present");
    const dir = join(f.store.paths.resourceStore, "idempotency");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      join(dir, `${uploadKeyDigest("create", "conflict")}.json`),
      JSON.stringify({
        operation: "create",
        key: "conflict",
        requestDigest: hashJson({ ...uploadRequest, sizeBytes: 9 }),
        result: initial,
      }),
    );
    expect(() => f.resources.create(uploadRequest, "conflict")).toThrow(/idempotency key/);
    fs.writeFileSync(join(dir, `${uploadKeyDigest("finalize", "raw-bad-key")}.json`), "{invalid");
    await expect(f.resources.finalize("unknown", undefined, "raw-bad-key")).rejects.toThrow(
      refusal("finalize", "raw-bad-key", "invalid"),
    );
  });

  it("refuses present invalid create keys without minting an upload and retries after repair", async () => {
    const f = await open();
    legacyMarker(f, "present");
    const dir = join(f.store.paths.resourceStore, "idempotency");
    fs.mkdirSync(dir, { recursive: true });
    const key = "raw-key-historical";
    const path = join(dir, `${uploadKeyDigest("create", key)}.json`);
    const record = {
      operation: "create",
      key,
      requestDigest: hashJson(uploadRequest),
      result: { uploadId: "upl-legacy", state: "open", receivedBytes: 0, expectedBytes: 4 },
    };
    const before = bindings(f);
    for (const body of [
      "{invalid",
      JSON.stringify({ ...record, key: "other" }),
      JSON.stringify({ ...record, result: {} }),
    ]) {
      fs.writeFileSync(path, body);
      expect(() => f.resources.create(uploadRequest, key)).toThrow(
        refusal("create", key, "invalid"),
      );
      expect(bindings(f)).toBe(before);
      expect(f.store.prepare("SELECT count(*) AS n FROM upload").get()).toEqual({ n: 0 });
    }
    fs.mkdirSync(f.store.paths.uploads, { recursive: true });
    fs.writeFileSync(join(f.store.paths.uploads, "upl-legacy.part"), "");
    runMutation(f.store, (tx) =>
      putUploadInTx(tx, {
        request: uploadRequest,
        status: record.result as any,
        state: "open",
        finalizeSha: null,
        legacy: true,
      }),
    );
    fs.writeFileSync(path, JSON.stringify(record));
    expect(f.resources.create(uploadRequest, key).uploadId).toBe("upl-legacy");
    expect(f.resources.status("upl-legacy")).toMatchObject({
      uploadId: "upl-legacy",
      state: "open",
    });
    expect(bindings(f)).toBe(before + 1);
    // SQL is now authoritative; a corrupt legacy copy cannot overwrite the adopted receipt.
    fs.writeFileSync(path, "{invalid");
    expect(f.resources.create(uploadRequest, key).uploadId).toBe("upl-legacy");
  });

  it("treats only ENOENT as absence; a non-ENOENT read failure is retryable", async () => {
    const f = await open();
    legacyMarker(f, "present");
    const key = "read-failure";
    const path = join(
      f.store.paths.resourceStore,
      "idempotency",
      `${uploadKeyDigest("create", key)}.json`,
    );
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    for (const code of ["EACCES", "EIO", "ENOTDIR"]) {
      vi.mocked(fs.readFileSync).mockImplementation(((name: string, ...args: unknown[]) => {
        if (String(name) === path) throw Object.assign(new Error(`denied ${path}`), { code, path });
        return (actual.readFileSync as (...args: unknown[]) => unknown)(name, ...args);
      }) as typeof fs.readFileSync);
      expect(() => f.resources.create(uploadRequest, key)).toThrow(
        refusal("create", key, "read_failed", code),
      );
      // The native message and absolute path stay on the local cause only.
      expect(() => f.resources.create(uploadRequest, key)).toThrow(
        expect.objectContaining({
          message: expect.not.stringContaining("denied"),
          cause: expect.objectContaining({ code }),
        }),
      );
      expect(() => f.resources.create(uploadRequest, key)).toThrow(
        expect.objectContaining({
          message: expect.not.stringContaining(f.store.paths.resourceStore),
        }),
      );
      expect(f.store.prepare("SELECT count(*) AS n FROM upload").get()).toEqual({ n: 0 });
    }
    vi.mocked(fs.readFileSync).mockImplementation(actual.readFileSync);
    // The missing file is a confirmed ENOENT, so a new command can now be admitted.
    expect(f.resources.create(uploadRequest, key).state).toBe("open");
  });
});

describe("upload binding scan", () => {
  /** `count` finalized uploads (two bindings each), released at the current clock when asked. */
  async function uploads(f: ResourceFixture, count: number, release = false) {
    for (let i = 0; i < count; i += 1) {
      const upload = await uploaded(f, `create-${i}`);
      const resource = await f.resources.finalize(upload.uploadId, undefined, `finalize-${i}`);
      if (release) f.resources.releaseModel(payloadRef(resource));
    }
  }
  const yields = () => vi.mocked(timers.setImmediate).mock.calls.length;
  /** The scan's next `after` yields pass; the one after them cancels it. */
  async function cancelAfter(turns: number): Promise<AbortSignal> {
    const stop = new AbortController();
    const actual =
      await vi.importActual<typeof import("node:timers/promises")>("node:timers/promises");
    const mock = vi.mocked(timers.setImmediate).mockClear();
    for (let i = 0; i < turns; i += 1) mock.mockImplementationOnce(actual.setImmediate);
    mock.mockImplementationOnce(((...args: Parameters<typeof actual.setImmediate>) => {
      stop.abort();
      return actual.setImmediate(...args);
    }) as typeof timers.setImmediate);
    return stop.signal;
  }

  it.each([3, 9])(
    "reads one window per turn whatever the store holds (%i uploads)",
    async (count) => {
      const f = await open();
      await uploads(f, count);
      vi.mocked(timers.setImmediate).mockClear();
      const order: string[] = [];
      setImmediate(() => order.push("another caller"));
      expect(
        await new UploadBindings(f.store).prune({ window: 4 }).then((scan) => {
          order.push("scan finished");
          return scan;
        }),
      ).toEqual(finished(0));
      // Two bindings per upload, four examined per synchronous read.
      expect(yields()).toBe(Math.ceil((count * 2) / 4));
      expect(order).toEqual(["another caller", "scan finished"]);
    },
  );

  it("a read returns one window's targets and a transaction settles one batch at most", async () => {
    const f = await open();
    await uploads(f, 6, true);
    clock += UPLOAD_BINDING_RETENTION_MS;
    // Every binding is eligible: the worst case for both bounds.
    // EngineStore caches one statement per SQL string. Observe both executions.
    const boundaries = vi.spyOn(f.store.prepare(UPLOAD_BINDING_WINDOW_END_SQL), "get");
    const windows = vi.spyOn(f.store.prepare(UPLOAD_BINDING_WINDOW_SQL), "all");
    const left: number[] = [];
    const actual =
      await vi.importActual<typeof import("node:timers/promises")>("node:timers/promises");
    vi.mocked(timers.setImmediate)
      .mockClear()
      .mockImplementation(((...args: Parameters<typeof actual.setImmediate>) => {
        left.push(bindings(f));
        return actual.setImmediate(...args);
      }) as typeof timers.setImmediate);
    expect(await new UploadBindings(f.store).prune({ window: 4, batch: 2 })).toEqual(finished(12));
    vi.mocked(timers.setImmediate).mockImplementation(actual.setImmediate);
    expect(boundaries).toHaveBeenCalled();
    expect(windows.mock.calls.length).toBeGreaterThan(1);
    for (const result of windows.mock.results) expect(result.value.length).toBeLessThanOrEqual(4);
    boundaries.mockRestore();
    windows.mockRestore();
    // The window end reads the next rows of the primary key and nothing else.
    expect(queryPlan(f.store, UPLOAD_BINDING_WINDOW_END_SQL).join("\n")).toContain(
      "SEARCH idempotency USING PRIMARY KEY (owner=? AND pid=? AND key_digest>?)",
    );
    // The candidates stay inside (after, end] and reach upload and resource by id.
    const plan = queryPlan(f.store, UPLOAD_BINDING_WINDOW_SQL);
    expect(plan).toEqual(
      expect.arrayContaining([
        "SEARCH i USING PRIMARY KEY (owner=? AND pid=? AND key_digest>? AND key_digest<?)",
        expect.stringMatching(/^SEARCH u USING INDEX \S+ \(id=\?\)(?: LEFT-JOIN)?$/),
        expect.stringMatching(/^SEARCH r USING INDEX \S+ \(id=\?\)(?: LEFT-JOIN)?$/),
      ]),
    );
    expect(plan.filter((line) => line.startsWith("SCAN"))).toEqual([]);
    // Between two yields at most one batch of two targets (four bindings) went.
    const steps = [12, ...left, 0].map((n, i, all) => (i ? all[i - 1]! - n : 0));
    expect(Math.max(...steps)).toBeLessThanOrEqual(4);
    expect(bindings(f)).toBe(0);
  });

  it("settles at most 100 targets in one transaction with the production options", async () => {
    const f = await open();
    await uploads(f, 101, true);
    clock += UPLOAD_BINDING_RETENTION_MS;
    const transaction = f.store.transaction.bind(f.store);
    const deleted: number[] = [];
    vi.spyOn(f.store, "transaction").mockImplementation(((body: () => unknown) => {
      const before = bindings(f);
      const result = transaction(body);
      deleted.push(before - bindings(f));
      return result;
    }) as never);
    expect(await new UploadBindings(f.store).prune()).toEqual(finished(202));
    // Two bindings per target: one full batch, then the rest. The store's own
    // periodic transactions, which delete no binding, may run between them.
    expect(deleted.filter((count) => count > 0)).toEqual([200, 2]);
  }, 60_000);

  it("a failed delete transaction rejects the scan, keeps what was settled and leaves the scan due", async () => {
    const f = await open();
    await uploads(f, 6, true);
    clock += UPLOAD_BINDING_RETENTION_MS;
    const scanner = new UploadBindings(f.store);
    const transaction = f.store.transaction.bind(f.store);
    let deleting = 0;
    // The second transaction that deletes bindings fails inside the store and
    // rolls back. The store's own periodic transactions pass through.
    const failing = vi.spyOn(f.store, "transaction").mockImplementation(((body: () => unknown) =>
      transaction(() => {
        const before = bindings(f);
        const result = body();
        if (bindings(f) < before && (deleting += 1) === 2)
          throw new Error("fixture: the second batch cannot commit");
        return result;
      })) as never);
    await expect(scanner.prune({ window: 4, batch: 2 })).rejects.toThrow(
      "fixture: the second batch cannot commit",
    );
    expect(deleting).toBe(2);
    // The first batch of two targets stays deleted.
    expect(bindings(f)).toBe(8);
    failing.mockRestore();
    // Nothing was stamped as finished, so the same scanner scans again at once.
    expect(await scanner.prune({ window: 4, batch: 2 })).toEqual(finished(8));
    expect(bindings(f)).toBe(0);
  });

  it("deletes every expired target across windows and batches, and nothing else", async () => {
    const f = await open();
    await uploads(f, 5, true);
    const kept = await uploaded(f, "kept");
    const live = await f.resources.finalize(kept.uploadId, undefined, "kept-finalize");
    clock += UPLOAD_BINDING_RETENTION_MS;
    expect(await new UploadBindings(f.store).prune({ window: 3, batch: 2 })).toEqual(finished(10));
    expect(bindings(f)).toBe(2);
    expect(f.resources.create(uploadRequest, "kept")).toEqual(kept);
    expect(await f.resources.finalize(kept.uploadId, undefined, "kept-finalize")).toEqual(live);
  });

  it.each([
    // The yield after the first window: the next step would be a read.
    ["before its next read", 100],
    // The yield before the first batch: the next step would be a settle.
    ["before its next settle", 1],
  ])(
    "a scan cancelled %s stops there, says so and is not stamped as finished",
    async (_where, batch) => {
      const f = await open();
      await uploads(f, 6, true);
      clock += UPLOAD_BINDING_RETENTION_MS;
      const scanner = new UploadBindings(f.store);
      expect(await scanner.prune({ signal: await cancelAfter(0), window: 4, batch })).toEqual({
        removed: 0,
        interrupted: true,
      });
      // One window was read and nothing after it: no further read, no deletion.
      expect(yields()).toBe(1);
      expect(bindings(f)).toBe(12);
      // An interrupted scan is not a finished one: the next call scans at once, from the first key.
      expect(await scanner.prune({ window: 4, batch })).toEqual(finished(12));
      expect(bindings(f)).toBe(0);
    },
  );

  it("a cancelled scan keeps the batches it settled and leaves the rest to the next scan", async () => {
    const f = await open();
    await uploads(f, 6, true);
    clock += UPLOAD_BINDING_RETENTION_MS;
    const scanner = new UploadBindings(f.store);
    // One target (two bindings) per batch: two batches settle before the third yield cancels.
    expect(await scanner.prune({ signal: await cancelAfter(2), window: 4, batch: 1 })).toEqual({
      removed: 4,
      interrupted: true,
    });
    expect(bindings(f)).toBe(8);
    expect(await scanner.prune({ window: 4, batch: 1 })).toEqual(finished(8));
    expect(bindings(f)).toBe(0);
  });

  it("a scan whose signal is already aborted reads nothing and reports the interruption", async () => {
    const f = await open();
    await uploads(f, 2, true);
    clock += UPLOAD_BINDING_RETENTION_MS;
    const prepare = vi.spyOn(f.store, "prepare");
    expect(await new UploadBindings(f.store).prune({ signal: AbortSignal.abort() })).toEqual({
      removed: 0,
      interrupted: true,
    });
    expect(prepare.mock.calls.every(([sql]) => !sql.includes("idempotency"))).toBe(true);
    expect(bindings(f)).toBe(4);
  });

  it("confirms each target when its batch is deleted, not when its window was read", async () => {
    const f = await open();
    const upload = await uploaded(f, "revived");
    const resource = await f.resources.finalize(upload.uploadId, undefined, "revived-finalize");
    f.resources.releaseModel(payloadRef(resource));
    await uploads(f, 2, true);
    clock += UPLOAD_BINDING_RETENTION_MS;
    const actual =
      await vi.importActual<typeof import("node:timers/promises")>("node:timers/promises");
    // Every window is read before the one batch settles; meanwhile one resource is live again.
    vi.mocked(timers.setImmediate)
      .mockClear()
      .mockImplementationOnce(((...args: Parameters<typeof actual.setImmediate>) => {
        f.store.transaction(() =>
          putResourceInTx(f.store, {
            resource,
            state: "ready",
            releasedAt: null,
            expiresAt: null,
          }),
        );
        return actual.setImmediate(...args);
      }) as typeof timers.setImmediate);
    expect(await new UploadBindings(f.store).prune({ batch: 100 })).toEqual(finished(4));
    expect(bindings(f)).toBe(2);
    expect(f.resources.create(uploadRequest, "revived")).toEqual(upload);
    expect(await f.resources.finalize(upload.uploadId, undefined, "revived-finalize")).toEqual(
      resource,
    );
  });

  it("does not repeat a finished scan before the age revisit, but scans when the clock moved back", async () => {
    const f = await open();
    await uploads(f, 3, true);
    await uploaded(f, "kept");
    const scanner = new UploadBindings(f.store);
    clock += UPLOAD_BINDING_RETENTION_MS;
    expect(await scanner.prune()).toEqual(finished(6));
    clock += RETENTION_AGE_REVISIT_MS - 1;
    vi.mocked(timers.setImmediate).mockClear();
    expect(await scanner.prune()).toEqual(finished(0));
    expect(yields()).toBe(0);
    // No scan is due, so a cancelled pass cut nothing short.
    expect(await scanner.prune({ signal: AbortSignal.abort() })).toEqual(finished(0));
    clock += 1;
    expect(await scanner.prune()).toEqual(finished(0));
    expect(yields()).toBe(1);
    // A clock set back proves no elapsed time: the scan runs instead of waiting for it to catch up.
    clock -= 24 * 60 * 60 * 1_000;
    vi.mocked(timers.setImmediate).mockClear();
    expect(await scanner.prune()).toEqual(finished(0));
    expect(yields()).toBe(1);
  });

  it("finds an expired resource that has no release time by its expiry", async () => {
    const f = await open();
    const upload = await uploaded(f);
    const resource = await f.resources.finalize(upload.uploadId, undefined, "finalize");
    clock += 2 * day;
    f.store.transaction(() =>
      putResourceInTx(f.store, {
        resource,
        state: "expired",
        releasedAt: null,
        expiresAt: new Date(clock).toISOString(),
      }),
    );
    clock += 30 * day - 1;
    expect(await new UploadBindings(f.store).prune()).toEqual(finished(0));
    expect(bindings(f)).toBe(2);
    clock += 1;
    expect(await new UploadBindings(f.store).prune()).toEqual(finished(2));
    expect(bindings(f)).toBe(0);
  });

  it("short-circuits >= 5,000 bindings younger than 30 days on i.created_at <= ?3 with zero upload/resource reads in < 50ms (#683, Opus C-1 & m-10)", async () => {
    const f = await open();
    // Prove at the VDBE opcode level that `i.created_at > ?3` jumps BEFORE any SeekRowid on upload/resource!
    const opcodes = f.store.prepare(`EXPLAIN ${UPLOAD_BINDING_WINDOW_SQL}`).all() as Array<{
      addr: number;
      opcode: string;
      p1: number;
      p2: number;
      p3: number;
      comment?: string;
    }>;
    const openCursors = new Map<number, number>();
    for (const op of opcodes) {
      if (op.opcode === "OpenRead") openCursors.set(op.p1, op.p2);
    }
    const idempotencyRoot = Number(
      (
        f.store
          .prepare("SELECT rootpage FROM sqlite_master WHERE type='table' AND name='idempotency'")
          .get() as { rootpage: number }
      ).rootpage,
    );
    const uploadRoots = new Set(
      (
        f.store
          .prepare("SELECT rootpage FROM sqlite_master WHERE tbl_name='upload' AND rootpage > 0")
          .all() as Array<{ rootpage: number }>
      ).map((r) => Number(r.rootpage)),
    );
    const cursorI = [...openCursors.entries()].find(([, root]) => root === idempotencyRoot)?.[0];
    const uploadCursors = new Set(
      [...openCursors.entries()].filter(([, root]) => uploadRoots.has(root)).map(([c]) => c),
    );
    expect(cursorI).toBeDefined();
    expect(uploadCursors.size).toBeGreaterThan(0);
    // Column 7 of `idempotency` is `created_at`: it must be read and compared BEFORE any seek on `upload`!
    const ageCheckAddr = opcodes.find(
      (op) => op.opcode === "Column" && op.p1 === cursorI && op.p2 === 7,
    )?.addr;
    const firstUploadSeekAddr = opcodes.find(
      (op) =>
        (op.opcode === "SeekRowid" || op.opcode === "SeekGE" || op.opcode === "IdxRowid") &&
        uploadCursors.has(op.p1),
    )?.addr;
    expect(ageCheckAddr).toBeDefined();
    expect(firstUploadSeekAddr).toBeDefined();
    expect(ageCheckAddr!).toBeLessThan(firstUploadSeekAddr!);

    // Seed 5,200 bindings (2,600 model at -2d, 2,600 ordinary at -29d) whose `upload.body` is malformed JSON:
    // if SQLite touched even ONE `upload` row's `json_extract(CAST(u.body AS TEXT), '$.resourceId')`,
    // the query would immediately throw `malformed JSON`!
    const modelCreatedAt = new Date(clock - 2 * 86_400_000).toISOString();
    const ordCreatedAt = new Date(clock - 29 * 86_400_000).toISOString();
    f.store.transaction(() => {
      const insUpload = f.store.prepare(
        "INSERT INTO upload(id,state,received_bytes,expected_bytes,finalize_sha,body) VALUES(?,'published',4,4,NULL,?)",
      );
      const insBinding = f.store.prepare(
        "INSERT INTO idempotency(owner,pid,key_digest,operation,request_digest,target_id,result,created_at) VALUES('upload',0,?,'create','req',?,NULL,?)",
      );
      // Seed at least 1 row in `resource` so SQLite does not short-circuit on an empty `resource` B-tree!
      f.store
        .prepare(
          "INSERT INTO resource(id,purpose,kind,sha256,size_bytes,state,created_at,released_at,body) VALUES('res-anchor','model','file','sha',4,'released',?,?,x'7b7d')",
        )
        .run(ordCreatedAt, ordCreatedAt);
      const poisonBody = Buffer.from("{poison-unreadable-upload-body");
      for (let i = 0; i < 5_200; i++) {
        const uplId = `upl-scale-${i}`;
        insUpload.run(uplId, poisonBody);
        insBinding.run(
          `${String(i).padStart(8, "0")}${"a".repeat(56)}`,
          uplId,
          i % 2 === 0 ? modelCreatedAt : ordCreatedAt,
        );
      }
    });

    const workBefore =
      processTiming.facts().work.find((entry) => entry.kind === "prune.terminal")?.lifetime.count ??
      0;
    const actual =
      await vi.importActual<typeof import("node:timers/promises")>("node:timers/promises");
    vi.mocked(timers.setImmediate).mockImplementation(actual.setImmediate);

    const startMs = performance.now();
    const scan = await new UploadBindings(f.store).prune();
    const elapsedMs = performance.now() - startMs;

    expect(scan).toEqual(finished(0));
    expect(elapsedMs).toBeLessThan(50);
    const workAfter =
      processTiming.facts().work.find((entry) => entry.kind === "prune.terminal")?.lifetime.count ??
      0;
    expect(workAfter).toBeGreaterThan(workBefore); // Opus m-10: synchronous steps attributed to `prune.terminal`!

    // Positive direction of the poison guard: once bindings pass 30 days, SQLite DOES join `upload` and hits the poison body!
    clock += UPLOAD_BINDING_RETENTION_MS;
    await expect(new UploadBindings(f.store).prune()).rejects.toThrow(/malformed JSON/i);
  });

  it.each(["lookup", "scan"])(
    "ages a late-adopted model binding independently of its released resource (%s)",
    async (mode) => {
      const path = root();
      const legacyRoot = join(path, "daemon", "resource-store");
      const old = new FrozenResourceStore(legacyRoot);
      const initial = old.create(uploadRequest, "old-create");
      await old.write(initial.uploadId, chunks("test"));
      const resource = old.finalize(initial.uploadId, undefined, "old-finalize");
      const f = await open(path);
      const released = clock;
      f.store.transaction(() =>
        putResourceInTx(f.store, {
          resource,
          state: "released",
          releasedAt: new Date(released).toISOString(),
          expiresAt: null,
        }),
      );
      legacyMarker(f, "present");
      // The historical receipt is adopted an hour before its resource's 24h lifetime ends.
      const adopted = released + day - 60 * 60 * 1000;
      clock = adopted;
      expect(await f.resources.finalize(initial.uploadId, undefined, "old-finalize")).toEqual(
        resource,
      );
      expect(bindings(f)).toBe(1);
      clock = released + (mode === "lookup" ? day : 30 * day);
      expect(await new UploadBindings(f.store).prune()).toEqual(finished(0));
      expect(bindings(f)).toBe(1);
      if (mode === "lookup") {
        // The read applies the exact lifetime and frees the row itself.
        await expect(
          f.resources.finalize(initial.uploadId, undefined, "old-finalize"),
        ).rejects.toThrow(/no such upload/);
      } else {
        clock = adopted + 30 * day;
        expect(await new UploadBindings(f.store).prune()).toEqual(finished(1));
      }
      expect(bindings(f)).toBe(0);
    },
  );
});
