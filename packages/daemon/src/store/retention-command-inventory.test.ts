import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { archiveGenerationInTx, setGlobalGenerationInTx } from "./generations.js";
import { MaintenanceController } from "./maintenance.js";
import { createPartition } from "./partitions.js";
import { retentionChanges } from "./retention-changes.js";
import { commandRetentionReferences } from "./retention-command-references.js";
import {
  INVENTORY_LIVE_DELIVERY_SQL,
  INVENTORY_LIVE_PRODUCT_FIRST_SQL,
  INVENTORY_LIVE_PRODUCT_NEXT_SQL,
  INVENTORY_NONLIVE_PARTITION_SQL,
} from "./retention-inventory-slices.js";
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
  for (const controller of controllers.splice(0)) await controller.stop();
  for (const store of stores.splice(0)) await store.close();
  return () => rmSync(root, { recursive: true, force: true });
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

function counting(store: EngineStore) {
  const fetched = { notIndexedRows: 0, indexedRows: 0 };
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
        if (!notIndexed && !indexed) return statement;
        return new Proxy(statement, {
          get(inner, name) {
            const value = Reflect.get(inner, name, inner) as Function;
            if (name !== "all") return typeof value === "function" ? value.bind(inner) : value;
            return (...args: unknown[]) => {
              const rows = value.apply(inner, args) as unknown[];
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
  it("matches the unfiltered page oracle across live/archived generations while touching zero model rows", async () => {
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
      { id: "seed-alias", pid: live, kind: "product", state: "succeeded", runId: "seed-run" },
      ...noise("model-c", live, 400, 1),
    ]);
    const before = counting(store);
    const after = counting(store);
    const expected = await inventory(before.store, live, false);
    const actual = await inventory(after.store, live, true);
    expect(actual).toEqual(expected);
    expect(expected.referencedRunIds).toEqual(
      expect.arrayContaining(["base-run", "retry-run", "plan-run", "seed-run"]),
    );
    expect(expected.records.map((r) => r.runId)).toContain("arch-run");
    expect(expected.nativeReferenceError).toMatch(/lost-owner.*mystery|mystery.*lost-owner/s);
    expect(expected.hasActiveCommands).toBe(true);
    expect(expected.nativeWatchRunDirs).toEqual([dir]);
    // Zero NOT INDEXED scans on command in the indexed path, and none of the 3,900 live model rows read!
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

  it("ignores unsettled delivery.run.message and records unsettled non-message deliveries as holds instead of throwing", async () => {
    const store = await openStore();
    const live = store.transaction(() => {
      const g = createPartition(store, "global");
      setGlobalGenerationInTx(store, g.pid);
      return g.pid;
    });
    seed(store, [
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
    ]);
    for (const indexed of [false, true]) {
      const result = await inventory(store, live, indexed);
      expect(result.unsettledDeliveries).toEqual([
        {
          id: "delivery-apply",
          pid: live,
          operation: "delivery.run.apply",
          scopeRoot: "/repo/apply",
        },
      ]);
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
    expect(
      changes.current(({ table, id }) => {
        readIds.push(`${table}:${id}`);
      }),
    ).toBe(true);
    expect(readIds).toEqual([]);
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
        store.transaction(() => {
          store.prepare("DELETE FROM command WHERE id='r-1499'").run();
        });
        seed(store, [{ id: "reused-f", pid: live, kind: "product", state: "succeeded" }]);
      }
    }
    expect(seen.at(-1)).toBe("reused-f");
    expect(seen).toHaveLength(751);
  });
});
