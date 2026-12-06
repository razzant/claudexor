import released from "../../schema/fixtures/deferred-message-detail-6.6.3.schema.json" with { type: "json" };
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Ajv } from "ajv";
import addFormatsModule from "ajv-formats";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("@claudexor/schema", () => import("../../schema/src/index.js"));
vi.mock("./daemon-run.js", () => ({
  connectDaemonIfRunning: vi.fn(),
  ensureDaemon: vi.fn(),
  enqueueAndAwait: vi.fn(),
}));
vi.mock("./live.js", async (original) => ({
  ...(await original<object>()),
  controlApiFetch: vi.fn(),
}));
import {
  CONTROL_CAPTURE_PROVENANCE_HEADER,
  CapturedRunStart,
  DeferredMessageDetail,
} from "@claudexor/schema";
import { handleDeferredMessageRoute } from "../../control-api/src/deferred-message-routes.js";
import { connectDaemonIfRunning } from "./daemon-run.js";
import { controlApiFetch } from "./live.js";
import { deferredMessageQuery } from "./mcp-deferred-message.js";

afterEach(() => vi.resetAllMocks());

// Exact released JSON Schema blob: the reader a published 6.6.3 MCP applies.
// v6.6.3:packages/schema/generated/DeferredMessageDetail.schema.json, Git blob 0888061c308980ccf28a7ff2c5bbe8026260dd45.
function releasedReader() {
  const ajv = new Ajv({ strict: false });
  const addFormats =
    addFormatsModule.default ?? (addFormatsModule as unknown as typeof addFormatsModule.default);
  addFormats(ajv);
  return ajv.compile(released);
}

// A Cursor family lane inherited from the predecessor, a Codex level set on the draft.
function draft(provenance: boolean, start: Record<string, unknown> = {}) {
  return {
    draftId: "draft-1",
    revision: 2,
    state: "waiting" as const,
    predecessorJobId: "job-1",
    predecessorRunId: "run-1",
    predecessorResult: "/v2/runs/run-1",
    hold: null,
    dispatchedRevision: null,
    successorJobId: null,
    successorRunId: null,
    prompt: "verify",
    attachments: [],
    capturedStart: CapturedRunStart.parse({
      mode: "ask",
      harnesses: ["cursor", "codex"],
      models: { cursor: "family/grok-4.7", codex: "gpt-6.2" },
      efforts: { cursor: "high", codex: "low" },
      continueFrom: "run-1",
      ...(provenance ? { inheritedEfforts: ["cursor"] } : {}),
      ...start,
    }),
    capturedAt: "2026-12-06T12:00:00.000Z",
  };
}

/** The production route over a daemon that holds `detail`. */
async function routeGet(detail: unknown, headers: Record<string, string> = {}) {
  const req = new IncomingMessage(new Socket());
  req.headers = headers;
  const res = new ServerResponse(req);
  let sent: { status: number; body: Record<string, unknown> } | undefined;
  await handleDeferredMessageRoute(
    {
      daemon: { deferredMessageRead: async () => detail } as never,
      readBody: async () => ({}),
      json: (_res, status, body) => {
        sent = { status, body: JSON.parse(JSON.stringify(body)) };
      },
      requestError: (_res, error) => {
        throw error;
      },
    },
    "GET",
    "/runs/next-message/draft-1",
    req,
    res,
  );
  return { ...sent!, vary: res.getHeader("Vary") };
}

/** The updated MCP read through `daemon`: what it sends is what the route sees. */
function connectedTo(daemon: (headers: Record<string, string>) => Promise<unknown>) {
  vi.mocked(connectDaemonIfRunning).mockResolvedValue({
    addr: { baseUrl: "http://fixture", token: "fixture" },
  } as never);
  vi.mocked(controlApiFetch).mockImplementation(async (_addr, _path, init) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = await daemon(headers);
    return { ok: true, status: 200, json: async () => body } as never;
  });
}

