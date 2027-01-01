import { handleRunControlRoute } from "../../../control-api/src/run-control-routes.js";
import { DaemonControlApiServer } from "../../../control-api/src/daemon-server.js";
import { settledForStop } from "../../../control-api/src/delegation-control.js";
import { DaemonClient } from "@claudexor/daemon";
import { controlApiFetch } from "../../../cli/src/live.js";
import { followCommand } from "../../../cli/src/ops-commands.js";
import { sqlControlReadSources } from "../../../cli/src/sql-daemon-queries.js";
import { readEventReplayBatch } from "../../../control-api/src/event-replay-batch.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { EventLog, appendRunEvent } from "../../../event-log/src/index.js";
import {
  RunEvent,
  RunTelemetry,
  SCHEMA_VERSION,
  continuationRefusal,
  makeOutcomeFacts,
  requiredActionsFor,
  validateRunFactsInvariants,
} from "@claudexor/schema";
import { appendLine, hashJson } from "@claudexor/util";
import { describe, expect, it, vi } from "vitest";
import {
  streamRunEvents,
  type StreamEventsCtx,
} from "../../../control-api/src/run-events-stream.js";
import { BlobFiles } from "./blob-files.js";
import { SqlCommandStore } from "./commands.js";
import { SqlCommandPruner } from "./command-prune.js";
import { SqlEventLedger } from "./event-store.js";
import { publishTerminalFile } from "./external-files.js";
import { setGlobalGenerationInTx } from "./generations.js";
import { Obligations } from "./obligations.js";
import { createPartition, currentGeneration } from "./partitions.js";
import { SqlRunEventStore, storedTerminal } from "./run-events.js";
import { EngineStore } from "./store.js";
import { SqlTerminalFiles } from "./terminal-files.js";
import { settleJobError } from "../job-settlement.js";
import { DaemonServer } from "../server.js";
import { DaemonLocalClient } from "../daemon-local-client.js";
import { canonicalDefaultSocketPath } from "../token.js";
import { createSqlDaemonServices } from "./sql-daemon-services.js";
import { applyTerminalInTx } from "./run-events.js";
import { applyCommandInTx, commandRow, commandSummary, prepareCommandRow } from "./command-rows.js";
import { runMutation } from "./mutation.js";
import { readThreadClosure, readThreadClosureDocument } from "./thread-closure.js";
import { acceptRetirement } from "./thread-retirement.js";
import { SqlThreadStore } from "./threads.js";
import { sqlFixture } from "./test-support/sql-fixture.js";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";

const syncSpies = vi.hoisted(() => ({ fsyncSync: vi.fn(), fdatasyncSync: vi.fn() }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const patched = {
    fsyncSync: (...args: Parameters<typeof actual.fsyncSync>) => {
      syncSpies.fsyncSync(...args);
      return actual.fsyncSync(...args);
    },
    fdatasyncSync: (...args: Parameters<typeof actual.fdatasyncSync>) => {
      syncSpies.fdatasyncSync(...args);
      return actual.fdatasyncSync(...args);
    },
  };
  return { ...actual, ...patched, default: { ...actual, ...patched } };
});

const TIME = "2026-10-10T00:00:00.000Z";
const cleanup: Array<() => void | Promise<void>> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  vi.restoreAllMocks();
  for (const spy of Object.values(syncSpies)) spy.mockClear();
  for (const fn of cleanup.splice(0).reverse()) await fn();
  return () => {
    for (const remove of ownedRemovals) remove();
  };
});
function facts() {
  const outcome = makeOutcomeFacts("failed", { reason: "harness_failed" });
  return validateRunFactsInvariants({
    schema_version: SCHEMA_VERSION,
    run_id: "run",
    task_id: "task",
    mode: "agent",
    outcome,
    deliverable: { present: false, kind: null, path: null, producer_attempt_id: null },
    participants: { planners: 0, attempts: [] },
    gates: {
      configured: false,
      required: 0,
      total: 0,
      executed: false,
      state: "not_configured",
      receipt_attempt_id: null,
    },
    review: { state: "not_run", blocker_ids: [], blockers: 0 },
    apply: { eligibility: null, operator_decision_present: false },
    required_actions: requiredActionsFor(outcome, false),
    generated_at: TIME,
  });
}
/** A legacy-shaped hook telemetry carrying the retired `run_facts` mirror; the
 * terminal-files owner ignores it and never writes telemetry.yaml. */
