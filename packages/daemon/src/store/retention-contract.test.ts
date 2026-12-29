import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  WorkspaceManager,
  retainForContinuation,
  retainForInspection,
  releaseRetainedEnvelope,
} from "@claudexor/workspace";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EnvelopeCustody } from "@claudexor/schema";
import { describe, expect, it, vi } from "vitest";
import { processTiming } from "@claudexor/util";
import { BlobFiles } from "./blob-files.js";
import { applyCommandPruneInTx, SqlCommandPruner } from "./command-prune.js";
import { applyCommandInTx, prepareCommandRow } from "./command-rows.js";
import { SqlEventLedger } from "./event-store.js";
import { bindIdempotencyInTx } from "./idempotency.js";
import { SqlInteractionStore } from "./interactions.js";
import { runMutation } from "./mutation.js";
import { createPartition } from "./partitions.js";
import { RetentionReferenceReader } from "./retention-reference-reader.js";
import { diskRetentionReferences } from "./retention-references.js";
import { observeReads } from "./test-support/observed-reads.js";
import {
  commandRetentionCandidates,
  MODEL_RECEIPT_PAGE_SQL,
  MODEL_UPLOAD_PAGE_SQL,
} from "./retention.js";
import { EngineStore } from "./store.js";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";

const OLD = "2026-01-01T00:00:00.000Z",
  NOW = Date.parse("2026-10-10T00:00:00.000Z"),
  MONTH = 30 * 86400000;
const cleanup: Array<() => void | Promise<void>> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) await fn();
  return () => {
    for (const remove of ownedRemovals) remove();
  };
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cx-sql-prune-"));
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  const store = await EngineStore.open({
    daemonDir: join(root, "daemon"),
    workerEntry: resolve(import.meta.dirname, "../../dist/store/flusher-worker.js"),
    flusherHooks: { manualTick: true },
    now: () => new Date(OLD),
  });
  cleanup.push(() => store.close());
  const generations = store.transaction(() => [
    createPartition(store, "global"),
    createPartition(store, "project:p"),
  ]);
  const blobs = new BlobFiles(store),
    pruner = new SqlCommandPruner(store, blobs, { maxCallMs: 10_000 });
  return { root, store, generations, blobs, pruner };
}

