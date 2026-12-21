import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import {
  RunFailure,
  RunTelemetry,
  makeOutcomeFacts,
  type HarnessEvent,
  type RunReason,
} from "@claudexor/schema";
import { convergenceAuthor } from "./candidateTerminals.js";
import type { CandidateRun } from "./candidateEvidence.js";
import { InRunContinuity } from "./inrun-continuity.js";
import { run } from "./inrun-continuity.test-support.js";

// Terminal provenance on the real Orchestrator over a scripted fake harness:
// a failure names an attempt only when it is the failure's author, and an
// unpaid-invoice refusal leads to the invoice in every lane.

type Emit = (ev: Partial<HarnessEvent>) => HarnessEvent;
type Outcome = Awaited<ReturnType<typeof run>>;

const INVOICE = /outstanding invoice/;

/** Cursor's typed unpaid-invoice refusal, as its adapter enriches the error event. */
function* unpaid(emit: Emit): Generator<HarnessEvent> {
  yield emit({ type: "started" });
  yield emit({
    type: "error",
    error: "ActionRequiredError: You have an unpaid invoice",
    rate_limit: { resets_at: null, retry_delay_ms: null, reopening: "unknown" },
    status: { kind: "api_retry", error_category: "billing_error" },
    payload: { cursor_billing_refusal: true },
  } as Partial<HarnessEvent>);
  yield emit({ type: "completed", payload: { exit_code: 1, harness_reported_error: true } });
}

/** An untyped failure; eligible for structural rotation before work starts. */
function* broke(emit: Emit, attemptId?: string): Generator<HarnessEvent> {
  yield emit({ type: "started" });
  yield emit({ type: "error", error: "stream broke" });
  yield emit({
    type: "completed",
    payload: {
      exit_code: 1,
      harness_reported_error: true,
      ...(attemptId
        ? {
            vendor_failure: {
              code: "failed-" + attemptId,
              message: "cause for " + attemptId,
              source: "codex_rollout",
            },
          }
        : {}),
    },
  });
}

const failureOf = (o: Outcome) =>
  RunFailure.parse(
    new ArtifactStore(o.root).readYaml(join(o.result.runDir, "final", "failure.yaml")),
  );
const telemetryOf = (o: Outcome) =>
  RunTelemetry.parse(
    new ArtifactStore(o.root).readYaml(join(o.result.runDir, "final", "telemetry.yaml")),
  );

describe("a failure names its author, never a diagnostic stand-in", () => {
  it("race: several failed candidates name no author and keep the diagnostic link", async () => {
    const o = await run({
      mode: "agent",
      profiles: ["a"],
      maxRetries: 0,
      input: { n: 2, inPlace: false, review: true, synthesis: "never" },
      script: function* ({ emit, spec }) {
        yield* broke(emit, basename(dirname(spec.cwd)));
      },
    });
    expect(o.spawns, o.result.summary).toHaveLength(2);
    expect(o.result.lifecycle).toBe("failed");
    const failure = failureOf(o);
    expect(failure.attemptId).toBeNull();
    expect(failure.attemptIsAuthor).toBeUndefined();
    expect(failure.vendorFailure).toBeNull();
    expect(failure.poolAttempts).toMatchObject([
      {
        attemptId: "a01",
        vendorFailure: { code: "failed-a01", message: "cause for a01", source: "codex_rollout" },
      },
      {
        attemptId: "a02",
        vendorFailure: { code: "failed-a02", message: "cause for a02", source: "codex_rollout" },
      },
    ]);
    // Both candidates ran on the one lane: only that is named.
    expect(failure.harnessId).toBe("fake");
    expect(failure.rawDetailRef).toMatch(/^attempts\/a0\d\/attempt\.yaml$/);
    expect(existsSync(join(o.result.runDir, failure.rawDetailRef!))).toBe(true);
  });

  it("Ask: a session handoff that fails to settle fails the attempt with its route", async () => {
    const finish = vi
      .spyOn(InRunContinuity.prototype, "finish")
      .mockRejectedValueOnce(new Error("fixture capsule relocation failed"));
    try {
      const model = (id: string) => ({ id, label: null, context_window: null, routes: null });
      const o = await run({
        mode: "ask",
        profiles: ["a"],
        maxRetries: 0,
        // A configured, known fallback model must not buy a second call.
        harnessSettings: { fallback_model: "m2" },
        capabilities: { known_models: ["m1", "m2"] },
        models: async () => [model("m1"), model("m2")],
        script: function* ({ emit }) {
          yield emit({ type: "started", observed_model: "m1" });
          yield emit({ type: "message", text: "answer", final: true });
          yield emit({ type: "completed" });
        },
      });
      expect(o.result.lifecycle).toBe("failed");
      const failure = failureOf(o);
      expect(failure).toMatchObject({ attemptId: "a01", attemptIsAuthor: true });
      expect(failure.safeMessage).toContain("continuity finish failed");
      expect(o.spawns).toHaveLength(1);
      const attempts = telemetryOf(o).attempts;
      expect(attempts.map((a) => a.attempt_id)).toEqual(["a01"]);
      expect(attempts[0]?.last_native_model).toMatchObject({ observed: "m1" });
    } finally {
      finish.mockRestore();
    }
  });

  it("deep scan: a lone failed scout owns its voiced failure and vendor record", async () => {
    const o = await run({
      mode: "ask",
      profiles: ["a"],
      maxRetries: 0,
      input: { deepScan: true, n: 1 },
      script: function* ({ emit }) {
        yield* broke(emit, "a01");
      },
    });
    expect(o.spawns).toHaveLength(1);
    expect(o.result.lifecycle).toBe("failed");
    const failure = failureOf(o);
    expect(failure).toMatchObject({
      category: "harness_error",
      code: null,
      attemptId: "a01",
      attemptIsAuthor: true,
      harnessId: "fake",
      vendorFailure: { code: "failed-a01", message: "cause for a01", source: "codex_rollout" },
    });
    expect(failure.safeMessage).toContain("a01/fake: stream broke");
  });
});

