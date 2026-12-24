import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SCHEMA_VERSION,
  makeOutcomeFacts,
  requiredActionsFor,
  validateRunFactsInvariants,
} from "@claudexor/schema";
import {
  acpTerminalRecordMode,
  acpTerminalSummary,
  acpSessionQuery,
  projectTerminalTurnDetail,
  typedFetchReason,
} from "./acp-surface-runner.js";

describe("ACP run-control projection", () => {
  it.each([
    ["no defaults", {}, {}],
    [
      "soft limit",
      { maxSeconds: 60, timeLimitMode: "soft" },
      { maxSeconds: 60, timeLimitMode: "soft" },
    ],
    [
      "directory",
      {
        runMode: "agent",
        processingPreference: "standard",
        execution: {
          workspaceKind: "directory",
          scopePaths: ["input", "image.bin"],
          auxiliaryWritableRoots: ["/srv/cache"],
        },
        reviewerPanel: [{ harness: "claude", processingPreference: "economy" }],
      },
      {
        mode: "agent",
        processingPreference: "standard",
        execution: {
          workspaceKind: "directory",
          scopePaths: ["input", "image.bin"],
          auxiliaryWritableRoots: ["/srv/cache"],
        },
        reviewerPanel: [{ harness: "claude", processingPreference: "economy" }],
      },
    ],
    ["review on", { runMode: "agent", review: true }, { mode: "agent", review: true }],
    ["review off", { runMode: "agent", review: false }, { mode: "agent", review: false }],
    [
      "pinned Ask",
      { runMode: "ask", credentialProfileId: "work-secondary" },
      { mode: "ask", credentialProfileId: "work-secondary" },
    ],
    [
      "race",
      { runMode: "agent", race: true, harness: "codex" },
      { mode: "agent", n: 2, harnesses: ["codex"] },
    ],
    ["explicit n", { runMode: "agent", race: true, n: 3 }, { mode: "agent", n: 3 }],
    ["no race", { runMode: "agent", race: false }, { mode: "agent" }],
  ] as const)("sends the exact thread controls for %s", async (_label, input, expected) => {
    const daemon = await import("./daemon-run.js");
    const live = await import("./live.js");
    const status = vi.fn().mockResolvedValue({ state: "cancelled" });
    const ensure = vi
      .spyOn(daemon, "ensureDaemon")
      .mockResolvedValue({ client: { status }, addr } as never);
    const http = vi
      .spyOn(live, "controlApiFetch")
      .mockResolvedValueOnce(Response.json({ thread: { id: "thread-1", repoRoot: "/repo" } }))
      .mockResolvedValueOnce(Response.json({ jobId: "job" }))
      .mockResolvedValue(new Response(null, { status: 404 }));
    try {
      await acpSessionQuery(
        { mode: "__acp_session_prompt", sessionId: "thread-1", prompt: "work", ...input },
        undefined,
        {} as never,
      );
      expect(http.mock.calls.map(([, path, init]) => [init?.method ?? "GET", path])).toEqual([
        ["GET", "/threads/thread-1"],
        ["POST", "/threads/thread-1/turns"],
      ]);
      expect(JSON.parse(String(http.mock.calls[1]![2]!.body))).toEqual({
        prompt: "work",
        ...expected,
      });
    } finally {
      ensure.mockRestore();
      http.mockRestore();
    }
  });
});

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const addr = { baseUrl: "http://127.0.0.1:1", token: "t" } as never;

const typedFailure = {
  phase: "execute",
  category: "auth",
  code: null,
  harnessId: "claude",
  attemptId: "a01",
  safeMessage: "Authentication expired",
  rawDetailRef: "attempts/a01/failure.json",
  resetsAt: null,
  vendorFailure: null,
  logRefs: ["attempts/a01/stderr.log"],
  eventRefs: ["events.jsonl#42"],
  runDir: "/tmp/run-1",
  nextActions: ["Log in again"],
};