function telemetry() {
  return RunTelemetry.parse({
    schema_version: SCHEMA_VERSION,
    run_id: "run",
    task_id: "task",
    mode: "agent",
    requested_access: "full",
    effective_access: "full",
    external_context_policy: "off",
    effective_web_mode: "off",
    web: {},
    attempts: [],
    generated_at: TIME,
    run_facts: facts(),
  });
}
function terminal() {
  const value = facts();
  return RunEvent.parse({
    seq: 2,
    ts: TIME,
    run_id: "run",
    task_id: "task",
    type: "run.failed",
    payload: {
      lifecycle: value.outcome.lifecycle,
      facts: value.outcome,
      reason: value.outcome.reason,
      run_facts: value,
    },
  });
}
async function runtime(root: string, io: ConstructorParameters<typeof SqlTerminalFiles>[2] = {}) {
  const store = await EngineStore.open({
    daemonDir: join(root, "daemon"),
    workerEntry: resolve(import.meta.dirname, "../../dist/store/flusher-worker.js"),
    flusherHooks: { manualTick: true },
  });
  cleanup.push(() => store.close());
  const generation =
    currentGeneration(store, "global") ?? store.transaction(() => createPartition(store, "global"));
  const blobs = new BlobFiles(store),
    obligations = new Obligations(store),
    files = new SqlTerminalFiles(store, obligations, io);
  const commands = new SqlCommandStore(store, blobs, generation, {
    isLive: () => true,
    obligations,
    terminalFiles: files,
    pruner: new SqlCommandPruner(store, blobs),
  });
  files.registerRecovery(() => commands);
  return { store, generation, blobs, obligations, files, commands };
}
async function fixture(bindThread = false, params = {}, beforeWrite?: () => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "cx-sql-terminal-"));
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  const runDir = join(root, "run");
  mkdirSync(join(runDir, "final"), { recursive: true });
  let fault: string | null = null;
  const writes: string[] = [];
  const f = await runtime(root, {
    write: async (target, input) => {
      if (beforeWrite) await beforeWrite();
      writes.push(input.name);
      if (fault === "twice" && writes.length <= 2) throw new Error("EIO");
      if (fault === "ENOSPC") throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      if (input.name === fault) throw new Error(`EIO ${fault}`);
      return publishTerminalFile(target, input);
    },
    append: async (path, line) => {
      writes.push("events.jsonl");
      if (fault === "events.jsonl") throw new Error("EIO events.jsonl");
      appendLine(path, line);
    },
  });
  if (bindThread) runMutation(f.store, (tx) => setGlobalGenerationInTx(tx, f.generation.pid));
  const threads = new SqlThreadStore(f.store, f.blobs, f.generation, f.obligations);
  const thread = bindThread ? threads.createThread({ mode: "agent", repoRoot: root }) : null;
  const turn = thread ? threads.createTurn(thread.id, "fixture") : null;
  f.commands.accept({
    id: "job",
    params: {
      mode: "agent",
      prompt: "fixture",
      ...params,
      ...(thread && turn ? { threadId: thread.id, turnId: turn.id } : {}),
    },
    ...(turn ? { operation: "thread.turn.create" } : {}),
    idempotencyKey: "key",
    clientId: "fixture",
  });
  f.commands.update("job", { state: "running", runId: "run", taskId: "task", runDir });
  if (turn) threads.bindTurnRun(turn.id, "run");
  const events = new SqlRunEventStore(new SqlEventLedger(f.store, f.blobs, f.generation));
  const persisted = vi.fn((event: RunEvent) => events.record(event));
  const log = new EventLog(join(runDir, "events.jsonl"), "run", "task", persisted);
  cleanup.push(() => log.dispose());
  const legacyCommit = vi.fn(() => {
      throw new Error("legacy fsync writer must not run");
    }),
    rollback = vi.fn();
  log.setBeforeTerminal((type) => ({
    type,
    payload: terminal().payload,
    telemetry: telemetry(),
    commit: legacyCommit,
    rollback,
  }));
  log.setTerminalPersistence((event, t) => f.commands.persistTerminal("job", event, t));
  log.emit("run.created", { mode: "agent", prompt: "fixture" });
  return {
    ...f,
    threads,
    threadId: thread?.id,
    root,
    runDir,
    log,
    persisted,
    legacyCommit,
    rollback,
    writes,
    setFault: (value: string | null) => {
      fault = value;
    },
  };
}
function pass(store: EngineStore): Promise<void> {
  return new Promise((resolve) => {
    const off = store.onSynced(() => {
      off();
      resolve();
    });
    store.flusherControl.tick();
  });
}
const readEvents = (runDir: string) =>
  readFileSync(join(runDir, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => RunEvent.parse(JSON.parse(line)));

describe("SQL terminal transaction and real EventLog", () => {
  it("commits once, materializes every prepared file, and cannot be overwritten by a late result", async () => {
    const f = await fixture();
    f.commands.update("job", { result: { temporary: "x".repeat(80000) } });
    const replaced = commandRow(f.store, "job")!.result_sha!;
    expect(existsSync(f.blobs.filePath(replaced))).toBe(true);
    const event = await f.log.emitTerminal("run.failed", terminal().payload);
    expect(f.legacyCommit).not.toHaveBeenCalled();
    expect(f.rollback).not.toHaveBeenCalled();
    expect(f.persisted).toHaveBeenCalledTimes(1);
    expect(f.commands.get("job")).toMatchObject({
      state: "failed",
      finishedAt: event.ts,
      result: { lifecycle: "failed", facts: facts().outcome },
    });
    expect(storedTerminal(f.store, "run")).toEqual(event);
    expect(f.obligations.get("terminal_files", "run")?.state).toBe("materialized");
    expect(f.obligations.get("terminal_files", "run")?.payload).toEqual({});
    expect(JSON.parse(readFileSync(join(f.runDir, "final/run_facts.yaml"), "utf8"))).toEqual(
      facts(),
    );
    expect(existsSync(join(f.runDir, "final/telemetry.yaml"))).toBe(false);
    expect(readEvents(f.runDir).map((row) => row.type)).toEqual(["run.created", "run.failed"]);
    expect(() => f.commands.persistTerminal("job", event, telemetry())).toThrow(
      /already committed|UNIQUE|constraint/i,
    );
    f.commands.update("job", {
      state: "cancelled",
      finishedAt: "2099-01-01T00:00:00.000Z",
      result: { summary: "late detail", facts: { lifecycle: "succeeded" } },
    });
    expect(f.commands.get("job")).toMatchObject({
      state: "failed",
      finishedAt: event.ts,
      result: { summary: "late detail", lifecycle: "failed", facts: facts().outcome },
    });
    await pass(f.store);
    await vi.waitFor(() =>
      expect(f.store.prepare("SELECT 1 FROM blob WHERE sha256=?").get(replaced)).toBeUndefined(),
    );
    expect(existsSync(f.blobs.filePath(replaced))).toBe(false);
    expect(f.obligations.get("terminal_files", "run")).toBeUndefined();
    expect(readEvents(f.runDir).filter((row) => row.type === "run.failed")).toHaveLength(1);
    expect(syncSpies.fsyncSync).not.toHaveBeenCalled();
    expect(syncSpies.fdatasyncSync).not.toHaveBeenCalled();
  });

  it.each(["run_facts.yaml", "events.jsonl"])(
    "T-TRM-1/4: repeated EIO in %s keeps SQL terminal and immediate repair later completes without another terminal INSERT",
    async (name) => {
      const f = await fixture();
      f.setFault(name);
      const record = f.commands.get("job")!;
      const thrown = await f.log
        .emitTerminal("run.failed", terminal().payload)
        .catch((error) => error);
      expect(thrown).toMatchObject({ code: "terminal_recovery_required" });
      expect(f.writes.filter((value) => value === name)).toHaveLength(3);
      expect(f.commands.get("job")?.state).toBe("running");
      expect(f.obligations.get("terminal_files", "run")?.state).toBe("pending");
      await pass(f.store);
      expect(f.obligations.get("terminal_files", "run")).toMatchObject({
        state: "pending",
        materializedGeneration: null,
      });
      expect(f.store.facts().obligations_open).toBe(1);
      expect(f.rollback).not.toHaveBeenCalled();
      expect(f.legacyCommit).not.toHaveBeenCalled();
      f.commands.update("job", { state: "cancelled", finishedAt: "2099-01-01" });
      expect(f.commands.get("job")?.state).toBe("running");
      f.setFault(null);
      const settled = await settleJobError({
        thrown,
        record,
        aborted: false,
        commands: { findById: () => f.commands },
        update: (rec, patch) => f.commands.update(rec.id, patch),
      });
      expect(settled.state).toBe("failed");
      appendRunEvent(join(f.runDir, "events.jsonl"), "run", "task", "control.requested", {
        action: "cancel",
      });
      expect(readEvents(f.runDir).map((row) => row.type)).toEqual([
        "run.created",
        "run.failed",
        "control.requested",
      ]);
      expect(f.store.prepare("SELECT count(*) AS n FROM run_terminal").get()).toEqual({ n: 1 });
      expect(f.obligations.get("terminal_files", "run")?.state).toBe("materialized");
      await pass(f.store);
      expect(f.store.facts().obligations_open).toBe(0);
    },
  );

  it.each([
    ["blob", "INSERT", ""],
    ["command", "UPDATE", ""],
    ["run_terminal", "INSERT", ""],
    ["effect_obligation", "INSERT", ""],
    ["event", "INSERT", "WHEN NEW.type='run.event'"],
  ])(
    "a terminal %s fault rolls back only its own transaction",
    async (table, operation, condition) => {
      const f = await fixture();
      const snapshot = () => ({
        next: f.store.prepare("SELECT next_seq FROM partition").get(),
        blobs: f.store.prepare("SELECT sha256 FROM blob ORDER BY sha256").all(),
        events: f.store.prepare("SELECT * FROM event ORDER BY pid,seq").all(),
      });
      const before = snapshot();
      const original = f.commands.get("job");
      const generation = f.store.facts().flusher.generation;
      f.store.transaction(() =>
        f.store.exec(
          `CREATE TRIGGER fail_terminal_event BEFORE ${operation} ON ${table} ${condition} BEGIN SELECT RAISE(ABORT,'terminal event fault'); END`,
        ),
      );
      const publishing = f.log.emitTerminal("run.failed", terminal().payload);
      if (["blob", "command", "event"].includes(table)) {
        await expect(publishing).rejects.toMatchObject({ code: "terminal_recovery_required" });
        expect(storedTerminal(f.store, "run")?.type).toBe("run.failed");
        expect(f.files.pending("run")).toBe(true);
        expect(f.commands.get("job")).toEqual(original);
        expect(snapshot()).toEqual(before);
        f.store.transaction(() => f.store.exec("DROP TRIGGER fail_terminal_event"));
        await f.commands.recoverDurableTerminal("job");
        expect(f.commands.get("job")?.state).toBe("failed");
        expect(readEvents(f.runDir)).toHaveLength(2);
        return;
      }
      await expect(publishing).rejects.toThrow(/terminal event fault/);
      expect(f.commands.get("job")?.state).toBe("running");
      expect(f.commands.get("job")).toEqual(original);
      expect(storedTerminal(f.store, "run")).toBeUndefined();
      expect(f.obligations.open()).toEqual([]);
      expect(snapshot()).toEqual(before);
      expect(f.writes).toEqual([]);
      expect(f.store.facts().flusher.generation).toBe(generation);
      f.store.transaction(() => f.store.exec("DROP TRIGGER fail_terminal_event"));
      expect((await f.log.emitTerminal("run.failed", terminal().payload)).seq).toBe(2);
    },
  );

  it("post-COMMIT notification failure keeps terminal custody instead of rolling prepared files back", async () => {
    const f = await fixture();
    f.commands.update("job", { result: { temporary: "x".repeat(80000) } });
    const prepare = f.store.prepare.bind(f.store);
    const fault = vi.spyOn(f.store, "prepare").mockImplementation((sql) => {
      if (!f.store.inTransaction && sql.startsWith("SELECT 1 FROM blob WHERE"))
        throw new Error("post-commit cleanup read failed");
      return prepare(sql);
    });
    await f.log.emitTerminal("run.failed", terminal().payload);
    expect(f.log.terminalCommitted()).toBe(true);
    fault.mockRestore();
    expect(f.rollback).not.toHaveBeenCalled();
    expect(f.commands.get("job")?.state).toBe("failed");
    expect(f.files.pending("run")).toBe(false);
    expect((await f.commands.recoverDurableTerminal("job"))?.state).toBe("failed");
    expect(readEvents(f.runDir).map((row) => row.type)).toEqual(["run.created", "run.failed"]);
  });

  it("settlement retries an unpublished command and preserves canonical outcome through another EIO", async () => {
    const f = await fixture();
    const running = f.commands.get("job")!;
    f.setFault("run_facts.yaml");
    let thrown: unknown;
    try {
      await f.log.emitTerminal("run.failed", terminal().payload);
    } catch (error) {
      thrown = error;
    }
    const settle = () =>
      settleJobError({
        thrown,
        record: running,
        aborted: true,
        commands: { findById: () => f.commands },
        update: (record, patch) => f.commands.update(record.id, patch),
      });
    expect(await settle()).toMatchObject({
      state: "interrupted",
      errorCode: "terminal_recovery_required",
    });
    expect(f.files.pending("run")).toBe(true);
    f.setFault(null);
    const repaired = await settle();
    expect(repaired.state).toBe("failed");
    expect(repaired.errorCode).toBeUndefined();
    expect(f.files.pending("run")).toBe(false);
    expect(f.store.prepare("SELECT count(*) AS n FROM run_terminal").get()).toEqual({ n: 1 });
  });

  it("the shared row mapper retains needs-decision across runtime terminal and legacy recovery", async () => {
    const f = await fixture();
    const outcome = makeOutcomeFacts("succeeded", { reason: "review_blocked", review: "blocked" });
    const blockedFacts = validateRunFactsInvariants({
      ...facts(),
      outcome,
      deliverable: {
        present: true,
        kind: "patch",
        path: "final/patch.diff",
        producer_attempt_id: "a01",
      },
      participants: {
        planners: 0,
        attempts: [
          {
            attempt_id: "a01",
            harness_id: "fake",
            role: "candidate",
            deliverable_present: true,
            status: "success",
          },
        ],
      },
      review: { state: "blocked", blocker_ids: ["blocker"], blockers: 1 },
      required_actions: requiredActionsFor(outcome, false),
    });
    const blocked = RunEvent.parse({
      ...terminal(),
      type: "run.blocked",
      payload: {
        lifecycle: "succeeded",
        facts: outcome,
        reason: outcome.reason,
        run_facts: blockedFacts,
      },
    });
    const direct = await fixture();
    const saved = direct.commands.persistTerminal("job", blocked, null);
    if (saved.state === "pending") throw saved.error;
    await saved.completion;
    expect(direct.store.prepare("SELECT needs_decision FROM command WHERE id='job'").get()).toEqual(
      { needs_decision: 1 },
    );
    const record = f.commands.get("job")!;
    // Legacy import may have terminal authority before command.updated.
    runMutation(f.store, (tx) => applyTerminalInTx(tx, f.generation.pid, blocked));
    expect((await f.commands.recoverDurableTerminal("job"))?.state).toBe("succeeded");
    expect(f.store.prepare("SELECT needs_decision FROM command WHERE id='job'").get()).toEqual({
      needs_decision: 1,
    });
    const previous = commandRow(f.store, "job")!;
    const imported = prepareCommandRow(
      { ...record, state: "interrupted", errorCode: "terminal_recovery_required" },
      { pid: f.generation.pid, live: true, operation: "legacy", clientId: null, previous },
      (bytes) => f.blobs.prepareBody(bytes),
    );
    runMutation(f.store, (tx) => applyCommandInTx(tx, imported, "update"));
    expect((await f.commands.recoverDurableTerminal("job"))?.state).toBe("succeeded");
    // Restart resets an unconfirmed generation to pending. Older writers
    // could already have published the stream copy before this repair.
    runMutation(f.store, (tx) => applyCommandInTx(tx, imported, "update"));
    expect((await f.obligations.completeOpen()).failed).toEqual([]);
    const ledger = new SqlEventLedger(f.store, f.blobs, f.generation);
    expect(ledger.recordsInGroup("r:run:t", 0, ["run.event"])).toHaveLength(1);
    expect(f.commands.get("job")?.state).toBe("succeeded");
    expect(f.store.prepare("SELECT needs_decision FROM command WHERE id='job'").get()).toEqual({
      needs_decision: 1,
    });
  });

  it.each([
    ["failed", "review"],
    ["failed", "checks"],
    ["succeeded", "review"],
    ["succeeded", "checks"],
  ] as const)(
    "persists a %s repair terminal with prior %s evidence and the right thread hold",
    async (lifecycle, blocker) => {
      const f = await fixture(true);
      const reviewBlocked = blocker === "review";
      const failed = lifecycle === "failed";
      // The accepted first candidate survived a refused next launch. Only the
      // lifecycle and cause differ from a completed run that stopped for a decision.
      const outcome = makeOutcomeFacts(lifecycle, {
        reason: failed ? "harness_failed" : reviewBlocked ? "review_blocked" : "checks_failed",
        review: reviewBlocked ? "blocked" : "not_run",
        review_requested: false,
        checks: reviewBlocked ? "not_configured" : "failed",
      });
      const runFacts = validateRunFactsInvariants({
        ...facts(),
        outcome,
        deliverable: {
          present: true,
          kind: "patch",
          path: "final/patch.diff",
          producer_attempt_id: "a01",
        },
        participants: {
          planners: 0,
          attempts: [
            {
              attempt_id: "a01",
              harness_id: "fake",
              role: "candidate",
              deliverable_present: true,
              status: "blocked",
            },
          ],
        },
        ...(!reviewBlocked
          ? {
              gates: {
                configured: true,
                required: 1,
                total: 1,
                executed: true,
                state: "failed",
                receipt_attempt_id: "a01",
              },
            }
          : {}),
        review: {
          state: outcome.review,
          blockers: Number(reviewBlocked),
          blocker_ids: reviewBlocked ? ["terraform-policy"] : [],
        },
        required_actions: requiredActionsFor(outcome, false),
      });
      const event = RunEvent.parse({
        ...terminal(),
        type: failed ? "run.failed" : "run.blocked",
        payload: { lifecycle, reason: outcome.reason, facts: outcome, run_facts: runFacts },
      });
      const patch = "diff --git a/terraform/main.tf b/terraform/main.tf\n";
      writeFileSync(join(f.runDir, "final", "patch.diff"), patch);
      const saved = f.commands.persistTerminal("job", event, null);
      if (saved.state === "pending") throw saved.error;
      await saved.completion;
      await pass(f.store);
      expect(f.commands.get("job")).toMatchObject({ state: lifecycle, result: { facts: outcome } });
      const closure = readThreadClosure(f.store, f.threadId!)!;
      expect(closure.turns).toMatchObject([{ runId: "run" }]);
      expect(
        JSON.parse(
          readThreadClosureDocument(f.store, f.blobs, f.threadId!, "terminal:run")!.toString(),
        ),
      ).toEqual(event);
      expect(readFileSync(join(f.runDir, "final", "patch.diff"), "utf8")).toBe(patch);
      expect({
        needsDecision: commandRow(f.store, "job")!.needs_decision,
        holds: closure.holds,
      }).toEqual({
        needsDecision: failed ? 0 : 1,
        holds: failed
          ? []
          : [expect.objectContaining({ code: "closure_awaiting_decision", subject: "run" })],
      });
    },
  );

  it("T-TRM-3: SIGKILL after SQL commit leaves an obligation that a fresh process state repairs", async () => {
    const root = mkdtempSync(join(tmpdir(), "cx-sql-kill-"));
    removals.push(() => rmSync(root, { recursive: true, force: true }));
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "final"), { recursive: true });
    const modules = Object.fromEntries(
      [
        "store",
        "blob-files",
        "obligations",
        "terminal-files",
        "commands",
        "command-prune",
        "partitions",
      ].map((name) => [
        name,
        pathToFileURL(resolve(import.meta.dirname, "../../dist/store", `${name}.js`)).href,
      ]),
    );
    const source = `
      const {EngineStore}=await import(${JSON.stringify(modules.store)});
      const {BlobFiles}=await import(${JSON.stringify(modules["blob-files"])});
      const {Obligations}=await import(${JSON.stringify(modules.obligations)});
      const {SqlTerminalFiles}=await import(${JSON.stringify(modules["terminal-files"])});
      const {SqlCommandStore}=await import(${JSON.stringify(modules.commands)});
      const {SqlCommandPruner}=await import(${JSON.stringify(modules["command-prune"])});
      const {createPartition}=await import(${JSON.stringify(modules.partitions)});
      const store=await EngineStore.open({daemonDir:${JSON.stringify(join(root, "daemon"))},workerEntry:${JSON.stringify(resolve(import.meta.dirname, "../../dist/store/flusher-worker.js"))},flusherHooks:{manualTick:true}});
      const generation=store.transaction(()=>createPartition(store,'global'));
      const blobs=new BlobFiles(store),obligations=new Obligations(store);
      const {writeSync}=await import('node:fs');
      const files=new SqlTerminalFiles(store,obligations,{write(){writeSync(1,'terminal-kill-point');process.kill(process.pid,'SIGKILL');throw new Error('kill did not occur');}});
      const commands=new SqlCommandStore(store,blobs,generation,{isLive:()=>true,obligations,terminalFiles:files,pruner:new SqlCommandPruner(store,blobs)});
      commands.accept({id:'job',params:{mode:'agent'},idempotencyKey:'kill-key',clientId:'fixture'});
      commands.update('job',{state:'running',runId:'run',taskId:'task',runDir:${JSON.stringify(runDir)}});
      await commands.persistTerminal('job',${JSON.stringify(terminal())},${JSON.stringify(telemetry())}).completion;
      process.exit(19);
    `;
    const killed = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
      encoding: "utf8",
      timeout: 15000,
    });
    expect(killed.stdout, killed.stderr).toContain("terminal-kill-point");
    if (process.platform === "win32") expect(killed.status, killed.stderr).toBe(1);
    else expect(killed.signal, killed.stderr).toBe("SIGKILL");
    const f = await runtime(root);
    expect(f.commands.get("job")?.state).toBe("running");
    expect(f.obligations.get("terminal_files", "run")?.state).toBe("pending");
    expect((await f.obligations.completeOpen()).failed).toEqual([]);
    expect(readEvents(runDir).map((event) => event.type)).toEqual(["run.failed"]);
    expect((await f.commands.recoverDurableTerminal("job"))?.state).toBe("failed");
  });
});

