import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
vi.mock("@claudexor/schema", () => import("../../schema/src/index.js"));
vi.mock("@claudexor/daemon", () => import("./index.js"));
import {
  CapturedRunStart,
  ControlRunStartRequest,
  RunFacts,
  RunProcessScopeOutcome,
  SCHEMA_VERSION,
  makeOutcomeFacts,
  requiredActionsFor,
  needsOperatorAttention,
  type DeferredMessageReceipt,
} from "@claudexor/schema";
import { reapScopeMembers } from "@claudexor/core";
import { sqlFixture } from "./store/test-support/sql-fixture.js";
import { DaemonServer, type RunContext } from "./server.js";
import { deadlineOptions } from "./test-support/run-deadline-daemon.js";
import { frozenClock, type Clock } from "./test-support/run-deadline-faults.js";
import { DeferredMessages } from "./deferred-messages.js";
import { SqlCommandStore } from "./store/commands.js";
import { SqlDeferredMessages } from "./store/deferred-messages.js";
import { StoreCorruptError, StoreFullError } from "./store/errors.js";
import { DaemonLocalClient } from "./daemon-local-client.js";
import { DaemonControlApiServer } from "../../control-api/src/daemon-server.js";
import { EventLog } from "../../event-log/dist/index.js";
import { afterEachClosed } from "../../cli/src/test-support/after-each-closed.js";
import {
  DaemonRuntimeShutdown,
  productionDaemonStop,
} from "../../cli/src/daemon-runtime-shutdown.js";

const SCOPE_MARKER = "CLAUDEXOR_SCOPE_0123456789abcdef0123456789abcdef";
const REPLACEMENT_TARGET = {
  version: "1.2.3",
  buildSha: "a".repeat(40),
  leaseOwner: { pid: 4242, token: "runtime-lease" },
};
const cleanups: Array<() => void | Promise<void>> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
  return () => {
    for (const remove of ownedRemovals) remove();
  };
});
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function fixture(
  mode: "ask" | "agent" = "ask",
  options: {
    deadlineClock?: Clock;
    custody?: boolean;
    failure?: boolean;
    outcome?: Record<string, unknown>;
    scope?: RunProcessScopeOutcome;
    maxConcurrent?: number;
    replacement?: () => Promise<void>;
  } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cx-deferred-integration-")));
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  const sql = await sqlFixture(root);
  cleanups.push(() => sql.close());
  const done = barrier(),
    started: Array<{ params: any; ctx: RunContext }> = [];
  let predecessor = "";
  const capture = vi.fn(async (record, input) =>
    CapturedRunStart.parse({
      ...(record.params as object),
      // Continuations inherit the deadline through the scheduler's predecessor record.
      ...(options.deadlineClock ? { deadline: undefined } : {}),
      ...input.controls,
      continueFrom: record.runId ?? record.id,
      prompt: input.prompt,
      attachments: input.attachments,
    }),
  );
  const validate = vi.fn(async () => {});
  const daemon = new DaemonServer({
    socketPath: join(root, "unused.sock"),
    token: "test",
    commands: sql.graph.commands,
    maxConcurrent: options.maxConcurrent ?? 2,
    ...(options.deadlineClock
      ? { runDeadlines: deadlineOptions(root, options.deadlineClock) }
      : {}),
    deferredStart: () => ({ capture, validate }),
    ...(options.replacement
      ? {
          runtimeIdentity: REPLACEMENT_TARGET,
          runtimeLeaseOwner: REPLACEMENT_TARGET.leaseOwner,
          onRuntimeReplacementRequested: options.replacement,
        }
      : {}),
    runner: async (params, ctx) => {
      started.push({ params, ctx });
      const runDir = join(root, ctx.jobId);
      mkdirSync(join(runDir, "final"), { recursive: true });
      const runId = `run-${ctx.jobId}`,
        taskId = `task-${ctx.jobId}`;
      ctx.onRunStart({ runId, taskId, runDir });
      if (!predecessor) {
        predecessor = ctx.jobId;
        await Promise.race([
          done.promise,
          new Promise<void>((r) => ctx.signal.addEventListener("abort", () => r(), { once: true })),
        ]);
      } else {
        await new Promise<void>((r) =>
          ctx.signal.addEventListener("abort", () => r(), { once: true }),
        );
        return { lifecycle: "cancelled" };
      }
      const lifecycle = options.failure ? "failed" : "succeeded";
      const facts = RunFacts.parse({
        schema_version: SCHEMA_VERSION,
        run_id: runId,
        task_id: taskId,
        mode,
        outcome: {
          ...makeOutcomeFacts(lifecycle),
          review_requested: false,
          work_state: { state: "completed", source: "constrained" },
          ...options.outcome,
        },
        deliverable: { present: true, kind: "answer", path: "final/answer.md" },
        presentation: { state: "ready", primary: { kind: "answer", path: "final/answer.md" } },
        participants: { planners: 0, attempts: [] },
        gates: {
          configured: false,
          required: 0,
          total: 0,
          executed: false,
          state: "not_configured",
        },
        review: { state: "not_run", blockers: 0, blocker_ids: [] },
        apply: { eligibility: null },
        required_actions: [],
        generated_at: new Date().toISOString(),
      });
      facts.required_actions = requiredActionsFor(
        facts.outcome,
        facts.apply.operator_decision_present,
      );
      if (options.custody !== false)
        writeFileSync(
          join(runDir, "final/process_scope.yaml"),
          JSON.stringify(
            options.scope ??
              RunProcessScopeOutcome.parse({
                marker: SCOPE_MARKER,
                coverage: "marker+capture",
                census: "ok",
                settled: true,
                incomplete: false,
                survivors: [],
                unreadable: [],
                completeness: "not_provable",
              }),
          ),
        );
      const type =
        lifecycle !== "succeeded"
          ? "run.failed"
          : needsOperatorAttention(facts.outcome, false)
            ? "run.blocked"
            : "run.completed";
      // Share the control API's writer. A Stop audit may already own seq 1,
      // and later audits must respect the terminal publication fence.
      const log = new EventLog(join(runDir, "events.jsonl"), runId, taskId);
      log.setTerminalPersistence((event, telemetry) =>
        sql.graph.commands.persistTerminal(ctx.jobId, event, telemetry, () =>
          ctx.deadlineScope?.terminalCommitted(),
        ),
      );
      await log.emitTerminal(type, {
        run_facts: facts,
        facts: facts.outcome,
        lifecycle,
        reason: facts.outcome.reason,
      });
      return sql.graph.commands.findById(ctx.jobId)!.get(ctx.jobId)!.result;
    },
  });
  cleanups.push(() => daemon.stop());
  if (options.deadlineClock) await daemon.deadlines.startup();
  const request = ControlRunStartRequest.parse({
    ...(options.deadlineClock ? { deadline: { at: options.deadlineClock.iso(60_000) } } : {}),
    mode,
    prompt: "first",
    execution:
      mode === "agent"
        ? { isolation: "live", delegated: true, workspaceRoot: root }
        : { isolation: "envelope" },
  });
  const initial = (await daemon.dispatch("claudexor.enqueue", {
    request,
    clientId: "test",
    idempotencyKey: "predecessor",
  })) as { id: string };
  const input = {
    request: { action: "create", predecessorId: initial.id, prompt: "verify", attachments: [] },
    idempotencyKey: "draft",
  };
  const mutate = (raw: unknown) =>
    daemon.dispatch("claudexor.deferredMessage", raw) as Promise<DeferredMessageReceipt>;
  const create = () => mutate(input);
  const read = (id: string) => sql.graph.commands.deferredFor(id)!.get(id)!;
  return {
    root,
    sql,
    daemon,
    done,
    started,
    capture,
    validate,
    initial,
    input,
    mutate,
    create,
    read,
  };
}