const terminalRunFacts = validateRunFactsInvariants({
  schema_version: SCHEMA_VERSION,
  run_id: "run-1",
  task_id: "task-1",
  mode: "plan",
  outcome: makeOutcomeFacts("succeeded"),
  deliverable: {
    present: true,
    kind: "plan",
    path: "final/plan.md",
    producer_attempt_id: "p01",
  },
  participants: {
    planners: 1,
    attempts: [
      {
        attempt_id: "p01",
        harness_id: "codex",
        role: "planner",
        deliverable_present: true,
        status: "success",
      },
    ],
  },
  gates: {
    configured: false,
    required: 0,
    total: 0,
    executed: false,
    state: "not_configured",
    receipt_attempt_id: null,
  },
  review: { state: "not_run", blocker_ids: [], blockers: 0 },
  apply: { eligibility: null, operator_decision_present: false },
  required_actions: [],
  generated_at: "2026-08-14T00:00:00.000Z",
});

const failedOutcomeFacts = makeOutcomeFacts("failed", { reason: "harness_failed" });
const failedRunFacts = validateRunFactsInvariants({
  ...terminalRunFacts,
  run_id: "run-failed",
  outcome: failedOutcomeFacts,
  required_actions: requiredActionsFor(failedOutcomeFacts, false),
});

