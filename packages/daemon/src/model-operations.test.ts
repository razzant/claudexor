import { measureModelPreparation, recordChildLaunch } from "@claudexor/util";
import { sqlFixture } from "./store/test-support/sql-fixture.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { ModelAdapter } from "@claudexor/core";
import {
  ControlModelOperationDetail,
  ControlProblem,
  CredentialProfile,
  ModelCallRequest,
  ModelCallResult,
  ModelOperationParams,
  ModelUsage,
  type CreditAdmission,
  type ModelPayloadRef,
} from "@claudexor/schema";
import { DaemonClient } from "./client.js";
import { DaemonServer } from "./server.js";
import { ModelOperations, type ModelCreditGate } from "./model-operations.js";
import { DaemonControlApiServer } from "../../control-api/src/daemon-server.js";
import { createCodexModelAdapter } from "../../harness-codex/src/model.js";
import effortFixture from "../../schema/fixtures/effort-resolution.json" with { type: "json" };
import { afterEachClosed } from "../../cli/src/test-support/after-each-closed.js";
import { requestBodyText } from "../../harness-codex/src/test-support/request-body.js";

const cleanup: Array<() => Promise<void>> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  return () => {
    for (const remove of ownedRemovals) remove();
  };
});

function holdOperation() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
}

const request = (content = "own conversation") =>
  ModelCallRequest.parse({
    source: "codex",
    model: "test-model",
    account: { mode: "pin", profileId: "fixture" },
    messages: [{ role: "system", content }],
  });
const route = {
  source: "codex",
  credentialProfileId: "fixture",
  accountFingerprint: "account-A",
  model: "test-model",
};
const result = () =>
  ModelCallResult.parse({
    outcome: "completed",
    message: { role: "assistant", content: "exact result 🦉" },
    route,
    usage: { input_tokens: 3, output_tokens: 2 },
    cost: { knowledge: "unknown", billing: "unknown", source: "fixture", provenance: ["test"] },
    appliedOptions: {},
    problem: null,
  });

async function fixture(
  invoke?: ModelAdapter["invoke"],
  history: {
    maxHistory?: number;
    idempotencyRetentionMs?: number;
    creditGate?: ModelCreditGate;
  } = {},
) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-mo-")));
  let clock = new Date();
  const sql = await sqlFixture(root, () => clock);
  const store = sql.graph.commands.current();
  const commands = sql.graph.commands;
  const resources = sql.graph.resources;
  const socket =
    process.platform === "win32" ? `\\\\.\\pipe\\cx-mo-${randomUUID()}` : join(root, "daemon.sock");
  const client = new DaemonClient(socket, "fixture-control");
  const sends = vi.fn();
  const adapter: ModelAdapter = {
    id: "codex",
    catalog: vi.fn(),
    invoke:
      invoke ??
      (async (_input, context) => {
        await context.onDispatch(route);
        sends();
        return result();
      }),
  };
  const profile = CredentialProfile.parse({
    profile_id: "fixture",
    harness_id: "codex",
    display_name: "Fixture",
    credential_kind: "config_dir_login",
    isolation_locator: join(root, "profile"),
  });
  const operations = new ModelOperations({
    commands,
    resourceQueries: commands.queries,
    resources: () => resources,
    now: () => clock,
    enqueue: (envelope) => client.call("claudexor.enqueue", envelope),
    cancel: (id, reason) => client.cancel(id, reason),
    resolve: async () => ({
      adapter,
      profile,
      creditGate: history.creditGate,
    }),
  });
  const server = new DaemonServer({
    ...history,
    // Retention ages commands on the same clock as response expiry.
    now: () => clock,
    socketPath: socket,
    token: "fixture-control",
    commands,
    maxConcurrent: 1,
    runner: (input, context) => operations.execute(input, context),
    onCommandTerminal: (record) => operations.onCommandTerminal(record),
  });
  await server.start();
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  cleanup.push(async () => {
    await server.stop();
    operations.close();
    await sql.close();
  });
  const upload = (body = request()): Promise<ModelPayloadRef> =>
    resources.publishModel(Buffer.from(JSON.stringify(body)));
  const terminal = async (id: string) => {
    await vi.waitFor(
      () => expect(["queued", "running"]).not.toContain(operations.inspect(id).state),
      { timeout: 10_000, interval: 5 },
    );
    return operations.inspect(id);
  };
  return {
    root,
    sql,
    records: sql.records,
    store,
    resources,
    operations,
    server,
    client,
    sends,
    upload,
    terminal,
    setNow: (time: Date) => {
      clock = time;
    },
  };
}

