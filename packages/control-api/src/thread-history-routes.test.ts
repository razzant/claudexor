import { createHash } from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  CLAUDE_TURN_REPLIES_HEADER,
  CONTROL_CAPABILITIES_HEADER,
  CONTROL_CONTINUITY_DEGRADED_HEADER,
  CONTROL_FAILURE_CODES_HEADER,
  CONTROL_ROUTE_RECEIPT_HEADER,
  CONTROL_THREAD_ATTACHMENTS_HEADER,
  RunFailure,
  RunFailureCode,
  ThreadHistoryPage,
  makeOutcomeFacts,
} from "@claudexor/schema";
import { handleThreadHistoryRoute } from "./thread-history-routes.js";

/** History negotiates each of these per request, so a cache keys on all of them. */
const HISTORY_VARY = [
  CLAUDE_TURN_REPLIES_HEADER,
  CONTROL_CAPABILITIES_HEADER,
  CONTROL_ROUTE_RECEIPT_HEADER,
  CONTROL_FAILURE_CODES_HEADER,
  CONTROL_CONTINUITY_DEGRADED_HEADER,
  CONTROL_THREAD_ATTACHMENTS_HEADER,
].join(", ");

/** A valid empty history page: no turns, no head run. */
const emptyPage = (threadId: string): ThreadHistoryPage =>
  ThreadHistoryPage.parse({
    storeId: "store-1",
    threadId,
    epoch: "epoch-1",
    revision: { epoch: "6f1e2b4c-0d3a-4c5e-9f70-1a2b3c4d5e6f", sequence: 0 },
    header: {
      thread: {
        id: threadId,
        createdAt: "2026-11-25T00:00:00.000Z",
        updatedAt: "2026-11-25T00:00:00.000Z",
      },
      latestTurnId: null,
      latestOrdinal: null,
      latestAdmission: null,
      headRun: null,
      headRunStatus: "unbound",
      sessions: [],
      sessionsComplete: true,
    },
    turns: [],
    hasOlder: false,
    hasNewer: false,
    olderCursor: null,
    newerCursor: null,
    replayCursor: null,
    replayNextCursor: null,
    limitedBy: null,
  });

function withTurn(
  base: ThreadHistoryPage,
  outcomeFacts: ReturnType<typeof makeOutcomeFacts> | null,
  failure: RunFailure | null = null,
) {
  const bytes = Buffer.byteLength(failure?.safeMessage ?? "");
  const count = { value: null, coverage: "unavailable" };
  return ThreadHistoryPage.parse({
    ...base,
    turns: [
      {
        id: "turn",
        threadId: base.threadId,
        ordinal: 1,
        revision: base.revision,
        createdAt: base.header.thread.createdAt,
        runId: "run-head",
        runStatus: "available",
        promptInfo: { textBytes: 0, totalTextBytes: 0, truncated: false },
        primaryOutput: null,
        primaryOutputStatus: "none",
        answeredByTurnId: null,
        answeredByPrompt: null,
        planAnswerComplete: true,
        run: {
          state: failure ? "failed" : "cancelled",
          outcomeFacts,
          failure,
          runFacts: null,
          toolCount: count,
          fileCount: count,
          applyEligibilityCoverage: "complete",
          operatorDecisionCoverage: "complete",
          unverifiedOperatorDecision: null,
          failureMessageInfo: failure
            ? { textBytes: bytes, totalTextBytes: bytes, truncated: false }
            : null,
        },
      },
    ],
  });
}

function fixture(available = true) {
  const services = {
    threadHistory: vi.fn((input: { threadId: string }) => emptyPage(input.threadId)),
    threadPromptPart: vi.fn(),
  };
  const ctx = {
    threadHistoryReads: available ? services : undefined,
    json: vi.fn(),
    requestError: vi.fn(),
  };
  const read = async (url: string, headers = {}) => {
    const req = new IncomingMessage(new Socket());
    req.url = url;
    req.headers = headers;
    const res = new ServerResponse(req);
    await handleThreadHistoryRoute(ctx, "GET", url.split("?")[0]!, req, res);
    return res;
  };
  async function history(headers: Record<string, string>, query = "") {
    ctx.json.mockClear();
    const res = await read("/threads/t/history" + query, headers);
    expect(res.getHeader("Vary")).toBe(HISTORY_VARY);
    expect(ctx.json).toHaveBeenCalledExactlyOnceWith(res, 200, expect.anything());
    return ctx.json.mock.calls[0]![2] as ThreadHistoryPage;
  }
  return { ctx, services, read, history };
}

