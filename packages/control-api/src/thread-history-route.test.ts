import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunTelemetry, SCHEMA_VERSION } from "@claudexor/schema";
import { controlRoute } from "./run-card-facts.js";
import { projectHistoryRun } from "./thread-history-run.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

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

// A fictional Auto run: the router ranked codex first, codex failed before
// reporting a model, claude answered. The reopened thread turn must say so.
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
  final_attempt_id: "a02",
  routing_rationale: {
    goal: "auto",
    paid_fallback: "never",
    order: ["codex", "claude"],
    dropped: [],
    reason: "subscription_entitlement_first",
    entries: [],
  },
  attempts: [
    {
      attempt_id: "a01",
      harness_id: "codex",
      web,
      observed_model: null,
      last_native_model: { submitted: "codex-model", observed: null, model_fallback: false },
    },
    {
      attempt_id: "a02",
      harness_id: "claude",
      fallback_from_harness: "codex",
      web,
      observed_model: "claude-reported",
      last_native_model: {
        submitted: "claude-model",
        observed: "claude-reported",
        model_fallback: false,
      },
    },
  ],
  generated_at: "2026-11-30T10:00:00.000Z",
});

function record() {
  const runDir = mkdtempSync(join(tmpdir(), "cx-history-route-"));
  roots.push(runDir);
  mkdirSync(join(runDir, "final"));
  writeFileSync(join(runDir, "final/telemetry.yaml"), JSON.stringify(telemetry));
  return {
    id: "job-1",
    runId: "run-1",
    taskId: "task-1",
    runDir,
    state: "succeeded",
    params: { mode: "ask", scope: { kind: "none" } },
  };
}

describe("a reopened thread turn carries the run detail's route receipt", () => {
  it("projects the same deciding-try route, Auto fallback included", () => {
    const rec = record();
    const row = projectHistoryRun(rec as never, {
      waitingOnUser: false,
      asyncQuestionsOnly: false,
      operator: null,
      childRunIds: [],
    });
    expect(row.run.route).toEqual(controlRoute(telemetry, rec.params));
    expect(row.run.route).toMatchObject({
      harnessId: "claude",
      harnessFallback: true,
      fallbackFromHarness: "codex",
      observedModel: "claude-reported",
      verified: true,
    });
  });
});
