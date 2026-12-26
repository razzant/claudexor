/** run-deadline/1: a queued run its deadline ended keeps its typed reason on the run read. */
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import {
  CONTROL_FAILURE_CODES_HEADER,
  CONTROL_FAILURE_CODES_VERSION,
  ControlRunDetail,
  makeOutcomeFacts,
  RunFailure,
  RunFailureCode,
  threadHistoryForReader,
  type ControlRouteHealth,
  type ThreadHistoryPage,
} from "@claudexor/schema";
import { released664Reader } from "../../schema/fixtures/released-6.6.4.js";
import { releasedRunReader } from "../../schema/fixtures/run-results-6.2.0.js";
import { routeHealthForReader } from "./route-health.js";
import {
  detailForReader,
  legacyRunOutcomeFacts,
  readFailure,
  readsFailureCodes,
  runFactsForReader,
  varyRunFacts,
} from "./run-card-facts.js";
import { detailFor } from "./run-projection.js";
import type { DaemonRunRecord } from "./run-record.js";

describe("readFailure without run artifacts", () => {
  it("keeps a deadline expiry in the failure shape earlier clients read", () => {
    expect(
      readFailure({
        id: "job-1",
        state: "cancelled",
        error: "run deadline passed before the run started",
        errorCode: "run_deadline_expired",
      }),
    ).toMatchObject({
      category: "cancelled",
      code: null,
      phase: "queued",
      safeMessage: "run deadline passed before the run started",
    });
    expect(
      readFailure({
        id: "job-4",
        state: "cancelled",
        startedAt: "2026-11-25T00:00:00.000Z",
        error: "run deadline passed before the run started",
        errorCode: "run_deadline_expired",
      }),
    ).toMatchObject({ category: "cancelled", code: null, phase: "preparing" });
  });

  it("keeps every other unbound failure untyped", () => {
    expect(
      readFailure({ id: "job-2", state: "failed", error: "boom", errorCode: "something_else" }),
    ).toMatchObject({ category: "unknown", code: null });
  });

  it("keeps the deadline's cause in the outcome the card reads, and the generic fallback otherwise", () => {
    const expired = {
      id: "job-1",
      state: "cancelled",
      error: "run deadline passed before the run started",
      errorCode: "run_deadline_expired",
    };
    expect(legacyRunOutcomeFacts(expired, null, readFailure(expired))).toMatchObject({
      lifecycle: "cancelled",
      reason: "run_deadline_expired",
    });
    const legacy = { id: "job-3", state: "cancelled", error: "stopped" };
    expect(legacyRunOutcomeFacts(legacy, null, readFailure(legacy))).toMatchObject({
      lifecycle: "cancelled",
      reason: null,
    });
  });
});

describe("run-deadline/1 facts for this answer's reader", () => {
  const expired: DaemonRunRecord = {
    id: "job-5",
    state: "cancelled",
    params: { prompt: "fixture", deadline: { at: "2026-11-25T00:00:00.000Z" } },
    error: "run deadline passed before the run started",
    errorCode: "run_deadline_expired",
    errorStatus: 409,
    errorRetryable: false,
  };

  it("leaves Stop, maxSeconds and ordinary outcomes as they are", () => {
    for (const facts of [
      makeOutcomeFacts("cancelled", { reason: "user_cancelled" }),
      makeOutcomeFacts("cancelled", { reason: "wall_clock_exceeded" }),
      makeOutcomeFacts("succeeded"),
    ]) {
      const row = { outcomeFacts: facts };
      const before = structuredClone(row);
      expect(runFactsForReader(row, false)).toEqual(before);
      expect(row).toEqual(before);
    }
  });

  it("answers a released reader with the whole detail and its banner, an opted-in one exactly", () => {
    const detail = detailFor(expired, []);
    expect(detail.summary.outcomeFacts?.reason).toBe("run_deadline_expired");
    expect(detail.outcomeBanner).toBe("Deadline reached");
    expect(detailForReader(detail, true)).toBe(detail);
    const row = { outcomeFacts: detail.summary.outcomeFacts };
    expect(runFactsForReader(row, true)).toBe(row);
    expect(runFactsForReader(row, false).outcomeFacts).toMatchObject({
      lifecycle: "cancelled",
      reason: "host_cancelled",
    });
    expect(row.outcomeFacts?.reason).toBe("run_deadline_expired");
    const earlier = detailForReader(detail, false);
    expect(releasedRunReader("ControlRunDetail")(JSON.parse(JSON.stringify(earlier)))).toBe(true);
    expect(earlier.summary).toMatchObject({
      failure: { category: "cancelled", phase: "queued", code: null, safeMessage: expired.error },
      outcomeFacts: { lifecycle: "cancelled", reason: "host_cancelled" },
    });
    expect(earlier.outcomeBanner).toBe("Deadline reached");
  });
});

