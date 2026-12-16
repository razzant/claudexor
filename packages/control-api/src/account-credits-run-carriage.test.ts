/**
 * Per-request credit approval carriage on the run/turn start seam (Claudexor
 * #842). The approval is part of the request identity (run start, thread turn,
 * both start claims) and is never inherited by a new run: Exact Retry, Run
 * Again, a turn retry and a decision rerun start without it, and a continuation
 * inherits only its own explicit field.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ControlThreadTurnRequest } from "@claudexor/schema";
import { hashJson } from "@claudexor/util";
import type { DaemonRunRecord } from "./daemon-server.js";
import { rerunWithFeedback, type DecisionRerunContext } from "./decision-rerun.js";
import { readContinuationBody } from "./run-continuation-start.js";
import { handleRunRetryRoute, type RunRetryRouteContext } from "./run-retry-routes.js";
import { normalizeRunStart } from "./run-start.js";
import { handleStartClaimRoute, type StartClaimRouteServices } from "./start-claim-routes.js";
import {
  handleThreadTurnCreate,
  handleThreadTurnRetry,
  type ThreadTurnRouteCtx,
} from "./thread-turn-routes.js";

const APPROVAL = { client: "ouroboros", revisions: ["rev-1"] };
const OTHER_APPROVAL = { client: "ouroboros", revisions: ["rev-2"] };
const STORE_ID = "11111111-1111-4111-8111-111111111111";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function projectRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "cx-credit-carriage-"));
  roots.push(root);
  return root;
}

function sourceRecord(root: string): DaemonRunRecord {
  mkdirSync(join(root, "context"), { recursive: true });
  writeFileSync(
    join(root, "context", "task.yaml"),
    [
      "schema_version: 2",
      "task_id: task-source",
      "created_at: 2026-12-15T00:00:00.000Z",
      "repo:",
      `  root: ${JSON.stringify(root)}`,
      "  base_ref: HEAD",
      "mode:",
      "  kind: agent",
      "user_intent:",
      "  raw: work",
      "tests:",
      "  commands: []",
      "",
    ].join("\n"),
  );
  return {
    id: "source-job",
    runId: "source",
    runDir: root,
    state: "succeeded",
    createdAt: "2026-12-15T00:00:00.000Z",
    params: {
      prompt: "work",
      mode: "agent",
      scope: { kind: "project", root },
      execution: { isolation: "envelope" },
      creditApproval: APPROVAL,
    },
  };
}

function retryFixture(root: string) {
  const source = sourceRecord(root);
  const enqueue = vi.fn(async (_params: unknown, _options?: unknown) => ({ id: "retry-job" }));
  const findAccepted = vi.fn(
    async (_params: unknown, _options?: unknown): Promise<DaemonRunRecord | null> => null,
  );
  const preflight = vi.fn(async (_params: unknown, _heldBy?: unknown) => {});
  const json = vi.fn();
  const ctx = {
    daemon: { enqueue, findAccepted, list: vi.fn(async () => []) },
    findRun: async () => source,
    waitForRunStart: async () => ({ id: "retry-job", runId: "retry", state: "running" }),
    serializeThreadMutation: async (_id: string, work: () => Promise<void>) => work(),
    json,
    requestError: (_res: unknown, error: unknown) => {
      throw error;
    },
    services: { preflightRunRequirements: preflight },
  } as unknown as RunRetryRouteContext;
  const req = { headers: { "idempotency-key": "exact-retry" } } as unknown as IncomingMessage;
  return { ctx, req, enqueue, findAccepted, preflight, json, source };
}

describe("a new run never inherits the source's per-request credit approval", () => {
  it("Exact Retry starts a new command without it, in the request, the replay read and the preflight", async () => {
    const f = retryFixture(projectRoot());
    await handleRunRetryRoute(f.ctx, "POST", "/runs/source/retry", f.req, {} as ServerResponse);
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    const [params, options] = f.enqueue.mock.calls[0]!;
    expect(params).not.toHaveProperty("creditApproval");
    expect(params).toMatchObject({ prompt: "work", retryOf: "source", parentRunId: "source" });
    expect(options).toMatchObject({
      operation: "run.retry",
      idempotencyRequest: { retryOf: "source" },
    });
    const [replayParams] = f.findAccepted.mock.calls[0]!;
    expect(replayParams).not.toHaveProperty("creditApproval");
    const [preflightParams] = f.preflight.mock.calls[0]!;
    expect(preflightParams).not.toHaveProperty("creditApproval");
  });

  it("Run Again omits it from the editable draft and discloses the omission", async () => {
    const f = retryFixture(projectRoot());
    await handleRunRetryRoute(f.ctx, "GET", "/runs/source/run-again", f.req, {} as ServerResponse);
    const draft = f.json.mock.calls[0]?.[2] as {
      request: Record<string, unknown>;
      differences: { field: string; change: string; reason: string }[];
    };
    expect(draft.request).not.toHaveProperty("creditApproval");
    expect(draft.request).toMatchObject({ prompt: "work" });
    expect(draft.differences).toContainEqual({
      field: "creditApproval",
      change: "omitted",
      reason: "a credit approval is per request and is never inherited by a new editable run",
    });
    // A source without an approval has nothing to disclose.
    const plain = retryFixture(projectRoot());
    delete (plain.source.params as Record<string, unknown>)["creditApproval"];
    await handleRunRetryRoute(
      plain.ctx,
      "GET",
      "/runs/source/run-again",
      plain.req,
      {} as ServerResponse,
    );
    const plainDraft = plain.json.mock.calls[0]?.[2] as { differences: { field: string }[] };
    expect(plainDraft.differences.map((entry) => entry.field)).not.toContain("creditApproval");
  });

  it("a decision rerun starts its follow-up without it", async () => {
    const root = projectRoot();
    const rec = sourceRecord(root);
    const enqueue = vi.fn(async (_params: unknown, _options?: unknown) => ({
      id: "rerun-job",
      reused: false,
    }));
    const json = vi.fn();
    const ctx = {
      daemon: { enqueue, list: vi.fn(async () => []) },
      serializeThreadMutation: async (_id: string, work: () => Promise<void>) => work(),
      waitForRunStart: async () => ({ id: "rerun-job", state: "queued" }),
      json,
      appendAudit: vi.fn(),
      requestError: (_res: unknown, error: unknown) => {
        throw error;
      },
    } as unknown as DecisionRerunContext;
    await rerunWithFeedback(
      ctx,
      rec,
      {
        action: "rerun_with_feedback",
        feedback: "tighten the tests",
        findingIds: [],
        acceptedRisks: [],
      },
      "rerun-key",
      {} as ServerResponse,
    );
    const [params] = enqueue.mock.calls[0]!;
    expect(params).not.toHaveProperty("creditApproval");
    expect(params).toMatchObject({ parentRunId: "source" });
    expect(params).toHaveProperty("prompt", expect.stringContaining("tighten the tests"));
    // The audit row of this rerun discloses what it omitted.
    expect(ctx.appendAudit).toHaveBeenCalledWith(
      rec,
      expect.objectContaining({ omitted_controls: ["creditApproval"] }),
    );
  });

  it("a continuation inherits its groups, never the predecessor's approval", async () => {
    const root = projectRoot();
    const predecessor = {
      id: "job-1",
      runId: "run-1",
      state: "succeeded",
      params: {
        prompt: "first",
        mode: "agent",
        scope: { kind: "project", root },
        execution: { isolation: "envelope" },
        creditApproval: APPROVAL,
      },
    };
    const daemon = { list: async () => [predecessor] };
    const inherited = await readContinuationBody(daemon, { continueFrom: "run-1", prompt: "next" });
    expect(inherited.body).toMatchObject({ mode: "agent", continueFrom: "run-1" });
    expect(inherited.body).not.toHaveProperty("creditApproval");
    const explicit = await readContinuationBody(daemon, {
      continueFrom: "run-1",
      prompt: "next",
      creditApproval: OTHER_APPROVAL,
    });
    expect(explicit.body).toHaveProperty("creditApproval", OTHER_APPROVAL);
  });
});

describe("thread turn retry", () => {
  function fixture(root: string) {
    const params = {
      prompt: "work",
      mode: "agent",
      scope: { kind: "project", root },
      execution: { isolation: "live" },
      threadId: "th-1",
      turnId: "tn-1",
      creditApproval: APPROVAL,
    };
    const job = { id: "job-1", state: "failed", createdAt: "2026-12-15T00:00:00.000Z", params };
    const enqueue = vi.fn(
      async (_params: unknown, _options: { operation?: string; idempotencyRequest?: unknown }) => ({
        id: "job-2",
      }),
    );
    const findAccepted = vi.fn(
      async (_params: unknown, _options?: unknown): Promise<DaemonRunRecord | null> => null,
    );
    const json = vi.fn();
    const ctx = {
      json,
      threadTurnChains: new Map<string, Promise<void>>(),
      daemon: { list: vi.fn(async () => [job]), findAccepted, enqueue },
      threadDetail: async () => ({
        thread: { id: "th-1", state: "active" },
        sessions: [],
        turns: [
          {
            id: "tn-1",
            run_id: null,
            enqueue_error: { retryable: true, code: "start_claim_pending" },
          },
        ],
      }),
      waitForRunStart: async (jobId: string) => ({ id: jobId, state: "queued" }),
      isTerminalState: () => false,
    } as unknown as ThreadTurnRouteCtx;
    return { ctx, enqueue, findAccepted, json, params };
  }

  it("replays the refused turn's recorded params verbatim except the approval", async () => {
    const f = fixture(projectRoot());
    await handleThreadTurnRetry(f.ctx, {} as ServerResponse, "th-1", "tn-1", "turn-retry-key");
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    const [params, options] = f.enqueue.mock.calls[0]!;
    expect(params).not.toHaveProperty("creditApproval");
    expect(params).toMatchObject({
      prompt: "work",
      mode: "agent",
      threadId: "th-1",
      turnId: "tn-1",
      execution: { isolation: "live" },
    });
    expect(options.operation).toBe("thread.turn.retry");
    expect(options.idempotencyRequest).not.toHaveProperty("creditApproval");
    const [replayParams] = f.findAccepted.mock.calls[0]!;
    expect(replayParams).not.toHaveProperty("creditApproval");
    expect(replayParams).toMatchObject({ turnId: "tn-1" });
    // The recorded params themselves are not mutated by the replay.
    expect(f.params).toHaveProperty("creditApproval", APPROVAL);
  });
});

describe("thread turn create", () => {
  function fixture(root: string, threadExtra: Record<string, unknown> = {}) {
    const enqueue = vi.fn(
      async (
        _params: unknown,
        _options: { operation?: string; idempotencyKey?: string; idempotencyRequest?: unknown },
      ) => ({ id: "job-1" }),
    );
    const createThreadTurn = vi.fn(
      async (_id: string, _prompt: string, _options: { idempotency: { request: unknown } }) => ({
        id: "tn-1",
      }),
    );
    const json = vi.fn();
    const thread = {
      id: "th-1",
      state: "active",
      repo: { root },
      mode: "agent",
      auth_preference: "auto",
      access: null,
      head_run_id: null,
      primary_harness: null,
      eligible_harnesses: [],
      run_ids: [],
      ...threadExtra,
    };
    const ctx = {
      json,
      threadTurnChains: new Map<string, Promise<void>>(),
      daemon: { findAccepted: vi.fn(async () => null), enqueue, list: vi.fn(async () => []) },
      threadDetail: async () => ({ thread, sessions: [], turns: [] }),
      createThreadTurn,
      findThreadTurnByIdempotency: vi.fn(async () => null),
      normalizeStart: (parsed: Parameters<typeof normalizeRunStart>[0]) =>
        normalizeRunStart(parsed, { deferExecutionWorkspaceAvailability: true }),
      isTerminalState: () => false,
      waitForRunStart: async (jobId: string) => ({ id: jobId, state: "queued" }),
      readRunArtifactText: async (_runId: string, relPath: string) =>
        relPath === "final/plan.md" ? "# approved plan" : null,
      resolveRunArtifactPath: async () => join(root, "final", "plan.md"),
    } as unknown as ThreadTurnRouteCtx;
    return { ctx, enqueue, createThreadTurn, json };
  }

  it("carries the approval into the run command and into the turn's durable key", async () => {
    const f = fixture(projectRoot());
    const body = ControlThreadTurnRequest.parse({ prompt: "work", creditApproval: APPROVAL });
    await handleThreadTurnCreate(f.ctx, {} as ServerResponse, "th-1", body, "turn-key");
    expect(f.enqueue).toHaveBeenCalledTimes(1);
    const [params, options] = f.enqueue.mock.calls[0]!;
    expect(params).toHaveProperty("creditApproval", APPROVAL);
    expect(params).toMatchObject({ threadId: "th-1", turnId: "tn-1" });
    expect(options.operation).toBe("thread.turn.create");
    expect(options.idempotencyKey).toBe("turn-key");
    expect(options.idempotencyRequest).toEqual({ threadId: "th-1", body });
    const [, , turnOptions] = f.createThreadTurn.mock.calls[0]!;
    expect(turnOptions.idempotency.request).toEqual({ threadId: "th-1", body });
  });

  it("keeps the approval on an implement-plan handoff", async () => {
    const f = fixture(projectRoot(), { run_ids: ["plan-run"], head_run_id: "plan-run" });
    const body = ControlThreadTurnRequest.parse({
      prompt: "Implement this plan.",
      planRunId: "plan-run",
      creditApproval: APPROVAL,
    });
    await handleThreadTurnCreate(f.ctx, {} as ServerResponse, "th-1", body, "plan-key");
    const [params] = f.enqueue.mock.calls[0]!;
    expect(params).toHaveProperty("creditApproval", APPROVAL);
    expect(params).toMatchObject({
      mode: "agent",
      planRunId: "plan-run",
      planRef: {
        runId: "plan-run",
        path: join(projectRootOf(params as Record<string, unknown>), "final", "plan.md"),
      },
    });
    expect(params).toHaveProperty("prompt", expect.stringContaining("Implement the approved plan"));
  });

  it("a turn without an approval sends none", async () => {
    const f = fixture(projectRoot());
    const body = ControlThreadTurnRequest.parse({ prompt: "work" });
    await handleThreadTurnCreate(f.ctx, {} as ServerResponse, "th-1", body, "plain-key");
    const [params, options] = f.enqueue.mock.calls[0]!;
    expect(params).not.toHaveProperty("creditApproval");
    expect(options).toMatchObject({ idempotencyRequest: { threadId: "th-1", body } });
  });
});

function projectRootOf(params: Record<string, unknown>): string {
  const scope = params["scope"] as { root: string };
  return scope.root;
}

describe("start claims bind the approval", () => {
  function fixture(root: string) {
    const enqueue = vi.fn(
      async (
        _params: unknown,
        _options: { startClaim?: string; idempotencyRequest?: unknown },
      ) => ({ id: "job-1", state: "queued" }),
    );
    const json = vi.fn();
    const state: { issued: { requestDigest: string; submittedDigest: string } | null } = {
      issued: null,
    };
    const mismatch = (field: string) =>
      Object.assign(new Error(`start claim cl-1 binds a different ${field}`), {
        code: "start_claim_mismatch",
        status: 409,
        retryable: false,
        context: { field },
      });
    const claims: StartClaimRouteServices = {
      async issueStartClaim(input) {
        const issued = {
          requestDigest: hashJson(input.request),
          submittedDigest:
            input.submittedRequest === undefined ? "" : hashJson(input.submittedRequest),
        };
        state.issued = issued;
        return {
          claimId: "cl-1",
          operation: input.operation,
          threadId: input.threadId,
          requestDigest: issued.requestDigest,
          state: "open" as const,
          issuedAt: "2026-12-15T00:00:00.000Z",
        };
      },
      async matchStartClaim(_claimId, input) {
        const issued = state.issued;
        if (!issued) throw new Error("no claim was issued");
        if (input.request !== undefined && hashJson(input.request) !== issued.requestDigest)
          throw mismatch("requestDigest");
        if (
          input.submittedRequest !== undefined &&
          hashJson(input.submittedRequest) !== issued.submittedDigest
        )
          throw mismatch("requestDigest");
        return {
          claimId: "cl-1",
          operation: input.operation,
          threadId: input.threadId,
          requestDigest: issued.requestDigest,
          state: "open" as const,
          issuedAt: "2026-12-15T00:00:00.000Z",
        };
      },
      async settleStartClaim() {
        throw new Error("settle is not part of this test");
      },
      async startClaimsDurable() {},
    };
    const issuedInputs: Parameters<StartClaimRouteServices["issueStartClaim"]>[0][] = [];
    const matchedInputs: Parameters<StartClaimRouteServices["matchStartClaim"]>[1][] = [];
    const base = {
      daemon: {
        enqueue,
        findAccepted: vi.fn(async () => null),
        list: vi.fn(async () => []),
      },
      services: {
        ...claims,
        issueStartClaim: async (
          input: Parameters<StartClaimRouteServices["issueStartClaim"]>[0],
        ) => {
          issuedInputs.push(input);
          return claims.issueStartClaim(input);
        },
        matchStartClaim: async (
          claimId: string,
          input: Parameters<StartClaimRouteServices["matchStartClaim"]>[1],
        ) => {
          matchedInputs.push(input);
          return claims.matchStartClaim(claimId, input);
        },
      },
      storeId: () => STORE_ID,
      waitForRunStart: async (jobId: string) => ({ id: jobId, state: "queued" }),
      json,
      requestError: (_res: unknown, error: unknown) => {
        throw error;
      },
    };
    const request = (body: unknown) =>
      ({
        headers: { "idempotency-key": "claim-key" },
        [Symbol.asyncIterator]: undefined,
        body,
      }) as unknown as IncomingMessage;
    const ctx = {
      ...base,
      readBody: async (req: IncomingMessage) => (req as unknown as { body: unknown }).body,
    };
    return { ctx, enqueue, json, request, issuedInputs, matchedInputs };
  }

  const body = (approval?: unknown) => ({
    prompt: "work",
    mode: "agent",
    scope: { kind: "project", root: undefined as string | undefined },
    ...(approval === undefined ? {} : { creditApproval: approval }),
  });

  it("issues for the exact body and accepts only that approval through the claim", async () => {
    const root = projectRoot();
    const f = fixture(root);
    const issuedBody = { ...body(APPROVAL), scope: { kind: "project", root } };
    await handleStartClaimRoute(
      f.ctx as never,
      "POST",
      "/start-claims/runs",
      f.request(issuedBody),
      {} as ServerResponse,
    );
    expect(f.issuedInputs[0]?.request).toHaveProperty("creditApproval", APPROVAL);
    expect(f.issuedInputs[0]?.submittedRequest).toHaveProperty("creditApproval", APPROVAL);

    await handleStartClaimRoute(
      f.ctx as never,
      "POST",
      "/start-claims/cl-1/runs",
      f.request(issuedBody),
      {} as ServerResponse,
    );
    expect(f.matchedInputs[0]?.submittedRequest).toHaveProperty("creditApproval", APPROVAL);
    expect(f.matchedInputs[1]?.request).toHaveProperty("creditApproval", APPROVAL);
    const [params, options] = f.enqueue.mock.calls[0]!;
    expect(params).toHaveProperty("creditApproval", APPROVAL);
    expect(options.startClaim).toBe("cl-1");
    expect(options.idempotencyRequest).toHaveProperty("creditApproval", APPROVAL);
  });

  it.each([
    ["omitted", undefined],
    ["a different revision", OTHER_APPROVAL],
  ])("refuses a claimed create whose approval is %s", async (_label, approval) => {
    const root = projectRoot();
    const f = fixture(root);
    await handleStartClaimRoute(
      f.ctx as never,
      "POST",
      "/start-claims/runs",
      f.request({ ...body(APPROVAL), scope: { kind: "project", root } }),
      {} as ServerResponse,
    );
    await expect(
      handleStartClaimRoute(
        f.ctx as never,
        "POST",
        "/start-claims/cl-1/runs",
        f.request({ ...body(approval), scope: { kind: "project", root } }),
        {} as ServerResponse,
      ),
    ).rejects.toMatchObject({ code: "start_claim_mismatch", status: 409 });
    expect(f.enqueue).not.toHaveBeenCalled();
  });
});