describe("T-TRM-2 real SSE pending obligation", () => {
  it.each([0, 2])(
    "does not end with a terminal line while pending, including reconnect at %s",
    async (lastEventId) => {
      const f = await fixture();
      const event = terminal();
      runMutation(f.store, (tx) => {
        applyTerminalInTx(tx, f.generation.pid, event);
        f.obligations.create("terminal_files", "run", f.generation.pid, {});
      });
      appendLine(join(f.runDir, "events.jsonl"), JSON.stringify(event));
      const req = new EventEmitter(),
        res = Object.assign(new EventEmitter(), {
          chunks: [] as string[],
          ended: false,
          writeHead() {},
          write(value: string) {
            this.chunks.push(value);
            return true;
          },
          end() {
            this.ended = true;
          },
        });
      let wake: ((event: { run_id?: string }) => void) | undefined;
      const record = () => f.commands.get("job")!;
      const ctx: StreamEventsCtx = {
        readBatch: async (input) => readEventReplayBatch(input),
        findRun: async () => record(),
        json() {},
        opts: {
          daemon: { status: async () => record() },
          terminalFilesPending: (id) => f.files.pending(id),
          bus: {
            subscribe(fn) {
              wake = fn;
              return () => {
                wake = undefined;
              };
            },
          },
          pollMs: 100000,
          heartbeatMs: 100000,
        },
        sseClients: new Set(),
      };
      cleanup.push(() => {
        res.emit("close");
      });
      await streamRunEvents(ctx, "job", lastEventId, req as never, res as never);
      expect(res.ended).toBe(false);
      expect(res.chunks.join("")).not.toContain("event: end");
      expect(res.chunks.join("")).not.toContain("event: run.failed");
      await f.commands.recoverDurableTerminal("job");
      wake?.({ run_id: "run" });
      await vi.waitFor(() => expect(res.ended).toBe(true));
      expect(res.chunks.join("").match(/event: end/g)).toHaveLength(1);
      expect(res.chunks.join("").match(/event: run.failed/g)?.length ?? 0).toBe(
        lastEventId === 0 ? 1 : 0,
      );
    },
  );
});

