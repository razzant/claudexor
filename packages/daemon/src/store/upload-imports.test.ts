import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { putUploadInTx, readUploadRow } from "./resource-rows.js";
import { runMutation } from "./mutation.js";
import { chunks, resourceFixture, type ResourceFixture } from "./test-support/resource-fixture.js";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";

const roots: string[] = [];
const fixtures: ResourceFixture[] = [];
function root() {
  const path = mkdtempSync(join(tmpdir(), "cx-upload-imports-"));
  roots.push(path);
  return path;
}
async function open(path = root()) {
  const f = await resourceFixture(path, { manualTick: true });
  fixtures.push(f);
  return f;
}
afterEachClosed(async () => {
  // This test's entries, taken before its closes: a later test never removes them.
  const ownedRoots = roots.splice(0);
  // Keep reopened fixtures listed so teardown observes the same close outcome (#376).
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) await f.close();
  return () => {
    for (const path of ownedRoots) rmSync(path, { recursive: true, force: true });
  };
});

const bytes = Buffer.from("keyed import bytes\n");
const content = {
  sizeBytes: bytes.length,
  sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
};
const semantic = { kind: "file", mime: "text/plain", name: "brief.txt", source: "/host/brief.txt" };
const body = (f: ResourceFixture, extra: Record<string, unknown> = {}) => ({
  expectedStoreId: f.store.storeId,
  ...semantic,
  ...extra,
});
const count = (f: ResourceFixture, table: string) =>
  Number((f.store.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
const effects = (f: ResourceFixture) =>
  ["upload", "idempotency", "resource", "effect_obligation"].map((table) => count(f, table));
async function* broken(first: Uint8Array): AsyncIterable<Uint8Array> {
  yield first;
  throw Object.assign(new Error("client connection reset"), { code: "ECONNRESET" });
}

describe("keyed upload import over the upload owner", () => {
  it("replays a completed import as its original resource and binds the exact arguments", async () => {
    const f = await open();
    await expect(f.resources.importUpload(body(f), "k1")).rejects.toMatchObject({
      code: "upload_import_not_found",
    });
    expect(effects(f)).toEqual([0, 0, 0, 0]);
    const begun = await f.resources.importUpload(body(f, { content }), "k1");
    expect(begun).toMatchObject({ storeId: f.store.storeId, state: "open", content });
    expect(await f.resources.importUpload(body(f), "k1")).toEqual(begun);
    await f.resources.write(begun.uploadId, chunks(bytes));
    await expect(f.resources.finalize(begun.uploadId, content.sha256, "user-key")).rejects.toThrow(
      expect.objectContaining({ code: "upload_import_owned", status: 409 }),
    );
    expect(effects(f)).toEqual([1, 1, 0, 0]);
    const ready = await f.resources.importUpload(body(f), "k1");
    expect(ready).toMatchObject({ state: "ready", uploadId: begun.uploadId, content });
    expect(ready.resource).toMatchObject({ ...content, kind: "file", name: "brief.txt" });
    const [attachment] = f.resources.resolve([{ resourceId: ready.resource!.resourceId }]);
    expect(readFileSync(attachment!.path)).toEqual(bytes);
    const settled = effects(f);
    for (const replay of [body(f), body(f, { content })])
      expect(await f.resources.importUpload(replay, "k1")).toEqual(ready);
    // Other arguments or other content under the same key are refused without effects.
    await expect(
      f.resources.importUpload(body(f, { name: "other.txt" }), "k1"),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(
      f.resources.importUpload(body(f, { source: "/host/b.txt" }), "k1"),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
    const edition = { sizeBytes: 3, sha256: `sha256:${"a".repeat(64)}` };
    for (const other of [
      edition,
      { ...content, sizeBytes: edition.sizeBytes },
      { ...content, sha256: edition.sha256 },
    ]) {
      await expect(f.resources.importUpload(body(f, { content: other }), "k1")).rejects.toThrow(
        expect.objectContaining({
          code: "upload_import_content_conflict",
          status: 409,
          context: { uploadId: begun.uploadId, content },
        }),
      );
      expect(effects(f)).toEqual(settled);
    }
    // The ordinary finalize stage cannot complete or re-key an import upload.
    await expect(
      f.resources.finalize(begun.uploadId, content.sha256, "other"),
    ).rejects.toMatchObject({ code: "upload_not_found" });
  });

  it("refuses another store before any lookup or effect", async () => {
    const f = await open();
    const wrong = "00000000-0000-4000-8000-000000000000";
    const prepare = vi.spyOn(f.store, "prepare");
    async function mismatch(extra: Record<string, unknown>) {
      prepare.mockClear();
      await expect(
        f.resources.importUpload(body(f, { ...extra, expectedStoreId: wrong }), "k"),
      ).rejects.toThrow(expect.objectContaining({ code: "store_mismatch", status: 409 }));
      expect(prepare.mock.calls.map(([sql]) => sql).join("\n")).not.toMatch(
        /\b(?:FROM|JOIN)\s+(?:upload|idempotency)\b/i,
      );
    }
    await mismatch({ content });
    expect(effects(f)).toEqual([0, 0, 0, 0]);
    const begun = await f.resources.importUpload(body(f, { content }), "k");
    await mismatch({});
    await mismatch({ name: "other.txt" });
    expect(effects(f)).toEqual([1, 1, 0, 0]);
    expect(await f.resources.importUpload(body(f), "k")).toEqual(begun);
    await expect(f.resources.importUpload({ ...semantic, content }, "k")).rejects.toThrow(
      expect.objectContaining({
        issues: expect.arrayContaining([expect.objectContaining({ path: ["expectedStoreId"] })]),
      }),
    );
  });

  it("returns an unverified or interrupted transfer to open, unlike an ordinary upload", async () => {
    const f = await open();
    const begun = await f.resources.importUpload(body(f, { content }), "k");
    const wrong = Buffer.alloc(bytes.length, 0x41);
    await expect(f.resources.write(begun.uploadId, chunks(wrong))).rejects.toMatchObject({
      code: "digest_mismatch",
    });
    expect(await f.resources.importUpload(body(f), "k")).toMatchObject({
      state: "open",
      receivedBytes: 0,
    });
    await expect(f.resources.write(begun.uploadId, broken(bytes.subarray(0, 4)))).rejects.toThrow(
      /connection reset/,
    );
    expect(f.resources.status(begun.uploadId)).toMatchObject({ state: "open", receivedBytes: 0 });
    await expect(
      f.resources.write(begun.uploadId, chunks(bytes, Buffer.from("x"))),
    ).rejects.toMatchObject({ code: "upload_size_exceeded" });
    expect(f.resources.status(begun.uploadId).state).toBe("open");
    await f.resources.write(begun.uploadId, chunks(bytes));
    expect((await f.resources.importUpload(body(f), "k")).state).toBe("ready");
    // The ordinary stage keeps its documented single-shot cancellation.
    const ordinary = f.resources.create(
      { kind: "file", mime: "text/plain", name: "o.txt", sizeBytes: bytes.length },
      "ordinary",
    );
    await expect(
      f.resources.write(ordinary.uploadId, broken(bytes.subarray(0, 4))),
    ).rejects.toThrow();
    expect(f.resources.status(ordinary.uploadId).state).toBe("cancelled");
  });

  it("keeps an explicit cancel terminal even when the active writer fails afterwards", async () => {
    const f = await open();
    const begun = await f.resources.importUpload(body(f, { content }), "k");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let paused!: () => void;
    const writing = f.resources.write(
      begun.uploadId,
      (async function* () {
        yield bytes.subarray(0, 4);
        paused();
        await gate;
        yield bytes.subarray(4);
      })(),
    );
    await new Promise<void>((resolve) => {
      paused = resolve;
    });
    // The begin receipt is visible while the PUT is still in flight. The byte
    // count lands with the finish receipt, not with each chunk.
    expect(f.resources.status(begun.uploadId)).toMatchObject({
      state: "uploading",
      receivedBytes: 0,
    });
    expect(f.resources.cancel(begun.uploadId).state).toBe("cancelled");
    release();
    await expect(writing).rejects.toMatchObject({ code: "upload_cancelled" });
    expect(await f.resources.importUpload(body(f), "k")).toMatchObject({ state: "cancelled" });
    await expect(f.resources.write(begun.uploadId, chunks(bytes))).rejects.toMatchObject({
      code: "upload_not_open",
    });
    expect((await f.resources.importUpload(body(f, { content }), "k")).state).toBe("cancelled");
    expect(count(f, "resource")).toBe(0);
  });

  it("survives restart after the byte receipt, after publication, and during a transfer", async () => {
    const path = root();
    const first = await open(path);
    const storeId = first.store.storeId;
    const received = await first.resources.importUpload(body(first, { content }), "receipt");
    await first.resources.write(received.uploadId, chunks(bytes));
    const published = await first.resources.importUpload(body(first, { content }), "published");
    await first.resources.write(published.uploadId, chunks(bytes));
    const ready = await first.resources.importUpload(body(first), "published");
    const streaming = await first.resources.importUpload(body(first, { content }), "streaming");
    // A crashed writer leaves exactly this row behind.
    const row = readUploadRow(first.store, streaming.uploadId)!;
    runMutation(first.store, (tx) =>
      putUploadInTx(tx, {
        ...row,
        status: { ...row.status, state: "uploading", receivedBytes: 4 },
      }),
    );
    await first.close();

    const second = await open(path);
    expect(second.store.storeId).toBe(storeId);
    expect(second.resources.status(received.uploadId).state).toBe("uploaded");
    const recovered = await second.resources.importUpload(body(second), "receipt");
    expect(recovered).toMatchObject({ state: "ready", resource: { sha256: content.sha256 } });
    expect(await second.resources.importUpload(body(second), "published")).toEqual(ready);
    expect(await second.resources.importUpload(body(second), "streaming")).toMatchObject({
      state: "open",
      receivedBytes: 0,
    });
    await second.close();
    const third = await open(path);
    expect(await third.resources.importUpload(body(third), "receipt")).toEqual(recovered);
    expect(count(third, "resource")).toBe(2);
  });

  it("recovers an interrupted publication under the same import key after restart", async () => {
    const path = root();
    const first = await open(path);
    const begun = await first.resources.importUpload(body(first, { content }), "k");
    await first.resources.write(begun.uploadId, chunks(bytes));
    vi.spyOn(first.blobs, "publishLink").mockImplementation(() => {
      throw Object.assign(new Error("injected link EIO"), { code: "EIO" });
    });
    await expect(first.resources.importUpload(body(first), "k")).rejects.toThrow(/EIO/);
    const pending = readUploadRow(first.store, begun.uploadId)!;
    expect(pending.state).toBe("finalizing");
    await first.close();
    const second = await open(path);
    expect(await second.obligations.completeOpen()).toEqual({
      completed: [{ kind: "publish_blob", key: begun.uploadId }],
      failed: [],
      unhandled: [],
    });
    expect(readUploadRow(second.store, begun.uploadId)?.state).toBe("published");
    const ready = await second.resources.importUpload(body(second), "k");
    expect(ready).toMatchObject({ state: "ready", resource: pending.finalization!.result });
    expect(count(second, "resource")).toBe(1);
  });

  it("imports credential-named and credential-shaped files exactly (INV-146)", async () => {
    const f = await open();
    // Split so no literal key block lives in this source file.
    const secret = Buffer.from(
      "-----BEGIN " + "PRIVATE KEY-----\nAAAA\n-----END " + "PRIVATE KEY-----\n",
    );
    const secretContent = {
      sizeBytes: secret.length,
      sha256: `sha256:${createHash("sha256").update(secret).digest("hex")}`,
    };
    const begun = await f.resources.importUpload(
      body(f, { content: secretContent, name: ".env" }),
      "s",
    );
    await f.resources.write(begun.uploadId, chunks(secret));
    const finished = await f.resources.importUpload(body(f, { name: ".env" }), "s");
    expect(finished).toMatchObject({
      state: "ready",
      resource: { ...secretContent, name: ".env" },
    });
    const [attachment] = f.resources.resolve([{ resourceId: finished.resource!.resourceId }]);
    expect(readFileSync(attachment!.path)).toEqual(secret);
    expect(count(f, "resource")).toBe(1);
  });
});
