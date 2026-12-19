import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as daemonRun from "./daemon-run.js";
import { mcpWire } from "./test-support/interaction-daemon.js";
import { describe, expect, it, vi } from "vitest";
import {
  createPartition,
  createSqlDaemonServices,
  DaemonClient,
  DaemonServer,
  EngineStore,
  setGlobalGenerationInTx,
  type RunnerFn,
} from "@claudexor/daemon";
import { DaemonControlApiServer } from "@claudexor/control-api";
import type { RunTimeLimitSnapshot, TimeLimitMode } from "@claudexor/schema";
import { createRunTimeLimit } from "./run-time-limit.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";

const cleanups: Array<() => void | Promise<void>> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  for (const close of cleanups.splice(0).reverse()) await close();
  return () => {
    for (const remove of ownedRemovals) remove();
  };
});

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-rtl-")));
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  const store = await EngineStore.open({
    daemonDir: root,
    workerEntry: resolve(import.meta.dirname, "../../daemon/dist/store/flusher-worker.js"),
  });
  cleanups.push(() => store.close());
  store.transaction(() => {
    const global = createPartition(store, "global");
    setGlobalGenerationInTx(store, global.pid);
  });
  const graph = createSqlDaemonServices(store, { purgeFiles: async () => [] });
  cleanups.push(() => graph.close());

  let starts = 0;
  const abortReasons: unknown[] = [];
  const runner: RunnerFn = async (params, ctx) => {
    starts += 1;
    const runDir = join(root, `run-${ctx.jobId}`);
    mkdirSync(runDir);
    const info = { runId: `run-${ctx.jobId}`, taskId: `task-${ctx.jobId}`, runDir };
    const limit = createRunTimeLimit(
      params as { maxSeconds?: number; timeLimitMode?: TimeLimitMode },
      ctx,
    );
    try {
      ctx.onRunStart(info);
      limit.started(info);
      await new Promise<void>((done) => {
        if (limit.signal.aborted) done();
        else limit.signal.addEventListener("abort", () => done(), { once: true });
      });
      abortReasons.push(limit.signal.reason);
      return { lifecycle: "cancelled", summary: "fixture worker stopped" };
    } finally {
      limit.dispose();
    }
  };
  const socketPath = join(root, "d.sock");
  const daemon = new DaemonServer({
    socketPath,
    token: "fixture",
    commands: graph.commands,
    runner,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  const client = new DaemonClient(socketPath, "fixture");
  const control = new DaemonControlApiServer({ token: "fixture", daemon: client });
  const { host, port } = await control.start();
  cleanups.push(() => control.stop());
  const base = `http://${host}:${port}/v2/runs`;
  const headers = { authorization: "Bearer fixture", "X-Claudexor-Protocol-Major": "3" };
  const request = async (method: "GET" | "PATCH", runId: string, body?: unknown) => {
    const response = await fetch(`${base}/${encodeURIComponent(runId)}/time-limit`, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  return {
    root,
    client,
    baseUrl: `http://${host}:${port}`,
    request,
    starts: () => starts,
    abortReasons,
  };
}

async function runningJob(f: Awaited<ReturnType<typeof fixture>>, params: unknown) {
  const accepted = await f.client.enqueue(params);
  const record = await vi.waitFor(
    async () => {
      const current = await f.client.status(accepted.id);
      expect(current).toMatchObject({ state: "running", runId: `run-${accepted.id}` });
      return current;
    },
    { timeout: 3_000, interval: 20 },
  );
  return { id: accepted.id, runId: record.runId!, runDir: record.runDir! };
}

async function terminalJob(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  return vi.waitFor(
    async () => {
      const record = await f.client.status(id);
      expect(record.state).toBe("cancelled");
      return record;
    },
    { timeout: 3_000, interval: 20 },
  );
}

describe("run time limit across SQLite, daemon socket, CLI helper, and HTTP", () => {
  it("reaches a soft deadline without restarting work, then extends, disables, and rejects stale or terminal edits", async () => {
    const f = await fixture();
    const run = await runningJob(f, { prompt: "soft timer fixture" });
    expect(f.starts()).toBe(1);
    const discovery = vi.spyOn(daemonRun, "connectDaemonIfRunning").mockResolvedValue({
      client: f.client,
      addr: { baseUrl: f.baseUrl, token: "fixture" },
      engine: { engineVersion: null, engineBuildSha: null, servingMode: "normal" },
    });
    cleanups.push(() => {
      discovery.mockRestore();
    });
    const mcp = mcpWire(cleanups, 5_000);
    const initialized = await mcp.start("timer-fixture");
    expect(initialized.result).toMatchObject({ protocolVersion: "2025-06-18" });
    const listed = await mcp.list();
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toContain(
      "claudexor_run_time_limit",
    );
    const initial = await mcp.tool("claudexor_run_time_limit", {
      runId: run.runId,
      action: "read",
    });
    expect(initial.result).toMatchObject({
      structuredContent: { runId: run.runId, state: "disabled", revision: 0 },
    });
    const set = await mcp.tool("claudexor_run_time_limit", {
      runId: run.runId,
      action: "set",
      seconds: 1,
      expectedRevision: 0,
    });
    expect(set.result).toMatchObject({
      structuredContent: { runId: run.runId, state: "armed", mode: "soft", revision: 1 },
    });
    const reached = await vi.waitFor(
      async () => {
        const response = await f.request("GET", run.runId);
        expect(response).toMatchObject({ status: 200, body: { state: "reached" } });
        return response.body as RunTimeLimitSnapshot;
      },
      { timeout: 3_000, interval: 20 },
    );
    expect((await f.client.status(run.id)).state).toBe("running");
    expect(f.starts()).toBe(1);

    const extended = await f.request("PATCH", run.runId, {
      action: "extend",
      seconds: 2,
      expectedRevision: reached.revision,
    });
    expect(extended).toMatchObject({ status: 200, body: { state: "armed" } });
    const armed = extended.body as RunTimeLimitSnapshot;
    const stale = await f.request("PATCH", run.runId, {
      action: "disable",
      expectedRevision: reached.revision,
    });
    expect(stale).toMatchObject({ status: 409, body: { code: "time_limit_revision_conflict" } });
    const disabled = await f.request("PATCH", run.runId, {
      action: "disable",
      expectedRevision: armed.revision,
    });
    expect(disabled).toMatchObject({ status: 200, body: { state: "disabled" } });
    expect(f.starts()).toBe(1);

    await f.client.cancel(run.id);
    await terminalJob(f, run.id);
    expect(
      await f.request("PATCH", run.runId, {
        action: "set",
        seconds: 1,
        expectedRevision: (disabled.body as RunTimeLimitSnapshot).revision,
      }),
    ).toMatchObject({ status: 409, body: { code: "run_terminal" } });
    const events = readFileSync(join(run.runDir, "events.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .map(
        (line) => JSON.parse(line) as { type: string; payload: { control?: { action?: string } } },
      );
    expect(
      events
        .filter((event) => event.type === "control.applied")
        .map((event) => event.payload.control?.action),
    ).toEqual(expect.arrayContaining(["set", "reached", "extend", "disable"]));
  }, 10_000);

  it("keeps a hard limit hard when a controller resets it without naming a mode", async () => {
    const f = await fixture();
    const run = await runningJob(f, { prompt: "hard reset fixture", maxSeconds: 600 });
    const initial = await f.request("GET", run.runId);
    expect(initial).toMatchObject({ status: 200, body: { state: "armed", mode: "hard" } });
    const reset = await f.request("PATCH", run.runId, {
      action: "set",
      seconds: 1,
      expectedRevision: (initial.body as RunTimeLimitSnapshot).revision,
    });
    expect(reset).toMatchObject({ status: 200, body: { state: "armed", mode: "hard" } });
    await terminalJob(f, run.id);
    expect(f.starts()).toBe(1);
    expect(f.abortReasons).toEqual(["wall_clock_exceeded"]);
  }, 10_000);

  it("keeps a legacy one-second hard limit on the same worker until it cancels", async () => {
    const f = await fixture();
    const run = await runningJob(f, { prompt: "legacy hard fixture", maxSeconds: 1 });
    expect(f.starts()).toBe(1);
    const initial = await f.request("GET", run.runId);
    expect(initial).toMatchObject({ status: 200, body: { state: "armed", mode: "hard" } });
    await terminalJob(f, run.id);
    expect(f.starts()).toBe(1);
    expect(f.abortReasons).toEqual(["wall_clock_exceeded"]);
  }, 10_000);
});
