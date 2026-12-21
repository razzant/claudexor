import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { sqlFixture } from "./test-support/sql-fixture.js";
import { currentGeneration } from "./partitions.js";

it("pages command history even with no threads, admits writes between reads, and covers sparse records", async () => {
  const root = mkdtempSync(join(tmpdir(), "retention-pages-"));
  const sql = await sqlFixture(root);
  try {
    const pid = currentGeneration(sql.store, "global")!.pid;
    const body = Buffer.from("{}");
    const digest = createHash("sha256").update(body).digest("hex");
    sql.store.transaction(() => {
      sql.store
        .prepare("INSERT INTO blob(sha256,size,inline) VALUES(?,?,?)")
        .run(digest, body.length, body);
      const insert = sql.store.prepare(
        "INSERT INTO command(id,pid,operation,state,run_id,created_at,finished_at,summary,params_sha,kind) VALUES(?,?,'run.create','failed',?,'2020','2020',?,?,'product')",
      );
      for (let n = 0; n < 305; n++)
        insert.run(`command-${n}`, pid, n < 100 ? null : `run-${n}`, body, digest);
    });
    const worker = sql.graph.maintenance;
    const step = worker.retentionInventoryStep.bind(worker);
    let inserted = false,
      continued = false;
    const observe = vi
      .spyOn(worker, "retentionInventoryStep")
      .mockImplementation(async (input, signal) => {
        const page = await step(input, signal);
        if (input.cursor.phase === "commands_live_product") {
          if (inserted) continued = true;
          else if (page.nextCursor?.phase === "commands_live_product") {
            sql.graph.threads.createThread({
              title: "Admitted between command pages",
              workspace: "in_place",
            });
            inserted = true;
          }
        }
        return page;
      });
    try {
      const pending = sql.graph.threads.retentionReferences();
      let yielded = false;
      const admission = new Promise<void>((resolve) =>
        setImmediate(() => {
          yielded = true;
          resolve();
        }),
      );
      const snapshot = await pending;
      const admitted = yielded;
      await admission;
      try {
        expect(admitted).toBe(true);
        expect(continued).toBe(true);
        expect(snapshot.isCurrent()).toBe(false);
      } finally {
        snapshot.close!();
      }
    } finally {
      observe.mockRestore();
    }
    const current = await sql.graph.threads.retentionReferences();
    try {
      expect(current.isCurrent()).toBe(true);
      expect(current.records.map((record) => record.runId)).toEqual(
        Array.from({ length: 205 }, (_, n) => `run-${n + 100}`),
      );
    } finally {
      current.close!();
    }
  } finally {
    await sql.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("catches up large reference changes cooperatively, rechecks the last arrival and releases its observer", async () => {
  const root = mkdtempSync(join(tmpdir(), "retention-catchup-"));
  const sql = await sqlFixture(root);
  try {
    const proof = await sql.graph.threads.retentionReferences();
    for (let n = 0; n < 150; n++)
      sql.graph.threads.createThread({ title: `New ${n}`, workspace: "in_place" });
    expect(proof.recheck!()).toBe(false);
    const pending = proof.refresh!();
    let admitted = false;
    const admission = new Promise<void>((resolve) =>
      setImmediate(() => {
        const thread = sql.graph.threads.createThread({
          title: "Late owner",
          workspace: "in_place",
        });
        sql.graph.threads.createTurn(thread.id, "keep it", { parentRunId: "held" });
        admitted = true;
        resolve();
      }),
    );
    await pending;
    const arrivedDuringRefresh = admitted;
    await admission;
    expect(arrivedDuringRefresh).toBe(true);
    expect(proof.referencedRunIds.has("held")).toBe(false);
    expect(proof.recheck!()).toBe(true);
    expect(proof.referencedRunIds.has("held")).toBe(true);
    proof.close!();
    expect(proof.recheck!()).toBe(false);
    const fresh = await sql.graph.threads.retentionReferences();
    expect(fresh.recheck!()).toBe(true);
    fresh.close!();
  } finally {
    await sql.close();
    rmSync(root, { recursive: true, force: true });
  }
});