describe("two terminal commits", () => {
  it.each(["live", "restart", "failed repair"])(
    "publishes once with an unreadable request after commit (%s)",
    async (path) => {
      const prompt = "p".repeat(100_000);
      const taskGroupId = "A27ABBCD-5CCD-4620-A225-BBD5ADB3A4FC";
      const f = await fixture(true, {
        prompt,
        scope: { kind: "project", root: "/project" },
        delegatedFromRunId: "parent",
        continueFrom: "prior-run",
        taskGroupId,
      });
      const original = f.commands.get("job")!;
      const links = (store: EngineStore) =>
        store
          .prepare(
            `SELECT params_sha,scope_root,thread_id,turn_id,delegated_from,continue_from,
                    task_group_id,i.request_digest FROM command c JOIN idempotency i
             ON i.pid=c.pid AND i.target_id=c.id AND i.owner='command' WHERE c.id='job'`,
          )
          .get();
      const before = links(f.store)!;
      expect(before).toMatchObject({
        scope_root: "/project",
        thread_id: f.threadId,
        delegated_from: "parent",
        continue_from: "prior-run",
        task_group_id: taskGroupId.toLowerCase(),
        request_digest: hashJson(original.params),
      });
      const read = BlobFiles.prototype.read;
      const event = terminal();
      f.log.dispose();
      if (path !== "live") {
        runMutation(f.store, (tx) => {
          applyTerminalInTx(tx, f.generation.pid, event);
          f.obligations.create("terminal_files", "run", f.generation.pid, {});
        });
      }
      const saved = path === "live" ? f.commands.persistTerminal("job", event, null) : null;
      expect(storedTerminal(f.store, "run")).toEqual(event);
      const fault = vi.spyOn(BlobFiles.prototype, "read").mockImplementation(function (
        this: BlobFiles,
        sha,
      ) {
        if (sha === before.params_sha)
          throw Object.assign(new Error("unreadable request"), { code: "EIO" });
        return read.call(this, sha);
      });
      if (saved) {
        if (saved.state === "pending") throw saved.error;
        await saved.completion;
        expect(commandRow(f.store, "job")!.state).toBe("failed");
        const patch = { result: { summary: "runner detail" } };
        await f.commands.stageUpdate("job", patch);
        f.commands.update("job", patch);
      } else if (path === "failed repair") {
        f.setFault("ENOSPC");
        await f.commands.recoverAfterStartup();
        expect(commandSummary(commandRow(f.store, "job")!)).toMatchObject({
          state: "interrupted",
          errorCode: "terminal_recovery_required",
          errorContext: { lifecycle: "failed", reason: "ENOSPC" },
        });
      }
      await f.store.close();
      const runner = vi.fn(async () => ({ lifecycle: "succeeded" }));
      for (const attempt of [1, 2]) {
        const store = await EngineStore.open({
          daemonDir: join(f.root, "daemon"),
          workerEntry: resolve(import.meta.dirname, "../../dist/store/flusher-worker.js"),
        });
        const graph = createSqlDaemonServices(store, { purgeFiles: async () => [] });
        const server = new DaemonServer({
          commands: graph.commands,
          runner,
          socketPath:
            process.platform === "win32" ? canonicalDefaultSocketPath() : join(f.root, "test.sock"),
          token: "fixture",
        });
        try {
          await expect(graph.recoverAfterStartup()).resolves.toMatchObject({ failed: [] });
          await server.start();
          const client = new DaemonLocalClient(() => server);
          const other = await client.enqueue(
            { prompt: "other" },
            { clientId: "test", idempotencyKey: String(attempt) },
          );
          await vi.waitFor(async () =>
            expect((await client.status(other.id)).state).toBe("succeeded"),
          );
          expect(runner).toHaveBeenCalledTimes(attempt);
          expect(links(store)).toEqual(before);
          expect((await client.list({ ids: ["job"] }))[0]).toMatchObject({
            state: "failed",
            promptPreview: prompt.slice(0, 240) + "...",
          });
          expect(graph.globalEvents.recordsInGroup("r:run:t", 0, ["run.event"])).toHaveLength(1);
          expect(readEvents(f.runDir).slice(1)).toEqual([event]);
          expect(() => graph.commands.current().get("job")).toThrow("unreadable request");
          if (attempt === 2) {
            fault.mockRestore();
            expect(graph.commands.current().get("job")).toMatchObject({
              params: original.params,
              state: "failed",
              result: { facts: facts().outcome },
            });
          }
        } finally {
          await server.stop();
          await graph.close();
          await store.close();
        }
      }
    },
  );

  it("rejects a stale export after publication even with the flusher parked", async () => {
    const f = await fixture(true);
    const id = f.threadId!;
    const stale = readThreadClosure(f.store, id)!.digest;
    await f.log.emitTerminal("run.failed", terminal().payload);
    expect(f.commands.get("job")?.state).toBe("failed");
    expect(f.obligations.get("terminal_files", "run")?.state).toBe("materialized");
    const closure = readThreadClosure(f.store, id)!;
    expect(closure.digest).not.toBe(stale);
    const request = {
      operationId: "stale",
      exportId: `sha256:${"e".repeat(64)}`,
      closureDigest: stale,
      contentDigest: `sha256:${"c".repeat(64)}`,
      laneDigest: `sha256:${"f".repeat(64)}`,
    };
    let refusal;
    try {
      acceptRetirement(f.threads, f.obligations, id, request, []);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({ code: "thread_export_stale", status: 409 });
    expect(closure.holds).toEqual([]);
    expect(f.threads.getThread(id)?.state).toBe("active");
    expect(f.obligations.get("terminal_files", "run")?.state).toBe("materialized");
    await pass(f.store);
    expect(readThreadClosure(f.store, id)!.digest).toBe(closure.digest);
  });

  it("fences new work on the first close while an admitted publisher retries and commits", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const f = await fixture(false, {}, () => gate);
    f.setFault("twice");
    const saved = f.commands.persistTerminal("job", terminal(), null);
    if (saved.state === "pending") throw saved.error;
    const first = f.store.close();
    const second = f.store.close();
    const extra = vi.fn(async () => {});
    try {
      expect.soft(second).toBe(first);
      expect.soft(() => f.store.prepare("SELECT 1")).toThrow(/closed/);
      expect.soft(() => f.store.publishTerminal("another", extra)).toThrow(/closed/);
      expect.soft(() => f.store.publishTerminal("run", extra)).toThrow(/closed/);
    } finally {
      release();
      await Promise.all([saved.completion, first, second]);
    }
    expect(extra).not.toHaveBeenCalled();
    expect(f.writes.filter((name) => name === "run_facts.yaml")).toHaveLength(3);
    const next = await runtime(f.root);
    expect(next.commands.get("job")?.state).toBe("failed");
    expect(next.files.pending("job")).toBe(false);
    expect(readEvents(f.runDir).at(-1)).toEqual(terminal());
  });

  it("recovers without rollback when onCommitted starts close synchronously", async () => {
    const f = await fixture();
    let closing: Promise<void> | undefined;
    f.log.setTerminalPersistence((event, t) =>
      f.commands.persistTerminal("job", event, t, () => {
        closing = f.store.close();
      }),
    );
    await expect(f.log.emitTerminal("run.failed", terminal().payload)).rejects.toMatchObject({
      code: "terminal_recovery_required",
    });
    expect(f.rollback).not.toHaveBeenCalled();
    expect(closing).toBeDefined();
    await closing;
    const next = await runtime(f.root);
    expect(next.files.pending("job")).toBe(true);
    expect(storedTerminal(next.store, "run")?.type).toBe("run.failed");
    expect((await next.obligations.completeOpen()).failed).toEqual([]);
    expect(next.commands.get("job")?.state).toBe("failed");
    expect(readEvents(f.runDir).map((event) => event.type)).toEqual(["run.created", "run.failed"]);
  });

  it("reports run_tree_unreadable before restart after publication and immediate repair both fail", async () => {
    const f = await fixture(true);
    f.setFault("ENOSPC");
    await expect(f.log.emitTerminal("run.failed", terminal().payload)).rejects.toMatchObject({
      code: "terminal_recovery_required",
    });
    expect(await f.commands.recoverDurableTerminal("job", "runner")).toMatchObject({
      state: "interrupted",
      errorCode: "terminal_recovery_required",
    });
    const id = f.threadId!;
    const closure = readThreadClosure(f.store, id)!;
    expect(closure.holds).toEqual([
      expect.objectContaining({ code: "run_tree_unreadable", subject: "run" }),
    ]);
    expect(() =>
      acceptRetirement(
        f.threads,
        f.obligations,
        id,
        {
          operationId: "before-restart",
          exportId: `sha256:${"e".repeat(64)}`,
          closureDigest: closure.digest,
          contentDigest: `sha256:${"c".repeat(64)}`,
          laneDigest: `sha256:${"f".repeat(64)}`,
        },
        [],
      ),
    ).toThrow(expect.objectContaining({ code: "thread_export_incomplete", status: 409 }));
    expect(f.threads.getThread(id)?.state).toBe("active");
    f.setFault(null);
    await f.commands.recoverDurableTerminal("job");
    expect(readThreadClosure(f.store, id)!.holds).toEqual([]);
  });

  it("keeps the writer open for a terminal publication already in flight at close", async () => {
    let enter!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => (enter = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const f = await fixture(false, {}, () => {
      enter();
      return gate;
    });
    const publication = f.log.emitTerminal("run.failed", terminal().payload);
    await started;
    const closing = f.store.close();
    release();
    const [, event] = await Promise.all([closing, publication]);
    expect(readEvents(f.runDir).at(-1)).toEqual(event);
    const reopened = await runtime(f.root);
    expect(reopened.commands.get("job")?.state).toBe("failed");
  });

  it("holds the thread until publication and protects the verdict through both obligation states", async () => {
    const f = await fixture(true);
    const notices = vi.fn();
    const saved = f.commands.persistTerminal("job", terminal(), null, notices);
    expect(notices).toHaveBeenCalledTimes(1);
    expect(storedTerminal(f.store, "run")).toEqual(terminal());
    expect(f.files.pending("job")).toBe(true);
    expect(f.commands.update("job", { state: "cancelled", finishedAt: TIME })).toMatchObject({
      state: "running",
    });
    expect(f.commands.get("job")?.result).toBeUndefined();
    f.commands.prune(["job"]);
    expect(f.commands.get("job")?.state).toBe("running");
    expect(readThreadClosure(f.store, f.threadId!)!.holds).toContainEqual(
      expect.objectContaining({
        code: "closure_not_quiescent",
        subject: "run",
        message: expect.stringContaining("awaits publication"),
      }),
    );
    if (saved.state !== "publishing") throw new Error("missing publication");
    await saved.completion;
    f.commands.prune(["job"]);
    expect(f.commands.get("job")?.state).toBe("failed");
    expect(storedTerminal(f.store, "run")).toEqual(terminal());
    expect(f.obligations.get("terminal_files", "run")?.state).toBe("materialized");
    expect(readThreadClosure(f.store, f.threadId!)!.holds).toEqual([]);
    await pass(f.store);
    expect(f.obligations.get("terminal_files", "run")).toBeUndefined();
    expect(readThreadClosure(f.store, f.threadId!)!.holds).toEqual([]);
  });

  it.each(["before", "decision", "receipt", "line", "materialized"] as const)(
    "recovers twice from %s",
    async (cut) => {
      const f = await fixture();
      const event = terminal();
      if (cut !== "before")
        runMutation(f.store, (tx) => {
          applyTerminalInTx(tx, f.generation.pid, event);
          f.obligations.create("terminal_files", "run", f.generation.pid, {});
        });
      if (["receipt", "line", "materialized"].includes(cut))
        writeFileSync(join(f.runDir, "final/run_facts.yaml"), JSON.stringify(facts()));
      if (["line", "materialized"].includes(cut))
        appendLine(join(f.runDir, "events.jsonl"), JSON.stringify(event));
      if (cut === "materialized") {
        await f.commands.recoverDurableTerminal("job");
        expect(f.obligations.open()[0]?.state).toBe("materialized");
      }
      f.log.dispose();
      await f.store.close();
      for (const pass of [1, 2]) {
        const reopened = await runtime(f.root);
        expect((await reopened.obligations.completeOpen()).failed).toEqual([]);
        await reopened.commands.recoverAfterStartup();
        const replay = reopened.commands.accept({
          id: "other",
          params: { mode: "agent", prompt: "fixture" },
          idempotencyKey: "key",
          clientId: "fixture",
        });
        expect(replay.reused).toBe(true);
        expect(replay.record.id).toBe("job");
        expect(replay.record.state).toBe(cut === "before" ? "interrupted" : "failed");
        const ledger = new SqlEventLedger(reopened.store, reopened.blobs, reopened.generation);
        expect(
          ledger
            .records(0, ["run.event"])
            .filter((row) => (row.payload as RunEvent).type === "run.failed"),
          String(pass),
        ).toHaveLength(cut === "before" ? 0 : 1);
        expect(readEvents(f.runDir).filter((x) => x.type === "run.failed")).toEqual(
          cut === "before" ? [] : [event],
        );
        await reopened.store.close();
      }
    },
  );

  it("settles once after two transient EIOs", async () => {
    const f = await fixture();
    f.setFault("twice");
    await f.log.emitTerminal("run.failed", terminal().payload);
    expect(f.log.terminalCommitted()).toBe(true);
    expect(f.commands.get("job")?.state).toBe("failed");
    expect(f.files.pending("run")).toBe(false);
    expect(readEvents(f.runDir).filter((x) => x.type === "run.failed")).toHaveLength(1);
  });
  it.each(["run", "final"])("publishes without recreating a removed %s directory", async (dir) => {
    const f = await fixture();
    const log = join(f.runDir, "events.jsonl");
    const original = readFileSync(log);
    await f.commands.stageTerminal("job", terminal(), null);
    const missing = dir === "run" ? f.runDir : join(f.runDir, "final");
    rmSync(missing, { recursive: true });
    const register = vi.spyOn(f.obligations, "registerEffect");
    const event = await f.log.emitTerminal("run.failed", terminal().payload);
    expect(f.writes).toEqual([]);
    expect(register).not.toHaveBeenCalled();
    expect(existsSync(missing)).toBe(false);
    if (dir === "final") expect(readFileSync(log)).toEqual(original);
    expect(storedTerminal(f.store, "run")).toEqual(event);
    expect(f.commands.get("job")).toMatchObject({
      state: "failed",
      result: { lifecycle: "failed", facts: facts().outcome },
    });
    expect(f.obligations.get("terminal_files", "run")?.state).toBe("materialized");
    await pass(f.store);
    expect(f.obligations.open()).toEqual([]);
  });

  it.each(["pending", "materialized"])(
    "recovers a %s obligation after the run directory was removed",
    async (state) => {
      const f = await fixture();
      const event = terminal();
      runMutation(f.store, (tx) => {
        applyTerminalInTx(tx, f.generation.pid, event);
        f.obligations.create("terminal_files", "run", f.generation.pid, {});
      });
      if (state === "materialized") await f.commands.recoverDurableTerminal("job");
      expect(f.obligations.get("terminal_files", "run")?.state).toBe(state);
      const prior = f.commands.get("job");
      expect(prior?.state).toBe(state === "pending" ? "running" : "failed");
      f.log.dispose();
      await f.store.close();
      rmSync(f.runDir, { recursive: true });
      const next = await runtime(f.root);
      const register = vi.spyOn(next.obligations, "registerEffect");
      const recovery = await next.obligations.completeOpen();
      await next.commands.recoverAfterStartup();
      const record = next.commands.get("job")!;
      expect(record).toMatchObject({
        state: "failed",
        result: { lifecycle: "failed", facts: facts().outcome },
      });
      expect(record.errorCode).toBeUndefined();
      if (state === "materialized") expect(record).toEqual(prior);
      expect(recovery.failed).toEqual([]);
      expect(register).not.toHaveBeenCalled();
      expect(existsSync(f.runDir)).toBe(false);
      const ledger = new SqlEventLedger(next.store, next.blobs, next.generation);
      expect(ledger.recordsInGroup("r:run:t", 0, ["run.event"])).toHaveLength(1);
      await pass(next.store);
      expect(next.obligations.open()).toEqual([]);
    },
  );

  it("reports ENOSPC and preserves the repair", async () => {
    const f = await fixture();
    const record = f.commands.get("job")!;
    f.setFault("ENOSPC");
    let thrown;
    try {
      await f.log.emitTerminal("run.failed", terminal().payload);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "terminal_recovery_required" });
    const observed = vi.spyOn(f.store.observations, "publish");
    const result = await settleJobError({
      thrown,
      record,
      aborted: false,
      commands: { findById: () => f.commands },
      update: (rec, patch) => f.commands.update(rec.id, patch),
    });
    expect(result).toMatchObject({
      state: "interrupted",
      errorCode: "terminal_recovery_required",
      errorContext: { runId: "run", lifecycle: "failed", reason: "ENOSPC" },
    });
    expect(observed).toHaveBeenCalledTimes(1);
    expect(f.files.pending("job")).toBe(true);
    f.commands.prune(["job"]);
    expect(storedTerminal(f.store, "run")?.type).toBe("run.failed");
    await f.store.close();
    const next = await runtime(f.root);
    expect((await next.obligations.completeOpen()).failed).toEqual([]);
    await next.commands.recoverAfterStartup();
    expect(next.commands.get("job")?.state).toBe("failed");
    expect(next.commands.get("job")?.errorCode).toBeUndefined();
  });
});

