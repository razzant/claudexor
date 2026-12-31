import fs from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { DaemonControlApiServer, type DaemonRunRecord } from "@claudexor/control-api";
import { runWaitQuery } from "./mcp-run-wait.js";
import { connectDaemonIfRunning } from "./daemon-run.js";
import { controlApiAddress, controlApiFetch, followRun, handshakeControlApi } from "./live.js";
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  EngineStore,
  createPartition,
  createSqlDaemonServices,
  setGlobalGenerationInTx,
} from "@claudexor/daemon";

import { createSqlDaemonRuntime } from "./sql-daemon-runtime.js";
import { sqlControlReadSources } from "./sql-daemon-queries.js";
import { createDaemonAgentRunner } from "./daemon-agent-runner.js";
import { storedTerminal } from "../../daemon/src/store/run-events.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";

/**
 * Production composition of terminal staging (`createSqlDaemonRuntime` wires
 * `terminalStaging`; `createDaemonAgentRunner` hands it to the run as
 * `onTerminalStage`). Only the orchestrator builder is replaced, by the real
 * Orchestrator over the offline fake harness, as `daemon-agent-runner.test.ts`
 * does; the runtime, runner, EventLog, SQL store and file owner are real.
 */
vi.mock("./run-orchestrator.js", () => ({
  buildRunOrchestrator: () => ({
    async run(input: Record<string, unknown>) {
      const { Orchestrator } = await import("@claudexor/orchestrator");
      const { createFakeHarness } = await import("@claudexor/harness-fake");
      return await new Orchestrator({
        registry: new Map([["fake-success", createFakeHarness("fake-success")]]),
        reviewers: [],
      }).run(input as never);
    },
  }),
}));

const cleanups: Array<() => void | Promise<void>> = [];
const removals: Array<() => void> = [];
const configDir = process.env.CLAUDEXOR_CONFIG_DIR;
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) await fn();
  return () => {
    for (const remove of ownedRemovals) remove();
    if (configDir === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = configDir;
  };
});

function temp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  removals.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted", "blocked"]);

it.each(["before open", "while streaming"])(
  "follow --json keeps the recorded failure when replay hits EIO (%s)",
  async (when) => {
    const root = temp("cx-io-config-");
    process.env.CLAUDEXOR_CONFIG_DIR = root;
    const dir = join(root, "daemon");
    fs.mkdirSync(dir, { mode: 0o700 });
    const token = "fixture";
    const record: DaemonRunRecord = { id: "job", runId: "run", state: "running", runDir: root };
    const problem = {
      code: "terminal_recovery_required",
      message: "Restore storage and restart. ENOSPC",
      retryable: false,
      context: { runId: "run", lifecycle: "succeeded", reason: "ENOSPC" },
    };
    const fail = () =>
      Object.assign(record, {
        state: "interrupted",
        errorCode: problem.code,
        error: problem.message,
        errorContext: problem.context,
      });
    const control = new DaemonControlApiServer({
      token,
      terminalFilesPending: () => true,
      daemon: {
        list: async () => [structuredClone(record)],
        status: async () => structuredClone(record),
        enqueue: vi.fn(),
        cancel: vi.fn(),
      },
    });
    const { host, port } = await control.start();
    cleanups.push(() => control.stop());
    writeFileSync(join(dir, "control-api.json"), JSON.stringify({ host, port }));
    writeFileSync(join(dir, "token"), token, { mode: 0o600 });
    const addr = controlApiAddress();
    await handshakeControlApi(addr);
    vi.mocked(connectDaemonIfRunning).mockResolvedValue({ addr } as never);
    const replay = vi.spyOn(control["bulk"], "execute");
    if (when === "before open") fail();
    else replay.mockResolvedValueOnce({ frames: [], terminalSeen: false, progressed: true });
    replay.mockImplementation(async () => {
      fail();
      throw Object.assign(new Error("cannot read events.jsonl"), { code: "EIO" });
    });
    await expect(followRun("run", true, addr)).rejects.toMatchObject(problem);
    expect(replay).toHaveBeenCalledTimes(when === "before open" ? 0 : 2);
    await expect(runWaitQuery({ runId: "run", waitMs: 0 })).rejects.toMatchObject(problem);
  },
);

