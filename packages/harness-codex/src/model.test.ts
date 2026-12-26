import { CODEX_CATALOG_TRANSPORT_MS } from "./model-catalog.js";
import { DOCTOR_TTL_MS, invalidateProgramObservations } from "@claudexor/core";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";
import {
  CredentialProfile,
  ImageCallRequest,
  ModelCallRequest,
  ModelCallResult,
  ModelCatalogEntry,
} from "@claudexor/schema";
import { createCodexModelAdapter, parseCodexModelCatalog } from "./model.js";
import { computeCodexAccountFingerprint } from "./model-auth.js";
import { CODEX_REQUEST_COMPRESSION_ENV } from "./request-compression.js";
import {
  CODEX_HTTP_CLIENT_VERSION,
  type CodexCatalogClientVersion,
} from "./http-client-version.js";
import { CODEX_MODEL_INVENTORY } from "./processing-session.js";
import { CODEX_VENDOR_CLI_VERSION } from "./vendor-cli-version.js";
import { requestBodyText } from "./test-support/request-body.js";
import { wav } from "./test-support/wav.js";
import { nativeItems, frame, stream } from "./test-support/responses-stream.js";

// The request compressor, observable: a test can act while it is in flight.
vi.mock("node:zlib", async (original) => {
  const actual = await original<typeof import("node:zlib")>();
  return { ...actual, zstdCompress: vi.fn(actual.zstdCompress) };
});

const catalog = {
  models: [
    {
      slug: "model-one",
      display_name: "Model One",
      priority: 1,
      visibility: "list",
      context_window: 272000,
      max_context_window: 872000,
      auto_compact_token_limit: 240000,
      effective_context_window_percent: 95,
      supported_reasoning_levels: [{ effort: "medium" }, { effort: "ultra" }],
      default_reasoning_level: "medium",
      input_modalities: ["text", "image"],
      supports_parallel_tool_calls: true,
    },
  ],
};
const native = {
  type: "function_call",
  id: "fc_one",
  call_id: "call_one",
  name: "probe",
  arguments: '{"ok":true}',
};
function terminal(output: unknown[] = [native]) {
  return new Response(
    `data: ${JSON.stringify({
      type: "response.completed",
      response: {
        model: "model-one",
        output,
        reasoning: { effort: "medium" },
        service_tier: "standard",
        usage: { input_tokens: 10, output_tokens: 4 },
      },
    })}\n\n`,
  );
}

function withHeader(response: Response, turnState: string): Response {
  response.headers.set("x-codex-turn-state", turnState);
  return response;
}
const VERIFIED_CLIENT: CodexCatalogClientVersion = {
  version: CODEX_HTTP_CLIENT_VERSION,
  source: "verified_transport",
};

function setup(
  respond: (init: RequestInit | undefined) => Response | Promise<Response> = () => terminal(),
  now: () => number = () => 1900000000000,
  clientVersion: CodexCatalogClientVersion = VERIFIED_CLIENT,
  requestCompression?: () => boolean,
) {
  const profile = CredentialProfile.parse({
    profile_id: "work",
    harness_id: "codex",
    display_name: "Work",
    credential_kind: "config_dir_login",
    isolation_locator: join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", "work"),
  });
  const onDispatch = vi.fn(async () => {});
  const token = `fixture.${Buffer.from(JSON.stringify({ exp: 2100000000 })).toString("base64url")}.signature`;
  const readAuthFile = vi.fn(async () =>
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        account_id: "account-one",
        access_token: token,
        refresh_token: "do-not-export",
        id_token: `fixture.${Buffer.from('{"sub":"user-one"}').toString("base64url")}.signature`,
      },
    }),
  );
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    if (init?.method === "POST") {
      expect.soft(onDispatch).toHaveBeenCalledTimes(1);
      return respond(init);
    }
    return Response.json(catalog);
  });
  // The owned login/settings file versions a remembered catalog is keyed by.
  const files = { identity: "auth-1 settings-1" as string | null };
  const adapter = createCodexModelAdapter({
    profileIdentity: async () => files.identity,
    fetch: async (url, init) =>
      fetcher(url, init?.method === "POST" ? { ...init, body: await requestBodyText(init) } : init),
    readAuthFile,
    now,
    clientVersion: async () => clientVersion,
    ...(requestCompression ? { requestCompression } : {}),
  });
  onTestFinished(() => adapter.close?.());
  return {
    profile,
    onDispatch,
    readAuthFile,
    fetcher,
    files,
    token,
    adapter,
    context: { profile, onDispatch, signal: new AbortController().signal },
    request: ModelCallRequest.parse({
      source: "codex",
      model: "model-one",
      account: { mode: "pin", profileId: "work" },
      messages: [
        { role: "system", content: "Own SYSTEM and BIBLE" },
        { role: "user", content: "call the harmless probe" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "probe",
            parameters: { type: "object", properties: { ok: { type: "boolean" } } },
          },
        },
      ],
      toolChoice: "required",
      options: { reasoningEffort: "medium" },
    }),
  };
}

const tiered = (...ids: string[]) =>
  Response.json({
    models: catalog.models.map((model) => ({
      ...model,
      service_tiers: ids.map((id) => ({ id })),
    })),
  });

// These tests observe the decoded POST after invoke, outside the adapter's error handling.
function singlePost(f: ReturnType<typeof setup>) {
  const sends = f.fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
  expect(sends).toHaveLength(1);
  expect(f.onDispatch).toHaveBeenCalledTimes(1);
  return JSON.parse(String(sends[0]![1]?.body)) as Record<string, unknown>;
}