// The post-terminal detail read DEGRADES: a finished ACP turn must never become
// a JSON-RPC error that loses the runId — the terminal answer survives and the
// typed problem rides the result as detailProblem.
describe("projectTerminalTurnDetail (post-terminal degrade)", () => {
  it.each([
    {
      name: "typed receipt error",
      code: "run_facts_invalid",
      message: "canonical RunFacts receipt is invalid",
      retryable: false,
    },
    {
      name: "malformed successful response",
      code: "invalid_service_response",
      message: "run detail endpoint returned an invalid response",
      retryable: true,
    },
  ])("carries a typed detailProblem for a $name", async ({ code, message, retryable }) => {
    const live = await import("./live.js");
    const response =
      code === "run_facts_invalid"
        ? Response.json({ code, message, retryable }, { status: 500 })
        : Response.json({});
    const http = vi.spyOn(live, "controlApiFetch").mockResolvedValue(response);
    try {
      await expect(projectTerminalTurnDetail(addr, "run-1", "succeeded")).resolves.toEqual({
        applyEligibility: null,
        planReadiness: null,
        planQuestions: [],
        failure: null,
        primaryOutput: null,
        outcomeFacts: null,
        outcomeBanner: null,
        runFacts: null,
        detailProblem: {
          code,
          message,
          retryable,
        },
      });
      expect(http).toHaveBeenCalledExactlyOnceWith(addr, "/runs/run-1");
    } finally {
      http.mockRestore();
    }
  });

  it("returns the exact validated receipt from the same single detail read", async () => {
    const daemonRun = await import("./daemon-run.js");
    const detailSpy = vi.spyOn(daemonRun, "fetchRunDetail").mockResolvedValue({
      summary: { runId: "run-1", taskId: "task-1" },
      runFacts: terminalRunFacts,
    });
    try {
      const projected = await projectTerminalTurnDetail(addr, "run-1", "succeeded");
      expect(projected.runFacts).toEqual(terminalRunFacts);
      expect(detailSpy).toHaveBeenCalledTimes(1);
    } finally {
      detailSpy.mockRestore();
    }
  });

  it.each([
    ["run identity", { ...terminalRunFacts, run_id: "run-other" }, "succeeded"],
    ["terminal lifecycle", terminalRunFacts, "failed"],
  ] as const)(
    "clears the whole detail-derived snapshot on wrong %s",
    async (_axis, receipt, lifecycle) => {
      const daemonRun = await import("./daemon-run.js");
      const detailSpy = vi.spyOn(daemonRun, "fetchRunDetail").mockResolvedValue({
        summary: {
          runId: "run-1",
          taskId: "task-1",
          outcomeFacts: makeOutcomeFacts("succeeded"),
        },
        runFacts: receipt,
        applyEligibility: {
          eligible: false,
          state: "needs_review",
          reason: null,
          requiredAction: null,
        },
        planReadiness: { state: "needs_answers", questionCount: 1 },
        planQuestions: [{ id: "q1" }],
        failure: typedFailure,
        primaryOutput: {
          kind: "plan",
          path: "final/plan.md",
          text: "# Untrusted plan",
          bytes: 16,
          truncated: false,
        },
        outcomeBanner: "Done",
      });
      try {
        await expect(projectTerminalTurnDetail(addr, "run-1", lifecycle)).resolves.toEqual({
          applyEligibility: null,
          planReadiness: null,
          planQuestions: [],
          failure: null,
          primaryOutput: null,
          outcomeFacts: null,
          outcomeBanner: null,
          runFacts: null,
          detailProblem: {
            code: "run_facts_invalid",
            message:
              "canonical RunFacts receipt is invalid; inspect final/run_facts.yaml before retrying",
            retryable: false,
          },
        });
        expect(detailSpy).toHaveBeenCalledTimes(1);
      } finally {
        detailSpy.mockRestore();
      }
    },
  );

  it("projects eligibility, readiness, questions, and typed failure from ONE detail read", async () => {
    const daemonRun = await import("./daemon-run.js");
    const detailSpy = vi.spyOn(daemonRun, "fetchRunDetail").mockResolvedValue({
      applyEligibility: {
        eligible: false,
        state: "needs_review",
        reason: null,
        requiredAction: null,
      },
      planReadiness: { state: "needs_answers", questionCount: 1 },
      planQuestions: [{ id: "q1" }],
      failure: typedFailure,
      summary: {
        outcomeFacts: makeOutcomeFacts("cancelled", { reason: "wall_clock_exceeded" }),
      },
      outcomeBanner: "Time limit reached",
      primaryOutput: {
        kind: "plan",
        path: "final/plan.md",
        text: "# Plan",
        bytes: 6,
        truncated: false,
      },
    });
    try {
      await expect(projectTerminalTurnDetail(addr, "run-1", "cancelled")).resolves.toEqual({
        applyEligibility: {
          eligible: false,
          state: "needs_review",
          reason: null,
          requiredAction: null,
        },
        planReadiness: { state: "needs_answers", questionCount: 1 },
        planQuestions: [{ id: "q1" }],
        // A record written before per-try attribution decodes with an empty list.
        failure: { ...typedFailure, poolAttempts: [] },
        outcomeFacts: makeOutcomeFacts("cancelled", { reason: "wall_clock_exceeded" }),
        outcomeBanner: "Time limit reached",
        runFacts: null,
        primaryOutput: {
          kind: "plan",
          path: "final/plan.md",
          text: "# Plan",
          bytes: 6,
          truncated: false,
        },
      });
      expect(detailSpy).toHaveBeenCalledTimes(1);
    } finally {
      detailSpy.mockRestore();
    }
  });

  it("does not forward a malformed failure-shaped object", async () => {
    const daemonRun = await import("./daemon-run.js");
    const detailSpy = vi.spyOn(daemonRun, "fetchRunDetail").mockResolvedValue({
      failure: { category: "invented", safeMessage: 42 },
    });
    try {
      await expect(projectTerminalTurnDetail(addr, "run-1", "succeeded")).resolves.toEqual({
        applyEligibility: null,
        planReadiness: null,
        planQuestions: [],
        failure: null,
        primaryOutput: null,
        outcomeFacts: null,
        outcomeBanner: null,
        runFacts: null,
      });
    } finally {
      detailSpy.mockRestore();
    }
  });

  it.each([
    { label: "missing", detail: null, runId: "run-1", reads: 1 },
    {
      label: "explicit legacy null",
      detail: { summary: { runId: "run-1" }, runFacts: null },
      runId: "run-1",
      reads: 1,
    },
    { label: "no run id", detail: null, runId: "", reads: 0 },
  ])(
    "returns an empty terminal projection without a problem for $label",
    async ({ detail, runId, reads }) => {
      const daemonRun = await import("./daemon-run.js");
      const fetch = vi.spyOn(daemonRun, "fetchRunDetail").mockResolvedValue(detail);
      try {
        const result = await projectTerminalTurnDetail(addr, runId, "succeeded");
        expect(result).toEqual({
          applyEligibility: null,
          planReadiness: null,
          planQuestions: [],
          failure: null,
          primaryOutput: null,
          outcomeFacts: null,
          outcomeBanner: null,
          runFacts: null,
        });
        expect(result).not.toHaveProperty("detailProblem");
        expect(fetch).toHaveBeenCalledTimes(reads);
      } finally {
        fetch.mockRestore();
      }
    },
  );
});

