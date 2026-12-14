import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandListQuery } from "@claudexor/schema";
import { afterAll, describe, expect, it } from "vitest";
import { DaemonControlApiServer } from "./daemon-server.js";
import type { DaemonFacadeClient, DaemonRunRecord } from "./run-record.js";
import { readContinuationBody, resolveContinuationBody } from "./run-continuation-start.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-continue-start-")));
  dirs.push(dir);
  return dir;
}

function fakeDaemon(records: DaemonRunRecord[]) {
  const enqueued: Record<string, unknown>[] = [];
  const daemon: DaemonFacadeClient = {
    async enqueue(params) {
      const id = `job-${enqueued.length + 1}`;
      enqueued.push(params as Record<string, unknown>);
      records.push({ id, state: "running", runId: `run-${id}`, runDir: "/tmp/r", params });
      return { id, state: "running" };
    },
    async findAccepted() {
      return null;
    },
    async status(id) {
      return records.find((record) => record.id === id)!;
    },
    async list(query?: CommandListQuery) {
      const id = query && "id" in query ? query.id : undefined;
      return id ? records.filter((r) => r.id === id || r.runId === id) : [...records];
    },
    async cancel() {
      return {};
    },
  };
  return { daemon, enqueued };
}

function predecessor(root: string, overrides: Partial<DaemonRunRecord> = {}): DaemonRunRecord {
  return {
    id: "job-p",
    runId: "run-p",
    state: "failed",
    params: {
      prompt: "build the dashboard",
      mode: "agent",
      scope: { kind: "project", root },
      execution: { isolation: "live", delegated: true, workspaceRoot: root },
      harnesses: ["claude"],
      model: "claude-fable-5-1",
    },
    ...overrides,
  };
}

async function postRun(base: string, body: unknown): Promise<Response> {
  return globalThis.fetch(`${base}/v2/runs`, {
    method: "POST",
    headers: {
      authorization: "Bearer tok",
      "content-type": "application/json",
      "X-Claudexor-Protocol-Major": "3",
      "Idempotency-Key": `k-${crypto.randomUUID()}`,
    },
    body: JSON.stringify(body),
  });
}

async function withServer(daemon: DaemonFacadeClient, fn: (base: string) => Promise<void>) {
  const server = new DaemonControlApiServer({ token: "tok", daemon, pollMs: 5 });
  const { host, port } = await server.start();
  try {
    await fn(`http://${host}:${port}`);
  } finally {
    await server.stop();
  }
}

describe("resolveContinuationBody", () => {
  it("fills omitted keys from the predecessor before defaults; explicit keys win", async () => {
    const root = tempDir();
    const { daemon } = fakeDaemon([predecessor(root)]);
    const resolved = (await resolveContinuationBody(daemon, {
      continueFrom: "job-p",
      prompt: "",
      model: "claude-opus-5-5",
    })) as Record<string, unknown>;
    expect(resolved).toMatchObject({
      continueFrom: "run-p",
      prompt: "",
      mode: "agent",
      scope: { kind: "project", root },
      execution: { isolation: "live", delegated: true, workspaceRoot: root },
      harnesses: ["claude"],
      model: "claude-opus-5-5",
    });
    // Not part of what a continuation needs: never inherited.
    expect(resolved).not.toHaveProperty("tests");
  });

  it("leaves ordinary requests and unknown predecessors untouched", async () => {
    const { daemon } = fakeDaemon([]);
    const ordinary = { prompt: "x" };
    expect(await resolveContinuationBody(daemon, ordinary)).toBe(ordinary);
    const unknown = { continueFrom: "run-gone", prompt: "" };
    expect(await resolveContinuationBody(daemon, unknown)).toBe(unknown);
  });

  it("reports only a predecessor no retained record answers to as unrecovered", async () => {
    const root = tempDir();
    const runless = predecessor(root, { id: "job-q", runId: undefined });
    const { daemon } = fakeDaemon([predecessor(root), runless]);
    const read = (from: string) => readContinuationBody(daemon, { continueFrom: from, prompt: "" });
    expect(await read("run-gone")).toEqual({
      body: { continueFrom: "run-gone", prompt: "" },
      unrecovered: "run-gone",
    });
    // Admission never accepts a successor of a run-less predecessor: its raw body is canonical.
    expect(await read("job-q")).toEqual({
      body: { continueFrom: "job-q", prompt: "" },
      unrecovered: null,
      unbound: "terminal",
    });
    expect(await read("job-p")).toMatchObject({
      body: { continueFrom: "run-p", scope: { kind: "project", root } },
      unrecovered: null,
    });
  });
});