describe("terminal staging through the production daemon wiring", () => {
  it("publishes both receipts of two successive small runs on a fresh store", async () => {
    const root = temp("cx-staging-wiring-");
    process.env.CLAUDEXOR_CONFIG_DIR = temp("cx-staging-wiring-config-");
    // A fresh store: nothing creates its body directory before the runs.
    const store = await EngineStore.open({
      daemonDir: join(root, "daemon"),
      workerEntry: resolve(import.meta.dirname, "../../daemon/dist/store/flusher-worker.js"),
    });
    cleanups.push(() => store.close());
    store.transaction(() => setGlobalGenerationInTx(store, createPartition(store, "global").pid));
    const graph = createSqlDaemonServices(store, { purgeFiles: async () => [] });
    cleanups.push(() => graph.close());
    const runtime = createSqlDaemonRuntime(graph, {
      server: { socketPath: join(root, "unused.sock"), token: "fixture" },
      authReadiness: () => ({ invalidate: () => {} }),
    });
    cleanups.push(() => runtime.stop());
    const staged: string[] = [];
    const rename = promises.rename;
    promises.rename = async (from, to) => {
      if (String(to).endsWith("run_facts.yaml")) staged.push(String(from));
      await rename(from, to);
    };
    syncBuiltinESMExports();
    cleanups.push(() => {
      promises.rename = rename;
      syncBuiltinESMExports();
    });
    for (const run of [1, 2]) {
      const workspace = temp(`cx-staging-wiring-ws${run}-`);
      writeFileSync(join(workspace, "task.txt"), "small\n");
      graph.projects.register({ root: workspace, idempotencyKey: workspace, clientId: "fixture" });
      const { id } = await runtime.client.enqueue({
        prompt: `small run ${run}`,
        mode: "agent",
        scope: { kind: "project", root: workspace },
        harnesses: ["fake-success"],
        access: "full",
        execution: { isolation: "live", delegated: true, workspaceRoot: workspace },
      });
      await vi.waitFor(
        async () => expect(TERMINAL.has((await runtime.client.status(id)).state)).toBe(true),
        { timeout: 60_000, interval: 50 },
      );
      expect(staged).toHaveLength(run);
    }
    expect(staged.every((path) => path.includes(join("final", ".run_facts.yaml.")))).toBe(true);
    if (fs.existsSync(store.paths.blobs))
      expect(readdirSync(store.paths.blobs).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

// The actual runner imports built workspace packages. Patch the native exports
// they bind to, restoring them before the next test. On the old synchronous
// path the queued health request cannot even start during the disk wait.
vi.mock("./daemon-run.js", () => ({ connectDaemonIfRunning: vi.fn() }));

it.each(["rename", "append", "ENOSPC"])(
  "holds before waiting for terminal %s and answers Stop when the runner settles",
  async (site) => {
    const root = temp("cx-io-");
    process.env.CLAUDEXOR_CONFIG_DIR = temp("cx-io-config-");
    const store = await EngineStore.open({
      daemonDir: join(root, "daemon"),
      workerEntry: resolve(import.meta.dirname, "../../daemon/dist/store/flusher-worker.js"),
    });
    cleanups.push(() => store.close());
    store.transaction(() => setGlobalGenerationInTx(store, createPartition(store, "global").pid));
    const graph = createSqlDaemonServices(store, { purgeFiles: async () => [] });
    cleanups.push(() => graph.close());
    let signal!: AbortSignal;
    let returned = false;
    const runtime = createSqlDaemonRuntime(graph, {
      server: { socketPath: join(root, "unused.sock"), token: "fixture", maxConcurrent: 1 },
      agent: (deps) => {
        const runner = createDaemonAgentRunner(deps);
        return (params, ctx) => {
          signal = ctx.signal;
          return runner(params, ctx).finally(() => {
            returned = true;
          });
        };
      },
      authReadiness: () => ({ invalidate: () => {} }),
    });
    cleanups.push(() => runtime.stop());
    const client = runtime.client;
    const control = new DaemonControlApiServer({
      daemon: client,
      token: "fixture",
      bus: runtime.bus,
      runObservations: sqlControlReadSources(
        () => graph,
        () => store.storeId,
      ).runObservations,
      pollMs: 5,
      terminalFilesPending: runtime.terminalFilesPending,
    });
    const { host, port } = await control.start();
    cleanups.push(() => control.stop());
    const addr = { baseUrl: `http://${host}:${port}`, token: "fixture" };
    vi.mocked(connectDaemonIfRunning).mockResolvedValue({ addr } as never);
    const workspace = temp("cx-io-ws-");
    writeFileSync(join(workspace, "task.txt"), "small\n");
    graph.projects.register({ root: workspace, idempotencyKey: workspace, clientId: "fixture" });
    const params = {
      prompt: "small run",
      mode: "agent",
      scope: { kind: "project", root: workspace },
      harnesses: ["fake-success"],
      access: "full",
      execution: { isolation: "live", delegated: true, workspaceRoot: workspace },
    };
    let release!: () => void, enter!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const entered = new Promise<void>((resolve) => (enter = resolve));
    let written!: () => void, finish!: () => void;
    const line = new Promise<void>((resolve) => (written = resolve));
    const publication = new Promise<void>((resolve) => (finish = resolve));
    let blocked = false;
    let health: Promise<number> | undefined;
    function holdSync() {
      if (health) return;
      const start = performance.now();
      health = new Promise((resolve) =>
        setImmediate(() => void client.health().then(() => resolve(performance.now() - start))),
      );
      blocked = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      enter();
    }
    const { renameSync, writeFileSync: write } = fs;
    const { rename, open } = promises;
    fs.renameSync = (from, to) => {
      if (site === "rename" && String(to).endsWith("run_facts.yaml")) holdSync();
      renameSync(from, to);
    };
    fs.writeFileSync = (path, data, opts) => {
      if (
        site === "append" &&
        String(path).endsWith("events.jsonl") &&
        String(data).includes('"type":"run.completed"')
      )
        holdSync();
      write(path, data, opts);
    };
    promises.rename = async (from, to) => {
      if (site !== "append" && String(to).endsWith("run_facts.yaml")) {
        enter();
        await gate;
        if (site === "ENOSPC") throw Object.assign(new Error("disk full"), { code: site });
      }
      return rename(from, to);
    };
    promises.open = async (...args) => {
      const handle = await open(...args);
      if (
        site === "append" &&
        String(args[0]).endsWith("events.jsonl") &&
        typeof args[1] === "number" &&
        args[1] & fs.constants.O_APPEND
      ) {
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async (...args) => {
          enter();
          await gate;
          await write(...args);
          written();
          await publication;
        };
      }
      return handle;
    };
    syncBuiltinESMExports();
    try {
      const { id } = await client.enqueue(params);
      await entered;
      if (blocked)
        throw new Error(`sync ${site} blocked queued health for ${Math.round(await health!)}ms`);
      await client.health();
      const other = await client.enqueue({ ...params, prompt: "another" });
      await client.cancel(other.id);
      expect((await client.status(other.id)).state).toBe("cancelled");
      const rec = await client.status(id);
      expect(rec.state).toBe("running");
      expect(runtime.terminalFilesPending(id)).toBe(true);
      const detail = async () => {
        const r = await controlApiFetch(addr, `/runs/${id}?includeFinalMessages=true`);
        const body = (await r.json()) as { lastSeq: number; finalMessages?: unknown };
        expect(r.status, JSON.stringify(body).slice(0, 400)).toBe(200);
        return body;
      };
      await expect(client.enqueue({ ...params, continueFrom: rec.runId })).rejects.toMatchObject({
        code: "predecessor_live",
      });
      const decision = storedTerminal(store, rec.runId!)!;
      const draft =
        site === "append"
          ? (
              await client.deferredMessage({
                request: { action: "create", predecessorId: id, prompt: "next", attachments: [] },
                idempotencyKey: "next",
              })
            ).draft
          : null;
      if (draft) expect(draft.state).toBe("waiting");
      let joining!: () => void;
      const joined = new Promise<void>((resolve) => (joining = resolve));
      const waitForJob = client.waitForJob.bind(client);
      vi.spyOn(client, "waitForJob").mockImplementation((job) => {
        joining();
        return waitForJob(job);
      });
      const stopping = controlApiFetch(addr, `/runs/${id}/control`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ control: { kind: "cancel" } }),
      }).then(async (stop) => ({
        returned,
        status: stop.status,
        body: await stop.json(),
        aborted: signal.aborted,
      }));
      await joined;
      expect(returned).toBe(false);
      if (draft)
        expect(await client.deferredMessageRead(draft.draftId)).toMatchObject({
          state: "held",
          hold: { code: "stop_requested" },
          successorJobId: null,
        });
      expect(runtime.terminalFilesPending(id)).toBe(true);
      const before = await detail();
      expect(before).toMatchObject({
        summary: { state: "running", outcomeFacts: null },
        runFacts: null,
        finalMessages: null,
      });
      const wait = (afterSeq: number) => runWaitQuery({ runId: id, afterSeq, waitMs: 0 });
      expect(await wait(before.lastSeq)).toMatchObject({
        status: "running",
        wakeReason: "timeout",
        events: [],
      });
      const stream = await controlApiFetch(addr, `/runs/${id}/events`);
      const listed = async () => {
        const response = await controlApiFetch(addr, `/runs/${id}/artifacts`);
        expect(response.status).toBe(200);
        return response.json();
      };
      const receipt = {
        artifacts: expect.arrayContaining([
          expect.objectContaining({ path: "final/run_facts.yaml" }),
        ]),
      };
      release();
      if (site === "append") {
        await line;
        const sealed = await detail();
        expect(sealed).not.toMatchObject(receipt);
        expect(await listed()).not.toMatchObject(receipt);
        expect(sealed).toMatchObject({
          summary: { state: "running", outcomeFacts: null },
          runFacts: null,
          finalMessages: null,
          lastSeq: before.lastSeq,
        });
        expect((await wait(before.lastSeq)).wakeReason).toBe("timeout");
        const event = await controlApiFetch(addr, `/runs/${id}/events/${before.lastSeq + 1}`);
        expect(event.status).toBe(404);
        await event.text();
        for (const file of ["final/run_facts.yaml", "events.jsonl", "final/final-messages.jsonl"]) {
          const raw = await controlApiFetch(addr, `/runs/${id}/artifacts/${file}`);
          expect(raw.status, file).toBe(409);
          expect(await raw.json()).toMatchObject({ code: "run_busy" });
        }
        finish();
      }
      const stopped = await stopping;
      expect(stopped.returned).toBe(true);
      const frames = await stream.text();
      if (site === "ENOSPC") {
        expect(stopped).toMatchObject({ status: 409, aborted: false });
        const problem = {
          code: "terminal_recovery_required",
          retryable: false,
          context: { runId: rec.runId, lifecycle: "succeeded", reason: site },
          message: expect.stringMatching(/terminal_recovery_required.*succeeded.*restart.*ENOSPC/),
        };
        const data = frames.split("event: error\ndata: ")[1]?.split("\n")[0];
        expect(JSON.parse(data ?? "null")).toMatchObject({ ...problem, fieldErrors: {} });
        expect(frames).not.toContain("event: run.completed");
        const unavailable = await controlApiFetch(addr, `/runs/${id}`);
        expect(unavailable.status).toBe(503);
        expect(await unavailable.json()).toMatchObject(problem);
        await expect(wait(before.lastSeq)).rejects.toMatchObject(problem);
        expect(storedTerminal(store, rec.runId!)).toEqual(decision);
        return;
      }
      expect(frames.match(/event: run.completed/g)).toHaveLength(1);
      const after = await detail();
      expect(after).toMatchObject(receipt);
      expect(await listed()).toMatchObject(receipt);
      expect(after).toMatchObject({
        summary: { state: "succeeded" },
        runFacts: { run_id: rec.runId },
      });
      expect(after.finalMessages).toMatchObject({
        state: "complete",
        path: "final/final-messages.jsonl",
      });
      const messages = await controlApiFetch(
        addr,
        `/runs/${id}/artifacts/final/final-messages.jsonl`,
      );
      expect(messages.status).toBe(200);
      expect((await messages.text()).length).toBeGreaterThan(0);
      expect(after.lastSeq).toBe(before.lastSeq + 1);
      expect(await wait(after.lastSeq)).toMatchObject({
        status: "succeeded",
        wakeReason: "terminal",
        events: [],
      });
      expect(await wait(before.lastSeq)).toMatchObject({
        status: "succeeded",
        events: [{ event: { type: "run.completed" } }],
      });
      // Wait through runJob's update after the runner returns, not just the second commit.
      await vi.waitFor(() => expect(runtime.server.admission(id)).toBeNull());
      const settled = await client.status(id);
      expect(storedTerminal(store, rec.runId!)).toEqual(decision);
      expect(settled).toMatchObject({
        state: "succeeded",
        finishedAt: decision.ts,
        result: { lifecycle: "succeeded", facts: decision.payload["facts"], runId: rec.runId },
      });
      expect(settled.errorCode).toBeUndefined();
      if (draft) {
        const held = { state: "held", hold: { code: "stop_requested" }, successorJobId: null };
        expect(await client.deferredMessageRead(draft.draftId)).toMatchObject(held);
        expect(stopped).toMatchObject({
          status: 200,
          body: {
            message: expect.stringContaining("now holds its next message"),
            deferredMessage: held,
          },
          aborted: false,
        });
      } else {
        expect(stopped).toMatchObject({
          status: 409,
          body: { code: "http_409", message: expect.stringContaining("has nothing to stop") },
          aborted: false,
        });
      }
    } finally {
      release();
      finish();
      Object.assign(fs, { renameSync, writeFileSync: write });
      Object.assign(promises, { rename, open });
      syncBuiltinESMExports();
    }
  },
  60000,
);