describe("acpSessionQuery terminal RunFacts binding", () => {
  it.each(["running", "succeeded"])(
    "forwards a soft timer warning when the first status is %s",
    async (state) => {
      const daemonRun = await import("./daemon-run.js");
      const live = await import("./live.js");
      const event = {
        type: "control.applied",
        payload: {
          control: { kind: "time_limit", action: "reached" },
          timeLimit: { mode: "soft" },
        },
      };
      const ensureSpy = vi.spyOn(daemonRun, "ensureDaemon").mockResolvedValue({
        client: {
          status: vi
            .fn()
            .mockResolvedValueOnce({ state, runId: "run-soft" })
            .mockResolvedValue({ state: "succeeded", runId: "run-soft" }),
        },
        addr,
      } as never);
      const detailSpy = vi.spyOn(daemonRun, "fetchRunDetail").mockResolvedValue(null);
      const controlSpy = vi
        .spyOn(live, "controlApiFetch")
        .mockImplementation(async (_addr, path) => {
          if (path === "/threads/thread-soft")
            return Response.json({ thread: { id: "thread-soft", repoRoot: "/repo" } });
          if (path === "/threads/thread-soft/turns") return Response.json({ jobId: "job-soft" });
          if (path === "/runs/run-soft/events")
            return new Response(
              `event: control.applied\ndata: ${JSON.stringify(event)}\n\nevent: end\ndata: {}\n\n`,
            );
          throw new Error(`unexpected request ${path}`);
        });
      const onEvent = vi.fn();
      try {
        const result = await acpSessionQuery(
          {
            mode: "__acp_session_prompt",
            sessionId: "thread-soft",
            prompt: "work",
            maxSeconds: 1,
            timeLimitMode: "soft",
          },
          { onEvent } as never,
          {} as never,
        );
        expect(onEvent).toHaveBeenCalledWith(event);
        expect(result).toMatchObject({ runId: "run-soft", status: "succeeded" });
      } finally {
        ensureSpy.mockRestore();
        detailSpy.mockRestore();
        controlSpy.mockRestore();
      }
    },
  );

  it.each(["failed", "succeeded"] as const)(
    "binds the failed terminal to its exact run id and a %s receipt",
    async (lifecycle) => {
      const daemonRun = await import("./daemon-run.js");
      const live = await import("./live.js");
      const terminalStatus = vi.fn().mockResolvedValue({
        state: "failed",
        runId: "run-failed",
        runDir: "/runs/run-failed",
        error: "harness failed",
        params: { mode: "plan" },
      });
      const ensureSpy = vi.spyOn(daemonRun, "ensureDaemon").mockResolvedValue({
        client: { status: terminalStatus },
        addr,
      } as never);
      const detailSpy = vi.spyOn(daemonRun, "fetchRunDetail").mockResolvedValue({
        summary: {
          runId: "run-failed",
          taskId: "task-1",
          outcomeFacts: failedOutcomeFacts,
        },
        runFacts:
          lifecycle === "failed" ? failedRunFacts : { ...terminalRunFacts, run_id: "run-failed" },
        outcomeBanner: "Run failed",
      });
      const controlSpy = vi
        .spyOn(live, "controlApiFetch")
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ thread: { id: "thread-1", repoRoot: "/repo" } }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ jobId: "job-failed" }),
        } as Response);
      try {
        const result = (await acpSessionQuery(
          {
            mode: "__acp_session_prompt",
            sessionId: "thread-1",
            prompt: "run it",
            runMode: "plan",
          },
          undefined,
          {} as never,
        )) as Record<string, unknown>;

        expect(terminalStatus).toHaveBeenCalledWith("job-failed");
        expect(detailSpy).toHaveBeenCalledTimes(1);
        // A failed turn has no earlier speech to offer, so it keeps the plain read.
        expect(detailSpy).toHaveBeenCalledWith(addr, "run-failed", false, undefined, false);
        expect(result).toMatchObject({ runId: "run-failed", status: "failed" });
        if (lifecycle === "failed") {
          expect(result).toMatchObject({
            outcomeFacts: failedOutcomeFacts,
            runFacts: failedRunFacts,
          });
          expect(result).not.toHaveProperty("detailProblem");
        } else {
          expect(result).toMatchObject({
            runFacts: null,
            detailProblem: { code: "run_facts_invalid" },
          });
        }
      } finally {
        ensureSpy.mockRestore();
        detailSpy.mockRestore();
        controlSpy.mockRestore();
      }
    },
  );
});

