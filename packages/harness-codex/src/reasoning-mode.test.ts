/**
 * The exact Codex reasoning mode (`spec.reasoning_mode`). The run gate checks
 * only its parameters and transport and publishes nothing; the serving
 * app-server must serve the model with the mode before any thread starts, its
 * thread answer must echo both before the task is sent, and only the run's
 * newest own root turn's record observes it. Every model id, cursor, thread and
 * catalog here is invented.
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import {
  CodexMalformedReply,
  CodexRpcError,
  CodexServerRequestRefusal,
  type JsonObject,
} from "./app-server-protocol.js";
import { codexRunEffortResolution } from "./effort-gate.js";
import { clearCodexEffortCache, type CodexEffortCatalog } from "./effort-probe.js";
import { decorateCodexEvent, type CodexEventDecoration } from "./event-decoration.js";
import {
  CODEX_REASONING_MODE_REFUSAL,
  CodexReasoningModeRefusal,
  admitCodexReasoningMode,
  codexPreTurnFailure,
  confirmCodexReasoningMode,
} from "./reasoning-mode.js";
import { resetRolloutReadStatsForTests, rolloutReadStatsForTests } from "./rollout-file.js";

// The gate reads the catalog through the real cache; give the synthetic program
// a known identity so no version process is launched.
vi.mock("@claudexor/core", async (original) => ({
  ...(await original<typeof import("@claudexor/core")>()),
  observeHarnessProgram: vi.fn(async (_program, _env, bin) => ({
    selection: null,
    program: { path: bin ?? "/fixture/codex", version: "1.0.0" },
    key: `${bin ?? "codex"}:1.0.0`,
  })),
}));

const MODE = "persistent";
const spec = (extra: Record<string, unknown> = {}): HarnessRunSpec =>
  HarnessRunSpec.parse({
    session_id: "s",
    intent: "explain",
    prompt: "p",
    cwd: "/w",
    model_hint: "model-a",
    reasoning_mode: MODE,
    ...extra,
  });

const exactReceipt = (observed: string | null = null) => ({
  requested: MODE,
  submitted: MODE,
  resolution: "exact",
  source: "live_probe",
  parameter: "model_reasoning_effort",
  observed,
  observedSource: observed === null ? null : "codex.turn_context.effort",
});

/** The typed refusal before any task, carrying the rejected receipt that states it. */
async function refusal(promise: Promise<unknown>): Promise<CodexReasoningModeRefusal> {
  const error = await promise.then(
    () => null,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(CodexReasoningModeRefusal);
  const refused = error as CodexReasoningModeRefusal;
  expect(refused.code).toBe(CODEX_REASONING_MODE_REFUSAL);
  expect(refused.message).toContain("no task was sent");
  expect(refused.receipt).toMatchObject({
    requested: MODE,
    submitted: null,
    resolution: "rejected",
    observed: null,
    reason: refused.message,
  });
  return refused;
}

describe("the run gate checks only the mode's parameters and transport", () => {
  // Consistent vendor ladders: the sibling's strongest common level is `hyper`.
  const LADDER = ["low", "high", "ultra", "hyper"];
  const CATALOG: CodexEffortCatalog = {
    models: {
      "model-a": { levels: [...LADDER, MODE], default: "high" },
      "model-cap": { levels: LADDER, default: "high" },
    },
    defaultModel: "model-a",
  };

  beforeEach(() => clearCodexEffortCache());
  afterEach(() => clearCodexEffortCache());

  type GateSpec = Partial<Pick<HarnessRunSpec, "model_hint" | "effort_hint" | "reasoning_mode">>;
  /** `appServer` false is the adapter without its app-server transport (exec only). */
  function gate(extra: GateSpec, catalog: CodexEffortCatalog | null = CATALOG, appServer = true) {
    const detectVersion = vi.fn(async () => "codex-cli 0.177.1");
    const probeEfforts = vi.fn(async () => catalog);
    const resolved = codexRunEffortResolution(
      { session_id: "s", model_hint: null, effort_hint: null, ...extra },
      {
        probeEfforts,
        nowMs: () => 0,
        detectVersion,
        ...(appServer ? { runAppServer: () => undefined } : {}),
      },
      { CODEX_HOME: "/tmp/claudexor-reasoning-mode-home" },
    );
    return { resolved, detectVersion, probeEfforts };
  }

  // A catalog, live or recorded, never proves the mode; only the serving app-server does.
  it.each([
    ["a live list carrying it", "model-a", CATALOG],
    ["a live list lacking it", "model-cap", CATALOG],
    ["a recorded snapshot", "model-a", null],
  ])("prepares the mode on %s without publishing or ranking it", async (_name, model, catalog) => {
    const { resolved, detectVersion } = gate({ model_hint: model, reasoning_mode: MODE }, catalog);
    const { resolution, event, disclosure } = await resolved;
    expect(resolution).toEqual(exactReceipt());
    expect(event).toBeNull();
    expect(disclosure).toBeNull();
    expect(detectVersion).not.toHaveBeenCalled();
  });

  it("keeps the ordinary effort seam: the same word as an effort ranks on the model's ladder", async () => {
    const legacy = await gate({ model_hint: "model-cap", effort_hint: MODE }).resolved;
    expect(legacy.resolution).toMatchObject({ submitted: "hyper", resolution: "downward" });
    expect(legacy.event?.effort_resolution).toEqual(legacy.resolution);
  });

  it.each([
    ["no explicit model", { model_hint: null }, true, "needs an explicit model"],
    [
      "a competing effort",
      { model_hint: "model-a", effort_hint: "max" },
      true,
      "cannot be combined with effort max",
    ],
    [
      "the exec transport",
      { model_hint: "model-a" },
      false,
      "the codex exec transport cannot prove reasoning mode persistent",
    ],
  ])("refuses %s before any probe, submitting nothing", async (_name, extra, appServer, reason) => {
    const { resolved, probeEfforts, detectVersion } = gate(
      { reasoning_mode: MODE, ...(extra as GateSpec) },
      CATALOG,
      appServer,
    );
    const { resolution, event } = await resolved;
    expect(resolution).toMatchObject({
      requested: MODE,
      submitted: null,
      resolution: "rejected",
      source: "adapter",
      observed: null,
    });
    expect(resolution.reason).toContain(reason);
    expect(resolution.reason).toContain("no task was sent");
    expect(event).toMatchObject({
      type: "status",
      effort_resolution: resolution,
      payload: { code: CODEX_REASONING_MODE_REFUSAL },
    });
    expect(probeEfforts).not.toHaveBeenCalled();
    expect(detectVersion).not.toHaveBeenCalled();
  });
});

describe("the serving app-server proves the mode before any thread", () => {
  const entry = (
    model: string,
    levels: unknown[] = ["low", "high", MODE],
    id: unknown = model,
  ) => ({
    id,
    model,
    hidden: false,
    supportedReasoningEfforts: levels.map((reasoningEffort) => ({ reasoningEffort })),
    defaultReasoningEffort: "high",
    isDefault: false,
  });
  const page = (data: unknown, nextCursor: unknown = null): JsonObject => ({ data, nextCursor });

  /** A model/list endpoint answering `pages` in order (the last one repeats). */
  function server(...pages: Array<JsonObject | Error>) {
    const calls: Array<[string, JsonObject]> = [];
    const request = async (method: string, params: JsonObject): Promise<JsonObject> => {
      calls.push([method, params]);
      const answer = pages[Math.min(calls.length, pages.length) - 1]!;
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return { calls, request };
  }
  const admit = (
    request: (method: string, params: JsonObject) => Promise<JsonObject>,
    extra: { spec?: HarnessRunSpec; managedSubscription?: boolean; effort?: string | null } = {},
  ) =>
    admitCodexReasoningMode(
      { spec: spec(), managedSubscription: true, effort: MODE, ...extra },
      request,
    );

  it("asks nothing without a mode", async () => {
    const { calls, request } = server(page([]));
    await admit(request, { spec: spec({ reasoning_mode: undefined }), managedSubscription: false });
    expect(calls).toEqual([]);
  });

  it("admits the one entry serving the model across pages, under any preset id", async () => {
    const { calls, request } = server(
      // An id naming the model proves nothing: this entry serves another one.
      page([entry("model-b"), entry("model-x", ["low", MODE], "model-a")], "cursor-1"),
      page([entry("model-a", ["low", "high", MODE], "preset-a")], null),
    );
    await admit(request);
    expect(calls).toEqual([
      ["model/list", {}],
      ["model/list", { cursor: "cursor-1" }],
    ]);
  });

  it.each([
    ["another route", { managedSubscription: false }, "native subscription route"],
    ["another submitted effort", { effort: "max" }, "must be submitted itself"],
    ["no submitted effort", { effort: null }, "must be submitted itself"],
    ["no explicit model", { spec: spec({ model_hint: null }) }, "must be submitted itself"],
  ])("refuses %s without asking the server", async (_name, extra, detail) => {
    const { calls, request } = server(page([entry("model-a")]));
    const refused = await refusal(admit(request, extra));
    expect(refused.message).toContain(detail);
    expect(refused.receipt.source).toBe("adapter");
    expect(calls).toEqual([]);
  });

  it.each([
    [
      "an explicit JSON-RPC refusal",
      [new CodexRpcError(-32603, "listing failed")],
      "refused to list its models (listing failed)",
    ],
    [
      "an unusable reply",
      [new CodexMalformedReply()],
      "refused to list its models (Codex app-server returned a malformed JSON-RPC result)",
    ],
    ["a page without data", [page(null)], "malformed model/list page"],
    ["a non-string cursor", [page([], 5)], "malformed model/list page"],
    ["an empty cursor", [page([], "")], "malformed model/list page"],
    ["an absent cursor", [{ data: [] }], "malformed model/list page"],
    ["a repeated cursor", [page([], "cursor-1")], "repeated a page cursor"],
    ["an unserved model", [page([entry("model-b")])], "does not serve model model-a"],
    [
      "a model named only by an entry's id",
      [page([entry("model-b", ["low", MODE], "model-a")])],
      "does not serve model model-a",
    ],
    [
      "a model served twice across pages",
      [page([entry("model-a")], "cursor-1"), page([entry("model-a", [MODE], "preset-a")])],
      "lists 2 entries serving model model-a",
    ],
    [
      "a ladder that is not a list",
      [page([{ ...entry("model-a"), supportedReasoningEfforts: {} }])],
      "readable ladder",
    ],
    [
      "an option without a level",
      [page([entry("model-a", ["high", undefined])])],
      "readable ladder",
    ],
    ["an entry without an id", [page([{ ...entry("model-a"), id: undefined }])], "readable ladder"],
    [
      "a ladder without the mode",
      [page([entry("model-a", ["low", "high", "hyper"])])],
      "does not list persistent for model model-a",
    ],
  ])("refuses %s", async (_name, pages, detail) => {
    const { request } = server(...(pages as Array<JsonObject | Error>));
    const refused = await refusal(admit(request));
    expect(refused.message).toContain(detail);
    expect(refused.receipt.source).toBe("live_probe");
  });

  it.each([
    ["a process failure", new Error("Codex app-server exited before the run completed (code 1)")],
    [
      "a missing required method",
      new CodexServerRequestRefusal("codex_capability_unsupported", "model/list unsupported"),
    ],
  ])("keeps %s as its own report", async (_name, failure) => {
    const { request } = server(failure);
    await expect(admit(request)).rejects.toBe(failure);
  });

  it("stops a list that never ends", async () => {
    let count = 0;
    const request = async (): Promise<JsonObject> => page([], `cursor-${(count += 1)}`);
    expect((await refusal(admit(request))).message).toContain("did not end within 50 pages");
    expect(count).toBe(50);
  });
});

describe("the thread answer must echo the exact model and mode", () => {
  const reply = (extra: JsonObject = {}): JsonObject => ({
    thread: { id: "thread-1" },
    model: "model-a",
    reasoningEffort: MODE,
    ...extra,
  });
  const confirm = (answer: Promise<JsonObject>, extra?: Record<string, unknown>) =>
    confirmCodexReasoningMode(spec(extra), "thread/start", answer);

  it("returns the echoing reply, and any answer as it is without a mode", async () => {
    const echoed = reply();
    await expect(confirm(Promise.resolve(echoed))).resolves.toBe(echoed);
    const ordinary = { reasoningEffort: null };
    await expect(confirm(Promise.resolve(ordinary), { reasoning_mode: undefined })).resolves.toBe(
      ordinary,
    );
    const failure = new CodexRpcError(-32603, "config rejected");
    await expect(confirm(Promise.reject(failure), { reasoning_mode: undefined })).rejects.toBe(
      failure,
    );
  });

  it.each([
    ["another model", reply({ model: "model-b" }), '"model-b" at "persistent"'],
    ["a retired mode", reply({ reasoningEffort: null }), '"model-a" at null'],
    ["another level", reply({ reasoningEffort: "max" }), '"model-a" at "max"'],
    ["no echo", { thread: { id: "thread-1" } }, "null at null"],
    ["no thread", { model: "model-a", reasoningEffort: MODE }, "thread/start without a thread id"],
    ["an empty thread id", reply({ thread: { id: "" } }), "thread/start without a thread id"],
  ])("refuses %s before the task", async (_name, answer, detail) => {
    expect((await refusal(confirm(Promise.resolve(answer)))).message).toContain(detail);
  });

  it.each([
    [
      "an explicit JSON-RPC refusal",
      new CodexRpcError(-32603, "config rejected"),
      "refused thread/start (config rejected)",
    ],
    [
      "an unusable reply",
      new CodexMalformedReply(),
      "refused thread/start (Codex app-server returned a malformed JSON-RPC result)",
    ],
  ])("refuses %s of the thread request itself", async (_name, failure, detail) => {
    expect((await refusal(confirm(Promise.reject(failure)))).message).toContain(detail);
  });

  it.each([
    ["a process failure", new Error("Codex app-server disconnected")],
    [
      "a missing required method",
      new CodexServerRequestRefusal("codex_capability_unsupported", "thread/start unsupported"),
    ],
  ])("keeps %s as its own report", async (_name, failure) => {
    await expect(confirm(Promise.reject(failure))).rejects.toBe(failure);
  });
});

describe("a method the serving app-server lacks before turn/start", () => {
  it("refuses an exact run's mode beside its own code; anything else passes as it is", () => {
    const missing = new CodexServerRequestRefusal("codex_capability_unsupported", "lacks a method");
    const refused = codexPreTurnFailure(spec(), missing);
    expect(refused).toBeInstanceOf(CodexReasoningModeRefusal);
    expect(refused).toMatchObject({
      code: "codex_capability_unsupported",
      message: "lacks a method; no task was sent",
      receipt: { submitted: null, resolution: "rejected", source: "live_probe" },
    });
    expect(codexPreTurnFailure(spec(), refused)).toBe(refused);
    expect(codexPreTurnFailure(spec({ reasoning_mode: undefined }), missing)).toBe(missing);
    const unsupported = new CodexServerRequestRefusal("codex_request_unsupported", "a request");
    expect(codexPreTurnFailure(spec(), unsupported)).toBe(unsupported);
    const died = new Error("Codex app-server disconnected");
    expect(codexPreTurnFailure(spec(), died)).toBe(died);
  });
});

describe("the exact receipt observes only the run's newest own root turn", () => {
  const THREAD = "0199ffff-0000-7111-8222-333344445566";
  const homes: string[] = [];
  afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })), 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)
  beforeEach(() => resetRolloutReadStatsForTests());

  const json = (record: unknown) => JSON.stringify(record) + "\n";
  const started = (turn: string) =>
    json({ type: "event_msg", payload: { type: "task_started", turn_id: turn, started_at: 1 } });
  const turnContext = (turn: string, effort?: string, model = "model-a") =>
    json({ type: "turn_context", payload: { turn_id: turn, model, effort } });
  const tokens = (used: number) =>
    json({
      type: "event_msg",
      payload: { type: "token_count", rate_limits: { primary: { used_percent: used } } },
    });

  function rollout(content: string) {
    const home = mkdtempSync(join(tmpdir(), "codex-reasoning-mode-"));
    homes.push(home);
    const day = join(home, "sessions", "2026", "10", "28");
    mkdirSync(day, { recursive: true });
    const file = join(day, `rollout-2026-10-28T10-00-00-${THREAD}.jsonl`);
    writeFileSync(file, content);
    return { home, file };
  }
  /** `ownTurnId` as the app-server run tells it; omitted, no own turn was proven. */
  const context = (
    home: string,
    extra: Record<string, unknown> = {},
    ownTurnId?: string | null,
  ): CodexEventDecoration => ({
    spec: spec(extra),
    env: { CODEX_HOME: home },
    credentialRoute: "vendor_native",
    credentialSource: "native_session",
    tempCodexHome: null,
    model: null,
    ...(ownTurnId === undefined ? {} : { ownTurnId }),
  });
  const event = (type: HarnessEvent["type"], payload?: Record<string, unknown>): HarnessEvent => ({
    type,
    session_id: "s",
    ts: "2026-10-28T10:00:00.000Z",
    ...(type === "usage" ? { usage: { input_tokens: 1 } } : {}),
    ...(payload ? { payload } : {}),
  });
  const begin = (ctx: CodexEventDecoration) =>
    decorateCodexEvent(event("started", { native_session_id: THREAD, native_turn_id: "t2" }), ctx);
  const next = (ctx: CodexEventDecoration) =>
    decorateCodexEvent(event("status"), ctx).effort_resolution;

  it("reports the own turn's recorded effort once, never an earlier or foreign turn's", () => {
    const { home, file } = rollout(started("t1") + turnContext("t1", "max"));
    const ctx = context(home, {}, "t2");
    expect(begin(ctx).effort_resolution).toBeUndefined();
    appendFileSync(file, started("t2") + turnContext("t2", MODE));
    expect(next(ctx)).toEqual(exactReceipt(MODE));
    // Later events, and a record of a turn that is not this run's, neither restate nor replace it.
    appendFileSync(file, started("t9") + turnContext("t9", "max"));
    expect(next(ctx)).toBeUndefined();
  });

  it("resets what a superseded own turn reported, then reports the newer turn's own record", () => {
    const { home, file } = rollout(started("t2") + turnContext("t2", MODE));
    const ctx = context(home, {}, "t2");
    expect(begin(ctx).effort_resolution).toEqual(exactReceipt(MODE));
    // A goal continuation becomes the run's newest own turn before codex records it.
    ctx.ownTurnId = "t3";
    expect(next(ctx)).toEqual(exactReceipt());
    expect(next(ctx)).toBeUndefined();
    appendFileSync(file, started("t3") + turnContext("t3", "max"));
    expect(next(ctx)).toEqual(exactReceipt("max"));
    // A newer own turn without an id is unknown, whatever an earlier one reported.
    ctx.ownTurnId = null;
    expect(next(ctx)).toEqual(exactReceipt());
    expect(next(ctx)).toBeUndefined();
  });

  it("names only the newest own turn's recorded model, never an earlier or unproven turn's", () => {
    const { home, file } = rollout(started("t2") + turnContext("t2", MODE));
    const ctx = context(home, {}, "t2");
    const model = () => decorateCodexEvent(event("status"), ctx).observed_model;
    expect(begin(ctx).observed_model).toBe("model-a");
    ctx.ownTurnId = "t3";
    expect(model()).toBeUndefined();
    appendFileSync(file, started("t3") + turnContext("t3", MODE, "model-b"));
    expect(model()).toBe("model-b");
    ctx.ownTurnId = null;
    expect(model()).toBeUndefined();
    // Without a proven own turn, even the record of the turn the stream started names nothing.
    const unproven = context(rollout(started("t2") + turnContext("t2", MODE)).home);
    expect(begin(unproven).observed_model).toBeUndefined();
    expect(decorateCodexEvent(event("status"), unproven).observed_model).toBeUndefined();
  });

  it("observes nothing without a proven own turn, or from a record naming another turn", () => {
    const record = started("t2") + turnContext("t2", MODE);
    // A resumed thread whose turn/start reply named no turn proves none this run's.
    const unproven = context(rollout(record).home);
    expect(begin(unproven).effort_resolution).toBeUndefined();
    expect(next(unproven)).toBeUndefined();
    const { home } = rollout(
      started("t2") +
        json({ type: "turn_context", payload: { model: "model-a", effort: MODE } }) +
        turnContext("t3", MODE),
    );
    expect(begin(context(home, {}, "t2")).effort_resolution).toBeUndefined();
  });

  it("reports a different recorded level as observed, never rewriting it", () => {
    const { home } = rollout(started("t2") + turnContext("t2", "max"));
    expect(begin(context(home, {}, "t2")).effort_resolution).toEqual(exactReceipt("max"));
  });

  it("stays unknown without an effort, on a stream-only run, and without a mode", () => {
    const missing = context(rollout(started("t2") + turnContext("t2")).home, {}, "t2");
    expect(begin(missing).effort_resolution).toBeUndefined();
    const record = started("t2") + turnContext("t2", MODE);
    resetRolloutReadStatsForTests();
    const streamOnly = context(rollout(record).home, { evidence_policy: "stream_only" }, "t2");
    expect(begin(streamOnly).effort_resolution).toBeUndefined();
    expect(rolloutReadStatsForTests()).toMatchObject({ bytes: 0, reads: 0 });
    const ordinary = context(rollout(record).home, { reasoning_mode: undefined }, "t2");
    expect(begin(ordinary).effort_resolution).toBeUndefined();
  });

  it("reads the rollout once per event for the model, the mode and the quota", () => {
    // Every pass reads an unterminated last line again, so a second pass would show.
    const tail = json({ type: "event_msg", payload: { type: "agent_message" } }).trimEnd();
    const content = started("t2") + turnContext("t2", MODE) + tokens(25) + tail;
    const ctx = { ...context(rollout(content).home, {}, "t2"), nativeThreadId: THREAD };
    const usage = decorateCodexEvent(event("usage"), ctx);
    expect(usage.observed_model).toBe("model-a");
    expect(usage.effort_resolution).toEqual(exactReceipt(MODE));
    expect(usage.quota?.constraints[0]?.used_ratio).toBe(0.25);
    expect(rolloutReadStatsForTests().bytes).toBe(Buffer.byteLength(content));
  });
});
