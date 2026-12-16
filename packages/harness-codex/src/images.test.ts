import { createHash } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";
import { CredentialProfile, ImageCallRequest, ImageCallResult } from "@claudexor/schema";
import { createCodexImageFacet } from "./images.js";

// Smallest real PNG header + IHDR prefix; enough for a magic-byte sniff.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70]);
const WEBP = Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1");
const sha = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const input = (bytes = PNG, mime: ImageCallRequest["images"][number]["mime"] = "image/png") => ({
  mime,
  sha256: sha(bytes),
  dataBase64: bytes.toString("base64"),
});

/** The upstream recorded response fixture (codex-api endpoint/images.rs tests). */
const upstreamResponse = (data: unknown[] = [{ b64_json: PNG.toString("base64") }]) => ({
  created: 1778832973,
  background: "opaque",
  data,
  output_format: "png",
  quality: "medium",
  size: "1024x1536",
  usage: {
    input_tokens: 1474,
    input_tokens_details: { image_tokens: 1457, text_tokens: 17 },
    output_tokens: 1372,
    output_tokens_details: { image_tokens: 1372, text_tokens: 0 },
    total_tokens: 2846,
  },
});

function request(overrides: Partial<ImageCallRequest> = {}): ImageCallRequest {
  return ImageCallRequest.parse({
    source: "codex",
    model: "gpt-image-1.5",
    account: { mode: "pin", profileId: "work" },
    prompt: "a red fox in a field",
    ...overrides,
  });
}

function setup(
  respond: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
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
        id_token: `fixture.${Buffer.from('{"sub":"user-one"}').toString("base64url")}.signature`,
      },
    }),
  );
  const posts: Array<{ url: string; headers: Headers; body: string }> = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    // A thrown assertion here can itself become a transport_unknown result.
    expect.soft(init?.method).toBe("POST");
    expect.soft(onDispatch).toHaveBeenCalledTimes(1);
    posts.push({
      url: String(url),
      headers: new Headers(init?.headers),
      body: await new Response(init?.body).text(),
    });
    return respond(String(url), init);
  });
  const facet = createCodexImageFacet({
    fetch: fetcher,
    readAuthFile,
    now: () => 1900000000000,
  });
  return {
    facet,
    fetcher,
    readAuthFile,
    onDispatch,
    posts,
    context: {
      profile,
      onDispatch,
      signal: new AbortController().signal,
      imageTurnId: "turn-fixture",
    },
  };
}

