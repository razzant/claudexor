import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { sqlFixture } from "./test-support/sql-fixture.js";
import { currentGeneration } from "./partitions.js";
import { diskRetentionReferences } from "../../dist/store/retention-references.js";

it("sends each distinct params digest once from the worker and reuses it on refresh and later passes", async () => {
  const root = mkdtempSync(join(tmpdir(), "retention-params-"));
  const sql = await sqlFixture(root);
  const body = JSON.stringify({ prompt: "Repeated immutable input", continueFrom: "predecessor" });
  const digest = createHash("sha256").update(body).digest("hex");
  let restore = () => {};
  try {
    const pid = currentGeneration(sql.store, "global")!.pid;
    sql.store.transaction(() => {
      sql.store
        .prepare("INSERT INTO blob(sha256,size,inline) VALUES(?,?,?)")
        .run(digest, Buffer.byteLength(body), Buffer.from(body));
      const insert = sql.store.prepare(
        "INSERT INTO command(id,pid,operation,state,created_at,summary,continue_from,params_sha,kind) VALUES(?,?,'run.create','queued','2020',?,'predecessor',?,'product')",
      );
      for (let n = 0; n < 20; n++) insert.run(`job-${n}`, pid, Buffer.from("{}"), digest);
    });
    const maintenance = sql.graph.maintenance;
    const step = maintenance.retentionInventoryStep.bind(maintenance);
    const parsed: string[] = [];
    const worker = vi
      .spyOn(maintenance, "retentionInventoryStep")
      .mockImplementation(async (...args) => {
        const page = await step(...args);
        for (const [sha] of page.parsedParams) parsed.push(sha);
        return page;
      });
    const spy = vi.spyOn(JSON, "parse");
    restore = () => {
      spy.mockRestore();
      worker.mockRestore();
    };
    const count = () => spy.mock.calls.filter(([text]) => text === body).length;

    // 1. Worker-backed inventory parses off the main thread (0 parses on main),
    //    hydrates the main-thread memo, and main-thread refresh reuses it without re-parsing!
    const proof = await sql.graph.threads.retentionReferences();
    expect(parsed).toEqual([digest]);
    expect(count()).toBe(0);
    expect(proof.referencedRunIds.has("predecessor")).toBe(true);
    sql.store.transaction(() =>
      sql.store.prepare("UPDATE command SET state='running' WHERE id='job-1'").run(),
    );
    await proof.refresh!();
    expect(proof.recheck!()).toBe(true);
    expect(proof.referencedRunIds.has("predecessor")).toBe(true);
    expect(count()).toBe(0);
    proof.close!();

    // 2. Direct in-process fallback also reuses the store-scoped memo across passes (0 new parses)!
    const local = await diskRetentionReferences(sql.store);
    expect(local.referencedRunIds.has("predecessor")).toBe(true);
    expect(count()).toBe(0);
    local.close!();

    parsed.length = 0;
    worker.mockClear();
    const repeated = await sql.graph.threads.retentionReferences();
    expect(worker).toHaveBeenCalled();
    expect(repeated.referencedRunIds.has("predecessor")).toBe(true);
    expect(parsed).toEqual([]);
    expect(count()).toBe(0);
    repeated.close!();

    // 3. A brand-new distinct params_sha parses once on first sight and 0 times on the next pass.
    const body2 = JSON.stringify({ prompt: "Second immutable input", continueFrom: "pred-2" });
    const digest2 = createHash("sha256").update(body2).digest("hex");
    const count2 = () => spy.mock.calls.filter(([text]) => text === body2).length;
    sql.store.transaction(() => {
      sql.store
        .prepare("INSERT INTO blob(sha256,size,inline) VALUES(?,?,?)")
        .run(digest2, Buffer.byteLength(body2), Buffer.from(body2));
      for (let n = 0; n < 5; n++) {
        sql.store
          .prepare(
            "INSERT INTO command(id,pid,operation,state,created_at,summary,continue_from,params_sha,kind) VALUES(?,?,'run.create','queued','2021',?,'pred-2',?,'product')",
          )
          .run(`job2-${n}`, pid, Buffer.from("{}"), digest2);
      }
    });
    const local1 = await diskRetentionReferences(sql.store);
    expect(count2()).toBe(1);
    local1.close!();
    const local2 = await diskRetentionReferences(sql.store);
    expect(count2()).toBe(1);
    local2.close!();
  } finally {
    restore();
    await sql.close();
    rmSync(root, { recursive: true, force: true });
  }
});
