import releasedHistory from "../../schema/fixtures/thread-history-6.2.0.schema.json" with { type: "json" };
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { Ajv } from "ajv";
import addFormatsModule from "ajv-formats";
import { afterEach, expect, it, vi } from "vitest";
import { defaultClaudexorTools, serveClaudexorMcp, type RunnerFn } from "@claudexor/mcp-server";
import {
  CLAUDE_TURN_REPLIES_HEADER,
  CONTROL_CAPABILITIES_HEADER,
  CONTROL_CONTINUITY_DEGRADED_HEADER,
  CONTROL_ROUTE_RECEIPT_HEADER,
  CONTROL_THREAD_ATTACHMENTS_HEADER,
  ThreadHistoryPage,
  ThreadPromptPart,
  encodeThreadHistoryCursor,
  makeOutcomeFacts,
} from "@claudexor/schema";
import {
  handleThreadHistoryRoute,
  type ThreadHistoryServices,
} from "../../control-api/src/thread-history-routes.js";
import { parseArgs } from "./args.js";
import { mcpSurfaceRunner } from "./mcp-runner.js";
import { threadHistoryCommand } from "./thread-history.js";

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("./mcp-run-wait.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-run-wait.js")>()),
  connectForObservation: connect,
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  connect.mockReset();
});

// Exact released JSON Schema blob, not a projection of today's permissive reader.
// v6.2.0:packages/schema/generated/ThreadHistoryPage.schema.json, Git blob 092731140c00d528c627887ae2dd61848f4a67c6.
function releasedPageReader() {
  const ajv = new Ajv({ strict: false });
  const addFormats =
    addFormatsModule.default ?? (addFormatsModule as unknown as typeof addFormatsModule.default);
  addFormats(ajv);
  return ajv.compile(releasedHistory);
}

const threadId = "thread-wire";
const storeId = "0bc26d6d-cf0a-43e1-9f27-056a2515ac8f";
const epoch = "history-epoch";
const time = "2026-12-01T09:00:00.000Z";
const revision = { epoch: "6f1e2b4c-0d3a-4c5e-9f70-1a2b3c4d5e6f", sequence: 10 };
const cursor = encodeThreadHistoryCursor({
  version: 1,
  storeId,
  threadId,
  epoch,
  limit: 2,
  direction: "older",
  low: 1,
  high: 2,
  ceiling: 2,
});
const route = {
  requestedModel: "asked",
  submittedModel: "sent",
  adapterHandoff: true,
  observedModel: "reported",
  harnessId: "codex",
  verified: true,
};
const oldRoute = {
  requestedModel: "asked",
  observedModel: "first-try-only",
  harnessId: "codex",
  verified: true,
};
const unknownDecidingRoute = {
  requestedModel: "asked",
  observedModel: null,
  harnessId: null,
  verified: false,
};
// The released turn producer bound its harness, not its model, to the final attempt.
const finalHarnessOnly = { ...unknownDecidingRoute, harnessId: "codex" };
const oldKeysForCurrentRoute = {
  requestedModel: "asked",
  observedModel: "reported",
  harnessId: "codex",
  verified: true,
};