it("serves the released shape by default and capture provenance only on opt-in", async () => {
  const reads = releasedReader();
  const plain = await routeGet(draft(true));
  expect(plain.status).toBe(200);
  expect(plain.body["capturedStart"]).not.toHaveProperty("inheritedEfforts");
  expect(reads(plain.body), JSON.stringify(reads.errors)).toBe(true);
  expect(String(plain.vary)).toContain(CONTROL_CAPTURE_PROVENANCE_HEADER);

  const optedIn = await routeGet(draft(true), { [CONTROL_CAPTURE_PROVENANCE_HEADER]: "1" });
  expect(optedIn.body["capturedStart"]).toMatchObject({ inheritedEfforts: ["cursor"] });
  expect(DeferredMessageDetail.parse(optedIn.body).capturedStart?.inheritedEfforts).toEqual([
    "cursor",
  ]);
  // Why it is opt-in: the released reader refuses the same body with the field.
  expect(reads(optedIn.body)).toBe(false);
  expect(reads.errors?.[0]).toMatchObject({ instancePath: "/capturedStart" });
});

it("the updated MCP reads origins from the opt-in, and an older daemon's body as captured", async () => {
  connectedTo((headers) => routeGet(draft(true), headers).then(({ body }) => body));
  const current = await deferredMessageQuery({ mode: "__next_message_read", draftId: "draft-1" });
  expect(vi.mocked(controlApiFetch).mock.calls[0]?.[2]?.headers).toMatchObject({
    [CONTROL_CAPTURE_PROVENANCE_HEADER]: "1",
  });
  expect("controls" in current && current.controls?.inherited["efforts"]).toEqual({
    cursor: "high",
  });
  expect("controls" in current && current.controls?.resolved["efforts"]).toEqual({ codex: "low" });

  // A daemon without the opt-in records no provenance: nothing is guessed.
  vi.resetAllMocks();
  connectedTo(async () => JSON.parse(JSON.stringify(draft(false))));
  const older = await deferredMessageQuery({ mode: "__next_message_read", draftId: "draft-1" });
  expect("controls" in older && older.controls?.inherited).not.toHaveProperty("efforts");
  expect("controls" in older && older.controls?.resolved["efforts"]).toEqual({
    cursor: "high",
    codex: "low",
  });
});

// A strict predecessor's route as a Continue captures it (#804): one Cursor family
// lane with its inherited level, and a run-wide effort set on the draft.
const strictRoute = (strictModel: boolean) => ({
  harnesses: ["cursor"],
  models: { cursor: "family/grok-4.7" },
  efforts: { cursor: "high" },
  effort: "low",
  strictModel,
});

it.each([true, false])(
  "a draft captured with strictModel:%s keeps the released shape by default",
  async (strictModel) => {
    const reads = releasedReader();
    const plain = await routeGet(draft(true, strictRoute(strictModel)));
    expect(plain.body["capturedStart"]).not.toHaveProperty("strictModel");
    expect(plain.body["capturedStart"]).not.toHaveProperty("inheritedEfforts");
    expect(reads(plain.body), JSON.stringify(reads.errors)).toBe(true);

    const optedIn = await routeGet(draft(true, strictRoute(strictModel)), {
      [CONTROL_CAPTURE_PROVENANCE_HEADER]: "1",
    });
    expect(DeferredMessageDetail.parse(optedIn.body).capturedStart).toMatchObject({
      strictModel,
      inheritedEfforts: ["cursor"],
    });
    // The released reader refuses strictModel itself, not only the provenance.
    const strictOnly = await routeGet(draft(false, strictRoute(strictModel)), {
      [CONTROL_CAPTURE_PROVENANCE_HEADER]: "1",
    });
    expect(reads(strictOnly.body)).toBe(false);
    expect(reads.errors?.[0]).toMatchObject({
      instancePath: "/capturedStart",
      params: { additionalProperty: "strictModel" },
    });
  },
);

it("the updated MCP sees a strict draft's protection and both effort origins", async () => {
  connectedTo((headers) =>
    routeGet(draft(true, strictRoute(true)), headers).then(({ body }) => body),
  );
  const read = await deferredMessageQuery({ mode: "__next_message_read", draftId: "draft-1" });
  expect("controls" in read && read.controls?.inherited).toMatchObject({
    strictModel: true,
    models: { cursor: "family/grok-4.7" },
    efforts: { cursor: "high" },
  });
  expect("controls" in read && read.controls?.resolved).toMatchObject({ effort: "low" });
  expect("controls" in read && read.controls?.resolved).not.toHaveProperty("efforts");
});
