import { createHash, randomBytes } from "node:crypto";
import { constants, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";
import {
  resourceFixture,
  uploadRequest,
  type ResourceFixture,
} from "./test-support/resource-fixture.js";

const blockBytes = 1024 * 1024;
/** Every positioned write of an upload part, as the pool received it. */
const parts = vi.hoisted(() => ({
  flags: [] as number[],
  writes: [] as number[],
  capacities: new Set<number>(),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (!String(args[0]).endsWith(".part")) return handle;
      parts.flags.push(Number(args[1]));
      const write = handle.write.bind(handle);
      handle.write = (async (...writeArgs: Parameters<typeof write>) => {
        const [bytes] = writeArgs;
        if (Buffer.isBuffer(bytes)) parts.capacities.add(bytes.buffer.byteLength);
        const written = await write(...writeArgs);
        parts.writes.push(written.bytesWritten);
        return written;
      }) as typeof handle.write;
      return handle;
    },
  };
});

const sqliteAvailable = await import("node:sqlite").then(
  () => true,
  () => false,
);
const describeStore = sqliteAvailable ? describe : describe.skip;

const roots: string[] = [];
const fixtures: ResourceFixture[] = [];
afterEachClosed(async () => {
  const owned = roots.splice(0);
  parts.flags.length = 0;
  parts.writes.length = 0;
  parts.capacities.clear();
  for (const opened of fixtures.splice(0)) await opened.close();
  return () => {
    for (const root of owned) rmSync(root, { recursive: true, force: true });
  };
});
async function fixture(): Promise<ResourceFixture> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-upload-blocks-")));
  roots.push(root);
  const opened = await resourceFixture(root);
  fixtures.push(opened);
  return opened;
}
async function* network(body: Buffer, size: number): AsyncIterable<Uint8Array> {
  for (let offset = 0; offset < body.length; offset += size)
    yield Buffer.from(body.subarray(offset, offset + size));
}

describeStore("an upload is accepted in large blocks", () => {
  it("writes a body sent in 64 KiB chunks as 1 MiB O_DSYNC blocks, byte-exact", async () => {
    const f = await fixture();
    const body = randomBytes(3 * blockBytes + 768 * 1024);
    const sha256 = `sha256:${createHash("sha256").update(body).digest("hex")}`;
    const status = f.resources.create({ ...uploadRequest, sizeBytes: body.length }, "blocks");
    expect(await f.resources.write(status.uploadId, network(body, 64 * 1024))).toMatchObject({
      state: "uploaded",
      receivedBytes: body.length,
    });
    const sync = process.platform === "win32" ? 0x04000000 : constants.O_DSYNC;
    expect(parts.flags.length).toBeGreaterThan(0);
    for (const flags of parts.flags) expect(flags & sync).toBe(sync);
    expect([...parts.capacities]).toEqual([blockBytes]);
    expect(parts.writes).toEqual([blockBytes, blockBytes, blockBytes, 768 * 1024]);
    expect(readFileSync(join(f.store.paths.uploads, `${status.uploadId}.part`)).equals(body)).toBe(
      true,
    );
    const finalized = await f.resources.finalize(status.uploadId, sha256, "blocks-final");
    expect(finalized).toMatchObject({ sha256 });
  });

  it("stores the bytes each chunk had when it was supplied, though the producer reuses its buffer", async () => {
    const f = await fixture();
    const reused = Buffer.alloc(64 * 1024);
    async function* producer(): AsyncIterable<Uint8Array> {
      for (let i = 0; i < 4096; i += 1) yield new Uint8Array(0);
      for (const byte of [1, 2, 3]) {
        reused.fill(byte);
        yield reused;
      }
    }
    const supplied = Buffer.concat([1, 2, 3].map((byte) => Buffer.alloc(64 * 1024, byte)));
    const sha256 = `sha256:${createHash("sha256").update(supplied).digest("hex")}`;
    const status = f.resources.create({ ...uploadRequest, sizeBytes: supplied.length }, "reused");
    await f.resources.write(status.uploadId, producer());
    expect(
      readFileSync(join(f.store.paths.uploads, `${status.uploadId}.part`)).equals(supplied),
    ).toBe(true);
    expect(parts.writes).toEqual([supplied.length]);
    expect([...parts.capacities]).toEqual([supplied.length]);
    expect(await f.resources.finalize(status.uploadId, sha256, "reused-final")).toMatchObject({
      sha256,
    });
  });

  it("accepts an empty upload without a block and refuses bytes declared empty", async () => {
    const f = await fixture();
    const empty = f.resources.create({ ...uploadRequest, sizeBytes: 0 }, "empty");
    expect(await f.resources.write(empty.uploadId, network(Buffer.alloc(0), 1))).toMatchObject({
      state: "uploaded",
      receivedBytes: 0,
    });
    const over = f.resources.create({ ...uploadRequest, sizeBytes: 0 }, "over-empty");
    await expect(
      f.resources.write(over.uploadId, network(Buffer.alloc(1), 1)),
    ).rejects.toMatchObject({
      code: "upload_size_exceeded",
    });
    expect(parts.writes).toEqual([]);
  });

  it("refuses the chunk that exceeds the declared size before writing it, and a wrong total", async () => {
    const f = await fixture();
    const body = randomBytes(blockBytes / 2);
    const over = f.resources.create({ ...uploadRequest, sizeBytes: body.length - 1 }, "over");
    await expect(f.resources.write(over.uploadId, network(body, 4096))).rejects.toMatchObject({
      code: "upload_size_exceeded",
    });
    expect(parts.writes).toEqual([]);
    const short = f.resources.create({ ...uploadRequest, sizeBytes: body.length + 1 }, "short");
    await expect(f.resources.write(short.uploadId, network(body, 4096))).rejects.toMatchObject({
      code: "upload_size_mismatch",
    });
    expect(parts.writes).toEqual([body.length]);
  });
});
