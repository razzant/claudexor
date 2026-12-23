import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { setImmediate as nextTurn } from "node:timers/promises";
import { MessageChannel } from "node:worker_threads";
import { join, resolve } from "node:path";
import { ControlAccountResetResponse, ModelDispatch } from "@claudexor/schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StoreFlushUnavailableError } from "./errors.js";
import {
  STORE_WORKER_DATA_KEY,
  type FlusherEvent,
  type FlusherPassReport,
} from "./flusher-protocol.js";
import { runFlusherWorker } from "./flusher-worker.js";
import { FLUSHER_CHECKPOINT_FRAMES, MAIN_CONNECTION_PRAGMAS } from "./pragmas.js";
import { EngineStore } from "./store.js";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";

/** The store runs only where `node:sqlite` exists; elsewhere these cases are skipped, not failed. */
const sqliteAvailable = await import("node:sqlite").then(
  () => true,
  () => false,
);
const describeStore = sqliteAvailable ? describe : describe.skip;

/** The worker runs from the built package: Node loads it with its own loader. */
function builtWorkerEntry(name: string): string {
  const entry = resolve(import.meta.dirname, "../../dist/store", name);
  if (!existsSync(entry)) throw new Error(`built worker missing at ${entry}; run pnpm build first`);
  return entry;
}

let root: string;
const stores: EngineStore[] = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cx-flusher-"));
});
afterEachClosed(async () => {
  for (const store of stores.splice(0)) await store.close();
  return () => {
    rmSync(root, { recursive: true, force: true });
  };
});

async function openStore(hooks: {
  manualTick?: boolean;
  allowExit?: boolean;
  intervalMs?: number;
  probe?: { wal?: Int32Array; directory?: { path: string; calls: Int32Array }; gate?: Int32Array };
}): Promise<EngineStore> {
  const store = await EngineStore.open({
    daemonDir: join(root, "daemon"),
    workerEntry: hooks.probe
      ? resolve(import.meta.dirname, "test-support/flusher-worker-probe.mjs")
      : builtWorkerEntry("flusher-worker.js"),
    flusherHooks: hooks,
  });
  stores.push(store);
  return store;
}

function reports(store: EngineStore): FlusherPassReport[] {
  const seen: FlusherPassReport[] = [];
  store.onSynced((_g, report) => seen.push(report));
  return seen;
}

const counter = () => new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
let nextSeq = 1;
function commitRows(store: EngineStore, n: number): void {
  const insert = store.prepare(
    "INSERT INTO event(pid, seq, time, type, payload) VALUES(1, ?, 't', 'x', ?)",
  );
  store.transaction(() => {
    for (let i = 0; i < n; i += 1) insert.run(nextSeq++, Buffer.alloc(3000, 1));
  });
}