function page(
  kind: "new" | "old" | "old-with-head" = "new",
  reason: "host_cancelled" | "run_deadline_expired" = "host_cancelled",
) {
  const current = kind === "new";
  const outcomeFacts = makeOutcomeFacts("cancelled", { reason });
  const deadlineMessage = "Deadline reached";
  const messageBytes = Buffer.byteLength(deadlineMessage);
  const rowRoute = current ? route : oldRoute;
  const count = { value: null, coverage: "unavailable" };
  const baseRow = {
    threadId,
    revision,
    createdAt: time,
    prompt: "😀",
    promptInfo: { textBytes: 4, totalTextBytes: 4, truncated: false },
    primaryOutput: null,
    answeredByTurnId: null,
    answeredByPrompt: null,
    planAnswerComplete: true,
  };
  return ThreadHistoryPage.parse({
    storeId,
    threadId,
    epoch,
    revision,
    header: {
      thread: { id: threadId, createdAt: time, updatedAt: time, headRunId: "run-head" },
      latestTurnId: "turn-refused",
      latestOrdinal: 2,
      latestAdmission: null,
      headRun: {
        runId: "run-head",
        run: {
          state: current ? "cancelled" : "succeeded",
          ...(kind === "old" ? {} : { route: rowRoute }),
          ...(current ? { outcomeFacts } : {}),
        },
      },
      headRunStatus: "available",
      sessions: [],
      sessionsComplete: true,
    },
    turns: [
      {
        ...baseRow,
        id: "turn-retained",
        ordinal: 1,
        runId: "run-retained",
        runStatus: "available",
        primaryOutputStatus: "none",
        run: {
          state: "cancelled",
          route: rowRoute,
          toolCount: count,
          fileCount: count,
          applyEligibilityCoverage: "complete",
          operatorDecisionCoverage: "complete",
          unverifiedOperatorDecision: null,
          failureMessageInfo:
            reason === "run_deadline_expired"
              ? { textBytes: messageBytes, totalTextBytes: messageBytes, truncated: false }
              : null,
          ...(current ? { outcomeFacts } : {}),
          ...(reason === "run_deadline_expired"
            ? {
                failure: {
                  category: "cancelled",
                  phase: "queued",
                  code: reason,
                  safeMessage: deadlineMessage,
                },
              }
            : {}),
        },
      },
      {
        ...baseRow,
        id: "turn-refused",
        ordinal: 2,
        run: null,
        runStatus: "unbound",
        primaryOutputStatus: "none",
      },
    ],
    hasOlder: true,
    olderCursor: cursor,
    hasNewer: false,
    newerCursor: null,
    replayCursor: null,
    replayNextCursor: null,
    limitedBy: "turns",
  });
}

/** Real CLI headers, with a synthetic fetch: no live socket, provider or local daemon. */
function stubDaemon(
  current = true,
  readPage: ThreadHistoryServices["threadHistory"] = () => page(),
) {
  connect.mockResolvedValue({ addr: { baseUrl: "http://127.0.0.1:65432", token: "test" } });
  const reads = vi.fn(readPage);
  const prompt = ThreadPromptPart.parse({
    threadId,
    turnId: "turn-refused",
    text: "😀",
    offset: 0,
    nextOffset: 4,
    totalBytes: 8,
    sha256: "a".repeat(64),
  });
  const parts = vi.fn<ThreadHistoryServices["threadPromptPart"]>(() => prompt);
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (!current) return Response.json(page("old")); // daemon ignores the new header
    const req = new IncomingMessage(new Socket());
    req.url = url.pathname.slice(3) + url.search;
    req.headers = Object.fromEntries(new Headers(init.headers));
    const res = new ServerResponse(req);
    let response: Response | undefined;
    await handleThreadHistoryRoute(
      {
        threadHistoryReads: { threadHistory: reads, threadPromptPart: parts },
        json: (_res, status, body) => {
          response = Response.json(body, { status });
        },
        requestError: (_res, error) => {
          throw error;
        },
      },
      "GET",
      url.pathname.slice(3),
      req,
      res,
    );
    return response!;
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, reads, prompt, parts };
}

async function cli(...args: string[]) {
  const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    const code = await threadHistoryCommand(parseArgs(["thread", ...args, "--json"]), true);
    const chunks = write.mock.calls.map(([chunk]) =>
      typeof chunk === "string" ? Buffer.from(chunk) : chunk,
    );
    return { code, data: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } finally {
    write.mockRestore();
  }
}