describe("POST /v2/runs with continueFrom", () => {
  it("enqueues the successor with the inherited workspace and an empty continuation prompt", async () => {
    const root = tempDir();
    const { daemon, enqueued } = fakeDaemon([predecessor(root)]);
    await withServer(daemon, async (base) => {
      const response = await postRun(base, { continueFrom: "run-p", prompt: "" });
      expect(response.status).toBe(200);
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]).toMatchObject({
        continueFrom: "run-p",
        prompt: "",
        mode: "agent",
        scope: { kind: "project", root },
        execution: { isolation: "live", workspaceRoot: root },
        model: "claude-fable-5-1",
      });
    });
  });

  it("answers superseded with the chain head, and the thread/unknown refusals typed", async () => {
    const root = tempDir();
    const records = [
      predecessor(root),
      {
        id: "job-s",
        runId: "run-s",
        state: "running",
        params: { continueFrom: "run-p", prompt: "" },
      },
    ];
    const { daemon, enqueued } = fakeDaemon(records);
    await withServer(daemon, async (base) => {
      const superseded = await postRun(base, { continueFrom: "run-p", prompt: "" });
      expect(superseded.status).toBe(409);
      expect(await superseded.json()).toMatchObject({
        code: "continuation_superseded",
        retryable: false,
        context: { runId: "run-p", head: "run-s" },
      });
      const thread = await postRun(base, { continueFrom: "run-s", threadId: "th-1", prompt: "" });
      expect(thread.status).toBe(400);
      expect(await thread.json()).toMatchObject({ code: "continue_from_with_thread" });
      const unknown = await postRun(base, {
        continueFrom: "run-elsewhere",
        prompt: "",
        scope: { kind: "project", root },
      });
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toMatchObject({ code: "predecessor_unknown" });
      // Only a continuation may carry an empty prompt.
      const blank = await postRun(base, { prompt: " ", scope: { kind: "project", root } });
      expect(blank.status).toBe(400);
    });
    expect(enqueued).toHaveLength(0);
  });
});

/** A predecessor run dir whose frozen contract says what governed each lane. */
function frozenRunDir(models: Record<string, string>, efforts: Record<string, string>): string {
  const runDir = tempDir();
  mkdirSync(join(runDir, "context"), { recursive: true });
  const map = (m: Record<string, string>) =>
    Object.entries(m).map(([harness, value]) => `  ${harness}: ${JSON.stringify(value)}`);
  writeFileSync(
    join(runDir, "context", "task.yaml"),
    [
      "schema_version: 2",
      "task_id: task-p",
      "created_at: 2026-07-15T00:00:00.000Z",
      "repo:",
      `  root: ${JSON.stringify(runDir)}`,
      "  base_ref: HEAD",
      "mode:",
      "  kind: agent",
      "user_intent:",
      "  raw: test run",
      "routing_models:",
      ...map(models),
      "routing_efforts:",
      ...map(efforts),
      "tests:",
      "  commands: []",
      "",
    ].join("\n"),
  );
  return runDir;
}

