import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import {
  type ControlRunSummary,
  RawContextReceipt,
  RunTelemetry,
  SCHEMA_VERSION,
} from "@claudexor/schema";
import { summarizeRun } from "./run-projection.js";
import type { DaemonRunRecord } from "./run-record.js";

/**
 * #118/#413: the run summary carries what each route was handed for web and
 * file access, and the scope of the web evidence, projected from the engine's
 * telemetry without re-deriving anything.
 */
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const offWeb = {
  required: false,
  policy: "off",
  effective_mode: "off",
  attempted: false,
  satisfied: false,
  status: "none",
};

function summary(
  telemetry: Record<string, unknown> | null,
  params?: Record<string, unknown>,
): ControlRunSummary {
  const runDir = mkdtempSync(join(tmpdir(), "claudexor-route-controls-projection-"));
  roots.push(runDir);
  mkdirSync(join(runDir, "final"));
  if (telemetry) {
    const parsed = RunTelemetry.parse({
      schema_version: SCHEMA_VERSION,
      run_id: "run-rc",
      task_id: "task-rc",
      mode: "agent",
      requested_access: "readonly",
      effective_access: "readonly",
      external_context_policy: "off",
      effective_web_mode: "off",
      web: offWeb,
      generated_at: "2026-11-01T00:00:00.000Z",
      ...telemetry,
    });
    writeFileSync(join(runDir, "final", "telemetry.yaml"), stringifyYaml(parsed));
  }
  const record: DaemonRunRecord = {
    id: "job-rc",
    runId: "run-rc",
    taskId: "task-rc",
    state: "succeeded",
    runDir,
    params: { mode: "agent", prompt: "audit", access: "readonly", ...params },
  };
  return summarizeRun(record);
}

const codex = {
  web_mechanism: "native",
  access: "readonly",
  native_access: "sandbox=read-only approvalPolicy=never approvalsReviewer=auto_review",
  access_mechanism: "fs_sandbox",
};
const claude = {
  web_mechanism: "tools",
  access: "readonly",
  native_access: "--permission-mode plan",
  access_mechanism: "tool_allowlist",
};

describe("route controls and web scope on the run summary", () => {
  it("projects each distinct route once, with the applied HOME fact only where recorded", () => {
    const s = summary({
      attempts: [
        {
          attempt_id: "a01",
          harness_id: "codex",
          web: offWeb,
          route_controls: codex,
          native_session_started: true,
          harness_home_isolated: false,
        },
        {
          attempt_id: "a02",
          harness_id: "codex",
          web: offWeb,
          route_controls: codex,
          native_session_started: true,
          harness_home_isolated: false,
        },
        {
          attempt_id: "a03",
          harness_id: "claude",
          web: offWeb,
          route_controls: claude,
          native_session_started: true,
        },
      ],
    });
    expect(s.routeControls).toEqual([
      {
        harnessId: "codex",
        webMode: "off",
        webMechanism: "native",
        browser: false,
        access: "readonly",
        nativeAccess: codex.native_access,
        accessMechanism: "fs_sandbox",
        nativeSessionStarted: true,
        homeScoped: false,
        browserStartup: null,
      },
      {
        harnessId: "claude",
        webMode: "off",
        webMechanism: "tools",
        browser: false,
        access: "readonly",
        nativeAccess: "--permission-mode plan",
        accessMechanism: "tool_allowlist",
        nativeSessionStarted: true,
        homeScoped: null,
        browserStartup: null,
      },
    ]);
    expect(s.webEvidence.observation).toEqual({ evidence: "tool_calls", network: "not_measured" });
  });

  it("projects the selected Browser's reported startup, and nothing for a route that reported none", () => {
    const browser = (startup?: Record<string, unknown>) => ({
      requested: true,
      server_name: "browser",
      ...(startup ? { startup } : {}),
    });
    const s = summary({
      attempts: [
        {
          attempt_id: "a01",
          harness_id: "codex",
          web: offWeb,
          route_controls: codex,
          native_session_started: true,
          browser: browser({ status: "failed", waited_ms: 812, error: "spawn ENOENT" }),
        },
        {
          attempt_id: "a02",
          harness_id: "codex",
          web: offWeb,
          route_controls: codex,
          native_session_started: true,
          browser: browser({ status: "ready", waited_ms: 2_140 }),
        },
        {
          attempt_id: "a03",
          harness_id: "codex",
          web: offWeb,
          route_controls: codex,
          native_session_started: false,
          browser: browser(),
        },
      ],
    });
    expect(s.routeControls.map((route) => [route.browser, route.browserStartup])).toEqual([
      [true, { status: "failed", waitedMs: 812, error: "spawn ENOENT" }],
      [true, { status: "ready", waitedMs: 2_140, error: null }],
      // Handed to the route but never reported: prepared settings are not a connection.
      [true, null],
    ]);
  });

  it("keeps a route that was only prepared distinct from one whose native session started", () => {
    const s = summary({
      attempts: [
        {
          attempt_id: "a01",
          harness_id: "codex",
          web: offWeb,
          route_controls: codex,
          native_session_started: false,
        },
        {
          attempt_id: "a02",
          harness_id: "codex",
          web: offWeb,
          route_controls: codex,
          native_session_started: true,
        },
      ],
    });
    expect(s.routeControls.map((route) => route.nativeSessionStarted)).toEqual([false, true]);
  });

  it("projects retrieval strength, so a dispatched search is not presented as verified", () => {
    const searched = {
      ...offWeb,
      policy: "auto",
      effective_mode: "cached",
      attempted: true,
      satisfied: true,
      status: "satisfied",
      verification: "dispatched",
      tool: "web_search",
    };
    const s = summary({
      external_context_policy: "auto",
      effective_web_mode: "cached",
      web: searched,
    });
    expect(s.webEvidence).toMatchObject({
      status: "satisfied",
      verification: "dispatched",
      verifiedContent: null,
    });
  });

  it("projects what a verified result showed, so a search never reads as a fetched page", () => {
    for (const content of ["search_results", "page"] as const) {
      const s = summary({
        external_context_policy: "live",
        effective_web_mode: "live",
        web: {
          ...offWeb,
          policy: "live",
          effective_mode: "live",
          attempted: true,
          satisfied: true,
          status: "satisfied",
          verification: "verified",
          verified_content: content,
          tool: content === "page" ? "WebFetch" : "WebSearch",
        },
      });
      expect(s.webEvidence).toMatchObject({ verification: "verified", verifiedContent: content });
    }
  });

  it("keeps legacy runs honest: no route facts are invented, unknown stays unknown", () => {
    const legacy = summary({ attempts: [{ attempt_id: "a01", harness_id: "codex", web: offWeb }] });
    expect(legacy.routeControls).toEqual([]);
    const none = summary(null);
    expect(none.routeControls).toEqual([]);
    expect(none.webEvidence.available).toBe(false);
    expect(none.webEvidence.observation).toBeNull();
    expect(none.webEvidence.verification).toBe("none");
    expect(none.webEvidence.verifiedContent).toBeNull();
    // A record from before the content kind existed says nothing about it.
    expect(summary({ web: { ...offWeb, verification: "verified" } }).webEvidence).toMatchObject({
      verification: "verified",
      verifiedContent: null,
    });
  });
});