describe("deferred promotion in the existing daemon queue", () => {
  it.each(["agent", "ask"] as const)(
    "releases %s custody before accepting and launching exactly one ordinary successor",
    async (mode) => {
      const f = await fixture(mode);
      const first = await f.create();
      expect(first.draft.state).toBe("waiting");
      expect(f.started).toHaveLength(1);
      expect(f.validate).not.toHaveBeenCalled();
      await expect(
        f.daemon.dispatch("claudexor.enqueue", {
          request: { ...f.started[0]!.params, continueFrom: f.initial.id },
          idempotencyKey: "overtake",
        }),
      ).rejects.toMatchObject({ code: "continuation_reserved" });
      f.done.release();
      await vi.waitFor(() => expect(f.read(first.draft.draftId).state).toBe("dispatched"));
      expect(f.started).toHaveLength(2);
      const successor = f.read(first.draft.draftId).successorJobId;
      expect(f.started[1]).toMatchObject({
        ctx: { jobId: successor },
        params: { prompt: "verify", continueFrom: `run-${f.initial.id}`, mode },
      });
      f.validate.mockRejectedValue(new Error("revoked"));
      expect(await f.create()).toMatchObject({
        appliedRevision: 1,
        draft: { state: "dispatched", successorJobId: successor },
      });
      expect(f.capture).toHaveBeenCalledTimes(1);
      expect(f.started).toHaveLength(2);
    },
  );
  it("accepts a deferred successor but never launches it if the inherited deadline elapsed during validation", async () => {
    const time = frozenClock();
    const at = time.iso(60_000);
    const f = await fixture("ask", { deadlineClock: time });
    const { draft } = await f.create();
    f.validate.mockImplementation(async () => time.advance(61_000));
    f.done.release();
    await vi.waitFor(() => expect(f.read(draft.draftId).state).not.toBe("waiting"));
    const dispatched = f.read(draft.draftId);
    expect(dispatched.state).toBe("dispatched");
    const id = dispatched.successorJobId!;
    const client = new DaemonLocalClient(() => f.daemon);
    expect(await client.runDeadline(f.initial.id, { action: "read" })).toMatchObject({
      at,
      state: "closed",
    });
    await vi.waitFor(async () => expect((await client.status(id)).state).not.toBe("queued"));
    expect(await client.status(id)).toMatchObject({
      state: "cancelled",
      errorCode: "run_deadline_expired",
      errorStatus: 409,
      errorRetryable: false,
    });
    expect(await client.runDeadline(id, { action: "read" })).toMatchObject({
      at,
      state: "expired",
      successorOf: f.initial.id,
    });
    expect(f.started).toHaveLength(1);
  });

  it("stays waiting for native retry-shaped progress, then holds an actual failure", async () => {
    const f = await fixture("ask", { failure: true });
    const draft = (await f.create()).draft;
    sqlRetryEvent(f);
    expect(f.read(draft.draftId).state).toBe("waiting");
    f.done.release();
    await vi.waitFor(() => expect(f.read(draft.draftId).hold?.code).toBe("predecessor_failed"));
    expect(f.started).toHaveLength(1);
  });
  it.each([
    [
      {
        outcome: {
          reason: "input_required",
          work_state: {
            state: "needs_input",
            source: "constrained",
            required_inputs: [{ kind: "decision", locator: null, description: "choose target" }],
          },
        },
      },
      "predecessor_needs_input",
    ],
    [{ outcome: { checks: "failed", reason: "checks_failed" } }, "predecessor_checks_failed"],
  ] as const)("holds incompatible evidence %j", async (options, code) => {
    const f = await fixture("ask", options);
    const draft = (await f.create()).draft;
    f.done.release();
    await vi.waitFor(() => {
      const record = f.sql.graph.commands.findById(f.initial.id)!.get(f.initial.id)!;
      expect(f.read(draft.draftId).hold?.code, JSON.stringify(record)).toBe(code);
    });
    expect(f.started).toHaveLength(1);
  });
  it("holds every draft where the platform has no process census (the win32 reap)", async () => {
    const reap = await reapScopeMembers({ marker: SCOPE_MARKER, platform: "win32" });
    expect(reap).toMatchObject({ census: "unsupported", coverage: "tree_only", settled: false });
    const f = await fixture("ask", {
      scope: RunProcessScopeOutcome.parse({
        marker: SCOPE_MARKER,
        coverage: reap.coverage,
        census: reap.census,
        settled: reap.settled,
        incomplete: reap.incomplete,
        completeness: reap.completeness,
        completeness_reason: reap.completenessReason,
      }),
    });
    const draft = (await f.create()).draft;
    f.done.release();
    await vi.waitFor(() => expect(f.read(draft.draftId).hold?.code).toBe("settlement_unknown"));
    expect(f.validate).not.toHaveBeenCalled();
    expect(f.started).toHaveLength(1);
  });
  describe("a later settlement of the predecessor's scope (#613)", () => {
    const writeLater = (runDir: string, settled: boolean) =>
      writeFileSync(
        join(runDir, "final/process_scope_later.yaml"),
        JSON.stringify({
          attempt: 1,
          at: new Date().toISOString(),
          outcome: RunProcessScopeOutcome.parse({
            marker: SCOPE_MARKER,
            coverage: "marker+capture",
            census: "ok",
            settled,
            incomplete: !settled,
            survivors: [],
            unreadable: [],
            completeness: "not_provable",
          }),
        }),
      );
    async function custodyHeld() {
      const f = await fixture("ask", { custody: false });
      const draft = (await f.create()).draft;
      f.done.release();
      await vi.waitFor(() => expect(f.read(draft.draftId).state).not.toBe("waiting"));
      const record = f.sql.graph.commands.findById(f.initial.id)!.get(f.initial.id)!;
      expect(f.read(draft.draftId).hold?.code, JSON.stringify(record)).toBe("settlement_unknown");
      expect(f.started).toHaveLength(1);
      const runDir = join(f.root, f.initial.id);
      expect(existsSync(join(runDir, "final/process_scope.yaml"))).toBe(false);
      return { f, draft, runDir };
    }

    it("returns the unchanged draft visibly once its scope is proved empty", async () => {
      const { f, draft, runDir } = await custodyHeld();
      writeLater(runDir, false);
      await f.daemon.deferred.processScopeSettled(f.initial.id);
      expect(f.read(draft.draftId).state).toBe("held");
      writeLater(runDir, true);
      await f.daemon.deferred.processScopeSettled(f.initial.id);
      await vi.waitFor(() => expect(f.read(draft.draftId).state).toBe("dispatched"));
      expect(f.read(draft.draftId).resumed).toMatchObject({
        from: { code: "settlement_unknown" },
        reason: "process_scope_settled",
      });
      expect(f.validate).toHaveBeenCalledTimes(1);
      expect(f.started).toHaveLength(2);
    });

    it("never returns a replaced revision", async () => {
      const { f, draft, runDir } = await custodyHeld();
      await f.mutate({
        request: {
          action: "replace",
          draftId: draft.draftId,
          expectedRevision: draft.revision,
          prompt: "edited",
          attachments: [],
        },
        idempotencyKey: "edit",
      });
      writeLater(runDir, true);
      await f.daemon.deferred.processScopeSettled(f.initial.id);
      expect(f.read(draft.draftId)).toMatchObject({
        state: "held",
        revision: draft.revision + 1,
        hold: { code: "settlement_unknown" },
      });
      expect(f.started).toHaveLength(1);
    });

    it("keeps a Stop's hold: a Stop turns the custody hold into its own", async () => {
      const { f, draft, runDir } = await custodyHeld();
      // The Stop's effect is reported as its own hold, never as "nothing to stop".
      expect(f.daemon.deferred.stop(f.initial.id)).toMatchObject({
        held: true,
        draft: { draftId: draft.draftId, state: "held", hold: { code: "stop_requested" } },
      });
      expect(f.read(draft.draftId).hold?.code).toBe("stop_requested");
      writeLater(runDir, true);
      await f.daemon.deferred.processScopeSettled(f.initial.id);
      expect(f.read(draft.draftId).state).toBe("held");
      expect(f.read(draft.draftId).resumed).toBeUndefined();
      expect(f.started).toHaveLength(1);
    });
  });
  it("reuses the freed slot while the next message's dispatch validation is pending", async () => {
    const f = await fixture("ask", { maxConcurrent: 1 });
    const other = (await f.daemon.dispatch("claudexor.enqueue", {
      request: ControlRunStartRequest.parse({ mode: "ask", prompt: "unrelated" }),
      clientId: "test",
      idempotencyKey: "unrelated",
    })) as { id: string };
    const draft = (await f.create()).draft;
    const preflight = barrier();
    cleanups.push(preflight.release);
    f.validate.mockImplementation(async () => preflight.promise);
    f.done.release();
    await vi.waitFor(() => expect(f.validate).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(f.started.map((s) => s.ctx.jobId)).toEqual([f.initial.id, other.id]),
    );
    expect(f.read(draft.draftId).state).toBe("waiting");
    preflight.release();
    await vi.waitFor(() => expect(f.read(draft.draftId).state).toBe("dispatched"));
    const successor = f.read(draft.draftId).successorJobId!;
    expect(f.sql.graph.commands.queries.select({ ids: [successor] })[0]?.state).toBe("queued");
    await f.daemon.dispatch("claudexor.cancel", { id: other.id });
    await vi.waitFor(() =>
      expect(f.started.map((s) => s.ctx.jobId)).toEqual([f.initial.id, other.id, successor]),
    );
    expect(f.started[2]!.params.prompt).toBe("verify");
  });
  it("holds current admission refusal and never rearms on edit or readiness return", async () => {
    const f = await fixture();
    const draft = (await f.create()).draft;
    f.validate.mockRejectedValue(
      Object.assign(new Error("profile revoked"), { code: "profile_unavailable", status: 403 }),
    );
    f.done.release();
    await vi.waitFor(() => expect(f.read(draft.draftId).hold?.code).toBe("admission_refused"));
    f.validate.mockResolvedValue();
    expect(
      await f.mutate({
        request: {
          action: "replace",
          draftId: draft.draftId,
          expectedRevision: 1,
          prompt: "edited",
          attachments: [],
        },
        idempotencyKey: "edit",
      }),
    ).toMatchObject({ draft: { state: "held", revision: 2 } });
    expect(f.started).toHaveLength(1);
    expect(f.capture).toHaveBeenCalledTimes(1);
  });
  it.each(["replace", "clear", "stop", "shutdown"] as const)(
    "fences %s racing asynchronous dispatch preflight",
    async (action) => {
      const f = await fixture();
      const draft = (await f.create()).draft;
      const preflight = barrier();
      cleanups.push(preflight.release);
      f.validate.mockImplementation(async () => preflight.promise);
      f.done.release();
      await vi.waitFor(() => expect(f.validate).toHaveBeenCalled());
      let edit: Promise<unknown> | undefined;
      if (action === "replace")
        edit = f.mutate({
          request: {
            action,
            draftId: draft.draftId,
            expectedRevision: 1,
            prompt: "latest",
            attachments: [],
          },
          idempotencyKey: action,
        });
      if (action === "clear")
        await f.mutate({
          request: { action, draftId: draft.draftId, expectedRevision: 1 },
          idempotencyKey: action,
        });
      if (action === "stop") await f.daemon.dispatch("claudexor.cancel", { id: f.initial.id });
      const stopping = action === "shutdown" ? f.daemon.stop() : undefined;
      preflight.release();
      await edit;
      await stopping;
      await vi.waitFor(() =>
        expect(f.read(draft.draftId).state).toBe(
          action === "replace" ? "dispatched" : action === "clear" ? "cleared" : "held",
        ),
      );
      expect(f.started).toHaveLength(action === "replace" ? 2 : 1);
      if (action === "replace") expect(f.started[1]!.params.prompt).toBe("latest");
    },
  );
  it("publishes the same committed receipt after an acceptance notification throws", async () => {
    const f = await fixture();
    const draft = (await f.create()).draft;
    const lost = vi.fn(() => {
      throw new Error("lost notification");
    });
    const original = SqlCommandStore.prototype.acceptInTx;
    const accepts = vi.spyOn(SqlCommandStore.prototype, "acceptInTx").mockImplementation(function (
      this: SqlCommandStore,
      ...args
    ) {
      const accepted = original.apply(this, args);
      args[0].changes.afterCommit(lost);
      return accepted;
    });
    f.done.release();
    await vi.waitFor(() => expect(f.read(draft.draftId).state).toBe("dispatched"));
    await f.daemon.deferred.drained();
    expect(lost).toHaveBeenCalledOnce();
    expect(accepts.mock.calls[0]?.[2]).toEqual({ owner: "deferred_message", id: draft.draftId });
    expect(f.started).toHaveLength(2);
    expect(f.read(draft.draftId).successorJobId).toBe(f.started[1]!.ctx.jobId);
    expect((await f.create()).draft.successorJobId).toBe(f.started[1]!.ctx.jobId);
  });
  it("refuses raw Delegate/belt/child mutations and caller-owned snapshot injection before capture", async () => {
    const f = await fixture();
    for (const extra of [
      { beltContext: true },
      { delegatedFromRunId: "parent" },
      { operation: "delegated-run" },
    ])
      await expect(f.mutate({ ...f.input, ...extra })).rejects.toMatchObject({
        code: "delegation_forbidden",
        status: 403,
      });
    for (const method of ["claudexor.deferredMessageRead", "claudexor.deferredMessageProjection"])
      await expect(
        f.daemon.dispatch(method, {
          draftId: "unknown",
          predecessorId: f.initial.id,
          beltContext: true,
        }),
      ).rejects.toMatchObject({ code: "delegation_forbidden", status: 403 });
    const child = { ...f.started[0]!.params, delegatedFromRunId: "parent" };
    f.sql.graph.commands
      .forRequest(child)
      .accept({ id: "child", params: child, clientId: "fixture", idempotencyKey: "child" });
    await expect(
      f.mutate({ ...f.input, request: { ...f.input.request, predecessorId: "child" } }),
    ).rejects.toMatchObject({ code: "delegation_forbidden" });
    await expect(
      f.daemon.dispatch("claudexor.enqueue", {
        request: { ...f.started[0]!.params, deferredDefaults: {} },
        idempotencyKey: "injection",
      }),
    ).rejects.toMatchObject({ code: "server_owned_field" });
    expect(f.capture).not.toHaveBeenCalled();
    expect(f.sql.store.prepare("SELECT count(*) n FROM deferred_message").get()).toEqual({ n: 0 });
  });
  it("keeps credential-shaped draft text exactly through create and replace (INV-146)", async () => {
    const f = await fixture();
    const prompt = "api_key=sk-" + "abcdefghijklmnopqrstuvwxyz0123456789";
    const created = await f.mutate({ ...f.input, request: { ...f.input.request, prompt } });
    expect(f.read(created.draft.draftId).prompt).toBe(prompt);
    const replaced = `${prompt} (revised)`;
    await f.mutate({
      request: {
        action: "replace",
        draftId: created.draft.draftId,
        expectedRevision: created.draft.revision,
        prompt: replaced,
        attachments: [],
      },
      idempotencyKey: "secret",
    });
    expect(f.read(created.draft.draftId).prompt).toBe(replaced);
  });
  it("enforces the same operator boundary over real HTTP and projects addressed detail without bodies in collections", async () => {
    const f = await fixture();
    const control = new DaemonControlApiServer({
      token: "fixture",
      daemon: new DaemonLocalClient(() => f.daemon),
    });
    const { host, port } = await control.start();
    cleanups.push(() => control.stop());
    const http = async (path: string, body?: unknown, key = "http") => {
      const response = await fetch(`http://${host}:${port}/v2${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: "Bearer fixture",
          "x-claudexor-protocol-major": "3",
          "content-type": "application/json",
          "idempotency-key": key,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as any };
    };
    for (const extra of [{ beltContext: true }, { delegatedFromRunId: "parent" }]) {
      const refused = await http("/runs/next-message", { ...f.input.request, ...extra });
      expect(refused).toMatchObject({ status: 403, body: { code: "delegation_forbidden" } });
    }
    const child = { ...f.started[0]!.params, delegatedFromRunId: "parent" };
    f.sql.graph.commands
      .forRequest(child)
      .accept({ id: "child", params: child, clientId: "fixture", idempotencyKey: "child" });
    expect(
      await http(
        "/runs/next-message",
        { ...f.input.request, predecessorId: "child" },
        "child-draft",
      ),
    ).toMatchObject({ status: 403, body: { code: "delegation_forbidden" } });
    expect(f.capture).not.toHaveBeenCalled();
    const accepted = await http("/runs/next-message", f.input.request);
    expect(accepted).toMatchObject({
      status: 200,
      body: { appliedRevision: 1, draft: { state: "waiting" } },
    });
    const id = accepted.body.draft.draftId;
    expect(
      await http("/runs", { continueFrom: f.initial.id, prompt: "overtake" }, "http-overtake"),
    ).toMatchObject({
      status: 409,
      body: { code: "continuation_reserved", context: { draftId: id } },
    });
    expect(await http(`/runs/next-message/${id}`)).toMatchObject({
      status: 200,
      body: { prompt: "verify", capturedStart: { continueFrom: `run-${f.initial.id}` } },
    });
    expect(await http(`/runs/${f.initial.id}`)).toMatchObject({
      status: 200,
      body: { deferredMessage: { draftId: id, state: "waiting" } },
    });
    const collection = await http("/runs");
    expect(collection.status).toBe(200);
    expect(collection.body.runs).toContainEqual(expect.objectContaining({ jobId: f.initial.id }));
    expect(JSON.stringify(collection.body)).not.toContain('"verify"');
    expect(JSON.stringify(collection.body)).not.toContain('"capturedStart"');
    f.capture.mockRejectedValue(new Error("capture revoked"));
    expect(await http("/runs/next-message", f.input.request)).toEqual(accepted);
    expect(f.capture).toHaveBeenCalledTimes(1);
  });
  it("recovers held startup state without read-triggered launch", async () => {
    const f = await fixture();
    const draft = (await f.create()).draft;
    f.sql.graph.commands.deferredFor(draft.draftId)!.recoverAfterStartup();
    f.done.release();
    await vi.waitFor(() =>
      expect(f.sql.graph.commands.queries.select({ ids: [f.initial.id] })[0]?.state).toBe(
        "succeeded",
      ),
    );
    const publish = vi.fn();
    const afterRestart = new DeferredMessages({
      commands: f.sql.graph.commands,
      preparation: () => ({ capture: f.capture, validate: f.validate }),
      active: () => false,
      stopped: () => false,
      publish,
    });
    expect(afterRestart.read(draft.draftId)).toMatchObject({
      state: "held",
      hold: { code: "restart_requires_controller" },
    });
    await afterRestart.settled(f.initial.id);
    expect(publish).not.toHaveBeenCalled();
    expect(f.validate).not.toHaveBeenCalled();
    expect(f.read(draft.draftId)).toMatchObject({
      state: "held",
      hold: { code: "restart_requires_controller" },
      successorJobId: null,
    });
    expect(f.sql.records().map((row) => row.id)).toEqual([f.initial.id]);
    expect(f.started).toHaveLength(1);
  });
});

describe("public Stop of a predecessor with a next message", () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  // The real HTTP control route, not the raw daemon cancel RPC.
  async function publicStop(f: Fixture, daemon = new DaemonLocalClient(() => f.daemon)) {
    const control = new DaemonControlApiServer({
      token: "fixture",
      daemon,
      terminalFilesPending: (id) => f.sql.graph.terminalFiles.pending(id),
    });
    const { host, port } = await control.start();
    cleanups.push(() => control.stop());
    return async (id: string) => {
      const response = await fetch(`http://${host}:${port}/v2/runs/${id}/control`, {
        method: "POST",
        headers: {
          authorization: "Bearer fixture",
          "x-claudexor-protocol-major": "3",
          "content-type": "application/json",
        },
        body: JSON.stringify({ control: { kind: "cancel" } }),
      });
      return { status: response.status, body: (await response.json()) as any };
    };
  }
  const stopFence = (f: Fixture) =>
    (f.daemon.deferred as unknown as { stopped: Set<string> }).stopped;
  const state = (f: Fixture, id: string) =>
    f.sql.graph.commands.queries.select({ ids: [id] })[0]?.state;
  const commands = (f: Fixture) =>
    (f.sql.store.prepare("SELECT count(*) n FROM command").get() as { n: number }).n;

  it.each(["restart", "stop"])(
    "keeps the next message waiting through publication failure until %s",
    async (action) => {
      const f = await fixture();
      const { draft } = await f.create();
      const fault = vi
        .spyOn(f.sql.graph.terminalFiles, "materialize")
        .mockRejectedValue(Object.assign(new Error("unwritable receipt"), { code: "EIO" }));
      f.done.release();
      await vi.waitFor(() => expect(f.daemon.admission(f.initial.id)).toBeNull());
      await f.daemon.deferred.drained();
      fault.mockRestore();
      expect(f.sql.records()[0]).toMatchObject({
        state: "interrupted",
        errorCode: "terminal_recovery_required",
        errorContext: { lifecycle: "succeeded" },
      });
      expect.soft(f.read(draft.draftId)).toMatchObject({ state: "waiting", hold: null });
      if (action === "stop") {
        const stop = await publicStop(f);
        expect.soft(await stop(f.initial.id)).toMatchObject({
          status: 200,
          body: { status: "applied", deferredMessage: { hold: { code: "stop_requested" } } },
        });
      }
      expect(await f.sql.graph.recoverAfterStartup()).toMatchObject({ failed: [] });
      expect(f.sql.records().map((row) => row.state)).toEqual(["succeeded"]);
      expect(f.read(draft.draftId)).toMatchObject({
        state: "held",
        hold: { code: action === "stop" ? "stop_requested" : "restart_requires_controller" },
        successorJobId: null,
      });
      expect(f.validate).not.toHaveBeenCalled();
      expect(f.started).toHaveLength(1);
    },
  );

  it("holds a live predecessor's waiting draft before any dispatch validation", async () => {
    const f = await fixture();
    const stop = await publicStop(f);
    const draft = (await f.create()).draft;
    expect(state(f, f.initial.id)).toBe("running");
    expect(await stop(f.initial.id)).toMatchObject({
      status: 200,
      body: {
        accepted: true,
        status: "applied",
        message: "cancel requested; its next message is now held",
        deferredMessage: {
          draftId: draft.draftId,
          state: "held",
          hold: { code: "stop_requested" },
          successorJobId: null,
        },
      },
    });
    await vi.waitFor(() => expect(state(f, f.initial.id)).not.toBe("running"));
    await f.daemon.stop();
    expect(f.read(draft.draftId)).toMatchObject({
      state: "held",
      hold: { code: "stop_requested" },
    });
    expect(f.validate).not.toHaveBeenCalled();
    expect(f.started).toHaveLength(1);
    expect(commands(f)).toBe(1);
  });

  it("holds a terminal predecessor's draft while dispatch validation is still running", async () => {
    const f = await fixture();
    const stop = await publicStop(f);
    const draft = (await f.create()).draft;
    const preflight = await validating(f);
    const stopped = await stop(f.initial.id);
    expect(stopFence(f).has(draft.draftId)).toBe(false);
    await afterValidation(preflight, f);
    expect(stopFence(f).size).toBe(0);
    expect(f.read(draft.draftId)).toMatchObject({
      state: "held",
      hold: { code: "stop_requested" },
      successorJobId: null,
    });
    expect(f.started).toHaveLength(1);
    expect(commands(f)).toBe(1);
    expect(stopped).toMatchObject({
      status: 200,
      body: {
        accepted: true,
        status: "applied",
        cascadeRunIds: [],
        message: "run is succeeded; cancel now holds its next message",
        deferredMessage: {
          draftId: draft.draftId,
          state: "held",
          hold: { code: "stop_requested" },
        },
      },
    });
  });

  it("returns the already accepted successor without cancelling it", async () => {
    const f = await fixture();
    const stop = await publicStop(f);
    const draft = (await f.create()).draft;
    f.done.release();
    await vi.waitFor(() => expect(f.started).toHaveLength(2));
    const successor = f.read(draft.draftId).successorJobId!;
    expect(f.started[1]!.ctx.jobId).toBe(successor);
    const stopped = await stop(f.initial.id);
    expect(stopped).toMatchObject({
      status: 409,
      body: {
        code: "next_message_dispatched",
        retryable: false,
        context: {
          deferredMessage: {
            draftId: draft.draftId,
            state: "dispatched",
            successorJobId: successor,
            successorRunId: `run-${successor}`,
          },
        },
      },
    });
    expect(stopped.body.message).toContain(successor);
    expect(f.started[1]!.ctx.signal.aborted).toBe(false);
    expect(state(f, successor)).toBe("running");
  });

  it.each(["absent", "cleared"] as const)(
    "keeps the terminal refusal when the predecessor's draft is %s",
    async (slot) => {
      const f = await fixture();
      const stop = await publicStop(f);
      if (slot === "cleared") {
        const draft = (await f.create()).draft;
        await f.mutate({
          request: { action: "clear", draftId: draft.draftId, expectedRevision: 1 },
          idempotencyKey: "clear",
        });
      }
      f.done.release();
      await vi.waitFor(() => expect(state(f, f.initial.id)).toBe("succeeded"));
      expect(await stop(f.initial.id)).toEqual({
        status: 409,
        body: expect.objectContaining({
          code: "http_409",
          message: "run is succeeded; cancel has nothing to stop",
          context: {},
        }),
      });
      expect(f.started).toHaveLength(1);
    },
  );

  it("applies a Stop that takes over an ended predecessor's custody hold (#613)", async () => {
    const f = await fixture("ask", { custody: false });
    const stop = await publicStop(f);
    const draft = (await f.create()).draft;
    f.done.release();
    await vi.waitFor(() => expect(f.read(draft.draftId).hold?.code).toBe("settlement_unknown"));
    expect(await stop(f.initial.id)).toMatchObject({
      status: 200,
      body: {
        accepted: true,
        status: "applied",
        // The same accurate sentence as for a waiting draft: no claim it was waiting.
        message: "run is succeeded; cancel now holds its next message",
        deferredMessage: {
          draftId: draft.draftId,
          state: "held",
          hold: { code: "stop_requested" },
        },
      },
    });
    const audit = readFileSync(join(f.root, f.initial.id, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { type: string }).type)
      .filter((type) => type.startsWith("control."));
    expect(audit).toEqual(["control.requested", "control.applied"]);
    expect(f.started).toHaveLength(1);
  });

  it("discloses an already held draft without claiming a new stop", async () => {
    const f = await fixture("ask", { failure: true });
    const stop = await publicStop(f);
    const draft = (await f.create()).draft;
    f.done.release();
    await vi.waitFor(() => expect(f.read(draft.draftId).hold?.code).toBe("predecessor_failed"));
    expect(await stop(f.initial.id)).toMatchObject({
      status: 409,
      body: {
        code: "http_409",
        message: "run is failed; cancel has nothing to stop",
        context: { deferredMessage: { state: "held", hold: { code: "predecessor_failed" } } },
      },
    });
    expect(f.read(draft.draftId).hold?.code).toBe("predecessor_failed");
  });

  // Only the Stop's own hold write fails; later writes succeed again.
  const failHoldOnce = (onHold?: () => void) =>
    vi.spyOn(SqlDeferredMessages.prototype, "hold").mockImplementationOnce(() => {
      onHold?.();
      throw new StoreFullError("fixture: no space for the hold");
    });
  async function validating(f: Fixture) {
    const preflight = barrier();
    cleanups.push(preflight.release);
    f.validate.mockImplementation(async () => preflight.promise);
    f.done.release();
    await vi.waitFor(() => expect(f.validate).toHaveBeenCalled());
    expect(state(f, f.initial.id)).toBe("succeeded");
    return preflight;
  }
  async function afterValidation(preflight: ReturnType<typeof barrier>, f: Fixture) {
    preflight.release();
    await f.daemon.deferred.drained();
    expect(f.validate).toHaveResolved();
  }
  const unsaved = (draftId: string) => ({
    code: "next_message_hold_failed",
    retryable: true,
    context: { deferredMessage: { draftId, state: "waiting" } },
  });

  it.each(["none", "child status", "hold and child status"])(
    "holds the publishing parent's draft before draining a child (failure: %s)",
    async (failure) => {
      const f = await fixture();
      const { draft } = await f.create();
      const client = new DaemonLocalClient(() => f.daemon);
      const stop = await publicStop(f, client);
      const publishing = barrier();
      const resume = barrier();
      cleanups.push(resume.release);
      const files = f.sql.graph.terminalFiles;
      const materialize = files.materialize.bind(files);
      vi.spyOn(files, "materialize").mockImplementationOnce(async (...args) => {
        publishing.release();
        await resume.promise;
        return materialize(...args);
      });

      // Only the Delegate family is synthetic. The parent's result commits
      // during the child cancel and remains unpublished through the drain.
      const child = {
        id: "job-child",
        runId: "run-child",
        state: "running",
        params: { delegatedFromRunId: draft.predecessorRunId },
      };
      client.fenceDelegationParent = async (runId) => ({ runId, fenced: true });
      const list = client.list.bind(client);
      client.list = async (query) =>
        "delegatedDescendantsOf" in query || ("ids" in query && query.ids.includes(child.id))
          ? [child]
          : list(query);
      const cancel = vi.spyOn(client, "cancel").mockImplementation(async () => {
        f.done.release();
        await publishing.promise;
      });
      const hold = vi.spyOn(client, "deferredMessageStop");
      const failHold = failure === "hold and child status";
      if (failHold) failHoldOnce();
      let atDrain: string | undefined;
      client.status = async () => {
        atDrain = f.read(draft.draftId).state;
        if (failure !== "none") throw new Error("child status unavailable");
        return { ...child, state: "cancelled" };
      };
      const joining = barrier();
      const waitForJob = client.waitForJob.bind(client);
      vi.spyOn(client, "waitForJob").mockImplementation((job) => {
        joining.release();
        return waitForJob(job);
      });
      const stopping = stop(f.initial.id);
      await joining.promise;
      expect.soft(atDrain).toBe(failHold ? "waiting" : "held");
      expect.soft(hold.mock.calls).toEqual([[f.initial.id]]);
      if (failHold) expect(stopFence(f).has(draft.draftId)).toBe(true);
      resume.release();
      const result = await stopping;
      expect(cancel.mock.calls.map(([id]) => id)).toEqual([child.id]);
      if (failure === "none")
        expect(result).toMatchObject({ status: 200, body: { status: "applied" } });
      else
        expect(result).toMatchObject({
          status: 503,
          body: {
            code: "delegation_cancel_incomplete",
            message: expect.stringContaining("child status unavailable"),
          },
        });
      if (failHold) {
        expect(result.body).toMatchObject({
          message: expect.stringContaining("out of space"),
          context: {
            holdCode: "next_message_hold_failed",
            deferredMessage: { draftId: draft.draftId },
          },
          requiredActions: ["Check the run and draft state before deciding whether to stop again."],
        });
      }
      expect(f.daemon.admission(f.initial.id)).toBeNull();
      await f.daemon.deferred.drained();
      expect(f.read(draft.draftId)).toMatchObject({
        state: "held",
        hold: { code: "stop_requested" },
        successorJobId: null,
      });
      expect(f.started).toHaveLength(1);
    },
  );

  it("still stops a live predecessor when its Stop hold cannot be saved", async () => {
    const f = await fixture();
    const stop = await publicStop(f);
    const draft = (await f.create()).draft;
    failHoldOnce();
    const stopped = await stop(f.initial.id);
    expect(f.started[0]!.ctx.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(f.read(draft.draftId).state).toBe("held"));
    expect(f.read(draft.draftId).hold?.code).toBe("stop_requested");
    expect(f.validate).not.toHaveBeenCalled();
    expect(f.started).toHaveLength(1);
    expect(commands(f)).toBe(1);
    expect(stopped).toMatchObject({ status: 503, body: unsaved(draft.draftId) });
    expect(stopped.body.message).toMatch(/^cancel requested; .*out of space/);
  });

  it("neither claims nor sends a terminal predecessor's draft whose Stop hold failed during validation", async () => {
    const f = await fixture();
    const stop = await publicStop(f);
    const draft = (await f.create()).draft;
    const preflight = await validating(f);
    failHoldOnce();
    const stopped = await stop(f.initial.id);
    expect(stopFence(f).has(draft.draftId)).toBe(true);
    expect(f.read(draft.draftId).state).toBe("waiting");
    await afterValidation(preflight, f);
    expect(stopFence(f).size).toBe(0);
    expect(f.started).toHaveLength(1);
    expect(commands(f)).toBe(1);
    expect(f.read(draft.draftId)).toMatchObject({
      state: "held",
      hold: { code: "stop_requested" },
      successorJobId: null,
    });
    expect(stopped).toMatchObject({ status: 503, body: unsaved(draft.draftId) });
    expect(stopped.body.message).toContain("out of space");
  });

  it("raw daemon cancel stops a live predecessor before reporting the unsaved hold", async () => {
    const f = await fixture();
    const draft = (await f.create()).draft;
    failHoldOnce();
    await expect(f.daemon.dispatch("claudexor.cancel", { id: f.initial.id })).rejects.toMatchObject(
      { ...unsaved(draft.draftId), status: 503 },
    );
    expect(f.started[0]!.ctx.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(f.read(draft.draftId).state).toBe("held"));
    expect(f.read(draft.draftId).hold?.code).toBe("stop_requested");
    expect(f.started).toHaveLength(1);
    expect(commands(f)).toBe(1);
  });

  it("raw daemon cancel during validation reports the unsaved hold and never sends the draft", async () => {
    const f = await fixture();
    const draft = (await f.create()).draft;
    const preflight = await validating(f);
    failHoldOnce();
    await expect(f.daemon.dispatch("claudexor.cancel", { id: f.initial.id })).rejects.toMatchObject(
      { ...unsaved(draft.draftId), status: 503 },
    );
    await afterValidation(preflight, f);
    expect(f.started).toHaveLength(1);
    expect(commands(f)).toBe(1);
    expect(f.read(draft.draftId)).toMatchObject({
      state: "held",
      hold: { code: "stop_requested" },
      successorJobId: null,
    });
  });

  // No hold can ever be saved, while acceptance and every other write still
  // work: a missing fence would show up as an accepted successor.
  const failEveryHold = () => {
    const owner = SqlDeferredMessages.prototype as unknown as { write(...args: unknown[]): void };
    const write = owner.write;
    return vi.spyOn(owner, "write").mockImplementation(function (this: unknown, ...args) {
      if ((args[1] as { state?: string } | undefined)?.state === "held")
        throw new StoreFullError("fixture: no hold can be saved");
      return write.apply(this, args);
    });
  };
  // The unconfirmed shutdown is the asserted outcome; cleanup must not repeat it.
  async function unconfirmedStop(f: Fixture) {
    const stopping = f.daemon.stop();
    f.daemon.stop = () => Promise.resolve();
    return stopping.then(
      () => null,
      (error: unknown) => error,
    );
  }

  it("retires the temporary Stop fence on clear before validation finishes", async () => {
    const f = await fixture();
    const stop = await publicStop(f);
    const draft = (await f.create()).draft;
    const preflight = await validating(f);
    failHoldOnce();
    expect((await stop(f.initial.id)).status).toBe(503);
    expect(stopFence(f).has(draft.draftId)).toBe(true);
    expect(f.read(draft.draftId).state).toBe("waiting");
    await f.mutate({
      request: { action: "clear", draftId: draft.draftId, expectedRevision: 1 },
      idempotencyKey: "clear-fenced",
    });
    expect(stopFence(f).has(draft.draftId)).toBe(false);
    await afterValidation(preflight, f);
    expect(stopFence(f).size).toBe(0);
    expect(f.read(draft.draftId).state).toBe("cleared");
    expect(f.started).toHaveLength(1);
    expect(commands(f)).toBe(1);
  });

  it("repeated raw cancels retry a hold that can never be saved and never send or claim the draft", async () => {
    const f = await fixture();
    const draft = (await f.create()).draft;
    const preflight = await validating(f);
    const writes = failEveryHold();
    for (const attempt of [1, 2]) {
      const before = writes.mock.calls.length;
      await expect(
        f.daemon.dispatch("claudexor.cancel", { id: f.initial.id }),
        `raw cancel ${attempt}`,
      ).rejects.toMatchObject({ ...unsaved(draft.draftId), status: 503 });
      expect(writes.mock.calls.length, `raw cancel ${attempt}`).toBeGreaterThan(before);
    }
    preflight.release();
    await expect(f.daemon.deferred.drained()).rejects.toMatchObject({
      code: "store_full",
      status: 507,
    });
    expect(f.validate).toHaveResolved();
    expect(f.started).toHaveLength(1);
    expect(commands(f)).toBe(1);
    expect(f.read(draft.draftId)).toMatchObject({
      state: "waiting",
      hold: null,
      successorJobId: null,
    });
    expect(await unconfirmedStop(f)).toMatchObject({ code: "daemon_shutdown_unconfirmed" });
    expect(f.read(draft.draftId).state).toBe("waiting");
  });

  it("repeated public Stops keep answering 503 for a hold that can never be saved and never send the draft", async () => {
    const f = await fixture();
    const stop = await publicStop(f);
    const draft = (await f.create()).draft;
    failEveryHold();
    const live = await stop(f.initial.id);
    expect(f.started[0]!.ctx.signal.aborted).toBe(true);
    expect(live).toMatchObject({ status: 503, body: unsaved(draft.draftId) });
    expect(live.body.message).toMatch(/^cancel requested; /);
    await vi.waitFor(() => expect(state(f, f.initial.id)).not.toBe("running"));
    const ended = await stop(f.initial.id);
    expect(ended).toMatchObject({ status: 503, body: unsaved(draft.draftId) });
    expect(ended.body.message).toMatch(/^run is succeeded; /);
    expect(f.validate).not.toHaveBeenCalled();
    expect(f.started).toHaveLength(1);
    expect(commands(f)).toBe(1);
    expect(f.read(draft.draftId)).toMatchObject({
      state: "waiting",
      hold: null,
      successorJobId: null,
    });
    expect(await unconfirmedStop(f)).toMatchObject({ code: "daemon_shutdown_unconfirmed" });
  });

  it("shutdown still aborts and drains runners when a next-message hold cannot be saved", async () => {
    const f = await fixture();
    const draft = (await f.create()).draft;
    let abortedAtHold = false;
    failHoldOnce(() => {
      abortedAtHold = f.started[0]!.ctx.signal.aborted;
    });
    const outcome = await unconfirmedStop(f);
    expect(abortedAtHold).toBe(true);
    expect(f.started[0]!.ctx.signal.aborted).toBe(true);
    expect(state(f, f.initial.id)).not.toBe("running");
    expect(outcome).toMatchObject({ code: "daemon_shutdown_unconfirmed" });
    expect((outcome as Error).message).toContain(`next message ${draft.draftId}`);
    expect((outcome as Error).cause).toMatchObject({ errors: [{ code: "store_full" }] });
    expect(f.read(draft.draftId).hold?.code).toBe("shutdown");
    expect(f.validate).not.toHaveBeenCalled();
    expect(f.started).toHaveLength(1);
    expect(commands(f)).toBe(1);
  });

  it("a store-recovery shutdown still tolerates a hold the corrupt store cannot save", async () => {
    const f = await fixture();
    const draft = (await f.create()).draft;
    const corrupt = vi.fn(() => {
      throw new StoreCorruptError("fixture: corrupt page");
    });
    vi.spyOn(SqlDeferredMessages.prototype, "hold").mockImplementationOnce(corrupt);
    await f.daemon.stopForStoreRecovery();
    expect(corrupt).toHaveBeenCalledOnce();
    expect(f.started[0]!.ctx.signal.aborted).toBe(true);
    expect(state(f, f.initial.id)).not.toBe("running");
    expect(f.read(draft.draftId).hold?.code).toBe("shutdown");
    expect(commands(f)).toBe(1);
  });
});

