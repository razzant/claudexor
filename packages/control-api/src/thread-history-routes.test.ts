import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  CLAUDE_TURN_REPLIES_HEADER,
  CONTROL_CAPABILITIES_HEADER,
  CONTROL_FAILURE_CODES_HEADER,
  CONTROL_ROUTE_RECEIPT_HEADER,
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
  return { ctx, services, read };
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
  ])("refuses %s before reading while the valid query still works", async (query) => {
    const f = fixture();
    await f.read(`/threads/t/history?${query}`);
    expect(f.ctx.requestError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ code: "invalid_thread_history_query", status: 400 }),
      500,
    );
    expect(f.services.threadHistory).not.toHaveBeenCalled();
    expect(f.ctx.json).not.toHaveBeenCalled();
    await f.read("/threads/t/history?limit=1&beforeTurnId=mounted");
    expect(f.services.threadHistory).toHaveBeenCalledWith(
      { threadId: "t", limit: 1, beforeTurnId: "mounted" },
      false,
    );
    expect(f.ctx.json).toHaveBeenCalledWith(expect.anything(), 200, emptyPage("t"));
  });

  it("negotiates reply previews per request without changing history selectors", async () => {
    const f = fixture();
    for (const value of ["1", "0", "true"]) {
      const res = await f.read("/threads/t/history", { [CLAUDE_TURN_REPLIES_HEADER]: value });
      expect(res.getHeader("Vary")).toBe(HISTORY_VARY);
      expect(f.services.threadHistory).toHaveBeenLastCalledWith(
        { threadId: "t", limit: 20 },
        value === "1",
      );
    }
  });

  it("negotiates run-deadline/1 facts per request on the same recorded page", async () => {
    const f = fixture();
    const page: ThreadHistoryPage = {
      ...emptyPage("t"),
      turns: [
        {
          run: {
            outcomeFacts: makeOutcomeFacts("cancelled", { reason: "run_deadline_expired" }),
            failure: null,
            runFacts: null,
          },
        },
      ] as unknown as ThreadHistoryPage["turns"],
    };
    f.services.threadHistory.mockReturnValue(page);
    const reasonFor = async (headers: Record<string, string>) => {
      const res = await f.read("/threads/t/history", headers);
      expect(res.getHeader("Vary")).toBe(HISTORY_VARY);
      const body = f.ctx.json.mock.lastCall?.[2] as ThreadHistoryPage;
      return body.turns[0]?.run?.outcomeFacts?.reason;
    };
    expect(await reasonFor({ [CONTROL_CAPABILITIES_HEADER]: "1" })).toBe("run_deadline_expired");
    expect(await reasonFor({})).toBe("host_cancelled");
    expect(await reasonFor({ [CONTROL_CAPABILITIES_HEADER]: "0" })).toBe("host_cancelled");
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
    f.services.threadHistory.mockReturnValue({
      ...emptyPage("t"),
      turns: [{ run: { outcomeFacts: null, failure, runFacts: null } }],
    } as unknown as ThreadHistoryPage);
    const failureFor = async (headers: Record<string, string>) => {
      await f.read("/threads/t/history", headers);
      return (f.ctx.json.mock.lastCall?.[2] as ThreadHistoryPage).turns[0]?.run?.failure;
    };
    expect(await failureFor({ [CONTROL_FAILURE_CODES_HEADER]: "1" })).toEqual(failure);
    expect(await failureFor({ [CONTROL_FAILURE_CODES_HEADER]: "2" })).toEqual(failure);
    const released: Record<string, string>[] = [{}, { [CONTROL_FAILURE_CODES_HEADER]: "0" }];
    for (const headers of released) {
      const { requestRefusal: _refusal, ...readable } = failure;
      expect(await failureFor(headers)).toEqual({ ...readable, code: null });
    }
  });

  it("fix10 returns a valid history page to CLI 6.8.0 and the exact journal failure to version 2", async () => {
    const f = fixture();
    const page = emptyPage("t");
    const failure = RunFailure.parse({
      code: "claude_native_resume_journal_unavailable",
      category: "internal",
      safeMessage: "Claude was not sent: opening record unavailable",
      nextActions: ["Check local storage"],
    });
    const count = { value: 0, coverage: "complete" };
    const textFacts = (text: string) => ({
      textBytes: Buffer.byteLength(text),
      totalTextBytes: Buffer.byteLength(text),
      truncated: false,
    });
    const recorded = ThreadHistoryPage.parse({
      ...page,
      turns: [
        {
          id: "turn-1",
          threadId: "t",
          runId: "run-1",
          createdAt: page.header.thread.createdAt,
          ordinal: 0,
          revision: page.revision,
          promptInfo: textFacts(""),
          runStatus: "available",
          primaryOutput: null,
          primaryOutputStatus: "none",
          answeredByTurnId: null,
          answeredByPrompt: null,
          planAnswerComplete: true,
          run: {
            state: "failed",
            failure,
            failureMessageInfo: textFacts(failure.safeMessage),
            applyEligibilityCoverage: "complete",
            operatorDecisionCoverage: "complete",
            toolCount: count,
            fileCount: count,
          },
        },
      ],
    });
    f.services.threadHistory.mockReturnValue(recorded);
    const read = async (version: string) => {
      const res = await f.read("/threads/t/history", { [CONTROL_FAILURE_CODES_HEADER]: version });
      expect(res.getHeader("Vary")).toBe(HISTORY_VARY);
      const body = f.ctx.json.mock.lastCall?.[2];
      return ThreadHistoryPage.parse(body).turns[0]!.run!.failure;
    };
    // Both closed CLI 6.8.0 readers embed this same code enum.
    const legacyFailure = RunFailure.extend({
      code: RunFailureCode.exclude(["claude_native_resume_journal_unavailable"]).nullable(),
    });
    expect(legacyFailure.parse(await read("1"))).toEqual({ ...failure, code: null });
    expect(await read("2")).toEqual(failure);
    expect(recorded.turns[0]!.run!.failure).toEqual(failure);
  });

  it("gives the header's head run the same run-deadline/1 form as its rows, without changing the recorded page", async () => {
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
    // The same head run, with a row on the page.
    const withRow: ThreadHistoryPage = {
      ...headOnly,
      turns: [
        { run: { outcomeFacts: deadline, failure: null, runFacts: null } },
      ] as unknown as ThreadHistoryPage["turns"],
    };
    for (const page of [headOnly, withRow]) {
      const recorded = structuredClone(page);
      const f = fixture();
      f.services.threadHistory.mockReturnValue(page);
      const bodyFor = async (headers: Record<string, string>) => {
        await f.read("/threads/t/history", headers);
        return f.ctx.json.mock.lastCall?.[2] as ThreadHistoryPage;
      };
      const exact = await bodyFor({ [CONTROL_CAPABILITIES_HEADER]: "1" });
      expect(exact).toEqual(recorded);
      expect(exact.header.headRun?.run.outcomeFacts?.reason).toBe("run_deadline_expired");
      const legacy = await bodyFor({});
      expect(legacy).toEqual({
        ...recorded,
        header: {
          ...recorded.header,
          headRun: {
            runId: "run-head",
            run: { ...recorded.header.headRun!.run, outcomeFacts: hostStop },
          },
        },
        turns: recorded.turns.map((turn) => ({
          ...turn,
          run: { ...turn.run!, outcomeFacts: hostStop },
        })),
      });
      if (page === headOnly) expect(() => ThreadHistoryPage.parse(legacy)).not.toThrow();
      expect(page).toEqual(recorded);
      expect(await bodyFor({ [CONTROL_CAPABILITIES_HEADER]: "1" })).toEqual(recorded);
    }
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
    await f.read("/threads/t/turns/turn/prompt?maxBytes=3");
    expect(f.services.threadPromptPart).not.toHaveBeenCalled();
    await f.read("/threads/t/turns/turn/prompt?maxBytes=4&offset=0");
    expect(f.services.threadPromptPart).toHaveBeenCalledWith({
      threadId: "t",
      turnId: "turn",
      maxBytes: 4,
      offset: 0,
    });
  });
});