async function mcp(
  runner: RunnerFn,
  args: Record<string, unknown>,
  name = "claudexor_thread_history",
) {
  vi.stubEnv("CLAUDEXOR_HOST_BINDING_VERSION", "");
  vi.stubEnv("CLAUDEXOR_PLUGIN_VERSION", "");
  const read = new PassThrough(),
    write = new PassThrough();
  const handle = serveClaudexorMcp({
    tools: defaultClaudexorTools(runner),
    transport: { read, write },
  });
  const lines = createInterface({ input: write });
  const results = lines[Symbol.asyncIterator]();
  const send = (v: Record<string, unknown>) =>
    read.write(`${JSON.stringify({ jsonrpc: "2.0", ...v })}\n`);
  const receive = async (id: number) => {
    for (;;) {
      const line = await results.next();
      if (line.done) throw new Error("MCP closed before reply");
      const value = JSON.parse(line.value);
      if (value.id === id) return value;
    }
  };
  try {
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "history-test", version: "1" },
      },
    });
    await receive(1);
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/call", params: { name, arguments: args } });
    return await receive(2);
  } finally {
    await handle.close();
    lines.close();
  }
}

function mcpPage(reply: Awaited<ReturnType<typeof mcp>>): ThreadHistoryPage {
  expect(reply.error).toBeUndefined();
  expect(reply.result.isError).not.toBe(true);
  expect(JSON.parse(reply.result.content[0].text)).toEqual(reply.result.structuredContent);
  return reply.result.structuredContent;
}

it("CLI history keeps the released route fields by default and opts into head and turn receipts", async () => {
  const validate = releasedPageReader();
  const f = stubDaemon();
  const args = [
    "history",
    threadId,
    "--limit=2",
    `--cursor=${cursor}`,
    `--expected-store-id=${storeId}`,
  ];
  const { code, data } = await cli(...args);
  expect(code).toBe(0);
  expect(validate(data), JSON.stringify(validate.errors)).toBe(true);
  expect(data.header.headRun.run).not.toHaveProperty("route");
  expect(data.turns[0].run.route).toEqual(oldKeysForCurrentRoute);
  expect(data.turns[0].run.outcomeFacts.reason).toBe("host_cancelled");
  const enriched = (await cli(...args, "--include-route-receipt")).data;
  expect(validate(enriched)).toBe(false);
  expect(enriched.header.headRun.run.route).toEqual(route);
  expect(enriched.turns[0].run.route).toEqual(route);
  expect(enriched.turns[1].run).toBeNull();
  expect(enriched.olderCursor).toBe(cursor);
  expect(f.reads).toHaveBeenLastCalledWith(
    { threadId, limit: 2, cursor, expectedStoreId: storeId },
    false,
    false,
  );
  expect(new Headers(f.fetch.mock.calls[1]![1].headers).get(CONTROL_ROUTE_RECEIPT_HEADER)).toBe(
    "1",
  );
  const httpDefault = await f.fetch(
    `http://127.0.0.1:65432/v2/threads/${threadId}/history?limit=2`,
    {},
  );
  const legacyHttp = await httpDefault.json();
  expect(validate(legacyHttp), JSON.stringify(validate.errors)).toBe(true);
  expect(legacyHttp).toHaveProperty("header.headRun.run.state", "cancelled");
  expect(legacyHttp).not.toHaveProperty("header.headRun.run.route");
});