it("keeps a published result intact when restart repair fails and later succeeds", async () => {
  const f = await fixture(true);
  await f.log.emitTerminal("run.failed", terminal().payload);
  f.commands.update("job", {
    result: { summary: "runner detail", winner: "a01", usage: { tokens: 42 } },
  });
  const published = f.commands.get("job")!;
  expect(f.obligations.open()[0]?.state).toBe("materialized");
  const stream = "SELECT seq,type,group_key FROM event ORDER BY seq";
  const before = f.store.prepare(stream).all();
  f.log.dispose();
  await f.store.close();
  rmSync(join(f.runDir, "final/run_facts.yaml"));
  const next = await runtime(f.root, {
    write: async () => {
      throw new Error("ENOSPC");
    },
  });
  expect((await next.obligations.completeOpen()).failed).toEqual([
    { kind: "terminal_files", key: "run", error: "ENOSPC" },
  ]);
  await next.commands.recoverAfterStartup();
  expect(next.files.pending("run")).toBe(true);
  expect(next.commands.get("job")).toEqual(published);
  expect(readThreadClosure(next.store, f.threadId!)!.holds).toEqual([
    expect.objectContaining({ code: "run_tree_unreadable", subject: "run" }),
  ]);
  expect(next.store.prepare(stream).all()).toEqual(before);
  await next.store.close();
  const fixed = await runtime(f.root);
  expect((await fixed.obligations.completeOpen()).failed).toEqual([]);
  await fixed.commands.recoverAfterStartup();
  expect(fixed.commands.get("job")).toEqual(published);
  expect(readThreadClosure(fixed.store, f.threadId!)!.holds).toEqual([]);
  expect(fixed.store.prepare(stream).all()).toEqual(before);
  expect(JSON.parse(readFileSync(join(f.runDir, "final/run_facts.yaml"), "utf8"))).toEqual(facts());
  expect(readEvents(f.runDir).map((row) => row.type)).toEqual(["run.created", "run.failed"]);
  await pass(fixed.store);
  expect(fixed.obligations.open()).toEqual([]);
});

