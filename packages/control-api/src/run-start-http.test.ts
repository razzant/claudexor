import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ControlProblem, type ControlRunStartRequest } from "@claudexor/schema";
import { DaemonTransportError } from "../../daemon/src/client-errors.js";
import { DaemonControlApiServer, type DaemonFacadeClient } from "./daemon-server.js";
import { normalizeRunStartRequest } from "./run-start.js";
import { afterEachClosed } from "../../cli/src/test-support/after-each-closed.js";

const roots: string[] = [];
const stores: Array<Awaited<ReturnType<typeof sqlFixture>>> = [];
const servers: DaemonControlApiServer[] = [];
const token = "run-start-test-token";
const sameKeyAction = "Retry the same operation with the same Idempotency-Key.";
type Route = "create" | "retry";
const recoveryAction = (route: Route) =>
  route === "retry"
    ? sameKeyAction
    : "Observe the original request or known job; do not create again on this answer.";

afterEachClosed(async () => {
  // This test's entries, taken before its closes: a late close or a later test never reaches
  // another test's.
  const ownedRoots = roots.splice(0);
  const ownedStores = stores.splice(0);
  for (const server of servers.splice(0)) await server.stop();
  for (const sql of ownedStores) await sql.close();
  return () => {
    for (const root of ownedRoots) rmSync(root, { recursive: true, force: true });
  };
});