describe("codex image facet over the real adapter path", () => {
  it.each([
    { options: { quality: "medium" }, many: false },
    { options: { background: "opaque", quality: "medium", size: "1024x1536" }, many: true },
    { options: {}, many: false },
    { options: { n: 2 }, many: false },
  ] as const)(
    "POSTs once to images/generations and keeps all items ($options)",
    async ({ options, many }) => {
      const f = setup(() => {
        const response = Response.json(
          upstreamResponse(
            many
              ? [
                  { b64_json: PNG.toString("base64"), generation_id: "gen-first" },
                  { b64_json: JPEG.toString("base64"), generation_id: "gen-second" },
                  { b64_json: WEBP.toString("base64") },
                ]
              : undefined,
          ),
        );
        response.headers.set("x-codex-imagegen-request-id", "req-imagegen-123");
        response.headers.set("x-request-id", "req-outer-456");
        return response;
      });
      const result = ImageCallResult.parse(
        await f.facet.invoke(request({ options: { ...options } }), f.context),
      );
      expect(f.fetcher).toHaveBeenCalledTimes(1);
      expect(f.posts[0]!.url).toBe("https://chatgpt.com/backend-api/codex/images/generations");
      expect(f.posts[0]!.headers.get("authorization")).toMatch(/^Bearer fixture\./);
      expect(f.posts[0]!.headers.get("chatgpt-account-id")).toBe("account-one");
      expect(f.posts[0]!.headers.get("x-codex-image-turn-id")).toBe("turn-fixture");
      // The image request is not compressed; only the inference body is.
      expect(f.posts[0]!.headers.has("content-encoding")).toBe(false);
      expect(f.posts[0]!.headers.get("content-length")).toBe(
        String(Buffer.byteLength(f.posts[0]!.body)),
      );
      expect(JSON.parse(f.posts[0]!.body)).toEqual({
        prompt: "a red fox in a field",
        model: "gpt-image-1.5",
        ...options,
      });
      expect(result).toMatchObject({
        outcome: "completed",
        operation: "generate",
        requestedModel: "gpt-image-1.5",
        route: { source: "codex", credentialProfileId: "work", model: null },
        providerRequestId: "req-imagegen-123",
        problem: null,
        usage: { input_tokens: 1474, output_tokens: 1372 },
        cost: { knowledge: "unknown", cashUsd: null, source: "codex.images" },
      });
      expect(result.route.accountFingerprint).toEqual(expect.any(String));
      expect(result.appliedOptions).toEqual({
        background: "opaque",
        quality: "medium",
        size: "1024x1536",
      });
      const entries = many
        ? ([
            [PNG, "image/png", "gen-first"],
            [JPEG, "image/jpeg", "gen-second"],
            [WEBP, "image/webp", null],
          ] as const)
        : ([[PNG, "image/png", null]] as const);
      expect(result.images).toEqual(
        entries.map(([bytes, mime, generationId]) => ({
          mime,
          generationId,
          sizeBytes: bytes.length,
          dataBase64: bytes.toString("base64"),
          sha256: sha(bytes),
        })),
      );
    },
  );

  it.each([1, 2])(
    "sends exact data URLs in order for an edit (reference count %i)",
    async (count) => {
      const images = [input(), input(JPEG, "image/jpeg")].slice(0, count);
      const f = setup(() => Response.json(upstreamResponse()));
      const result = await f.facet.invoke(request({ prompt: "add a red hat", images }), f.context);
      expect(f.fetcher).toHaveBeenCalledOnce();
      expect(f.posts[0]!.url).toBe("https://chatgpt.com/backend-api/codex/images/edits");
      expect(JSON.parse(f.posts[0]!.body)).toEqual({
        prompt: "add a red hat",
        model: "gpt-image-1.5",
        images: [
          { image_url: `data:image/png;base64,${PNG.toString("base64")}` },
          { image_url: `data:image/jpeg;base64,${JPEG.toString("base64")}` },
        ].slice(0, count),
      });
      expect(result.operation).toBe("edit");
      expect(result.outcome).toBe("completed");
    },
  );

  it.each([
    {
      images: [{ ...input(), dataBase64: "@@@@" }],
      code: "invalid_request",
      reason: "not valid base64",
    },
    {
      images: [input(PNG, "image/jpeg")],
      code: "invalid_request",
      reason: "do not match its declared MIME",
    },
    {
      images: [{ ...input(), sha256: sha(JPEG) }],
      code: "invalid_request",
      reason: "declared digest",
    },
    {
      images: Array.from({ length: 6 }, () => input()),
      code: "unsupported_parameter",
      reason: "at most 5 edit reference images",
    },
  ])(
    "refuses invalid references before auth or dispatch ($reason)",
    async ({ images, code, reason }) => {
      const f = setup(() => Response.json(upstreamResponse()));
      const result = await f.facet.invoke(request({ images }), f.context);
      expect(result).toMatchObject({
        outcome: "failed",
        problem: { code, message: expect.stringContaining(reason) },
      });
      expect(f.readAuthFile).not.toHaveBeenCalled();
      expect(f.onDispatch).not.toHaveBeenCalled();
      expect(f.fetcher).not.toHaveBeenCalled();
    },
  );

  it("keeps a completed empty or unusable response as provider finality with response_rejected", async () => {
    const empty = setup(() => Response.json(upstreamResponse([])));
    const none = await empty.facet.invoke(request(), empty.context);
    expect(none).toMatchObject({
      outcome: "completed",
      images: [],
      usage: { input_tokens: 1474 },
      problem: { code: "response_rejected" },
    });
    for (const b64_json of ["R0lGODlh", ""]) {
      const garbage = setup(() => Response.json(upstreamResponse([{ b64_json }])));
      expect(await garbage.facet.invoke(request(), garbage.context)).toMatchObject({
        outcome: "completed",
        images: [],
        usage: { input_tokens: 1474 },
        problem: { code: "response_rejected", context: { index: 0, rejectedIndexes: [0] } },
      });
    }
    const missing = setup(() => Response.json({ created: 1 }));
    expect(await missing.facet.invoke(request(), missing.context)).toMatchObject({
      outcome: "completed",
      images: [],
      problem: {
        code: "response_rejected",
        message: expect.stringContaining("no image data array"),
      },
    });
  });

  it("types an image_gen window refusal with its family and reset without touching text quota", async () => {
    const f = setup(() => {
      const response = Response.json(
        { error: { type: "usage_limit_reached", resets_at: 1900003600, plan_type: "plus" } },
        { status: 429 },
      );
      response.headers.set("x-codex-active-limit", "image_gen");
      response.headers.set("x-image-gen-primary-used-percent", "100");
      response.headers.set("x-image-gen-primary-window-minutes", "1440");
      response.headers.set("x-image-gen-primary-reset-at", "1900003600");
      return response;
    });
    const onQuota = vi.fn();
    const result = await f.facet.invoke(request(), { ...f.context, onQuota });
    expect(onQuota.mock.calls).toMatchObject([
      [
        {
          subject: { subject_id: "work" },
          source: "codex_image_response",
          constraints: [
            {
              id: "image_gen:primary",
              applies_to_request_kinds: ["image"],
              resets_at: "2030-03-17T18:46:40.000Z",
              cooldown_until: "2030-03-17T18:46:40.000Z",
            },
          ],
        },
      ],
    ]);
    expect(result).toMatchObject({
      outcome: "failed",
      images: [],
      problem: {
        code: "image_generation_limit_reached",
        context: {
          httpStatus: 429,
          vendorCode: "usage_limit_reached",
          limitId: "image_gen",
          resetsAt: new Date(1900003600 * 1000).toISOString(),
        },
      },
    });
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(["1900003600", "9".repeat(400)])(
    "reads image-family reset headers without inventing malformed dates (%s)",
    async (reset) => {
      const f = setup(() =>
        Response.json(
          { error: { type: "usage_limit_reached" } },
          {
            status: 429,
            headers: { "x-codex-active-limit": "image_gen", "x-image-gen-primary-reset-at": reset },
          },
        ),
      );
      const result = await f.facet.invoke(request(), f.context);
      expect(result).toMatchObject({
        outcome: "failed",
        problem: { code: "image_generation_limit_reached", context: { limitId: "image_gen" } },
      });
      expect(result.problem?.context.resetsAt).toBe(
        reset.length < 20 ? new Date(Number(reset) * 1000).toISOString() : undefined,
      );
      expect(f.fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it("maps 401 to auth, 5xx to provider failure, and never retries", async () => {
    const unauthorized = setup(() => Response.json({ error: { code: "x" } }, { status: 401 }));
    expect(await unauthorized.facet.invoke(request(), unauthorized.context)).toMatchObject({
      outcome: "failed",
      problem: { code: "auth_required" },
    });
    expect(unauthorized.fetcher).toHaveBeenCalledOnce();
    const failing = setup(() => new Response("upstream", { status: 503 }));
    expect(await failing.facet.invoke(request(), failing.context)).toMatchObject({
      outcome: "failed",
      problem: { code: "provider_failed", retryable: true },
    });
    expect(failing.fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(["image gen", "image/gen", "image:gen", "image,gen", "imáge_gen"])(
    "keeps a received 429 when the active-limit value %s cannot name a header",
    async (activeLimit) => {
      const f = setup(() =>
        Response.json(
          { error: { type: "usage_limit_reached" } },
          { status: 429, headers: { "x-codex-active-limit": activeLimit } },
        ),
      );
      expect(await f.facet.invoke(request(), f.context)).toMatchObject({
        outcome: "failed",
        problem: {
          code: "image_generation_limit_reached",
          context: { httpStatus: 429, limitId: activeLimit },
        },
      });
      expect(f.fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it("reports a torn 200 body as unknown, not completed and not free", async () => {
    let reads = 0;
    const f = setup(
      () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (++reads === 1)
                  controller.enqueue(
                    new TextEncoder().encode('{"created":1,"data":[{"b64_json":"'),
                  );
                else controller.error(new Error("socket reset"));
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const result = await f.facet.invoke(request(), f.context);
    expect(f.posts).toHaveLength(1);
    expect(reads).toBe(2);
    expect(f.fetcher.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(result).toMatchObject({
      outcome: "unknown",
      images: [],
      cost: { knowledge: "unknown" },
      problem: { code: "transport_unknown", context: { stage: "read" } },
    });
  });

  /** Runs `body` with a dispatcher that answers each dispatch with `reply`. */
  async function withDispatcher<T>(
    reply: (options: Record<string, unknown>, handler: Dispatcher.DispatchHandler) => void,
    body: () => Promise<T>,
  ): Promise<T> {
    const original = getGlobalDispatcher();
    setGlobalDispatcher(
      new Proxy(original, {
        get(target, key) {
          if (key === "dispatch")
            return (options: Record<string, unknown>, handler: Dispatcher.DispatchHandler) => {
              reply(options, handler);
              return true;
            };
          return Reflect.get(target, key, target);
        },
      }),
    );
    try {
      return await body();
    } finally {
      setGlobalDispatcher(original);
    }
  }
  const dispatchOnce = (init: RequestInit | undefined, callbacks?: string[]) =>
    (init!.dispatcher as unknown as Dispatcher).dispatch(
      { origin: "http://localhost", path: "/", method: "POST" },
      {
        onConnect() {
          callbacks?.push("connect");
        },
        onError() {
          callbacks?.push("error");
        },
      },
    );

  it("leaves the image request's timeouts to the dispatcher", async () => {
    const seen: Array<Record<string, unknown>> = [];
    await withDispatcher(
      (options) => seen.push(options),
      async () => {
        const f = setup((_url, init) => {
          dispatchOnce(init);
          return Response.json(upstreamResponse());
        });
        await f.facet.invoke(request(), f.context);
      },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toHaveProperty("headersTimeout");
    expect(seen[0]).not.toHaveProperty("bodyTimeout");
  });

  it.each([
    [
      "before the request began to be written: not delivered, whatever the error's code",
      false,
      {
        outcome: "failed",
        problem: {
          code: "transport_not_delivered",
          context: {
            generationStarted: false,
            requestDelivery: { basis: "connect_failure", errorCodes: ["EHOSTUNREACH"] },
          },
        },
      },
    ],
    [
      "after the request began to be written: unknown",
      true,
      { outcome: "unknown", problem: { code: "transport_unknown" } },
    ],
  ] as const)("reads a dispatcher error %s", async (_when, started, expected) => {
    const callbacks: string[] = [];
    const result = await withDispatcher(
      (_options, handler) => {
        if (started) handler.onConnect?.(() => {});
        handler.onError?.(Object.assign(new Error("fixture"), { code: "EHOSTUNREACH" }));
      },
      async () => {
        const f = setup((_url, init) => {
          dispatchOnce(init, callbacks);
          throw new TypeError("fetch failed");
        });
        return f.facet.invoke(request(), f.context);
      },
    );
    expect(callbacks).toEqual(started ? ["connect", "error"] : ["error"]);
    expect(result.problem?.context.requestDelivery).toMatchObject({ dispatches: 1 });
    expect(result).toMatchObject(expected);
  });

  it("refuses a route/profile mismatch without dispatch", async () => {
    const f = setup(() => Response.json(upstreamResponse()));
    const result = await f.facet.invoke(
      request({ account: { mode: "pin", profileId: "other" } }),
      f.context,
    );
    expect(result).toMatchObject({ outcome: "failed", problem: { code: "invalid_request" } });
    expect(f.onDispatch).not.toHaveBeenCalled();
  });
});

// Donor transport guarantees retained on the shared adapter facet.
describe("bounded image transport and operation identity", () => {
  it("cancels an oversized response stream after exactly one send", async () => {
    const cancel = vi.fn();
    const f = setup(() => {
      let chunks = 0;
      return new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array(chunks++ < 9 ? 16 * 1024 * 1024 : 1));
          },
          cancel,
        }),
      );
    });
    const result = await f.facet.invoke(request(), f.context);
    expect(result).toMatchObject({
      outcome: "unknown",
      images: [],
      problem: { code: "image_response_too_large" },
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(f.posts[0]!.headers.get("x-codex-image-turn-id")).toBe(f.context.imageTurnId);
  });
  it("rejects oversized input before auth and bad turn headers before dispatch", async () => {
    const bytes = Buffer.alloc(32 * 1024 * 1024 + 1);
    PNG.copy(bytes);
    const f = setup(() => Response.json(upstreamResponse()));
    expect(
      (await f.facet.invoke(request({ images: [input(bytes)] }), f.context)).problem,
    ).toMatchObject({
      code: "invalid_request",
      context: { parameter: "images[0].dataBase64" },
    });
    expect(f.readAuthFile).not.toHaveBeenCalled();
    expect(
      (await f.facet.invoke(request(), { ...f.context, imageTurnId: "bad\nheader" })).problem,
    ).toMatchObject({ code: "invalid_request", message: "Invalid image turn identity." });
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.onDispatch).not.toHaveBeenCalled();
  });
  it("keeps only observed model identity and all good siblings with usage", async () => {
    const f = setup(() =>
      Response.json({
        ...upstreamResponse([
          { b64_json: PNG.toString("base64") },
          { b64_json: "@@@" },
          { b64_json: JPEG.toString("base64") },
        ]),
        model: "provider-observed-image",
      }),
    );
    const result = await f.facet.invoke(request(), f.context);
    expect(result.route.model).toBe("provider-observed-image");
    expect(result.requestedModel).toBe("gpt-image-1.5");
    expect(result.images.map((image) => image.dataBase64)).toEqual([
      PNG.toString("base64"),
      JPEG.toString("base64"),
    ]);
    expect(result.problem?.context.rejectedIndexes).toEqual([1]);
    expect(result.usage.output_tokens).toBe(1372);
  });
  it("keeps HTTP refusal authoritative when its bounded body is oversized", async () => {
    // Valid JSON beyond the error-body limit. Reading it would turn the 429 into overload.
    const body = JSON.stringify({ error: { code: "server_is_overloaded" } }).padEnd(65537, " ");
    const f = setup(() => new Response(body, { status: 429, headers: { "retry-after": "12" } }));
    const onQuota = vi.fn();
    const result = await f.facet.invoke(request(), { ...f.context, onQuota });
    expect(result.problem?.code).toBe("image_generation_limit_reached");
    expect(onQuota.mock.calls).toMatchObject([
      [
        {
          source: "codex_image_response",
          constraints: [
            {
              applies_to_request_kinds: ["image"],
              resets_at: null,
              cooldown_until: "2030-03-17T17:46:52.000Z",
            },
          ],
        },
      ],
    ]);
    expect(f.fetcher).toHaveBeenCalledOnce();
  });
});
