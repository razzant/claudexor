import { createHash } from "node:crypto";
import type { Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ControlModelOperationDetail,
  ControlModelSourcesAccountsResponse,
  ControlOperationCatalog,
  ControlProblem,
  ModelUsage,
} from "@claudexor/schema";
import { DaemonControlApiServer, type DaemonControlApiOptions } from "./daemon-server.js";
import { parseCodexModelCatalog } from "../../harness-codex/src/model.js";
import { OPERATION_CATALOG } from "./operation-catalog.js";

import { poolExhausted, refusalProblem } from "../../cli/src/model-service-refusals.js";

const servers: DaemonControlApiServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
});
const ref = { resourceId: "resource-test", sha256: `sha256:${"a".repeat(64)}`, sizeBytes: 42 };
const detail = () =>
  ControlModelOperationDetail.parse({
    id: "job-model",
    state: "queued",
    createdAt: "2026-09-06T00:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    dispatch: { state: "not_started", startedAt: null, route: null },
    response: { state: "absent" },
    usage: ModelUsage.parse({}),
    cost: null,
    problem: null,
  });
async function fixture(services: DaemonControlApiOptions["services"], recovery = false) {
  const daemon = {
    enqueue: vi.fn(),
    status: vi.fn(),
    list: vi.fn(async () => []),
    cancel: vi.fn(),
  };
  const server = new DaemonControlApiServer({
    token: "model-test-control",
    daemon,
    services,
    ...(recovery ? { servingMode: () => "recovery_only" as const } : {}),
  });
  servers.push(server);
  const address = await server.start();
  const request = (
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ) =>
    fetch(`http://${address.host}:${address.port}/v2${path}`, {
      method: body === undefined ? "GET" : "POST",
      signal,
      headers: {
        Authorization: "Bearer model-test-control",
        "X-Claudexor-Protocol-Major": "3",
        "Content-Type": "application/json",
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { request, daemon, server };
}

describe("raw model operation HTTP surface", () => {
  it.each([
    {
      name: "typedRefusals",
      key: "display",
      cases: [
        ["?typedRefusals=true", [undefined, undefined, undefined, undefined, true]],
        [
          "?typedRefusals=true&captureFailureEvidence=true&captureRoutingEvidence=true",
          [true, undefined, undefined, true, true],
        ],
      ],
      repeated: "false&typedRefusals=true",
    },
    {
      name: "includeModelLimits",
      key: "limits",
      cases: [
        [
          "?includeModelLimits=true&typedRefusals=true",
          [undefined, undefined, undefined, undefined, true, undefined, true],
        ],
      ],
      repeated: "false&includeModelLimits=true",
    },
    {
      name: "captureFailureEvidence",
      key: "capture",
      cases: [
        ["?unrelated=ignored", []],
        ["?captureFailureEvidence=true&unrelated=ignored", [true]],
      ],
      repeated: "true&captureFailureEvidence=false",
    },
    {
      name: "captureEffortEvidence",
      key: "effort",
      cases: [
        ["?captureEffortEvidence=true&unrelated=ignored", [undefined, true]],
        ["?captureEffortEvidence=true&captureFailureEvidence=true", [true, true]],
      ],
      repeated: "true&captureEffortEvidence=false",
    },
  ] as const)(
    "negotiates $name on text operations and preserves legacy calls",
    async ({ name, key, cases, repeated }) => {
      const createModelOperation = vi.fn(async () => detail());
      const f = await fixture({ createModelOperation });
      const catalog = ControlOperationCatalog.parse(await (await f.request("/operations")).json());
      const post = catalog.operations.find(
        (op) => op.method === "POST" && op.path === "/v2/model-operations",
      );
      expect(post?.parameters).toContainEqual(
        expect.objectContaining({ name, location: "query", enum: ["true", "false"] }),
      );
      const send = (query: string) =>
        f.request(`/model-operations${query}`, { request: ref }, { "Idempotency-Key": key });
      for (const [query, args] of [["", []], [`?${name}=false`, []], ...cases] as const) {
        createModelOperation.mockClear();
        expect((await send(query)).status).toBe(202);
        expect(createModelOperation.mock.calls).toStrictEqual([[ref, key, ...args]]);
      }
      createModelOperation.mockClear();
      for (const value of ["", "1", "TRUE", repeated])
        expect((await send(`?${name}=${value}`)).status).toBe(400);
      expect(createModelOperation).not.toHaveBeenCalled();
    },
  );
  it.each([
    { levels: [], declared: undefined, modalities: [] },
    { levels: ["high", "ultra"], declared: ["text", "image"], modalities: ["text", "image"] },
    { levels: [], declared: ["text", { type: "image" }], modalities: [] },
  ])(
    "projects the real Codex catalog $levels with modalities $declared with source-program identity in both HTTP projections",
    async ({ levels, declared, modalities }) => {
      const models = parseCodexModelCatalog({
        models: [
          {
            slug: "test-model",
            supported_reasoning_levels: levels.map((effort) => ({ effort })),
            input_modalities: declared,
          },
        ],
      });
      expect(models[0]?.reasoningEffortsVerified).toBe(true);
      expect(models[0]?.inputModalities).toEqual(modalities);
      const catalog = {
        source: "codex",
        credentialProfileId: "fixture",
        sourceProgram: { path: "/fixture/codex", version: "0.167.1" },
        accountFingerprint: null,
        observedAt: "2026-09-12T00:00:00.000Z",
        provenance: "provider_http",
        models,
        clientVersion: "0.156.1",
        clientVersionSource: "verified_transport",
      };
      const accountView = {
        source: "codex",
        accounts: [
          { credentialProfileId: "fixture", availability: "available", problem: null, catalog },
        ],
        partial: false,
      };
      const f = await fixture({
        modelCatalog: async () => catalog,
        modelAccountCatalog: async () => accountView,
      });
      const legacy = await f.request("/model-sources/codex/models");
      expect(legacy.status).toBe(200);
      expect(await legacy.json()).toEqual({
        source: "codex",
        credentialProfileId: "fixture",
        sourceProgram: { path: "/fixture/codex", version: "0.167.1" },
        accountFingerprint: null,
        observedAt: "2026-09-12T00:00:00.000Z",
        provenance: "provider_http",
        models: [
          {
            id: "test-model",
            label: null,
            isDefault: false,
            contextWindow: null,
            maxContextWindow: null,
            maxOutputTokens: null,
            inputModalities: modalities,
            reasoningEfforts: levels.filter((level) => level !== "ultra"),
            defaultReasoningEffort: null,
            supportedOptions: [
              "toolChoice",
              "cacheKey",
              "serviceTier",
              "processingPreference",
              ...(levels.length ? ["reasoningEffort"] : []),
            ],
          },
        ],
      });
      const modern = await f.request("/model-sources/codex/models?view=accounts");
      expect(modern.status).toBe(200);
      const publicModels = models.map(
        ({ reasoningEffortPreferenceOrder: _order, ...model }) => model,
      );
      expect(await modern.json()).toEqual({
        ...accountView,
        accounts: [{ ...accountView.accounts[0], catalog: { ...catalog, models: publicModels } }],
      });
      expect(models[0]?.reasoningEffortsVerified).toBe(true);
      if (levels.length) expect(models[0]?.reasoningEffortPreferenceOrder).toEqual(levels);
    },
  );

  it("passes credit consent through and shows dispatch.creditAdmission only on request", async () => {
    const admission = {
      client: "ouroboros",
      harnessId: "codex",
      profileId: "work",
      payerId: "payer-fixture",
    };
    const admitted = ControlModelOperationDetail.parse({
      ...detail(),
      state: "interrupted",
      dispatch: {
        state: "unknown",
        startedAt: "2026-09-06T00:00:01.000Z",
        route: {
          source: "codex",
          credentialProfileId: "work",
          accountFingerprint: "fp",
          model: "m",
        },
        creditAdmission: admission,
      },
    });
    const createModelOperation = vi.fn(async () => admitted);
    const modelCatalog = vi.fn(async () => ({
      source: "codex",
      credentialProfileId: "work",
      accountFingerprint: "fp",
      observedAt: "2026-09-06T00:00:00.000Z",
      provenance: "fixture",
      models: [],
    }));
    const acknowledgeModelResult = vi.fn(async () => admitted);
    const cancelModelOperation = vi.fn(async () => admitted);
    const f = await fixture({
      createModelOperation,
      getModelOperation: vi.fn(async () => admitted),
      modelCatalog,
      acknowledgeModelResult,
      cancelModelOperation,
    });
    const approval = { client: "ouroboros", revisions: ["rev-fixture"] };
    const created = await f.request(
      "/model-operations",
      { request: ref, creditApproval: approval },
      { "Idempotency-Key": "credit-consent" },
    );
    expect(created.status).toBe(202);
    expect(createModelOperation).toHaveBeenCalledWith(
      ref,
      "credit-consent",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      approval,
    );
    const { creditAdmission: _omitted, ...legacyDispatch } = admitted.dispatch;
    const legacy = { ...admitted, dispatch: legacyDispatch };
    expect(await created.json()).toEqual(legacy);
    const optedIn = { "x-claudexor-account-credits": "1" };
    const replay = await f.request(
      "/model-operations",
      { request: ref, creditApproval: approval },
      {
        "Idempotency-Key": "credit-consent",
        ...optedIn,
      },
    );
    expect(await replay.json()).toEqual(admitted);
    expect(createModelOperation.mock.calls[1]).toEqual(createModelOperation.mock.calls[0]);
    const shown = await f.request("/model-operations/job-model", undefined, optedIn);
    expect(await shown.json()).toEqual(admitted);
    expect(shown.headers.get("vary")).toContain("x-claudexor-account-credits");
    const ack = { sha256: ref.sha256 };
    const cancel = { action: "cancel" };
    expect(await (await f.request("/model-operations/job-model/ack", ack)).json()).toEqual(legacy);
    expect(
      await (await f.request("/model-operations/job-model/control", cancel, optedIn)).json(),
    ).toEqual(admitted);
    expect(
      (
        await f.request(
          "/model-operations?requestKind=image",
          { request: ref, creditApproval: approval },
          {
            "Idempotency-Key": "invalid-credits-image",
          },
        )
      ).status,
    ).toBe(400);
    expect(createModelOperation).toHaveBeenCalledTimes(2);
    const catalog = await f.request(
      "/model-sources/codex/models?requestedModel=m&creditClient=ouroboros",
    );
    expect(catalog.status).toBe(200);
    expect(modelCatalog).toHaveBeenCalledWith(
      "codex",
      undefined,
      "m",
      false,
      expect.anything(),
      "ouroboros",
    );
    expect(
      (
        await f.request(
          "/model-sources/codex/models?creditClient=ouroboros&requestedModel=m&view=accounts",
        )
      ).status,
    ).toBe(400);
    expect((await f.request("/model-sources/codex/models?creditClient=ouroboros")).status).toBe(
      400,
    );
  });

  it("requires idempotency before accepting refs and never enqueues an Agent Run", async () => {
    const createModelOperation = vi.fn(async () => detail());
    const f = await fixture({ createModelOperation });
    expect((await f.request("/model-operations", { request: ref })).status).toBe(400);
    expect(createModelOperation).not.toHaveBeenCalled();
    const accepted = await f.request(
      "/model-operations",
      { request: ref },
      { "Idempotency-Key": "stable-operation" },
    );
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual(detail());
    expect(createModelOperation).toHaveBeenCalledWith(ref, "stable-operation");
    expect(f.daemon.enqueue).not.toHaveBeenCalled();
    expect(
      (
        await f.request(
          "/model-operations",
          { request: { ...ref, prompt: "no inline body" } },
          { "Idempotency-Key": "bad" },
        )
      ).status,
    ).toBe(400);
    expect(createModelOperation).toHaveBeenCalledTimes(1);
  });

  it("returns >4MiB exact bytes with no content redaction and no implicit ACK", async () => {
    const bytes = Buffer.from(
      JSON.stringify({ content: "sk-" + "z".repeat(80) + "🦉" + "q".repeat(5 * 1024 * 1024) }),
    );
    const sha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const readModelResult = vi.fn(async () => ({ bytes, sha256 }));
    const acknowledgeModelResult = vi.fn(async () => detail());
    const f = await fixture({ readModelResult, acknowledgeModelResult });
    for (let index = 0; index < 2; index++) {
      const response = await f.request("/model-operations/job-model/result");
      expect(response.status).toBe(200);
      expect(response.headers.get("etag")).toBe(`"${sha256}"`);
      expect(response.headers.get("content-length")).toBe(String(bytes.length));
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
    }
    expect(acknowledgeModelResult).not.toHaveBeenCalled();
    expect((await f.request("/model-operations/job-model/ack", { sha256 })).status).toBe(200);
    expect(acknowledgeModelResult).toHaveBeenCalledWith("job-model", sha256);
  });

  it("retains typed released-result and cancellation responses without regeneration", async () => {
    const getModelOperation = vi.fn(async () => detail());
    const cancelModelOperation = vi.fn(async () => ({ ...detail(), state: "cancelled" }));
    const readModelResult = vi.fn(async () => {
      throw Object.assign(new Error("already released"), {
        code: "model_result_released",
        status: 410,
      });
    });
    const createModelOperation = vi.fn(async () => detail());
    const f = await fixture({
      getModelOperation,
      cancelModelOperation,
      readModelResult,
      createModelOperation,
    });
    expect((await f.request("/model-operations/job-model")).status).toBe(200);
    const gone = await f.request("/model-operations/job-model/result");
    expect(gone.status).toBe(410);
    expect(await gone.json()).toMatchObject({ code: "model_result_released" });
    const cancelled = await f.request("/model-operations/job-model/control", {
      action: "cancel",
      reasonCode: "user_cancelled",
    });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({ state: "cancelled" });
    expect(cancelModelOperation).toHaveBeenCalledWith("job-model", "user_cancelled");
    expect(f.daemon.enqueue).not.toHaveBeenCalled();
    expect(createModelOperation).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "projects the catalog service problem onto the wire, retryable %s",
    async (retryable) => {
      const cause = ControlProblem.parse({
        code: retryable ? "catalog_unavailable" : "auth_required",
        message: "fixture refusal",
        retryable,
        context: retryable ? { cause: "network", errorCode: "ENOTFOUND" } : {},
      });
      const error = poolExhausted("codex", new Error("exhausted"), new Map([["work", cause]]));
      const problem = refusalProblem(error);
      expect(problem.retryable).toBe(retryable);
      expect(problem.context.poolCause).toBe(retryable ? "network" : "auth");
      const f = await fixture({
        modelCatalog: async () => {
          throw error;
        },
      });
      const response = await f.request("/model-sources/codex/models");
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject(problem);
    },
  );

  it("keeps raw catalogs account-scoped and leaves omitted profile selection to the engine", async () => {
    let provenance = "fixture";
    const modelSources = vi.fn(async () => ({
      sources: [{ id: "codex", label: "Codex", credentialHarness: "codex" }],
    }));
    const modelCatalog = vi.fn(async (source, profile) => ({
      source,
      credentialProfileId: profile ?? "chosen",
      sourceProgram: null,
      accountFingerprint: null,
      observedAt: "2026-09-06T00:00:00.000Z",
      provenance,
      clientVersion: "0.156.1",
      clientVersionSource: "verified_transport",
      models: [],
    }));
    const f = await fixture({ modelSources, modelCatalog });
    expect((await f.request("/model-sources")).status).toBe(200);
    const historical = await f.request("/model-sources/codex/models");
    expect(historical.status).toBe(200);
    expect(await historical.json()).toMatchObject({
      provenance: "fixture",
      observedAt: "2026-09-06T00:00:00.000Z",
    });
    expect(modelCatalog).toHaveBeenLastCalledWith(
      "codex",
      undefined,
      undefined,
      false,
      expect.any(AbortSignal),
    );
    provenance = "provider_http";
    const observed = await f.request("/model-sources/codex/models?credentialProfileId=chosen");
    expect(observed.status).toBe(200);
    // The legacy query keeps its pre-negotiation shape: the declared client
    // version the transport recorded is NOT projected here (the account view
    // below carries it), exactly like `processing` per row.
    expect(await observed.json()).toEqual({
      source: "codex",
      credentialProfileId: "chosen",
      sourceProgram: null,
      accountFingerprint: null,
      observedAt: "2026-09-06T00:00:00.000Z",
      provenance: "provider_http",
      models: [],
    });
    expect(modelCatalog).toHaveBeenLastCalledWith(
      "codex",
      "chosen",
      undefined,
      false,
      expect.any(AbortSignal),
    );
    expect(
      (await f.request("/model-sources/codex/models?requestedModel=exact%2Fmodel%2B1")).status,
    ).toBe(200);
    expect(modelCatalog).toHaveBeenLastCalledWith(
      "codex",
      undefined,
      "exact/model+1",
      false,
      expect.any(AbortSignal),
    );
    expect(
      (
        await f.request(
          "/model-sources/codex/models?credentialProfileId=chosen&requestedModel=exact-model",
        )
      ).status,
    ).toBe(200);
    expect(modelCatalog).toHaveBeenLastCalledWith(
      "codex",
      "chosen",
      "exact-model",
      false,
      expect.any(AbortSignal),
    );
    for (const query of [
      "credentialProfileId=a&credentialProfileId=b",
      "account=b",
      "credentialProfileId=",
      "requestedModel=",
      "requestedModel=%20%20",
      "requestedModel=a&requestedModel=b",
    ]) {
      expect((await f.request(`/model-sources/codex/models?${query}`)).status).toBe(400);
    }
    expect(modelCatalog).toHaveBeenCalledTimes(4);
  });

  it("negotiates account catalogs while keeping client-version and processing details in the account view", async () => {
    const processing = {
      modes: ["standard", "fast"],
      nativeModes: [{ mode: "fast", id: "priority" }],
      defaultNativeMode: "auto",
      eligible: true,
      source: "provider",
      observedAt: "2026-09-12T00:00:00.000Z",
    };
    const model = {
      id: "test-model",
      label: null,
      isDefault: true,
      contextWindow: 1000000,
      maxContextWindow: 1000000,
      maxOutputTokens: null,
      inputModalities: ["text"],
      reasoningEfforts: [],
      defaultReasoningEffort: null,
      supportedOptions: [],
      processing,
    };
    const catalog = {
      source: "codex",
      credentialProfileId: "a",
      sourceProgram: null,
      accountFingerprint: null,
      observedAt: "2026-09-12T00:00:00.000Z",
      provenance: "provider_http",
      clientVersion: "0.156.1",
      clientVersionSource: "installed_cli",
      models: [model],
    };
    const accountView = {
      source: "codex",
      accounts: [{ credentialProfileId: "a", availability: "available", problem: null, catalog }],
      partial: false,
    };
    const modelCatalog = vi.fn(async () => catalog);
    const modelAccountCatalog = vi.fn(async () => accountView);
    const source = { id: "codex", label: "Codex", credentialHarness: "codex" };
    const imageGeneration = {
      models: ["gpt-image-2"],
      modelsProvenance: "fixture",
      inputMimes: ["image/png", "image/jpeg", "image/webp"],
      maxInputImages: 5,
      maxInputImagesProvenance: "fixture",
      supportedOptions: ["size", "quality", "background", "n"],
    };
    const inputClasses = [
      {
        kind: "file",
        mime_types: ["audio/wav"],
        max_bytes: 52_428_800,
        max_count: 128,
        transport: "base64_inline",
        roles: ["user", "tool"],
      },
    ];
    const modelSources = vi.fn(async (view?: "accounts") => ({
      sources: [
        view
          ? {
              ...source,
              processingPreferences: ["standard", "fast", "economy"],
              accountCatalog: true,
              inputClasses: structuredClone(inputClasses),
              imageGeneration: structuredClone(imageGeneration),
            }
          : source,
      ],
    }));
    const f = await fixture({ modelCatalog, modelAccountCatalog, modelSources });
    expect(await (await f.request("/model-sources")).json()).toEqual({ sources: [source] });
    const accounts = ControlModelSourcesAccountsResponse.parse(
      await (await f.request("/model-sources?view=accounts")).json(),
    );
    expect(accounts.sources).toEqual([
      {
        ...source,
        accountCatalog: true,
        processingPreferences: ["standard", "fast", "economy"],
        imageGeneration,
      },
    ]);
    expect(
      await (await f.request("/model-sources?view=accounts&includeInputClasses=false")).json(),
    ).toEqual(accounts);
    expect(
      await (await f.request("/model-sources?view=accounts&includeInputClasses=true")).json(),
    ).toEqual({
      sources: [{ ...accounts.sources[0], inputClasses }],
    });
    const sources = OPERATION_CATALOG.operations.find((op) => op.path === "/v2/model-sources");
    expect(sources?.parameters).toContainEqual(
      expect.objectContaining({ name: "includeInputClasses", enum: ["true", "false"] }),
    );
    const legacy = (await (await f.request("/model-sources/codex/models")).json()) as {
      models: Array<Record<string, unknown>>;
    };
    expect(legacy.models[0]).not.toHaveProperty("processing");
    const modern = await f.request(
      "/model-sources/codex/models?view=accounts&credentialProfileId=a",
    );
    expect(modern.status).toBe(200);
    // The negotiated view carries the declared client version per catalog.
    const modernBody = (await modern.json()) as { accounts: Array<{ catalog: unknown }> };
    expect(modernBody).toEqual(accountView);
    expect(modernBody.accounts[0]?.catalog).toMatchObject({
      clientVersion: "0.156.1",
      clientVersionSource: "installed_cli",
    });
    expect(modelAccountCatalog).toHaveBeenCalledExactlyOnceWith(
      "codex",
      "a",
      expect.any(AbortSignal),
    );
    expect(modelCatalog).toHaveBeenCalledTimes(1);
    for (const query of [
      "view=unknown",
      "view=",
      "view=accounts&view=accounts",
      "view=accounts&requestedModel=test",
    ]) {
      expect((await f.request(`/model-sources/codex/models?${query}`)).status).toBe(400);
    }
    for (const query of [
      "view=unknown",
      "view=accounts&view=accounts",
      "extra=true",
      "includeInputClasses=true",
      "view=accounts&includeInputClasses=yes",
      "view=accounts&includeInputClasses=true&includeInputClasses=false",
      "view=accounts&includeAudioInput=true",
    ]) {
      expect((await f.request(`/model-sources?${query}`)).status).toBe(400);
    }
    const descriptor = OPERATION_CATALOG.operations.find(
      (op) => op.path === "/v2/model-sources/:id/models",
    );
    expect(descriptor?.parameters).toContainEqual(
      expect.objectContaining({ name: "view", enum: ["accounts"] }),
    );
    expect(descriptor?.responseSchema).toBe("ControlModelCatalogQueryResponse");
  });

  it("negotiates exact requested-model admission without inventing a model or changing legacy reads", async () => {
    const admission = { requestedModel: "unlisted/model", inventoryAbsence: "advisory" };
    const catalog = {
      source: "codex",
      credentialProfileId: "a",
      sourceProgram: null,
      accountFingerprint: "a",
      observedAt: "2026-10-09T00:00:00.000Z",
      provenance: "provider_http",
      clientVersion: "0.156.1",
      clientVersionSource: "verified_transport",
      models: [],
      admission,
    };
    const modelCatalog = vi.fn(async () => catalog);
    const f = await fixture({ modelCatalog });
    const path =
      "/model-sources/codex/models?credentialProfileId=a&requestedModel=unlisted%2Fmodel";
    for (const suffix of ["", "&includeAdmission=false"]) {
      const legacy = await f.request(path + suffix);
      expect(legacy.status).toBe(200);
      expect(await legacy.json()).toEqual({
        source: "codex",
        credentialProfileId: "a",
        sourceProgram: null,
        accountFingerprint: "a",
        observedAt: "2026-10-09T00:00:00.000Z",
        provenance: "provider_http",
        models: [],
      });
    }
    const modern = await f.request(path + "&includeAdmission=true");
    expect(modern.status).toBe(200);
    expect(await modern.json()).toEqual(catalog);
    expect(modelCatalog).toHaveBeenLastCalledWith(
      "codex",
      "a",
      "unlisted/model",
      true,
      expect.any(AbortSignal),
    );
    const count = modelCatalog.mock.calls.length;
    for (const query of [
      "includeAdmission=true",
      "includeAdmission=wrong&requestedModel=x",
      "includeAdmission=true&includeAdmission=false&requestedModel=x",
      "view=accounts&includeAdmission=true&requestedModel=x",
    ]) {
      expect((await f.request(`/model-sources/codex/models?${query}`)).status).toBe(400);
    }
    expect(modelCatalog).toHaveBeenCalledTimes(count);
    const descriptor = OPERATION_CATALOG.operations.find(
      (row) => row.path === "/v2/model-sources/:id/models",
    );
    expect(descriptor?.parameters).toContainEqual(
      expect.objectContaining({ name: "includeAdmission", enum: ["true", "false"] }),
    );
    const mismatch = await f.request(
      "/model-sources/codex/models?requestedModel=another&includeAdmission=true",
    );
    expect(mismatch.status).toBe(500);
    expect(await mismatch.json()).toMatchObject({ code: "invalid_service_response" });
  });

  it("shows observed limits only to a read that asked for them, in every catalog view", async () => {
    const row = {
      id: "opus",
      label: "Opus",
      isDefault: false,
      contextWindow: 1_000_000,
      maxContextWindow: null,
      maxOutputTokens: 128_000,
      inputModalities: [],
      reasoningEfforts: [],
      defaultReasoningEffort: null,
      supportedOptions: [],
    };
    const mark = { model: "claude-opus-5-6", observedAt: "2026-12-24T00:00:00.000Z" };
    const catalog = {
      source: "claude",
      credentialProfileId: "a",
      sourceProgram: null,
      accountFingerprint: null,
      observedAt: "2026-12-24T01:00:00.000Z",
      provenance: "claude_cli_initialize",
      clientVersion: null,
      clientVersionSource: null,
      models: [{ ...row, limitsObservation: mark }],
      admission: { requestedModel: "opus", inventoryAbsence: "advisory" },
    };
    const accounts = {
      source: "claude",
      accounts: [{ credentialProfileId: "a", availability: "available", problem: null, catalog }],
      partial: false,
    };
    const f = await fixture({
      modelCatalog: vi.fn(async () => catalog),
      modelAccountCatalog: vi.fn(async () => accounts),
    });
    const models = async (query: string) =>
      (await (await f.request(`/model-sources/claude/models?${query}`)).json()) as {
        models?: unknown[];
        accounts?: Array<{ catalog: { models: unknown[] } }>;
      };
    const unknown = { ...row, contextWindow: null, maxOutputTokens: null };
    const observed = { ...row, limitsObservation: mark };
    // An earlier client keeps the row shape it knows, admission or not.
    const selected = "credentialProfileId=a&requestedModel=opus";
    for (const query of [
      "credentialProfileId=a",
      selected,
      `${selected}&includeAdmission=true`,
      `${selected}&includeAdmission=true&includeModelLimits=false`,
    ]) {
      expect([query, (await models(query)).models]).toEqual([query, [unknown]]);
      const asked = `${query.replace("&includeModelLimits=false", "")}&includeModelLimits=true`;
      expect([asked, (await models(asked)).models]).toEqual([asked, [observed]]);
    }
    const accountRows = async (query: string) =>
      (await models(query)).accounts?.[0]?.catalog.models;
    expect(await accountRows("view=accounts")).toEqual([unknown]);
    expect(await accountRows("view=accounts&includeModelLimits=true")).toEqual([observed]);
    // Numbers the read itself states were always shown and need no choice.
    catalog.models = [row as (typeof catalog.models)[number]];
    expect((await models(selected)).models).toEqual([row]);
    const wrong = await f.request(`/model-sources/claude/models?${selected}&includeModelLimits=1`);
    expect(wrong.status).toBe(400);
    const operations = ControlOperationCatalog.parse(
      await (await f.request("/operations")).json(),
    ).operations;
    for (const path of ["/v2/model-sources/:id/models", "/v2/model-operations"])
      expect(
        operations
          .find((operation) => operation.path === path)
          ?.parameters?.map((parameter) => parameter.name),
      ).toContain("includeModelLimits");
  });

  it("refuses malformed service output and protects all model routes in recovery mode", async () => {
    const invalid = await fixture({ getModelOperation: async () => ({ id: "lying" }) });
    const response = await invalid.request("/model-operations/job-model");
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "invalid_service_response" });
    const service = vi.fn(async (): Promise<never> => {
      throw new Error("unexpected model service during recovery");
    });
    const recovery = await fixture(
      {
        createModelOperation: service,
        lookupModelOperation: service,
        modelSources: service,
        modelCatalog: service,
        getModelOperation: service,
        readModelResult: service,
        acknowledgeModelResult: service,
        cancelModelOperation: service,
      },
      true,
    );
    const job = "/model-operations/job-model";
    for (const [path, body] of [
      ["/model-sources", undefined],
      ["/model-sources/codex/models", undefined],
      ["/model-operations", { request: ref }],
      ["/model-operations/lookup", { request: ref }],
      [job, undefined],
      [job + "/result", undefined],
      [job + "/ack", { sha256: ref.sha256 }],
      [job + "/control", { action: "cancel", reasonCode: "user_cancelled" }],
    ] as const) {
      const denied = await recovery.request(path, body, { "Idempotency-Key": "recovery" });
      expect(denied.status, path).toBe(503);
      expect(ControlProblem.parse(await denied.json()), path).toMatchObject({
        code: "daemon_recovery_only",
        retryable: true,
      });
    }
    expect(service).not.toHaveBeenCalled();
    const advertised = OPERATION_CATALOG.operations.filter((op) =>
      op.path.startsWith("/v2/model-"),
    );
    expect(advertised).toHaveLength(8);
    expect(
      advertised.find((op) => op.path === "/v2/model-operations" && op.method === "POST"),
    ).toMatchObject({ idempotency: "key_required", completion: "durable_handle" });
    expect(
      advertised.find((op) => op.path === "/v2/model-operations/lookup" && op.method === "POST"),
    ).toMatchObject({ idempotency: "key_required", mutability: "read_only" });
  });
});

describe("catalog HTTP read lifetime", () => {
  it.each(["selected", "accounts"])(
    "cancels a disconnected %s catalog read and keeps a connected read live",
    async (view) => {
      const catalog = {
        source: "codex",
        credentialProfileId: "a",
        accountFingerprint: null,
        observedAt: new Date().toISOString(),
        provenance: "fixture",
        sourceProgram: null,
        models: [],
      };
      const value =
        view === "selected" ? catalog : { source: "codex", accounts: [], partial: false };
      let received!: AbortSignal, entered!: () => void;
      const active = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let abandoned = true;
      const read = (signal: AbortSignal) => {
        received = signal;
        entered();
        return abandoned
          ? new Promise((_, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
            )
          : Promise.resolve(value);
      };
      const f = await fixture({
        modelCatalog: async (_source, _profile, _model, _admission, signal) => read(signal!),
        modelAccountCatalog: async (_source, _profile, signal) => read(signal!),
      });
      const path = "/model-sources/codex/models" + (view === "accounts" ? "?view=accounts" : "");
      const controller = new AbortController();
      const pending = f.request(path, undefined, {}, controller.signal).catch((e) => e);
      await active;
      expect(received.aborted).toBe(false);
      controller.abort();
      await pending;
      await vi.waitFor(() => expect(received.aborted).toBe(true));
      abandoned = false;
      expect((await f.request(path)).status).toBe(200);
      expect(received.aborted).toBe(false);
    },
  );
  it("does not attach an accepted durable operation to the creating HTTP connection", async () => {
    let entered!: () => void, release!: () => void;
    const active = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const createModelOperation = vi.fn(async () => {
      entered();
      await gate;
      return detail();
    });
    const cancelModelOperation = vi.fn();
    const f = await fixture({ createModelOperation, cancelModelOperation });
    const closed = vi.fn();
    (Reflect.get(f.server, "server") as Server).once("request", (_req, res) =>
      res.once("close", closed),
    );
    const controller = new AbortController();
    const pending = f
      .request(
        "/model-operations",
        { request: ref },
        { "Idempotency-Key": "detached" },
        controller.signal,
      )
      .catch((e) => e);
    try {
      await active;
      controller.abort();
      expect(await pending).toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    } finally {
      release();
    }
    // Drain the actual handler, including any reaction to the lost response.
    await f.server.stop();
    expect(cancelModelOperation).not.toHaveBeenCalled();
    expect(createModelOperation).toHaveBeenCalledExactlyOnceWith(ref, "detached");
  });
});

it("exposes preparation timings only on a negotiated operation GET, including old receipts", async () => {
  const preparation = {
    totalMs: 12,
    steps: { catalogRead: { count: 1, totalMs: 8, maxMs: 8 } },
    process: { eventLoopActiveMs: 2, eventLoopIdleMs: 10, childLaunches: 0, childLaunchMs: 0 },
  };
  const getModelOperation = vi.fn<() => Promise<ControlModelOperationDetail>>(async () => ({
    ...detail(),
    preparation,
  }));
  const f = await fixture({
    getModelOperation,
    createModelOperation: async () => ({ ...detail(), preparation }),
  });
  const get = (query: string) => f.request("/model-operations/job-model" + query);
  for (const query of ["", "?includePreparation=false"]) {
    getModelOperation.mockClear();
    const legacy = await get(query);
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toEqual(detail());
    expect(getModelOperation).toHaveBeenCalledExactlyOnceWith("job-model");
  }
  getModelOperation.mockClear();
  const modern = await get("?includePreparation=true");
  expect(modern.status).toBe(200);
  expect(await modern.json()).toEqual({ ...detail(), preparation });
  expect(getModelOperation).toHaveBeenCalledExactlyOnceWith("job-model", true);
  const post = await f.request(
    "/model-operations",
    { request: ref },
    { "Idempotency-Key": "replay-timing" },
  );
  expect(post.status).toBe(202);
  expect(await post.json()).toEqual(detail());
  expect((await get("?includePreparation=invalid")).status).toBe(400);
  getModelOperation.mockResolvedValueOnce(detail());
  const old = await get("?includePreparation=true");
  expect(old.status).toBe(200);
  expect(await old.json()).toEqual(detail());
});