/** The WAL header's checkpoint sequence: it moves only when a COMMIT restarts the log. */
function logRestarts(store: EngineStore): number {
  const header = Buffer.alloc(32);
  const fd = openSync(store.paths.wal, "r");
  try {
    readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  return header.readUInt32BE(12);
}

/** One pass under manual ticking: tick, then await the synced report it produces. */
async function pass(store: EngineStore, seen: FlusherPassReport[]): Promise<FlusherPassReport> {
  const before = seen.length;
  store.flusherControl.tick();
  await vi.waitFor(() => expect(seen.length, "flusher pass").toBeGreaterThan(before), {
    interval: 5,
    timeout: 10000,
  });
  return seen[seen.length - 1]!;
}

function materialize(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `${name}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_DSYNC, 0o600);
  try {
    writeSync(fd, Buffer.from("payload"));
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, join(dir, name));
}

describeStore("flusher protocol", () => {
  it("T-BAR-1: the barrier follows data_version, never the checkpoint result", async () => {
    const wal = counter();
    const store = await openStore({ manualTick: true, probe: { wal } });
    const seen = reports(store);
    // A fresh worker life proves one barrier even before any commit.
    const first = await pass(store, seen);
    expect(first.barrier).toBe(true);
    expect(Atomics.load(wal, 0)).toBe(1);
    // commit → the MAIN connection checkpoints the whole WAL → idle.
    commitRows(store, 20);
    const mainCheckpoint = store.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as {
      busy: number;
      log: number;
      checkpointed: number;
    };
    expect(mainCheckpoint.checkpointed).toBe(mainCheckpoint.log);
    expect(mainCheckpoint.log).toBeGreaterThan(0);
    // The worker's PASSIVE finds nothing to backfill, yet exactly one explicit
    // WAL F_FULLFSYNC runs because something was committed since its last barrier.
    const second = await pass(store, seen);
    expect(second.dirty).toBe(true);
    expect(second.barrier).toBe(true);
    expect(second.counters.barriers).toBe(first.counters.barriers + 1);
    expect(Atomics.load(wal, 0)).toBe(2);
    // `checkpointed` is the CUMULATIVE nBackfill (Fable F1): the worker's
    // PASSIVE found no new frame and backfilled nothing, so a barrier derived
    // from checkpoint progress would have skipped the sync here.
    expect(second.checkpoint).toEqual({
      busy: 0,
      log: mainCheckpoint.log,
      checkpointed: mainCheckpoint.checkpointed,
    });
    // Idle pass: nothing committed → no sync call at all.
    const third = await pass(store, seen);
    expect(third.dirty).toBe(false);
    expect(third.barrier).toBe(false);
    expect(third.counters.barriers).toBe(second.counters.barriers);
    expect(Atomics.load(wal, 0)).toBe(2);
    // Commit again → one more barrier.
    commitRows(store, 1);
    const fourth = await pass(store, seen);
    expect(fourth.barrier).toBe(true);
    expect(fourth.counters.barriers).toBe(second.counters.barriers + 1);
    expect(Atomics.load(wal, 0)).toBe(3);
  });

  it("empties the log only once it reached the flusher's threshold, after answering the pass", async () => {
    expect(FLUSHER_CHECKPOINT_FRAMES).toBeLessThan(
      Number(MAIN_CONNECTION_PRAGMAS.wal_autocheckpoint),
    );
    const store = await openStore({ manualTick: true });
    const seen = reports(store);
    const before = logRestarts(store);
    // A short log stays: no COMMIT on the request thread pays for restarting it.
    for (let i = 0; i < 3; i += 1) {
      commitRows(store, 5);
      const short = await pass(store, seen);
      expect(short.checkpoint!.checkpointed).toBeLessThan(short.checkpoint!.log);
    }
    expect(logRestarts(store)).toBe(before);
    commitRows(store, FLUSHER_CHECKPOINT_FRAMES);
    const reached = await pass(store, seen);
    expect(reached.checkpoint!.log).toBeGreaterThanOrEqual(FLUSHER_CHECKPOINT_FRAMES);
    // This pass reported its barrier before it copied a page.
    expect(reached.checkpoint!.checkpointed).toBeLessThan(reached.checkpoint!.log);
    const emptied = await pass(store, seen);
    expect(emptied.checkpoint!.checkpointed).toBe(emptied.checkpoint!.log);
    commitRows(store, 1);
    expect(logRestarts(store)).toBe(before + 1);
  });

  it("resumes a proof's waiters before its listeners and its file collection", async () => {
    const store = await openStore({ manualTick: true });
    const order: string[] = [];
    store.onSynced(() => order.push("listener"));
    // The collection waits for the same barrier and asked for it first.
    const path = join(root, "orphan");
    writeFileSync(path, "x");
    const collected = store.owners.unlinkWhenUnowned("blob:orphan", {
      path,
      owners: () => {
        order.push("collection");
        return false;
      },
    });
    const waiter = store.flushed().then(() => order.push("waiter"));
    store.flusherControl.tick();
    await Promise.all([waiter, collected]);
    expect(order[0]).toBe("waiter");
    expect(order).toHaveLength(3);
    expect(existsSync(path)).toBe(false);
  });

  it("T-BAR-2: synced(g_target) covers only generations received before the pass started", async () => {
    const store = await openStore({ manualTick: true });
    const seen = reports(store);
    const dirA = join(root, "a");
    const dirB = join(root, "b");
    materialize(dirA, "one");
    materialize(dirB, "two");
    const g1 = store.registerExternal(dirA);
    let p2Settled = false;
    const p2 = store.flushed().then(() => {
      p2Settled = true;
    });
    store.flusherControl.tick();
    // Posted after the tick, before the worker could run it: FIFO keeps them
    // out of this pass even though they are "already sent".
    const g3 = store.registerExternal(dirB);
    let p4Settled = false;
    const p4 = store.flushed().then(() => {
      p4Settled = true;
    });
    await p2;
    await nextTurn(); // listeners hear of a pass one turn after its waiters
    expect(p2Settled).toBe(true);
    expect(p4Settled).toBe(false);
    const report = seen[seen.length - 1]!;
    expect(report.g).toBe(g1 + 1);
    expect(report.dirsSynced).toEqual([dirA]);
    expect(store.facts().flusher.pending_registrations).toBe(1);
    expect(store.facts().flusher.acknowledged_generation).toBe(g1 + 1);
    const next = await pass(store, seen);
    await p4;
    expect(p4Settled).toBe(true);
    expect(next.g).toBe(g3 + 1);
    expect(next.dirsSynced).toEqual([dirB]);
    expect(store.facts().flusher.pending_registrations).toBe(0);
  });

  it("T-BAR-3: a registered directory is fsynced once per pass by the covering pass", async () => {
    const dir = join(root, "final");
    const calls = counter();
    const store = await openStore({ manualTick: true, probe: { directory: { path: dir, calls } } });
    const seen = reports(store);
    materialize(dir, "run_facts.yaml");
    materialize(dir, "telemetry.yaml");
    store.registerExternal(dir);
    store.registerExternal(dir);
    const flushed = store.flushed();
    const report = await pass(store, seen);
    await flushed;
    expect(report.dirsSynced).toEqual([dir]);
    expect(report.counters.dirSyncs).toBe(1);
    expect(Atomics.load(calls, 0)).toBe(1);
    const idle = await pass(store, seen);
    expect(idle.dirsSynced).toEqual([]);
    expect(idle.counters.dirSyncs).toBe(1);
    expect(Atomics.load(calls, 0)).toBe(1);
  });

  it("T-BAR-4: a dead worker rejects older waiters typed, restarts dirty, and replays registrations", async () => {
    const store = await openStore({ allowExit: true, manualTick: true });
    const seen = reports(store);
    const dir = join(root, "replayed");
    materialize(dir, "blob");
    const gReg = store.registerExternal(dir);
    const { DatabaseSync } = await import("node:sqlite");
    const pinned = new DatabaseSync(store.paths.database, { readOnly: true });
    pinned.exec("BEGIN");
    pinned.prepare("SELECT count(*) FROM event").get();
    try {
      const waiter = store.flushed();
      store.flusherControl.requestExit(3);
      // This reader predates the commit. A restart has to prove a barrier even
      // though the checkpoint it attempts cannot reach the new frames.
      commitRows(store, FLUSHER_CHECKPOINT_FRAMES);
      const failure = (await waiter.catch((error: unknown) => error)) as StoreFlushUnavailableError;
      expect(failure).toBeInstanceOf(StoreFlushUnavailableError);
      expect(failure).toMatchObject({
        code: "store_flush_unavailable",
        status: 503,
        retryable: true,
        generation: gReg + 1,
      });
      await vi.waitFor(() => expect(store.facts().flusher.state, "flusher restart").toBe("up"), {
        interval: 5,
        timeout: 10000,
      });
      const facts = store.facts().flusher;
      expect(facts.counters.deaths).toBe(1);
      expect(facts.counters.restarts).toBe(1);
      expect(facts.pending_registrations).toBe(1);
      const later = store.flushed();
      const report = await pass(store, seen);
      await later;
      expect(report.dirty).toBe(true);
      expect(report.checkpoint?.checkpointed).toBeLessThan(report.checkpoint!.log);
      expect(report.barrier).toBe(true);
      expect(report.counters.barriers).toBe(1);
      expect(report.dirsSynced).toEqual([dir]);
      expect(report.g).toBeGreaterThan(gReg + 1);
      expect(store.facts().flusher.pending_registrations).toBe(0);
      const pinnedStill = (await pass(store, seen)).checkpoint!;
      expect(pinnedStill.checkpointed).toBeLessThan(pinnedStill.log);

      // T-BAR-5: both public schemas can express this failure.
      const startedAt = new Date().toISOString();
      expect(ModelDispatch.safeParse({ state: "not_started", startedAt, route: null })).toEqual({
        success: true,
        data: { state: "not_started", startedAt, route: null },
      });
      const readback = { state: "failed", attempted_at: null, detail: failure.code };
      const receipt = ControlAccountResetResponse.safeParse({
        id: "account-reset-1",
        request: { target: { harness: "codex", profile_id: "p" }, offer_id: "offer" },
        state: "completed",
        created_at: startedAt,
        completed_at: startedAt,
        outcome: "unavailable",
        detail: failure.code,
        readback,
        resources: null,
      });
      expect(receipt).toMatchObject({
        success: true,
        data: { outcome: "unavailable", detail: "store_flush_unavailable", readback },
      });
    } finally {
      pinned.exec("COMMIT");
      pinned.close();
    }
    // Released, the flusher catches up without a new write.
    await pass(store, seen);
    const caught = (await pass(store, seen)).checkpoint!;
    expect(caught.checkpointed).toBe(caught.log);
  });
});

describeStore("a waiting flushed() wakes the flusher", () => {
  it("answers a pass before it copies the log's pages", async () => {
    const store = await openStore({ manualTick: true });
    const { port1, port2 } = new MessageChannel();
    const length = () =>
      store.prepare("PRAGMA wal_checkpoint(NOOP)").get() as { log: number; checkpointed: number };
    let answered: ReturnType<typeof length> | undefined;
    const post = vi.spyOn(port1, "postMessage").mockImplementation((event: FlusherEvent) => {
      if (event.type === "synced") answered = length();
    });
    try {
      await runFlusherWorker(port1, {
        [STORE_WORKER_DATA_KEY]: "flusher",
        dbPath: store.paths.database,
        hooks: { manualTick: true },
      });
      commitRows(store, FLUSHER_CHECKPOINT_FRAMES);
      port1.emit("message", { type: "tick" });
      expect(answered!.checkpointed).toBeLessThan(answered!.log);
      const copied = length();
      expect(copied.checkpointed).toBe(copied.log);
    } finally {
      port1.emit("message", { type: "stop" });
      port1.close();
      port2.close();
      post.mockRestore();
    }
  });

  it("keeps the original deadline after an early barrier and adds no early pass under sustained demand", async () => {
    const store = await openStore({ manualTick: true });
    const { port1, port2 } = new MessageChannel();
    const seen: Array<[at: number, generation: number, barrier: boolean, checkpoint: boolean]> = [];
    vi.useFakeTimers({
      toFake: ["performance", "setTimeout", "clearTimeout", "setImmediate", "clearImmediate"],
    });
    const until = (time: number) => vi.advanceTimersByTime(time - performance.now());
    const wake = (g: number) => port1.emit("message", { type: "flush", g, wake: true });
    const post = vi.spyOn(port1, "postMessage").mockImplementation((event: FlusherEvent) => {
      if (event.type !== "synced") return;
      const { g, barrier, checkpoint } = event.report;
      seen.push([performance.now(), g, barrier, checkpoint !== null]);
      // Account for 40 ms of synchronous work inside the first pass.
      if (seen.length === 1) vi.advanceTimersByTime(40);
    });
    try {
      await runFlusherWorker(port1, {
        [STORE_WORKER_DATA_KEY]: "flusher",
        dbPath: store.paths.database,
        hooks: { intervalMs: 200 },
      });
      until(50);
      wake(1);
      until(50);
      expect(seen).toEqual([[50, 1, true, false]]);
      wake(2);
      until(150);
      wake(3);
      until(199);
      expect(seen).toHaveLength(1);
      until(200);
      expect(seen.at(-1)).toEqual([200, 3, false, true]);

      commitRows(store, 1);
      wake(4);
      until(350);
      wake(5);
      until(400);
      expect(seen).toEqual([
        [50, 1, true, false],
        [200, 3, false, true],
        [400, 5, true, true],
      ]);
      until(600); // Idle periodic pass.
      until(610);
      wake(6);
      until(610);
      expect(seen.slice(3)).toEqual([
        [600, 5, false, true],
        [610, 6, false, false],
      ]);
    } finally {
      port1.emit("message", { type: "stop" });
      port1.close();
      port2.close();
      post.mockRestore();
      vi.useRealTimers();
    }
  });

  it("runs the pass now, while a mark without a waiter keeps the periodic schedule", async () => {
    const store = await openStore({ intervalMs: 60_000 });
    const seen = reports(store);
    commitRows(store, 1);
    const marked = store.mark();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(store.acknowledgedGeneration).toBeLessThan(marked);
    const started = performance.now();
    await store.flushed();
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(store.acknowledgedGeneration).toBeGreaterThan(marked);
    await nextTurn();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ dirty: true, barrier: true });
  });

  it("waiters that arrive while a pass runs share the next pass and its barrier", async () => {
    const gate = counter();
    Atomics.store(gate, 0, 1);
    const store = await openStore({ intervalMs: 750, probe: { gate } });
    const seen = reports(store);
    const wait = () => store.flushed().then(() => store.acknowledgedGeneration);
    const waits = [wait()];
    const g = store.facts().flusher.generation;
    try {
      await vi.waitUntil(() => Atomics.load(gate, 0) === 2 || seen.length > 0, {
        interval: 5,
        timeout: 10000,
      });
      expect(Atomics.load(gate, 0), "inside the first WAL sync").toBe(2);
      expect(seen).toEqual([]);
      commitRows(store, 1);
      waits.push(wait(), wait(), wait());
    } finally {
      Atomics.store(gate, 0, 0);
      Atomics.notify(gate, 0);
      await Promise.allSettled(waits);
    }
    expect(await Promise.all(waits)).toEqual([g, g + 3, g + 3, g + 3]);
    await nextTurn();
    expect(seen).toMatchObject([
      { g, dirty: true, barrier: true, checkpoint: null },
      {
        g: g + 3,
        dirty: true,
        barrier: true,
        checkpoint: {
          busy: expect.any(Number),
          log: expect.any(Number),
          checkpointed: expect.any(Number),
        },
      },
    ]);
  });

  it("groups followers at the periodic barrier and allows another early pass after an idle period", async () => {
    const store = await openStore({ intervalMs: 1000 });
    const seen = reports(store);
    commitRows(store, 1);
    await store.flushed();
    const afterEarly = store.acknowledgedGeneration;
    commitRows(store, 1);
    const first = store.flushed();
    await new Promise((resolve) => setTimeout(resolve, 150));
    commitRows(store, 1);
    const second = store.flushed();
    await Promise.all([first, second]);
    await nextTurn();
    expect(seen.map((r) => [r.g, r.barrier, r.checkpoint !== null])).toEqual([
      [afterEarly, true, false],
      [afterEarly + 2, true, true],
    ]);
    commitRows(store, 1);
    await store.flushed();
    await nextTurn();
    expect(seen.at(-1)?.checkpoint).not.toBeNull();
    // Once a periodic pass has no waiters, the next burst can get an early barrier.
    await new Promise<void>((resolve) => {
      const off = store.onSynced(() => {
        off();
        resolve();
      });
    });
    commitRows(store, 1);
    await store.flushed();
    await nextTurn();
    expect(seen.at(-1)).toMatchObject({ barrier: true, checkpoint: null });
  });
});
