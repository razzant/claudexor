import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { archiveGenerationInTx, setGlobalGenerationInTx } from "./generations.js";
import { MaintenanceController } from "./maintenance.js";
import { createPartition } from "./partitions.js";
import { BlobFiles } from "./blob-files.js";
import { SqlCommandPruner } from "./command-prune.js";
import { retentionChanges } from "./retention-changes.js";
import { commandRetentionReferences } from "./retention-command-references.js";
import {
  INVENTORY_INTERACTIONS_PAGE_SQL,
  INVENTORY_LIVE_DELIVERY_SQL,
  INVENTORY_LIVE_PRODUCT_FIRST_SQL,
  INVENTORY_LIVE_PRODUCT_NEXT_SQL,
  INVENTORY_NONLIVE_PARTITION_SQL,
  INVENTORY_SESSIONS_PAGE_SQL,
  INVENTORY_TURNS_PAGE_SQL,
} from "./retention-inventory-slices.js";
import { writeContinuationSources } from "@claudexor/workspace";
import { writeFileSync } from "node:fs";
import { diskRetentionReferences } from "./retention-references.js";
import { retentionPages } from "./retention-pages.js";
import { queryPlan } from "./retention.js";
import { EngineStore } from "./store.js";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";

const sqliteAvailable = await import("node:sqlite").then(
  () => true,
  () => false,
);
const describeStore = sqliteAvailable ? describe : describe.skip;

let root: string;
const stores: EngineStore[] = [];
const controllers: MaintenanceController[] = [];
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-inventory-")));
});
afterEachClosed(async () => {
  const ownedRoot = root,
    ownedStores = stores.splice(0);
  for (const controller of controllers.splice(0)) await controller.stop();
  for (const store of ownedStores) await store.close();
  return () => rmSync(ownedRoot, { recursive: true, force: true });
});
async function openStore(): Promise<EngineStore> {
  const entry = resolve(import.meta.dirname, "../../dist/store/flusher-worker.js");
  if (!existsSync(entry)) throw new Error(`built worker missing at ${entry}; run pnpm build first`);
  const store = await EngineStore.open({
    daemonDir: join(root, "daemon"),
    workerEntry: entry,
    flusherHooks: { manualTick: true },
  });
  stores.push(store);
  return store;
}

interface Row {
  id: string;
  pid: number;
  kind: string;
  operation?: string;
  scopeRoot?: string;
  state: string;
  live?: 0 | 1;
  runId?: string;
  runDir?: string;
  params?: Record<string, unknown>;
  rowid?: number;
}
function seed(store: EngineStore, rows: readonly Row[]): void {
  const blob = store.prepare("INSERT OR IGNORE INTO blob(sha256,size,inline) VALUES(?,?,?)");
  const insert = store.prepare(
    `INSERT INTO command(rowid,id,pid,operation,scope_root,state,run_id,run_dir,continue_from,created_at,finished_at,
       summary,params_sha,kind,live) VALUES(?,?,?,?,?,?,?,?,?,'2026-01-01',?,x'7b7d',?,?,?)`,
  );
  store.transaction(() => {
    for (const row of rows) {
      const body = Buffer.from(JSON.stringify(row.params ?? {}));
      const digest = createHash("sha256").update(body).digest("hex");
      blob.run(digest, body.length, body);
      const terminal = !["queued", "running"].includes(row.state);
      insert.run(
        row.rowid ?? null,
        row.id,
        row.pid,
        row.operation ?? "op",
        row.scopeRoot ?? null,
        row.state,
        row.runId ?? null,
        row.runDir ?? null,
        (row.params?.continueFrom as string | undefined) ?? null,
        terminal ? "2026-01-01" : null,
        digest,
        row.kind,
        row.live ?? 1,
      );
    }
  });
}

function counting(store: EngineStore, live: number) {
  const fetched = { notIndexedRows: 0, indexedRows: 0, liveModels: 0, liveMaintenance: 0 };
  const proxy = new Proxy(store, {
    get(target, key) {
      if (key !== "prepare") {
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" ? (value as Function).bind(target) : value;
      }
      return (sql: string) => {
        const statement = target.prepare(sql);
        const notIndexed = /FROM command NOT INDEXED/.test(sql);
        const indexed = /FROM command INDEXED BY/.test(sql);
        if (!/\bFROM\s+command\b/i.test(sql)) return statement;
        return new Proxy(statement, {
          get(inner, name) {
            const value = Reflect.get(inner, name, inner) as Function;
            if (name !== "all") return typeof value === "function" ? value.bind(inner) : value;
            return (...args: unknown[]) => {
              const rows = value.apply(inner, args) as Pick<Row, "kind" | "pid">[];
              for (const row of rows) {
                if (row.pid !== live) continue;
                if (row.kind === "model") fetched.liveModels++;
                if (row.kind === "maintenance") fetched.liveMaintenance++;
              }
              if (notIndexed) fetched.notIndexedRows += rows.length;
              if (indexed) fetched.indexedRows += rows.length;
              return rows;
            };
          },
        });
      };
    },
  });
  return { store: proxy, fetched };
}