describe("history HTTP boundary", () => {
  it.each([
    "limit=0",
    "limit=21",
    "limit=1&limit=2",
    "limit=1.5",
    "limit=01",
    "cursor=a&afterTurnId=b",
    "unexpected=true",
  ])("refuses %s before reading", async (query) => {
    const f = fixture();
    await f.read(`/threads/t/history?${query}`);
    expect(f.ctx.requestError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ code: "invalid_thread_history_query", status: 400 }),
      500,
    );
    expect(f.services.threadHistory).not.toHaveBeenCalled();
    expect(f.ctx.json).not.toHaveBeenCalled();
  });

  it("negotiates reply previews per request without changing history selectors", async () => {
    const f = fixture();
    for (const value of ["1", "0", "true"]) {
      f.services.threadHistory.mockClear();
      expect(await f.history({ [CLAUDE_TURN_REPLIES_HEADER]: value })).toEqual(emptyPage("t"));
      expect(f.services.threadHistory).toHaveBeenCalledExactlyOnceWith(
        { threadId: "t", limit: 20 },
        value === "1",
        false,
      );
    }
  });

  it("enriches only readers that explicitly request attachment metadata", async () => {
    const f = fixture();
    const page = withTurn(emptyPage("t"), null);
    const attachments = [{ kind: "file", mime: "audio/wav", name: "one.wav", sizeBytes: 44 }];
    f.services.threadHistory.mockReturnValue(
      ThreadHistoryPage.parse({ ...page, turns: [{ ...page.turns[0], attachments }] }),
    );
    for (const value of [undefined, "0", "true", "1, 1", "1"]) {
      const headers: Record<string, string> = {};
      if (value !== undefined) headers[CONTROL_THREAD_ATTACHMENTS_HEADER] = value;
      const reply = await f.history(headers);
      expect(f.services.threadHistory).toHaveBeenLastCalledWith(
        { threadId: "t", limit: 20 },
        false,
        value === "1",
      );
      if (value === "1") expect(reply.turns[0]!.attachments).toEqual(attachments);
      else expect(reply.turns[0]).not.toHaveProperty("attachments");
    }
  });

  it("negotiates the delivery_unknown failure code per request on the same recorded page", async () => {
    const f = fixture();
    const failure = RunFailure.parse({
      phase: "executing",
      category: "harness_error",
      code: "delivery_unknown",
      requestRefusal: { kind: "delivery_unknown", source: "raw_api_post", reason: "timeout" },
      safeMessage: "the POST with native media was attempted and may have reached the provider",
      nextActions: ["Check the provider's activity log before running it again"],
    });
    const recorded = structuredClone(failure);
    const page = withTurn(emptyPage("t"), null, failure);
    f.services.threadHistory.mockReturnValue(page);
    for (const version of ["1", "2"]) {
      const exact = await f.history({ [CONTROL_FAILURE_CODES_HEADER]: version });
      expect(exact.turns[0]!.run!.failure).toEqual(recorded);
    }
    const { requestRefusal: _refusal, ...readable } = recorded;
    for (const headers of [{}, { [CONTROL_FAILURE_CODES_HEADER]: "0" }] as Record<
      string,
      string
    >[]) {
      const released = await f.history(headers);
      expect(released.turns[0]!.run!.failure).toEqual({ ...readable, code: null });
    }
    expect(page.turns[0]!.run!.failure).toEqual(recorded);
  });

  it("projects the Claude journal failure for CLI 6.8.0 and keeps the exact code for version 2", async () => {
    const f = fixture();
    const failure = RunFailure.parse({
      code: "claude_native_resume_journal_unavailable",
      category: "internal",
      safeMessage: "Claude was not sent: opening record unavailable",
      nextActions: ["Check local storage"],
    });
    const page = withTurn(emptyPage("t"), null, failure);
    const recorded = structuredClone(page);
    f.services.threadHistory.mockReturnValue(page);
    const failureFor = async (version: string) => {
      const body = await f.history({ [CONTROL_FAILURE_CODES_HEADER]: version });
      return ThreadHistoryPage.parse(body).turns[0]!.run!.failure;
    };
    // Both closed CLI 6.8.0 readers embed this same code enum.
    const legacyFailure = RunFailure.extend({
      code: RunFailureCode.exclude(["claude_native_resume_journal_unavailable"]).nullable(),
    });
    expect(legacyFailure.parse(await failureFor("1"))).toEqual({ ...failure, code: null });
    expect(await failureFor("2")).toEqual(failure);
    expect(page).toEqual(recorded);
  });

  it("negotiates deadlines for the head, the visible run or both without changing the page", async () => {
    const deadline = makeOutcomeFacts("cancelled", { reason: "run_deadline_expired" });
    const hostStop = { ...deadline, reason: "host_cancelled" };
    const base = emptyPage("t");
    // The current turn's run is the head run, but that turn is outside this page.
    const headOnly = ThreadHistoryPage.parse({
      ...base,
      header: {
        ...base.header,
        thread: { ...base.header.thread, headRunId: "run-head" },
        headRun: { runId: "run-head", run: { state: "cancelled", outcomeFacts: deadline } },
        headRunStatus: "available",
      },
    });
    for (const page of [headOnly, withTurn(headOnly, deadline), withTurn(base, deadline)]) {
      const recorded = structuredClone(page);
      const f = fixture();
      f.services.threadHistory.mockReturnValue(page);
      const modern = { [CONTROL_CAPABILITIES_HEADER]: "1" };
      const exact = await f.history(modern);
      expect(exact).toEqual(recorded);
      if (recorded.header.headRun)
        expect(exact.header.headRun!.run.outcomeFacts?.reason).toBe("run_deadline_expired");
      if (recorded.turns.length)
        expect(exact.turns[0]!.run!.outcomeFacts?.reason).toBe("run_deadline_expired");
      const head = recorded.header.headRun;
      const expected = {
        ...recorded,
        header: {
          ...recorded.header,
          headRun: head ? { ...head, run: { ...head.run, outcomeFacts: hostStop } } : null,
        },
        turns: recorded.turns.map((turn) => ({
          ...turn,
          run: { ...turn.run!, outcomeFacts: hostStop },
        })),
      };
      for (const headers of [{}, { [CONTROL_CAPABILITIES_HEADER]: "0" }] as Record<
        string,
        string
      >[]) {
        const legacy = await f.history(headers);
        expect(legacy).toEqual(expected);
        expect(() => ThreadHistoryPage.parse(legacy)).not.toThrow();
      }
      expect(page).toEqual(recorded);
      expect(await f.history(modern)).toEqual(recorded);
    }
  });

  it("tells a reader that a turn ran without earlier messages only for that field's own header", async () => {
    const f = fixture();
    const deadline = makeOutcomeFacts("cancelled", { reason: "run_deadline_expired" });
    const hostStop = { ...deadline, reason: "host_cancelled" };
    const base = withTurn(emptyPage("t"), deadline);
    const laneSwitchedFrom = { harness: "claude", profileId: "work" };
    const released = { kind: "fresh", packetTurns: 0, summarized: false, laneSwitchedFrom };
    const degraded = { ...released, degraded: true };
    const page = ThreadHistoryPage.parse({
      ...base,
      turns: base.turns.map((turn) => ({ ...turn, continuity: degraded })),
    });
    const recorded = structuredClone(page);
    f.services.threadHistory.mockReturnValue(page);
    const ownHeader = { [CONTROL_CONTINUITY_DEGRADED_HEADER]: "1" };
    // Released strict clients send these already; their page schema forbids the new key.
    const deadlineOnly = { [CONTROL_CAPABILITIES_HEADER]: "1" };
    const everyEarlierHeader = {
      ...deadlineOnly,
      [CONTROL_ROUTE_RECEIPT_HEADER]: "1",
      [CONTROL_FAILURE_CODES_HEADER]: "2",
      [CLAUDE_TURN_REPLIES_HEADER]: "1",
    };
    const reads: [Record<string, string>, object, object][] = [
      [{ ...everyEarlierHeader, ...ownHeader }, degraded, deadline],
      [ownHeader, degraded, hostStop],
      [everyEarlierHeader, released, deadline],
      [deadlineOnly, released, deadline],
      [{ [CONTROL_CONTINUITY_DEGRADED_HEADER]: "0" }, released, hostStop],
      [{}, released, hostStop],
    ];
    for (const [headers, continuity, outcomeFacts] of reads) {
      const turns = recorded.turns.map((turn) => ({
        ...turn,
        continuity,
        run: { ...turn.run!, outcomeFacts },
      }));
      expect(await f.history(headers)).toEqual({ ...recorded, turns });
    }
    expect(page).toEqual(recorded);
  });

  it("distinguishes unavailable service from successful empty history and bounds explicit prompt reads", async () => {
    const unavailable = fixture(false);
    await unavailable.read("/threads/t/history");
    expect(unavailable.ctx.json).not.toHaveBeenCalled();
    expect(unavailable.ctx.requestError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 503 }),
      500,
    );
    const f = fixture();
    const invalid = await f.read("/threads/t/turns/turn/prompt?maxBytes=3");
    expect(f.ctx.requestError).toHaveBeenCalledExactlyOnceWith(
      invalid,
      expect.objectContaining({ code: "invalid_thread_history_query", status: 400 }),
      500,
    );
    expect(f.ctx.json).not.toHaveBeenCalled();
    expect(f.services.threadPromptPart).not.toHaveBeenCalled();
    expect(await f.history({}, "?limit=1&beforeTurnId=mounted")).toEqual(emptyPage("t"));
    expect(f.services.threadHistory).toHaveBeenCalledExactlyOnceWith(
      { threadId: "t", limit: 1, beforeTurnId: "mounted" },
      false,
      false,
    );
    const part = {
      threadId: "t",
      turnId: "turn",
      text: "test",
      offset: 0,
      nextOffset: 4,
      totalBytes: 4,
      sha256: createHash("sha256").update("test").digest("hex"),
    };
    f.services.threadPromptPart.mockReturnValue(part);
    f.ctx.json.mockClear();
    const res = await f.read("/threads/t/turns/turn/prompt?maxBytes=4&offset=0");
    expect(f.ctx.json).toHaveBeenCalledExactlyOnceWith(res, 200, part);
    expect(f.services.threadPromptPart).toHaveBeenCalledExactlyOnceWith({
      threadId: "t",
      turnId: "turn",
      maxBytes: 4,
      offset: 0,
    });
  });
});