it.each([true, false, null] as const)(
  "carries the deciding handoff through the public run summary (%s)",
  (fallback) => {
    const native =
      fallback === null
        ? null
        : {
            submitted: fallback ? "alternate" : "requested",
            observed: fallback ? null : "Requested display label",
            model_fallback: fallback,
          };
    const result = summary(
      {
        final_attempt_id: "a02",
        attempts: [
          { attempt_id: "a01", harness_id: "codex", web: offWeb, observed_model: "earlier" },
          {
            attempt_id: "a02",
            harness_id: "codex",
            web: offWeb,
            observed_model: "earlier native try",
            last_native_model: native,
          },
        ],
      },
      { primaryHarness: "codex", model: "requested" },
    );
    expect(result.route).toMatchObject({
      requestedModel: "requested",
      harnessId: "codex",
      adapterHandoff: native !== null,
      submittedModel: native?.submitted ?? null,
      modelFallback: fallback,
      observedModel: native?.observed ?? null,
      verified: fallback === false,
    });
  },
);

describe("the run summary projects the final attempt's raw request size (#147)", () => {
  const receipt = (model: string, estimated: number) =>
    RawContextReceipt.parse({
      model,
      estimated_request_tokens: estimated,
      budget: {
        estimator: "chars_div_4",
        basis: "model_context_window",
        model,
        context_window: 200_000,
        output_allowance_tokens: 16_384,
        framing_tokens: 2_000,
        selection_limit_tokens: 181_616,
        estimated_packet_tokens: estimated - 2_000,
        omitted_for_budget: 3,
        mandatory_paths: ["AGENTS.md"],
      },
    });

  /** A finished run whose telemetry names `finalAttempt` and carries `attempts`. */
  function run(attempts: Array<{ id: string; rawContext?: unknown }>, finalAttempt: string | null) {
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
    return summary(
      {
        requested_access: "workspace_write",
        effective_access: "workspace_write",
        external_context_policy: "auto",
        effective_web_mode: "auto",
        web,
        final_attempt_id: finalAttempt,
        attempts: attempts.map((attempt) => ({
          attempt_id: attempt.id,
          harness_id: "openrouter",
          web,
          ...(attempt.rawContext ? { raw_context: attempt.rawContext } : {}),
        })),
      },
      { prompt: "edit", access: undefined },
    );
  }
  it("projects the receipt of the attempt that produced the result, typed", () => {
    const winner = receipt("vendor/big", 182_000);
    const summary = run(
      [
        { id: "a01", rawContext: receipt("vendor/other", 90_000) },
        { id: "a02", rawContext: winner },
        { id: "a03", rawContext: receipt("vendor/later", 50_000) },
      ],
      "a02",
    );
    expect(summary.rawContext).toEqual(winner);
  });

  it("never borrows another attempt's receipt, and stays null without one", () => {
    expect(
      run([{ id: "a01", rawContext: receipt("vendor/big", 5_000) }, { id: "a02" }], "a02"),
    ).toMatchObject({ rawContext: null });
    expect(run([{ id: "a01", rawContext: receipt("vendor/big", 5_000) }], null)).toMatchObject({
      rawContext: null,
    });
    // Telemetry written before the field existed projects null as well.
    expect(run([{ id: "a01" }], "a01")).toMatchObject({ rawContext: null });
  });
});
