import fs, { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";
import { sha256Hex } from "./blob-files.js";
import { readUploadRow } from "./resource-rows.js";
import { createSqlDaemonServices } from "./sql-daemon-services.js";
import { EngineStore } from "./store.js";
import {
  builtWorker,
  chunks,
  resourceFixture,
  uploaded,
  uploadRequest,
  type ResourceFixture,
} from "./test-support/resource-fixture.js";

/** The next pool link waits here, as it does behind a busy disk. */
const gate = vi.hoisted(() => ({
  links: 0,
  held: null as null | { entered: () => void; released: Promise<void> },
  /** What fails next, once: a part's creation, its second block, or the link. */
  fails: null as null | "create" | "second block" | "link",
}));
const full = () => Object.assign(new Error("fixture disk full"), { code: "ENOSPC" });
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const part = String(args[0]).endsWith(".part");
      if (part && gate.fails === "create") {
        gate.fails = null;
        throw full();
      }
      const handle = await actual.open(...args);
      if (!part || gate.fails !== "second block") return handle;
      const write = handle.write.bind(handle) as (...args: unknown[]) => Promise<unknown>;
      let blocks = 0;
      handle.write = (async (...args: unknown[]) => {
        blocks += 1;
        if (blocks < 2) return write(...args);
        gate.fails = null;
        throw full();
      }) as typeof handle.write;
      return handle;
    },
    link: async (...args: Parameters<typeof actual.link>) => {
      gate.links += 1;
      if (gate.fails === "link") {
        gate.fails = null;
        throw Object.assign(new Error("fixture link EIO"), { code: "EIO" });
      }
      const held = gate.held;
      gate.held = null;
      if (held) {
        held.entered();
        await held.released;
      }
      return actual.link(...args);
    },
  };
});
function holdNextLink() {
  let release = () => {};
  const entered = new Promise<void>((resolve) => {
    gate.held = {
      entered: resolve,
      released: new Promise<void>((resume) => {
        release = resume;
      }),
    };
  });
  return { entered, release: () => release() };
}

const roots: string[] = [];
const fixtures: ResourceFixture[] = [];
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cx-publication-"));
  roots.push(root);
  const f = await resourceFixture(root, { manualTick: true });
  fixtures.push(f);
  gate.links = 0;
  return f;
}
afterEachClosed(async () => {
  gate.held = null;
  gate.fails = null;
  const owned = roots.splice(0);
  for (const f of fixtures.splice(0)) await f.close();
  return () => {
    for (const root of owned) rmSync(root, { recursive: true, force: true });
  };
});
const files = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
const state = (f: ResourceFixture, id: string) =>
  (f.store.prepare("SELECT state FROM resource WHERE id=?").get(id) as { state: string }).state;

