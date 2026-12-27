import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultHighWaterMark } from "node:stream";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { EventLog } from "@claudexor/event-log";
import { BudgetLedger, routeCostEvidence } from "@claudexor/budget";
import { HarnessRunSpec, type HarnessEvent, type PaidBudget } from "@claudexor/schema";
import { nowIso, orderedAppender } from "@claudexor/util";
import type { HarnessAdapter } from "@claudexor/core";
import {
  DEEP_SCAN_REDUCER_ATTEMPT_ID,
  runDeepScanReducer,
  type DeepScanReducerDeps,
} from "./deepScanReducer.js";
import type { WorkReportEnvelopeMode } from "./workReportEnvelope.js";
import type { RoutedAdapter } from "./orchestrator.js";
import { holdJournalWrites } from "../test-support/held-journal.js";

/**
 * D-16 wave-1 parity: the deep-scan bounded reducer must unwrap + finalize its
 * output through the SAME WorkReport contract as every other attempt. A capable
 * reducer route that breaks the contract (malformed) or attests
 * needs_input/incomplete is a typed reducer FAILURE — never a laundered
 * synthesis — so the caller degrades to the honest raw scout bundle.
 */

const __dirs: string[] = [];
afterAll(() => {
  for (const d of __dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

/** An adapter that emits a single final message (the reducer's raw output). */
function reducerAdapter(finalText: string): HarnessAdapter {
  async function* run(spec: HarnessRunSpec): AsyncIterable<HarnessEvent> {
    const s = spec.session_id;
    yield { type: "started", session_id: s, ts: nowIso() };
    yield {
      type: "message",
      session_id: s,
      ts: nowIso(),
      text: finalText,
      final: true,
      payload: { final_source: "test" },
    };
    yield {
      type: "usage",
      session_id: s,
      ts: nowIso(),
      usage: { input_tokens: 10, output_tokens: 5, cost_usd: 0.001 },
    };
    yield { type: "completed", session_id: s, ts: nowIso() };
  }
  return {
    id: "fake-reducer",
    discover: () => Promise.reject(new Error("unused")),
    doctor: () => Promise.reject(new Error("unused")),
    run,
    review: run,
    cancel: () => Promise.resolve(),
  } as unknown as HarnessAdapter;
}

/** A CONSTRAINED WorkReport transport mode (the `{work_report, output}` envelope
 * a capable reducer route would ride). */
const constrainedMode: WorkReportEnvelopeMode = {
  active: true,
  source: "constrained",
  hasCallerSchema: false,
  channel: "constrained_json",
  instruction: null,
};

/** A schema-free (inactive-transport) reducer route — the report passes through
 * untouched, so a plain final message would OTHERWISE be a clean success. */
const inactiveMode: WorkReportEnvelopeMode = {
  active: false,
  source: "absent",
  hasCallerSchema: false,
  channel: "constrained_json",
  instruction: null,
};

/** An adapter that emits a clean final message and then aborts `outer` mid-stream
 * (after the message, before completion) — the cancel-during-reducer race. */
function abortingReducerAdapter(finalText: string, outer: AbortController): HarnessAdapter {
  async function* run(spec: HarnessRunSpec): AsyncIterable<HarnessEvent> {
    const s = spec.session_id;
    yield { type: "started", session_id: s, ts: nowIso() };
    yield {
      type: "message",
      session_id: s,
      ts: nowIso(),
      text: finalText,
      final: true,
      payload: { final_source: "test" },
    };
    outer.abort(); // the run was cancelled WHILE the synthesis streamed
    yield { type: "completed", session_id: s, ts: nowIso() };
  }
  return {
    id: "fake-reducer",
    discover: () => Promise.reject(new Error("unused")),
    doctor: () => Promise.reject(new Error("unused")),
    run,
    review: run,
    cancel: () => Promise.resolve(),
  } as unknown as HarnessAdapter;
}

/** A reducer that has already produced a valid report when the inactivity
 * watchdog fires. The adapter reacts to the watchdog's INTERNAL abort by
 * emitting its terminal drain event, mirroring the native process-reap path. */
function timeoutDrainingReducerAdapter(finalText: string): HarnessAdapter {
  async function* run(spec: HarnessRunSpec): AsyncIterable<HarnessEvent> {
    const s = spec.session_id;
    const abortSignal = spec.extra["abortSignal"] as AbortSignal;
    yield { type: "started", session_id: s, ts: nowIso() };
    yield {
      type: "message",
      session_id: s,
      ts: nowIso(),
      text: finalText,
      final: true,
      payload: { final_source: "test" },
    };
    await new Promise<void>((resolve) => {
      if (abortSignal.aborted) resolve();
      else abortSignal.addEventListener("abort", () => resolve(), { once: true });
    });
    yield { type: "completed", session_id: s, ts: nowIso() };
  }
  return {
    id: "fake-reducer",
    discover: () => Promise.reject(new Error("unused")),
    doctor: () => Promise.reject(new Error("unused")),
    run,
    review: run,
    cancel: () => Promise.resolve(),
  } as unknown as HarnessAdapter;
}

function makeDeps(mode: WorkReportEnvelopeMode): DeepScanReducerDeps {
  return {
    newReadOnlyHome: () => ({ env: {}, dispose: async () => {} }),
    costEvidence: () =>
      routeCostEvidence({
        billing: "metered",
        knowledge: "estimated",
        source: "test-pricing",
        provenance: ["fixture:deepscan"],
        estimatedUsd: 0.01,
      }),
    buildSpec: (_routed, homeEnv, prompt) => ({
      spec: HarnessRunSpec.parse({
        session_id: "ses_reducer",
        intent: "synthesize",
        prompt,
        cwd: tmpdir(),
        access: "readonly",
        env: homeEnv,
      }),
      webPolicy: "off",
      effectiveWeb: "off",
      model: null,
      workReportMode: mode,
    }),
    hardTimeoutMs: 5_000,
    inactivityTimeoutMs: 5_000,
    webRequired: false,
  };
}

const instructedMode: WorkReportEnvelopeMode = {
  active: true,
  source: "validated",
  hasCallerSchema: false,
  channel: "instructed_fence",
  instruction: "…",
};

function reducerFixture({
  paid = { kind: "finite", maxUsd: 1 },
  onPersist,
  queued = false,
}: {
  paid?: PaidBudget;
  onPersist?: ConstructorParameters<typeof EventLog>[3];
  queued?: boolean;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "claudexor-deepscan-"));
  __dirs.push(root);
  const store = new ArtifactStore(root, { claudexorDir: join(root, "runtime") });
  const paths = store.createRun("run-reducer");
  const log = new EventLog(
    paths.eventsPath,
    "run-reducer",
    "task-reducer",
    onPersist,
    undefined,
    undefined,
    { queued },
  );
  onTestFinished(async () => {
    try {
      await orderedAppender.settledUnder(paths.root);
    } finally {
      log.dispose();
    }
  });
  return { paths, log, ledger: new BudgetLedger(paid) };
}

function runReducer(
  fixture: ReturnType<typeof reducerFixture>,
  adapter: HarnessAdapter,
  options: {
    deps?: Partial<DeepScanReducerDeps>;
    args?: Partial<Parameters<typeof runDeepScanReducer>[1]>;
  } = {},
) {
  return runDeepScanReducer(
    { ...makeDeps(inactiveMode), ...options.deps },
    {
      taskId: "task-reducer",
      goal: "merge the scout reports",
      routed: { adapter } as unknown as RoutedAdapter,
      scoutReports: [],
      ledger: fixture.ledger,
      log: fixture.log,
      paths: fixture.paths,
      attemptTelemetries: [],
      ...options.args,
    },
  );
}

function runWith(mode: WorkReportEnvelopeMode, finalText: string) {
  const fixture = reducerFixture({ paid: { kind: "unlimited" } });
  return runReducer(fixture, reducerAdapter(finalText), { deps: makeDeps(mode) });
}

it("the reducer is told what a scout asked the user and the answer (INV-137)", async () => {
  const fixture = reducerFixture();
  const { log, paths } = fixture;
  mkdirSync(join(paths.root, "context"), { recursive: true });
  writeFileSync(join(paths.root, "context", "user-questions"), "");
  const ids = { interaction_id: "ask-1", attempt_id: "e01", harness_id: "fake" };
  log.emit("interaction.requested", {
    ...ids,
    questions: [{ id: "q1", question: "Which region?" }],
    clarification: { session_id: "ses_scout", tool_use_id: null },
  });
  const answers = [{ question_id: "q1", selected_labels: ["EU"], free_text: "only paid plans" }];
  log.emit("interaction.answered", { ...ids, answer_count: 1, answers });
  const adapter = reducerAdapter("Merged synthesis.");
  const run = vi.spyOn(adapter, "run");
  const result = await runReducer(fixture, adapter);
  expect(result.status).toBe("success");
  expect(run.mock.calls.map(([spec]) => spec.prompt)).toEqual([
    expect.stringContaining("\n\n1. Which region? → EU; only paid plans ["),
  ]);
});

describe("runDeepScanReducer WorkReport contract parity (D-16)", () => {
  it("a completed envelope on a constrained route succeeds with the UNWRAPPED output (never the envelope)", async () => {
    const finalText = JSON.stringify({
      work_report: { state: "completed", required_inputs: [] },
      output: "Merged synthesis: deduplicated the scout findings.",
    });
    const result = await runWith(constrainedMode, finalText);
    expect(result.status).toBe("success");
    if (result.status === "success") {
      expect(result.report).toBe("Merged synthesis: deduplicated the scout findings.");
      expect(result.report).not.toContain("work_report");
    }
  });

  it("a MALFORMED report on a constrained route is a typed reducer failure, never a prose success", async () => {
    const result = await runWith(constrainedMode, "just prose, no envelope");
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error).toMatch(/work_report contract/i);
    }
  });

  it("a needs_input report on a constrained route is a typed reducer failure (degrade to the raw bundle)", async () => {
    const finalText = JSON.stringify({
      work_report: {
        state: "needs_input",
        required_inputs: [{ kind: "decision", locator: null, description: "which merge order?" }],
      },
      output: "partial",
    });
    const result = await runWith(constrainedMode, finalText);
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error).toMatch(/needs_input/);
    }
  });

  it("an INACTIVE transport passes the report through untouched (schema-free reducer route)", async () => {
    const result = await runWith(inactiveMode, "Plain merged synthesis with no envelope.");
    expect(result.status).toBe("success");
    if (result.status === "success") {
      expect(result.report).toBe("Plain merged synthesis with no envelope.");
    }
  });

  it("an INSTRUCTED footer that is missing keeps the whole synthesis; a valid needs_input footer still fails the reducer", async () => {
    const synthesis = 'Merged synthesis.\n\n```json\n[{"id":"f1"}]\n```';
    const accepted = await runWith(instructedMode, synthesis);
    expect(accepted.status).toBe("success");
    if (accepted.status === "success") expect(accepted.report).toBe(synthesis);

    const footer = JSON.stringify({
      work_report: {
        state: "needs_input",
        required_inputs: [{ kind: "decision", locator: null, description: "which merge order?" }],
      },
    });
    const vetoed = await runWith(instructedMode, `Partial.\n\n\`\`\`json\n${footer}\n\`\`\``);
    expect(vetoed.status).toBe("failed");
    if (vetoed.status === "failed") expect(vetoed.error).toMatch(/needs_input/);
  });

  it("an errored reducer with fragments and no accepted final is a failure with no footer verdict", async () => {
    async function* run(spec: HarnessRunSpec): AsyncIterable<HarnessEvent> {
      const s = spec.session_id;
      yield { type: "started", session_id: s, ts: nowIso() };
      for (const text of [
        "Merged ",
        "synthesis.\n\n```json\n",
        '{"work_report":{"state":"completed","required_inputs":[]}}',
        "\n```",
      ])
        yield { type: "message", session_id: s, ts: nowIso(), text, payload: { delta: true } };
      yield { type: "error", session_id: s, ts: nowIso(), error: "terminal failure after text" };
      yield { type: "completed", session_id: s, ts: nowIso() };
    }
    const adapter = { ...reducerAdapter("unused"), run, review: run };
    const attemptTelemetries: Parameters<typeof runDeepScanReducer>[1]["attemptTelemetries"] = [];
    const result = await runReducer(reducerFixture({ paid: { kind: "unlimited" } }), adapter, {
      deps: makeDeps(instructedMode),
      args: { attemptTelemetries },
    });
    expect(result.status).toBe("failed");
    expect(attemptTelemetries[0]?.telemetry.outcome?.workState).toEqual({
      state: "unverified",
      source: "validated",
    });
  });

  it("does not infer required web from a live reducer policy", async () => {
    const fixture = reducerFixture();
    const attemptTelemetries: Parameters<typeof runDeepScanReducer>[1]["attemptTelemetries"] = [];
    const result = await runReducer(fixture, reducerAdapter("Plain merged synthesis."), {
      deps: {
        webRequired: false,
        buildSpec: (...args) => ({
          ...makeDeps(inactiveMode).buildSpec(...args),
          webPolicy: "live",
          effectiveWeb: "live",
        }),
      },
      args: { attemptTelemetries },
    });
    expect(result.status).toBe("success");
    expect(attemptTelemetries).toHaveLength(1);
    expect(attemptTelemetries[0]?.telemetry.web.required).toBe(false);
  });

  it("a cancel on the OUTER run signal mid-reducer is a typed cancellation, never a laundered success (INV-116)", async () => {
    const outer = new AbortController();
    // A CLEAN merged synthesis that would otherwise succeed on the inactive route
    // — the mid-stream cancel must win over it, and the report must be discarded.
    const result = await runReducer(
      reducerFixture({ paid: { kind: "unlimited" } }),
      abortingReducerAdapter("Plain merged synthesis with no envelope.", outer),
      { args: { signal: outer.signal } },
    );
    expect(result.status).toBe("cancelled");
    // The (partial) synthesis output is discarded — never surfaced as a report.
    expect(result).not.toHaveProperty("report");
  });

  it("an INTERNAL inactivity timeout wins over a valid buffered report after the adapter drains", async () => {
    const drained: HarnessEvent[] = [];
    const result = await runReducer(
      reducerFixture({ paid: { kind: "unlimited" } }),
      timeoutDrainingReducerAdapter("Valid merged synthesis before the stall."),
      {
        deps: { inactivityTimeoutMs: 20 },
        args: { onHarnessEvent: (event) => drained.push(event) },
      },
    );

    expect(drained.some((event) => event.type === "completed")).toBe(true);
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error).toMatch(/inactivity watchdog/i);
    }
    expect(result).not.toHaveProperty("report");
  });

  it("settles the lease and disposes the home when async spec preparation rejects", async () => {
    const fixture = reducerFixture();
    const { ledger } = fixture;
    const dispose = vi.fn();
    const token = `sk-${"a".repeat(48)}`;
    const telemetry: Parameters<typeof runDeepScanReducer>[1]["attemptTelemetries"] = [];
    const result = await runReducer(fixture, reducerAdapter("unused"), {
      deps: {
        newReadOnlyHome: () => ({ env: {}, dispose }),
        buildSpec: async () => {
          throw new Error(`profile preparation rejected ${token}`);
        },
      },
      args: { attemptTelemetries: telemetry },
    });
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.error).toContain("setup failed");
      expect(result.error).not.toContain(token);
    }
    expect(dispose).toHaveBeenCalledOnce();
    expect(ledger.remainingUsd()).toBe(1);
    expect(telemetry).toHaveLength(1);
  });

  it("keeps HOME alive while late spec preparation settles inside the cleanup grace", async () => {
    const fixture = reducerFixture();
    const { ledger } = fixture;
    let homeAlive = true;
    let preparationObservedHomeAlive = false;
    const dispose = vi.fn(async () => {
      homeAlive = false;
    });
    const startedAt = Date.now();
    const result = await runReducer(fixture, reducerAdapter("unused"), {
      deps: {
        hardTimeoutMs: 20,
        cleanupGraceMs: 300,
        newReadOnlyHome: () => ({ env: {}, dispose }),
        buildSpec: async (...args) => {
          await new Promise((resolve) => setTimeout(resolve, 60));
          preparationObservedHomeAlive = homeAlive;
          return makeDeps(inactiveMode).buildSpec(...args);
        },
      },
    });
    expect(result).toEqual({ status: "failed", error: "deep-scan reducer timed out after 20ms" });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(45);
    expect(Date.now() - startedAt).toBeLessThan(250);
    expect(dispose).toHaveBeenCalledOnce();
    expect(ledger.remainingUsd()).toBe(1);
    expect(preparationObservedHomeAlive).toBe(true);
  });

  it("bounds cleanup for never-settling preparation and emits no false harness activity", async () => {
    const fixture = reducerFixture();
    const { ledger, paths } = fixture;
    const dispose = vi.fn();
    const observed: HarnessEvent[] = [];
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const startedAt = Date.now();
      const result = await runReducer(fixture, reducerAdapter("unused"), {
        deps: {
          hardTimeoutMs: 20,
          cleanupGraceMs: 37,
          newReadOnlyHome: () => ({ env: {}, dispose }),
          buildSpec: () => new Promise<never>(() => {}),
        },
        args: { onHarnessEvent: (event) => observed.push(event) },
      });
      expect(result).toEqual({ status: "failed", error: "deep-scan reducer timed out after 20ms" });
      const elapsed = Date.now() - startedAt;
      expect(elapsed).toBeGreaterThanOrEqual(45);
      expect(elapsed).toBeLessThan(250);
      expect(observed).toEqual([]);
      expect(dispose).toHaveBeenCalledOnce();
      expect(ledger.remainingUsd()).toBe(1);
      const cleanupTimerIndex = timerSpy.mock.calls.findIndex((call) => call[1] === 37);
      const cleanupTimer = timerSpy.mock.results[cleanupTimerIndex]?.value as
        ReturnType<typeof setTimeout> | undefined;
      expect(cleanupTimerIndex).toBeGreaterThanOrEqual(0);
      expect(cleanupTimer && "hasRef" in cleanupTimer ? cleanupTimer.hasRef() : false).toBe(true);
      const events = readFileSync(paths.eventsPath, "utf8");
      expect(events).not.toContain('"type":"harness.started"');
      expect(events).not.toContain('"type":"harness.event"');
    } finally {
      timerSpy.mockRestore();
    }
  });

  it("wakes a stalled stream at the deadline and settles cleanup before HOME disposal", async () => {
    const fixture = reducerFixture();
    const { ledger } = fixture;
    let homeAlive = true;
    let streamObservedHomeAlive = false;
    const dispose = vi.fn(async () => {
      homeAlive = false;
    });
    const adapter: HarnessAdapter = {
      ...reducerAdapter("unused"),
      async *run(spec) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        streamObservedHomeAlive = homeAlive;
        yield {
          type: "message",
          session_id: spec.session_id,
          ts: nowIso(),
          text: "late output must not be accepted",
          final: true,
        };
      },
    };
    const observed: HarnessEvent[] = [];
    const startedAt = Date.now();
    const result = await runReducer(fixture, adapter, {
      deps: {
        hardTimeoutMs: 20,
        cleanupGraceMs: 300,
        inactivityTimeoutMs: 1_000,
        newReadOnlyHome: () => ({ env: {}, dispose }),
      },
      args: { onHarnessEvent: (event) => observed.push(event) },
    });
    expect(result).toEqual({ status: "failed", error: "deep-scan reducer timed out after 20ms" });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(90);
    expect(Date.now() - startedAt).toBeLessThan(400);
    expect(observed).toEqual([
      expect.objectContaining({
        type: "status",
        effort_resolution: {
          requested: null,
          submitted: null,
          parameter: null,
          resolution: "omitted",
          source: "adapter",
          observed: null,
          observedSource: null,
        },
      }),
    ]);
    expect(observed[0]?.text).toBeUndefined();
    expect(observed[0]?.payload).toBeUndefined();
    expect(dispose).toHaveBeenCalledOnce();
    expect(ledger.remainingUsd()).toBe(1);
    expect(streamObservedHomeAlive).toBe(true);
  });

  it("retains post-deadline usage and terminal evidence while rejecting late output", async () => {
    const fixture = reducerFixture();
    const { paths, ledger } = fixture;
    const telemetry: Parameters<typeof runDeepScanReducer>[1]["attemptTelemetries"] = [];
    const observed: HarnessEvent[] = [];
    const adapter: HarnessAdapter = {
      ...reducerAdapter("unused"),
      async *run(spec) {
        const ts = nowIso();
        const signal = spec.extra["abortSignal"] as AbortSignal;
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          credential_route: "managed_api_key",
        };
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        yield {
          type: "message",
          session_id: spec.session_id,
          ts: nowIso(),
          text: "late output must not be accepted",
          final: true,
        };
        yield {
          type: "usage",
          session_id: spec.session_id,
          ts: nowIso(),
          credential_route: "managed_api_key",
          usage: { cost_usd: 0.25 },
        };
        yield {
          type: "error",
          session_id: spec.session_id,
          ts: nowIso(),
          error: "termination unconfirmed",
          payload: { termination_unconfirmed: true },
        };
        yield { type: "completed", session_id: spec.session_id, ts: nowIso() };
      },
    };
    const result = await runReducer(fixture, adapter, {
      deps: {
        hardTimeoutMs: 20,
        cleanupGraceMs: 300,
        inactivityTimeoutMs: 1_000,
      },
      args: {
        onHarnessEvent: (event) => observed.push(event),
        attemptTelemetries: telemetry,
      },
    });
    expect(result).toEqual({ status: "failed", error: "deep-scan reducer timed out after 20ms" });
    expect(observed[0]?.effort_resolution).toEqual({
      requested: null,
      submitted: null,
      parameter: null,
      resolution: "omitted",
      source: "adapter",
      observed: null,
      observedSource: null,
    });
    expect(observed[0]?.text).toBeUndefined();
    expect(observed[0]?.payload).toBeUndefined();
    expect(observed.map((event) => event.type)).toEqual([
      "status",
      "started",
      "usage",
      "error",
      "completed",
    ]);
    expect(ledger.remainingUsd()).toBeCloseTo(0.75);
    expect(telemetry[0]?.telemetry.usageCost.cashUsd).toBeCloseTo(0.25);
    const events = readFileSync(paths.eventsPath, "utf8");
    expect(events).toContain("termination unconfirmed");
    expect(events).toContain("late output must not be accepted");
    expect(observed.some((event) => event.type === "message")).toBe(false);
  });

  it("settles the admitted attempt when durable harness.started persistence fails", async () => {
    const fixture = reducerFixture({
      onPersist: (event) => {
        if (event.type === "harness.started") throw new Error("durable journal append failed");
      },
    });
    const { paths, ledger } = fixture;
    const dispose = vi.fn();
    const telemetry: Parameters<typeof runDeepScanReducer>[1]["attemptTelemetries"] = [];
    const result = await runReducer(fixture, reducerAdapter("unused"), {
      deps: { newReadOnlyHome: () => ({ env: {}, dispose }) },
      args: { attemptTelemetries: telemetry },
    });
    expect(result).toEqual({ status: "failed", error: "durable journal append failed" });
    expect(dispose).toHaveBeenCalledOnce();
    expect(ledger.remainingUsd()).toBe(1);
    expect(telemetry).toHaveLength(1);
    expect(
      readFileSync(paths.eventsPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string })
        .filter((event) => event.type === "harness.started" || event.type === "harness.completed")
        .map((event) => event.type),
    ).toEqual(["harness.started", "harness.completed"]);
  });

  it("discloses the reducer route's ignored knobs on harness.started (INV-105)", async () => {
    const fixture = reducerFixture();
    const { paths } = fixture;
    const detail =
      "prompt_cache_ttl=1h (capability_profile.prompt_cache_ttls does not declare it for reducer)";
    const deps = makeDeps(inactiveMode);
    const buildSpec: DeepScanReducerDeps["buildSpec"] = async (...args) => ({
      ...(await deps.buildSpec(...args)),
      ignored: [detail],
    });
    await runReducer(fixture, reducerAdapter("merged"), { deps: { buildSpec } });
    const started = readFileSync(paths.eventsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; payload?: Record<string, unknown> })
      .filter((event) => event.type === "harness.started");
    expect(started.map((event) => event.payload?.["ignored_settings"])).toEqual([[detail]]);
  });

  it("does not attribute a pre-start cancellation to a harness error", async () => {
    const fixture = reducerFixture();
    const { ledger } = fixture;
    const signal = new AbortController();
    signal.abort();
    const buildSpec = vi.fn(makeDeps(inactiveMode).buildSpec);
    const telemetry: Parameters<typeof runDeepScanReducer>[1]["attemptTelemetries"] = [];
    const result = await runReducer(fixture, reducerAdapter("unused"), {
      deps: { buildSpec },
      args: { signal: signal.signal, attemptTelemetries: telemetry },
    });
    expect(result).toEqual({ status: "cancelled" });
    expect(buildSpec).not.toHaveBeenCalled();
    expect(telemetry[0]?.telemetry.outcome).toMatchObject({
      harnessErrored: false,
      status: "failed",
    });
    expect(ledger.remainingUsd()).toBe(1);
  });

  it("deduplicates inactivity and hard-deadline cancellation", async () => {
    const fixture = reducerFixture();
    const { ledger } = fixture;
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const dispose = vi.fn();
    const adapter: HarnessAdapter = {
      ...reducerAdapter("unused"),
      async *run(spec) {
        yield { type: "started", session_id: spec.session_id, ts: nowIso() };
        await new Promise<void>(() => {});
      },
      cancel,
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const reducing = runReducer(fixture, adapter, {
        deps: {
          hardTimeoutMs: 35,
          cleanupGraceMs: 20,
          inactivityTimeoutMs: 10,
          newReadOnlyHome: () => ({ env: {}, dispose }),
        },
      });
      // Only inactivity has expired. The hard stop alone would also call cancel once.
      await vi.advanceTimersByTimeAsync(9);
      const before = cancel.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1);
      const inactivityCalls = cancel.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60);
      const result = await reducing;
      expect(before).toBe(0);
      expect(inactivityCalls).toBe(1);
      expect(result).toEqual({ status: "failed", error: "deep-scan reducer timed out after 35ms" });
      expect(cancel).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
      expect(ledger.remainingUsd()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("runDeepScanReducer flow control (#688)", () => {
  it("stops reading the reducer's stream at a full journal while its writes are held, then reads it all", async () => {
    const fixture = reducerFixture({ queued: true });
    const hold = holdJournalWrites(fixture.paths.root);
    const half = getDefaultHighWaterMark(false) / 2;
    const progress = { pulled: 0 };
    const adapter: HarnessAdapter = {
      ...reducerAdapter("unused"),
      async *run(spec) {
        hold.start();
        for (let index = 0; index < 10; index += 1) {
          progress.pulled += 1;
          yield {
            type: "message",
            session_id: spec.session_id,
            ts: nowIso(),
            text: String(index).repeat(half),
          };
        }
        yield {
          type: "message",
          session_id: spec.session_id,
          ts: nowIso(),
          text: "Merged synthesis.",
          final: true,
          payload: { final_source: "test" },
        };
        yield { type: "completed", session_id: spec.session_id, ts: nowIso() };
      },
    };
    const attemptJournal = join(
      fixture.paths.attemptsDir,
      DEEP_SCAN_REDUCER_ATTEMPT_ID,
      "events.jsonl",
    );
    const reducing = runReducer(fixture, adapter);
    let result;
    try {
      await hold.waitUntilFull(fixture.paths.eventsPath);
      for (let turn = 0; turn < 20; turn += 1)
        await new Promise((resolve) => setImmediate(resolve));
      // The second message filled the journal: the reducer asks for no third one.
      expect(progress.pulled).toBe(2);
    } finally {
      hold.release();
      result = await reducing;
    }
    expect(result.status).toBe("success");
    expect(progress.pulled).toBe(10);
    await orderedAppender.settledUnder(fixture.paths.root);
    const texts = readFileSync(attemptJournal, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; text?: string })
      .filter((event) => event.type === "message")
      .map((event) => event.text!.slice(0, 1));
    expect(texts).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "M"]);
  });
  it.each([true, false])(
    "does not charge its wait for a full journal to the reducer's window (productive: %s)",
    async (productive) => {
      const WINDOW_MS = 2_000;
      const HOLD_MS = 5_000; // longer than the window, as a slow disk would hold it
      const fixture = reducerFixture({ queued: true });
      const hold = holdJournalWrites(fixture.paths.root);
      const half = getDefaultHighWaterMark(false) / 2;
      let abortedAt: number | null = null;
      let releasedAt = 0;
      const adapter: HarnessAdapter = {
        ...reducerAdapter("unused"),
        async *run(spec) {
          const s = spec.session_id;
          const abort = spec.extra["abortSignal"] as AbortSignal;
          // Heard when the watchdog fires, not when this generator next resumes.
          const stopped = new Promise<void>((resolve) => {
            if (abort.aborted) return resolve();
            abort.addEventListener(
              "abort",
              () => {
                abortedAt = performance.now();
                resolve();
              },
              { once: true },
            );
          });
          hold.start();
          // A productive reducer streams on; a silent one stops after filling the journal.
          for (let index = 0; index < (productive ? 6 : 2); index += 1)
            yield {
              type: "message",
              session_id: s,
              ts: nowIso(),
              text: String(index).repeat(half),
            };
          if (!productive) return await stopped;
          yield {
            type: "message",
            session_id: s,
            ts: nowIso(),
            text: "Merged synthesis.",
            final: true,
            payload: { final_source: "test" },
          };
          yield { type: "completed", session_id: s, ts: nowIso() };
        },
      };
      const reducing = runReducer(fixture, adapter, {
        deps: { inactivityTimeoutMs: WINDOW_MS, hardTimeoutMs: 60_000 },
      });
      let result;
      try {
        await hold.waitUntilFull(fixture.paths.eventsPath);
        await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
      } finally {
        releasedAt = performance.now();
        hold.release();
        result = await reducing;
      }
      if (productive) {
        expect(result).toEqual({ status: "success", report: "Merged synthesis." });
      } else {
        expect(abortedAt).not.toBeNull();
        // Same timer tolerance as the Agent, Ask and Plan stream tests.
        expect(abortedAt! - releasedAt).toBeGreaterThanOrEqual(WINDOW_MS - 15);
        expect(result.status).toBe("failed");
        if (result.status === "failed") expect(result.error).toMatch(/inactivity watchdog/i);
      }
    },
  );
});