describe("ACP prompt with an async question (#628)", () => {
  it("collects the terminal while an async answer prompt is still open, then closes that prompt", async () => {
    const daemonRun = await import("./daemon-run.js");
    const live = await import("./live.js");
    const { makeCancelBridge, makeInteractionBridge } = await import("./mcp-runner.js");
    const status = vi
      .fn()
      .mockResolvedValueOnce({ state: "running", runId: "run-async" })
      .mockResolvedValue({ state: "succeeded", runId: "run-async", runDir: "/runs/run-async" });
    const ensureSpy = vi.spyOn(daemonRun, "ensureDaemon").mockResolvedValue({
      client: { status },
      addr,
    } as never);
    const detailSpy = vi.spyOn(daemonRun, "fetchRunDetail").mockResolvedValue(null);
    const controlSpy = vi.spyOn(live, "controlApiFetch").mockImplementation(async (_addr, path) => {
      if (path === "/threads/thread-async")
        return Response.json({ thread: { id: "thread-async", repoRoot: "/repo" } });
      if (path === "/threads/thread-async/turns") return Response.json({ jobId: "job-async" });
      if (path === "/runs/run-async")
        return Response.json({
          pendingInteractions: [
            {
              interactionId: "async-1",
              questions: [
                {
                  id: "q1",
                  question: "Who is it for?",
                  header: null,
                  options: [],
                  multi_select: false,
                },
              ],
              timeoutAt: null,
              delivery: "async",
            },
          ],
        });
      throw new Error(`unexpected request ${path}`);
    });
    const asked: any[] = [];
    try {
      const result = (await acpSessionQuery(
        { mode: "__acp_session_prompt", sessionId: "thread-async", prompt: "work" },
        {
          // The ACP client never answers: the prompt stays open.
          onInteraction: (ctx: any) => {
            asked.push(ctx);
            return new Promise(() => undefined);
          },
        },
        { cancel: makeCancelBridge, interactions: makeInteractionBridge },
      )) as Record<string, unknown>;
      expect(result).toMatchObject({ runId: "run-async", status: "succeeded" });
      expect(asked).toHaveLength(1);
      expect(asked[0].request).toMatchObject({ interaction_id: "async-1", delivery: "async" });
      // The runner stopped observing the run, so the open prompt was closed.
      expect(asked[0].signal.aborted).toBe(true);
    } finally {
      ensureSpy.mockRestore();
      detailSpy.mockRestore();
      controlSpy.mockRestore();
    }
  });
});