it("keeps released CLI and MCP wire shapes unless CLI explicitly requests attachments", async () => {
  const validate = releasedPageReader();
  const legacy = page();
  const attachments = [
    { kind: "file" as const, mime: "audio/wav", name: "clip.wav", sizeBytes: 4 },
  ];
  const enriched = {
    ...legacy,
    turns: legacy.turns.map((turn) => ({
      ...turn,
      attachments,
      run: turn.run ? { ...turn.run, agyUnconfirmedAttachmentReadCount: 2 } : null,
    })),
  };
  const f = stubDaemon(true, (_input, _replies, include) => (include ? enriched : legacy));
  const bare = await cli("history", threadId, "--limit=2");
  expect(bare.code).toBe(0);
  expect(validate(bare.data), JSON.stringify(validate.errors)).toBe(true);
  const explicit = await cli("history", threadId, "--limit=2", "--include-attachments");
  expect(explicit.code).toBe(0);
  expect(
    explicit.data.turns.map((turn: ThreadHistoryPage["turns"][number]) => turn.attachments),
  ).toEqual([attachments, attachments]);
  expect(explicit.data.turns[0].run.agyUnconfirmedAttachmentReadCount).toBe(2);
  expect(explicit.data.header.headRun.run).not.toHaveProperty("agyUnconfirmedAttachmentReadCount");
  expect(explicit.data.olderCursor).toBe(bare.data.olderCursor);
  expect(
    new Headers(f.fetch.mock.calls[1]![1].headers).get(CONTROL_THREAD_ATTACHMENTS_HEADER),
  ).toBe("1");
  for (const runner of [mcpSurfaceRunner(), async () => enriched]) {
    const result = mcpPage(await mcp(runner, { threadId, limit: 2 }));
    expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
    expect(result.turns.every((turn) => !Object.hasOwn(turn, "attachments"))).toBe(true);
    expect(result.turns[0]!.run).not.toHaveProperty("agyUnconfirmedAttachmentReadCount");
  }
  stubDaemon(false);
  const old = await cli("history", threadId, "--limit=2", "--include-attachments");
  expect(old.code).toBe(0);
  expect(old.data.turns[0]).not.toHaveProperty("attachments");
  expect(old.data.turns[0].run).not.toHaveProperty("agyUnconfirmedAttachmentReadCount");
});

it("MCP wire enforces route opt-in for both packaged and injected runners, in text and structuredContent", async () => {
  const validate = releasedPageReader();
  stubDaemon();
  const args = { threadId, limit: 2, cursor, expectedStoreId: storeId };
  const injected = vi.fn<RunnerFn>(async () => page());
  for (const runner of [mcpSurfaceRunner(), injected]) {
    for (const choice of [{}, { includeRouteReceipt: false }]) {
      const legacy = mcpPage(await mcp(runner, { ...args, ...choice }));
      expect(validate(legacy), JSON.stringify(validate.errors)).toBe(true);
      expect(legacy.header.headRun!.run).not.toHaveProperty("route");
      expect(legacy.turns[0]!.run!.route).toEqual(oldKeysForCurrentRoute);
    }
    const enriched = mcpPage(await mcp(runner, { ...args, includeRouteReceipt: true }));
    expect(enriched.header.headRun!.run.route).toEqual(route);
    expect(enriched.turns[0]!.run!.route).toEqual(route);
    expect(enriched.turns[1]!.run).toBeNull();
    expect(enriched.olderCursor).toBe(cursor);
  }
  const request = { mode: "__thread_history", ...args };
  expect(injected.mock.calls.map((c) => c[0])).toEqual([
    request,
    request,
    { ...request, includeRouteReceipt: true },
  ]);
});

