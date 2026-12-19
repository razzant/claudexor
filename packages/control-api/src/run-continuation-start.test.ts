import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlRunStartRequest, ResolvedConfig, type CommandListQuery } from "@claudexor/schema";
import { afterAll, describe, expect, it } from "vitest";
import { resolveRunInputDefaults } from "../../orchestrator/src/run-input-resolution.js";
import { buildTaskContract } from "../../orchestrator/src/task-contract-builder.js";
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

async function postRun(base: string, body: unknown, suffix = ""): Promise<Response> {
  return globalThis.fetch(`${base}/v2/runs${suffix}`, {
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
  it("reports only unretained predecessors and keeps ordinary requests untouched", async () => {
    const ordinary = { mode: "ask", prompt: "x", scope: { kind: "none" } };
    expect(await resolveContinuationBody(fakeDaemon([]).daemon, ordinary)).toEqual({
      mode: "ask",
      prompt: "x",
      scope: { kind: "none" },
    });
    const root = tempDir();
    const runless = predecessor(root, { id: "job-q", runId: undefined });
    const { daemon } = fakeDaemon([predecessor(root), runless]);
    const read = (from: string) => readContinuationBody(daemon, { continueFrom: from, prompt: "" });
    const unknown = { continueFrom: "run-gone", prompt: "" };
    expect(await resolveContinuationBody(daemon, unknown)).toEqual({
      continueFrom: "run-gone",
      prompt: "",
    });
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

async function postSuccessor(record: DaemonRunRecord, body: Record<string, unknown>) {
  const { daemon, enqueued } = fakeDaemon([record]);
  await withServer(daemon, async (base) => {
    const response = await postRun(base, body);
    expect(response.status).toBe(200);
  });
  expect(enqueued).toHaveLength(1);
  return enqueued[0]!;
}

describe("POST /v2/runs with continueFrom", () => {
  it.each([
    [
      "an empty prompt",
      {},
      { continueFrom: "run-p", prompt: "" },
      { model: "claude-fable-5-1", continueModelInherited: true },
    ],
    [
      "a job handle",
      {},
      { continueFrom: "job-p", prompt: "", model: "claude-opus-5-5" },
      { model: "claude-opus-5-5", continueModelInherited: false },
    ],
    [
      "a bare continuation",
      { promptCacheTtl: "1h" },
      { continueFrom: "run-p" },
      { promptCacheTtl: "1h" },
    ],
    [
      "an explicit lifetime",
      { promptCacheTtl: "1h" },
      { continueFrom: "run-p", promptCacheTtl: "5m" },
      { promptCacheTtl: "5m" },
    ],
    ["default lifetime", {}, { continueFrom: "run-p" }, {}],
  ] as const)(
    "inherits the execution workspace for %s",
    async (_label, original, body, expected) => {
      const root = tempDir(),
        workspaceRoot = tempDir();
      const prior = predecessor(root);
      prior.params = {
        ...(prior.params as object),
        execution: { isolation: "live", delegated: true, workspaceRoot },
        tests: [{ program: "node", args: ["--version"], envAllowlist: [] }],
        ...original,
      };
      const sent = await postSuccessor(prior, body);
      expect(sent).toMatchObject({
        continueFrom: "run-p",
        prompt: "",
        mode: "agent",
        scope: { kind: "project", root },
        execution: { isolation: "live", delegated: true, workspaceRoot },
        harnesses: ["claude"],
        ...expected,
      });
      expect(sent).not.toHaveProperty("tests");
      if (!("promptCacheTtl" in expected)) expect(sent).not.toHaveProperty("promptCacheTtl");
    },
  );

  it.each([
    [{}, null],
    [{ model: "chosen" }, "models"],
    [{ models: { second: "chosen" } }, "model"],
    [{ harnesses: ["second"] }, "primaryHarness"],
    [{ primaryHarness: "second" }, "harnesses"],
  ] as const)("replaces related routing keys together for %o", async (override, absent) => {
    const prior = predecessor(tempDir());
    prior.params = {
      ...(prior.params as object),
      harnesses: ["first"],
      primaryHarness: "first",
      models: { first: "old" },
      model: "old",
    };
    const sent = await postSuccessor(prior, { continueFrom: "run-p", ...override });
    expect(sent).toMatchObject({ continueFrom: "run-p", ...override });
    if ("models" in override) expect(sent["models"]).toEqual(override.models);
    if (absent) expect(sent).not.toHaveProperty(absent);
    if ("model" in override || "models" in override)
      expect(sent).toHaveProperty("continueModelInherited", false);
    else
      expect(sent).toMatchObject({
        model: "old",
        models: { first: "old" },
        continueModelInherited: true,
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
      const forged = await postRun(base, { continueFrom: "run-p", continueModelInherited: true });
      expect(forged.status).toBe(400);
      expect(await forged.json()).toMatchObject({
        message: "continueModelInherited is server-owned",
      });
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
      Object.keys(models).length ? "routing_models:" : "routing_models: {}",
      ...map(models),
      Object.keys(efforts).length ? "routing_efforts:" : "routing_efforts: {}",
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
  const continueWith = (record: DaemonRunRecord, body: Record<string, unknown>) =>
    postSuccessor(record, { continueFrom: "run-p", prompt: "", ...body });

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

describe("Run replay: Cursor context routing", () => {
  const selector = "context/1m/gemini-4-neon-xhigh";
  const models = { cursor: selector };
  const efforts = { cursor: "xhigh" };
  function source(params: Record<string, unknown>, runDir?: string) {
    const root = tempDir();
    return predecessor(root, {
      runDir,
      params: {
        prompt: "p",
        mode: "agent",
        scope: { kind: "project", root },
        harnesses: ["cursor", "claude"],
        ...params,
      },
    });
  }

  async function replay(
    source: DaemonRunRecord,
    kind: "Continue" | "Exact Retry" | "Decision Rerun",
    body: Record<string, unknown> = {},
  ) {
    // /decision requires a run directory, even if it has no frozen routing.
    const record =
      kind === "Decision Rerun"
        ? { ...source, runDir: source.runDir ?? tempDir(), state: "succeeded" }
        : source;
    const { daemon, enqueued } = fakeDaemon([record]);
    await withServer(daemon, async (base) => {
      const response =
        kind === "Continue"
          ? await postRun(base, { continueFrom: "run-p", ...body })
          : kind === "Exact Retry"
            ? await postRun(base, {}, "/run-p/retry")
            : await postRun(
                base,
                { action: "rerun_with_feedback", feedback: "Address the review." },
                "/run-p/decision",
              );
      expect(response.status, await response.text()).toBe(200);
    });
    expect(enqueued).toHaveLength(1);
    return enqueued[0]!;
  }

  function route(body: unknown, primary: string | null, defaults: unknown = {}) {
    const {
      scope,
      prompt,
      mode,
      model,
      models,
      harnesses,
      primaryHarness,
      strictModel,
      effort,
      efforts,
    } = ControlRunStartRequest.parse(body);
    if (scope.kind !== "project") throw new Error("expected a project scope");
    const routing = { model, models, harnesses, primaryHarness, strictModel, effort, efforts };
    return resolveRunInputDefaults(
      { repoRoot: scope.root, prompt, mode, ...routing },
      {
        registryIds: ["cursor", "claude", "codex"],
        config: ResolvedConfig.parse({
          project: {},
          trust: {},
          global: { routing: { primary_harness: primary }, harnesses: defaults },
        }),
      },
    );
  }

  describe.each(["Continue", "Exact Retry", "Decision Rerun"] as const)("%s", (kind) => {
    it.each([
      ["cursor", "claude", "claude-fable-5-1"],
      ["claude", "cursor", "gemini-4-neon"],
    ] as const)(
      "keeps a context-shaped scalar on %s after switching primary to %s",
      async (from, to, native) => {
        // Naming the other lane's model can mask a replayed scalar after the switch.
        // With no primary, even a scalar masked by a named map still refuses.
        for (const named of [undefined, { [to]: native }]) {
          const original = source({ model: selector, ...(named && { models: named }) });
          const expectedModels = { ...named, [from]: selector };
          const expectedEfforts = from === "cursor" ? efforts : {};
          const initial = route(original.params, from);
          expect(initial.models).toEqual(expectedModels);
          expect(initial.efforts).toEqual(expectedEfforts);
          original.runDir = frozenRunDir(initial.models!, initial.efforts!);
          const next = await replay(original, kind);
          expect(next).not.toHaveProperty("model");
          for (const primary of [to, null]) {
            const routed = route(next, primary);
            expect(routed.primaryHarness).toBe(primary ?? undefined);
            expect(routed.models).toEqual(expectedModels);
            expect(routed.efforts).toEqual(expectedEfforts);
          }
        }
      },
    );

    it("does not revive a shadowed scalar when Settings switches to a lane without a model", async () => {
      const named = { claude: "claude-fable-5-1" };
      const original = source({ model: selector, models: named });
      const initial = route(original.params, "claude");
      expect(initial.models).toEqual(named);
      original.runDir = frozenRunDir(initial.models!, initial.efforts!);

      const result = await replay(original, kind);
      expect(result).not.toHaveProperty("model");
      for (const primary of ["cursor", null]) {
        const routed = route(result, primary);
        expect(routed.primaryHarness).toBe(primary ?? undefined);
        expect(routed.models).toEqual(named);
        expect(routed.efforts).toEqual({});
      }
    });

    it("keeps all exact frozen lanes without adding one at the new primary", async () => {
      const original = source({
        model: selector,
        models,
        harnesses: ["cursor", "claude", "codex"],
      });
      const initial = route(original.params, "claude");
      const expected = { ...models, claude: selector };
      expect(initial.models).toEqual(expected);
      original.runDir = frozenRunDir(initial.models!, initial.efforts!);

      const result = await replay(original, kind);
      expect(result).not.toHaveProperty("model");
      for (const primary of ["codex", null]) {
        const routed = route(result, primary);
        expect(routed.primaryHarness).toBe(primary ?? undefined);
        expect(routed.models).toEqual(expected);
        expect(routed.efforts).toEqual(efforts);
      }
    });

    it("keeps legacy scalar replay when the snapshot does not corroborate shadowing", async () => {
      const other = { claude: "claude-fable-5-1" };
      const runDir = frozenRunDir(other, {});
      for (const original of [
        source({ model: selector, models: other }),
        source({ model: selector, models: other }, frozenRunDir({}, {})),
        source({ model: selector, models: { claude: "another-model" } }, runDir),
        source({ model: selector, models: { ...other, cursor: "gemini-4-neon" } }, runDir),
        source({ model: selector }, runDir),
      ]) {
        const result = await replay(original, kind);
        expect(result["model"]).toBe(selector);
        expect(() => route(result, null)).toThrow("ambiguous without a primary harness");
      }
    });

    it("keeps a strict singleton context choice despite the current primary", async () => {
      const strict = { harnesses: ["cursor"], model: selector, strictModel: true };
      const result = await replay(source(strict, frozenRunDir(models, efforts)), kind);
      expect(result).toMatchObject(strict);
      expect(route(result, "claude")).toMatchObject({
        primaryHarness: "cursor",
        models,
        efforts,
      });
    });
  });

  it("Decision Rerun still takes current defaults for choices omitted from the request", async () => {
    const original = source({ model: selector });
    const initial = route(original.params, "claude", {
      cursor: { default_model: "gemini-4-neon", effort: "low" },
    });
    expect(initial.models).toEqual({ claude: selector, cursor: "gemini-4-neon" });
    original.runDir = frozenRunDir(initial.models!, initial.efforts!);

    const result = await replay(original, "Decision Rerun");
    expect(result).not.toHaveProperty("model");
    expect(result["models"]).toEqual({ claude: selector });
    expect(result).not.toHaveProperty("efforts");
    expect(
      route(result, "cursor", {
        cursor: { default_model: "gemini-4-neon-high", effort: "high" },
      }),
    ).toMatchObject({
      primaryHarness: "cursor",
      models: { claude: selector, cursor: "gemini-4-neon-high" },
      efforts: { cursor: "high" },
    });
  });

  it.each(["claude", "cursor"] as const)(
    "Decision Rerun distinguishes an explicit 1M choice from a matching old default (primary: %s)",
    async (originalPrimary) => {
      const named = { claude: "claude-fable-5-1" };
      const original = source({ model: selector, models: named });
      const oldDefaults = { cursor: { default_model: selector, effort: "xhigh" } };
      // Both contracts come from the same request and settings apart from the
      // primary. The frozen model and effort maps cannot tell them apart.
      const contracts = Object.fromEntries(
        (["claude", "cursor"] as const).map((primary) => [
          primary,
          buildTaskContract(route(original.params, primary, oldDefaults), "task-p", "agent", {}),
        ]),
      );
      for (const primary of ["claude", "cursor"] as const) {
        expect(contracts[primary]).toMatchObject({
          routing_primary: primary,
          routing_models: { ...named, cursor: selector },
          routing_efforts: efforts,
        });
      }
      const runDir = tempDir();
      mkdirSync(join(runDir, "context"));
      writeFileSync(
        join(runDir, "context", "task.yaml"),
        JSON.stringify(contracts[originalPrimary]),
      );

      const result = await replay({ ...original, runDir }, "Decision Rerun");
      expect(result).not.toHaveProperty("model");
      expect(result).not.toHaveProperty("primaryHarness");
      expect(result).not.toHaveProperty("efforts");
      const explicit = originalPrimary === "cursor";
      expect(result["models"]).toEqual(explicit ? { ...named, cursor: selector } : named);
      const standard = "context/300k/gemini-4-neon-high";
      const routed = route(result, explicit ? "claude" : "cursor", {
        cursor: { default_model: standard, effort: "high" },
      });
      expect(routed.models).toEqual({ ...named, cursor: explicit ? selector : standard });
      expect(routed.efforts).toEqual({ cursor: explicit ? "xhigh" : "high" });
    },
  );

  it("Continue carries a Settings-only selector and its level, but not a native default", async () => {
    const recordedEfforts: Record<string, string>[] = [
      { claude: "low", ...efforts },
      { claude: "low" },
    ];
    for (const recorded of recordedEfforts) {
      const frozen = frozenRunDir({ ...models, claude: "claude-fable-5-1" }, recorded);
      const result = await replay(source({}, frozen), "Continue");
      expect(result["models"]).toEqual(models);
      expect(result["efforts"]).toEqual(efforts);
    }
  });

  it("Continue takes explicit replacement models instead of the inherited pair", async () => {
    const original = source({ model: selector }, frozenRunDir(models, efforts));
    const replacement = { claude: "claude-fable-5-1" };
    const result = await replay(original, "Continue", { models: replacement });
    expect(result["models"]).toEqual(replacement);
    expect(result).not.toHaveProperty("model");
    expect(result).not.toHaveProperty("efforts");
    expect(route(result, null).models).toEqual(replacement);
  });

  it("Continue honors a fresh explicit context choice that was previously shadowed", async () => {
    const named = { claude: "claude-fable-5-1" };
    const original = source({ model: selector, models: named }, frozenRunDir(named, {}));
    const result = await replay(original, "Continue", { model: selector });
    expect(result["model"]).toBe(selector);
    expect(result).not.toHaveProperty("models");
    expect(route(result, "cursor")).toMatchObject({ models, efforts });
  });

  it("Exact Retry keeps a strict singleton scalar and its explicit or frozen effort", async () => {
    const strict = { harnesses: ["cursor"], model: selector, strictModel: true };
    for (const runDir of [undefined, frozenRunDir(models, {})]) {
      const result = await replay(source(strict, runDir), "Exact Retry");
      expect(result).toMatchObject({ ...strict, efforts, retryOf: "run-p" });
    }
    const frozen = frozenRunDir(models, { cursor: "high" });
    for (const explicit of [{}, { cursor: "low" }]) {
      const result = await replay(source({ ...strict, efforts: explicit }, frozen), "Exact Retry");
      expect(result["efforts"]).toEqual({ cursor: "high", ...explicit });
    }
    const scalar = await replay(source({ ...strict, effort: "low" }), "Exact Retry");
    expect(scalar["effort"]).toBe("low");
    expect(scalar).not.toHaveProperty("efforts");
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
