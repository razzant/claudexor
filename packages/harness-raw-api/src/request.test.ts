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
  estimateFramingTokens,
  estimateMessageTokens,
  rawApiMessages,
  unsupportedRawApiAttachment,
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

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
function image(): HarnessRunSpec["attachments"][number] {
  const dir = mkdtempSync(join(tmpdir(), "claudexor-raw-image-"));
  dirs.push(dir);
  const bytes = png;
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
    const router = fakeRouter({
      data: [
        { id: "vendor/other", context_length: 8192, top_provider: { max_completion_tokens: 1024 } },
        row,
      ],
    });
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
      outputAllowance: 4096,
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
        outputAllowance: 16_384,
        outputAllowanceSource: "default",
      });
    // A failed gate read hands no rows.
    const down = fakeRouter(new Response("down", { status: 503 }));
    expect(
      adapter.rawRequestCapacity!(
        spec({ intent: "implement", model_hint: "vendor/small" }),
        await gateRows(adapter),
      ),
    ).toMatchObject({
      contextWindow: null,
      outputAllowance: 16_384,
      outputAllowanceSource: "default",
    });
    expect(down.gets()).toHaveLength(1);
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
    // The documented estimate is 1 token per 4 characters and 1,600 per image.
    const base = estimateFramingTokens(bare);
    expect(base).toBeGreaterThan(1);
    expect(estimateFramingTokens({ ...bare, prompt: "x".repeat(401) }) - base).toBe(100);
    expect(estimateFramingTokens({ ...bare, instructions: rich.instructions }) - base).toBe(100);
    expect(estimateFramingTokens({ ...bare, attachments: rich.attachments }) - base).toBe(1_600);
    expect(estimateFramingTokens(rich) - base).toBe(1_700);
    const withPacket = { ...rich, raw_context_packet: packet(budget()) };
    const packetTokens = Math.ceil(JSON.stringify(withPacket.raw_context_packet).length / 4);
    const messages = rawApiMessages(withPacket);
    expect(messages[0]).toEqual({ role: "system", content: "i".repeat(400) });
    const [user] = messages[1]!.content as Array<{ text: string }>;
    const wire = user!.text;
    const packetText = JSON.stringify(withPacket.raw_context_packet);
    expect(wire.startsWith("x\n")).toBe(true);
    expect(wire.endsWith(packetText)).toBe(true);
    expect(base).toBe(Math.ceil((wire.length - packetText.length) / 4));
    expect(estimateMessageTokens(messages)).toBe(100 + Math.ceil(wire.length / 4) + 1_600);
    expect(estimateMessageTokens(messages)).toBeLessThanOrEqual(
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
    const send = async (details: NonNullable<RawContextPacket["budget"]>) => {
      const before = router.fetchMock.mock.calls.length;
      const events: HarnessEvent[] = [];
      for await (const event of createRawApiAdapter(ROUTER).run(
        spec({
          intent: "implement",
          model_hint: "vendor/small",
          raw_context_packet: packet(details),
        }),
      )) {
        if (event.type === "status") {
          expect(router.fetchMock).toHaveBeenCalledTimes(before);
          events.push(event);
        }
      }
      expect(events).toHaveLength(1);
      expect(router.fetchMock.mock.calls.slice(before).map(([, init]) => init?.method)).toEqual([
        "POST",
      ]);
      expect(router.posts).toHaveLength(before + 1);
      const sized = events[0]!;
      const tokens = Math.ceil(router.posts[before]!.messages[0].content.length / 4);
      expect(sized.raw_context).toEqual({
        model: "vendor/small",
        estimated_request_tokens: tokens,
        budget: details,
      });
      expect(HarnessEvent.parse(sized).raw_context).toEqual(sized.raw_context);
      expect(sized.text).toContain(`estimated at ${tokens} tokens`);
      return sized.text;
    };
    const status = await send(budget());
    expect(status).toMatch(
      /^raw context sized for "vendor\/small": request estimated at \d+ tokens \(chars\/4\) with 1000 reserved for the answer, within its 100000-token context window; 2 optional file\(s\) omitted for the budget are listed in the packet omissions; mandatory files included complete: a\.txt$/,
    );
    const unknown = await send(
      budget({
        basis: "assumed_ceiling",
        context_window: null,
        selection_limit_tokens: 200_000,
        omitted_for_budget: 0,
        mandatory_paths: [],
      }),
    );
    expect(unknown).toMatch(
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

  const imagePart = {
    type: "image_url",
    image_url: { url: `data:image/png;base64,${png.toString("base64")}` },
  };
  const warning = (model: string) =>
    `the model catalog does not list image input for "${model}" (input modalities: text); the image is sent unchanged and the provider decides`;
  it.each([
    [
      "text only",
      "vendor/text",
      { data: [{ id: "vendor/text", architecture: { input_modalities: ["text"] } }] },
      [warning("vendor/text")],
    ],
    [
      "image listed",
      "vendor/m",
      { data: [{ id: "vendor/m", architecture: { input_modalities: ["text", "image"] } }] },
      [],
    ],
    ["unknown", "vendor/m", { data: [{ id: "vendor/m" }] }, []],
    ["unread", "vendor/m", new Response("down", { status: 500 }), []],
  ] as const)(
    "sends the same image and reports only a known mismatch (%s)",
    async (_, model_hint, catalog, expected) => {
      const router = fakeRouter(catalog);
      const events = await collect(
        createRawApiAdapter(ROUTER).run(spec({ model_hint, attachments: [image()] })),
      );
      expect(disclosure(events)).toEqual(expected);
      expect(router.fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST"]);
      expect(router.posts).toHaveLength(1);
      expect(router.posts[0]?.messages[0].content).toEqual([
        { type: "text", text: "describe it" },
        imagePart,
      ]);
      expect(events.some((event) => event.type === "error")).toBe(false);
    },
  );

  it("judges the adapter default model and a routing variant by their own listed rows", async () => {
    const router = fakeRouter({
      data: [
        { id: "vendor/default", architecture: { input_modalities: ["text"] } },
        { id: "vendor/vision", architecture: { input_modalities: ["image", "text"] } },
      ],
    });
    const adapter = createRawApiAdapter(ROUTER);
    for (const [model_hint, expected] of [
      [null, [warning("vendor/default")]],
      ["vendor/vision:nitro", []],
      ["vendor/default:nitro", [warning("vendor/default:nitro")]],
    ] as const) {
      const before = router.posts.length;
      const events = await collect(adapter.run(spec({ model_hint, attachments: [image()] })));
      expect(disclosure(events)).toEqual(expected);
      expect(router.posts.slice(before)).toMatchObject([{ model: model_hint ?? "vendor/default" }]);
    }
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
    expect(disclosure(listed)).toEqual([warning("vendor/text")]);
    expect(router.posts).toHaveLength(1);
    expect(router.posts[0]?.messages[0].content[1]).toEqual(imagePart);
    // A failed gate read stays unknown: nothing is said and the image is still sent.
    const failure = { cause: "http_status" as const, httpStatus: 503, detail: "down" };
    const unread = await collect(
      adapter.run(withDispatchModelCatalog(run, { status: "unavailable", failure })),
    );
    expect(disclosure(unread)).toEqual([]);
    expect(router.gets()).toHaveLength(0);
    expect(router.posts).toHaveLength(2);
    expect(router.posts[1]?.messages[0].content[1]).toEqual(imagePart);
  });

  it.each(["vendor/text", "vendor/a:nitro"])(
    "sends %s unchanged without reading the catalog when no image is attached",
    async (model) => {
      const router = fakeRouter({
        data: [
          { id: "vendor/text", architecture: { input_modalities: ["text"] } },
          { id: "vendor/a" },
        ],
      });
      await collect(createRawApiAdapter(ROUTER).run(spec({ model_hint: model })));
      expect(router.fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["POST"]);
      expect(router.posts).toMatchObject([{ model }]);
    },
  );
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

describe("native media at OpenAI's Chat Completions endpoint", () => {
  it.each([
    [undefined, null],
    [["text"], null],
    [["image"], null],
    [["file"], true],
  ] as const)(
    "sends the unchanged inline PDF and PNG with catalog input %j",
    async (input, listed) => {
      vi.stubEnv("CLAUDEXOR_RAWAPI_BASE_URL", undefined);
      vi.stubEnv("CLAUDEXOR_RAWAPI_KEY", undefined);
      vi.stubEnv("OPENAI_API_KEY", "openai-synthetic");
      const adapter = createRawApiAdapter();
      const router = fakeRouter({
        data: [{ id: "vision-fixture", architecture: { input_modalities: input } }],
      });
      const classes = (await adapter.discover()).capability_profile?.attachment_inputs ?? [];
      expect(classes.slice(2).map((c) => c.mime_types)).toEqual([
        ["audio/wav", "audio/wave", "audio/x-wav", "audio/vnd.wave", "audio/mpeg", "audio/mp3"],
        ["application/pdf"],
      ]);
      expect(classes[3]).toMatchObject({ max_total_bytes: 50_000_000 });
      expect(classes[2]).not.toHaveProperty("max_total_bytes");
      const events = await collect(
        adapter.run(
          spec({
            model_hint: "vision-fixture",
            attachments: [image(), media("scan.pdf", "application/pdf", PDF)],
          }),
        ),
      );
      expect(events.filter((event) => event.type === "error")).toEqual([]);
      expect(router.posts).toEqual([
        {
          model: "vision-fixture",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "describe it" },
                {
                  type: "image_url",
                  image_url: { url: `data:image/png;base64,${png.toString("base64")}` },
                },
                {
                  type: "file",
                  file: {
                    filename: "scan.pdf",
                    file_data: `data:application/pdf;base64,${PDF.toString("base64")}`,
                  },
                },
              ],
            },
          ],
        },
      ]);
      expect(
        router.fetchMock.mock.calls.map(([url, init]) => [
          url,
          init?.method,
          new Headers(init?.headers).get("authorization"),
        ]),
      ).toEqual([
        ["https://api.openai.com/v1/models", "GET", "Bearer openai-synthetic"],
        ["https://api.openai.com/v1/chat/completions", "POST", "Bearer openai-synthetic"],
      ]);
      expect(router.fetchMock.mock.calls[1]?.[1]?.redirect).toBe("manual");
      const prepared = events.find((e) => e.payload?.["native_media_prepared"]);
      expect(prepared?.payload?.["native_media_prepared"]).toMatchObject([
        { media_class: "pdf", catalog_lists_modality: listed },
      ]);
      expect(prepared?.text).not.toContain("lists no image input");
    },
  );

  it.each([
    ["audio/vnd.wave", "wav"],
    ["audio/mpeg", "mp3"],
  ])(
    "sends %s as %s with the Chat input_audio form and ordinary text output",
    async (mime, format) => {
      const router = fakeRouter({ data: [{ id: "gpt-audio-1.5" }] });
      const events = await collect(
        createRawApiAdapter({
          baseUrl: "https://api.openai.com/v1/",
          keyEnv: "ROUTER_KEY",
        }).run(
          spec({ model_hint: "gpt-audio-1.5", attachments: [media(`tone.${format}`, mime, OGG)] }),
        ),
      );
      expect(events.filter((e) => e.type === "error")).toEqual([]);
      expect(router.posts).toEqual([
        {
          model: "gpt-audio-1.5",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "describe it" },
                { type: "input_audio", input_audio: { data: OGG.toString("base64"), format } },
              ],
            },
          ],
        },
      ]);
    },
  );

  it("refuses unsupported formats and excess combined PDF bytes before reading or sending", async () => {
    const router = fakeRouter({ data: [] });
    // Only metadata is consulted: none of these declared sizes match the fixture's bytes.
    const pdf = { ...media("scan.pdf", "application/pdf", PDF), size_bytes: 20_000_000 };
    const pdfs = [pdf, pdf, { ...pdf, size_bytes: 10_000_000 }];
    expect(unsupportedRawApiAttachment({ attachments: pdfs }, "openai", "raw-api")).toBeNull();
    const oversized = [pdf, pdf, { ...pdf, size_bytes: 10_000_001 }];
    expect(
      unsupportedRawApiAttachment({ attachments: oversized }, "openrouter", "openrouter"),
    ).toBeNull();
    const unsupported = [
      [media("voice.ogg", "audio/ogg", OGG)],
      [media("clip.mp4", "video/mp4", MP4)],
      oversized,
    ];
    const adapter = createRawApiAdapter({
      baseUrl: "https://api.openai.com/v1",
      keyEnv: "ROUTER_KEY",
    });
    for (const attachments of unsupported) {
      const events = await collect(adapter.run(spec({ model_hint: "fixture", attachments })));
      expect(events.map((e) => e.type)).toEqual(["error", "completed"]);
      expect(HarnessEvent.parse(events[0]).request_refusal).toEqual({
        kind: "native_attachment_unavailable",
        source: "raw_api",
        reason: "invalid_input",
      });
      expect(events[0]?.error).toContain(
        attachments === oversized
          ? "50000001 bytes of PDFs together (50 MB limit)"
          : "nothing was sent",
      );
    }
    expect(router.fetchMock).not.toHaveBeenCalled();
  });

  it("does not infer a media wire for a configured relay from its model's catalog", async () => {
    const router = fakeRouter({
      data: [{ id: "fixture", input_modalities: ["image", "audio", "file"] }],
    });
    vi.stubEnv("CLAUDEXOR_RAWAPI_BASE_URL", "https://api.openai.com.relay.test/v1");
    const adapter = createRawApiAdapter({ keyEnv: "ROUTER_KEY" });
    expect((await adapter.discover()).capability_profile?.attachment_inputs).toHaveLength(2);
    const events = await collect(
      adapter.run(
        spec({
          model_hint: "fixture",
          attachments: [media("scan.pdf", "application/pdf", PDF)],
        }),
      ),
    );
    expect(events.find((e) => e.type === "error")?.error).toContain("nothing was sent");
    expect(router.fetchMock).not.toHaveBeenCalled();
  });
});

