import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("@claudexor/secrets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@claudexor/secrets")>()),
  resolveSecret: () => null,
}));

import {
  HarnessEvent,
  HarnessRunSpec,
  type HarnessModel,
  type RawContextPacket,
} from "@claudexor/schema";
import { withDispatchModelCatalog, type HarnessAdapter } from "@claudexor/core";
import { createRawApiAdapter } from "./index.js";
import {
  RAW_API_DEFAULT_OUTPUT_ALLOWANCE_TOKENS,
  RAW_API_IMAGE_TOKEN_ESTIMATE,
  estimateFramingTokens,
  estimateMessageTokens,
  rawApiMessages,
} from "./request.js";

const ORIGINAL_ENV = { ...process.env };
const ROUTER = {
  id: "openrouter",
  baseUrl: "https://router.test/api/v1",
  keyEnv: "ROUTER_KEY",
  defaultModel: "vendor/default",
  routingVariants: [
    { suffix: ":nitro", billing: "service_tier" as const },
    { suffix: ":exacto", billing: "base" as const },
  ],
};
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iter) out.push(item);
  return out;
}

/** A fake OpenRouter: GET /models answers `catalog`, POST answers `content`. */
function fakeRouter(catalog: unknown, content = "done", finishReason = "stop") {
  const posts: Array<Record<string, any>> = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "GET") {
      return catalog instanceof Response
        ? catalog
        : new Response(JSON.stringify(catalog), { status: 200 });
    }
    // Every recorded POST is a chat request object; fail loudly if the adapter
    // ever serializes something else into a request body.
    const body: unknown = await new Response(init?.body).json();
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new Error(`raw-api POST body is not a JSON object: ${String(init?.body)}`);
    }
    posts.push(body as Record<string, any>);
    return new Response(
      JSON.stringify({
        model: "vendor/served",
        choices: [{ message: { content }, finish_reason: finishReason }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
      { status: 200 },
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    posts,
    gets: () => fetchMock.mock.calls.filter((c) => c[1]?.method === "GET"),
  };
}

function image(): HarnessRunSpec["attachments"][number] {
  const dir = mkdtempSync(join(tmpdir(), "claudexor-raw-image-"));
  dirs.push(dir);
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const path = join(dir, "shot.png");
  writeFileSync(path, bytes);
  return {
    resource_id: "res-shot",
    kind: "image",
    mime: "image/png",
    name: "shot.png",
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    size_bytes: bytes.length,
    path,
  };
}

function spec(fields: Record<string, unknown>) {
  return HarnessRunSpec.parse({
    session_id: "s-request",
    intent: "explain",
    prompt: "describe it",
    cwd: process.cwd(),
    access: "readonly",
    ...fields,
  });
}

function packet(budget: RawContextPacket["budget"]): RawContextPacket {
  return {
    schema_version: 1,
    packet_hash: "sha256:packet",
    ...(budget ? { budget } : {}),
    base_commit_sha: "commit",
    base_tree_sha: "tree",
    readable_files: [
      {
        path: "a.txt",
        mode: "100644",
        blob_oid: "blob",
        content_hash: "sha256:a",
        content: "old\n",
      },
    ],
    editable_paths: ["a.txt"],
    creatable_roots: ["."],
    file_manifest: [{ path: "a.txt", disposition: "full" }],
    omissions: [],
    evidence_refs: ["git:tree:a.txt:blob"],
  };
}

function budget(overrides: Partial<NonNullable<RawContextPacket["budget"]>> = {}) {
  return {
    estimator: "chars_div_4" as const,
    basis: "model_context_window" as const,
    model: "vendor/small",
    context_window: 100_000,
    output_allowance_tokens: 1_000,
    framing_tokens: 200,
    selection_limit_tokens: 98_800,
    estimated_packet_tokens: 120,
    omitted_for_budget: 2,
    mandatory_paths: ["a.txt"],
    ...overrides,
  };
}

beforeEach(() => {
  process.env.ROUTER_KEY = "sk-env";
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...ORIGINAL_ENV };
});

describe("declared routing variants (#145)", () => {
  it("surfaces the instance declaration in the manifest and nowhere else", async () => {
    const manifest = await createRawApiAdapter(ROUTER).discover();
    expect(manifest.capabilities.model_routing_variants).toEqual(ROUTER.routingVariants);
    process.env.OPENAI_API_KEY = "sk-generic";
    const generic = await createRawApiAdapter().discover();
    expect(generic.capabilities.model_routing_variants).toBeUndefined();
  });

  it("sends a routing-variant id byte-identical", async () => {
    const router = fakeRouter({ data: [{ id: "vendor/a" }] });
    await collect(createRawApiAdapter(ROUTER).run(spec({ model_hint: "vendor/a:nitro" })));
    expect(router.posts[0]?.model).toBe("vendor/a:nitro");
  });
});

describe("raw request capacity (#147)", () => {
  const row = {
    id: "vendor/small",
    context_length: 32768,
    top_provider: { max_completion_tokens: 4096 },
  };
  /** The rows the dispatch gate hands over: its own typed read of the catalog. */
  async function gateRows(adapter: HarnessAdapter): Promise<HarnessModel[]> {
    const read = await adapter.modelCatalog!();
    return read.status === "listed" ? read.models : [];
  }

  it("takes the window and completion limit from the requested model's row of the gate's read", async () => {
    const router = fakeRouter({ data: [row] });
    const adapter = createRawApiAdapter(ROUTER);
    const run = spec({ intent: "implement", model_hint: "vendor/small", instructions: "be terse" });
    const rows = await gateRows(adapter);
    expect(router.gets()).toHaveLength(1);
    expect(adapter.rawRequestCapacity!(run, rows)).toEqual({
      model: "vendor/small",
      contextWindow: 32768,
      outputAllowance: 4096,
      outputAllowanceSource: "catalog",
      framingTokens: estimateFramingTokens(run),
    });
    // Deriving capacity reads nothing of its own.
    expect(router.gets()).toHaveLength(1);
  });

  it("resolves a routing variant to its listed row and the default model when no hint was given", async () => {
    fakeRouter({ data: [row, { id: "vendor/default", context_length: 8192 }] });
    const adapter = createRawApiAdapter(ROUTER);
    const rows = await gateRows(adapter);
    expect(
      adapter.rawRequestCapacity!(
        spec({ intent: "implement", model_hint: "vendor/small:nitro" }),
        rows,
      ),
    ).toMatchObject({ model: "vendor/small:nitro", contextWindow: 32768, outputAllowance: 4096 });
    // No hint: the adapter default and ITS row; no declared limit -> the
    // documented default, never more than half the window.
    expect(adapter.rawRequestCapacity!(spec({ intent: "implement" }), rows)).toMatchObject({
      model: "vendor/default",
      contextWindow: 8192,
      outputAllowance: Math.min(RAW_API_DEFAULT_OUTPUT_ALLOWANCE_TOKENS, 4096),
      outputAllowanceSource: "default",
    });
  });

  it("leaves the window unknown for an unlisted id, a catalog variant that is not listed, or a failed read", async () => {
    fakeRouter({ data: [row] });
    const adapter = createRawApiAdapter(ROUTER);
    const rows = await gateRows(adapter);
    for (const model of ["vendor/other", "vendor/small:free:nitro", "vendor/small:online"])
      expect(
        adapter.rawRequestCapacity!(spec({ intent: "implement", model_hint: model }), rows),
      ).toMatchObject({
        contextWindow: null,
        outputAllowance: RAW_API_DEFAULT_OUTPUT_ALLOWANCE_TOKENS,
      });
    // A failed gate read hands no rows.
    fakeRouter(new Response("down", { status: 503 }));
    expect(
      adapter.rawRequestCapacity!(
        spec({ intent: "implement", model_hint: "vendor/small" }),
        await gateRows(adapter),
      ),
    ).toMatchObject({ contextWindow: null, outputAllowanceSource: "default" });
  });

  it("caps a declared completion limit that equals the window at half of it", async () => {
    fakeRouter({
      data: [
        {
          id: "vendor/wide",
          context_length: 131072,
          top_provider: { max_completion_tokens: 131072 },
        },
      ],
    });
    const adapter = createRawApiAdapter(ROUTER);
    expect(
      adapter.rawRequestCapacity!(
        spec({ intent: "implement", model_hint: "vendor/wide" }),
        await gateRows(adapter),
      ),
    ).toMatchObject({ outputAllowance: 65536, outputAllowanceSource: "catalog" });
  });

  it("counts instructions, user text, protocol and attachments as framing, never under the final rendering", () => {
    const bare = spec({ intent: "implement", prompt: "x" });
    const rich = spec({
      intent: "implement",
      prompt: "x",
      instructions: "i".repeat(400),
      attachments: [image()],
    });
    expect(estimateFramingTokens(rich) - estimateFramingTokens(bare)).toBe(
      100 + RAW_API_IMAGE_TOKEN_ESTIMATE,
    );
    const withPacket = { ...rich, raw_context_packet: packet(budget()) };
    const packetTokens = Math.ceil(JSON.stringify(withPacket.raw_context_packet).length / 4);
    expect(estimateMessageTokens(rawApiMessages(withPacket))).toBeLessThanOrEqual(
      estimateFramingTokens(rich) + packetTokens,
    );
  });
});

describe("raw request pre-POST checks and disclosures", () => {
  it("refuses a patch request that outgrew its KNOWN window, before sending", async () => {
    const router = fakeRouter({ data: [] });
    const events = await collect(
      createRawApiAdapter(ROUTER).run(
        spec({
          intent: "implement",
          model_hint: "vendor/small",
          prompt: "p".repeat(4000),
          raw_context_packet: packet(
            budget({ context_window: 1500, output_allowance_tokens: 500 }),
          ),
        }),
      ),
    );
    expect(events.map((event) => event.type)).toEqual(["started", "error", "completed"]);
    const error = events[1]!;
    expect(error.refusal_code).toBe("raw_context_exceeds_window");
    expect(error.error).toContain("over its 1500-token context window; this request was not sent");
    expect(router.fetchMock).not.toHaveBeenCalled();
    expect(events.every((event) => HarnessEvent.safeParse(event).success)).toBe(true);
  });

  it("discloses how the packet was sized, then sends", async () => {
    const router = fakeRouter({ data: [] }, JSON.stringify({ patch: "x" }));
    const events = await collect(
      createRawApiAdapter(ROUTER).run(
        spec({
          intent: "implement",
          model_hint: "vendor/small",
          raw_context_packet: packet(budget()),
        }),
      ),
    );
    const sized = events.find((event) => event.type === "status");
    const status = sized?.text ?? "";
    expect(status).toMatch(
      /^raw context sized for "vendor\/small": request estimated at \d+ tokens \(chars\/4\) with 1000 reserved for the answer, within its 100000-token context window; 2 optional file\(s\) omitted for the budget are listed in the packet omissions; mandatory files included complete: a\.txt$/,
    );
    // The same facts ride the event typed (#147): no consumer reads the sentence.
    const estimated = Number(/estimated at (\d+) tokens/.exec(status)?.[1]);
    expect(sized?.raw_context).toEqual({
      model: "vendor/small",
      estimated_request_tokens: estimated,
      budget: budget(),
    });
    expect(HarnessEvent.parse(sized).raw_context).toEqual(sized?.raw_context);
    expect(router.posts).toHaveLength(1);

    const unknown = await collect(
      createRawApiAdapter(ROUTER).run(
        spec({
          intent: "implement",
          model_hint: "vendor/small",
          raw_context_packet: packet(
            budget({
              basis: "assumed_ceiling",
              context_window: null,
              selection_limit_tokens: 200_000,
              omitted_for_budget: 0,
              mandatory_paths: [],
            }),
          ),
        }),
      ),
    );
    expect(unknown.find((event) => event.type === "status")?.text).toMatch(
      /^raw context: no context window is known for "vendor\/small", so optional file contents were selected under an assumed 200000-token ceiling that is not a model fact; request estimated at \d+ tokens \(chars\/4\)$/,
    );
  });

  it("types a patch cut at the provider's output limit as truncation", async () => {
    fakeRouter({ data: [] }, '{"patch":"diff --git a/a.txt b/a.txt\\n--- a/a.txt', "length");
    const events = await collect(
      createRawApiAdapter(ROUTER).run(
        spec({ intent: "implement", raw_context_packet: packet(undefined) }),
      ),
    );
    const error = events.find((event) => event.type === "error");
    expect(error?.refusal_code).toBe("raw_patch_truncated");
    expect(error?.payload).toEqual({ finish_reason: "length" });
    expect(error?.error).toContain("finish_reason length");
    expect(events.some((event) => event.type === "patch_produced")).toBe(false);
  });
});

describe("image attachments and catalog modalities (#146)", () => {
  const disclosure = (events: HarnessEvent[]) =>
    events.filter((event) => event.type === "status").map((event) => event.text);

  it("sends the image and discloses once when the catalog lists modalities without image", async () => {
    const router = fakeRouter({
      data: [{ id: "vendor/text", architecture: { input_modalities: ["text"] } }],
    });
    const events = await collect(
      createRawApiAdapter(ROUTER).run(spec({ model_hint: "vendor/text", attachments: [image()] })),
    );
    expect(disclosure(events)).toEqual([
      'the model catalog does not list image input for "vendor/text" (input modalities: text); the image is sent unchanged and the provider decides',
    ]);
    const parts = router.posts[0]?.messages[0].content as Array<{ type: string }>;
    expect(parts.map((part) => part.type)).toEqual(["text", "image_url"]);
    expect(events.some((event) => event.type === "error")).toBe(false);
  });

  it("says nothing when image is listed, when modalities are unknown, or when the catalog is unread", async () => {
    for (const catalog of [
      { data: [{ id: "vendor/m", architecture: { input_modalities: ["text", "image"] } }] },
      { data: [{ id: "vendor/m" }] },
      new Response("down", { status: 500 }),
    ]) {
      const router = fakeRouter(catalog);
      const events = await collect(
        createRawApiAdapter(ROUTER).run(spec({ model_hint: "vendor/m", attachments: [image()] })),
      );
      expect(disclosure(events)).toEqual([]);
      expect(router.posts).toHaveLength(1);
    }
  });

  it("judges the adapter default model and a routing variant by their own listed rows", async () => {
    fakeRouter({
      data: [
        { id: "vendor/default", architecture: { input_modalities: ["text"] } },
        { id: "vendor/vision", architecture: { input_modalities: ["image", "text"] } },
      ],
    });
    const adapter = createRawApiAdapter(ROUTER);
    expect(disclosure(await collect(adapter.run(spec({ attachments: [image()] }))))).toHaveLength(
      1,
    );
    expect(
      disclosure(
        await collect(
          adapter.run(spec({ model_hint: "vendor/vision:nitro", attachments: [image()] })),
        ),
      ),
    ).toEqual([]);
  });

  it("reuses the dispatch gate's read for the disclosure and never reads the catalog again", async () => {
    const textOnly: HarnessModel = {
      id: "vendor/text",
      label: null,
      context_window: null,
      routes: null,
      input_modalities: ["text"],
    };
    const router = fakeRouter({
      data: [{ id: "vendor/text", architecture: { input_modalities: ["image", "text"] } }],
    });
    const adapter = createRawApiAdapter(ROUTER);
    const run = spec({ model_hint: "vendor/text", attachments: [image()] });
    const listed = await collect(
      adapter.run(withDispatchModelCatalog(run, { status: "listed", models: [textOnly] })),
    );
    expect(disclosure(listed)).toEqual([
      'the model catalog does not list image input for "vendor/text" (input modalities: text); the image is sent unchanged and the provider decides',
    ]);
    // A failed gate read stays unknown: nothing is said and the image is still sent.
    const failure = { cause: "http_status" as const, httpStatus: 503, detail: "down" };
    const unread = await collect(
      adapter.run(withDispatchModelCatalog(run, { status: "unavailable", failure })),
    );
    expect(disclosure(unread)).toEqual([]);
    expect(router.gets()).toHaveLength(0);
    expect(router.posts).toHaveLength(2);
  });

  it("does not read the catalog for a request without an image", async () => {
    const router = fakeRouter({
      data: [{ id: "vendor/text", architecture: { input_modalities: ["text"] } }],
    });
    await collect(createRawApiAdapter(ROUTER).run(spec({ model_hint: "vendor/text" })));
    expect(router.gets()).toHaveLength(0);
  });
});

describe("a request whose model changed after its packet was sized", () => {
  it("says the window was not checked for the new model instead of claiming it fits", async () => {
    const router = fakeRouter({ data: [] }, JSON.stringify({ patch: "x" }));
    const events = await collect(
      createRawApiAdapter(ROUTER).run(
        spec({
          intent: "implement",
          model_hint: "vendor/other",
          prompt: "p".repeat(4000),
          raw_context_packet: packet(
            budget({ context_window: 1500, output_allowance_tokens: 500 }),
          ),
        }),
      ),
    );
    expect(events.some((event) => event.refusal_code === "raw_context_exceeds_window")).toBe(false);
    expect(events.find((event) => event.type === "status")?.text).toMatch(
      /^raw context was sized for "vendor\/small" \(1500-token window\), but this request names "vendor\/other", whose window was not checked; request estimated at \d+ tokens \(chars\/4\)/,
    );
    expect(router.posts).toHaveLength(1);
  });
});

function media(name: string, mime: string, bytes: Buffer): HarnessRunSpec["attachments"][number] {
  const dir = mkdtempSync(join(tmpdir(), "claudexor-raw-media-"));
  dirs.push(dir);
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return {
    resource_id: `res-${name}`,
    kind: "file",
    mime,
    name,
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    size_bytes: bytes.length,
    path,
  };
}

/** Bytes that are not UTF-8 text, so any decode-as-text path would corrupt them. */
const MP4 = Buffer.from([
  0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0xff, 0xfe, 0x80,
]);
const OGG = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0, 2, 0xff, 0x80, 0x9c, 0x01]);
const PDF = Buffer.from("%PDF-1.7\n\xff\xfe binary page\n%%EOF", "latin1");
const MEDIA_ROUTER = { ...ROUTER, mediaWire: "openrouter" as const };