it("preserves exact deadlines and supplied reply previews independently of route receipt opt-in", async () => {
  const modern = page("new", "run_deadline_expired");
  const replies = {
    rows: [
      {
        seq: 1,
        source: { attemptId: "a", sessionId: "s", afterStop: false },
        text: "saved reply",
        truncated: false,
      },
    ],
    partial: false,
  };
  const withReplies = {
    ...modern,
    turns: modern.turns.map((turn) =>
      turn.run ? { ...turn, run: { ...turn.run, claudeTurnReplies: replies } } : turn,
    ),
  };
  const f = stubDaemon(true, (_input, include) => (include ? withReplies : modern));
  const packagedRunner = mcpSurfaceRunner();
  for (const includeRouteReceipt of [false, true]) {
    const args = { threadId, limit: 2, includeRouteReceipt };
    const command = await cli(
      "history",
      threadId,
      "--limit=2",
      ...(includeRouteReceipt ? ["--include-route-receipt"] : []),
    );
    expect(command.code).toBe(0);
    const packaged = mcpPage(await mcp(packagedRunner, args));
    const injected = mcpPage(await mcp(async () => withReplies, args));
    for (const result of [command.data as ThreadHistoryPage, packaged, injected]) {
      expect(result.header.headRun!.run.outcomeFacts?.reason).toBe("run_deadline_expired");
      expect(result.turns[0]!.run!.outcomeFacts?.reason).toBe("run_deadline_expired");
      expect(result.turns[0]!.run!.failure?.code).toBe("run_deadline_expired");
    }
    expect(injected.turns[0]!.run!.claudeTurnReplies).toEqual(replies);
    expect(packaged.turns[0]!.run).not.toHaveProperty("claudeTurnReplies");
    expect(command.data.turns[0].run).not.toHaveProperty("claudeTurnReplies");
  }
  expect(f.fetch).toHaveBeenCalledTimes(4);
  for (const [, init] of f.fetch.mock.calls) {
    const headers = new Headers(init.headers);
    expect(headers.get(CONTROL_CAPABILITIES_HEADER)).toBe("1");
    expect(headers.get(CLAUDE_TURN_REPLIES_HEADER)).toBeNull();
  }
  const path = `http://127.0.0.1:65432/v2/threads/${threadId}/history?limit=2`;
  for (const header of [
    undefined,
    CONTROL_CAPABILITIES_HEADER,
    CLAUDE_TURN_REPLIES_HEADER,
    CONTROL_ROUTE_RECEIPT_HEADER,
  ]) {
    const res = await f.fetch(path, { headers: header === undefined ? {} : { [header]: "1" } });
    const result = ThreadHistoryPage.parse(await res.json());
    const exact = header === CONTROL_CAPABILITIES_HEADER;
    expect(result.header.headRun!.run.outcomeFacts?.reason).toBe(
      exact ? "run_deadline_expired" : "host_cancelled",
    );
    expect(result.turns[0]!.run!.failure?.code).toBe(exact ? "run_deadline_expired" : null);
    expect(result.header.headRun!.run.route).toEqual(
      header === CONTROL_ROUTE_RECEIPT_HEADER ? route : undefined,
    );
    expect(result.turns[0]!.run!.claudeTurnReplies).toEqual(
      header === CLAUDE_TURN_REPLIES_HEADER ? replies : undefined,
    );
  }
});

it("CLI and MCP history show that a turn ran without earlier messages; a read without that header keeps the released shape", async () => {
  const validate = releasedPageReader();
  const laneSwitchedFrom = { harness: "claude", profileId: "work" };
  const released = { kind: "fresh", packetTurns: 0, summarized: false, laneSwitchedFrom };
  const continuity = { ...released, degraded: true };
  const recorded = page();
  const untold = ThreadHistoryPage.parse({
    ...recorded,
    turns: recorded.turns.map((turn) => ({ ...turn, continuity })),
  });
  const f = stubDaemon(true, () => untold);
  const args = { threadId, limit: 2 };
  const command = await cli("history", threadId, "--limit=2");
  expect(command.code).toBe(0);
  const packaged = mcpPage(await mcp(mcpSurfaceRunner(), args));
  const injected = mcpPage(await mcp(async () => untold, args));
  for (const shown of [command.data as ThreadHistoryPage, packaged, injected])
    expect(shown.turns.map((turn) => turn.continuity)).toEqual([continuity, continuity]);
  expect(validate(command.data)).toBe(false); // the released page forbids the new key
  // The CLI and packaged MCP each ask with the header; the rest is what a released CLI sends.
  const requests = f.fetch.mock.calls.map(([, init]) => new Headers(init.headers));
  expect(requests.map((sent) => sent.get(CONTROL_CONTINUITY_DEGRADED_HEADER))).toEqual(["1", "1"]);
  const earlierCli = requests[0]!;
  earlierCli.delete(CONTROL_CONTINUITY_DEGRADED_HEADER);
  expect(earlierCli.get(CONTROL_CAPABILITIES_HEADER)).toBe("1");
  const read = async (headers: Record<string, string>) => {
    const url = `http://127.0.0.1:65432/v2/threads/${threadId}/history?limit=2`;
    const body = await (await f.fetch(url, { headers })).json();
    expect(ThreadHistoryPage.parse(body).turns.map((turn) => turn.continuity)).toEqual([
      released,
      released,
    ]);
    return body;
  };
  await read(Object.fromEntries(earlierCli));
  for (const body of [await read({}), await read({ [CONTROL_CAPABILITIES_HEADER]: "1" })])
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
});