describe("the convergence terminal names the last attempt only for its own failure", () => {
  it("a cancelled Agent convergence names no attempt or harness", async () => {
    const stop = new AbortController();
    const o = await run({
      mode: "agent",
      profiles: ["a"],
      input: { attempts: 2, review: false, inPlace: false, signal: stop.signal },
      script: function* ({ emit }) {
        yield emit({ type: "started" });
        stop.abort();
        yield* broke(emit);
      },
    });
    expect(o.result.lifecycle).toBe("cancelled");
    const failure = failureOf(o);
    expect(failure).toMatchObject({ category: "cancelled", attemptId: null, harnessId: null });
    expect(failure.attemptIsAuthor).toBeUndefined();
  });

  const last = { attemptId: "a02", harnessId: "fake", errored: true } as CandidateRun;
  const author = (lifecycle: "failed" | "cancelled", reason: RunReason, decision = false) =>
    convergenceAuthor(
      last,
      makeOutcomeFacts(lifecycle, { reason }),
      decision,
      lifecycle === "failed" ? "stream broke" : null,
      undefined,
    );

  it.each([
    ["budget exhausted", author("failed", "budget_exhausted")],
    ["budget overshoot", author("failed", "budget_overshoot")],
    ["cancelled", author("cancelled", "user_cancelled")],
    ["needs a decision", author("failed", "not_converged", true)],
  ])("%s: no attempt is the author", (_case, named) => {
    expect(named).toEqual({ harnessId: null, attemptId: null });
  });

  it("the last attempt's own failure keeps its attempt and harness", () => {
    expect(author("failed", "not_converged")).toEqual({ harnessId: "fake", attemptId: "a02" });
  });
});