describe("model operations over the existing daemon command substrate", () => {
  it("refines a journaled send only after native connection non-delivery, retaining its attempt and replay", async () => {
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("fixture listener missing");
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    const nativeFetch = globalThis.fetch;
    const posts = vi.fn();
    const adapter = createCodexModelAdapter({
      now: () => 1900000000000,
      clientVersion: async () => ({ version: "0.156.1", source: "verified_transport" }),
      readAuthFile: async () =>
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: {
            account_id: "fixture",
            access_token: `fixture.${Buffer.from('{"exp":2100000000}').toString("base64url")}.signature`,
          },
        }),
      fetch: async (_url, init) => {
        if (init?.method !== "POST") return Response.json({ models: [{ slug: "test-model" }] });
        const running = f.records()[0]!;
        expect(f.operations.inspect(running.id).dispatch).toMatchObject({
          state: "started",
          startedAt: expect.any(String),
        });
        posts();
        return nativeFetch(`http://127.0.0.1:${address.port}`, init);
      },
    });
    const f = await fixture((input, context) =>
      adapter.invoke(input, {
        ...context,
        profile: {
          ...context.profile,
          isolation_locator: join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", "fixture"),
        },
      }),
    );
    const created = await f.operations.create(await f.upload(), "connection-proof");
    const done = await f.terminal(created.id);
    expect(done).toMatchObject({
      state: "failed",
      dispatch: {
        state: "not_started",
        startedAt: expect.any(String),
        route: { model: "test-model" },
      },
      problem: {
        code: "transport_not_delivered",
        retryable: true,
        context: {
          generationStarted: false,
          stage: "fetch",
          errorCode: "ECONNREFUSED",
          requestDelivery: { basis: "connect_failure", handedOffBytes: null },
        },
      },
    });
    const stored = f.operations.readResult(created.id);
    expect(ModelCallResult.parse(JSON.parse(stored.bytes.toString()))).toMatchObject({
      outcome: "failed",
      message: null,
      usage: { input_tokens: null },
      cost: { knowledge: "unknown", cashUsd: null },
    });
    const replay = await f.operations.create(await f.upload(), "connection-proof");
    expect(replay.id).toBe(created.id);
    expect(replay.dispatch).toEqual(done.dispatch);
    expect(f.operations.readResult(created.id).bytes.equals(stored.bytes)).toBe(true);
    expect(posts).toHaveBeenCalledTimes(1);
  });

  it("refines a journaled send to not started when the provider answers 408", async () => {
    const posts = vi.fn();
    const adapter = createCodexModelAdapter({
      now: () => 1900000000000,
      clientVersion: async () => ({ version: "0.156.1", source: "verified_transport" }),
      readAuthFile: async () =>
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: {
            account_id: "fixture",
            access_token: `fixture.${Buffer.from('{"exp":2100000000}').toString("base64url")}.signature`,
          },
        }),
      fetch: async (_url, init) => {
        if (init?.method !== "POST") return Response.json({ models: [{ slug: "test-model" }] });
        posts();
        return Response.json({ error: { message: "request timeout" } }, { status: 408 });
      },
    });
    const f = await fixture((input, context) =>
      adapter.invoke(input, {
        ...context,
        profile: {
          ...context.profile,
          isolation_locator: join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", "fixture"),
        },
      }),
    );
    const created = await f.operations.create(await f.upload(), "request-timeout");
    const done = await f.terminal(created.id);
    expect(done).toMatchObject({
      state: "failed",
      dispatch: { state: "not_started", startedAt: expect.any(String) },
      problem: {
        code: "transport_not_delivered",
        retryable: true,
        context: {
          httpStatus: 408,
          generationStarted: false,
          requestDelivery: { state: "not_delivered", basis: "http_408" },
        },
      },
    });
    expect(posts).toHaveBeenCalledTimes(1);
  });

  it("keeps a publication failure after a no-generation proof unresolved", async () => {
    const f = await fixture(async (_request, context) => {
      await context.onDispatch(route);
      return {
        ...result(),
        outcome: "failed",
        message: null,
        problem: {
          code: "transport_not_delivered",
          message: "fixture proof",
          retryable: true,
          fieldErrors: {},
          requiredActions: [],
          evidenceRefs: [],
          context: {
            generationStarted: false,
            requestDelivery: { state: "not_delivered", basis: "incomplete_upload" },
          },
        },
      };
    });
    const ref = await f.upload();
    const publish = vi.spyOn(f.resources, "publishModel").mockImplementation(() => {
      throw new Error("fixture publication unavailable");
    });
    const created = await f.operations.create(ref, "proof-not-published");
    const done = await f.terminal(created.id);
    expect(publish).toHaveBeenCalledOnce();
    expect(JSON.parse(Buffer.from(publish.mock.calls[0]![0]).toString()).problem).toMatchObject({
      code: "transport_not_delivered",
      context: {
        generationStarted: false,
        requestDelivery: { state: "not_delivered", basis: "incomplete_upload" },
      },
    });
    expect(done).toMatchObject({
      state: "interrupted",
      dispatch: { state: "unknown", startedAt: expect.any(String) },
      response: { state: "absent" },
      problem: { message: "fixture publication unavailable" },
    });
  });

  it.each([undefined, false, true])(
    "captures effort only with negotiated intent (%s) through HTTP, restart, replay and ACK",
    async (captureEffortEvidence) => {
      const posts = vi.fn();
      const adapter = createCodexModelAdapter({
        now: () => 1900000000000,
        clientVersion: async () => ({ version: "0.156.1", source: "verified_transport" }),
        readAuthFile: async () =>
          JSON.stringify({
            auth_mode: "chatgpt",
            tokens: {
              account_id: "fixture",
              access_token: `fixture.${Buffer.from('{"exp":2100000000}').toString("base64url")}.signature`,
            },
          }),
        fetch: async (_url, init) => {
          if (init?.method === "POST") {
            posts(JSON.parse(await requestBodyText(init)).reasoning.effort);
            return new Response(
              `data: ${JSON.stringify({ type: "response.completed", response: { model: "test-model", output: [] } })}\n\n`,
            );
          }
          return Response.json({
            models: [
              {
                slug: "test-model",
                supported_reasoning_levels: [{ effort: "low" }, { effort: "xhigh" }],
              },
              {
                slug: "sibling",
                supported_reasoning_levels: [
                  { effort: "low" },
                  { effort: "xhigh" },
                  { effort: "ultra" },
                ],
              },
            ],
          });
        },
      });
      const f = await fixture((input, context) =>
        adapter.invoke(input, {
          ...context,
          profile: {
            ...context.profile,
            isolation_locator: join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", "fixture"),
          },
        }),
      );
      const api = new DaemonControlApiServer({
        token: "fixture-control",
        daemon: f.client,
        services: {
          createModelOperation: f.operations.create.bind(f.operations),
          getModelOperation: async (id) => f.operations.inspect(id),
          readModelResult: async (id) => f.operations.readResult(id),
          acknowledgeModelResult: async (id, digest) => f.operations.acknowledge(id, digest),
        },
      });
      const address = await api.start();
      cleanup.push(() => api.stop());
      const endpoint = `http://${address.host}:${address.port}/v2/model-operations`;
      const headers = {
        Authorization: "Bearer fixture-control",
        "X-Claudexor-Protocol-Major": "3",
        "Content-Type": "application/json",
        "Idempotency-Key": "effort-custody",
      };
      const body = request();
      body.options.reasoningEffort = effortFixture.requested;
      const ref = await f.upload(body);
      const captureQuery =
        captureEffortEvidence === undefined
          ? ""
          : `?captureEffortEvidence=${captureEffortEvidence}`;
      const post = (query = captureQuery) =>
        fetch(`${endpoint}${query}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ request: ref }),
        });
      const createdResponse = await post();
      expect(createdResponse.status).toBe(202);
      const created = ControlModelOperationDetail.parse(await createdResponse.json());
      await f.terminal(created.id);
      const response = await fetch(`${endpoint}/${created.id}/result`, { headers });
      expect(response.status).toBe(200);
      const bytes = Buffer.from(await response.arrayBuffer());
      const parsed = JSON.parse(bytes.toString());
      if (captureEffortEvidence === true) expect(parsed.effortResolution).toEqual(effortFixture);
      else expect(parsed).not.toHaveProperty("effortResolution");
      // Frozen pre-effort top-level strict result fields, including real provider echoes.
      expect(Object.keys(parsed).sort()).toEqual(
        [
          "appliedOptions",
          "cost",
          ...(captureEffortEvidence ? ["effortResolution"] : []),
          "message",
          "outcome",
          "problem",
          "route",
          "usage",
        ].sort(),
      );
      expect(parsed.appliedOptions).toEqual({});
      const stored = f.operations.readResult(created.id);
      const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      expect(stored.bytes.equals(bytes)).toBe(true);
      expect(stored.sha256).toBe(digest);
      expect(response.headers.get("etag")).toBe(`"${digest}"`);
      expect(f.operations.readResult(created.id).bytes.equals(bytes)).toBe(true);
      expect(((await (await post()).json()) as { id: string }).id).toBe(created.id);
      expect((await post(`?captureEffortEvidence=${captureEffortEvidence !== true}`)).status).toBe(
        409,
      );
      // The routing opt-in is bound to the same key just as strictly.
      expect(
        (
          await post(
            `?captureRoutingEvidence=true${captureEffortEvidence === true ? "&captureEffortEvidence=true" : ""}`,
          )
        ).status,
      ).toBe(409);
      const params = f.store.get(created.id)!.params;
      if (captureEffortEvidence === true)
        expect(params).toHaveProperty("captureEffortEvidence", true);
      else expect(params).not.toHaveProperty("captureEffortEvidence");
      await api.stop();
      await f.server.stop();
      f.operations.close();
      await f.sql.close();
      const sql = await sqlFixture(f.root);
      const resources = sql.graph.resources;
      const reopened = new ModelOperations({
        commands: sql.graph.commands,
        resourceQueries: sql.graph.commands.queries,
        resources: () => resources,
        enqueue: async () => {
          throw new Error("replay cannot enqueue");
        },
        cancel: async () => {
          throw new Error("replay cannot cancel");
        },
        resolve: async () => {
          throw new Error("replay cannot resolve a provider");
        },
      });
      cleanup.push(async () => {
        reopened.close();
        await sql.close();
      });
      expect(reopened.readResult(created.id).bytes.equals(bytes)).toBe(true);
      expect(
        (await reopened.create(ref, "effort-custody", undefined, captureEffortEvidence)).id,
      ).toBe(created.id);
      await expect(
        reopened.create(ref, "effort-custody", undefined, captureEffortEvidence !== true),
      ).rejects.toMatchObject({ code: "idempotency_conflict" });
      const restartedApi = new DaemonControlApiServer({
        token: "fixture-control",
        daemon: f.client,
        services: {
          readModelResult: async (id) => reopened.readResult(id),
          acknowledgeModelResult: async (id, sha) => reopened.acknowledge(id, sha),
        },
      });
      const restartedAddress = await restartedApi.start();
      cleanup.push(() => restartedApi.stop());
      const restartedEndpoint = `http://${restartedAddress.host}:${restartedAddress.port}/v2/model-operations/${created.id}`;
      const recovered = await fetch(`${restartedEndpoint}/result`, { headers });
      expect(Buffer.from(await recovered.arrayBuffer()).equals(bytes)).toBe(true);
      expect(recovered.headers.get("etag")).toBe(`"${digest}"`);
      const ack = await fetch(`${restartedEndpoint}/ack`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sha256: digest }),
      });
      expect(ack.status).toBe(200);
      expect(((await ack.json()) as { response: { state: string } }).response.state).toBe(
        "acknowledged",
      );
      expect(
        (await reopened.create(ref, "effort-custody", undefined, captureEffortEvidence)).response
          .state,
      ).toBe("acknowledged");
      expect(resources.listModelResources()).toEqual([]);
      expect(posts.mock.calls).toEqual([[effortFixture.submitted]]);
    },
  );

  it("binds capture intent while retaining historical false/omitted idempotency", async () => {
    const captures: Array<boolean | undefined> = [];
    const raw = Buffer.from('{"error":{"code":"cyber_policy","message":"Private picnic note."}}');
    const f = await fixture(async (_input, context) => {
      captures.push(context.captureFailureEvidence);
      await context.onDispatch(route);
      return {
        ...result(),
        outcome: "failed",
        message: null,
        problem: ControlProblem.parse({
          code: "provider_failed",
          message: "Failed",
          retryable: false,
        }),
        // Exercise the publisher even if an adapter produced the private field unconditionally.
        failureEvidence: {
          bodyBase64: raw.toString("base64"),
          receivedBytes: raw.length,
          bodyComplete: true,
          stage: "json",
          errors: [],
          causeCycle: false,
        },
      };
    });
    const legacy = await f.operations.create(await f.upload(), "legacy-capture");
    await f.terminal(legacy.id);
    expect(f.store.get(legacy.id)!.params).not.toHaveProperty("captureFailureEvidence");
    expect(JSON.parse(f.operations.readResult(legacy.id).bytes.toString())).not.toHaveProperty(
      "failureEvidence",
    );
    expect((await f.operations.create(await f.upload(), "legacy-capture", false)).id).toBe(
      legacy.id,
    );
    await expect(
      f.operations.create(await f.upload(), "legacy-capture", true),
    ).rejects.toMatchObject({
      code: "idempotency_conflict",
    });
    const modern = await f.operations.create(await f.upload(), "modern-capture", true);
    await f.terminal(modern.id);
    expect(f.store.get(modern.id)!.params).toHaveProperty("captureFailureEvidence", true);
    const captured = ModelCallResult.parse(
      JSON.parse(f.operations.readResult(modern.id).bytes.toString()),
    );
    expect(captured.failureEvidence?.bodyBase64).toBe(raw.toString("base64"));
    expect((await f.operations.create(await f.upload(), "modern-capture", true)).id).toBe(
      modern.id,
    );
    await expect(f.operations.create(await f.upload(), "modern-capture")).rejects.toMatchObject({
      code: "idempotency_conflict",
    });
    expect(captures).toEqual([undefined, true]);
  });

  it("binds a credit approval to the request identity and keeps its admission on the dispatch", async () => {
    const creditAdmission: CreditAdmission = {
      client: "ouroboros",
      harnessId: "codex",
      profileId: "fixture",
      payerId: "payer-fixture",
    };
    const approval = { client: "ouroboros", revisions: ["rev-fixture"] };
    const f = await fixture();
    await expect(
      f.operations.create(
        await f.upload(),
        "credit-image",
        undefined,
        undefined,
        "image",
        undefined,
        undefined,
        approval,
      ),
    ).rejects.toMatchObject({ code: "unsupported_parameter" });
    expect(f.records()).toHaveLength(0);
    expect(f.sends).not.toHaveBeenCalled();
    const submit = async (target: Awaited<ReturnType<typeof fixture>>, key: string) =>
      target.operations.create(
        await target.upload(),
        key,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        approval,
      );
    const created = await submit(f, "credit-consent");
    const accepted = f.store.get(created.id);
    if (!accepted) throw new Error(`Missing accepted model operation ${created.id}`);
    expect(ModelOperationParams.parse(accepted.params).creditApproval).toEqual(approval);
    await f.terminal(created.id);
    expect((await submit(f, "credit-consent")).id).toBe(created.id);
    await expect(f.operations.create(await f.upload(), "credit-consent")).rejects.toMatchObject({
      code: "idempotency_conflict",
    });
    expect(f.records()).toHaveLength(1);
    expect(f.sends).toHaveBeenCalledTimes(1);
    const gate = vi.fn<ModelCreditGate>(async () => creditAdmission);
    const sent = await fixture(undefined, { creditGate: gate });
    const done = await sent.terminal((await submit(sent, "gated")).id);
    expect(done.dispatch).toMatchObject({ state: "response_received", creditAdmission });
    expect(gate.mock.calls).toEqual([[route], [route]]);
    expect(sent.sends).toHaveBeenCalledTimes(1);
    // A gate that no longer admits leaves nothing sent and no paid record.
    const revoked = vi.fn(async () => {
      throw Object.assign(new Error("The account's subscription is exhausted"), {
        code: "subscription_window_exhausted",
      });
    });
    const refused = await fixture(undefined, { creditGate: revoked });
    const stale = await refused.terminal((await submit(refused, "revoked")).id);
    expect(stale).toMatchObject({
      state: "failed",
      dispatch: { state: "not_started" },
      problem: { code: "subscription_window_exhausted" },
    });
    expect(stale.dispatch).not.toHaveProperty("creditAdmission");
    expect(refused.sends).not.toHaveBeenCalled();
  });

  it("publishes the model's limits only for an operation created with them", async () => {
    const modelLimits = {
      model: "test-model",
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
      firstInputTokens: 142,
    };
    const f = await fixture(async (_input, context) => {
      await context.onDispatch(route);
      return ModelCallResult.parse({ ...result(), modelLimits });
    });
    const api = new DaemonControlApiServer({
      token: "fixture-control",
      daemon: f.client,
      services: {
        createModelOperation: f.operations.create.bind(f.operations),
        lookupModelOperation: async (...args) => f.operations.lookup(...args),
        readModelResult: async (id) => f.operations.readResult(id),
      },
    });
    const address = await api.start();
    cleanup.push(() => api.stop());
    const send = (path: string, key: string, request?: ModelPayloadRef) =>
      fetch(`http://${address.host}:${address.port}/v2/model-operations${path}`, {
        method: request ? "POST" : "GET",
        headers: {
          Authorization: "Bearer fixture-control",
          "X-Claudexor-Protocol-Major": "3",
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: request && JSON.stringify({ request }),
      });
    const bytes = async (query: string, key: string) => {
      const created = await send(query, key, await f.upload());
      expect(created.status).toBe(202);
      const { id } = ControlModelOperationDetail.parse(await created.json());
      expect((await f.terminal(id)).state).toBe("succeeded");
      return { id, text: await (await send(`/${id}/result`, key)).text() };
    };
    // Byte for byte what a client with the earlier strict schema always got.
    const earlier = JSON.stringify(ModelCallResult.parse(result()));
    for (const [query, key] of [
      ["", "plain"],
      ["?includeModelLimits=false", "declined"],
      ["?captureRoutingEvidence=true&typedRefusals=true", "other-options"],
    ] as const)
      expect([key, (await bytes(query, key)).text]).toEqual([key, earlier]);
    const asked = await bytes("?includeModelLimits=true", "asked");
    expect(JSON.parse(asked.text)).toEqual({ ...JSON.parse(earlier), modelLimits });
    // The choice is part of the operation's identity: a repeat gets the same one.
    const again = await send("?includeModelLimits=true", "asked", await f.upload());
    expect(await again.json()).toMatchObject({ id: asked.id });
    const found = await send("/lookup?includeModelLimits=true", "asked", await f.upload());
    expect(await found.json()).toMatchObject({ id: asked.id });
    const other = await send("", "asked", await f.upload());
    expect(await other.json()).toMatchObject({ code: "idempotency_conflict" });
  });

  it.each([false, true])("retains failure bytes through ACK (%s)", async (typedRefusals) => {
    const tail = "received suffix 🦉".repeat(40_000);
    const wire = Buffer.from(
      typedRefusals
        ? `data: ${JSON.stringify({
            type: "response.failed",
            response: {
              model: "test-model",
              error: { code: "cyber_policy", message: `private-wire-marker ${tail}` },
              usage: { input_tokens: 6, output_tokens: 1 },
            },
          })}\n\n`
        : `data: {private-wire-marker}\n\n${tail}`,
    );
    expect(wire.length).toBeGreaterThan(256 * 1024);
    const posts = vi.fn();
    const adapter = createCodexModelAdapter({
      now: () => 1900000000000,
      clientVersion: async () => ({ version: "0.156.1", source: "verified_transport" }),
      readAuthFile: async () =>
        JSON.stringify({
          tokens: {
            access_token: `fixture.${Buffer.from('{"exp":2100000000}').toString("base64url")}.signature`,
            account_id: "fixture",
          },
        }),
      refresh: async () => {
        throw new Error("no auth refresh in this fixture");
      },
      fetch: async (_url, init) => {
        if (init?.method === "POST") {
          posts();
          return new Response(wire, { headers: { "x-request-id": "retained-failure" } });
        }
        return Response.json({ models: [{ slug: "test-model" }] });
      },
    });
    const f = await fixture((input, context) =>
      adapter.invoke(input, {
        ...context,
        profile: {
          ...context.profile,
          isolation_locator: join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", "fixture"),
        },
      }),
    );
    const serve = async (operations: ModelOperations) => {
      const api = new DaemonControlApiServer({
        token: "fixture-control",
        daemon: f.client,
        services: {
          createModelOperation: operations.create.bind(operations),
          getModelOperation: async (id) => operations.inspect(id),
          readModelResult: async (id) => operations.readResult(id),
          acknowledgeModelResult: async (id, digest) => operations.acknowledge(id, digest),
        },
      });
      const address = await api.start();
      cleanup.push(() => api.stop());
      return { api, endpoint: `http://${address.host}:${address.port}/v2/model-operations` };
    };
    const { api, endpoint } = await serve(f.operations);
    const headers = {
      Authorization: "Bearer fixture-control",
      "X-Claudexor-Protocol-Major": "3",
      "Content-Type": "application/json",
      "Idempotency-Key": "large-failure",
    };
    const ref = await f.upload();
    const rejoin = (operations: ModelOperations, input: ModelPayloadRef, display?: boolean) =>
      operations.create(input, "large-failure", true, undefined, undefined, undefined, display);
    const query = typedRefusals
      ? "?captureFailureEvidence=true&typedRefusals=true"
      : "?captureFailureEvidence=true";
    const createdResponse = await fetch(endpoint + query, {
      method: "POST",
      headers,
      body: JSON.stringify({ request: ref }),
    });
    expect(createdResponse.status).toBe(202);
    const created = ControlModelOperationDetail.parse(await createdResponse.json());
    const done = await f.terminal(created.id);
    expect(done).toMatchObject({
      state: typedRefusals ? "failed" : "interrupted",
      dispatch: { state: typedRefusals ? "response_received" : "unknown" },
      response: { state: "ready" },
      problem: {
        code: typedRefusals ? "provider_content_refused" : "transport_unknown",
        context: { stage: typedRefusals ? "terminal" : "json", receivedBytes: wire.length },
      },
    });
    const response = await fetch(`${endpoint}/${created.id}/result`, { headers });
    expect(response.status).toBe(200);
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(response.headers.get("content-length")).toBe(String(bytes.length));
    const captured = ModelCallResult.parse(JSON.parse(bytes.toString()));
    expect(Buffer.from(captured.failureEvidence!.bodyBase64, "base64").equals(wire)).toBe(true);
    if (typedRefusals) {
      expect(captured.failureEvidence!.errors).toEqual([]);
      expect(done.usage).toMatchObject({ input_tokens: 6, output_tokens: 1 });
      expect(f.store.get(created.id)!.params).toHaveProperty("typedRefusals", true);
    } else {
      expect(captured.failureEvidence!.errors[0].name).toBe("SyntaxError");
      expect(f.store.get(created.id)!.params).not.toHaveProperty("typedRefusals");
    }
    const detailResponse = await fetch(`${endpoint}/${created.id}`, { headers });
    const detail = ControlModelOperationDetail.parse(await detailResponse.json());
    expect(detail.problem).toEqual(captured.problem);
    for (const visible of [detail, captured.problem, f.records()]) {
      expect(JSON.stringify(visible)).not.toContain("private-wire-marker");
      expect(JSON.stringify(visible)).not.toContain(captured.failureEvidence!.bodyBase64);
    }
    expect(f.resources.listModelResources()).toHaveLength(1);
    expect((await rejoin(f.operations, await f.upload(), typedRefusals)).id).toBe(created.id);
    await expect(rejoin(f.operations, ref, !typedRefusals)).rejects.toMatchObject({
      code: "idempotency_conflict",
    });
    expect(f.operations.readResult(created.id).bytes.equals(bytes)).toBe(true);
    await api.stop();
    await f.server.stop();
    f.operations.close();
    await f.sql.close();

    const sql = await sqlFixture(f.root);
    const store = sql.graph.commands.current();
    const resources = sql.graph.resources;
    let now = new Date();
    const reopened = new ModelOperations({
      commands: sql.graph.commands,
      resourceQueries: sql.graph.commands.queries,
      resources: () => resources,
      now: () => now,
      enqueue: async () => {
        throw new Error("replay cannot enqueue");
      },
      cancel: async () => {
        throw new Error("replay cannot cancel");
      },
      resolve: async () => {
        throw new Error("replay cannot resolve a provider");
      },
    });
    cleanup.push(async () => {
      reopened.close();
      await sql.close();
    });
    expect(reopened.readResult(created.id).bytes.equals(bytes)).toBe(true);
    expect(reopened.reconcileResources().released).toEqual([]);
    expect(ModelOperationParams.parse(store.get(created.id)!.params).request).toEqual(ref);
    expect((await rejoin(reopened, ref, typedRefusals)).id).toBe(created.id);
    await expect(rejoin(reopened, ref, !typedRefusals)).rejects.toMatchObject({
      code: "idempotency_conflict",
    });
    const restored = await serve(reopened);
    const handle = `${restored.endpoint}/${created.id}`;
    const retrieved = await fetch(`${handle}/result`, { headers });
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    expect(retrieved.headers.get("etag")).toBe(`"${digest}"`);
    expect(Buffer.from(await retrieved.arrayBuffer()).equals(bytes)).toBe(true);
    const ack = await fetch(`${handle}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sha256: digest }),
    });
    expect(ack.status).toBe(200);
    expect(ControlModelOperationDetail.parse(await ack.json()).response.state).toBe("acknowledged");
    expect(resources.listModelResources()).toEqual([]);
    expect((await rejoin(reopened, ref, typedRefusals)).response.state).toBe("acknowledged");
    expect(posts).toHaveBeenCalledTimes(1);

    // The same evidence-bearing resource follows ordinary unacknowledged expiry.
    const pendingRef = await resources.publishModel(bytes);
    const pending = structuredClone(store.get(created.id)!);
    pending.id = "expiry-failure";
    store.accept({
      id: pending.id,
      params: pending.params,
      idempotencyKey: pending.id,
      clientId: "fixture",
    });
    const expiresAt = new Date(now.getTime() + 1000).toISOString();
    store.update(pending.id, {
      state: "interrupted",
      result: {
        ...(pending.result as object),
        response: { state: "ready", ref: pendingRef, readyAt: now.toISOString(), expiresAt },
      },
    });
    expect(reopened.readResult(pending.id).bytes.equals(bytes)).toBe(true);
    now = new Date(expiresAt);
    expect(reopened.inspect(pending.id).response.state).toBe("expired");
    expect(reopened.reconcileResources().errors).toEqual([]);
    expect(resources.listModelResources()).toEqual([]);
  });

  it.each(["completed", "incomplete"] as const)(
    "keeps %s provider finality but fails an unusable message",
    async (outcome) => {
      const f = await fixture(async (_input, context) => {
        await context.onDispatch(route);
        return {
          ...result(),
          outcome,
          message: null,
          problem: {
            code: "response_rejected",
            message: "Message could not be used",
            context: { stage: "message" },
            retryable: false,
            fieldErrors: {},
            requiredActions: [],
            evidenceRefs: [],
          },
        };
      });
      const created = await f.operations.create(await f.upload(), `rejected-${outcome}`);
      expect(await f.terminal(created.id)).toMatchObject({
        state: "failed",
        dispatch: { state: "response_received" },
        usage: { input_tokens: 3, output_tokens: 2 },
      });
      expect(JSON.parse(f.operations.readResult(created.id).bytes.toString())).toMatchObject({
        outcome,
        message: null,
        problem: { code: "response_rejected" },
      });
    },
  );

  it("retains a confirmed processing refusal as a physically sent response and never starts Standard itself", async () => {
    const requestId = "req_00000000000000000000000000000001";
    const posts = vi.fn();
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === "POST") {
        posts(JSON.parse(await requestBodyText(init)).service_tier);
        return Response.json(
          { error: { code: "resource_unavailable", param: "service_tier" } },
          { status: 429, headers: { "x-request-id": requestId } },
        );
      }
      return Response.json({ models: [{ slug: "test-model", service_tiers: [{ id: "flex" }] }] });
    });
    const token = `fixture.${Buffer.from(JSON.stringify({ exp: 2100000000 })).toString("base64url")}.signature`;
    const adapter = createCodexModelAdapter({
      fetch: fetcher,
      now: () => 1900000000000,
      readAuthFile: async () =>
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: { account_id: "fixture-account", access_token: token },
        }),
    });
    const f = await fixture((input, context) =>
      adapter.invoke(input, {
        ...context,
        profile: {
          ...context.profile,
          isolation_locator: join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", "fixture"),
        },
      }),
    );
    const body = request();
    body.options.processingPreference = "economy";
    const ref = await f.upload(body);
    const created = await f.operations.create(ref, "processing-refusal");
    const done = await f.terminal(created.id);
    expect(done).toMatchObject({
      state: "failed",
      dispatch: { state: "response_received", startedAt: expect.any(String) },
      response: { state: "ready" },
      problem: {
        code: "processing_unavailable",
        context: {
          generationStarted: false,
          processingFallback: "standard",
          processingRefusal: "capacity",
          httpStatus: 429,
          vendorCode: "resource_unavailable",
          requestId,
        },
      },
    });
    const stored = f.operations.readResult(created.id);
    const reread = f.operations.readResult(created.id);
    expect(stored.bytes.equals(reread.bytes)).toBe(true);
    const result = ModelCallResult.parse(JSON.parse(stored.bytes.toString()));
    expect(result.processing).toMatchObject({
      requested: "economy",
      submitted: "economy",
      submittedNative: "flex",
      observed: "unknown",
    });
    expect(result.cost).toMatchObject({ knowledge: "unknown", cashUsd: null });
    expect((await f.operations.create(ref, "processing-refusal")).id).toBe(created.id);
    f.operations.acknowledge(created.id, stored.sha256);
    expect((await f.operations.create(ref, "processing-refusal")).response.state).toBe(
      "acknowledged",
    );
    expect(posts.mock.calls).toEqual([["flex"]]);
  });
  it("keeps turn state in result custody across rejoin and ACK, outside public receipts", async () => {
    const nativeContinuation = {
      route,
      format: "codex.turn.v1",
      payload: { turnState: "private-turn-token" },
    };
    const invoke = vi.fn<ModelAdapter["invoke"]>(async (input, context) => {
      expect(input.nativeContinuation).toBeNull();
      await context.onDispatch(route);
      return { ...result(), outcome: "unknown", message: null, nativeContinuation };
    });
    const f = await fixture(invoke);
    const ref = await f.upload({ ...request(), nativeContinuation: null });
    const created = await f.operations.create(ref, "turn-state-rejoin");
    const done = await f.terminal(created.id);
    expect(JSON.stringify(done)).not.toContain("private-turn-token");
    expect(JSON.stringify(f.records())).not.toContain("private-turn-token");
    const first = f.operations.readResult(created.id);
    expect(JSON.parse(first.bytes.toString()).nativeContinuation).toEqual(nativeContinuation);
    expect((await f.operations.create(ref, "turn-state-rejoin")).id).toBe(created.id);
    expect(f.operations.readResult(created.id).bytes.equals(first.bytes)).toBe(true);
    f.operations.acknowledge(created.id, first.sha256);
    expect((await f.operations.create(ref, "turn-state-rejoin")).response.state).toBe(
      "acknowledged",
    );
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it.each([{ stop_reason: "end_turn" }, { refusal: "The prior provider refused." }])(
    "reports invalid uploaded model bytes through HTTP as pre-admission 400: %j",
    async (extra) => {
      const f = await fixture();
      const api = new DaemonControlApiServer({
        token: "fixture-control",
        daemon: f.client,
        services: {
          createModelOperation: f.operations.create.bind(f.operations),
          getModelOperation: async (id) => f.operations.inspect(id),
        },
      });
      const address = await api.start();
      cleanup.push(() => api.stop());
      const ref = await f.resources.publishModel(
        Buffer.from(
          JSON.stringify({
            ...request(),
            messages: [{ role: "assistant", content: "private caller content", ...extra }],
          }),
        ),
      );
      const headers = {
        Authorization: "Bearer fixture-control",
        "X-Claudexor-Protocol-Major": "3",
        "Content-Type": "application/json",
        "Idempotency-Key": "invalid-model-body",
      };
      const endpoint = `http://${address.host}:${address.port}/v2/model-operations`;
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ request: ref }),
      });
      expect(response.status).toBe(400);
      const problem = await response.json();
      expect(problem).toMatchObject({ code: "model_request_invalid", retryable: false });
      expect(JSON.stringify(problem)).not.toContain("private caller content");
      expect(f.records()).toEqual([]);
      expect(f.sends).not.toHaveBeenCalled();
      const absent = await fetch(`${endpoint}/not-created`, { headers });
      expect(absent.status).toBe(404);
      expect(await absent.json()).toMatchObject({ code: "model_operation_not_found" });
      // The invalid body never claimed the key. A corrected request can use it,
      // and an accepted replay must not validate a since-released upload copy.
      const accepted = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ request: await f.upload() }),
      });
      expect(accepted.status).toBe(202);
      const created = ControlModelOperationDetail.parse(await accepted.json());
      await f.terminal(created.id);
      f.operations.acknowledge(created.id, f.operations.readResult(created.id).sha256);
      const replacement = await f.upload();
      f.resources.releaseModel(replacement);
      const syncRead = vi.spyOn(f.resources, "readModel");
      const asyncRead = vi.spyOn(f.resources, "readModelAsync");
      const replay = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ request: replacement }),
      });
      expect(replay.status).toBe(202);
      expect(await replay.json()).toMatchObject({
        id: created.id,
        response: { state: "acknowledged" },
      });
      expect(syncRead).not.toHaveBeenCalled();
      expect(asyncRead).not.toHaveBeenCalled();
      expect(f.records()).toHaveLength(1);
      expect(f.sends).toHaveBeenCalledTimes(1);
    },
  );
  it("keeps >10 MiB bodies out of the journal and preserves a result until explicit ACK", async () => {
    const f = await fixture();
    const ref = await f.upload(request("private-model-marker" + "x".repeat(11 * 1024 * 1024)));
    const created = await f.operations.create(ref, "large");
    const done = await f.terminal(created.id);
    expect(done.state).toBe("succeeded");
    expect(done.dispatch.state).toBe("response_received");
    expect(f.sends).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.records())).not.toContain("private-model-marker");
    expect(JSON.stringify(f.records()).length).toBeLessThan(5000);
    expect(() => f.resources.readModel(ref)).toThrowError(
      expect.objectContaining({ code: "resource_not_found" }),
    );
    const first = f.operations.readResult(created.id);
    const second = f.operations.readResult(created.id);
    expect(first.bytes.equals(second.bytes)).toBe(true);
    expect(JSON.parse(first.bytes.toString()).message.content).toBe("exact result 🦉");
    expect(f.operations.inspect(created.id).response.state).toBe("ready");
    expect(f.operations.acknowledge(created.id, first.sha256).response.state).toBe("acknowledged");
    expect(f.operations.acknowledge(created.id, first.sha256).response.state).toBe("acknowledged");
    expect(() => f.operations.readResult(created.id)).toThrowError(
      expect.objectContaining({ status: 410 }),
    );
    expect(f.resources.listModelResources()).toEqual([]);
    expect((await f.operations.create(ref, "large")).id).toBe(created.id);
    expect(f.sends).toHaveBeenCalledTimes(1);
  });

  it("concurrent create and re-uploaded identical bytes retain one accepted invocation", async () => {
    const f = await fixture();
    const first = await f.upload();
    const second = await f.upload();
    const [a, b] = await Promise.all([
      f.operations.create(first, "same"),
      f.operations.create(second, "same"),
    ]);
    expect(a.id).toBe(b.id);
    await f.terminal(a.id);
    expect(f.sends).toHaveBeenCalledTimes(1);
    expect(f.records()).toHaveLength(1);
    expect(() => f.resources.readModel(first)).toThrow();
    expect(() => f.resources.readModel(second)).toThrow();
    const replayRef = await f.upload();
    expect((await f.operations.create(replayRef, "same")).id).toBe(a.id);
    expect(() => f.resources.readModel(replayRef)).toThrow();
    await expect(
      f.operations.create(await f.upload(request("different")), "same"),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
  });

  it("does not report model jobs as Agent Runs while normal capacity sees them", async () => {
    const { gate, release } = holdOperation();
    const f = await fixture(async (_input, ctx) => {
      await ctx.onDispatch(route);
      await gate;
      return result();
    });
    cleanup.push(async () => release());
    const first = await f.operations.create(await f.upload(), "first");
    const secondRef = await f.upload(request("second"));
    const second = await f.operations.create(secondRef, "second");
    expect(await f.client.list({ page: { limit: 200, state: null, cursor: null } })).toEqual([]);
    expect(f.operations.inspect(first.id).state).toBe("running");
    expect(f.operations.inspect(second.id).state).toBe("queued");
    const cancelled = await f.operations.cancel(second.id, "user_cancelled");
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.dispatch.state).toBe("not_started");
    // Never sent: no route, usage or cost is invented, and no failure either. The
    // honest cancellation names only the model create validated (#649).
    expect(cancelled).toMatchObject({
      startedAt: null,
      dispatch: { startedAt: null, route: null },
      response: { state: "absent" },
      cost: null,
      problem: { code: "model_operation_cancelled", context: { requestedModel: "test-model" } },
    });
    expect(cancelled.usage).toEqual(ModelUsage.parse({}));
    expect(() => f.resources.readModel(secondRef)).toThrow();
    release();
    await f.terminal(first.id);
    expect((await f.operations.cancel(first.id)).state).toBe("succeeded");
  });

  it("retires settled receipts after 24 hours and preserves 30-day result pickup outside the product cap", async () => {
    const { gate, release } = holdOperation();
    const posts = vi.fn();
    const f = await fixture(
      async (input, context) => {
        const content = String(input.messages[0]!.content);
        await context.onDispatch(route);
        posts(content);
        if (content === "torn") throw new Error("upstream disappeared");
        if (content === "hold") await gate;
        return result();
      },
      { maxHistory: 1, idempotencyRetentionMs: 0 },
    );
    cleanup.push(async () => release()); // a failed assertion must not strand the runner
    const api = new DaemonControlApiServer({
      token: "fixture-control",
      daemon: f.client,
      services: {
        createModelOperation: f.operations.create.bind(f.operations),
        getModelOperation: async (id) => f.operations.inspect(id),
        readModelResult: async (id) => f.operations.readResult(id),
        acknowledgeModelResult: async (id, digest) => f.operations.acknowledge(id, digest),
      },
    });
    const address = await api.start();
    cleanup.push(() => api.stop());
    const http = async (path: string, body?: unknown, key = "unused") => {
      const response = await fetch(
        `http://${address.host}:${address.port}/v2/model-operations${path}`,
        {
          method: body === undefined ? "GET" : "POST",
          headers: {
            Authorization: "Bearer fixture-control",
            "X-Claudexor-Protocol-Major": "3",
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
      );
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    };
    const ackRef = await f.upload(request("acked"));
    const acked = await f.terminal((await f.operations.create(ackRef, "acked")).id);
    f.operations.acknowledge(acked.id, f.operations.readResult(acked.id).sha256);
    const ready = await f.terminal(
      (await f.operations.create(await f.upload(request("ready")), "ready")).id,
    );
    const tornRef = await f.upload(request("torn"));
    const torn = await f.terminal((await f.operations.create(tornRef, "torn")).id);
    expect(torn).toMatchObject({
      state: "interrupted",
      dispatch: { state: "unknown" },
      cost: null,
      usage: { input_tokens: null },
    });
    const held = await f.operations.create(await f.upload(request("hold")), "hold");
    await vi.waitFor(() => expect(posts).toHaveBeenCalledWith("hold"), { timeout: 10_000 });
    f.store.accept({
      id: "account-reset-aged",
      params: { kind: "account_reset" },
      idempotencyKey: "account-reset-aged",
      clientId: "fixture",
    });
    f.store.update("account-reset-aged", { state: "succeeded", finishedAt: acked.finishedAt! });
    const finishedAt = [acked, ready, torn].map((detail) => Date.parse(detail.finishedAt!));
    const firstAt = Math.min(...finishedAt);
    const terminalAt = Math.max(...finishedAt);
    const HOURS_24 = 24 * 60 * 60 * 1000;
    const DAYS_30 = 30 * 24 * 60 * 60 * 1000;

    // The product cap (1) and age (0) never touch model receipts; one ms early keeps all.
    f.setNow(new Date(firstAt + HOURS_24 - 1));
    f.server.pruneHistory();
    expect(f.records()).toHaveLength(5);
    expect((await f.operations.create(ackRef, "acked")).id).toBe(acked.id);
    const saved = ModelOperationParams.parse(f.store.get(torn.id)!.params).request;
    expect((await f.operations.create(saved, "torn")).id).toBe(torn.id);
    expect(posts).toHaveBeenCalledTimes(4);

    // At 24h (1A), acknowledged and unknown-outcome receipts go, while unacknowledged `ready` keeps its 30d custody window!
    f.setNow(new Date(terminalAt + HOURS_24));
    f.server.pruneHistory();
    const retained = f.records().map((record) => record.id);
    expect(retained.sort()).toEqual(["account-reset-aged", held.id, ready.id].sort());
    expect(f.operations.inspect(ready.id).response.state).toBe("ready");
    for (const path of [`/${acked.id}`, `/${acked.id}/result`, `/${torn.id}`])
      expect(await http(path)).toMatchObject({
        status: 404,
        body: { code: "model_operation_not_found" },
      });
    expect(
      await http(`/${acked.id}/ack`, {
        sha256: acked.response.state === "absent" ? "" : acked.response.ref.sha256,
      }),
    ).toMatchObject({ status: 404 });
    // The released request cannot be replayed into a hidden generation, and a missing
    // receipt is never the definite pre-dispatch refusal a client may treat as "not sent".
    for (const [ref, key] of [
      [ackRef, "acked"],
      [tornRef, "torn"],
    ] as const) {
      const replay = await http("", { request: ref }, key);
      expect(replay).toMatchObject({ status: 404, body: { code: "resource_not_found" } });
    }
    expect(posts).toHaveBeenCalledTimes(4);

    // At 30d, `ready` expires; unreconciled it stays, then 24h after recorded expiry it retires.
    if (ready.response.state !== "ready") throw new Error("expected ready result");
    const readyExpiresAt = Date.parse(ready.response.readyAt) + DAYS_30;
    expect(Date.parse(ready.response.expiresAt)).toBe(readyExpiresAt);
    f.setNow(new Date(readyExpiresAt));
    f.server.pruneHistory();
    expect(f.operations.inspect(ready.id).response.state).toBe("expired");
    expect(f.operations.reconcileResources().errors).toEqual([]);
    f.setNow(new Date(readyExpiresAt + HOURS_24 - 1));
    f.server.pruneHistory();
    expect(f.records().map((record) => record.id)).toContain(ready.id);
    f.setNow(new Date(readyExpiresAt + HOURS_24));
    f.server.pruneHistory();
    expect(
      f
        .records()
        .map((record) => record.id)
        .sort(),
    ).toEqual(["account-reset-aged", held.id].sort());

    // A just-finished operation keeps its full pickup window under the same clock.
    release();
    const finished = await f.terminal(held.id);
    expect(finished.response.state).toBe("ready");
    f.server.pruneHistory();
    expect(f.operations.readResult(held.id).bytes.length).toBeGreaterThan(0);

    // Documented boundary: after expiry, NEW bytes under the old key are a new request.
    const again = await f.operations.create(await f.upload(request("acked")), "acked");
    expect(again.id).not.toBe(acked.id);
    await f.terminal(again.id);
    expect(posts.mock.calls.filter(([content]) => content === "acked")).toHaveLength(2);

    // A restart keeps the retained receipt readable and the removed one absent.
    await api.stop();
    await f.server.stop();
    f.operations.close();
    await f.sql.close();
    const sql = await sqlFixture(f.root);
    const resources = sql.graph.resources;
    const reopened = new ModelOperations({
      commands: sql.graph.commands,
      resourceQueries: sql.graph.commands.queries,
      resources: () => resources,
      now: () => new Date(readyExpiresAt + HOURS_24),
      enqueue: async () => {
        throw new Error("replay cannot enqueue");
      },
      cancel: async () => {
        throw new Error("replay cannot cancel");
      },
      resolve: async () => {
        throw new Error("replay cannot resolve a provider");
      },
    });
    cleanup.push(async () => {
      reopened.close();
      await sql.close();
    });
    expect(reopened.readResult(held.id).bytes.length).toBeGreaterThan(0);
    expect(() => reopened.inspect(acked.id)).toThrowError(
      expect.objectContaining({ code: "model_operation_not_found", status: 404 }),
    );
    await expect(reopened.create(ackRef, "acked")).resolves.toMatchObject({ id: again.id });
  });

  it("does not report a provider response when the durable dispatch write fails", async () => {
    let dispatchError: unknown;
    const sends = vi.fn();
    const f = await fixture(async (_request, ctx) => {
      try {
        await ctx.onDispatch(route);
        sends();
        return result();
      } catch (error) {
        dispatchError = error;
        return { ...result(), outcome: "failed", message: null };
      }
    });
    f.sql.store.transaction(() =>
      f.sql.store.exec(`CREATE TRIGGER dispatch_write_fault BEFORE UPDATE ON command
      WHEN (SELECT json_extract(CAST(inline AS TEXT),'$.dispatch.state') FROM blob WHERE sha256=NEW.result_sha)='started'
      BEGIN SELECT RAISE(ABORT,'fixture SQL write failed'); END`),
    );
    const created = await f.operations.create(await f.upload(), "dispatch-write-failed");
    const done = await f.terminal(created.id);
    expect(dispatchError).toMatchObject({
      message: expect.stringContaining("fixture SQL write failed"),
    });
    expect(done.state).toBe("failed");
    expect(done.dispatch.state).toBe("not_started");
    expect(sends).not.toHaveBeenCalled();
  });

  it("refuses malformed UTF-8 and ordinary attachment refs before admission", async () => {
    const f = await fixture();
    // Non-fatal decoding would leave a valid request containing the replacement character.
    const bytes = Buffer.from(JSON.stringify(request("UTF8_SENTINEL")));
    const offset = bytes.indexOf("UTF8_SENTINEL");
    expect(offset).toBeGreaterThanOrEqual(0);
    bytes[offset] = 0xff;
    await expect(
      f.operations.create(await f.resources.publishModel(bytes), "utf8"),
    ).rejects.toMatchObject({
      code: "model_request_invalid",
      status: 400,
      retryable: false,
    });
    const upload = f.resources.create(
      { kind: "file", mime: "application/json", sizeBytes: 2 },
      "ordinary",
    );
    await f.resources.write(
      upload.uploadId,
      (async function* () {
        yield Buffer.from("{}");
      })(),
    );
    const ordinary = await f.resources.finalize(upload.uploadId, undefined, "ordinary-final");
    await expect(
      f.operations.create(
        { resourceId: ordinary.resourceId, sha256: ordinary.sha256, sizeBytes: ordinary.sizeBytes },
        "ordinary-op",
      ),
    ).rejects.toMatchObject({ code: "resource_purpose_mismatch" });
    expect(f.records()).toEqual([]);
    expect(f.sends).not.toHaveBeenCalled();
  });

  it.each([
    "{broken",
    JSON.stringify({
      ...request(),
      messages: [{ role: "assistant", content: "private", stop_reason: "end_turn" }],
    }),
    // A pinned requirement names its account; Auto cannot know one in advance.
    JSON.stringify({ ...request(), inputRequirements: { modalities: ["audio"] } }),
    JSON.stringify({
      ...request(),
      account: { mode: "auto" },
      inputRequirements: { modalities: ["audio"], accountFingerprint: "account-A" },
    }),
    JSON.stringify({
      ...request(),
      inputRequirements: { modalities: [], accountFingerprint: "A" },
    }),
  ])("rejects invalid request bytes before command acceptance", async (body) => {
    const f = await fixture();
    const ref = await f.resources.publishModel(Buffer.from(body));
    for (let repeat = 0; repeat < 2; repeat++) {
      await expect(f.operations.create(ref, "invalid-request")).rejects.toMatchObject({
        code: "model_request_invalid",
        status: 400,
        retryable: false,
      });
    }
    expect(f.records()).toEqual([]);
    expect(f.sends).not.toHaveBeenCalled();
  });

  it("reads a new request off the thread and keeps result GET synchronous", async () => {
    const f = await fixture();
    const ref = await f.upload();
    const { gate, release } = holdOperation();
    const original = f.resources.readModelAsync.bind(f.resources);
    let entered = false;
    let settled = false;
    vi.spyOn(f.resources, "readModelAsync").mockImplementation(async (raw) => {
      entered = true;
      await gate;
      return original(raw);
    });
    const syncRead = vi.spyOn(f.resources, "readModel");
    cleanup.push(async () => release());
    const creating = f.operations.create(ref, "off-thread").finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    expect(settled).toBe(false);
    expect(syncRead).not.toHaveBeenCalled();
    release();
    const created = await creating;
    expect(syncRead).not.toHaveBeenCalled();
    await f.terminal(created.id);
    expect(syncRead).not.toHaveBeenCalled();
    expect(f.operations.readResult(created.id).bytes.length).toBeGreaterThan(0);
    expect(syncRead).toHaveBeenCalledTimes(1);
  });

  it("answers a same-key create whose read lost to an accepted overlap with that accepted handle", async () => {
    const f = await fixture();
    const ref = await f.upload();
    const { gate, release } = holdOperation();
    const original = f.resources.readModelAsync.bind(f.resources);
    let reads = 0;
    vi.spyOn(f.resources, "readModelAsync").mockImplementation(async (raw) => {
      if (reads++ === 0) await gate;
      return original(raw);
    });
    cleanup.push(async () => release());
    const slow = f.operations.create(ref, "overlap");
    await vi.waitFor(() => expect(reads).toBe(1));
    const fast = await f.operations.create(ref, "overlap");
    await f.terminal(fast.id);
    await vi.waitFor(() => expect(() => f.resources.readModel(ref)).toThrow());
    release();
    expect((await slow).id).toBe(fast.id);
    expect(f.records()).toHaveLength(1);
    expect(f.sends).toHaveBeenCalledTimes(1);
  });

  it("preserves resource I/O failure instead of granting invalid-request authority", async () => {
    const f = await fixture();
    const ref = await f.upload();
    const failure = Object.assign(new Error("resource unavailable"), { code: "EIO" });
    vi.spyOn(f.resources, "readModelAsync").mockImplementation(() => {
      throw failure;
    });
    await expect(f.operations.create(ref, "io-error")).rejects.toBe(failure);
    expect(f.records()).toEqual([]);
    expect(f.sends).not.toHaveBeenCalled();
  });

  it("isolates a malformed command, rejects a wrong ACK and reclaims only the expired response after preview", async () => {
    const f = await fixture();
    f.store.accept({
      id: "malformed",
      params: { kind: "model" },
      idempotencyKey: "malformed",
      clientId: "fixture",
    });
    const created = await f.operations.create(await f.upload(), "expiry");
    const done = await f.terminal(created.id);
    f.store.update("malformed", { state: "failed" });
    expect(f.operations.reconcileResources().errors).toEqual([]);
    if (done.response.state !== "ready") throw new Error("expected ready result");
    const ready = done.response;
    expect(Date.parse(ready.expiresAt) - Date.parse(ready.readyAt)).toBe(30 * 24 * 60 * 60 * 1000);
    expect(() => f.operations.acknowledge(created.id, `sha256:${"0".repeat(64)}`)).toThrowError(
      expect.objectContaining({ code: "model_result_digest_mismatch" }),
    );
    f.setNow(new Date(Date.parse(ready.expiresAt) - 1));
    expect(f.operations.readResult(created.id).sha256).toBe(ready.ref.sha256);
    f.setNow(new Date(ready.expiresAt));
    expect(f.operations.inspect(created.id).response.state).toBe("expired");
    expect(() => f.operations.readResult(created.id)).toThrowError(
      expect.objectContaining({ status: 410 }),
    );
    const expected = { released: [ready.ref.resourceId], errors: [] };
    expect(f.operations.reconcileResources(true)).toEqual(expected);
    expect(f.resources.readModel(ready.ref).length).toBeGreaterThan(0);
    expect(f.operations.reconcileResources()).toEqual(expected);
    expect(() => f.resources.readModel(ready.ref)).toThrow(
      expect.objectContaining({ code: "resource_not_found" }),
    );
    expect(f.operations.inspect(created.id).response.state).toBe("expired");
  });

  it("retains an input shared with another live command until both settle", async () => {
    const firstSend = holdOperation(),
      secondSend = holdOperation();
    let count = 0;
    const f = await fixture(async (_input, context) => {
      await context.onDispatch(route);
      await (++count === 1 ? firstSend : secondSend).gate;
      return result();
    });
    cleanup.push(async () => {
      firstSend.release();
      secondSend.release();
    });
    const ref = await f.upload();
    const first = await f.operations.create(ref, "shared-first");
    const second = await f.operations.create(ref, "shared-second");
    firstSend.release();
    await f.terminal(first.id);
    await vi.waitFor(
      () =>
        expect(
          count === 2 || !["queued", "running"].includes(f.operations.inspect(second.id).state),
        ).toBe(true),
      { timeout: 10_000 },
    );
    expect(count).toBe(2);
    expect(f.operations.inspect(second.id).state).toBe("running");
    expect(f.resources.readModel(ref)).toEqual(Buffer.from(JSON.stringify(request())));
    secondSend.release();
    await f.terminal(second.id);
    expect(count).toBe(2);
    expect(() => f.resources.readModel(ref)).toThrow(
      expect.objectContaining({ code: "resource_not_found" }),
    );
  });

  it("a redundant replay preserves a different command's live input resource", async () => {
    const { gate, release } = holdOperation();
    const f = await fixture(async (_input, context) => {
      await context.onDispatch(route);
      await gate;
      return result();
    });
    cleanup.push(async () => release());
    const first = await f.operations.create(await f.upload(), "shared-copy-first");
    const secondRef = await f.upload();
    const second = await f.operations.create(secondRef, "shared-copy-second");
    expect((await f.operations.create(secondRef, "shared-copy-first")).id).toBe(first.id);
    expect(f.resources.readModel(secondRef).length).toBeGreaterThan(0);
    release();
    await f.terminal(first.id);
    await f.terminal(second.id);
    expect(() => f.resources.readModel(secondRef)).toThrow();
  });
});

