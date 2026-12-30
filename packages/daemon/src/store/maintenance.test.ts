import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readRunFiles } from "@claudexor/workspace";
import { processTiming } from "@claudexor/util";
import { BlobFiles, sha256Hex } from "./blob-files.js";
import { MaintenanceController } from "./maintenance.js";
import { Obligations } from "./obligations.js";
import { EngineStore } from "./store.js";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";

/** The store runs only where `node:sqlite` exists; elsewhere these cases are skipped, not failed. */
const sqliteAvailable = await import("node:sqlite").then(
  () => true,
  () => false,
);
const describeStore = sqliteAvailable ? describe : describe.skip;

function builtWorkerEntry(name: string): string {
  const entry = resolve(import.meta.dirname, "../../dist/store", name);
  if (!existsSync(entry)) throw new Error(`built worker missing at ${entry}; run pnpm build first`);
  return entry;
}

let root: string;
const stores: EngineStore[] = [];
const controllers: MaintenanceController[] = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cx-maintenance-"));
});
afterEachClosed(async () => {
  // This test's stores, taken before its closes: a late close never takes the next test's.
  const ownedStores = stores.splice(0);
  for (const controller of controllers.splice(0)) await controller.stop();
  for (const store of ownedStores) await store.close();
  return () => {
    rmSync(root, { recursive: true, force: true });
  };
});
async function openStore(
  manualTick = false,
  closureBarrier?: SharedArrayBuffer,
): Promise<{ store: EngineStore; maintenance: MaintenanceController; blobs: BlobFiles }> {
  const store = await EngineStore.open({
    daemonDir: join(root, "daemon"),
    workerEntry: builtWorkerEntry("flusher-worker.js"),
    flusherHooks: { manualTick },
  });
  stores.push(store);
  const blobs = new BlobFiles(store);
  const maintenance = new MaintenanceController(store, {
    workerEntry: builtWorkerEntry("maintenance-worker.js"),
    processStartedAt: Date.now(),
    blobs,
    hooks: { closureBarrier },
  });
  controllers.push(maintenance);
  return { store, maintenance, blobs };
}
async function waitForBarrier(store: EngineStore, sweep: Promise<unknown>) {
  let settled = false;
  const finish = () => {
    settled = true;
  };
  void sweep.then(finish, finish);
  await vi.waitUntil(() => settled || store.facts().flusher.pending_waiters > 0, {
    timeout: 5000,
    interval: 5,
  });
  if (settled) await sweep;
  expect(store.facts().flusher.pending_waiters).toBe(1);
}
let nextSeq = 1;
function seedRows(store: EngineStore, n: number): void {
  const insert = store.prepare(
    "INSERT INTO event(pid, seq, time, type, payload) VALUES(1, ?, 't', 'x', ?)",
  );
  store.transaction(() => {
    for (let i = 0; i < n; i += 1) insert.run(nextSeq++, Buffer.alloc(900, nextSeq & 0xff));
  });
}
/** Push every WAL frame into the database file, retrying while a flusher pass holds the checkpoint lock. */
async function checkpointAll(store: EngineStore): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const row = store.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
      busy: number;
      log: number;
    };
    if (Number(row.busy) === 0 && Number(row.log) === 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("could not truncate the WAL");
}
function age(path: string, by = 60_000): void {
  const then = (Date.now() - by) / 1000;
  utimesSync(path, then, then);
}
const rowTotals = (store: EngineStore) =>
  Number(
    (
      store
        .prepare(
          "SELECT (SELECT count(*) FROM blob) + (SELECT count(*) FROM upload) + (SELECT count(*) FROM resource) AS n",
        )
        .get() as { n: number }
    ).n,
  );