describe("ACP prompt of a client that left (#822)", () => {
  it("ends its uploads and sends no turn, with no cancel signal beside it", async () => {
    const daemonRun = await import("./daemon-run.js");
    const live = await import("./live.js");
    const disconnected = new AbortController();
    const left = new Error("client left");
    const ensureSpy = vi.spyOn(daemonRun, "ensureDaemon").mockResolvedValue({
      client: {},
      addr,
    } as never);
    const controlSpy = vi.spyOn(live, "controlApiFetch").mockImplementation(async (_addr, path) => {
      if (path === "/threads/thread-1")
        return Response.json({ thread: { id: "thread-1", repoRoot: "/repo" } });
      disconnected.abort(left);
      return Response.json({ uploadId: "up", state: "open", receivedBytes: 0, expectedBytes: 1 });
    });
    const image = { kind: "image", mime: "image/png", name: "acp-image-1", data: "YQ==" };
    try {
      await expect(
        acpSessionQuery(
          {
            mode: "__acp_session_prompt",
            sessionId: "thread-1",
            prompt: "work",
            attachments: [image, image],
          },
          { disconnected: disconnected.signal },
          {} as never,
        ),
      ).rejects.toBe(left);
      expect(controlSpy.mock.calls.map(([, path, init]) => [init?.method ?? "GET", path])).toEqual([
        ["GET", "/threads/thread-1"],
        ["POST", "/uploads"],
        ["DELETE", "/uploads/up"],
      ]);
    } finally {
      ensureSpy.mockRestore();
      controlSpy.mockRestore();
    }
  });
});

describe("ACP terminal primary-output projection", () => {
  const unavailableDetail = {
    applyEligibility: null,
    planReadiness: null,
    planQuestions: [],
    failure: null,
    primaryOutput: null,
    outcomeFacts: null,
    outcomeBanner: null,
    runFacts: null,
    detailProblem: { code: "detail_unavailable", message: "offline", retryable: true },
  };

  it.each([
    ["wall_clock_exceeded", "Time limit reached"],
    ["user_cancelled", "Cancelled"],
  ] as const)("uses the server outcome banner for a cancelled %s terminal", (reason, banner) => {
    expect(
      acpTerminalSummary({
        runId: `run-${reason}`,
        runDir: "",
        record: { state: "cancelled", params: { mode: "agent" } },
        detail: {
          ...unavailableDetail,
          detailProblem: undefined,
          outcomeFacts: makeOutcomeFacts("cancelled", { reason }),
          outcomeBanner: banner,
        },
      }),
    ).toBe(banner);
  });

  it("uses the canonical Control API primary output when detail succeeds", () => {
    expect(
      acpTerminalSummary({
        runId: "run-plan",
        runDir: "",
        record: { state: "succeeded", params: { mode: "agent" } },
        detail: {
          ...unavailableDetail,
          detailProblem: undefined,
          primaryOutput: {
            kind: "plan",
            path: "final/plan.md",
            text: "Canonical plan\n",
            bytes: 15,
            truncated: false,
          },
        },
      }),
    ).toBe("Canonical plan");
  });

  it.each([
    { mode: "plan", state: "succeeded", file: "plan.md", text: "Fallback plan" },
    { mode: "ask", state: "succeeded", file: "report.md", text: "Fallback research report" },
    { mode: "ask", state: "cancelled", file: "summary.md", text: "Stopped after deadline" },
  ] as const)(
    "uses the durable $mode output for $state only when detail is unavailable",
    ({ mode, file, state, text }) => {
      const root = mkdtempSync(join(tmpdir(), "claudexor-acp-output-"));
      tempDirs.push(root);
      mkdirSync(join(root, "final"));
      writeFileSync(join(root, "final", file), `${text}\n`);
      const turn = { runId: `run-${mode}`, runDir: root, record: { state, params: { mode } } };
      expect(acpTerminalSummary({ ...turn, detail: unavailableDetail })).toBe(text);
      expect(
        acpTerminalSummary({ ...turn, detail: { ...unavailableDetail, detailProblem: undefined } }),
      ).toBe(`run ${state}`);
    },
  );

  it("accepts only the canonical mode vocabulary from daemon params", () => {
    expect(acpTerminalRecordMode({ params: { mode: "ask" } })).toBe("ask");
    expect(acpTerminalRecordMode({ params: { mode: "plan" } })).toBe("plan");
    expect(acpTerminalRecordMode({ params: { mode: "legacy-audit" } })).toBeUndefined();
    expect(acpTerminalRecordMode({ params: null })).toBeUndefined();
  });
});