describe("audio on the physical Codex model request", () => {
  it("rejects malformed audio before dispatch without exposing data", async () => {
    const f = setup();
    const data = "not-audio-private-content";
    f.request.messages.push({
      role: "user",
      content: [{ type: "input_audio", input_audio: { format: "wav", data } }],
    });
    const result = await f.adapter.invoke(f.request, f.context);
    expect(result).toMatchObject({
      outcome: "failed",
      problem: {
        code: "unsupported_input",
        message:
          "Audio at messages[2].content[0] is not canonical standard base64 of at most 52428800 decoded bytes. Nothing was sent.",
        retryable: false,
        context: {
          messageIndex: 2,
          partIndex: 0,
          reason: "audio_encoding",
          modelInput: "encoding_invalid",
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain(data);
    expect(f.onDispatch).not.toHaveBeenCalled();
    expect(f.fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("keeps an audio refusal without retrying as text or exposing media", async () => {
    const data = wav().toString("base64");
    const param = "input[2].content[0].audio_url";
    const f = setup(() =>
      Response.json(
        { error: { code: "unsupported_parameter", param, message: data } },
        { status: 400 },
      ),
    );
    f.request.messages.push({
      role: "user",
      content: [{ type: "input_audio", input_audio: { format: "wav", data } }],
    });
    const result = await f.adapter.invoke(f.request, f.context);
    expect(result).toMatchObject({
      outcome: "failed",
      problem: { code: "unsupported_parameter", context: { parameter: param } },
    });
    expect(JSON.stringify(result)).not.toContain(data);
    expect(singlePost(f).input).toContainEqual({
      type: "message",
      role: "user",
      content: [{ type: "input_audio", audio_url: `data:audio/wav;base64,${data}` }],
    });
  });

  it("sends audio in a tool output and keeps a refusal that names it", async () => {
    const data = wav(96_000, { rate: 48_000 }).toString("base64");
    const param = "input[3].output[1].audio_url";
    const f = setup(() =>
      Response.json(
        { error: { code: "unsupported_parameter", param, message: data } },
        { status: 400 },
      ),
    );
    f.request.messages.push(
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_clip", type: "function", function: { name: "probe", arguments: "{}" } },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_clip",
        content: [
          { type: "text", text: "recorded" },
          { type: "input_audio", input_audio: { format: "wav", data } },
        ],
      },
    );
    const result = await f.adapter.invoke(f.request, f.context);
    expect(result).toMatchObject({
      outcome: "failed",
      problem: { code: "unsupported_parameter", context: { parameter: param } },
    });
    expect(JSON.stringify(result)).not.toContain(data);
    expect(singlePost(f).input).toContainEqual({
      type: "function_call_output",
      call_id: "call_clip",
      output: [
        { type: "input_text", text: "recorded" },
        { type: "input_audio", audio_url: `data:audio/wav;base64,${data}` },
      ],
    });
  });

  it("refuses a recording over 20 minutes before dispatch and names its duration", async () => {
    const f = setup();
    const data = wav(1200 * 100 + 1, { rate: 100 }).toString("base64");
    f.request.messages.push({
      role: "user",
      content: [{ type: "input_audio", input_audio: { format: "wav", data } }],
    });
    const result = await f.adapter.invoke(f.request, f.context);
    expect(result).toMatchObject({
      outcome: "failed",
      problem: {
        code: "unsupported_input",
        message:
          "Audio at messages[2].content[0] lasts 1200.01 seconds; Codex accepts at most 1200 seconds (20 minutes) per recording. Nothing was sent.",
        context: { reason: "audio_too_long", modelInput: "limit_exceeded" },
      },
    });
    expect(f.onDispatch).not.toHaveBeenCalled();
  });

  it("names Responses' audio refusal for the request without blaming the account", async () => {
    const data = wav(96_000, { rate: 48_000 }).toString("base64");
    const f = setup(() =>
      Response.json(
        { error: { code: "audio_too_large", message: "The combined audio input is too large." } },
        { status: 400 },
      ),
    );
    f.request.messages.push({
      role: "user",
      content: [{ type: "input_audio", input_audio: { format: "wav", data } }],
    });
    const result = await f.adapter.invoke(f.request, f.context);
    expect(result).toMatchObject({
      outcome: "failed",
      problem: {
        code: "invalid_request",
        context: {
          httpStatus: 400,
          vendorCode: "audio_too_large",
          failure: { cause: "bad_request", scope: "request" },
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain(data);
    expect(singlePost(f).input).toContainEqual({
      type: "message",
      role: "user",
      content: [{ type: "input_audio", audio_url: `data:audio/wav;base64,${data}` }],
    });
  });
});

describe("processing on the physical Codex model request", () => {
  it.each([
    ["economy", "flex", 429, "resource_unavailable", "capacity", "parameter"],
    ["economy", "flex", 429, "resource_unavailable", "capacity", "reset"],
    ["economy", "flex", 400, "unsupported_parameter", "unsupported", "parameter"],
    ["fast", "priority", 400, "unsupported_parameter", "unsupported", "parameter"],
    ["ultrafast", "ultrafast", 400, "unsupported_parameter", "unsupported", "no headers"],
  ] as const)(
    "reports %s submitted as %s on HTTP %i with %s (%s, %s)",
    async (preference, native, status, vendorCode, refusal, variant) => {
      const requestId = "req_00000000000000000000000000000003";
      const error =
        variant === "reset"
          ? { code: vendorCode, resets_at: 1900000000 }
          : { code: vendorCode, param: "service_tier" };
      const headers =
        variant === "parameter" ? { "x-request-id": requestId, "retry-after": "2" } : undefined;
      const fixture = setup(() => Response.json({ error }, { status, headers }));
      fixture.fetcher.mockResolvedValueOnce(
        preference === "ultrafast" ? tiered("ultrafast", "priority") : tiered("flex", "priority"),
      );
      fixture.request.options.processingPreference = preference;
      const result = await fixture.adapter.invoke(fixture.request, fixture.context);
      expect(result).toMatchObject({
        outcome: "failed",
        message: null,
        problem: {
          code: "processing_unavailable",
          context: {
            httpStatus: status,
            vendorCode,
            ...(variant === "parameter"
              ? { parameter: "service_tier", requestId, retryAfterMs: 2000 }
              : {}),
            generationStarted: false,
            processingFallback: "standard",
            processingRefusal: refusal,
          },
        },
        processing: {
          requested: preference,
          submitted: preference,
          submittedNative: native,
          observed: "unknown",
        },
        cost: { knowledge: "unknown", cashUsd: null },
      });
      expect(singlePost(fixture).service_tier).toBe(native);
      if (variant === "reset") expect(result.problem?.context).not.toHaveProperty("resetsAt");
      expect(ModelCallResult.safeParse(result).success).toBe(true);
    },
  );

  it.each([
    [429, "rate_limit_exceeded", "service_tier", "economy", "flex", "rate_limited"],
    [429, "insufficient_quota", "service_tier", "economy", "flex", "subscription_window_exhausted"],
    [429, "resource_unavailable", "service_tier", "fast", "priority", "rate_limited"],
    [429, "resource_unavailable", "service_tier", "ultrafast", "ultrafast", "rate_limited"],
    [500, "resource_unavailable", "service_tier", "economy", "flex", "provider_failed"],
    [403, "resource_unavailable", "service_tier", "economy", "flex", "provider_refused"],
    [400, "unsupported_parameter", "temperature", "economy", "flex", "unsupported_parameter"],
    [400, "invalid_value", "service_tier", "economy", "flex", "invalid_request"],
    [400, "unsupported_parameter", "serviceTier", "economy", "flex", "unsupported_parameter"],
    [400, "unsupported_parameter", "service_tier", "standard", "default", "unsupported_parameter"],
    [429, "opaque_backend_code", undefined, "economy", "flex", "rate_limited"],
  ] as const)(
    "keeps HTTP %i with %s (param=%s, preference=%s) without a processing fallback",
    async (status, code, param, preference, native, expected) => {
      const error = param === undefined ? { code, type: "resource_unavailable" } : { code, param };
      const fixture = setup(() => Response.json({ error }, { status }));
      fixture.fetcher.mockResolvedValueOnce(
        preference === "ultrafast" ? tiered("ultrafast", "priority") : tiered("flex", "priority"),
      );
      fixture.request.options.processingPreference = preference;
      const result = await fixture.adapter.invoke(fixture.request, fixture.context);
      expect(singlePost(fixture).service_tier).toBe(native);
      expect(result).toMatchObject({
        outcome: "failed",
        problem: { code: expected, context: { httpStatus: status } },
      });
      const detail = result.problem?.context;
      if (param === undefined) {
        expect(detail?.diagnosticVendorType).toBe("resource_unavailable");
        expect(detail).not.toHaveProperty("vendorCode");
      } else expect(detail?.vendorCode).toBe(code);
      expect(detail).not.toHaveProperty("generationStarted");
      expect(detail).not.toHaveProperty("processingFallback");
    },
  );

  it.each([undefined, "economy"] as const)(
    "keeps an exact native override authoritative with advisory opt-in %s",
    async (preference) => {
      const fixture = setup(() =>
        Response.json({ error: { code: "resource_unavailable" } }, { status: 429 }),
      );
      fixture.request.options.serviceTier = "flex";
      fixture.request.options.processingPreference = preference;
      const result = await fixture.adapter.invoke(fixture.request, fixture.context);
      expect(result.problem).toMatchObject({
        code: "rate_limited",
        context: { vendorCode: "resource_unavailable" },
      });
      expect(result.problem?.context).not.toHaveProperty("generationStarted");
      if (preference === undefined) {
        expect(result).not.toHaveProperty("processing");
        expect(result.cost).not.toHaveProperty("processing");
      }
      expect(singlePost(fixture).service_tier).toBe("flex");
    },
  );

  it("does not turn a failed response inside a successful stream into an admission refusal", async () => {
    const fixture = setup(
      () =>
        new Response(
          `data: ${JSON.stringify({ type: "response.failed", response: { error: { code: "resource_unavailable" } } })}\n\n`,
        ),
    );
    fixture.fetcher.mockResolvedValueOnce(tiered("flex"));
    fixture.request.options.processingPreference = "economy";
    const result = await fixture.adapter.invoke(fixture.request, fixture.context);
    expect(singlePost(fixture).service_tier).toBe("flex");
    expect(result).toMatchObject({
      outcome: "failed",
      problem: {
        code: "provider_failed",
        context: { vendorCode: "resource_unavailable", terminalStatus: "failed" },
      },
    });
    expect(result.problem?.context).not.toHaveProperty("generationStarted");
  });

  it("does not infer a Flex refusal from advisory intent when the actual request fell back to default", async () => {
    const fixture = setup(() =>
      Response.json({ error: { code: "resource_unavailable" } }, { status: 429 }),
    );
    fixture.request.options.processingPreference = "economy";
    const result = await fixture.adapter.invoke(fixture.request, fixture.context);
    expect(result.processing).toMatchObject({
      requested: "economy",
      submitted: "standard",
      submittedNative: null,
    });
    expect(result.problem?.context).not.toHaveProperty("generationStarted");
    expect(singlePost(fixture)).not.toHaveProperty("service_tier");
    expect(result).toMatchObject({
      outcome: "failed",
      problem: {
        code: "rate_limited",
        context: { httpStatus: 429, vendorCode: "resource_unavailable" },
      },
    });
  });

  it("translates an advertised Fast preference but reports the provider's Standard fallback", async () => {
    const fixture = setup();
    fixture.fetcher.mockResolvedValueOnce(tiered("priority"));
    fixture.request.options.processingPreference = "fast";
    const result = await fixture.adapter.invoke(fixture.request, fixture.context);
    expect(singlePost(fixture).service_tier).toBe("priority");
    expect(result.processing).toMatchObject({
      requested: "fast",
      submitted: "fast",
      observed: "standard",
    });
    expect(result.cost.processing?.kind).toBe("unknown");
  });
  it("retains exact native override over Standard and does not retry unknown transport", async () => {
    const fixture = setup(() => {
      throw new Error("unknown after send");
    });
    fixture.request.options.processingPreference = "standard";
    fixture.request.options.serviceTier = "priority";
    const result = await fixture.adapter.invoke(fixture.request, fixture.context);
    expect(result.processing).toMatchObject({
      requested: "standard",
      submitted: "fast",
      observed: "unknown",
      reason: "native_explicit",
    });
    expect(result.outcome).toBe("unknown");
    expect(singlePost(fixture).service_tier).toBe("priority");
    expect(result.problem?.code).toBe("transport_unknown");
  });
  it.each([
    { tier: "flex", status: 400 },
    { tier: "ultrafast", status: 200 },
  ])(
    "sends an exact $tier the account does not advertise unchanged, once",
    async ({ tier, status }) => {
      // Raw operations are the exact native interface. They have no paid policy,
      // and catalog absence is not authoritative unsupported evidence, so the
      // exact tier is sent unchanged and never substituted. No pre-dispatch
      // known-unsupported refusal exists at this seam; a provider refusal stays
      // the provider's typed problem, with no Claudexor claim about generation
      // and no Standard follow-up.
      const fixture = setup(() => {
        return status === 200
          ? terminal()
          : Response.json(
              { error: { code: "unsupported_parameter", param: "service_tier" } },
              { status },
            );
      });
      fixture.fetcher.mockResolvedValueOnce(tiered("priority"));
      fixture.request.options.serviceTier = tier;
      const result = await fixture.adapter.invoke(fixture.request, fixture.context);
      expect(singlePost(fixture).service_tier).toBe(tier);
      if (status === 200) {
        expect(result.problem).toBeNull();
      } else {
        expect(result).toMatchObject({
          outcome: "failed",
          problem: {
            code: "unsupported_parameter",
            context: { httpStatus: 400, vendorCode: "unsupported_parameter" },
          },
        });
        expect(result.problem?.context).not.toHaveProperty("generationStarted");
        expect(result.problem?.context).not.toHaveProperty("processingFallback");
      }
    },
  );
});

describe("Ultrafast on a live Codex model turn", () => {
  const answered = (tier: string, turnState: string) =>
    withHeader(
      new Response(
        `data: ${JSON.stringify({
          type: "response.completed",
          response: {
            model: "model-one",
            output: [native],
            reasoning: { effort: "medium" },
            service_tier: tier,
            usage: { input_tokens: 10, output_tokens: 4 },
          },
        })}\n\n`,
      ),
      turnState,
    );

  it("a scripted consumer moves one live turn from Fast to Ultrafast without resetting it", async () => {
    const fixture = setup();
    const sends: RequestInit[] = [];
    let reply = () => answered("priority", "turn-one");
    fixture.fetcher.mockImplementation(async (_url, init) => {
      if (init?.method !== "POST") return tiered("ultrafast", "priority");
      sends.push(init);
      return reply();
    });
    const options = { reasoningEffort: "medium", cacheKey: "turn-owner" };
    // The existing value first, as an older caller sends it; Ultrafast is
    // listed first and is still never chosen for ordinary Fast.
    const first = await fixture.adapter.invoke(
      {
        ...fixture.request,
        nativeContinuation: null,
        options: { ...options, processingPreference: "fast" },
      },
      fixture.context,
    );
    expect(first.processing).toMatchObject({
      requested: "fast",
      submitted: "fast",
      submittedNative: "priority",
      observed: "fast",
    });
    const turn = first.nativeContinuation!;
    expect(turn).toMatchObject({ format: "codex.turn.v1", payload: { turnState: "turn-one" } });
    // The next call of the same turn asks for the new value.
    fixture.onDispatch.mockClear();
    reply = () => answered("ultrafast", "turn-two");
    const second = await fixture.adapter.invoke(
      {
        ...fixture.request,
        nativeContinuation: turn,
        messages: [
          ...fixture.request.messages,
          first.message!,
          { role: "tool" as const, tool_call_id: "call_one", content: "tool evidence" },
        ],
        options: { ...options, processingPreference: "ultrafast" },
      },
      fixture.context,
    );
    expect(sends).toHaveLength(2);
    expect(fixture.onDispatch).toHaveBeenCalledTimes(1);
    const [one, two] = sends.map((init) => ({
      body: JSON.parse(String(init.body)),
      headers: new Headers(init.headers),
    }));
    expect(one.body.service_tier).toBe("priority");
    expect(two.body.service_tier).toBe("ultrafast");
    // The opaque turn state and the cache identity ride through unchanged.
    expect(one.headers.has("x-codex-turn-state")).toBe(false);
    expect(two.headers.get("x-codex-turn-state")).toBe("turn-one");
    expect(two.headers.get("session_id")).toBe("turn-owner");
    expect(two.body.prompt_cache_key).toBe("turn-owner");
    expect(String(sends[1].body)).not.toContain("turn-one");
    expect(second.nativeContinuation).toEqual(turn);
    expect(second.processing).toMatchObject({
      requested: "ultrafast",
      submitted: "ultrafast",
      submittedNative: "ultrafast",
      observed: "ultrafast",
      observedNative: ["ultrafast"],
      reason: null,
    });
    // No allowance is claimed for Ultrafast.
    expect(second.cost.processing?.kind).toBe("unknown");
    expect(ModelCallResult.safeParse(second).success).toBe(true);
  });

  it.each([[["priority"]], [[]]])(
    "does not submit unadvertised Ultrafast (tiers %j): selects the next available tier in the same turn",
    async (tiers) => {
      const fixture = setup();
      const sends: RequestInit[] = [];
      let reply = () => answered("default", "first-token");
      fixture.fetcher.mockImplementation(async (_url, init) => {
        if (init?.method !== "POST") return tiered(...tiers);
        sends.push(init);
        return reply();
      });
      const options = { reasoningEffort: "medium", cacheKey: "turn-owner" };
      const first = await fixture.adapter.invoke(
        { ...fixture.request, nativeContinuation: null, options },
        fixture.context,
      );
      const turn = first.nativeContinuation!;
      fixture.onDispatch.mockClear();
      reply = () => answered("default", "later-token");
      const result = await fixture.adapter.invoke(
        {
          ...fixture.request,
          nativeContinuation: turn,
          options: { ...options, processingPreference: "ultrafast" },
        },
        fixture.context,
      );
      const fast = tiers.length > 0;
      // Even if Codex reports Standard after Fast, this turn is sent once.
      expect(result.outcome).toBe("completed");
      expect(fixture.onDispatch).toHaveBeenCalledTimes(1);
      expect(sends).toHaveLength(2);
      const sent = sends[1];
      const payload = JSON.parse(String(sent.body));
      if (fast) expect(payload.service_tier).toBe("priority");
      else expect(payload).not.toHaveProperty("service_tier");
      expect(String(sent.body)).not.toContain("ultrafast");
      // The opaque turn state and the cache identity ride through unchanged.
      const headers = new Headers(sent.headers);
      expect(headers.get("x-codex-turn-state")).toBe("first-token");
      expect(headers.get("session_id")).toBe("turn-owner");
      expect(result.nativeContinuation).toEqual(turn);
      // The consumer reads the reason through the result schema the daemon applies.
      expect(ModelCallResult.parse(result).processing).toEqual({
        requested: "ultrafast",
        submitted: fast ? "fast" : "standard",
        submittedNative: fast ? "priority" : null,
        observed: "standard",
        observedNative: ["default"],
        reason: fast
          ? "ultrafast_unavailable; fast_selected"
          : "requested_mode_not_advertised; ordinary_service_requested",
        source: "codex.service_tier",
      });
    },
  );

  it("falls back for an unlisted model too, while an exact native tier is sent unchanged", async () => {
    const fixture = setup();
    const sends: RequestInit[] = [];
    let reply = () => answered("default", "token");
    fixture.fetcher.mockImplementation(async (_url, init) => {
      if (init?.method !== "POST") return tiered("priority");
      sends.push(init);
      return reply();
    });
    const unlisted = await fixture.adapter.invoke(
      {
        ...fixture.request,
        model: "unlisted-model",
        options: { processingPreference: "ultrafast" },
      },
      fixture.context,
    );
    expect(JSON.parse(String(sends[0].body))).not.toHaveProperty("service_tier");
    expect(unlisted.processing).toMatchObject({
      requested: "ultrafast",
      submittedNative: null,
      reason: "requested_mode_not_advertised; ordinary_service_requested",
    });
    // The existing exact native override is the caller's own choice.
    fixture.onDispatch.mockClear();
    reply = () => answered("ultrafast", "token");
    const exact = await fixture.adapter.invoke(
      {
        ...fixture.request,
        options: { processingPreference: "ultrafast", serviceTier: "ultrafast" },
      },
      fixture.context,
    );
    expect(JSON.parse(String(sends[1].body)).service_tier).toBe("ultrafast");
    expect(exact.processing).toMatchObject({
      submittedNative: "ultrafast",
      observed: "ultrafast",
      reason: "native_explicit",
    });
  });
});

describe("exact-profile Codex model catalog", () => {
  it("does not borrow CLI compaction, effective percentages, aliases, or hardcoded defaults", async () => {
    const fixture = setup();
    const result = await fixture.adapter.catalog(fixture.context);
    expect(result).toMatchObject({
      source: "codex",
      credentialProfileId: "work",
      models: [
        {
          id: "model-one",
          isDefault: true,
          contextWindow: 272000,
          maxContextWindow: 872000,
          maxOutputTokens: null,
          reasoningEfforts: ["medium"],
          reasoningEffortPreferenceOrder: ["medium", "ultra"],
          defaultReasoningEffort: "medium",
          inputModalities: ["text", "image"],
        },
      ],
    });
    expect(result.provenance).toBe("provider_http");
    // The declared client version is the transport's own level, never the
    // installer pin: the two constants must be able to differ (issue #339).
    expect(fixture.fetcher.mock.calls[0]?.[0]).toContain(
      `/models?client_version=${CODEX_HTTP_CLIENT_VERSION}`,
    );
    expect(result.clientVersion).toBe(CODEX_HTTP_CLIENT_VERSION);
    expect(result.clientVersionSource).toBe("verified_transport");
    expect(result.accountFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(result)).not.toContain(fixture.token);
    expect(fixture.onDispatch).not.toHaveBeenCalled();
  });
  it("timestamps completed upstream bodies and performs a new GET for each catalog read", async () => {
    let now = 1900000000000;
    const fixture = setup(undefined, () => now);
    const response = Response.json(catalog);
    vi.spyOn(response, "text").mockImplementation(async () => {
      now += 1000;
      return JSON.stringify(catalog);
    });
    fixture.fetcher.mockResolvedValueOnce(response);
    const first = await fixture.adapter.catalog(fixture.context);
    expect(first).toMatchObject({
      provenance: "provider_http",
      observedAt: new Date(now).toISOString(),
    });
    expect(now).toBe(1900000001000);
    now += 1000;
    const second = await fixture.adapter.catalog(fixture.context);
    expect(second.provenance).toBe("provider_http");
    expect(Date.parse(second.observedAt)).toBeGreaterThan(Date.parse(first.observedAt));
    expect(fixture.fetcher.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual([
      "GET",
      "GET",
    ]);
    expect(fixture.onDispatch).not.toHaveBeenCalled();
  });
  it("derives the default from vendor priority and picker visibility, not the first row", () => {
    const result = parseCodexModelCatalog({
      models: [
        { slug: "late", priority: 2, visibility: "list" },
        { slug: "hidden", priority: 0, visibility: "hide" },
        { slug: "recommended", priority: 1, visibility: "list" },
      ],
    });
    expect(result.map((entry) => [entry.id, entry.isDefault])).toEqual([
      ["hidden", false],
      ["recommended", true],
      ["late", false],
    ]);
    expect(
      parseCodexModelCatalog({ models: [{ slug: "unknown", context_window: null }] })[0],
    ).toMatchObject({ isDefault: false, contextWindow: null, maxContextWindow: null });
  });
  it("uses the vendor fallback when all entries are hidden, but not if metadata is incomplete", () => {
    expect(
      parseCodexModelCatalog({
        models: [
          { slug: "two", priority: 2, visibility: "hide" },
          { slug: "one", priority: 1, visibility: "none" },
        ],
      })
        .filter((entry) => entry.isDefault)
        .map((entry) => entry.id),
    ).toEqual(["one"]);
    expect(
      parseCodexModelCatalog({
        models: [{ slug: "one", priority: 1, visibility: "list" }, { slug: "unknown" }],
      }).some((entry) => entry.isDefault),
    ).toBe(false);
  });
  it.each(["network", "http", "json", "catalog"])(
    "does not reuse earlier HTTP proof after a %s failure",
    async (failure) => {
      const fixture = setup();
      expect((await fixture.adapter.catalog(fixture.context)).provenance).toBe("provider_http");
      if (failure === "network") fixture.fetcher.mockRejectedValueOnce(new Error("offline"));
      else
        fixture.fetcher.mockResolvedValueOnce(
          failure === "http"
            ? new Response("broken", { status: 502 })
            : failure === "json"
              ? new Response("unreadable catalog")
              : Response.json({ models: [{ missingSlug: true }] }),
        );
      await expect(fixture.adapter.catalog(fixture.context)).rejects.toMatchObject({
        problem: { code: "catalog_unavailable" },
      });
      expect(fixture.fetcher).toHaveBeenCalledTimes(2);
      expect(fixture.onDispatch).not.toHaveBeenCalled();
    },
  );
  it("applies the same freshness rule to catalog 401 as to inference 401", async () => {
    const fixture = setup();
    fixture.readAuthFile.mockResolvedValue(
      JSON.stringify({ tokens: { access_token: "opaque-token", account_id: "account-one" } }),
    );
    fixture.fetcher.mockResolvedValue(Response.json({}, { status: 401 }));
    await expect(fixture.adapter.catalog(fixture.context)).rejects.toMatchObject({
      problem: { code: "auth_refresh_failed" },
    });
    expect(fixture.onDispatch).not.toHaveBeenCalled();
  });
});

describe("single-generation Codex adapter", () => {
  it.each([false, true])(
    "replays a refusal in the caller's turn (native=%s)",
    async (useNative) => {
      const f = setup();
      const catalog = await f.adapter.catalog(f.context);
      const route = {
        source: catalog.source,
        accountFingerprint: catalog.accountFingerprint,
        credentialProfileId: catalog.credentialProfileId,
        model: f.request.model,
      };
      const refusal = { type: "refusal", refusal: "No picnic today." };
      const output = [{ type: "output_text", text: "Menu. " }, refusal];
      const native = { type: "message", id: "previous", role: "assistant", content: output };
      const result = await f.adapter.invoke(
        {
          ...f.request,
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Menu. " }, structuredClone(refusal)],
              ...(useNative && {
                nativeContinuation: {
                  route,
                  format: "codex.responses.v1",
                  payload: [structuredClone(native)],
                },
              }),
            },
          ],
          nativeContinuation: { route, format: "codex.turn.v1", payload: { turnState: "picnic" } },
        },
        { ...f.context, catalog, typedRefusals: true },
      );
      expect(result.outcome).toBe("completed");
      const sends = f.fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
      expect(sends).toHaveLength(1);
      const sent = sends[0]![1]!;
      expect(new Headers(sent.headers).get("x-codex-turn-state")).toBe("picnic");
      expect(JSON.parse(String(sent.body)).input).toEqual([
        useNative ? native : { type: "message", role: "assistant", content: output },
      ]);
    },
  );
  it("omits transport state for legacy clients even when the server reports it", async () => {
    const fixture = setup(() => withHeader(terminal(), "first-token"));
    const result = await fixture.adapter.invoke(fixture.request, fixture.context);
    expect(result).not.toHaveProperty("nativeContinuation");
    expect(result.message?.nativeContinuation?.format).toBe("codex.responses.v1");
    expect(ModelCallResult.parse(result)).not.toHaveProperty("nativeContinuation");
  });
  it("keeps a live turn across a body that names no model, instead of re-rolling the conversation", async () => {
    const fixture = setup(() => withHeader(terminal(), "first-token"));
    const first = await fixture.adapter.invoke(
      { ...fixture.request, nativeContinuation: null },
      fixture.context,
    );
    expect(first.nativeContinuation?.route.model).toBe("model-one");
    // A refused or torn body says nothing about whose turn this is; rebinding
    // it to an unknown model would start a fresh vendor conversation on every
    // mid-turn 429, and a fresh conversation is where substitution is decided.
    fixture.fetcher.mockImplementation(async (_url, init) =>
      init?.method === "POST"
        ? new Response("{}", { status: 429, headers: { "content-type": "application/json" } })
        : Response.json(catalog),
    );
    const previous = structuredClone(first.nativeContinuation);
    const refused = await fixture.adapter.invoke(
      { ...fixture.request, nativeContinuation: first.nativeContinuation },
      fixture.context,
    );
    const sends = fixture.fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(sends).toHaveLength(2);
    expect(new Headers(sends[1]![1]?.headers).get("x-codex-turn-state")).toBe("first-token");
    expect(refused).toMatchObject({
      outcome: "failed",
      problem: { code: "rate_limited", context: { httpStatus: 429 } },
    });
    expect(refused.route.model).toBeNull();
    expect(refused.nativeContinuation).toEqual(previous);
  });

  it.each([false, true])(
    "restarts on the requested model after substitution (carry history %s)",
    async (history) => {
      const substituted = () =>
        history
          ? stream(
              frame({
                type: "response.completed",
                response: { model: "model-two", output: nativeItems },
              }),
            )
          : new Response(
              `data: ${JSON.stringify({
                type: "response.completed",
                response: {
                  model: "model-two",
                  output: [native],
                  reasoning: { effort: "medium" },
                  service_tier: "standard",
                  usage: { input_tokens: 10, output_tokens: 4 },
                },
              })}\n\n`,
            );
      const fixture = setup(() => withHeader(substituted(), "substituted-token"));
      const first = await fixture.adapter.invoke(
        { ...fixture.request, nativeContinuation: null },
        fixture.context,
      );
      expect(first.route.model).toBe("model-two");
      // The header was captured before the body named the model; the continuation
      // still names what answered, so asking for model-one again starts fresh.
      expect(first.nativeContinuation).toEqual({
        route: { ...first.route, model: "model-two" },
        format: "codex.turn.v1",
        payload: { turnState: "substituted-token" },
      });
      fixture.fetcher.mockImplementation(async (_url, init) =>
        init?.method === "POST" ? withHeader(terminal(), "fresh-token") : Response.json(catalog),
      );
      expect(first.message?.nativeContinuation?.route).toEqual({
        ...first.route,
        model: "model-two",
      });
      const second = await fixture.adapter.invoke(
        {
          ...fixture.request,
          nativeContinuation: first.nativeContinuation,
          ...(history
            ? {
                messages: [
                  { role: "user" as const, content: "user" },
                  first.message!,
                  { role: "tool" as const, tool_call_id: "call_original", content: "result" },
                ],
                tools: [],
                toolChoice: "auto" as const,
                options: {},
              }
            : {}),
        },
        fixture.context,
      );
      const sends = fixture.fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
      expect(sends).toHaveLength(2);
      const sent = sends[1]![1]!;
      expect(new Headers(sent.headers).get("x-codex-turn-state")).toBeNull();
      expect(second.nativeContinuation?.payload).toEqual({ turnState: "fresh-token" });
      const body = JSON.parse(String(sent.body));
      expect(body.model).toBe("model-one");
      if (history)
        expect(body.input).toEqual([
          { type: "message", role: "user", content: [{ type: "input_text", text: "user" }] },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "готово 🐍" }],
          },
          {
            type: "function_call",
            call_id: "call_original",
            name: "inspect",
            arguments: '{ "path": "a" }',
          },
          { type: "function_call_output", call_id: "call_original", output: "result" },
        ]);
    },
  );
  it("captures the first header, replays it across explicit tool/steering calls, and resets on a new caller turn", async () => {
    const fixture = setup(() => withHeader(terminal(), "first-token"));
    const request = {
      ...fixture.request,
      nativeContinuation: null,
      options: { cacheKey: "one-owner" },
    };
    const first = await fixture.adapter.invoke(request, fixture.context);
    expect(first.nativeContinuation).toEqual({
      route: first.route,
      format: "codex.turn.v1",
      payload: { turnState: "first-token" },
    });
    const next = {
      ...request,
      nativeContinuation: first.nativeContinuation,
      messages: [
        ...request.messages,
        first.message!,
        {
          role: "tool" as const,
          tool_call_id: "call_one",
          content: [
            { type: "text", text: "tool evidence" },
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,aGVsbG8=", detail: "original" },
            },
          ],
        },
        { role: "user" as const, content: "steering inside this turn" },
      ],
    };
    const before = structuredClone(next);
    fixture.onDispatch.mockClear();
    fixture.fetcher.mockImplementation(async (_url, init) =>
      init?.method === "POST" ? withHeader(terminal(), "later-token") : Response.json(catalog),
    );
    const second = await fixture.adapter.invoke(next, fixture.context);
    expect(second.nativeContinuation).toEqual(first.nativeContinuation);
    expect(next).toEqual(before);
    const sends = fixture.fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
    const sent = sends[1][1]!;
    expect(new Headers(sent.headers).get("x-codex-turn-state")).toBe("first-token");
    expect(new Headers(sent.headers).get("session_id")).toBe("one-owner");
    expect(JSON.parse(sent.body as string)).toMatchObject({
      prompt_cache_key: "one-owner",
      input: expect.arrayContaining([
        native,
        {
          type: "function_call_output",
          call_id: "call_one",
          output: [
            { type: "input_text", text: "tool evidence" },
            {
              type: "input_image",
              image_url: "data:image/png;base64,aGVsbG8=",
              detail: "original",
            },
          ],
        },
      ]),
    });
    expect(sent.body).not.toContain("first-token");
    fixture.onDispatch.mockClear();
    const fresh = await fixture.adapter.invoke(
      { ...next, nativeContinuation: null },
      fixture.context,
    );
    expect(fresh.nativeContinuation?.payload).toEqual({ turnState: "later-token" });
    const last = fixture.fetcher.mock.calls
      .filter(([, init]) => init?.method === "POST")
      .at(-1)![1]!;
    expect(new Headers(last.headers).has("x-codex-turn-state")).toBe(false);
  });
  it.each(["source", "credentialProfileId", "accountFingerprint", "model"] as const)(
    "starts empty when the supplied transport route changes %s without refusing generation",
    async (field) => {
      const fixture = setup(() => withHeader(terminal(), "new-token"));
      const first = await fixture.adapter.invoke(
        { ...fixture.request, nativeContinuation: null },
        fixture.context,
      );
      fixture.onDispatch.mockClear();
      const old = first.nativeContinuation!;
      const result = await fixture.adapter.invoke(
        {
          ...fixture.request,
          nativeContinuation: { ...old, route: { ...old.route, [field]: "other" } },
        },
        fixture.context,
      );
      expect(result.outcome).toBe("completed");
      const last = fixture.fetcher.mock.calls.at(-1)![1]!;
      expect(new Headers(last.headers).has("x-codex-turn-state")).toBe(false);
      expect(result.nativeContinuation?.route).toEqual(result.route);
    },
  );
  it("cannot replay uncertain account identity", async () => {
    const fixture = setup(() => withHeader(terminal(), "token"));
    fixture.readAuthFile.mockResolvedValue(
      JSON.stringify({ tokens: { access_token: "opaque", account_id: "account-one" } }),
    );
    const first = await fixture.adapter.invoke(
      { ...fixture.request, nativeContinuation: null },
      fixture.context,
    );
    expect(first.nativeContinuation?.route.accountFingerprint).toBeNull();
    fixture.onDispatch.mockClear();
    const second = await fixture.adapter.invoke(
      { ...fixture.request, nativeContinuation: first.nativeContinuation },
      fixture.context,
    );
    expect(second.outcome).toBe("completed");
    expect(
      new Headers(fixture.fetcher.mock.calls.at(-1)![1]!.headers).has("x-codex-turn-state"),
    ).toBe(false);
  });
  it.each(["\nforeign", "\rforeign", "ключ", " token ", ""])(
    "refuses invalid explicit turn state before dispatch: %j",
    async (turnState) => {
      const fixture = setup();
      const discovered = await fixture.adapter.catalog(fixture.context);
      const result = await fixture.adapter.invoke(
        {
          ...fixture.request,
          nativeContinuation: {
            route: { ...discovered, model: "model-one" },
            format: "codex.turn.v1",
            payload: { turnState },
          },
        },
        fixture.context,
      );
      expect(result.problem?.code).toBe("invalid_continuation");
      expect(fixture.onDispatch).not.toHaveBeenCalled();
      expect(fixture.fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    },
  );
  it.each([{}, { turnState: 2 }, ["token"]])(
    "refuses malformed turn payload %j",
    async (payload) => {
      const fixture = setup();
      const result = await fixture.adapter.invoke(
        {
          ...fixture.request,
          nativeContinuation: {
            route: {
              source: "codex",
              credentialProfileId: "work",
              accountFingerprint: null,
              model: "model-one",
            },
            format: "codex.turn.v1",
            payload,
          },
        },
        fixture.context,
      );
      expect(result.problem?.code).toBe("invalid_continuation");
      expect(fixture.onDispatch).not.toHaveBeenCalled();
    },
  );
  it.each([new Response("data: {broken}\n\n"), new Response(null)])(
    "preserves a successful header through an unknown body without a second generation",
    async (response) => {
      const fixture = setup(() => withHeader(response, "captured-before-body"));
      const result = await fixture.adapter.invoke(
        { ...fixture.request, nativeContinuation: null },
        fixture.context,
      );
      expect(result.outcome).toBe("unknown");
      expect(result.nativeContinuation?.payload).toEqual({ turnState: "captured-before-body" });
      expect(fixture.fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(
        1,
      );
      expect(ModelCallResult.safeParse(result).success).toBe(true);
    },
  );
  it("leaves an opted-in turn empty when the provider sends no header", async () => {
    const fixture = setup();
    const result = await fixture.adapter.invoke(
      { ...fixture.request, nativeContinuation: null },
      fixture.context,
    );
    expect(result.outcome).toBe("completed");
    expect(singlePost(fixture).model).toBe("model-one");
    expect(result.nativeContinuation).toBeNull();
  });
  it("reuses this operation's exact catalog after a fresh auth read, without another GET", async () => {
    let now = 1900000000000;
    const fixture = setup(undefined, () => now);
    const catalog = await fixture.adapter.catalog(fixture.context);
    const original = structuredClone(catalog);
    now += 1000;
    const result = await fixture.adapter.invoke(fixture.request, { ...fixture.context, catalog });
    expect(result.outcome).toBe("completed");
    expect(fixture.readAuthFile).toHaveBeenCalledTimes(2);
    expect(fixture.fetcher).toHaveBeenCalledTimes(2);
    expect(fixture.fetcher.mock.calls.filter(([, init]) => init?.method !== "POST")).toHaveLength(
      1,
    );
    expect(catalog).toEqual(original);
    expect(Date.parse(catalog.observedAt)).toBeLessThan(now);
  });
  it.each(["accountFingerprint", "credentialProfileId", "source"] as const)(
    "refuses an operation-local catalog with changed %s before generation",
    async (field) => {
      const fixture = setup();
      const catalog = await fixture.adapter.catalog(fixture.context);
      const result = await fixture.adapter.invoke(fixture.request, {
        ...fixture.context,
        catalog: { ...catalog, [field]: "another" },
      });
      expect(result.problem?.code).toBe("auth_changed");
      expect(fixture.onDispatch).not.toHaveBeenCalled();
      expect(fixture.fetcher).toHaveBeenCalledTimes(1);
    },
  );
  it("unknown fingerprints preserve first-call capability without reusing uncertain catalog identity", async () => {
    const fixture = setup();
    fixture.readAuthFile.mockResolvedValue(
      JSON.stringify({
        tokens: {
          access_token: "opaque-token",
          account_id: "account-one",
        },
      }),
    );
    const catalog = await fixture.adapter.catalog(fixture.context);
    expect(catalog.accountFingerprint).toBeNull();
    expect(
      (await fixture.adapter.invoke(fixture.request, { ...fixture.context, catalog })).outcome,
    ).toBe("completed");
    expect(fixture.fetcher).toHaveBeenCalledTimes(3);
  });
  it("dispatches exactly one POST with honest identity and returns native tools", async () => {
    const fixture = setup();
    const originalRequest = structuredClone(fixture.request);
    const result = await fixture.adapter.invoke(fixture.request, fixture.context);
    expect(ModelCallResult.safeParse(result).success).toBe(true);
    expect(fixture.request).toEqual(originalRequest);
    expect(result).toMatchObject({
      outcome: "completed",
      route: { source: "codex", credentialProfileId: "work", model: "model-one" },
      message: {
        tool_calls: [{ id: "call_one", function: { name: "probe", arguments: '{"ok":true}' } }],
      },
      cost: { cashUsd: null, knowledge: "unknown" },
    });
    expect(fixture.fetcher).toHaveBeenCalledTimes(2);
    const [, init] = fixture.fetcher.mock.calls[1];
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
    });
    const sentHeaders = new Headers(init!.headers);
    expect(sentHeaders.get("originator")).toBe("claudexor");
    expect(sentHeaders.get("ChatGPT-Account-ID")).toBe("account-one");
    expect(JSON.parse(init!.body as string)).toMatchObject({
      instructions: "",
      input: expect.arrayContaining([
        {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "Own SYSTEM and BIBLE" }],
        },
      ]),
      model: "model-one",
      tool_choice: "required",
    });
    expect(JSON.stringify(result)).not.toContain(fixture.token);
    expect(JSON.stringify(init!.body)).not.toContain("do-not-export");
  });
  it.each(["thread:one", "café"])(
    "preserves a supported cacheKey %s in header and body",
    async (cacheKey) => {
      const fixture = setup();
      const request = { ...fixture.request, options: { ...fixture.request.options, cacheKey } };
      const result = await fixture.adapter.invoke(request, fixture.context);
      expect(result.outcome).toBe("completed");
      const sends = fixture.fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
      expect(sends).toHaveLength(1);
      expect(new Headers(sends[0][1]!.headers).get("session_id")).toBe(cacheKey);
      expect(JSON.parse(sends[0][1]!.body as string).prompt_cache_key).toBe(cacheKey);
      expect(request.options.cacheKey).toBe(cacheKey);
    },
  );
  it.each(["key\nheader", "key\rheader", "\u043a\u043b\u044e\u0447"])(
    "refuses an unrepresentable cacheKey before dispatch: %j",
    async (cacheKey) => {
      const fixture = setup();
      const request = ModelCallRequest.parse({ ...fixture.request, options: { cacheKey } });
      const result = await fixture.adapter.invoke(request, fixture.context);
      expect(result.outcome).toBe("failed");
      expect(result.problem).toMatchObject({
        code: "unsupported_parameter",
        context: { parameter: "cacheKey" },
      });
      expect(fixture.onDispatch).not.toHaveBeenCalled();
      expect(fixture.fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toEqual([]);
      expect(JSON.stringify(result)).not.toContain(JSON.stringify(cacheKey).slice(1, -1));
      expect(request.options.cacheKey).toBe(cacheKey);
    },
  );
  it("continues with exact native items and tool result in a second explicit operation", async () => {
    const fixture = setup();
    const first = await fixture.adapter.invoke(fixture.request, fixture.context);
    fixture.onDispatch.mockClear();
    const next = {
      ...fixture.request,
      messages: [
        ...fixture.request.messages,
        first.message!,
        { role: "tool" as const, content: "proof", tool_call_id: "call_one" },
      ],
      toolChoice: "none" as const,
    };
    const second = await fixture.adapter.invoke(next, fixture.context);
    expect(second.outcome).toBe("completed");
    const input = JSON.parse(fixture.fetcher.mock.calls[3][1]!.body as string).input;
    expect(input).toContainEqual(native);
    expect(input).toContainEqual({
      type: "function_call_output",
      call_id: "call_one",
      output: "proof",
    });
    expect(input.filter((item: { type: string }) => item.type === "function_call")).toHaveLength(1);
  });
  it.each([
    { maxOutputTokens: 1 },
    { maxOutputTokens: 32 },
    { temperature: 0 },
    { cachePrefixMessages: 1 },
    { cacheSystemMessages: 1 },
    { promptCacheTtl: "1h" as const },
  ])("refuses explicit unsupported %j before all I/O", async (options) => {
    const fixture = setup();
    const result = await fixture.adapter.invoke({ ...fixture.request, options }, fixture.context);
    expect(result.problem?.code).toBe("unsupported_parameter");
    expect(result.problem?.message).toContain("does not support");
    expect(result.outcome).toBe("failed");
    expect(fixture.onDispatch).not.toHaveBeenCalled();
    expect(fixture.fetcher).not.toHaveBeenCalled();
    expect(fixture.readAuthFile).not.toHaveBeenCalled();
  });
  it.each(["not-in-this-account", " model-one "])(
    "forwards the exact unlisted model %s after valid discovery",
    async (model) => {
      const fixture = setup();
      const result = await fixture.adapter.invoke({ ...fixture.request, model }, fixture.context);
      expect(result.problem).toBeNull();
      expect(fixture.onDispatch).toHaveBeenCalledTimes(1);
      expect(fixture.fetcher).toHaveBeenCalledTimes(2);
      const sent = JSON.parse(String(fixture.fetcher.mock.calls[1]![1]!.body));
      expect(sent.model).toBe(model);
      expect(sent.reasoning.effort).toBe("medium");
      expect(result.effortResolution).toMatchObject({
        source: "adapter",
        resolution: "exact",
        submitted: "medium",
      });
    },
  );
  it("declares raw advisory membership independently from the native inventory", () => {
    expect(CODEX_MODEL_INVENTORY.model_inventory_absence).toBe("advisory");
    expect(setup().adapter.inventoryAbsence).toBe("advisory");
  });
  it("preserves an actual provider model-not-found refusal after sending an unlisted id", async () => {
    const fixture = setup(() =>
      Response.json({ error: { code: "model_not_found" } }, { status: 404 }),
    );
    const result = await fixture.adapter.invoke(
      { ...fixture.request, model: "unlisted" },
      fixture.context,
    );
    expect(result.outcome).toBe("failed");
    expect(result.problem).toMatchObject({
      code: "model_capability_refused",
      context: { vendorCode: "model_not_found", httpStatus: 404 },
    });
    expect(fixture.onDispatch).toHaveBeenCalledTimes(1);
    expect(fixture.fetcher).toHaveBeenCalledTimes(2);
  });
  it.each(["network", "malformed"])(
    "does not turn %s catalog acquisition into empty success",
    async (failure) => {
      const fixture = setup();
      fixture.fetcher.mockImplementation(async () => {
        if (failure === "network") throw new Error("offline");
        return Response.json({ notModels: [] });
      });
      const result = await fixture.adapter.invoke(
        { ...fixture.request, model: "unlisted" },
        fixture.context,
      );
      expect(result.problem?.code).toBe("catalog_unavailable");
      expect(fixture.onDispatch).not.toHaveBeenCalled();
      expect(fixture.fetcher).toHaveBeenCalledTimes(1);
    },
  );
  it("declares a NEWER installed CLI's version on the wire and in the catalog, never the installer pin", async () => {
    const fixture = setup(undefined, undefined, { version: "9.9.9", source: "installed_cli" });
    const result = await fixture.adapter.catalog(fixture.context);
    expect(fixture.fetcher.mock.calls[0]?.[0]).toContain("/models?client_version=9.9.9");
    expect(String(fixture.fetcher.mock.calls[0]?.[0])).not.toContain(CODEX_VENDOR_CLI_VERSION);
    expect(result).toMatchObject({ clientVersion: "9.9.9", clientVersionSource: "installed_cli" });
    const refused = await fixture.adapter.invoke(
      { ...fixture.request, model: "gpt-6-astra" },
      fixture.context,
    );
    expect(refused.problem).toBeNull();
    expect(fixture.onDispatch).toHaveBeenCalledTimes(1);
  });
  it("refuses unadvertised effort and does not clamp or silently retry", async () => {
    const fixture = setup();
    const result = await fixture.adapter.invoke(
      { ...fixture.request, options: { reasoningEffort: "unknown" } },
      fixture.context,
    );
    expect(result.problem?.code).toBe("unsupported_parameter");
    expect(fixture.onDispatch).not.toHaveBeenCalled();
  });
  it.each([401, 403, 429, 500])("never retries a provider HTTP %s", async (status) => {
    const fixture = setup(() =>
      Response.json({ error: { type: "server_error", message: "DO_NOT_EXPOSE_BODY" } }, { status }),
    );
    const result = await fixture.adapter.invoke(fixture.request, fixture.context);
    expect(result.outcome).toBe("failed");
    expect(fixture.onDispatch).toHaveBeenCalledTimes(1);
    expect(fixture.fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(
      1,
    );
    expect(JSON.stringify(result)).not.toContain("DO_NOT_EXPOSE_BODY");
  });
  it.each([
    { channel: "response.failed", status: null, legacy: "provider_failed" },
    { channel: "error", status: null, legacy: "provider_failed" },
    { channel: "HTTP 403", status: 403, legacy: "provider_refused" },
    { channel: "HTTP 503", status: 503, legacy: "provider_failed" },
  ])("keeps a $channel refusal final", async ({ channel, status, legacy }) => {
    const privateMessage = "The picnic fixture declined to choose a napkin colour. 🧺";
    const error = { code: "cyber_policy", message: privateMessage };
    const event =
      channel === "error"
        ? { type: "error", ...error }
        : {
            type: "response.failed",
            response: { error, model: "model-one", usage: { input_tokens: 14, output_tokens: 2 } },
          };
    const raw = status === null ? `data: ${JSON.stringify(event)}\n\n` : JSON.stringify({ error });
    const base64 = Buffer.from(raw).toString("base64");
    for (const typedRefusals of [false, true]) {
      for (const captureFailureEvidence of [false, true]) {
        const f = setup(() => new Response(raw, { status: status ?? 200 }));
        const onContentRefusal = vi.fn();
        const result = await f.adapter.invoke(f.request, {
          ...f.context,
          typedRefusals,
          onContentRefusal,
          captureFailureEvidence,
        });
        expect(result).toMatchObject({
          outcome: "failed",
          message: null,
          problem: {
            code: typedRefusals ? "provider_content_refused" : legacy,
            retryable: false,
            context: { vendorCode: "cyber_policy" },
          },
          usage: {
            input_tokens: channel === "response.failed" ? 14 : null,
            output_tokens: channel === "response.failed" ? 2 : null,
          },
          cost: { knowledge: "unknown", cashUsd: null },
        });
        if (status !== null) expect(result.problem!.context.httpStatus).toBe(status);
        else {
          expect(result.problem!.context).not.toHaveProperty("httpStatus");
          expect(result.problem!.context.terminalStatus).toBe("failed");
        }
        expect(result.problem!.context).not.toHaveProperty("generationStarted");
        expect(result.problem!.context).not.toHaveProperty("vendorMessage");
        const { failureEvidence, ...visible } = result;
        expect(JSON.stringify(visible)).not.toContain(privateMessage);
        expect(JSON.stringify(visible)).not.toContain(base64);
        if (captureFailureEvidence) {
          expect(failureEvidence!.bodyBase64).toBe(base64);
          expect(failureEvidence!.receivedBytes).toBe(Buffer.byteLength(raw));
          expect(failureEvidence!.bodyComplete).toBe(status !== null);
        } else expect(result).not.toHaveProperty("failureEvidence");
        expect(onContentRefusal).toHaveBeenCalledTimes(1);
        const sends = f.fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
        expect(sends).toHaveLength(1);
        expect(String(sends[0]![1]!.body)).not.toMatch(/typedRefusals|captureFailureEvidence/);
      }
    }
  });

  it.each([
    [503, "server_error", "provider_failed", true],
    [401, "invalid_token", "auth_required", false],
    [429, "usage_limit_reached", "subscription_window_exhausted", true],
    [429, "rate_limit_error", "rate_limited", true],
    [400, "cyber_policy_other", "invalid_request", false],
    [403, "provider_policy_refusal", "provider_refused", false],
  ] as const)("keeps HTTP %i / %s distinct", async (status, code, expected, retryable) => {
    const body = { error: { code, message: "Fixture note mentioning cyber_policy." } };
    const f = setup(() => Response.json(body, { status }));
    const onContentRefusal = vi.fn();
    const result = await f.adapter.invoke(f.request, {
      ...f.context,
      typedRefusals: true,
      onContentRefusal,
    });
    expect(result.problem).toMatchObject({
      code: expected,
      retryable,
      context: { httpStatus: status },
    });
    if (code === "cyber_policy_other" || code === "provider_policy_refusal")
      expect(result.problem?.context).not.toHaveProperty("vendorCode");
    else expect(result.problem?.context.vendorCode).toBe(code);
    expect(onContentRefusal).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("Fixture note");
  });
  it("keeps a catalog failure separate from a refusal of the conversation", async () => {
    const f = setup();
    const body = { error: { code: "cyber_policy", message: "Catalog fixture." } };
    f.fetcher.mockImplementation(async () => Response.json(body, { status: 403 }));
    const onContentRefusal = vi.fn();
    const result = await f.adapter.invoke(f.request, {
      ...f.context,
      typedRefusals: true,
      onContentRefusal,
    });
    expect(result.problem).toMatchObject({
      code: "provider_refused",
      context: { vendorCode: "cyber_policy", httpStatus: 403 },
    });
    expect(onContentRefusal).not.toHaveBeenCalled();
    expect(f.onDispatch).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("Catalog fixture.");
  });
  it.each([400, 409, 413])(
    "keeps HTTP %s a provider refusal, never a delivery fact",
    async (status) => {
      const fixture = setup(() => Response.json({ error: { message: "refused" } }, { status }));
      const result = await fixture.adapter.invoke(fixture.request, fixture.context);
      expect(result.outcome).toBe("failed");
      expect(result.problem?.code).not.toBe("transport_not_delivered");
      expect(result.problem?.context.requestDelivery).toBeUndefined();
      expect(result.problem?.context.httpStatus).toBe(status);
    },
  );
  it("asks the dispatcher for its own two bounds on the inference request", async () => {
    const original = getGlobalDispatcher();
    const seen: Array<Record<string, unknown>> = [];
    setGlobalDispatcher(
      new Proxy(original, {
        get(target, key) {
          if (key === "dispatch")
            return (options: Record<string, unknown>) => {
              seen.push(options);
              return true;
            };
          return Reflect.get(target, key, target);
        },
      }),
    );
    try {
      const fixture = setup((init) => {
        // What the adapter's own dispatcher hands on is what the library would get.
        (init!.dispatcher as unknown as Dispatcher).dispatch(
          { origin: "http://localhost", path: "/", method: "POST" },
          {},
        );
        return terminal();
      });
      await fixture.adapter.invoke(fixture.request, fixture.context);
    } finally {
      setGlobalDispatcher(original);
    }
    expect(seen).toEqual([
      expect.objectContaining({ headersTimeout: 300_000, bodyTimeout: 300_000 }),
    ]);
  });
  it("names the library's response-head timeout in words and keeps its code as the fact", async () => {
    const fixture = setup(() => {
      throw Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("library timeout"), { code: "UND_ERR_HEADERS_TIMEOUT" }),
      });
    });
    const result = await fixture.adapter.invoke(fixture.request, fixture.context);
    expect(result.outcome).toBe("unknown");
    expect(result.problem).toMatchObject({
      code: "transport_unknown",
      message:
        "The Codex generation outcome is unknown; it was not retried. The HTTP library reported a response-head timeout; the engine asks for 300 s on this request.",
      context: { errorCode: "UND_ERR_HEADERS_TIMEOUT" },
    });
  });
  it.each([
    [
      "UND_ERR_BODY_TIMEOUT",
      "Codex response stream was interrupted or malformed. The HTTP library reported a response-body timeout; the engine asks for 300 s on this request.",
    ],
    // Any other break of the stream claims no bound.
    ["ECONNRESET", "Codex response stream was interrupted or malformed."],
  ])("a stream broken by %s says so in words and keeps the code", async (code, message) => {
    const fixture = setup(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(
                Object.assign(new TypeError("terminated"), {
                  cause: Object.assign(new Error("library error"), { code }),
                }),
              );
            },
          }),
        ),
    );
    const result = await fixture.adapter.invoke(fixture.request, fixture.context);
    expect(result.outcome).toBe("unknown");
    expect(result.problem).toMatchObject({
      code: "transport_unknown",
      message,
      context: { errorCode: code },
    });
  });
  it("keeps network loss after dispatch unknown and never sends another POST", async () => {
    const order: string[] = [];
    const fixture = setup(() => {
      order.push("POST");
      throw new Error("network loss");
    });
    fixture.onDispatch.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      order.push("dispatched");
    });
    const result = await fixture.adapter.invoke(fixture.request, fixture.context);
    expect(result.outcome).toBe("unknown");
    expect(result.problem?.code).toBe("transport_unknown");
    // No bound was reached, so the message claims none.
    expect(result.problem?.message).toBe(
      "The Codex generation outcome is unknown; it was not retried.",
    );
    expect(fixture.fetcher.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual([
      "GET",
      "POST",
    ]);
    expect(order).toEqual(["dispatched", "POST"]);
    expect(result.cost.cashUsd).toBeNull();
  });
  it("a failed dispatch callback does not send a generation", async () => {
    const fixture = setup();
    fixture.onDispatch.mockRejectedValue(new Error("journal failed"));
    const result = await fixture.adapter.invoke(fixture.request, fixture.context);
    expect(result.outcome).toBe("failed");
    expect(fixture.onDispatch).toHaveBeenCalledOnce();
    expect(fixture.fetcher.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET"]);
  });
  it.each(["medium", "high"] as const)(
    "keeps legacy %s/priority separate from applied options",
    async (reasoningEffort) => {
      const fixture = setup();
      if (reasoningEffort === "high")
        fixture.fetcher.mockResolvedValueOnce(
          Response.json({
            models: [
              {
                ...catalog.models[0],
                supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }],
              },
            ],
          }),
        );
      const result = await fixture.adapter.invoke(
        { ...fixture.request, options: { reasoningEffort, serviceTier: "priority" } },
        fixture.context,
      );
      expect(singlePost(fixture)).toMatchObject({
        reasoning: { effort: reasoningEffort },
        service_tier: "priority",
      });
      expect(result.outcome).toBe("completed");
      expect(result.appliedOptions).toEqual({ reasoningEffort: "medium", serviceTier: "standard" });
      expect(result).not.toHaveProperty("processing");
      expect(result.cost).not.toHaveProperty("processing");
      expect(ModelCallResult.omit({ processing: true }).strict().parse(result)).toEqual(result);
    },
  );
  it("cancellation before preparation makes no network call", async () => {
    const fixture = setup(),
      controller = new AbortController();
    controller.abort();
    const result = await fixture.adapter.invoke(fixture.request, {
      ...fixture.context,
      signal: controller.signal,
    });
    expect(result.problem?.code).toBe("cancelled");
    expect(fixture.onDispatch).not.toHaveBeenCalled();
    expect(fixture.fetcher).not.toHaveBeenCalled();
  });
  it("401 with unknown credential freshness does not demand a new login", async () => {
    const fixture = setup(() => Response.json({}, { status: 401 }));
    fixture.readAuthFile.mockResolvedValue(
      JSON.stringify({ tokens: { access_token: "opaque-token", account_id: "account-one" } }),
    );
    const result = await fixture.adapter.invoke(fixture.request, fixture.context);
    expect(result.problem?.code).toBe("auth_refresh_failed");
    expect(fixture.fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("declared input modalities", () => {
  const png = "data:image/png;base64,aGVsbG8=";
  it.each([
    { name: "image-capable", modalities: ["text", "image"], expected: ["text", "image"] },
    { name: "text-only", modalities: ["text"], expected: ["text"] },
    { name: "padded", modalities: [" image "], expected: [" image "] },
    {
      name: "open vocabulary",
      modalities: ["text", "audio", "Image"],
      expected: ["text", "audio", "Image"],
    },
    { name: "missing", modalities: undefined, expected: [] },
    { name: "null", modalities: null, expected: [] },
    { name: "empty", modalities: [], expected: [] },
    { name: "string", modalities: "image", expected: [] },
    { name: "map", modalities: { text: true }, expected: [] },
    { name: "mixed-invalid", modalities: ["text", { type: "image" }], expected: [] },
    { name: "null entry", modalities: ["image", null], expected: [] },
    { name: "empty entry", modalities: ["text", ""], expected: [] },
    { name: "blank entry", modalities: ["text", " \t"], expected: [] },
    { name: "unlisted-model", modalities: ["text"], expected: ["text"], model: "unlisted" },
  ])(
    "sends user, tool and replayed images unchanged for a $name catalog",
    async ({ modalities, expected, model = "model-one" }) => {
      const fixture = setup();
      fixture.fetcher.mockImplementation(async (_url, init) =>
        init?.method === "POST"
          ? terminal()
          : Response.json({ models: [{ ...catalog.models[0], input_modalities: modalities }] }),
      );
      const discovered = await fixture.adapter.catalog(fixture.context);
      expect(discovered.models.map((entry) => entry.id).includes(model)).toBe(
        model === "model-one",
      );
      expect(ModelCatalogEntry.parse(discovered.models[0]).inputModalities).toEqual(expected);
      const replayed = [
        { type: "reasoning", encrypted_content: "OPAQUE+/==" },
        { type: "message", role: "user", content: [{ type: "input_image", image_url: png }] },
      ];
      const result = await fixture.adapter.invoke(
        ModelCallRequest.parse({
          ...fixture.request,
          model,
          messages: [
            { role: "system", content: "Own SYSTEM and BIBLE" },
            {
              role: "user",
              content: [
                { type: "text", text: "what is in this image?" },
                { type: "image_url", image_url: { url: png, detail: "original" } },
              ],
            },
            {
              role: "assistant",
              content: "prior turn",
              nativeContinuation: {
                format: "codex.responses.v1",
                route: {
                  source: discovered.source,
                  credentialProfileId: discovered.credentialProfileId,
                  accountFingerprint: discovered.accountFingerprint,
                  model,
                },
                payload: structuredClone(replayed),
              },
            },
            {
              role: "tool",
              tool_call_id: "call_one",
              content: [{ type: "image_url", image_url: { url: png, detail: "high" } }],
            },
            { role: "user", content: "next question" },
          ],
        }),
        fixture.context,
      );
      expect(result.outcome).toBe("completed");
      expect(fixture.onDispatch).toHaveBeenCalledTimes(1);
      const sends = fixture.fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
      expect(sends).toHaveLength(1);
      expect(JSON.parse(sends[0][1]!.body as string).input).toEqual([
        {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "Own SYSTEM and BIBLE" }],
        },
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "what is in this image?" },
            { type: "input_image", image_url: png, detail: "original" },
          ],
        },
        ...replayed,
        {
          type: "function_call_output",
          call_id: "call_one",
          output: [{ type: "input_image", image_url: png, detail: "high" }],
        },
        { type: "message", role: "user", content: [{ type: "input_text", text: "next question" }] },
      ]);
    },
  );
});