it("looks for missing publication obligations only among interrupted commands", async () => {
  const f = await fixture();
  const states = ["failed", "succeeded", "cancelled", "interrupted"];
  for (const state of states)
    f.store
      .prepare(
        `INSERT INTO command(id,pid,operation,state,created_at,summary,params_sha,kind,run_id,error)
       VALUES(?,?,'run.create',?,?,x'7b7d','sha','product',?,?)`,
      )
      .run(state, f.generation.pid, state, TIME, state, Buffer.from(JSON.stringify({ state })));

  // EXPLAIN prints the same state=? seek for one state and a whole IN list.
  // Count the actual error values SQLite has to fetch outside the index.
  const checked: string[] = [];
  f.store.db.function("json_valid", (error) => {
    checked.push(JSON.parse(String(error)).state);
    return 1;
  });
  const queries = vi.spyOn(f.store, "prepare");
  f.files.recoverMissingObligations();
  const [sql] = queries.mock.calls[0]!;
  const plan = f.store.prepare(`EXPLAIN QUERY PLAN ${sql}`).all();
  expect(plan.map((row) => row.detail).join("\n")).toContain(
    "SEARCH c USING INDEX command_list_state (state=?)",
  );
  expect(checked).toEqual(["interrupted"]);
});

function legacyControl(graph: ReturnType<typeof createSqlDaemonServices>, token: string) {
  return new DaemonControlApiServer({
    token,
    daemon: {
      list: async (query) => graph.commands.queries.publicList(query),
      status: async (id) => graph.commands.current().get(id)!,
      enqueue: vi.fn(),
      cancel: vi.fn(),
    },
    terminalFilesPending: (id) => graph.terminalFiles.pending(id),
  });
}