describeStore("maintenance worker (SYNTHESIS_R5 §6.5, §7 p.6; R5_AMENDMENTS A4, C2, C10)", () => {
  it("times an active read on the worker even after its caller leaves", async () => {
    const barrier = new SharedArrayBuffer(8);
    const slots = new Int32Array(barrier);
    const { maintenance } = await openStore(false, barrier);
    const abort = new AbortController();
    processTiming.roll(null, null);
    const read = maintenance.threadClosure("private-thread", abort.signal);
    try {
      await vi.waitUntil(() => Atomics.load(slots, 0) === 1, { timeout: 5000 });
      abort.abort(new Error("left"));
      await expect(read).rejects.toThrow("left");
      processTiming.roll(10_000, "blocked");
      const facts = processTiming.windowSections();
      expect(facts.activeMaintenance?.kind).toBe("thread_closure");
      expect(facts.activeMaintenance!.ageMs).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(facts)).not.toContain("private-thread");
    } finally {
      Atomics.store(slots, 1, 1);
      Atomics.notify(slots, 1);
    }
    await vi.waitUntil(() => {
      processTiming.roll(10_000, "released");
      return processTiming.windowSections().longestMaintenance?.kind === "thread_closure";
    });
    expect(processTiming.windowSections().activeMaintenance).toBeNull();
  });

  it("forgets a worker that exits after starting but before publishing an end", async () => {
    const { store } = await openStore();
    const entry = join(root, "unfinished.mjs");
    writeFileSync(
      entry,
      `
      import { parentPort, workerData } from "node:worker_threads";
      parentPort.once("message", () => {
        Atomics.store(workerData.clock, 0, process.hrtime.bigint());
        parentPort.close();
      });
    `,
    );
    const worker = new MaintenanceController(store, { workerEntry: entry });
    controllers.push(worker);
    processTiming.roll(null, null);
    await expect(worker.threadClosure("missing")).rejects.toMatchObject({
      code: "store_maintenance_unavailable",
    });
    processTiming.roll(10_000, "exited");
    expect(processTiming.windowSections()).toMatchObject({
      longestMaintenance: null,
      activeMaintenance: null,
    });
  });

  it("rejects an uncloneable queued page and hands the slot to the next read", async () => {
    const { maintenance } = await openStore();
    const uncloneable = new Proxy([{ dir: root }], {});
    const first = maintenance.threadClosure("missing");
    const failed = maintenance.runFiles("keep", uncloneable);
    const last = maintenance.integrityCheck();
    await expect(failed).rejects.toMatchObject({ name: "DataCloneError" });
    expect(await first).toBeNull();
    expect((await last).ok).toBe(true);
    processTiming.roll(10_000, "recovered");
    expect(processTiming.windowSections().activeMaintenance).toBeNull();
  });

  it("runs integrity_check on its own connection and records the fact", async () => {
    const { store, maintenance } = await openStore();
    seedRows(store, 200);
    expect(store.facts().integrity).toBe("pending");
    const report = await maintenance.integrityCheck();
    expect(report).toMatchObject({ ok: true, problems: [] });
    expect(store.facts().integrity).toBe("ok");
    await checkpointAll(store);
    const fd = openSync(store.paths.database, "r+");
    try {
      for (const page of [3, 4, 5, 6])
        writeSync(fd, Buffer.alloc(32, 0xff), 0, 32, 4096 * (page - 1));
    } finally {
      closeSync(fd);
    }
    const failed = await maintenance.integrityCheck();
    expect(failed.ok).toBe(false);
    expect(failed.problems.length).toBeGreaterThan(0);
    expect(store.facts().integrity).toBe("failed");
  });

  it("exports a consistent snapshot with VACUUM INTO while the main thread keeps writing", async () => {
    const { store, maintenance } = await openStore();
    seedRows(store, 300);
    const target = join(root, "export.sqlite");
    const exporting = maintenance.exportTo(target);
    seedRows(store, 1);
    const report = await exporting;
    expect(report.target).toBe(target);
    expect(report.bytes).toBeGreaterThan(0);
    const { DatabaseSync } = await import("node:sqlite");
    const exported = new DatabaseSync(target, { readOnly: true });
    try {
      expect(
        (exported.prepare("PRAGMA integrity_check").get() as { integrity_check: string })
          .integrity_check,
      ).toBe("ok");
      const n = Number(
        (exported.prepare("SELECT count(*) AS n FROM event").get() as { n: number }).n,
      );
      expect([300, 301]).toContain(n);
    } finally {
      exported.close();
    }
  });

  it("T-GC-2: the worker enumerates, main decides — unreferenced files older than the process start go with their blob rows", async () => {
    const { store, maintenance, blobs } = await openStore();
    const obligations = new Obligations(store);
    mkdirSync(store.paths.uploads, { recursive: true });
    const owned = blobs.prepareBody(Buffer.alloc(70_000, 1));
    const orphanOld = blobs.prepareBody(Buffer.alloc(70_000, 2));
    const orphanYoung = blobs.prepareBody(Buffer.alloc(70_000, 3));
    const referencedOnly = blobs.prepareBody(Buffer.alloc(70_000, 4));
    store.transaction(() => {
      blobs.insertRow(owned);
      store
        .prepare(
          "INSERT INTO resource(id, kind, sha256, size_bytes, state, created_at, body) VALUES('r1','file',?,70000,'ready','t',x'00')",
        )
        .run(referencedOnly.sha256);
      store
        .prepare(
          "INSERT INTO upload(id, state, received_bytes, body) VALUES('live-upl', 'uploaded', 5, x'00')",
        )
        .run();
      store
        .prepare(
          "INSERT INTO upload(id, state, received_bytes, body) VALUES('done-upl', 'published', 5, x'00')",
        )
        .run();
      store
        .prepare(
          "INSERT INTO upload(id, state, received_bytes, body) VALUES('obligated-upl', 'published', 5, x'00')",
        )
        .run();
      obligations.create("publish_blob", "obligated-upl", 0, { sha: "f".repeat(64) });
    });
    const staleTemp = join(store.paths.blobs, `.${"a".repeat(64)}.deadbeef.tmp`);
    writeFileSync(staleTemp, "partial");
    const parts = {
      live: join(store.paths.uploads, "live-upl.part"),
      done: join(store.paths.uploads, "done-upl.part"),
      obligated: join(store.paths.uploads, "obligated-upl.part"),
      rowless: join(store.paths.uploads, "ghost.part"),
      young: join(store.paths.uploads, "young.part"),
    };
    for (const path of Object.values(parts)) writeFileSync(path, "bytes");
    for (const path of [
      owned.file!,
      orphanOld.file!,
      referencedOnly.file!,
      staleTemp,
      parts.live,
      parts.done,
      parts.obligated,
      parts.rowless,
    ])
      age(path);
    const rowsBefore = rowTotals(store);
    const listed = await maintenance.sweepCandidates();
    // A bare `blob` row is not an owner (A3/A4): the catalogued-only file is a candidate too.
    expect(listed.candidates.map((c) => c.kind).sort()).toEqual([
      "blob",
      "blob",
      "part",
      "part",
      "part",
      "part",
      "tmp",
    ]);
    expect(listed.keptOwned).toBe(1); // referenced-only blob (resource row)
    expect(listed.keptYoung).toBe(2); // young blob, young part
    const report = await maintenance.sweepOrphans();
    expect(report.removedBlobs.sort()).toEqual([owned.sha256, orphanOld.sha256].sort());
    expect(report.removedTemps).toEqual([staleTemp]);
    expect(report.removedParts.sort()).toEqual([parts.done, parts.rowless].sort());
    expect(report.keptParts.sort()).toEqual([parts.live, parts.obligated].sort());
    expect(readdirSync(store.paths.blobs).sort()).toEqual(
      [orphanYoung.sha256, referencedOnly.sha256].sort(),
    );
    expect(readdirSync(store.paths.uploads).sort()).toEqual(
      ["live-upl.part", "obligated-upl.part", "young.part"].sort(),
    );
    // The row of the removed catalogued blob went with its file (C10 same section); nothing else was written.
    expect(
      (store.prepare("SELECT sha256 FROM blob").all() as Array<{ sha256: string }>).map(
        (r) => r.sha256,
      ),
    ).toEqual([]);
    expect(rowTotals(store)).toBe(rowsBefore - 1);
    const again = await maintenance.sweepOrphans();
    expect(again.removedBlobs).toEqual([]);
    expect(again.removedParts).toEqual([]);
    expect(sha256Hex(Buffer.alloc(70_000, 1))).toBe(owned.sha256);
  });

  it("T-GC-2 race: a digest republished between the worker's listing and main's decision stays", async () => {
    const { store, maintenance, blobs } = await openStore(true);
    const ref = blobs.prepareBody(Buffer.alloc(70_000, 8));
    age(ref.file!);
    const listed = await maintenance.sweepCandidates();
    expect(listed.candidates).toEqual([{ kind: "blob", path: ref.file!, sha: ref.sha256 }]);
    const sweeping = maintenance.sweepOrphans();
    await waitForBarrier(store, sweeping);
    // Adopt the candidate after enumeration but before the flusher's acknowledgement.
    store.transaction(() => {
      blobs.insertRow(blobs.prepareBody(Buffer.alloc(70_000, 8)));
      store
        .prepare(
          "INSERT INTO command(id, pid, operation, state, created_at, summary, params_sha, kind) VALUES('adopter', 1, 'run.create', 'succeeded', 't', x'00', ?, 'product')",
        )
        .run(ref.sha256);
    });
    store.flusherControl.tick();
    expect(await sweeping).toMatchObject({ keptBlobs: [ref.sha256], removedBlobs: [] });
    expect(existsSync(ref.file!)).toBe(true);
  });

  it("C9/C10: a rowless .part goes only after a barrier still shows no row; a row that reappears keeps it", async () => {
    const { store, maintenance } = await openStore(true);
    mkdirSync(store.paths.uploads, { recursive: true });
    const gone = join(store.paths.uploads, "gone.part");
    const back = join(store.paths.uploads, "back.part");
    // Keep one unowned candidate per pass, independent of directory enumeration order.
    writeFileSync(back, "y");
    age(back);
    const restore = maintenance.sweepOrphans();
    await waitForBarrier(store, restore);
    expect(existsSync(back)).toBe(true);
    // Before the barrier completes, its upload row (re)appears.
    store.transaction(() =>
      store
        .prepare(
          "INSERT INTO upload(id, state, received_bytes, body) VALUES('back','uploaded',1,x'00')",
        )
        .run(),
    );
    store.flusherControl.tick();
    expect(await restore).toMatchObject({ keptParts: [back], removedParts: [] });
    expect(existsSync(back)).toBe(true);

    writeFileSync(gone, "x");
    age(gone);
    const sweep = maintenance.sweepOrphans();
    await waitForBarrier(store, sweep);
    expect(existsSync(gone)).toBe(true);
    store.flusherControl.tick();
    expect(await sweep).toMatchObject({ removedParts: [gone], keptParts: [back] });
    expect(existsSync(gone)).toBe(false);
    expect(existsSync(back)).toBe(true);
  });

  it("T-FIN-7 (C10): an upload row that reappears and vanishes during the wait defers the unlink to a new barrier", async () => {
    const { store, maintenance, blobs } = await openStore(true);
    mkdirSync(store.paths.uploads, { recursive: true });
    const part = join(store.paths.uploads, "flap.part");
    writeFileSync(part, "x");
    age(part);
    const key = "upload:flap" as const;
    const sweeping = maintenance.sweepOrphans();
    await waitForBarrier(store, sweeping);
    const g1 = store.facts().flusher.generation;
    // The row appears (INSERT + owner change) and its barrier completes; in that
    // barrier's synchronous acknowledgement the row vanishes again (DELETE +
    // owner change, no barrier yet).
    store.transaction(() =>
      store
        .prepare(
          "INSERT INTO upload(id, state, received_bytes, body) VALUES('flap','uploaded',1,x'00')",
        )
        .run(),
    );
    const g2 = blobs.owners.noteChange(key);
    let g3 = 0;
    const flapped = new Promise<void>((resolve) => {
      const off = store.onSynced((g) => {
        if (g < g2 || g3 !== 0) return;
        store.transaction(() => store.prepare("DELETE FROM upload WHERE id = 'flap'").run());
        g3 = blobs.owners.noteChange(key);
        off();
        resolve();
      });
    });
    store.flusherControl.tick();
    await flapped;
    await waitForBarrier(store, sweeping);
    // No durable prefix may show `uploaded` without its part: the unlink waits for g3.
    expect(g3).toBeGreaterThan(g2);
    expect(g2).toBeGreaterThan(g1);
    expect(existsSync(part)).toBe(true);
    expect(blobs.owners.generationOf(key)).toBe(g3);
    store.flusherControl.tick();
    const report = await sweeping;
    expect(report.removedParts).toEqual([part]);
    expect(existsSync(part)).toBe(false);
    expect(blobs.owners.generationOf(key)).toBeUndefined();
  });

  it("reads the files of kept runs in bounded steps, and a thread closure waits for one step only", async () => {
    const { maintenance } = await openStore();
    const runs = Array.from({ length: 40 }, (_, i) => {
      const dir = join(root, "runs", `run-${i}`);
      mkdirSync(join(dir, "final"), { recursive: true });
      writeFileSync(join(dir, "final", "failure.yaml"), "code: x\n");
      return { dir, evidence: true };
    });
    const rows = await maintenance.runFiles("keep", runs);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toEqual(readRunFiles("keep", runs[0]!));
    const order: string[] = [];
    const walk = (async () => {
      for (let step = 0; step < 5; step += 1) {
        await maintenance.runFiles("keep", runs);
        order.push("step");
      }
    })();
    const closure = maintenance.threadClosure("absent").then(() => order.push("closure"));
    await Promise.all([walk, closure]);
    expect(order.slice(0, 2)).toEqual(["step", "closure"]);
    // Unreadable strict evidence fails the page with its path and leaves the worker serving.
    writeFileSync(join(runs[3]!.dir, "final", "resumable.yaml"), "[torn");
    await expect(maintenance.runFiles("native", [runs[3]!])).rejects.toThrow(/resumable\.yaml/);
    await expect(maintenance.runFiles("native", [runs[4]!])).resolves.toEqual([
      { sessions: [], sources: [] },
    ]);
  });

  it("serializes requests on one worker and refuses after stop", async () => {
    const { store, maintenance } = await openStore();
    seedRows(store, 50);
    const post = vi.spyOn(Worker.prototype, "postMessage");
    const sent = () =>
      post.mock.calls.flatMap(([request], i) =>
        request.kind === "integrity_check" ? [post.mock.contexts[i]] : [],
      );
    try {
      const both = Promise.allSettled([maintenance.integrityCheck(), maintenance.integrityCheck()]);
      const first = sent();
      expect(first).toHaveLength(1);
      expect(await both).toMatchObject([
        { status: "fulfilled", value: { ok: true } },
        { status: "fulfilled", value: { ok: true } },
      ]);
      const workers = sent();
      expect(workers).toHaveLength(2);
      expect(workers[1]).toBe(first[0]);
    } finally {
      post.mockRestore();
      await maintenance.stop();
    }
    await expect(maintenance.integrityCheck()).rejects.toMatchObject({ code: "store_closed" });
    expect(statSync(store.paths.database).size).toBeGreaterThan(0);
  });
});
