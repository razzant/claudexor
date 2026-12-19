import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import type { HarnessAdapter } from "@claudexor/core";
import { Orchestrator, type RunInput } from "@claudexor/orchestrator";
import {
  ConformanceReport,
  HarnessManifest,
  McpRunHandleResult,
  RunEvent,
} from "@claudexor/schema";
import { detailFor } from "../../control-api/src/run-projection.js";
import { mcpRunForReader } from "../../mcp-server/src/run-result-format.js";
import { projectRecoveryRunDetail } from "./mcp-run-projections.js";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function harness(id: string, reply: string, merged: string, narration: string): HarnessAdapter {
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: id === "reader-one" ? "cursor" : "anthropic",
        capabilities: {
          plan: true,
          synthesize: true,
          read_files: true,
          work_report_transport: "validated",
        },
        access_profiles_supported: ["readonly"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["explain", "audit", "plan", "synthesize"],
      });
    },
    async *run(spec) {
      const base = { session_id: spec.session_id, ts: new Date().toISOString() };
      yield { ...base, type: "started", credential_route: "vendor_native" };
      yield { ...base, type: "message", text: narration };
      const text = spec.intent === "synthesize" ? merged : reply;
      yield { ...base, type: "message", text, payload: { delta: true } };
      yield { ...base, type: "message", text, final: true };
      yield { ...base, type: "completed" };
    },
  };
}

async function readOnlyRun(input: Partial<RunInput>) {
  const repo = mkdtempSync(join(tmpdir(), "readonly-exact-"));
  roots.push(repo);
  // Build fake credentials only at runtime; never store a secret-shaped literal.
  const secret = ["sk", "a".repeat(24)].join("-");
  const reply = `Keep this answer: ${secret} and ${secret}.`;
  const merged = `Merged answer: ${secret} and ${secret}.`;
  const adapters = ["reader-one", "reader-two"].map((id) =>
    harness(id, reply, merged, `Discarded narration: ${secret} ${secret} ${secret}`),
  );
  const prompt = "Explain the proposed approach.";
  const result = await new Orchestrator({
    registry: new Map(adapters.map((adapter) => [adapter.id, adapter])),
    reviewers: [],
  }).run({
    repoRoot: repo,
    prompt,
    harnesses: adapters.map((adapter) => adapter.id),
    mode: "ask",
    ...input,
  });
  expect(result.lifecycle, result.summary).toBe("succeeded");
  const store = new ArtifactStore(repo);
  const workProduct = store.readYaml(join(result.runDir, "final/work_product.yaml")) as {
    meta: Record<string, unknown>;
    producer_attempt_id: string;
  };
  const kind = input.mode === "plan" ? "plan" : input.deepScan ? "report" : "answer";
  const path = `final/${kind}.md`;
  const output = readFileSync(join(result.runDir, path), "utf8");
  const summary = readFileSync(join(result.runDir, "final/summary.md"), "utf8");
  const detail = detailFor({
    id: "job-reader",
    runId: result.runId,
    taskId: result.taskId,
    state: result.lifecycle,
    runDir: result.runDir,
    params: { prompt, ...input },
  });
  expect(detail.primaryOutput).toMatchObject({ kind, path, text: output });
  const events = readFileSync(join(result.runDir, "events.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => RunEvent.parse(JSON.parse(line)));
  return { result, output, summary, workProduct, detail, events, reply, merged };
}

describe("read-only answers stay exact from raw events through artifacts to MCP (INV-146)", () => {
  it.each([
    { input: { mode: "ask" }, producer: "a01" },
    { input: { mode: "plan" }, producer: "p01" },
    { input: { mode: "ask", deepScan: true, n: 1 }, producer: "a01" },
    { input: { mode: "ask", deepScan: true, n: 2 }, producer: "synth" },
    { input: { mode: "plan", council: true, n: 2 }, producer: "p03" },
  ] as const)(
    "keeps the selected credential-shaped answer exactly for $input",
    async ({ input, producer }) => {
      const run = await readOnlyRun(input);
      expect(run.workProduct.producer_attempt_id).toBe(producer);
      const answer = producer === "synth" || producer === "p03" ? run.merged : run.reply;
      const finals = run.events.filter(
        ({ type, payload }) =>
          type === "harness.event" &&
          payload["type"] === "message" &&
          payload["attempt_id"] === producer &&
          payload["final"] === true,
      );
      expect(finals.map(({ payload }) => payload["text"])).toEqual([answer]);
      expect(run.output.split(answer)).toHaveLength(2);
      expect(run.output).not.toContain("Discarded narration");
      expect(run.output).not.toContain("[redacted]");
      expect(run.workProduct.meta["secret_like"]).toBeUndefined();
      expect(run.summary).not.toContain("Secret-like strings:");
      for (const mode of ["__run_result", "__run_status"]) {
        const handle = projectRecoveryRunDetail(mode, run.result.runId, run.detail);
        const projected = McpRunHandleResult.parse(mcpRunForReader(handle));
        expect(handle["secretLike"]).toBeNull();
        expect(projected.secretLike).toBeNull();
        expect(projected.summary).toBe(mode === "__run_result" ? run.output.trim() : run.summary);
      }
    },
  );
});