describe.each([
  {
    code: "delivery_unknown" as const,
    requestRefusal: { kind: "delivery_unknown", source: "raw_api_post", reason: "aborted" },
  },
  {
    code: "provider_refused" as const,
    requestRefusal: { kind: "provider_refused", source: "raw_api_answer", cause: "content_filter" },
  },
  {
    code: "process_argument_too_large" as const,
    requestRefusal: {
      kind: "process_argument_too_large",
      source: "linux_max_arg_strlen",
      argument: "--rules",
      unit: "utf8_bytes",
      actual: 155_001,
      limit: 131_072,
    },
  },
])("a $code failure for this answer's reader", ({ code, requestRefusal }) => {
  const overflow = code === "process_argument_too_large";
  const failure = RunFailure.parse({
    phase: "executing",
    category: overflow ? "validation" : "harness_error",
    code,
    requestRefusal,
    safeMessage: overflow
      ? "Grok task not started: --rules needs 155001 UTF-8 bytes including NUL; Linux allows 131072 per argument."
      : "the provider did not give the requested answer",
    nextActions: [
      overflow ? "Open context/task.yaml" : "Read the retained output before running it again",
    ],
  });
  const released = { ...failure, code: null };
  delete (released as Partial<RunFailure>).requestRefusal;
  const record: DaemonRunRecord = {
    id: "job-9",
    state: "failed",
    params: { prompt: "fixture" },
    error: "boom",
  };
  const base = detailFor(record, []);
  const detail = { ...base, summary: { ...base.summary, failure } };

  it("keeps the code and refusal for a reader that opted in", () => {
    const expected = structuredClone(failure);
    expect(detailForReader(detail, true, true, CONTROL_FAILURE_CODES_VERSION)).toBe(detail);
    expect(detailForReader(detail, true, true, "1")).toEqual(detail);
    expect(detail.summary.failure).toMatchObject({ code, requestRefusal });
    const page = { header: {}, turns: [{ id: "t", run: { mode: "ask", failure } }] };
    const history = threadHistoryForReader(page as unknown as ThreadHistoryPage, {
      routeReceipt: true,
      readsDeadline: true,
      failureCodes: "1",
    });
    expect(history.turns[0]!.run?.failure).toEqual(expected);
    expect(failure).toEqual(expected);
  });

  it("answers a released reader its category, message and next actions without them", () => {
    const as664 = detailForReader(detail, true, true);
    expect(as664.summary.failure).toEqual(released);
    expect(released664Reader("RunFailure")(as664.summary.failure)).toBe(true);
    expect(released664Reader("RunFailure")(failure)).toBe(false);
    const as620 = detailForReader(detail, false);
    expect(releasedRunReader("ControlRunDetail")(JSON.parse(JSON.stringify(as620)))).toBe(true);
    const page = { header: {}, turns: [{ id: "t", run: { mode: "ask", failure } }] };
    const history = threadHistoryForReader(page as unknown as ThreadHistoryPage, {
      routeReceipt: true,
      readsDeadline: true,
    });
    expect(history.turns[0]!.run?.failure).toEqual(released);
  });

  it("reads a route health group of that code as code null for a released doctor", () => {
    const route = {
      harnessId: overflow ? "grok" : "openrouter",
      access: "readonly",
      runs: 1,
      succeeded: 0,
      failed: 1,
      cancelled: 0,
      other: 0,
      topFailures: [{ category: failure.category, code, message: failure.safeMessage, count: 1 }],
    };
    const health = {
      windowDays: 7,
      from: "2026-12-01T00:00:00.000Z",
      generatedAt: "2026-12-08T00:00:00.000Z",
      scannedRuns: 1,
      complete: true,
      incompleteReason: null,
      routes: [route],
    } as ControlRouteHealth;
    expect(routeHealthForReader(health, "1")).toEqual(health);
    const earlier = routeHealthForReader(health);
    expect(earlier.routes[0]!.topFailures[0]).toEqual({ ...route.topFailures[0], code: null });
    expect(released664Reader("ControlRouteHealth")(earlier)).toBe(true);
    expect(released664Reader("ControlRouteHealth")(health)).toBe(false);
  });
});