it("old daemon observations cannot verify a final try at either history reader", async () => {
  const validate = releasedPageReader();
  stubDaemon(false);
  expect(validate(page("old")), JSON.stringify(validate.errors)).toBe(true);
  for (const mode of [[], ["--include-route-receipt"]]) {
    const result = (await cli("history", threadId, "--limit=2", ...mode)).data;
    expect(result.header.headRun.run).not.toHaveProperty("route");
    expect(result.turns[0].run.route).toEqual(finalHarnessOnly);
  }
  const args = { threadId, limit: 2, includeRouteReceipt: true };
  const packaged = mcpPage(await mcp(mcpSurfaceRunner(), args));
  expect(packaged.header.headRun!.run).not.toHaveProperty("route");
  expect(packaged.turns[0]!.run!.route).toEqual(finalHarnessOnly);
  const injected = mcpPage(await mcp(async () => page("old-with-head"), args));
  expect(injected.header.headRun!.run.route).toEqual(unknownDecidingRoute);
  expect(injected.turns[0]!.run!.route).toEqual(finalHarnessOnly);
  // A released Plan's final attempt made one native call, so its label is the answer's;
  // every other mode could retry. The head summary never gains that proof.
  const modes = ["plan", "agent", "ask", undefined] as const;
  for (const mode of modes) {
    const old = page("old-with-head");
    const turns = old.turns.map((t) => (t.run ? { ...t, run: { ...t.run, mode } } : t));
    const headRun = { ...old.header.headRun!, run: { ...old.header.headRun!.run, mode } };
    const header = { ...old.header, headRun };
    const read = mcpPage(await mcp(async () => ({ ...old, header, turns }), args));
    expect(read.turns[0]!.run!.route).toEqual(mode === "plan" ? oldRoute : finalHarnessOnly);
    expect(read.header.headRun!.run.route).toEqual(unknownDecidingRoute);
  }
});

it("history receipts do not alter prompt paging, runner bounds or the belt read refusal", async () => {
  const f = stubDaemon();
  const args = { threadId, turnId: "turn-refused", offset: 0, maxBytes: 4 };
  const read = await mcp(mcpSurfaceRunner(), args, "claudexor_thread_prompt");
  expect(read.result.structuredContent).toEqual(f.prompt);
  expect((await cli("prompt", threadId, "turn-refused", "--max-bytes=4")).data).toEqual(f.prompt);
  expect(f.parts.mock.calls).toEqual([[args], [args]]);
  const forbiddenFlag = await mcp(
    mcpSurfaceRunner(),
    { ...args, includeRouteReceipt: true },
    "claudexor_thread_prompt",
  );
  expect(forbiddenFlag.error ?? forbiddenFlag.result?.isError).toBeTruthy();
  const wrongPart = await mcp(
    async () => f.prompt,
    { ...args, offset: 4 },
    "claudexor_thread_prompt",
  );
  expect(wrongPart.result.isError).toBe(true);
  const tooMany = await mcp(async () => page(), { threadId, limit: 1, includeRouteReceipt: true });
  expect(tooMany.result.isError).toBe(true);
  f.fetch.mockClear();
  const belt = mcpSurfaceRunner({ delegationParentRunId: "parent" });
  await expect(belt({ mode: "__thread_history", threadId })).rejects.toMatchObject({
    code: "delegation_forbidden",
  });
  expect(f.fetch).not.toHaveBeenCalled();
});
