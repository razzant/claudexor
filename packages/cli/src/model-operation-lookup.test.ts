import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTROL_PROTOCOL_MAJOR,
  ControlModelOperationDetail,
  ControlOperationCatalog,
  ModelCallRequest,
  ModelOperationReceipt,
  ModelUsage,
} from "@claudexor/schema";
import { expect, it, vi } from "vitest";
import { ACCOUNT_CREDITS_HEADER } from "../../control-api/src/account-credits-read.js";
import { resolveControlProtocol } from "../../control-api/src/control-protocol.js";
import { handleModelRoute, type ModelRouteServices } from "../../control-api/src/model-routes.js";
import {
  ModelOperations,
  type ModelOperationDependencies,
} from "../../daemon/src/model-operations.js";
import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import { modelOperationControlServices } from "./model-operation-control.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";

const route = "/model-operations";
const readback = `${route}/lookup`;
const key = { "idempotency-key": "raw-lookup" };
const optedIn = { [ACCOUNT_CREDITS_HEADER]: "1" };

function fixture(services: Partial<ModelRouteServices>) {
  return async (url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const req = new IncomingMessage(new Socket());
    req.url = `/v2${url}`;
    req.headers = headers;
    const res = new ServerResponse(req);
    const readBody = vi.fn(async () => body);
    const json = vi.fn<(res: ServerResponse, status: number, body: unknown) => void>();
    const requestError =
      vi.fn<(res: ServerResponse, error: unknown, fallback?: 400 | 500) => void>();
    const handled = await handleModelRoute(
      { services, readBody, json, requestError },
      body === undefined ? "GET" : "POST",
      url.split("?")[0]!,
      req,
      res,
    );
    return { handled, readBody, json, requestError, res };
  };
}

it("advertises a read-only POST separate from create, with the same identity parameters", async () => {
  const catalog = await resolveControlProtocol({
    method: "GET",
    requestPath: "/v2/operations",
    requestedMajor: String(CONTROL_PROTOCOL_MAJOR),
    readBody: async () => undefined,
  });
  if (catalog.kind !== "response") throw new Error("operation catalog not served");
  expect(catalog.status).toBe(200);
  const ops = ControlOperationCatalog.parse(catalog.body).operations;
  const create = ops.find((op) => op.method === "POST" && op.path === `/v2${route}`);
  expect(create).toMatchObject({ mutability: "mutating", completion: "durable_handle" });
  const lookup = ops.find((op) => op.method === "POST" && op.path === `/v2${readback}`);
  expect(lookup).toMatchObject({
    id: "post:model-operations.lookup",
    mutability: "read_only",
    completion: "immediate",
    requestSchema: "ControlModelOperationCreateRequest",
    responseSchema: "ControlModelOperationDetail",
    idempotency: "key_required",
    parameters: create!.parameters,
  });
});

it("does not fall back to the create service when lookup is unavailable", async () => {
  const createModelOperation = vi.fn();
  const result = await fixture({ createModelOperation })(readback, {}, key);
  expect(result.handled).toBe(false);
  expect(result.readBody).not.toHaveBeenCalled();
  expect(result.json).not.toHaveBeenCalled();
  expect(createModelOperation).not.toHaveBeenCalled();
});

let dispose: (() => Promise<() => void>) | undefined;
afterEachClosed(async () => {
  const close = dispose;
  dispose = undefined;
  return close?.();
});

