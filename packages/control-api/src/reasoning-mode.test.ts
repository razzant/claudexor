import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ControlRunStartRequest,
  ControlThreadTurnRequest,
  DEFERRED_MESSAGE_CONTROL_KEYS,
  RUN_START_CLIENT_REJECTED_KEYS,
  RecordedControlRunStartRequest,
  reasoningModeViolation,
  strictModelViolation,
} from "@claudexor/schema";
import { resolveContinuationBody } from "./run-continuation-start.js";
import { handleRunRetryRoute, type RunRetryRouteContext } from "./run-retry-routes.js";
import type { DaemonRunRecord } from "./daemon-server.js";
import { normalizeRunStart } from "./run-start.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const strictRoute = {
  harnesses: ["codex"],
  primaryHarness: "codex",
  model: "model-a",
  strictModel: true,
} as const;
const exact = { ...strictRoute, reasoningMode: "persistent" } as const;
const start = (raw: Record<string, unknown>) =>
  normalizeRunStart(ControlRunStartRequest.parse({ prompt: "work", mode: "ask", ...raw }));

describe("reasoningMode request contract", () => {
  it("is an exact optional control of an explicit strict singleton route", () => {
    expect(start(exact)).toMatchObject(exact);
    expect(start(strictRoute)).not.toHaveProperty("reasoningMode");
    for (const reasoningMode of ["Persistent", "max", "ultra", "", null, 1])
      expect(ControlRunStartRequest.safeParse({ prompt: "x", reasoningMode }).success).toBe(false);
  });

  it.each([
    [
      "a loose route",
      { harnesses: ["codex"], model: "model-a", reasoningMode: "persistent" },
      "reasoningMode requires strictModel",
    ],
    ["a competing effort", { ...exact, effort: "max" }, "cannot be combined with effort"],
    ["a competing lane effort", { ...exact, efforts: { codex: "high" } }, "cannot be combined"],
    ["a pool", { ...exact, harnesses: ["codex", "claude"] }, "strictModel requires one explicit"],
    ["no model", { ...exact, model: undefined }, "strictModel requires one explicit"],
    ["Auto as the model", { ...exact, model: "auto" }, "strictModel requires one explicit"],
  ] as const)("refuses %s before any run", (_label, raw, message) => {
    expect(() => start(raw)).toThrow(message);
  });

  it("is negotiated as a run-control key, never through a thread turn or a deferred message", () => {
    expect(Object.keys(ControlRunStartRequest.shape)).toContain("reasoningMode");
    expect(RUN_START_CLIENT_REJECTED_KEYS).not.toContain("reasoningMode");
    expect(DEFERRED_MESSAGE_CONTROL_KEYS).not.toContain("reasoningMode");
    expect(ControlThreadTurnRequest.safeParse({ prompt: "x", ...strictRoute }).success).toBe(true);
    expect(ControlThreadTurnRequest.safeParse({ prompt: "x", ...exact }).success).toBe(false);
  });
});

const predecessorDaemon = (params: Record<string, unknown>) => ({
  async list() {
    return [{ id: "job-a", runId: "run-a", state: "failed", params }];
  },
});

describe("a continuation restates the mode or runs without it", () => {
  it("a bare continuation keeps the strict route and drops the mode", async () => {
    const resolved = RecordedControlRunStartRequest.parse(
      await resolveContinuationBody(predecessorDaemon({ mode: "ask", ...exact }), {
        continueFrom: "run-a",
      }),
    );
    expect(resolved).toMatchObject({ continueFrom: "run-a", ...strictRoute });
    expect(resolved).not.toHaveProperty("reasoningMode");
  });

  it("a restated mode rides the inherited strict route", async () => {
    const resolved = RecordedControlRunStartRequest.parse(
      await resolveContinuationBody(predecessorDaemon({ mode: "ask", ...exact }), {
        continueFrom: "run-a",
        reasoningMode: "persistent",
      }),
    );
    expect(resolved).toMatchObject({ ...exact, continueFrom: "run-a" });
    expect(strictModelViolation(resolved) ?? reasoningModeViolation(resolved)).toBeNull();
  });
});

function retryFixture(recorded: Record<string, unknown>, frozen: string[]) {
  const root = mkdtempSync(join(tmpdir(), "retry-reasoning-mode-"));
  roots.push(root);
  mkdirSync(join(root, "context"));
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
      "routing_models:",
      "  codex: model-a",
      "strict_model: true",
      ...frozen,
      "tests:",
      "  commands: []",
      "",
    ].join("\n"),
  );
  const source = {
    id: "source-job",
    runId: "source",
    runDir: root,
    state: "succeeded",
    params: {
      prompt: "work",
      mode: "agent",
      scope: { kind: "project", root },
      execution: { isolation: "envelope" },
      ...recorded,
    },
  } as DaemonRunRecord;
  const enqueue = vi.fn(async (_params: unknown) => ({ id: "retry-job" }));
  const ctx = {
    daemon: {
      enqueue,
      findAccepted: vi.fn(async () => null),
    } as unknown as RunRetryRouteContext["daemon"],
    findRun: async () => source,
    waitForRunStart: async () => ({ id: "retry-job", runId: "retry", state: "running" }),
    serializeThreadMutation: async (_id, work) => work(),
    json: vi.fn(),
    requestError: (_res, error) => {
      throw error;
    },
    services: { preflightRunRequirements: vi.fn(async () => {}) },
  } as RunRetryRouteContext;
  const req = { headers: { "idempotency-key": "exact-retry" } } as unknown as IncomingMessage;
  return { ctx, req, enqueue };
}

describe("Exact Retry replays the exact mode", () => {
  it("with its strict route and no effort the source never froze", async () => {
    const f = retryFixture(exact, ["reasoning_mode: persistent", "routing_efforts: {}"]);
    await handleRunRetryRoute(f.ctx, "POST", "/runs/source/retry", f.req, {} as ServerResponse);
    const params = f.enqueue.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(params).toMatchObject({ ...exact, retryOf: "source" });
    expect(params).not.toHaveProperty("effort");
    expect(params).not.toHaveProperty("efforts");
    expect(
      strictModelViolation(params as never) ?? reasoningModeViolation(params as never),
    ).toBeNull();
  });

  it("an ordinary strict source still replays its frozen effort", async () => {
    const f = retryFixture(strictRoute, ["routing_efforts:", "  codex: high"]);
    await handleRunRetryRoute(f.ctx, "POST", "/runs/source/retry", f.req, {} as ServerResponse);
    const params = f.enqueue.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(params).toMatchObject({ ...strictRoute, efforts: { codex: "high" } });
    expect(params).not.toHaveProperty("reasoningMode");
  });
});