describe("native media on the OpenRouter wire", () => {
  const statuses = (events: HarnessEvent[]) => events.filter((event) => event.type === "status");
  const userParts = (post: Record<string, any> | undefined) =>
    post?.messages.at(-1).content as Array<Record<string, any>>;

  it("sends an MP4 as a video_url data URL carrying the exact bytes, with sound untouched", async () => {
    const router = fakeRouter({
      data: [
        {
          id: "google/gemini",
          architecture: { input_modalities: ["text", "image", "video", "audio", "file"] },
        },
      ],
    });
    const clip = media("clip.mp4", "video/mp4", MP4);
    const events = await collect(
      createRawApiAdapter(MEDIA_ROUTER).run(
        spec({ model_hint: "google/gemini", attachments: [clip] }),
      ),
    );
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    expect(router.posts).toHaveLength(1);
    const parts = userParts(router.posts[0]);
    expect(parts.map((part) => part.type)).toEqual(["text", "video_url"]);
    const url = parts[1]!.video_url.url as string;
    expect(url.startsWith("data:video/mp4;base64,")).toBe(true);
    expect(Buffer.from(url.slice("data:video/mp4;base64,".length), "base64").equals(MP4)).toBe(
      true,
    );
    // No PDF, no plugin: a video request names only model and messages.
    expect(Object.keys(router.posts[0]!).sort()).toEqual(["messages", "model"]);
    const status = statuses(events).find((event) => event.payload?.["native_media_prepared"]);
    expect(status?.text).toContain("clip.mp4 (video/mp4, 15 bytes, video)");
    expect(status?.text).toContain("prepared for this request before sending");
    expect(status?.text).toContain("excluded from the chars/4 estimate");
    expect(status?.text).not.toMatch(/\bsent natively\b/);
    expect(status?.text).not.toContain("catalog lists no");
    expect(status?.payload?.["native_media_prepared"]).toEqual([
      {
        resource_id: "res-clip.mp4",
        mime: "video/mp4",
        size_bytes: MP4.length,
        sha256: clip.sha256,
        media_class: "video",
        catalog_lists_modality: true,
      },
    ]);
  });

  it.each([
    ["voice.ogg", "audio/ogg", "ogg"],
    ["tone.wav", "audio/vnd.wave", "wav"],
    ["tone.wav", "audio/wav", "wav"],
    ["memo.m4a", "audio/x-m4a", "m4a"],
    ["song.mp3", "audio/mpeg", "mp3"],
  ])("sends %s (%s) as input_audio format %s with the exact bytes", async (name, mime, format) => {
    const router = fakeRouter({ data: [] });
    const events = await collect(
      createRawApiAdapter(MEDIA_ROUTER).run(
        spec({ model_hint: "google/gemini", attachments: [media(name, mime, OGG)] }),
      ),
    );
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    const part = userParts(router.posts[0])[1]!;
    expect(part.type).toBe("input_audio");
    expect(part.input_audio.format).toBe(format);
    expect(Buffer.from(part.input_audio.data, "base64").equals(OGG)).toBe(true);
  });

  it("sends a PDF as a file part and pins OpenRouter's parser to the native engine", async () => {
    const router = fakeRouter({ data: [] });
    const events = await collect(
      createRawApiAdapter(MEDIA_ROUTER).run(
        spec({
          model_hint: "google/gemini",
          attachments: [media("scan.pdf", "application/pdf", PDF)],
        }),
      ),
    );
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    const part = userParts(router.posts[0])[1]!;
    expect(part.type).toBe("file");
    expect(part.file.filename).toBe("scan.pdf");
    const prefix = "data:application/pdf;base64,";
    expect(part.file.file_data.startsWith(prefix)).toBe(true);
    expect(Buffer.from(part.file.file_data.slice(prefix.length), "base64").equals(PDF)).toBe(true);
    // The request asks for the model's own reading: no text parser or OCR engine is named.
    expect(router.posts[0]!.plugins).toEqual([{ id: "file-parser", pdf: { engine: "native" } }]);
    // The PDF is never inlined as decoded text.
    expect(JSON.stringify(router.posts[0])).not.toContain("binary page");
  });

  it("still sends unchanged when the catalog lists no such modality, and says so", async () => {
    const router = fakeRouter({
      data: [{ id: "vendor/text", architecture: { input_modalities: ["text", "image"] } }],
    });
    const events = await collect(
      createRawApiAdapter(MEDIA_ROUTER).run(
        spec({
          model_hint: "vendor/text",
          attachments: [media("clip.mp4", "video/mp4", MP4), media("voice.ogg", "audio/ogg", OGG)],
        }),
      ),
    );
    const status = statuses(events).find((event) => event.payload?.["native_media_prepared"]);
    expect(status?.text).toContain(
      'the model catalog lists no video/audio input for "vendor/text" (input modalities: text, image), the provider decides',
    );
    expect(userParts(router.posts[0]).map((part) => part.type)).toEqual([
      "text",
      "video_url",
      "input_audio",
    ]);
  });

  it("refuses media before any request on a connection without the media wire: no text or frame substitute", async () => {
    const router = fakeRouter({ data: [] });
    for (const attachment of [
      media("clip.mp4", "video/mp4", MP4),
      media("voice.ogg", "audio/ogg", OGG),
      media("scan.pdf", "application/pdf", PDF),
    ]) {
      const events = await collect(
        createRawApiAdapter(ROUTER).run(
          spec({ model_hint: "vendor/m", attachments: [attachment] }),
        ),
      );
      const error = events.find((event) => event.type === "error");
      expect(error?.error).toContain("natively");
      expect(error?.error).toContain("nothing was sent");
      expect(error?.transient).toBeUndefined();
      expect(events.some((event) => event.type === "started")).toBe(false);
    }
    expect(router.fetchMock).not.toHaveBeenCalled();
  });

  it("discloses media as prepared before the POST, so a provider refusal still follows it", async () => {
    const posts: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "GET") return new Response(JSON.stringify({ data: [] }));
        posts.push(await new Response(init?.body).json());
        return new Response(
          JSON.stringify({
            error: {
              message: `video too long\n${new Headers(init?.headers).get("authorization")} ${"x".repeat(550)}`,
            },
          }),
          {
            status: 400,
          },
        );
      }),
    );
    const events = await collect(
      createRawApiAdapter(MEDIA_ROUTER).run(
        spec({ model_hint: "google/gemini", attachments: [media("clip.mp4", "video/mp4", MP4)] }),
      ),
    );
    const prepared = events.findIndex((event) => event.payload?.["native_media_prepared"]);
    const refused = events.findIndex((event) => event.type === "error");
    expect(posts).toHaveLength(1);
    expect(prepared).toBeGreaterThanOrEqual(0);
    expect(refused).toBeGreaterThan(prepared);
    const error = events[refused]?.error ?? "";
    expect(error).toMatch(/^openrouter HTTP 400: video too long/);
    expect(error.length).toBeLessThanOrEqual("openrouter HTTP 400: ".length + 500);
    expect(error).not.toContain("\n");
    expect(error).toContain("[REDACTED]");
  });

  it.each(["application/octet-stream", "constructor", "__proto__", "toString", "hasOwnProperty"])(
    "refuses a file typed %s instead of decoding it or reading an inherited table entry, on either wire",
    async (mime) => {
      const router = fakeRouter({ data: [] });
      for (const config of [ROUTER, MEDIA_ROUTER]) {
        const events = await collect(
          createRawApiAdapter(config).run(
            spec({ model_hint: "vendor/m", attachments: [media("blob.bin", mime, MP4)] }),
          ),
        );
        const error = events.find((event) => event.type === "error")?.error;
        expect(error).toContain(`(${mime}): only images`);
        expect(error).toContain("nothing was sent");
      }
      expect(router.fetchMock).not.toHaveBeenCalled();
      const declared = (await createRawApiAdapter(MEDIA_ROUTER).discover()).capability_profile
        ?.attachment_inputs;
      expect((declared ?? []).flatMap((c) => c.mime_types)).not.toContain(mime);
    },
  );

  it("refuses a video forced as an image instead of sending it as image_url", async () => {
    const router = fakeRouter({ data: [] });
    const forced = { ...media("clip.mp4", "video/mp4", MP4), kind: "image" as const };
    const events = await collect(
      createRawApiAdapter(MEDIA_ROUTER).run(
        spec({ model_hint: "vendor/m", attachments: [forced] }),
      ),
    );
    expect(events.find((event) => event.type === "error")?.error).toContain("not an image type");
    expect(router.fetchMock).not.toHaveBeenCalled();
  });

  it("does not call the provider when media bytes no longer match the resource digest", async () => {
    const router = fakeRouter({ data: [] });
    const clip = { ...media("clip.mp4", "video/mp4", MP4), sha256: `sha256:${"0".repeat(64)}` };
    const events = await collect(
      createRawApiAdapter(MEDIA_ROUTER).run(spec({ model_hint: "vendor/m", attachments: [clip] })),
    );
    expect(router.posts).toHaveLength(0);
    expect(events.some((event) => event.type === "error")).toBe(true);
  });

  it("declares the media classes only on the media wire and keeps images and text unchanged", async () => {
    const plain = (await createRawApiAdapter(ROUTER).discover()).capability_profile
      ?.attachment_inputs;
    const withMedia = (await createRawApiAdapter(MEDIA_ROUTER).discover()).capability_profile
      ?.attachment_inputs;
    expect(plain?.map((c) => c.transport)).toEqual(["base64_inline", "text_inline"]);
    expect(withMedia?.slice(0, 2)).toEqual(plain);
    const mimes = (withMedia ?? []).slice(2).flatMap((c) => c.mime_types);
    for (const mime of [
      "video/mp4",
      "audio/ogg",
      "audio/vnd.wave",
      "audio/x-m4a",
      "application/pdf",
    ])
      expect(mimes).toContain(mime);
    for (const c of (withMedia ?? []).slice(2)) {
      expect(c.kind).toBe("file");
      expect(c.transport).toBe("base64_inline");
      expect(Number.isFinite(c.max_bytes)).toBe(true);
    }
  });

  it("sends a macOS .mov (video/quicktime) as OpenRouter's video/mov with the exact bytes", async () => {
    const router = fakeRouter({ data: [] });
    const events = await collect(
      createRawApiAdapter(MEDIA_ROUTER).run(
        spec({
          model_hint: "google/gemini",
          attachments: [media("cut.mov", "video/quicktime", MP4)],
        }),
      ),
    );
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    const url = userParts(router.posts[0])[1]!.video_url.url as string;
    expect(url.startsWith("data:video/mov;base64,")).toBe(true);
    expect(Buffer.from(url.slice("data:video/mov;base64,".length), "base64").equals(MP4)).toBe(
      true,
    );
  });

  describe("a media request whose outcome is unknown is never re-sent automatically", () => {
    /** The catalog answers; the POST fails as `fail` says, after `fetch` was called. */
    function failingPost(fail: () => Promise<Response>) {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === "GET" ? new Response(JSON.stringify({ data: [] })) : fail(),
      );
      vi.stubGlobal("fetch", fetchMock);
      return () => fetchMock.mock.calls.filter((c) => c[1]?.method === "POST").length;
    }
    const run = (attachments: HarnessRunSpec["attachments"]) =>
      collect(
        createRawApiAdapter(MEDIA_ROUTER).run(spec({ model_hint: "google/gemini", attachments })),
      );
    const errorOf = (events: HarnessEvent[]) => events.find((event) => event.type === "error")!;
    const connectionError = (code: string) =>
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error(code), { code }),
      });

    it.each([
      ["timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
      ["network", () => Promise.reject(connectionError("ECONNRESET"))],
      ["unreadable_response", () => Promise.resolve(new Response("{not json", { status: 200 }))],
    ] as const)(
      "%s after the POST began: typed delivery_unknown, no transient",
      async (reason, fail) => {
        const posts = failingPost(fail);
        const error = errorOf(await run([media("clip.mp4", "video/mp4", MP4)]));
        expect(posts()).toBe(1);
        expect(error.transient).toBeUndefined();
        expect(error.request_refusal).toEqual({
          kind: "delivery_unknown",
          source: "raw_api_post",
          reason,
        });
        expect(error.error).toContain("was attempted and may have reached the provider");
        expect(error.error).toContain("not re-sent automatically");
      },
    );

    it.each([408, 500, 502, 503, 504])(
      "HTTP %i after the upload was accepted: typed delivery_unknown, no transient",
      async (status) => {
        const posts = failingPost(() => Promise.resolve(new Response("upstream", { status })));
        const error = errorOf(await run([media("clip.mp4", "video/mp4", MP4)]));
        expect(posts()).toBe(1);
        expect(error.transient).toBeUndefined();
        expect(error.request_refusal).toEqual({
          kind: "delivery_unknown",
          source: "raw_api_post",
          reason: "http_status",
          http_status: status,
        });
      },
    );

    it("keeps a 429 on a media request and a 502 on a text request retryable as before", async () => {
      failingPost(() => Promise.resolve(new Response("slow down", { status: 429 })));
      const limited = errorOf(await run([media("clip.mp4", "video/mp4", MP4)]));
      expect(limited.request_refusal).toBeUndefined();
      expect(limited.rate_limit).toBeDefined();
      expect(limited.transient?.kind).toBe("service_unavailable");

      failingPost(() => Promise.resolve(new Response("upstream", { status: 502 })));
      const text = errorOf(await run([]));
      expect(text.request_refusal).toBeUndefined();
      expect(text.transient?.kind).toBe("service_unavailable");
    });

    it("keeps the transient retry when no connection opened, and for a text-only request", async () => {
      failingPost(() => Promise.reject(connectionError("ECONNREFUSED")));
      const refused = errorOf(await run([media("clip.mp4", "video/mp4", MP4)]));
      expect(refused.request_refusal).toBeUndefined();
      expect(refused.transient?.kind).toBe("network");

      failingPost(() => Promise.reject(new DOMException("timed out", "TimeoutError")));
      const text = errorOf(await run([]));
      expect(text.request_refusal).toBeUndefined();
      expect(text.transient?.kind).toBe("timeout");
    });

    const answered = (body: unknown) => () =>
      Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    const failedChoice = (errorType: string) => ({
      model: "vendor/served",
      choices: [
        {
          message: { content: "partial" },
          finish_reason: "error",
          error: { code: 502, message: "upstream failed", metadata: { error_type: errorType } },
        },
      ],
      usage: { prompt_tokens: 900, completion_tokens: 3, cost: 0.42 },
    });

    it.each(["timeout", "rate_limit_exceeded"])(
      "a provider error inside HTTP 200 (%s) on a media request: one POST, typed refusal, diagnostics and cost kept",
      async (errorType) => {
        const posts = failingPost(answered(failedChoice(errorType)));
        const events = await run([media("clip.mp4", "video/mp4", MP4)]);
        const error = errorOf(events);
        expect(posts()).toBe(1);
        expect(error.transient).toBeUndefined();
        expect(error.rate_limit).toBeUndefined();
        expect(error.request_refusal).toEqual({
          kind: "delivery_unknown",
          source: "raw_api_post",
          reason: "provider_error",
        });
        expect(error.payload).toMatchObject({
          finish_reason: "error",
          provider_error: { code: 502, error_type: errorType },
          partial_output: "partial",
        });
        expect(events.find((event) => event.type === "usage")?.usage).toMatchObject({
          input_tokens: 900,
          output_tokens: 3,
        });
      },
    );

    it("keeps a provider error inside HTTP 200 on a text request retryable as before", async () => {
      failingPost(answered(failedChoice("timeout")));
      const text = errorOf(await run([]));
      expect(text.request_refusal).toBeUndefined();
      expect(text.transient?.kind).toBe("timeout");
    });

    it("reads an HTTP 200 without a choice as no answer, and a valid empty choice as an answer", async () => {
      const posts = failingPost(answered({ model: "vendor/served", choices: [] }));
      const missing = errorOf(await run([media("clip.mp4", "video/mp4", MP4)]));
      expect(posts()).toBe(1);
      expect(missing.request_refusal).toMatchObject({ reason: "unreadable_response" });
      expect(missing.transient).toBeUndefined();

      failingPost(answered({ error: { code: 503, message: "no provider available" } }));
      const topLevel = errorOf(await run([media("clip.mp4", "video/mp4", MP4)]));
      expect(topLevel.request_refusal).toMatchObject({ reason: "provider_error" });
      expect(topLevel.payload).toMatchObject({ provider_error: { code: 503 } });

      failingPost(answered({ choices: [] }));
      const text = errorOf(await run([]));
      expect(text.request_refusal).toBeUndefined();
      expect(text.transient?.kind).toBe("service_unavailable");

      failingPost(answered({ choices: [{ message: { content: "" }, finish_reason: "stop" }] }));
      const empty = await run([media("clip.mp4", "video/mp4", MP4)]);
      expect(empty.filter((event) => event.type === "error")).toEqual([]);
    });

    it.each([
      ["an empty choice", [{}], null],
      ["a choice with only a finish reason", [{ finish_reason: "stop" }], "stop"],
      ["a null message", [{ message: null, finish_reason: "stop" }], "stop"],
      ["a message that is no object", [{ message: "hi" }], null],
    ] as const)(
      "%s is no answer: on media one POST, delivery_unknown with its evidence and usage; text retries",
      async (_label, choices, finishReason) => {
        const body = { model: "vendor/served", choices, usage: { prompt_tokens: 900 } };
        const posts = failingPost(answered(body));
        const events = await run([media("clip.mp4", "video/mp4", MP4)]);
        const error = errorOf(events);
        expect(posts()).toBe(1);
        expect(error.transient).toBeUndefined();
        expect(error.request_refusal).toEqual({
          kind: "delivery_unknown",
          source: "raw_api_post",
          reason: "unreadable_response",
        });
        expect(error.error).toContain("the HTTP 200 answer's first choice carried no message");
        expect(error.payload).toEqual(finishReason ? { finish_reason: finishReason } : undefined);
        expect(events.find((event) => event.type === "usage")).toMatchObject({
          usage: { input_tokens: 900 },
          observed_model: "vendor/served",
        });

        failingPost(answered(body));
        const text = errorOf(await run([]));
        expect(text.request_refusal).toBeUndefined();
        expect(text.transient?.kind).toBe("service_unavailable");
      },
    );

    it("keeps an explicit empty message an empty answer on media and text, and a choice's error a provider error", async () => {
      for (const attachments of [[media("clip.mp4", "video/mp4", MP4)], []]) {
        const posts = failingPost(
          answered({ choices: [{ message: { content: "" }, finish_reason: "stop" }] }),
        );
        const events = await run(attachments);
        expect(posts()).toBe(1);
        expect(events.filter((event) => event.type === "error")).toEqual([]);
        expect(events.at(-1)?.type).toBe("completed");
      }
      failingPost(answered({ choices: [{}], error: { code: 503, message: "no provider" } }));
      const topLevel = errorOf(await run([media("clip.mp4", "video/mp4", MP4)]));
      expect(topLevel.request_refusal).toMatchObject({ reason: "provider_error" });
      expect(topLevel.payload).toMatchObject({ provider_error: { code: 503 } });
    });

    it("publishes ordered text parts and rejects a role-only message with its usage", async () => {
      const attachments = [media("clip.mp4", "video/mp4", MP4)];
      failingPost(
        answered({
          choices: [
            {
              message: {
                content: [
                  { type: "text", text: "first " },
                  { type: "refusal", refusal: "metadata" },
                  { type: "text", text: "second" },
                ],
              },
            },
          ],
        }),
      );
      const rich = await run(attachments);
      expect(rich.find((event) => event.type === "message")?.text).toBe("first second");
      for (const message of [{ role: "assistant" }, { content: [{ type: "image_url" }] }]) {
        failingPost(answered({ choices: [{ message }], usage: { prompt_tokens: 5 } }));
        const events = await run(attachments);
        expect(errorOf(events).request_refusal).toMatchObject({ reason: "unreadable_response" });
        expect(events.find((event) => event.type === "usage")?.usage).toMatchObject({
          input_tokens: 5,
        });
      }
    });

    it.each([
      { message: { content: null, refusal: "Cannot process this clip." } },
      { message: { content: [{ type: "refusal", refusal: "Cannot process this clip." }] } },
      { message: { content: "Cannot process this clip." }, finish_reason: "content_filter" },
    ])("delivers a terminal refusal and its usage on text and media: %j", async (choice) => {
      for (const attachments of [[], [media("clip.mp4", "video/mp4", MP4)]]) {
        const posts = failingPost(
          answered({
            choices: [choice],
            usage: { prompt_tokens: 5, completion_tokens: 2, cost: 0.42 },
          }),
        );
        const events = await collect(
          createRawApiAdapter({ ...MEDIA_ROUTER, providerUsageCostUnit: "usd" }).run(
            spec({ model_hint: "google/gemini", attachments }),
          ),
        );
        expect(posts()).toBe(1);
        expect(events.filter((event) => event.type === "error")).toEqual([]);
        expect(events.find((event) => event.type === "message")).toMatchObject({
          text: "Cannot process this clip.",
          final: true,
        });
        expect(events.find((event) => event.type === "usage")?.usage).toMatchObject({
          input_tokens: 5,
          output_tokens: 2,
          cost_usd: 0.42,
        });
        expect(events.at(-1)?.type).toBe("completed");
      }
    });

    it.each([
      ["a string reason (deadline)", (c: AbortController) => c.abort("run_deadline_expired")],
      ["the inactivity watchdog", (c: AbortController) => c.abort()],
    ] as const)(
      "the engine cancels the in-flight media POST with %s: aborted, never network, never re-sent",
      async (_label, cancel) => {
        const controller = new AbortController();
        const posts = failingPost(() => {
          cancel(controller);
          return Promise.reject(controller.signal.reason);
        });
        const cancelled = (attachments: HarnessRunSpec["attachments"]) => {
          const request = spec({ model_hint: "google/gemini", attachments });
          request.extra = { abortSignal: controller.signal };
          return collect(createRawApiAdapter(MEDIA_ROUTER).run(request));
        };
        const error = errorOf(await cancelled([media("clip.mp4", "video/mp4", MP4)]));
        expect(posts()).toBe(1);
        expect(error.transient).toBeUndefined();
        expect(error.request_refusal).toMatchObject({ reason: "aborted" });
      },
    );

    it("refuses a body that cannot be built before anything is sent, without a retry signal", async () => {
      const posts = failingPost(answered(failedChoice("timeout")));
      const stringify = JSON.stringify;
      const spy = vi.spyOn(JSON, "stringify").mockImplementation(((value: unknown, ...rest) => {
        // V8 refuses a string past its maximum length; no giant body is allocated here.
        if (value && typeof value === "object" && "messages" in value)
          throw new RangeError("Invalid string length");
        return stringify(value, ...(rest as []));
      }) as typeof JSON.stringify);
      try {
        const error = errorOf(await run([media("clip.mp4", "video/mp4", MP4)]));
        expect(posts()).toBe(0);
        expect(error.error).toContain("nothing was sent");
        expect(error.transient).toBeUndefined();
        expect(error.request_refusal).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    });
  });

  it("keeps native media out of the chars/4 estimate instead of counting its bytes as text", () => {
    const big = { ...media("clip.mp4", "video/mp4", MP4), size_bytes: 20 * 1024 * 1024 };
    const run = spec({ prompt: "p".repeat(400), attachments: [big] });
    expect(estimateFramingTokens(run)).toBe(
      estimateFramingTokens(spec({ prompt: "p".repeat(400) })),
    );
    const small = spec({
      prompt: "p".repeat(400),
      attachments: [media("clip.mp4", "video/mp4", MP4)],
    });
    expect(estimateMessageTokens(rawApiMessages(small, "openrouter"))).toBe(100);
  });
});