it("recovers a lost create response from SQL without touching payload custody or admitting work", async () => {
  const now = "2026-12-15T00:00:00.000Z";
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-model-lookup-")));
  const sql = await sqlFixture(root, () => new Date(now));
  const commands = sql.graph.commands.current();
  const payloads = sql.graph.resources;
  const resources = vi.fn(() => payloads);
  const enqueue = vi.fn(
    async (envelope: Parameters<ModelOperationDependencies["enqueue"]>[0]) =>
      commands.accept({
        id: "lookup-fixture",
        params: envelope.request,
        idempotencyParams: envelope.idempotencyRequest,
        idempotencyKey: envelope.idempotencyKey,
        clientId: envelope.clientId,
        operation: envelope.operation,
      }).record,
  );
  const resolve = vi.fn(async () => {
    throw new Error("lookup must not select a model route");
  });
  const cancel = vi.fn();
  const model = new ModelOperations({
    commands: sql.graph.commands,
    resourceQueries: sql.graph.commands.queries,
    resources,
    enqueue,
    resolve,
    cancel,
    now: () => new Date(now),
  });
  dispose = async () => {
    model.close();
    await sql.close();
    return () => rmSync(root, { recursive: true, force: true });
  };
  const call = fixture(modelOperationControlServices(model, () => null));
  const input = Buffer.from(
    JSON.stringify(
      ModelCallRequest.parse({
        source: "codex",
        model: "fixture-model",
        account: { mode: "auto" },
        messages: [{ role: "user", content: "One operation only" }],
      }),
    ),
  );
  const request = await payloads.publishModel(input);
  const creditApproval = { client: "ouroboros", revisions: ["revision-one"] };
  const body = { request, creditApproval };
  const flags = [
    "captureFailureEvidence",
    "captureEffortEvidence",
    "captureRoutingEvidence",
    "typedRefusals",
    "includeModelLimits",
  ];
  const query = `?${flags.map((flag) => `${flag}=true`).join("&")}`;
  const read = (input: unknown = body, suffix = query, headers: Record<string, string> = optedIn) =>
    call(readback + suffix, input, { ...key, ...headers });
  const rows = () =>
    sql.store.prepare("SELECT * FROM idempotency ORDER BY owner,pid,key_digest").all();

  const before = rows();
  const miss = await read();
  expect(miss.handled).toBe(true);
  expect(miss.json).not.toHaveBeenCalled();
  expect(miss.requestError).toHaveBeenCalledWith(
    miss.res,
    expect.objectContaining({ status: 404, code: "model_operation_not_found" }),
    500,
  );
  expect(rows()).toEqual(before);
  expect(sql.records()).toEqual([]);
  expect(resources).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();

  // The original submission may arrive after a miss. Discard the returned handle
  // as if the client lost this response; readback must still find the queued row.
  const created = await call(route + query, body, key);
  expect(created.json).toHaveBeenCalledWith(created.res, 202, expect.anything());
  const [record] = sql.records();
  expect(record?.params).toMatchObject({ creditApproval });
  const id = record!.id;
  resources.mockClear();
  const queued = await read();
  expect(queued.json).toHaveBeenCalledWith(
    queued.res,
    200,
    expect.objectContaining({ id, state: "queued", admission: null }),
  );
  expect(resources).not.toHaveBeenCalled();

  const responseRef = await payloads.publishModel(Buffer.from('{"fixture":"result"}'));
  // Use synthetic terminal evidence; this test drives no provider or scheduler.
  const creditAdmission = {
    client: "ouroboros",
    harnessId: "codex",
    profileId: "fixture",
    payerId: "payer-fixture",
  };
  const receipt = ModelOperationReceipt.parse({
    lifecycle: "succeeded",
    dispatch: {
      state: "response_received",
      startedAt: now,
      route: {
        source: "codex",
        credentialProfileId: "fixture",
        accountFingerprint: "fixture",
        model: "fixture-model",
      },
      creditAdmission,
    },
    response: {
      state: "ready",
      ref: responseRef,
      readyAt: now,
      expiresAt: "2027-01-14T00:00:00.000Z",
    },
    usage: ModelUsage.parse({}),
    cost: null,
    problem: null,
  });
  commands.update(id, { state: "succeeded", startedAt: now, finishedAt: now, result: receipt });
  model.onCommandTerminal(commands.get(id)!);
  expect(() => payloads.readModel(request)).toThrow(/no such resource/);
  resources.mockClear();
  const readReady = await read();
  expect(readReady.json).toHaveBeenCalledWith(
    readReady.res,
    200,
    expect.objectContaining({ id, response: receipt.response, dispatch: receipt.dispatch }),
  );
  expect(resources).not.toHaveBeenCalled();

  model.acknowledge(id, responseRef.sha256);
  expect(() => payloads.readModel(responseRef)).toThrow(/no such resource/);
  // Create would clean up a redundant upload; lookup must not consume or release it.
  const copy = await payloads.publishModel(input);
  expect(copy.resourceId).not.toBe(request.resourceId);
  resources.mockClear();
  const bindings = rows();
  const records = sql.records();
  for (const [lookupRequest, headers] of [
    [body, optedIn],
    [{ ...body, request: copy }, {}],
  ] as const) {
    const found = await read(lookupRequest, query, headers);
    const detail = ControlModelOperationDetail.parse(found.json.mock.lastCall?.[2]);
    expect(found.handled).toBe(true);
    expect(found.json).toHaveBeenCalledWith(found.res, 200, detail);
    expect(found.res.getHeader("vary")).toBe(ACCOUNT_CREDITS_HEADER);
    const addressed = await call(`${route}/${id}`, undefined, headers);
    expect(addressed.json).toHaveBeenCalledWith(addressed.res, 200, detail);
    expect(detail).toMatchObject({
      id,
      state: "succeeded",
      cost: null,
      response: { state: "acknowledged", ref: responseRef },
    });
    if (ACCOUNT_CREDITS_HEADER in headers)
      expect(detail.dispatch.creditAdmission).toEqual(creditAdmission);
    else expect(detail.dispatch).not.toHaveProperty("creditAdmission");
  }
  for (const [changed, suffix] of [
    [{ ...body, creditApproval: { ...creditApproval, revisions: ["revision-two"] } }, query],
    [{ ...body, creditApproval: { ...creditApproval, client: "claudexor" } }, query],
    [{ ...body, creditApproval: undefined }, query],
    [{ ...body, request: { ...request, sizeBytes: request.sizeBytes + 1 } }, query],
    [{ ...body, request: { ...request, sha256: `sha256:${"0".repeat(64)}` } }, query],
    ...flags.map((flag) => [body, query.replace(`${flag}=true`, `${flag}=false`)] as const),
  ] as const) {
    const mismatch = await read(changed, suffix);
    expect(mismatch.json).not.toHaveBeenCalled();
    expect(mismatch.requestError).toHaveBeenCalledWith(
      mismatch.res,
      expect.objectContaining({ status: 409, code: "idempotency_conflict" }),
      500,
    );
  }
  expect(rows()).toEqual(bindings);
  expect(sql.records()).toEqual(records);
  expect(payloads.readModel(copy)).toEqual(input);
  expect(resources).not.toHaveBeenCalled();
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(resolve).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
});
