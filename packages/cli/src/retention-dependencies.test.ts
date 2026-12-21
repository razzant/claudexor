import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { ControlRunStartRequest, WorkProduct } from "@claudexor/schema";
import { oneShotRuntimeDir, projectRuntimeDir, sha256, writePatchObject } from "@claudexor/util";
import { writeContinuationSources } from "@claudexor/workspace";
import { completeDeliveryCommand } from "../../daemon/src/delivery-command.js";
import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import { admitCommandRequest } from "../../daemon/src/command-rpc.js";
import { createRetentionRunner } from "./retention-service.js";
import { readLastRetention, recordLastRetention } from "./retention-last-pass.js";
import { continuationForRun } from "./continue-from-run.js";
import { exactRetryProcessingIntent } from "./retry-processing.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";

let root: string;
let repo: string;
let before: string | undefined;
let sql: Awaited<ReturnType<typeof sqlFixture>>;
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "cx-retention-dependencies-")));
  before = process.env.CLAUDEXOR_CONFIG_DIR;
  process.env.CLAUDEXOR_CONFIG_DIR = join(root, "engine");
  mkdirSync(process.env.CLAUDEXOR_CONFIG_DIR);
  repo = join(root, "ephemeral-checkout");
  mkdirSync(repo);
  sql = await sqlFixture(join(root, "sql"));
});
afterEachClosed(async () => {
  await sql.close();
  return () => {
    if (before === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = before;
    rmSync(root, { recursive: true, force: true });
  };
});
const params = () => ({
  mode: "ask",
  prompt: "investigate",
  scope: { kind: "project", root: repo, ephemeral: true },
});
function accept(id: string, extra: Record<string, unknown> = {}) {
  const request = { ...params(), ...extra };
  admitCommandRequest(sql.graph.commands, request, "run.create");
  sql.graph.commands
    .current()
    .accept({ id, params: request, idempotencyKey: id, clientId: "fixture" });
  return request;
}
function oldRun(id: string, extra: Record<string, unknown> = {}) {
  const paths = new ArtifactStore(repo).createRun(id);
  writeFileSync(join(paths.finalDir, "answer.md"), `Evidence for ${id}`);
  writeFileSync(
    join(paths.finalDir, "work_product.yaml"),
    JSON.stringify(
      WorkProduct.parse({
        id: `wp-${id}`,
        kind: "report",
        source_task_id: `task-${id}`,
        files: { answer: "final/answer.md" },
        meta: { result_kind: "report", lifecycle: "succeeded" },
      }),
    ),
  );
  accept(`job-${id}`, extra);
  sql.graph.commands.current().update(`job-${id}`, {
    state: "succeeded",
    runId: id,
    runDir: paths.root,
    finishedAt: "2020-01-01T00:00:00.000Z",
  });
  return paths;
}
function runner() {
  return createRetentionRunner({
    projects: () => sql.graph.projects,
    threads: sql.graph.threads,
    daemonJobs: () => sql.records(),
    purgeThread: async () => {},
    hasPurgeLeftovers: () => false,
  });
}

it.each(["queued", "running"])(
  "retains a %s continuation's predecessor and ancestors at default keep-last",
  async (state) => {
    const ancestor = oldRun("ancestor");
    const parent = oldRun("parent", { continueFrom: "ancestor" });
    const neighbor = oldRun("neighbor");
    const request = accept("successor", { continueFrom: "parent" });
    if (state === "running")
      sql.graph.commands.current().update("successor", { state: "running", runId: "successor" });
    const resolve = () =>
      continuationForRun(ControlRunStartRequest.parse(request), sql.graph.commands.queries);
    expect(resolve().from?.ancestors?.map((r) => r.runId)).toEqual(["ancestor"]);
    const snapshot = await sql.graph.threads.retentionReferences();
    try {
      expect(snapshot.referencedRunIds.has("parent")).toBe(true);
      expect(snapshot.referencedRunIds.has("ancestor")).toBe(true);
    } finally {
      snapshot.close?.();
    }
    const receipt = await runner()({ dry_run: false });
    expect(receipt.policy.keep_last_runs_per_project).toBe(20);
    expect(receipt.deleted_runs.map((r) => r.run_id)).toEqual(["neighbor"]);
    expect(receipt.errors).toEqual([]);
    for (const paths of [ancestor, parent])
      expect(existsSync(join(paths.finalDir, "answer.md"))).toBe(true);
    expect(existsSync(join(neighbor.finalDir, "answer.md"))).toBe(false);
    expect(resolve().from?.runDir).toBe(parent.root);
  },
);

it.each(["queued", "running"])(
  "retains %s Exact Retry processing intent and frozen plan sources",
  async (state) => {
    const source = oldRun("retry-source");
    const plan = oldRun("plan-source");
    oldRun("neighbor");
    const intent = {
      codex: {
        requested: null,
        submitted: "fast",
        submittedNative: "fast",
        observed: "unknown",
        observedNative: [],
        reason: "native_explicit",
        source: "codex.managed_config",
      },
    };
    writeFileSync(
      join(source.root, "context", "processing_intent.yaml"),
      JSON.stringify({ schema_version: 1, harnesses: intent }),
    );
    writeFileSync(join(plan.finalDir, "plan.md"), "Frozen plan");
    const request = accept("retry", {
      retryOf: "retry-source",
      planRef: {
        runId: "plan-source",
        path: join(plan.finalDir, "plan.md"),
        sha256: "a".repeat(64),
      },
    });
    if (state === "running")
      sql.graph.commands.current().update("retry", { state: "running", runId: "retry" });
    const receipt = await runner()({ dry_run: false });
    expect(receipt.deleted_runs.map((r) => r.run_id)).toEqual(["neighbor"]);
    expect(receipt.errors).toEqual([]);
    expect(
      exactRetryProcessingIntent(
        ControlRunStartRequest.parse(request),
        sql.graph.commands.queries,
        repo,
      ),
    ).toEqual(intent);
    expect(readFileSync(join(plan.finalDir, "plan.md"), "utf8")).toBe("Frozen plan");
  },
);

it("refuses an expired predecessor while allowing intact evidence beyond an expired ancestor", async () => {
  const source = oldRun("expired");
  const gc = runner();
  expect((await gc({ dry_run: false })).deleted_runs.map((r) => r.run_id)).toEqual(["expired"]);
  expect(existsSync(source.root)).toBe(true);
  expect(() => accept("too-late", { continueFrom: "expired" })).toThrow(
    expect.objectContaining({ code: "run_expired_by_retention", status: 410 }),
  );
  expect(sql.graph.commands.current().get("too-late")).toBeUndefined();
  // A historical intact head supplies its own evidence after upgrade.
  const ancestor = oldRun("ancestor");
  oldRun("head", { continueFrom: "ancestor" });
  writeFileSync(join(ancestor.root, "tombstone.yaml"), "published expiration");
  expect(() => accept("intact-chain", { continueFrom: "head" })).not.toThrow();
});

it("fails closed on unreadable immutable command dependencies", async () => {
  const source = oldRun("otherwise-deletable");
  // Damage only the queued claim, keeping its byte length and the neighboring command intact.
  accept("queued", { prompt: "pending" });
  const params = sql.store.prepare("SELECT params_sha FROM command WHERE id=?");
  expect(params.get("queued")).not.toEqual(params.get("job-otherwise-deletable"));
  sql.store.transaction(() =>
    sql.store
      .prepare(
        "UPDATE blob SET inline=zeroblob(size) WHERE sha256=(SELECT params_sha FROM command WHERE id='queued')",
      )
      .run(),
  );
  await expect(runner()({ dry_run: false })).rejects.toThrow(
    /retention command queued in partition \d+, params [a-f0-9]+: .*does not match its digest/,
  );
  expect(readFileSync(join(source.finalDir, "answer.md"), "utf8")).toBe(
    "Evidence for otherwise-deletable",
  );
});

it("retains durable continuation ancestors after intermediate command history is pruned", async () => {
  const ancestor = oldRun("ancestor");
  const parent = oldRun("parent", { continueFrom: "ancestor" });
  const head = oldRun("head", { continueFrom: "parent" });
  oldRun("neighbor");
  writeContinuationSources(
    head.root,
    [ancestor, parent].map((p) => ({
      runId: p === ancestor ? "ancestor" : "parent",
      runDir: p.root,
      state: "succeeded",
    })),
  );
  sql.store.transaction(() =>
    sql.store.prepare("DELETE FROM command WHERE id IN ('job-ancestor','job-parent')").run(),
  );
  const receipt = await runner()({ dry_run: false });
  expect(receipt.deleted_runs.map((r) => r.run_id).sort()).toEqual(["head", "neighbor"]);
  for (const p of [ancestor, parent]) expect(existsSync(join(p.finalDir, "answer.md"))).toBe(true);
});

it("fails closed on unreadable durable continuation sources", async () => {
  const head = oldRun("head");
  const neighbor = oldRun("neighbor");
  const file = join(head.root, "context", "continuation.json");
  writeFileSync(file, "malformed");
  const pending = runner()({ dry_run: false });
  await expect(pending).rejects.toThrow("retention command job-head in partition");
  await expect(pending).rejects.toThrow(`continuation references ${file}`);
  expect(existsSync(join(neighbor.finalDir, "answer.md"))).toBe(true);
  rmSync(file);
  const retry = await runner()({ dry_run: false });
  expect(retry.deleted_runs.map((item) => item.run_id).sort()).toEqual(["head", "neighbor"]);
});

it("holds only the unsettled delivery scope without throwing, ignores delivery.run.message, and retires after settlement", async () => {
  const source = oldRun("source");
  const otherRepo = join(root, "other-ephemeral");
  mkdirSync(otherRepo);
  const otherPaths = new ArtifactStore(otherRepo).createRun("other-old");
  writeFileSync(join(otherPaths.finalDir, "answer.md"), "Other");
  writeFileSync(
    join(otherPaths.finalDir, "work_product.yaml"),
    JSON.stringify(
      WorkProduct.parse({
        id: "wp-other",
        kind: "report",
        source_task_id: "task-other",
        files: { answer: "final/answer.md" },
        meta: { result_kind: "report", lifecycle: "succeeded" },
      }),
    ),
  );
  accept("job-other", { scope: { kind: "project", root: otherRepo, ephemeral: true } });
  sql.graph.commands.current().update("job-other", {
    state: "succeeded",
    runId: "other-old",
    runDir: otherPaths.root,
    finishedAt: "2020-01-01T00:00:00.000Z",
  });

  // Live steering `delivery.run.message` never holds or aborts retention!
  const msgCmd = sql.graph.commands.beginDelivery(params(), {
    key: "live-msg",
    client: "fixture",
    operation: "run.message",
    request: { runId: "active-target", body: { text: "steer" } },
  });
  expect(msgCmd.state).toBe("running");

  const input = {
    key: "delivery",
    client: "fixture",
    operation: "run.apply",
    request: { runId: "source" },
  };
  const command = sql.graph.commands.beginDelivery(params(), input);
  const gc = runner();
  const heldReceipt = await gc({ dry_run: false });
  expect(heldReceipt.deleted_runs.map((r) => r.run_id)).toEqual(["other-old"]);
  expect(heldReceipt.holds).toContainEqual(
    expect.objectContaining({ class: "cleanup_suppressed" }),
  );
  expect(gc.hasMore!(heldReceipt)).toBe(false);
  expect(existsSync(join(source.finalDir, "answer.md"))).toBe(true);

  completeDeliveryCommand(sql.graph.commands.current(), command.id, { applied: true });
  // Note `msgCmd` (`delivery.run.message`) is STILL running, proving it never blocks `source`!
  expect((await gc({ dry_run: false })).deleted_runs.map((r) => r.run_id)).toEqual(["source"]);
  expect(sql.graph.commands.beginDelivery(params(), input).reused).toBe(true);
  expect(() =>
    sql.graph.commands.beginDelivery(params(), { ...input, key: "new-delivery" }),
  ).toThrow(expect.objectContaining({ code: "run_expired_by_retention" }));
});

it("holds oneShotRuntimeDir on unsettled ephemeral run.decision.revert and scopes registered thread.apply to its project partition", async () => {
  writeFileSync(
    join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
    "retention:\n  keep_last_runs_per_project: 0\n",
  );
  // 1. Production ephemeral layout (`oneShotRuntimeDir()`): aged applied patch under unsettled `run.decision.revert`!
  const ephPaths = new ArtifactStore(repo, { claudexorDir: oneShotRuntimeDir() }).createRun(
    "eph-revert",
  );
  writeFileSync(join(ephPaths.finalDir, "patch.diff"), "diff --git a/x b/x\n");
  writeFileSync(
    join(ephPaths.finalDir, "work_product.yaml"),
    JSON.stringify(
      WorkProduct.parse({
        id: "wp-eph",
        kind: "patch",
        source_task_id: "task-eph",
        files: { patch: "final/patch.diff" },
        meta: { result_kind: "patch", lifecycle: "succeeded", apply_state: "applied" },
      }),
    ),
  );
  accept("job-eph");
  sql.graph.commands.current().update("job-eph", {
    state: "succeeded",
    runId: "eph-revert",
    runDir: ephPaths.root,
    finishedAt: "2020-01-01T00:00:00.000Z",
  });
  const revertDelivery = sql.graph.commands.beginDelivery(params(), {
    key: "revert-eph",
    client: "control-api",
    operation: "run.decision.revert",
    request: { runId: "eph-revert", action: "revert_run" },
  });

  // 2. Registered project A (`thread.apply` with `scope_root = NULL`) vs unrelated registered project B:
  const projARoot = join(root, "proj-a");
  const projBRoot = join(root, "proj-b");
  mkdirSync(projARoot);
  mkdirSync(projBRoot);
  sql.graph.projects.register({ root: projARoot, idempotencyKey: "pa", clientId: "fixture" });
  sql.graph.projects.register({ root: projBRoot, idempotencyKey: "pb", clientId: "fixture" });
  const threadA = sql.graph.threads.createThread({
    title: "Project A thread",
    repoRoot: projARoot,
    workspace: "in_place",
  });
  const seedRegRun = (projectRoot: string, runId: string) => {
    const p = new ArtifactStore(projectRoot).createRun(runId);
    writeFileSync(join(p.finalDir, "answer.md"), runId);
    writeFileSync(
      join(p.finalDir, "work_product.yaml"),
      JSON.stringify(
        WorkProduct.parse({
          id: `wp-${runId}`,
          kind: "report",
          source_task_id: `task-${runId}`,
          files: { answer: "final/answer.md" },
          meta: { result_kind: "report", lifecycle: "succeeded" },
        }),
      ),
    );
    const req = { mode: "ask", prompt: "reg", scope: { kind: "project", root: projectRoot } };
    sql.graph.commands
      .forRequest(req)
      .accept({ id: `job-${runId}`, params: req, idempotencyKey: `job-${runId}`, clientId: "f" });
    sql.graph.commands.forRequest(req).update(`job-${runId}`, {
      state: "succeeded",
      runId,
      runDir: p.root,
      finishedAt: "2020-01-01T00:00:00.000Z",
    });
    return p;
  };
  const runAPaths = seedRegRun(projARoot, "run-proj-a");
  const runBPaths = seedRegRun(projBRoot, "run-proj-b");

  const threadApplyDelivery = sql.graph.commands.beginDelivery(
    { threadId: threadA.id },
    {
      key: "thread-apply-a",
      client: "control-api",
      operation: "thread.apply",
      request: { threadId: threadA.id },
    },
  );
  expect(
    sql.store.prepare("SELECT scope_root FROM command WHERE id = ?").get(threadApplyDelivery.id),
  ).toEqual({ scope_root: null });

  const trackedGc = recordLastRetention(runner(), sql.store);
  const held = await trackedGc({ dry_run: false });
  // Unrelated project B retires, while BOTH `oneShotRuntimeDir()` (`eph-revert`) AND project A (`run-proj-a`) survive!
  expect(held.deleted_runs.map((r) => r.run_id)).toEqual(["run-proj-b"]);
  expect(existsSync(join(ephPaths.finalDir, "patch.diff"))).toBe(true);
  expect(existsSync(join(runAPaths.finalDir, "answer.md"))).toBe(true);
  expect(existsSync(join(runBPaths.finalDir, "answer.md"))).toBe(false);
  expect(held.truncated).toBe(false);
  expect(held.holds.map((h) => h.class)).toEqual(["cleanup_suppressed", "cleanup_suppressed"]);
  expect(readLastRetention(sql.store)?.outcome).toBe("held");

  // Unreferenced, expired patch objects obey the same per-project delivery hold.
  function anchor(root: string) {
    const runtime = projectRuntimeDir(root);
    const path = join(runtime, "anchors", "objects", `${sha256(root).slice(7)}.patch`);
    writePatchObject(runtime, path, root);
    const old = new Date("2020-01-01");
    utimesSync(path, old, old);
    return path;
  }
  const heldAnchor = anchor(projARoot);
  const freeAnchor = anchor(projBRoot);

  // No run needs pruning on this pass. B's objects are still eligible.
  const objects = await trackedGc({ dry_run: false });
  expect(objects.errors).toEqual([]);
  expect(objects.deleted_runs).toEqual([]);
  expect(existsSync(heldAnchor)).toBe(true);
  expect(existsSync(freeAnchor)).toBe(false);

  // Settle both deliveries -> next pass retires both `eph-revert` and `run-proj-a` cleanly!
  sql.graph.commands.completeDelivery(revertDelivery.id, { reverted: true });
  sql.graph.commands.completeDelivery(threadApplyDelivery.id, { applied: true });
  const afterSettle = await trackedGc({ dry_run: false });
  expect(afterSettle.deleted_runs.map((r) => r.run_id).sort()).toEqual(
    ["eph-revert", "run-proj-a"].sort(),
  );
  expect(existsSync(heldAnchor)).toBe(false);
  expect(readLastRetention(sql.store)?.outcome).toBe("completed");
});

it.each(["retryOf", "planRunId", "planRef"])(
  "refuses a new %s claim on expired evidence while preserving a live source claim",
  async (dependency) => {
    const expired = oldRun("expired-source");
    const live = oldRun("live-source");
    const ref = (id: string, dir: string) =>
      dependency === "planRef"
        ? { runId: id, path: join(dir, "final", "plan.md"), sha256: "a".repeat(64) }
        : id;
    accept("allowed", { [dependency]: ref("live-source", live.root) });
    expect((await runner()({ dry_run: false })).deleted_runs.map((r) => r.run_id)).toEqual([
      "expired-source",
    ]);
    expect(() => accept("too-late", { [dependency]: ref("expired-source", expired.root) })).toThrow(
      expect.objectContaining({ code: "run_expired_by_retention", status: 410 }),
    );
    expect(existsSync(join(live.finalDir, "answer.md"))).toBe(true);
  },
);