describe("fix10 Claude journal failure on run reads", () => {
  const failure = RunFailure.parse({
    code: "claude_native_resume_journal_unavailable",
    category: "internal",
    safeMessage: "Could not record the Claude native resume in the local journal: fixture closed",
    nextActions: ["Check local storage before continuing on the current account"],
  });
  const legacyFailure = RunFailure.extend({
    code: RunFailureCode.exclude(["claude_native_resume_journal_unavailable"]).nullable(),
  });
  const readVersion = (version: string) => {
    const req = new IncomingMessage(new Socket());
    req.headers = { [CONTROL_FAILURE_CODES_HEADER]: version };
    return readsFailureCodes(req);
  };

  it("keeps the result readable for CLI 6.8.0 and returns the exact code to version 2", () => {
    const base = detailFor({ id: "fixture-run", state: "failed", error: failure.safeMessage }, []);
    const summary = { ...base.summary, failure };
    const detail = {
      ...base,
      failure,
      summary,
      children: [{ ...summary, runId: "fixture-child" }],
    };
    const earlier = ControlRunDetail.parse(detailForReader(detail, true, true, readVersion("1")));
    for (const projected of [
      earlier.failure,
      earlier.summary.failure,
      earlier.children[0]?.failure,
    ])
      expect(legacyFailure.parse(projected)).toEqual({ ...failure, code: null });
    expect(detailForReader(detail, true, true, readVersion("2"))).toBe(detail);
    expect(legacyFailure.safeParse(detail.failure).success).toBe(false);
  });

  it("keeps route-health counts and the diagnosis even when version 1 cannot read the code", () => {
    const group = {
      category: failure.category,
      code: failure.code,
      message: failure.safeMessage,
      count: 1,
    };
    const health: ControlRouteHealth = {
      windowDays: 7,
      from: "2026-12-01T00:00:00.000Z",
      generatedAt: "2026-12-08T00:00:00.000Z",
      scannedRuns: 1,
      complete: true,
      incompleteReason: null,
      routes: [
        {
          harnessId: "claude",
          access: "readonly",
          runs: 1,
          succeeded: 0,
          failed: 1,
          cancelled: 0,
          other: 0,
          topFailures: [group],
        },
      ],
    };
    expect(routeHealthForReader(health, readVersion("1")).routes[0]?.topFailures).toEqual([
      { ...group, code: null },
    ]);
    expect(routeHealthForReader(health, readVersion("2"))).toBe(health);
  });
});

describe("Vary names only the headers that change each read", () => {
  const vary = (method: string, path: string) => {
    const headers: Record<string, string> = {};
    varyRunFacts({ setHeader: (k: string, v: string) => (headers[k] = v) } as never, method, path);
    return headers["Vary"];
  };

  it("varies run reads by route facts and thread detail by its own opt-ins", () => {
    const runReads =
      "x-claudexor-capabilities, x-claudexor-route-receipt, x-claudexor-failure-codes";
    expect(vary("GET", "/runs")).toBe(runReads);
    // Only the run detail carries attempt evidence and the unread-attachment count, so
    // it also varies on the account-credits and thread-attachments read headers.
    expect(vary("GET", "/runs/run-1")).toBe(
      `${runReads}, x-claudexor-account-credits, x-claudexor-thread-attachments`,
    );
    expect(vary("GET", "/threads/thread-1")).toBe(
      "x-claudexor-capabilities, x-claudexor-continuity-degraded, x-claudexor-thread-attachments",
    );
    expect(vary("POST", "/runs")).toBeUndefined();
  });
});