// W5: the ACP session/load replay is bounded, and a failed per-turn detail
// fetch discloses a typed reason instead of vanishing.
describe("ACP load-replay bounding (W5)", () => {
  it.each([
    { count: 10, omitted: 0 },
    { count: 62, omitted: 12 },
  ])(
    "loads the recent turns and their exact addresses from a $count-turn session",
    async ({ count, omitted }) => {
      const daemon = await import("./daemon-run.js");
      const live = await import("./live.js");
      const turns = Array.from({ length: count }, (_, index) => ({
        prompt: `prompt ${index}`,
        runId: `run-${index}`,
      }));
      const ensure = vi
        .spyOn(daemon, "ensureDaemon")
        .mockResolvedValue({ client: {}, addr } as never);
      const paths: string[] = [];
      const http = vi
        .spyOn(live, "controlApiFetch")
        .mockImplementation(async (_addr, path, init) => {
          if (path === "/operations") return new Response(null, { status: 404 });
          paths.push(`${init?.method ?? "GET"} ${path}`);
          if (path === "/threads/thread-1")
            return Response.json({ thread: { id: "thread-1", repoRoot: "/repo" }, turns });
          return Response.json({
            primaryOutput: { kind: "answer", path: "final/answer.md", text: path },
          });
        });
      try {
        const result = (await acpSessionQuery(
          { mode: "__acp_session_load", sessionId: "thread-1" },
          undefined,
          {} as never,
        )) as { turns: unknown[] };
        const recent = turns.slice(omitted);
        expect(paths).toEqual([
          "GET /threads/thread-1",
          ...recent.map((turn) => `GET /runs/${turn.runId}`),
        ]);
        expect(result.turns).toEqual([
          ...(omitted
            ? [
                {
                  prompt: "",
                  output: {
                    kind: "diagnostic",
                    text: "[replaying the most recent 50 turns; 12 earlier turn(s) omitted]",
                    truncated: true,
                  },
                },
              ]
            : []),
          ...recent.map(({ runId, prompt }) => ({
            prompt,
            output: { kind: "answer", text: `/runs/${runId}`, truncated: false },
          })),
        ]);
      } finally {
        http.mockRestore();
        ensure.mockRestore();
      }
    },
  );
});

describe("typedFetchReason (W5)", () => {
  it("prefers the typed control-API code", () => {
    expect(
      typedFetchReason(
        Object.assign(new Error("gone"), { code: "run_expired_by_retention", status: 410 }),
      ),
    ).toBe("run_expired_by_retention");
  });

  it("falls back to the HTTP status, then a generic marker", () => {
    expect(typedFetchReason(Object.assign(new Error("boom"), { status: 503 }))).toBe("http_503");
    expect(typedFetchReason(new Error("transport blew up"))).toBe("detail_unavailable");
    expect(typedFetchReason(undefined)).toBe("detail_unavailable");
  });
});
