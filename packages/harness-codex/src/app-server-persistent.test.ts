/**
 * The exact reasoning mode and its native sleeps on a scripted Codex app-server.
 * Frames follow the v2 schema of codex-cli 0.177.1 (`model/list` pages, the
 * thread reply's `model`/`reasoningEffort` echo, `item/started|completed` with
 * `item = {type: "sleep", id, durationMs}` beside `threadId`/`turnId`); every
 * identifier and text here is invented.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE,
  type ProcEvent,
  type spawnProcess,
} from "@claudexor/core";
import { HarnessEvent, HarnessRunSpec, type CredentialProfile } from "@claudexor/schema";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "./app-server-protocol.js";
import {
  CodexAppServerController,
  runCodexAppServer,
  type CodexAppServerRunInput,
} from "./app-server-run.js";
import { clearCodexEffortCache, createCodexAdapter } from "./index.js";
import { CODEX_REASONING_MODE_REFUSAL } from "./reasoning-mode.js";

type Frame = { method: string; params?: JsonObject };
type Request = { id?: number; method: string; params?: JsonObject };
type Reply = { result: unknown } | { error: JsonObject };
type Cleanup = Extract<ProcEvent, { type: "termination_unconfirmed" }>;

const turnStarted = (turnId: string): Frame => ({
  method: "turn/started",
  params: { threadId: "thread-1", turn: { id: turnId } },
});
const turnCompleted = (turnId: string, detail: JsonObject = {}, threadId = "thread-1"): Frame => ({
  method: "turn/completed",
  params: { threadId, turn: { id: turnId, status: "completed", ...detail } },
});
const windowUsage = (turnId: string, modelContextWindow: number): Frame => ({
  method: "thread/tokenUsage/updated",
  params: { threadId: "thread-1", turnId, tokenUsage: { modelContextWindow, last: {} } },
});
const answer = (turnId: string, text = "Done."): Frame => ({
  method: "item/completed",
  params: {
    threadId: "thread-1",
    turnId,
    item: { id: `msg-${turnId}`, type: "agentMessage", text },
    completedAtMs: 1,
  },
});
const sleep = (
  phase: "started" | "completed",
  id: string,
  durationMs: unknown,
  turnId = "turn-1",
  threadId = "thread-1",
): Frame => ({
  method: `item/${phase}`,
  params: {
    threadId,
    turnId,
    item: { type: "sleep", id, durationMs },
    [phase === "started" ? "startedAtMs" : "completedAtMs"]: 1,
  },
});
/** One model/list page whose entry `model-a` serves `served`. */
const listing = (levels: string[], served = "model-a"): JsonObject => ({
  data: [
    {
      id: "model-a",
      model: served,
      hidden: false,
      supportedReasoningEfforts: levels.map((reasoningEffort) => ({ reasoningEffort })),
      defaultReasoningEffort: "high",
      isDefault: true,
    },
  ],
  nextCursor: null,
});

interface Script {
  /** The serving `model/list`; it lists the mode by default. */
  list?: JsonObject;
  /** The thread reply's echo beside its id. */
  echo?: JsonObject;
  /** Replaces a method's answer: an explicit refusal or an unusable result. */
  answers?: Record<string, Reply>;
  /** The process exits instead of answering this method. */
  exitOn?: string;
  /** Teardown reports this after the exit instead of confirming the process died. */
  cleanup?: Cleanup;
  /** The child hasn't exited until this barrier opens. */
  cleanupBarrier?: Promise<void>;
  /** Reported with the thread reply, before this run dispatched `turn/start`. */
  beforeTurn?: Frame[];
  /** Frames the server reports before it replies to thread/start. */
  beforeThreadReply?: Frame[];
  /** Root frames inside this run's turn `turn-1`. */
  inTurn?: Frame[];
  /** `turn-1`'s start and its frames arrive before the turn/start reply. */
  earlyTurn?: boolean;
  /** `turn-1` stays open until this settles. */
  hold?: Promise<void>;
  /** Reported after `turn-1` completed (goal continuations). */
  afterTurn?: Frame[];
  endWithSystemError?: boolean;
  onThreadRead?: Frame[];
  onStop?: Frame[];
  /** The `turn/start` reply names no turn. */
  unnamedTurn?: boolean;
  /** Frames the server reports first once `turn/start` arrived, before this run's start. */
  afterDispatch?: Frame[];
  /** Send the optional thread/read error only when this next request arrives. */
  delayedWindowRefusal?: "thread/resume" | "turn/start";
}