describe("native media on the OpenRouter wire", () => {
  const statuses = (events: HarnessEvent[]) => events.filter((event) => event.type === "status");
  const userParts = (post: Record<string, any> | undefined) =>
    post?.messages.at(-1).content as Array<Record<string, any>>;

  it.each([
    ["clip.mp4", "video/mp4", "video/mp4", true],
    ["cut.mov", "video/quicktime", "video/mov", null],
  ] as const)(
    "sends %s from %s as %s with the original bytes",
    async (name, mime, wire, listed) => {
      const router = fakeRouter({
        data: listed
          ? [
              {
                id: "google/gemini",
                architecture: { input_modalities: ["text", "image", "video", "audio", "file"] },
              },
            ]
          : [],
      });
      const clip = media(name, mime, MP4);
      const events = await collect(
        createRawApiAdapter(MEDIA_ROUTER).run(
          spec({ model_hint: "google/gemini", attachments: [clip] }),
        ),
      );
      expect(events.filter((event) => event.type === "error")).toEqual([]);
      expect(router.posts).toHaveLength(1);
      const parts = userParts(router.posts[0]);
      expect(parts.map((part) => part.type)).toEqual(["text", "video_url"]);
      expect(parts[1]!.video_url.url).toBe(`data:${wire};base64,${MP4.toString("base64")}`);
      // No PDF, no plugin: a video request names only model and messages.
      expect(Object.keys(router.posts[0]!).sort()).toEqual(["messages", "model"]);
      const status = statuses(events).find((event) => event.payload?.["native_media_prepared"]);
      expect(status?.text).toContain(`${name} (${mime}, 15 bytes, video)`);
      expect(status?.text).toContain("prepared for this request before sending");
      expect(status?.text).toContain("excluded from the chars/4 estimate");
      expect(status?.text).not.toMatch(/\bsent natively\b/);
      expect(status?.text).not.toContain("catalog lists no");
      expect(status?.payload?.["native_media_prepared"]).toEqual([
        {
          resource_id: `res-${name}`,
          mime,
          size_bytes: MP4.length,
          sha256: clip.sha256,
          media_class: "video",
          catalog_lists_modality: listed,
        },
      ]);
    },
  );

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
    expect(router.posts).toHaveLength(1);
    expect(userParts(router.posts[0])).toMatchObject([
      { type: "text" },
      { type: "video_url", video_url: { url: `data:video/mp4;base64,${MP4.toString("base64")}` } },
      { type: "input_audio", input_audio: { data: OGG.toString("base64"), format: "ogg" } },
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
    const attempts: (string | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "GET") return new Response(JSON.stringify({ data: [] }));
        attempts.push(init?.method);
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
    const events: HarnessEvent[] = [];
    for await (const event of createRawApiAdapter(MEDIA_ROUTER).run(
      spec({ model_hint: "google/gemini", attachments: [media("clip.mp4", "video/mp4", MP4)] }),
    )) {
      if (event.payload?.["native_media_prepared"]) expect(attempts).toEqual([]);
      events.push(event);
    }
    expect(attempts).toEqual(["POST"]);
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
    expect(error).not.toContain("sk-env");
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
    expect(router.fetchMock).not.toHaveBeenCalled();
    expect(events.find((event) => event.type === "error")?.error).toContain(
      "attachment bytes no longer match resource res-clip.mp4",
    );
    expect(events.at(-1)?.type).toBe("completed");
  });

  it("declares the media classes only on the media wire and keeps images and text unchanged", async () => {
    const plain = (await createRawApiAdapter(ROUTER).discover()).capability_profile
      ?.attachment_inputs;
    const withMedia = (await createRawApiAdapter(MEDIA_ROUTER).discover()).capability_profile
      ?.attachment_inputs;
    expect(plain?.map((c) => c.transport)).toEqual(["base64_inline", "text_inline"]);
    expect(plain?.map((c) => [...c.mime_types].sort())).toEqual([
      ["image/gif", "image/jpeg", "image/png", "image/webp"],
      ["application/json", "text/markdown", "text/plain"],
    ]);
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

  describe("a media request whose outcome is unknown is never re-sent automatically", () => {
    /** The catalog answers; the POST fails as `fail` says, after `fetch` was called. */
    function failingPost(fail: (init: RequestInit) => Promise<Response>) {
      const fetchMock = vi.fn(async (_url: string, init: RequestInit = {}) =>
        init.method === "GET" ? Response.json({ data: [] }) : fail(init),
      );
      vi.stubGlobal("fetch", fetchMock);
      return () => fetchMock.mock.calls.filter((c) => c[1]?.method === "POST").length;
    }
    const run = (attachments: HarnessRunSpec["attachments"], providerUsageCostUnit?: "usd") =>
      collect(
        createRawApiAdapter({ ...MEDIA_ROUTER, providerUsageCostUnit }).run(
          spec({ model_hint: "google/gemini", attachments }),
        ),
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
      "HTTP %i after reading the media POST yields delivery_unknown without retry",
      async (status) => {
        let body: unknown;
        const posts = failingPost(async ({ body: sent }) => {
          body = await new Response(sent).json();
          return new Response("upstream", { status });
        });
        const error = errorOf(await run([media("clip.mp4", "video/mp4", MP4)]));
        expect(posts()).toBe(1);
        expect(body).toMatchObject({
          messages: [
            {
              content: [
                { type: "text" },
                {
                  type: "video_url",
                  video_url: { url: `data:video/mp4;base64,${MP4.toString("base64")}` },
                },
              ],
            },
          ],
        });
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
      const mediaPosts = failingPost(() => Promise.reject(connectionError("ECONNREFUSED")));
      const refused = errorOf(await run([media("clip.mp4", "video/mp4", MP4)]));
      expect(mediaPosts()).toBe(1);
      expect(refused.request_refusal).toBeUndefined();
      expect(refused.transient?.kind).toBe("network");

      const textPosts = failingPost(() =>
        Promise.reject(new DOMException("timed out", "TimeoutError")),
      );
      const text = errorOf(await run([]));
      expect(textPosts()).toBe(1);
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

    it.each([
      ["timeout", undefined],
      ["rate_limit_exceeded", undefined],
      ["timeout", "usd"],
      ["rate_limit_exceeded", "usd"],
    ] as const)(
      "keeps the typed media refusal and known usage for HTTP 200 %s (cost unit %s)",
      async (errorType, unit) => {
        const posts = failingPost(answered(failedChoice(errorType)));
        const events = await run([media("clip.mp4", "video/mp4", MP4)], unit);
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
        expect(
          events.filter((event) => event.type === "usage").map((event) => event.usage),
        ).toStrictEqual([
          unit === "usd"
            ? { input_tokens: 900, output_tokens: 3, cost_usd: 0.42 }
            : { input_tokens: 900, output_tokens: 3 },
        ]);
      },
    );

    it("keeps a provider error inside HTTP 200 on a text request retryable as before", async () => {
      failingPost(answered(failedChoice("timeout")));
      const text = errorOf(await run([]));
      expect(text.request_refusal).toBeUndefined();
      expect(text.transient?.kind).toBe("timeout");
    });

    it.each([
      ["no choices", [], null],
      ["an empty choice", [{}], null],
      ["a choice with only a finish reason", [{ finish_reason: "stop" }], "stop"],
      ["a null message", [{ message: null, finish_reason: "stop" }], "stop"],
      ["a message that is no object", [{ message: "hi" }], null],
    ] as const)(
      "%s is no answer: on media one POST, delivery_unknown with its evidence and usage; text retries",
      async (_label, choices, finishReason) => {
        const missing = choices.length === 0;
        const body = missing
          ? { model: "vendor/served", choices }
          : { model: "vendor/served", choices, usage: { prompt_tokens: 900 } };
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
        const reason = missing
          ? "the HTTP 200 answer carried no choice"
          : "the HTTP 200 answer's first choice carried no message";
        expect(error.error).toContain(reason);
        expect(error.payload).toEqual(finishReason ? { finish_reason: finishReason } : undefined);
        const usage = events.find((event) => event.type === "usage");
        expect(usage?.observed_model).toBe("vendor/served");
        expect(usage?.usage).toStrictEqual(missing ? {} : { input_tokens: 900 });

        const textPosts = failingPost(answered(missing ? { choices: [] } : body));
        const text = errorOf(await run([]));
        expect(textPosts()).toBe(1);
        expect(text.error).toContain(reason);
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
      for (const [code, body] of [
        [503, { error: { code: 503, message: "no provider available" } }],
        [503, { choices: [{}], error: { code: 503, message: "no provider" } }],
        [502, { choices: [{ error: { code: 502, message: "choice failed" } }] }],
      ] as const) {
        const posts = failingPost(answered(body));
        const failed = errorOf(await run([media("clip.mp4", "video/mp4", MP4)]));
        expect(posts()).toBe(1);
        expect(failed.request_refusal).toMatchObject({ reason: "provider_error" });
        expect(failed.payload).toMatchObject({ provider_error: { code } });
      }
    });

    it("publishes ordered text parts and rejects a role-only message with its usage", async () => {
      const attachments = [media("clip.mp4", "video/mp4", MP4)];
      for (const [start, refusal, end, finish_reason, expected] of [
        ["first ", "metadata", "second", undefined, "first second"],
        ["Here is ", "one part withheld", "the plan.", "stop", "Here is the plan."],
      ] as const) {
        const content = [
          { type: "text", text: start },
          { type: "refusal", refusal },
          { type: "text", text: end },
        ];
        failingPost(answered({ choices: [{ message: { content }, finish_reason }] }));
        const rich = await run(attachments);
        expect(rich.filter((event) => event.type === "message")).toMatchObject([
          { text: expected },
        ]);
        expect(rich.some((event) => event.final || event.type === "error")).toBe(false);
      }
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
        const events = await run(attachments, "usd");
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
        let signal: AbortSignal | null | undefined;
        let initiallyAborted: boolean | undefined;
        const posts = failingPost(async (init) => {
          signal = init.signal;
          initiallyAborted = signal?.aborted;
          cancel(controller);
          signal?.throwIfAborted();
          return new Response("request was not cancelled", { status: 500 });
        });
        const request = spec({
          model_hint: "google/gemini",
          attachments: [media("clip.mp4", "video/mp4", MP4)],
        });
        request.extra = { abortSignal: controller.signal };
        const events = await collect(createRawApiAdapter(MEDIA_ROUTER).run(request));
        expect(posts()).toBe(1);
        expect(initiallyAborted).toBe(false);
        expect(signal?.aborted).toBe(true);
        expect(signal?.reason).toBe(controller.signal.reason);
        const error = errorOf(events);
        expect(error.transient).toBeUndefined();
        expect(error.request_refusal).toMatchObject({ reason: "aborted" });
      },
    );

    it("refuses a body that cannot be built before anything is sent, without a retry signal", async () => {
      const posts = failingPost(answered(failedChoice("timeout")));
      const stringify = JSON.stringify;
      let attempted = false;
      const spy = vi.spyOn(JSON, "stringify").mockImplementation(((value: unknown, ...rest) => {
        // V8 refuses a string past its maximum length; no giant body is allocated here.
        if (value && typeof value === "object" && "messages" in value) {
          attempted = true;
          throw new RangeError("Invalid string length");
        }
        return stringify(value, ...(rest as []));
      }) as typeof JSON.stringify);
      try {
        const error = errorOf(await run([media("clip.mp4", "video/mp4", MP4)]));
        expect(attempted).toBe(true);
        expect(posts()).toBe(0);
        expect(error.error).toContain("request body could not be built (Invalid string length)");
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