describe("publication off the request thread", () => {
  it("creates, writes, links and removes no upload file synchronously, for a request and for a result", async () => {
    const f = await fixture();
    const body = Buffer.alloc(200_000, 7);
    const calls: string[] = [];
    const names = ["openSync", "writeSync", "linkSync", "unlinkSync", "renameSync"] as const;
    const spies = names.map((name) => {
      const original = fs[name] as (...args: unknown[]) => unknown;
      return vi.spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
        const path = String(args[0]);
        if (name === "writeSync" || path.startsWith(f.store.paths.resourceStore))
          calls.push(`${name} ${path.slice(f.store.paths.resourceStore.length + 1)}`);
        return original.apply(fs, args);
      }) as never);
    });
    syncBuiltinESMExports();
    let blobs: string[];
    try {
      const upload = f.resources.create({ ...uploadRequest, sizeBytes: body.length }, "create");
      // An open upload is a row alone; its transfer creates the file.
      expect(files(f.store.paths.uploads)).toEqual([]);
      await f.resources.write(upload.uploadId, chunks(body));
      expect(files(f.store.paths.uploads)).toEqual([`${upload.uploadId}.part`]);
      const request = await f.resources.finalize(upload.uploadId, undefined, "finalize");
      const result = await f.resources.publishModel(Buffer.alloc(100_000, 9));
      expect(files(f.store.paths.uploads)).toHaveLength(2);
      await f.tick();
      await f.resources.drainCleanup();
      expect(files(f.store.paths.uploads)).toEqual([]);
      expect(calls).toEqual([]);
      blobs = [request.sha256.slice(7), result.sha256.slice(7)];
      // Content names stay in the owner check's own section: the only synchronous unlink.
      f.resources.releaseModel(result);
      await f.tick();
      await f.resources.drainCleanup();
    } finally {
      for (const spy of spies) spy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(calls).toEqual([`unlinkSync ${join("blobs", blobs[1]!)}`]);
    expect(files(f.store.paths.blobs)).toEqual([blobs[0]]);
  });

  it("never revives a resource released while its link was in the pool, and collects the bytes", async () => {
    const f = await fixture();
    const held = holdNextLink();
    const upload = await uploaded(f);
    const publishing = f.resources.finalize(upload.uploadId, undefined, "finalize");
    await held.entered;
    const row = f.store.prepare("SELECT id, sha256 FROM resource").get() as {
      id: string;
      sha256: string;
    };
    expect(state(f, row.id)).toBe("publishing");
    f.resources.releaseModel({ resourceId: row.id, sha256: `sha256:${row.sha256}`, sizeBytes: 4 });
    held.release();
    const receipt = await publishing;
    expect(receipt.resourceId).toBe(row.id);
    expect(state(f, row.id)).toBe("released");
    for (let round = 0; round < 3; round += 1) await f.tick();
    await f.resources.drainCleanup();
    expect(files(f.store.paths.blobs)).toEqual([]);
    expect(files(f.store.paths.uploads)).toEqual([]);
    expect(f.obligations.open()).toEqual([]);
    // The receipt survives; its bytes do not come back.
    await expect(f.resources.finalize(upload.uploadId, undefined, "finalize")).resolves.toEqual(
      receipt,
    );
    expect(state(f, row.id)).toBe("released");
  });

  it("lets a replay join the publication in flight, and refuses another key meanwhile", async () => {
    const f = await fixture();
    const held = holdNextLink();
    const upload = await uploaded(f);
    const first = f.resources.finalize(upload.uploadId, undefined, "finalize");
    await held.entered;
    let settled = false;
    const replay = f.resources.finalize(upload.uploadId, undefined, "finalize").finally(() => {
      settled = true;
    });
    await expect(f.resources.finalize(upload.uploadId, undefined, "other")).rejects.toMatchObject({
      code: "idempotency_conflict",
    });
    await expect(async () => f.resources.cancel(upload.uploadId)).rejects.toMatchObject({
      code: "upload_finalizing",
    });
    // A merely reserved result is never answered.
    expect(settled).toBe(false);
    held.release();
    expect(await replay).toEqual(await first);
    expect(gate.links).toBe(1);
  });

  it("serves the winner of a raced name only when it holds the same bytes, also on a retry", async () => {
    const f = await fixture();
    const blob = f.blobs.filePath(sha256Hex(Buffer.from("test")));
    for (const [key, winner, outcome, retry] of [
      ["same", "test", "ready", false],
      ["torn", "tes!", "publishing", false],
      ["same-retry", "test", "ready", true],
      ["torn-retry", "tes!", "publishing", true],
    ] as const) {
      const upload = await uploaded(f, key);
      const finalize = () => f.resources.finalize(upload.uploadId, undefined, `${key}-finalize`);
      if (retry) {
        // The retry checks the part, then loses the name to a file it has not read.
        gate.fails = "link";
        await expect(finalize()).rejects.toThrow(/EIO/);
      }
      const held = holdNextLink();
      const publishing = finalize();
      await held.entered;
      const id = readUploadRow(f.store, upload.uploadId)!.resourceId!;
      writeFileSync(blob, winner);
      held.release();
      if (outcome === "ready") await publishing;
      else await expect(publishing).rejects.toMatchObject({ code: "resource_digest_mismatch" });
      expect(state(f, id)).toBe(outcome);
      rmSync(blob);
    }
  });

  it("answers a full disk on the transfer, and leaves no row and no file of an unfinished result", async () => {
    const f = await fixture();
    const upload = f.resources.create(uploadRequest, "full");
    gate.fails = "create";
    await expect(f.resources.write(upload.uploadId, chunks("test"))).rejects.toMatchObject({
      code: "store_full",
      status: 507,
    });
    expect(f.resources.status(upload.uploadId).state).toBe("cancelled");
    const rows = () => f.store.prepare("SELECT count(*) AS n FROM upload").get();
    const before = rows();
    const result = Buffer.alloc(1_500_000, 3); // two blocks
    gate.fails = "second block";
    await expect(f.resources.publishModel(result)).rejects.toMatchObject({ code: "store_full" });
    expect(rows()).toEqual(before);
    expect(files(f.store.paths.uploads)).toEqual([]);
    expect(f.resources.readModel(await f.resources.publishModel(result))).toEqual(result);
  });

  it("closes with the parts of its last publications removed", async () => {
    const root = mkdtempSync(join(tmpdir(), "cx-publication-close-"));
    roots.push(root);
    const store = await EngineStore.open({
      daemonDir: join(root, "daemon"),
      workerEntry: builtWorker("flusher-worker.js"),
    });
    try {
      const graph = createSqlDaemonServices(store, { purgeFiles: async () => [] });
      try {
        await graph.resources.publishModel(Buffer.from("{}"));
        expect(files(store.paths.uploads)).toHaveLength(1);
      } finally {
        await graph.close();
      }
    } finally {
      await store.close();
    }
    expect(files(store.paths.uploads)).toEqual([]);
  });
});