/** Scripted app-server: records every client frame and answers in order. */
function scriptedCodex(script: Script, requests: Request[]): typeof spawnProcess {
  return async function* (_bin, _args, options = {}) {
    const replies: string[] = [];
    let wake: (() => void) | undefined;
    let stopped = false;
    let exited = false;
    let delayedRead: number | undefined;
    let didDelayRead = false;
    let onThreadRead = script.onThreadRead ?? [];
    const push = (...messages: unknown[]): void => {
      for (const message of messages) replies.push(JSON.stringify(message));
      wake?.();
      wake = undefined;
    };
    const reply = (id: number | undefined, method: string, result: unknown, ...after: Frame[]) =>
      push({ id, ...(script.answers?.[method] ?? { result }) }, ...after);
    options.onSpawn?.({
      write(data) {
        const request = JSON.parse(data) as Request;
        requests.push(request);
        const { id, method } = request;
        if (delayedRead !== undefined && method === script.delayedWindowRefusal) {
          push({ id: delayedRead, error: { code: -32601, message: "late method absence" } });
          delayedRead = undefined;
        }
        if (method === script.exitOn) {
          exited = stopped = true;
          wake?.();
        } else if (method === "initialize") reply(id, method, {});
        else if (method === "model/list")
          reply(id, method, script.list ?? listing(["low", "high", "persistent"]));
        else if (method === "config/read")
          reply(id, method, { config: { model_context_window: 272_000 } });
        else if (method === "thread/start" || method === "thread/resume") {
          if (method === "thread/start") push(...(script.beforeThreadReply ?? []));
          reply(
            id,
            method,
            {
              thread: { id: "thread-1" },
              ...(script.echo ?? { model: "model-a", reasoningEffort: "persistent" }),
            },
            ...(script.beforeTurn ?? []),
          );
        } else if (method === "turn/start") {
          const turnReply = { id, result: { turn: script.unnamedTurn ? {} : { id: "turn-1" } } };
          const turn = [
            ...(script.afterDispatch ?? []),
            turnStarted("turn-1"),
            ...(script.inTurn ?? []),
          ];
          push(...(script.earlyTurn ? [...turn, turnReply] : [turnReply, ...turn]));
          const end: Frame = script.endWithSystemError
            ? {
                method: "thread/status/changed",
                params: { threadId: "thread-1", status: { type: "systemError" } },
              }
            : turnCompleted("turn-1");
          const rest = [answer("turn-1"), end, ...(script.afterTurn ?? [])];
          if (script.hold) void script.hold.then(() => push(...rest));
          else push(...rest);
        } else if (method === "turn/steer")
          reply(id, method, { turnId: request.params?.["expectedTurnId"] });
        else if (method === "thread/read") {
          if (script.delayedWindowRefusal && !didDelayRead) {
            didDelayRead = true;
            delayedRead = id;
            return;
          }
          push(...onThreadRead);
          onThreadRead = [];
          reply(id, method, { thread: { status: { type: "idle" } } });
        } else if (method === "thread/goal/get") reply(id, method, { goal: null });
        else if (method === "thread/backgroundTerminals/list") reply(id, method, { data: [] });
        else if (method === "turn/interrupt") reply(id, method, {});
      },
      end() {
        push(...(script.onStop ?? []));
        stopped = true;
        wake?.();
      },
      closed: Promise.resolve(),
    });
    while (!stopped || replies.length) {
      if (replies.length) yield { type: "stdout", line: replies.shift()! };
      else await new Promise<void>((resolve) => (wake = resolve));
    }
    if (script.cleanupBarrier) await script.cleanupBarrier;
    yield { type: "exit", code: exited ? 1 : 0, signal: null, durationMs: 0 };
    if (script.cleanup) yield script.cleanup;
  };
}

interface Run {
  mode?: boolean;
  managedSubscription?: boolean;
  env?: Record<string, string>;
  resume?: boolean;
  controller?: CodexAppServerController;
  /** Called at the started event while the run goes on. */
  onStarted?: () => void;
  onEvent?: (event: HarnessEvent, latest: string | null | undefined) => void | Promise<void>;
}

async function collect(script: Script, run: Run = {}) {
  const requests: Request[] = [];
  const events: HarnessEvent[] = [];
  const told: Array<string | null> = [];
  const mode = run.mode ?? true;
  for await (const event of runCodexAppServer({
    bin: "codex",
    args: [],
    env: run.env ?? {},
    pollIntervalMs: 0,
    spawn: scriptedCodex(script, requests),
    managedSubscription: run.managedSubscription ?? true,
    effort: mode ? "persistent" : "max",
    ownTurn: (turnId) => void told.push(turnId),
    ...(run.controller ? { controller: run.controller } : {}),
    spec: HarnessRunSpec.parse({
      session_id: "session-mode",
      intent: "explain",
      prompt: "Fixture prompt",
      cwd: process.cwd(),
      access: "readonly",
      model_hint: "model-a",
      ...(mode ? { reasoning_mode: "persistent" } : { effort_hint: "max" }),
      ...(run.resume ? { resume_session_id: "thread-1" } : {}),
    }),
  })) {
    events.push(HarnessEvent.parse(event));
    if (event.type === "started") run.onStarted?.();
    await run.onEvent?.(event, told.at(-1));
  }
  const methods = requests.map((request) => request.method);
  const sent = (method: string) => requests.find((request) => request.method === method)?.params;
  return { events, requests, methods, sent, told };
}

const failure = (events: HarnessEvent[]) => events.find((event) => event.type === "error");
const completedPayload = (events: HarnessEvent[]) =>
  events.find((event) => event.type === "completed")?.payload;
const startedEvent = (events: HarnessEvent[]) => events.find((event) => event.type === "started");
const waits = (events: HarnessEvent[]) =>
  events.flatMap((event) => (event.native_wait ? [event.native_wait] : []));
const wait = (itemId: string, durationMs: number, phase: "started" | "completed") => ({
  kind: "sleep",
  item_id: itemId,
  duration_ms: durationMs,
  phase,
});
const EXACT = {
  requested: "persistent",
  submitted: "persistent",
  resolution: "exact",
  source: "live_probe",
  parameter: "model_reasoning_effort",
  observed: null,
  observedSource: null,
};