describe("POST /v2/runs continueFrom: a family lane keeps its effective effort (W1 residual 2)", () => {
  // The predecessor ran cursor on `family/grok-4.7` and claude on a native id;
  // its request named no effort (settings decided), the contract froze both.
  const familyPredecessor = (root: string, params: Record<string, unknown> = {}) =>
    predecessor(root, {
      runDir: frozenRunDir(
        { cursor: "family/grok-4.7", claude: "claude-fable-5-1" },
        { cursor: "high", claude: "low" },
      ),
      params: {
        prompt: "build the dashboard",
        mode: "agent",
        scope: { kind: "project", root },
        execution: { isolation: "live", delegated: true, workspaceRoot: root },
        harnesses: ["cursor", "claude"],
        primaryHarness: "cursor",
        models: { cursor: "family/grok-4.7", claude: "claude-fable-5-1" },
        ...params,
      },
    });
  const continueWith = async (record: DaemonRunRecord, body: Record<string, unknown>) => {
    const { daemon, enqueued } = fakeDaemon([record]);
    await withServer(daemon, async (base) => {
      const response = await postRun(base, { continueFrom: "run-p", prompt: "", ...body });
      expect(response.status).toBe(200);
    });
    expect(enqueued).toHaveLength(1);
    return enqueued[0]!;
  };

  it("an inherited family selector inherits only its lane's frozen effort", async () => {
    const successor = await continueWith(familyPredecessor(tempDir()), {});
    expect(successor["models"]).toEqual({
      cursor: "family/grok-4.7",
      claude: "claude-fable-5-1",
    });
    // The native claude lane keeps resolving its effort as before.
    expect(successor["efforts"]).toEqual({ cursor: "high" });
    expect(successor).not.toHaveProperty("effort");
  });

  it("an explicit effort or efforts override wins for the lane it names", async () => {
    const scalar = await continueWith(familyPredecessor(tempDir()), { effort: "low" });
    expect(scalar["effort"]).toBe("low");
    expect(scalar).not.toHaveProperty("efforts");
    const map = await continueWith(familyPredecessor(tempDir()), { efforts: { cursor: "low" } });
    expect(map["efforts"]).toEqual({ cursor: "low" });
  });

  it("with two family lanes an efforts entry wins only for its harness; the other lane keeps its level", async () => {
    // Documented override: an `efforts` entry wins for its harness, a scalar for every lane.
    const twoLanes = (root: string) =>
      predecessor(root, {
        runDir: frozenRunDir(
          { cursor: "family/grok-4.7", agy: "family/gemini-4-flash", claude: "claude-fable-5-1" },
          { cursor: "high", agy: "low", claude: "low" },
        ),
        params: {
          prompt: "p",
          mode: "agent",
          scope: { kind: "project", root },
          execution: { isolation: "live", delegated: true, workspaceRoot: root },
          harnesses: ["cursor", "agy", "claude"],
          primaryHarness: "cursor",
          models: {
            cursor: "family/grok-4.7",
            agy: "family/gemini-4-flash",
            claude: "claude-fable-5-1",
          },
        },
      });
    const one = await continueWith(twoLanes(tempDir()), { efforts: { cursor: "medium" } });
    expect(one["efforts"]).toEqual({ cursor: "medium", agy: "low" });
    // A native lane's entry is the caller's; the native lane never inherits one.
    const native = await continueWith(twoLanes(tempDir()), { efforts: { claude: "max" } });
    expect(native["efforts"]).toEqual({ cursor: "high", agy: "low", claude: "max" });
    const scalar = await continueWith(twoLanes(tempDir()), { effort: "medium" });
    expect(scalar).not.toHaveProperty("efforts");
  });

  it("an explicit model inherits no effort; a native predecessor is unchanged", async () => {
    const explicit = await continueWith(familyPredecessor(tempDir()), {
      models: { cursor: "family/grok-4.7" },
    });
    expect(explicit).not.toHaveProperty("efforts");
    const root = tempDir();
    const native = await continueWith(
      predecessor(root, {
        runDir: frozenRunDir({ claude: "claude-fable-5-1" }, { claude: "low" }),
      }),
      {},
    );
    expect(native["model"]).toBe("claude-fable-5-1");
    expect(native).not.toHaveProperty("efforts");
    expect(native).not.toHaveProperty("effort");
  });

  it("without a contract the accepted request's effort is used; with none the successor carries none", async () => {
    const root = tempDir();
    const handle = (params: Record<string, unknown>) =>
      predecessor(root, {
        params: {
          prompt: "p",
          mode: "agent",
          scope: { kind: "project", root },
          execution: { isolation: "live", delegated: true, workspaceRoot: root },
          harnesses: ["cursor"],
          model: "family/grok-4.7",
          ...params,
        },
      });
    expect((await continueWith(handle({ effort: "high" }), {}))["efforts"]).toEqual({
      cursor: "high",
    });
    // No valid effort ever existed: nothing is invented (the engine keeps its typed refusal).
    const none = await continueWith(handle({}), {});
    expect(none).not.toHaveProperty("efforts");
    expect(none).not.toHaveProperty("effort");
  });

  it("a native models entry for the primary wins over a scalar family: no level is inherited", async () => {
    const root = tempDir();
    const record = predecessor(root, {
      params: {
        prompt: "p",
        mode: "agent",
        scope: { kind: "project", root },
        execution: { isolation: "live", delegated: true, workspaceRoot: root },
        harnesses: ["cursor"],
        model: "family/grok-4.7",
        models: { cursor: "grok-4.7-high" },
        effort: "low",
      },
    });
    const successor = await continueWith(record, {});
    expect(successor["models"]).toEqual({ cursor: "grok-4.7-high" });
    // A native lane inherits no effort, as when the scalar names no family.
    expect(successor).not.toHaveProperty("efforts");
    expect(successor).not.toHaveProperty("effort");
  });
});

