import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { payloadRef, readResourceRow, readUploadRow } from "./resource-rows.js";
import { MaintenanceController } from "./maintenance.js";
import {
  builtWorker,
  resourceFixture,
  uploaded,
  uploadRequest,
  type ResourceFixture,
} from "./test-support/resource-fixture.js";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";

const roots: string[] = [];
const fixtures: ResourceFixture[] = [];
const controllers: MaintenanceController[] = [];
function root() {
  const path = mkdtempSync(join(tmpdir(), "cx-finalize-contract-"));
  roots.push(path);
  return path;
}
async function open(path = root(), clear = true) {
  const f = await resourceFixture(path, { manualTick: true, clear });
  fixtures.push(f);
  return f;
}
afterEachClosed(async () => {
  // This test's entries, taken before its closes: a late close or a later test never reaches
  // another test's.
  const ownedRoots = roots.splice(0);
  const ownedFixtures = fixtures.splice(0);
  vi.restoreAllMocks();
  for (const controller of controllers.splice(0)) await controller.stop();
  for (const f of ownedFixtures) await f.close();
  return () => {
    for (const path of ownedRoots) rmSync(path, { recursive: true, force: true });
  };
});
const count = (f: ResourceFixture, table: string) =>
  Number((f.store.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
const eio = () => Object.assign(new Error("injected link EIO"), { code: "EIO" });

describe("SQL finalize transaction and recovery contract", () => {
  it("retired pending publication settles its obligation without resurrecting a blob", async () => {
    const f = await open();
    const initial = await uploaded(f);
    const link = vi.spyOn(f.blobs, "publishLink").mockImplementation(() => {
      throw eio();
    });
    await expect(f.resources.finalize(initial.uploadId, undefined, "retired")).rejects.toThrow(
      /EIO/,
    );
    const receipt = readUploadRow(f.store, initial.uploadId)!.finalization!.result;
    f.resources.releaseModel(payloadRef(receipt));
    link.mockRestore();
    expect(await f.resources.finalize(initial.uploadId, undefined, "retired")).toEqual(receipt);
    expect(f.obligations.open()[0]?.state).toBe("materialized");
    await f.tick();
    await f.tick();
    await f.resources.drainCleanup();
    expect(f.obligations.open()).toEqual([]);
    expect(existsSync(f.blobs.filePath(receipt.sha256.slice(7)))).toBe(false);
    expect(existsSync(join(f.store.paths.uploads, `${initial.uploadId}.part`))).toBe(false);
  });

  it.each([
    ["upload", "UPDATE", "NEW.state='finalizing'"],
    ["resource", "INSERT", "1"],
    ["idempotency", "INSERT", "NEW.operation='finalize'"],
    ["effect_obligation", "INSERT", "1"],
  ])(
    "rolls back tx1 failure at %s without publishing owners or allocating a binding",
    async (table, operation, when) => {
      const f = await open();
      const initial = await uploaded(f);
      const generation = f.store.owners.generationOf(`upload:${initial.uploadId}`);
      f.store
        .prepare(
          `CREATE TEMP TRIGGER fail_finalize BEFORE ${operation} ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT,'tx1 failure'); END`,
        )
        .run();
      await expect(f.resources.finalize(initial.uploadId, undefined, "finalize")).rejects.toThrow(
        /tx1 failure/,
      );
      expect(count(f, "resource")).toBe(0);
      expect(count(f, "idempotency")).toBe(1);
      expect(count(f, "effect_obligation")).toBe(0);
      expect(readUploadRow(f.store, initial.uploadId)).toMatchObject({
        state: "uploaded",
        finalizeSha: null,
      });
      expect(f.store.owners.generationOf(`upload:${initial.uploadId}`)).toBe(generation);
      f.store.prepare("DROP TRIGGER fail_finalize").run();
      expect((await f.resources.finalize(initial.uploadId, undefined, "finalize")).sizeBytes).toBe(
        4,
      );
    },
  );

  it("T-FIN-6: exact same-process retry continues link/tx2; repeated EIO never returns the saved result", async () => {
    const f = await open();
    const initial = await uploaded(f);
    const link = vi.spyOn(f.blobs, "publishLink").mockImplementation(() => {
      throw eio();
    });
    for (let i = 0; i < 2; i++)
      await expect(f.resources.finalize(initial.uploadId, undefined, "finalize")).rejects.toThrow(
        /EIO/,
      );
    const pending = readUploadRow(f.store, initial.uploadId)!;
    expect(pending.state).toBe("finalizing");
    expect(f.obligations.open()[0]?.state).toBe("pending");
    expect(readResourceRow(f.store, pending.resourceId!)?.state).toBe("publishing");
    await expect(
      f.resources.finalize(initial.uploadId, undefined, "different-key"),
    ).rejects.toThrow(/idempotency key/);
    expect(() => f.resources.cancel(initial.uploadId)).toThrow(/finalization has already started/);
    link.mockRestore();
    const receipt = pending.finalization!.result;
    expect(await f.resources.finalize(initial.uploadId, undefined, "finalize")).toEqual(receipt);
    expect(f.resources.readModel(payloadRef(receipt)).toString()).toBe("test");
    expect(count(f, "resource")).toBe(1);
    expect(count(f, "idempotency")).toBe(2);
    expect(f.obligations.open()[0]?.state).toBe("materialized");
    expect(existsSync(join(f.store.paths.uploads, `${initial.uploadId}.part`))).toBe(true);
    await f.tick();
    await f.resources.drainCleanup();
    expect(f.obligations.open()).toEqual([]);
    expect(readUploadRow(f.store, initial.uploadId)?.finalizeSha).toBeNull();
    expect(existsSync(join(f.store.paths.uploads, `${initial.uploadId}.part`))).toBe(false);

    // Replay after release must return the same receipts without publishing again.
    f.resources.releaseModel(payloadRef(receipt));
    await f.tick();
    await f.resources.drainCleanup();
    const relink = vi.spyOn(f.blobs, "publishLink");
    expect(await f.resources.finalize(initial.uploadId, undefined, "finalize")).toEqual(receipt);
    expect(relink).not.toHaveBeenCalled();
    expect(count(f, "resource")).toBe(1);
    expect(existsSync(f.blobs.filePath(receipt.sha256.slice(7)))).toBe(false);
    expect(f.resources.create(uploadRequest, "create")).toEqual(initial);
  });

  it.each(["before-tx1", "after-tx1", "after-link", "after-tx2"])(
    "T-FIN-1..4: reopen at %s retains exact receipt and recovers publication",
    async (phase) => {
      const path = root();
      const first = await open(path);
      const initial = await uploaded(first);
      if (phase === "after-tx1")
        vi.spyOn(first.blobs, "publishLink").mockImplementation(() => {
          throw eio();
        });
      if (phase === "after-link")
        first.store
          .prepare(
            "CREATE TEMP TRIGGER fail_tx2 BEFORE UPDATE ON resource WHEN NEW.state='ready' BEGIN SELECT RAISE(ABORT,'tx2 failure'); END",
          )
          .run();
      if (phase !== "before-tx1") {
        if (phase === "after-tx2")
          await first.resources.finalize(initial.uploadId, undefined, "finalize");
        else
          await expect(
            first.resources.finalize(initial.uploadId, undefined, "finalize"),
          ).rejects.toThrow(phase === "after-tx1" ? "injected link EIO" : "tx2 failure");
      }
      const saved = readUploadRow(first.store, initial.uploadId)?.finalization?.result;
      if (phase === "before-tx1") expect(saved).toBeUndefined();
      else {
        expect(saved).toBeDefined();
        expect(existsSync(first.blobs.filePath(saved!.sha256.slice(7)))).toBe(
          phase !== "after-tx1",
        );
      }
      expect(existsSync(join(first.store.paths.uploads, `${initial.uploadId}.part`))).toBe(true);
      await first.close();
      const second = await open(path);
      const recovery = await second.obligations.completeOpen();
      const publication = { kind: "publish_blob", key: initial.uploadId };
      expect(recovery).toEqual({
        failed: [],
        unhandled: [],
        completed: phase === "before-tx1" ? [] : [publication],
      });
      if (phase !== "before-tx1")
        expect(second.resources.readModel(payloadRef(saved!)).toString()).toBe("test");
      const receipt = await second.resources.finalize(initial.uploadId, undefined, "finalize");
      if (phase !== "before-tx1") expect(receipt).toEqual(saved);
      expect(second.resources.create(uploadRequest, "create")).toEqual(initial);
      expect(second.resources.readModel(payloadRef(receipt)).toString()).toBe("test");
      expect(count(second, "resource")).toBe(1);
      await second.tick();
      await second.resources.drainCleanup();
      expect(second.obligations.open()).toEqual([]);
      expect(statSync(second.blobs.filePath(receipt.sha256.slice(7))).nlink).toBe(1);
      expect(() => second.resources.status(initial.uploadId)).toThrow(/no such upload/);
    },
  );

  it("reopens between recovery tx2 and materialization without accepting a historical generation", async () => {
    const path = root();
    const first = await open(path);
    const initial = await uploaded(first);
    await first.resources.finalize(initial.uploadId, undefined, "finalize");
    await first.close();
    const second = await open(path);
    vi.spyOn(second.obligations, "materialize").mockImplementation(() => {
      throw new Error("recovery materialize interrupted");
    });
    const report = await second.obligations.completeOpen();
    const publication = { kind: "publish_blob", key: initial.uploadId };
    expect(report).toEqual({
      completed: [],
      unhandled: [],
      failed: [{ ...publication, error: "recovery materialize interrupted" }],
    });
    expect(second.obligations.open()[0]).toMatchObject({
      state: "pending",
      materializedGeneration: null,
    });
    expect(readUploadRow(second.store, initial.uploadId)?.state).toBe("published");
    await second.tick();
    expect(second.obligations.open()).toHaveLength(1);
    await second.close();
    const third = await open(path);
    expect(await third.obligations.completeOpen()).toEqual({
      completed: [publication],
      unhandled: [],
      failed: [],
    });
    const receipt = await third.resources.finalize(initial.uploadId, undefined, "finalize");
    expect(third.resources.readModel(payloadRef(receipt)).toString()).toBe("test");
    expect(count(third, "resource")).toBe(1);
    await third.tick();
    await third.resources.drainCleanup();
    expect(third.obligations.open()).toEqual([]);
  });

  it("T-FIN-5: sweep repairs crash after clear before upload-reference cleanup and part unlink", async () => {
    const f = await open(root(), false);
    const initial = await uploaded(f);
    const receipt = await f.resources.finalize(initial.uploadId, undefined, "finalize");
    const blob = f.blobs.filePath(receipt.sha256.slice(7));
    await f.tick();
    expect(f.obligations.open()).toEqual([]);
    expect(statSync(blob).nlink).toBe(2);
    expect(readUploadRow(f.store, initial.uploadId)?.finalizeSha).toBe(receipt.sha256.slice(7));
    const sweep = new MaintenanceController(f.store, {
      blobs: f.blobs,
      processStartedAt: Date.now() + 1_000,
      workerEntry: builtWorker("maintenance-worker.js"),
    });
    controllers.push(sweep);
    const result = await sweep.sweepOrphans();
    expect(result.removedParts).toEqual([join(f.store.paths.uploads, `${initial.uploadId}.part`)]);
    expect(statSync(blob).nlink).toBe(1);
    expect(readUploadRow(f.store, initial.uploadId)?.finalizeSha).toBeNull();
    expect(f.resources.readModel(payloadRef(receipt)).toString()).toBe("test");
  });
});