async function inventory(store: EngineStore, live: number, indexed: boolean) {
  const result = await commandRetentionReferences(
    store,
    (pid) => pid === live,
    new Set(["seed-run"]),
    undefined,
    ...(indexed ? [] : [null]),
  );
  return {
    records: result.records,
    referencedRunIds: [...result.referencedRunIds].sort(),
    nativeRunDirs: [...result.nativeRunDirs].sort(),
    nativeWatchRunDirs: [...result.nativeWatchRunDirs].sort(),
    nativeReferenceError: result.nativeReferenceError(),
    hasActiveCommands: result.hasActiveCommands(),
    unsettledDeliveries: [...result.unsettledDeliveries.values()],
  };
}

describeStore("indexed and off-thread retention command inventory", () => {
  it("matches the full inventory without returning live model or maintenance rows", async () => {
    const store = await openStore();
    const [live, archived] = store.transaction(() => {
      const l = createPartition(store, "global");
      setGlobalGenerationInTx(store, l.pid);
      const a = createPartition(store, "project:arch", { epoch: "archived" });
      archiveGenerationInTx(store, a.pid);
      return [l.pid, a.pid];
    });
    const dir = join(root, "runs", "dir-run");
    mkdirSync(dir, { recursive: true });
    const noise = (prefix: string, pid: number, count: number, isLive: 0 | 1 = 1): Row[] =>
      Array.from({ length: count }, (_, n) => ({
        id: `${prefix}-${n}`,
        pid,
        live: isLive,
        kind: n % 3 === 0 ? "maintenance" : "model",
        state: n % 5 === 0 ? "running" : "succeeded",
      }));
    seed(store, [
      ...noise("old-model", archived, 500, 0),
      {
        id: "arch-product",
        pid: archived,
        live: 0,
        kind: "product",
        state: "succeeded",
        runId: "arch-run",
      },
      { id: "arch-queued", pid: archived, live: 0, kind: "product", state: "queued" },
      ...noise("model-a", live, 1200, 1),
      { id: "base", pid: live, kind: "product", state: "succeeded", runId: "base-run" },
      {
        id: "child",
        pid: live,
        kind: "product",
        state: "failed",
        runId: "child-run",
        params: { continueFrom: "base", retryOf: "retry-run", planRunId: "plan-run" },
      },
      { id: "account-reset-1", pid: live, kind: "account_reset", state: "succeeded" },
      ...noise("model-b", live, 2300, 1),
      { id: "waiting", pid: live, kind: "product", state: "queued" },
      { id: "lost-owner", pid: live, kind: "product", state: "running", runId: "lost-run" },
      { id: "mystery", pid: live, kind: "product", state: "unexpected" },
      { id: "dir", pid: live, kind: "product", state: "running", runId: "dir-run", runDir: dir },
      { id: "delivery-1", pid: live, kind: "delivery", state: "succeeded" },
      {
        id: "delivery-msg",
        pid: live,
        kind: "delivery",
        operation: "delivery.run.message",
        scopeRoot: "/repo/msg",
        state: "running",
      },
      {
        id: "delivery-apply",
        pid: live,
        kind: "delivery",
        operation: "delivery.run.apply",
        scopeRoot: "/repo/apply",
        state: "running",
      },
      { id: "seed-alias", pid: live, kind: "product", state: "succeeded", runId: "seed-run" },
      ...noise("model-c", live, 400, 1),
    ]);
    const before = counting(store, live);
    const after = counting(store, live);
    const expected = await inventory(before.store, live, false);
    const actual = await inventory(after.store, live, true);
    expect(actual).toEqual(expected);
    // A pending message does not hold the workspace, but an unfinished Apply does.
    for (const result of [expected, actual]) {
      expect(result.unsettledDeliveries).toEqual([
        {
          id: "delivery-apply",
          pid: live,
          operation: "delivery.run.apply",
          scopeRoot: "/repo/apply",
        },
      ]);
    }
    expect(expected.referencedRunIds).toEqual(
      expect.arrayContaining(["base-run", "retry-run", "plan-run", "seed-run"]),
    );
    expect(expected.records.map((r) => r.runId)).toContain("arch-run");
    expect(expected.nativeReferenceError).toContain("mystery");
    expect(expected.nativeReferenceError).not.toContain("lost-owner");
    expect(expected.hasActiveCommands).toBe(true);
    expect(expected.nativeWatchRunDirs).toEqual([dir]);
    // Count returned rows, including an unhinted SELECT, independently of the plan checks.
    expect(before.fetched).toMatchObject({ liveModels: 2599, liveMaintenance: 1301 });
    expect(after.fetched).toMatchObject({ liveModels: 0, liveMaintenance: 0 });
    expect(after.fetched.notIndexedRows).toBe(0);
    expect(after.fetched.indexedRows).toBeLessThan(600);

    for (const sql of [
      INVENTORY_LIVE_PRODUCT_FIRST_SQL,
      INVENTORY_LIVE_PRODUCT_NEXT_SQL,
      INVENTORY_LIVE_DELIVERY_SQL,
      INVENTORY_NONLIVE_PARTITION_SQL,
    ]) {
      const plan = queryPlan(store, sql).join("\n");
      expect(plan).not.toMatch(/^SCAN command$/m);
    }
  });

  it("runs paged inventory on claudexor-store-maintenance worker and filters model writes from retentionChanges UDF", async () => {
    const store = await openStore();
    const live = store.transaction(() => {
      const g = createPartition(store, "global");
      setGlobalGenerationInTx(store, g.pid);
      return g.pid;
    });
    const workerEntry = resolve(import.meta.dirname, "../../dist/store/maintenance-worker.js");
    const maintenance = new MaintenanceController(store, { workerEntry });
    controllers.push(maintenance);

    seed(store, [
      { id: "p-1", pid: live, kind: "product", state: "succeeded", runId: "r-1" },
      {
        id: "p-2",
        pid: live,
        kind: "product",
        state: "running",
        runId: "r-2",
        params: { continueFrom: "p-1" },
      },
    ]);

    const stepSpy = vi.spyOn(maintenance, "retentionInventoryStep");
    const snapshot = await diskRetentionReferences(store, new Set(), undefined, maintenance);
    expect(stepSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(snapshot.referencedRunIds.has("r-1")).toBe(true);
    expect(snapshot.hasActiveCommands!()).toBe(true);

    // Seed 50 model writes while observer is open: none may fire a command readChange!
    const readIds: string[] = [];
    const changes = retentionChanges(store);
    seed(
      store,
      Array.from({ length: 50 }, (_, i) => ({
        id: `model-hot-${i}`,
        pid: live,
        kind: "model",
        state: "succeeded",
      })),
    );
    const observe = () => changes.current(({ table, id }) => readIds.push(`${table}:${id}`));
    expect(observe()).toBe(true);
    expect(readIds).toEqual([]);
    seed(store, [{ id: "next-product", pid: live, kind: "product", state: "queued" }]);
    expect(observe()).toBe(true);
    expect(readIds).toEqual(["command:next-product"]);
    changes.close();
    snapshot.close?.();
  });

  it("still reads a row reusing a deleted max rowid during the pass on retentionPages", async () => {
    const store = await openStore();
    const live = store.transaction(() => createPartition(store, "global").pid);
    const rows: Row[] = Array.from({ length: 1500 }, (_, n) => ({
      id: `r-${n}`,
      pid: live,
      kind: n % 2 ? "model" : "product",
      state: "succeeded",
    }));
    seed(store, rows);
    const seen: string[] = [];
    let mutated = false;
    for await (const page of retentionPages<{ id: string }>(
      store,
      "command",
      "id",
      undefined,
      "kind IN ('product','delivery')",
    )) {
      seen.push(...page.map((row) => row.id));
      if (!mutated) {
        mutated = true;
        const rowid = store.prepare("SELECT rowid FROM command WHERE id=?");
        expect(rowid.get("r-1499")).toEqual({ rowid: 1500 });
        store.transaction(() => {
          store.prepare("DELETE FROM command WHERE id='r-1499'").run();
        });
        seed(store, [{ id: "reused-f", pid: live, kind: "product", state: "succeeded" }]);
        expect(rowid.get("reused-f")).toEqual({ rowid: 1500 });
      }
    }
    expect(seen.at(-1)).toBe("reused-f");
    expect(seen).toHaveLength(751);
  });

  it("pages pending interactions, sessions, turns (zero TEMP B-TREE), quarantined lanes, and invalidates tombstoned continuation memos", async () => {
    const store = await openStore();
    const [live, quarantinedPid] = store.transaction(() => {
      const g = createPartition(store, "global");
      setGlobalGenerationInTx(store, g.pid);
      const q = createPartition(store, "project:quar");
      store.prepare("UPDATE partition SET status='quarantined' WHERE id=?").run(q.pid);
      return [g.pid, q.pid];
    });

    for (const sql of [
      INVENTORY_INTERACTIONS_PAGE_SQL,
      INVENTORY_SESSIONS_PAGE_SQL,
      INVENTORY_TURNS_PAGE_SQL,
    ]) {
      const plan = queryPlan(store, sql).join("\n");
      expect(plan).not.toContain("TEMP B-TREE");
      expect(plan).not.toMatch(/^SCAN /m);
    }

    // Seed malformed quarantined thread (must add lane ID on worker without decoding body),
    // >260 pending interactions, and a thread with >260 sessions and >260 turns!
    const threadBody = Buffer.from(
      JSON.stringify({
        schema_version: 2,
        id: "th-big",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
        repo: null,
        title: "Big",
        folder: null,
        mode: "ask",
        state: "active",
        trashed_at: null,
        purge_after: null,
        head_run_id: null,
        run_ids: [],
        workspace: { mode: "in_place" },
      }),
    );
    store.transaction(() => {
      store
        .prepare(
          "INSERT INTO thread(id,pid,state,updated_at,body) VALUES('th-quar',?,'active','2026',?)",
        )
        .run(quarantinedPid, Buffer.from("{malformed-quarantined-body"));
      store
        .prepare(
          "INSERT INTO thread(id,pid,state,updated_at,body) VALUES('th-big',?,'active','2026',?)",
        )
        .run(live, threadBody);
      store.prepare("INSERT INTO blob(sha256,size,inline) VALUES('p',2,x'7b7d')").run();
      for (let i = 0; i < 270; i++) {
        store
          .prepare(
            "INSERT INTO interaction(id,pid,run_id,state,request) VALUES(?,?,?,'pending',x'7b7d')",
          )
          .run(`ir-${i}\0q`, live, `ir-${i}`);
        store
          .prepare(
            "INSERT INTO session(id,thread_id,harness_id,profile_id,pid,insertion_ordinal,body) VALUES(?,'th-big','codex','',?,?,?)",
          )
          .run(
            `sess-${i}`,
            live,
            i,
            Buffer.from(
              JSON.stringify({
                id: `sess-${i}`,
                thread_id: "th-big",
                harness_id: "codex",
                native_session_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
                created_at: "2026-01-01T00:00:00.000Z",
                updated_at: "2026-01-01T00:00:00.000Z",
              }),
            ),
          );
        store
          .prepare(
            "INSERT INTO turn(id,pid,thread_id,ordinal,run_id,created_at,prompt_sha,body) VALUES(?,?,'th-big',?,?, '2026','p',?)",
          )
          .run(
            `turn-${i}`,
            live,
            i,
            `turn-run-${i}`,
            Buffer.from(
              JSON.stringify({
                id: `turn-${i}`,
                thread_id: "th-big",
                ordinal: i,
                created_at: "2026-01-01T00:00:00.000Z",
                run_id: `turn-run-${i}`,
              }),
            ),
          );
      }
    });

    // Seed terminal continuation head with durable ancestor in `continuation.json`!
    const headDir = join(root, "runs", "cont-head");
    const ancDir = join(root, "runs", "cont-anc");
    mkdirSync(headDir, { recursive: true });
    mkdirSync(ancDir, { recursive: true });
    writeContinuationSources(headDir, [{ runId: "cont-anc", runDir: ancDir, state: "succeeded" }]);
    seed(store, [
      {
        id: "cmd-head",
        pid: live,
        kind: "product",
        state: "succeeded",
        runId: "cont-head",
        runDir: headDir,
      },
    ]);

    const workerEntry = resolve(import.meta.dirname, "../../dist/store/maintenance-worker.js");
    const maintenance = new MaintenanceController(store, { workerEntry });
    controllers.push(maintenance);

    const pass1 = await diskRetentionReferences(store, new Set(), undefined, maintenance);
    expect(pass1.laneThreadIds!("/unused").has("th-quar")).toBe(true);
    const indices = Array.from({ length: 270 }, (_, i) => i);
    for (const prefix of ["ir-", "turn-run-"]) {
      const ids = [...pass1.referencedRunIds].filter((id) => id.startsWith(prefix));
      expect(new Set(ids)).toEqual(new Set(indices.map((i) => prefix + i)));
    }
    expect(pass1.nativeSessions.get("codex")).toEqual(
      new Set(indices.map((i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)),
    );
    expect(pass1.referencedRunIds.has("cont-anc")).toBe(true);
    pass1.close?.();

    // Tombstone `cont-head` on disk while its SQL command row remains within the 500 cap:
    // Pass 2 must detect `tombstone.yaml` and drop the cached `cont-anc` reference!
    writeFileSync(join(headDir, "tombstone.yaml"), "run_id: cont-head\n");
    const pass2 = await diskRetentionReferences(store, new Set(), undefined, maintenance);
    expect(pass2.referencedRunIds.has("cont-anc")).toBe(false);
    pass2.close?.();
  });

  it("pruning 150 model receipts (300+ blobs) mid-pass does NOT invalidate retentionChanges or laneThreadIds, while still catching owned params_sha corruption (Opus M-3)", async () => {
    const store = await openStore();
    const live = store.transaction(() => {
      const g = createPartition(store, "global");
      setGlobalGenerationInTx(store, g.pid);
      return g.pid;
    });
    const blobs = new BlobFiles(store);
    const oldIso = "2026-01-01T00:00:00.000Z";
    const nowMs = Date.parse("2026-10-10T00:00:00.000Z");

    // Seed 1 surviving product command + 150 settled model receipts with 300 inline blobs (params + result)!
    const productParamsBody = Buffer.from(JSON.stringify({ prompt: "surviving-product" }));
    const productParamsSha = createHash("sha256").update(productParamsBody).digest("hex");
    store.transaction(() => {
      const insBlob = store.prepare("INSERT OR IGNORE INTO blob(sha256,size,inline) VALUES(?,?,?)");
      insBlob.run(productParamsSha, productParamsBody.length, productParamsBody);
      store
        .prepare(
          `INSERT INTO command(id,pid,operation,state,run_id,created_at,finished_at,summary,params_sha,kind,live)
           VALUES('prod-keep',?,'run.create','succeeded','run-keep',?,?,x'7b7d',?,'product',1)`,
        )
        .run(live, oldIso, oldIso, productParamsSha);

      const insModelCmd = store.prepare(
        `INSERT INTO command(id,pid,operation,state,created_at,finished_at,summary,params_sha,result_sha,kind,live,response_state)
         VALUES(?,?,'model.operation.create','succeeded',?,?,x'7b7d',?,?,'model',1,'acknowledged')`,
      );
      for (let i = 0; i < 150; i++) {
        const pBytes = Buffer.from(JSON.stringify({ modelReq: i }));
        const rBytes = Buffer.from(JSON.stringify({ response: { releasedAt: oldIso }, idx: i }));
        const pSha = createHash("sha256").update(pBytes).digest("hex");
        const rSha = createHash("sha256").update(rBytes).digest("hex");
        insBlob.run(pSha, pBytes.length, pBytes);
        insBlob.run(rSha, rBytes.length, rBytes);
        insModelCmd.run(`m-mid-${i}`, live, oldIso, oldIso, pSha, rSha);
      }
    });

    const workerEntry = resolve(import.meta.dirname, "../../dist/store/maintenance-worker.js");
    const maintenance = new MaintenanceController(store, { workerEntry });
    controllers.push(maintenance);

    const snapshot = await diskRetentionReferences(store, new Set(), undefined, maintenance);
    expect(snapshot.recheck!()).toBe(true);

    // Mid-pass: prune all 150 model receipts (deleting 150 commands + 300 inline blobs across 2 calls)!
    const pruner = new SqlCommandPruner(store, blobs, { maxCallMs: 10_000 });
    const pruned1 = pruner.pruneHistory(500, 30 * 86_400_000, nowMs);
    const pruned2 = pruner.pruneHistory(500, 30 * 86_400_000, nowMs);
    expect(pruned1.length + pruned2.length).toBe(150);
    expect(store.prepare("SELECT count(*) AS n FROM blob").get()).toEqual({ n: 1 }); // only productParamsSha remains!

    // Because unreferenced blob deletes bypass `pending` (evicting paramsMemo in O(1)),
    // `recheck()` and `laneThreadIds()` stay 100% valid without invalidating the pass!
    expect(snapshot.recheck!()).toBe(true);
    expect(() => snapshot.laneThreadIds!("/unused")).not.toThrow();

    // Positive guard direction: illegally deleting the `blob` row still owned by `prod-keep`
    // MUST enter `pending` and fail closed!
    store.transaction(() => {
      store.prepare("DELETE FROM blob WHERE sha256 = ?").run(productParamsSha);
    });
    expect(() => snapshot.recheck!()).toThrow(/immutable retention command prod-keep/);
    expect(snapshot.recheck!()).toBe(false);
    snapshot.close?.();
  });
});