it("distinguishes publication failure from a real interruption in wait-many and task groups", async () => {
  const group = "11111111-1111-4111-8111-111111111111";
  const f = await fixture(true, { taskGroupId: group });
  f.log.dispose();
  const lifecycle = "interrupted";
  const outcome = makeOutcomeFacts(lifecycle, { reason: "context_capacity_exhausted" });
  const runFacts = { ...facts(), outcome, required_actions: requiredActionsFor(outcome, false) };
  const event = RunEvent.parse({
    ...terminal(),
    payload: { lifecycle, reason: outcome.reason, facts: outcome, run_facts: runFacts },
  });
  f.setFault("ENOSPC");
  const saved = f.commands.persistTerminal("job", event, null);
  if (saved.state === "pending") throw saved.error;
  await expect(saved.completion).rejects.toMatchObject({ code: "ENOSPC" });
  expect(await f.commands.recoverDurableTerminal("job", "runner")).toMatchObject({
    state: lifecycle,
    errorCode: "terminal_recovery_required",
  });
  await f.store.close();

  const next = await sqlFixture(f.root);
  cleanup.push(next.close);
  const token = "fixture";
  const control = new DaemonControlApiServer({
    token,
    daemon: { list: vi.fn(), status: vi.fn(), enqueue: vi.fn(), cancel: vi.fn() },
    ...sqlControlReadSources(
      () => next.graph,
      () => next.store.storeId,
    ),
  });
  const { host, port } = await control.start();
  cleanup.push(() => control.stop());
  const addr = { baseUrl: `http://${host}:${port}`, token };
  const read = async (path: string, legacy = false, body?: unknown) => {
    const init = body ? { method: "POST", body: JSON.stringify(body) } : {};
    const response = legacy
      ? await fetch(`${addr.baseUrl}/v2${path}`, {
          ...init,
          headers: { authorization: `Bearer ${token}`, "X-Claudexor-Protocol-Major": "3" },
        })
      : await controlApiFetch(addr, path, init);
    expect(response.status).toBe(200);
    return response.json();
  };
  const page = `/task-groups/${group}/runs`;
  const wait = "/runs/wait-many";
  const input = { targets: [{ runId: "job" }, { runId: "run" }], waitMs: 1000 };
  for (const legacy of [false, true]) {
    const row = {
      status: null,
      token: null,
      pending: null,
      problem: legacy ? "snapshot_unavailable" : "terminal_recovery_required",
    };
    expect.soft(await read(wait, legacy, input)).toEqual({
      wakeReason: "problems",
      attention: [],
      summaries: [row, row],
    });
    expect.soft(await read(page, legacy)).toMatchObject({ members: [{ observation: row }] });
  }
  expect.soft(await read(page + "?state=interrupted")).toMatchObject({ members: [] });
  expect(await next.graph.recoverAfterStartup()).toMatchObject({ failed: [] });
  const published = { status: lifecycle, pending: false, problem: null, token: expect.any(String) };
  expect(await read(wait, false, { targets: [{ runId: "job", seen: null }], waitMs: 0 })).toEqual({
    wakeReason: "attention",
    attention: [0],
    summaries: [published],
  });
  expect(await read(page + "?state=interrupted")).toMatchObject({
    members: [{ observation: published }],
  });
});

it("recovers a marked interrupted result without facts from the durable terminal", async () => {
  const f = await fixture();
  f.log.dispose();
  const lifecycle = "interrupted";
  const outcome = makeOutcomeFacts(lifecycle, { reason: "context_capacity_exhausted" });
  const runFacts = { ...facts(), outcome, required_actions: requiredActionsFor(outcome, false) };
  const event = RunEvent.parse({
    ...terminal(),
    payload: { lifecycle, reason: outcome.reason, facts: outcome, run_facts: runFacts },
  });
  const result = { lifecycle, runId: "run", taskId: "task", runDir: f.runDir };
  f.commands.update("job", { state: lifecycle, errorCode: "terminal_recovery_required", result });
  runMutation(f.store, (tx) => {
    setGlobalGenerationInTx(tx, f.generation.pid);
    applyTerminalInTx(tx, f.generation.pid, event);
    f.obligations.create("terminal_files", "run", f.generation.pid, {});
  });
  await f.store.close();

  const store = await EngineStore.open({
    daemonDir: join(f.root, "daemon"),
    workerEntry: resolve(import.meta.dirname, "../../dist/store/flusher-worker.js"),
  });
  cleanup.push(() => store.close());
  const graph = createSqlDaemonServices(store, { purgeFiles: async () => [] });
  cleanup.push(() => graph.close());
  expect.soft(await graph.recoverAfterStartup()).toMatchObject({
    completed: [{ kind: "terminal_files", key: "run" }],
    failed: [],
  });
  await store.flushed();
  await nextTurn();
  expect.soft(graph.obligations.open()).toEqual([]);
  const recovered = graph.commands.current().get("job")!;
  expect.soft(recovered.errorCode).toBeUndefined();
  expect.soft(recovered.result).toEqual({ ...result, facts: outcome });
  const control = legacyControl(graph, "fixture");
  const { host, port } = await control.start();
  cleanup.push(() => control.stop());
  const addr = { baseUrl: `http://${host}:${port}`, token: "fixture" };
  const detail = await controlApiFetch(addr, "/runs/run");
  expect(detail.status).toBe(200);
  expect(await detail.json()).toMatchObject({ summary: { state: lifecycle }, runFacts });
  expect(readEvents(f.runDir).slice(1)).toEqual([event]);
});

it.each(["failed", "succeeded", "cancelled", "interrupted"] as const)(
  "keeps a legacy %s result readable after the old engine retired its file obligation",
  async (state) => {
    const f = await fixture();
    runMutation(f.store, (tx) => setGlobalGenerationInTx(tx, f.generation.pid));
    f.log.dispose();
    const reasons = {
      failed: "harness_failed",
      cancelled: "user_cancelled",
      interrupted: "context_capacity_exhausted",
      succeeded: null,
    } as const;
    const outcome = makeOutcomeFacts(state, { reason: reasons[state] });
    const runFacts = { ...facts(), outcome, required_actions: requiredActionsFor(outcome, false) };
    const event = RunEvent.parse({
      ...terminal(),
      type: state === "succeeded" ? "run.completed" : "run.failed",
      payload: { lifecycle: state, reason: outcome.reason, facts: outcome, run_facts: runFacts },
    });
    const saved = f.commands.persistTerminal("job", event, null);
    if (saved.state === "pending") throw saved.error;
    await saved.completion;
    f.commands.update("job", { result: { summary: "runner detail", usage: { tokens: 42 } } });
    await pass(f.store);
    expect(f.obligations.open()).toEqual([]);
    const published = f.commands.get("job")!;
    // The old writer published first. A failed repair stamped both error
    // projections, and startup later fixed only the files.
    const previous = commandRow(f.store, "job")!;
    const marked = prepareCommandRow(
      { ...published, errorCode: "terminal_recovery_required", error: "EIO", errorStatus: 503 },
      { pid: previous.pid, live: true, operation: previous.operation, clientId: null, previous },
      (bytes) => f.blobs.prepareBody(bytes),
    );
    runMutation(f.store, (tx) => applyCommandInTx(tx, marked, "update"));
    const stream = "SELECT seq,type,group_key FROM event ORDER BY seq";
    const before = f.store.prepare(stream).all();
    if (state === "interrupted") {
      rmSync(join(f.runDir, "final/run_facts.yaml"));
      f.setFault("run_facts.yaml");
      f.files.recoverMissingObligations();
      const repairing = f.obligations.completeOpen();
      expect.soft(f.commands.get("job")).toEqual(published);
      expect.soft(commandSummary(commandRow(f.store, "job")!).errorCode).toBeUndefined();
      expect((await repairing).failed).toEqual([
        { kind: "terminal_files", key: "run", error: "EIO run_facts.yaml" },
      ]);
      expect(f.files.pending("job")).toBe(true);
      expect.soft(commandRow(f.store, "job")!.result_sha).toBe(previous.result_sha);
      expect.soft(f.commands.get("job")).toEqual(published);
      expect.soft(f.store.prepare(stream).all()).toEqual(before);
    }
    await f.store.close();

    // readToken() accepts only a canonical runtime root; the OS temp path may be an alias.
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", realpathSync.native(f.root));
    cleanup.push(() => {
      vi.unstubAllEnvs();
    });
    const dir = join(f.root, "daemon");
    const token = "fixture";
    writeFileSync(join(dir, "token"), token, { mode: 0o600 });
    for (const attempt of [1, 2]) {
      const store = await EngineStore.open({
        daemonDir: dir,
        workerEntry: resolve(import.meta.dirname, "../../dist/store/flusher-worker.js"),
      });
      const graph = createSqlDaemonServices(store, { purgeFiles: async () => [] });
      const { queries } = graph.commands;
      const control = legacyControl(graph, token);
      try {
        const completed =
          state === "interrupted" && attempt === 1 ? [{ kind: "terminal_files", key: "run" }] : [];
        expect(await graph.recoverAfterStartup()).toMatchObject({ completed, failed: [] });
        const { host, port } = await control.start();
        writeFileSync(join(dir, "control-api.json"), JSON.stringify({ host, port }));
        const addr = { baseUrl: `http://${host}:${port}`, token };
        const detail = await controlApiFetch(addr, "/runs/run");
        expect.soft(detail.status).toBe(200);
        expect
          .soft(await detail.json())
          .toMatchObject({ summary: { state }, runFacts: { outcome } });
        const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
        vi.spyOn(DaemonClient.prototype, "health").mockResolvedValue({ ok: true });
        vi.spyOn(DaemonClient.prototype, "status").mockImplementation(async (id) =>
          graph.commands.current().get(id)!,
        );
        await expect.soft(followCommand("job", true)).resolves.toBe(state === "succeeded" ? 0 : 1);
        expect
          .soft(stdout.mock.calls.map(([line]) => JSON.parse(String(line))).at(-1))
          .toEqual(event);
        stdout.mockRestore();
        const summary = queries.publicList({ ids: ["job"] })[0]!;
        expect.soft(settledForStop(summary)).toBe(state);
        expect.soft(continuationRefusal({ continueFrom: "run" }, [summary])).toBeNull();
        expect.soft(graph.commands.current().get("job"), String(attempt)).toEqual(published);
        expect(store.prepare(stream).all()).toEqual(before);
        expect(readEvents(f.runDir).slice(1)).toEqual([event]);
      } finally {
        await control.stop();
        await graph.close();
        await store.close();
      }
    }
  },
);