describe("Codex exact reasoning mode on the serving app-server", () => {
  it("lists the model with the mode first, then sends the task after the thread echoed it", async () => {
    const { events, methods, sent } = await collect({});
    expect(methods.indexOf("model/list")).toBeGreaterThan(methods.indexOf("initialize"));
    expect(methods.indexOf("model/list")).toBeLessThan(methods.indexOf("thread/start"));
    expect(methods.indexOf("thread/start")).toBeLessThan(methods.indexOf("turn/start"));
    expect(sent("model/list")).toEqual({});
    expect(sent("thread/start")).toMatchObject({
      model: "model-a",
      config: { model_reasoning_effort: "persistent" },
    });
    // The turn rides the thread's setting; it never restates or overrides it.
    expect(JSON.stringify(sent("turn/start"))).not.toContain("persistent");
    // Only the started turn publishes the receipt; nothing observed it yet.
    expect(startedEvent(events)?.effort_resolution).toEqual(EXACT);
    expect(failure(events)).toBeUndefined();
  });

  it.each([
    [
      "the serving list lacks the mode",
      { list: listing(["low", "high", "hyper"]) },
      {},
      "does not list persistent for model model-a",
      "thread/start",
      "live_probe",
    ],
    [
      "the serving list names the model only by an entry's id",
      { list: listing(["low", "high", "persistent"], "model-b") },
      {},
      "does not serve model model-a",
      "thread/start",
      "live_probe",
    ],
    [
      "the serving list refuses",
      { answers: { "model/list": { error: { code: -32603, message: "listing failed" } } } },
      {},
      "refused to list its models (listing failed)",
      "thread/start",
      "live_probe",
    ],
    [
      "the serving list answers unusably",
      { answers: { "model/list": { result: [] } } },
      {},
      "refused to list its models",
      "thread/start",
      "live_probe",
    ],
    [
      "the run is on another route",
      {},
      { managedSubscription: false },
      "native subscription route",
      "model/list",
      "adapter",
    ],
    [
      "the thread request is refused",
      { answers: { "thread/start": { error: { code: -32603, message: "config rejected" } } } },
      {},
      "refused thread/start (config rejected)",
      "turn/start",
      "live_probe",
    ],
    [
      "the resumed thread answers unusably",
      { answers: { "thread/resume": { result: "thread-1" } } },
      { resume: true },
      "refused thread/resume",
      "turn/start",
      "live_probe",
    ],
    [
      "the thread answer names no thread",
      {
        answers: {
          "thread/start": { result: { model: "model-a", reasoningEffort: "persistent" } },
        },
      },
      {},
      "thread/start without a thread id",
      "turn/start",
      "live_probe",
    ],
    [
      "the resumed thread echoes no mode",
      { echo: { model: "model-a", reasoningEffort: null } },
      { resume: true },
      'echoed model "model-a" at null',
      "turn/start",
      "live_probe",
    ],
    [
      "the thread echoes another model",
      { echo: { model: "model-b", reasoningEffort: "persistent" } },
      {},
      'echoed model "model-b" at "persistent"',
      "turn/start",
      "live_probe",
    ],
  ])(
    "refuses typed when %s, before any task",
    async (_name, script, run, detail, firstUnsent, source) => {
      const { events, methods } = await collect(script as Script, run as Run);
      expect(methods).not.toContain(firstUnsent);
      expect(methods).not.toContain("turn/start");
      const error = failure(events);
      expect(error?.payload?.["code"]).toBe(CODEX_REASONING_MODE_REFUSAL);
      expect(error?.error).toContain(detail);
      expect(error?.error).toContain("no task was sent");
      expect(error?.effort_resolution).toMatchObject({
        requested: "persistent",
        submitted: null,
        resolution: "rejected",
        source,
        observed: null,
      });
      expect(startedEvent(events)).toBeUndefined();
      expect(completedPayload(events)).toMatchObject({
        code: CODEX_REASONING_MODE_REFUSAL,
        harness_reported_error: true,
      });
    },
  );

  it.each([
    ["model/list", {}],
    ["thread/start", {}],
    ["thread/resume", { resume: true }],
  ])("refuses beside its own code when the CLI lacks %s, before any task", async (method, run) => {
    const lacking: Script = { answers: { [method]: { error: { code: -32601, message: "nope" } } } };
    const { events, methods } = await collect(lacking, run as Run);
    expect(methods).not.toContain("turn/start");
    const error = failure(events);
    expect(error?.error).toContain(`does not support ${method}`);
    expect(error?.error).toContain("claudexor harness inspect codex --latest");
    expect(error?.error).toContain("no task was sent");
    expect(error).toMatchObject({
      effort_resolution: { submitted: null, resolution: "rejected", source: "live_probe" },
      payload: { code: "codex_capability_unsupported" },
    });
    expect(completedPayload(events)).toMatchObject({ code: "codex_capability_unsupported" });
  });

  it("publishes the definite refusal while process cleanup still waits, preserving a subsequent Stop", async () => {
    let release!: () => void;
    const cleanupBarrier = new Promise<void>((resolve) => (release = resolve));
    const controller = new CodexAppServerController();
    const observed: HarnessEvent[] = [];
    let stopping: Promise<void> | undefined;
    const done = collect(
      { list: listing(["max"]), cleanupBarrier },
      { controller, onEvent: (event) => void observed.push(event) },
    );
    try {
      await vi.waitFor(() =>
        expect(observed[0]).toMatchObject({
          type: "status",
          effort_resolution: { resolution: "rejected", submitted: null },
          payload: { code: CODEX_REASONING_MODE_REFUSAL },
        }),
      );
      expect(observed).toHaveLength(1);
      stopping = controller.cancel();
    } finally {
      release();
      await stopping;
      await done;
    }
    const { events, methods } = await done;
    expect(methods).not.toContain("thread/start");
    expect(events.at(-1)).toMatchObject({
      type: "completed",
      aborted: true,
      payload: { code: "user_cancelled" },
    });
  });

  it("keeps its own report when the process exits before any task", async () => {
    const { events, methods } = await collect({ exitOn: "model/list" });
    expect(methods).not.toContain("turn/start");
    expect(failure(events)?.payload?.["code"]).toBe("codex_app_server_failure");
    expect(failure(events)?.effort_resolution).toBeUndefined();
  });

  it("keeps a required-method refusal reached by the managed resume window lookup", async () => {
    const { events, methods } = await collect(
      {
        answers: {
          "config/read": {
            result: { config: { model_context_window: null, model_provider: "openai" } },
          },
          "thread/read": { error: { code: -32601, message: "fixture method unavailable" } },
        },
      },
      { resume: true, env: { CODEX_HOME: process.cwd() } },
    );
    expect(methods).toContain("thread/read");
    expect(methods).not.toContain("thread/resume");
    expect(methods).not.toContain("turn/start");
    expect(failure(events)).toMatchObject({
      error: expect.stringContaining("no task was sent"),
      effort_resolution: { submitted: null, resolution: "rejected" },
      payload: { code: "codex_capability_unsupported" },
    });
  });

  it.each(["thread/resume", "turn/start"] as const)(
    "checks a required-method absence that outlives the optional window probe, reported at %s",
    async (delayedWindowRefusal) => {
      const { events, methods } = await collect(
        {
          delayedWindowRefusal,
          answers: {
            "config/read": {
              result: { config: { model_context_window: null, model_provider: "openai" } },
            },
          },
        },
        { resume: true, env: { CODEX_HOME: process.cwd() } },
      );
      expect(methods.indexOf("thread/read")).toBeLessThan(methods.indexOf("thread/resume"));
      if (delayedWindowRefusal === "thread/resume") {
        expect(methods).not.toContain("turn/start");
        expect(failure(events)).toMatchObject({
          error: expect.stringContaining("no task was sent"),
          effort_resolution: { resolution: "rejected", submitted: null },
          payload: { code: "codex_capability_unsupported" },
        });
      } else {
        expect(methods).toContain("turn/start");
        expect(failure(events)).toBeUndefined();
        expect(events.some((event) => event.final)).toBe(true);
      }
    },
  );

  it("masks and bounds what the app-server echoed in the refusal and its receipt", async () => {
    const secret = `sk-${"a".repeat(48)}`;
    const echoed = `${secret} ${"m".repeat(1_000)}`;
    const { events } = await collect({ echo: { model: echoed, reasoningEffort: null } });
    const error = failure(events);
    expect(error?.error).toContain("no task was sent");
    expect(error?.effort_resolution?.reason).toBe(error?.error);
    expect(error?.error).not.toContain(secret);
    expect(error?.error?.length).toBeLessThan(400);
  });

  it.each([
    [
      "a Windows tree whose death cannot be proven",
      { survivors: [], unresolved: [{ pgid: 42, reason: WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE }] },
    ],
    ["a surviving process", { survivors: [43], unresolved: [] }],
  ])("keeps the refusal and its receipt when teardown leaves %s", async (_name, evidence) => {
    const cleanup = { type: "termination_unconfirmed", rootPid: 42, ...evidence } as Cleanup;
    const { events, methods } = await collect({ list: listing(["low", "high"]), cleanup });
    expect(methods).not.toContain("thread/start");
    const error = failure(events);
    expect(error?.error).toContain("does not list persistent for model model-a; no task was sent");
    expect(error).toMatchObject({
      effort_resolution: { submitted: null, resolution: "rejected", source: "live_probe" },
      payload: { code: CODEX_REASONING_MODE_REFUSAL, termination_unconfirmed: evidence },
    });
    // The death-proof facts also stay on the terminal, which reports the lost control.
    expect(completedPayload(events)).toMatchObject({
      code: "codex_control_loss",
      termination_unconfirmed: evidence,
    });
  });
});

