/**
 * The production runner's start-claim barrier (razzant/ouroboros#5147, INV-143): the real SQL
 * store, queue, enqueue path and runner composition; only the agent is a recorder, and only
 * the store's flush barrier is held or failed.
 */
import fs, {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DaemonControlApiServer } from "@claudexor/control-api";
import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import { setGenerationStatusInTx } from "../../daemon/src/store/generations.js";
import { createSqlDaemonRuntime } from "./sql-daemon-runtime.js";
import { createRunRequirementsPreflight } from "./request-preflight.js";
import { sqlThreadHistoryReads } from "./sql-thread-history.js";
import { threadTurnServices } from "./thread-turn-services.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";

const cleanup: Array<() => void | Promise<void>> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
  return () => {
    for (const remove of ownedRemovals) remove();
  };
});

const RUN = { mode: "ask", prompt: "Review the staged candidate", scope: { kind: "none" } };
const KEY = "attempt-1";
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted", "blocked"]);
const unavailable = () =>
  Object.assign(new Error("the flusher worker exited"), { code: "store_flush_unavailable" });

const claimedRefusalActions = (repair: string) => [
  expect.stringMatching(
    /Settle this exact start claim with its recorded tuple and key.*Do not resend this create, use Retry, or switch to a plain POST.*separately authorized.*new key and claim only after turn_sealed or refused/,
  ),
  `Repair reference only (ignore any retry or POST to start work): ${repair}`,
];

async function fixture(servePlan = false, beforeRunStart?: () => Promise<void> | undefined) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cx-claim-runner-")));
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  const sql = await sqlFixture(root);
  cleanup.push(() => sql.close());
  const started: string[] = [];
  const runtime = createSqlDaemonRuntime(sql.graph, {
    server: {
      socketPath: join(root, "unused.sock"),
      token: "fixture",
      ...(servePlan && {
        runDeadlines: {
          dir: join(root, "deadlines"),
          platform: "linux",
          probeBoundary: async () => ({ kind: "marker", reason: "fixture" }),
          spawnWarden: async () => {
            throw new Error("the fixture must not spawn a warden");
          },
        },
      }),
    },
    authReadiness: () => ({ invalidate() {} }),
    agent: () => async (params, ctx) => {
      if (beforeRunStart) await beforeRunStart();
      started.push(ctx.jobId);
      const { turnId } = params as { turnId?: string };
      if (servePlan && turnId) {
        const runId = `run-${ctx.jobId}`;
        const runDir = join(root, runId);
        mkdirSync(join(runDir, "final"), { recursive: true });
        writeFileSync(
          join(runDir, "final", "questions.json"),
          JSON.stringify({
            parse: "found",
            questions: [{ id: "q1", kind: "text", prompt: "Which API?", allow_text: true }],
          }),
        );
        ctx.onRunStart({ runId, taskId: `task-${ctx.jobId}`, runDir });
        sql.graph.threads.bindTurnRun(turnId, runId);
      }
      return { lifecycle: "succeeded" };
    },
  });
  cleanup.push(() => runtime.stop());
  const settled = async (id: string) => {
    let record: Awaited<ReturnType<typeof runtime.client.status>> | undefined;
    await vi.waitFor(
      async () => {
        record = await runtime.client.status(id);
        expect(TERMINAL.has(record.state)).toBe(true);
      },
      { timeout: 10_000, interval: 20 },
    );
    return record!;
  };
  /** A one-shot run accepted exactly as the claimed control route enqueues it. */
  const claimedRun = async () => {
    const claim = sql.graph.threads.issueStartClaim({
      operation: "run.create",
      threadId: null,
      key: KEY,
      request: RUN,
    });
    const { id } = await runtime.client.enqueue(RUN, {
      idempotencyKey: KEY,
      clientId: "control-api",
      idempotencyRequest: RUN,
      startClaim: claim.claimId,
    });
    return { claim, id };
  };
  if (servePlan) await runtime.server.deadlines.startup();
  return { root, sql, runtime, started, settled, claimedRun };
}