it("restores an interrupted publication after a legacy writer cleared only the file obligation", async () => {
  const f = await fixture();
  runMutation(f.store, (tx) => setGlobalGenerationInTx(tx, f.generation.pid));
  f.setFault("ENOSPC");
  await expect(f.log.emitTerminal("run.failed", terminal().payload)).rejects.toMatchObject({
    code: "terminal_recovery_required",
  });
  await expect(f.commands.recoverDurableTerminal("job")).rejects.toThrow("disk full");
  expect(f.commands.get("job")?.errorCode).toBe("terminal_recovery_required");
  const event = storedTerminal(f.store, "run")!;
  f.log.dispose();
  writeFileSync(join(f.runDir, "final/run_facts.yaml"), JSON.stringify(facts()));
  appendLine(join(f.runDir, "events.jsonl"), JSON.stringify(event));
  runMutation(f.store, (tx) =>
    tx.prepare("DELETE FROM effect_obligation WHERE kind='terminal_files' AND key='run'").run(),
  );
  await f.store.close();
  const store = await EngineStore.open({
    daemonDir: join(f.root, "daemon"),
    workerEntry: resolve(import.meta.dirname, "../../dist/store/flusher-worker.js"),
  });
  cleanup.push(() => store.close());
  const graph = createSqlDaemonServices(store, { purgeFiles: async () => [] });
  cleanup.push(() => graph.close());
  for (const attempt of [1, 2]) {
    expect((await graph.recoverAfterStartup()).failed).toEqual([]);
    const job = graph.commands.current().get("job")!;
    expect(job, String(attempt)).toMatchObject({
      state: "failed",
      result: { facts: facts().outcome },
    });
    expect(job.errorCode).toBeUndefined();
    expect(graph.globalEvents.recordsInGroup("r:run:t", 0, ["run.event"])).toHaveLength(1);
    expect(readEvents(f.runDir).filter((x) => x.type === "run.failed")).toEqual([event]);
  }
});

it.each(["missing", "torn"])(
  "keeps the %s terminal repairable across Stop after failed startup",
  async (tail) => {
    const f = await fixture();
    const path = join(f.runDir, "events.jsonl");
    const event = terminal();
    f.log.dispose();
    runMutation(f.store, (tx) => {
      applyTerminalInTx(tx, f.generation.pid, event);
      f.obligations.create("terminal_files", "run", f.generation.pid, {});
    });
    if (tail === "torn") writeFileSync(path, JSON.stringify(event).slice(0, 80), { flag: "a" });
    await f.store.close();

    let full = true;
    const next = await runtime(f.root, {
      write: async (target, input) => {
        if (full) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        await publishTerminalFile(target, input);
      },
    });
    expect((await next.obligations.completeOpen()).failed).toHaveLength(1);
    await next.commands.recoverAfterStartup();
    const record = next.commands.get("job")!;
    expect(record.errorCode).toBe("terminal_recovery_required");
    expect(next.files.pending("job")).toBe(true);
    full = false;
    const before = readFileSync(path, "utf8");
    const json = vi.fn();
    const cancel = vi.fn();
    const draft = {
      state: "held",
      hold: { code: "stop_requested" },
      draftId: "draft",
      revision: 1,
      predecessorJobId: "job",
      predecessorRunId: "run",
      predecessorResult: "/runs/run",
      dispatchedRevision: null,
      successorJobId: null,
      successorRunId: null,
    } as const;
    await handleRunControlRoute(
      {
        daemon: {
          enqueue: vi.fn(),
          list: vi.fn(),
          status: vi.fn(),
          cancel,
          deferredMessageStop: async () => ({ held: true, draft }),
        },
        terminalFilesPending: (id) => next.files.pending(id),
        findRun: async () => record,
        delegatedDescendants: async () => [],
        readBody: async () => ({ control: { kind: "cancel" } }),
        json,
        requestError: (_res, err) => {
          throw err;
        },
      },
      "POST",
      "/runs/run/control",
      {} as never,
      {} as never,
    );
    expect(cancel).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith(
      expect.anything(),
      200,
      expect.objectContaining({ deferredMessage: draft }),
    );
    expect.soft(readFileSync(path, "utf8")).toBe(before);
    await next.store.close();
    const fixed = await runtime(f.root);
    expect((await fixed.obligations.completeOpen()).failed).toEqual([]);
    await fixed.commands.recoverAfterStartup();
    expect(fixed.commands.get("job")?.result).toMatchObject({ facts: facts().outcome });
    expect(readEvents(f.runDir).slice(1)).toEqual([event]);
  },
);

it.each(["legacy", "current"])(
  "keeps one scoped terminal for a materialized obligation (%s)",
  async (writer) => {
    const f = await fixture();
    const event = terminal();
    f.log.dispose();
    runMutation(f.store, (tx) => {
      applyTerminalInTx(tx, f.generation.pid, event);
      f.obligations.create("terminal_files", "run", f.generation.pid, {});
    });
    expect(f.commands.get("job")?.state).toBe("running");
    // Older startup materialized files, then recovered the running command
    // with just command.updated. Its flusher has not yet retired the row.
    writeFileSync(join(f.runDir, "final/run_facts.yaml"), JSON.stringify(facts(), null, 2) + "\n");
    appendLine(join(f.runDir, "events.jsonl"), JSON.stringify(event));
    f.obligations.materialize("terminal_files", "run");
    if (writer === "legacy") f.commands.update("job", { state: "failed" });
    else await f.commands.recoverDurableTerminal("job");
    const published = f.commands.get("job");
    expect(published?.state).toBe("failed");
    const stream = (store: EngineStore) =>
      store
        .prepare("SELECT seq FROM event WHERE pid=? AND group_key='r:run:t'")
        .all(f.generation.pid);
    expect(stream(f.store)).toHaveLength(writer === "legacy" ? 0 : 1);
    await f.store.close();

    let first;
    for (const pass of [1, 2]) {
      const reopened = await runtime(f.root);
      expect((await reopened.obligations.completeOpen()).failed).toEqual([]);
      await reopened.commands.recoverAfterStartup();
      expect(reopened.commands.get("job")).toEqual(published);
      const rows = stream(reopened.store);
      if (pass === 1) first = rows;
      expect(rows).toHaveLength(1);
      expect(rows).toEqual(first);
      expect(readEvents(f.runDir).slice(1)).toEqual([event]);
      await reopened.store.close();
    }
  },
);
