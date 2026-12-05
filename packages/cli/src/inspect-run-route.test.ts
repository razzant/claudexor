import { describe, expect, it } from "vitest";
import { RunFailure, RunTelemetry, SCHEMA_VERSION, type ControlRouteInfo } from "@claudexor/schema";
import { inspectRouteLines, inspectRunRoute } from "./inspect-run-route.js";

const web = {
  required: false,
  policy: "auto",
  effective_mode: "auto",
  attempted: false,
  satisfied: false,
  status: "none",
  tool: null,
  target: null,
  error_summary: null,
};

// A fictional failed Ask: the failure names its only attempt, which reached the
// adapter with an engine fallback model the live catalog proved different.
const telemetry = RunTelemetry.parse({
  schema_version: SCHEMA_VERSION,
  run_id: "run-1",
  task_id: "task-1",
  mode: "ask",
  requested_access: "readonly",
  effective_access: "readonly",
  external_context_policy: "auto",
  effective_web_mode: "auto",
  web,
  attempts: [
    {
      attempt_id: "a01",
      harness_id: "claude",
      web,
      observed_model: "earlier-try",
      last_native_model: {
        submitted: "reserve",
        observed: "reserve-reported",
        model_fallback: true,
        fallback_from: "chosen",
      },
    },
  ],
  generated_at: "2026-11-30T10:00:00.000Z",
});
const failure = RunFailure.parse({
  category: "harness_error",
  harnessId: "claude",
  attemptId: "a01",
  safeMessage: "fixture failure",
});

describe("claudexor inspect route receipt", () => {
  it("shows the receipt returned by the daemon lookup verbatim", () => {
    const daemonRoute: ControlRouteInfo = {
      requestedHarness: "codex",
      requestedModel: "chosen",
      adapterHandoff: true,
      submittedModel: "reserve",
      harnessFallback: true,
      fallbackFromHarness: "codex",
      modelFallback: true,
      fallbackFromModel: "chosen",
      observedModel: "reserve-reported",
      harnessId: "claude",
      verified: true,
    };
    const result = inspectRunRoute({ telemetry, failure, daemonRoute });
    expect(result).toEqual({ route: daemonRoute, routeSource: "daemon" });
    expect(inspectRouteLines(result)).toEqual([
      "route: requested codex/chosen; adapter claude/reserve; reported reserve-reported (fallback harness from codex; fallback model from chosen)",
    ]);
  });

  it("projects the local deciding try offline and keeps the original request unknown", () => {
    const result = inspectRunRoute({ telemetry, failure });
    expect(result.routeSource).toBe("run_dir");
    expect(result.route).toMatchObject({
      requestedHarness: null,
      requestedModel: null,
      harnessFallback: null,
      fallbackFromHarness: null,
      // The failure-named deciding try's own facts, never the first-wins label.
      harnessId: "claude",
      adapterHandoff: true,
      submittedModel: "reserve",
      modelFallback: true,
      fallbackFromModel: "chosen",
      observedModel: "reserve-reported",
      verified: true,
    });
    expect(inspectRouteLines(result)[0]).toMatch(
      /^route: requested unknown \(run directory; no daemon receipt\); adapter claude\/reserve; reported reserve-reported \(fallback model from chosen\)$/,
    );
  });

  it("reads the deciding handoff from disk rather than credit an earlier model from an old daemon", () => {
    const local = RunTelemetry.parse({
      ...telemetry,
      attempts: telemetry.attempts.map((a) => ({
        ...a,
        fallback_from_harness: "previous-lane",
      })),
    });
    const old = {
      requestedModel: "original",
      harnessId: "wrong-lane",
      observedModel: "earlier",
      verified: true,
    };
    const result = inspectRunRoute({ telemetry: local, failure, daemonRoute: old });
    expect(result).toMatchObject({
      routeSource: "run_dir",
      requestSource: "daemon",
      route: {
        requestedModel: "original",
        harnessId: "claude",
        observedModel: "reserve-reported",
        harnessFallback: true,
        fallbackFromHarness: "previous-lane",
      },
    });
    const offline = inspectRunRoute({ telemetry: local, failure });
    expect(offline.route).toMatchObject({
      requestedHarness: null,
      requestedModel: null,
      harnessFallback: true,
      fallbackFromHarness: "previous-lane",
    });
  });

  it("a local run without telemetry has no route line", () => {
    const result = inspectRunRoute({ telemetry: null, failure: null });
    expect(result).toEqual({ route: null, routeSource: "run_dir" });
    expect(inspectRouteLines(result)).toEqual([]);
  });

  it("without local telemetry, a legacy daemon receipt preserves only the original model", () => {
    const result = inspectRunRoute({
      telemetry: null,
      failure: null,
      daemonRoute: {
        requestedModel: "original",
        harnessId: "wrong-lane",
        observedModel: "earlier",
        verified: true,
      },
    });
    expect(result).toEqual({
      routeSource: "daemon",
      route: { requestedModel: "original", harnessId: null, observedModel: null, verified: false },
    });
  });
});