describe("POST /v2/runs continueFrom: a Settings-chosen family lane stays frozen (W2 item 6)", () => {
  it("a selector only the contract names (a Settings default chose it) is carried with its level", async () => {
    const root = tempDir();
    const record = predecessor(root, {
      runDir: frozenRunDir(
        { cursor: "family/grok-4.7", claude: "claude-fable-5-1" },
        { cursor: "high", claude: "low" },
      ),
      params: {
        prompt: "p",
        mode: "agent",
        scope: { kind: "project", root },
        execution: { isolation: "live", delegated: true, workspaceRoot: root },
        harnesses: ["cursor", "claude"],
        primaryHarness: "cursor",
        // The request named only claude's model: cursor's came from Settings.
        models: { claude: "claude-fable-5-1" },
      },
    });
    const { daemon, enqueued } = fakeDaemon([record]);
    await withServer(daemon, async (base) => {
      const response = await postRun(base, { continueFrom: "run-p", prompt: "" });
      expect(response.status).toBe(200);
    });
    // A later Settings change cannot re-route the inherited lane.
    expect(enqueued[0]?.["models"]).toEqual({
      cursor: "family/grok-4.7",
      claude: "claude-fable-5-1",
    });
    expect(enqueued[0]?.["efforts"]).toEqual({ cursor: "high" });
  });

  it("a malformed efforts is left for the request parser to refuse, never coerced", async () => {
    const root = tempDir();
    const record = predecessor(root, {
      runDir: frozenRunDir({ cursor: "family/grok-4.7" }, { cursor: "high" }),
      params: {
        prompt: "p",
        mode: "agent",
        scope: { kind: "project", root },
        execution: { isolation: "live", delegated: true, workspaceRoot: root },
        harnesses: ["cursor"],
        model: "family/grok-4.7",
      },
    });
    const { daemon, enqueued } = fakeDaemon([record]);
    await withServer(daemon, async (base) => {
      const response = await postRun(base, { continueFrom: "run-p", prompt: "", efforts: [] });
      expect(response.status).toBe(400);
    });
    expect(enqueued).toEqual([]);
  });
});

describe("GET /v2/runs/:id continuation facts", () => {
  it("serves summary.resumable and summary.continuity from the run's artifacts", async () => {
    const runDir = tempDir();
    mkdirSync(join(runDir, "final"), { recursive: true });
    const resumable = {
      cause: "transport",
      resetsAt: null,
      limitWindow: null,
      limitEvidence: null,
      carriers: ["native", "packet"],
      limitCode: null,
      session: { harness: "codex", nativeSessionId: "th-1", holderProfileId: null },
      workspace: { kind: "in_place", root: runDir },
    };
    writeFileSync(join(runDir, "final", "resumable.yaml"), JSON.stringify(resumable));
    const receipt = {
      tryIndex: 1,
      attemptId: "a01",
      carrier: "native",
      cause: "transport",
      from: { runId: "run-c", attemptId: "a01", profileId: null },
      to: { profileId: null },
      workspace: "same_root",
      memory: "full",
      instructions: "as_sent",
      reingestedTokens: null,
      observedModel: "gpt-6-sol",
      modelMismatch: null,
      identityCheck: "matched_before_effects",
      inputDelivery: "confirmed",
    };
    writeFileSync(
      join(runDir, "events.jsonl"),
      `${JSON.stringify({ seq: 1, ts: "2026-10-06T00:00:00.000Z", run_id: "run-c", task_id: "t", type: "run.continuity", payload: { receipt } })}\n`,
    );
    const { daemon } = fakeDaemon([
      { id: "job-c", runId: "run-c", state: "failed", runDir, params: { continueFrom: "run-p" } },
    ]);
    await withServer(daemon, async (base) => {
      const response = await globalThis.fetch(`${base}/v2/runs/run-c`, {
        headers: { authorization: "Bearer tok", "X-Claudexor-Protocol-Major": "3" },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { summary: Record<string, unknown> };
      expect(body.summary).toMatchObject({
        continueFrom: "run-p",
        resumable,
        continuity: [receipt],
        retainedEnvelope: null,
      });
    });
  });
});