describe("SQL command retention contract", () => {
  it("keeps SQL inside pruning and reports the five phases only in the window", async () => {
    const { store, pruner } = await fixture();
    store.exec(`INSERT INTO command(id,pid,operation,state,created_at,finished_at,summary,params_sha,kind,response_state)
      VALUES('p',1,'run.create','succeeded','${OLD}','${OLD}',x'7b7d','sha','product',NULL),
            ('m',1,'model.operation.create','succeeded','${OLD}','${OLD}',x'7b7d','sha','model','absent');
      INSERT INTO event VALUES(1,1,'${OLD}','command.updated',x'7b7d',NULL,'c:gone:u',NULL);
      INSERT INTO upload(id,state,received_bytes,body)
        VALUES('u','published',1,CAST('{"resourceId":"gone","request":{"purpose":"model"}}' AS BLOB));
      INSERT INTO start_claim(id,pid,key_digest,operation,request_digest,state,issued_at,updated_at)
        VALUES('s',1,'key','run.create','digest','open','${OLD}','${OLD}')`);
    let ms = 0;
    store.db.function("charge", (cost) => (ms += Number(cost)));
    for (const [table, cost] of Object.entries({
      command: "CASE OLD.kind WHEN 'model' THEN 3 ELSE 2 END",
      upload: 5,
      event: 7,
      start_claim: 11,
    })) {
      store.exec(
        `CREATE TEMP TRIGGER bill_${table} AFTER DELETE ON ${table} BEGIN SELECT charge(${cost}); END`,
      );
    }
    processTiming.roll(10000, OLD);
    const clock = vi.spyOn(performance, "now").mockImplementation(() => ms);
    try {
      expect(pruner.pruneHistory(0, MONTH, NOW)).toEqual(["p", "m"]);
    } finally {
      clock.mockRestore();
    }
    processTiming.roll(10000, new Date(NOW).toISOString());
    expect(processTiming.windowSections().longest[0]).toMatchObject({
      operation: "prune.terminal",
      durationMs: 28,
      phasesMs: { product: 2, receipts: 3, uploads: 5, events: 7, claims: 11 },
    });
    const { work, ioWork } = processTiming.windowSections();
    expect(work["prune.terminal"]).toEqual({ count: 1, totalMs: 28, maxMs: 28 });
    expect(JSON.stringify(processTiming.facts())).not.toContain("phasesMs");
    expect((ioWork["store.sqlite_read"]?.totalMs ?? 0) + ioWork["store.sqlite_exec"]!.totalMs).toBe(
      28,
    );
  });

  it("decodes NUL-delimited interaction IDs before pruning their event groups and bodies", async () => {
    const f = await fixture(),
      generation = f.generations[0]!,
      events = new SqlEventLedger(f.store, f.blobs, generation),
      interactions = new SqlInteractionStore(f.store, events);
    const victim = "run-π",
      keeper = "run-keeper",
      ids = ["question:first", "question:β"];
    for (const runId of [victim, keeper]) {
      const command = prepareCommandRow(
        { id: runId, runId, state: "succeeded", params: {}, createdAt: OLD, finishedAt: OLD },
        { pid: generation.pid, live: true, operation: "run.create", clientId: "fixture" },
        (bytes) => f.blobs.prepareBody(bytes),
      );
      runMutation(f.store, (tx) => applyCommandInTx(tx, command, "accept"));
      for (const interactionId of runId === victim ? ids : [ids[0]!])
        interactions.request({
          runId,
          taskId: "task",
          attemptId: "a01",
          harnessId: "codex",
          requestedAt: OLD,
          timeoutAt: null,
          request: {
            interaction_id: interactionId,
            source_tool: "AskUserQuestion",
            delivery: "blocking",
            questions: [
              {
                id: "q",
                question: "q".repeat(70_000),
                header: null,
                options: [],
                multi_select: false,
              },
            ],
          },
        });
    }
    const before = f.store
      .prepare("SELECT group_key,payload_sha FROM event ORDER BY group_key")
      .all() as Array<{ group_key: string; payload_sha: string }>;
    const victimKeys = ids.map((id) => `i:${victim}:${id}`);
    const keeperKey = `i:${keeper}:${ids[0]}`;
    expect(before.map((row) => row.group_key).sort()).toEqual([...victimKeys, keeperKey].sort());
    for (const row of before) expect(existsSync(f.blobs.filePath(row.payload_sha))).toBe(true);
    const kept = before.find((row) => row.group_key === keeperKey)!;
    const keptBytes = f.blobs.read(kept.payload_sha);

    const returnedIds: unknown[] = [];
    const prepare = f.store.prepare.bind(f.store);
    vi.spyOn(f.store, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql.startsWith("DELETE FROM interaction ")) {
        const all = statement.all.bind(statement);
        vi.spyOn(statement, "all").mockImplementation((...args: unknown[]) => {
          const rows = Reflect.apply(all, statement, args) as ReturnType<typeof statement.all>;
          // Emulate Node 24.15's TEXT truncation on newer Node too; BLOBs stay intact.
          for (const row of rows) {
            if (typeof row.id === "string") row.id = row.id.split("\0")[0]!;
            returnedIds.push(row.id);
          }
          return rows;
        });
      }
      return statement;
    });
    const gc = vi.spyOn(f.blobs, "gc");
    f.pruner.prune([victim]);
    expect(f.store.prepare("SELECT group_key FROM event").all()).toEqual([
      { group_key: keeperKey },
    ]);
    expect(f.store.prepare("SELECT run_id FROM interaction").all()).toEqual([{ run_id: keeper }]);
    expect(f.store.prepare("SELECT id FROM command").all()).toEqual([{ id: keeper }]);
    for (const id of returnedIds) expect(id).toBeInstanceOf(Uint8Array);
    expect(
      new Set(returnedIds.map((id) => Buffer.from(id as Uint8Array).toString("utf8"))),
    ).toEqual(new Set(ids.map((id) => `${victim}\0${id}`)));
    const retired = before.filter((row) => victimKeys.includes(row.group_key));
    expect(gc.mock.calls.map(([sha]) => sha).sort()).toEqual(
      retired.map((row) => row.payload_sha).sort(),
    );
    f.store.flusherControl.tick();
    await Promise.all(gc.mock.results.map((result) => result.value));
    for (const row of retired) {
      expect(
        f.store.prepare("SELECT 1 FROM blob WHERE sha256=?").get(row.payload_sha),
      ).toBeUndefined();
      expect(existsSync(f.blobs.filePath(row.payload_sha))).toBe(false);
    }
    expect(f.blobs.read(kept.payload_sha)).toEqual(keptBytes);
    expect(existsSync(f.blobs.filePath(kept.payload_sha))).toBe(true);
  });

  it("refreshes full NUL-delimited interaction IDs published during a retention pass", async () => {
    const f = await fixture(),
      events = new SqlEventLedger(f.store, f.blobs, f.generations[0]!),
      interactions = new SqlInteractionStore(f.store, events);
    const runId = "run-π",
      interactionId = "question:β",
      fullId = `${runId}\0${interactionId}`;
    const changes: Array<{ table: unknown; id: unknown }> = [];
    const register = f.store.db.function.bind(f.store.db);
    vi.spyOn(f.store.db, "function").mockImplementation((name, callback) => {
      if (name !== "disk_retention_changed") return register(name, callback);
      register(name, (table, id, root) => {
        changes.push({ table, id });
        // Emulate Node 24.15's TEXT truncation on newer Node too; BLOBs stay intact.
        return callback(table, typeof id === "string" ? id.split("\0")[0]! : id, root);
      });
    });
    const refresh = vi.spyOn(RetentionReferenceReader.prototype, "refresh");
    const proof = await diskRetentionReferences(f.store);
    cleanup.push(() => proof.close?.());
    expect(proof.referencedRunIds.size).toBe(0);
    interactions.request({
      runId,
      taskId: "task",
      attemptId: "a01",
      harnessId: "codex",
      requestedAt: OLD,
      timeoutAt: null,
      request: {
        interaction_id: interactionId,
        source_tool: "AskUserQuestion",
        delivery: "blocking",
        questions: [
          { id: "q", question: "Continue?", header: null, options: [], multi_select: false },
        ],
      },
    });
    expect(proof.referencedRunIds.has(runId)).toBe(false);
    await proof.refresh!();
    expect(proof.referencedRunIds).toEqual(new Set([runId]));
    expect(refresh).toHaveBeenCalledExactlyOnceWith("interaction", fullId);
    expect(changes).toEqual([{ table: "interaction", id: expect.any(Uint8Array) }]);
    expect(Buffer.from(changes[0]!.id as Uint8Array).toString("utf8")).toBe(fullId);
  });

  it("last-owner inline cleanup waits for every writer in the composed transaction", async () => {
    const f = await fixture(),
      pid = f.generations[0]!.pid;
    const row = prepareCommandRow(
      {
        id: "victim",
        params: { prompt: "keep exact bytes" },
        state: "succeeded",
        createdAt: OLD,
        finishedAt: OLD,
      },
      { pid, live: true, operation: "legacy", clientId: null },
      (bytes) => f.blobs.prepareBody(bytes),
    );
    runMutation(f.store, (tx) => {
      applyCommandInTx(tx, row, "accept");
      tx.changes.blobChanged(row.row.params_sha);
    });
    const before = f.blobs.read(row.row.params_sha);
    runMutation(f.store, (tx) => {
      tx.changes.blobChanged(...applyCommandPruneInTx(tx, [row.row]));
      tx.prepare(
        "INSERT INTO turn(id,pid,thread_id,ordinal,created_at,prompt_sha,body) VALUES('turn',?,'thread',1,?,?,x'7b7d')",
      ).run(pid, OLD, row.row.params_sha);
    });
    expect(f.blobs.read(row.row.params_sha)).toEqual(before);
    expect(f.store.prepare("SELECT count(*) AS n FROM command").get()).toEqual({ n: 0 });
    runMutation(f.store, (tx) => {
      tx.prepare("DELETE FROM turn WHERE id='turn'").run();
      tx.changes.blobChanged(row.row.params_sha);
    });
    expect(f.store.prepare("SELECT count(*) AS n FROM blob").get()).toEqual({ n: 0 });
  });
  it("T-RET-1: one global cap, at most 100 per pass, without params/result hydration", async () => {
    const f = await fixture();
    const prepared = Array.from({ length: 800 }, (_, i) =>
      prepareCommandRow(
        {
          id: `c${String(i).padStart(4, "0")}`,
          state: "succeeded",
          params: {
            mode: "ask",
            prompt: "retained",
            scope: { kind: "project", root: `/fixture/p${i % 2}` },
          },
          createdAt: new Date(Date.parse(OLD) + i).toISOString(),
          finishedAt: OLD,
          result: { summary: `result-${i}` },
        },
        {
          pid: f.generations[i % 2]!.pid,
          live: true,
          operation: "run.create",
          clientId: "fixture",
        },
        (bytes) => f.blobs.prepareBody(bytes),
      ),
    );
    runMutation(f.store, (tx) => {
      for (const row of prepared) {
        applyCommandInTx(tx, row, "accept");
        bindIdempotencyInTx(tx, {
          owner: "command",
          pid: row.row.pid,
          keyDigest: row.row.id,
          requestDigest: "request",
          operation: "run.create",
          targetId: row.row.id,
          createdAt: OLD,
        });
      }
    });
    const reads = vi.spyOn(f.blobs, "read");
    const counts: number[] = [];
    for (let i = 0; i < 3; i++) {
      const removed = f.pruner.pruneHistory(500, MONTH, NOW);
      expect(removed).toHaveLength(100);
      counts.push(
        Number((f.store.prepare("SELECT count(*) AS n FROM command").get() as { n: number }).n),
      );
    }
    expect(counts).toEqual([700, 600, 500]);
    expect(reads).not.toHaveBeenCalled();
    expect(f.store.prepare("SELECT count(*) AS n FROM idempotency").get()).toEqual({ n: 500 });
    expect(f.store.prepare("SELECT root FROM pruned_root ORDER BY root").all()).toEqual([
      { root: "/fixture/p0" },
      { root: "/fixture/p1" },
    ]);
    // Unique inline results disappear with their last owner, while shared params remain.
    expect(f.store.prepare("SELECT count(*) AS n FROM blob").get()).toEqual({ n: 502 });
  });

  /** The oldest of 501 expired commands belongs to a run that still holds its working copy. */
  async function holdingRun(
    runId: string,
    retain: (...args: Parameters<typeof retainForInspection>) => EnvelopeCustody,
  ) {
    const f = await fixture();
    const repo = join(f.root, "project");
    const runDir = join(f.root, runId);
    mkdirSync(repo);
    mkdirSync(runDir);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
    git("init", "-q");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    );
    const manager = new WorkspaceManager(repo);
    const envelope = await manager.create({ taskId: "task", attemptId: "a01", baseRef: "HEAD" });
    writeFileSync(join(envelope.worktree_path, "kept.txt"), "unique source");
    const custody = retain(envelope, { runId, runDir });
    cleanup.push(() => releaseRetainedEnvelope(custody));
    const rows = Array.from({ length: 501 }, (_, i) =>
      prepareCommandRow(
        {
          id: `old-${String(i).padStart(4, "0")}`,
          state: "succeeded",
          params: {},
          createdAt: new Date(Date.parse(OLD) + i).toISOString(),
          finishedAt: OLD,
          ...(i === 0 ? { runId, runDir } : {}),
        },
        { pid: f.generations[0]!.pid, live: true, operation: "run.create", clientId: null },
        (bytes) => f.blobs.prepareBody(bytes),
      ),
    );
    runMutation(f.store, (tx) => {
      for (const row of rows) applyCommandInTx(tx, row, "accept");
    });
    return { f, runDir, envelope, custody };
  }

  it("keeps an expired inspection holder addressable until explicit source release", async () => {
    const { f, envelope, custody } = await holdingRun("run-inspection", retainForInspection);
    expect(f.pruner.pruneHistory(500, MONTH, NOW)).toEqual(["old-0001"]);
    expect(f.store.prepare("SELECT id FROM command WHERE run_id=?").get("run-inspection")).toEqual({
      id: "old-0000",
    });
    expect(readFileSync(join(envelope.worktree_path, "kept.txt"), "utf8")).toBe("unique source");
    await releaseRetainedEnvelope(custody);
    expect(f.pruner.pruneHistory(499, MONTH, NOW)).toEqual(["old-0000"]);
  });

  it("keeps the command of a run whose copy went by age for as long as the run is there", async () => {
    const { f, runDir, envelope, custody } = await holdingRun("run-aged", (env, holder) =>
      retainForContinuation(env, holder, "cancelled"),
    );
    expect(f.pruner.pruneHistory(500, MONTH, NOW)).toEqual(["old-0001"]);
    await releaseRetainedEnvelope(custody, { byAge: true });
    expect(existsSync(envelope.worktree_path)).toBe(false);
    expect(f.pruner.pruneHistory(499, MONTH, NOW)).toEqual(["old-0002"]);
    rmSync(runDir, { recursive: true });
    expect(f.pruner.pruneHistory(498, MONTH, NOW)).toEqual(["old-0000"]);
  });

  it("lets the command of a discarded copy go like any other", async () => {
    const { f, custody } = await holdingRun("run-discarded", (env, holder) =>
      retainForContinuation(env, holder, "cancelled"),
    );
    await releaseRetainedEnvelope(custody);
    expect(f.pruner.pruneHistory(500, MONTH, NOW)).toEqual(["old-0000"]);
  });

  it.each(["run-unreadable", "run-invalid-pointer"])(
    "keeps %s while pruning its neighbors",
    async (runId) => {
      const f = await fixture();
      const lines: string[] = [];
      const pruner = new SqlCommandPruner(f.store, f.blobs, { log: (line) => lines.push(line) });
      const runDir = join(f.root, runId);
      const attempts = join(runDir, "attempts");
      const pointer = join(attempts, "a01", "retained-envelope.json");
      mkdirSync(runDir);
      if (runId === "run-unreadable") writeFileSync(attempts, "not a directory");
      else {
        mkdirSync(join(attempts, "a01"), { recursive: true });
        writeFileSync(pointer, "{");
      }
      const rows = Array.from({ length: 502 }, (_, i) =>
        prepareCommandRow(
          {
            id: `old-${String(i).padStart(4, "0")}`,
            state: "succeeded",
            params: {},
            createdAt: new Date(Date.parse(OLD) + i).toISOString(),
            finishedAt: OLD,
            ...(i === 0 ? { runId, runDir } : {}),
          },
          { pid: f.generations[0]!.pid, live: true, operation: "run.create", clientId: null },
          (bytes) => f.blobs.prepareBody(bytes),
        ),
      );
      runMutation(f.store, (tx) => {
        for (const row of rows) applyCommandInTx(tx, row, "accept");
      });
      expect(pruner.pruneHistory(500, MONTH, NOW)).toEqual(["old-0001", "old-0002"]);
      expect(f.store.prepare("SELECT id FROM command WHERE run_id=?").get(runId)).toEqual({
        id: "old-0000",
      });
      if (runId === "run-unreadable") {
        expect(lines).toEqual([expect.stringMatching(/old-0000\b.*run-unreadable.*ENOTDIR/)]);
      } else {
        expect(lines).toEqual([
          expect.stringMatching(
            /old-0000\b.*run-invalid-pointer.*invalid retained-envelope pointer at .*a01[\\/]retained-envelope\.json/,
          ),
        ]);
        // A readable, released address is legitimately nothing held: the row prunes.
        rmSync(pointer);
        expect(pruner.pruneHistory(499, MONTH, NOW)).toEqual(["old-0000"]);
      }
    },
  );

  it("keeps needs-decision, retained custody, continuation and recent rows; hides old generations", async () => {
    const f = await fixture(),
      pid = f.generations[0]!.pid;
    const specs = [
      { id: "blocked", params: {}, result: { facts: { review: "blocked" } } },
      { id: "checks", params: {}, result: { facts: { checks: "failed" } } },
      { id: "holder", params: {}, runId: "run-holder", runDir: join(f.root, "retained") },
      { id: "successor", params: { continueFrom: "run-holder" } },
      { id: "victim", params: {} },
      { id: "recent", params: {}, finishedAt: new Date(NOW).toISOString() },
      { id: "old-generation", params: {}, live: false },
    ];
    const rows = specs.map((spec) =>
      prepareCommandRow(
        { state: "succeeded", createdAt: OLD, finishedAt: OLD, ...spec },
        { pid, live: spec.live !== false, operation: "legacy", clientId: null },
        (bytes) => f.blobs.prepareBody(bytes),
      ),
    );
    runMutation(f.store, (tx) => {
      for (const row of rows) applyCommandInTx(tx, row, "accept");
    });
    const probes: string[] = [];
    const select = commandRetentionCandidates(f.store, {
      now: new Date(NOW),
      retentionMs: MONTH,
      cap: 0,
      exempt: (row) => {
        probes.push(row.id);
        return row.id === "holder";
      },
    });
    expect(select.victims.map((row) => row.id)).toEqual(["victim"]);
    expect(new Set(probes).size).toBe(probes.length);
    expect(probes).not.toContain("blocked");
    expect(probes).not.toContain("checks");
    expect(probes).not.toContain("old-generation");
    expect(
      f.store
        .prepare(
          "SELECT id,needs_decision FROM command WHERE id IN ('blocked','checks') ORDER BY id",
        )
        .all(),
    ).toEqual([
      { id: "blocked", needs_decision: 1 },
      { id: "checks", needs_decision: 1 },
    ]);
  });

  it("a mid-prune fault rolls every row/binding/event/root back and retained turns keep their keys", async () => {
    const f = await fixture(),
      pid = f.generations[0]!.pid,
      events = new SqlEventLedger(f.store, f.blobs, f.generations[0]!);
    const row = prepareCommandRow(
      {
        id: "victim",
        state: "succeeded",
        params: { scope: { kind: "project", root: "/fixture" } },
        runId: "run-victim",
        createdAt: OLD,
        finishedAt: OLD,
      },
      { pid, live: true, operation: "run.create", clientId: "fixture" },
      (bytes) => f.blobs.prepareBody(bytes),
    );
    const event = events.prepare("command.accepted", { record: { id: "victim" } });
    runMutation(f.store, (tx) => {
      applyCommandInTx(tx, row, "accept");
      events.appendInTx(tx, event);
      bindIdempotencyInTx(tx, {
        owner: "command",
        pid,
        keyDigest: "command",
        requestDigest: "request",
        operation: "run.create",
        targetId: "victim",
        createdAt: OLD,
      });
      bindIdempotencyInTx(tx, {
        owner: "turn",
        pid,
        keyDigest: "turn",
        requestDigest: "request",
        operation: "turn.create",
        targetId: "victim",
        createdAt: OLD,
      });
      bindIdempotencyInTx(tx, {
        owner: "decision",
        pid,
        keyDigest: "decision",
        requestDigest: "request",
        operation: "run.decision",
        targetId: "run-victim",
        createdAt: OLD,
      });
      tx.prepare(
        "INSERT INTO turn(id,pid,thread_id,ordinal,created_at,prompt_sha,body) VALUES('victim',?,'thread',1,?,?,x'7b7d')",
      ).run(pid, OLD, row.row.params_sha);
      tx.prepare(
        "INSERT INTO interaction(id,pid,run_id,state,request) VALUES(?,?,'run-victim','resolved',x'7b7d')",
      ).run("run-victim\0q", pid);
      tx.prepare(
        "INSERT INTO operator_decision(run_id,pid,body) VALUES('run-victim',?,x'7b7d')",
      ).run(pid);
      tx.prepare("INSERT INTO run_terminal(run_id,pid,event) VALUES('run-victim',?,x'7b7d')").run(
        pid,
      );
    });
    for (const point of ["BEFORE DELETE ON command", "AFTER INSERT ON pruned_root"]) {
      f.store.exec(
        `CREATE TRIGGER fail_prune ${point} BEGIN SELECT RAISE(ABORT,'prune failure'); END`,
      );
      expect(() => f.pruner.prune(["victim"])).toThrow(/prune failure/);
      for (const table of [
        "command",
        "turn",
        "interaction",
        "operator_decision",
        "run_terminal",
        "event",
      ])
        expect(f.store.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 1 });
      expect(f.store.prepare("SELECT count(*) AS n FROM idempotency").get()).toEqual({ n: 3 });
      expect(f.store.prepare("SELECT count(*) AS n FROM pruned_root").get()).toEqual({ n: 0 });
      f.store.transaction(() => f.store.exec("DROP TRIGGER fail_prune"));
    }
    f.pruner.prune(["victim"]);
    expect(f.store.prepare("SELECT root FROM pruned_root").all()).toEqual([{ root: "/fixture" }]);
    for (const table of ["command", "interaction", "operator_decision", "run_terminal", "event"])
      expect(f.store.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    expect(f.store.prepare("SELECT owner FROM idempotency").all()).toEqual([{ owner: "turn" }]);
    expect(f.store.prepare("SELECT id FROM turn").all()).toEqual([{ id: "victim" }]);
    expect(f.store.prepare("SELECT sha256 FROM blob").all()).toEqual([
      { sha256: row.row.params_sha },
    ]);
  });

  it("retires settled model receipts at 24 hours and only account-reset event copies at 30 days", async () => {
    const f = await fixture(),
      pid = f.generations[0]!.pid,
      events = new SqlEventLedger(f.store, f.blobs, f.generations[0]!);
    const rows = Array.from({ length: 120 }, (_, i) => {
      const id = i % 2 ? `account-reset-${i}` : `model-${i}`;
      const record = {
        id,
        state: "succeeded" as const,
        params:
          i % 2
            ? { kind: "account_reset" }
            : { kind: "model", request: { resourceId: `request-${i}` } },
        createdAt: OLD,
        finishedAt: OLD,
      };
      return {
        prepared: prepareCommandRow(
          record,
          { pid, live: true, operation: "legacy", clientId: null },
          (bytes) => f.blobs.prepareBody(bytes),
        ),
        event: events.prepare("command.accepted", { record }),
      };
    });
    runMutation(f.store, (tx) => {
      for (const { prepared, event } of rows) {
        applyCommandInTx(tx, prepared, "accept");
        events.appendInTx(tx, event);
        bindIdempotencyInTx(tx, {
          owner: "command",
          pid,
          keyDigest: prepared.row.id,
          requestDigest: "request",
          operation: "legacy",
          targetId: prepared.row.id,
          createdAt: OLD,
        });
      }
    });
    const models = rows.filter((_, i) => i % 2 === 0).map(({ prepared }) => prepared.row.id);
    // Product cap/age are 0 here: settled model receipts follow only their own 24h rule (1A).
    const day = 24 * 60 * 60 * 1000;
    const pruneAt = (age: number) => f.pruner.pruneHistory(0, 0, Date.parse(OLD) + age);
    expect(pruneAt(day - 1)).toEqual([]);
    expect(f.store.prepare("SELECT count(*) AS n FROM command").get()).toEqual({ n: 120 });
    expect(pruneAt(day)).toEqual(models);
    const eventCount = () => f.store.prepare("SELECT count(*) AS n FROM event").get();
    expect(eventCount()).toEqual({ n: 60 });
    expect(pruneAt(MONTH - 1)).toEqual([]);
    expect(eventCount()).toEqual({ n: 60 });
    expect(pruneAt(MONTH)).toEqual([]);
    expect(eventCount()).toEqual({ n: 0 });
    expect(f.pruner.pruneHistory(0, 0, NOW)).toEqual([]);
    expect(eventCount()).toEqual({ n: 0 });
    expect(f.store.prepare("SELECT DISTINCT kind FROM command").all()).toEqual([
      { kind: "account_reset" },
    ]);
    expect(f.store.prepare("SELECT count(*) AS n FROM command").get()).toEqual({ n: 60 });
    expect(f.store.prepare("SELECT count(*) AS n FROM idempotency").get()).toEqual({ n: 60 });
    expect(
      f.store.prepare("SELECT count(*) AS n FROM idempotency WHERE target_id LIKE 'model-%'").get(),
    ).toEqual({ n: 0 });
  });

  it("parks productCursor across an all-exempt aged prefix and revisits hourly", async () => {
    const f = await fixture();
    const pid = f.generations[0]!.pid;
    let envelopeProbes = 0;
    const pruner = new SqlCommandPruner(f.store, f.blobs, {
      retainedEnvelope: () => {
        envelopeProbes += 1;
        return {} as never;
      },
    });
    const rows = [
      ...Array.from({ length: 15 }, (_, i) =>
        prepareCommandRow(
          {
            id: `exempt-${String(i).padStart(3, "0")}`,
            state: "succeeded",
            params: {},
            runId: `run-exempt-${i}`,
            runDir: join(f.root, `run-${i}`),
            createdAt: new Date(Date.parse(OLD) + i).toISOString(),
            finishedAt: OLD,
          },
          { pid, live: true, operation: "run.create", clientId: null },
          (bytes) => f.blobs.prepareBody(bytes),
        ),
      ),
      ...Array.from({ length: 500 }, (_, i) =>
        prepareCommandRow(
          {
            id: `young-${String(i).padStart(3, "0")}`,
            state: "succeeded",
            params: {},
            createdAt: new Date(NOW - 1_000 + i).toISOString(),
            finishedAt: new Date(NOW - 1_000 + i).toISOString(),
          },
          { pid, live: true, operation: "run.create", clientId: null },
          (bytes) => f.blobs.prepareBody(bytes),
        ),
      ),
    ];
    runMutation(f.store, (tx) => {
      for (const row of rows) applyCommandInTx(tx, row, "accept");
    });

    expect(pruner.pruneHistory(500, MONTH, NOW)).toEqual([]);
    expect(envelopeProbes).toBe(15);

    // Subsequent calls inside the hour skip the 15 exempt rows completely!
    envelopeProbes = 0;
    expect(pruner.pruneHistory(500, MONTH, NOW + 5_000)).toEqual([]);
    expect(envelopeProbes).toBe(0);

    const hour = 60 * 60 * 1000;
    expect(pruner.pruneHistory(500, MONTH, NOW + hour - 1)).toEqual([]);
    expect(envelopeProbes).toBe(0);
    expect(pruner.pruneHistory(500, MONTH, NOW + hour)).toEqual([]);
    expect(envelopeProbes).toBe(15);
  });

  it("bounds examined product rows to <= 100 per call across a 251-exempt prefix + 3 victims without re-reading the prefix (Astra M2)", async () => {
    const f = await fixture();
    const pid = f.generations[0]!.pid;
    const probedIds: string[] = [];
    const pruner = new SqlCommandPruner(f.store, f.blobs, {
      retainedEnvelope: (_runDir, runId) => {
        probedIds.push(runId);
        return (runId.startsWith("run-exempt-") ? {} : null) as never;
      },
    });
    const makeYoung = (i: number) =>
      prepareCommandRow(
        {
          id: `young-${String(i).padStart(4, "0")}`,
          state: "succeeded",
          params: {},
          createdAt: new Date(NOW - 1_000 + i).toISOString(),
          finishedAt: new Date(NOW - 1_000 + i).toISOString(),
        },
        { pid, live: true, operation: "run.create", clientId: null },
        (bytes) => f.blobs.prepareBody(bytes),
      );
    const rows = [
      ...Array.from({ length: 251 }, (_, i) =>
        prepareCommandRow(
          {
            id: `exempt-${String(i).padStart(3, "0")}`,
            state: "succeeded",
            params: {},
            runId: `run-exempt-${i}`,
            runDir: join(f.root, `run-exempt-${i}`),
            createdAt: new Date(Date.parse(OLD) + i).toISOString(),
            finishedAt: OLD,
          },
          { pid, live: true, operation: "run.create", clientId: null },
          (bytes) => f.blobs.prepareBody(bytes),
        ),
      ),
      ...Array.from({ length: 3 }, (_, i) =>
        prepareCommandRow(
          {
            id: `victim-${i}`,
            state: "succeeded",
            params: {},
            runId: `run-victim-${i}`,
            runDir: join(f.root, `run-victim-${i}`),
            createdAt: new Date(Date.parse(OLD) + 1_000 + i).toISOString(),
            finishedAt: OLD,
          },
          { pid, live: true, operation: "run.create", clientId: null },
          (bytes) => f.blobs.prepareBody(bytes),
        ),
      ),
      // 247 young rows -> total = 501, so cap = 500 yields excess = 1 (Astra's 1-victim budget!).
      ...Array.from({ length: 247 }, (_, i) => makeYoung(i)),
    ];
    runMutation(f.store, (tx) => {
      for (const row of rows) applyCommandInTx(tx, row, "accept");
    });

    // Slice 1: examines 100 exempt rows (0..99), advances productCursor, flags moreBacklogPending!
    expect(pruner.pruneHistory(500, MONTH, NOW)).toEqual([]);
    expect(probedIds).toHaveLength(100);
    expect(pruner.moreBacklogPending).toBe(true);

    // Slice 2: examines 100 exempt rows (100..199), zero re-reads of 0..99!
    probedIds.length = 0;
    expect(pruner.pruneHistory(500, MONTH + 0, NOW + 2_000)).toEqual([]);
    expect(probedIds).toHaveLength(100);
    expect(probedIds[0]).toBe("run-exempt-100");
    expect(pruner.moreBacklogPending).toBe(true);

    // Slice 3: examines 51 exempt rows (200..250) + victim-0 (52 <= 100!), removes victim-0!
    probedIds.length = 0;
    expect(pruner.pruneHistory(500, MONTH, NOW + 4_000)).toEqual(["victim-0"]);
    expect(probedIds).toHaveLength(52);
    expect(probedIds[0]).toBe("run-exempt-200");
    expect(probedIds[51]).toBe("run-victim-0");

    // Admit 1 new young completion -> excess = 1 again: next call starts right at exempt-250 and visits ONLY victim-1 (1 probe, 0 exempt re-reads)!
    runMutation(f.store, (tx) => applyCommandInTx(tx, makeYoung(300), "accept"));
    probedIds.length = 0;
    expect(pruner.pruneHistory(500, MONTH, NOW + 6_000)).toEqual(["victim-1"]);
    expect(probedIds).toEqual(["run-victim-1"]);

    // Admit 1 more young completion -> visits ONLY victim-2 (1 probe, 0 exempt re-reads)!
    runMutation(f.store, (tx) => applyCommandInTx(tx, makeYoung(301), "accept"));
    probedIds.length = 0;
    expect(pruner.pruneHistory(500, MONTH, NOW + 8_000)).toEqual(["victim-2"]);
    expect(probedIds).toEqual(["run-victim-2"]);

    // Admit 1 more young completion -> all aged victims gone, 0 probes until hourly revisit!
    runMutation(f.store, (tx) => applyCommandInTx(tx, makeYoung(302), "accept"));
    probedIds.length = 0;
    expect(pruner.pruneHistory(500, MONTH, NOW + 10_000)).toEqual([]);
    expect(probedIds).toEqual([]);
    expect(pruner.moreBacklogPending).toBe(false);
  });

  it("time-bounds pruneHistory slices to ~25ms and sets moreBacklogPending until model receipts and uploads wrap (Opus M-2)", async () => {
    const f = await fixture();
    const pid = f.generations[0]!.pid;
    let fakePerfMs = 0;
    const pruner = new SqlCommandPruner(f.store, f.blobs, {
      maxCallMs: 25,
      nowPerf: () => {
        const current = fakePerfMs;
        fakePerfMs += 15; // Each budget check advances 15ms -> stops after 2 sub-steps (>= 25ms)!
        return current;
      },
    });

    f.store.transaction(() => {
      const insBlob = f.store.prepare(
        "INSERT OR IGNORE INTO blob(sha256,size,inline) VALUES(?,2,x'7b7d')",
      );
      const insCmd = f.store.prepare(
        `INSERT INTO command(id,pid,operation,state,created_at,finished_at,summary,params_sha,kind,live,
           response_state,request_resource_id,response_resource_id)
         VALUES(?,?,'model.operation.create','succeeded',?,?,x'7b7d',?,'model',1,'acknowledged',?,?)`,
      );
      const insRes = f.store.prepare(
        `INSERT INTO resource(id,purpose,kind,sha256,size_bytes,state,created_at,released_at,body)
         VALUES(?,'model','file',?,2,'released',?,?,x'7b7d')`,
      );
      const insUpl = f.store.prepare(
        "INSERT INTO upload(id,state,received_bytes,expected_bytes,finalize_sha,body) VALUES(?,'published',2,2,NULL,?)",
      );
      for (let i = 0; i < 160; i++) {
        const reqRes = `req-res-${i}`;
        const respRes = `resp-res-${i}`;
        const pSha = `${String(i).padStart(8, "0")}${"1".repeat(56)}`;
        const rqSha = `${String(i).padStart(8, "0")}${"2".repeat(56)}`;
        const rsSha = `${String(i).padStart(8, "0")}${"3".repeat(56)}`;
        insBlob.run(pSha);
        insBlob.run(rqSha);
        insBlob.run(rsSha);
        insRes.run(reqRes, rqSha, OLD, OLD);
        insRes.run(respRes, rsSha, OLD, OLD);
        insUpl.run(
          `upl-rq-${i}`,
          Buffer.from(
            JSON.stringify({
              sql: true,
              resourceId: reqRes,
              finalization: {},
              request: {
                purpose: "model",
                kind: "file",
                mime: "text/plain",
                name: "a",
                sizeBytes: 2,
              },
              status: {
                uploadId: `upl-rq-${i}`,
                state: "uploaded",
                receivedBytes: 2,
                expectedBytes: 2,
              },
            }),
          ),
        );
        insUpl.run(
          `upl-rs-${i}`,
          Buffer.from(
            JSON.stringify({
              sql: true,
              resourceId: respRes,
              finalization: {},
              request: {
                purpose: "model",
                kind: "file",
                mime: "text/plain",
                name: "b",
                sizeBytes: 2,
              },
              status: {
                uploadId: `upl-rs-${i}`,
                state: "uploaded",
                receivedBytes: 2,
                expectedBytes: 2,
              },
            }),
          ),
        );
        insCmd.run(`m-${i}`, pid, OLD, OLD, pSha, reqRes, respRes);
      }
    });

    const firstBatch = pruner.pruneHistory(500, MONTH, NOW);
    // Stopped at the 25ms budget after 1 receipt slice (25 receipts < 100)!
    expect(firstBatch.length).toBe(25);
    expect(pruner.moreBacklogPending).toBe(true);

    const allRemoved = [...firstBatch];
    let guard = 0;
    while (pruner.moreBacklogPending && guard < 30) {
      guard += 1;
      allRemoved.push(...pruner.pruneHistory(500, MONTH, NOW));
    }
    expect(pruner.moreBacklogPending).toBe(false);
    expect(allRemoved).toHaveLength(160);
    expect(f.store.prepare("SELECT count(*) AS n FROM command").get()).toEqual({ n: 0 });
    expect(f.store.prepare("SELECT count(*) AS n FROM upload").get()).toEqual({ n: 0 });
    expect(f.store.prepare("SELECT count(*) AS n FROM resource").get()).toEqual({ n: 0 });
  });

  it("completes each retention phase once while a longer phase drains", async () => {
    const f = await fixture();
    const pid = f.generations[0]!.pid;
    const young = new Date(NOW - 60_000).toISOString();

    // Part 1: 401 young failed model receipts (5 calls) + 1,201 cancelled uploads (7 calls)
    // The event scan also has three pages, with an unowned event on its last page.
    f.store.transaction(() => {
      const sha = "d".repeat(64);
      f.store
        .prepare("INSERT OR IGNORE INTO blob(sha256,size,inline) VALUES(?,2,x'7b7d')")
        .run(sha);
      const insCmd = f.store.prepare(
        `INSERT INTO command(id,pid,operation,state,created_at,finished_at,summary,params_sha,kind,live,response_state)
         VALUES(?,?,'model.operation.create','failed',?,?,x'7b7d',?,'model',1,'absent')`,
      );
      for (let i = 0; i < 401; i++) {
        insCmd.run(`young-m-${i}`, pid, young, young, sha);
      }
      const insUpl = f.store.prepare(
        "INSERT INTO upload(id,state,received_bytes,expected_bytes,finalize_sha,body) VALUES(?,'discarded',0,0,NULL,?)",
      );
      const uplBody = Buffer.from(JSON.stringify({ sql: true, request: { purpose: "model" } }));
      for (let i = 0; i < 1_201; i++) {
        insUpl.run(`canc-u-${i}`, uplBody);
      }
      const insProd = f.store.prepare(
        `INSERT INTO command(id,pid,operation,state,created_at,finished_at,summary,params_sha,kind,live)
         VALUES(?,?,'run.start','succeeded',?,?,x'7b7d',?,'product',1)`,
      );
      const insEv = f.store.prepare(
        `INSERT INTO event(pid,seq,type,time,slot_key,payload_sha,payload)
         VALUES(?,?,'command.accepted',?,?,?,x'7b7d')`,
      );
      for (let i = 0; i < 201; i++) {
        insProd.run(`kept-p-${i}`, pid, OLD, OLD, sha);
        insEv.run(pid, 10_000 + i, OLD, `c:kept-p-${i}:a`, sha);
      }
      insEv.run(pid, 10_201, OLD, "c:gone:a", sha);
    });

    const pruner = new SqlCommandPruner(f.store, f.blobs, { maxCallMs: 10_000 });
    const counts = { receipts: 0, uploads: 0, events: 0 };
    const eventRead = (sql: string) => /^\s*SELECT\b[^;]*\bFROM\s+event\b/i.test(sql);
    let calls = 0;
    do {
      calls++;
      const { result, reads } = observeReads(f.store, () => pruner.pruneHistory(500, MONTH, NOW));
      expect(result).toEqual([]);
      for (const { sql, rows } of reads) {
        if (sql === MODEL_RECEIPT_PAGE_SQL) counts.receipts += rows;
        if (sql === MODEL_UPLOAD_PAGE_SQL) counts.uploads += rows;
        if (eventRead(sql)) counts.events += rows;
      }
    } while (pruner.moreBacklogPending && calls < 20);
    expect(pruner.moreBacklogPending).toBe(false);
    expect(calls).toBe(7);
    expect(counts).toEqual({ receipts: 401, uploads: 1201, events: 202 });
    expect(f.store.prepare("SELECT count(*) AS n,max(seq) AS last FROM event").get()).toEqual({
      n: 201,
      last: 10200,
    });
    // Part 2: Controlled slow-upload clock (31ms per upload read > 25ms budget) must NOT loop
    // indefinitely on deferred pendingEventsCheck: settles idle in 2 calls!
    const f2 = await fixture();
    f2.store.transaction(() => {
      f2.store
        .prepare(
          "INSERT INTO upload(id,state,received_bytes,expected_bytes,finalize_sha,body) VALUES('slow-u','discarded',0,0,NULL,?)",
        )
        .run(Buffer.from(JSON.stringify({ sql: true, request: { purpose: "model" } })));
    });
    const { reads } = observeReads(f2.store, (observed) => {
      const slowPruner = new SqlCommandPruner(f2.store, f2.blobs, {
        maxCallMs: 25,
        nowPerf: () =>
          31 * observed.filter((r) => r.sql === MODEL_UPLOAD_PAGE_SQL && r.rows > 0).length,
      });
      let slowCalls = 0;
      do {
        slowCalls++;
        slowPruner.pruneHistory(500, MONTH, NOW);
      } while (slowPruner.moreBacklogPending && slowCalls < 8);
      expect(slowPruner.moreBacklogPending).toBe(false);
      expect(slowCalls).toBe(2);
    });
    expect(reads.filter((r) => r.sql === MODEL_UPLOAD_PAGE_SQL && r.rows > 0)).toHaveLength(1);
    expect(reads.filter((r) => eventRead(r.sql))).toHaveLength(1);
  });
});