describe("the inference request body on the wire", () => {
  // The switch in the environment of whoever runs the tests must not decide them.
  beforeEach(() => void vi.stubEnv(CODEX_REQUEST_COMPRESSION_ENV, ""));
  afterEach(() => void vi.unstubAllEnvs());

  /** The POST exactly as the adapter hands it to fetch: headers and raw body bytes. */
  async function wire(requestCompression?: () => boolean, reply?: () => Response) {
    const sent: Array<{ headers: Headers; bytes: Buffer }> = [];
    const fixture = setup(undefined, undefined, undefined, requestCompression);
    const adapter = createCodexModelAdapter({
      fetch: async (_url, init) => {
        if (init?.method !== "POST") return Response.json(catalog);
        sent.push({
          headers: new Headers(init.headers),
          bytes: Buffer.from(await new Response(init.body).arrayBuffer()),
        });
        return reply ? reply() : terminal();
      },
      readAuthFile: fixture.readAuthFile,
      now: () => 1900000000000,
      clientVersion: async () => VERIFIED_CLIENT,
      ...(requestCompression ? { requestCompression } : {}),
    });
    onTestFinished(() => adapter.close?.());
    const result = await adapter.invoke(fixture.request, fixture.context);
    expect(fixture.onDispatch).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(1);
    return { ...sent[0]!, result };
  }

  it.each([undefined, "", "on", "1"])(
    "sends zstd bytes with the encoded length (switch %j)",
    async (value) => {
      vi.stubEnv(CODEX_REQUEST_COMPRESSION_ENV, value);
      const { headers, bytes, result } = await wire();
      expect(result.outcome).toBe("completed");
      expect(headers.get("content-encoding")).toBe("zstd");
      expect(headers.get("content-length")).toBe(String(bytes.length));
      const json = zstdDecompressSync(bytes).toString("utf8");
      expect(JSON.parse(json)).toMatchObject({ model: "model-one", store: false, stream: true });
      // Not the JSON itself under another name.
      expect(bytes.equals(Buffer.from(json, "utf8"))).toBe(false);
    },
  );

  it.each(["off", " OFF ", "0", "false", "No", "injected"])(
    "sends plain JSON without content encoding (switch %j)",
    async (value) => {
      const injected = value === "injected";
      vi.stubEnv(CODEX_REQUEST_COMPRESSION_ENV, injected ? "on" : value);
      const { headers, bytes, result } = await wire(injected ? () => false : undefined);
      expect(result.outcome).toBe("completed");
      expect(headers.has("content-encoding")).toBe(false);
      expect(headers.get("content-length")).toBe(String(bytes.length));
      expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({ model: "model-one" });
    },
  );

  it.each(["with details", "without a code"])(
    "keeps the send size and non-delivery on a single HTTP 408 %s",
    async (kind) => {
      const requestId = "req_00000000000000000000000000000004";
      const { headers, bytes, result } = await wire(undefined, () =>
        kind === "with details"
          ? Response.json(
              { error: { message: "DO_NOT_EXPOSE_BODY", code: "request_timeout" } },
              { status: 408, headers: { "x-request-id": requestId, "retry-after": "2" } },
            )
          : Response.json({ error: { message: "request timeout" } }, { status: 408 }),
      );
      expect(headers.get("content-encoding")).toBe("zstd");
      expect(headers.get("content-length")).toBe(String(bytes.length));
      expect(bytes.length).toBeLessThan(zstdDecompressSync(bytes).length);
      expect(result.outcome).toBe("failed");
      expect(result.problem).toMatchObject({
        code: "transport_not_delivered",
        retryable: true,
        context: {
          httpStatus: 408,
          generationStarted: false,
          ...(kind === "with details"
            ? { requestId, vendorCode: "request_timeout", retryAfterMs: 2000 }
            : {}),
          requestDelivery: { state: "not_delivered", basis: "http_408", bodyBytes: bytes.length },
        },
      });
      expect(JSON.stringify(result)).not.toContain("DO_NOT_EXPOSE_BODY");
    },
  );

  it.each([
    ["just before the body is encoded", false],
    ["while the compressor is running", true],
  ] as const)("sends nothing when the call is cancelled %s", async (_when, inFlight) => {
    const controller = new AbortController();
    const compressor = vi.mocked(zlib.zstdCompress);
    compressor.mockClear();
    if (inFlight) {
      const actual = await vi.importActual<typeof import("node:zlib")>("node:zlib");
      // The work is handed to the compressor first; the cancellation arrives under it.
      compressor.mockImplementationOnce(((...args: Parameters<typeof actual.zstdCompress>) => {
        actual.zstdCompress(...args);
        controller.abort();
      }) as typeof zlib.zstdCompress);
    }
    // The switch is read immediately before encoding.
    const fixture = setup(undefined, undefined, undefined, () => {
      if (!inFlight) controller.abort();
      return true;
    });
    const result = await fixture.adapter.invoke(fixture.request, {
      ...fixture.context,
      signal: controller.signal,
    });
    expect(compressor).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe("failed");
    expect(result.problem?.code).toBe("cancelled");
    expect(fixture.onDispatch).not.toHaveBeenCalled();
    expect(fixture.fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(
      0,
    );
  });
});

describe("raw catalog read ownership", () => {
  const knownClient = (): CodexCatalogClientVersion => ({
    ...VERIFIED_CLIENT,
    program: { path: "/fixture/codex", version: "0.156.1" },
    programKey: "program-1",
  });
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  it("joins identical concurrent reads, detaches one reader, and remembers the completed answer", async () => {
    const f = setup(undefined, undefined, knownClient());
    const body = deferred<Response>();
    f.fetcher.mockImplementationOnce(() => body.promise);
    const first = new AbortController(),
      second = new AbortController();
    const a = f.adapter.catalog({ ...f.context, credentialGeneration: 1, signal: first.signal });
    const settled = a.catch((error: unknown) => error);
    const b = f.adapter.catalog({ ...f.context, credentialGeneration: 1, signal: second.signal });
    await vi.waitFor(() => expect(f.readAuthFile).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(1));
    const physical = f.fetcher.mock.calls[0]![1]!.signal!;
    first.abort();
    expect(await settled).toBe(first.signal.reason);
    expect(physical.aborted).toBe(false);
    body.resolve(Response.json(catalog));
    expect((await b).models[0]!.id).toBe("model-one");
    // INV-135 (owner decision 2026-11-18): the same full key within the doctor
    // TTL answers from the completed read; another key reads again.
    await f.adapter.catalog({ ...f.context, reuseCatalog: true, credentialGeneration: 1 });
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    await f.adapter.catalog({ ...f.context, reuseCatalog: true, credentialGeneration: 2 });
    expect(f.fetcher).toHaveBeenCalledTimes(2);
  });
  it("cancels physical work when every waiter leaves and permits a new read", async () => {
    const f = setup(undefined, undefined, knownClient());
    f.fetcher.mockImplementationOnce(() => new Promise(() => {}));
    const first = new AbortController(),
      second = new AbortController();
    const a = f.adapter
      .catalog({ ...f.context, credentialGeneration: 1, signal: first.signal })
      .catch((e) => e);
    const b = f.adapter
      .catalog({ ...f.context, credentialGeneration: 1, signal: second.signal })
      .catch((e) => e);
    await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(1));
    const physical = f.fetcher.mock.calls[0]![1]!.signal!;
    first.abort();
    await a;
    expect(physical.aborted).toBe(false);
    second.abort();
    await b;
    expect(physical.aborted).toBe(true);
    await expect(
      f.adapter.catalog({ ...f.context, credentialGeneration: 1 }),
    ).resolves.toMatchObject({ models: [{ id: "model-one" }] });
    expect(f.fetcher).toHaveBeenCalledTimes(2);
  });
  it.each([
    "generation",
    "account",
    "capability",
    "credential",
    "program",
    "version",
    "locator",
    "unknown",
  ])("does not join or cancel a read of a different %s identity", async (change) => {
    const client = knownClient();
    const f = setup(undefined, undefined, client);
    const body = deferred<Response>();
    f.fetcher.mockImplementationOnce(() => body.promise);
    const context = { ...f.context, credentialGeneration: 1 };
    const a = f.adapter.catalog(context).catch((e) => e);
    await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(1));
    const next = { ...context };
    if (change === "generation") next.credentialGeneration = 2;
    if (change === "unknown") next.credentialGeneration = Number.NaN;
    if (change === "program") client.programKey = "program-2";
    if (change === "version") client.version = "0.157.0";
    if (change === "locator")
      next.profile = {
        ...next.profile,
        isolation_locator: next.profile.isolation_locator + "-new",
      };
    if (["account", "capability", "credential"].includes(change)) {
      const auth = JSON.parse(await f.readAuthFile());
      if (change === "account") auth.tokens.account_id = "account-two";
      if (change === "credential") auth.tokens.access_token = f.token + "-rotated";
      if (change === "capability")
        auth.tokens.id_token = `fixture.${Buffer.from(JSON.stringify({ sub: "user-one", "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } })).toString("base64url")}.signature`;
      f.readAuthFile.mockResolvedValue(JSON.stringify(auth));
    }
    const b = await f.adapter.catalog(next);
    expect(b.models).toHaveLength(1);
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(f.fetcher.mock.calls[0]![1]!.signal!.aborted).toBe(false);
    body.resolve(Response.json(catalog));
    expect((await a).models[0]!.id).toBe("model-one");
  });
  it.each(["generation", "program", "account", "version"])(
    "unknown %s identities never join even each other",
    async (unknown) => {
      const client = knownClient();
      if (unknown === "program") delete (client as CodexCatalogClientVersion).programKey;
      if (unknown === "version") client.program!.version = null;
      const f = setup(undefined, undefined, client);
      if (unknown === "account") {
        const auth = JSON.parse(await f.readAuthFile());
        delete auth.tokens.id_token;
        f.readAuthFile.mockResolvedValue(JSON.stringify(auth));
      }
      const context = {
        ...f.context,
        credentialGeneration: unknown === "generation" ? Number.NaN : 1,
      };
      const bodies = [deferred<Response>(), deferred<Response>()];
      f.fetcher
        .mockImplementationOnce(() => bodies[0]!.promise)
        .mockImplementationOnce(() => bodies[1]!.promise);
      const a = f.adapter.catalog(context),
        b = f.adapter.catalog(context);
      await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(2));
      for (const body of bodies) body.resolve(Response.json(catalog));
      await Promise.all([a, b]);
    },
  );
  it("does not consume a late body after abandonment, but consumes a live one", async () => {
    const f = setup(undefined, undefined, knownClient());
    const pendingResponse = deferred<Response>();
    const text = vi.fn(async () => JSON.stringify(catalog));
    f.fetcher.mockImplementationOnce(() => pendingResponse.promise);
    const controller = new AbortController();
    const pending = f.adapter
      .catalog({ ...f.context, credentialGeneration: 1, signal: controller.signal })
      .catch((error) => error);
    await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(1));
    controller.abort();
    await pending;
    pendingResponse.resolve({ ok: true, text } as unknown as Response);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(text).not.toHaveBeenCalled();
    f.fetcher.mockResolvedValueOnce({ ok: true, text } as unknown as Response);
    await f.adapter.catalog({ ...f.context, credentialGeneration: 1 });
    expect(text).toHaveBeenCalledTimes(1);
  });
  it("program maintenance cancels a live read and rejects its late answer", async () => {
    const f = setup(undefined, undefined, knownClient());
    const body = deferred<Response>();
    f.fetcher.mockImplementationOnce(() => body.promise);
    const pending = f.adapter.catalog({ ...f.context, credentialGeneration: 1 }).catch((e) => e);
    await vi.waitFor(() => expect(f.fetcher).toHaveBeenCalledTimes(1));
    invalidateProgramObservations("codex");
    expect(await pending).toMatchObject({ problem: { code: "auth_changed" } });
    expect(f.fetcher.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    body.resolve(Response.json({ models: [] }));
    expect(
      (await f.adapter.catalog({ ...f.context, credentialGeneration: 1 })).models,
    ).toHaveLength(1);
  });
  it.each(["request", "body"])(
    "bounds the entire catalog %s, without turning a timeout into an empty catalog",
    async (phase) => {
      vi.useFakeTimers();
      try {
        const f = setup();
        const ready = deferred<void>();
        const body = deferred<Response>();
        const text = deferred<string>();
        const slow = Response.json(catalog);
        const read = vi.spyOn(slow, "text").mockReturnValue(text.promise);
        f.fetcher.mockImplementationOnce(() => {
          ready.resolve();
          return body.promise;
        });
        let settled = false;
        const pending = f.adapter
          .catalog(f.context)
          .catch((error) => error)
          .finally(() => {
            settled = true;
          });
        await ready.promise;
        const signal = f.fetcher.mock.calls[0]![1]!.signal!;
        await vi.advanceTimersByTimeAsync(17000);
        if (phase === "body") {
          body.resolve(slow);
          await vi.advanceTimersByTimeAsync(0);
          expect(read).toHaveBeenCalledOnce();
        }
        // One minute from the request, including time spent waiting for headers.
        await vi.advanceTimersByTimeAsync(59999 - 17000);
        expect(signal.aborted).toBe(false);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(2);
        expect(signal.aborted).toBe(true);
        expect(settled).toBe(true);
        expect(await pending).toMatchObject({
          problem: { code: "catalog_unavailable", retryable: true },
        });
        body.resolve(Response.json(catalog));
        text.resolve(JSON.stringify(catalog));
        await expect(f.adapter.catalog(f.context)).resolves.toMatchObject({
          models: [{ id: "model-one" }],
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("accepts a slow catalog inside the transport bound", async () => {
    vi.useFakeTimers();
    try {
      const f = setup();
      const ready = deferred<void>(),
        body = deferred<Response>();
      f.fetcher.mockImplementationOnce(() => {
        ready.resolve();
        return body.promise;
      });
      const pending = f.adapter.catalog(f.context).catch((error: unknown) => error);
      await ready.promise;
      await vi.advanceTimersByTimeAsync(59999);
      expect(f.fetcher.mock.calls[0]![1]!.signal!.aborted).toBe(false);
      body.resolve(Response.json(catalog));
      await expect(pending).resolves.toMatchObject({ models: [{ id: "model-one" }] });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("remembered catalog (INV-135, owner decision 2026-11-18)", () => {
  const known = (): CodexCatalogClientVersion => ({
    ...VERIFIED_CLIENT,
    program: { path: "/fixture/codex", version: "0.156.1" },
    programKey: "program-1",
  });
  const gets = (f: ReturnType<typeof setup>) =>
    f.fetcher.mock.calls.filter(([, init]) => init?.method !== "POST").length;
  const clock = { now: Date.now() };
  beforeEach(() => {
    clock.now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  });
  afterEach(() => vi.restoreAllMocks());

  it("answers the same full key within the doctor TTL of the read's start; a hit never renews it", async () => {
    const f = setup(undefined, undefined, known());
    const context = { ...f.context, reuseCatalog: true, credentialGeneration: 1 };
    const start = clock.now;
    f.fetcher.mockImplementationOnce(async () => {
      clock.now += Math.floor(DOCTOR_TTL_MS / 2);
      return Response.json(catalog);
    });
    const first = await f.adapter.catalog(context);
    clock.now = start + DOCTOR_TTL_MS - 1;
    expect(await f.adapter.catalog(context)).toEqual(first);
    expect(gets(f)).toBe(1);
    clock.now += 1;
    await f.adapter.catalog(context);
    expect(gets(f)).toBe(2);
  });

  it("diagnostic acquisition observes recovery physically and selection can reuse that observation", async () => {
    const f = setup(undefined, () => clock.now, known());
    const physical = { ...f.context, credentialGeneration: 1 };
    const selection = { ...physical, reuseCatalog: true };
    const old = await f.adapter.catalog(selection);
    clock.now += 4_000;
    const outage = clock.now;
    clock.now += 1_000;
    const recovered = await f.adapter.catalog(physical);
    expect(Date.parse(old.observedAt!)).toBeLessThan(outage);
    expect(Date.parse(recovered.observedAt!)).toBeGreaterThan(outage);
    expect(await f.adapter.catalog(selection)).toEqual(recovered);
    expect(gets(f)).toBe(2);
  });

  it.each(["generation", "files", "version", "program", "account", "profile"])(
    "a changed %s reads again",
    async (change) => {
      const client = known();
      const f = setup(undefined, undefined, client);
      const context = { ...f.context, reuseCatalog: true, credentialGeneration: 1 };
      await f.adapter.catalog(context);
      if (change === "generation") context.credentialGeneration = 2;
      if (change === "files") f.files.identity = "auth-2 settings-1";
      if (change === "version") client.version = "0.157.0";
      if (change === "program") client.programKey = "program-2";
      if (change === "profile") context.profile = { ...context.profile, display_name: "Renamed" };
      if (change === "account") {
        const auth = JSON.parse(await f.readAuthFile());
        auth.tokens.account_id = "account-two";
        f.readAuthFile.mockResolvedValue(JSON.stringify(auth));
      }
      await f.adapter.catalog(context);
      expect(gets(f)).toBe(2);
    },
  );

  it.each(["files", "generation", "program"])(
    "an unknown %s identity is never remembered",
    async (unknown) => {
      const client = known();
      if (unknown === "program") delete (client as CodexCatalogClientVersion).programKey;
      const f = setup(undefined, undefined, client);
      if (unknown === "files") f.files.identity = null;
      const context = {
        ...f.context,
        reuseCatalog: true,
        credentialGeneration: unknown === "generation" ? Number.NaN : 1,
      };
      await f.adapter.catalog(context);
      await f.adapter.catalog(context);
      expect(gets(f)).toBe(2);
    },
  );

  it("a failed read drops the account's remembered catalog and is never an empty catalog", async () => {
    const f = setup(undefined, undefined, known());
    await f.adapter.catalog({ ...f.context, reuseCatalog: true, credentialGeneration: 1 });
    f.fetcher.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(
      f.adapter.catalog({ ...f.context, credentialGeneration: 1 }),
    ).rejects.toMatchObject({ problem: { code: "catalog_unavailable" } });
    expect(
      (await f.adapter.catalog({ ...f.context, reuseCatalog: true, credentialGeneration: 1 }))
        .models,
    ).toHaveLength(1);
    expect(gets(f)).toBe(3);
  });

  it.each([
    [404, "model_capability_refused", true, { error: { code: "model_not_found", message: "no" } }],
    [401, "auth_required", true, { error: { code: "fixture" } }],
    [403, "provider_refused", true, { error: { code: "fixture" } }],
    [400, "invalid_request", false, { error: { code: "invalid_request", param: "input" } }],
    [429, "rate_limited", false, { error: { code: "fixture" } }],
    [500, "provider_failed", false, { error: { code: "fixture" } }],
  ] as const)(
    "HTTP %i reports %s (drop the remembered catalog: %s)",
    async (status, expected, drops, body) => {
      const f = setup(() => Response.json(body, { status }), undefined, known());
      const context = { ...f.context, reuseCatalog: true, credentialGeneration: 1 };
      await f.adapter.catalog(context);
      const result = await f.adapter.invoke(f.request, context);
      expect(singlePost(f).model).toBe("model-one");
      expect(result).toMatchObject({
        outcome: "failed",
        problem: { code: expected, context: { httpStatus: status } },
      });
      expect(gets(f)).toBe(1);
      await f.adapter.catalog(context);
      expect(gets(f)).toBe(drops ? 2 : 1);
    },
  );

  it.each([false, true])(
    "keeps the profile catalog after an HTTP 403 content refusal (typedRefusals=%s)",
    async (typedRefusals) => {
      const error = {
        type: "cyber_policy",
        code: "invalid_request_error",
        message: "The picnic menu is undecided.",
      };
      const f = setup(() => Response.json({ error }, { status: 403 }), undefined, known());
      const context = { ...f.context, credentialGeneration: 1, reuseCatalog: true };
      const catalog = await f.adapter.catalog(context);
      const result = await f.adapter.invoke(f.request, { ...context, catalog, typedRefusals });
      expect(result).toMatchObject({
        outcome: "failed",
        problem: {
          code: typedRefusals ? "provider_content_refused" : "provider_refused",
          retryable: false,
          context: { vendorCode: error.type, httpStatus: 403 },
        },
      });
      expect(await f.adapter.catalog(context)).toEqual(catalog);
      const methods = f.fetcher.mock.calls.map(([, init]) => init?.method ?? "GET");
      expect(methods).toEqual(["GET", "POST"]);
    },
  );

  it.each([
    [401, "invalid_token", "auth_required", true],
    [401, "invalid_token", "auth_refresh_failed", true],
    [403, "image_model_not_entitled", "provider_refused", false],
    [429, "quota_exceeded", "image_generation_limit_reached", false],
  ] as const)(
    "an image refusal classified as %s/%s/%s invalidates only a contradicted text catalog",
    async (status, code, problem, drops) => {
      const f = setup(() => Response.json({ error: { code } }, { status }), undefined, known());
      if (problem === "auth_refresh_failed")
        f.readAuthFile.mockResolvedValue(
          (await f.readAuthFile()).replace(f.token, "opaque-fixture"),
        );
      const context = { ...f.context, credentialGeneration: 1, reuseCatalog: true };
      const other = { ...context, profile: { ...f.profile, profile_id: "other" } };
      await f.adapter.catalog(context);
      const sibling = await f.adapter.catalog(other);
      const request = ImageCallRequest.parse({
        source: "codex",
        account: f.request.account,
        model: "gpt-image-1.5",
        prompt: "fixture",
      });
      const result = await f.adapter.image!.invoke(request, { ...context, imageTurnId: "fixture" });
      expect(result.problem?.code).toBe(problem);
      expect(await f.adapter.catalog(other)).toEqual(sibling);
      expect(gets(f)).toBe(2);
      await f.adapter.catalog(context);
      expect(gets(f)).toBe(drops ? 3 : 2);
    },
  );

  it("keeps a catalog that already omits the refused model", async () => {
    const f = setup(
      () => Response.json({ error: { code: "model_not_found" } }, { status: 404 }),
      undefined,
      known(),
    );
    const context = { ...f.context, credentialGeneration: 1, reuseCatalog: true };
    const catalog = await f.adapter.catalog(context);
    const result = await f.adapter.invoke(
      { ...f.request, model: "unlisted" },
      { ...context, catalog },
    );
    expect(result.problem?.code).toBe("model_capability_refused");
    expect(await f.adapter.catalog(context)).toEqual(catalog);
    expect(gets(f)).toBe(1);
  });

  it.each([
    "gone",
    "The 'model-one' model is not supported when using Codex with a ChatGPT account.",
  ])(
    "a model refusal inside HTTP 200 invalidates the catalog without a pre-generation claim (%s)",
    async (message) => {
      const f = setup(
        () =>
          new Response(
            `data: ${JSON.stringify({
              type: "response.failed",
              response: { status: "failed", error: { code: "model_not_found", message } },
            })}\n\n`,
          ),
        undefined,
        known(),
      );
      const context = { ...f.context, reuseCatalog: true, credentialGeneration: 1 };
      await f.adapter.catalog(context);
      const result = await f.adapter.invoke(f.request, context);
      expect(singlePost(f).model).toBe("model-one");
      expect(result).toMatchObject({
        outcome: "failed",
        problem: {
          code: "model_unavailable",
          context: { vendorCode: "model_not_found", terminalStatus: "failed" },
        },
      });
      expect(result.problem?.context).not.toHaveProperty("generationStarted");
      await f.adapter.catalog(context);
      expect(gets(f)).toBe(2);
    },
  );

  it("a changed program drops it, even with no read in flight and the same program again", async () => {
    const f = setup(undefined, undefined, known());
    const context = { ...f.context, reuseCatalog: true, credentialGeneration: 1 };
    await f.adapter.catalog(context);
    await f.adapter.catalog(context);
    expect(gets(f)).toBe(1);
    invalidateProgramObservations("claude");
    await f.adapter.catalog(context);
    expect(gets(f)).toBe(1);
    invalidateProgramObservations("codex");
    await f.adapter.catalog(context);
    expect(gets(f)).toBe(2);
  });

  it("a failed authorization of the account drops it", async () => {
    const f = setup(undefined, undefined, known());
    const context = { ...f.context, reuseCatalog: true, credentialGeneration: 1 };
    await f.adapter.catalog(context);
    f.readAuthFile.mockRejectedValueOnce(new Error("unreadable"));
    await expect(f.adapter.catalog(context)).rejects.toMatchObject({
      problem: { code: "auth_unavailable" },
    });
    await f.adapter.catalog(context);
    expect(gets(f)).toBe(2);
  });

  it.each([
    [404, "model_not_found", "model_capability_refused", 3],
    [400, "invalid_request", "invalid_request", 2],
  ] as const)(
    "an in-flight catalog read publishes only without contrary evidence (%i)",
    async (status, code, problem, expectedGets) => {
      const f = setup(() => Response.json({ error: { code } }, { status }), undefined, known());
      const context = { ...f.context, reuseCatalog: true, credentialGeneration: 1 };
      const handedOff = await f.adapter.catalog(context);
      let release!: (response: Response) => void;
      f.fetcher.mockImplementationOnce(
        () => new Promise<Response>((resolve) => (release = resolve)),
      );
      const pending = f.adapter.catalog({ ...context, reuseCatalog: false });
      await vi.waitFor(() => expect(gets(f)).toBe(2));
      const refused = await f.adapter.invoke(f.request, { ...context, catalog: handedOff });
      expect(refused.problem?.code).toBe(problem);
      release(Response.json({ models: [] }));
      await pending;
      const next = await f.adapter.catalog(context);
      expect(gets(f)).toBe(expectedGets);
      expect(next.models).toHaveLength(status === 404 ? 1 : 0);
    },
  );
});

describe("a catalog read that never reached the provider", () => {
  const failed = (cause: unknown) => Object.assign(new TypeError("fetch failed"), { cause });
  it.each([
    ["ENOTFOUND", failed(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }))],
    [
      "UND_ERR_CONNECT_TIMEOUT",
      failed(Object.assign(new Error("Connect Timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" })),
    ],
    [
      "ECONNREFUSED",
      failed(
        new AggregateError([Object.assign(new Error("connect"), { code: "ECONNREFUSED" })], ""),
      ),
    ],
  ])("says so with its connection code %s", async (code, error) => {
    const f = setup();
    f.fetcher.mockRejectedValueOnce(error);
    await expect(f.adapter.catalog(f.context)).rejects.toMatchObject({
      problem: {
        code: "catalog_unavailable",
        retryable: true,
        message: `The model provider could not be reached from this machine (${code}).`,
        context: { cause: "network", errorCode: code },
      },
    });
  });

  it.each([
    ["connect", true],
    ["read", false],
    [undefined, false],
  ])("requires connect-phase evidence for ETIMEDOUT (%s)", async (syscall, network) => {
    const f = setup();
    f.fetcher.mockRejectedValueOnce(failed({ code: "ETIMEDOUT", syscall }));
    const refusal = await f.adapter.catalog(f.context).catch((error) => error);
    expect(refusal.problem.context).toEqual(
      network ? { cause: "network", errorCode: "ETIMEDOUT" } : {},
    );
  });

  it.each([
    ["ENOTFOUND", "chatgpt.com", "shared_endpoint"],
    ["EAI_AGAIN", "chatgpt.com", "shared_endpoint"],
    ["ENOTFOUND", "proxy.internal", undefined],
    ["ECONNREFUSED", "chatgpt.com", undefined],
    ["UND_ERR_CONNECT_TIMEOUT", "chatgpt.com", undefined],
  ])(
    "marks only a DNS failure of the catalog host as the shared endpoint (%s at %s)",
    async (code, hostname, scope) => {
      const f = setup();
      f.fetcher.mockRejectedValueOnce(
        failed(Object.assign(new Error("getaddrinfo"), { code, hostname })),
      );
      const refusal = await f.adapter.catalog(f.context).catch((error) => error);
      expect(refusal.problem.context).toEqual(
        scope
          ? { cause: "network", errorCode: code, networkScope: scope }
          : { cause: "network", errorCode: code },
      );
    },
  );

  it.each(["ENOTFOUND", "UND_ERR_CONNECT_TIMEOUT", undefined])(
    "keeps the transport's typed cause when the deadline aborts (%s)",
    async (code) => {
      vi.useFakeTimers();
      try {
        const f = setup();
        let start!: () => void;
        const started = new Promise<void>((resolve) => {
          start = resolve;
        });
        f.fetcher.mockImplementationOnce(
          (_url, init) =>
            new Promise((_resolve, reject) => {
              init!.signal!.addEventListener("abort", () => reject(failed({ code })), {
                once: true,
              });
              start();
            }),
        );
        const pending = f.adapter.catalog(f.context).catch((error) => error);
        await started;
        await vi.advanceTimersByTimeAsync(CODEX_CATALOG_TRANSPORT_MS + 1);
        const { problem } = await pending;
        expect(problem.code).toBe("catalog_unavailable");
        expect(problem.context).toEqual(code ? { cause: "network", errorCode: code } : {});
        expect(problem.message).toContain(code ?? "transport limit");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("claims nothing about the network for a failure after a connection or without a code", async () => {
    const f = setup();
    for (const error of [
      failed(Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" })),
      new TypeError("fetch failed"),
    ]) {
      f.fetcher.mockRejectedValueOnce(error);
      const refusal = await f.adapter.catalog(f.context).catch((caught: unknown) => caught);
      expect(refusal).toMatchObject({ problem: { code: "catalog_unavailable" } });
      expect(refusal).toHaveProperty("problem.context", {});
    }
  });
});

describe("explicit input requirements on a direct Codex invoke", () => {
  const own = computeCodexAccountFingerprint("account-one", "user-one");
  const gets = (f: ReturnType<typeof setup>) =>
    f.fetcher.mock.calls.filter(([, init]) => init?.method !== "POST").length;
  const posts = (f: ReturnType<typeof setup>) =>
    f.fetcher.mock.calls.filter(([, init]) => init?.method === "POST").length;
  const { input_modalities: _declared, ...entry } = catalog.models[0]!;
  const declaring = (modalities?: string[]) => ({
    models: [{ ...entry, ...(modalities ? { input_modalities: modalities } : {}) }],
  });
  const listing = (f: ReturnType<typeof setup>, body: unknown) =>
    f.fetcher.mockImplementation(async (_url, init) =>
      init?.method === "POST" ? terminal() : Response.json(body),
    );
  const requiring = (
    f: ReturnType<typeof setup>,
    account: ModelCallRequest["account"] = f.request.account,
    requirements: Record<string, unknown> = {
      modalities: ["audio"],
      ...(account.mode === "pin" ? { accountFingerprint: own } : {}),
    },
  ) => ModelCallRequest.parse({ ...f.request, account, inputRequirements: requirements });

  it.each([
    ["pin", { mode: "pin", profileId: "work" }],
    ["auto", { mode: "auto" }],
  ] as const)(
    "a %s request sends once after its fresh catalog proves the input",
    async (_mode, account) => {
      const f = setup();
      listing(f, declaring(["text", "image", "audio"]));
      const result = await f.adapter.invoke(requiring(f, account), f.context);
      expect(result).toMatchObject({ outcome: "completed", problem: null });
      expect(gets(f)).toBe(1);
      expect(posts(f)).toBe(1);
      expect(f.onDispatch).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["modalities_missing", declaring(["text", "image"])],
    ["modalities_unknown", declaring()],
    ["model_unlisted", { models: [{ ...entry, slug: "model-two" }] }],
    ["model_ambiguous", { models: [entry, entry] }],
  ])("refuses as %s before any send", async (reason, body) => {
    const f = setup();
    listing(f, body);
    const result = await f.adapter.invoke(requiring(f), f.context);
    expect(result).toMatchObject({
      outcome: "failed",
      message: null,
      problem: { code: "input_requirements_unmet", context: { inputRequirement: reason } },
    });
    expect(result.problem!.message).toContain("Nothing was sent.");
    expect(posts(f)).toBe(0);
    expect(f.onDispatch).not.toHaveBeenCalled();
  });

  it("another account answering for the pin fails auth_changed; an unknown identity proves nothing", async () => {
    const f = setup();
    listing(f, declaring(["audio"]));
    const foreign = await f.adapter.invoke(
      requiring(f, f.request.account, { modalities: ["audio"], accountFingerprint: "another" }),
      f.context,
    );
    expect(foreign.problem).toMatchObject({
      code: "auth_changed",
      context: { inputRequirement: "account_changed" },
    });
    const auth = JSON.parse(await f.readAuthFile());
    auth.tokens.id_token = `fixture.${Buffer.from("{}").toString("base64url")}.signature`;
    f.readAuthFile.mockResolvedValue(JSON.stringify(auth));
    const unknown = await f.adapter.invoke(requiring(f), f.context);
    expect(unknown.problem).toMatchObject({
      code: "input_requirements_unmet",
      context: { inputRequirement: "account_unknown" },
    });
    expect(posts(f)).toBe(0);
    expect(f.onDispatch).not.toHaveBeenCalled();
  });

  it("never proves a requirement from a remembered catalog; an ordinary request still reuses it", async () => {
    const f = setup(undefined, undefined, {
      ...VERIFIED_CLIENT,
      program: { path: "/fixture/codex", version: "0.156.1" },
      programKey: "program-1",
    });
    listing(f, declaring(["text", "image", "audio"]));
    const context = { ...f.context, reuseCatalog: true, credentialGeneration: 1 };
    await f.adapter.catalog(context);
    expect((await f.adapter.invoke(f.request, context)).outcome).toBe("completed");
    expect(gets(f)).toBe(1);
    expect((await f.adapter.invoke(requiring(f), context)).outcome).toBe("completed");
    expect(gets(f)).toBe(2);
    expect(posts(f)).toBe(2);
  });

  it("a catalog handed over for this operation decides without another read", async () => {
    const f = setup();
    const handed = await f.adapter.catalog(f.context);
    const result = await f.adapter.invoke(requiring(f), { ...f.context, catalog: handed });
    expect(result.problem).toMatchObject({
      code: "input_requirements_unmet",
      context: {
        inputRequirement: "modalities_missing",
        missingModalities: ["audio"],
        declaredModalities: ["text", "image"],
      },
    });
    expect(gets(f)).toBe(1);
    expect(posts(f)).toBe(0);
  });
});