async function planFixture(
  preflight?: ReturnType<typeof createRunRequirementsPreflight>,
  runStartTimeoutMs?: number,
  eagerFallback = false,
  beforeRunStart?: () => Promise<void> | undefined,
) {
  const f = await fixture(true, beforeRunStart);
  const api = new DaemonControlApiServer({
    token: "fixture",
    daemon: f.runtime.client,
    storeId: () => f.sql.store.storeId,
    services: {
      ...threadTurnServices(f.sql.graph.threads, f.sql.graph.resources),
      ...(eagerFallback
        ? { preflightRunRequirements: preflight }
        : { preflightThreadRunRequirements: preflight }),
    },
    threadHistoryReads: sqlThreadHistoryReads(() => f.sql.graph),
    pollMs: 5,
    ...(runStartTimeoutMs === undefined ? {} : { runStartTimeoutMs }),
  });
  cleanup.push(() => api.stop());
  const { host, port } = await api.start();
  const call = async (path: string, body?: unknown, key = "new") => {
    const response = await fetch(`http://${host}:${port}/v2${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: "Bearer fixture",
        "X-Claudexor-Protocol-Major": "3",
        "X-Claudexor-Capabilities": "1",
        ...(body !== undefined && { "content-type": "application/json", "Idempotency-Key": key }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  const threads = f.sql.graph.threads;
  threads.registerProject({ root: f.root, idempotencyKey: "project", clientId: "fixture" });
  const { id: threadId } = threads.createThread({ mode: "plan", repoRoot: f.root });
  const path = `/threads/${threadId}/turns`;
  const plan = await call(path, { prompt: "Plan the change" }, "plan");
  expect([200, 202], JSON.stringify(plan.body)).toContain(plan.status);
  const planRecord = await f.settled(plan.body["jobId"]);
  expect(planRecord.runId).toEqual(expect.any(String));
  plan.body["runId"] = planRecord.runId;
  const history = () =>
    call(`/threads/${threadId}/history?aroundTurnId=${plan.body["turnId"]}&limit=1`);
  const body = { prompt: "Use the existing API", answersPlanRunId: plan.body["runId"] as string };
  const key = "answer-original";
  const issue = async (
    request: {
      prompt: string;
      answersPlanRunId?: string;
      planRunId?: string;
      deadline?: { at: string };
      mode?: string;
    },
    issueKey = key,
  ) => {
    const result = await call(`/start-claims${path}`, request, issueKey);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const { claimId, storeId, operation, threadId, requestDigest } = result.body;
    return {
      create: () => call(`/start-claims/${claimId}${path}`, request, issueKey),
      settle: () =>
        call(
          `/start-claims/${claimId}/settle`,
          { storeId, operation, threadId, requestDigest },
          issueKey,
        ),
    };
  };
  const expectAnswer = async (id: string | null) => {
    const page = await history();
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    expect(page.body["turns"]).toMatchObject([{ id: plan.body["turnId"], answeredByTurnId: id }]);
  };
  return { ...f, call, path, body, plan, threadId, issue, expectAnswer };
}

describe("plan answers over the claimed create and ordinary turn controls", () => {
  it.each([false, true])(
    "keeps a real deadline reservation refusal on the turn (claimed %s)",
    async (named) => {
      const f = await planFixture();
      const body = { ...f.body, deadline: { at: new Date(Date.now() + 300_000).toISOString() } };
      const claim = named ? await f.issue(body) : null;
      const dir = join(f.root, "deadlines");
      const moved = `${dir}.saved`;
      renameSync(dir, moved);
      writeFileSync(dir, "not a directory");
      const refused = await (async () => {
        try {
          return await (claim ? claim.create() : f.call(f.path, body, "plain-reservation"));
        } finally {
          rmSync(dir);
          renameSync(moved, dir);
        }
      })();
      const code = "run_deadline_record_unavailable";
      const repair = named
        ? "Restore deadline storage."
        : "Restore deadline storage before sending a new message.";
      expect(refused).toMatchObject({
        status: 503,
        body: {
          code,
          retryable: true,
          requiredActions: named ? claimedRefusalActions(repair) : [repair],
          context: { turnRetryable: false },
        },
      });
      expect(refused.body).not.toHaveProperty("context.deadlineReservationRefused");
      const { turnId } = refused.body["context"];
      const count = () => f.sql.graph.commands.queries.count();
      expect(count()).toBe(1); // only the plan, no command for the recorded answer
      expect(f.started).toEqual([f.plan.body["jobId"]]);
      const before = f.sql.graph.threads.getTurn(turnId)?.enqueue_error;
      expect(before).toMatchObject({
        code,
        retryable: false,
        message: expect.stringContaining("could not be written"),
        required_actions: [repair],
      });
      expect(before).not.toHaveProperty("context.deadlineReservationRefused");
      await f.expectAnswer(null);
      if (claim) {
        expect(await claim.settle()).toMatchObject({
          status: 200,
          body: { status: "turn_sealed", turnId },
        });
        expect(f.sql.graph.threads.getTurn(turnId)?.enqueue_error).toEqual(before);
      }
      expect(await f.call(`${f.path}/${turnId}/retry`, {}, "not-a-job")).toMatchObject({
        status: 409,
      });
      expect(count()).toBe(1);
      const next = await f.call(f.path, f.body, "new-answer");
      expect(next.status, JSON.stringify(next.body)).toBe(200);
      expect(next.body["turnId"]).not.toBe(turnId);
      await f.expectAnswer(next.body["turnId"]);
    },
  );

  it("recovers a recorded plan answer when replay cannot read its source, without a new send", async () => {
    const preflight = vi.fn(async () => {});
    const f = await planFixture(preflight);
    const claim = await f.issue(f.body);
    preflight.mockRejectedValueOnce(
      Object.assign(new Error("readiness unavailable"), { status: 503 }),
    );
    const first = await claim.create();
    const { turnId } = first.body["context"];
    const before = f.sql.graph.threads.getTurn(turnId);
    const list = vi
      .spyOn(f.runtime.client, "list")
      .mockRejectedValueOnce(new Error("EIO reading run"));
    expect(await claim.create()).toMatchObject({
      status: 503,
      body: {
        code: "idempotency_status_unavailable",
        requiredActions: [expect.stringContaining("Settle this exact start claim")],
        context: { stage: "read_plan" },
      },
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(f.sql.graph.threads.getTurn(turnId)).toEqual(before);
    expect(await claim.settle()).toMatchObject({
      status: 200,
      body: { status: "turn_sealed", turnId },
    });
    const invalid = await f.issue({ ...f.body, mode: "ask" }, "invalid-plan");
    expect(await invalid.create()).toMatchObject({
      status: 400,
      body: { code: "plan_answers_mode_invalid" },
    });
    expect(f.started).toEqual([f.plan.body["jobId"]]);
  });

  it("distinguishes a plan artifact read fault from a missing or invalid artifact", async () => {
    const preflight = vi.fn(async () => {});
    const f = await planFixture(preflight);
    const path = join(f.root, f.plan.body["runId"], "final", "questions.json");
    const claim = await f.issue(f.body);
    preflight.mockRejectedValueOnce(
      Object.assign(new Error("turn preflight interrupted"), { status: 503, retryable: true }),
    );
    const { body: refusal } = await claim.create();
    const { turnId } = refusal["context"];
    const before = f.sql.graph.threads.getTurn(turnId);
    expect(before?.id).toBe(turnId);
    const list = vi.spyOn(f.runtime.client, "list");
    const { readFileSync } = fs;
    let faults = 0;
    fs.readFileSync = ((file: unknown, ...args: unknown[]) => {
      if (file === path) {
        faults += 1;
        throw Object.assign(new Error("injected plan artifact read error"), { code: "EIO" });
      }
      return (readFileSync as (...args: unknown[]) => unknown)(file, ...args);
    }) as typeof readFileSync;
    syncBuiltinESMExports();
    try {
      const unreadable = await claim.create();
      expect(unreadable).toMatchObject({
        status: 503,
        body: {
          code: "artifact_read_failed",
          requiredActions: [expect.stringContaining("Settle this exact start claim")],
          context: { stage: "read_plan" },
        },
      });
      expect(unreadable.body).not.toHaveProperty("context.turnId");
      expect(unreadable.body).not.toHaveProperty("context.jobId");
      expect(faults).toBe(1);
      expect(list).toHaveBeenCalledWith({ id: f.plan.body["runId"] });
    } finally {
      fs.readFileSync = readFileSync;
      syncBuiltinESMExports();
    }
    writeFileSync(path, "invalid JSON");
    expect(await claim.create()).toMatchObject({ status: 400 });
    rmSync(path);
    expect(await claim.create()).toMatchObject({
      status: 400,
      body: { code: "plan_answers_source_not_open" },
    });
    expect(f.sql.graph.threads.getTurn(turnId)).toEqual(before);
    expect(f.sql.graph.commands.queries.count()).toBe(1);
    expect(f.started).toEqual([f.plan.body["jobId"]]);
    expect(await claim.settle()).toMatchObject({
      status: 200,
      body: { status: "turn_sealed", turnId },
    });
  });

  it.each(["answer", "implement"])(
    "settles the recorded %s claim when the referenced plan leaves the serving view",
    async (action) => {
      const preflight = vi.fn(async () => {});
      const f = await planFixture(preflight);
      const runId = f.body.answersPlanRunId;
      const answer = action === "answer";
      if (!answer)
        writeFileSync(join(f.root, runId, "final", "plan.md"), "# Use the existing API\n");
      const claim = await f.issue(
        answer ? f.body : { prompt: "Implement this plan.", planRunId: runId },
      );
      preflight.mockRejectedValueOnce(
        Object.assign(new Error("preflight interrupted"), { status: 503 }),
      );
      const first = await claim.create();
      expect(first.status, JSON.stringify(first.body)).toBe(503);
      const { turnId } = first.body["context"];
      const before = f.sql.graph.threads.getTurn(turnId);
      expect(before?.id).toBe(turnId);

      const pid = f.sql.graph.threads.generationForThread(f.threadId)!.pid;
      const setGeneration = (status: string) =>
        f.sql.store.transaction(() => setGenerationStatusInTx(f.sql.store, pid, status));
      const visible: boolean[] = [];
      const read = f.runtime.client.list.bind(f.runtime.client);
      const list = vi.spyOn(f.runtime.client, "list").mockImplementation(async (query) => {
        if (!query || !("id" in query) || query.id !== runId) return read(query);
        // This addressed read follows threadDetail. For Implement the text
        // read succeeds; lose visibility on the subsequent path resolution.
        if (visible.length === (answer ? 0 : 1)) setGeneration("recovery_required");
        const runs = await read(query);
        visible.push(runs.some((run) => run.runId === runId));
        return runs;
      });
      try {
        const unreadable = await claim.create();
        expect(visible).toEqual(answer ? [false] : [true, false]);
        expect(unreadable).toMatchObject({
          status: 503,
          body: {
            code: "idempotency_status_unavailable",
            retryable: true,
            requiredActions: [expect.stringContaining("Settle this exact start claim")],
            context: { stage: "read_plan" },
          },
        });
        expect(unreadable.body).not.toHaveProperty("context.turnId");
        expect(unreadable.body).not.toHaveProperty("context.jobId");
      } finally {
        list.mockRestore();
        setGeneration("ready");
      }
      expect(f.sql.graph.threads.getTurn(turnId)).toEqual(before);
      expect(preflight).toHaveBeenCalledTimes(2); // source plan and first create, no replay preflight
      expect(f.sql.graph.commands.queries.count()).toBe(1);
      expect(f.started).toEqual([f.plan.body["jobId"]]);
      expect(await claim.settle()).toMatchObject({
        status: 200,
        body: { status: "turn_sealed", turnId },
      });
    },
  );

  it("keeps the eager fallback's Git repair without a Retry instruction after sealing", async () => {
    const resources = { resolve: vi.fn(() => []) };
    const preflight = createRunRequirementsPreflight(resources, "/unused", {
      accessDefault: () => "readonly",
      requiresGit: (request) => request.prompt === "Use the existing API",
      gitCapability: async () => ({
        status: "missing",
        version: null,
        detail: null,
        remediation: null,
      }),
    });
    const f = await planFixture(preflight, undefined, true);
    const claim = await f.issue(f.body);
    const repair = "Install Git and make it available on PATH.";
    const first = await claim.create();
    expect(first).toMatchObject({
      status: 503,
      body: {
        code: "git_missing",
        retryable: true,
        requiredActions: claimedRefusalActions(repair),
        context: { turnRetryable: false },
      },
    });
    const { turnId } = first.body["context"];
    const before = f.sql.graph.threads.getTurn(turnId)?.enqueue_error;
    expect(before).toMatchObject({
      code: "git_missing",
      message: "Git is not installed or is not available on this engine's PATH.",
      retryable: false,
      required_actions: [repair],
    });
    expect(await claim.settle()).toMatchObject({
      status: 200,
      body: { status: "turn_sealed", turnId },
    });
    expect(f.sql.graph.threads.getTurn(turnId)?.enqueue_error).toEqual(before);
    await f.expectAnswer(null);
  });

  it("preserves the ordinary deadline peek problem separately from a status failure", async () => {
    const f = await planFixture();
    const body = { ...f.body, deadline: { at: new Date(Date.now() + 300_000).toISOString() } };
    const create = () => f.call(f.path, body, "plain-deadline");
    const first = await create();
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const { jobId, turnId } = first.body;
    await f.settled(jobId);
    const peek = vi.spyOn(f.runtime.client, "runDeadline");
    peek.mockRejectedValueOnce(
      Object.assign(new Error("deadline record unreadable"), {
        status: 503,
        code: "run_deadline_record_unavailable",
        retryable: true,
      }),
    );
    const unreadable = await create();
    expect(peek).toHaveBeenCalledWith(jobId, { action: "peek" });
    expect(unreadable).toMatchObject({
      status: 503,
      body: { code: "run_deadline_record_unavailable", retryable: true },
    });
    expect(unreadable.body).not.toHaveProperty("context.turnId");
    vi.spyOn(f.runtime.client, "status").mockRejectedValueOnce(new Error("status unavailable"));
    expect(await create()).toMatchObject({ status: 500, body: { context: { jobId, turnId } } });
    expect(peek).toHaveBeenCalledTimes(1);
    expect(await create()).toMatchObject({ status: 200, body: { jobId, turnId } });
  });

  it.each([false, true])("Stop before work with a deadline: %s", async (useDeadline) => {
    const f = await planFixture();
    const deadline = { at: new Date(Date.now() + 5 * 60_000).toISOString() };
    const claim = await f.issue({ ...f.body, ...(useDeadline && { deadline }) });
    const prove = f.sql.graph.threads.proveClaimedStart.bind(f.sql.graph.threads);
    let release!: () => void;
    let started!: (id: string) => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const entered = new Promise<string>((resolve) => (started = resolve));
    vi.spyOn(f.sql.graph.threads, "proveClaimedStart").mockImplementationOnce((id) => {
      const proof = prove(id)!;
      started(id);
      return proof.then(() => held);
    });
    const original = claim.create();
    try {
      // Observe the runner, not the independently awaiting HTTP receipt barrier.
      const jobId = await Promise.race([
        entered,
        original.then((response) => {
          throw new Error(`create returned before the runner barrier: ${JSON.stringify(response)}`);
        }),
      ]);
      if (useDeadline) expect(f.runtime.server.deadlines.scope(jobId).holds()).toBe(true);
      await f.runtime.client.cancel(jobId);
      expect(await f.settled(jobId)).toMatchObject({ state: "cancelled" });
      const refused = await original;
      expect(refused).toMatchObject({
        status: 409,
        body: { code: "user_cancelled", retryable: !useDeadline, context: { jobId } },
      });
      const turnId = refused.body["context"]["turnId"] as string;
      expect(f.started).toEqual([f.plan.body["jobId"]]);
      await f.expectAnswer(useDeadline ? null : turnId);
      expect(await claim.create()).toMatchObject({ status: 409, body: { context: { jobId } } });
      if (useDeadline) {
        expect(await f.call(`${f.path}/${turnId}/retry`, {}, "retry")).toMatchObject({
          status: 409,
          body: { code: "run_deadline_replay_refused" },
        });
        const nextDeadline = { at: new Date(Date.now() + 6 * 60_000).toISOString() };
        const next = await f.call(f.path, { ...f.body, deadline: nextDeadline }, "replacement");
        expect(next.status, JSON.stringify(next.body)).toBe(200);
        expect(next.body["turnId"]).not.toBe(turnId);
        await f.expectAnswer(next.body["turnId"]);
      } else {
        expect(await f.call(f.path, f.body, "duplicate-answer")).toMatchObject({
          status: 409,
          body: { code: "plan_answers_already_submitted" },
        });
        const retry = await f.call(`${f.path}/${turnId}/retry`, {}, "retry");
        expect(retry).toMatchObject({ status: 200, body: { turnId } });
        expect(retry.body["jobId"]).not.toBe(jobId);
        await f.expectAnswer(turnId);
      }
    } finally {
      release();
      await original;
    }
  });

  it.each([false, true])(
    "separates a durable failed job from today's receipt (deadline: %s)",
    async (limited) => {
      const f = await planFixture();
      const claim = await f.issue({
        ...f.body,
        ...(limited && {
          deadline: { at: new Date(Date.now() + 5 * 60_000).toISOString() },
        }),
      });
      const work = new AsyncLocalStorage<boolean>();
      const prove = f.sql.graph.threads.proveClaimedStart.bind(f.sql.graph.threads);
      vi.spyOn(f.sql.graph.threads, "proveClaimedStart").mockImplementation((id) =>
        work.run(true, () => prove(id)),
      );
      const flush = f.sql.store.flushed.bind(f.sql.store);
      const rejected = vi.fn(async () => {
        throw unavailable();
      });
      vi.spyOn(f.sql.store, "flushed").mockImplementation(() =>
        work.getStore() ? rejected() : flush(),
      );

      const first = await claim.create();
      expect(first).toMatchObject({
        status: 503,
        body: {
          code: "store_flush_unavailable",
          requiredActions: [expect.stringContaining("Settle this exact start claim")],
        },
      });
      const { jobId, turnId } = first.body["context"];
      expect(await f.settled(jobId)).toMatchObject({ state: "failed", errorRetryable: true });
      expect(rejected).toHaveBeenCalledTimes(2);
      expect(f.started).toEqual([f.plan.body["jobId"]]);
      await f.expectAnswer(limited ? null : turnId);
      expect(f.sql.graph.threads.getTurn(turnId)?.enqueue_error?.retryable).toBe(!limited);
      expect(await claim.create()).toMatchObject({
        status: 503,
        body: { context: { jobId, turnId } },
      });
      expect(await claim.settle()).toMatchObject({
        status: 200,
        body: {
          status: "accepted",
          handle: { jobId, runId: null, turnId, problem: { code: "store_flush_unavailable" } },
        },
      });
      if (limited) {
        expect(await f.call(`${f.path}/${turnId}/retry`, {}, "retry")).toMatchObject({
          status: 409,
          body: { code: "run_deadline_replay_refused" },
        });
      }
      const next = limited
        ? await f.call(f.path, f.body, "new-answer")
        : await f.call(`${f.path}/${turnId}/retry`, {}, "retry");
      expect(next.status, JSON.stringify(next.body)).toBe(200);
      expect(next.body["jobId"]).not.toBe(jobId);
      expect(next.body["turnId"] === turnId).toBe(!limited);
      await f.expectAnswer(next.body["turnId"]);
    },
  );

  it("only the exact orphan plan answer can replay after its turn receipt fails", async () => {
    const f = await planFixture();
    const claim = await f.issue(f.body);
    const flush = vi
      .spyOn(f.sql.store, "flushed")
      .mockRejectedValueOnce(
        Object.assign(new Error("closing"), { code: "store_closed", status: 503 }),
      );
    const lost = await claim.create();
    expect(lost).toMatchObject({ status: 503, body: { code: "store_closed" } });
    expect(lost.body).not.toHaveProperty("context.turnId");
    expect(flush).toHaveBeenCalledTimes(1);
    expect(f.started).toEqual([f.plan.body["jobId"]]);
    expect(await f.call(f.path, f.body, "independent")).toMatchObject({
      status: 409,
      body: { code: "plan_answers_already_submitted" },
    });
    const replay = await claim.create();
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    await f.expectAnswer(replay.body["turnId"]);
    expect(f.started).toEqual([f.plan.body["jobId"], replay.body["jobId"]]);
    expect(await claim.settle()).toMatchObject({
      status: 200,
      body: {
        status: "accepted",
        handle: { jobId: replay.body["jobId"], turnId: replay.body["turnId"] },
      },
    });
  });

  it("a certain plain preflight refusal allows a new answer, not Retry without a job", async () => {
    const preflight = vi.fn(async () => {});
    const f = await planFixture(preflight);
    preflight.mockRejectedValueOnce(
      Object.assign(new Error("temporarily unavailable"), {
        status: 503,
        code: "fixture_busy",
        retryable: true,
      }),
    );
    const refused = await f.call(f.path, f.body, "preflight-failed");
    expect(refused).toMatchObject({
      status: 503,
      body: { code: "fixture_busy", retryable: true, context: { turnRetryable: false } },
    });
    const turnId = refused.body["context"]["turnId"];
    expect(f.sql.graph.threads.getTurn(turnId)?.enqueue_error?.retryable).toBe(false);
    expect(f.started).toEqual([f.plan.body["jobId"]]);
    await f.expectAnswer(null);
    expect(await f.call(`${f.path}/${turnId}/retry`, {}, "invalid-retry")).toMatchObject({
      status: 409,
    });
    const next = await f.call(f.path, f.body, "new-answer");
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    expect(next.body["turnId"]).not.toBe(turnId);
    await f.expectAnswer(next.body["turnId"]);
  });

  it.each([
    { mode: "Plan", enqueueRefused: false, named: true },
    { mode: "Ask", enqueueRefused: false, named: true },
    { mode: "Ask", enqueueRefused: true, named: true },
    { mode: "Ask", enqueueRefused: true, named: false },
  ])(
    "an admitted replay owns its $mode turn before bind (claimed $named, enqueue $enqueueRefused)",
    async ({ mode, enqueueRefused, named }) => {
      const answersPlan = mode === "Plan";
      const preflight = vi.fn(async () => {});
      let held: Promise<void> | undefined;
      const f = await planFixture(preflight, 500, false, () => held);
      const body = answersPlan ? f.body : { mode: "ask", prompt: "Ordinary follow-up" };
      const create = named ? (await f.issue(body)).create : () => f.call(f.path, body, "plain-ask");
      const status = enqueueRefused ? 409 : 503;
      const code = enqueueRefused ? "termination_unconfirmed" : "fixture_busy";
      const problem = Object.assign(new Error("first dispatch temporarily refused"), {
        status,
        code,
        retryable: true,
      });
      if (enqueueRefused) vi.spyOn(f.runtime.client, "enqueue").mockRejectedValueOnce(problem);
      else preflight.mockRejectedValueOnce(problem);
      const refused = await create();
      expect(refused).toMatchObject({
        status,
        body: {
          code,
          retryable: true,
          requiredActions: named ? [expect.stringContaining("Settle this exact start claim")] : [],
        },
      });
      if (enqueueRefused) expect(refused.body).not.toHaveProperty("context.turnRetryable");
      else expect(refused.body).toHaveProperty("context.turnRetryable", false);
      const { turnId } = refused.body["context"];
      expect(f.sql.graph.threads.getTurn(turnId)?.enqueue_error).toMatchObject({
        code,
        retryable: enqueueRefused,
        required_actions: [],
      });
      await f.expectAnswer(null);
      const revision = () =>
        (
          f.sql.store.prepare("SELECT head_revision FROM thread WHERE id=?").get(f.threadId) as {
            head_revision: number;
          }
        ).head_revision;
      const before = revision();
      let resume!: () => void;
      held = new Promise<void>((resolve) => (resume = resolve));
      const retry = create();
      try {
        const queued = await retry;
        expect(queued).toMatchObject({ status: 202, body: { turnId, jobId: expect.any(String) } });
        expect(f.started).toEqual([f.plan.body["jobId"]]);
        expect(f.sql.graph.threads.getTurn(turnId)).toMatchObject({
          run_id: null,
          enqueue_error: null,
        });
        expect(f.sql.graph.commands.queries.count()).toBe(2);
        expect(revision()).toBe(before + 1);
        if (answersPlan) {
          await f.expectAnswer(turnId);
          expect(await f.call(f.path, f.body, "independent")).toMatchObject({
            status: 409,
            body: { code: "plan_answers_already_submitted" },
          });
        }
        resume();
        expect(await f.settled(queued.body["jobId"])).toMatchObject({ state: "succeeded" });
        await f.expectAnswer(answersPlan ? turnId : null);
      } finally {
        resume();
        await retry;
      }
    },
  );

  it.each(["plain", "accepted", "sealed"])(
    "keeps the nonretryable refusal's repair (%s)",
    async (outcome) => {
      const preflight = vi.fn(async () => {});
      const f = await planFixture(preflight);
      const claim = outcome === "plain" ? null : await f.issue(f.body);
      const repair = "Restore the required file in the execution root.";
      preflight.mockRejectedValueOnce(
        Object.assign(new Error("required file missing"), {
          code: "mandatory_context_unavailable",
          status: 409,
          retryable: false,
          requiredActions: [repair],
        }),
      );
      const refused = await (claim ? claim.create() : f.call(f.path, f.body, "plain-preflight"));
      expect(refused).toMatchObject({
        status: 409,
        body: {
          code: "mandatory_context_unavailable",
          retryable: false,
          requiredActions: claim ? claimedRefusalActions(repair) : [repair],
        },
      });
      expect(refused.body).not.toHaveProperty("context.jobId");
      const { turnId } = refused.body["context"];
      const before = f.sql.graph.threads.getTurn(turnId)?.enqueue_error;
      expect(before).toMatchObject({
        code: "mandatory_context_unavailable",
        message: "required file missing",
        retryable: false,
        required_actions: [repair],
      });
      await f.expectAnswer(null);
      const sourceJob = f.plan.body["jobId"];
      expect(f.started).toEqual([sourceJob]);
      if (!claim) return;
      if (outcome === "sealed") {
        expect(await claim.settle()).toMatchObject({
          status: 200,
          body: { status: "turn_sealed", turnId },
        });
        expect(await claim.create()).toMatchObject({
          status: 409,
          body: { code: "thread_turn_initial_dispatch_closed" },
        });
        expect(f.sql.graph.threads.getTurn(turnId)?.enqueue_error).toEqual(before);
        expect(f.sql.graph.commands.queries.count()).toBe(1);
        expect(f.started).toEqual([sourceJob]);
        return;
      }
      const delayed = await claim.create();
      expect(delayed).toMatchObject({ status: 200, body: { turnId, jobId: expect.any(String) } });
      const { jobId } = delayed.body;
      expect(await f.settled(jobId)).toMatchObject({ state: "succeeded" });
      expect(await claim.settle()).toMatchObject({
        status: 200,
        body: { status: "accepted", handle: { jobId, turnId } },
      });
      expect(f.sql.graph.commands.queries.count()).toBe(2);
      expect(f.started).toEqual([sourceJob, jobId]);
      await f.expectAnswer(turnId);
    },
  );

  it("a seal closes obsolete Retry in a historical no-job refusal without losing its cause", async () => {
    const f = await planFixture();
    const claim = await f.issue(f.body);
    const cause = { code: "termination_unconfirmed", status: 409, retryable: true };
    const enqueue = vi.spyOn(f.runtime.client, "enqueue");
    const actions = ["Retry this turn.", "Inspect the engine's storage diagnostics."];
    enqueue.mockRejectedValueOnce(
      Object.assign(new Error("enqueue temporarily failed"), cause, {
        requiredActions: actions,
      }),
    );
    const refused = await claim.create();
    expect(refused).toMatchObject({
      status: cause.status,
      body: { code: cause.code, retryable: true },
    });
    const turnId = refused.body["context"]["turnId"] as string;
    const before = f.sql.graph.threads.getTurn(turnId)?.enqueue_error;
    expect(before).toMatchObject({ code: cause.code, retryable: true });
    await f.expectAnswer(turnId);
    expect(await claim.settle()).toMatchObject({
      status: 200,
      body: { status: "turn_sealed", turnId },
    });
    const sealed = f.sql.graph.threads.getTurn(turnId)?.enqueue_error;
    expect(sealed).toEqual({
      ...before,
      retryable: false,
      required_actions: ["Send a new message if you still want to start work."],
      context: { ...before?.context, previousRequiredActions: actions },
    });
    await f.expectAnswer(null);
    expect(await claim.create()).toMatchObject({
      status: 409,
      body: { code: "thread_turn_initial_dispatch_closed" },
    });
    expect(await f.call(`${f.path}/${turnId}/retry`, {}, "retry")).toMatchObject({
      status: 409,
      body: {
        code: "http_409",
        message: expect.stringContaining(
          "no recorded enqueue attempt to replay; send a new message instead",
        ),
        retryable: false,
        context: { turnId },
      },
    });
    expect(f.sql.graph.threads.getTurn(turnId)?.enqueue_error).toEqual(sealed);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(f.started).toEqual([f.plan.body["jobId"]]);
    const next = await f.call(f.path, f.body, "replacement");
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    expect(next.body["turnId"]).not.toBe(turnId);
    expect(await f.settled(next.body["jobId"])).toMatchObject({ state: "succeeded" });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(f.started).toEqual([f.plan.body["jobId"], next.body["jobId"]]);
    await f.expectAnswer(next.body["turnId"]);
  });
});

describe("the runner's start-claim barrier", () => {
  it("keeps a stopped claimed plan answer inline and admits a distinct explicit Retry", async () => {
    const f = await fixture();
    const thread = f.sql.graph.threads.createThread({ mode: "plan" });
    const key = "answer-once";
    const body = { prompt: "Use the existing API", answersPlanRunId: "run-plan" };
    const request = { threadId: thread.id, body };
    const claim = f.sql.graph.threads.issueStartClaim({
      operation: "thread.turn.create",
      threadId: thread.id,
      key,
      request,
    });
    const turn = f.sql.graph.threads.createTurn(thread.id, body.prompt, {
      answersPlanRunId: body.answersPlanRunId,
      idempotency: { key, client: "control-api", request, startClaim: claim.claimId },
    });
    let release = () => {};
    const flushed = vi.spyOn(f.sql.store, "flushed").mockImplementationOnce(
      () =>
        new Promise<void>((done) => {
          release = done;
        }),
    );
    cleanup.push(() => release());
    const run = { ...RUN, mode: "plan", prompt: body.prompt, threadId: thread.id, turnId: turn.id };
    const original = await f.runtime.client.enqueue(run, {
      idempotencyKey: key,
      clientId: "control-api",
      operation: "thread.turn.create",
      idempotencyRequest: request,
      startClaim: claim.claimId,
    });
    await vi.waitFor(() => expect(flushed).toHaveBeenCalledTimes(1));
    await f.runtime.client.cancel(original.id);
    release();
    const stopped = await f.settled(original.id);
    expect(stopped).toMatchObject({ state: "cancelled", errorCode: "user_cancelled" });
    expect(f.sql.graph.threads.getTurn(turn.id)).toMatchObject({
      run_id: null,
      answers_plan_run_id: body.answersPlanRunId,
      enqueue_error: { code: "user_cancelled", retryable: true },
    });
    expect(f.started).toEqual([]);
    const retry = await f.runtime.client.enqueue(run, {
      idempotencyKey: "explicit-retry",
      clientId: "control-api",
      operation: "thread.turn.retry",
    });
    expect(await f.settled(retry.id)).toMatchObject({ state: "succeeded" });
    expect(f.started).toEqual([retry.id]);
    expect(
      f.sql.graph.threads.settleStartClaim({
        claimId: claim.claimId,
        operation: claim.operation,
        threadId: thread.id,
        key,
        requestDigest: claim.requestDigest,
      }),
    ).toMatchObject({ commandId: original.id });
  });

  it("begins a claimed job's work only once the barrier proves its acceptance; an unclaimed job takes none", async () => {
    const f = await fixture();
    let release = () => {};
    const flushed = vi.spyOn(f.sql.store, "flushed").mockImplementation(
      () =>
        new Promise<void>((done) => {
          release = () => done();
        }),
    );
    // Runs before the runtime stops, should the test fail while the barrier is held.
    cleanup.push(() => release());
    const { id } = await f.claimedRun();
    await vi.waitFor(() => expect(flushed).toHaveBeenCalledTimes(1));
    expect((await f.runtime.client.status(id)).state).toBe("running");
    expect(f.started).toEqual([]);
    release();
    expect(await f.settled(id)).toMatchObject({ state: "succeeded" });
    expect(f.started).toEqual([id]);

    const plain = await f.runtime.client.enqueue(
      { ...RUN, prompt: "Review it once more" },
      { idempotencyKey: "attempt-2", clientId: "control-api" },
    );
    expect(await f.settled(plain.id)).toMatchObject({ state: "succeeded" });
    expect(f.started).toEqual([id, plain.id]);
    expect(flushed).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "Stop settles before the barrier, which later fails: %s",
    async (reject) => {
      const f = await fixture();
      let release!: () => void;
      const proof = new Promise<void>((done, fail) => {
        release = () => (reject ? fail(unavailable()) : done());
      });
      const flushed = vi
        .spyOn(f.sql.store, "flushed")
        .mockReturnValueOnce(proof)
        .mockImplementation(async () => {});
      const { claim, id } = await f.claimedRun();
      try {
        await vi.waitFor(() => expect(flushed).toHaveBeenCalledTimes(1));
        await f.runtime.client.cancel(id);
        expect(await f.settled(id)).toMatchObject({
          state: "cancelled",
          errorCode: "user_cancelled",
        });
      } finally {
        release();
        await proof.catch(() => {});
      }
      if (reject) await vi.waitFor(() => expect(flushed).toHaveBeenCalledTimes(2));
      expect(await f.runtime.client.status(id)).toMatchObject({
        state: "cancelled",
        errorCode: "user_cancelled",
      });
      expect(f.started).toEqual([]);
      // Accepted, then stopped: settle answers the job, never a refusal.
      expect(
        f.sql.graph.threads.settleStartClaim({
          claimId: claim.claimId,
          operation: "run.create",
          threadId: null,
          key: KEY,
          requestDigest: claim.requestDigest,
        }),
      ).toMatchObject({ state: "consumed", target: { kind: "command", id } });
    },
  );

  it("fails a claimed job before its work when the barrier cannot prove its acceptance", async () => {
    const f = await fixture();
    const flushed = vi.spyOn(f.sql.store, "flushed").mockRejectedValue(unavailable());
    const { claim, id } = await f.claimedRun();
    expect(await f.settled(id)).toMatchObject({
      state: "failed",
      errorCode: "store_flush_unavailable",
      errorStatus: 503,
      errorRetryable: true,
      errorRequiredActions: [
        "Settle this exact start claim with its recorded tuple and key before taking another action.",
      ],
    });
    // One retry after a worker death, then the job ends before its work begins.
    expect(flushed).toHaveBeenCalledTimes(2);
    expect(f.started).toEqual([]);
    // The claim stays consumed by the accepted job: settle answers accepted, never refused.
    expect(
      f.sql.graph.threads.settleStartClaim({
        claimId: claim.claimId,
        operation: "run.create",
        threadId: null,
        key: KEY,
        requestDigest: claim.requestDigest,
      }),
    ).toMatchObject({ state: "consumed", target: { kind: "command", id } });
  });

  it("governs a claimed turn's dispatch job through its turn", async () => {
    const f = await fixture();
    const flushed = vi.spyOn(f.sql.store, "flushed").mockRejectedValue(unavailable());
    const thread = f.sql.graph.threads.createThread({});
    const body = { prompt: "Check the candidate" };
    const request = { threadId: thread.id, body };
    const claim = f.sql.graph.threads.issueStartClaim({
      operation: "thread.turn.create",
      threadId: thread.id,
      key: KEY,
      request,
    });
    const turn = f.sql.graph.threads.createTurn(thread.id, body.prompt, {
      idempotency: { key: KEY, client: "control-api", request, startClaim: claim.claimId },
    });
    // The dispatch carries no claim of its own: the claim names the turn.
    const { id } = await f.runtime.client.enqueue(
      { ...RUN, prompt: body.prompt, threadId: thread.id, turnId: turn.id },
      {
        idempotencyKey: KEY,
        clientId: "control-api",
        operation: "thread.turn.create",
        idempotencyRequest: request,
      },
    );
    expect(await f.settled(id)).toMatchObject({
      state: "failed",
      errorCode: "store_flush_unavailable",
    });
    expect(flushed).toHaveBeenCalledTimes(2);
    expect(f.started).toEqual([]);
    // The turn keeps its refusal and stays the claim's positive evidence.
    expect(f.sql.graph.threads.getTurn(turn.id)).toMatchObject({
      run_id: null,
      enqueue_error: expect.objectContaining({ code: "store_flush_unavailable" }),
    });
    expect(
      f.sql.graph.threads.settleStartClaim({
        claimId: claim.claimId,
        operation: claim.operation,
        threadId: thread.id,
        key: KEY,
        requestDigest: claim.requestDigest,
        observeOnly: true,
      }),
    ).toMatchObject({ state: "consumed", target: { kind: "turn", id: turn.id }, commandId: id });
  });
});