describe("an exact run's own root turns", () => {
  it.each(["teardown", "failed lifecycle read"] as const)(
    "reports the latest arrived own identity and clears the prior window during %s",
    async (where) => {
      const late = [turnStarted("turn-2"), turnStarted("turn-1"), windowUsage("turn-1", 1_000)];
      const decoratedAt: Array<string | null | undefined> = [];
      const { events, told } = await collect(
        {
          inTurn: [windowUsage("turn-1", 800)],
          ...(where === "teardown"
            ? { onStop: late }
            : { onThreadRead: late, answers: { "thread/read": { error: { code: -32603 } } } }),
        },
        {
          onEvent: (event, latest) => {
            if (event.type === "error" || event.type === "completed") decoratedAt.push(latest);
          },
        },
      );
      expect(events.some((event) => event.native_context_window?.observed_tokens === 800)).toBe(
        true,
      );
      expect(events.some((event) => event.final)).toBe(false);
      expect(events.at(-1)?.native_context_window?.observed_tokens).toBeNull();
      expect(told).toEqual(["turn-1", "turn-2"]);
      expect(decoratedAt).toEqual(["turn-2", "turn-2"]);
    },
  );

  it("does not let a duplicate root start during teardown invalidate a completed answer", async () => {
    const { events } = await collect({
      inTurn: [windowUsage("turn-1", 800)],
      onStop: [turnStarted("turn-1")],
    });
    expect(failure(events)).toBeUndefined();
    expect(events.filter((event) => event.final)).toHaveLength(1);
    expect(events.at(-1)?.native_context_window?.observed_tokens).toBe(800);
  });

  const usageError = { message: "Fixture quota refusal", codexErrorInfo: "usageLimitExceeded" };
  const usage = (turnId: string, threadId = "thread-1", willRetry = false): Frame => ({
    method: "error",
    params: { threadId, turnId, willRetry, error: usageError },
  });
  const systemError: Frame = {
    method: "thread/status/changed",
    params: { threadId: "thread-1", status: { type: "systemError" } },
  };
  it.each(["after completion", "after systemError"] as const)(
    "keeps the latest root's typed failed result during shutdown %s",
    async (where) => {
      const { events, told } = await collect({
        endWithSystemError: where === "after systemError",
        inTurn: [sleep("started", "before-close", 60_000)],
        onStop: [
          turnStarted("turn-1"),
          sleep("started", "after-close", 100),
          turnCompleted("turn-1", { status: "failed", error: usageError }),
          turnCompleted("turn-1"),
        ],
      });
      expect(events.some((event) => event.final)).toBe(false);
      expect(failure(events)).toMatchObject({
        error: usageError.message,
        rate_limit: { reopening: "unknown" },
      });
      expect(completedPayload(events)).toMatchObject({
        native_turn_id: "turn-1",
        harness_reported_error: true,
        vendor_failure: { code: usageError.codexErrorInfo, source: "codex_app_server" },
      });
      expect(told).toEqual(["turn-1"]);
      expect(waits(events)).toEqual([
        wait("turn-1/before-close", 60_000, "started"),
        wait("turn-1/before-close", 60_000, "completed"),
      ]);
    },
  );

  it.each(["live", "shutdown"] as const)(
    "fails an unsolicited interruption at %s",
    async (where) => {
      const interrupted = turnCompleted("turn-1", { status: "interrupted" });
      const { events } = await collect(
        where === "shutdown"
          ? { onStop: [interrupted] }
          : { inTurn: [answer("turn-1"), interrupted] },
      );
      expect(events.some((event) => event.type === "message" && event.text === "Done.")).toBe(true);
      expect(events.some((event) => event.final)).toBe(false);
      expect(failure(events)).toMatchObject({
        error: "Codex app-server interrupted the root turn",
      });
      expect(events.at(-1)).toMatchObject({
        type: "completed",
        payload: { native_turn_id: "turn-1", harness_reported_error: true },
      });
      expect(events.at(-1)?.aborted).not.toBe(true);
    },
  );

  it.each([false, true])(
    "keeps the latest typed standalone shutdown error (interrupted: %s)",
    async (interrupted) => {
      const late = interrupted ? [turnCompleted("turn-1", { status: "interrupted" })] : [];
      const { events } = await collect({ onStop: [systemError, usage("turn-1"), ...late] });
      expect(events.some((event) => event.final)).toBe(false);
      expect(failure(events)).toMatchObject({
        error: "Codex app-server thread settled in systemError",
        rate_limit: { reopening: "unknown" },
      });
      expect(events.filter((event) => event.rate_limit)).toHaveLength(1);
      expect(events.at(-1)?.aborted).not.toBe(true);
      expect(completedPayload(events)).toMatchObject({
        native_turn_id: "turn-1",
        harness_reported_error: true,
        vendor_failure: { code: usageError.codexErrorInfo, source: "codex_app_server" },
      });
    },
  );

  it.each(["turn-2", ""])(
    "S3 wire: a late new root (%s) cannot inherit the preceding thread status",
    async (id) => {
      const { events } = await collect({
        onStop: [systemError, turnStarted(id), usage(id || "turn-1")],
      });
      expect(events.some((event) => event.final)).toBe(false);
      expect(events.filter((event) => event.rate_limit).length).toBe(0);
      expect(completedPayload(events)?.["native_turn_id"]).toBeNull();
      expect(completedPayload(events)?.["vendor_failure"]).toBeUndefined();
    },
  );

  it("retains the verified typed refusal even when the terminal lifecycle read fails", async () => {
    const { events } = await collect({
      onThreadRead: [systemError, usage("turn-1")],
      answers: { "thread/read": { error: { code: -32603, message: "lifecycle read failed" } } },
    });
    expect(failure(events)).toMatchObject({
      error: expect.stringContaining("lifecycle read failed"),
      rate_limit: { reopening: "unknown" },
    });
    expect(completedPayload(events)).toMatchObject({
      vendor_failure: { code: usageError.codexErrorInfo },
    });
  });

  it("binds a typed error that arrived after this turn started but before its reply", async () => {
    const { events } = await collect(
      { earlyTurn: true, inTurn: [usage("turn-1")], endWithSystemError: true },
      { resume: true },
    );
    expect(failure(events)?.rate_limit).toMatchObject({ reopening: "unknown" });
    expect(completedPayload(events)).toMatchObject({
      vendor_failure: { code: usageError.codexErrorInfo },
    });
  });

  it("does not borrow stale, child, or retrying error facts for the latest turn", async () => {
    const { events } = await collect({
      earlyTurn: true,
      inTurn: [
        usage("turn-1"),
        turnStarted("turn-2"),
        usage("turn-1"),
        usage("turn-2", "child"),
        usage("turn-2", "thread-1", true),
      ],
      afterTurn: [
        turnCompleted("turn-2", { status: "failed", error: { message: "Fixture failed" } }),
      ],
      onStop: [usage("turn-1"), usage("turn-2", "child"), usage("turn-2", "thread-1", true)],
    });
    expect(events.some((event) => event.status?.kind === "api_retry")).toBe(true);
    expect(events.some((event) => event.rate_limit)).toBe(false);
    expect(failure(events)?.error).toBe("Fixture failed");
    expect(completedPayload(events)).toMatchObject({
      native_turn_id: "turn-2",
      vendor_failure: { code: null, message: "Fixture failed" },
    });
  });

  it("keeps explicit Stop separate from the interrupted turn and its late quota error", async () => {
    const controller = new CodexAppServerController();
    const { events, methods } = await collect(
      {
        hold: new Promise<void>(() => {}),
        inTurn: [sleep("started", "stopped", 1_000)],
        onStop: [usage("turn-1"), turnCompleted("turn-1", { status: "interrupted" })],
      },
      {
        controller,
        async onEvent(event) {
          if (event.native_wait?.phase === "started") await controller.cancel();
        },
      },
    );
    expect(methods).toContain("turn/interrupt");
    expect(events.some((event) => event.type === "error" || event.rate_limit)).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: "completed",
      aborted: true,
      payload: { code: "user_cancelled" },
    });
    expect(completedPayload(events)).not.toHaveProperty("vendor_failure");
  });

  it("ignores negative completions from a superseded turn and a child during shutdown", async () => {
    const detail = { status: "failed", error: usageError };
    const { events } = await collect({
      afterTurn: [turnStarted("turn-2"), answer("turn-2"), turnCompleted("turn-2")],
      onStop: [turnCompleted("turn-1", detail), turnCompleted("turn-2", detail, "child")],
    });
    expect(events.filter((event) => event.final)).toHaveLength(1);
    expect(events.some((event) => event.type === "error" || event.rate_limit)).toBe(false);
    expect(completedPayload(events)).toMatchObject({ native_turn_id: "turn-2" });
  });

  it("changes the observed turn before emitting the window reset for the continuation", async () => {
    const observations: Array<string | null | undefined> = [];
    const { events } = await collect(
      {
        inTurn: [windowUsage("turn-1", 800)],
        afterTurn: [turnStarted("turn-2"), answer("turn-2"), turnCompleted("turn-2")],
      },
      {
        onEvent(event, latest) {
          if (event.type === "status" && event.native_context_window?.observed_tokens === null)
            observations.push(latest);
        },
      },
    );
    expect(observations).toEqual(["turn-2"]);
    expect(events.at(-1)?.payload?.["native_turn_id"]).toBe("turn-2");
  });

  it("closes a root systemError's open sleep without any turn/completed", async () => {
    const { events } = await collect({
      endWithSystemError: true,
      inTurn: [sleep("started", "sleep-a", 1_000)],
    });
    expect(waits(events)).toEqual([
      wait("turn-1/sleep-a", 1_000, "started"),
      wait("turn-1/sleep-a", 1_000, "completed"),
    ]);
    expect(events.findIndex((event) => event.native_wait?.phase === "completed")).toBeLessThan(
      events.findIndex((event) => event.type === "error"),
    );
    expect(events.some((event) => event.final)).toBe(false);
  });

  it("does not steer or interrupt an obsolete root turn replayed during a continuation", async () => {
    const controller = new CodexAppServerController();
    const { requests } = await collect(
      {
        afterTurn: [
          turnStarted("turn-2"),
          turnStarted("turn-1"),
          sleep("started", "s", 1_000, "turn-2"),
        ],
      },
      {
        controller,
        async onEvent(event) {
          if (event.native_wait?.phase === "started") {
            await controller.steer({ messageId: "only-own", text: "Fixture steer." });
            await controller.cancel();
          }
        },
      },
    );
    expect(requests.find(({ method }) => method === "turn/steer")?.params?.["expectedTurnId"]).toBe(
      "turn-2",
    );
    expect(
      requests
        .filter(({ method }) => method === "turn/interrupt")
        .map(({ params }) => params?.["turnId"]),
    ).toEqual(["turn-2"]);
  });

  it("are told only once proven, then in drain order through goal continuations", async () => {
    // The reply names no turn. An already queued old start preserves lifecycle only.
    const resumed = await collect(
      { unnamedTurn: true, beforeTurn: [turnStarted("turn-old")] },
      { resume: true },
    );
    expect(startedEvent(resumed.events)?.payload?.["native_turn_id"]).toBeNull();
    expect(startedEvent(resumed.events)).toMatchObject({
      payload: { native_session_id: "thread-1", native_turn_id: null },
      effort_resolution: EXACT,
    });
    expect(resumed.told).toEqual([]);
    expect(resumed.events.some((event) => event.final)).toBe(false);
    expect(completedPayload(resumed.events)).toMatchObject({ native_turn_id: null });
    const ordinary = await collect(
      {
        unnamedTurn: true,
        beforeTurn: [turnStarted("turn-old")],
        echo: { model: "model-a", reasoningEffort: "max" },
      },
      { resume: true, mode: false },
    );
    expect(startedEvent(ordinary.events)?.payload?.["native_turn_id"]).toBe("turn-old");
    expect(ordinary.events.filter((event) => event.final).map((event) => event.text)).toEqual([
      "Done.",
    ]);
    expect((await collect({}, { resume: true })).told).toEqual(["turn-1"]);
    expect((await collect({ unnamedTurn: true })).told).toEqual(["turn-1"]);
    const continued = await collect({
      afterTurn: [turnStarted("turn-2"), answer("turn-2"), turnCompleted("turn-2")],
    });
    expect(continued.told).toEqual(["turn-1", "turn-2"]);
    expect(
      (await collect({ echo: { model: "model-a", reasoningEffort: "max" } }, { mode: false })).told,
    ).toEqual([]);
  });

  it.each([false, true])(
    "binds the first start after dispatch when a fresh thread's reply names no turn (early: %s)",
    async (earlyTurn) => {
      // A start queued with the thread reply is no turn of this run, whichever
      // side of the reply the run's own start arrives on.
      const { events, told } = await collect({
        unnamedTurn: true,
        beforeThreadReply: [turnStarted("turn-old")],
        earlyTurn,
      });
      expect(startedEvent(events)?.payload).toMatchObject({
        native_session_id: "thread-1",
        native_turn_id: "turn-1",
      });
      expect(told).toEqual(["turn-1"]);
      expect(events.filter((event) => event.final).map((event) => event.text)).toEqual(["Done."]);
      expect(completedPayload(events)).toMatchObject({ native_turn_id: "turn-1" });
    },
  );

  it.each([false, true])(
    "skips a refused repeat of an old start when binding the first start after dispatch (early: %s)",
    async (earlyTurn) => {
      // An old turn started and failed before this run's first send. The server
      // repeats that start after dispatch, ahead of this run's own start.
      const turnFailed = (turnId: string): Frame => ({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: turnId, status: "failed", error: { message: "stale failure" }, items: [] },
        },
      });
      const { events, told } = await collect({
        unnamedTurn: true,
        beforeThreadReply: [turnStarted("turn-old"), turnFailed("turn-old")],
        afterDispatch: [turnStarted("turn-old")],
        earlyTurn,
      });
      expect(startedEvent(events)?.payload?.["native_turn_id"]).toBe("turn-1");
      expect(startedEvent(events)?.payload).toMatchObject({
        native_session_id: "thread-1",
      });
      expect(told).toEqual(["turn-1"]);
      expect(failure(events)).toBeUndefined();
      expect(events.filter((event) => event.final).map((event) => event.text)).toEqual(["Done."]);
      expect(completedPayload(events)).toMatchObject({ native_turn_id: "turn-1" });
    },
  );

  it.each([false, true])(
    "uses the proven resume anchor for compactions (named: %s)",
    async (named) => {
      const compact = (turnId: string): Frame => ({
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId,
          item: { id: "compaction", type: "contextCompaction" },
        },
      });
      const { events } = await collect(
        {
          unnamedTurn: !named,
          beforeTurn: [turnStarted("turn-old"), compact("turn-old")],
          inTurn: [compact("turn-1")],
        },
        { resume: true },
      );
      expect(
        events
          .filter((event) => event.context?.kind === "compaction_completed")
          .map((event) => event.payload?.["native_turn_id"]),
      ).toEqual(named ? ["turn-1"] : []);
    },
  );

  it("count sleeps only for the own turn running where they arrived", async () => {
    const { events, told } = await collect(
      {
        beforeTurn: [
          turnStarted("turn-old"),
          sleep("started", "sleep-old", 60_000, "turn-old"),
          // Names this run's coming turn, yet arrives before that turn started.
          sleep("started", "sleep-early", 60_000),
        ],
        inTurn: [
          sleep("started", "sleep-1", 60_000),
          sleep("started", "sleep-1", 60_000),
          sleep("started", "sleep-sub", 60_000, "turn-sub", "thread-sub"),
          sleep("started", "sleep-2", 30_000),
          sleep("completed", "sleep-2", 0),
          sleep("completed", "sleep-1", undefined),
          sleep("started", "sleep-3", 45_000),
        ],
        afterTurn: [
          sleep("started", "sleep-late", 10_000),
          turnStarted("turn-2"),
          sleep("started", "sleep-c", 20_000, "turn-2"),
          turnStarted("turn-3"),
          sleep("started", "sleep-stale", 5_000, "turn-2"),
          sleep("completed", "sleep-c", 20_000, "turn-2"),
          answer("turn-3"),
          turnCompleted("turn-3"),
        ],
      },
      { resume: true },
    );
    expect(waits(events)).toEqual([
      wait("turn-1/sleep-1", 60_000, "started"),
      wait("turn-1/sleep-2", 30_000, "started"),
      // An item completion reporting no length still reports the declared one.
      wait("turn-1/sleep-2", 30_000, "completed"),
      wait("turn-1/sleep-1", 60_000, "completed"),
      wait("turn-1/sleep-3", 45_000, "started"),
      // Ended by its turn's completion; a superseded turn's wait ends at the newer start.
      wait("turn-1/sleep-3", 45_000, "completed"),
      wait("turn-2/sleep-c", 20_000, "started"),
      wait("turn-2/sleep-c", 20_000, "completed"),
    ]);
    expect(told).toEqual(["turn-1", "turn-2", "turn-3"]);
    expect(failure(events)).toBeUndefined();
  });

  it("keep the own turn's frames that arrived before the turn/start reply", async () => {
    const { events, told } = await collect(
      {
        earlyTurn: true,
        inTurn: [sleep("started", "sleep-1", 60_000), sleep("completed", "sleep-1", 60_000)],
      },
      { resume: true },
    );
    expect(waits(events)).toEqual([
      wait("turn-1/sleep-1", 60_000, "started"),
      wait("turn-1/sleep-1", 60_000, "completed"),
    ]);
    expect(told).toEqual(["turn-1"]);
  });
});