/** Real HTTP and SQL command authority, with no daemon process or harness execution. */
async function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "claudexor-start-http-")));
  roots.push(root);
  const sql = await sqlFixture(root);
  stores.push(sql);
  const store = sql.graph.commands.current();
  const queries = sql.graph.commands.queries;
  const sources: Array<{ id: string; params?: unknown }> = [];
  const request = normalizeRunStartRequest({
    mode: "agent",
    prompt: "inspect the project",
    access: "readonly",
    scope: { kind: "project", root },
  });
  function accept(
    params: unknown,
    key: string,
    operation = "run.create",
    idempotencyParams = params,
  ) {
    const accepted = store.accept({
      id: `job-${queries.count() + 1}`,
      params,
      idempotencyKey: key,
      clientId: "control-api",
      operation,
      idempotencyParams,
    });
    if (!accepted.reused) {
      store.update(accepted.record.id, {
        state: "running",
        runId: `run-${accepted.record.id}`,
        taskId: `task-${accepted.record.id}`,
        runDir: root,
      });
    }
    return store.get(accepted.record.id)!;
  }
  const source = accept(request, "source-a");
  store.update(source.id, { state: "succeeded" });
  const otherSource = accept({ ...request, prompt: "inspect the other module" }, "source-b");
  store.update(otherSource.id, { state: "succeeded" });

  const findAccepted = vi.fn<NonNullable<DaemonFacadeClient["findAccepted"]>>(
    async (params, options) =>
      store.find({
        params,
        idempotencyKey: options.idempotencyKey,
        clientId: options.clientId ?? "daemon-client",
        operation: options.operation,
        idempotencyParams: options.idempotencyRequest,
      }),
  );
  const enqueue = vi.fn<DaemonFacadeClient["enqueue"]>(async (params, options) => {
    const record = accept(
      params,
      options!.idempotencyKey!,
      options?.operation,
      options?.idempotencyRequest,
    );
    return { id: record.id, state: record.state };
  });
  const preflight = vi.fn(async (_request: ControlRunStartRequest) => undefined);
  const server = new DaemonControlApiServer({
    token,
    services: { preflightRunRequirements: preflight },
    daemon: {
      findAccepted,
      enqueue,
      async status(id) {
        const record = store.get(id);
        if (!record) throw new Error(`missing job ${id}`);
        return record;
      },
      async list(query) {
        if (!("id" in query)) throw new Error("expected an addressed source lookup");
        const matches = queries.select(query);
        sources.push(...matches);
        return matches;
      },
      async cancel() {
        throw new Error("lookup cannot cancel an accepted command");
      },
    },
  });
  servers.push(server);
  const { host, port } = await server.start();
  function post(route: Route, key = "request-key", original = request, retryId = source.runId!) {
    return fetch(`http://${host}:${port}/v2/runs${route === "retry" ? `/${retryId}/retry` : ""}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "X-Claudexor-Protocol-Major": "3",
        "Idempotency-Key": key,
      },
      body: JSON.stringify(route === "create" ? original : {}),
    });
  }
  return {
    store,
    queries,
    sources,
    request,
    source,
    otherSource,
    findAccepted,
    enqueue,
    preflight,
    accept,
    post,
  };
}

describe.each(["create", "retry"] as const)("%s idempotency HTTP composition", (route) => {
  it("returns a real CommandStore conflict without losing the earlier accepted body", async () => {
    const f = await fixture();
    const sourceParams = structuredClone(f.store.get(f.source.id)!.params);
    const first = await f.post(route);
    expect(first.status).toBe(200);
    const accepted = (await first.json()) as { jobId: string; runId: string; retryOf?: string };
    const original = structuredClone(f.store.get(accepted.jobId));
    expect(accepted.jobId).not.toBe(f.source.id);
    expect(original).toMatchObject({ state: "running", runId: accepted.runId });
    expect(accepted.runId).toBeTruthy();
    const key = { idempotencyKey: "request-key", clientId: "control-api" };
    const [params, options] = f.enqueue.mock.calls[0]!;
    expect(options).toMatchObject(key);
    if (route === "retry") {
      expect(accepted.retryOf).toBe(f.source.runId);
      expect(options).toMatchObject({
        operation: "run.retry",
        idempotencyRequest: { retryOf: f.source.runId },
      });
      expect(params).toMatchObject({
        prompt: "inspect the project",
        parentRunId: f.source.runId,
        retryOf: f.source.runId,
      });
      expect(f.sources[0]?.id).toBe(f.source.id);
      expect(f.sources[0]?.params).toEqual(sourceParams);
      expect(f.store.get(f.source.id)!.params).toEqual(sourceParams);
    } else {
      expect(options?.idempotencyRequest).toEqual(params);
    }
    f.preflight.mockRejectedValue(
      Object.assign(new Error("Git became unavailable"), { status: 503, code: "git_unavailable" }),
    );
    const conflictingRequest = { ...f.request, prompt: "a different body" };
    const conflictingIdentity =
      route === "create" ? conflictingRequest : { retryOf: f.otherSource.runId };
    // The canonical producer has code/status and no retryable field.
    let producerError: unknown;
    try {
      f.store.find({
        params: conflictingRequest,
        idempotencyKey: "request-key",
        clientId: "control-api",
        operation: route === "create" ? "run.create" : "run.retry",
        idempotencyParams: conflictingIdentity,
      });
    } catch (error) {
      producerError = error;
    }
    expect(producerError).toMatchObject({ code: "idempotency_conflict", status: 409 });
    expect(producerError).not.toHaveProperty("retryable");

    const conflict = await f.post(route, "request-key", conflictingRequest, f.otherSource.runId!);
    expect(conflict.status).toBe(409);
    expect(ControlProblem.parse(await conflict.json())).toMatchObject({
      code: "idempotency_conflict",
      retryable: false,
    });
    expect(f.store.get(accepted.jobId)).toEqual(original);
    const replay = await f.post(route);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(accepted);
    expect(f.findAccepted).toHaveBeenCalledTimes(3);
    for (const [index, [lookup, identity]] of f.findAccepted.mock.calls.entries()) {
      expect(identity).toMatchObject(key);
      if (route === "retry") {
        const retryOf = index === 1 ? f.otherSource.runId : f.source.runId;
        expect(identity).toMatchObject({ operation: "run.retry", idempotencyRequest: { retryOf } });
      } else {
        expect(identity.idempotencyRequest).toEqual(lookup);
      }
    }
    expect(f.preflight).toHaveBeenCalledTimes(1);
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    expect(f.queries.count()).toBe(3);
  });

  it("exposes actual CommandStore key validation as a definite 400", async () => {
    const f = await fixture();
    f.findAccepted.mockImplementation(async () =>
      f.store.find({ params: f.request, idempotencyKey: "", clientId: "control-api" }),
    );
    const response = await f.post(route);
    expect(response.status).toBe(400);
    expect(ControlProblem.parse(await response.json())).toMatchObject({
      code: "invalid_idempotency_key",
      retryable: false,
    });
    expect(f.preflight).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.queries.count()).toBe(2);
  });

  it.each([
    [
      "transport timeout",
      (): Error => new DaemonTransportError("claudexor.findAccepted", "timeout"),
      "daemon_busy",
      503,
    ],
    [
      "transport unavailable",
      (): Error => new DaemonTransportError("claudexor.findAccepted", "unavailable"),
      "daemon_unavailable",
      503,
    ],
    ["untyped exception", (): Error => new Error("index unreadable"), undefined, undefined],
    ["untyped value", (): string => "index unreadable", undefined, undefined],
    [
      "unavailable partition",
      (): Error =>
        Object.assign(new Error("journal partition quarantined"), {
          code: "partition_unavailable",
          status: 503,
        }),
      "partition_unavailable",
      503,
    ],
    [
      "read-side forbidden",
      (): Error =>
        Object.assign(new Error("index forbidden"), {
          code: "index_forbidden",
          status: 403,
          retryable: false,
        }),
      "index_forbidden",
      403,
    ],
    [
      "read-side rate limit",
      (): Error =>
        Object.assign(new Error("index rate limited"), {
          code: "index_rate_limited",
          status: 429,
          retryable: false,
        }),
      "index_rate_limited",
      429,
    ],
  ] as const)(
    "keeps %s unknown with its cause and the operation-specific action",
    async (_name, error, code, status) => {
      const f = await fixture();
      const failure = error();
      const message = typeof failure === "string" ? failure : failure.message;
      f.findAccepted.mockRejectedValue(failure);
      const response = await f.post(route);
      expect(response.status).toBe(503);
      const problem = ControlProblem.parse(await response.json());
      expect(problem).toMatchObject({
        code: "idempotency_status_unavailable",
        retryable: true,
        requiredActions: [recoveryAction(route)],
        context: {
          stage: "lookup_before_preflight",
          cause: {
            message,
            requiredActions: [],
            context: {},
            ...(code ? { code, status } : {}),
          },
        },
      });
      if (!code) {
        expect(problem.context.cause).not.toHaveProperty("code");
        expect(problem.context.cause).not.toHaveProperty("retryable");
      }
      expect(problem.context).not.toHaveProperty("preflight");
      expect(f.findAccepted).toHaveBeenCalledTimes(1);
      expect(f.preflight).not.toHaveBeenCalled();
      expect(f.enqueue).not.toHaveBeenCalled();
      expect(f.queries.count()).toBe(2);
    },
  );

  it("keeps failed lookup two distinct from preflight and redacts both through the wire", async () => {
    const f = await fixture();
    const secret = `sk-${"a".repeat(48)}`;
    const refusal = Object.assign(new Error(`access unavailable ${secret}`), {
      code: "preflight_unavailable",
      status: 403,
      retryable: false,
      requiredActions: [`Restore access ${secret}.`],
      context: { phase: "requirements", detail: secret },
    });
    const lookupError = Object.assign(
      new DaemonTransportError("claudexor.findAccepted", "timeout"),
      {
        context: { transport: "rpc", detail: secret },
        requiredActions: [`Inspect the daemon ${secret}.`],
      },
    );
    f.findAccepted.mockResolvedValueOnce(null).mockRejectedValueOnce(lookupError);
    f.preflight.mockRejectedValue(refusal);
    const response = await f.post(route);
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).not.toContain(secret);
    expect(text).not.toContain("stack");
    const problem = ControlProblem.parse(JSON.parse(text));
    expect(problem).toMatchObject({
      code: "idempotency_status_unavailable",
      retryable: true,
      requiredActions: [recoveryAction(route)],
      context: {
        stage: "lookup_after_preflight",
        cause: {
          code: "daemon_busy",
          status: 503,
          retryable: true,
          message: "daemon RPC timeout (claudexor.findAccepted)",
          requiredActions: [expect.stringContaining("Inspect the daemon")],
          context: { transport: "rpc" },
        },
        preflight: {
          code: "preflight_unavailable",
          status: 403,
          retryable: false,
          message: expect.stringContaining("access unavailable"),
          requiredActions: [expect.stringContaining("Restore access")],
          context: { phase: "requirements" },
        },
      },
    });
    expect(f.findAccepted).toHaveBeenCalledTimes(2);
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.queries.count()).toBe(2);
  });

  it.each([
    [
      Object.assign(new Error("access unavailable"), {
        code: "preflight_unavailable",
        status: 403,
        retryable: false,
      }),
      403,
      "preflight_unavailable",
    ],
    [new Error("mutable capability disappeared"), 400, "invalid_request"],
  ] as const)(
    "returns the preflight refusal only after two confirmed misses (%s)",
    async (error, status, code) => {
      const f = await fixture();
      const message = error.message;
      f.preflight.mockRejectedValue(error);
      const response = await f.post(route);
      expect(response.status).toBe(status);
      expect(ControlProblem.parse(await response.json())).toMatchObject({
        code,
        message,
        retryable: false,
        context: {},
      });
      expect(f.preflight).toHaveBeenCalledOnce();
      expect(f.findAccepted).toHaveBeenCalledTimes(2);
      expect(f.enqueue).not.toHaveBeenCalled();
    },
  );

  it("recovers a command accepted during failing preflight without enqueuing again", async () => {
    const f = await fixture();
    let enter!: (params: ControlRunStartRequest) => void;
    const entered = new Promise<ControlRunStartRequest>((resolve) => {
      enter = resolve;
    });
    let resume!: () => void;
    const pendingCheck = new Promise<void>((resolve) => {
      resume = resolve;
    });
    f.preflight.mockImplementation(async (request) => {
      enter(request);
      await pendingCheck;
      throw Object.assign(new Error("mutable requirements disappeared"), { status: 503 });
    });
    const pending = f.post(route);
    const params = await Promise.race([
      entered,
      pending.then(() => {
        throw new Error("answered before preflight");
      }),
    ]);
    let raced: ReturnType<typeof f.accept>;
    try {
      expect(f.findAccepted).toHaveBeenCalledTimes(1);
      raced = f.accept(
        params,
        "request-key",
        route === "create" ? "run.create" : "run.retry",
        route === "create" ? params : { retryOf: f.source.runId },
      );
    } finally {
      resume();
    }
    const response = await pending;
    expect(response.status).toBe(200);
    const accepted = (await response.json()) as { jobId: string; runId: string };
    expect(accepted).toMatchObject({ jobId: raced.id, runId: raced.runId });
    expect(f.store.get(accepted.jobId)?.state).toBe("running");
    expect(f.findAccepted).toHaveBeenCalledTimes(2);
    expect(f.enqueue).not.toHaveBeenCalled();
    const replay = await f.post(route);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(accepted);
    expect(f.findAccepted).toHaveBeenCalledTimes(3);
    for (const [lookup, options] of f.findAccepted.mock.calls) {
      if (route === "create") expect(options.idempotencyRequest).toEqual(lookup);
      else
        expect(options).toMatchObject({
          operation: "run.retry",
          idempotencyRequest: { retryOf: f.source.runId },
        });
    }
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.preflight).toHaveBeenCalledTimes(1);
    expect(f.queries.count()).toBe(3);
  });
});
