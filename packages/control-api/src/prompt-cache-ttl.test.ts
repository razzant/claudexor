import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ControlRunStartRequest,
  ControlThreadTurnRequest,
  SCHEMA_VERSION,
  Thread,
} from "@claudexor/schema";
import { normalizeRunStart } from "./run-start.js";
import { handleThreadTurnCreate, type ThreadTurnRouteCtx } from "./thread-turn-routes.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

describe("promptCacheTtl request contract", () => {
  it("is an exact optional run and thread-turn control; unknown values fail loudly", () => {
    for (const promptCacheTtl of ["5m", "1h"]) {
      expect(ControlRunStartRequest.parse({ prompt: "x", promptCacheTtl }).promptCacheTtl).toBe(
        promptCacheTtl,
      );
      expect(ControlThreadTurnRequest.parse({ prompt: "x", promptCacheTtl }).promptCacheTtl).toBe(
        promptCacheTtl,
      );
    }
    expect(ControlRunStartRequest.parse({ prompt: "x" })).not.toHaveProperty("promptCacheTtl");
    for (const promptCacheTtl of ["2h", "1H", "", "default", 300, null]) {
      expect(ControlRunStartRequest.safeParse({ prompt: "x", promptCacheTtl }).success).toBe(false);
      expect(ControlThreadTurnRequest.safeParse({ prompt: "x", promptCacheTtl }).success).toBe(
        false,
      );
    }
  });
});

describe("a thread turn forwards the lifetime into its enqueued run", () => {
  it.each([
    ["1h", "1h", false],
    ["5m", "5m", false],
    ["Default", undefined, false],
    ["Strict route", undefined, true],
  ] as const)("%s", async (label, promptCacheTtl, strictModel) => {
    const root = mkdtempSync(join(tmpdir(), "turn-prompt-cache-"));
    roots.push(root);
    const thread = Thread.parse({
      schema_version: SCHEMA_VERSION,
      id: "th-ttl",
      created_at: "2026-10-21T00:00:00Z",
      updated_at: "2026-10-21T00:00:00Z",
      repo: { root, base_ref: "HEAD" },
    });
    const enqueue = vi.fn(async (_params: unknown) => ({ id: "job-1" }));
    const ctx = {
      threadTurnChains: new Map(),
      threadDetail: async () => ({ thread, turns: [], sessions: [] }),
      createThreadTurn: vi.fn(async () => ({ id: "turn-1" })),
      setTurnEnqueueError: vi.fn(),
      // The real shared run-start normalizer the route uses in production.
      normalizeStart: normalizeRunStart,
      daemon: { enqueue, findAccepted: async () => null },
      waitForRunStart: async () => ({ id: "job-1", state: "queued" }),
      isTerminalState: () => false,
      json: vi.fn(),
    } as unknown as ThreadTurnRouteCtx;
    await handleThreadTurnCreate(
      ctx,
      {} as ServerResponse,
      "th-ttl",
      ControlThreadTurnRequest.parse({
        prompt: "next",
        ...(promptCacheTtl ? { promptCacheTtl } : {}),
        ...(strictModel ? strictRoute : {}),
      }),
      `key-${label}`,
    );
    expect(enqueue).toHaveBeenCalledOnce();
    const params = enqueue.mock.calls[0]?.[0] as ControlRunStartRequest & { turnId?: string };
    expect(params).toMatchObject({ threadId: "th-ttl", turnId: "turn-1" });
    expect(params.promptCacheTtl).toBe(promptCacheTtl);
    if (strictModel) expect(params).toMatchObject(strictRoute);
  });
});

describe("a strict thread turn names its own route before sticky defaults", () => {
  function stickyTurn(body: Record<string, unknown>) {
    const root = mkdtempSync(join(tmpdir(), "turn-strict-"));
    roots.push(root);
    const thread = Thread.parse({
      schema_version: SCHEMA_VERSION,
      id: "th-strict",
      created_at: "2026-11-30T00:00:00Z",
      updated_at: "2026-11-30T00:00:00Z",
      repo: { root, base_ref: "HEAD" },
      eligible_harnesses: ["worker"],
      primary_harness: "worker",
    });
    const enqueue = vi.fn(async (_params: unknown) => ({ id: "job-1" }));
    const createThreadTurn = vi.fn(async () => ({ id: "turn-1" }));
    const json = vi.fn();
    const ctx = {
      threadTurnChains: new Map(),
      threadDetail: async () => ({ thread, turns: [], sessions: [] }),
      createThreadTurn,
      setTurnEnqueueError: vi.fn(),
      normalizeStart: normalizeRunStart,
      daemon: { enqueue, findAccepted: async () => null },
      waitForRunStart: async () => ({ id: "job-1", state: "queued" }),
      isTerminalState: () => false,
      json,
    } as unknown as ThreadTurnRouteCtx;
    const run = handleThreadTurnCreate(
      ctx,
      {} as ServerResponse,
      "th-strict",
      ControlThreadTurnRequest.parse({ prompt: "next", ...body }),
      `key-${JSON.stringify(body)}`,
    );
    return { run, enqueue, createThreadTurn, json };
  }

  it("refuses a scalar-only strict turn with the direct route's 400, before any turn or job", async () => {
    const f = stickyTurn({ model: "model-a", strictModel: true });
    await f.run;
    expect(f.createThreadTurn).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.json).toHaveBeenCalledOnce();
    expect(f.json.mock.calls[0]?.[1]).toBe(400);
    expect(JSON.stringify(f.json.mock.calls[0]?.[2])).toContain(
      "strictModel requires one explicit harness and one explicit model",
    );
  });

  it("an ordinary turn keeps the sticky pool and its permitted substitution", async () => {
    const f = stickyTurn({ model: "model-a" });
    await f.run;
    expect(f.enqueue).toHaveBeenCalledOnce();
    const params = f.enqueue.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(params).toMatchObject({ harnesses: ["worker"], primaryHarness: "worker" });
    expect(params).not.toHaveProperty("strictModel");
  });
});

const strictRoute = {
  harnesses: ["worker"],
  primaryHarness: "worker",
  model: "model-a",
  strictModel: true,
} as const;

describe("explicit strict model wire controls", () => {
  it("normalizes a strict direct request without changing singleton defaults", () => {
    const parse = (raw: unknown) => normalizeRunStart(ControlRunStartRequest.parse(raw));
    expect(parse({ prompt: "work", mode: "ask", ...strictRoute })).toMatchObject(strictRoute);
    expect(
      parse({ prompt: "work", mode: "ask", harnesses: ["worker"], model: "model-a" }),
    ).not.toHaveProperty("strictModel");
    expect(() =>
      parse({ prompt: "work", mode: "ask", ...strictRoute, harnesses: ["worker", "other"] }),
    ).toThrow("strictModel requires one explicit harness and one explicit model");
    expect(() =>
      parse({ prompt: "work", mode: "ask", ...strictRoute, models: { worker: "decoy" } }),
    ).toThrow("strictModel requires one explicit harness and one explicit model");
  });
});