function sqlRetryEvent(f: Awaited<ReturnType<typeof fixture>>) {
  f.sql.graph.commands.recordRunEvent(f.started[0]!.params, {
    run_id: `run-${f.initial.id}`,
    task_id: `task-${f.initial.id}`,
    seq: 1,
    ts: new Date().toISOString(),
    type: "harness.event",
    payload: { type: "api_retry", status: 429, willRetry: true },
  });
}

/** The participant production installs, around this file's real SQL daemon, with
 * its retention await held so only the fence can decide these late acceptances. */
describe("the production stop's fence while a retention pass is held (#603)", () => {
  async function replaceable() {
    const pass = barrier();
    let runtime!: DaemonRuntimeShutdown;
    const f = await fixture("ask", { replacement: () => runtime.beginRuntimeReplacement() });
    runtime = new DaemonRuntimeShutdown({
      daemon: productionDaemonStop({
        abort: () => undefined,
        server: () => f.daemon,
        closeExecutors: () => undefined,
        stopRetention: () => pass.promise,
        opening: () => null,
      }),
      setup: {
        hasActiveWork: () => false,
        beginDrain: () => undefined,
        shutdown: async () => undefined,
      },
      control: () => null,
      journal: { close: () => undefined },
      forceExit: () => undefined,
      drainGraceMs: 60_000,
    });
    cleanups.push(() => {
      pass.release();
    });
    const replace = () =>
      f.daemon.dispatch("claudexor.shutdownForRuntimeReplacement", REPLACEMENT_TARGET);
    return { f, pass, runtime, replace };
  }
  const idlePredecessor = async (f: Awaited<ReturnType<typeof fixture>>) => {
    f.done.release();
    await vi.waitFor(async () =>
      expect(((await f.daemon.dispatch("claudexor.health", {})) as { active: number }).active).toBe(
        0,
      ),
    );
  };

  it("refuses an enqueue whose acceptance staging outlasted the replacement receipt", async () => {
    const { f, pass, runtime, replace } = await replaceable();
    await idlePredecessor(f);
    const staging = barrier();
    cleanups.push(staging.release);
    const original = SqlCommandStore.prototype.stageAcceptance;
    const stage = vi
      .spyOn(SqlCommandStore.prototype, "stageAcceptance")
      .mockImplementationOnce(async function (this: SqlCommandStore, input) {
        await staging.promise;
        return original.call(this, input);
      });
    const late = f.daemon
      .dispatch("claudexor.enqueue", {
        request: { mode: "ask", prompt: "late", execution: { isolation: "envelope" } },
        clientId: "test",
        idempotencyKey: "late",
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    await vi.waitFor(() => expect(stage).toHaveBeenCalled());
    await expect(replace()).resolves.toEqual({ ok: true, fenced: true, targetBound: true });
    staging.release();
    expect(await late).toMatchObject({ code: "daemon_stopping" });
    expect(f.sql.records()).toHaveLength(1);
    pass.release();
    await runtime.wait();
    expect(f.sql.records()).toHaveLength(1);
    expect(f.started).toHaveLength(1);
  });

  it.each(["validate", "stagePromotion"] as const)(
    "holds a next message whose %s outlasted the replacement receipt",
    async (step) => {
      const { f, pass, runtime, replace } = await replaceable();
      await idlePredecessor(f);
      const holding = barrier();
      cleanups.push(holding.release);
      const reached = vi.fn();
      if (step === "validate")
        f.validate.mockImplementationOnce(async () => {
          reached();
          await holding.promise;
        });
      else {
        const original = SqlDeferredMessages.prototype.stagePromotion;
        vi.spyOn(SqlDeferredMessages.prototype, "stagePromotion").mockImplementationOnce(
          async function (this: SqlDeferredMessages, id, revision) {
            reached();
            await holding.promise;
            return original.call(this, id, revision);
          },
        );
      }
      const creating = f.create();
      await vi.waitFor(() => expect(reached).toHaveBeenCalled());
      await expect(replace()).resolves.toEqual({ ok: true, fenced: true, targetBound: true });
      holding.release();
      const { draft } = await creating;
      expect(f.read(draft.draftId)).toMatchObject({ state: "held", hold: { code: "shutdown" } });
      expect(f.sql.records()).toHaveLength(1);
      pass.release();
      await runtime.wait();
      expect(f.sql.records()).toHaveLength(1);
      expect(f.started).toHaveLength(1);
    },
  );

  it("holds a waiting next message and aborts its predecessor before the pass drains", async () => {
    const { f, pass, runtime } = await replaceable();
    const { draft } = await f.create();
    expect(f.read(draft.draftId).state).toBe("waiting");
    const stopping = runtime.beginShutdown("SIGTERM");
    expect(f.read(draft.draftId)).toMatchObject({ state: "held", hold: { code: "shutdown" } });
    expect(f.started[0]!.ctx.signal.reason).toBe("host_cancelled");
    pass.release();
    await stopping;
    expect(f.sql.records()).toHaveLength(1);
    expect(f.started).toHaveLength(1);
  });
});