describe("an ordinary Codex run's sleeps", () => {
  it("report no native wait, at any effort and on any thread", async () => {
    const script: Script = {
      echo: { model: "model-a", reasoningEffort: "max" },
      inTurn: [sleep("started", "sleep-1", 60_000), sleep("completed", "sleep-1", 60_000)],
      afterTurn: [
        turnStarted("turn-2"),
        sleep("started", "sleep-2", 1_000, "turn-2"),
        sleep("completed", "sleep-2", 1_000, "turn-2"),
        answer("turn-2"),
        turnCompleted("turn-2"),
      ],
    };
    for (const resume of [false, true]) {
      const { events } = await collect(script, { mode: false, resume });
      expect(waits(events)).toEqual([]);
      expect(failure(events)).toBeUndefined();
    }
  });
});

describe("a steer of an exact run", () => {
  /** Steers once the started event was seen, while `turn-1` is still open. */
  async function steerDuringTurn(script: Script, run: Run) {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    let begun!: () => void;
    const started = new Promise<void>((resolve) => (begun = resolve));
    const controller = new CodexAppServerController();
    const done = collect({ ...script, hold }, { ...run, controller, onStarted: begun });
    await started;
    const outcome = await controller.steer({ messageId: "msg-1", text: "Fixture steer." });
    release();
    const { requests } = await done;
    return { outcome, steers: requests.filter((request) => request.method === "turn/steer") };
  }

  it("reaches the proven own turn that is running", async () => {
    const { outcome, steers } = await steerDuringTurn({}, {});
    expect(outcome).toEqual({ outcome: "accepted", nativeTurnId: "turn-1" });
    expect(steers.map((request) => request.params?.["expectedTurnId"])).toEqual(["turn-1"]);
  });

  it("reaches no turn when the run proved none its own, where an ordinary run steers", async () => {
    const script: Script = { unnamedTurn: true, beforeTurn: [turnStarted("turn-old")] };
    const exact = await steerDuringTurn(script, { resume: true });
    expect(exact.outcome).toEqual({ outcome: "not_active", reason: "no_active_turn" });
    expect(exact.steers).toEqual([]);
    const ordinary = await steerDuringTurn(
      { ...script, echo: { model: "model-a", reasoningEffort: "max" } },
      { resume: true, mode: false },
    );
    expect(ordinary.outcome).toMatchObject({ outcome: "accepted" });
    expect(ordinary.steers).toHaveLength(1);
  });
});