describe("the requested model on failed operations (#649)", () => {
  // The real Codex adapter over a synthetic endpoint: only the provider's answer is a fixture.
  const viaCodex =
    (post: (init: RequestInit) => Promise<Response>, posts = vi.fn()): ModelAdapter["invoke"] =>
    (input, context) =>
      createCodexModelAdapter({
        now: () => 1900000000000,
        clientVersion: async () => ({ version: "0.156.1", source: "verified_transport" }),
        readAuthFile: async () =>
          JSON.stringify({
            auth_mode: "chatgpt",
            tokens: {
              account_id: "fixture",
              access_token: `fixture.${Buffer.from('{"exp":2100000000}').toString("base64url")}.signature`,
            },
          }),
        fetch: async (_url, init) => {
          if (init?.method !== "POST") return Response.json({ models: [{ slug: "test-model" }] });
          posts();
          await new Response(init.body).text();
          return post(init);
        },
      }).invoke(input, {
        ...context,
        profile: {
          ...context.profile,
          isolation_locator: join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", "fixture"),
        },
      });

  it("names it beside an unobserved route through HTTP, release, same-key replay and restart", async () => {
    const posts = vi.fn();
    // The 07.11 size refusal: a typed non-model parameter, so no capability decoration runs.
    const f = await fixture(
      viaCodex(
        async () =>
          Response.json(
            {
              error: {
                message: "Invalid 'input': string too long.",
                type: "invalid_request_error",
                param: "input",
                code: "string_above_max_length",
              },
            },
            { status: 400 },
          ),
        posts,
      ),
    );
    const api = new DaemonControlApiServer({
      token: "fixture-control",
      daemon: f.client,
      services: {
        createModelOperation: f.operations.create.bind(f.operations),
        getModelOperation: async (id) => f.operations.inspect(id),
        readModelResult: async (id) => f.operations.readResult(id),
      },
    });
    const address = await api.start();
    cleanup.push(() => api.stop());
    const endpoint = `http://${address.host}:${address.port}/v2/model-operations`;
    const headers = {
      Authorization: "Bearer fixture-control",
      "X-Claudexor-Protocol-Major": "3",
      "Content-Type": "application/json",
      "Idempotency-Key": "requested-model-refusal",
    };
    const create = async (ref: ModelPayloadRef) =>
      ControlModelOperationDetail.parse(
        await (
          await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ request: ref }) })
        ).json(),
      );
    const ref = await f.upload();
    const created = await create(ref);
    await f.terminal(created.id);
    const detail = ControlModelOperationDetail.parse(
      await (await fetch(`${endpoint}/${created.id}`, { headers })).json(),
    );
    expect(detail).toMatchObject({
      state: "failed",
      dispatch: {
        state: "response_received",
        route: { source: "codex", credentialProfileId: "fixture", model: null },
      },
      problem: {
        code: "invalid_request",
        context: {
          httpStatus: 400,
          vendorCode: "string_above_max_length",
          parameter: "input",
          requestedModel: "test-model",
        },
      },
    });
    const response = await fetch(`${endpoint}/${created.id}/result`, { headers });
    const bytes = Buffer.from(await response.arrayBuffer());
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    expect(response.headers.get("etag")).toBe(`"${digest}"`);
    expect(detail.response).toMatchObject({ state: "ready", ref: { sha256: digest } });
    const wire = JSON.parse(bytes.toString());
    // The legacy strict result shape: the name rides the problem, never a new field or the route.
    expect(Object.keys(wire).sort()).toEqual(
      ["appliedOptions", "cost", "message", "outcome", "problem", "route", "usage"].sort(),
    );
    const stored = ModelCallResult.parse(wire);
    expect(stored.route.model).toBeNull();
    expect(stored.problem).toEqual(detail.problem);
    // Terminal released the request; a same-key re-upload replays without reading it.
    expect(() => f.resources.readModel(ref)).toThrow();
    expect(await create(await f.upload())).toEqual(detail);
    expect(posts).toHaveBeenCalledTimes(1);
    await api.stop();
    await f.server.stop();
    f.operations.close();
    await f.sql.close();
    const sql = await sqlFixture(f.root);
    const unavailable = async () => {
      throw new Error("a restarted receipt cannot reach a provider");
    };
    const reopened = new ModelOperations({
      commands: sql.graph.commands,
      resourceQueries: sql.graph.commands.queries,
      resources: () => sql.graph.resources,
      enqueue: unavailable,
      cancel: unavailable,
      resolve: unavailable,
    });
    cleanup.push(async () => {
      reopened.close();
      await sql.close();
    });
    expect(reopened.inspect(created.id)).toEqual(detail);
    expect(reopened.readResult(created.id).bytes.equals(bytes)).toBe(true);
    expect(posts).toHaveBeenCalledTimes(1);
  });

  it("names it when the send's outcome is unknown, keeping the route unobserved", async () => {
    const f = await fixture(
      viaCodex(
        async () => new Response(`data: ${JSON.stringify({ type: "response.created" })}\n\n`),
      ),
    );
    const created = await f.operations.create(await f.upload(), "requested-model-unknown");
    const done = await f.terminal(created.id);
    expect(done).toMatchObject({
      state: "interrupted",
      dispatch: { state: "unknown", route: { credentialProfileId: "fixture", model: null } },
      problem: { code: "transport_unknown", context: { requestedModel: "test-model" } },
    });
    const stored = ModelCallResult.parse(
      JSON.parse(f.operations.readResult(created.id).bytes.toString()),
    );
    expect(stored).toMatchObject({ outcome: "unknown", route: { model: null } });
    expect(stored.problem).toEqual(done.problem);
  });

  it("names only the bytes execution read: a params claim yields to them, unparseable or unread raw inputs name none", async () => {
    const f = await fixture(async (_input, context) => {
      await context.onDispatch(route);
      return ModelCallResult.parse({
        ...result(),
        outcome: "failed",
        message: null,
        route: { ...route, model: null },
        problem: { code: "provider_failed", message: "fixture outage", retryable: true },
      });
    });
    const enqueue = (request: unknown, key: string) =>
      f.client.call<{ id: string }>("claudexor.enqueue", {
        request,
        operation: "model.operation.create",
        idempotencyKey: key,
        clientId: "raw-caller",
      });
    // A raw caller's params claim is not published once execution read the bytes.
    const forged = await f.terminal(
      (
        await enqueue(
          { kind: "model", request: await f.upload(), requestedModel: "forged-model" },
          "raw-forged",
        )
      ).id,
    );
    expect(forged.problem).toMatchObject({
      code: "provider_failed",
      context: { requestedModel: "test-model" },
    });
    expect(ModelOperationParams.parse(f.store.get(forged.id)!.params).requestedModel).toBe(
      "forged-model",
    );
    expect(JSON.stringify(forged)).not.toContain("forged-model");
    expect(f.operations.readResult(forged.id).bytes.toString()).not.toContain("forged-model");
    // Bytes the engine parsed name their own model, whoever enqueued them.
    const parsed = await enqueue(
      { kind: "model", request: await f.upload({ ...request(), model: "bytes-model" }) },
      "raw-parsed",
    );
    expect((await f.terminal(parsed.id)).problem).toMatchObject({
      code: "provider_failed",
      context: { requestedModel: "bytes-model" },
    });
    // Bytes read but not parseable name nothing, whatever the params claim.
    for (const [key, claim] of [
      ["raw-invalid", {}],
      ["raw-invalid-claimed", { requestedModel: "forged-model" }],
    ] as const) {
      const bad = await f.resources.publishModel(Buffer.from("{broken"));
      const invalid = await f.terminal(
        (await enqueue({ kind: "model", request: bad, ...claim }, key)).id,
      );
      expect(invalid).toMatchObject({
        state: "failed",
        dispatch: { state: "not_started", route: null },
        problem: { code: "model_request_invalid" },
      });
      expect(invalid.problem!.context).not.toHaveProperty("requestedModel");
      expect(JSON.stringify(invalid)).not.toContain("forged-model");
    }
    // A raw input nobody read names nothing.
    const released = await f.upload();
    f.resources.releaseModel(released);
    const unread = await f.terminal(
      (await enqueue({ kind: "model", request: released }, "raw-unread")).id,
    );
    expect(unread).toMatchObject({
      state: "failed",
      dispatch: { state: "not_started", route: null },
    });
    expect(unread.problem!.context).not.toHaveProperty("requestedModel");
  });

  it("keeps the name create validated through a queued cancel and a restart while queued, over HTTP and SQL", async () => {
    const { gate, release } = holdOperation();
    const posts = vi.fn();
    const f = await fixture(async (_input, context) => {
      await context.onDispatch(route);
      posts();
      // Holds the single model slot until released or until the daemon stops.
      await new Promise<void>((resolve) => {
        void gate.then(resolve);
        context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return result();
    });
    cleanup.push(async () => release());
    const api = new DaemonControlApiServer({
      token: "fixture-control",
      daemon: f.client,
      services: {
        createModelOperation: f.operations.create.bind(f.operations),
        getModelOperation: async (id) => f.operations.inspect(id),
        readModelResult: async (id) => f.operations.readResult(id),
        cancelModelOperation: (id, reason) => f.operations.cancel(id, reason),
      },
    });
    const address = await api.start();
    cleanup.push(() => api.stop());
    const endpoint = `http://${address.host}:${address.port}/v2/model-operations`;
    const headers = (key?: string) => ({
      Authorization: "Bearer fixture-control",
      "X-Claudexor-Protocol-Major": "3",
      "Content-Type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    });
    const detail = async (response: Promise<Response>) =>
      ControlModelOperationDetail.parse(await (await response).json());
    const create = (ref: ModelPayloadRef, key: string) =>
      detail(
        fetch(endpoint, {
          method: "POST",
          headers: headers(key),
          body: JSON.stringify({ request: ref }),
        }),
      );
    const holder = await f.operations.create(await f.upload(), "slot-holder");
    await vi.waitFor(() => expect(posts).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const cancelBody = { ...request("cancel me"), model: "cancelled-model" };
    const cancelRef = await f.upload(cancelBody);
    const queued = await create(cancelRef, "queued-cancel");
    expect(queued).toMatchObject({ state: "queued", problem: null });
    const cancelled = await detail(
      fetch(`${endpoint}/${queued.id}/control`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ action: "cancel", reasonCode: "user_cancelled" }),
      }),
    );
    // Cancelled before any send: no route, usage, cost or response, and no failure.
    expect(cancelled).toMatchObject({
      state: "cancelled",
      startedAt: null,
      dispatch: { state: "not_started", startedAt: null, route: null },
      response: { state: "absent" },
      cost: null,
      problem: {
        code: "model_operation_cancelled",
        retryable: false,
        context: { requestedModel: "cancelled-model" },
      },
    });
    expect(cancelled.usage).toEqual(ModelUsage.parse({}));
    expect(Object.keys(cancelled.problem!.context)).toEqual(["requestedModel"]);
    expect(await detail(fetch(`${endpoint}/${queued.id}`, { headers: headers() }))).toEqual(
      cancelled,
    );
    expect((await fetch(`${endpoint}/${queued.id}/result`, { headers: headers() })).status).toBe(
      409,
    );
    // The terminal released the input; the name rides the immutable params, not idempotency.
    expect(() => f.resources.readModel(cancelRef)).toThrow();
    expect(f.store.get(queued.id)!.params).toEqual({
      kind: "model",
      request: cancelRef,
      requestedModel: "cancelled-model",
    });
    expect(await create(await f.upload(cancelBody), "queued-cancel")).toEqual(cancelled);
    const restartRef = await f.upload({ ...request("restart me"), model: "restart-model" });
    const waiting = await create(restartRef, "queued-restart");
    expect(waiting.state).toBe("queued");
    // Stop aborts the holder; the queued operation stays queued until the next start.
    await api.stop();
    await f.server.stop();
    f.operations.close();
    await f.sql.close();
    const sql = await sqlFixture(f.root);
    await sql.graph.recoverAfterStartup();
    const unavailable = async () => {
      throw new Error("a restarted receipt cannot reach a provider");
    };
    const reopened = new ModelOperations({
      commands: sql.graph.commands,
      resourceQueries: sql.graph.commands.queries,
      resources: () => sql.graph.resources,
      enqueue: unavailable,
      cancel: unavailable,
      resolve: unavailable,
    });
    cleanup.push(async () => {
      reopened.close();
      await sql.close();
    });
    expect(reopened.inspect(waiting.id)).toMatchObject({
      state: "interrupted",
      startedAt: null,
      dispatch: { state: "not_started", startedAt: null, route: null },
      response: { state: "absent" },
      cost: null,
      problem: {
        code: "model_operation_interrupted",
        context: { requestedModel: "restart-model" },
      },
    });
    expect(reopened.inspect(queued.id)).toEqual(cancelled);
    // A cancel after the send keeps its own receipt: the cancellation problem is only
    // for an operation that never started.
    expect(reopened.inspect(holder.id)).toMatchObject({
      state: "cancelled",
      dispatch: { state: "response_received" },
      response: { state: "ready" },
      problem: null,
    });
    expect(posts).toHaveBeenCalledTimes(1);
  });

  it("keeps the name create validated when execution cannot read the request bytes", async () => {
    const { gate, release } = holdOperation();
    const posts = vi.fn();
    const f = await fixture(async (_input, context) => {
      await context.onDispatch(route);
      posts();
      await gate;
      return result();
    });
    cleanup.push(async () => release());
    const holder = await f.operations.create(await f.upload(), "read-holder");
    await vi.waitFor(() => expect(posts).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const lostRef = await f.upload({ ...request("lost"), model: "lost-model" });
    const lost = await f.operations.create(lostRef, "lost-input");
    expect(lost.state).toBe("queued");
    // The validated input disappears before execution reads it.
    f.resources.releaseModel(lostRef);
    release();
    await f.terminal(holder.id);
    const done = await f.terminal(lost.id);
    expect(done).toMatchObject({
      state: "failed",
      dispatch: { state: "not_started", startedAt: null, route: null },
      response: { state: "absent" },
      cost: null,
      problem: { context: { requestedModel: "lost-model" } },
    });
    expect(done.problem!.code).not.toBe("model_request_invalid");
    expect(posts).toHaveBeenCalledTimes(1);
  });

  it("reads records written before the field back unchanged over HTTP, the daemon wire and SQL", async () => {
    const f = await fixture();
    const api = new DaemonControlApiServer({
      token: "fixture-control",
      daemon: f.client,
      services: {
        getModelOperation: async (id) => f.operations.inspect(id),
        readModelResult: async (id) => f.operations.readResult(id),
      },
    });
    const address = await api.start();
    cleanup.push(() => api.stop());
    const endpoint = `http://${address.host}:${address.port}/v2/model-operations`;
    const headers = { Authorization: "Bearer fixture-control", "X-Claudexor-Protocol-Major": "3" };
    const ref = await f.upload();
    const legacyProblem = {
      code: "invalid_request",
      message: "legacy refusal",
      retryable: false,
      fieldErrors: {},
      requiredActions: [],
      evidenceRefs: [],
      context: { httpStatus: 400 },
    };
    const restartError = "daemon restarted before command completion was durably observed";
    const finishedAt = new Date().toISOString();
    const legacy = {
      "legacy-failed": {
        state: "failed",
        finishedAt,
        result: {
          lifecycle: "failed",
          dispatch: {
            state: "response_received",
            startedAt: null,
            route: { ...route, model: null },
          },
          response: { state: "absent" },
          usage: ModelUsage.parse({}),
          cost: null,
          problem: legacyProblem,
        },
      },
      "legacy-cancelled": { state: "cancelled", finishedAt },
      "legacy-interrupted": { state: "interrupted", finishedAt, error: restartError },
    } as const;
    for (const [id, patch] of Object.entries(legacy)) {
      f.store.accept({
        id,
        params: { kind: "model", request: ref },
        idempotencyKey: id,
        clientId: "legacy",
      });
      f.store.update(id, patch);
    }
    const rows = () => Object.keys(legacy).map((id) => f.store.get(id));
    const before = structuredClone(rows());
    // Exactly the projection this engine served before the field existed.
    expect(f.operations.inspect("legacy-failed").problem).toEqual(legacyProblem);
    expect(f.operations.inspect("legacy-cancelled").problem).toBeNull();
    expect(f.operations.inspect("legacy-interrupted").problem).toEqual(
      ControlProblem.parse({
        code: "model_operation_interrupted",
        message: restartError,
        retryable: false,
      }),
    );
    for (const id of Object.keys(legacy)) {
      const response = await fetch(`${endpoint}/${id}`, { headers });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(JSON.stringify(f.operations.inspect(id)));
      const wire = await f.client.call<{ params: unknown }>("claudexor.status", { id });
      expect(wire.params).toEqual({ kind: "model", request: ref });
    }
    // Reads write nothing back.
    expect(rows()).toEqual(before);
  });
});

it("publishes optional preparation timings at dispatch and freezes them before inference", async () => {
  const { gate, release } = holdOperation();
  let entered!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const f = await fixture(async (_request, context) => {
    await measureModelPreparation("adapterAuth", async () => {
      recordChildLaunch(7);
    });
    await context.onDispatch(route);
    entered();
    await gate;
    await measureModelPreparation("adapterBody", async () => {});
    return result();
  });
  cleanup.push(async () => release());
  const started = await f.operations.create(await f.upload(), "timing");
  await dispatched;
  const during = f.operations.inspect(started.id, true).preparation!;
  expect(during.steps).toMatchObject({
    payloadRead: { count: 1 },
    payloadParse: { count: 1 },
    adapterAuth: { count: 1 },
  });
  expect(during.process).toMatchObject({ childLaunches: 1, childLaunchMs: 7 });
  expect(during.totalMs).toBeGreaterThanOrEqual(during.steps.payloadRead!.totalMs);
  release();
  await f.terminal(started.id);
  const done = f.operations.inspect(started.id, true);
  expect(f.operations.inspect(started.id)).not.toHaveProperty("preparation");
  expect(f.store.get(started.id)!.result).toMatchObject({ preparation: during });
  expect(done.preparation).toEqual(during);
  expect(done.preparation!.steps.adapterBody).toBeUndefined();
  expect(f.operations.inspect(started.id, true).preparation).toEqual(during);
});