describe("an unpaid-invoice refusal leads to the invoice, not a reinstall", () => {
  it.each([
    ["Plan", { mode: "plan" as const, input: {}, capabilities: { plan: true } }],
    ["Scan", { mode: "ask" as const, input: { deepScan: true, n: 1 } }],
    ["Ask", { mode: "ask" as const, input: {} }],
  ])("%s", async (_lane, lane) => {
    const o = await run({
      ...lane,
      profiles: ["a"],
      maxRetries: 0,
      script: function* ({ emit }) {
        yield* unpaid(emit);
      },
    });
    expect(o.result.lifecycle).toBe("failed");
    expect(o.spawns, o.result.summary).toHaveLength(1);
    const failure = failureOf(o);
    expect(failure).toMatchObject({
      phase: "harness",
      attemptId: lane.mode === "plan" ? "p01" : "a01",
      attemptIsAuthor: true,
      harnessId: "fake",
    });
    const actions = failure.nextActions;
    expect(actions[0]).toMatch(INVOICE);
    expect(actions.join(" ")).not.toMatch(/install/);
  });

  it("a Claude prepaid-credit refusal neither implies a Cursor invoice nor rotates or falls back", async () => {
    const model = (id: string) => ({ id, label: null, context_window: null, routes: null });
    const o = await run({
      mode: "ask",
      profiles: ["a", "b"],
      maxRetries: 2,
      harnessSettings: { fallback_model: "m2" },
      capabilities: { known_models: ["m1", "m2"] },
      models: async () => [model("m1"), model("m2")],
      script: function* ({ emit }) {
        yield emit({ type: "started" });
        yield emit({ type: "thinking", text: "Work already started" });
        yield emit({
          type: "status",
          status: { kind: "api_retry", error_category: "billing_error" },
        });
        yield emit({ type: "error", error: "Credit balance is too low" });
        yield emit({ type: "completed", payload: { exit_code: 1, harness_reported_error: true } });
      },
    });
    expect(o.result.lifecycle).toBe("failed");
    expect(
      o.spawns.map((spawn) => spawn.profile),
      o.result.summary,
    ).toEqual(["a"]);
    expect(failureOf(o)).toMatchObject({
      safeMessage: expect.stringContaining("Credit balance is too low"),
      resetsAt: null,
    });
    const actions = failureOf(o).nextActions.join(" ");
    expect(actions).toContain("Resolve the billing refusal");
    expect(actions).not.toMatch(/invoice|install|retry/i);
  });

  it("Agent convergence reports the last attempt's invoice instead of asking for more rounds", async () => {
    const o = await run({
      mode: "agent",
      profiles: ["a", "b"],
      maxRetries: 2,
      input: { attempts: 3, review: false, inPlace: false },
      script: function* ({ emit }) {
        yield* unpaid(emit);
      },
    });
    expect(o.result.lifecycle).toBe("failed");
    expect(
      o.spawns.map((spawn) => spawn.profile),
      o.result.summary,
    ).toEqual(["a"]);
    const failure = failureOf(o);
    expect(failure).toMatchObject({
      phase: "convergence",
      category: "harness_error",
      safeMessage: expect.stringContaining("You have an unpaid invoice"),
      resetsAt: null,
    });
    expect(failure.nextActions[0]).toMatch(INVOICE);
    expect(failure.nextActions.join(" ")).not.toMatch(/retry|install/i);
  });

  it("race: a mixed failure points to the other candidate's evidence without replaying the invoice refusal", async () => {
    const tries: { attemptId: string; profile: string }[] = [];
    const o = await run({
      mode: "agent",
      profiles: ["a", "b"],
      maxRetries: 0,
      input: { n: 2, inPlace: false, review: true, synthesis: "never" },
      script: function* ({ emit, spec, profile }) {
        const attemptId = basename(dirname(spec.cwd));
        tries.push({ attemptId, profile });
        yield* attemptId === "a01" ? unpaid(emit) : broke(emit);
      },
    });
    expect([...new Set(tries.map(({ attemptId }) => attemptId))].sort()).toEqual(["a01", "a02"]);
    const profilesOf = (id: string) =>
      tries.filter(({ attemptId }) => attemptId === id).map(({ profile }) => profile);
    expect(profilesOf("a01"), o.result.summary).toEqual(["a"]);
    expect(profilesOf("a02"), o.result.summary).toEqual(expect.arrayContaining(["a", "b"]));
    expect(o.result.lifecycle).toBe("failed");
    const failure = failureOf(o);
    expect(failure.attemptId).toBeNull();
    expect(failure.attemptIsAuthor).toBeUndefined();
    expect(failure.code).toBeNull();
    expect(failure.vendorFailure).toBeNull();
    expect(failure.safeMessage).toContain("stream broke");
    expect(failure.nextActions[0]).toMatch(INVOICE);
    expect(failure.nextActions).toContain("Inspect the other failed attempts in diagnostics");
    expect(failure.nextActions.join(" ")).not.toMatch(/retry/i);
  });
});