describe("the codex adapter's exact run", () => {
  const homes: string[] = [];
  afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })), 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

  const stubs = {
    detectVersion: async () => "codex-cli 0.177.1",
    probeEfforts: async () => null,
    probeLogin: async () => ({ authed: true, method: "chatgpt" as const, probeError: null }),
    hasApiKey: () => false,
    resolveProfileSecret: () => null,
  };
  /** A subscription profile with distinct synthetic evidence per native turn. */
  function profile(continuation = false): CredentialProfile {
    const owned = join(process.env.CLAUDEXOR_CONFIG_DIR as string, "test-tmp");
    mkdirSync(owned, { recursive: true });
    const home = mkdtempSync(join(owned, "claudexor-codex-mode-"));
    homes.push(home);
    const day = join(home, "sessions", "2026", "10", "28");
    mkdirSync(day, { recursive: true });
    writeFileSync(
      join(day, "rollout-2026-10-28T10-00-00-thread-1.jsonl"),
      [
        { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1", started_at: 1 } },
        {
          type: "turn_context",
          payload: { turn_id: "turn-1", model: "model-a", effort: "persistent" },
        },
        ...(continuation
          ? [
              {
                type: "event_msg",
                payload: { type: "task_started", turn_id: "turn-2", started_at: 2 },
              },
              {
                type: "turn_context",
                payload: { turn_id: "turn-2", model: "model-b", effort: "high" },
              },
            ]
          : []),
      ]
        .map((record) => JSON.stringify(record) + "\n")
        .join(""),
    );
    return {
      profile_id: "acc-mode",
      harness_id: "codex",
      display_name: "Mode",
      credential_kind: "config_dir_login",
      isolation_locator: home,
      secret_ref: null,
      enabled: true,
      created_at: null,
    } as CredentialProfile;
  }
  const exactSpec = (extra: Record<string, unknown> = {}) =>
    HarnessRunSpec.parse({
      session_id: "session-adapter",
      intent: "explain",
      prompt: "Fixture prompt",
      cwd: process.cwd(),
      access: "readonly",
      model_hint: "model-a",
      reasoning_mode: "persistent",
      ...extra,
    });
  async function drain(run: AsyncIterable<HarnessEvent>) {
    const events: HarnessEvent[] = [];
    let thrown: unknown = null;
    try {
      for await (const event of run) events.push(event);
    } catch (error) {
      thrown = error;
    }
    return { events, thrown };
  }

  it("observes the turn its app-server run told it, from that turn's own record", async () => {
    clearCodexEffortCache();
    const requests: Request[] = [];
    const codex = createCodexAdapter({
      ...stubs,
      runAppServer: (input: CodexAppServerRunInput) =>
        runCodexAppServer({ ...input, pollIntervalMs: 0, spawn: scriptedCodex({}, requests) }),
    });
    const { events, thrown } = await drain(codex.run(exactSpec({ credential_profile: profile() })));
    expect(thrown).toBeNull();
    expect(requests.find((request) => request.method === "thread/start")?.params).toMatchObject({
      model: "model-a",
      config: { model_reasoning_effort: "persistent" },
    });
    expect(startedEvent(events)?.effort_resolution).toEqual({
      ...EXACT,
      observed: "persistent",
      observedSource: "codex.turn_context.effort",
    });
    expect(failure(events)).toBeUndefined();
  });

  it("binds both answer and rollout evidence to the latest proven turn after resume", async () => {
    clearCodexEffortCache();
    const requests: Request[] = [];
    const codex = createCodexAdapter({
      ...stubs,
      runAppServer: (input: CodexAppServerRunInput) =>
        runCodexAppServer({
          ...input,
          pollIntervalMs: 0,
          spawn: scriptedCodex(
            {
              beforeTurn: [turnStarted("turn-old"), answer("turn-old", "History.")],
              earlyTurn: true,
              inTurn: [turnStarted("turn-2"), answer("turn-2", "Current continuation.")],
              afterTurn: [turnCompleted("turn-2")],
            },
            requests,
          ),
        }),
    });
    const spec = exactSpec({ credential_profile: profile(true), resume_session_id: "thread-1" });
    const { events, thrown } = await drain(codex.run(spec));
    expect(thrown).toBeNull();
    expect(failure(events)).toBeUndefined();
    expect(startedEvent(events)?.effort_resolution?.observed).toBe("persistent");
    expect(events.filter((event) => event.final)).toEqual([
      expect.objectContaining({ text: "Current continuation.", observed_model: "model-b" }),
    ]);
    expect(events.findLast((event) => event.effort_resolution)?.effort_resolution).toMatchObject({
      submitted: "persistent",
      observed: "high",
      observedSource: "codex.turn_context.effort",
    });
    expect(completedPayload(events)).toMatchObject({ native_turn_id: "turn-2" });
  });

  it("never decorates late warnings or the terminal with the superseded turn's rollout evidence", async () => {
    clearCodexEffortCache();
    const requests: Request[] = [];
    const codex = createCodexAdapter({
      ...stubs,
      runAppServer: (input: CodexAppServerRunInput) =>
        runCodexAppServer({
          ...input,
          pollIntervalMs: 0,
          spawn: scriptedCodex(
            {
              onStop: [
                { method: "warning", params: { threadId: "thread-1", message: "Fixture warning" } },
                turnStarted("turn-2"),
                turnStarted("turn-1"),
              ],
            },
            requests,
          ),
        }),
    });
    const { events } = await drain(codex.run(exactSpec({ credential_profile: profile() })));
    expect(startedEvent(events)?.effort_resolution?.observed).toBe("persistent");
    const late = events.find((event) => event.payload?.["code"] === "codex_native_warning");
    expect(late?.effort_resolution).toEqual(EXACT);
    expect(late?.observed_model).toBeUndefined();
    expect(failure(events)?.error).toContain("invalidated during process teardown");
    expect(events.at(-1)?.type).toBe("completed");
    expect(events.at(-1)?.observed_model).toBeUndefined();
  });

  it("refuses the exec transport before any probe or process", async () => {
    clearCodexEffortCache();
    const runCliHarness = vi.fn();
    const probeEfforts = vi.fn(async () => null);
    const codex = createCodexAdapter({ ...stubs, probeEfforts, runCliHarness });
    const { events, thrown } = await drain(codex.run(exactSpec()));
    expect(thrown).toMatchObject({ code: "effort_preference_rejected", retryable: false });
    expect(runCliHarness).not.toHaveBeenCalled();
    expect(probeEfforts).not.toHaveBeenCalled();
    expect(events).toEqual([
      expect.objectContaining({
        type: "status",
        payload: { code: CODEX_REASONING_MODE_REFUSAL },
        effort_resolution: expect.objectContaining({
          requested: "persistent",
          submitted: null,
          resolution: "rejected",
          source: "adapter",
          reason: expect.stringContaining("the codex exec transport cannot prove"),
        }),
      }),
    ]);
  });
});
