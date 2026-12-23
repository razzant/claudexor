import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";
import { payloadRef, readUploadRow } from "./resource-rows.js";
import {
  chunks,
  resourceFixture,
  uploadRequest,
  type ResourceFixture,
} from "./test-support/resource-fixture.js";

const reads = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      reads.paths.push(String(args[0]));
      return actual.readFileSync(...args);
    },
  };
});
// Publication verifies on the pool; the first finalize after a restart and a result read do not.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      reads.paths.push(String(args[0]));
      return actual.readFile(...args);
    },
  };
});

const roots: string[] = [];
const fixtures: ResourceFixture[] = [];
function root(): string {
  const path = mkdtempSync(join(tmpdir(), "cx-finalize-digest-"));
  roots.push(path);
  return path;
}
async function open(path = root()): Promise<ResourceFixture> {
  const opened = await resourceFixture(path);
  fixtures.push(opened);
  return opened;
}
afterEachClosed(async () => {
  const ownedRoots = roots.splice(0);
  const owned = fixtures.splice(0);
  reads.paths.length = 0;
  for (const opened of owned) await opened.close();
  return () => {
    for (const path of ownedRoots) rmSync(path, { recursive: true, force: true });
  };
});

function partReads(dir: string): string[] {
  return reads.paths.filter((path) => path.startsWith(dir) && path.endsWith(".part"));
}

/** The write-time digests the upload owner still holds in memory. */
function heldDigests(f: ResourceFixture): ReadonlyMap<string, string> {
  return (f.resources as unknown as { uploads: { digests: Map<string, string> } }).uploads.digests;
}

describe("finalize uses the write-time digest", () => {
  it("does not read the part on the hot path, including a rejected expected digest", async () => {
    const f = await open();
    const body = Buffer.from("testdata");
    const initial = f.resources.create({ ...uploadRequest, sizeBytes: body.length }, "hot");
    await f.resources.write(initial.uploadId, chunks(body));
    reads.paths.length = 0;
    await expect(
      f.resources.finalize(initial.uploadId, `sha256:${"ab".repeat(32)}`, "bad-sha"),
    ).rejects.toThrow(expect.objectContaining({ code: "digest_mismatch" }));
    expect(partReads(f.store.paths.uploads)).toEqual([]);
    expect([...heldDigests(f).keys()]).toEqual([initial.uploadId]);
    reads.paths.length = 0;
    const receipt = await f.resources.finalize(initial.uploadId, undefined, "hot-final");
    expect(partReads(f.store.paths.uploads)).toEqual([]);
    expect(heldDigests(f).size).toBe(0);
    expect(f.resources.readModel(payloadRef(receipt))).toEqual(body);
    const result = await f.resources.publishModel(Buffer.from('{"answer":1}'));
    expect(f.resources.readModel(result).toString()).toBe('{"answer":1}');
    expect(heldDigests(f).size).toBe(0);
  });

  it("publishes a managed import from that digest, and its release reads nothing back", async () => {
    const f = await open();
    const body = Buffer.from("managed bytes\n");
    const sha256 = `sha256:${createHash("sha256").update(body).digest("hex")}`;
    const request = {
      expectedStoreId: f.store.storeId,
      kind: "file",
      mime: "text/plain",
      name: "brief.txt",
      source: "/host/brief.txt",
      lifetime: "managed",
    };
    const content = { sizeBytes: body.length, sha256 };
    const begun = await f.resources.importUpload({ ...request, content }, "import");
    await f.resources.write(begun.uploadId, chunks(body));
    expect([...heldDigests(f).keys()]).toEqual([begun.uploadId]);
    reads.paths.length = 0;
    const ready = await f.resources.importUpload(request, "import");
    expect(ready).toMatchObject({ state: "ready", resource: { lifetime: "managed", sha256 } });
    expect(partReads(f.store.paths.uploads)).toEqual([]);
    expect(heldDigests(f).size).toBe(0);
    const release = { expectedStoreId: f.store.storeId, sha256 };
    expect(f.resources.releaseResource(ready.resource!.resourceId, release).state).toBe("released");
    expect((await f.resources.importUpload(request, "import")).state).toBe("released");
    expect(partReads(f.store.paths.uploads)).toEqual([]);
    expect(reads.paths).not.toContain(f.blobs.filePath(sha256.slice(7)));
  });

  it("still reads when replaying a publication, deduplicating, or recovering after restart", async () => {
    const path = root();
    const first = await open(path);
    const body = Buffer.from("testdata");
    const request = { ...uploadRequest, sizeBytes: body.length };
    const initial = first.resources.create(request, "replay");
    await first.resources.write(initial.uploadId, chunks(body));
    const link = vi.spyOn(first.blobs, "publishLink").mockImplementation(() => {
      throw Object.assign(new Error("injected link EIO"), { code: "EIO" });
    });
    await expect(first.resources.finalize(initial.uploadId, undefined, "replay")).rejects.toThrow(
      /EIO/,
    );
    link.mockRestore();
    reads.paths.length = 0;
    const replayed = await first.resources.finalize(initial.uploadId, undefined, "replay");
    expect(partReads(first.store.paths.uploads)).toContain(
      join(first.store.paths.uploads, `${initial.uploadId}.part`),
    );
    expect(first.resources.readModel(payloadRef(replayed))).toEqual(body);

    const duplicate = first.resources.create(request, "dedup");
    await first.resources.write(duplicate.uploadId, chunks(body));
    reads.paths.length = 0;
    const again = await first.resources.finalize(duplicate.uploadId, undefined, "dedup");
    expect(again.deduplicated).toBe(true);
    expect(reads.paths).toContain(first.blobs.filePath(again.sha256.slice(7)));

    const interrupted = first.resources.create(request, "recover");
    await first.resources.write(interrupted.uploadId, chunks(Buffer.from("other!!!")));
    vi.spyOn(first.blobs, "publishLink").mockImplementation(() => {
      throw Object.assign(new Error("injected link EIO"), { code: "EIO" });
    });
    await expect(
      first.resources.finalize(interrupted.uploadId, undefined, "recover"),
    ).rejects.toThrow(/EIO/);
    const pending = readUploadRow(first.store, interrupted.uploadId)!.finalization!.result;
    const cold = first.resources.create(uploadRequest, "cold");
    await first.resources.write(cold.uploadId, chunks("test"));
    await first.close();
    const second = await open(path);
    reads.paths.length = 0;
    const recovery = await second.obligations.completeOpen();
    expect(recovery.failed).toEqual([]);
    expect(recovery.completed).toContainEqual({ kind: "publish_blob", key: interrupted.uploadId });
    expect(partReads(second.store.paths.uploads)).toContain(
      join(second.store.paths.uploads, `${interrupted.uploadId}.part`),
    );
    expect(second.resources.readModel(payloadRef(pending)).toString()).toBe("other!!!");
    expect(second.resources.readModel(payloadRef(replayed)).toString()).toBe("testdata");

    // This upload had no publication to recover. Its first finalize needs the part.
    reads.paths.length = 0;
    const receipt = await second.resources.finalize(cold.uploadId, undefined, "cold");
    expect(partReads(second.store.paths.uploads)).toContain(
      join(second.store.paths.uploads, `${cold.uploadId}.part`),
    );
    expect(second.resources.readModel(payloadRef(receipt)).toString()).toBe("test");
  });
});
