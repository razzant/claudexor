import { describe, expect, it, vi } from "vitest";
import {
  DaemonControlApiServer,
  inlineContentDisposition,
  normalizeRunStartRequest,
  type DaemonControlApiOptions,
  type DaemonFacadeClient,
  type DaemonRunRecord,
  type ControlOperatorDecisionRecord,
} from "./daemon-server.js";
import { BulkExecutor } from "./bulk-executor.js";
import { lruGet, lruSet } from "./run-list.js";
import { producedRepoRoot, resolveProducedRoot } from "./artifact-serve-routes.js";
import { unboundRunStartResponse } from "./run-start.js";
import {
  CONTROL_STORE_IDENTITY_HEADER,
  ControlHarnessAccountCatalog,
  ControlHarnessAccountModelsResponse,
} from "@claudexor/schema";
import { OPERATION_CATALOG } from "./operation-catalog.js";
import {
  chmodSync,
  existsSync,
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  utimesSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runRetentionPass } from "./retention.js";
import { connect } from "node:net";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { readControlRequestBody } from "./request-body.js";
import { execFileSync } from "node:child_process";
import { processTiming, projectRuntimeDir, sha256 } from "@claudexor/util";
import { createRevertAnchorFromPatchOrNull } from "@claudexor/workspace";
import {
  requiredActionsFor,
  ControlQuotaResponse,
  ControlQuotaFreshnessResponse,
  SCHEMA_VERSION,
  validateRunFactsInvariants,
  type ControlSetupJob,
} from "@claudexor/schema";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { parseCodexEvent } from "../../harness-codex/src/parse.js";
import { parseClaudeEvent } from "../../harness-claude/src/parse.js";
import {
  createAttemptTelemetry,
  observeAttemptTelemetry,
  attemptTelemetryRecord,
  aggregateRunTokenUsage,
} from "../../orchestrator/src/attemptTelemetry.js";
import { rmSync as __rmSyncReap } from "node:fs";
import { afterAll as __afterAllReap } from "vitest";

// W-h: reap every temp dir this suite creates so the gate stops leaking tmpdirs.
const __reapDirs: string[] = [];
function reapMk(...args: Parameters<typeof mkdtempSync>): string {
  const dir = mkdtempSync(...args);
  __reapDirs.push(dir);
  return dir;
}
__afterAllReap(() => {
  for (const dir of __reapDirs.splice(0)) __rmSyncReap(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function apiFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  if (input instanceof Request) return globalThis.fetch(input, init);
  const url = new URL(String(input));
  if (url.pathname !== "/healthz" && !url.pathname.startsWith("/v2/")) {
    url.pathname = `/v2${url.pathname}`;
  }
  const headers = new Headers(init.headers);
  if (url.pathname !== "/healthz" && url.pathname !== "/v2/handshake") {
    headers.set("X-Claudexor-Protocol-Major", "3");
  }
  if (
    (init.method ?? "GET").toUpperCase() === "POST" &&
    (url.pathname === "/v2/runs" ||
      url.pathname === "/v2/projects" ||
      url.pathname === "/v2/threads" ||
      /^\/v2\/runs\/[^/]+\/apply$/.test(url.pathname) ||
      /^\/v2\/threads\/[^/]+\/apply$/.test(url.pathname) ||
      /^\/v2\/threads\/[^/]+\/turns(?:\/[^/]+\/retry)?$/.test(url.pathname)) &&
    !headers.has("Idempotency-Key")
  ) {
    headers.set("Idempotency-Key", `test-${crypto.randomUUID()}`);
  }
  return globalThis.fetch(url, { ...init, headers });
}

function inMemoryDeliveryServices() {
  const byKey = new Map<
    string,
    { id: string; state: string; result?: unknown; error?: string; errorCode?: string }
  >();
  return {
    beginDelivery: async (
      _params: unknown,
      input: { key: string; operation: string; request: unknown },
    ) => {
      const key = `${input.operation}:${input.key}`;
      const prior = byKey.get(key);
      if (prior) return { ...prior, reused: true };
      const record = { id: `delivery-${byKey.size + 1}`, state: "running" };
      byKey.set(key, record);
      return { ...record, reused: false };
    },
    completeDelivery: async (id: string, result: unknown) => {
      const record = [...byKey.values()].find((candidate) => candidate.id === id);
      if (record) Object.assign(record, { state: "succeeded", result });
    },
    failDelivery: async (id: string, error: unknown) => {
      const record = [...byKey.values()].find((candidate) => candidate.id === id);
      if (record)
        Object.assign(record, {
          state: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
    },
  };
}

describe("normalizeRunStart prompt validation", () => {
  const projectScope = () => ({ scope: { kind: "project" as const, root: tmpdir() } });
  it("rejects an empty prompt (no silent no-op)", () => {
    expect(() =>
      normalizeRunStartRequest({ ...projectScope(), prompt: "", mode: "agent" }),
    ).toThrowError(/prompt must not be empty/);
  });
  it("rejects a whitespace-only prompt", () => {
    expect(() =>
      normalizeRunStartRequest({ ...projectScope(), prompt: "   \n\t ", mode: "agent" }),
    ).toThrowError(/prompt must not be empty/);
  });
  it("accepts a real prompt", () => {
    expect(() =>
      normalizeRunStartRequest({ ...projectScope(), prompt: "do the thing", mode: "agent" }),
    ).not.toThrow();
  });
  it("preserves typed protected path approvals", () => {
    const req = normalizeRunStartRequest({
      ...projectScope(),
      prompt: "update tests",
      mode: "agent",
      protectedPathApprovals: [
        { path: "packages/**/*.test.ts", reason: "test authoring requested" },
      ],
    });
    expect(req.protectedPathApprovals?.[0]?.path).toBe("packages/**/*.test.ts");
    expect(req.protectedPathApprovals?.[0]?.reason).toBe("test authoring requested");
  });
  it("rejects Agent write/review controls on read-only modes", () => {
    const controls = [
      { reviewerPanel: [{ harness: "claude" }] },
      { reviewerModels: { anthropic: "claude-opus-4-8" } },
      { reviewerEfforts: { anthropic: "max" } },
      { protectedPathApprovals: [{ path: "packages/**" }] },
      { synthesis: "never" },
      { tests: [{ program: "true" }] },
      { denyPaths: ["private/**"] },
    ];
    for (const mode of ["ask", "plan"] as const) {
      for (const control of controls) {
        expect(() =>
          normalizeRunStartRequest({
            ...projectScope(),
            prompt: "read only",
            mode,
            ...control,
          }),
        ).toThrowError(/only applies to agent/);
      }
    }
  });
  it("treats empty reviewer maps and approval arrays as absent on read-only modes", () => {
    for (const mode of ["ask", "plan"] as const) {
      expect(() =>
        normalizeRunStartRequest({
          ...projectScope(),
          prompt: "read only",
          mode,
          reviewerModels: {},
          reviewerEfforts: {},
          protectedPathApprovals: [],
        }),
      ).not.toThrow();
    }
  });
  it("accepts outputSchema for Ask but rejects it for Plan", () => {
    const outputSchema = { type: "object", properties: {} };
    expect(() =>
      normalizeRunStartRequest({
        ...projectScope(),
        prompt: "answer",
        mode: "ask",
        outputSchema,
      }),
    ).not.toThrow();
    expect(() =>
      normalizeRunStartRequest({
        ...projectScope(),
        prompt: "plan",
        mode: "plan",
        outputSchema,
      }),
    ).toThrowError(/outputSchema applies to agent\/ask runs/);
  });
  it("rejects live execution on read-only modes", () => {
    for (const mode of ["ask", "plan"] as const) {
      expect(() =>
        normalizeRunStartRequest({
          ...projectScope(),
          prompt: "read only",
          mode,
          execution: { isolation: "live" },
        }),
      ).toThrowError(/only supported for agent runs/);
    }
  });
  it("accepts the complete review and approval control set on Agent runs", () => {
    expect(() =>
      normalizeRunStartRequest({
        ...projectScope(),
        prompt: "do the thing",
        mode: "agent",
        reviewerPanel: [{ harness: "claude" }],
        reviewerModels: { anthropic: "claude-opus-4-8" },
        reviewerEfforts: { anthropic: "max" },
        protectedPathApprovals: [{ path: "packages/**/*.test.ts" }],
      }),
    ).not.toThrow();
  });
  // Council (INV-031) is a PLAN strategy; `--n` on a plan is legal ONLY with it.
  it("accepts council on a plan run", () => {
    expect(() =>
      normalizeRunStartRequest({
        ...projectScope(),
        prompt: "plan it",
        mode: "plan",
        council: true,
      }),
    ).not.toThrow();
  });
  it("accepts --n with council on a plan run", () => {
    expect(() =>
      normalizeRunStartRequest({
        ...projectScope(),
        prompt: "plan it",
        mode: "plan",
        council: true,
        n: 3,
      }),
    ).not.toThrow();
  });
  it("rejects council on a non-plan mode", () => {
    expect(() =>
      normalizeRunStartRequest({
        ...projectScope(),
        prompt: "do it",
        mode: "agent",
        council: true,
      }),
    ).toThrowError(/council is a plan strategy/);
  });
  it("rejects --n on a plan run WITHOUT council", () => {
    expect(() =>
      normalizeRunStartRequest({ ...projectScope(), prompt: "plan it", mode: "plan", n: 3 }),
    ).toThrowError(/council membership width|pass --council/);
  });
  it("leaves council width above the default to the startup-frozen config cap", () => {
    expect(
      normalizeRunStartRequest({
        ...projectScope(),
        prompt: "plan it",
        mode: "plan",
        council: true,
        n: 9,
      }).n,
    ).toBe(9);
  });
});

describe("remote project file headers", () => {
  it("preserves a Unicode filename through RFC 5987 without exposing it in the ASCII fallback", () => {
    expect(inlineContentDisposition('отчёт "финал".png')).toBe(
      "inline; filename=\"_____ _______.png\"; filename*=UTF-8''%D0%BE%D1%82%D1%87%D1%91%D1%82%20%22%D1%84%D0%B8%D0%BD%D0%B0%D0%BB%22.png",
    );
  });

  it("removes CRLF from both filename projections", () => {
    const header = inlineContentDisposition("safe\r\nX-Evil: yes.txt");
    expect(header).not.toContain("\r");
    expect(header).not.toContain("\n");
    expect(header).toContain("filename*=UTF-8''safe__X-Evil%3A%20yes.txt");
  });
});

describe("DaemonControlApiServer", () => {
  const token = "daemon-token-123";
  const readyIdentity = {};
  const startAgentBody = () =>
    JSON.stringify({ prompt: "hello", mode: "agent", scope: { kind: "project", root: tmpdir() } });

  const setupJobFixture = (overrides: Partial<ControlSetupJob> = {}): ControlSetupJob => {
    const state = overrides.state ?? "running";
    const harness = overrides.harness ?? "codex";
    const binding = {
      attemptId: "attempt-setup-stream",
      challengeDigest: "a".repeat(64),
      requestDigest: "b".repeat(64),
      disclosure: {
        schemaVersion: 1 as const,
        protocolVersion: 1 as const,
        harness,
        requested: "subscription" as const,
        requiredRoute: "vendor_native" as const,
        requiredSource: "native_session" as const,
        networkScope: "selected_harness_only" as const,
        billingKnowledge: "unknown" as const,
        incrementalCostKnowledge: "unknown" as const,
        mayConsumeQuota: true,
        generatedAt: "2026-01-01T00:00:00.000Z",
      },
    };
    return {
      jobId: "setup-stream",
      harness,
      action: "login",
      state,
      phase: "verifying",
      command: `${harness} login`,
      guideUrl: null,
      message: "running",
      createdAt: "2026-01-01T00:00:00.000Z",
      startedAt: "2026-01-01T00:00:01.000Z",
      finishedAt: null,
      profileId: null,
      authCapability:
        state === "interrupted_unknown"
          ? {
              ...binding,
              state: "interrupted_unknown",
              startedAt: "2026-01-01T00:00:01.000Z",
              interruptedAt: "2026-01-01T00:00:02.000Z",
            }
          : { ...binding, state: "running", startedAt: "2026-01-01T00:00:01.000Z" },
      ...overrides,
      transport: overrides.transport ?? "daemon",
    };
  };

  const setupEventFixture = (
    job: ControlSetupJob,
    cursor: string,
    previousCursor: string | null,
    sequence: number,
  ) => ({
    jobId: job.jobId,
    cursor,
    previousCursor,
    sequence,
    time: "2026-01-01T00:00:02.000Z",
    kind: "status" as const,
    state: job.state,
    message: job.message,
    job,
  });

  /** A persisted thread record in the given lifecycle state (lifecycle route tests). */
  function lifecycleThread(state: "active" | "trashed" | "purged") {
    const now = new Date().toISOString();
    return {
      schema_version: 2,
      id: "th-lifecycle",
      created_at: now,
      updated_at: now,
      repo: { root: tmpdir(), base_ref: "HEAD" },
      title: "lifecycle thread",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      eligible_harnesses: [],
      run_ids: [],
      head_run_id: null,
      state,
    };
  }

  function fakeDaemon(options: { runFacts?: "blocked" | "clean" } = {}): {
    daemon: DaemonFacadeClient;
    record: DaemonRunRecord;
    cancelled: string[];
  } {
    const runDir = reapMk(join(tmpdir(), "claudexor-control-run-"));
    mkdirSync(runDir, { recursive: true });
    mkdirSync(join(runDir, "final"), { recursive: true });
    mkdirSync(join(runDir, "arbitration"), { recursive: true });
    mkdirSync(join(runDir, "context"), { recursive: true });
    mkdirSync(join(runDir, "reviews"), { recursive: true });
    writeFileSync(join(runDir, "final", "summary.md"), "# Summary\n\nDone.\n");
    const patch = "diff --git a/x b/x\n";
    writeFileSync(join(runDir, "final", "patch.diff"), patch);
    writeFileSync(
      join(runDir, "final", "work_product.yaml"),
      `id: wp-test\nkind: patch\nsource_task_id: task-d1\nmeta:\n  patch_sha256: ${sha256(patch)}\n`,
    );
    writeFileSync(
      join(runDir, "context", "task.yaml"),
      [
        "schema_version: 2",
        "task_id: task-d1",
        "created_at: 2026-07-15T00:00:00.000Z",
        "repo:",
        `  root: ${JSON.stringify(runDir)}`,
        "  base_ref: HEAD",
        "mode:",
        "  kind: agent",
        "user_intent:",
        "  raw: test run",
        "tests:",
        "  commands: []",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(runDir, "arbitration", "decision.yaml"),
      // The optional blocked RunFacts receipt intentionally contradicts this
      // clean legacy artifact and must remain authoritative.
      "winner: a01\nfacts:\n  lifecycle: succeeded\n  review: approved\n  checks: passed\n  noChanges: false\n  reason: null\nverification_basis: both\nfinal_verify:\n  attempted: true\n  applied_cleanly: true\n  gates_passed: true\n",
    );
    writeFileSync(
      join(runDir, "final", "telemetry.yaml"),
      [
        "schema_version: 2",
        "run_id: run-d1",
        "task_id: task-d1",
        "mode: agent",
        "requested_access: external_sandbox_full",
        "effective_access: external_sandbox_full",
        "external_context_policy: auto",
        "effective_web_mode: auto",
        "web_required: false",
        "web:",
        "  required: false",
        "  policy: auto",
        "  effective_mode: auto",
        "  attempted: false",
        "  satisfied: false",
        "  status: none",
        "  tool: null",
        "  target: null",
        "  error_summary: null",
        "attempts: []",
        "request_requirements:",
        "  - capability: browser",
        "    harness_id: codex",
        "    eligible: true",
        "    requested: true",
        "    effective: true",
        "    reason: effective",
        "    evidence_refs:",
        "      - manifest:codex:browser_tool",
        "tool_warnings_total: 0",
        "generated_at: 2026-07-15T00:00:00.000Z",
        "",
      ].join("\n"),
    );
    if (options.runFacts) {
      const blocked = options.runFacts === "blocked";
      const authoritativeOutcome = {
        lifecycle: "succeeded" as const,
        noChanges: false,
        checks: blocked ? ("failed" as const) : ("passed" as const),
        review: blocked ? ("blocked" as const) : ("approved" as const),
        reason: null,
      };
      const authoritativeEligibility = blocked
        ? {
            eligible: false,
            state: "needs_review",
            reason: "Canonical terminal receipt requires review.",
            requiredAction: "Record an operator decision.",
          }
        : { eligible: true, state: "ok", reason: null, requiredAction: null };
      const runFacts = validateRunFactsInvariants({
        schema_version: SCHEMA_VERSION,
        run_id: "run-d1",
        task_id: "task-d1",
        mode: "agent",
        outcome: authoritativeOutcome,
        deliverable: {
          present: true,
          kind: "patch",
          path: "final/patch.diff",
          producer_attempt_id: "a01",
        },
        participants: {
          planners: 0,
          attempts: [
            {
              attempt_id: "a01",
              harness_id: "claude",
              role: "candidate",
              deliverable_present: true,
              status: "success",
            },
          ],
        },
        gates: {
          configured: true,
          required: 1,
          total: 1,
          executed: true,
          state: blocked ? "failed" : "passed",
          receipt_attempt_id: "a01",
        },
        review: {
          state: blocked ? "blocked" : "approved",
          blocker_ids: blocked ? ["f-block"] : [],
          blockers: blocked ? 1 : 0,
        },
        apply: {
          eligibility: authoritativeEligibility,
          operator_decision_present: false,
        },
        required_actions: requiredActionsFor(authoritativeOutcome, false),
        generated_at: "2026-07-15T00:00:00.000Z",
      });
      writeFileSync(join(runDir, "final", "run_facts.yaml"), stringifyYaml(runFacts));
    }
    mkdirSync(join(runDir, "attempts", "a01"), { recursive: true });
    mkdirSync(join(runDir, "attempts", "a02"), { recursive: true });
    writeFileSync(
      join(runDir, "attempts", "a01", "attempt.yaml"),
      [
        "attempt_id: a01",
        "harness_id: claude",
        "label: A",
        "cost_usd: 0.42",
        "cost_estimated: false",
        "errored: false",
        "gates:",
        "  - id: g1",
        "    status: passed",
        "  - id: g2",
        "    status: passed",
        "diffstat:",
        "  files: 3",
        "  additions: 25",
        "  deletions: 4",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(runDir, "reviews", "a02.yaml"),
      [
        "review_verified: false",
        "final_review_clean: false",
        "findings:",
        "  - id: f-block",
        "    severity: BLOCK",
        "    status: accepted",
        "    category: correctness",
        "    claim: broken thing",
        "    evidence:",
        "      files:",
        "        - path: src/app.ts",
        "          lines: '1'",
        "    reviewer:",
        "      harness_id: codex",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(runDir, "attempts", "a02", "attempt.yaml"),
      [
        "attempt_id: a02",
        "harness_id: codex",
        "label: B",
        "cost_usd: 0.1",
        "cost_estimated: true",
        "errored: true",
        "errors:",
        "  - spawn E2BIG",
        "gates:",
        "  - id: g1",
        "    status: failed",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(runDir, "reviews", "a01.yaml"),
      [
        "review_verified: true",
        "final_review_clean: true",
        "findings:",
        "  - id: f-test",
        "    severity: WARN",
        "    category: correctness",
        "    claim: persisted finding",
        "    evidence:",
        "      files:",
        "        - path: src/app.ts",
        "          lines: '12'",
        "    reviewer:",
        "      harness_id: claude",
        "      requested_effort: max",
        "      route_proof_status: verified",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(runDir, "events.jsonl"),
      [
        JSON.stringify({
          ts: new Date().toISOString(),
          run_id: "run-d1",
          task_id: "task-d1",
          type: "run.created",
          payload: {},
        }),
        JSON.stringify({
          ts: new Date().toISOString(),
          run_id: "run-d1",
          task_id: "task-d1",
          type: "harness.event",
          payload: {
            harness_id: "codex",
            attempt_id: "a01",
            type: "usage",
            title: "usage: 100 in / 20 out",
            usage: { input_tokens: 100, output_tokens: 20, cost_usd: 0.1234, estimated: true },
          },
        }),
        JSON.stringify({
          ts: new Date().toISOString(),
          run_id: "run-d1",
          task_id: "task-d1",
          type: "reviewer.started",
          payload: {
            harness_id: "codex",
            provider_family: "openai",
            requested_model: "gpt-5.5",
            requested_effort: "xhigh",
            artifact_dir: "reviews/a01-reviewers/01-codex",
          },
        }),
        JSON.stringify({
          ts: new Date().toISOString(),
          run_id: "run-d1",
          task_id: "task-d1",
          type: "reviewer.completed",
          payload: {
            harness_id: "codex",
            provider_family: "openai",
            requested_model: "gpt-5.5",
            requested_effort: "xhigh",
            route_proof_status: "verified",
            duration_ms: 1200,
            artifact_dir: "reviews/a01-reviewers/01-codex",
          },
        }),
        JSON.stringify({
          ts: new Date().toISOString(),
          run_id: "run-d1",
          task_id: "task-d1",
          type: "reviewer.failed",
          payload: {
            harness_id: "claude",
            provider_family: "anthropic",
            requested_model: "opus",
            requested_effort: "high",
            message: "reviewer failed",
            artifact_dir: "reviews/a01-reviewers/02-claude",
          },
        }),
        JSON.stringify({
          ts: new Date().toISOString(),
          run_id: "run-d1",
          task_id: "task-d1",
          type: "finding.revalidated",
          payload: { attempt_id: "a01", severity: "WARN", status: "accepted" },
        }),
        JSON.stringify({
          ts: new Date().toISOString(),
          run_id: "run-d1",
          task_id: "task-d1",
          type: "run.completed",
          payload: { status: "success" },
        }),
        "",
      ].join("\n"),
    );
    const record: DaemonRunRecord = {
      id: "job-d1",
      state: "succeeded",
      runId: "run-d1",
      taskId: "task-d1",
      runDir,
      params: {
        prompt: "hello",
        mode: "agent",
        scope: { kind: "project", root: runDir, context: "auto" },
        harnesses: ["codex"],
        routingGoal: "auto",
      },
    };
    const cancelled: string[] = [];
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        return { id: record.id, state: "queued", reused: false };
      },
      async status(id: string) {
        if (id !== record.id) throw new Error("missing");
        return record;
      },
      async list() {
        return [record];
      },
      async cancel(id: string) {
        cancelled.push(id);
        return { ok: true };
      },
    };
    return { daemon, record, cancelled };
  }

  it("does not leave an HTTP listener when shutdown races startup", async () => {
    const { daemon } = fakeDaemon();
    const server = new DaemonControlApiServer({ ...readyIdentity, token, daemon });
    const starting = server.start();
    const stopping = server.stop();
    await stopping;
    await expect(starting).rejects.toMatchObject({ code: "daemon_stopping" });
    await expect(server.start()).rejects.toMatchObject({ code: "daemon_stopping" });
  });

  it("serves a simple loopback health probe", async () => {
    const { daemon } = fakeDaemon();
    const server = new DaemonControlApiServer({ token, daemon });
    const { host, port } = await server.start();
    const base = `http://${host}:${port}`;
    try {
      const healthy = await apiFetch(`${base}/healthz`);
      expect(healthy.status).toBe(200);
      expect(await healthy.json()).toEqual({ ok: true });
    } finally {
      await server.stop();
    }
  });

  it("requires v2 negotiation and serves the truthful operation catalog", async () => {
    const { daemon } = fakeDaemon();
    await withDaemonServer(daemon, async (base) => {
      const legacy = await globalThis.fetch(`${base}/runs`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(legacy.status).toBe(404);

      const incompatible = await globalThis.fetch(`${base}/v2/handshake`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ protocolMajor: 1, client: "test" }),
      });
      expect(incompatible.status).toBe(426);
      expect(await incompatible.json()).toMatchObject({ code: "incompatible_protocol_major" });

      const handshake = await apiFetch(`${base}/v2/handshake`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ protocolMajor: 3, client: "test" }),
      });
      expect(handshake.status).toBe(200);
      expect(await handshake.json()).toMatchObject({
        protocolMajor: 3,
        compatible: true,
        operationsPath: "/v2/operations",
        engine: { version: expect.any(String), sha: expect.any(String), entry: expect.any(String) },
      });

      const missingMajor = await globalThis.fetch(`${base}/v2/operations`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(missingMajor.status).toBe(426);
      expect(await missingMajor.json()).toMatchObject({ code: "handshake_required" });

      const catalog = await apiFetch(`${base}/v2/operations`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(catalog.status).toBe(200);
      const body = (await catalog.json()) as {
        protocolMajor: number;
        operations: {
          id: string;
          path: string;
          responseKind: string;
          responseSchema: string | null;
          errorSchema: string;
        }[];
      };
      expect(body.protocolMajor).toBe(3);
      expect(body.operations.every((operation) => operation.path.startsWith("/v2/"))).toBe(true);
      expect(new Set(body.operations.map((operation) => operation.id)).size).toBe(
        body.operations.length,
      );
      expect(
        body.operations.filter(
          (operation) => operation.responseKind === "json" && operation.responseSchema === null,
        ),
      ).toEqual([]);
      expect(body.operations.every((operation) => operation.errorSchema === "ControlProblem")).toBe(
        true,
      );
      expect(body.operations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "/v2/runs" }),
          expect.objectContaining({ path: "/v2/setup/jobs" }),
        ]),
      );

      // QA-054: the catalog emits `project` applicability for project-family
      // routes (previously every project route falsely reported `global`).
      const ops = body.operations as unknown as {
        method: string;
        path: string;
        applicability: string;
        idempotency: string;
        responseSchema: string | null;
        parameters: { name: string; location: string; required: boolean; enum: string[] | null }[];
      }[];
      const projectApplicable = ops.filter((o) => o.applicability === "project");
      expect(projectApplicable.length).toBeGreaterThanOrEqual(6);
      expect(
        ops.find((o) => o.method === "POST" && o.path === "/v2/projects/:id/relink")?.applicability,
      ).toBe("project");
      expect(ops.find((o) => o.method === "GET" && o.path === "/v2/projects")?.applicability).toBe(
        "project",
      );
      // Run/thread families keep their planes.
      expect(ops.find((o) => o.path === "/v2/runs/:id/events")?.applicability).toBe("run");

      // QA-055: located query/header parameter metadata on the descriptors.
      const harnesses = ops.find((o) => o.method === "GET" && o.path === "/v2/harnesses");
      expect(harnesses?.parameters.map((p) => p.name)).toEqual(["fresh", "all", "harness"]);
      expect(harnesses?.parameters.every((p) => p.location === "query")).toBe(true);
      const credentialProfiles = ops.find(
        (o) => o.method === "GET" && o.path === "/v2/credential-profiles",
      );
      expect(credentialProfiles?.parameters).toEqual([
        expect.objectContaining({
          name: "view",
          location: "query",
          enum: ["resources"],
        }),
        expect.objectContaining({
          name: "snapshot",
          location: "query",
          enum: ["true", "false"],
        }),
        // #138: API-key rows are negotiated; strict clients that omit it see none.
        expect.objectContaining({
          name: "includeApiKeys",
          location: "query",
          enum: ["true", "false"],
        }),
        // #819: post-6.6.4 QuotaSource names (agy_rate_limit) are negotiated.
        expect.objectContaining({
          name: "x-claudexor-quota-sources",
          location: "header",
          enum: ["1"],
        }),
        // #793: the typed vendor reason of a status is negotiated too.
        expect.objectContaining({
          name: "x-claudexor-profile-reasons",
          location: "header",
          enum: ["1"],
        }),
      ]);
      expect(credentialProfiles?.responseSchema).toBe("ControlCredentialProfilesQueryResponse");
      const models = ops.find((o) => o.path === "/v2/harnesses/:id/models");
      expect(models?.parameters.find((parameter) => parameter.name === "route")).toMatchObject({
        name: "route",
        location: "query",
        enum: ["local_session", "api_key"],
      });
      expect(models?.parameters.find((parameter) => parameter.name === "view")).toMatchObject({
        name: "view",
        location: "query",
        enum: ["accounts"],
      });
      expect(models?.responseSchema).toBe("ControlHarnessModelsQueryResponse");
      const runEvents = ops.find((o) => o.path === "/v2/runs/:id/events");
      expect(runEvents?.parameters.map((p) => `${p.name}:${p.location}`)).toEqual([
        "Last-Event-ID:header",
        "lastEventId:query",
      ]);
      // QA-075 / Ф2: extend's Idempotency-Key is OPTIONAL (keyless clients like
      // the installed macOS Extend button are supported), so the catalog
      // honestly declares `none` rather than `key_required` or `natural`.
      expect(ops.find((o) => o.path === "/v2/setup/jobs/:id/extend")?.idempotency).toBe("none");

      const missingIdempotencyKey = await globalThis.fetch(`${base}/v2/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "X-Claudexor-Protocol-Major": "3",
        },
        body: startAgentBody(),
      });
      expect(missingIdempotencyKey.status).toBe(400);
      expect(await missingIdempotencyKey.json()).toMatchObject({
        code: "idempotency_key_required",
        fieldErrors: { "Idempotency-Key": ["required for create operations"] },
      });
    });
  });

  it("carries scope.ephemeral from POST /threads to the thread service (INV-035)", async () => {
    const { daemon } = fakeDaemon();
    const repo = reapMk(join(tmpdir(), "claudexor-thread-ephemeral-"));
    const now = new Date().toISOString();
    const seen: Array<Record<string, unknown>> = [];
    const threadObj = (id: string): Record<string, unknown> => ({
      schema_version: 2,
      id,
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: null,
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    });
    await withDaemonServer(
      daemon,
      async (base) => {
        const post = async (scope: Record<string, unknown>, key: string) =>
          globalThis.fetch(`${base}/v2/threads`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              "X-Claudexor-Protocol-Major": "3",
              "Idempotency-Key": key,
            },
            body: JSON.stringify({ scope }),
          });
        expect((await post({ kind: "project", root: repo, ephemeral: true }, "eph-1")).status).toBe(
          200,
        );
        expect((await post({ kind: "project", root: repo }, "eph-2")).status).toBe(200);
        // The daemon gates auto-registration on this flag. Dropping it at the
        // route silently registers a root whose own published description
        // promises it is "never entered into the durable project registry".
        expect(seen.map((input) => input["ephemeral"])).toEqual([true, false]);
      },
      undefined,
      {
        createThread: async (input) => {
          seen.push(input as Record<string, unknown>);
          return threadObj(`th-${seen.length}`);
        },
      },
    );
  });

  it("projects request-validation errors as typed fieldErrors, not a Zod dump (QA-053)", async () => {
    const { daemon } = fakeDaemon();
    let createCalls = 0;
    await withDaemonServer(
      daemon,
      async (base) => {
        const res = await apiFetch(`${base}/threads`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ workspace: { mode: "in_place" } }),
        });
        expect(res.status).toBe(400);
        expect(res.headers.get("content-type")).toContain("application/problem+json");
        const body = (await res.json()) as {
          code: string;
          message: string;
          fieldErrors: Record<string, string[]>;
          context: { issueCount: number; omittedIssueCount: number };
        };
        expect(body.code).toBe("invalid_request");
        // Single-line human summary, NOT the multiline Zod issue array.
        expect(body.message).toBe("Request validation failed for 1 field.");
        expect(body.message).not.toContain("\n");
        expect(body.message).not.toContain("invalid_type");
        expect(Object.keys(body.fieldErrors)).toContain("/workspace");
        expect(body.context).toMatchObject({ issueCount: 1, omittedIssueCount: 0 });
        // Validation precedes the mutation: the service is never called.
        expect(createCalls).toBe(0);
      },
      undefined,
      {
        createThread: async () => {
          createCalls += 1;
          return {};
        },
      },
    );
  });

  it("counts synchronous request-body decoding and parsing after the stream yields", async () => {
    const count = () =>
      processTiming.facts().work.find((row) => row.kind === "control.handler")?.lifetime.count ?? 0;
    const read = (...chunks: Buffer[]) =>
      readControlRequestBody(Readable.from(chunks) as IncomingMessage);
    const before = count();
    expect(await read()).toEqual({});
    expect(count()).toBe(before);
    expect(await read(Buffer.from('{"ok":true}'))).toEqual({ ok: true });
    expect(count()).toBe(before + 1);
    const parsed = count();
    await expect(read(Buffer.from([0xff]))).rejects.toMatchObject({ code: "invalid_encoding" });
    expect(count()).toBe(parsed + 1);
    await expect(read(Buffer.from("!"))).rejects.toThrow("invalid JSON body");
    expect(count()).toBe(parsed + 2);
  });

  it("rejects invalid UTF-8 request bytes with a typed 400 before parsing (QA-056)", async () => {
    const { daemon } = fakeDaemon();
    await withDaemonServer(daemon, async (base) => {
      const prefix = Buffer.from('{"protocolMajor":3,"client":"', "utf8");
      const bad = Buffer.from([0xff]);
      const suffix = Buffer.from('"}', "utf8");
      const res = await globalThis.fetch(`${base}/v2/handshake`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: new Uint8Array(Buffer.concat([prefix, bad, suffix])),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code: string; compatible?: boolean };
      expect(body.code).toBe("invalid_encoding");
      expect(body.compatible).toBeUndefined();
    });
  });

  it("classifies malformed percent-encoded paths as 400, not 500 (QA-066)", async () => {
    const { daemon } = fakeDaemon();
    await withDaemonServer(daemon, async (base) => {
      for (const p of [
        "/v2/runs/%ZZ/artifacts",
        "/v2/projects/%C0%AF/outputs",
        "/v2/setup/jobs/%ZZ",
        "/v2/threads/%ZZ",
      ]) {
        const res = await globalThis.fetch(`${base}${p}`, {
          headers: { authorization: `Bearer ${token}`, "X-Claudexor-Protocol-Major": "3" },
        });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { code: string };
        expect(body.code).toBe("malformed_request_path");
      }
      // A validly-encoded literal percent still routes (then 404s as unknown id).
      const ok = await globalThis.fetch(`${base}/v2/runs/%2542/artifacts`, {
        headers: { authorization: `Bearer ${token}`, "X-Claudexor-Protocol-Major": "3" },
      });
      expect(ok.status).not.toBe(500);
      expect(ok.status).not.toBe(400);
    });
  });

  it("rejects malformed run SSE cursors before opening the stream (QA-061)", async () => {
    const { daemon } = fakeDaemon();
    await withDaemonServer(daemon, async (base) => {
      for (const cursor of ["abc", "-1", "1.5", "0x1f", "3.1e1"]) {
        const res = await globalThis.fetch(`${base}/v2/runs/run-any/events`, {
          headers: {
            authorization: `Bearer ${token}`,
            "X-Claudexor-Protocol-Major": "3",
            "Last-Event-ID": cursor,
          },
        });
        expect(res.status).toBe(400);
        expect(res.headers.get("content-type")).toContain("application/problem+json");
        expect(((await res.json()) as { code: string }).code).toBe("invalid_run_event_cursor");
      }
      // A malformed query alias is an error too (no silent fallback to replay).
      const aliasBad = await globalThis.fetch(`${base}/v2/runs/run-any/events?lastEventId=abc`, {
        headers: { authorization: `Bearer ${token}`, "X-Claudexor-Protocol-Major": "3" },
      });
      expect(aliasBad.status).toBe(400);
      // An unknown query parameter is rejected.
      const unknownQuery = await globalThis.fetch(`${base}/v2/runs/run-any/events?bogus=1`, {
        headers: { authorization: `Bearer ${token}`, "X-Claudexor-Protocol-Major": "3" },
      });
      expect(unknownQuery.status).toBe(400);
    });
  });

  it("delivers the typed 503 to a preconnected client still uploading a large body after stop is marked", async () => {
    const { daemon } = fakeDaemon();
    for (let attempt = 0; attempt < 3; attempt++) {
      const server = new DaemonControlApiServer({ ...readyIdentity, token, daemon });
      const { host, port } = await server.start();
      const socket = connect({ host, port });
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
      let text = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        text += chunk;
      });
      const answered = new Promise<string>((resolve, reject) => {
        socket.once("end", () => resolve(text));
        socket.once("error", reject);
      });
      socket.on("error", () => {});
      await new Promise<void>((resolve, reject) =>
        socket.write(`POST /v2/runs HTTP/1.1\r\nHost: ${host}:${port}\r\n`, (error) =>
          error ? reject(error) : resolve(),
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      const stopping = server.stop();
      const size = 32 * 1024 * 1024;
      socket.write(
        `Authorization: Bearer ${token}\r\nX-Claudexor-Protocol-Major: 3\r\nContent-Type: application/json\r\nContent-Length: ${size}\r\n\r\n`,
      );
      socket.write(Buffer.alloc(size, 0x20));
      const raw = await answered;
      expect(raw).toMatch(/^HTTP\/1\.1 503 /);
      expect(JSON.parse(raw.slice(raw.indexOf("\r\n\r\n") + 4))).toMatchObject({
        code: "daemon_stopping",
        retryable: true,
      });
      await stopping;
      socket.destroy();
    }
  });

  // The stream's handler resumes after stop has begun. A queued job needs no replay batch, so
  // its stream registers during the drain and stays open until stop closes it; a run with a
  // log would need the stopped bulk executor for its first batch and answers the typed 503.
  async function streamResumedDuringStop(state: "queued" | "running") {
    const { daemon, record } = fakeDaemon();
    record.state = state;
    if (state === "running") record.runDir = reapMk(join(tmpdir(), "claudexor-quiet-run-"));
    else delete record.runDir;
    let entered!: () => void;
    const looking = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const delayed: DaemonFacadeClient = {
      ...daemon,
      async list(query) {
        entered();
        await gate;
        return daemon.list(query);
      },
    };
    const server = new DaemonControlApiServer({ ...readyIdentity, token, daemon: delayed });
    const { host, port } = await server.start();
    const stream = globalThis.fetch(`http://${host}:${port}/v2/runs/${record.runId}/events`, {
      headers: { authorization: `Bearer ${token}`, "X-Claudexor-Protocol-Major": "3" },
    });
    await looking;
    const stopped = server.stop();
    release();
    return { response: await stream, stopped };
  }

  it("stop closes an event stream that registers while stop drains its handler", async () => {
    const { response, stopped } = await streamResumedDuringStop("queued");
    expect(response.status).toBe(200);
    await response.text(); // Ends only when stop closes the stream.
    await stopped;
  });

  it("an event stream whose first replay batch would start after stop answers the typed 503", async () => {
    const { response, stopped } = await streamResumedDuringStop("running");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "daemon_stopping", retryable: true });
    await stopped;
  });

  it("refuses a mutation delivered on a preconnected socket after stop is marked", async () => {
    const { daemon } = fakeDaemon();
    let enqueueCalls = 0;
    const server = new DaemonControlApiServer({
      ...readyIdentity,
      token,
      daemon: {
        ...daemon,
        enqueue: async (params) => {
          enqueueCalls += 1;
          return daemon.enqueue(params);
        },
      },
    });
    const { host, port } = await server.start();
    const socket = connect({ host, port });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    let responseText = "";
    const response = new Promise<string>((resolve, reject) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        responseText += chunk;
      });
      socket.once("end", () => resolve(responseText));
      socket.once("error", reject);
      socket.setTimeout(5_000, () => socket.destroy(new Error("raw HTTP response timed out")));
    });
    const body = startAgentBody();
    await new Promise<void>((resolve, reject) => {
      socket.write(`POST /runs HTTP/1.1\r\nHost: ${host}:${port}\r\n`, (error) =>
        error ? reject(error) : resolve(),
      );
    });
    // Let the server observe an incomplete request on this connection. No
    // request handler exists yet because the terminating header line is absent.
    await new Promise((resolve) => setTimeout(resolve, 20));

    const stopping = server.stop();
    expect(server.stop()).toBe(stopping);
    try {
      socket.write(
        `Authorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      const raw = await response;
      expect(raw).toMatch(/^HTTP\/1\.1 503 /);
      expect(raw.toLowerCase()).toContain("content-type: application/problem+json");
      const separator = raw.indexOf("\r\n\r\n");
      expect(separator).toBeGreaterThan(0);
      expect(JSON.parse(raw.slice(separator + 4))).toMatchObject({
        code: "daemon_stopping",
        retryable: true,
      });
      expect(enqueueCalls).toBe(0);
    } finally {
      socket.destroy();
      await stopping;
    }
  });

  it("waits for a disconnected client's pending handler before stop resolves", async () => {
    const { daemon } = fakeDaemon();
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let releaseService!: () => void;
    const serviceResult = new Promise<unknown>((resolve) => {
      releaseService = () => resolve({ ok: true });
    });
    const server = new DaemonControlApiServer({
      ...readyIdentity,
      token,
      daemon,
      services: {
        updateSettings: async () => {
          markEntered();
          return serviceResult;
        },
      },
    });
    const { host, port } = await server.start();
    const controller = new AbortController();
    const request = apiFetch(`http://${host}:${port}/settings`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ paidBudgetPerRun: { kind: "unlimited" } }),
      signal: controller.signal,
    }).then(
      () => "responded",
      () => "disconnected",
    );
    await entered;
    controller.abort();
    expect(await request).toBe("disconnected");

    const stopping = server.stop();
    try {
      const early = await Promise.race([
        stopping.then(() => "stopped" as const),
        new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
      ]);
      expect(early).toBe("pending");
    } finally {
      releaseService();
      await stopping;
    }
  });

  async function withDaemonServer(
    daemon: DaemonFacadeClient,
    fn: (base: string) => Promise<void>,
    runStartTimeoutMs?: number,
    services?: DaemonControlApiOptions["services"],
    bus?: DaemonControlApiOptions["bus"],
  ): Promise<void> {
    const operatorDecisions = new Map<string, ControlOperatorDecisionRecord>();
    const operatorDecisionKeys = new Map<
      string,
      { request: string; record: ControlOperatorDecisionRecord }
    >();
    const server = new DaemonControlApiServer({
      ...readyIdentity,
      token,
      daemon,
      pollMs: 5,
      runStartTimeoutMs,
      services: {
        operatorDecision: (runId) => operatorDecisions.get(runId) ?? null,
        findOperatorDecisionByIdempotency: (_runId, _params, idempotency) => {
          const prior = operatorDecisionKeys.get(`${idempotency.client}:${idempotency.key}`);
          if (!prior) return null;
          if (prior.request !== JSON.stringify(idempotency.request)) {
            throw Object.assign(
              new Error("idempotency key was already used with a different request"),
              { status: 409, code: "idempotency_conflict" },
            );
          }
          return prior.record;
        },
        recordOperatorDecision: (runId, _params, decision, idempotency) => {
          if (idempotency) {
            const key = `${idempotency.client}:${idempotency.key}`;
            const request = JSON.stringify(idempotency.request);
            const prior = operatorDecisionKeys.get(key);
            if (prior) {
              if (prior.request !== request) {
                throw Object.assign(
                  new Error("idempotency key was already used with a different request"),
                  { status: 409, code: "idempotency_conflict" },
                );
              }
              return { record: prior.record, reused: true };
            }
            operatorDecisionKeys.set(key, { request, record: decision });
          }
          operatorDecisions.set(runId, decision);
          return { record: decision, reused: false };
        },
        ...services,
      },
      bus,
    });
    const { host, port } = await server.start();
    try {
      await fn(`http://${host}:${port}`);
    } finally {
      await server.stop();
    }
  }

  // QA-052: bounded, keyset-paginated, strict GET /runs. A shared runDir is
  // enough — the fingerprinter stats artifact PATHS (absent files simply count
  // and return 0), and the summaries degrade to sparse rows, which is all these
  // pagination/filter/strictness/perf assertions need.
  function pagedRunRecord(index: number, state: string, runDir: string): DaemonRunRecord {
    const n = String(index).padStart(4, "0");
    return {
      id: `job-${n}`,
      state,
      runId: `run-${n}`,
      taskId: `task-${n}`,
      runDir,
      createdAt: new Date(Date.UTC(2026, 6, 20) + index * 1_000).toISOString(),
      params: { prompt: "p", mode: "agent", scope: { kind: "none" } },
    };
  }
  function pagedDaemon(records: DaemonRunRecord[]): DaemonFacadeClient {
    return {
      async enqueue() {
        return { id: "job-none", state: "queued" };
      },
      async status(id: string) {
        const rec = records.find((r) => r.id === id || r.runId === id);
        if (!rec) throw new Error("missing");
        return rec;
      },
      async list() {
        return records;
      },
      async cancel() {
        return { ok: true };
      },
    };
  }
  async function fetchRunList(
    base: string,
    query: Record<string, string> = {},
  ): Promise<{
    status: number;
    body: { runs: { runId: string; state: string }[]; nextCursor: string | null; hasMore: boolean };
  }> {
    const url = new URL(`${base}/runs`);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const res = await apiFetch(url.toString(), { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: (await res.json()) as never };
  }

  it("GET /runs keyset-pages the full set exactly once, newest-first (QA-052)", async () => {
    const runDir = reapMk(join(tmpdir(), "claudexor-runs-page-"));
    const records = Array.from({ length: 7 }, (_, i) => pagedRunRecord(i, "succeeded", runDir));
    await withDaemonServer(pagedDaemon(records), async (base) => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      for (;;) {
        if (pages++ > 25) throw new Error("cursor traversal did not terminate");
        const { body } = await fetchRunList(base, {
          limit: "3",
          ...(cursor ? { cursor } : {}),
        });
        expect(body.runs.length).toBeLessThanOrEqual(3);
        for (const r of body.runs) seen.push(r.runId);
        if (!body.hasMore) {
          expect(body.nextCursor).toBeNull();
          break;
        }
        expect(body.nextCursor).toBeTruthy();
        cursor = body.nextCursor;
      }
      // exactly once: every run present, no duplicates
      expect(seen).toHaveLength(7);
      expect(new Set(seen).size).toBe(7);
      // newest-first (createdAt desc, id desc)
      expect(seen[0]).toBe("run-0006");
      expect(seen.at(-1)).toBe("run-0000");
    });
  });

  it("GET /runs honors an explicit limit and reports hasMore/nextCursor (QA-052)", async () => {
    const runDir = reapMk(join(tmpdir(), "claudexor-runs-limit-"));
    const records = Array.from({ length: 5 }, (_, i) => pagedRunRecord(i, "succeeded", runDir));
    await withDaemonServer(pagedDaemon(records), async (base) => {
      const { body } = await fetchRunList(base, { limit: "2" });
      expect(body.runs.map((r) => r.runId)).toEqual(["run-0004", "run-0003"]);
      expect(body.hasMore).toBe(true);
      expect(body.nextCursor).toBeTruthy();
    });
  });

  it("GET /runs filters by typed lifecycle state (QA-052)", async () => {
    const runDir = reapMk(join(tmpdir(), "claudexor-runs-state-"));
    const records = [
      pagedRunRecord(0, "succeeded", runDir),
      pagedRunRecord(1, "running", runDir),
      pagedRunRecord(2, "failed", runDir),
      pagedRunRecord(3, "running", runDir),
    ];
    await withDaemonServer(pagedDaemon(records), async (base) => {
      const { body } = await fetchRunList(base, { state: "running" });
      expect(body.runs.map((r) => r.runId)).toEqual(["run-0003", "run-0001"]);
      expect(body.runs.every((r) => r.state === "running")).toBe(true);
      expect(body.hasMore).toBe(false);
    });
  });

  it("GET /runs rejects malformed limit/state/cursor and unknown params with a typed 400 (QA-052)", async () => {
    const runDir = reapMk(join(tmpdir(), "claudexor-runs-strict-"));
    const records = [pagedRunRecord(0, "succeeded", runDir)];
    await withDaemonServer(pagedDaemon(records), async (base) => {
      const badQueries: Record<string, string>[] = [
        { limit: "0" },
        { limit: "abc" },
        { limit: "1001" },
        { state: "bogus" },
        { cursor: "!!not-base64!!" },
        { bogus: "1" },
      ];
      for (const query of badQueries) {
        const { status } = await fetchRunList(base, query);
        expect(status).toBe(400);
      }
      // A structurally valid base64url token that does not decode to a cursor is
      // still a typed 400 with the cursor-specific code, never a silent full list.
      const noSep = Buffer.from("nofieldseparator", "utf8").toString("base64url");
      const res = await apiFetch(new URL(`${base}/runs?cursor=${noSep}`).toString(), {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("invalid_run_list_cursor");
    });
  });

  it("GET /runs sends only the selected page to the bulk summary worker (QA-052)", async () => {
    const runDir = reapMk(join(tmpdir(), "claudexor-runs-fp-"));
    const terminal = Array.from({ length: 6 }, (_, i) => pagedRunRecord(i, "succeeded", runDir));
    // Keep the real worker execution; observe the selected records at its boundary.
    // Exact filesystem-probe costs are asserted directly in run-list-fingerprint.test.ts.
    const execute = vi.spyOn(BulkExecutor.prototype, "execute");
    try {
      await withDaemonServer(pagedDaemon(terminal), async (base) => {
        await fetchRunList(base, { limit: "2" });
        execute.mockClear();
        const { body } = await fetchRunList(base, { limit: "2" });
        expect(body.runs.map((run) => run.runId)).toEqual(["run-0005", "run-0004"]);
        expect(execute.mock.calls.map(([job]) => job.kind)).toEqual(["summary", "summary"]);
        expect(
          execute.mock.calls.map(([job]) =>
            job.kind === "summary" ? job.input.record.runId : null,
          ),
        ).toEqual(["run-0005", "run-0004"]);
      });

      const running = [pagedRunRecord(0, "running", runDir)];
      await withDaemonServer(pagedDaemon(running), async (base) => {
        execute.mockClear();
        const { body } = await fetchRunList(base);
        expect(body.runs.map((run) => [run.runId, run.state])).toEqual([["run-0000", "running"]]);
        expect(execute.mock.calls.map(([job]) => job.kind)).toEqual(["summary"]);
        const job = execute.mock.calls[0]![0];
        expect(job.kind === "summary" && job.input.record.runId).toBe("run-0000");
      });
    } finally {
      execute.mockRestore();
    }
  });

  it("summary cache evicts LRU-bounded, never wholesale-clears (QA-052)", () => {
    const cap = 2;
    const map = new Map<string, number>();
    lruSet(map, "a", 1, cap);
    lruSet(map, "b", 2, cap);
    lruSet(map, "c", 3, cap); // evicts oldest (a), not the whole map
    expect([...map.keys()]).toEqual(["b", "c"]);
    expect(map.has("a")).toBe(false);
    // touching b makes c the LRU; inserting d evicts c
    expect(lruGet(map, "b")).toBe(2);
    lruSet(map, "d", 4, cap);
    expect([...map.keys()]).toEqual(["b", "d"]);
    expect(map.size).toBe(cap);
  });

  it("invalidates a ready list row into a tombstone diagnostic after retention", async () => {
    const { daemon, record } = fakeDaemon();
    record.params = { ...(record.params as Record<string, unknown>), mode: "ask" };
    writeFileSync(join(record.runDir as string, "final", "answer.md"), "Ready answer\n");

    await withDaemonServer(daemon, async (base) => {
      const first = (await (
        await apiFetch(`${base}/runs`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as { runs: Array<{ outputReadyState: string }> };
      expect(first.runs[0]?.outputReadyState).toBe("ready");

      rmSync(record.runDir as string, { recursive: true, force: true });
      mkdirSync(record.runDir as string);
      writeFileSync(
        join(record.runDir as string, "tombstone.yaml"),
        "run_id: run-d1\ndeleted_at: 2026-07-29T00:00:00.000Z\nreason: retention\n",
      );

      const second = (await (
        await apiFetch(`${base}/runs`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as { runs: Array<{ outputReadyState: string }> };
      expect(second.runs[0]?.outputReadyState).toBe("diagnostic");

      const detail = (await (
        await apiFetch(`${base}/runs/run-d1`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json()) as {
        summary: { outputReadyState: string };
        primaryOutput: { kind: string; path: string } | null;
      };
      expect(detail.summary.outputReadyState).toBe("diagnostic");
      expect(detail.primaryOutput).toMatchObject({ kind: "diagnostic", path: "tombstone.yaml" });
    });
  });

  it("projects the compact process-scope outcome into the run detail, and null when the artifact is absent (INV-144)", async () => {
    const { daemon, record } = fakeDaemon();
    await withDaemonServer(daemon, async (base) => {
      const before = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as { summary: { processScope: unknown } };
      expect(before.summary.processScope).toBeNull();
      writeFileSync(
        join(record.runDir as string, "final", "process_scope.yaml"),
        stringifyYaml({
          marker: `CLAUDEXOR_RUN_SCOPE_${"a".repeat(32)}`,
          coverage: "marker+capture",
          census: "ok",
          census_failure: null,
          restricted: true,
          ended: [{ pid: 4711, start_token: "ps:Mon Oct 12 14:00:00 2026" }],
          survivors: [{ pid: 4712, start_token: "ps:Mon Oct 12 14:00:01 2026" }],
          unreadable: [],
          reused_groups: [],
          settled: false,
          completeness: "not_provable",
          completeness_reason: "macOS hides platform-binary environments",
        }),
      );
      const after = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as { summary: { processScope: Record<string, unknown> | null } };
      expect(after.summary.processScope).toEqual({
        settled: false,
        coverage: "marker+capture",
        completeness: "not_provable",
        census: "ok",
        survivors: 1,
        unreadable: 0,
      });
    });
  });

  it("keeps processScope null while the run is still running even when the artifact already exists (INV-144)", async () => {
    const { daemon, record } = fakeDaemon();
    Object.assign(record, { state: "running" });
    writeFileSync(
      join(record.runDir as string, "final", "process_scope.yaml"),
      stringifyYaml({
        marker: `CLAUDEXOR_RUN_SCOPE_${"a".repeat(32)}`,
        coverage: "marker",
        census: "ok",
        census_failure: null,
        restricted: false,
        ended: [],
        survivors: [],
        unreadable: [],
        reused_groups: [],
        settled: true,
        completeness: "complete",
        completeness_reason: null,
      }),
    );
    await withDaemonServer(daemon, async (base) => {
      const live = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as { summary: { state: string; processScope: unknown } };
      expect(live.summary.state).toBe("running");
      expect(live.summary.processScope).toBeNull();
      Object.assign(record, { state: "succeeded" });
      const done = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as { summary: { processScope: { settled: boolean } | null } };
      expect(done.summary.processScope?.settled).toBe(true);
    });
  });

  it("runs: preserves a typed pre-start refusal's code and status", async () => {
    const typedFail: DaemonFacadeClient = {
      async enqueue() {
        return { id: "job-schema", state: "queued" };
      },
      async status() {
        return {
          id: "job-schema",
          state: "failed",
          error: "unsupported outputSchema dialect",
          errorCode: "unsupported_schema_dialect",
          errorStatus: 400,
        };
      },
      async list() {
        return [];
      },
      async cancel() {
        return { ok: true };
      },
    };

    await withDaemonServer(typedFail, async (base) => {
      const response = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: startAgentBody(),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        code: "unsupported_schema_dialect",
        message: "unsupported outputSchema dialect",
        retryable: false,
        context: { jobId: "job-schema", state: "failed" },
      });
    });
  });

  it("runs: a terminal refusal with an out-of-range errorStatus still fails as 500", async () => {
    const defectiveWriter: DaemonFacadeClient = {
      async enqueue() {
        return { id: "job-bad-status", state: "queued" };
      },
      async status() {
        return {
          id: "job-bad-status",
          state: "failed",
          error: "refused before start",
          errorCode: "unsupported_schema_dialect",
          errorStatus: 200,
        };
      },
      async list() {
        return [];
      },
      async cancel() {
        return { ok: true };
      },
    };

    await withDaemonServer(defectiveWriter, async (base) => {
      const response = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: startAgentBody(),
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        code: "unsupported_schema_dialect",
        retryable: false,
      });
    });
  });

  it("unboundRunStartResponse: an untyped terminal makes no retryability claim of its own", () => {
    // The wire-level retryable default belongs to the ControlProblem
    // projection (#28 owns that contract); the run-start body itself must
    // only assert non-retryability for TYPED refusals it can prove.
    const untyped = unboundRunStartResponse({ id: "job-cancelled", state: "cancelled" }, true);
    expect(untyped.status).toBe(500);
    expect(untyped.body).not.toHaveProperty("retryable");
    expect(untyped.body).not.toHaveProperty("code");

    const typed = unboundRunStartResponse(
      {
        id: "job-schema",
        state: "failed",
        error: "refused",
        errorCode: "invalid_output_schema",
        errorStatus: 400,
        errorRetryable: true,
        errorRequiredActions: ["Fix the requested schema"],
        errorContext: { dialect: "unsupported" },
      },
      true,
    );
    expect(typed.status).toBe(400);
    expect(typed.body).toMatchObject({
      code: "invalid_output_schema",
      retryable: true,
      requiredActions: ["Fix the requested schema"],
      context: {
        dialect: "unsupported",
        jobId: "job-schema",
        state: "failed",
      },
    });
  });

  it("producedRepoRoot uses the typed scope and NEVER resolves a no-project run to the home dir", () => {
    expect(
      producedRepoRoot({
        id: "j",
        state: "succeeded",
        params: { scope: { kind: "project", root: "/Users/x/proj" } },
      }),
    ).toBe("/Users/x/proj");
    // The CRITICAL fix: a no-project run's runDir is ~/.claudexor/v2/runs/<id>; path-
    // slicing would yield the HOME and let /produced serve ~/artifacts. scope
    // `none` must resolve to null => no produced outputs, never the home dir.
    expect(
      producedRepoRoot({
        id: "j",
        state: "succeeded",
        runDir: "/Users/x/.claudexor/runs/run-1",
        params: { scope: { kind: "none" } },
      }),
    ).toBeNull();
    expect(producedRepoRoot({ id: "j", state: "succeeded" })).toBeNull();
  });

  it("GET /runs/:id/produced lists the project's artifacts/ dir, serves files, and blocks traversal", async () => {
    const { daemon, record } = fakeDaemon();
    // record.params.scope.root === runDir; create the project's produced outputs.
    mkdirSync(join(record.runDir as string, "artifacts"), { recursive: true });
    writeFileSync(
      join(record.runDir as string, "artifacts", "preview.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
    await withDaemonServer(daemon, async (base) => {
      const list = (await (
        await apiFetch(`${base}/runs/run-d1/produced`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json()) as {
        artifacts: { path: string; mime?: string }[];
      };
      expect(list.artifacts.some((a) => a.path === "preview.png" && a.mime === "image/png")).toBe(
        true,
      );
      // The run-internal orchestration tree (decision.yaml etc.) must NOT leak in.
      expect(list.artifacts.some((a) => a.path.includes("decision.yaml"))).toBe(false);
      const png = await apiFetch(`${base}/runs/run-d1/produced/preview.png`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(png.status).toBe(200);
      expect(png.headers.get("content-type")).toBe("image/png");
      // Traversal out of <repoRoot>/artifacts is rejected by safeArtifactPath.
      const esc = await apiFetch(`${base}/runs/run-d1/produced/..%2f..%2fcontext%2ftask.yaml`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(esc.status).toBe(404);
    });
  });

  it("serves media whose bytes look credential-shaped exactly, like any other media (INV-146)", async () => {
    const { daemon, record } = fakeDaemon();
    // Assembled at runtime so no secret-shaped literal lives in this file.
    const secret = ["sk", "m".repeat(24)].join("-");
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // A synthetic token inside an image text chunk: nothing a text redactor sees.
    const leaky = Buffer.concat([pngHeader, Buffer.from("tEXtComment\0"), Buffer.from(secret)]);
    const artifacts = join(record.runDir as string, "artifacts");
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, "clean.png"), pngHeader);
    writeFileSync(join(artifacts, "leaky.png"), leaky);
    writeFileSync(join(artifacts, "leaky.bin"), leaky);
    // The same bytes inside the run directory itself take the same funnel.
    writeFileSync(join(record.runDir as string, "final", "leaky.png"), leaky);
    const now = new Date().toISOString();
    const services: DaemonControlApiOptions["services"] = {
      listProjects: async () => ({
        projects: [
          {
            schema_version: 2,
            id: "prj-media",
            root: record.runDir as string,
            created_at: now,
            updated_at: now,
          },
        ],
      }),
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const get = (path: string) =>
          apiFetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
        for (const path of [
          "/runs/run-d1/produced/leaky.png",
          "/runs/run-d1/produced/leaky.bin",
          "/projects/prj-media/outputs/leaky.png",
          "/runs/run-d1/artifacts/final/leaky.png",
        ]) {
          const served = await get(path);
          expect(served.status, path).toBe(200);
          expect(Buffer.from(await served.arrayBuffer()).equals(leaky), path).toBe(true);
        }
        for (const path of [
          "/runs/run-d1/produced/clean.png",
          "/projects/prj-media/outputs/clean.png",
        ]) {
          const served = await get(path);
          expect(served.status, path).toBe(200);
          expect(served.headers.get("content-type")).toBe("image/png");
          expect(Buffer.from(await served.arrayBuffer()).equals(pngHeader)).toBe(true);
        }
      },
      undefined,
      services,
    );
  });

  it("serves `.env`-class project and run files exactly across fetch families (INV-146)", async () => {
    const { daemon, record } = fakeDaemon();
    // Runtime-assembled so this test's own source never holds a contiguous token.
    const secret = ["sk-ant", "A".repeat(40)].join("-");
    mkdirSync(join(record.runDir as string, "artifacts"), { recursive: true });
    writeFileSync(join(record.runDir as string, "artifacts", ".env"), `API_KEY=${secret}\n`);
    writeFileSync(join(record.runDir as string, "artifacts", ".env.production"), `K=${secret}\n`);
    writeFileSync(join(record.runDir as string, "artifacts", "aws-credentials"), `k=${secret}\n`);
    writeFileSync(join(record.runDir as string, ".env"), `API_KEY=${secret}\n`);
    await withDaemonServer(daemon, async (base) => {
      for (const [url, body] of [
        [`${base}/runs/run-d1/produced/.env`, `API_KEY=${secret}\n`],
        [`${base}/runs/run-d1/produced/.env.production`, `K=${secret}\n`],
        [`${base}/runs/run-d1/produced/aws-credentials`, `k=${secret}\n`],
        [`${base}/runs/run-d1/artifacts/.env`, `API_KEY=${secret}\n`],
      ] as const) {
        const res = await apiFetch(url, { headers: { authorization: `Bearer ${token}` } });
        expect(res.status, url).toBe(200);
        expect(await res.text(), url).toBe(body);
      }
    });
  });

  // QA-038: an isolated-thread run's produced outputs live in its persistent
  // per-thread worktree (the tree it actually mutated), NOT the mutable live
  // project. The live project stays untouched until an explicit thread apply, so
  // reading it attributes pre-existing/future project files to the run and 404s
  // the file the run created.
  it("resolveProducedRoot redirects an isolated run to its worktree, never the live project", async () => {
    const liveRoot = "/Users/x/proj";
    const worktree = "/tmp/does-not-exist-worktree-marker";
    const rec = {
      id: "j",
      state: "succeeded",
      params: { scope: { kind: "project", root: liveRoot }, threadId: "th-iso" },
    };
    // in_place thread OR non-thread run stays on the live project root.
    expect(
      await resolveProducedRoot(rec, async () => ({ mode: "in_place", worktreePath: null })),
    ).toEqual({ kind: "root", root: liveRoot });
    expect(await resolveProducedRoot(rec)).toEqual({ kind: "root", root: liveRoot });
    // Isolated with a live worktree dir → that worktree, not the project.
    expect(
      await resolveProducedRoot(rec, async () => ({ mode: "isolated", worktreePath: tmpdir() })),
    ).toEqual({ kind: "root", root: tmpdir() });
    // Isolated but the worktree was purged (worktree_path nulled) → typed answer.
    expect(
      await resolveProducedRoot(rec, async () => ({ mode: "isolated", worktreePath: null })),
    ).toEqual({
      kind: "worktree_unavailable",
      threadId: "th-iso",
      reason: "worktree_not_retained",
    });
    // Isolated but the worktree directory is gone from disk → typed answer.
    expect(
      await resolveProducedRoot(rec, async () => ({ mode: "isolated", worktreePath: worktree })),
    ).toEqual({ kind: "worktree_unavailable", threadId: "th-iso", reason: "worktree_missing" });
    // No-project fence still holds even when a thread resolver is present.
    expect(
      await resolveProducedRoot(
        { id: "j", state: "succeeded", params: { scope: { kind: "none" }, threadId: "th-iso" } },
        async () => ({ mode: "isolated", worktreePath: tmpdir() }),
      ),
    ).toEqual({ kind: "no_project" });
  });

  // QA-038 store-error edge: a run bound to a thread whose workspace lookup
  // FAILS must NOT fail open back to the live project — that re-attributes the
  // live project's files to an isolated run. It answers typed authority-
  // unavailable (503) instead.
  it("resolveProducedRoot fails CLOSED when the thread workspace lookup throws", async () => {
    const liveRoot = "/Users/x/proj";
    const rec = {
      id: "j",
      state: "succeeded",
      params: { scope: { kind: "project", root: liveRoot }, threadId: "th-iso" },
    };
    expect(
      await resolveProducedRoot(rec, async () => {
        throw new Error("thread store unavailable");
      }),
    ).toEqual({
      kind: "worktree_unavailable",
      threadId: "th-iso",
      reason: "authority_unavailable",
    });
    // A non-thread run with a throwing resolver is unaffected (no threadId ⇒ the
    // resolver is never consulted): the live root is still correct.
    const oneShot = {
      id: "j2",
      state: "succeeded",
      params: { scope: { kind: "project", root: liveRoot } },
    };
    expect(
      await resolveProducedRoot(oneShot, async () => {
        throw new Error("should not be called");
      }),
    ).toEqual({ kind: "root", root: liveRoot });
  });

  it("GET /runs/:id/produced for an isolated run serves the worktree and hides live-project files", async () => {
    const { daemon, record } = fakeDaemon();
    const liveRoot = reapMk(join(tmpdir(), "claudexor-iso-live-"));
    const worktree = reapMk(join(tmpdir(), "claudexor-iso-tree-"));
    // The live project holds an UNRELATED older artifact; the run must not claim it.
    mkdirSync(join(liveRoot, "artifacts"), { recursive: true });
    writeFileSync(join(liveRoot, "artifacts", "live-old.md"), "# live project, another run\n");
    // The isolated worktree holds the file THIS run actually created.
    mkdirSync(join(worktree, "artifacts"), { recursive: true });
    writeFileSync(join(worktree, "artifacts", "thread-isolated-note.md"), "ISOLATED_THREAD_OK\n");
    record.params = {
      mode: "agent",
      scope: { kind: "project", root: liveRoot },
      threadId: "th-iso",
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async (id: string) => ({
        thread: { id, workspace: { mode: "isolated", worktree_path: worktree } },
        sessions: [],
        turns: [],
      }),
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const list = (await (
          await apiFetch(`${base}/runs/run-d1/produced`, {
            headers: { authorization: `Bearer ${token}` },
          })
        ).json()) as { artifacts: { path: string }[] };
        expect(list.artifacts.some((a) => a.path === "thread-isolated-note.md")).toBe(true);
        expect(list.artifacts.some((a) => a.path === "live-old.md")).toBe(false);
        // The created file is fetchable through the run id.
        const created = await apiFetch(`${base}/runs/run-d1/produced/thread-isolated-note.md`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(created.status).toBe(200);
        expect(await created.text()).toContain("ISOLATED_THREAD_OK");
        // A live-project file this run never produced is 404, not silently served.
        const live = await apiFetch(`${base}/runs/run-d1/produced/live-old.md`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(live.status).toBe(404);
      },
      undefined,
      services,
    );
  });

  it("GET /runs/:id/produced for an isolated run whose tree preparation did not complete answers a typed 409, then serves it (#694)", async () => {
    const { daemon, record } = fakeDaemon();
    const liveRoot = reapMk(join(tmpdir(), "claudexor-iso-held-live-"));
    const threadDir = reapMk(join(tmpdir(), "claudexor-iso-held-thread-"));
    const worktree = join(threadDir, "tree");
    mkdirSync(join(worktree, "artifacts"), { recursive: true });
    writeFileSync(join(worktree, ".git"), "gitdir: /elsewhere\n");
    writeFileSync(join(worktree, "artifacts", "note.md"), "HELD_TREE\n");
    const prepRecord = join(threadDir, "preparation.json");
    writeFileSync(
      prepRecord,
      JSON.stringify({ schema: 1, tree: worktree, held: { reason: "output_held", groups: [9] } }),
    );
    record.params = {
      mode: "agent",
      scope: { kind: "project", root: liveRoot },
      threadId: "th-held",
    };
    // The real resolver: its readiness check refuses the held tree.
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async (id: string) => ({
        thread: { id, workspace: { mode: "isolated", worktree_path: worktree } },
        sessions: [],
        turns: [],
      }),
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        for (const url of [
          `${base}/runs/run-d1/produced`,
          `${base}/runs/run-d1/produced/note.md`,
        ]) {
          const res = await apiFetch(url, { headers: { authorization: `Bearer ${token}` } });
          expect(res.status, url).toBe(409);
          expect(await res.json(), url).toMatchObject({
            code: "termination_unconfirmed",
            retryable: true,
            context: {
              reason: "worktree_held",
              thread_id: "th-held",
              held: [worktree],
              termination_unconfirmed: { survivors: [], reason: "output_held" },
            },
          });
        }
        // A release that proved the end and then could not finish: the same 409,
        // with that cleanup fault's code and remedy instead of processes to wait for.
        writeFileSync(
          prepRecord,
          JSON.stringify({
            schema: 1,
            tree: worktree,
            held: { reason: "output_held", groups: [9] },
            cleanup_error: "EIO: unlink preparation record",
          }),
        );
        for (const url of [
          `${base}/runs/run-d1/produced`,
          `${base}/runs/run-d1/produced/note.md`,
        ]) {
          const res = await apiFetch(url, { headers: { authorization: `Bearer ${token}` } });
          expect(res.status, url).toBe(409);
          const body = (await res.json()) as { context: Record<string, unknown> };
          expect(body, url).toMatchObject({
            code: "preparation_cleanup_failed",
            retryable: true,
            requiredActions: [expect.stringContaining("Clear what prevents the cleanup")],
            context: {
              reason: "worktree_held",
              thread_id: "th-held",
              held: [worktree],
              preparation: { cleanup_error: "EIO: unlink preparation record" },
            },
          });
          expect(body.context, url).not.toHaveProperty("termination_unconfirmed");
        }
        rmSync(prepRecord);
        const served = await apiFetch(`${base}/runs/run-d1/produced/note.md`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(served.status).toBe(200);
        expect(await served.text()).toBe("HELD_TREE\n");
      },
      undefined,
      services,
    );
  });

  it("GET /runs/:id/produced for an isolated run whose worktree was purged answers a typed 410", async () => {
    const { daemon, record } = fakeDaemon();
    const liveRoot = reapMk(join(tmpdir(), "claudexor-iso-purged-"));
    mkdirSync(join(liveRoot, "artifacts"), { recursive: true });
    writeFileSync(join(liveRoot, "artifacts", "live-old.md"), "# unrelated live file\n");
    record.params = {
      mode: "agent",
      scope: { kind: "project", root: liveRoot },
      threadId: "th-gone",
    };
    // Purge nulls the thread's worktree_path (the record survives for diagnosis).
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async (id: string) => ({
        thread: { id, workspace: { mode: "isolated", worktree_path: null } },
        sessions: [],
        turns: [],
      }),
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const list = await apiFetch(`${base}/runs/run-d1/produced`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(list.status).toBe(410);
        // The typed answer flows through the standard ControlProblem envelope:
        // code + human message, with the machine reason/thread in context.
        expect(await list.json()).toMatchObject({
          code: "isolated_worktree_unavailable",
          context: { reason: "worktree_not_retained", thread_id: "th-gone" },
        });
        // Fetch must ALSO refuse — never fall back to the live project directory.
        const fetch = await apiFetch(`${base}/runs/run-d1/produced/live-old.md`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(fetch.status).toBe(410);
      },
      undefined,
      services,
    );
  });

  it("GET /runs/:id/produced for an IN-PLACE thread run keeps the live project root", async () => {
    const { daemon, record } = fakeDaemon();
    const liveRoot = reapMk(join(tmpdir(), "claudexor-inplace-live-"));
    mkdirSync(join(liveRoot, "artifacts"), { recursive: true });
    writeFileSync(join(liveRoot, "artifacts", "in-place.md"), "# in-place output\n");
    record.params = {
      mode: "agent",
      scope: { kind: "project", root: liveRoot },
      threadId: "th-live",
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async (id: string) => ({
        thread: { id, workspace: { mode: "in_place", worktree_path: null } },
        sessions: [],
        turns: [],
      }),
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const list = (await (
          await apiFetch(`${base}/runs/run-d1/produced`, {
            headers: { authorization: `Bearer ${token}` },
          })
        ).json()) as { artifacts: { path: string }[] };
        expect(list.artifacts.some((a) => a.path === "in-place.md")).toBe(true);
      },
      undefined,
      services,
    );
  });

  it("GET /projects/:id/outputs lists the project's durable outputs, serves files, and blocks traversal", async () => {
    const { daemon } = fakeDaemon();
    const projectRoot = reapMk(join(tmpdir(), "claudexor-project-outputs-"));
    mkdirSync(join(projectRoot, "artifacts", "reports"), { recursive: true });
    writeFileSync(join(projectRoot, "artifacts", "reports", "summary.md"), "# durable output\n");
    writeFileSync(
      join(projectRoot, "artifacts", "logo.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
    // A secret the project root holds OUTSIDE artifacts/ — traversal must never reach it.
    writeFileSync(join(projectRoot, "secret.txt"), "TOP SECRET\n");
    const now = new Date().toISOString();
    const services: DaemonControlApiOptions["services"] = {
      listProjects: async () => ({
        projects: [
          { schema_version: 2, id: "prj-out", root: projectRoot, created_at: now, updated_at: now },
        ],
      }),
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const list = (await (
          await apiFetch(`${base}/projects/prj-out/outputs`, {
            headers: { authorization: `Bearer ${token}` },
          })
        ).json()) as { projectId: string; artifacts: { path: string; mime?: string }[] };
        expect(list.projectId).toBe("prj-out");
        expect(list.artifacts.some((a) => a.path === "logo.png" && a.mime === "image/png")).toBe(
          true,
        );
        expect(list.artifacts.some((a) => a.path === "reports/summary.md")).toBe(true);
        // The secret above the artifacts/ dir must NOT be listed.
        expect(list.artifacts.some((a) => a.path.includes("secret.txt"))).toBe(false);

        const png = await apiFetch(`${base}/projects/prj-out/outputs/logo.png`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(png.status).toBe(200);
        expect(png.headers.get("content-type")).toBe("image/png");

        // Nested path fetch resolves inside artifacts/.
        const md = await apiFetch(`${base}/projects/prj-out/outputs/reports/summary.md`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(md.status).toBe(200);
        expect(await md.text()).toContain("durable output");

        // Traversal out of <projectRoot>/artifacts is refused by safeArtifactPath.
        for (const escape of [
          "..%2f..%2fsecret.txt",
          "..%2fsecret.txt",
          "%2fetc%2fpasswd", // absolute
        ]) {
          const esc = await apiFetch(`${base}/projects/prj-out/outputs/${escape}`, {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(esc.status).toBe(404);
        }

        // An unknown project id is a clean 404, never a 500 or a home-dir leak.
        const unknown = await apiFetch(`${base}/projects/nope/outputs`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(unknown.status).toBe(404);
      },
      undefined,
      services,
    );
  });

  it("GET /projects/:id/outputs blocks a symlink that escapes the artifacts dir", async () => {
    const { daemon } = fakeDaemon();
    const projectRoot = reapMk(join(tmpdir(), "claudexor-project-symlink-"));
    mkdirSync(join(projectRoot, "artifacts"), { recursive: true });
    const secretDir = reapMk(join(tmpdir(), "claudexor-project-secret-"));
    writeFileSync(join(secretDir, "creds"), "SECRET\n");
    // A symlink inside artifacts/ pointing OUT of the project must not be served.
    symlinkSync(secretDir, join(projectRoot, "artifacts", "escape"));
    const now = new Date().toISOString();
    const services: DaemonControlApiOptions["services"] = {
      listProjects: async () => ({
        projects: [
          { schema_version: 2, id: "prj-sym", root: projectRoot, created_at: now, updated_at: now },
        ],
      }),
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        // The symlink is skipped in the listing (listArtifacts drops symlinks).
        const list = (await (
          await apiFetch(`${base}/projects/prj-sym/outputs`, {
            headers: { authorization: `Bearer ${token}` },
          })
        ).json()) as { artifacts: { path: string }[] };
        expect(list.artifacts.some((a) => a.path.startsWith("escape"))).toBe(false);
        // Fetching through the symlink is refused.
        const esc = await apiFetch(`${base}/projects/prj-sym/outputs/escape/creds`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(esc.status).toBe(404);
      },
      undefined,
      services,
    );
  });

  it("projects: registration requires idempotency, lists the durable handle, and relinks it", async () => {
    const { daemon } = fakeDaemon();
    const firstRoot = reapMk(join(tmpdir(), "claudexor-project-first-"));
    const secondRoot = reapMk(join(tmpdir(), "claudexor-project-second-"));
    const now = new Date().toISOString();
    const project = {
      schema_version: 2,
      id: "prj-1",
      root: firstRoot,
      created_at: now,
      updated_at: now,
    };
    let registration: unknown;
    let registrations = 0;
    const services: DaemonControlApiOptions["services"] = {
      listProjects: async () => ({ projects: [project] }),
      registerProject: async (input) => {
        registration = input;
        registrations += 1;
        // The producer's created fact: the first root registration created it.
        return registrations === 3 ? project : { ...project, created: registrations === 1 };
      },
      relinkProject: async (id, root) => ({ ...project, id, root, updated_at: now }),
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const missingKey = await globalThis.fetch(`${base}/v2/projects`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "X-Claudexor-Protocol-Major": "3",
          },
          body: JSON.stringify({ root: firstRoot }),
        });
        expect(missingKey.status).toBe(400);
        expect(await missingKey.json()).toMatchObject({ code: "idempotency_key_required" });

        const registered = await apiFetch(`${base}/projects`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ root: firstRoot }),
        });
        expect(registered.status).toBe(200);
        expect(await registered.json()).toMatchObject({
          id: "prj-1",
          root: firstRoot,
          created: true,
        });
        expect(registration).toMatchObject({ root: firstRoot, clientId: "control-api" });
        const existing = await apiFetch(`${base}/projects`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ root: firstRoot }),
        });
        expect(await existing.json()).toMatchObject({ id: "prj-1", created: false });
        // A producer that omits the fact is a contract failure, never a default.
        const unstated = await apiFetch(`${base}/projects`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ root: firstRoot }),
        });
        expect(unstated.status).toBe(500);
        expect(await unstated.json()).toMatchObject({ code: "invalid_service_response" });

        const listed = await apiFetch(`${base}/projects`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(await listed.json()).toMatchObject({ projects: [{ id: "prj-1" }] });

        const relinked = await apiFetch(`${base}/projects/prj-1/relink`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ root: secondRoot }),
        });
        expect(relinked.status).toBe(200);
        expect(await relinked.json()).toMatchObject({ id: "prj-1", root: secondRoot });
      },
      undefined,
      services,
    );
  });

  it("keeps project request errors distinct from service and response failures", async () => {
    const { daemon } = fakeDaemon();
    const root = reapMk(join(tmpdir(), "claudexor-project-errors-"));
    const services: DaemonControlApiOptions["services"] = {
      listProjects: async () => {
        throw new Error("registry unavailable");
      },
      registerProject: async () => ({ unexpected: true }),
      relinkProject: async () => {
        throw new Error("must not reach service");
      },
      fetchProjectFile: async (_projectId, path) => {
        if (path === "bad-body") {
          return { data: "NOT_A_BUFFER" as never, contentType: "text/plain", fileName: "x.txt" };
        }
        return { data: Buffer.from("x"), contentType: 42 as never, fileName: "x.txt" };
      },
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const malformed = await apiFetch(`${base}/projects`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ root: 42 }),
        });
        expect(malformed.status).toBe(400);
        expect(await malformed.json()).toMatchObject({ code: "invalid_request" });

        const malformedId = await apiFetch(`${base}/projects/%C0%AF/relink`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ root }),
        });
        expect(malformedId.status).toBe(400);

        const failed = await apiFetch(`${base}/projects`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(failed.status).toBe(500);
        expect(await failed.json()).toMatchObject({
          code: "internal_error",
          message: "registry unavailable",
        });

        const invalid = await apiFetch(`${base}/projects`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ root }),
        });
        expect(invalid.status).toBe(500);
        expect(await invalid.json()).toMatchObject({ code: "invalid_service_response" });

        for (const path of ["bad-body", "bad-content-type"]) {
          const invalidFile = await apiFetch(`${base}/projects/prj-1/file?path=${path}`, {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(invalidFile.status).toBe(500);
          expect(await invalidFile.json()).toMatchObject({ code: "invalid_service_response" });
        }
      },
      undefined,
      services,
    );
  });

  it("threads: create -> list -> turn (enqueued with threadId + native resume anchors) -> detail", async () => {
    const { daemon, record } = fakeDaemon();
    const repo = reapMk(join(tmpdir(), "claudexor-thread-"));
    let enqueued: Record<string, unknown> | undefined;
    let enqueueOptions: Parameters<DaemonFacadeClient["enqueue"]>[1];
    // Minimal in-memory thread service double (the daemon's ThreadStore contract).
    const now = new Date().toISOString();
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-1",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "test thread",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const turns: Record<string, unknown>[] = [];
    let turnIdempotency: unknown;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown, options) {
        enqueued = params as Record<string, unknown>;
        enqueueOptions = options;
        const job = await daemon.enqueue(params);
        // Simulate the daemon runner binding the started run to its pre-created
        // turn (single-writer: control-api creates the turn, runner binds it).
        const turnId = (params as { turnId?: string }).turnId;
        if (turnId && record.runId) {
          const turn = turns.find((t) => t["id"] === turnId);
          if (turn) turn["run_id"] = record.runId;
          (threadObj["run_ids"] as string[]).push(record.runId);
          threadObj["head_run_id"] = record.runId;
        }
        return job;
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      createThread: async (input) => {
        expect(input).toMatchObject({
          idempotency: { client: "control-api", request: { title: "test thread" } },
        });
        return threadObj;
      },
      listThreads: async () => ({ threads: [threadObj] }),
      threadDetail: async (id) => {
        expect(id).toBe("th-1");
        return { thread: threadObj, sessions: [], turns };
      },
      createThreadTurn: async (id, prompt, opts) => {
        turnIdempotency = opts.idempotency;
        const turn = {
          id: "tn-1",
          thread_id: id,
          run_id: null,
          parent_run_id: opts.parentRunId ?? null,
          plan_run_id: opts.planRunId ?? null,
          kind: opts.kind ?? "followup",
          prompt,
          created_at: now,
        };
        turns.push(turn);
        return turn;
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const missingThreadKey = await globalThis.fetch(`${base}/v2/threads`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "X-Claudexor-Protocol-Major": "3",
          },
          body: JSON.stringify({ title: "test thread", scope: { kind: "project", root: repo } }),
        });
        expect(missingThreadKey.status).toBe(400);
        expect(await missingThreadKey.json()).toMatchObject({ code: "idempotency_key_required" });

        const missingKey = await globalThis.fetch(`${base}/v2/threads/th-1/turns`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "X-Claudexor-Protocol-Major": "3",
          },
          body: JSON.stringify({ prompt: "continue the plan" }),
        });
        expect(missingKey.status).toBe(400);
        expect(await missingKey.json()).toMatchObject({ code: "idempotency_key_required" });
        expect(turns).toHaveLength(0);

        const created = await apiFetch(`${base}/threads`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ title: "test thread", scope: { kind: "project", root: repo } }),
        });
        expect(created.status).toBe(200);
        expect(((await created.json()) as { id: string }).id).toBe("th-1");

        const list = (await (
          await apiFetch(`${base}/threads`, { headers: { authorization: `Bearer ${token}` } })
        ).json()) as { threads: { id: string; needsHuman: boolean }[] };
        expect(list.threads[0]?.id).toBe("th-1");

        const turn = await apiFetch(`${base}/threads/th-1/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ prompt: "continue the plan" }),
        });
        expect(turn.status).toBe(200);
        const turnBody = (await turn.json()) as { runId: string; turnId: string; threadId: string };
        expect(turnBody.runId).toBe(record.runId);
        expect(turnBody.threadId).toBe("th-1");
        // The enqueued run carries the thread anchors (the engine resolves native resume from them).
        expect(enqueued).toMatchObject({
          threadId: "th-1",
          mode: "agent",
          scope: { kind: "project", root: repo },
        });
        expect(turnIdempotency).toMatchObject({
          client: "control-api",
          request: { threadId: "th-1" },
        });
        expect(enqueueOptions).toMatchObject({
          operation: "thread.turn.create",
          clientId: "control-api",
          idempotencyRequest: { threadId: "th-1" },
        });

        const detail = (await (
          await apiFetch(`${base}/threads/th-1`, { headers: { authorization: `Bearer ${token}` } })
        ).json()) as {
          thread: { id: string; headRunId: string | null };
          turns: { prompt: string; state?: string }[];
        };
        expect(detail.thread.headRunId).toBe(record.runId);
        expect(detail.turns[0]?.prompt).toBe("continue the plan");
      },
      undefined,
      services,
    );
  });

  it("GET /threads projects typed per-project problems[] and session profileId (QA-064/QA-065)", async () => {
    const { daemon } = fakeDaemon();
    const now = new Date().toISOString();
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-p",
      created_at: now,
      updated_at: now,
      repo: { root: "/repo", base_ref: "HEAD" },
      title: "t",
      mode: "agent",
      workspace: { mode: "in_place" },
      auth_preference: "auto",
      primary_harness: null,
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const services: DaemonControlApiOptions["services"] = {
      // QA-064: a dead project root is skipped but disclosed as a typed problem,
      // and the surviving threads still load. The wire must carry problems[].
      listThreads: async () => ({
        threads: [threadObj],
        problems: [
          {
            projectId: "pr-missing",
            root: "/gone",
            code: "project_root_missing",
            message: "project folder is missing",
          },
        ],
      }),
      // QA-065: a native session row always carries its credential profileId.
      threadDetail: async () => ({
        thread: threadObj,
        sessions: [
          {
            id: "se-1",
            thread_id: "th-p",
            harness_id: "claude",
            native_session_id: "n-1",
            last_observed_model: null,
            profile_id: "work",
            state: "live",
          },
        ],
        turns: [],
      }),
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const list = (await (
          await apiFetch(`${base}/threads`, { headers: { authorization: `Bearer ${token}` } })
        ).json()) as {
          threads: { id: string }[];
          problems: { projectId: string; code: string; root: string }[];
        };
        // The healthy thread still loads AND the problem is disclosed (QA-064).
        expect(list.threads[0]?.id).toBe("th-p");
        expect(list.problems).toHaveLength(1);
        expect(list.problems[0]).toMatchObject({
          projectId: "pr-missing",
          code: "project_root_missing",
          root: "/gone",
        });

        const detail = (await (
          await apiFetch(`${base}/threads/th-p`, { headers: { authorization: `Bearer ${token}` } })
        ).json()) as { sessions: { harnessId: string; profileId: string | null }[] };
        // QA-065: the profile binding rides the session DTO on the wire.
        expect(detail.sessions[0]?.profileId).toBe("work");
      },
      undefined,
      services,
    );
  });

  it("GET /threads/:id embeds bounded exact-lineage Delegate child ids on the parent turn", async () => {
    const { daemon, record } = fakeDaemon();
    const now = new Date().toISOString();
    const children: DaemonRunRecord[] = Array.from({ length: 10 }, (_, index) => ({
      id: `job-thread-child-${index}`,
      runId: `run-thread-child-${index}`,
      state: "succeeded",
      createdAt: `2026-07-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
      params: { delegatedFromRunId: record.runId },
    })).reverse();
    const ordinary: DaemonRunRecord = {
      id: "job-thread-followup",
      runId: "run-thread-followup",
      state: "succeeded",
      params: { parentRunId: record.runId },
    };
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async list() {
        return [record, ordinary, ...children];
      },
    };
    const threadObj = {
      schema_version: 2,
      id: "th-delegate",
      created_at: now,
      updated_at: now,
      repo: { root: "/repo", base_ref: "HEAD" },
      title: "Delegate",
      mode: "agent",
      workspace: { mode: "in_place" },
      auth_preference: "auto",
      primary_harness: null,
      run_ids: [record.runId],
      head_run_id: record.runId,
      state: "active",
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({
        thread: threadObj,
        sessions: [],
        turns: [
          {
            id: "tn-delegate",
            thread_id: "th-delegate",
            run_id: record.runId,
            parent_run_id: null,
            kind: "initial",
            prompt: "delegate",
            created_at: now,
          },
        ],
      }),
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const response = await apiFetch(`${base}/threads/th-delegate`, {
          headers: { authorization: `Bearer ${token}` },
        });
        const responseText = await response.text();
        expect(response.status, responseText).toBe(200);
        const body = JSON.parse(responseText) as {
          turns: Array<{ run: { delegatedChildRunIds: string[] } | null }>;
        };
        expect(body.turns[0]?.run?.delegatedChildRunIds).toEqual([
          "run-thread-child-0",
          "run-thread-child-1",
          "run-thread-child-2",
          "run-thread-child-3",
          "run-thread-child-4",
          "run-thread-child-5",
          "run-thread-child-6",
          "run-thread-child-7",
        ]);
      },
      undefined,
      services,
    );
  });

  it("POST /runs REFUSES a threadId (D10): a thread turn goes through /threads/:id/turns", async () => {
    const { daemon } = fakeDaemon();
    let enqueued = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown, options) {
        enqueued += 1;
        return daemon.enqueue(params, options);
      },
    };
    // The turn pipeline (scope resolution + lineage + continuation packet) is
    // owned by POST /threads/:id/turns; a threadId smuggled onto POST /runs
    // would skip continuity entirely, so it is refused BEFORE any enqueue.
    await withDaemonServer(wrapped, async (base) => {
      const res = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "idempotency-key": "idem-d10" },
        body: JSON.stringify({
          prompt: "continue",
          mode: "ask",
          threadId: "th-x",
          scope: { kind: "none" },
        }),
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("/threads/:id/turns");
      expect(enqueued).toBe(0);
    });
  });

  it("threads: a refused enqueue persists the error on the turn; the detail projection renders enqueueError", async () => {
    const { daemon } = fakeDaemon();
    const repo = reapMk(join(tmpdir(), "claudexor-thread-refuse-"));
    const now = new Date().toISOString();
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-r",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "refusal thread",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const turns: Record<string, unknown>[] = [];
    const rawToken = `sk-${"z".repeat(48)}`;
    const refusing: DaemonFacadeClient = {
      ...daemon,
      async enqueue() {
        throw Object.assign(new Error(`daemon socket is gone (${rawToken})`), {
          requiredActions: [`Restart the local daemon without ${rawToken}`],
          context: { transport: "daemon", nested: { diagnostic: rawToken } },
        });
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
      createThreadTurn: async (id, prompt, opts) => {
        const turn = {
          id: "tn-refused",
          thread_id: id,
          run_id: null,
          parent_run_id: opts.parentRunId ?? null,
          plan_run_id: opts.planRunId ?? null,
          kind: "initial",
          prompt,
          created_at: now,
        };
        turns.push(turn);
        return turn;
      },
      // The daemon ThreadStore contract: persist the refusal on the turn.
      setTurnEnqueueError: (turnId, problem) => {
        const turn = turns.find((t) => t["id"] === turnId);
        if (turn && !turn["run_id"]) turn["enqueue_error"] = { ...problem, failed_at: now };
      },
    };
    await withDaemonServer(
      refusing,
      async (base) => {
        const res = await apiFetch(`${base}/threads/th-r/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ prompt: "do work" }),
        });
        // Untyped enqueue throws are INFRA failures — 500 (matching POST /runs).
        expect(res.status).toBe(500);
        const body = (await res.json()) as {
          message: string;
          requiredActions: string[];
          context: { threadId?: string; turnId?: string; transport?: string };
          retryable?: boolean;
        };
        // The error response names the recorded turn (no silent orphan) and
        // discloses that retry has nothing to replay (no job was recorded).
        expect(body.context.turnId).toBe("tn-refused");
        expect(body.context.threadId).toBe("th-r");
        expect(body.context.transport).toBe("daemon");
        expect(body.requiredActions).toHaveLength(1);
        expect(body.retryable).toBe(false);
        expect(body.message).toContain("daemon socket is gone");
        expect(JSON.stringify(body)).not.toContain(rawToken);
        // The projection renders the refusal so a reloading client sees it.
        const detail = (await (
          await apiFetch(`${base}/threads/th-r`, { headers: { authorization: `Bearer ${token}` } })
        ).json()) as {
          turns: {
            id: string;
            enqueueError: {
              message: string;
              code: string | null;
              retryable: boolean;
              requiredActions: string[];
              context: { transport?: string };
              failedAt: string;
            } | null;
          }[];
        };
        expect(detail.turns[0]?.enqueueError?.message).toContain("daemon socket is gone");
        expect(detail.turns[0]?.enqueueError?.code).toBeNull(); // untyped throw
        expect(detail.turns[0]?.enqueueError?.retryable).toBe(false); // nothing to replay
        expect(detail.turns[0]?.enqueueError?.requiredActions).toHaveLength(1);
        expect(detail.turns[0]?.enqueueError?.context.transport).toBe("daemon");
        expect(detail.turns[0]?.enqueueError?.failedAt).toBeTruthy();
        expect(JSON.stringify(turns[0]?.["enqueue_error"])).not.toContain(rawToken);
      },
      undefined,
      services,
    );
  });

  it("threads: a lost enqueue answer stays retryable, and retry finds the accepted job instead of a duplicate", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-thread-lost-ack-"));
    const now = new Date().toISOString();
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-l",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "lost answer thread",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const turns: Record<string, unknown>[] = [];
    const jobs: DaemonRunRecord[] = [];
    const enqueued: unknown[] = [];
    // The daemon accepted and journaled the job; only its answer was lost on
    // the socket (the client's typed retryable 503 transport failure).
    const lostAnswer: DaemonFacadeClient = {
      async enqueue(params: unknown) {
        enqueued.push(params);
        jobs.push({ id: `job-l${enqueued.length}`, state: "queued", params, createdAt: now });
        throw Object.assign(new Error("daemon RPC unavailable (claudexor.enqueue)"), {
          code: "daemon_unavailable",
          status: 503,
          retryable: true,
        });
      },
      async status(id: string) {
        const rec = jobs.find((job) => job.id === id);
        if (!rec) throw new Error(`missing job ${id}`);
        return rec;
      },
      async list() {
        return [...jobs];
      },
      async cancel() {
        return { ok: true };
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
      createThreadTurn: async (id, prompt, opts) => {
        const turn = {
          id: "tn-lost",
          thread_id: id,
          run_id: null,
          parent_run_id: opts.parentRunId ?? null,
          plan_run_id: opts.planRunId ?? null,
          kind: "initial",
          prompt,
          created_at: now,
        };
        turns.push(turn);
        return turn;
      },
      setTurnEnqueueError: (turnId, problem) => {
        const turn = turns.find((t) => t["id"] === turnId);
        if (turn && !turn["run_id"]) turn["enqueue_error"] = { ...problem, failed_at: now };
      },
    };
    await withDaemonServer(
      lostAnswer,
      async (base) => {
        const res = await apiFetch(`${base}/threads/th-l/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ prompt: "do work" }),
        });
        expect(res.status).toBe(503);
        const body = (await res.json()) as { code?: string; retryable?: boolean };
        expect(body.code).toBe("daemon_unavailable");
        expect(body.retryable).toBe(true);
        expect((turns[0]?.["enqueue_error"] as { retryable?: boolean }).retryable).toBe(true);
        // Retry reads the journal by turn: the accepted job is still queued, so it
        // answers the truth instead of enqueueing the same message twice.
        const retry = await apiFetch(`${base}/threads/th-l/turns/tn-lost/retry`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        });
        expect(retry.status).toBe(409);
        const retryBody = (await retry.json()) as { message?: string; error?: string };
        expect(String(retryBody.message ?? retryBody.error)).toMatch(
          /already has an active job \(queued\)/,
        );
        expect(enqueued).toHaveLength(1);
      },
      undefined,
      services,
    );
  });

  it("threads: a turn whose job goes TERMINAL before a run binds is a 500 pre-start failure, never an accepted queued turn", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-thread-terminal-"));
    const now = new Date().toISOString();
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-t",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "terminal thread",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const turns: Record<string, unknown>[] = [];
    // The daemon accepts the job, then the runner refuses PRE-run (trust
    // gate): the job settles `failed` with an error and NO runId/runDir.
    const failFast: DaemonFacadeClient = {
      async enqueue(params: unknown) {
        void params;
        return { id: "job-t", state: "queued" };
      },
      async status() {
        return {
          id: "job-t",
          state: "failed",
          error: "access profile 'full' requires allow_full_access: true",
        };
      },
      async list() {
        return [
          {
            id: "job-t",
            state: "failed",
            error: "access profile 'full' requires allow_full_access: true",
          },
        ];
      },
      async cancel() {
        return { ok: true };
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
      createThreadTurn: async (id, prompt) => {
        const turn = { id: "tn-t", thread_id: id, run_id: null, prompt, created_at: now };
        turns.push(turn);
        return turn;
      },
    };
    await withDaemonServer(
      failFast,
      async (base) => {
        const res = await apiFetch(`${base}/threads/th-t/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ prompt: "risky work" }),
        });
        // Mirrors POST /runs' terminal handling: a pre-start failure is 500
        // (the daemon hook persists the refusal on the turn), NOT a 202 that
        // the client would render as an accepted queued turn.
        expect(res.status).toBe(500);
        const body = (await res.json()) as {
          message: string;
          context: { turnId: string; state: string };
        };
        expect(body.context.turnId).toBe("tn-t");
        expect(body.context.state).toBe("failed");
        expect(body.message).toContain("allow_full_access");
      },
      undefined,
      services,
    );
  });

  it("threads: same-key replay cannot re-admit an orphan after a newer turn", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-thread-stale-idem-"));
    const now = new Date().toISOString();
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-stale-idem",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "stale replay thread",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      eligible_harnesses: [],
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const turns: Record<string, unknown>[] = [];
    const byKey = new Map<string, { id: string } & Record<string, unknown>>();
    let creates = 0;
    let enqueues = 0;
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        enqueues += 1;
        throw new Error("daemon was unavailable before command acceptance");
      },
      async findAccepted() {
        return null;
      },
      async status() {
        throw new Error("no accepted command");
      },
      async list() {
        return [];
      },
      async cancel() {
        return { ok: true };
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
      findThreadTurnByIdempotency: async (_id, idempotency) => byKey.get(idempotency.key) ?? null,
      createThreadTurn: async (id, prompt, options) => {
        const key = options.idempotency?.key ?? "";
        const prior = byKey.get(key);
        if (prior) return prior;
        creates += 1;
        const turn = {
          id: "tn-orphan",
          thread_id: id,
          run_id: null,
          prompt,
          created_at: now,
        };
        turns.push(turn);
        byKey.set(key, turn);
        return turn;
      },
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const request = () =>
          apiFetch(`${base}/threads/th-stale-idem/turns`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "Idempotency-Key": "stale-turn-key",
            },
            body: JSON.stringify({ prompt: "original message" }),
          });
        expect((await request()).status).toBe(500);
        turns.push({
          id: "tn-newer",
          thread_id: "th-stale-idem",
          run_id: "run-newer",
          prompt: "newer message",
          created_at: new Date(Date.now() + 1).toISOString(),
        });

        const replay = await request();
        expect(replay.status).toBe(409);
        expect(await replay.json()).toMatchObject({
          code: "thread_turn_not_latest",
          retryable: false,
        });
        expect(creates).toBe(1);
        expect(enqueues).toBe(1);
      },
      undefined,
      services,
    );
  });

  it("threads: a typed pre-start refusal (trust) is a 4xx with the code, not a retryable 500 (W24)", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-thread-typed-"));
    const now = new Date().toISOString();
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-typed",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "typed refusal thread",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const turns: Record<string, unknown>[] = [];
    // The run fails PRE-start with a TYPED code (the daemon captures the trust
    // gate's throw into JobRecord.errorCode).
    const typedFail: DaemonFacadeClient = {
      async enqueue() {
        return { id: "job-typed", state: "queued" };
      },
      async status() {
        return {
          id: "job-typed",
          state: "failed",
          error: "access profile 'full' requires allow_full_access: true",
          errorCode: "trust_full_access_required",
        };
      },
      async list() {
        return [{ id: "job-typed", state: "failed", errorCode: "trust_full_access_required" }];
      },
      async cancel() {
        return { ok: true };
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
      createThreadTurn: async (id, prompt) => {
        const turn = { id: "tn-typed", thread_id: id, run_id: null, prompt, created_at: now };
        turns.push(turn);
        return turn;
      },
    };
    await withDaemonServer(
      typedFail,
      async (base) => {
        const res = await apiFetch(`${base}/threads/th-typed/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ prompt: "risky work" }),
        });
        // trust_full_access_required needs a one-time grant → 403, NOT 500.
        expect(res.status).toBe(403);
        const raw = await res.text();
        // The typed code rides the response so the inline card keys its remedy
        // on the CODE (never substring-matching the human message).
        expect(raw).toContain("trust_full_access_required");
        expect(raw).toContain("tn-typed");
      },
      undefined,
      services,
    );
  });

  it("threads: a turn its run-deadline/1 deadline ended before it started is a typed 409 carrying the durable deadline", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-thread-deadline-"));
    const now = new Date().toISOString();
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-dl",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "deadline thread",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const turns: Record<string, unknown>[] = [];
    const snapshot = {
      at: new Date(Date.now() - 1_000).toISOString(),
      revision: 0,
      serverNow: now,
      state: "expired",
      stopGraceSec: 15,
      inheritedFrom: null,
      successorOf: null,
      enforcement: null,
    };
    const expired = {
      id: "job-dl",
      state: "cancelled",
      params: { deadline: { at: snapshot.at }, turnId: "tn-dl" },
      error: "run deadline passed before the run started",
      errorCode: "run_deadline_expired",
      errorStatus: 409,
      errorRetryable: false,
    };
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        return { id: "job-dl", state: "queued" };
      },
      async status() {
        return expired;
      },
      async list() {
        return [expired];
      },
      async cancel() {
        return { ok: true };
      },
      async runDeadline() {
        return snapshot as never;
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
      createThreadTurn: async (id, prompt) => {
        const turn = { id: "tn-dl", thread_id: id, run_id: null, prompt, created_at: now };
        turns.push(turn);
        return turn;
      },
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const res = await apiFetch(`${base}/threads/th-dl/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ prompt: "remote work", deadline: { at: snapshot.at } }),
        });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({
          code: "run_deadline_expired",
          retryable: false,
          context: { jobId: "job-dl", deadline: { state: "expired", revision: 0 } },
        });
        // The turn keeps its non-retryable refusal, and its job exists: a retry
        // resolves that job first and is refused typed, naming a new turn.
        turns[0]!["enqueue_error"] = {
          message: expired.error,
          code: "run_deadline_expired",
          retryable: false,
          required_actions: [],
          context: {},
        };
        const retry = await apiFetch(`${base}/threads/th-dl/turns/tn-dl/retry`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "dl-retry" },
          body: "{}",
        });
        expect(retry.status).toBe(409);
        const refusal = (await retry.json()) as { code?: string; requiredActions?: string[] };
        expect(refusal.code).toBe("run_deadline_replay_refused");
        expect(refusal.requiredActions?.[0]).toContain("POST /v2/threads/th-dl/turns");
      },
      undefined,
      services,
    );
  });

  it("threads: a retry of a turn whose job held a deadline and failed its preparation non-retryably resolves that job first and is refused typed", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-thread-prep-deadline-"));
    const now = new Date().toISOString();
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-pd",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "preparation thread",
      mode: "agent",
      workspace: { mode: "isolated", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    // A non-retryable preparation refusal is recorded on the turn, yet its job exists.
    const turns: Record<string, unknown>[] = [
      {
        id: "tn-pd",
        thread_id: "th-pd",
        run_id: null,
        prompt: "remote work",
        created_at: now,
        enqueue_error: {
          message: "the isolated worktree could not be prepared",
          code: "isolated_worktree_unavailable",
          retryable: false,
          required_actions: [],
          context: {},
        },
      },
    ];
    const at = new Date(Date.now() + 600_000).toISOString();
    let jobs: Record<string, unknown>[] = [
      {
        id: "job-pd",
        state: "cancelled",
        params: { deadline: { at }, turnId: "tn-pd" },
        error: "the isolated worktree could not be prepared",
        errorCode: "isolated_worktree_unavailable",
        errorStatus: 409,
        errorRetryable: false,
      },
    ];
    let enqueued = 0;
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        enqueued += 1;
        return { id: "job-again", state: "queued" };
      },
      async status() {
        return jobs[0] as never;
      },
      async list() {
        return jobs as never;
      },
      async cancel() {
        return { ok: true };
      },
      async runDeadline() {
        return {
          at,
          revision: 0,
          serverNow: now,
          state: "closed",
          stopGraceSec: 15,
          inheritedFrom: null,
          successorOf: null,
          enforcement: null,
        } as never;
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const retry = (key: string) =>
          apiFetch(`${base}/threads/th-pd/turns/tn-pd/retry`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "Idempotency-Key": key },
            body: "{}",
          });
        const refused = await retry("pd-retry");
        expect(refused.status).toBe(409);
        const body = (await refused.json()) as { code?: string; requiredActions?: string[] };
        expect(body.code).toBe("run_deadline_replay_refused");
        expect(body.requiredActions?.[0]).toContain("POST /v2/threads/th-pd/turns");
        // Without a job the earlier refusal stands: nothing to replay.
        jobs = [];
        const none = await retry("pd-retry-2");
        expect(none.status).toBe(409);
        const plain = (await none.json()) as { code?: string; error?: string; message?: string };
        expect(plain.code).not.toBe("run_deadline_replay_refused");
        expect(JSON.stringify(plain)).toContain("has no recorded enqueue attempt to replay");
        expect(enqueued, "nothing was enqueued again").toBe(0);
      },
      undefined,
      services,
    );
  });

  it("threads: refusal status is born at the throw — persisted errorStatus wins, a bare errno code stays 500 (W24)", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-thread-status-"));
    const now = new Date().toISOString();
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-st",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "status thread",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const cases = [
      // A typed 503 (journal recovery) persisted from the throw is served
      // verbatim — retryable infra, never a client-actionable 400.
      { errorCode: "journal_recovery_required", errorStatus: 503, expected: 503 },
      // A bare errno-style code without a typed status proves nothing: infra 500.
      { errorCode: "ENOENT", errorStatus: undefined, expected: 500 },
    ];
    for (const { errorCode, errorStatus, expected } of cases) {
      const turns: Record<string, unknown>[] = [];
      const daemon: DaemonFacadeClient = {
        async enqueue() {
          return { id: "job-st", state: "queued" };
        },
        async status() {
          return {
            id: "job-st",
            state: "failed",
            error: "pre-start failure",
            errorCode,
            ...(errorStatus !== undefined ? { errorStatus } : {}),
          };
        },
        async list() {
          return [];
        },
        async cancel() {
          return { ok: true };
        },
      };
      const services: DaemonControlApiOptions["services"] = {
        threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
        createThreadTurn: async (id, prompt) => {
          const turn = { id: "tn-st", thread_id: id, run_id: null, prompt, created_at: now };
          turns.push(turn);
          return turn;
        },
      };
      await withDaemonServer(
        daemon,
        async (base) => {
          const res = await apiFetch(`${base}/threads/th-st/turns`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({ prompt: "any work" }),
          });
          expect(res.status).toBe(expected);
        },
        undefined,
        services,
      );
    }
  });

  it("threads: a preflight refusal lands on the created turn, not raw JSON with no turn (W19)", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-thread-preflight-"));
    const now = new Date().toISOString();
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-pf",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "preflight thread",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const turns: Record<string, unknown>[] = [];
    let enqueueCalled = false;
    const noEnqueue: DaemonFacadeClient = {
      async enqueue() {
        enqueueCalled = true;
        return { id: "job-x", state: "queued" };
      },
      // A preflight-refused turn never reaches the daemon: any lookup is a bug.
      async status() {
        throw new Error("status must not be called for a preflight-refused turn");
      },
      async list() {
        throw new Error("list must not be called for a preflight-refused turn");
      },
      async cancel() {
        throw new Error("cancel must not be called for a preflight-refused turn");
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
      createThreadTurn: async (id, prompt) => {
        const turn: Record<string, unknown> = {
          id: "tn-pf",
          thread_id: id,
          run_id: null,
          prompt,
          created_at: now,
        };
        turns.push(turn);
        return turn;
      },
      setTurnEnqueueError: (turnId, problem) => {
        const turn = turns.find((t) => t["id"] === turnId);
        if (turn) turn["enqueue_error"] = { ...problem, failed_at: now };
      },
      // Preflight refuses (e.g. a browser lane requirement) AFTER the turn exists.
      preflightRunRequirements: async () => {
        throw Object.assign(new Error("browser was requested but no lane can receive it"), {
          code: "browser_unavailable",
          requiredActions: ["Choose a browser-capable route"],
          context: { capability: "browser" },
        });
      },
    };
    await withDaemonServer(
      noEnqueue,
      async (base) => {
        const res = await apiFetch(`${base}/threads/th-pf/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ prompt: "use the browser", browser: true }),
        });
        // A client-actionable refusal (4xx), the turn already exists, enqueue
        // never happened, and the refusal is persisted ON the turn (inline card).
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        const problem = (await res.json()) as {
          code: string;
          requiredActions: string[];
          context: {
            capability?: string;
            threadId?: string;
            turnId?: string;
          };
        };
        expect(problem.code).toBe("browser_unavailable");
        expect(problem.requiredActions).toEqual(["Choose a browser-capable route"]);
        expect(problem.context).toMatchObject({
          capability: "browser",
          threadId: "th-pf",
          turnId: "tn-pf",
        });
        expect(enqueueCalled).toBe(false);
        expect(turns[0]?.["enqueue_error"]).toMatchObject({
          code: "browser_unavailable",
          required_actions: ["Choose a browser-capable route"],
          context: { capability: "browser" },
        });
      },
      undefined,
      services,
    );
  });

  it("threads: retry of a retryable:false refusal with no recorded job 409s as before (the job lookup comes first: a refusal on the turn does not prove that no job exists)", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-thread-norep-"));
    const now = new Date().toISOString();
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-n",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "non-replayable thread",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const turns: Record<string, unknown>[] = [
      {
        id: "tn-norep",
        thread_id: "th-n",
        run_id: null,
        prompt: "never enqueued",
        enqueue_error: {
          message: "daemon socket is gone",
          code: null,
          retryable: false,
          failed_at: now,
        },
        created_at: now,
      },
    ];
    let listCalls = 0;
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        throw new Error("must not be called");
      },
      async status() {
        throw new Error("missing");
      },
      async list() {
        listCalls += 1;
        return [];
      },
      async cancel() {
        return { ok: true };
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const res = await apiFetch(`${base}/threads/th-n/turns/tn-norep/retry`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(409);
        expect(((await res.json()) as { message: string }).message).toContain("send a new message");
        expect(listCalls).toBe(1); // one lookup found no job to replay
      },
      undefined,
      services,
    );
  });

  it("threads: POST /threads/:id/turns/:turnId/retry replays the recorded job params; guards refuse bound/active/unknown turns", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-thread-retry-"));
    const now = new Date().toISOString();
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-x",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "retry thread",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const refusedParams = {
      prompt: "risky work",
      mode: "agent",
      scope: { kind: "project", root: repo, context: "auto" },
      access: "full",
      turnId: "tn-1",
    };
    const turns: Record<string, unknown>[] = [
      {
        id: "tn-old-refused",
        thread_id: "th-x",
        run_id: null,
        parent_run_id: null,
        plan_run_id: null,
        kind: "initial",
        prompt: "old refused work",
        enqueue_error: { message: "old refusal", code: null, failed_at: now },
        created_at: now,
      },
      {
        id: "tn-bound",
        thread_id: "th-x",
        run_id: "run-old",
        parent_run_id: null,
        plan_run_id: null,
        kind: "followup",
        prompt: "done work",
        created_at: now,
      },
      {
        id: "tn-1",
        thread_id: "th-x",
        run_id: null,
        parent_run_id: null,
        plan_run_id: null,
        kind: "followup",
        prompt: "risky work",
        enqueue_error: {
          message: "access profile 'full' requires allow_full_access: true",
          code: "trust_full_access_required",
          failed_at: now,
        },
        created_at: now,
      },
    ];
    // Job registry double: the failed original + a retry that starts a run.
    const jobs = new Map<string, DaemonRunRecord>([
      [
        "job-fail",
        {
          id: "job-fail",
          state: "failed",
          error: "access profile 'full' requires allow_full_access: true",
          params: refusedParams,
          createdAt: now,
        },
      ],
    ]);
    const enqueued: unknown[] = [];
    let replayAttempts = 0;
    const retryDaemon: DaemonFacadeClient = {
      async enqueue(params: unknown) {
        replayAttempts += 1;
        if (replayAttempts === 1) {
          throw Object.assign(
            new Error("access profile 'full' requires allow_full_access: true (still)"),
            {
              code: "trust_full_access_required",
            },
          );
        }
        if (replayAttempts === 2) {
          throw Object.assign(new Error("README.md (ENOENT)"), {
            code: "mandatory_context_unavailable",
            status: 409,
            retryable: false,
            turnRetryable: true,
            context: {
              executionRoot: repo,
              unavailableFiles: [{ path: "README.md", reason: "ENOENT" }],
            },
          });
        }
        enqueued.push(params);
        const rec: DaemonRunRecord = {
          id: `job-retry-${enqueued.length}`,
          state: "running",
          runId: "run-retried",
          taskId: "task-retried",
          runDir: repo,
          params,
          createdAt: new Date().toISOString(),
        };
        jobs.set(rec.id, rec);
        // Simulate the runner binding the run to the SAME turn.
        const turnId = (params as { turnId?: string }).turnId;
        const turn = turns.find((t) => t["id"] === turnId);
        if (turn) {
          turn["run_id"] = "run-retried";
          turn["enqueue_error"] = null;
        }
        return { id: rec.id, state: "queued" };
      },
      async status(id: string) {
        const rec = jobs.get(id);
        if (!rec) throw new Error("missing");
        return rec;
      },
      async list() {
        return [...jobs.values()];
      },
      async cancel() {
        return { ok: true };
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
      setTurnEnqueueError: (turnId, problem) => {
        const turn = turns.find((t) => t["id"] === turnId);
        if (turn && !turn["run_id"]) turn["enqueue_error"] = { ...problem, failed_at: now };
      },
    };
    await withDaemonServer(
      retryDaemon,
      async (base) => {
        const retry = (turnId: string) =>
          apiFetch(`${base}/threads/th-x/turns/${turnId}/retry`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
          });
        // Guards first: unknown turn, already-bound turn, and an OLDER refused
        // turn (retry repairs the conversation TAIL only — re-running an old
        // turn would silently reorder lineage the thread already moved past).
        expect((await retry("tn-nope")).status).toBe(404);
        expect((await retry("tn-bound")).status).toBe(409);
        const older = await retry("tn-old-refused");
        expect(older.status).toBe(409);
        expect(((await older.json()) as { message: string }).message).toContain("not the latest");
        // First replay: refused AGAIN — the fresh refusal (message + typed
        // code) must be PERSISTED on the turn, not just returned once. The
        // typed trust throw carries no HTTP status -> infra default 500.
        const refused = await retry("tn-1");
        expect(refused.status).toBe(500);
        const turn1 = turns.find((t) => t["id"] === "tn-1");
        const freshError = turn1?.["enqueue_error"] as { message: string; code: string | null };
        expect(freshError.message).toContain("(still)");
        expect(freshError.code).toBe("trust_full_access_required");
        // The replay enqueue can itself refuse before recording a new job.
        // The original params are still available for manual replay after repair.
        const unavailable = await retry("tn-1");
        expect(unavailable.status).toBe(409);
        expect(await unavailable.json()).toMatchObject({
          code: "mandatory_context_unavailable",
          retryable: false,
          context: { executionRoot: repo, turnId: "tn-1", turnRetryable: true },
        });
        expect(turn1?.["enqueue_error"]).toMatchObject({
          code: "mandatory_context_unavailable",
          retryable: true,
        });
        // The successfully replayed params bind to the same turn.
        const ok = await retry("tn-1");
        expect(ok.status).toBe(200);
        const body = (await ok.json()) as { runId: string; turnId: string; threadId: string };
        expect(body.runId).toBe("run-retried");
        expect(body.turnId).toBe("tn-1");
        expect(body.threadId).toBe("th-x");
        expect(enqueued).toEqual([refusedParams]);
        // After the run bound, a new retry is refused (turn has a run now).
        expect((await retry("tn-1")).status).toBe(409);
        // A LATEST runless turn with NO recorded refusal (the queued-bind
        // window) is not retryable either — its job may still be starting.
        turns.push({
          id: "tn-queued",
          thread_id: "th-x",
          run_id: null,
          parent_run_id: null,
          plan_run_id: null,
          kind: "followup",
          prompt: "queued work",
          created_at: now,
        });
        const pending = await retry("tn-queued");
        expect(pending.status).toBe(409);
        expect(((await pending.json()) as { message: string }).message).toContain(
          "no recorded refusal",
        );
      },
      undefined,
      services,
    );
  });

  // QA-045: Implementing a plan with unresolved owner questions must produce a
  // DURABLE, idempotent refused turn with a frozen plan — the readiness gate rides the
  // SAME pre-start mechanism as the trust gate, never a bespoke early return
  // that leaves no turn and ignores the idempotency key.
  describe("threads: plan_not_ready implement is a durable refused turn (QA-045)", () => {
    function makePlanRunDir(): string {
      const runDir = reapMk(join(tmpdir(), "claudexor-plan-run-"));
      mkdirSync(join(runDir, "final"), { recursive: true });
      writeFileSync(join(runDir, "final", "plan.md"), "# Plan\n\nDo the thing.\n");
      // One open single-choice question -> readiness needs_answers. (Only the
      // OLD pre-create gate read this; the fixed route delegates readiness to
      // the run-start runner, so this drives the RED assertion pre-fix.)
      writeFileSync(
        join(runDir, "final", "questions.json"),
        JSON.stringify({
          parse: "found",
          questions: [
            {
              id: "q1",
              kind: "single",
              prompt: "How to store it?",
              options: [],
              allow_text: false,
            },
          ],
        }),
      );
      return runDir;
    }

    function planThread(repo: string, planRunId: string): Record<string, unknown> {
      const now = new Date().toISOString();
      return {
        schema_version: 2,
        id: "th-plan",
        created_at: now,
        updated_at: now,
        repo: { root: repo, base_ref: "HEAD" },
        title: "plan thread",
        mode: "agent",
        workspace: { mode: "in_place", worktree_path: null, base_sha: null },
        auth_preference: "auto",
        primary_harness: null,
        routingGoal: "auto",
        run_ids: [planRunId],
        head_run_id: planRunId,
        state: "active",
      };
    }

    it("a not-ready implement creates a durable, idempotent turn carrying the typed refusal", async () => {
      const repo = reapMk(join(tmpdir(), "claudexor-plan-thread-"));
      const planRunDir = makePlanRunDir();
      const now = new Date().toISOString();
      const threadObj = planThread(repo, "run-plan");
      const turns: Record<string, unknown>[] = [];
      const refusalMsg =
        "plan run-plan is not ready: 1 open question(s) — answer them and create a NEW Implement turn against the latest plan, or pass overridePlanReadiness:true";
      // Job registry: the completed PLAN run (so readRunArtifactText/resolve can
      // find final/plan.md) plus the implement job the runner refuses pre-start.
      const jobs = new Map<string, DaemonRunRecord>([
        ["job-plan", { id: "job-plan", state: "succeeded", runId: "run-plan", runDir: planRunDir }],
      ]);
      // createThreadTurn is idempotent by key (the daemon ThreadStore contract).
      const turnByKey = new Map<string, Record<string, unknown>>();
      let createTurnCalls = 0;
      // enqueue is idempotent by key: a repeat returns the same recorded job.
      const jobByKey = new Map<string, { id: string; state: string }>();
      const planDaemon: DaemonFacadeClient = {
        async enqueue(params: unknown, options) {
          const key = options?.idempotencyKey ?? "";
          const existing = jobByKey.get(key);
          if (existing) return existing;
          const turnId = (params as { turnId?: string }).turnId;
          // The runner refuses pre-start (open questions, no override): the job
          // settles terminal with a TYPED code and NO run bound.
          jobs.set("job-impl", {
            id: "job-impl",
            state: "failed",
            error: refusalMsg,
            errorCode: "plan_not_ready",
            errorStatus: 409,
            // Round-2 #4: the runner's typed throw declares retryable=false; the
            // daemon carries it onto the record and into the refused-turn record.
            errorRetryable: false,
            errorRequiredActions: ["Answer the open plan question"],
            errorContext: { planRunId: "run-plan" },
            params,
            createdAt: now,
          });
          void turnId;
          const job = { id: "job-impl", state: "queued" };
          jobByKey.set(key, job);
          return job;
        },
        async status(id: string) {
          const rec = jobs.get(id);
          if (!rec) throw new Error(`missing job ${id}`);
          // The daemon's own finally-hook persists the pre-start refusal on the
          // turn (onTurnEnqueueFailed -> setTurnEnqueueError). plan_not_ready is
          // retryable=false (round-2 #4): the frozen planRef would replay the
          // same open questions, so retry can never repair it — the remediation
          // is a NEW Implement turn against the latest plan.
          if (id === "job-impl" && rec.state === "failed" && rec.errorCode === "plan_not_ready") {
            const turnId = (rec.params as { turnId?: string }).turnId;
            const turn = turns.find((t) => t["id"] === turnId);
            if (turn && !turn["run_id"] && !turn["enqueue_error"]) {
              turn["enqueue_error"] = {
                message: rec.error,
                code: "plan_not_ready",
                retryable: rec.errorRetryable ?? true,
                required_actions: rec.errorRequiredActions ?? [],
                context: rec.errorContext ?? {},
                failed_at: now,
              };
            }
          }
          return rec;
        },
        async list() {
          return [...jobs.values()];
        },
        async cancel() {
          return { ok: true };
        },
      };
      const services: DaemonControlApiOptions["services"] = {
        threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
        createThreadTurn: async (id, prompt, opts) => {
          const key = opts.idempotency?.key ?? "";
          const prior = turnByKey.get(key);
          if (prior) return prior;
          createTurnCalls += 1;
          const turn: Record<string, unknown> = {
            id: "tn-impl",
            thread_id: id,
            run_id: null,
            parent_run_id: opts.parentRunId ?? null,
            plan_run_id: opts.planRunId ?? null,
            plan_hash: opts.planHash ?? null,
            plan_readiness_overridden: opts.planOverridden === true,
            kind: "followup",
            prompt,
            created_at: now,
          };
          turns.push(turn);
          turnByKey.set(key, turn);
          return turn;
        },
      };
      await withDaemonServer(
        planDaemon,
        async (base) => {
          const idem = `plan-impl-${crypto.randomUUID()}`;
          const post = () =>
            apiFetch(`${base}/threads/th-plan/turns`, {
              method: "POST",
              headers: { authorization: `Bearer ${token}`, "Idempotency-Key": idem },
              body: JSON.stringify({ prompt: "Implement this plan.", planRunId: "run-plan" }),
            });
          const res = await post();
          // The refusal is honest: 409 with the TYPED code AND durable handles
          // (turnId + threadId), so a reloading/other client can recover it.
          expect(res.status).toBe(409);
          const body = (await res.json()) as {
            code?: string;
            requiredActions?: string[];
            context?: { turnId?: string; threadId?: string; planRunId?: string };
          };
          expect(body.code).toBe("plan_not_ready");
          expect(body.context?.turnId).toBe("tn-impl");
          expect(body.context?.threadId).toBe("th-plan");
          expect(body.context?.planRunId).toBe("run-plan");
          expect(body.requiredActions).toEqual(["Answer the open plan question"]);
          // The turn is DURABLE: a thread reload projects it with the typed
          // enqueueError (never an eternally-empty bubble). head/run_ids are
          // unchanged — no run started.
          const detail = (await (
            await apiFetch(`${base}/threads/th-plan`, {
              headers: { authorization: `Bearer ${token}` },
            })
          ).json()) as {
            thread: { headRunId: string | null; runIds?: string[] };
            turns: {
              id: string;
              runId: string | null;
              planRunId: string | null;
              enqueueError: {
                code: string | null;
                retryable: boolean;
                requiredActions: string[];
                context: { planRunId?: string };
              } | null;
            }[];
          };
          const durable = detail.turns.find((t) => t.id === "tn-impl");
          expect(durable?.runId).toBeNull();
          expect(durable?.planRunId).toBe("run-plan");
          expect(durable?.enqueueError?.code).toBe("plan_not_ready");
          // Round-2 #4: the refusal is NOT retryable — the frozen plan keeps its
          // open questions, so Exact Retry could never make it ready.
          expect(durable?.enqueueError?.retryable).toBe(false);
          expect(durable?.enqueueError?.requiredActions).toEqual(["Answer the open plan question"]);
          expect(durable?.enqueueError?.context.planRunId).toBe("run-plan");
          expect(detail.thread.headRunId).toBe("run-plan"); // unchanged (plan run)

          // Idempotent: the SAME key returns the SAME durable turn and creates
          // no second turn.
          const again = await post();
          expect(again.status).toBe(409);
          expect(((await again.json()) as { context?: { turnId?: string } }).context?.turnId).toBe(
            "tn-impl",
          );
          expect(createTurnCalls).toBe(1);
        },
        undefined,
        services,
      );
    });

    it("retry of a plan_not_ready refusal is REFUSED as non-retryable (round-2 #4): answer + new turn, never a verbatim replay", async () => {
      const repo = reapMk(join(tmpdir(), "claudexor-plan-retry-"));
      const planRunDir = makePlanRunDir();
      const now = new Date().toISOString();
      const threadObj = planThread(repo, "run-plan");
      const implParams = {
        prompt: "Implement the approved plan of this thread",
        mode: "agent",
        scope: { kind: "project", root: repo, context: "auto" },
        planRunId: "run-plan",
        turnId: "tn-impl",
      };
      // Pre-seed the durable refused turn (as the not-ready implement left it):
      // enqueue_error.retryable is FALSE. Exact Retry replays the recorded
      // params VERBATIM with the planRef frozen to the ORIGINAL plan (INV-081),
      // whose questions.json still has the open question — so a retry could
      // never become ready. The remediation is a NEW Implement turn against the
      // latest plan, so the retry endpoint must refuse immediately.
      const turns: Record<string, unknown>[] = [
        {
          id: "tn-impl",
          thread_id: "th-plan",
          run_id: null,
          parent_run_id: "run-plan",
          plan_run_id: "run-plan",
          plan_readiness_overridden: false,
          kind: "followup",
          prompt: "Implement the approved plan of this thread",
          enqueue_error: {
            message: "plan run-plan is not ready: 1 open question(s)",
            code: "plan_not_ready",
            retryable: false,
            failed_at: now,
          },
          created_at: now,
        },
      ];
      const jobs = new Map<string, DaemonRunRecord>([
        ["job-plan", { id: "job-plan", state: "succeeded", runId: "run-plan", runDir: planRunDir }],
        [
          "job-impl",
          {
            id: "job-impl",
            state: "failed",
            error: "plan run-plan is not ready: 1 open question(s)",
            errorCode: "plan_not_ready",
            errorStatus: 409,
            errorRetryable: false,
            params: implParams,
            createdAt: now,
          },
        ],
      ]);
      const enqueued: unknown[] = [];
      const retryDaemon: DaemonFacadeClient = {
        // A non-retryable refusal must be rejected BEFORE any enqueue/registry
        // replay — nothing may be re-run.
        async enqueue(params: unknown) {
          enqueued.push(params);
          throw new Error("enqueue must not be called for a non-retryable refusal");
        },
        async status(id: string) {
          const rec = jobs.get(id);
          if (!rec) throw new Error(`missing job ${id}`);
          return rec;
        },
        async list() {
          return [...jobs.values()];
        },
        async cancel() {
          return { ok: true };
        },
      };
      const services: DaemonControlApiOptions["services"] = {
        threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
        setTurnEnqueueError: (turnId, problem) => {
          const turn = turns.find((t) => t["id"] === turnId);
          if (turn && !turn["run_id"]) turn["enqueue_error"] = { ...problem, failed_at: now };
        },
      };
      await withDaemonServer(
        retryDaemon,
        async (base) => {
          const res = await apiFetch(`${base}/threads/th-plan/turns/tn-impl/retry`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
          });
          expect(res.status).toBe(409);
          const body = (await res.json()) as {
            code?: string;
            message?: string;
            retryable?: boolean;
          };
          expect(body.message).toMatch(/no recorded enqueue attempt to replay|send a new message/i);
          expect(body.retryable).toBe(false);
          // Nothing was replayed and the refused turn is untouched.
          expect(enqueued).toEqual([]);
          const turn = turns.find((t) => t["id"] === "tn-impl");
          expect(turn?.["run_id"]).toBeNull();
          expect((turn?.["enqueue_error"] as { retryable?: boolean } | null)?.retryable).toBe(
            false,
          );
        },
        undefined,
        services,
      );
    });

    it("the explicit plan_readiness_overridden implement path is unchanged (creates a normal run, no refusal)", async () => {
      const repo = reapMk(join(tmpdir(), "claudexor-plan-override-"));
      const planRunDir = makePlanRunDir();
      const now = new Date().toISOString();
      const threadObj = planThread(repo, "run-plan");
      const turns: Record<string, unknown>[] = [];
      let overriddenRecorded: boolean | undefined;
      let enqueuedParams: Record<string, unknown> | undefined;
      const jobs = new Map<string, DaemonRunRecord>([
        ["job-plan", { id: "job-plan", state: "succeeded", runId: "run-plan", runDir: planRunDir }],
      ]);
      const overrideDaemon: DaemonFacadeClient = {
        // Override recorded on the turn -> the runner SKIPS the readiness gate
        // and the run binds normally.
        async enqueue(params: unknown) {
          enqueuedParams = params as Record<string, unknown>;
          const rec: DaemonRunRecord = {
            id: "job-override",
            state: "running",
            runId: "run-impl",
            taskId: "task-impl",
            runDir: planRunDir,
            params,
            createdAt: now,
          };
          jobs.set(rec.id, rec);
          const turnId = (params as { turnId?: string }).turnId;
          const turn = turns.find((t) => t["id"] === turnId);
          if (turn) turn["run_id"] = "run-impl";
          return { id: rec.id, state: "queued" };
        },
        async status(id: string) {
          const rec = jobs.get(id);
          if (!rec) throw new Error(`missing job ${id}`);
          return rec;
        },
        async list() {
          return [...jobs.values()];
        },
        async cancel() {
          return { ok: true };
        },
      };
      const services: DaemonControlApiOptions["services"] = {
        threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
        createThreadTurn: async (id, prompt, opts) => {
          overriddenRecorded = opts.planOverridden;
          const turn: Record<string, unknown> = {
            id: "tn-impl",
            thread_id: id,
            run_id: null,
            parent_run_id: opts.parentRunId ?? null,
            plan_run_id: opts.planRunId ?? null,
            plan_readiness_overridden: opts.planOverridden === true,
            kind: "followup",
            prompt,
            created_at: now,
          };
          turns.push(turn);
          return turn;
        },
      };
      await withDaemonServer(
        overrideDaemon,
        async (base) => {
          const res = await apiFetch(`${base}/threads/th-plan/turns`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({
              prompt: "Implement this plan.",
              planRunId: "run-plan",
              overridePlanReadiness: true,
            }),
          });
          expect(res.status).toBe(200);
          const body = (await res.json()) as { runId: string; turnId: string };
          expect(body.runId).toBe("run-impl");
          expect(body.turnId).toBe("tn-impl");
          // The override provenance is recorded on the turn (D17), not silently
          // dropped.
          expect(overriddenRecorded).toBe(true);
          // The turn pipeline MINTS the frozen-plan reference server-side and
          // enqueues it directly — the POST /runs planRef guard never applies
          // to this path (INV-081).
          expect(enqueuedParams?.["planRef"]).toEqual({
            runId: "run-plan",
            sha256: sha256("# Plan\n\nDo the thing.\n").replace(/^sha256:/, ""),
            path: join(planRunDir, "final", "plan.md"),
          });
        },
        undefined,
        services,
      );
    });
  });

  it("trust: GET resolves one repo and POST updates only typed user-level trust fields", async () => {
    const { daemon } = fakeDaemon();
    const calls: Array<{
      repoRoot: string;
      allowFullAccess?: boolean;
      accessDefault?: "readonly" | "workspace_write";
    }> = [];
    const listInputs: unknown[] = [];
    let allow = false;
    let accessDefault: "readonly" | "workspace_write" = "workspace_write";
    const services: DaemonControlApiOptions["services"] = {
      listTrust: async (input) => {
        listInputs.push(input);
        const entries = [
          {
            repoRoot: "/Users/x/proj",
            path: "/Users/x/.claudexor/trust/abc.yaml",
            allowFullAccess: allow,
            accessDefault,
          },
          // Legacy pre-provenance file: enumerable with a null root.
          {
            repoRoot: null,
            path: "/Users/x/.claudexor/trust/old.yaml",
            allowFullAccess: true,
            accessDefault: "workspace_write",
          },
        ];
        return { entries: input?.repoRoot ? entries.slice(0, 1) : entries };
      },
      updateTrust: async (input) => {
        calls.push(input);
        allow = input.allowFullAccess ?? allow;
        accessDefault = input.accessDefault ?? accessDefault;
        return {
          repoRoot: input.repoRoot,
          path: "/Users/x/.claudexor/trust/abc.yaml",
          allowFullAccess: allow,
          accessDefault,
        };
      },
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const list = await apiFetch(`${base}/trust`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(list.status).toBe(200);
        const listBody = (await list.json()) as {
          entries: { repoRoot: string | null; allowFullAccess: boolean }[];
        };
        expect(listBody.entries).toHaveLength(2);
        expect(listBody.entries[1]?.repoRoot).toBeNull();

        const scoped = await apiFetch(`${base}/trust?repoRoot=%2FUsers%2Fx%2Fproj`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(scoped.status).toBe(200);
        expect(listInputs).toEqual([undefined, { repoRoot: "/Users/x/proj" }]);

        const unknown = await apiFetch(`${base}/trust`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            repoRoot: "/Users/x/proj",
            allowFullAccess: true,
            shell: true,
          }),
        });
        expect(unknown.status).toBe(400);
        expect(calls).toHaveLength(0);

        const missing = await apiFetch(`${base}/trust`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ repoRoot: "/Users/x/proj" }),
        });
        expect(missing.status).toBe(400);

        const ok = await apiFetch(`${base}/trust`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            repoRoot: "/Users/x/proj",
            allowFullAccess: true,
            accessDefault: "readonly",
          }),
        });
        expect(ok.status).toBe(200);
        const okBody = (await ok.json()) as { repoRoot: string; allowFullAccess: boolean };
        expect(okBody.allowFullAccess).toBe(true);
        expect(calls).toEqual([
          { repoRoot: "/Users/x/proj", allowFullAccess: true, accessDefault: "readonly" },
        ]);
      },
      undefined,
      services,
    );
  });

  it("threads: a turn inherits the thread's sticky primary + eligible pool; the body overrides them; PATCH switches them", async () => {
    const { daemon, record } = fakeDaemon();
    const repo = reapMk(join(tmpdir(), "claudexor-thread-pool-"));
    const now = new Date().toISOString();
    let enqueued: Record<string, unknown> | undefined;
    let patched: { primaryHarness?: string | null; eligibleHarnesses?: string[] } | undefined;
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-9",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "pool thread",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: "codex", // sticky primary
      eligible_harnesses: ["codex", "claude"], // sticky pool
      access: "full", // sticky write scope (D26)
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const turns: Record<string, unknown>[] = [];
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued = params as Record<string, unknown>;
        const job = await daemon.enqueue(params);
        const turnId = (params as { turnId?: string }).turnId;
        if (turnId) {
          const t = turns.find((x) => x["id"] === turnId);
          if (t) t["run_id"] = record.runId;
        }
        return job;
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
      createThreadTurn: async (id, prompt, opts) => {
        const turn = {
          id: `tn-${turns.length}`,
          thread_id: id,
          run_id: null,
          parent_run_id: opts.parentRunId ?? null,
          plan_run_id: opts.planRunId ?? null,
          kind: opts.kind ?? "followup",
          prompt,
          created_at: now,
        };
        turns.push(turn);
        return turn;
      },
      updateThread: async (_id, patch) => {
        patched = {
          primaryHarness: patch.primaryHarness,
          eligibleHarnesses: patch.eligibleHarnesses,
        };
        if (patch.primaryHarness !== undefined) threadObj["primary_harness"] = patch.primaryHarness;
        if (patch.eligibleHarnesses !== undefined)
          threadObj["eligible_harnesses"] = patch.eligibleHarnesses;
        return threadObj;
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        // 1) No routing in the body -> inherit thread sticky primary + pool.
        await apiFetch(`${base}/threads/th-9/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ prompt: "go" }),
        });
        expect(enqueued).toMatchObject({
          primaryHarness: "codex",
          harnesses: ["codex", "claude"],
          access: "full", // sticky write scope inherited (D26)
        });

        // 2) Body override wins over the thread sticky values (+ per-turn strategy flags pass through).
        enqueued = undefined;
        await apiFetch(`${base}/threads/th-9/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            prompt: "go",
            primaryHarness: "claude",
            harnesses: ["cursor"],
            untilClean: true,
            n: 3,
            access: "workspace_write",
          }),
        });
        expect(enqueued).toMatchObject({
          primaryHarness: "claude",
          harnesses: ["cursor"],
          untilClean: true,
          n: 3,
        });

        // 2b) A turn that explicitly narrows the pool (Best-of over the available subset)
        // must NOT drag the sticky primary along when it is outside that pool — else
        // the engine would fail "primary not in eligible pool". Drop the bias instead.
        enqueued = undefined;
        await apiFetch(`${base}/threads/th-9/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ prompt: "race available", harnesses: ["claude"], n: 2 }), // codex (sticky primary) unavailable -> excluded
        });
        expect(enqueued).toMatchObject({ harnesses: ["claude"], n: 2 });
        expect(enqueued && "primaryHarness" in enqueued).toBe(false); // sticky codex NOT inherited (not in the pool)

        // 2c) An ORDINARY turn (no body routing) must ALSO drop the sticky primary when
        // the THREAD's own sticky pool no longer contains it — e.g. the user removed the
        // primary harness from the pool via the "⋯" chips. Otherwise EVERY following turn
        // inherits both and the engine rejects routing with "primary not in pool".
        await apiFetch(`${base}/threads/th-9`, {
          method: "PATCH",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ eligibleHarnesses: ["claude"] }), // drop codex (the sticky primary) from the pool
        });
        enqueued = undefined;
        await apiFetch(`${base}/threads/th-9/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ prompt: "ordinary turn" }), // no body routing -> inherit thread sticky
        });
        expect(enqueued).toMatchObject({ harnesses: ["claude"] });
        expect(enqueued && "primaryHarness" in enqueued).toBe(false); // sticky codex NOT inherited (outside the narrowed pool)

        // 3) PATCH switches the sticky primary + pool (the thin-gateway persist path).
        const patch = await apiFetch(`${base}/threads/th-9`, {
          method: "PATCH",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            primaryHarness: "claude",
            eligibleHarnesses: ["claude", "cursor"],
          }),
        });
        expect(patch.status).toBe(200);
        expect(patched).toEqual({
          primaryHarness: "claude",
          eligibleHarnesses: ["claude", "cursor"],
        });
        const patchedThread = (await patch.json()) as {
          primaryHarness: string | null;
          eligibleHarnesses: string[];
        };
        expect(patchedThread.primaryHarness).toBe("claude");
        expect(patchedThread.eligibleHarnesses).toEqual(["claude", "cursor"]);
      },
      undefined,
      services,
    );
  });

  it("threads: an empty sticky pool is NOT forwarded (engine auto-pools), but the body pool still is", async () => {
    const { daemon, record } = fakeDaemon();
    const repo = reapMk(join(tmpdir(), "claudexor-thread-autopool-"));
    const now = new Date().toISOString();
    let enqueued: Record<string, unknown> | undefined;
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-10",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "auto pool",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      eligible_harnesses: [],
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const turns: Record<string, unknown>[] = [];
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued = params as Record<string, unknown>;
        const job = await daemon.enqueue(params);
        const turnId = (params as { turnId?: string }).turnId;
        if (turnId) {
          const t = turns.find((x) => x["id"] === turnId);
          if (t) t["run_id"] = record.runId;
        }
        return job;
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
      createThreadTurn: async (id, prompt, opts) => {
        const turn = {
          id: `tn-${turns.length}`,
          thread_id: id,
          run_id: null,
          parent_run_id: opts.parentRunId ?? null,
          plan_run_id: opts.planRunId ?? null,
          kind: opts.kind ?? "followup",
          prompt,
          created_at: now,
        };
        turns.push(turn);
        return turn;
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        await apiFetch(`${base}/threads/th-10/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ prompt: "go" }),
        });
        expect(enqueued && "harnesses" in enqueued).toBe(false); // omitted -> engine auto-pools
        expect(enqueued && "primaryHarness" in enqueued).toBe(false);
      },
      undefined,
      services,
    );
  });

  it("threads: a turn forwards per-turn model/review controls to daemon enqueue", async () => {
    // HTTP-boundary proof for the macOS per-turn model picker, spec Implement,
    // explicit reviewer panel, test gates, and protected-path approvals: the
    // thin gateway must accept and forward them to enqueue, not silently drop
    // them. (Kit tests cover Swift encoding; this locks the wire.)
    const { daemon, record } = fakeDaemon();
    const repo = reapMk(join(tmpdir(), "claudexor-thread-modelspec-"));
    const now = new Date().toISOString();
    let enqueued: Record<string, unknown> | undefined;
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-11",
      created_at: now,
      updated_at: now,
      repo: { root: repo, base_ref: "HEAD" },
      title: "model+spec",
      mode: "agent",
      workspace: { mode: "in_place", worktree_path: null, base_sha: null },
      auth_preference: "auto",
      primary_harness: null,
      eligible_harnesses: [],
      routingGoal: "auto",
      run_ids: [],
      head_run_id: null,
      state: "active",
    };
    const turns: Record<string, unknown>[] = [];
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued = params as Record<string, unknown>;
        const job = await daemon.enqueue(params);
        const turnId = (params as { turnId?: string }).turnId;
        if (turnId) {
          const t = turns.find((x) => x["id"] === turnId);
          if (t) t["run_id"] = record.runId;
        }
        return job;
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({ thread: threadObj, sessions: [], turns }),
      createThreadTurn: async (id, prompt, opts) => {
        const turn = {
          id: `tn-${turns.length}`,
          thread_id: id,
          run_id: null,
          parent_run_id: opts.parentRunId ?? null,
          plan_run_id: opts.planRunId ?? null,
          kind: opts.kind ?? "followup",
          prompt,
          created_at: now,
        };
        turns.push(turn);
        return turn;
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const r = await apiFetch(`${base}/threads/th-11/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            prompt: "implement it",
            model: "gpt-5-codex",
            authPreference: "subscription",
            reviewerPanel: [{ harness: "claude", model: "claude-opus-4.8", effort: "max" }],
            reviewerModels: { openai: "gpt-5.5" },
            reviewerEfforts: { openai: "xhigh" },
            tests: [{ program: "pnpm", args: ["test"], envAllowlist: [] }],
            protectedPathApprovals: [{ path: "packages/**/*.test.ts", reason: "requested" }],
          }),
        });
        expect(r.status).toBe(200);
        expect(enqueued).toMatchObject({
          model: "gpt-5-codex",
          authPreference: "subscription",
          reviewerPanel: [{ harness: "claude", model: "claude-opus-4.8", effort: "max" }],
          reviewerModels: { openai: "gpt-5.5" },
          reviewerEfforts: { openai: "xhigh" },
          tests: [{ program: "pnpm", args: ["test"], envAllowlist: [] }],
          protectedPathApprovals: [{ path: "packages/**/*.test.ts", reason: "requested" }],
          threadId: "th-11",
        });
      },
      undefined,
      services,
    );
  });

  it("allows Ask without a project by normalizing it to user-level context-off storage", async () => {
    const { daemon } = fakeDaemon();
    let enqueued: unknown;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued = params;
        return daemon.enqueue(params);
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const start = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ prompt: "2+2?", mode: "ask", harnesses: ["codex"] }),
      });
      expect(start.status).toBe(200);
      expect(enqueued).toMatchObject({
        mode: "ask",
        scope: { kind: "none" },
        execution: { isolation: "envelope" },
      });
    });
  });

  it("rejects legacy inline/path attachment authority before daemon enqueue", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-inline-attachment-"));
    let enqueued = 0;
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        enqueued += 1;
        return { id: "job-inline", state: "queued" };
      },
      async status() {
        return { id: "job-inline", state: "queued" };
      },
      async list() {
        return [];
      },
      async cancel() {
        return { ok: true };
      },
    };
    await withDaemonServer(daemon, async (base) => {
      for (const attachment of [
        { kind: "file", mime: "text/plain", name: "note.txt", data: "aGVsbG8=" },
        { kind: "file", mime: "text/plain", name: "note.txt", path: join(repo, "note.txt") },
      ]) {
        const start = await apiFetch(`${base}/runs`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            prompt: "use attached note",
            mode: "agent",
            scope: { kind: "project", root: repo },
            attachments: [attachment],
          }),
        });
        expect(start.status).toBe(400);
      }
      expect(enqueued).toBe(0);
    });
  });

  it("allows only finalized daemon resource ids through daemon enqueue", async () => {
    const { daemon } = fakeDaemon();
    const repo = reapMk(join(tmpdir(), "claudexor-resource-attachment-"));
    let enqueued: Record<string, unknown> | undefined;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued = params as Record<string, unknown>;
        return daemon.enqueue(params);
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const start = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "use attached note",
          mode: "agent",
          scope: { kind: "project", root: repo },
          attachments: [{ resourceId: "res-note" }],
        }),
      });
      expect(start.status).toBe(200);
      expect(enqueued?.["attachments"]).toEqual([{ resourceId: "res-note" }]);
    });
  });

  it("validates and preserves finalized resource references on Plan enqueue", async () => {
    const { daemon } = fakeDaemon();
    const repo = reapMk(join(tmpdir(), "claudexor-plan-resource-attachment-"));
    let enqueued: Record<string, unknown> | undefined;
    let validated: unknown;
    let preflighted: unknown;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued = params as Record<string, unknown>;
        return daemon.enqueue(params);
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const start = await apiFetch(`${base}/runs`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            prompt: "plan from the attached brief",
            mode: "plan",
            scope: { kind: "project", root: repo },
            attachments: [{ resourceId: "res-plan-note" }],
          }),
        });
        expect(start.status).toBe(200);
      },
      undefined,
      {
        validateResources: async (refs) => {
          validated = refs;
        },
        preflightRunRequirements: async (request) => {
          preflighted = request.attachments;
        },
      },
    );
    const refs = [{ resourceId: "res-plan-note" }];
    expect(validated).toEqual(refs);
    expect(preflighted).toEqual(refs);
    expect(enqueued).toMatchObject({ mode: "plan", attachments: refs });
  });

  it("persists Plan attachment resources on a thread turn and does not duplicate them in enqueue", async () => {
    const { daemon } = fakeDaemon();
    const repo = reapMk(join(tmpdir(), "claudexor-plan-thread-attachment-"));
    const now = new Date().toISOString();
    const refs = [{ resourceId: "res-plan-thread" }];
    let persisted: unknown;
    let enqueued: Record<string, unknown> | undefined;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued = params as Record<string, unknown>;
        return daemon.enqueue(params);
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const response = await apiFetch(`${base}/threads/th-plan-attachment/turns`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            prompt: "plan from this resource",
            mode: "plan",
            attachments: refs,
          }),
        });
        expect(response.status).toBe(200);
      },
      undefined,
      {
        threadDetail: async () => ({
          thread: {
            schema_version: 2,
            id: "th-plan-attachment",
            created_at: now,
            updated_at: now,
            repo: { root: repo, base_ref: "HEAD" },
            title: "plan attachment",
            mode: "plan",
            workspace: { mode: "in_place", worktree_path: null, base_sha: null },
            auth_preference: "auto",
            primary_harness: null,
            eligible_harnesses: [],
            access: null,
            routingGoal: "auto",
            run_ids: [],
            head_run_id: null,
            state: "active",
          },
          sessions: [],
          turns: [],
        }),
        createThreadTurn: async (_threadId, _prompt, options) => {
          persisted = options.attachments;
          return { id: "tn-plan-attachment" };
        },
      },
    );
    expect(persisted).toEqual(refs);
    expect(enqueued).toMatchObject({ mode: "plan", turnId: "tn-plan-attachment" });
    expect(enqueued).not.toHaveProperty("attachments");
  });

  it("refuses unsatisfied lane requirements before creating a daemon run", async () => {
    const { daemon } = fakeDaemon();
    const repo = reapMk(join(tmpdir(), "claudexor-pre-enqueue-requirements-"));
    let enqueued = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued += 1;
        return daemon.enqueue(params);
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const response = await apiFetch(`${base}/runs`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            prompt: "use attachment",
            mode: "agent",
            scope: { kind: "project", root: repo },
            harnesses: ["cursor"],
            attachments: [{ resourceId: "res-note" }],
          }),
        });
        expect(response.status).toBe(400);
        expect(await response.text()).toContain("mandatory attachment");
        expect(enqueued).toBe(0);
      },
      undefined,
      {
        preflightRunRequirements: async () => {
          throw Object.assign(new Error("cursor cannot receive every mandatory attachment"), {
            status: 400,
            code: "attachment_pool_unsupported",
          });
        },
      },
    );
  });

  it("projects an unavailable Git prerequisite as an operational typed problem", async () => {
    const { daemon } = fakeDaemon();
    let enqueued = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued += 1;
        return daemon.enqueue(params);
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const response = await apiFetch(`${base}/runs`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            prompt: "best of",
            mode: "agent",
            n: 2,
            scope: { kind: "project", root: process.cwd() },
          }),
        });
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(503);
        expect(body).toMatchObject({
          code: "git_developer_tools_stub",
          retryable: false,
          requiredActions: [expect.stringContaining("xcode-select --install")],
          context: { capability: "git", capabilityStatus: "developer_tools_stub" },
        });
        expect(enqueued).toBe(0);
      },
      undefined,
      {
        preflightRunRequirements: async () => {
          throw Object.assign(new Error("Git is required for this workspace strategy."), {
            status: 503,
            code: "git_developer_tools_stub",
            retryable: false,
            requiredActions: [
              "Install Apple Command Line Tools with xcode-select --install, then retry.",
            ],
            context: { capability: "git", capabilityStatus: "developer_tools_stub" },
          });
        },
      },
    );
  });

  it("keeps credential-profile snapshots opt-in for strict older clients", async () => {
    const { daemon } = fakeDaemon();
    const calls: boolean[] = [];
    await withDaemonServer(
      daemon,
      async (base) => {
        const legacy = await apiFetch(`${base}/credential-profiles`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(legacy.status).toBe(200);
        // The unified account model adds the additive accountPools key (old
        // clients ignore it); harnessAccounts stays present for strict clients.
        expect(await legacy.json()).toEqual({
          profiles: [],
          harnessAccounts: [],
          accountPools: [],
        });

        const snapshot = await apiFetch(`${base}/credential-profiles?snapshot=true`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(snapshot.status).toBe(200);
        expect(await snapshot.json()).toMatchObject({
          profiles: [],
          harnessAccounts: [],
          harnesses: [],
          git: { status: "available" },
          quota: {
            snapshots: [],
            absences: [],
            refreshed_at: "2026-07-28T00:00:00Z",
          },
          quotaEventCursor: "quota-fence-http",
        });

        const invalid = await apiFetch(`${base}/credential-profiles?snapshot=yes`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(invalid.status).toBe(400);
        expect(calls).toEqual([false, true]);
      },
      undefined,
      {
        credentialProfiles: async (input) => {
          const snapshot = input?.snapshot === true;
          calls.push(snapshot);
          return snapshot
            ? {
                profiles: [],
                harnessAccounts: [],
                harnesses: [],
                git: {
                  status: "available",
                  version: "git version test",
                  detail: null,
                  remediation: null,
                },
                quota: {
                  snapshots: [],
                  absences: [],
                  refreshed_at: "2026-07-28T00:00:00Z",
                },
                quotaEventCursor: "quota-fence-http",
              }
            : { profiles: [], harnessAccounts: [] };
        },
      },
    );
  });

  it("streams upload bytes, exposes progress, supports finalize and cancel", async () => {
    const { daemon } = fakeDaemon();
    let bytes = Buffer.alloc(0);
    let cancelled = false;
    let createKey: string | undefined;
    let finalizeKey: string | undefined;
    const services: DaemonControlApiOptions["services"] = {
      createUpload: async (_input, key) => {
        createKey = key;
        return {
          uploadId: "upl-1",
          state: "open",
          receivedBytes: 0,
          expectedBytes: 5,
        };
      },
      writeUpload: async (_id, chunks) => {
        for await (const chunk of chunks) bytes = Buffer.concat([bytes, Buffer.from(chunk)]);
        return { uploadId: "upl-1", state: "uploaded", receivedBytes: 5, expectedBytes: 5 };
      },
      uploadStatus: async () => ({
        uploadId: "upl-1",
        state: "uploaded",
        receivedBytes: bytes.length,
        expectedBytes: 5,
      }),
      finalizeUpload: async (_id, _digest, key) => {
        finalizeKey = key;
        return {
          resourceId: "res-1",
          kind: "file",
          mime: "text/plain",
          name: "note.txt",
          sha256: `sha256:${"1".repeat(64)}`,
          sizeBytes: 5,
          createdAt: new Date().toISOString(),
          deduplicated: false,
        };
      },
      cancelUpload: async () => {
        cancelled = true;
        return { uploadId: "upl-1", state: "cancelled", receivedBytes: 5, expectedBytes: 5 };
      },
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        expect(
          (
            await apiFetch(`${base}/uploads`, {
              method: "POST",
              headers: { authorization: `Bearer ${token}`, "idempotency-key": "create-upload" },
              body: JSON.stringify({
                kind: "file",
                mime: "text/plain",
                name: "note.txt",
                sizeBytes: 5,
              }),
            })
          ).status,
        ).toBe(201);
        expect(createKey).toBe("create-upload");
        expect(
          (
            await apiFetch(`${base}/uploads/upl-1/bytes`, {
              method: "PUT",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/octet-stream",
              },
              body: "hello",
            })
          ).status,
        ).toBe(200);
        expect(bytes.toString()).toBe("hello");
        expect(
          (
            await apiFetch(`${base}/uploads/upl-1`, {
              headers: { authorization: `Bearer ${token}` },
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await apiFetch(`${base}/uploads/upl-1/finalize`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "idempotency-key": "finalize-upload",
              },
              body: "{}",
            })
          ).status,
        ).toBe(201);
        expect(finalizeKey).toBe("finalize-upload");
        expect(
          (
            await apiFetch(`${base}/uploads/upl-1`, {
              method: "DELETE",
              headers: { authorization: `Bearer ${token}` },
            })
          ).status,
        ).toBe(200);
        expect(cancelled).toBe(true);
      },
      undefined,
      services,
    );
  });

  it("keeps upload request, service, and response failures distinct", async () => {
    const { daemon } = fakeDaemon();
    let serviceCalls = 0;
    const services: DaemonControlApiOptions["services"] = {
      createUpload: async (input) => {
        serviceCalls += 1;
        if (input.name === "service") throw new Error("upload store unavailable");
        return input.name === "invalid"
          ? { unexpected: true }
          : { uploadId: "upl-1", state: "open", receivedBytes: 0, expectedBytes: 5 };
      },
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const create = (body: unknown) =>
          apiFetch(`${base}/uploads`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              "idempotency-key": crypto.randomUUID(),
            },
            body: JSON.stringify(body),
          });

        const malformed = await create({ kind: "file", mime: 42, sizeBytes: 5 });
        expect(malformed.status).toBe(400);
        expect(await malformed.json()).toMatchObject({ code: "invalid_request" });
        expect(serviceCalls).toBe(0);

        const failed = await create({
          kind: "file",
          mime: "text/plain",
          name: "service",
          sizeBytes: 5,
        });
        expect(failed.status).toBe(500);
        expect(await failed.json()).toMatchObject({
          code: "internal_error",
          message: "upload store unavailable",
        });

        const invalid = await create({
          kind: "file",
          mime: "text/plain",
          name: "invalid",
          sizeBytes: 5,
        });
        expect(invalid.status).toBe(500);
        expect(await invalid.json()).toMatchObject({ code: "invalid_service_response" });
      },
      undefined,
      services,
    );
  });

  it("keeps retention request, service, and response failures distinct", async () => {
    const { daemon } = fakeDaemon();
    let serviceCalls = 0;
    const services: DaemonControlApiOptions["services"] = {
      runRetention: async (request) => {
        serviceCalls += 1;
        if (!request.dry_run) throw new Error("retention store unavailable");
        return { unexpected: true } as never;
      },
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const collect = (body: unknown) =>
          apiFetch(`${base}/maintenance/gc`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(body),
          });

        const malformed = await collect({ dry_run: "yes" });
        expect(malformed.status).toBe(400);
        expect(await malformed.json()).toMatchObject({ code: "invalid_request" });
        expect(serviceCalls).toBe(0);

        const failed = await collect({});
        expect(failed.status).toBe(500);
        expect(await failed.json()).toMatchObject({
          code: "internal_error",
          message: "retention store unavailable",
        });

        const invalid = await collect({ dry_run: true });
        expect(invalid.status).toBe(500);
        expect(await invalid.json()).toMatchObject({ code: "invalid_service_response" });
      },
      undefined,
      services,
    );
  });

  it("held preparation routes (#694 r17): an explicit read; one release recorded by the durable delivery command before its effect, run inside its thread's mutation chain; a repeated key answers the recorded receipt, an unsettled one says its outcome is unknown", async () => {
    const { daemon } = fakeDaemon();
    const order: string[] = [];
    const digest = "a".repeat(64);
    // The durable delivery-command owner's contract, in memory: accepted (running)
    // before the effect, its result after; a key answers what it recorded.
    const commands = new Map<string, { id: string; state: string; result?: unknown }>();
    const operations: string[] = [];
    const answer = (selector: string) => ({
      selector,
      kind: "thread",
      path: "/p/threads/t1/tree",
      outcome: "released",
      basis: "operator_confirmed",
      continued: false,
      reasons: [],
      cleanup_error: null,
      writer: null,
      remains: "nothing of this resource",
      note: "unchanged",
      generation: "thread:t1:2026-11-15T10:00:00.000Z:2026-11-15T10:05:00.000Z",
      stop: { reason: "output_held", groups: [], at: "2026-11-15T10:05:00.000Z" },
      confirmed_at: "2026-11-15T11:00:00.000Z",
      ...(selector === "prep1.b"
        ? {
            basis: "saved_cleanup",
            generation: "thread:t1:2026-11-15T10:00:00.000Z:",
            stop: null,
            confirmed_at: null,
          }
        : {}),
    });
    const services: DaemonControlApiOptions["services"] = {
      heldPreparations: async () => ({
        preparations: [],
        roots: 3,
        confirmation: "states that you checked",
        errors: [],
      }),
      releasePreparation: (request, serializeThread) =>
        serializeThread("t1", async () => {
          order.push(`start ${request.selector}`);
          await new Promise((resolve) => setTimeout(resolve, 30));
          order.push(`end ${request.selector}`);
          return answer(request.selector) as never;
        }),
      beginDelivery: async (_params, input) => {
        operations.push(input.operation);
        const known = commands.get(input.key);
        if (known) return { ...known, reused: true };
        const command = { id: `delivery-${commands.size + 1}`, state: "running" };
        commands.set(input.key, command);
        return { ...command, reused: false };
      },
      completeDelivery: async (id, result) => {
        for (const command of commands.values())
          if (command.id === id) Object.assign(command, { state: "succeeded", result });
      },
      failDelivery: async (id) => {
        for (const command of commands.values())
          if (command.id === id)
            Object.assign(command, { state: "failed", result: { status: 500 } });
      },
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const read = await apiFetch(`${base}/maintenance/preparations`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(read.status).toBe(200);
        expect(await read.json()).toMatchObject({ preparations: [], roots: 3 });
        const release = (body: unknown, key: string | null) =>
          apiFetch(`${base}/maintenance/preparations/release`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              ...(key ? { "idempotency-key": key } : {}),
            },
            body: JSON.stringify(body),
          });
        // Without a key, the explicit confirmation or a well-formed digest: refused, nothing recorded.
        for (const [body, key] of [
          [{ selector: "prep1.x", digest, confirm_processes_ended: true }, null],
          [{ selector: "prep1.x", digest }, "k0"],
          [{ selector: "prep1.x", digest: "short", confirm_processes_ended: true }, "k0"],
          [{ selector: "prep1.x", digest, confirm_processes_ended: false }, "k0"],
        ] as const) {
          const refused = await release(body, key);
          expect(refused.status).toBe(400);
        }
        expect(order).toEqual([]);
        expect(operations).toEqual([]);
        // Two releases on one thread run one after the other in its mutation chain.
        const [a, b] = await Promise.all([
          release({ selector: "prep1.a", digest, confirm_processes_ended: true }, "ka"),
          release({ selector: "prep1.b", digest, confirm_processes_ended: true }, "kb"),
        ]);
        expect([a.status, b.status]).toEqual([200, 200]);
        const first = (await a.json()) as Record<string, unknown>;
        expect(first).toMatchObject({
          outcome: "released",
          basis: "operator_confirmed",
          operation_id: "delivery-1",
          replayed: false,
          generation: expect.stringMatching(/^thread:t1:/),
          stop: { reason: "output_held" },
        });
        const saved = (await b.json()) as Record<string, unknown>;
        expect(saved).toMatchObject({
          outcome: "released",
          basis: "saved_cleanup",
          operation_id: "delivery-2",
          replayed: false,
          continued: false,
          stop: null,
          confirmed_at: null,
        });
        expect(order).toEqual(["start prep1.a", "end prep1.a", "start prep1.b", "end prep1.b"]);
        expect(operations).toEqual(["preparation_release", "preparation_release"]);
        // The same key again: the recorded receipt, no second release.
        const again = await release(
          { selector: "prep1.a", digest, confirm_processes_ended: true },
          "ka",
        );
        expect(again.status).toBe(200);
        expect(await again.json()).toEqual({ ...first, replayed: true });
        expect(order).toHaveLength(4);
        const savedAgain = await release(
          { selector: "prep1.b", digest, confirm_processes_ended: true },
          "kb",
        );
        expect(savedAgain.status).toBe(200);
        expect(await savedAgain.json()).toEqual({ ...saved, replayed: true });
        expect(order).toHaveLength(4);
        // A request whose command a restart left unsettled: its outcome is unknown, nothing runs.
        commands.set("ku", { id: "delivery-9", state: "interrupted" });
        const unknown = await release(
          { selector: "prep1.u", digest, confirm_processes_ended: true },
          "ku",
        );
        expect(unknown.status).toBe(409);
        expect(await unknown.json()).toMatchObject({ code: "delivery_interrupted" });
        expect(order).toHaveLength(4);
      },
      undefined,
      services,
    );
  });

  it("summarizes no-project Ask runs without exposing the synthetic repo root as a project", async () => {
    const { daemon, record } = fakeDaemon();
    record.params = { prompt: "2+2?", mode: "ask", scope: { kind: "none" } };
    await withDaemonServer(daemon, async (base) => {
      const list = (await (
        await apiFetch(`${base}/runs`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as {
        runs: {
          project: {
            kind: string;
            root: string | null;
            projectName: string | null;
            context: string;
          };
        }[];
      };
      expect(list.runs[0]?.project).toEqual({
        kind: "none",
        root: null,
        projectName: null,
        context: "off",
      });
      const detail = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as {
        summary: {
          project: {
            kind: string;
            root: string | null;
            projectName: string | null;
            context: string;
          };
        };
      };
      expect(detail.summary.project).toEqual({
        kind: "none",
        root: null,
        projectName: null,
        context: "off",
      });
    });
  });

  it("echoes reviewer panel and protected path approvals in run summaries for honest retry", async () => {
    const { daemon, record } = fakeDaemon();
    record.params = {
      prompt: "review it",
      mode: "agent",
      scope: { kind: "project", root: record.runDir, context: "auto" },
      reviewerPanel: [
        {
          harness: "claude",
          model: "claude-opus-4.8",
          effort: "max",
          credentialProfileId: "review-a",
        },
        { harness: "cursor", model: "gemini-3.5-flash" },
      ],
      protectedPathApprovals: [
        { path: "packages/**/*.test.ts", reason: "test authoring requested" },
      ],
    };
    await withDaemonServer(daemon, async (base) => {
      const detail = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as {
        summary: {
          reviewerPanel?: {
            harness: string;
            model?: string;
            effort?: string;
            credentialProfileId?: string;
          }[];
          protectedPathApprovals?: { path: string; reason?: string }[];
        };
      };
      expect(detail.summary.reviewerPanel).toEqual([
        {
          harness: "claude",
          model: "claude-opus-4.8",
          effort: "max",
          credentialProfileId: "review-a",
        },
        { harness: "cursor", model: "gemini-3.5-flash" },
      ]);
      expect(detail.summary.protectedPathApprovals).toEqual([
        { path: "packages/**/*.test.ts", reason: "test authoring requested" },
      ]);
    });
  });

  it("falls back to TaskContract tests in run summaries for honest retry", async () => {
    const { daemon, record } = fakeDaemon();
    record.params = {
      prompt: "review it",
      mode: "agent",
      scope: { kind: "project", root: record.runDir, context: "auto" },
    };
    writeFileSync(
      join(record.runDir ?? "", "context", "task.yaml"),
      [
        "schema_version: 2",
        "task_id: task-d1",
        "created_at: 2026-07-01T00:00:00.000Z",
        "repo:",
        `  root: ${JSON.stringify(record.runDir)}`,
        "  base_ref: HEAD",
        "mode:",
        "  kind: agent",
        "user_intent:",
        "  raw: review it",
        "tests:",
        "  commands:",
        "    - id: gate-1",
        "      program: pnpm",
        "      args: [test]",
        "      envAllowlist: []",
        "      required: true",
        "    - id: gate-2",
        "      program: pnpm",
        "      args: [build]",
        "      envAllowlist: []",
        "      required: true",
        "",
      ].join("\n"),
    );
    await withDaemonServer(daemon, async (base) => {
      const detail = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as {
        summary: { tests?: Array<{ program: string; args: string[]; envAllowlist: string[] }> };
      };
      expect(detail.summary.tests).toEqual([
        { program: "pnpm", args: ["test"], envAllowlist: [] },
        { program: "pnpm", args: ["build"], envAllowlist: [] },
      ]);
    });
  });

  it("rejects legacy repoRoot/contextMode fields instead of accepting the old run DTO", async () => {
    const { daemon } = fakeDaemon();
    const repo = reapMk(join(tmpdir(), "claudexor-proj-"));
    await withDaemonServer(daemon, async (base) => {
      const start = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "2+2?",
          mode: "ask",
          repoRoot: repo,
          contextMode: "off",
          harnesses: ["codex"],
        }),
      });
      expect(start.status).toBe(400);
      const text = await start.text();
      expect(text).toContain("repoRoot");
      expect(text).toContain("contextMode");
    });
    rmSync(repo, { recursive: true, force: true });
  });

  it("rejects project-aware modes without a project scope instead of falling back to cwd", async () => {
    const { daemon } = fakeDaemon();
    await withDaemonServer(daemon, async (base) => {
      const start = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ prompt: "edit this", mode: "agent", harnesses: ["codex"] }),
      });
      expect(start.status).toBe(400);
      expect(await start.text()).toContain("project scope is required for mode 'agent'");
    });
  });

  it("rejects relative project roots at run-start and apply boundaries", async () => {
    const { daemon } = fakeDaemon();
    await withDaemonServer(daemon, async (base) => {
      const start = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "edit this",
          mode: "agent",
          scope: { kind: "project", root: "." },
          harnesses: ["codex"],
        }),
      });
      expect(start.status).toBe(400);
      expect(await start.text()).toContain("project root must be an absolute path");

      const check = await apiFetch(`${base}/runs/run-d1/apply/check`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ target: { kind: "project", root: "." } }),
      });
      expect(check.status).toBe(400);
      expect(await check.text()).toContain("project root must be an absolute path");
    });
  });

  it("rejects blank top-level scalar run controls at the HTTP boundary", async () => {
    const { daemon } = fakeDaemon();
    let enqueued = false;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued = true;
        return daemon.enqueue(params);
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const start = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "2+2?",
          mode: "ask",
          harnesses: ["codex"],
          model: "",
        }),
      });
      expect(start.status).toBe(400);
      expect(enqueued).toBe(false);

      const blankPrimary = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "2+2?",
          mode: "ask",
          harnesses: ["codex"],
          primaryHarness: "   ",
        }),
      });
      expect(blankPrimary.status).toBe(400);
      expect(enqueued).toBe(false);
    });
  });

  it("validates reviewer effort overrides at the HTTP boundary", async () => {
    const reviewerRoot = reapMk(join(tmpdir(), "claudexor-reviewer-overrides-"));
    const { daemon } = fakeDaemon();
    let enqueued: unknown;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued = params;
        return daemon.enqueue(params);
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const valid = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "2+2?",
          mode: "agent",
          scope: { kind: "project", root: reviewerRoot },
          harnesses: ["codex"],
          reviewerEfforts: { anthropic: "max", openai: "xhigh" },
        }),
      });
      expect(valid.status).toBe(200);
      expect(enqueued).toMatchObject({ reviewerEfforts: { anthropic: "max", openai: "xhigh" } });

      enqueued = undefined;
      const openaiFamily = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "2+2?",
          mode: "agent",
          scope: { kind: "project", root: reviewerRoot },
          harnesses: ["codex"],
          reviewerEfforts: { openai: "high" },
        }),
      });
      expect(openaiFamily.status).toBe(200);
      expect(enqueued).toMatchObject({ reviewerEfforts: { openai: "high" } });

      enqueued = undefined;
      const validModel = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "2+2?",
          mode: "agent",
          scope: { kind: "project", root: reviewerRoot },
          harnesses: ["codex"],
          reviewerModels: { openai: "gpt-4o" },
        }),
      });
      expect(validModel.status).toBe(200);
      expect(enqueued).toMatchObject({ reviewerModels: { openai: "gpt-4o" } });

      enqueued = undefined;
      const invalidValue = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "2+2?",
          mode: "agent",
          scope: { kind: "project", root: reviewerRoot },
          harnesses: ["codex"],
          // Malformed SHAPE is refused at the boundary (spaces/uppercase are not
          // an effort slug). A well-formed but unsupported LEVEL is refused too,
          // one layer in: the wire vocabulary is open because a level only means
          // something per (harness, model), so the reviewer's own advertised
          // ladder is the judge — see the reviewer effort gate in
          // orchestrator/reviewerPanel.ts, pinned in reviewerPanel.test.ts.
          // Nothing well-formed is waved through unchecked.
          reviewerEfforts: { anthropic: "Banana Split" },
        }),
      });
      expect(invalidValue.status).toBe(400);
      expect(enqueued).toBeUndefined();

      const invalidProvider = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "2+2?",
          mode: "agent",
          scope: { kind: "project", root: reviewerRoot },
          harnesses: ["codex"],
          reviewerEfforts: { banana: "max" },
        }),
      });
      expect(invalidProvider.status).toBe(400);
      expect(enqueued).toBeUndefined();

      const invalidModelProvider = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "2+2?",
          mode: "agent",
          scope: { kind: "project", root: reviewerRoot },
          harnesses: ["codex"],
          reviewerModels: { opneai: "gpt-4o" },
        }),
      });
      expect(invalidModelProvider.status).toBe(400);
      expect(enqueued).toBeUndefined();
    });
  });

  it("rejects whitespace-only nested run controls at the HTTP boundary", async () => {
    const nestedControlRoot = reapMk(join(tmpdir(), "claudexor-nested-controls-"));
    const { daemon } = fakeDaemon();
    let enqueued = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued += 1;
        return daemon.enqueue(params);
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const bodies = [
        { reviewerPanel: [{ harness: " " }] },
        { reviewerPanel: [{ harness: "claude", model: " " }] },
        { reviewerModels: { openai: " " } },
        { harnesses: ["codex", " "] },
        { tests: [{ program: " ", args: [] }] },
        { protectedPathApprovals: [{ path: " " }] },
        { protectedPathApprovals: [{ path: "packages/**/*.test.ts", reason: " " }] },
      ];
      for (const body of bodies) {
        const res = await apiFetch(`${base}/runs`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            prompt: "2+2?",
            mode: "agent",
            scope: { kind: "project", root: nestedControlRoot },
            ...body,
          }),
        });
        expect(res.status).toBe(400);
      }
      expect(enqueued).toBe(0);
    });
  });

  it("accepts an explicit ordered reviewer panel at the HTTP boundary", async () => {
    const panelRoot = reapMk(join(tmpdir(), "claudexor-panel-"));
    const { daemon } = fakeDaemon();
    let enqueued: unknown;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued = params;
        return daemon.enqueue(params);
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const valid = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "review it",
          mode: "agent",
          scope: { kind: "project", root: panelRoot },
          reviewerPanel: [
            {
              harness: "claude",
              model: "claude-opus-4-8",
              effort: "max",
              credentialProfileId: "review-a",
            },
            { harness: "cursor", model: "gemini-3.1-pro" },
            { harness: "cursor", model: "gemini-3.5-flash" },
            { harness: "cursor", model: "gpt-5.5-xhigh-1M" },
          ],
        }),
      });
      expect(valid.status).toBe(200);
      expect(enqueued).toMatchObject({
        reviewerPanel: [
          {
            harness: "claude",
            model: "claude-opus-4-8",
            effort: "max",
            credentialProfileId: "review-a",
          },
          { harness: "cursor", model: "gemini-3.1-pro" },
          { harness: "cursor", model: "gemini-3.5-flash" },
          { harness: "cursor", model: "gpt-5.5-xhigh-1M" },
        ],
      });

      enqueued = undefined;
      const invalid = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "review it",
          mode: "agent",
          scope: { kind: "project", root: panelRoot },
          // Shape refusal at the wire. A well-formed level such as `turbo` is
          // judged later by the reviewer effort gate against what the selected
          // reviewer actually advertises (reviewerPanel.test.ts): refused where
          // a ladder exists and cannot place it, omitted WITH disclosure where
          // the harness has no effort controls — never silently dropped.
          reviewerPanel: [{ harness: "cursor", effort: "TURBO BOOST" }],
        }),
      });
      expect(invalid.status).toBe(400);
      expect(enqueued).toBeUndefined();
    });
  });

  it("serves strict root-scoped Git applicability without probing unrelated catalogs", async () => {
    const { daemon } = fakeDaemon();
    const inputs: unknown[] = [];
    const cell = (applicable: boolean, requiresGit: boolean) => ({
      applicable,
      requiresGit,
      code: applicable ? null : "git_developer_tools_stub",
      reason: applicable
        ? null
        : "Git is unavailable because Apple Command Line Tools are not installed.",
      remediation: applicable ? null : "Install Command Line Tools.",
    });
    await withDaemonServer(
      daemon,
      async (base) => {
        const root = "/tmp/project with spaces";
        const ok = await apiFetch(
          `${base}/run-applicability?repoRoot=${encodeURIComponent(root)}`,
          { headers: { authorization: `Bearer ${token}` } },
        );
        expect(ok.status).toBe(200);
        expect(await ok.json()).toMatchObject({
          repoRoot: root,
          matrix: {
            in_place: {
              read_only: { applicable: true, requiresGit: false },
              agent_convergence: { applicable: true, requiresGit: false },
              agent_other: { applicable: false, requiresGit: true },
            },
          },
        });

        for (const suffix of ["", "?repoRoot=/tmp/x&extra=1", "?repoRoot=/a&repoRoot=/b"]) {
          const invalid = await apiFetch(`${base}/run-applicability${suffix}`, {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(invalid.status).toBe(400);
        }
        expect(inputs).toEqual([{ repoRoot: root }]);

        const descriptor = OPERATION_CATALOG.operations.find(
          (operation) => operation.method === "GET" && operation.path === "/v2/run-applicability",
        );
        expect(descriptor).toMatchObject({
          applicability: "project",
          responseSchema: "ControlRunApplicabilityResponse",
          parameters: [{ name: "repoRoot", location: "query", required: true }],
        });
      },
      undefined,
      {
        runApplicability: async (input) => {
          inputs.push(input);
          return {
            repoRoot: input.repoRoot,
            git: {
              status: "developer_tools_stub",
              version: null,
              detail: "xcode-select unavailable",
              remediation: "Install Command Line Tools.",
            },
            matrix: {
              in_place: {
                read_only: cell(true, false),
                agent_convergence: cell(true, false),
                agent_other: cell(false, true),
              },
              isolated: {
                read_only: cell(false, true),
                agent_convergence: cell(false, true),
                agent_other: cell(false, true),
              },
            },
          };
        },
      },
    );
  });

  it("serves harness readiness checks and intent gating through the typed control-api service", async () => {
    const { daemon } = fakeDaemon();
    const harnessInputs: unknown[] = [];
    await withDaemonServer(
      daemon,
      async (base) => {
        const res = await apiFetch(`${base}/harnesses`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          git?: {
            status: string;
            version: string | null;
            detail: string | null;
            remediation: string | null;
          };
          harnesses: {
            id: string;
            status: string;
            enabledIntents: string[];
            disabledIntents: string[];
            checks: { id: string; status: string; detail?: string }[];
            reasons: string[];
          }[];
        };
        expect(body.git).toEqual({
          status: "missing",
          version: null,
          detail: "git absent in HTTP fixture",
          remediation: "Install Git and retry.",
        });
        expect(body.harnesses[0]).toMatchObject({
          id: "codex",
          status: "degraded",
          enabledIntents: [],
          disabledIntents: ["review"],
          reasons: ["isolated smoke failed"],
        });
        expect(body.harnesses[0]?.checks).toContainEqual({
          id: "isolated_api_smoke",
          status: "fail",
          detail: "401",
        });
        const fresh = await apiFetch(`${base}/harnesses?fresh=true`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(fresh.status).toBe(200);
        const scoped = await apiFetch(
          `${base}/harnesses?fresh=true&all=true&harness=codex&harness=fake-success`,
          { headers: { authorization: `Bearer ${token}` } },
        );
        expect(scoped.status).toBe(200);
        const invalid = await apiFetch(`${base}/harnesses?fresh=1`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(invalid.status).toBe(400);
        for (const query of ["harness=", "harness=codex&harness=%20%20"]) {
          const blankHarness = await apiFetch(`${base}/harnesses?${query}`, {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(blankHarness.status).toBe(400);
        }
        expect(harnessInputs).toEqual([
          {},
          { fresh: true },
          { fresh: true, includeFakes: true, harnessIds: ["codex", "fake-success"] },
        ]);
      },
      undefined,
      {
        harnesses: async (input) => {
          harnessInputs.push(input);
          return {
            git: {
              status: "missing",
              version: null,
              detail: "git absent in HTTP fixture",
              remediation: "Install Git and retry.",
            },
            harnesses: [
              {
                id: "codex",
                status: "degraded",
                manifest: null,
                enabledIntents: [],
                disabledIntents: ["review"],
                checks: [{ id: "isolated_api_smoke", status: "fail", detail: "401" }],
                reasons: ["isolated smoke failed"],
              },
            ],
          };
        },
      },
    );
  });

  it("preserves explicit current setupLogin null/object on raw HTTP wires", async () => {
    const { daemon } = fakeDaemon();
    const statusRow = { id: "agy", status: "unavailable", setupLogin: null };
    const catalog = {
      ok: true,
      version: "3.6.0",
      generatedAt: "2026-08-19T00:00:00Z",
      git: {
        status: "missing",
        version: null,
        detail: "Git is not installed.",
        remediation: "Install Git.",
      },
      harnesses: [
        {
          id: "agy",
          enabled: true,
          displayName: "Antigravity CLI",
          status: "unavailable",
          providerFamily: "google",
          enabledIntents: [],
          disabledIntents: [],
          reasons: [],
          configuredModel: null,
          configuredModelValid: null,
          models: { source: "none", count: 0, verifiedAgainst: null },
          webPolicy: "uncontrolled",
          attachmentInputs: [],
          effortLevels: [],
          accessProfilesSupported: ["readonly", "workspace_write", "full"],
          readonlyMechanism: "none",
          delegation: {
            available: false,
            reason: "manifest_unsupported",
            remediation: "Choose another harness.",
            requiresFullAccess: false,
          },
          setupLogin: { mode: "external_terminal" },
        },
      ],
      availableHarnesses: [],
      modes: ["ask", "plan", "agent"],
      runControlKeys: [],
      runDecisionActions: [],
      outputSchemaDialects: [
        {
          dialect: "draft-07",
          uri: "http://json-schema.org/draft-07/schema#",
          defaultWhenOmitted: true,
        },
      ],
      mutability: {
        readOnlyModes: ["ask", "plan"],
        writeModes: ["agent"],
        isolationKinds: ["envelope", "live"],
        workspaceModes: ["in_place", "isolated"],
        accessProfiles: ["readonly", "workspace_write", "full"],
        applyModes: ["apply", "commit", "branch", "pr"],
      },
      cliCommands: [],
      mcpTools: [],
      runApplyStates: [],
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const harnessResponse = await apiFetch(`${base}/harnesses`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(harnessResponse.status).toBe(200);
        const harnessRaw = await harnessResponse.text();
        const harnessBody = JSON.parse(harnessRaw) as { harnesses: Record<string, unknown>[] };
        expect(Object.hasOwn(harnessBody.harnesses[0]!, "setupLogin")).toBe(true);
        expect(harnessBody.harnesses[0]?.["setupLogin"]).toBeNull();
        expect(harnessRaw).toContain('"setupLogin":null');

        const catalogResponse = await apiFetch(`${base}/agent-capabilities`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(catalogResponse.status).toBe(200);
        const catalogRaw = await catalogResponse.text();
        const catalogBody = JSON.parse(catalogRaw) as { harnesses: Record<string, unknown>[] };
        expect(Object.hasOwn(catalogBody.harnesses[0]!, "setupLogin")).toBe(true);
        expect(catalogBody.harnesses[0]?.["setupLogin"]).toEqual({
          mode: "external_terminal",
        });

        const snapshotResponse = await apiFetch(`${base}/credential-profiles?snapshot=true`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(snapshotResponse.status).toBe(200);
        const snapshotRaw = await snapshotResponse.text();
        const snapshotBody = JSON.parse(snapshotRaw) as { harnesses: Record<string, unknown>[] };
        expect(Object.hasOwn(snapshotBody.harnesses[0]!, "setupLogin")).toBe(true);
        expect(snapshotBody.harnesses[0]?.["setupLogin"]).toBeNull();
      },
      undefined,
      {
        harnesses: async () => ({ harnesses: [statusRow] }),
        agentCapabilities: async () => catalog,
        credentialProfiles: async () => ({
          profiles: [],
          harnessAccounts: [],
          accountPools: [],
          harnesses: [statusRow],
          git: catalog.git,
          quota: { snapshots: [], absences: [], refreshed_at: null },
          quotaEventCursor: "quota-wire-setup-login",
        }),
      },
    );
  });

  it("serves a harness's enumerable models through the typed harnessModels service (ADP4)", async () => {
    const { daemon } = fakeDaemon();
    const modelInputs: unknown[] = [];
    await withDaemonServer(
      daemon,
      async (base) => {
        const ok = await apiFetch(`${base}/harnesses/raw-api/models`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(ok.status).toBe(200);
        const body = (await ok.json()) as {
          harnessId: string;
          source: string;
          models: { id: string; label: string | null; context_window: number | null }[];
        };
        expect(body).toMatchObject({ harnessId: "raw-api", source: "api" });
        // routes: null = unannotated (available on every credential route, W11).
        expect(body.models).toEqual([
          { id: "gpt-4o-mini", label: null, context_window: null, routes: null },
        ]);

        // A harness that cannot enumerate -> honest source "none" with [].
        const none = await apiFetch(`${base}/harnesses/codex/models`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(none.status).toBe(200);
        expect(await none.json()).toMatchObject({ harnessId: "codex", source: "none", models: [] });

        const fake = await apiFetch(`${base}/harnesses/fake-success/models`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(fake.status).toBe(200);
        expect(modelInputs.at(-1)).toEqual({ harnessId: "fake-success" });
      },
      undefined,
      {
        harnessModels: async (input) => {
          modelInputs.push(input);
          return input.harnessId === "raw-api"
            ? {
                harnessId: input.harnessId,
                source: "api",
                models: [{ id: "gpt-4o-mini", label: null, context_window: null, routes: null }],
              }
            : { harnessId: input.harnessId, source: "none", models: [] };
        },
      },
    );
  });

  it("negotiates model families and contexts independently on the account view", async () => {
    const { daemon } = fakeDaemon();
    const modelInputs: unknown[] = [];
    const legacyCatalog = ControlHarnessAccountCatalog.omit({
      modelFamilies: true,
      modelContexts: true,
    }).strict();
    const legacyStrict = ControlHarnessAccountModelsResponse.extend({
      accounts: ControlHarnessAccountModelsResponse.shape.accounts.element
        .extend({ catalog: legacyCatalog.nullable() })
        .array(),
    }).strict();
    const members = [
      { effort: "high", id: "gemini-4-neon-high" },
      { effort: "xhigh", id: "gemini-4-neon-xhigh" },
    ];
    const modelFamilies = [
      { selector: "family/gemini-4-neon", label: "Neon", effortLevels: ["high", "xhigh"], members },
    ];
    const modelContexts = [
      {
        selector: "context/1m/gemini-4-neon-xhigh",
        modelId: "gemini-4-neon-xhigh",
        nativeId: "gemini-4-neon[context=1m,reasoning_effort=xhigh]",
        context: "1m",
        label: "1M",
        effort: "xhigh",
      },
    ];
    const catalog = {
      harnessId: "cursor",
      sourceProgram: null,
      models: members.map(({ id }) => ({ id, label: null, context_window: null, routes: null })),
      source: "api",
      verifiedAgainst: null,
      credentialProfileId: "first",
      observedAt: "2026-12-03T00:00:00.000Z",
      provenance: "cursor_models",
    };
    const available = { credentialProfileId: "first", availability: "available", problem: null };
    const observation = {
      harnessId: "cursor",
      partial: false,
      accounts: [
        { ...available, catalog: { ...catalog, modelFamilies, modelContexts } },
        {
          ...available,
          credentialProfileId: "empty",
          catalog: { ...catalog, credentialProfileId: "empty", modelContexts: [] },
        },
        {
          ...available,
          credentialProfileId: "unread",
          catalog: { ...catalog, credentialProfileId: "unread" },
        },
        { credentialProfileId: "failed", availability: "unknown", problem: null, catalog: null },
      ],
    };
    expect(legacyCatalog.safeParse({ ...catalog, modelFamilies }).success).toBe(false);
    expect(legacyCatalog.safeParse({ ...catalog, modelContexts }).success).toBe(false);
    await withDaemonServer(
      daemon,
      async (base) => {
        const auth = { headers: { authorization: `Bearer ${token}` } };
        const path = `${base}/harnesses/cursor/models`;
        for (const family of [undefined, "false", "true"]) {
          for (const context of [undefined, "false", "true"]) {
            const query = new URLSearchParams({ view: "accounts" });
            if (family) query.set("includeModelFamilies", family);
            if (context) query.set("includeModelContexts", context);
            const response = await apiFetch(`${path}?${query}`, auth);
            expect(response.status).toBe(200);
            const body = (await response.json()) as typeof observation;
            if (family !== "true" && context !== "true") legacyStrict.parse(body);
            expect(body.accounts.map((row) => row.catalog)).toStrictEqual([
              {
                ...catalog,
                ...(family === "true" ? { modelFamilies } : {}),
                ...(context === "true" ? { modelContexts } : {}),
              },
              {
                ...catalog,
                credentialProfileId: "empty",
                ...(context === "true" ? { modelContexts: [] } : {}),
              },
              { ...catalog, credentialProfileId: "unread" },
              null,
            ]);
            expect(modelInputs.splice(0)).toEqual([
              {
                harnessId: "cursor",
                view: "accounts",
                ...(context === "true"
                  ? { includeModelContexts: true, signal: expect.any(AbortSignal) }
                  : {}),
              },
            ]);
          }
        }
        for (const flag of ["includeModelFamilies", "includeModelContexts"]) {
          for (const value of ["true", "false"]) {
            const response = await apiFetch(`${path}?${flag}=${value}`, auth);
            expect(response.status).toBe(400);
            expect(await response.text()).toContain(`${flag} requires view=accounts`);
          }
        }
        for (const query of [
          "includeModelContexts=1",
          "includeModelContexts=true&includeModelContexts=false",
        ]) {
          expect((await apiFetch(`${path}?view=accounts&${query}`, auth)).status).toBe(400);
        }
        expect(modelInputs).toEqual([]);
        const response = await apiFetch(`${base}/operations`, auth);
        expect(response.status).toBe(200);
        const { operations } = (await response.json()) as typeof OPERATION_CATALOG;
        const op = operations.find((op) => op.path === "/v2/harnesses/:id/models");
        expect(op?.parameters).toContainEqual(
          expect.objectContaining({
            name: "includeModelContexts",
            location: "query",
            enum: ["true", "false"],
          }),
        );
      },
      undefined,
      {
        harnessModels: async (input) => {
          modelInputs.push(input);
          return structuredClone(observation) as never;
        },
      },
    );
  });

  it("validates and forwards setup job lifecycle through typed control-api services", async () => {
    const { daemon } = fakeDaemon();
    let job = setupJobFixture({
      jobId: "setup-1",
      harness: "cursor",
      state: "waiting_for_input",
      phase: "awaiting_user",
      message: "complete native login",
    });
    const seen: unknown[] = [];
    const listFilters: unknown[] = [];
    const reconciledJob = setupJobFixture({
      jobId: "setup-1",
      harness: "cursor",
      state: "failed",
      phase: "completed",
      outcome: { reason: "termination_unconfirmed" },
      finishedAt: "2026-01-01T00:10:00.000Z",
      execution: {
        executionId: "execution-1",
        commandDigest: "c".repeat(64),
        manifestDigest: "d".repeat(64),
        processGroup: {
          schemaVersion: 1,
          pgid: 42,
          leader: {
            status: "known",
            pid: 42,
            platform: "darwin",
            source: "proc_pidinfo",
            startToken: "start-42",
            processGroupId: 42,
          },
        },
        observedAt: "2026-01-01T00:00:01.000Z",
      },
      terminationReconciliation: {
        status: "empty",
        observedAt: "2026-01-01T00:10:00.000Z",
      },
    });
    await withDaemonServer(
      daemon,
      async (base) => {
        const missingKey = await apiFetch(`${base}/v2/setup/jobs`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            harness: "cursor",
            action: "login",
            authRequest: "subscription",
          }),
        });
        expect(missingKey.status).toBe(400);
        const created = await apiFetch(`${base}/v2/setup/jobs`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "setup-create-1" },
          body: JSON.stringify({
            harness: "cursor",
            action: "login",
            authRequest: "subscription",
          }),
        });
        expect(created.status).toBe(200);
        expect(await created.json()).toMatchObject({ jobId: "setup-1", action: "login" });
        expect(seen).toEqual([
          {
            request: {
              harness: "cursor",
              action: "login",
              authRequest: "subscription",
              transport: "daemon",
            },
            idempotencyKey: "setup-create-1",
            clientId: "control-api",
          },
        ]);
        const retired = await globalThis.fetch(`${base}/setup/jobs`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(retired.status).toBe(404);

        const listed = await apiFetch(
          `${base}/v2/setup/jobs?harness=cursor&action=login&active=true&limit=1`,
          {
            headers: { authorization: `Bearer ${token}` },
          },
        );
        expect(listed.status).toBe(200);
        expect((await listed.json()) as unknown).toMatchObject({ jobs: [{ jobId: "setup-1" }] });
        expect(listFilters).toEqual([
          { harness: "cursor", action: "login", active: true, limit: 1 },
        ]);
        const invalidList = await apiFetch(`${base}/v2/setup/jobs?state=running`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(invalidList.status).toBe(400);
        const invalidHarness = await apiFetch(`${base}/v2/setup/jobs?harness=unknown`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(invalidHarness.status).toBe(400);

        const status = await apiFetch(`${base}/v2/setup/jobs/setup-1`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(status.status).toBe(200);
        expect(await status.json()).toMatchObject({ jobId: "setup-1", state: "waiting_for_input" });
        const snapshot = await apiFetch(`${base}/v2/setup/jobs/setup-1/snapshot`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(snapshot.status).toBe(200);
        expect(await snapshot.json()).toMatchObject({
          job: { jobId: "setup-1" },
          cursor: "cursor-41",
          sequence: 41,
        });

        // The lifecycle stream STAYS OPEN for a non-terminal job (it is a real
        // stream now, not a one-shot snapshot): read the first frame and abort.
        const sseAbort = new AbortController();
        const events = await apiFetch(`${base}/v2/setup/jobs/setup-1/events`, {
          headers: { authorization: `Bearer ${token}` },
          signal: sseAbort.signal,
        });
        expect(events.status).toBe(200);
        const reader = (events.body as ReadableStream<Uint8Array>).getReader();
        let sseText = "";
        while (!sseText.includes("event: setup")) {
          const { value, done } = await reader.read();
          if (done) break;
          sseText += new TextDecoder().decode(value);
        }
        expect(sseText).toContain("event: setup");
        expect(sseText).toContain("id: cursor-41");
        expect(sseText).toContain("waiting_for_input");
        expect(sseText).toContain('"job":{"jobId":"setup-1"');
        expect(sseText).not.toContain("event: end");
        sseAbort.abort();

        // Ф2: extend's Idempotency-Key is OPTIONAL — a keyless client (the
        // installed macOS Extend button) is no longer 400'd; it gets a plain
        // non-idempotent +15.
        const extendNoKey = await apiFetch(`${base}/v2/setup/jobs/setup-1/extend`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        });
        expect(extendNoKey.status).toBe(200);
        expect(await extendNoKey.json()).toMatchObject({ jobId: "setup-1" });

        // A present-but-MALFORMED key still fails loudly (a key the client
        // believed it sent must not silently degrade to non-idempotent).
        const extendBadKey = await apiFetch(`${base}/v2/setup/jobs/setup-1/extend`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "idempotency-key": "x".repeat(300) },
        });
        expect(extendBadKey.status).toBe(400);
        expect(((await extendBadKey.json()) as { code: string }).code).toBe(
          "invalid_idempotency_key",
        );

        // A present valid key still binds the replay-safe path.
        const extended = await apiFetch(`${base}/v2/setup/jobs/setup-1/extend`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "idempotency-key": "extend-once" },
        });
        expect(extended.status).toBe(200);
        expect(await extended.json()).toMatchObject({
          jobId: "setup-1",
          deadlineAt: "2026-01-01T00:15:00.000Z",
        });

        const reconciled = await apiFetch(`${base}/v2/setup/jobs/setup-1/reconcile`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        });
        expect(reconciled.status).toBe(200);
        expect(await reconciled.json()).toMatchObject({
          jobId: "setup-1",
          terminationReconciliation: { status: "empty" },
        });

        const cancelled = await apiFetch(`${base}/v2/setup/jobs/setup-1/cancel`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        });
        expect(cancelled.status).toBe(200);
        expect(await cancelled.json()).toMatchObject({ jobId: "setup-1", state: "cancelled" });

        // After cancel the job is terminal: the lifecycle stream must emit the
        // terminal status and CLOSE with an end frame.
        job = {
          ...job,
          state: "timed_out",
          phase: "completed",
          message: "timed out",
          outcome: { reason: "timed_out" },
          finishedAt: new Date().toISOString(),
        };
        const ended = await apiFetch(`${base}/v2/setup/jobs/setup-1/events`, {
          headers: { authorization: `Bearer ${token}`, "Last-Event-ID": "cursor-41" },
        });
        expect(ended.status).toBe(200);
        const endedText = await ended.text();
        expect(endedText).toContain("event: setup");
        expect(endedText).toContain("timed_out");
        expect(endedText).toContain("event: end");
      },
      undefined,
      {
        createSetupJob: async (input) => {
          seen.push(input);
          return job;
        },
        listSetupJobs: async (filter) => {
          listFilters.push(filter);
          return { jobs: [job] };
        },
        setupJobStatus: async () => job,
        setupJobSnapshot: async () => ({
          job,
          cursor: job.state === "timed_out" ? "cursor-42" : "cursor-41",
          sequence: job.state === "timed_out" ? 42 : 41,
        }),
        setupJobEvents: async (input) => {
          const afterCursor = (input as { afterCursor?: unknown }).afterCursor;
          const cursor = job.state === "timed_out" ? "cursor-42" : "cursor-41";
          return cursor === afterCursor
            ? []
            : [
                {
                  jobId: job.jobId,
                  cursor,
                  previousCursor: typeof afterCursor === "string" ? afterCursor : null,
                  sequence: job.state === "timed_out" ? 42 : 41,
                  time: new Date().toISOString(),
                  kind: "status",
                  state: job.state,
                  message: job.message,
                  job,
                },
              ];
        },
        cancelSetupJob: async () => ({
          ...job,
          state: "cancelled",
          phase: "completed",
          finishedAt: new Date().toISOString(),
          message: "cancelled",
          outcome: { reason: "cancelled_by_user" },
        }),
        reconcileSetupJob: async () => reconciledJob,
        extendSetupJob: async () => ({ ...job, deadlineAt: "2026-01-01T00:15:00.000Z" }),
      },
    );
  });

  it("reuses the validated resume batch and streams sparse sequences through an exact cursor chain", async () => {
    const { daemon } = fakeDaemon();
    const running = setupJobFixture({ phase: "verifying", message: "verifying" });
    const terminal = setupJobFixture({
      state: "timed_out",
      phase: "completed",
      message: "timed out",
      outcome: { reason: "timed_out" },
      finishedAt: "2026-01-01T00:00:03.000Z",
    });
    let eventReads = 0;
    await withDaemonServer(
      daemon,
      async (base) => {
        const response = await apiFetch(`${base}/v2/setup/jobs/${terminal.jobId}/events`, {
          headers: { authorization: `Bearer ${token}`, "Last-Event-ID": "cursor-base" },
        });
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).toContain(": connected");
        expect(text).toContain("id: cursor-41");
        expect(text).toContain("id: cursor-97");
        expect(text).toContain('"previousCursor":"cursor-base"');
        expect(text).toContain('"previousCursor":"cursor-41"');
        expect(text).toContain("event: end");
        expect(eventReads).toBe(1);
      },
      undefined,
      {
        setupJobStatus: async () => terminal,
        setupJobEvents: async (input) => {
          eventReads += 1;
          expect(input).toEqual({ jobId: terminal.jobId, afterCursor: "cursor-base" });
          return [
            setupEventFixture(running, "cursor-41", "cursor-base", 41),
            setupEventFixture(terminal, "cursor-97", "cursor-41", 97),
          ];
        },
      },
    );
  });

  it("treats interrupted_unknown as a terminal setup state", async () => {
    const { daemon } = fakeDaemon();
    const terminal = setupJobFixture({
      state: "interrupted_unknown",
      phase: "completed",
      message: "outcome unknown after restart",
      outcome: { reason: "interrupted_unknown" },
      finishedAt: "2026-01-01T00:00:03.000Z",
    });
    await withDaemonServer(
      daemon,
      async (base) => {
        const response = await apiFetch(`${base}/v2/setup/jobs/${terminal.jobId}/events`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).toContain("interrupted_unknown");
        expect(text).toContain("event: end");
      },
      undefined,
      {
        setupJobStatus: async () => terminal,
        setupJobEvents: async () => [setupEventFixture(terminal, "cursor-terminal", null, 3)],
      },
    );
  });

  it("returns a typed HTTP 409 for a stale setup journal cursor before SSE headers", async () => {
    const { daemon } = fakeDaemon();
    const current = setupJobFixture();
    await withDaemonServer(
      daemon,
      async (base) => {
        const response = await apiFetch(`${base}/v2/setup/jobs/${current.jobId}/events`, {
          headers: { authorization: `Bearer ${token}`, "Last-Event-ID": "stale-cursor" },
        });
        expect(response.status).toBe(409);
        expect(response.headers.get("content-type")).toBe("application/problem+json");
        expect(await response.json()).toEqual({
          code: "journal_cursor_invalid",
          message: "stale epoch",
          retryable: false,
          fieldErrors: {},
          requiredActions: ["resnapshot"],
          evidenceRefs: [],
          context: {},
        });
      },
      undefined,
      {
        setupJobStatus: async () => current,
        setupJobEvents: async () => {
          throw Object.assign(new Error("stale epoch"), {
            status: 409,
            code: "journal_cursor_invalid",
            requiredActions: ["resnapshot"],
          });
        },
      },
    );
  });

  it("exposes recovery inspection, validation, export, and idempotent quarantine through v2-only routes", async () => {
    const { daemon } = fakeDaemon();
    const fingerprint = "a".repeat(64);
    const inspection = {
      schemaVersion: 1 as const,
      partition: "global" as const,
      generation: 1,
      status: "recovery_required" as const,
      recovery: {
        status: "recovery_required" as const,
        location: { kind: "byte" as const, byteOffset: 42 },
        reason: "checksum mismatch",
        discardedTailBytes: 0,
      },
      fingerprint,
      observedAt: "2026-01-01T00:00:00.000Z",
      evidenceRefs: [`recovery:global:${fingerprint}`],
    };
    const quarantineInputs: unknown[] = [];
    const inspectedPartitions: string[] = [];
    await withDaemonServer(
      daemon,
      async (base) => {
        const headers = { authorization: `Bearer ${token}` };
        const inspect = await apiFetch(`${base}/v2/recovery/partitions/global`, { headers });
        expect(inspect.status).toBe(200);
        expect(await inspect.json()).toEqual(inspection);

        const projectInspect = await apiFetch(`${base}/v2/recovery/partitions/project%3Aprj-1`, {
          headers,
        });
        expect(projectInspect.status).toBe(200);
        expect(await projectInspect.json()).toMatchObject({ partition: "project:prj-1" });

        const validate = await apiFetch(`${base}/v2/recovery/partitions/global/validate`, {
          method: "POST",
          headers,
        });
        expect(validate.status).toBe(200);
        expect(await validate.json()).toMatchObject({
          projectionStatus: [{ name: "setup", status: "invalid" }],
        });

        const exported = await apiFetch(`${base}/v2/recovery/partitions/global/export`, {
          method: "POST",
          headers,
        });
        expect(exported.status).toBe(200);
        expect(await exported.json()).toMatchObject({ exportId: "export-1", fingerprint });

        const missingKey = await apiFetch(`${base}/v2/recovery/partitions/global/quarantine`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            expectedFingerprint: fingerprint,
            confirmation: "quarantine_and_start_fresh",
          }),
        });
        expect(missingKey.status).toBe(400);
        expect(missingKey.headers.get("content-type")).toBe("application/problem+json");
        expect(await missingKey.json()).toMatchObject({
          code: "idempotency_key_required",
          fieldErrors: { "Idempotency-Key": ["required for create operations"] },
        });

        const quarantine = await apiFetch(`${base}/v2/recovery/partitions/global/quarantine`, {
          method: "POST",
          headers: { ...headers, "Idempotency-Key": "quarantine-1" },
          body: JSON.stringify({
            expectedFingerprint: fingerprint,
            confirmation: "quarantine_and_start_fresh",
          }),
        });
        expect(quarantine.status).toBe(200);
        expect(await quarantine.json()).toMatchObject({
          operationId: "00000000-0000-4000-8000-000000000001",
          newEpoch: "epoch-2",
        });
        expect(quarantineInputs).toEqual([
          {
            expectedFingerprint: fingerprint,
            confirmation: "quarantine_and_start_fresh",
            idempotencyKey: "quarantine-1",
          },
        ]);
      },
      undefined,
      {
        recoveryInspectPartition: async (partition) => {
          inspectedPartitions.push(partition);
          return {
            ...inspection,
            partition,
            evidenceRefs: [`recovery:${partition}:${fingerprint}`],
          };
        },
        recoveryValidatePartition: async (partition) => ({
          ...inspection,
          partition,
          evidenceRefs: [`recovery:${partition}:${fingerprint}`],
          projectionStatus: [
            { name: "setup", status: "invalid", detail: "semantic replay failed" },
          ],
        }),
        recoveryExportPartition: async (partition) => ({
          schemaVersion: 1,
          exportId: "export-1",
          partition,
          fingerprint,
          bundlePath: "/daemon-owned/recovery/export-1",
          manifestSha256: "b".repeat(64),
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
        recoveryQuarantinePartition: async (partition, input) => {
          quarantineInputs.push(input);
          return {
            schemaVersion: 1,
            operationId: "00000000-0000-4000-8000-000000000001",
            partition,
            previousFingerprint: fingerprint,
            quarantineArtifactId: "quarantine-1",
            quarantinePath: "/daemon-owned/quarantine/quarantine-1",
            newEpoch: "epoch-2",
            completedAt: "2026-01-01T00:00:02.000Z",
          };
        },
      },
    );
    expect(inspectedPartitions).toEqual(["global", "project:prj-1"]);
  });

  it("preserves typed service problems and treats invalid service output as an internal fault", async () => {
    const { daemon } = fakeDaemon();
    await withDaemonServer(
      daemon,
      async (base) => {
        const headers = { authorization: `Bearer ${token}` };
        const typed = await apiFetch(`${base}/v2/setup/jobs/job-corrupt`, { headers });
        expect(typed.status).toBe(503);
        expect(typed.headers.get("content-type")).toBe("application/problem+json");
        expect(await typed.json()).toEqual({
          code: "journal_recovery_required",
          message: "global journal requires recovery",
          retryable: false,
          fieldErrors: {},
          requiredActions: ["inspect_recovery", "export_recovery", "quarantine_partition"],
          evidenceRefs: ["recovery:global:abc"],
          context: {},
        });

        const invalidOutput = await apiFetch(`${base}/harnesses`, { headers });
        expect(invalidOutput.status).toBe(500);
        expect(invalidOutput.headers.get("content-type")).toBe("application/problem+json");
        expect(await invalidOutput.json()).toEqual({
          code: "invalid_service_response",
          message: "harnesses returned a response that violates its schema",
          retryable: false,
          fieldErrors: {},
          requiredActions: [],
          evidenceRefs: [],
          context: {},
        });
      },
      undefined,
      {
        setupJobStatus: async () => {
          throw Object.assign(new Error("global journal requires recovery"), {
            status: 503,
            code: "journal_recovery_required",
            retryable: false,
            requiredActions: ["inspect_recovery", "export_recovery", "quarantine_partition"],
            evidenceRefs: ["recovery:global:abc"],
          });
        },
        harnesses: async () => ({ harnesses: "wrong" }),
      },
    );
  });

  it("projects a ConfigParseError as a typed 422 config_invalid problem, not a generic 500 (v3.0.3 S1)", async () => {
    const { daemon } = fakeDaemon();
    await withDaemonServer(
      daemon,
      async (base) => {
        const response = await apiFetch(`${base}/harnesses`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(422);
        expect(response.headers.get("content-type")).toBe("application/problem+json");
        const body = (await response.json()) as {
          code: string;
          retryable: boolean;
          message: string;
          requiredActions: string[];
        };
        expect(body.code).toBe("config_invalid");
        expect(body.retryable).toBe(false);
        expect(body.message).toContain("invalid Claudexor YAML config");
        expect(body.requiredActions.some((a) => a.includes("config.yaml"))).toBe(true);
      },
      undefined,
      {
        harnesses: async () => {
          // The exact duck-typed shape ConfigParseError carries (config pkg).
          throw Object.assign(
            new Error("invalid Claudexor YAML config at /tmp/x/config.yaml: unknown key(s): z"),
            {
              status: 422,
              code: "config_invalid",
              retryable: false,
              requiredActions: [
                "inspect and fix /tmp/x/config.yaml against the current schema",
                "or restore it from the newest sibling backup (/tmp/x/config.yaml.bak-*)",
              ],
            },
          );
        },
      },
    );
  });

  it("forwards an exact auth-readiness request without invoking the aggregate harness service", async () => {
    const { daemon } = fakeDaemon();
    const seen: unknown[] = [];
    let aggregateCalls = 0;
    await withDaemonServer(
      daemon,
      async (base) => {
        const response = await apiFetch(`${base}/v2/harnesses/claude/auth-readiness`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ authRequest: "subscription", source: "native_session" }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          harnessId: "claude",
          authRequest: "subscription",
          requestedSource: "native_session",
          observedAt: "2026-01-01T00:00:00.000Z",
          readiness: {
            source: "native_session",
            availability: "available",
            verification: "passed",
          },
        });
        expect(seen).toEqual([
          {
            harnessId: "claude",
            request: { authRequest: "subscription", source: "native_session" },
          },
        ]);
        expect(aggregateCalls).toBe(0);
      },
      undefined,
      {
        harnesses: async () => {
          aggregateCalls += 1;
          return { harnesses: [] };
        },
        authReadiness: async (input) => {
          seen.push(input);
          return {
            harnessId: "claude",
            authRequest: "subscription",
            requestedSource: "native_session",
            observedAt: "2026-01-01T00:00:00.000Z",
            readiness: {
              source: "native_session",
              availability: "available",
              verification: "passed",
            },
          };
        },
      },
    );
  });

  it("rejects auth-readiness query knobs, extra body fields, and the unversioned alias", async () => {
    const { daemon } = fakeDaemon();
    let serviceCalls = 0;
    await withDaemonServer(
      daemon,
      async (base) => {
        const headers = {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        };
        const validBody = JSON.stringify({ authRequest: "subscription", source: "native_session" });

        const query = await apiFetch(`${base}/v2/harnesses/claude/auth-readiness?fresh=true`, {
          method: "POST",
          headers,
          body: validBody,
        });
        expect(query.status).toBe(400);
        expect(query.headers.get("content-type")).toBe("application/problem+json");
        expect(await query.json()).toMatchObject({ code: "invalid_request" });

        const extraBody = await apiFetch(`${base}/v2/harnesses/claude/auth-readiness`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            authRequest: "subscription",
            source: "native_session",
            fresh: true,
          }),
        });
        expect(extraBody.status).toBe(400);
        expect(extraBody.headers.get("content-type")).toBe("application/problem+json");
        expect(await extraBody.json()).toMatchObject({ code: "invalid_request" });

        const alias = await globalThis.fetch(`${base}/harnesses/claude/auth-readiness`, {
          method: "POST",
          headers,
          body: validBody,
        });
        expect(alias.status).toBe(404);
        expect(await alias.json()).toMatchObject({ code: "route_not_found" });
        expect(serviceCalls).toBe(0);
      },
      undefined,
      {
        authReadiness: async () => {
          serviceCalls += 1;
          throw new Error("boundary validation did not run");
        },
      },
    );
  });

  it("preserves typed auth-readiness service problems", async () => {
    const { daemon } = fakeDaemon();
    await withDaemonServer(
      daemon,
      async (base) => {
        const response = await apiFetch(`${base}/v2/harnesses/claude/auth-readiness`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ authRequest: "subscription", source: "native_session" }),
        });
        expect(response.status).toBe(503);
        expect(response.headers.get("content-type")).toBe("application/problem+json");
        expect(await response.json()).toEqual({
          code: "auth_readiness_probe_failed",
          message: "native status transport unavailable",
          retryable: true,
          fieldErrors: {},
          requiredActions: ["retry_auth_readiness_refresh"],
          evidenceRefs: ["doctor:claude:native_session"],
          context: {},
        });
      },
      undefined,
      {
        authReadiness: async () => {
          throw Object.assign(new Error("native status transport unavailable"), {
            status: 503,
            code: "auth_readiness_probe_failed",
            retryable: true,
            requiredActions: ["retry_auth_readiness_refresh"],
            evidenceRefs: ["doctor:claude:native_session"],
          });
        },
      },
    );
  });

  it("fails closed when auth-readiness service output violates the response schema", async () => {
    const { daemon } = fakeDaemon();
    await withDaemonServer(
      daemon,
      async (base) => {
        const response = await apiFetch(`${base}/v2/harnesses/claude/auth-readiness`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ authRequest: "subscription", source: "native_session" }),
        });
        expect(response.status).toBe(500);
        expect(response.headers.get("content-type")).toBe("application/problem+json");
        expect(await response.json()).toEqual({
          code: "invalid_service_response",
          message: "authReadiness returned a response that violates its schema",
          retryable: false,
          fieldErrors: {},
          requiredActions: [],
          evidenceRefs: [],
          context: {},
        });
      },
      undefined,
      {
        authReadiness: async () => ({
          harnessId: "claude",
          authRequest: "subscription",
          requestedSource: "native_session",
          observedAt: "2026-01-01T00:00:00.000Z",
          readiness: {
            source: "api_key_env",
            availability: "available",
            verification: "passed",
          },
        }),
      },
    );
  });

  it("flushes an immediate connected frame while an active setup stream is quiet", async () => {
    const { daemon } = fakeDaemon();
    const current = setupJobFixture();
    await withDaemonServer(
      daemon,
      async (base) => {
        const abort = new AbortController();
        const response = await apiFetch(`${base}/v2/setup/jobs/${current.jobId}/events`, {
          headers: { authorization: `Bearer ${token}` },
          signal: abort.signal,
        });
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain(": connected");
        abort.abort();
      },
      undefined,
      {
        setupJobStatus: async () => current,
        setupJobEvents: async () => [],
      },
    );
  });

  it("serves JSON and semantic-text artifacts with credential-shaped text exactly (INV-146)", async () => {
    const { daemon, record } = fakeDaemon();
    // Assemble the marker at runtime (repo convention for synthetic fixtures).
    const secret = "sk-" + "b".repeat(24);
    const runDir = record.runDir as string;
    const cases = [
      { file: "final/metadata.json", body: JSON.stringify({ token: secret }) },
      { file: "final/report.csv", body: `col\n${secret}\n` },
      { file: "final/data.xml", body: `<r><k>${secret}</k></r>` },
      { file: "final/pic.svg", body: `<svg><desc>${secret}</desc></svg>` },
      { file: "final/notes.markdown", body: `# t\n${secret}\n` },
      { file: "final/raw.text", body: `${secret}\n` },
      { file: "final/mod.ts", body: `const k = "${secret}";\n` },
      { file: "final/app.py", body: `k = "${secret}"\n` },
      { file: "final/config.toml", body: `key = "${secret}"\n` },
    ];
    for (const c of cases) writeFileSync(join(runDir, c.file), c.body);
    await withDaemonServer(daemon, async (base) => {
      for (const c of cases) {
        const res = await apiFetch(`${base}/runs/run-d1/artifacts/${c.file}`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.status, c.file).toBe(200);
        expect(await res.text(), c.file).toBe(c.body);
      }
    });
  });

  it("accepts credential-shaped prompts and run params on POST /runs exactly (INV-146)", async () => {
    const base0 = fakeDaemon();
    const enqueued: unknown[] = [];
    const daemon: DaemonFacadeClient = {
      ...base0.daemon,
      async enqueue(...args: Parameters<DaemonFacadeClient["enqueue"]>) {
        enqueued.push(args[0]);
        return base0.daemon.enqueue(...args);
      },
    };
    const secret = "sk-" + "d".repeat(24);
    const prompt = `review: expect(auth).toBe("Bearer ${secret}")`;
    await withDaemonServer(daemon, async (base) => {
      const start = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt,
          mode: "agent",
          scope: { kind: "project", root: tmpdir() },
          tests: [{ program: "echo", args: [secret] }],
        }),
      });
      expect(start.status, await start.clone().text()).toBe(200);
    });
    expect(JSON.stringify(enqueued)).toContain(JSON.stringify(prompt).slice(1, -1));
    expect(JSON.stringify(enqueued)).toContain(secret);

    // The thread-turn ingress has no fence either; exact turn storage is
    // pinned in packages/daemon/src/store/thread-contract.test.ts.
  });

  it("fronts the durable daemon registry for start/list/cancel and tails events.jsonl", async () => {
    const { daemon, cancelled, record } = fakeDaemon();
    await withDaemonServer(daemon, async (base) => {
      const start = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: startAgentBody(),
      });
      expect(start.status).toBe(200);
      const started = (await start.json()) as {
        jobId: string;
        runId: string;
        taskId: string;
        runDir: string;
      };
      expect(started.jobId).toBe("job-d1");
      expect(started.runId).toBe("run-d1");
      expect(started.taskId).toBe("task-d1");

      const list = (await (
        await apiFetch(`${base}/runs`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as {
        runs: {
          jobId: string;
          runId: string;
          state: string;
          spendUsd?: number;
          spendEstimated?: boolean;
        }[];
      };
      expect(list.runs[0]?.runId).toBe("run-d1");
      expect(list.runs[0]?.state).toBe("succeeded");
      expect(list.runs[0]?.spendUsd).toBeCloseTo(0.1234);
      expect(list.runs[0]?.spendEstimated).toBe(true);

      const sse = await apiFetch(`${base}/runs/run-d1/events`, {
        headers: { authorization: `Bearer ${token}`, "Last-Event-ID": "1" },
      });
      expect(sse.status).toBe(200);
      const text = await sse.text();
      expect(text).not.toContain("run.created");
      expect(text).toContain("reviewer.completed");
      expect(text).toContain("reviewer.failed");
      expect(text).toContain("finding.revalidated");
      expect(text).toContain("run.completed");
      expect(text).toContain("event: end");

      // Control on a TERMINAL run is rejected honestly (nothing to stop)…
      const cancelTerminal = await apiFetch(`${base}/runs/run-d1/control`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ control: { kind: "cancel" } }),
      });
      expect(cancelTerminal.status).toBe(409);
      expect(cancelled).toEqual([]);
      // …and applied only while the job is actually active.
      record.state = "running";
      const cancel = await apiFetch(`${base}/runs/run-d1/control`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ control: { kind: "cancel" } }),
      });
      expect(cancel.status).toBe(200);
      expect(cancelled).toEqual(["job-d1"]);
    });
  });

  it("cancels active Claudexor Delegate descendants but not ordinary parentRunId follow-ups", async () => {
    const cancelled: string[] = [];
    const records: DaemonRunRecord[] = [
      { id: "job-parent", runId: "run-parent", state: "running", params: { delegate: true } },
      {
        id: "job-child",
        runId: "run-child",
        state: "running",
        params: { parentRunId: "run-parent", delegatedFromRunId: "run-parent" },
      },
      {
        id: "job-followup",
        runId: "run-followup",
        state: "running",
        params: { parentRunId: "run-parent" },
      },
    ];
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        return { id: "unused", state: "queued" };
      },
      async status(id) {
        return records.find((record) => record.id === id) as DaemonRunRecord;
      },
      async list() {
        return records;
      },
      async fenceDelegationParent(runId) {
        expect(runId).toBe("run-parent");
        return { runId, fenced: true };
      },
      async cancel(id) {
        cancelled.push(id);
        const record = records.find((candidate) => candidate.id === id);
        if (record) record.state = "cancelled";
        return { id, cancelled: true };
      },
    };
    await withDaemonServer(daemon, async (base) => {
      const response = await apiFetch(`${base}/runs/run-parent/control`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ control: { kind: "cancel" } }),
      });
      expect(response.status).toBe(200);
      expect(cancelled).toEqual(["job-child", "job-parent"]);
      expect(await response.json()).toMatchObject({ cascadeRunIds: ["run-child"] });
    });
  });

  it("projects direct Delegate children in parent detail even beyond the newest-200 list window", async () => {
    const { daemon, record } = fakeDaemon();
    const fillers: DaemonRunRecord[] = Array.from({ length: 220 }, (_, index) => ({
      id: `job-fill-${index}`,
      runId: `run-fill-${index}`,
      state: "succeeded",
      params: { parentRunId: "run-unrelated" },
    }));
    const child: DaemonRunRecord = {
      id: "job-child-old",
      runId: "run-child-old",
      state: "succeeded",
      params: {
        parentRunId: "run-parent-other-field",
        delegatedFromRunId: "run-d1",
      },
    };
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async list() {
        return [record, ...fillers, child];
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const response = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        children: Array<{ runId: string; delegatedFromRunId: string | null }>;
      };
      expect(body.children).toEqual([
        expect.objectContaining({
          runId: "run-child-old",
          delegatedFromRunId: "run-d1",
        }),
      ]);
    });
  });

  it("projects parent-detail children through the cached live fail-soft owner", async () => {
    const { daemon, record } = fakeDaemon();
    const waitingChild: DaemonRunRecord = {
      id: "job-child-waiting",
      runId: "run-child-waiting",
      state: "running",
      params: { delegatedFromRunId: "run-d1" },
    };
    const corruptChild = {
      id: "job-child-corrupt",
      runId: "run-child-corrupt",
      state: "foreign-state",
      params: { delegatedFromRunId: "run-d1" },
    } as unknown as DaemonRunRecord;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async list() {
        return [record, waitingChild, corruptChild];
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const response = await apiFetch(`${base}/runs/run-d1`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          children: Array<{
            runId: string;
            state: string;
            delegatedFromRunId: string | null;
            waitingOnUser?: boolean;
            error?: string | null;
          }>;
        };
        expect(body.children).toHaveLength(2);
        expect(body.children).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              runId: "run-child-waiting",
              state: "running",
              waitingOnUser: true,
            }),
            expect.objectContaining({
              runId: "run-child-corrupt",
              state: "failed",
              delegatedFromRunId: "run-d1",
              waitingOnUser: true,
              error: expect.stringContaining("unprojectable job record"),
            }),
          ]),
        );
      },
      undefined,
      {
        pendingInteractions: (runId) =>
          runId === "run-child-waiting" || runId === "run-child-corrupt"
            ? [
                {
                  interactionId: "int-child",
                  runId,
                  attemptId: "a01",
                  harnessId: "claude",
                  sourceTool: "AskUserQuestion",
                  questions: [],
                  requestedAt: "t",
                  timeoutAt: null,
                  delivery: "blocking",
                },
              ]
            : [],
      },
    );
  });

  it("fails a live run's own detail on a failed pending read and degrades only rows of wider reads", async () => {
    const { daemon, record } = fakeDaemon();
    const row = (runId: string, state: string, delegatedFromRunId?: string): DaemonRunRecord => ({
      id: `job-${runId}`,
      runId,
      state,
      params: delegatedFromRunId ? { delegatedFromRunId } : {},
    });
    const records = [
      record,
      row("run-child-waiting", "running", "run-d1"),
      row("run-child-broken", "running", "run-d1"),
      row("run-live-broken", "running"),
      row("run-done-broken", "succeeded"),
    ];
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async list() {
        return records;
      },
    };
    const question = (runId: string) => ({
      interactionId: `int-${runId}`,
      runId,
      attemptId: "a01",
      harnessId: "claude",
      sourceTool: "AskUserQuestion",
      questions: [],
      requestedAt: "t",
      timeoutAt: null,
      delivery: "blocking" as const,
    });
    let healed = false;
    await withDaemonServer(
      wrapped,
      async (base) => {
        const get = (path: string) =>
          apiFetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
        // The addressed live run cannot report a list it could not read.
        const live = await get("/runs/run-live-broken");
        expect(live.status).toBe(503);
        const problem = (await live.json()) as Record<string, unknown>;
        expect(problem).toMatchObject({ code: "store_busy", retryable: true });
        expect(problem).not.toHaveProperty("pendingInteractions");
        // A finished run has no live question left: its results stay readable.
        const done = await get("/runs/run-done-broken");
        expect(done.status).toBe(200);
        expect(
          ((await done.json()) as { pendingInteractions: unknown[] }).pendingInteractions,
        ).toEqual([]);
        // A wider read keeps every row: only the unreadable row loses attention.
        const list = await get("/runs");
        expect(list.status).toBe(200);
        const rows = ((await list.json()) as { runs: Array<Record<string, unknown>> }).runs;
        expect(rows).toHaveLength(records.length);
        expect(rows.find((run) => run["runId"] === "run-child-waiting")).toMatchObject({
          waitingOnUser: true,
        });
        expect(rows.find((run) => run["runId"] === "run-live-broken")).toMatchObject({
          waitingOnUser: false,
        });
        // One unreadable child does not take its parent's detail with it.
        const parent = await get("/runs/run-d1");
        expect(parent.status).toBe(200);
        const children = ((await parent.json()) as { children: Array<Record<string, unknown>> })
          .children;
        expect(children.find((run) => run["runId"] === "run-child-waiting")).toMatchObject({
          waitingOnUser: true,
        });
        expect(children.find((run) => run["runId"] === "run-child-broken")).toMatchObject({
          waitingOnUser: false,
        });
        // The next healthy read reports the real list: nothing was cached.
        healed = true;
        const recovered = await get("/runs/run-live-broken");
        expect(recovered.status).toBe(200);
        expect(
          ((await recovered.json()) as { pendingInteractions: unknown[] }).pendingInteractions,
        ).toHaveLength(1);
      },
      undefined,
      {
        pendingInteractions: (runId) => {
          if (runId.endsWith("-broken")) {
            if (!healed)
              throw Object.assign(new Error("engine store is busy: reading interactions"), {
                status: 503,
                code: "store_busy",
                retryable: true,
              });
            return [question(runId)];
          }
          return runId === "run-child-waiting" ? [question(runId)] : [];
        },
      },
    );
    // A build without the pending-read service still has a real, empty answer.
    await withDaemonServer(wrapped, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-live-broken`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(detail.status).toBe(200);
      expect(
        ((await detail.json()) as { pendingInteractions: unknown[] }).pendingInteractions,
      ).toEqual([]);
    });
  });

  it("returns queued job metadata when a daemon job has not produced run artifacts yet", async () => {
    const { daemon, record } = fakeDaemon();
    record.state = "queued";
    delete record.runId;
    delete record.runDir;
    await withDaemonServer(
      daemon,
      async (base) => {
        const start = await apiFetch(`${base}/runs`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: startAgentBody(),
        });
        expect(start.status).toBe(202);
        expect(await start.text()).toContain("job-d1");
      },
      20,
    );
  });

  it("returns 202 for a queued job that has not surfaced runId yet", async () => {
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        return { id: "job-queued", state: "queued" };
      },
      async status() {
        return { id: "job-queued", state: "queued" };
      },
      async list() {
        return [{ id: "job-queued", state: "queued" }];
      },
      async cancel() {
        return { ok: true };
      },
    };
    const server = new DaemonControlApiServer({
      ...readyIdentity,
      token,
      daemon,
      pollMs: 1,
      runStartTimeoutMs: 5,
    });
    const { host, port } = await server.start();
    try {
      const res = await apiFetch(`http://${host}:${port}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: startAgentBody(),
      });
      expect(res.status).toBe(202);
      const body = (await res.json()) as { jobId: string; state: string };
      expect(body).toEqual({ jobId: "job-queued", state: "queued" });
    } finally {
      await server.stop();
    }
  });

  it("answers an accepted launch with its 202 receipt when the daemon stops before the run starts", async () => {
    let statusRead!: () => void;
    const polled = new Promise<void>((resolve) => (statusRead = resolve));
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        return { id: "job-queued", state: "queued" };
      },
      async status() {
        statusRead();
        return { id: "job-queued", state: "queued" };
      },
      async list() {
        return [{ id: "job-queued", state: "queued" }];
      },
      async cancel() {
        return { ok: true };
      },
    };
    // Neither the poll interval nor the start deadline may delay the receipt.
    const server = new DaemonControlApiServer({
      ...readyIdentity,
      token,
      daemon,
      pollMs: 600_000,
      runStartTimeoutMs: 600_000,
    });
    const { host, port } = await server.start();
    const started = apiFetch(`http://${host}:${port}/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: startAgentBody(),
    });
    await polled;
    const stopped = server.stop();
    const res = await started;
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ jobId: "job-queued", state: "queued" });
    await stopped;
  });

  it("answers an upload refused mid-body while its client is still sending, and stop closes that connection", async () => {
    const { daemon } = fakeDaemon();
    let received = 0;
    const server = new DaemonControlApiServer({
      ...readyIdentity,
      token,
      daemon,
      services: {
        writeUpload: async (_uploadId, chunks) => {
          for await (const chunk of chunks) {
            received += chunk.length;
            if (received > 5)
              throw Object.assign(new Error("upload exceeds its declared size"), {
                status: 413,
                code: "upload_size_exceeded",
                retryable: false,
              });
          }
          return {
            uploadId: "upl-1",
            state: "uploading",
            receivedBytes: received,
            expectedBytes: 5,
          };
        },
      },
    });
    const { host, port } = await server.start();
    const socket = connect({ host, port });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.on("error", () => {}); // Stop may reset the sender it closes.
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    let text = "";
    socket.setEncoding("utf8");
    const answered = new Promise<string>((resolve) => {
      socket.on("data", (chunk: string) => {
        text += chunk;
        const split = text.indexOf("\r\n\r\n");
        if (split < 0) return;
        const length = Number(/content-length: (\d+)/i.exec(text.slice(0, split))?.[1]);
        if (Buffer.byteLength(text.slice(split + 4)) >= length) resolve(text);
      });
    });
    socket.write(
      `PUT /v2/uploads/upl-1/bytes HTTP/1.1\r\nHost: ${host}:${port}\r\nAuthorization: Bearer ${token}\r\nX-Claudexor-Protocol-Major: 3\r\nContent-Type: application/octet-stream\r\nContent-Length: ${20 * 1024 * 1024}\r\n\r\n`,
    );
    socket.write(Buffer.alloc(64 * 1024, 0x61));
    // The typed refusal arrives although the advertised body never finishes.
    const raw = await answered;
    expect(raw).toMatch(/^HTTP\/1\.1 413 /);
    expect(JSON.parse(raw.slice(raw.indexOf("\r\n\r\n") + 4))).toMatchObject({
      code: "upload_size_exceeded",
    });
    expect(socket.destroyed).toBe(false);
    await server.stop();
    await closed;
  });

  it("thread apply gates every undelivered contribution, so a later success cannot launder a blocked run (INV-113)", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-thread-gate-"));
    const blockedRunDir = join(dir, "run-blocked");
    const headRunDir = join(dir, "run-head");
    const { mkdirSync: mkd } = await import("node:fs");
    const patchText = "diff --git a/x b/x\n";
    const seedRun = (runDir: string, status: "blocked" | "success") => {
      mkd(join(runDir, "arbitration"), { recursive: true });
      mkd(join(runDir, "context"), { recursive: true });
      mkd(join(runDir, "final"), { recursive: true });
      writeFileSync(join(runDir, "final", "patch.diff"), patchText);
      writeFileSync(
        join(runDir, "final", "work_product.yaml"),
        `id: wp-${status}\nkind: patch\nsource_task_id: task-${status}\nmeta:\n  patch_sha256: ${sha256(patchText)}\n`,
      );
      writeFileSync(
        join(runDir, "context", "task.yaml"),
        [
          "schema_version: 2",
          `task_id: task-${status}`,
          "created_at: 2026-07-15T00:00:00.000Z",
          "repo:",
          `  root: ${JSON.stringify(dir)}`,
          "  base_ref: HEAD",
          "mode:",
          "  kind: agent",
          "user_intent:",
          "  raw: thread gate test",
          "tests:",
          "  commands: []",
          "",
        ].join("\n"),
      );
      // D8: a "blocked" seed is a succeeded lifecycle with review=blocked (a
      // needs-decision terminal); a "success" seed is succeeded + review approved.
      const factsYaml =
        status === "success"
          ? "  lifecycle: succeeded\n  review: approved\n  checks: passed\n  noChanges: false\n  reason: null\n"
          : "  lifecycle: succeeded\n  review: blocked\n  checks: not_configured\n  noChanges: false\n  reason: review_blocked\n";
      writeFileSync(
        join(runDir, "arbitration", "decision.yaml"),
        `winner: a01\nfacts:\n${factsYaml}final_verify:\n  attempted: true\n  applied_cleanly: true\n  gates_passed: true\n`,
      );
    };
    seedRun(blockedRunDir, "blocked");
    seedRun(headRunDir, "success");
    const now = new Date().toISOString();
    const threadDelivery = {
      mode: "apply" as const,
      applied: true,
      finalVerify: {
        attempted: true,
        base_sha: "target-preimage-1",
        applied_cleanly: true,
        gates_passed: true,
        gates: [{ id: "thread-gate", status: "pass" }],
        duration_ms: 7,
        reason: null,
      },
      targetPreimageSha: "target-preimage-1",
    };
    const threadObj: Record<string, unknown> = {
      schema_version: 2,
      id: "th-gate",
      created_at: now,
      updated_at: now,
      repo: { root: dir, base_ref: "HEAD" },
      title: "gated thread",
      mode: "agent",
      workspace: { mode: "isolated", worktree_path: join(dir, "tree"), base_sha: "abc" },
      auth_preference: "auto",
      primary_harness: null,
      eligible_harnesses: [],
      routingGoal: "auto",
      run_ids: ["run-blocked", "run-head"],
      head_run_id: "run-head",
      state: "active",
    };
    let applied = 0;
    const operatorDecisions = new Map<string, ControlOperatorDecisionRecord>();
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        return { id: "j", state: "queued" };
      },
      async status() {
        return { id: "job-head", state: "succeeded", runId: "run-head", runDir: headRunDir };
      },
      async list() {
        return [
          {
            id: "job-blocked",
            state: "blocked",
            runId: "run-blocked",
            runDir: blockedRunDir,
          },
          { id: "job-head", state: "succeeded", runId: "run-head", runDir: headRunDir },
        ];
      },
      async cancel() {
        return { ok: true };
      },
    };
    const server = new DaemonControlApiServer({
      ...readyIdentity,
      token,
      daemon,
      services: {
        ...inMemoryDeliveryServices(),
        operatorDecision: (runId) => operatorDecisions.get(runId) ?? null,
        recordOperatorDecision: (runId, _params, decision) => {
          operatorDecisions.set(runId, decision);
          return { record: decision, reused: false };
        },
        threadDetail: async () => ({ thread: threadObj, sessions: [], turns: [] }),
        applyThread: async () => {
          applied += 1;
          return {
            applied: true,
            status: "applied",
            headMoved: false,
            detail: null,
            delivery: threadDelivery,
          };
        },
      },
    });
    const { host, port } = await server.start();
    const base = `http://${host}:${port}`;
    try {
      const blockedRes = await apiFetch(`${base}/threads/th-gate/apply`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ mode: "apply" }),
      });
      expect(blockedRes.status).toBe(409);
      expect(((await blockedRes.json()) as { code: string }).code).toBe("thread_run_unverified");
      expect(applied).toBe(0);

      // A typed decision for the earlier blocked contribution unblocks the
      // accumulated delivery; deciding only the successful HEAD would not.
      operatorDecisions.set("run-blocked", {
        action: "accept_risk",
        findingIds: [],
        acceptedRisks: ["test owner accepted"],
        patchSha256: sha256(patchText),
        decidedAt: now,
      });
      const okRes = await apiFetch(`${base}/threads/th-gate/apply`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "thread-apply-1" },
        body: JSON.stringify({ mode: "apply" }),
      });
      expect(okRes.status).toBe(200);
      const okBody = (await okRes.json()) as {
        delivery: {
          finalVerify: unknown;
          targetPreimageSha: string;
        };
      };
      expect(okBody.delivery.finalVerify).toEqual(threadDelivery.finalVerify);
      expect(okBody.delivery.targetPreimageSha).toBe(threadDelivery.targetPreimageSha);
      expect(applied).toBe(1);

      const replay = await apiFetch(`${base}/threads/th-gate/apply`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "thread-apply-1" },
        body: JSON.stringify({ mode: "apply" }),
      });
      expect(replay.status).toBe(200);
      const replayBody = (await replay.json()) as typeof okBody;
      expect(replayBody.delivery.finalVerify).toEqual(okBody.delivery.finalVerify);
      expect(replayBody.delivery.targetPreimageSha).toBe(okBody.delivery.targetPreimageSha);
      expect(applied).toBe(1);

      // Once the prefix is durably delivered, it is not re-gated on a later
      // apply. Only the suffix after this watermark remains eligible work.
      (threadObj.workspace as Record<string, unknown>).delivered_through_run_id = "run-blocked";
      operatorDecisions.clear();
      const watermarkRes = await apiFetch(`${base}/threads/th-gate/apply`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ mode: "apply" }),
      });
      expect(watermarkRes.status).toBe(200);
      expect(applied).toBe(2);
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const activeState of ["queued", "running"] as const) {
    // Lifecycle busy semantics (owner decision E4 = A): ONLY purge refuses, and
    // it refuses for ANY live turn — an ask/plan turn runs inside the lane home
    // purge deletes. Trash and restore delete nothing and gain no refusal.
    for (const mode of ["ask", "plan", "agent"] as const) {
      it(`refuses thread purge with thread_busy while a ${mode} turn is ${activeState}`, async () => {
        const { daemon } = fakeDaemon();
        let purges = 0;
        const busyDaemon: DaemonFacadeClient = {
          ...daemon,
          async list() {
            return [
              { id: "job-active", state: activeState, params: { threadId: "th-lifecycle", mode } },
            ];
          },
        };
        await withDaemonServer(
          busyDaemon,
          async (base) => {
            const response = await apiFetch(`${base}/threads/th-lifecycle/purge`, {
              method: "POST",
              headers: { authorization: `Bearer ${token}` },
            });
            expect(response.status).toBe(409);
            expect(((await response.json()) as { code: string }).code).toBe("thread_busy");
            expect(purges).toBe(0);
          },
          undefined,
          {
            purgeThread: async () => {
              purges += 1;
              return lifecycleThread("purged");
            },
          },
        );
      });
    }

    it(`keeps thread trash and restore available while an agent turn is ${activeState}`, async () => {
      const { daemon } = fakeDaemon();
      const calls: string[] = [];
      const busyDaemon: DaemonFacadeClient = {
        ...daemon,
        async list() {
          return [
            {
              id: "job-active",
              state: activeState,
              params: { threadId: "th-lifecycle", mode: "agent" },
            },
          ];
        },
      };
      await withDaemonServer(
        busyDaemon,
        async (base) => {
          for (const action of ["trash", "restore"]) {
            const response = await apiFetch(`${base}/threads/th-lifecycle/${action}`, {
              method: "POST",
              headers: { authorization: `Bearer ${token}` },
            });
            expect(response.status).toBe(200);
          }
          expect(calls).toEqual(["trash", "restore"]);
        },
        undefined,
        {
          trashThread: async () => {
            calls.push("trash");
            return lifecycleThread("trashed");
          },
          restoreThread: async () => {
            calls.push("restore");
            return lifecycleThread("active");
          },
        },
      );
    });

    it(`purges a thread whose own turns are terminal while another thread's turn is ${activeState}`, async () => {
      const { daemon } = fakeDaemon();
      let purges = 0;
      const busyDaemon: DaemonFacadeClient = {
        ...daemon,
        async list() {
          return [
            { id: "job-other", state: activeState, params: { threadId: "th-other", mode: "ask" } },
            {
              id: "job-done",
              state: "succeeded",
              params: { threadId: "th-lifecycle", mode: "ask" },
            },
          ];
        },
      };
      await withDaemonServer(
        busyDaemon,
        async (base) => {
          const response = await apiFetch(`${base}/threads/th-lifecycle/purge`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
          });
          expect(response.status).toBe(200);
          expect(((await response.json()) as { state: string }).state).toBe("purged");
          expect(purges).toBe(1);
        },
        undefined,
        {
          purgeThread: async () => {
            purges += 1;
            return lifecycleThread("purged");
          },
        },
      );
    });

    it(`refuses thread apply with thread_busy while a mutating turn is ${activeState}`, async () => {
      const now = new Date().toISOString();
      const threadObj = {
        schema_version: 2,
        id: "th-busy",
        created_at: now,
        updated_at: now,
        repo: { root: tmpdir(), base_ref: "HEAD" },
        title: "busy thread",
        mode: "agent",
        workspace: { mode: "isolated", worktree_path: "/tmp/tree", base_sha: "abc" },
        auth_preference: "auto",
        primary_harness: null,
        eligible_harnesses: [],
        routingGoal: "auto",
        run_ids: [],
        head_run_id: null,
        state: "active",
      };
      let applied = 0;
      const daemon: DaemonFacadeClient = {
        async enqueue() {
          return { id: "job-active", state: activeState };
        },
        async status() {
          return { id: "job-active", state: activeState };
        },
        async list() {
          return [
            {
              id: "job-active",
              state: activeState,
              params: { threadId: "th-busy", mode: "agent" },
            },
          ];
        },
        async cancel() {
          return { ok: true };
        },
      };
      const server = new DaemonControlApiServer({
        ...readyIdentity,
        token,
        daemon,
        services: {
          threadDetail: async () => ({ thread: threadObj, sessions: [], turns: [] }),
          applyThread: async () => {
            applied += 1;
            return { applied: true, status: "applied" };
          },
        },
      });
      const { host, port } = await server.start();
      try {
        const response = await apiFetch(`http://${host}:${port}/threads/th-busy/apply`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ mode: "apply" }),
        });
        expect(response.status).toBe(409);
        expect(((await response.json()) as { code: string }).code).toBe("thread_busy");
        expect(applied).toBe(0);
      } finally {
        await server.stop();
      }
    });
  }

  for (const activeState of ["queued", "running"] as const) {
    it(`refuses manual run apply with thread_busy while a mutating turn is ${activeState}`, async () => {
      const { daemon, record } = fakeDaemon();
      record.params = {
        ...(record.params as Record<string, unknown>),
        threadId: "th-run-apply-busy",
      };
      const sentinel = join(record.runDir as string, "x");
      writeFileSync(sentinel, "user state\n");
      const before = readFileSync(sentinel, "utf8");
      let deliveryBegun = 0;
      const busyDaemon: DaemonFacadeClient = {
        ...daemon,
        async list() {
          return [
            record,
            {
              id: `job-active-${activeState}`,
              state: activeState,
              params: { threadId: "th-run-apply-busy", mode: "agent" },
            },
          ];
        },
      };
      try {
        await withDaemonServer(
          busyDaemon,
          async (base) => {
            const response = await apiFetch(`${base}/runs/run-d1/apply`, {
              method: "POST",
              headers: { authorization: `Bearer ${token}` },
              body: JSON.stringify({ mode: "apply" }),
            });
            expect(response.status).toBe(409);
            expect(((await response.json()) as { code: string }).code).toBe("thread_busy");
            expect(deliveryBegun).toBe(0);
            expect(readFileSync(sentinel, "utf8")).toBe(before);
          },
          undefined,
          {
            beginDelivery: async () => {
              deliveryBegun += 1;
              return { id: "unexpected-delivery", state: "running", reused: false };
            },
            completeDelivery: async () => undefined,
            failDelivery: async () => undefined,
          },
        );
      } finally {
        rmSync(record.runDir as string, { recursive: true, force: true });
      }
    });
  }

  for (const activeState of ["queued", "running"] as const) {
    for (const action of ["accept_clean_patch", "revert_run"] as const) {
      it(`refuses ${action} with thread_busy while a mutating turn is ${activeState}`, async () => {
        const { daemon, record } = fakeDaemon();
        record.params = {
          ...(record.params as Record<string, unknown>),
          threadId: "th-decision-busy",
        };
        let deliveryBegun = 0;
        const busyDaemon: DaemonFacadeClient = {
          ...daemon,
          async list() {
            return [
              record,
              {
                id: `job-active-${activeState}`,
                state: activeState,
                params: { threadId: "th-decision-busy", mode: "agent" },
              },
            ];
          },
        };
        await withDaemonServer(
          busyDaemon,
          async (base) => {
            const response = await apiFetch(`${base}/runs/run-d1/decision`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "Idempotency-Key": `decision-${action}-${activeState}`,
              },
              body: JSON.stringify({ action }),
            });
            expect(response.status).toBe(409);
            expect(((await response.json()) as { code: string }).code).toBe("thread_busy");
            expect(deliveryBegun).toBe(0);
          },
          undefined,
          {
            beginDelivery: async () => {
              deliveryBegun += 1;
              return { id: "unexpected-delivery", state: "running", reused: false };
            },
            completeDelivery: async () => undefined,
            failDelivery: async () => undefined,
          },
        );
      });
    }
  }

  for (const taskContractState of [
    "missing",
    "malformed",
    "omitted_tests",
    "omitted_commands",
  ] as const) {
    it(`refuses manual apply when the task contract is ${taskContractState}`, async () => {
      const { daemon, record } = fakeDaemon();
      const taskPath = join(record.runDir as string, "context", "task.yaml");
      if (taskContractState === "missing") rmSync(taskPath, { force: true });
      else if (taskContractState === "malformed") writeFileSync(taskPath, "schema_version: [\n");
      else {
        const task = parseYaml(readFileSync(taskPath, "utf8")) as Record<string, unknown>;
        if (taskContractState === "omitted_tests") delete task["tests"];
        else delete (task["tests"] as Record<string, unknown>)["commands"];
        writeFileSync(taskPath, stringifyYaml(task));
      }
      await withDaemonServer(
        daemon,
        async (base) => {
          const response = await apiFetch(`${base}/runs/run-d1/apply`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({ mode: "apply" }),
          });
          expect(response.status).toBe(409);
          expect(((await response.json()) as { code: string }).code).toBe(
            "task_contract_unverifiable",
          );
        },
        undefined,
        inMemoryDeliveryServices(),
      );
    });
  }

  it("allows manual apply when a valid task contract explicitly has no test commands", async () => {
    const { daemon, record } = fakeDaemon();
    const project = reapMk(join(tmpdir(), "claudexor-empty-gates-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: project });
      execFileSync("git", ["config", "user.name", "Claudexor Test"], { cwd: project });
      execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: project });
      writeFileSync(join(project, "x"), "old\n");
      execFileSync("git", ["add", "x"], { cwd: project });
      execFileSync("git", ["commit", "-qm", "base"], { cwd: project });

      record.params = {
        ...(record.params as Record<string, unknown>),
        scope: { kind: "project", root: project, context: "auto" },
      };
      const taskPath = join(record.runDir as string, "context", "task.yaml");
      writeFileSync(
        taskPath,
        readFileSync(taskPath, "utf8").replace(
          JSON.stringify(record.runDir),
          JSON.stringify(project),
        ),
      );
      const patch = [
        "diff --git a/x b/x",
        "--- a/x",
        "+++ b/x",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "",
      ].join("\n");
      writeFileSync(join(record.runDir as string, "final", "patch.diff"), patch);
      writeFileSync(
        join(record.runDir as string, "final", "work_product.yaml"),
        `id: wp-test\nkind: patch\nsource_task_id: task-d1\nmeta:\n  patch_sha256: ${sha256(patch)}\n`,
      );

      await withDaemonServer(
        daemon,
        async (base) => {
          const response = await apiFetch(`${base}/runs/run-d1/apply`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({ mode: "apply" }),
          });
          expect(response.status).toBe(200);
          expect(readFileSync(join(project, "x"), "utf8")).toBe("new\n");
          // Round-15 #2 pin (D8/V8): a successful apply durably flips the
          // MUTABLE delivery state (final/delivery_state.yaml), so retention
          // stops classifying the delivered patch as actionable (and Revert
          // becomes offerable). work_product.yaml stays immutable.
          const ds = parseYaml(
            readFileSync(join(record.runDir as string, "final", "delivery_state.yaml"), "utf8"),
          ) as { applyState?: string };
          expect(ds.applyState).toBe("applied");
        },
        undefined,
        inMemoryDeliveryServices(),
      );
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("reflects a successful apply in the GET /runs summary IMMEDIATELY (delivery_state is in the cache fingerprint) [B7]", async () => {
    const { daemon, record } = fakeDaemon();
    const project = reapMk(join(tmpdir(), "claudexor-b7-apply-cache-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: project });
      execFileSync("git", ["config", "user.name", "Claudexor Test"], { cwd: project });
      execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: project });
      writeFileSync(join(project, "x"), "old\n");
      execFileSync("git", ["add", "x"], { cwd: project });
      execFileSync("git", ["commit", "-qm", "base"], { cwd: project });

      record.params = {
        ...(record.params as Record<string, unknown>),
        scope: { kind: "project", root: project, context: "auto" },
      };
      const taskPath = join(record.runDir as string, "context", "task.yaml");
      writeFileSync(
        taskPath,
        readFileSync(taskPath, "utf8").replace(
          JSON.stringify(record.runDir),
          JSON.stringify(project),
        ),
      );
      const patch = [
        "diff --git a/x b/x",
        "--- a/x",
        "+++ b/x",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "",
      ].join("\n");
      writeFileSync(join(record.runDir as string, "final", "patch.diff"), patch);
      writeFileSync(
        join(record.runDir as string, "final", "work_product.yaml"),
        `id: wp-test\nkind: patch\nsource_task_id: task-d1\nmeta:\n  patch_sha256: ${sha256(patch)}\n`,
      );

      await withDaemonServer(
        daemon,
        async (base) => {
          const listApplyState = async (): Promise<string | undefined> => {
            const body = (await (
              await apiFetch(`${base}/runs`, { headers: { authorization: `Bearer ${token}` } })
            ).json()) as { runs: { runId: string; result?: { applyState?: string } }[] };
            return body.runs.find((r) => r.runId === "run-d1")?.result?.applyState;
          };
          // First GET populates the summary-list cache with not_applied.
          expect(await listApplyState()).toBe("not_applied");
          const response = await apiFetch(`${base}/runs/run-d1/apply`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({ mode: "apply" }),
          });
          expect(response.status).toBe(200);
          // The apply route writes ONLY delivery_state.yaml; the summary list must
          // still reflect it immediately (regression: it was cached stale because
          // delivery_state.yaml was absent from summaryFingerprint).
          expect(await listApplyState()).toBe("applied");
        },
        undefined,
        inMemoryDeliveryServices(),
      );
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  // Shared git-project fixture for the delivery-truth apply tests (QA-021 / #26).
  async function withAppliableProject(
    fn: (base: string, project: string, record: DaemonRunRecord) => Promise<void>,
    runFacts?: "blocked" | "clean",
  ): Promise<void> {
    const { daemon, record } = fakeDaemon({ runFacts });
    const project = reapMk(join(tmpdir(), "claudexor-delivery-truth-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: project });
      execFileSync("git", ["config", "user.name", "Claudexor Test"], { cwd: project });
      execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: project });
      writeFileSync(join(project, "x"), "old\n");
      execFileSync("git", ["add", "x"], { cwd: project });
      execFileSync("git", ["commit", "-qm", "base"], { cwd: project });
      record.params = {
        ...(record.params as Record<string, unknown>),
        scope: { kind: "project", root: project, context: "auto" },
      };
      const taskPath = join(record.runDir as string, "context", "task.yaml");
      writeFileSync(
        taskPath,
        readFileSync(taskPath, "utf8").replace(
          JSON.stringify(record.runDir),
          JSON.stringify(project),
        ),
      );
      const patch = [
        "diff --git a/x b/x",
        "--- a/x",
        "+++ b/x",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "",
      ].join("\n");
      writeFileSync(join(record.runDir as string, "final", "patch.diff"), patch);
      writeFileSync(
        join(record.runDir as string, "final", "work_product.yaml"),
        `id: wp-test\nkind: patch\nsource_task_id: task-d1\nmeta:\n  patch_sha256: ${sha256(patch)}\n`,
      );
      await withDaemonServer(
        daemon,
        async (base) => fn(base, project, record),
        undefined,
        inMemoryDeliveryServices(),
      );
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }

  it("replaying apply on an already-delivered run is a typed idempotent no-op, not a 409 conflict (#26)", async () => {
    await withAppliableProject(async (base, project) => {
      const apply = () =>
        apiFetch(`${base}/runs/run-d1/apply`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ mode: "apply" }),
        });
      // apiFetch injects a UNIQUE Idempotency-Key per call, so the second apply
      // is a fresh command (the exact #26 repro: separate CLI invocations).
      const first = await apply();
      expect(first.status).toBe(200);
      expect(((await first.json()) as { applied?: boolean }).applied).toBe(true);
      expect(readFileSync(join(project, "x"), "utf8")).toBe("new\n");

      const second = await apply();
      expect(second.status).toBe(200); // was 409 "patch does not apply"
      const receipt = (await second.json()) as {
        applied: boolean;
        treeMutated?: boolean;
        detail?: string;
      };
      expect(receipt.applied).toBe(true);
      expect(receipt.treeMutated).toBe(false);
      expect(receipt.detail).toMatch(/already applied/i);
      // No second physical delivery: the file is unchanged.
      expect(readFileSync(join(project, "x"), "utf8")).toBe("new\n");
    });
  });

  it("apply --dry-run after delivery reports the already-applied no-op instead of 'patch does not apply' (#26)", async () => {
    await withAppliableProject(async (base) => {
      await apiFetch(`${base}/runs/run-d1/apply`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ mode: "apply" }),
      });
      const check = await apiFetch(`${base}/runs/run-d1/apply/check`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({}),
      });
      expect(check.status).toBe(200); // was 409 fresh-final-check / patch-does-not-apply
      const body = (await check.json()) as { ok: boolean; stderr: string };
      expect(body.ok).toBe(true);
      expect(body.stderr).toMatch(/already applied/i);
    });
  });

  it("GET /runs/:id applyEligibility is already_applied after a manual apply, never 'rerun a fresh check' (QA-021)", async () => {
    await withAppliableProject(async (base) => {
      await apiFetch(`${base}/runs/run-d1/apply`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ mode: "apply" }),
      });
      const detail = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as {
        applyEligibility: {
          eligible: boolean;
          state: string;
          reason: string;
          requiredAction: string | null;
        };
        summary: { result: { applyState: string } };
      };
      expect(detail.summary.result.applyState).toBe("applied");
      expect(detail.applyEligibility.eligible).toBe(false);
      expect(detail.applyEligibility.state).toBe("already_applied");
      expect(detail.applyEligibility.requiredAction).toBeNull();
      expect(detail.applyEligibility.reason).not.toMatch(/fresh final check|re-?run/i);
    }, "clean");
  });

  it("an authorized accept_risk on a blocked run makes GET applyEligibility eligible (JIT verify at apply), not a dead end (QA-032)", async () => {
    const { daemon, record } = fakeDaemon({ runFacts: "blocked" });
    // The legacy decision is clean, but lacks FinalVerifier. Only canonical
    // RunFacts makes this a needs-decision run.
    writeFileSync(
      join(record.runDir as string, "arbitration", "decision.yaml"),
      [
        "winner: a01",
        "facts:",
        "  lifecycle: succeeded",
        "  review: approved",
        "  checks: passed",
        "  noChanges: false",
        "  reason: null",
        "verification_basis: none",
        "final_verify: null",
        "",
      ].join("\n"),
    );
    await withDaemonServer(daemon, async (base) => {
      // Before the decision: dead-ended (needs review / fresh check).
      const before = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as {
        applyEligibility: { eligible: boolean; state: string; requiredAction: string | null };
      };
      expect(before.applyEligibility.eligible).toBe(false);
      // Remediation no longer loops back to running a review that already ran.
      expect(before.applyEligibility.requiredAction).not.toMatch(/run a review/i);

      const decision = await apiFetch(`${base}/runs/run-d1/decision`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "qa032-accept-risk" },
        body: JSON.stringify({ action: "accept_risk" }),
      });
      expect(decision.status).toBe(200);
      const ack = (await decision.json()) as { message: string };
      expect(ack.message).toMatch(/fresh final check/i);
      expect(ack.message).not.toMatch(/review queue/i);

      const after = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as {
        applyEligibility: { eligible: boolean; state: string; requiredAction: string | null };
      };
      expect(after.applyEligibility.eligible).toBe(true); // was false: fresh-check dead end
      expect(after.applyEligibility.state).toBe("verify_pending");
      expect(after.applyEligibility.requiredAction).toBeNull();
    });
  });

  describe("historical saved patch copies with hidden secret-like strings (retired INV-062)", () => {
    // Assembled at runtime so no secret-shaped literal lives in this file.
    const secret = ["sk", "x".repeat(24)].join("-");
    const exactPatch = [
      "diff --git a/x b/x",
      "--- a/x",
      "+++ b/x",
      "@@ -1 +1 @@",
      "-old",
      `+token = ${secret}`,
      "",
    ].join("\n");
    const savedCopy =
      "# Claudexor: secret-like strings are replaced with [redacted] in this saved copy.\n" +
      exactPatch.replace(secret, "[redacted]");
    const authed = (extra: Record<string, string> = {}) => ({
      authorization: `Bearer ${token}`,
      ...extra,
    });

    /** Rewrite the fixture run into one whose saved patch is a redacted copy. */
    function redactedRun(
      record: DaemonRunRecord,
      project: string,
      options: {
        exactObject?: "stored" | "missing" | "corrupt" | "unrecorded";
        meta?: string;
      } = {},
    ): void {
      const digest = sha256(exactPatch);
      const state = options.exactObject ?? "stored";
      writeFileSync(join(record.runDir as string, "final", "patch.diff"), savedCopy);
      writeFileSync(
        join(record.runDir as string, "final", "work_product.yaml"),
        [
          "id: wp-test",
          "kind: patch",
          "source_task_id: task-d1",
          "meta:",
          `  patch_sha256: ${digest}`,
          "  persisted_patch: redacted",
          `  exact_patch_object: ${state === "unrecorded" ? "null" : digest}`,
          ...(options.meta ? [options.meta] : []),
          "",
        ].join("\n"),
      );
      __reapDirs.push(projectRuntimeDir(project));
      if (state === "stored") {
        expect(createRevertAnchorFromPatchOrNull(project, exactPatch)).toBe(digest);
      } else if (state === "corrupt") {
        const dir = join(projectRuntimeDir(project), "anchors", "objects");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${digest.slice("sha256:".length)}.patch`), savedCopy);
      }
    }

    it("serves the redacted copy, yet Apply and apply/check use the exact private object", async () => {
      await withAppliableProject(async (base, project, record) => {
        const otherRuntime = reapMk(join(tmpdir(), "claudexor-cross-namespace-"));
        const otherRuns = join(otherRuntime, "runs");
        mkdirSync(otherRuns);
        const movedRun = join(otherRuns, "run-d1");
        renameSync(record.runDir!, movedRun);
        record.runDir = movedRun;
        redactedRun(record, project);
        const runtime = projectRuntimeDir(project);
        const anchor = join(runtime, "anchors", "objects", `${sha256(exactPatch).slice(7)}.patch`);
        utimesSync(anchor, new Date("2020-01-01"), new Date("2020-01-01"));
        // The run is in the fixture's other namespace; only exact_patch_object names this anchor.
        expect(dirname(record.runDir!)).not.toBe(join(runtime, "runs"));
        const gc = await runRetentionPass(
          { runsMaxAgeDays: 30, reviewsMaxAgeDays: 14, keepLastRunsPerProject: 0 },
          { dry_run: false },
          {
            projects: () => [
              { root: project, runsDir: join(runtime, "runs"), reviewsDir: null },
              { root: dirname(record.runDir!), runsDir: dirname(record.runDir!), reviewsDir: null },
            ],
            records: () => [],
            referencedRunIds: () => new Set(["run-d1"]),
          },
        );
        expect(gc.holds).toEqual([]);
        expect(existsSync(anchor)).toBe(true);

        const served = await apiFetch(`${base}/runs/run-d1/artifacts/final/patch.diff`, {
          headers: authed(),
        });
        expect(served.status).toBe(200);
        const servedText = await served.text();
        expect(servedText).toContain("+token = [redacted]");
        expect(servedText).not.toContain(secret);

        const detail = (await (
          await apiFetch(`${base}/runs/run-d1`, { headers: authed() })
        ).json()) as { applyEligibility: { eligible: boolean } };
        expect(detail.applyEligibility.eligible).toBe(true);
        expect(JSON.stringify(detail)).not.toContain(secret);

        const check = await apiFetch(`${base}/runs/run-d1/apply/check`, {
          method: "POST",
          headers: authed(),
          body: JSON.stringify({}),
        });
        expect(check.status).toBe(200);
        expect(((await check.json()) as { ok: boolean }).ok).toBe(true);

        const applied = await apiFetch(`${base}/runs/run-d1/apply`, {
          method: "POST",
          headers: authed(),
          body: JSON.stringify({ mode: "apply" }),
        });
        expect(applied.status).toBe(200);
        expect(((await applied.json()) as { applied: boolean }).applied).toBe(true);
        // The project receives the EXACT token, never the literal "[redacted]".
        expect(readFileSync(join(project, "x"), "utf8")).toBe(`token = ${secret}\n`);

        // Idempotent replay of an already-applied run still resolves the exact bytes.
        const replay = await apiFetch(`${base}/runs/run-d1/apply/check`, {
          method: "POST",
          headers: authed(),
          body: JSON.stringify({}),
        });
        expect(replay.status).toBe(200);
        expect(((await replay.json()) as { alreadyApplied?: boolean }).alreadyApplied).toBe(true);
      });
    });

    it.each(["missing", "corrupt", "unrecorded"] as const)(
      "answers 409 patch_exact_bytes_unavailable on every route when the exact object is %s, touching nothing",
      async (exactObject) => {
        await withAppliableProject(async (base, project, record) => {
          redactedRun(record, project, { exactObject });
          const expectUnavailable = async (response: Response) => {
            expect(response.status).toBe(409);
            const body = (await response.json()) as { code?: string; message?: string };
            expect(body.code).toBe("patch_exact_bytes_unavailable");
            expect(JSON.stringify(body)).not.toContain(secret);
          };

          await expectUnavailable(
            await apiFetch(`${base}/runs/run-d1/apply/check`, {
              method: "POST",
              headers: authed(),
              body: JSON.stringify({}),
            }),
          );
          await expectUnavailable(
            await apiFetch(`${base}/runs/run-d1/apply`, {
              method: "POST",
              headers: authed(),
              body: JSON.stringify({ mode: "apply" }),
            }),
          );
          await expectUnavailable(
            await apiFetch(`${base}/runs/run-d1/decision`, {
              method: "POST",
              headers: authed({ "Idempotency-Key": `v4c-clean-${exactObject}` }),
              body: JSON.stringify({ action: "accept_clean_patch" }),
            }),
          );
          // The read projection says the same thing instead of advertising Apply.
          const detail = (await (
            await apiFetch(`${base}/runs/run-d1`, { headers: authed() })
          ).json()) as { applyEligibility: { eligible: boolean; reason: string | null } };
          expect(detail.applyEligibility.eligible).toBe(false);
          expect(detail.applyEligibility.reason).toContain("patch_exact_bytes_unavailable");
          // The redacted copy was never applied: the tree is byte-identical.
          expect(readFileSync(join(project, "x"), "utf8")).toBe("old\n");
          expect(execFileSync("git", ["status", "--porcelain"], { cwd: project }).toString()).toBe(
            "",
          );
        });
      },
    );

    it("accept_clean_patch delivers the exact bytes behind a redacted copy", async () => {
      await withAppliableProject(async (base, project, record) => {
        redactedRun(record, project);
        const decision = await apiFetch(`${base}/runs/run-d1/decision`, {
          method: "POST",
          headers: authed({ "Idempotency-Key": "v4c-accept-clean" }),
          body: JSON.stringify({ action: "accept_clean_patch" }),
        });
        expect(decision.status).toBe(200);
        expect(((await decision.json()) as { status?: string }).status).toBe("applied");
        expect(readFileSync(join(project, "x"), "utf8")).toBe(`token = ${secret}\n`);
      });
    });

    it("refuses the exact patch cleanly when a later edit conflicts with it", async () => {
      await withAppliableProject(async (base, project, record) => {
        redactedRun(record, project);
        // The user changed the same line after the run finished.
        writeFileSync(join(project, "x"), "edited later\n");
        execFileSync("git", ["commit", "-qam", "later edit"], { cwd: project });

        const applied = await apiFetch(`${base}/runs/run-d1/apply`, {
          method: "POST",
          headers: authed(),
          body: JSON.stringify({ mode: "apply" }),
        });
        expect(applied.status).toBe(409);
        const body = await applied.text();
        // An ordinary conflict, decided on the exact patch — not the typed
        // exact-bytes refusal and never a partial apply of the redacted copy.
        expect(body).not.toContain("patch_exact_bytes_unavailable");
        expect(body).not.toContain(secret);
        expect(readFileSync(join(project, "x"), "utf8")).toBe("edited later\n");
      });
    });

    it("binds accept_risk to the digest of the EXACT patch and then applies exact bytes", async () => {
      await withAppliableProject(async (base, project, record) => {
        redactedRun(record, project);

        const decision = await apiFetch(`${base}/runs/run-d1/decision`, {
          method: "POST",
          headers: authed({ "Idempotency-Key": "v4c-accept-risk" }),
          body: JSON.stringify({ action: "accept_risk" }),
        });
        expect(decision.status).toBe(200);
        // The compatibility projection carries the exact digest, not the copy's.
        const projection = readFileSync(
          join(record.runDir as string, "arbitration", "operator_decision.yaml"),
          "utf8",
        );
        expect(projection).toContain(sha256(exactPatch));
        expect(projection).not.toContain(sha256(savedCopy));

        const detail = (await (
          await apiFetch(`${base}/runs/run-d1`, { headers: authed() })
        ).json()) as { applyEligibility: { eligible: boolean } };
        // The decision is VALID for this run: it unblocked Apply.
        expect(detail.applyEligibility.eligible).toBe(true);

        const applied = await apiFetch(`${base}/runs/run-d1/apply`, {
          method: "POST",
          headers: authed(),
          body: JSON.stringify({ mode: "apply" }),
        });
        expect(applied.status).toBe(200);
        expect(readFileSync(join(project, "x"), "utf8")).toBe(`token = ${secret}\n`);
      }, "blocked");
    });

    it("cannot accept_risk a run whose exact bytes are unavailable", async () => {
      await withAppliableProject(async (base, project, record) => {
        redactedRun(record, project, { exactObject: "missing" });
        const decision = await apiFetch(`${base}/runs/run-d1/decision`, {
          method: "POST",
          headers: authed({ "Idempotency-Key": "v4c-accept-risk-missing" }),
          body: JSON.stringify({ action: "accept_risk" }),
        });
        expect(decision.status).toBe(409);
        expect(((await decision.json()) as { code?: string }).code).toBe(
          "patch_exact_bytes_unavailable",
        );
        expect(
          existsSync(join(record.runDir as string, "arbitration", "operator_decision.yaml")),
        ).toBe(false);
      }, "blocked");
    });

    it("refuses 'pr' typed when the publication scanner is unavailable, before any branch; 'commit' stays allowed (INV-146)", async () => {
      await withAppliableProject(async (base, project) => {
        const branchesBefore = execFileSync("git", ["branch", "--list"], {
          cwd: project,
        }).toString();
        const saved = process.env.CLAUDEXOR_BETTERLEAKS_PATH;
        // Any file that is not the pinned build: the gate must refuse, never pass.
        process.env.CLAUDEXOR_BETTERLEAKS_PATH = join(project, "x");
        try {
          const pr = await apiFetch(`${base}/runs/run-d1/apply`, {
            method: "POST",
            headers: authed(),
            body: JSON.stringify({ mode: "pr", branch: "claudexor/v4c-pr" }),
          });
          expect(pr.status).toBe(409);
          const body = (await pr.json()) as { code?: string; message?: string };
          expect(body.code).toBe("publication_scan_unavailable");
          expect(body.message).toContain("refusing 'pr' delivery");
        } finally {
          if (saved === undefined) delete process.env.CLAUDEXOR_BETTERLEAKS_PATH;
          else process.env.CLAUDEXOR_BETTERLEAKS_PATH = saved;
        }
        expect(execFileSync("git", ["branch", "--list"], { cwd: project }).toString()).toBe(
          branchesBefore,
        );
        expect(readFileSync(join(project, "x"), "utf8")).toBe("old\n");

        // Local delivery of the same patch is allowed: the bytes are already here.
        const commit = await apiFetch(`${base}/runs/run-d1/apply`, {
          method: "POST",
          headers: authed(),
          body: JSON.stringify({ mode: "commit", message: "local" }),
        });
        expect(commit.status).toBe(200);
        expect(((await commit.json()) as { applied: boolean }).applied).toBe(true);
      });
    });
  });

  it("enforces contradictory canonical RunFacts through apply/check, decision, apply, and delivery overlay", async () => {
    await withAppliableProject(async (base, project) => {
      const check = await apiFetch(`${base}/runs/run-d1/apply/check`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({}),
      });
      expect(check.status).toBe(409);

      const refused = await apiFetch(`${base}/runs/run-d1/apply`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ mode: "apply" }),
      });
      expect(refused.status).toBe(409);
      expect(readFileSync(join(project, "x"), "utf8")).toBe("old\n");

      const decision = await apiFetch(`${base}/runs/run-d1/decision`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "Idempotency-Key": "run-facts-accept-risk",
        },
        body: JSON.stringify({ action: "accept_risk" }),
      });
      expect(decision.status).toBe(200);

      const applied = await apiFetch(`${base}/runs/run-d1/apply`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ mode: "apply" }),
      });
      expect(applied.status).toBe(200);
      expect(readFileSync(join(project, "x"), "utf8")).toBe("new\n");

      const detail = (await (
        await apiFetch(`${base}/runs/run-d1`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json()) as {
        summary: { outcomeFacts: { checks: string; review: string } | null };
        applyEligibility: { eligible: boolean; state: string };
        requiredActions: unknown[];
      };
      expect(detail.summary.outcomeFacts).toMatchObject({
        checks: "failed",
        review: "blocked",
      });
      expect(detail.applyEligibility).toMatchObject({
        eligible: false,
        state: "already_applied",
      });
      expect(detail.requiredActions).toEqual([]);
    }, "blocked");
  });

  it("a needs_input work_state on the decision facts lands in the apply gate via applyGateInputFor: NOT applyable (INV-116, B-1)", async () => {
    const { daemon, record } = fakeDaemon();
    // A CLEAN review + passing final verify — the ONLY blocker is the D-16
    // work_state the model attested. If the gate ignored facts.work_state this
    // run would read as fully applyable (the pre-B-1 defect).
    writeFileSync(
      join(record.runDir as string, "arbitration", "decision.yaml"),
      [
        "winner: a01",
        "facts:",
        "  lifecycle: succeeded",
        "  review: approved",
        "  checks: passed",
        "  noChanges: false",
        "  reason: input_required",
        "  work_state:",
        "    state: needs_input",
        "    source: constrained",
        "    required_inputs:",
        "      - kind: decision",
        "        locator: null",
        "        description: which database backend?",
        "verification_basis: none",
        "final_verify:",
        "  attempted: true",
        "  applied_cleanly: true",
        "  gates_passed: true",
        "",
      ].join("\n"),
    );
    await withDaemonServer(daemon, async (base) => {
      // GET /runs/:id projects the same gate — a typed needs_input disposition.
      const detail = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as {
        applyEligibility: { eligible: boolean; state: string; reason: string } | null;
      };
      expect(detail.applyEligibility?.eligible).toBe(false);
      expect(detail.applyEligibility?.state).toBe("needs_input");
      expect(detail.applyEligibility?.reason ?? "").toMatch(/needs more input/i);

      // The pre-apply gate boundary (POST /apply/check → applyGateError →
      // applyGateInputFor) refuses the same run with the typed veto (409).
      const check = await apiFetch(`${base}/runs/run-d1/apply/check`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ target: { kind: "project", root: record.runDir } }),
      });
      expect(check.status).toBe(409);
      expect(await check.text()).toMatch(/needs more input/i);
    });
  });

  it("POST /runs/:id/decision REJECTS accept_risk on a work_state-only needs_input veto with a typed problem (no false ACK)", async () => {
    // D-16 wave-1 fix: a work_state veto is non-overridable. The decision endpoint
    // previously ACKed accept_risk ("Apply is now available") because needsDecision
    // folded work_state in — then the gate refused. Now the endpoint rejects the
    // override up front with a typed problem, so there is no false ACK to hide the
    // required input.
    const { daemon, record } = fakeDaemon();
    writeFileSync(
      join(record.runDir as string, "arbitration", "decision.yaml"),
      [
        "winner: a01",
        "facts:",
        "  lifecycle: succeeded",
        "  review: approved",
        "  checks: passed",
        "  noChanges: false",
        "  reason: input_required",
        "  work_state:",
        "    state: needs_input",
        "    source: constrained",
        "    required_inputs:",
        "      - kind: decision",
        "        locator: null",
        "        description: which database backend?",
        "verification_basis: none",
        "final_verify:",
        "  attempted: true",
        "  applied_cleanly: true",
        "  gates_passed: true",
        "",
      ].join("\n"),
    );
    await withDaemonServer(daemon, async (base) => {
      const decision = await apiFetch(`${base}/runs/run-d1/decision`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "workstate-refuse-1" },
        body: JSON.stringify({ action: "accept_risk" }),
      });
      expect(decision.status).toBe(409);
      // 4xx bodies are ControlProblem: the typed `code` + the human `message`.
      const body = (await decision.json()) as { message: string; code?: string };
      expect(body.code).toBe("work_state_needs_input");
      expect(body.message).toMatch(/needs more input|cannot supply the missing input/i);
      // The false ACK phrasing is NOT present.
      expect(body.message).not.toMatch(/Apply is now available/i);
    });
  });

  it("409s thread apply when the recorded head run was PRUNED from daemon history (state unknowable)", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-capi-prune-"));
    const token = "tok";
    const now = new Date().toISOString();
    const threadObj = {
      id: "th-pruned",
      created_at: now,
      updated_at: now,
      repo: { root: dir, base_ref: "HEAD" },
      title: "pruned head",
      mode: "agent",
      workspace: { mode: "isolated", worktree_path: join(dir, "tree"), base_sha: "abc" },
      auth_preference: "auto",
      primary_harness: null,
      eligible_harnesses: [],
      routingGoal: "auto",
      run_ids: ["run-gone"],
      head_run_id: "run-gone",
      state: "active",
    };
    let applied = 0;
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        return { id: "j", state: "queued" };
      },
      async status() {
        return { id: "x", state: "succeeded" };
      },
      async list() {
        return []; // the head run's command record aged out (maxHistory)
      },
      async cancel() {
        return { ok: true };
      },
    };
    const server = new DaemonControlApiServer({
      ...readyIdentity,
      token,
      daemon,
      services: {
        threadDetail: async () => ({ thread: threadObj, sessions: [], turns: [] }),
        applyThread: async () => {
          applied += 1;
          return { applied: true, status: "applied" };
        },
      },
    });
    const { host, port } = await server.start();
    const base = `http://${host}:${port}`;
    try {
      const res = await apiFetch(`${base}/threads/th-pruned/apply`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ mode: "apply" }),
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { message: string }).message).toContain(
        "no longer in the daemon history",
      );
      expect(applied).toBe(0);
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #535 R14 O3: a record that is there but cannot be read is no missing evidence:
  // the contribution check refuses it typed, not as thread_run_unverifiable.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses a thread run whose result record cannot be read, typed and naming the read",
    async () => {
      const dir = reapMk(join(tmpdir(), "claudexor-thread-unreadable-record-"));
      const runDir = join(dir, "run");
      mkdirSync(join(runDir, "final"), { recursive: true });
      const record = join(runDir, "final/work_product.yaml");
      writeFileSync(record, "id: wp\nkind: patch\nmeta: {}\n");
      chmodSync(record, 0o000);
      const now = new Date().toISOString();
      const run = { id: "job", state: "succeeded", runId: "run-unreadable", runDir };
      const daemon: DaemonFacadeClient = {
        async enqueue() {
          return { id: "job", state: "queued" };
        },
        async status() {
          return run;
        },
        async list() {
          return [run];
        },
        async cancel() {
          return { ok: true };
        },
      };
      let applied = 0;
      const server = new DaemonControlApiServer({
        ...readyIdentity,
        token,
        daemon,
        services: {
          threadDetail: async () => ({
            thread: {
              id: "th-unreadable",
              created_at: now,
              updated_at: now,
              repo: { root: dir, base_ref: "HEAD" },
              workspace: { mode: "in_place", base_sha: "abc" },
              run_ids: ["run-unreadable"],
              head_run_id: "run-unreadable",
              state: "active",
            },
            sessions: [],
            turns: [],
          }),
          applyThread: async () => {
            applied += 1;
            return { applied: true, status: "applied" };
          },
        },
      });
      const { host, port } = await server.start();
      try {
        const response = await apiFetch(`http://${host}:${port}/threads/th-unreadable/apply`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ mode: "apply" }),
        });
        expect(response.status).toBe(503);
        expect(((await response.json()) as { code: string }).code).toBe("artifact_read_failed");
        expect(applied).toBe(0);
      } finally {
        chmodSync(record, 0o600);
        await server.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("refuses a successful thread run whose required patch artifact is missing", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-thread-missing-patch-"));
    const runDir = join(dir, "run");
    mkdirSync(runDir, { recursive: true });
    const now = new Date().toISOString();
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        return { id: "job", state: "queued" };
      },
      async status() {
        return { id: "job", state: "succeeded", runId: "run-missing", runDir };
      },
      async list() {
        return [{ id: "job", state: "succeeded", runId: "run-missing", runDir }];
      },
      async cancel() {
        return { ok: true };
      },
    };
    let applied = 0;
    const server = new DaemonControlApiServer({
      ...readyIdentity,
      token,
      daemon,
      services: {
        threadDetail: async () => ({
          thread: {
            id: "th-missing",
            created_at: now,
            updated_at: now,
            repo: { root: dir, base_ref: "HEAD" },
            workspace: { mode: "in_place", base_sha: "abc" },
            run_ids: ["run-missing"],
            head_run_id: "run-missing",
            state: "active",
          },
          sessions: [],
          turns: [],
        }),
        applyThread: async () => {
          applied += 1;
          return { applied: true, status: "applied" };
        },
      },
    });
    const { host, port } = await server.start();
    try {
      const response = await apiFetch(`http://${host}:${port}/threads/th-missing/apply`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ mode: "apply" }),
      });
      expect(response.status).toBe(409);
      expect(((await response.json()) as { code: string }).code).toBe("thread_run_unverifiable");
      expect(applied).toBe(0);
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("streams events for a QUEUED job (SSE waits with heartbeats, binds the run dir when it appears)", async () => {
    // GET /runs/:id/events on a queued job must open the stream and
    // wait, not 404 — `follow <jobId>` works from enqueue time.
    const dir = reapMk(join(tmpdir(), "claudexor-queued-sse-"));
    const runDir = join(dir, "run-q1");
    const { mkdirSync: mkd } = await import("node:fs");
    mkd(runDir, { recursive: true });
    let phase: "queued" | "running" = "queued";
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        return { id: "job-q1", state: "queued" };
      },
      async status() {
        return phase === "queued"
          ? { id: "job-q1", state: "queued" }
          : { id: "job-q1", state: "running", runId: "run-q1", runDir };
      },
      async list() {
        return [await this.status("job-q1")];
      },
      async cancel() {
        return { ok: true };
      },
    };
    const server = new DaemonControlApiServer({ ...readyIdentity, token, daemon, pollMs: 5 });
    const { host, port } = await server.start();
    try {
      const res = await apiFetch(`http://${host}:${port}/runs/job-q1/events`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200); // stream OPEN while queued (was a 404)
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      // Flip to running with a terminal event already in the log.
      writeFileSync(
        join(runDir, "events.jsonl"),
        `${JSON.stringify({ seq: 1, ts: new Date().toISOString(), run_id: "run-q1", task_id: "t", type: "run.created", payload: {} })}\n` +
          `${JSON.stringify({ seq: 2, ts: new Date().toISOString(), run_id: "run-q1", task_id: "t", type: "run.completed", payload: { status: "success" } })}\n`,
      );
      phase = "running";
      let text = "";
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !text.includes("event: end")) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      expect(text).toContain("run.created");
      expect(text).toContain("run.completed");
      expect(text).toContain("event: end");
    } finally {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("rejects old mode ids and inline env/secrets before daemon enqueue", async () => {
    let enqueued = 0;
    const daemon: DaemonFacadeClient = {
      async enqueue() {
        enqueued += 1;
        return { id: "job", state: "queued" };
      },
      async status() {
        return { id: "job", state: "queued" };
      },
      async list() {
        return [];
      },
      async cancel() {
        return { ok: true };
      },
    };
    await withDaemonServer(daemon, async (base) => {
      const oldMode = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ prompt: "x", mode: "daily" }),
      });
      expect(oldMode.status).toBe(400);

      const inlineEnv = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ prompt: "x", mode: "agent", env: { OPENAI_API_KEY: "sk-nope" } }),
      });
      expect(inlineEnv.status).toBe(400);
      expect(enqueued).toBe(0);
    });
  });

  it("projects the LAST plan.progress event as planProgress", async () => {
    const { daemon, record } = fakeDaemon();
    // Two plan.progress events: the projection must be LAST-WINS.
    const evPath = join(record.runDir!, "events.jsonl");
    const mk = (items: unknown, seq: number) =>
      JSON.stringify({
        ts: new Date().toISOString(),
        run_id: "run-d1",
        task_id: "task-d1",
        seq,
        type: "plan.progress",
        payload: { items },
      });
    appendFileSync(
      evPath,
      "\n" +
        mk([{ id: "claude-0", title: "old", status: "pending" }], 90) +
        "\n" +
        mk(
          [
            { id: "claude-0", title: "write tests", status: "completed" },
            { id: "claude-1", title: "ship", status: "in_progress" },
          ],
          91,
        ) +
        "\n",
    );
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = (await detail.json()) as {
        planProgress: { items: Array<{ id: string; title: string; status: string }> } | null;
      };
      expect(body.planProgress).not.toBeNull();
      expect(body.planProgress!.items).toEqual([
        { id: "claude-0", title: "write tests", status: "completed" },
        { id: "claude-1", title: "ship", status: "in_progress" },
      ]);
    });
  });

  it("QA-074: malformed/non-object event lines surface a typed incompleteness marker, never silent partial", async () => {
    const { daemon, record } = fakeDaemon();
    const evPath = join(record.runDir!, "events.jsonl");
    const ev = (o: Record<string, unknown>) =>
      JSON.stringify({ ts: new Date().toISOString(), run_id: "run-d1", task_id: "task-d1", ...o });
    // One valid header, one unparseable line, one non-object (array) line, a
    // valid plan.progress, and a valid harness.event. The two bad lines must be
    // COUNTED and disclosed, not silently dropped, while the valid ones project.
    writeFileSync(
      evPath,
      [
        ev({ seq: 1, type: "run.created", payload: {} }),
        "{ this is not valid json",
        "[1, 2, 3]",
        ev({
          seq: 2,
          type: "plan.progress",
          payload: { items: [{ id: "p0", title: "do the thing", status: "pending" }] },
        }),
        ev({ seq: 3, type: "harness.event", payload: { harness_id: "codex", type: "tool" } }),
        "",
      ].join("\n"),
    );
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = (await detail.json()) as {
        timeline: { type: string; title: string; severity: string }[];
        budget: { evidence: string };
        planProgress: { items: { id: string }[]; evidence: string } | null;
      };
      const marker = body.timeline.find((e) => e.type === "timeline.evidence_incomplete");
      expect(marker).toBeDefined();
      // The two skipped lines (1 unparseable + 1 non-object) are counted exactly.
      expect(marker!.title).toContain("2 malformed");
      expect(marker!.severity).toBe("warning");
      // The marker is the most prominent row (top of the timeline).
      expect(body.timeline[0]!.type).toBe("timeline.evidence_incomplete");
      // Valid lines still project alongside the disclosure.
      expect(body.timeline.some((e) => e.type === "harness.event")).toBe(true);
      // Budget and plan folds disclose partial evidence, never a clean shape.
      expect(body.budget.evidence).toBe("incomplete");
      expect(body.planProgress).not.toBeNull();
      expect(body.planProgress!.items.map((i) => i.id)).toEqual(["p0"]);
      expect(body.planProgress!.evidence).toBe("incomplete");
    });
  });

  it("QA-074: an unreadable events file discloses evidence_unavailable, not empty-success", async () => {
    const { daemon, record } = fakeDaemon();
    const evPath = join(record.runDir!, "events.jsonl");
    // A directory in place of the file is unreadable-as-events; the projection
    // must announce the whole run history is unavailable, not present as clean.
    rmSync(evPath, { force: true });
    mkdirSync(evPath, { recursive: true });
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = (await detail.json()) as {
        timeline: { type: string; severity: string }[];
        budget: { evidence: string };
        planProgress: { items: unknown[]; evidence: string } | null;
      };
      const marker = body.timeline.find((e) => e.type === "timeline.evidence_unavailable");
      expect(marker).toBeDefined();
      expect(marker!.severity).toBe("error");
      expect(body.budget.evidence).toBe("unavailable");
      expect(body.planProgress).not.toBeNull();
      expect(body.planProgress!.items).toEqual([]);
      expect(body.planProgress!.evidence).toBe("unavailable");
    });
  });

  it("QA-074: an ABSENT events file (queued run) is complete/empty, not evidence_unavailable", async () => {
    const { daemon, record } = fakeDaemon();
    // ENOENT is the legitimate never-written case — no marker, evidence complete.
    rmSync(join(record.runDir!, "events.jsonl"), { force: true });
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = (await detail.json()) as {
        timeline: { type: string }[];
        budget: { evidence: string };
        planProgress: unknown | null;
      };
      expect(body.timeline.some((e) => e.type.startsWith("timeline.evidence_"))).toBe(false);
      expect(body.budget.evidence).toBe("complete");
      expect(body.planProgress).toBeNull();
    });
  });

  it("QA-074: a fully-readable events file keeps a clean, unmarked projection", async () => {
    const { daemon } = fakeDaemon();
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = (await detail.json()) as {
        timeline: { type: string }[];
        budget: { evidence: string };
        planProgress: { evidence: string } | null;
      };
      expect(body.timeline.some((e) => e.type.startsWith("timeline.evidence_"))).toBe(false);
      expect(body.budget.evidence).toBe("complete");
      if (body.planProgress) expect(body.planProgress.evidence).toBe("complete");
    });
  });

  it("projects candidate evidence cards from attempts/reviews/decision artifacts", async () => {
    const { daemon } = fakeDaemon();
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(detail.status).toBe(200);
      const body = (await detail.json()) as {
        candidates: Array<{
          attemptId: string;
          harnessId: string;
          label: string | null;
          costUsd: number;
          costEstimated: boolean;
          errored: boolean;
          errorReason: string | null;
          gatesPassed: number;
          gatesTotal: number;
          blockers: number;
          winner: boolean;
          finalReviewClean: boolean | null;
          diffstat: { files: number; additions: number; deletions: number } | null;
        }>;
      };
      expect(body.candidates.length).toBe(2);
      const a = body.candidates.find((c) => c.attemptId === "a01")!;
      expect(a).toMatchObject({
        harnessId: "claude",
        label: "A",
        costUsd: 0.42,
        gatesPassed: 2,
        gatesTotal: 2,
        winner: true,
        blockers: 0, // the WARN finding in reviews/a01.yaml is not blocking
        finalReviewClean: true,
      });
      expect(a.diffstat).toEqual({ files: 3, additions: 25, deletions: 4 });
      const b = body.candidates.find((c) => c.attemptId === "a02")!;
      expect(b).toMatchObject({
        harnessId: "codex",
        errored: true,
        errorReason: "spawn E2BIG",
        costEstimated: true,
        gatesPassed: 0,
        gatesTotal: 1,
        winner: false,
        blockers: 1, // the accepted BLOCK finding counts via the schema's isBlocking
        finalReviewClean: false,
      });
    });
  });

  it("bounds primary output inline text while preserving full artifact bytes", async () => {
    const { daemon, record } = fakeDaemon();
    await withDaemonServer(daemon, async (base) => {
      for (const [size, truncated] of [
        [256 * 1024, false],
        [256 * 1024 + 1, true],
        [257 * 1024, true],
      ] as const) {
        const full = "x".repeat(size);
        writeFileSync(join(record.runDir!, "final", "answer.md"), full);
        const response = await apiFetch(`${base}/runs/run-d1`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          primaryOutput: { text: string; bytes: number; truncated: boolean };
        };
        expect(body.primaryOutput.truncated).toBe(truncated);
        expect(body.primaryOutput.bytes).toBe(size);
        expect(Buffer.byteLength(body.primaryOutput.text)).toBeLessThanOrEqual(256 * 1024);
      }
      const utf = "x".repeat(256 * 1024 - 1) + "é";
      writeFileSync(join(record.runDir!, "final", "answer.md"), utf);
      const utfResponse = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const utfBody = (await utfResponse.json()) as {
        primaryOutput: { text: string; truncated: boolean };
      };
      expect(utfBody.primaryOutput.truncated).toBe(true);
      expect(utfBody.primaryOutput.text).not.toContain("\uFFFD");
    });
  });

  it("serves run detail and artifact index from the run directory", async () => {
    const { daemon, record } = fakeDaemon({ runFacts: "blocked" });
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(detail.status).toBe(200);
      const body = (await detail.json()) as {
        summary: {
          mode?: string;
          prompt?: string;
          delegation?: {
            requested: boolean;
            effective: boolean;
            used: boolean;
            reason: string;
          } | null;
          outcomeFacts?: {
            lifecycle: string;
            checks: string;
            review: string;
          } | null;
          requestRequirements?: Array<{
            harness_id: string;
            effective: boolean;
            reason: string;
          }>;
        };
        primaryOutput?: { kind: string; path: string; text: string };
        timeline: { type: string; harnessId?: string | null; title: string }[];
        budget: { spendUsd?: number; source: string; estimated: boolean };
        finalSummary?: string;
        decision?: {
          winner?: string;
          facts?: { checks: string; review: string };
        };
        workProduct?: { id?: string };
        runFacts?: {
          run_id: string;
          outcome: {
            lifecycle: string;
            checks: string;
            review: string;
          };
          deliverable: { path: string };
          apply: {
            eligibility: {
              eligible: boolean;
              state: string | null;
              reason: string | null;
              requiredAction: string | null;
            } | null;
          };
          required_actions: Array<{ id: string; detail: string }>;
        };
        outcomeBanner: string | null;
        applyEligibility: {
          eligible: boolean;
          state: string | null;
          reason: string | null;
          requiredAction: string | null;
        } | null;
        requiredActions: Array<{ id: string; detail: string }>;
        reviewFindings: { id: string; claim: string; reviewer: { requested_effort?: string } }[];
        artifacts: { path: string }[];
      };
      expect(body.summary.mode).toBe("agent");
      expect(body.summary.prompt).toBe("hello");
      expect(body.summary.delegation).toBeNull();
      expect(body.summary.requestRequirements).toEqual([
        expect.objectContaining({ harness_id: "codex", effective: true, reason: "effective" }),
      ]);

      // summary.md lost its primary-output authority (V8/PLAN addendum 2); the
      // patch is now the primary output for this write run.
      expect(body.primaryOutput?.kind).toBe("patch");
      expect(body.timeline.some((e) => e.type === "harness.event" && e.harnessId === "codex")).toBe(
        true,
      );
      expect(body.timeline.some((e) => e.type === "reviewer.started")).toBe(true);
      expect(body.timeline.some((e) => e.type === "reviewer.completed")).toBe(true);
      expect(body.timeline.some((e) => e.type === "reviewer.failed")).toBe(true);
      expect(body.timeline.some((e) => e.type === "finding.revalidated")).toBe(true);
      expect(body.budget.spendUsd).toBeCloseTo(0.1234);
      expect(body.budget.source).toBe("events");
      expect(body.budget.estimated).toBe(true);
      expect(body.finalSummary).toContain("Done");
      expect(body.decision?.winner).toBe("a01");
      expect(body.decision?.facts).toMatchObject({
        checks: "passed",
        review: "approved",
      });
      expect(body.workProduct?.id).toBe("wp-test");
      expect(body.runFacts).toEqual(
        parseYaml(readFileSync(join(record.runDir!, "final", "run_facts.yaml"), "utf8")),
      );
      expect(body.runFacts).toMatchObject({
        run_id: "run-d1",
        deliverable: { path: "final/patch.diff" },
      });
      // RunFacts is the sole terminal projection authority. The intentionally
      // contradictory decision remains visible as evidence, but cannot replace
      // any shared compatibility field.
      expect(body.summary.outcomeFacts).toEqual(body.runFacts?.outcome);
      expect(body.summary.outcomeFacts).toMatchObject({
        lifecycle: "succeeded",
        checks: "failed",
        review: "blocked",
      });
      expect(body.outcomeBanner).toBe("Needs review — NOT APPLIED");
      expect(body.applyEligibility).toEqual(body.runFacts?.apply.eligibility);
      expect(body.applyEligibility).toEqual({
        eligible: false,
        state: "needs_review",
        reason: "Canonical terminal receipt requires review.",
        requiredAction: "Record an operator decision.",
      });
      expect(body.requiredActions).toEqual(body.runFacts?.required_actions);
      expect(body.requiredActions.map((action) => action.id)).toEqual([
        "resolve_review_block",
        "fix_failed_checks",
        "record_operator_decision",
      ]);
      const list = (await (
        await apiFetch(`${base}/runs`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json()) as {
        runs: Array<{ outcomeFacts: { checks: string; review: string } | null }>;
      };
      expect(list.runs[0]?.outcomeFacts).toEqual(body.runFacts?.outcome);
      expect(body.reviewFindings[0]?.claim).toBe("persisted finding");
      expect(body.reviewFindings[0]?.reviewer.requested_effort).toBe("max");
      expect(body.artifacts.some((a) => a.path === "final/summary.md")).toBe(true);

      const artifacts = await apiFetch(`${base}/runs/run-d1/artifacts`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(artifacts.status).toBe(200);
      expect(await artifacts.text()).toContain("final/patch.diff");

      const summary = await apiFetch(`${base}/runs/run-d1/artifacts/final/summary.md`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(summary.status).toBe(200);
      expect(await summary.text()).toContain("Summary");

      // Legacy/in-flight fallback: without RunFacts, a run with NO patch
      // artifact still serves a null derived verdict rather than crashing.
      rmSync(join(record.runDir as string, "final", "run_facts.yaml"), { force: true });
      rmSync(join(record.runDir as string, "final", "patch.diff"), { force: true });
      const noPatchDetail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(noPatchDetail.status).toBe(200);
      const noPatchBody = (await noPatchDetail.json()) as { applyEligibility: unknown };
      expect(noPatchBody.applyEligibility).toBeNull();
    });
  });

  it("projects current telemetry receipts without dropping the deciding credential profile", async () => {
    const { daemon, record } = fakeDaemon();
    const telemetryPath = join(record.runDir!, "final", "telemetry.yaml");
    const telemetry = parseYaml(readFileSync(telemetryPath, "utf8")) as Record<string, unknown>;
    telemetry["delegation"] = {
      requested: true,
      effective: true,
      used: true,
      reason: "used",
    };
    telemetry["auth_route"] = {
      requested: "auto",
      effective: "local_session",
      source: "native_session",
      reason: "native_first",
      harness_id: "claude",
      attempt_id: "a01",
      profile_id: "work",
      model_mismatch: null,
    };
    // Follow the real native-parser -> attempt -> run artifact -> HTTP projection.
    const codex = createAttemptTelemetry("off", false);
    const claude = createAttemptTelemetry("off", false);
    parseCodexEvent(
      { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 80 } },
      "codex",
    )!.forEach((event) => observeAttemptTelemetry(codex, event));
    parseClaudeEvent(
      {
        type: "result",
        usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 20 },
      },
      "claude",
    )!.forEach((event) => observeAttemptTelemetry(claude, event));
    telemetry["usage_totals"] = aggregateRunTokenUsage([
      attemptTelemetryRecord("a01", "codex", codex),
      attemptTelemetryRecord("a02", "claude", claude),
    ]);
    const normalized = { total_tokens: 270, cache_read_tokens: 130, cache_write_tokens: null };
    writeFileSync(telemetryPath, stringifyYaml(telemetry));
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const summary = (
        (await detail.json()) as {
          summary: {
            delegation: unknown;
            authRoute: { profileId: string | null };
            inputTokenUsage: unknown;
            inputTokens: number;
            cachedInputTokens: number;
          };
        }
      ).summary;
      expect(summary.delegation).toEqual({
        requested: true,
        effective: true,
        used: true,
        reason: "used",
        remediation: null,
      });
      expect(summary.authRoute.profileId).toBe("work");
      expect(summary.inputTokenUsage).toEqual(normalized);
      expect(summary.inputTokens).toBe(200);
      expect(summary.cachedInputTokens).toBe(150);
    });
  });

  it("fails loudly on present-but-invalid RunFacts and never reopens legacy apply truth", async () => {
    const { daemon, record } = fakeDaemon({ runFacts: "blocked" });
    const path = join(record.runDir as string, "final", "run_facts.yaml");
    const invalid = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
    invalid["required_actions"] = [];
    writeFileSync(path, stringifyYaml(invalid));
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(detail.status).toBe(500);
      // The full typed shape: message/code/retryable/evidenceRefs come from
      // the ONE shared refusal class; status + requiredActions are this
      // surface's transport mapping.
      expect(await detail.json()).toMatchObject({
        code: "run_facts_invalid",
        retryable: false,
        message:
          "canonical RunFacts receipt is invalid; inspect final/run_facts.yaml before retrying",
        requiredActions: ["inspect_run_artifacts"],
        evidenceRefs: ["final/run_facts.yaml"],
      });

      const list = (await (
        await apiFetch(`${base}/runs`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json()) as {
        runs: Array<{ state: string; error?: string; outcomeFacts?: unknown }>;
      };
      expect(list.runs[0]).toMatchObject({
        state: "failed",
        error: expect.stringContaining("canonical RunFacts receipt is invalid"),
      });
      expect(list.runs[0]?.outcomeFacts).toBeNull();

      const check = await apiFetch(`${base}/runs/run-d1/apply/check`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({}),
      });
      expect(check.status).toBe(500);
      expect((await check.json()) as { code: string }).toMatchObject({
        code: "run_facts_invalid",
      });
    });
  });

  it.each([
    ["run_id", "run-other"],
    ["task_id", "task-other"],
  ] as const)(
    "rejects a shape-valid RunFacts %s mismatch through detail and apply/check",
    async (field, mismatch) => {
      const { daemon, record } = fakeDaemon({ runFacts: "clean" });
      const path = join(record.runDir as string, "final", "run_facts.yaml");
      const facts = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
      facts[field] = mismatch;
      writeFileSync(path, stringifyYaml(facts));

      await withDaemonServer(daemon, async (base) => {
        const detail = await apiFetch(`${base}/runs/run-d1`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(detail.status).toBe(500);
        expect(await detail.json()).toMatchObject({
          code: "run_facts_invalid",
          retryable: false,
        });

        const check = await apiFetch(`${base}/runs/run-d1/apply/check`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({}),
        });
        expect(check.status).toBe(500);
        expect(await check.json()).toMatchObject({
          code: "run_facts_invalid",
          retryable: false,
        });
      });
    },
  );

  it("rejects a shape-valid RunFacts lifecycle that conflicts with the terminal daemon record", async () => {
    const { daemon, record } = fakeDaemon({ runFacts: "clean" });
    record.state = "failed";

    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(detail.status).toBe(500);
      expect(await detail.json()).toMatchObject({
        code: "run_facts_invalid",
        retryable: false,
      });

      const check = await apiFetch(`${base}/runs/run-d1/apply/check`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({}),
      });
      expect(check.status).toBe(500);
      expect(await check.json()).toMatchObject({
        code: "run_facts_invalid",
        retryable: false,
      });
    });
  });

  it("refuses actual apply before mutation when canonical RunFacts identity is mismatched", async () => {
    await withAppliableProject(async (base, project, record) => {
      const path = join(record.runDir as string, "final", "run_facts.yaml");
      const facts = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
      facts["run_id"] = "run-other";
      writeFileSync(path, stringifyYaml(facts));

      const apply = await apiFetch(`${base}/runs/run-d1/apply`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ mode: "apply" }),
      });
      expect(apply.status).toBe(500);
      expect(await apply.json()).toMatchObject({
        code: "run_facts_invalid",
        retryable: false,
      });
      expect(readFileSync(join(project, "x"), "utf8")).toBe("old\n");
    }, "clean");
  });

  it("budget snapshot projects the ledger's CASH value and estimation truth (W4.3)", async () => {
    // A decision-less subscription run (plan/ask): valuation ticks are
    // NON-ZERO while the cash truth is $0. Summing them as spend showed
    // valuation under a "real money" label (F4 review); budget.cash — the
    // ledger's cumulative disclosure — wins, last-write.
    const { daemon, record } = fakeDaemon();
    rmSync(join(record.runDir as string, "arbitration", "decision.yaml"), { force: true });
    appendFileSync(
      join(record.runDir as string, "events.jsonl"),
      [
        JSON.stringify({
          ts: new Date().toISOString(),
          run_id: "run-d1",
          task_id: "task-d1",
          type: "budget.observation",
          payload: { kind: "spend", usd: 2.5, estimated: true },
        }),
        JSON.stringify({
          ts: new Date().toISOString(),
          run_id: "run-d1",
          task_id: "task-d1",
          type: "budget.cash",
          payload: {
            cash_spend_usd: 0,
            valuation_usd: 2.5,
            estimated: false,
            valuation_knowledge: "estimated",
          },
        }),
        "",
      ].join("\n"),
    );
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(detail.status).toBe(200);
      const body = (await detail.json()) as {
        budget: {
          spendUsd?: number | null;
          valuationUsd?: number | null;
          valuationKnowledge: string;
          source: string;
          estimated: boolean;
        };
      };
      expect(body.budget.spendUsd).toBe(0); // the cash truth, not the $2.50 valuation
      expect(body.budget.valuationUsd).toBe(2.5);
      expect(body.budget.valuationKnowledge).toBe("estimated");
      expect(body.budget.source).toBe("events");
      expect(body.budget.estimated).toBe(false); // exact $0 cash; valuation confidence is separate
    });
  });

  it.each([
    { controllable: "exact", spend: 0.4, controllableSpendUsd: 0.4, remainingUsd: 1.6 },
    { controllable: "unknown", spend: 0.4, controllableSpendUsd: null, remainingUsd: null },
    { controllable: undefined, spend: 0.4, controllableSpendUsd: null, remainingUsd: null },
  ])(
    "keeps unknown total cash null while the cap-governed part is $controllable",
    async ({ controllable, spend, controllableSpendUsd, remainingUsd }) => {
      // An included subscription without a debit receipt: the ledger reports
      // unknown cash, but the finite cap's controllable part is known.
      const { daemon, record } = fakeDaemon();
      rmSync(join(record.runDir as string, "arbitration", "decision.yaml"), { force: true });
      record.params = { ...(record.params ?? {}), paidBudget: { kind: "finite", maxUsd: 2 } };
      appendFileSync(
        join(record.runDir as string, "events.jsonl"),
        `${JSON.stringify({
          ts: new Date().toISOString(),
          run_id: "run-d1",
          task_id: "task-d1",
          type: "budget.cash",
          payload: {
            cash_spend_usd: spend,
            valuation_usd: 0,
            estimated: true,
            valuation_knowledge: "unknown",
            cash_knowledge: "unknown",
            ...(controllable ? { controllable_cash_knowledge: controllable } : {}),
          },
        })}\n`,
      );
      await withDaemonServer(daemon, async (base) => {
        const detail = await apiFetch(`${base}/runs/run-d1`, {
          headers: { authorization: `Bearer ${token}` },
        });
        const body = (await detail.json()) as { budget: Record<string, unknown> };
        expect(body.budget).toMatchObject({
          cashKnowledge: "unknown",
          spendUsd: null,
          controllableSpendUsd,
          remainingUsd,
          estimated: true,
        });
      });
    },
  );

  it.each([true, false])(
    "projects a decision's unknown total beside its cap-governed part (events=%s)",
    async (withEvents) => {
      // The decision shape the producer writes for Codex subscription work
      // (orchestrator decisionBudget.test.ts); older event logs may lack budget.cash.
      const { daemon, record } = fakeDaemon();
      record.params = { ...(record.params ?? {}), paidBudget: { kind: "finite", maxUsd: 2 } };
      writeFileSync(
        join(record.runDir as string, "arbitration", "decision.yaml"),
        [
          "winner: a01",
          "facts:",
          "  lifecycle: succeeded",
          "  review: approved",
          "  checks: passed",
          "  noChanges: false",
          "  reason: null",
          "budget_summary:",
          "  spend_usd: null",
          "  cash_usd: null",
          "  controllable_cash_usd: 0.4",
          "  valuation_usd: 1.5",
          "  valuation_knowledge: estimated",
          "  estimated: true",
          "",
        ].join("\n"),
      );
      if (withEvents)
        appendFileSync(
          join(record.runDir as string, "events.jsonl"),
          `${JSON.stringify({
            ts: new Date().toISOString(),
            run_id: "run-d1",
            task_id: "task-d1",
            type: "budget.cash",
            payload: {
              cash_spend_usd: 0.4,
              valuation_usd: 1.5,
              estimated: true,
              valuation_knowledge: "estimated",
              cash_knowledge: "unknown",
              controllable_cash_knowledge: "exact",
            },
          })}\n`,
        );
      await withDaemonServer(daemon, async (base) => {
        const detail = await apiFetch(`${base}/runs/run-d1`, {
          headers: { authorization: `Bearer ${token}` },
        });
        const body = (await detail.json()) as {
          summary: { spendUsd: number | null };
          budget: Record<string, unknown>;
        };
        expect(body.budget).toMatchObject({
          spendUsd: null,
          controllableSpendUsd: 0.4,
          remainingUsd: 1.6,
          estimated: true,
          source: "decision",
        });
        expect(body.summary.spendUsd).toBeNull();
      });
    },
  );

  it("normalizes legacy combined cash/valuation certainty without rewriting history", async () => {
    const legacyEvent = fakeDaemon();
    rmSync(join(legacyEvent.record.runDir as string, "arbitration", "decision.yaml"), {
      force: true,
    });
    appendFileSync(
      join(legacyEvent.record.runDir as string, "events.jsonl"),
      `${JSON.stringify({
        ts: new Date().toISOString(),
        run_id: "run-d1",
        task_id: "task-d1",
        type: "budget.cash",
        payload: {
          cash_spend_usd: 0,
          valuation_usd: 1.75,
          estimated: true,
          // Pre-component event: deliberately no valuation_knowledge.
        },
      })}\n`,
    );
    await withDaemonServer(legacyEvent.daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = (await detail.json()) as {
        budget: {
          spendUsd: number | null;
          estimated: boolean;
          valuationUsd: number | null;
          valuationKnowledge: string;
        };
      };
      expect(body.budget).toMatchObject({
        spendUsd: 0,
        estimated: false,
        valuationUsd: 1.75,
        valuationKnowledge: "estimated",
      });
    });

    const legacyDecision = fakeDaemon();
    writeFileSync(
      join(legacyDecision.record.runDir as string, "arbitration", "decision.yaml"),
      [
        "winner: a01",
        "facts:",
        "  lifecycle: succeeded",
        "  review: approved",
        "  checks: passed",
        "  noChanges: false",
        "  reason: null",
        "budget_summary:",
        "  spend_usd: 0",
        "  cash_usd: 0",
        "  valuation_usd: 2.25",
        "  estimated: true",
        "",
      ].join("\n"),
    );
    await withDaemonServer(legacyDecision.daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = (await detail.json()) as {
        budget: {
          spendUsd: number | null;
          estimated: boolean;
          valuationUsd: number | null;
          valuationKnowledge: string;
        };
      };
      expect(body.budget).toMatchObject({
        spendUsd: 0,
        estimated: false,
        valuationUsd: 2.25,
        valuationKnowledge: "estimated",
      });
    });
  });

  it("carries the server-owned outcome banner on the run detail (D18)", async () => {
    // fakeDaemon builds a succeeded run with a clean decision (review approved,
    // checks passed) + a patch work product that has NOT been applied.
    const { daemon } = fakeDaemon();
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(detail.status).toBe(200);
      const body = (await detail.json()) as { outcomeBanner: string | null };
      // Server-owned headline, derived by status-projection.outcomeBanner — the
      // client renders THIS verbatim above any model prose, never re-derives it.
      expect(body.outcomeBanner).toBe("Candidate ready — NOT APPLIED");
    });
  });

  it("serves the complete detail DTO with a bounded timeline over large retained history", async () => {
    const { daemon, record } = fakeDaemon();
    // 10k synthetic events: before the single-snapshot fix, timeline + the
    // budget fallback + plan progress each re-read and re-parsed the whole log.
    const lines: string[] = [];
    for (let i = 0; i < 10_000; i++) {
      lines.push(
        JSON.stringify({
          ts: new Date().toISOString(),
          run_id: "run-d1",
          task_id: "task-d1",
          type: "harness.event",
          payload: { harness_id: "codex", text: `event ${i}` },
        }),
      );
    }
    lines.push("");
    appendFileSync(join(record.runDir as string, "events.jsonl"), lines.join("\n"));
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(detail.status).toBe(200);
      // Projection now lives in the worker; a main-thread module counter cannot
      // observe it. run-projection-context.test.ts pins the single parse directly.
      const body = (await detail.json()) as {
        summary: { runId: string };
        timeline: { type: string; title: string }[];
        lastSeq: number;
      };
      expect(body.summary.runId).toBe("run-d1");
      expect(body.lastSeq).toBeGreaterThanOrEqual(10_000);
      expect(body.timeline).toHaveLength(501);
      expect(body.timeline[0]!.type).toBe("timeline.truncated");
      expect(body.timeline.slice(1).map((row) => row.title)).toEqual(
        Array.from({ length: 500 }, (_, i) => `event ${9500 + i}`),
      );
    });
  });

  it("keeps readiness-preferred auth disclosures informational in the timeline", async () => {
    const { daemon, record } = fakeDaemon();
    appendFileSync(
      join(record.runDir as string, "events.jsonl"),
      [
        JSON.stringify({
          ts: new Date().toISOString(),
          run_id: "run-d1",
          task_id: "task-d1",
          type: "route.fallback.auth_switched",
          payload: {
            reason: "readiness_preferred",
            text: "readiness-preferred Cursor api_key route",
          },
        }),
        JSON.stringify({
          ts: new Date().toISOString(),
          run_id: "run-d1",
          task_id: "task-d1",
          type: "route.fallback.auth_switched",
          payload: { reason: "auth_unavailable", text: "auth fallback" },
        }),
        "",
      ].join("\n"),
    );

    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(detail.status).toBe(200);
      const body = (await detail.json()) as {
        timeline: { type: string; title: string; severity: string }[];
      };
      expect(
        body.timeline.find((e) => e.title === "readiness-preferred Cursor api_key route")?.severity,
      ).toBe("info");
      expect(body.timeline.find((e) => e.title === "auth fallback")?.severity).toBe("warning");
    });
  });

  it("selects primary output by run mode and falls back to diagnostics", async () => {
    const cases: { mode: string; path: string; kind: string; text: string }[] = [
      { mode: "ask", path: "final/answer.md", kind: "answer", text: "Answer: 4" },
      { mode: "plan", path: "final/plan.md", kind: "plan", text: "# Plan" },
      { mode: "ask", path: "final/report.md", kind: "report", text: "# Deep scan" },
    ];
    for (const c of cases) {
      const { daemon, record } = fakeDaemon();
      record.params = { ...(record.params as Record<string, unknown>), mode: c.mode };
      writeFileSync(join(record.runDir as string, c.path), `${c.text}\n`);
      await withDaemonServer(daemon, async (base) => {
        const detail = await apiFetch(`${base}/runs/run-d1`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(detail.status).toBe(200);
        const body = (await detail.json()) as {
          primaryOutput?: { kind: string; path: string; text: string };
        };
        expect(body.primaryOutput?.kind).toBe(c.kind);
        expect(body.primaryOutput?.path).toBe(c.path);
        expect(body.primaryOutput?.text).toContain(c.text);
      });
    }

    const { daemon, record } = fakeDaemon();
    record.params = { ...(record.params as Record<string, unknown>), mode: "agent" };
    record.state = "failed";
    rmSync(join(record.runDir as string, "final", "summary.md"), { force: true });
    rmSync(join(record.runDir as string, "final", "patch.diff"), { force: true });
    const failure = {
      phase: "execute",
      category: "auth",
      code: null,
      harnessId: "claude",
      attemptId: "a01",
      safeMessage: "Auth failed",
      rawDetailRef: null,
      resetsAt: null,
      vendorFailure: null,
      logRefs: [],
      eventRefs: [],
      runDir: record.runDir as string,
      nextActions: ["Log in again"],
    };
    writeFileSync(join(record.runDir as string, "final", "failure.yaml"), JSON.stringify(failure));
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = (await detail.json()) as {
        primaryOutput?: { kind: string; text: string };
        failure?: unknown;
      };
      expect(body.primaryOutput?.kind).toBe("diagnostic");
      expect(body.primaryOutput?.text).toContain("Auth failed");
      // A record written before per-try attribution decodes with an empty list.
      expect(body.failure).toEqual({ ...failure, poolAttempts: [] });
    });

    const cancelledAsk = fakeDaemon();
    cancelledAsk.record.params = {
      ...(cancelledAsk.record.params as Record<string, unknown>),
      mode: "ask",
    };
    cancelledAsk.record.state = "cancelled";
    rmSync(join(cancelledAsk.record.runDir as string, "final", "run_facts.yaml"), { force: true });
    writeFileSync(
      join(cancelledAsk.record.runDir as string, "final", "summary.md"),
      "Ask cancelled while waiting for operator input.\n",
    );
    await withDaemonServer(cancelledAsk.daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const body = (await detail.json()) as {
        primaryOutput?: { kind: string; path: string; text: string };
        summary: { outcomeFacts: { reason: string | null } | null };
      };
      expect(body.primaryOutput).toMatchObject({
        kind: "diagnostic",
        path: "final/summary.md",
      });
      expect(body.summary.outcomeFacts?.reason).toBeNull();
    });
  });

  it("projects terminal presentation from RunFacts for both list and detail", async () => {
    const { daemon, record } = fakeDaemon();
    record.params = { ...(record.params as Record<string, unknown>), mode: "ask" };
    record.state = "cancelled";
    rmSync(join(record.runDir as string, "final", "patch.diff"), { force: true });
    writeFileSync(join(record.runDir as string, "final", "answer.md"), "Earlier answer\n");
    writeFileSync(
      join(record.runDir as string, "final", "summary.md"),
      "Ask cancelled while waiting for operator input.\n",
    );
    const outcome = {
      lifecycle: "cancelled" as const,
      noChanges: false,
      checks: "not_configured" as const,
      review: "not_run" as const,
      reason: "user_cancelled" as const,
    };
    const runFacts = validateRunFactsInvariants({
      schema_version: SCHEMA_VERSION,
      run_id: "run-d1",
      task_id: "task-d1",
      mode: "ask",
      outcome,
      deliverable: { present: false, kind: null, path: null, producer_attempt_id: null },
      presentation: {
        state: "diagnostic",
        primary: { kind: "diagnostic", path: "final/summary.md" },
      },
      participants: { planners: 0, attempts: [] },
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
      required_actions: requiredActionsFor(outcome, false),
      generated_at: "2026-07-15T00:00:00.000Z",
    });
    writeFileSync(
      join(record.runDir as string, "final", "run_facts.yaml"),
      stringifyYaml(runFacts),
    );

    await withDaemonServer(daemon, async (base) => {
      const list = (await (
        await apiFetch(`${base}/runs`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as { runs: Array<{ outputReadyState: string }> };
      expect(list.runs[0]?.outputReadyState).toBe("diagnostic");

      const detail = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as {
        summary: { outputReadyState: string };
        primaryOutput: { kind: string; path: string; text: string } | null;
        runFacts: { presentation?: unknown };
      };
      expect(detail.summary.outputReadyState).toBe("diagnostic");
      expect(detail.primaryOutput).toMatchObject({
        kind: "diagnostic",
        path: "final/summary.md",
        text: expect.stringContaining("Ask cancelled"),
      });
      // The earlier answer exists, but the late diagnostic receipt owns the
      // terminal presentation and is never re-arbitrated by this surface.
      expect(detail.primaryOutput?.text).not.toContain("Earlier answer");
      expect(detail.runFacts.presentation).toEqual(runFacts.presentation);
    });
  });

  it("refuses symlink artifact escapes", async () => {
    const { daemon, record } = fakeDaemon();
    const outside = join(tmpdir(), `claudexor-outside-${Date.now()}.txt`);
    __reapDirs.push(outside);
    writeFileSync(outside, "outside secret\n");
    symlinkSync(outside, join(record.runDir as string, "final", "escape.txt"));
    await withDaemonServer(daemon, async (base) => {
      const listed = await apiFetch(`${base}/runs/run-d1/artifacts`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(await listed.text()).not.toContain("escape.txt");

      const fetched = await apiFetch(`${base}/runs/run-d1/artifacts/final/escape.txt`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(fetched.status).toBe(404);
    });
  });

  it("refuses fixed apply artifacts through intermediate symlink directories", async () => {
    const { daemon, record } = fakeDaemon();
    const outside = reapMk(join(tmpdir(), "claudexor-outside-final-"));
    writeFileSync(join(outside, "patch.diff"), "diff --git a/evil b/evil\n");
    rmSync(join(record.runDir as string, "final"), { recursive: true, force: true });
    symlinkSync(outside, join(record.runDir as string, "final"), "dir");
    await withDaemonServer(daemon, async (base) => {
      const apply = await apiFetch(`${base}/runs/run-d1/apply/check`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: "{}",
      });
      expect(apply.status).toBe(404);
      expect(await apply.text()).toContain("no patch artifact");
    });
  });

  it("refuses apply when patch hash differs from work product metadata", async () => {
    const { daemon, record } = fakeDaemon();
    writeFileSync(
      join(record.runDir as string, "final", "patch.diff"),
      "diff --git a/x b/x\n+changed\n",
    );
    await withDaemonServer(daemon, async (base) => {
      const apply = await apiFetch(`${base}/runs/run-d1/apply/check`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: "{}",
      });
      expect(apply.status).toBe(409);
      expect(await apply.text()).toContain("hash does not match");
    });
  });

  it("refuses apply for a non-succeeded lifecycle even when a patch exists", async () => {
    const { daemon, record } = fakeDaemon();
    record.state = "failed";
    await withDaemonServer(daemon, async (base) => {
      const apply = await apiFetch(`${base}/runs/run-d1/apply/check`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: "{}",
      });
      expect(apply.status).toBe(409);
      expect(await apply.text()).toContain("failed");
    });
  });

  it.each(["accept_risk", "override_needs_human"] as const)(
    "operator decision unblocks a blocked run for apply (%s), is idempotent, and stays scoped to the exact patch",
    async (action) => {
      const { daemon, record } = fakeDaemon();
      record.state = "succeeded";
      writeFileSync(
        join(record.runDir as string, "arbitration", "decision.yaml"),
        "winner: a01\nfacts:\n  lifecycle: succeeded\n  review: blocked\n  checks: not_configured\n  noChanges: false\n  reason: review_blocked\nfinal_verify:\n  attempted: true\n  applied_cleanly: true\n  gates_passed: true\n",
      );
      await withDaemonServer(daemon, async (base) => {
        // Blocked: apply/check refuses before any operator decision.
        const before = await apiFetch(`${base}/runs/run-d1/apply/check`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: "{}",
        });
        expect(before.status).toBe(409);

        // Operator accepts the risk (typed, audited, hash-bound).
        const decideRequest = () =>
          apiFetch(`${base}/runs/run-d1/decision`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "Idempotency-Key": `decision-risk-${action}`,
            },
            body: JSON.stringify({
              action,
              findingIds: ["f-1"],
              acceptedRisks: ["protected path change reviewed by hand"],
            }),
          });
        const decide = await decideRequest();
        expect(decide.status).toBe(200);
        const decisionBody = (await decide.json()) as { accepted: boolean };
        expect(decisionBody.accepted).toBe(true);
        const replay = await decideRequest();
        expect(replay.status).toBe(200);
        expect(await replay.json()).toEqual(decisionBody);
        const decisionAudit = readFileSync(join(record.runDir as string, "events.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { type?: string; payload?: { decision?: string } })
          .filter(
            (event) => event.type === "control.applied" && event.payload?.decision === action,
          );
        expect(decisionAudit).toHaveLength(1);
        // The journal-backed authority also emits the artifact-only compatibility projection.
        const persisted = readFileSync(
          join(record.runDir as string, "arbitration", "operator_decision.yaml"),
          "utf8",
        );
        expect(persisted).toContain(action);
        expect(persisted).toContain("patch_sha256");

        // The gate now passes for THIS patch...
        const after = await apiFetch(`${base}/runs/run-d1/apply/check`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: "{}",
        });
        expect(after.status).toBe(200);

        // ...but a mutated patch invalidates the override (hash-bound).
        writeFileSync(
          join(record.runDir as string, "final", "patch.diff"),
          "diff --git a/x b/x\n+tampered\n",
        );
        const tampered = await apiFetch(`${base}/runs/run-d1/apply/check`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: "{}",
        });
        expect(tampered.status).toBe(409);
      });
    },
  );

  it("accept_risk same-key replay returns its durable decision while a newer turn runs", async () => {
    const { daemon, record } = fakeDaemon({ runFacts: "blocked" });
    record.state = "succeeded";
    record.params = {
      ...(record.params as Record<string, unknown>),
      threadId: "th-risk-replay",
      turnId: "tn-source",
    };
    writeFileSync(
      join(record.runDir as string, "arbitration", "decision.yaml"),
      "winner: a01\nfacts:\n  lifecycle: succeeded\n  review: blocked\n  checks: not_configured\n  noChanges: false\n  reason: review_blocked\nfinal_verify:\n  attempted: true\n  applied_cleanly: true\n  gates_passed: true\n",
    );
    let newerTurnRunning = false;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async list(query) {
        const records = await daemon.list(query);
        return newerTurnRunning
          ? [
              ...records,
              {
                id: "job-newer",
                runId: "run-newer",
                state: "running",
                params: { threadId: "th-risk-replay", turnId: "tn-newer" },
              },
            ]
          : records;
      },
    };

    await withDaemonServer(wrapped, async (base) => {
      const request = () =>
        apiFetch(`${base}/runs/run-d1/decision`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "Idempotency-Key": "risk-before-busy",
          },
          body: JSON.stringify({ action: "accept_risk", acceptedRisks: ["reviewed"] }),
        });
      const original = await request();
      expect(original.status).toBe(200);
      const originalBody = await original.json();

      newerTurnRunning = true;
      const replay = await request();
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(originalBody);
    });
  });

  it("post-terminal audit appends keep the seq cursor strictly monotonic (SSE resume safety)", async () => {
    const { daemon, record } = fakeDaemon();
    record.state = "succeeded";
    writeFileSync(
      join(record.runDir as string, "arbitration", "decision.yaml"),
      "winner: a01\nfacts:\n  lifecycle: succeeded\n  review: blocked\n  checks: not_configured\n  noChanges: false\n  reason: review_blocked\nfinal_verify:\n  attempted: true\n  applied_cleanly: true\n  gates_passed: true\n",
    );
    await withDaemonServer(daemon, async (base) => {
      const before = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as { lastSeq: number };
      const decide = await apiFetch(`${base}/runs/run-d1/decision`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "decision-risk-2" },
        body: JSON.stringify({ action: "accept_risk", acceptedRisks: ["r"] }),
      });
      expect(decide.status).toBe(200);
      const after = (await (
        await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as { lastSeq: number; operatorDecision?: { action: string } | null };
      // The control.applied audit event appended to the terminal run must advance
      // the durable cursor (a collision would break Last-Event-ID resume).
      expect(after.lastSeq).toBeGreaterThan(before.lastSeq);
      // ...and the persisted operator decision is server-projected for UIs.
      expect(after.operatorDecision?.action).toBe("accept_risk");
    });
  });

  it("rerun_with_feedback enqueues a follow-up run carrying the operator feedback", async () => {
    const { daemon, record } = fakeDaemon();
    record.state = "succeeded";
    record.params = {
      ...(record.params as Record<string, unknown>),
      retryOf: "run-original",
      protectedPathApprovals: [{ path: "packages/**/*.test.ts", reason: "source-run only" }],
    };
    writeFileSync(
      join(record.runDir as string, "arbitration", "decision.yaml"),
      "winner: a01\nfacts:\n  lifecycle: succeeded\n  review: blocked\n  checks: not_configured\n  noChanges: false\n  reason: review_blocked\nfinal_verify:\n  attempted: true\n  applied_cleanly: true\n  gates_passed: true\n",
    );
    let enqueued: Record<string, unknown> | undefined;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown, options) {
        enqueued = params as Record<string, unknown>;
        expect(options).toMatchObject({
          idempotencyKey: "decision-rerun-1",
          operation: "run.decision.rerun",
        });
        return daemon.enqueue(params, options);
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const res = await apiFetch(`${base}/runs/run-d1/decision`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "decision-rerun-1" },
        body: JSON.stringify({
          action: "rerun_with_feedback",
          feedback: "Narrow the diff to src/auth only.",
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; newRunId?: string };
      expect(body.status).toBe("requeued");
      expect(body.newRunId).toBeTruthy();
      expect(String(enqueued?.["prompt"])).toContain("Narrow the diff to src/auth only.");
      expect(enqueued?.["parentRunId"]).toBe("run-d1");
      expect(enqueued).not.toHaveProperty("retryOf");
      expect(enqueued).not.toHaveProperty("protectedPathApprovals");
    });
  });

  it("rerun_with_feedback of a run whose request set a deadline is refused, typed, even with no record left", async () => {
    const { daemon, record } = fakeDaemon();
    record.state = "succeeded";
    record.params = {
      ...(record.params as Record<string, unknown>),
      deadline: { at: "2026-01-01T00:00:00.000Z" },
    };
    let enqueued = 0;
    // No runDeadline at all: the request's own field decides (fail closed).
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown, options) {
        enqueued += 1;
        return daemon.enqueue(params, options);
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const res = await apiFetch(`${base}/runs/run-d1/decision`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "decision-rerun-dl" },
        body: JSON.stringify({ action: "rerun_with_feedback", feedback: "Again." }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: "run_deadline_replay_refused",
        retryable: false,
      });
      expect(enqueued).toBe(0);
    });
  });

  function concurrentDecisionRerunFixture() {
    const { daemon, record } = fakeDaemon();
    record.state = "succeeded";
    record.params = {
      ...(record.params as Record<string, unknown>),
      threadId: "th-decision-concurrent",
      turnId: "tn-source",
    };

    type TurnIdempotency = { key: string; client: string; request: unknown };
    const turns = new Map<string, { turn: { id: string }; request: string }>();
    const jobs = new Map<string, DaemonRunRecord>();
    let createTurnCalls = 0;
    let enqueueCalls = 0;
    let signalFirstEnqueue!: () => void;
    const firstEnqueueEntered = new Promise<void>((resolve) => {
      signalFirstEnqueue = resolve;
    });
    let signalConcurrentRequest!: () => void;
    const concurrentRequestObserved = new Promise<void>((resolve) => {
      signalConcurrentRequest = resolve;
    });
    let releaseFirstEnqueue!: () => void;
    const firstEnqueueHold = new Promise<void>((resolve) => {
      releaseFirstEnqueue = resolve;
    });
    let firstAccepted = false;

    const turnKey = (threadId: string, idempotency: TurnIdempotency): string =>
      `${threadId}:${idempotency.client}:${idempotency.key}`;
    const findTurn = (threadId: string, idempotency: TurnIdempotency) => {
      const prior = turns.get(turnKey(threadId, idempotency));
      if (!prior) return null;
      if (prior.request !== JSON.stringify(idempotency.request)) {
        throw Object.assign(
          new Error("idempotency key was already used with a different request"),
          {
            code: "idempotency_conflict",
            status: 409,
          },
        );
      }
      return prior.turn;
    };

    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted(_params, options) {
        return jobs.get(options.idempotencyKey) ?? null;
      },
      async enqueue(params, options) {
        enqueueCalls += 1;
        const key = String(options?.idempotencyKey ?? "");
        const prior = jobs.get(key);
        if (prior) return { id: prior.id, state: prior.state, reused: true };
        const ordinal = jobs.size + 1;
        const job: DaemonRunRecord = {
          id: `job-decision-followup-${ordinal}`,
          state: "running",
          runId: `run-decision-followup-${ordinal}`,
          taskId: `task-decision-followup-${ordinal}`,
          runDir: record.runDir,
          params,
        };
        jobs.set(key, job);
        if (!firstAccepted) {
          firstAccepted = true;
          signalFirstEnqueue();
          await firstEnqueueHold;
        }
        return { id: job.id, state: job.state, reused: false };
      },
      async status(id) {
        if (id === record.id) return record;
        const job = [...jobs.values()].find((candidate) => candidate.id === id);
        if (!job) throw new Error(`missing job ${id}`);
        return job;
      },
      async list() {
        if (firstAccepted) signalConcurrentRequest();
        return [record, ...jobs.values()];
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      findThreadTurnByIdempotency: async (threadId, idempotency) => findTurn(threadId, idempotency),
      createThreadTurn: async (threadId, _prompt, options) => {
        const idempotency = options.idempotency as TurnIdempotency;
        const existing = findTurn(threadId, idempotency);
        if (existing) return existing;
        createTurnCalls += 1;
        const turn = { id: `tn-decision-followup-${createTurnCalls}` };
        turns.set(turnKey(threadId, idempotency), {
          turn,
          request: JSON.stringify(idempotency.request),
        });
        return turn;
      },
    };
    return {
      daemon: wrapped,
      services,
      firstEnqueueEntered,
      concurrentRequestObserved,
      releaseFirstEnqueue,
      turnCount: () => turns.size,
      jobCount: () => jobs.size,
      createTurnCalls: () => createTurnCalls,
      enqueueCalls: () => enqueueCalls,
    };
  }

  it("rerun_with_feedback replays the same durable turn and run while its first request is active", async () => {
    const fixture = concurrentDecisionRerunFixture();
    await withDaemonServer(
      fixture.daemon,
      async (base) => {
        const request = () =>
          apiFetch(`${base}/runs/run-d1/decision`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "Idempotency-Key": "decision-concurrent-same",
            },
            body: JSON.stringify({
              action: "rerun_with_feedback",
              feedback: "Keep the repair focused.",
            }),
          });
        const first = request();
        await fixture.firstEnqueueEntered;
        const replay = request();
        await fixture.concurrentRequestObserved;
        fixture.releaseFirstEnqueue();
        const responses = await Promise.all([first, replay]);
        expect(responses.map((response) => response.status)).toEqual([200, 200]);
        const bodies = await Promise.all(
          responses.map((response) => response.json() as Promise<{ newRunId?: string }>),
        );
        expect(bodies.map((body) => body.newRunId)).toEqual([
          "run-decision-followup-1",
          "run-decision-followup-1",
        ]);
        expect(fixture.turnCount()).toBe(1);
        expect(fixture.jobCount()).toBe(1);
        expect(fixture.createTurnCalls()).toBe(1);
        expect(fixture.enqueueCalls()).toBe(2);
        const audit = readFileSync(
          (await fixture.daemon.status("job-d1")).runDir + "/events.jsonl",
          "utf8",
        )
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { type?: string; payload?: { decision?: string } })
          .filter(
            (event) =>
              event.type === "control.applied" && event.payload?.decision === "rerun_with_feedback",
          );
        expect(audit).toHaveLength(1);
      },
      undefined,
      fixture.services,
    );
  });

  it("rerun_with_feedback refuses a distinct concurrent key before creating a sibling turn", async () => {
    const fixture = concurrentDecisionRerunFixture();
    await withDaemonServer(
      fixture.daemon,
      async (base) => {
        const first = apiFetch(`${base}/runs/run-d1/decision`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "Idempotency-Key": "decision-concurrent-first",
          },
          body: JSON.stringify({
            action: "rerun_with_feedback",
            feedback: "Apply the first repair.",
          }),
        });
        await fixture.firstEnqueueEntered;
        const sibling = apiFetch(`${base}/runs/run-d1/decision`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "Idempotency-Key": "decision-concurrent-distinct",
          },
          body: JSON.stringify({
            action: "rerun_with_feedback",
            feedback: "Apply a different repair.",
          }),
        });
        await fixture.concurrentRequestObserved;
        fixture.releaseFirstEnqueue();
        const [firstResponse, siblingResponse] = await Promise.all([first, sibling]);
        expect(firstResponse.status).toBe(200);
        expect(siblingResponse.status).toBe(409);
        expect(await siblingResponse.json()).toMatchObject({
          code: "thread_busy",
          retryable: false,
        });
        expect(fixture.turnCount()).toBe(1);
        expect(fixture.jobCount()).toBe(1);
        expect(fixture.createTurnCalls()).toBe(1);
        expect(fixture.enqueueCalls()).toBe(1);
      },
      undefined,
      fixture.services,
    );
  });

  it("rerun_with_feedback preserves one typed enqueue refusal across HTTP and the durable turn", async () => {
    const { daemon, record } = fakeDaemon();
    record.state = "succeeded";
    record.params = {
      ...(record.params as Record<string, unknown>),
      threadId: "th-decision",
      turnId: "tn-source",
    };
    writeFileSync(
      join(record.runDir as string, "arbitration", "decision.yaml"),
      "winner: a01\nfacts:\n  lifecycle: succeeded\n  review: blocked\n  checks: not_configured\n  noChanges: false\n  reason: review_blocked\nfinal_verify:\n  attempted: true\n  applied_cleanly: true\n  gates_passed: true\n",
    );
    const refusing: DaemonFacadeClient = {
      ...daemon,
      async enqueue() {
        throw Object.assign(new Error("the selected harness is unavailable"), {
          status: 503,
          code: "harness_unavailable",
          requiredActions: ["Refresh Accounts and retry"],
          context: { harness: "claude" },
        });
      },
    };
    let durable: Record<string, unknown> | null = null;
    const services: DaemonControlApiOptions["services"] = {
      findThreadTurnByIdempotency: async () => null,
      createThreadTurn: async () => ({ id: "tn-decision" }),
      setTurnEnqueueError: (_turnId, problem) => {
        durable = problem as unknown as Record<string, unknown>;
      },
    };
    await withDaemonServer(
      refusing,
      async (base) => {
        const response = await apiFetch(`${base}/runs/run-d1/decision`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "Idempotency-Key": "decision-rerun-refused",
          },
          body: JSON.stringify({ action: "rerun_with_feedback", feedback: "Try once more." }),
        });
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({
          code: "harness_unavailable",
          retryable: false,
          requiredActions: ["Refresh Accounts and retry"],
          context: {
            harness: "claude",
            threadId: "th-decision",
            turnId: "tn-decision",
          },
        });
        expect(durable).toMatchObject({
          code: "harness_unavailable",
          retryable: false,
          required_actions: ["Refresh Accounts and retry"],
          context: { harness: "claude" },
        });
      },
      undefined,
      services,
    );
  });

  it("rerun_with_feedback projects a pre-start terminal refusal instead of a job id as newRunId", async () => {
    const { daemon, record } = fakeDaemon();
    record.state = "succeeded";
    record.params = {
      ...(record.params as Record<string, unknown>),
      threadId: "th-decision-terminal",
      turnId: "tn-source",
    };
    writeFileSync(
      join(record.runDir as string, "arbitration", "decision.yaml"),
      "winner: a01\nfacts:\n  lifecycle: succeeded\n  review: blocked\n  checks: not_configured\n  noChanges: false\n  reason: review_blocked\nfinal_verify:\n  attempted: true\n  applied_cleanly: true\n  gates_passed: true\n",
    );
    const refusing: DaemonFacadeClient = {
      ...daemon,
      async enqueue() {
        return { id: "job-decision-terminal", state: "queued" };
      },
      async status(id: string) {
        if (id === record.id) return record;
        return {
          id: "job-decision-terminal",
          state: "failed",
          error: "Git is unavailable on this execution location",
          errorCode: "git_unavailable",
          errorStatus: 409,
          errorRetryable: true,
          errorRequiredActions: ["Install Git"],
          errorContext: { capability: "git" },
        };
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      findThreadTurnByIdempotency: async () => null,
      createThreadTurn: async () => ({ id: "tn-decision-terminal" }),
    };
    await withDaemonServer(
      refusing,
      async (base) => {
        const response = await apiFetch(`${base}/runs/run-d1/decision`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "Idempotency-Key": "decision-rerun-terminal",
          },
          body: JSON.stringify({ action: "rerun_with_feedback", feedback: "Retry after Git." }),
        });
        expect(response.status).toBe(409);
        const problem = (await response.json()) as Record<string, unknown>;
        expect(problem).toMatchObject({
          code: "git_unavailable",
          retryable: true,
          requiredActions: ["Install Git"],
          context: {
            capability: "git",
            jobId: "job-decision-terminal",
            state: "failed",
            threadId: "th-decision-terminal",
            turnId: "tn-decision-terminal",
          },
        });
        expect(problem).not.toHaveProperty("newRunId");
      },
      undefined,
      services,
    );
  });

  it("rerun_with_feedback keeps the source's task group and answers its receipt", async () => {
    const { daemon, record } = fakeDaemon();
    const group = "11111111-1111-4111-8111-111111111111";
    const store = "22222222-2222-4222-8222-222222222222";
    record.state = "succeeded";
    record.params = { ...(record.params as Record<string, unknown>), taskGroupId: group };
    writeFileSync(
      join(record.runDir as string, "arbitration", "decision.yaml"),
      "winner: a01\nfacts:\n  lifecycle: succeeded\n  review: blocked\n  checks: not_configured\n  noChanges: false\n  reason: review_blocked\nfinal_verify:\n  attempted: true\n  applied_cleanly: true\n  gates_passed: true\n",
    );
    let enqueued: Record<string, unknown> | undefined;
    let refusedBeforeRun = false;
    const tagged: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params: unknown) {
        enqueued = params as Record<string, unknown>;
        return { id: "job-rerun", state: "queued" };
      },
      async status(id: string) {
        if (id === record.id) return record;
        return refusedBeforeRun
          ? {
              id: "job-rerun",
              state: "failed",
              error: "Git is unavailable on this execution location",
              errorCode: "git_unavailable",
              errorStatus: 409,
              params: enqueued,
            }
          : {
              id: "job-rerun",
              state: "running",
              runId: "run-rerun",
              runDir: record.runDir,
              params: enqueued,
            };
      },
    };
    for (const [storeId, refused] of [
      [undefined, false],
      [() => store, false],
      [() => store, true],
    ] as const) {
      enqueued = undefined;
      refusedBeforeRun = refused;
      const server = new DaemonControlApiServer({
        ...readyIdentity,
        token,
        daemon: tagged,
        pollMs: 5,
        ...(storeId ? { storeId } : {}),
      });
      const { host, port } = await server.start();
      try {
        const res = await apiFetch(`http://${host}:${port}/runs/run-d1/decision`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "Idempotency-Key": `decision-rerun-group-${storeId ? "store" : "none"}-${refused}`,
          },
          body: JSON.stringify({ action: "rerun_with_feedback", feedback: "Keep the group." }),
        });
        const body = (await res.json()) as Record<string, unknown>;
        if (!storeId) {
          // Without the store identity the inherited group is refused before acceptance.
          expect(res.status).toBe(503);
          expect(body).toMatchObject({ code: "store_identity_unavailable", retryable: true });
          expect(enqueued).toBeUndefined();
          continue;
        }
        if (refused) {
          // A refusal before the run binds still names the accepted job and its group.
          expect(res.status).toBe(409);
          expect(body).toMatchObject({
            code: "git_unavailable",
            context: { jobId: "job-rerun", taskGroupId: group, storeId: store },
          });
          continue;
        }
        expect(res.status).toBe(200);
        expect(body).toMatchObject({
          status: "requeued",
          newRunId: "run-rerun",
          newJobId: "job-rerun",
          taskGroupId: group,
          storeId: store,
        });
        expect(enqueued?.["taskGroupId"]).toBe(group);
      } finally {
        await server.stop();
      }
    }
  });

  it("rerun_with_feedback names an ordinary successor's store only for a request that opted in", async () => {
    const { daemon, record } = fakeDaemon();
    const store = "22222222-2222-4222-8222-222222222222";
    record.state = "succeeded";
    writeFileSync(
      join(record.runDir as string, "arbitration", "decision.yaml"),
      "winner: a01\nfacts:\n  lifecycle: succeeded\n  review: blocked\n  checks: not_configured\n  noChanges: false\n  reason: review_blocked\nfinal_verify:\n  attempted: true\n  applied_cleanly: true\n  gates_passed: true\n",
    );
    const successor: DaemonFacadeClient = {
      ...daemon,
      async enqueue() {
        return { id: "job-rerun", state: "queued" };
      },
      async status(id: string) {
        return id === record.id
          ? record
          : { id, state: "running", runId: "run-rerun", runDir: record.runDir };
      },
    };
    const server = new DaemonControlApiServer({
      ...readyIdentity,
      token,
      daemon: successor,
      pollMs: 5,
      storeId: () => store,
    });
    const { host, port } = await server.start();
    try {
      for (const optIn of [false, true]) {
        const res = await apiFetch(`http://${host}:${port}/runs/run-d1/decision`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "Idempotency-Key": `decision-rerun-${optIn}`,
            ...(optIn ? { [CONTROL_STORE_IDENTITY_HEADER]: "1" } : {}),
          },
          body: JSON.stringify({ action: "rerun_with_feedback", feedback: "Name the store." }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body).toMatchObject({ status: "requeued", newJobId: "job-rerun" });
        expect(body["storeId"]).toBe(optIn ? store : undefined);
        expect(body).not.toHaveProperty("taskGroupId");
      }
    } finally {
      await server.stop();
    }
  });

  it("POST /runs replays a durable command before mutable preflight changes", async () => {
    const { daemon, record } = fakeDaemon();
    let accepted = false;
    let enqueueCalls = 0;
    let preflightCalls = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted(params, options) {
        expect(options.idempotencyRequest).toEqual(params);
        return accepted ? record : null;
      },
      async enqueue() {
        accepted = true;
        enqueueCalls += 1;
        return { id: record.id, state: "queued", reused: false };
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const request = () =>
          apiFetch(`${base}/runs`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "Idempotency-Key": "run-preflight-replay",
            },
            body: startAgentBody(),
          });
        expect((await request()).status).toBe(200);
        expect((await request()).status).toBe(200);
        expect(preflightCalls).toBe(1);
        expect(enqueueCalls).toBe(1);
      },
      undefined,
      {
        preflightRunRequirements: async () => {
          preflightCalls += 1;
          if (preflightCalls > 1) {
            throw Object.assign(new Error("Git became unavailable"), {
              status: 503,
              code: "git_unavailable",
            });
          }
        },
      },
    );
  });

  it("POST /runs returns a command accepted concurrently while mutable preflight fails", async () => {
    const { daemon, record } = fakeDaemon();
    let accepted = false;
    let findCalls = 0;
    let enqueueCalls = 0;
    let enterPreflight!: () => void;
    let failPreflight!: (error: Error) => void;
    const preflightEntered = new Promise<void>((resolve) => {
      enterPreflight = resolve;
    });
    const preflightBarrier = new Promise<void>((_resolve, reject) => {
      failPreflight = reject;
    });
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted(params, options) {
        findCalls += 1;
        expect(options.idempotencyRequest).toEqual(params);
        return accepted ? record : null;
      },
      async enqueue() {
        enqueueCalls += 1;
        throw new Error("the replay path must not enqueue");
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const pending = apiFetch(`${base}/runs`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "Idempotency-Key": "run-preflight-concurrent-accept",
          },
          body: startAgentBody(),
        });
        await preflightEntered;
        accepted = true;
        failPreflight(Object.assign(new Error("Git became unavailable"), { status: 503 }));
        const response = await pending;
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ jobId: record.id, runId: record.runId });
        expect(findCalls).toBe(2);
        expect(enqueueCalls).toBe(0);
      },
      undefined,
      {
        preflightRunRequirements: async () => {
          enterPreflight();
          await preflightBarrier;
        },
      },
    );
  });

  it("POST /runs returns an already accepted historical-access handle before retirement validation", async () => {
    const { daemon, record } = fakeDaemon();
    const historicalBody = {
      prompt: "historical pending start",
      mode: "agent",
      scope: { kind: "project", root: record.runDir },
      access: "external_sandbox_full",
    };
    let findCalls = 0;
    let enqueueCalls = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted(params, options) {
        findCalls += 1;
        expect(params).toMatchObject({ access: "external_sandbox_full" });
        expect(options).toMatchObject({
          idempotencyKey: "historical-start-accepted",
          idempotencyRequest: expect.objectContaining({ access: "external_sandbox_full" }),
        });
        return record;
      },
      async enqueue() {
        enqueueCalls += 1;
        throw new Error("an accepted replay must not enqueue");
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const response = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "Idempotency-Key": "historical-start-accepted",
        },
        body: JSON.stringify(historicalBody),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ jobId: record.id, runId: record.runId });
      expect(findCalls).toBe(1);
      expect(enqueueCalls).toBe(0);
    });
  });

  it("POST /runs returns an accepted auxiliary-root handle before checking the directory again", async () => {
    const { daemon, record } = fakeDaemon();
    const cache = mkdtempSync(join(tmpdir(), "claudexor-aux-replay-"));
    rmSync(cache, { recursive: true, force: true });
    const body = {
      prompt: "bootstrap",
      mode: "agent",
      scope: { kind: "project", root: record.runDir },
      access: "workspace_write",
      execution: { auxiliaryWritableRoots: [cache] },
    };
    let found: "accepted" | "absent" = "accepted";
    let findCalls = 0;
    let enqueueCalls = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted(params) {
        findCalls += 1;
        expect(params).toMatchObject({ execution: { auxiliaryWritableRoots: [cache] } });
        return found === "accepted" ? record : null;
      },
      async enqueue() {
        enqueueCalls += 1;
        throw new Error("neither a replay nor a refused path may enqueue");
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const post = () =>
        apiFetch(`${base}/runs`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "aux-root-start" },
          body: JSON.stringify(body),
        });
      const replay = await post();
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ jobId: record.id, runId: record.runId });
      found = "absent";
      const refused = await post();
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        code: "auxiliary_writable_root_invalid",
        retryable: true,
      });
      expect(findCalls).toBe(3);
      expect(enqueueCalls).toBe(0);
    });
  });

  it("POST /runs refuses an absent historical-access replay only after both durable probes miss", async () => {
    const { daemon, record } = fakeDaemon();
    let findCalls = 0;
    let enqueueCalls = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted(params) {
        findCalls += 1;
        expect(params).toMatchObject({ access: "external_sandbox_full" });
        return null;
      },
      async enqueue() {
        enqueueCalls += 1;
        throw new Error("a retired access request must not enqueue");
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const response = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "Idempotency-Key": "historical-start-absent",
        },
        body: JSON.stringify({
          prompt: "historical pending start",
          mode: "agent",
          scope: { kind: "project", root: record.runDir },
          access: "external_sandbox_full",
        }),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: "retired_access_profile",
        retryable: false,
      });
      expect(findCalls).toBe(2);
      expect(enqueueCalls).toBe(0);
    });
  });

  it("POST /runs keeps a historical replay pending when the race-closing lookup is unreadable", async () => {
    const { daemon, record } = fakeDaemon();
    let findCalls = 0;
    let enqueueCalls = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted(params) {
        findCalls += 1;
        expect(params).toMatchObject({ access: "external_sandbox_full" });
        if (findCalls === 1) return null;
        throw new Error("durable command index unavailable");
      },
      async enqueue() {
        enqueueCalls += 1;
        throw new Error("an unknown replay must not enqueue");
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const response = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "Idempotency-Key": "historical-start-unknown",
        },
        body: JSON.stringify({
          prompt: "historical pending start",
          mode: "agent",
          scope: { kind: "project", root: record.runDir },
          access: "external_sandbox_full",
        }),
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        code: "idempotency_status_unavailable",
        retryable: true,
      });
      expect(findCalls).toBe(2);
      expect(enqueueCalls).toBe(0);
    });
  });

  // The daemon socket transports code/status/retryable; requiredActions do not cross it.
  const unregisteredRootError = (root: string) =>
    Object.assign(new Error(`project is not registered: ${root}`), {
      code: "project_not_registered",
      status: 404,
      retryable: false,
    });

  it("POST /runs answers a typed 404 for an unregistered root and succeeds after POST /projects", async () => {
    const { daemon } = fakeDaemon();
    const root = reapMk(join(tmpdir(), "claudexor-unregistered-root-"));
    const registered = new Set<string>();
    const requireRegistered = (params: unknown) => {
      const scope = (params as { scope?: { kind?: string; root?: string } }).scope;
      if (scope?.kind === "project" && scope.root && !registered.has(scope.root)) {
        throw unregisteredRootError(scope.root);
      }
    };
    let enqueueCalls = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted(params) {
        requireRegistered(params);
        return null;
      },
      async enqueue(params, options) {
        requireRegistered(params);
        enqueueCalls += 1;
        return daemon.enqueue(params, options);
      },
    };
    const now = new Date().toISOString();
    const services: DaemonControlApiOptions["services"] = {
      registerProject: async (input) => {
        registered.add((input as { root: string }).root);
        return {
          schema_version: 2,
          id: "prj-unregistered",
          root,
          created_at: now,
          updated_at: now,
          created: true,
        };
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const start = () =>
          apiFetch(`${base}/runs`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "unregistered-root" },
            body: JSON.stringify({
              prompt: "hello",
              mode: "agent",
              scope: { kind: "project", root },
            }),
          });
        const refused = await start();
        expect(refused.status).toBe(404);
        expect(await refused.json()).toMatchObject({
          code: "project_not_registered",
          retryable: false,
          requiredActions: [expect.stringMatching(/POST \/v2\/projects.*scope\.ephemeral=true/)],
        });
        expect(enqueueCalls).toBe(0);

        const registration = await apiFetch(`${base}/projects`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ root }),
        });
        expect(registration.status).toBe(200);

        const accepted = await start();
        expect(accepted.status).toBe(200);
        expect(await accepted.json()).toMatchObject({ jobId: expect.any(String) });
        expect(enqueueCalls).toBe(1);
      },
      undefined,
      services,
    );
  });

  it("POST /runs answers the same typed 404 when the root is unregistered between lookup and enqueue", async () => {
    const { daemon, record } = fakeDaemon();
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted() {
        return null;
      },
      async enqueue() {
        throw unregisteredRootError(String(record.runDir));
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const response = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "unregistered-race" },
        body: JSON.stringify({
          prompt: "hello",
          mode: "agent",
          scope: { kind: "project", root: record.runDir },
        }),
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        code: "project_not_registered",
        retryable: false,
        requiredActions: [expect.stringMatching(/POST \/v2\/projects/)],
      });
    });
  });

  it("Exact Retry answers a typed 404, not the custody 503, when the source root is unregistered", async () => {
    const { daemon, record } = fakeDaemon();
    record.state = "succeeded";
    let enqueueCalls = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted() {
        throw unregisteredRootError(String(record.runDir));
      },
      async enqueue() {
        enqueueCalls += 1;
        throw new Error("an unregistered retry must not enqueue");
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const response = await apiFetch(`${base}/runs/run-d1/retry`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "unregistered-retry" },
        body: "{}",
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        code: "project_not_registered",
        retryable: false,
        requiredActions: [expect.stringMatching(/POST \/v2\/projects/)],
      });
      expect(enqueueCalls).toBe(0);
    });
  });

  it.each([undefined, false, true])(
    "preserves recorded review=%s through Retry, Run Again and decision rerun",
    async (review) => {
      const { daemon, record } = fakeDaemon();
      if (review !== undefined) record.params = { ...(record.params as object), review };
      let enqueued: Record<string, unknown> | undefined;
      const wrapped: DaemonFacadeClient = {
        ...daemon,
        async enqueue(params, options) {
          enqueued = params as Record<string, unknown>;
          return daemon.enqueue(params, options);
        },
      };
      await withDaemonServer(wrapped, async (base) => {
        const headers = {
          authorization: `Bearer ${token}`,
          "Idempotency-Key": `review-retry-${String(review)}`,
        };
        const retried = await apiFetch(`${base}/runs/run-d1/retry`, {
          method: "POST",
          headers,
          body: "{}",
        });
        expect(retried.status).toBe(200);
        expect(enqueued?.["review"]).toBe(review ?? true);
        const again = await apiFetch(`${base}/runs/run-d1/run-again`, { headers });
        expect(again.status).toBe(200);
        expect(((await again.json()) as { request: { review: boolean } }).request.review).toBe(
          review ?? true,
        );
        const rerun = await apiFetch(`${base}/runs/run-d1/decision`, {
          method: "POST",
          headers: { ...headers, "Idempotency-Key": `review-feedback-${String(review)}` },
          body: JSON.stringify({ action: "rerun_with_feedback", feedback: "Complete the work." }),
        });
        expect(rerun.status).toBe(200);
        expect(enqueued?.["review"]).toBe(review ?? true);
        if (review === undefined) expect(record.params).not.toHaveProperty("review");
      });
    },
  );

  it("Exact Retry creates a fresh idempotent command linked to the immutable source request", async () => {
    const { daemon, record } = fakeDaemon();
    let enqueued: Record<string, unknown> | undefined;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params, options) {
        enqueued = params as Record<string, unknown>;
        expect(options).toMatchObject({
          idempotencyKey: "exact-retry-1",
          operation: "run.retry",
          idempotencyRequest: { retryOf: "run-d1" },
        });
        return daemon.enqueue(params, options);
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const response = await apiFetch(`${base}/runs/run-d1/retry`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "exact-retry-1" },
        body: "{}",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ retryOf: "run-d1", jobId: "job-d1" });
      expect(enqueued).toMatchObject({
        prompt: "hello",
        parentRunId: "run-d1",
        retryOf: "run-d1",
      });
      expect(record.params).not.toHaveProperty("retryOf");
    });
  });

  it("Exact Retry replays its durable command before mutable preflight changes", async () => {
    const { daemon, record } = fakeDaemon();
    const retryRecord: DaemonRunRecord = {
      id: "job-retry-preflight",
      state: "running",
      runId: "run-retry-preflight",
      taskId: "task-retry-preflight",
      runDir: record.runDir,
      params: undefined,
    };
    let accepted = false;
    let enqueueCalls = 0;
    let preflightCalls = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted(_params, options) {
        expect(options).toMatchObject({
          idempotencyKey: "exact-preflight-replay",
          operation: "run.retry",
          idempotencyRequest: { retryOf: "run-d1" },
        });
        return accepted ? retryRecord : null;
      },
      async enqueue(params) {
        accepted = true;
        enqueueCalls += 1;
        retryRecord.params = params;
        return { id: retryRecord.id, state: "queued", reused: false };
      },
      async status(id) {
        if (id === record.id) return record;
        if (id === retryRecord.id) return retryRecord;
        throw new Error(`missing ${id}`);
      },
      async list() {
        return [record, ...(accepted ? [retryRecord] : [])];
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const request = () =>
          apiFetch(`${base}/runs/run-d1/retry`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "Idempotency-Key": "exact-preflight-replay",
            },
            body: "{}",
          });
        expect((await request()).status).toBe(200);
        expect((await request()).status).toBe(200);
        expect(preflightCalls).toBe(1);
        expect(enqueueCalls).toBe(1);
      },
      undefined,
      {
        preflightRunRequirements: async () => {
          preflightCalls += 1;
          if (preflightCalls > 1) {
            throw Object.assign(new Error("Git became unavailable"), {
              status: 503,
              code: "git_unavailable",
            });
          }
        },
      },
    );
  });

  it("Exact Retry preserves accepted handles when run-start observation fails", async () => {
    const { daemon, record } = fakeDaemon();
    record.params = {
      ...(record.params as Record<string, unknown>),
      threadId: "th-retry-observation",
      turnId: "tn-source",
    };
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted() {
        return null;
      },
      async enqueue() {
        return { id: "job-retry-accepted", state: "queued", reused: false };
      },
      async status(id) {
        if (id === record.id) return record;
        throw new Error("daemon status connection lost");
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      findThreadTurnByIdempotency: async () => null,
      createThreadTurn: async () => ({ id: "tn-retry-accepted" }),
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const response = await apiFetch(`${base}/runs/run-d1/retry`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "Idempotency-Key": "exact-observation-failure",
          },
          body: "{}",
        });
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({
          context: {
            jobId: "job-retry-accepted",
            retryOf: "run-d1",
            threadId: "th-retry-observation",
            turnId: "tn-retry-accepted",
          },
        });
      },
      undefined,
      services,
    );
  });

  it("Exact Retry replays the same durable turn, job, and run while its first request is active", async () => {
    const fixture = concurrentDecisionRerunFixture();
    await withDaemonServer(
      fixture.daemon,
      async (base) => {
        const request = () =>
          apiFetch(`${base}/runs/run-d1/retry`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "Idempotency-Key": "exact-retry-concurrent-same",
            },
            body: "{}",
          });
        const first = request();
        await fixture.firstEnqueueEntered;
        const replay = request();
        await fixture.concurrentRequestObserved;
        fixture.releaseFirstEnqueue();
        const responses = await Promise.all([first, replay]);
        expect(responses.map((response) => response.status)).toEqual([200, 200]);
        const bodies = await Promise.all(
          responses.map(
            (response) =>
              response.json() as Promise<{ jobId: string; runId: string; turnId: string }>,
          ),
        );
        expect(bodies).toEqual([
          {
            retryOf: "run-d1",
            jobId: "job-decision-followup-1",
            runId: "run-decision-followup-1",
            turnId: "tn-decision-followup-1",
            state: "running",
          },
          {
            retryOf: "run-d1",
            jobId: "job-decision-followup-1",
            runId: "run-decision-followup-1",
            turnId: "tn-decision-followup-1",
            state: "running",
          },
        ]);
        expect(fixture.turnCount()).toBe(1);
        expect(fixture.jobCount()).toBe(1);
        expect(fixture.createTurnCalls()).toBe(1);
        expect(fixture.enqueueCalls()).toBe(1);
      },
      undefined,
      fixture.services,
    );
  });

  it("Exact Retry refuses a distinct concurrent key before creating a sibling turn", async () => {
    const fixture = concurrentDecisionRerunFixture();
    await withDaemonServer(
      fixture.daemon,
      async (base) => {
        const first = apiFetch(`${base}/runs/run-d1/retry`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "Idempotency-Key": "exact-retry-concurrent-first",
          },
          body: "{}",
        });
        await fixture.firstEnqueueEntered;
        const sibling = apiFetch(`${base}/runs/run-d1/retry`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "Idempotency-Key": "exact-retry-concurrent-distinct",
          },
          body: "{}",
        });
        await fixture.concurrentRequestObserved;
        fixture.releaseFirstEnqueue();
        const [firstResponse, siblingResponse] = await Promise.all([first, sibling]);
        expect(firstResponse.status).toBe(200);
        expect(siblingResponse.status).toBe(409);
        expect(await siblingResponse.json()).toMatchObject({
          code: "thread_busy",
          retryable: false,
        });
        expect(fixture.turnCount()).toBe(1);
        expect(fixture.jobCount()).toBe(1);
        expect(fixture.createTurnCalls()).toBe(1);
        expect(fixture.enqueueCalls()).toBe(1);
      },
      undefined,
      fixture.services,
    );
  });

  it("Exact Retry preserves one typed enqueue refusal across HTTP and the durable turn", async () => {
    const { daemon, record } = fakeDaemon();
    record.params = {
      ...(record.params as Record<string, unknown>),
      threadId: "th-retry",
      turnId: "tn-source",
    };
    const refusing: DaemonFacadeClient = {
      ...daemon,
      async enqueue() {
        throw Object.assign(new Error("workspace recovery is required"), {
          status: 409,
          code: "journal_recovery_required",
          requiredActions: ["Inspect recovery state"],
          context: { recoveryId: "recovery-1" },
        });
      },
    };
    let durable: Record<string, unknown> | null = null;
    const services: DaemonControlApiOptions["services"] = {
      findThreadTurnByIdempotency: async () => null,
      createThreadTurn: async () => ({ id: "tn-retry-enqueue" }),
      setTurnEnqueueError: (_turnId, problem) => {
        durable = problem as unknown as Record<string, unknown>;
      },
    };
    await withDaemonServer(
      refusing,
      async (base) => {
        const response = await apiFetch(`${base}/runs/run-d1/retry`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "Idempotency-Key": "exact-retry-enqueue-refused",
          },
          body: "{}",
        });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          code: "journal_recovery_required",
          retryable: false,
          requiredActions: ["Inspect recovery state"],
          context: {
            recoveryId: "recovery-1",
            threadId: "th-retry",
            turnId: "tn-retry-enqueue",
          },
        });
        expect(durable).toMatchObject({
          code: "journal_recovery_required",
          retryable: false,
          required_actions: ["Inspect recovery state"],
          context: { recoveryId: "recovery-1" },
        });
      },
      undefined,
      services,
    );
  });

  it("Exact Retry projects a pre-start terminal as its typed refusal, not a 202 handle", async () => {
    const { daemon, record } = fakeDaemon();
    // The replay is queued, but the job dies BEFORE it binds a run: the trust
    // gate refuses with a typed 403. A 202 durable handle here would promise a
    // run that never appears (and `claudexor retry` would exit 0 on it).
    const refusing: DaemonFacadeClient = {
      ...daemon,
      async enqueue() {
        return { id: "job-retry-refused", state: "queued" };
      },
      async status(id: string) {
        if (id === record.id) return record;
        return {
          id: "job-retry-refused",
          state: "failed",
          error: "full access is required for this project",
          errorCode: "trust_full_access_required",
          errorStatus: 403,
          errorRetryable: true,
          errorRequiredActions: ["Grant Full access"],
          errorContext: { access: "full" },
        };
      },
    };
    await withDaemonServer(refusing, async (base) => {
      const response = await apiFetch(`${base}/runs/run-d1/retry`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "refused-retry" },
        body: "{}",
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "trust_full_access_required",
        message: "full access is required for this project",
        retryable: true,
        requiredActions: ["Grant Full access"],
        // The retry's own identity rides as bounded context, so a client knows
        // WHICH replay was refused.
        context: {
          access: "full",
          jobId: "job-retry-refused",
          state: "failed",
          retryOf: "run-d1",
        },
      });
    });
  });

  it("Exact Retry fails an UNTYPED pre-start terminal as 500, not a 202 handle", async () => {
    const { daemon, record } = fakeDaemon();
    // No errorCode and no errorStatus: an infra terminal (cancelled/killed
    // before a run bound) that proves nothing about retryability. It still
    // never binds a run, so a 202 durable handle would be a lie; without a
    // typed refusal to key a status on, it is the generic 500 that POST /runs
    // already returns for the same record.
    const untyped: DaemonFacadeClient = {
      ...daemon,
      async enqueue() {
        return { id: "job-retry-untyped", state: "queued" };
      },
      async status(id: string) {
        if (id === record.id) return record;
        return {
          id: "job-retry-untyped",
          state: "cancelled",
          error: "job was cancelled before it bound a run",
        };
      },
    };
    await withDaemonServer(untyped, async (base) => {
      const response = await apiFetch(`${base}/runs/run-d1/retry`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "untyped-retry" },
        body: "{}",
      });
      expect(response.status).toBe(500);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        // No typed refusal code to serve, so the problem projection's generic
        // status code stands in — the retry never claims a product taxonomy it
        // was not given.
        code: "http_500",
        message: "job was cancelled before it bound a run",
        context: { jobId: "job-retry-untyped", state: "cancelled", retryOf: "run-d1" },
      });
      // The 202 shape carried `runId: null` as a durable handle. A refusal has
      // no handle at all.
      expect(body).not.toHaveProperty("runId");
    });
  });

  it("Exact Retry of a THREAD turn carries the new turnId into the refusal context", async () => {
    const { daemon, record } = fakeDaemon();
    record.params = {
      ...(record.params as Record<string, unknown>),
      threadId: "th-source",
      turnId: "tn-source",
    };
    // The thread-scoped retry pre-creates its replacement turn BEFORE the
    // enqueue, so the refusal must disclose WHICH turn is now stranded —
    // otherwise the client cannot bind the failure to the turn it just made.
    const refusing: DaemonFacadeClient = {
      ...daemon,
      async enqueue() {
        return { id: "job-retry-thread", state: "queued" };
      },
      async status(id: string) {
        if (id === record.id) return record;
        return {
          id: "job-retry-thread",
          state: "failed",
          error: "journal recovery is required for this project",
          errorCode: "journal_recovery_required",
          errorStatus: 409,
        };
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      findThreadTurnByIdempotency: async () => null,
      createThreadTurn: async () => ({ id: "tn-retry" }),
    };
    await withDaemonServer(
      refusing,
      async (base) => {
        const response = await apiFetch(`${base}/runs/run-d1/retry`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "thread-retry-refused" },
          body: "{}",
        });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          code: "journal_recovery_required",
          message: "journal recovery is required for this project",
          retryable: false,
          context: {
            jobId: "job-retry-thread",
            state: "failed",
            retryOf: "run-d1",
            turnId: "tn-retry",
          },
        });
      },
      undefined,
      services,
    );
  });

  it("QA-035: Exact Retry replays the model+effort frozen in the source contract despite a settings change", async () => {
    const { daemon, record } = fakeDaemon();
    // The source run FROZE its config-derived route into the immutable contract.
    writeFileSync(
      join(record.runDir as string, "context", "task.yaml"),
      [
        "schema_version: 2",
        "task_id: task-d1",
        "created_at: 2026-07-15T00:00:00.000Z",
        "repo:",
        `  root: ${JSON.stringify(record.runDir)}`,
        "  base_ref: HEAD",
        "mode:",
        "  kind: agent",
        "user_intent:",
        "  raw: test run",
        "routing_models:",
        "  codex: gpt-5.3-codex-spark",
        "routing_efforts:",
        "  codex: low",
        "tests:",
        "  commands: []",
        "",
      ].join("\n"),
    );
    // The ORIGINAL request carried no scalar model/effort — it relied on
    // settings that may since have changed. Exact Retry must NOT re-resolve
    // them from current settings.
    record.params = {
      prompt: "hello",
      mode: "agent",
      scope: { kind: "project", root: record.runDir, context: "auto" },
      harnesses: ["codex"],
      routingGoal: "auto",
    };
    let enqueued: Record<string, unknown> | undefined;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params, options) {
        enqueued = params as Record<string, unknown>;
        return daemon.enqueue(params, options);
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const response = await apiFetch(`${base}/runs/run-d1/retry`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "qa035-retry" },
        body: "{}",
      });
      expect(response.status).toBe(200);
      // The retry replays the FROZEN route, not whatever settings say now. Effort
      // is replayed as the per-lane MAP (not a collapsed scalar) so a non-primary
      // lane keeps its own effort (QA-035 completeness).
      expect(enqueued?.["models"]).toMatchObject({ codex: "gpt-5.3-codex-spark" });
      expect(enqueued?.["efforts"]).toMatchObject({ codex: "low" });
    });
  });

  it("QA-035 completeness: Exact Retry replays per-lane frozen efforts for a two-harness pool (non-primary lane keeps its own effort)", async () => {
    const { daemon, record } = fakeDaemon();
    // Two lanes with DIFFERENT frozen efforts; codex is primary. The old scalar
    // collapse replayed only codex's effort and dropped claude's.
    writeFileSync(
      join(record.runDir as string, "context", "task.yaml"),
      [
        "schema_version: 2",
        "task_id: task-d1",
        "created_at: 2026-07-15T00:00:00.000Z",
        "repo:",
        `  root: ${JSON.stringify(record.runDir)}`,
        "  base_ref: HEAD",
        "mode:",
        "  kind: agent",
        "user_intent:",
        "  raw: test run",
        "routing_models: {}",
        "routing_efforts:",
        "  codex: low",
        "  claude: max",
        "tests:",
        "  commands: []",
        "",
      ].join("\n"),
    );
    // Original request relied on (now potentially changed) settings; primary=codex.
    record.params = {
      prompt: "hello",
      mode: "agent",
      scope: { kind: "project", root: record.runDir, context: "auto" },
      harnesses: ["codex", "claude"],
      primaryHarness: "codex",
      routingGoal: "auto",
    };
    let enqueued: Record<string, unknown> | undefined;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params, options) {
        enqueued = params as Record<string, unknown>;
        return daemon.enqueue(params, options);
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const response = await apiFetch(`${base}/runs/run-d1/retry`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "qa035-2lane-retry" },
        body: "{}",
      });
      expect(response.status).toBe(200);
      // BOTH lanes' frozen efforts survive — not just the primary's.
      expect(enqueued?.["efforts"]).toMatchObject({ codex: "low", claude: "max" });
    });
  });

  it("QA-035: Exact Retry replays a frozen pure-Auto route without inventing an explicit pool", async () => {
    const { daemon, record } = fakeDaemon();
    writeFileSync(
      join(record.runDir as string, "context", "task.yaml"),
      [
        "schema_version: 2",
        "task_id: task-d1",
        "created_at: 2026-07-15T00:00:00.000Z",
        "repo:",
        `  root: ${JSON.stringify(record.runDir)}`,
        "  base_ref: HEAD",
        "mode:",
        "  kind: agent",
        "user_intent:",
        "  raw: test run",
        "routing_models:",
        "  codex: auto-model",
        "routing_efforts:",
        "  codex: high",
        "tests:",
        "  commands: []",
        "",
      ].join("\n"),
    );
    record.params = {
      prompt: "hello",
      mode: "agent",
      scope: { kind: "project", root: record.runDir, context: "auto" },
      routingGoal: "auto",
    };
    let enqueued: Record<string, unknown> | undefined;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params, options) {
        enqueued = params as Record<string, unknown>;
        return daemon.enqueue(params, options);
      },
    };

    await withDaemonServer(wrapped, async (base) => {
      const response = await apiFetch(`${base}/runs/run-d1/retry`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "qa035-auto-retry" },
        body: "{}",
      });
      expect(response.status).toBe(200);
      expect(enqueued?.["harnesses"]).toBeUndefined();
      expect(enqueued?.["models"]).toEqual({ codex: "auto-model" });
      expect(enqueued?.["efforts"]).toEqual({ codex: "high" });
    });
  });

  it("Exact Retry restores turn attachments and frozen-plan provenance; Run Again only restores attachments", async () => {
    const { daemon, record } = fakeDaemon();
    const attachmentPath = join(record.runDir as string, "context", "attached.txt");
    writeFileSync(attachmentPath, "attached sentinel");
    record.params = {
      ...(record.params as Record<string, unknown>),
      threadId: "th-source",
      turnId: "tn-source",
      planRunId: "run-plan",
      planRef: {
        runId: "run-plan",
        sha256: "b".repeat(64),
        path: "/tmp/final/plan.md",
      },
    };
    let copiedAttachments: unknown;
    let copiedPlanHash: unknown;
    let copiedPlanOverridden: unknown;
    let enqueued: Record<string, unknown> | undefined;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params, options) {
        enqueued = params as Record<string, unknown>;
        return daemon.enqueue(params, options);
      },
    };
    const services: DaemonControlApiOptions["services"] = {
      threadDetail: async () => ({
        thread: { id: "th-source" },
        sessions: [],
        turns: [
          {
            id: "tn-source",
            plan_hash: "b".repeat(64),
            plan_readiness_overridden: true,
            attachments: [
              {
                resource_id: "res-source",
                kind: "file",
                mime: "text/plain",
                name: "attached.txt",
                sha256: "sha256:fixture",
                size_bytes: 17,
                path: attachmentPath,
              },
            ],
          },
        ],
      }),
      findThreadTurnByIdempotency: async () => null,
      createThreadTurn: async (_id, _prompt, options) => {
        copiedAttachments = options.attachments;
        copiedPlanHash = options.planHash;
        copiedPlanOverridden = options.planOverridden;
        return { id: "tn-retry" };
      },
    };
    await withDaemonServer(
      wrapped,
      async (base) => {
        const retry = await apiFetch(`${base}/runs/run-d1/retry`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "attachment-retry" },
          body: "{}",
        });
        expect(retry.status).toBe(200);
        expect(copiedAttachments).toEqual([{ resourceId: "res-source" }]);
        expect(copiedPlanHash).toBe("b".repeat(64));
        expect(copiedPlanOverridden).toBe(true);
        expect(enqueued?.["attachments"]).toEqual([{ resourceId: "res-source" }]);

        const draft = await apiFetch(`${base}/runs/run-d1/run-again`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(draft.status).toBe(200);
        expect(
          ((await draft.json()) as { request: { attachments?: unknown[] } }).request.attachments,
        ).toEqual([{ resourceId: "res-source" }]);
      },
      undefined,
      services,
    );
  });

  it("Run Again returns an editable request and discloses omitted server-owned bindings", async () => {
    const { daemon, record } = fakeDaemon();
    record.params = {
      ...(record.params as Record<string, unknown>),
      turnId: "tn-old",
      retryOf: "run-d0",
      planRunId: "run-plan",
      planRef: { runId: "run-plan", sha256: "a".repeat(64), path: "/tmp/final/plan.md" },
      threadId: "th-old",
    };
    await withDaemonServer(daemon, async (base) => {
      const response = await apiFetch(`${base}/runs/run-d1/run-again`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        request: Record<string, unknown>;
        accessChoice: { required: boolean };
        differences: Array<{ field: string }>;
      };
      expect(body.request).toMatchObject({ prompt: "hello", mode: "agent" });
      expect(body.accessChoice.required).toBe(false);
      // The draft must be POSTable as-is: POST /runs 400s every one of these
      // (planRef/threadId included — a surviving planRef would replay the
      // frozen-plan reference past the boundary, INV-081).
      expect(body.request).not.toHaveProperty("turnId");
      expect(body.request).not.toHaveProperty("retryOf");
      expect(body.request).not.toHaveProperty("planRunId");
      expect(body.request).not.toHaveProperty("planRef");
      expect(body.request).not.toHaveProperty("threadId");
      expect(body.differences.map((entry) => entry.field)).toEqual([
        "turnId",
        "retryOf",
        "planRunId",
        "planRef",
        "threadId",
      ]);
    });
  });

  it("Run Again drops a source run's absolute deadline; Exact Retry of a run that held one refuses, typed", async () => {
    const { daemon, record } = fakeDaemon();
    record.params = {
      ...(record.params as Record<string, unknown>),
      deadline: { at: "2026-01-01T00:00:00.000Z" },
    };
    const enqueued: Array<Record<string, unknown>> = [];
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params, options) {
        enqueued.push(params as Record<string, unknown>);
        return daemon.enqueue(params, options);
      },
      // The source's durable deadline record (run-deadline/1).
      async runDeadline() {
        return {
          at: "2026-01-01T00:00:00.000Z",
          revision: 0,
          serverNow: "2026-01-01T00:00:00.000Z",
          state: "closed",
          stopGraceSec: 15,
          inheritedFrom: null,
          successorOf: null,
          enforcement: null,
        };
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const draft = await apiFetch(`${base}/runs/run-d1/run-again`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(draft.status).toBe(200);
      const body = (await draft.json()) as {
        request: Record<string, unknown>;
        differences: Array<{ field: string; reason: string }>;
      };
      expect(body.request).not.toHaveProperty("deadline");
      expect(body.differences).toContainEqual(
        expect.objectContaining({ field: "deadline", change: "omitted" }),
      );
      const retry = await apiFetch(`${base}/runs/run-d1/retry`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "deadline-retry" },
        body: "{}",
      });
      // A replay would run it again with no deadline at all: refused, nothing enqueued.
      expect(retry.status).toBe(409);
      expect(await retry.json()).toMatchObject({
        code: "run_deadline_replay_refused",
        retryable: false,
      });
      expect(enqueued).toEqual([]);
    });
  });

  it("Run Again of a Delegate child that inherited a deadline discloses the omitted deadline", async () => {
    const { daemon, record } = fakeDaemon();
    record.params = {
      ...(record.params as Record<string, unknown>),
      delegatedFromRunId: "run-parent",
    };
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async runDeadline() {
        return {
          at: "2026-01-01T00:00:00.000Z",
          revision: 0,
          serverNow: "2026-01-01T00:00:00.000Z",
          state: "closed",
          stopGraceSec: 15,
          inheritedFrom: "job-parent",
          successorOf: null,
          enforcement: null,
        };
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const draft = await apiFetch(`${base}/runs/run-d1/run-again`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(draft.status).toBe(200);
      const body = (await draft.json()) as {
        request: Record<string, unknown>;
        differences: Array<{ field: string; reason: string }>;
      };
      expect(body.request).not.toHaveProperty("deadline");
      expect(body.differences).toContainEqual(
        expect.objectContaining({
          field: "deadline",
          change: "omitted",
          reason: expect.stringContaining("inherited"),
        }),
      );
    });
  });

  it("Run Again of a continuation that took its deadline from the run it continues names that the draft takes it again", async () => {
    const { daemon, record } = fakeDaemon();
    record.params = { ...(record.params as Record<string, unknown>), continueFrom: "run-prev" };
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async runDeadline() {
        return {
          at: "2026-01-01T00:00:00.000Z",
          revision: 0,
          serverNow: "2026-01-01T00:00:00.000Z",
          state: "closed",
          stopGraceSec: 15,
          inheritedFrom: null,
          successorOf: "job-prev",
          enforcement: null,
        };
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const draft = await apiFetch(`${base}/runs/run-d1/run-again`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(draft.status).toBe(200);
      const body = (await draft.json()) as {
        request: Record<string, unknown>;
        differences: Array<{ field: string; reason: string }>;
      };
      expect(body.request).toMatchObject({ continueFrom: "run-prev" });
      expect(body.request).not.toHaveProperty("deadline");
      expect(body.differences).toContainEqual(
        expect.objectContaining({
          field: "deadline",
          change: "omitted",
          reason: expect.stringContaining("the draft still continues run-prev"),
        }),
      );
    });
  });

  it("refuses Exact Retry of retired access and makes Run Again require an active choice", async () => {
    const { daemon, record } = fakeDaemon();
    record.state = "succeeded";
    record.params = {
      ...(record.params as Record<string, unknown>),
      access: "external_sandbox_full",
    };
    let findCalls = 0;
    let enqueueCalls = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted(params, options) {
        findCalls += 1;
        expect(params).toMatchObject({
          access: "external_sandbox_full",
          retryOf: "run-d1",
        });
        expect(options).toMatchObject({
          operation: "run.retry",
          idempotencyRequest: { retryOf: "run-d1" },
        });
        return null;
      },
      async enqueue() {
        enqueueCalls += 1;
        throw new Error("a retired access retry must not enqueue");
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const retry = await apiFetch(`${base}/runs/run-d1/retry`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "retired-retry" },
        body: "{}",
      });
      expect(retry.status).toBe(409);
      await expect(retry.json()).resolves.toMatchObject({
        code: "retired_access_profile",
        retryable: false,
      });

      const runAgain = await apiFetch(`${base}/runs/run-d1/run-again`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(runAgain.status).toBe(200);
      const draft = (await runAgain.json()) as {
        request: Record<string, unknown>;
        accessChoice: { required: boolean };
        differences: Array<{ field: string }>;
      };
      expect(draft.request).not.toHaveProperty("access");
      expect(draft.accessChoice).toEqual({ required: true });
      expect(draft.differences).toContainEqual(
        expect.objectContaining({ field: "access", change: "omitted" }),
      );
      expect(findCalls).toBe(2);
      expect(enqueueCalls).toBe(0);
    });
  });

  it("keeps retired Exact Retry pending when the race-closing lookup is unreadable", async () => {
    const { daemon, record } = fakeDaemon();
    record.state = "succeeded";
    record.params = {
      ...(record.params as Record<string, unknown>),
      access: "external_sandbox_full",
    };
    let findCalls = 0;
    let enqueueCalls = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted(params, options) {
        findCalls += 1;
        expect(params).toMatchObject({ access: "external_sandbox_full", retryOf: "run-d1" });
        expect(options).toMatchObject({
          idempotencyKey: "retired-retry-unknown",
          operation: "run.retry",
          idempotencyRequest: { retryOf: "run-d1" },
        });
        if (findCalls === 1) return null;
        throw new Error("durable command index unavailable");
      },
      async enqueue() {
        enqueueCalls += 1;
        throw new Error("an unknown replay must not enqueue");
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const response = await apiFetch(`${base}/runs/run-d1/retry`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "Idempotency-Key": "retired-retry-unknown",
        },
        body: "{}",
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        code: "idempotency_status_unavailable",
        retryable: true,
      });
      expect(findCalls).toBe(2);
      expect(enqueueCalls).toBe(0);
    });
  });

  it("Exact Retry returns an already accepted historical-access handle before retirement validation", async () => {
    const { daemon, record } = fakeDaemon();
    record.state = "succeeded";
    record.params = {
      ...(record.params as Record<string, unknown>),
      access: "external_sandbox_full",
    };
    const acceptedRetry: DaemonRunRecord = {
      id: "job-retired-retry-accepted",
      state: "running",
      runId: "run-retired-retry-accepted",
      taskId: "task-retired-retry-accepted",
      runDir: record.runDir,
      params: {
        ...(record.params as Record<string, unknown>),
        parentRunId: "run-d1",
        retryOf: "run-d1",
      },
    };
    let findCalls = 0;
    let enqueueCalls = 0;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async findAccepted(params, options) {
        findCalls += 1;
        expect(params).toMatchObject({ access: "external_sandbox_full", retryOf: "run-d1" });
        expect(options).toMatchObject({
          idempotencyKey: "retired-retry-accepted",
          operation: "run.retry",
          idempotencyRequest: { retryOf: "run-d1" },
        });
        return acceptedRetry;
      },
      async enqueue() {
        enqueueCalls += 1;
        throw new Error("an accepted retry replay must not enqueue");
      },
      async status(id) {
        if (id === record.id) return record;
        if (id === acceptedRetry.id) return acceptedRetry;
        throw new Error(`missing ${id}`);
      },
      async list() {
        return [record, acceptedRetry];
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const response = await apiFetch(`${base}/runs/run-d1/retry`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "Idempotency-Key": "retired-retry-accepted",
        },
        body: "{}",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        retryOf: "run-d1",
        jobId: acceptedRetry.id,
        runId: acceptedRetry.runId,
      });
      expect(findCalls).toBe(1);
      expect(enqueueCalls).toBe(0);
    });
  });

  it("refuses retry-style Delegate child replays while Run Again returns an ordinary editable draft", async () => {
    const { daemon, record } = fakeDaemon();
    record.state = "succeeded";
    record.params = {
      ...(record.params as Record<string, unknown>),
      parentRunId: "run-parent",
      delegatedFromRunId: "run-parent",
    };
    writeFileSync(
      join(record.runDir as string, "arbitration", "decision.yaml"),
      "winner: a01\nfacts:\n  lifecycle: succeeded\n  review: blocked\n  checks: not_configured\n  noChanges: false\n  reason: review_blocked\nfinal_verify:\n  attempted: true\n  applied_cleanly: true\n  gates_passed: true\n",
    );
    await withDaemonServer(daemon, async (base) => {
      const retry = await apiFetch(`${base}/runs/run-d1/retry`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "child-retry" },
        body: "{}",
      });
      expect(retry.status).toBe(409);
      await expect(retry.json()).resolves.toMatchObject({
        code: "delegated_child_retry_unavailable",
        retryable: false,
      });

      const decision = await apiFetch(`${base}/runs/run-d1/decision`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "child-decision" },
        body: JSON.stringify({ action: "rerun_with_feedback", feedback: "try again" }),
      });
      expect(decision.status).toBe(409);
      await expect(decision.json()).resolves.toMatchObject({
        code: "delegated_child_rerun_unavailable",
        retryable: false,
      });

      const runAgain = await apiFetch(`${base}/runs/run-d1/run-again`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(runAgain.status).toBe(200);
      const draft = (await runAgain.json()) as {
        request: Record<string, unknown>;
        differences: Array<{ field: string }>;
      };
      expect(draft.request).not.toHaveProperty("parentRunId");
      expect(draft.request).not.toHaveProperty("delegatedFromRunId");
      expect(draft.differences.map((entry) => entry.field)).toEqual([
        "parentRunId",
        "delegatedFromRunId",
      ]);
    });
  });

  it("degrades an invalid persisted mode to an unknown field instead of poisoning the run list", async () => {
    // One malformed job record (e.g. a legacy "daily" mode) must never 500 the
    // whole run list/detail surface forever; the engine still rejects unknown
    // modes loudly at RUN time — this is only the read-side projection.
    const { daemon, record } = fakeDaemon();
    record.params = { prompt: "legacy", mode: "daily" };
    await withDaemonServer(daemon, async (base) => {
      const detail = await apiFetch(`${base}/runs/run-d1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(detail.status).toBe(200);
      const body = (await detail.json()) as { summary: { mode?: string; runId: string } };
      expect(body.summary.mode).toBeUndefined();
      expect(body.summary.runId).toBe("run-d1");
      const list = await apiFetch(`${base}/runs`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(list.status).toBe(200);
    });
  });

  it("lists exact prompts and serves exact patch, text, jsonl and SSE content (INV-146)", async () => {
    const { daemon, record } = fakeDaemon();
    const secret = "sk-" + "a".repeat(24);
    record.params = { prompt: `use ${secret}`, mode: "agent", routingGoal: "auto" };
    const patchText = `diff --git a/.env b/.env\n+OPENAI_API_KEY=${secret}\n`;
    writeFileSync(join(record.runDir as string, "final", "patch.diff"), patchText);
    writeFileSync(
      join(record.runDir as string, "final", "summary.md"),
      `# Summary\n\nToken ${secret}\n`,
    );
    writeFileSync(
      join(record.runDir as string, "events.jsonl"),
      [
        JSON.stringify({ type: "harness.event", payload: { text: secret } }),
        JSON.stringify({ type: "run.completed", payload: { status: "success" } }),
        "",
      ].join("\n"),
    );
    await withDaemonServer(daemon, async (base) => {
      const get = (path: string) =>
        apiFetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
      const list = (await (await get("/runs")).json()) as { runs: { prompt?: string }[] };
      expect(list.runs[0]?.prompt).toBe(`use ${secret}`);
      const patch = await get("/runs/run-d1/artifacts/final/patch.diff");
      expect(patch.status).toBe(200);
      expect(await patch.text()).toBe(patchText);
      expect(await (await get("/runs/run-d1/artifacts/final/summary.md")).text()).toContain(secret);
      expect(await (await get("/runs/run-d1/artifacts/events.jsonl")).text()).toContain(secret);
      const sse = await (await get("/runs/run-d1/events")).text();
      expect(sse).toContain(secret);
      expect(sse).toContain("event: run.completed");

      // A raw artifact that is not the recorded exact patch is refused by the
      // apply gate's digest binding, like any other tampered patch file.
      const apply = await apiFetch(`${base}/runs/run-d1/apply/check`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: "{}",
      });
      expect(apply.status).toBe(409);
      expect(await apply.text()).toContain(
        "patch artifact hash does not match the recorded work product",
      );
    });
  });

  it("refuses apply with malformed decision artifacts instead of throwing a 500", async () => {
    const { daemon, record } = fakeDaemon();
    writeFileSync(join(record.runDir as string, "arbitration", "decision.yaml"), "winner: [\n");
    await withDaemonServer(daemon, async (base) => {
      const apply = await apiFetch(`${base}/runs/run-d1/apply/check`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: "{}",
      });
      expect(apply.status).toBe(409);
      expect(await apply.text()).toContain("A completed run is required before this change");
    });
  });

  it("redacts service errors before returning control-api JSON", async () => {
    const { daemon } = fakeDaemon();
    const secret = "sk-" + "f".repeat(24);
    await withDaemonServer(
      daemon,
      async (base) => {
        const res = await apiFetch(`${base}/settings`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(500);
        expect(res.headers.get("content-type")).toBe("application/problem+json");
        const text = await res.text();
        expect(text).toContain("[redacted]");
        expect(text).not.toContain(secret);
      },
      undefined,
      {
        settings: async () => {
          throw new Error(`settings failed with ${secret}`);
        },
      },
    );
  });

  it("validates settings patches and managed secret names", async () => {
    const { daemon } = fakeDaemon();
    const snapshot = {
      sources: [],
      routing: {
        primaryHarness: null,
        eligibleHarnesses: [],
        envInheritance: "mirror_native" as const,
        goal: "auto" as const,
        paidFallback: "when_unavailable" as const,
        qualityTiers: {},
      },
      budget: { paidBudgetPerRun: { kind: "unlimited" as const } },
      runtime: {
        reviewerTimeoutMs: 2_400_000,
        transientRetry: { maxRetries: 3, initialDelayMs: 2_000, maxDelayMs: 20_000 },
      },
    };
    const server = new DaemonControlApiServer({
      ...readyIdentity,
      token,
      daemon,
      services: {
        settings: async () => snapshot,
        updateSettings: async () => snapshot,
        listSecrets: async () => ({ backend: "file", secrets: [] }),
        setSecret: async (input) => ({
          name: (input as { name: string }).name,
          backend: "file",
          stored: true,
        }),
        deleteSecret: async (name) => ({ name, deleted: true }),
      },
    });
    const { host, port } = await server.start();
    const base = `http://${host}:${port}`;
    try {
      const badSettings = await apiFetch(`${base}/settings`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ envInheritance: "surprise" }),
      });
      expect(badSettings.status).toBe(400);

      // N1 boundary: a service that THROWS a typed problem must see its code
      // reach the HTTP body verbatim — the catch path used to stamp every
      // throw internal_error, erasing the config_error taxonomy (D-9/#22).
      const throwing = new DaemonControlApiServer({
        ...readyIdentity,
        token,
        daemon,
        services: {
          settings: async () => snapshot,
          updateSettings: async () => {
            throw Object.assign(new Error("quality routing requires comparable tiers"), {
              status: 400,
              code: "config_error",
            });
          },
        },
      });
      const throwingAddr = await throwing.start();
      try {
        const typedRefusal = await apiFetch(
          `http://${throwingAddr.host}:${throwingAddr.port}/settings`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({ paidBudgetPerRun: { kind: "unlimited" } }),
          },
        );
        expect(typedRefusal.status).toBe(400);
        expect(((await typedRefusal.json()) as { code?: string }).code).toBe("config_error");
      } finally {
        await throwing.stop();
      }

      const okSettings = await apiFetch(`${base}/settings`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ paidBudgetPerRun: { kind: "unlimited" } }),
      });
      expect(okSettings.status).toBe(200);
      expect(await okSettings.json()).toMatchObject(snapshot);
      const shownSettings = await apiFetch(`${base}/settings`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(shownSettings.status).toBe(200);
      const shownJson = (await shownSettings.json()) as Record<string, any>;
      expect(shownJson["runtime"]?.["reviewerTimeoutMs"]).toBe(2_400_000);
      expect(shownJson["runtime"]?.["transientRetry"]?.["maxRetries"]).toBe(3);

      const badSecret = await apiFetch(`${base}/secrets`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: "github", value: "x" }),
      });
      expect(badSecret.status).toBe(400);

      const goodSecret = await apiFetch(`${base}/secrets`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: "openai", value: "test-only" }),
      });
      expect(goodSecret.status).toBe(200);
      expect(await goodSecret.json()).toEqual({ name: "openai", backend: "file", stored: true });

      const deleted = await apiFetch(`${base}/secrets/openai`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toEqual({ name: "openai", deleted: true });

      const okSecretList = await apiFetch(`${base}/secrets`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(okSecretList.status).toBe(200);
    } finally {
      await server.stop();
    }
  });

  it("serves quota snapshots and refresh through the v2 operation catalog", async () => {
    const { daemon } = fakeDaemon();
    let refreshes = 0;
    const refreshBodies: unknown[] = [];
    const response = JSON.parse(
      readFileSync(
        join(
          process.cwd(),
          "apps/macos/ClaudexorKit/Tests/ClaudexorKitTests/Fixtures/control-quota-response.json",
        ),
        "utf8",
      ),
    ) as unknown;
    await withDaemonServer(
      daemon,
      async (base) => {
        const read = await apiFetch(`${base}/quota`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(read.status).toBe(200);
        expect(await read.json()).toEqual(response);
        const refreshed = await apiFetch(`${base}/quota`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        });
        expect(refreshed.status).toBe(200);
        expect(refreshes).toBe(1);
        // The optional model parameter reaches the service typed; an absent
        // body stays the model-agnostic projection.
        const scoped = await apiFetch(`${base}/quota`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-fable-5" }),
        });
        expect(scoped.status).toBe(200);
        expect(refreshBodies).toEqual([{}, { model: "claude-fable-5" }]);
        // An unknown body field is a typed 400, not a silent drop.
        const rejected = await apiFetch(`${base}/quota`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ models: ["claude-fable-5"] }),
        });
        expect(rejected.status).toBe(400);
        expect(refreshes).toBe(2);
      },
      undefined,
      {
        quota: async () => response,
        refreshQuota: async (input) => {
          refreshes += 1;
          refreshBodies.push(input);
          return response;
        },
      },
    );
  });

  it("accepts direct constraint freshness reads without discovery and validates the selected strict shape", async () => {
    const { daemon } = fakeDaemon();
    const legacy = ControlQuotaResponse.parse(
      JSON.parse(
        readFileSync(
          "apps/macos/ClaudexorKit/Tests/ClaudexorKitTests/Fixtures/control-quota-response.json",
          "utf8",
        ),
      ),
    );
    const projected = ControlQuotaFreshnessResponse.parse({
      ...legacy,
      snapshots: legacy.snapshots.map((snapshot) => ({
        ...snapshot,
        constraints: snapshot.constraints.map((constraint) => ({
          ...constraint,
          freshness: "fresh",
        })),
      })),
    });
    const reads: unknown[] = [];
    let refreshes = 0;
    let wrongShape = false;
    await withDaemonServer(
      daemon,
      async (base) => {
        const get = (path: string) =>
          apiFetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
        // No discovery request precedes the direct opt-in read.
        const opted = await get("/quota?view=constraint_freshness");
        expect(opted.status).toBe(200);
        const payload = await opted.json();
        expect(ControlQuotaFreshnessResponse.parse(payload)).toEqual(projected);
        expect(() => ControlQuotaResponse.parse(payload)).toThrow();
        const plain = await get("/quota");
        expect(plain.status).toBe(200);
        expect(ControlQuotaResponse.parse(await plain.json())).toEqual(legacy);
        expect(reads).toEqual([{ view: "constraint_freshness" }, undefined]);
        for (const query of [
          "view=",
          "view=future",
          "view=constraint_freshness&view=constraint_freshness",
          "view=constraint_freshness&unrelated=1",
        ]) {
          const rejected = await get(`/quota?${query}`);
          expect(rejected.status).toBe(400);
        }
        expect(reads).toHaveLength(2);
        expect(refreshes).toBe(0);
        // Advertisement remains available independently of the read; the
        // refresh operation keeps its resources-only selector.
        const catalog = await get("/operations");
        const { operations } = (await catalog.json()) as typeof OPERATION_CATALOG;
        expect(operations.find((operation) => operation.id === "get:quota")).toMatchObject({
          responseSchema: "ControlQuotaQueryResponse",
          mutability: "read_only",
          parameters: [
            expect.objectContaining({
              name: "requestKind",
              location: "query",
              enum: ["text", "image"],
            }),
            expect.objectContaining({ name: "model", location: "query" }),
            expect.objectContaining({
              name: "view",
              location: "query",
              enum: ["resources", "constraint_freshness", "resources_freshness"],
            }),
            expect.objectContaining({
              name: "includeApiKeys",
              location: "query",
              enum: ["true", "false"],
            }),
            // #819: post-6.6.4 QuotaSource names (agy_rate_limit) are negotiated.
            expect.objectContaining({
              name: "x-claudexor-quota-sources",
              location: "header",
              required: false,
              repeatable: false,
              enum: ["1"],
            }),
          ],
        });
        expect(operations.find((operation) => operation.id === "post:quota")).toMatchObject({
          parameters: [
            expect.objectContaining({ name: "view", enum: ["resources"] }),
            expect.objectContaining({ name: "includeApiKeys", enum: ["true", "false"] }),
            // #819: post-6.6.4 QuotaSource names (agy_rate_limit) are negotiated.
            expect.objectContaining({
              name: "x-claudexor-quota-sources",
              location: "header",
              required: false,
              repeatable: false,
              enum: ["1"],
            }),
          ],
        });
        // A service must honor negotiation, never silently downgrade or leak
        // the new shape to a strict legacy consumer.
        wrongShape = true;
        for (const path of ["/quota", "/quota?view=constraint_freshness"]) {
          const invalid = await get(path);
          expect(invalid.ok).toBe(false);
          expect(await invalid.json()).not.toHaveProperty("snapshots");
        }
        for (const [path, body] of [
          ["/quota", { view: "constraint_freshness" }],
          ["/quota?view=constraint_freshness", {}],
        ] as const) {
          const post = await apiFetch(`${base}${path}`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          expect(post.status).toBe(400);
        }
        expect(refreshes).toBe(0);
      },
      undefined,
      {
        quota: async (input) => {
          reads.push(input);
          const opted = input?.view === "constraint_freshness";
          return opted !== wrongShape ? projected : legacy;
        },
        refreshQuota: async () => {
          refreshes += 1;
          return legacy;
        },
      },
    );
  });

  it("serves the account-pool authority read (the unified-accounts feature marker)", async () => {
    const { daemon } = fakeDaemon();
    const response = {
      accountPools: [
        { harness_id: "claude", next_up: { kind: "profile", profileId: "claude-default" } },
        { harness_id: "codex", next_up: { kind: "api_key_route" } },
        { harness_id: "cursor", next_up: { kind: "none", reason: "no enabled account" } },
      ],
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const read = await apiFetch(`${base}/account-pools`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(read.status).toBe(200);
        expect(await read.json()).toEqual(response);
        // The operation is discoverable in the catalog: this is the feature
        // marker old engines lack, so its presence must be generated truth.
        const catalog = await apiFetch(`${base}/operations`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(catalog.status).toBe(200);
        const operations = (
          (await catalog.json()) as { operations: Array<{ path: string; id: string }> }
        ).operations;
        expect(operations.some((op) => op.path === "/v2/account-pools")).toBe(true);
        // The generated id is a CROSS-REPO byte contract: the Ouroboros
        // feature detect hardcodes the literal "get:account-pools", so the
        // generated catalog id must stay byte-exact.
        expect(operations.find((op) => op.path === "/v2/account-pools")?.id).toBe(
          "get:account-pools",
        );
      },
      undefined,
      { accountPools: async () => response },
    );
  });

  it("uses the PERSISTED event seq as the SSE cursor (sparse-safe replay from Last-Event-ID)", async () => {
    const { daemon, record } = fakeDaemon();
    writeFileSync(
      join(record.runDir as string, "events.jsonl"),
      [
        JSON.stringify({
          seq: 10,
          ts: "t",
          run_id: "run-d1",
          task_id: "task-d1",
          type: "run.created",
          payload: {},
        }),
        JSON.stringify({
          seq: 20,
          ts: "t",
          run_id: "run-d1",
          task_id: "task-d1",
          type: "output.ready",
          payload: { path: "final/summary.md" },
        }),
        JSON.stringify({
          seq: 30,
          ts: "t",
          run_id: "run-d1",
          task_id: "task-d1",
          type: "run.completed",
          payload: { status: "success" },
        }),
        "",
      ].join("\n"),
    );
    await withDaemonServer(daemon, async (base) => {
      const sse = await apiFetch(`${base}/runs/run-d1/events`, {
        headers: { authorization: `Bearer ${token}`, "Last-Event-ID": "10" },
      });
      const text = await sse.text();
      expect(text).not.toContain("run.created");
      expect(text).toContain("id: 20");
      expect(text).toContain("id: 30");
      expect(text).toContain("event: end");
    });
  });

  it("returns lastSeq + pending interactions in detail, overlays waitingOnUser, and delivers answers", async () => {
    const { daemon, record } = fakeDaemon();
    writeFileSync(
      join(record.runDir as string, "events.jsonl"),
      [
        JSON.stringify({
          seq: 1,
          ts: "t",
          run_id: "run-d1",
          task_id: "task-d1",
          type: "run.created",
          payload: {},
        }),
        JSON.stringify({
          seq: 2,
          ts: "t",
          run_id: "run-d1",
          task_id: "task-d1",
          type: "interaction.requested",
          payload: { interaction_id: "int-1" },
        }),
        "",
      ].join("\n"),
    );
    const delivered: unknown[] = [];
    const services: DaemonControlApiOptions["services"] = {
      pendingInteractions: (runId: string) =>
        runId === "run-d1"
          ? [
              {
                interactionId: "int-1",
                runId: "run-d1",
                attemptId: "a01",
                harnessId: "claude",
                sourceTool: "AskUserQuestion",
                questions: [
                  {
                    id: "q1",
                    question: "Which?",
                    header: null,
                    options: [{ label: "A", description: null }],
                    multi_select: false,
                  },
                ],
                requestedAt: "t",
                timeoutAt: null,
                delivery: "blocking",
              },
            ]
          : [],
      answerInteraction: (runId: string, interactionId: string, answers: unknown) => {
        delivered.push({ runId, interactionId, answers });
        if (interactionId === "int-1") return { status: "delivered" };
        if (interactionId === "int-closed") return { status: "already_resolved" };
        if (interactionId === "int-invalid")
          return { status: "rejected", message: "question q needs an answer" };
        return { status: "not_found", message: "missing" };
      },
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const detail = (await (
          await apiFetch(`${base}/runs/run-d1`, { headers: { authorization: `Bearer ${token}` } })
        ).json()) as {
          lastSeq: number;
          pendingInteractions: { interactionId: string }[];
          summary: { waitingOnUser: boolean };
        };
        expect(detail.lastSeq).toBe(2);
        expect(detail.pendingInteractions).toHaveLength(1);
        expect(detail.pendingInteractions[0]?.interactionId).toBe("int-1");
        expect(detail.summary.waitingOnUser).toBe(true);

        const list = (await (
          await apiFetch(`${base}/runs`, { headers: { authorization: `Bearer ${token}` } })
        ).json()) as {
          runs: { waitingOnUser: boolean }[];
        };
        expect(list.runs[0]?.waitingOnUser).toBe(true);

        const answer = await apiFetch(`${base}/runs/run-d1/interactions/int-1/answer`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({
            answers: [{ questionId: "q1", selectedLabels: ["A"], freeText: null }],
          }),
        });
        expect(answer.status).toBe(200);
        expect(await answer.json()).toMatchObject({ accepted: true, status: "delivered" });
        expect(delivered[0]).toMatchObject({
          runId: "run-d1",
          interactionId: "int-1",
          answers: {
            interaction_id: "int-1",
            answers: [{ question_id: "q1", selected_labels: ["A"], free_text: null }],
          },
        });

        // A refused answer is a ControlProblem whose context carries the reply;
        // the macOS app's refusal tests decode these exact bodies.
        for (const [id, status, message, answerStatus] of [
          ["int-404", 404, "missing", "not_found"],
          ["int-closed", 409, "request failed with status 409", "already_resolved"],
          ["int-invalid", 409, "question q needs an answer", "rejected"],
        ] as const) {
          const refused = await apiFetch(`${base}/runs/run-d1/interactions/${id}/answer`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({ answers: [] }),
          });
          expect(refused.status).toBe(status);
          expect(await refused.json()).toEqual({
            code: `http_${status}`,
            message,
            retryable: false,
            fieldErrors: {},
            requiredActions: [],
            evidenceRefs: [],
            context: { accepted: false, status: answerStatus },
          });
        }
      },
      undefined,
      services,
    );
  });

  it("hard-errors the removed live-only /v2/events compatibility alias", async () => {
    const { daemon } = fakeDaemon();
    const listeners = new Set<(event: { run_id: string }) => void>();
    const bus = {
      subscribe(listener: (event: { run_id: string }) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      publish(event: { run_id: string }) {
        for (const l of listeners) l(event);
      },
    };
    await withDaemonServer(
      daemon,
      async (base) => {
        const res = await apiFetch(`${base}/events`, {
          headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
        });
        expect(res.status).toBe(404);
        expect(((await res.json()) as { code: string }).code).toBe("http_404");
      },
      undefined,
      undefined,
      bus,
    );

    await withDaemonServer(daemon, async (base) => {
      const res = await apiFetch(`${base}/events`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(404);
    });
  });

  it("streams durable global/project journal events with partition-scoped resume cursors", async () => {
    const { daemon } = fakeDaemon();
    const calls: string[] = [];
    const emitted = new Set<string>();
    const services: DaemonControlApiOptions["services"] = {
      journalEvents: async (partition, { after }) => {
        const call = `${partition}:${after ?? ""}`;
        calls.push(call);
        if (after === "stale")
          throw Object.assign(new Error("journal cursor is stale; resnapshot is required"), {
            code: "journal_cursor_invalid",
            status: 409,
          });
        const cursor = partition === "global" ? "global-next" : "project-next";
        if (emitted.has(call) || after === cursor)
          return { events: [], position: after, through: "head", more: false };
        emitted.add(call);
        const events = [
          {
            schemaVersion: 1,
            cursor,
            partition,
            type: "command.enqueued",
            observedAt: "2026-07-14T00:00:00.000Z",
            payload: { id: "cmd-1" },
          },
        ];
        return { events, position: cursor, through: "head", more: false };
      },
    };
    const readOne = async (response: Response): Promise<string> => {
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!text.includes("data:")) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      await reader.cancel();
      return text;
    };

    await withDaemonServer(
      daemon,
      async (base) => {
        const global = await apiFetch(`${base}/v2/global/events`, {
          headers: { authorization: `Bearer ${token}`, "Last-Event-ID": "global-prev" },
        });
        expect(global.status).toBe(200);
        expect(await readOne(global)).toContain("id: global-next");

        const project = await apiFetch(`${base}/v2/projects/prj-1/events`, {
          headers: { authorization: `Bearer ${token}`, "Last-Event-ID": "project-prev" },
        });
        expect(project.status).toBe(200);
        const projectBody = await readOne(project);
        expect(projectBody).toContain("id: project-next");
        expect(projectBody).toContain('"partition":"project:prj-1"');

        const stale = await apiFetch(`${base}/v2/global/events`, {
          headers: { authorization: `Bearer ${token}`, "Last-Event-ID": "stale" },
        });
        expect(stale.status).toBe(409);
      },
      undefined,
      services,
    );
    expect(calls).toContain("global:global-prev");
    expect(calls).toContain("project:prj-1:project-prev");
  });

  it("accepts a non-git existing project root (the engine initializes git itself) but 400s a missing one", async () => {
    const { daemon } = fakeDaemon();
    const nonGit = reapMk(join(tmpdir(), "claudexor-nongit-api-"));
    await withDaemonServer(daemon, async (base) => {
      const ok = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "build",
          mode: "agent",
          scope: { kind: "project", root: nonGit },
        }),
      });
      expect(ok.status).toBe(200);

      const missing = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "build",
          mode: "agent",
          scope: { kind: "project", root: join(tmpdir(), "claudexor-definitely-missing-xyz") },
        }),
      });
      expect(missing.status).toBe(400);
      expect(await missing.text()).toContain("does not exist");
    });
    rmSync(nonGit, { recursive: true, force: true });
  });
  it("refuses delegate on non-agent modes and accepts it for agent (INV-023 / D32)", () => {
    const root = reapMk(join(tmpdir(), "claudexor-delegate-"));
    try {
      expect(() =>
        normalizeRunStartRequest({
          prompt: "x",
          mode: "ask",
          scope: { kind: "project", root },
          delegate: true,
        }),
      ).toThrow(/delegate is an agent strategy/);
      const ok = normalizeRunStartRequest({
        prompt: "x",
        mode: "agent",
        scope: { kind: "project", root },
        delegate: true,
      });
      expect(ok.delegate).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects client-supplied turnId and thread-less planRunId on POST /runs", async () => {
    const { daemon } = fakeDaemon();
    const server = new DaemonControlApiServer({ ...readyIdentity, token, daemon });
    const { host, port } = await server.start();
    const base = `http://${host}:${port}`;
    const repo = reapMk(join(tmpdir(), "claudexor-turnid-"));
    try {
      const withTurn = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "x",
          mode: "agent",
          scope: { kind: "project", root: repo },
          turnId: "tn-foreign",
        }),
      });
      expect(withTurn.status).toBe(400);
      expect(((await withTurn.json()) as { message: string }).message).toContain(
        "turnId is not accepted",
      );

      const withPlan = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "x",
          mode: "agent",
          scope: { kind: "project", root: repo },
          planRunId: "run-plan",
        }),
      });
      expect(withPlan.status).toBe(400);
      expect(((await withPlan.json()) as { message: string }).message).toContain(
        "planRunId is not accepted on POST /runs",
      );
    } finally {
      await server.stop();
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("[INV-081:planref-boundary] rejects client-supplied planRef on POST /runs (a self-consistent forged hash never reaches the orchestrator)", async () => {
    // The withPlanBrief tamper fence verifies the sha256 the planRef CARRIES,
    // so a forged reference whose hash matches its own file passes the fence
    // by construction — the boundary must refuse the field entirely.
    const { daemon } = fakeDaemon();
    let enqueued = 0;
    const guarded: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params, options) {
        enqueued += 1;
        return daemon.enqueue(params, options);
      },
    };
    const server = new DaemonControlApiServer({ ...readyIdentity, token, daemon: guarded });
    const { host, port } = await server.start();
    const base = `http://${host}:${port}`;
    const repo = reapMk(join(tmpdir(), "claudexor-planref-"));
    try {
      const secret = join(repo, "not-a-plan.txt");
      writeFileSync(secret, "arbitrary file the forged planRef points at\n");
      const forged = {
        runId: "run-plan",
        sha256: sha256(readFileSync(secret, "utf8")).replace(/^sha256:/, ""),
        path: secret,
      };
      const response = await apiFetch(`${base}/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          prompt: "x",
          mode: "agent",
          scope: { kind: "project", root: repo },
          planRef: forged,
        }),
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { message: string }).message).toContain(
        "planRef is not accepted on POST /runs",
      );
      expect(enqueued).toBe(0);
    } finally {
      await server.stop();
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("rejects client-forged Delegate lineage on POST /runs", async () => {
    const { daemon } = fakeDaemon();
    const repo = reapMk(join(tmpdir(), "claudexor-delegation-lineage-"));
    try {
      await withDaemonServer(daemon, async (base) => {
        for (const field of ["parentRunId", "delegatedFromRunId"] as const) {
          const response = await apiFetch(`${base}/runs`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({
              prompt: "x",
              mode: "agent",
              scope: { kind: "project", root: repo },
              [field]: "run-parent",
            }),
          });
          expect(response.status).toBe(400);
          expect(((await response.json()) as { message: string }).message).toMatch(
            /server-owned lineage/,
          );
        }
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("Exact Retry still replays a server-minted planRef verbatim (the boundary guard is POST /runs only)", async () => {
    const { daemon, record } = fakeDaemon();
    const planRef = { runId: "run-plan", sha256: "b".repeat(64), path: "/tmp/final/plan.md" };
    record.params = {
      ...(record.params as Record<string, unknown>),
      planRunId: "run-plan",
      planRef,
    };
    let enqueuedParams: Record<string, unknown> | undefined;
    const wrapped: DaemonFacadeClient = {
      ...daemon,
      async enqueue(params, options) {
        enqueuedParams = params as Record<string, unknown>;
        return daemon.enqueue(params, options);
      },
    };
    await withDaemonServer(wrapped, async (base) => {
      const retry = await apiFetch(`${base}/runs/run-d1/retry`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "Idempotency-Key": "planref-retry" },
        body: "{}",
      });
      expect(retry.status).toBe(200);
      // INV-081: the frozen-plan reference survives the replay UNCHANGED — a
      // retried implement can never silently run without its plan.
      expect(enqueuedParams?.["planRef"]).toEqual(planRef);
      expect(enqueuedParams?.["retryOf"]).toBe("run-d1");
    });
  });
});

describe("operation catalog route descriptors (V12)", () => {
  it("every descriptor carries a summary + auth boundary (code-first, no gaps)", () => {
    expect(OPERATION_CATALOG.operations.length).toBeGreaterThan(0);
    for (const op of OPERATION_CATALOG.operations) {
      expect(op.summary.length, `${op.method} ${op.path} summary`).toBeGreaterThan(0);
      expect(op.auth).toBe("loopback_bearer");
      expect(op.errorSchema).toBe("ControlProblem");
      // JSON operations must declare a response schema (enforced by the DTO too).
      if (op.responseKind === "json") expect(op.responseSchema).not.toBeNull();
    }
  });

  it("advertises the project-scoped Outputs routes with the project response DTO", () => {
    const byKey = new Map(
      OPERATION_CATALOG.operations.map((op) => [`${op.method} ${op.path}`, op]),
    );
    const list = byKey.get("GET /v2/projects/:id/outputs");
    expect(list?.responseSchema).toBe("ControlProjectOutputsResponse");
    expect(list?.mutability).toBe("read_only");
    expect(byKey.has("GET /v2/projects/:id/outputs/<path>")).toBe(true);
  });
});

describe("run-deadline/1 over the mounted HTTP routes", () => {
  it("answers a fresh deadline receipt, a renewal, a stale revision and a replay after a daemon restart", async () => {
    const { DaemonServer } = await import("../../daemon/src/server.js");
    const { DaemonLocalClient } = await import("../../daemon/src/daemon-local-client.js");
    const { DurableJournal } =
      await import("../../daemon/src/store/test-support/fixtures/legacy/journal/index.js");
    const { CommandStore } =
      await import("../../daemon/src/store/test-support/fixtures/legacy/daemon/command-store.js");
    const { legacyCommandFixture } =
      await import("../../daemon/src/store/test-support/legacy-command-fixture.js");
    const dir = reapMk(join(realpathSync(tmpdir()), "cx-rdl-http-"));
    const project = join(dir, "project");
    mkdirSync(project);
    const token = "deadline-token";
    const generation = () => {
      const journal = new DurableJournal({ rootDir: join(dir, "journal"), partition: "global" });
      const store = new CommandStore(journal);
      store.recoverAfterStartup();
      const daemon = new DaemonServer({
        socketPath: join(dir, "unused.sock"),
        token,
        commands: legacyCommandFixture({ current: () => store }),
        runtimeConcurrencyCaps: {
          max_concurrent: 1,
          max_concurrent_non_model_jobs: 1,
          max_concurrent_model_operations: 1,
          max_parallel_candidates: 1,
          max_deep_scan_width: 1,
          max_council_members: 2,
        },
        runDeadlines: {
          dir: join(dir, "deadlines"),
          spawnWarden: async () => ({ pid: 1 }),
          // Declared as on a proven Linux host.
          platform: "linux",
          probeBoundary: async () => ({ kind: "marker", reason: "test" }),
        },
        // The slot holder waits for Stop; nothing else is admitted while it runs.
        runner: (_params, ctx) =>
          new Promise((resolve) =>
            ctx.signal.addEventListener("abort", () => resolve({ lifecycle: "cancelled" }), {
              once: true,
            }),
          ),
      });
      const client = new DaemonLocalClient(() => daemon);
      const api = new DaemonControlApiServer({
        token,
        daemon: client,
        pollMs: 5,
        runStartTimeoutMs: 50,
        storeId: () => "store-deadline-http",
      });
      return { journal, daemon, client, api };
    };
    const call = (base: string, path: string, init: RequestInit = {}) =>
      apiFetch(`${base}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...init.headers,
        },
      });
    const body = JSON.stringify({
      prompt: "remote work",
      mode: "agent",
      scope: { kind: "project", root: project, ephemeral: true },
      deadline: { at: new Date(Date.now() + 600_000).toISOString() },
    });

    const a = generation();
    await a.daemon.deadlines.startup();
    const { host, port } = await a.api.start();
    const base = `http://${host}:${port}`;
    let jobId: string;
    let renewedAt: string;
    try {
      await a.client.enqueue({ label: "slot holder" }, { idempotencyKey: "holder", clientId: "t" });
      const fresh = await call(base, "/v2/runs", {
        method: "POST",
        headers: { "Idempotency-Key": "deadline-start" },
        body,
      });
      expect(fresh.status).toBe(202);
      const receipt = (await fresh.json()) as { jobId: string; deadline: Record<string, unknown> };
      expect(receipt.deadline).toMatchObject({ revision: 0, state: "armed", stopGraceSec: 15 });
      jobId = receipt.jobId;
      renewedAt = new Date(Date.now() + 1_200_000).toISOString();
      const renewed = await call(base, `/v2/runs/${jobId}/deadline`, {
        method: "PATCH",
        body: JSON.stringify({ at: renewedAt, expectedRevision: 0 }),
      });
      expect(renewed.status).toBe(200);
      expect(await renewed.json()).toMatchObject({ at: renewedAt, revision: 1, state: "armed" });
      const stale = await call(base, `/v2/runs/${jobId}/deadline`, {
        method: "PATCH",
        body: JSON.stringify({
          at: new Date(Date.now() + 1_800_000).toISOString(),
          expectedRevision: 0,
        }),
      });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ code: "run_deadline_revision_conflict" });
      const read = await call(base, `/v2/runs/${jobId}/deadline`);
      expect(await read.json()).toMatchObject({ at: renewedAt, revision: 1 });

      // A start its deadline ends in the queue: its replay and its lookup answer
      // the typed, non-retryable expiry with the durable deadline, never a 500.
      const expiring = JSON.stringify({
        prompt: "short remote work",
        mode: "agent",
        scope: { kind: "project", root: project, ephemeral: true },
        // Room for a durable acceptance on a loaded host: the deadline is judged inside it.
        deadline: { at: new Date(Date.now() + 2_000).toISOString() },
      });
      const queued = await call(base, "/v2/runs", {
        method: "POST",
        headers: { "Idempotency-Key": "deadline-expiring" },
        body: expiring,
      });
      expect(queued.status).toBe(202);
      const queuedJob = ((await queued.json()) as { jobId: string }).jobId;
      for (let i = 0; i < 400; i += 1) {
        const state = (await a.client.status(queuedJob)).state;
        if (state !== "queued") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const replayed = await call(base, "/v2/runs", {
        method: "POST",
        headers: { "Idempotency-Key": "deadline-expiring" },
        body: expiring,
      });
      expect(replayed.status).toBe(409);
      expect(await replayed.json()).toMatchObject({
        code: "run_deadline_expired",
        retryable: false,
        context: { jobId: queuedJob, deadline: { state: "expired", revision: 0 } },
      });
      const lookup = await call(base, "/v2/runs/lookup", {
        method: "POST",
        headers: { "Idempotency-Key": "deadline-expiring" },
        body: expiring,
      });
      expect(lookup.status).toBe(200);
      expect(await lookup.json()).toMatchObject({
        status: "found",
        handle: {
          jobId: queuedJob,
          problem: { code: "run_deadline_expired", status: 409, retryable: false },
          deadline: { state: "expired" },
        },
      });
    } finally {
      await a.api.stop();
      await a.daemon.stop();
      a.journal.close();
    }

    // The start's answer was lost; the daemon restarted; the caller replays.
    const b = generation();
    await b.daemon.deadlines.startup();
    const next = await b.api.start();
    const nextBase = `http://${next.host}:${next.port}`;
    try {
      const replay = await call(nextBase, "/v2/runs", {
        method: "POST",
        headers: { "Idempotency-Key": "deadline-start" },
        body,
      });
      // An accepted start the restart interrupted before it ran keeps the engine's
      // terminal answer for an unbound job: the handle and its durable deadline.
      expect(replay.status).toBe(500);
      expect(await replay.json()).toMatchObject({
        context: {
          jobId: jobId!,
          state: "interrupted",
          deadline: { at: renewedAt!, revision: 1, state: "closed" },
        },
      });
      const read = await call(nextBase, `/v2/runs/${jobId!}/deadline`);
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({ at: renewedAt!, revision: 1 });
    } finally {
      await b.api.stop();
      await b.daemon.stop();
      b.journal.close();
    }
  });
});
