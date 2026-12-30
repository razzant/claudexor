import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createClaudeParser } from "../../harness-claude/src/parse.js";
import { repoHash } from "@claudexor/config";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { BudgetLedger } from "@claudexor/budget";
import { EventLog, lastSeqInFile } from "@claudexor/event-log";

const shellGate = (command: string) => ({
  program: "sh",
  args: ["-c", command],
  envAllowlist: [] as string[],
});

import type { DoctorSpec, HarnessAdapter } from "@claudexor/core";
import { interactionChannelFromSpec, runCapture, spawnProcess } from "@claudexor/core";
import { createFakeHarness } from "@claudexor/harness-fake";
import type {
  AccessProfile,
  HarnessEvent,
  HarnessRunSpec,
  InteractionAnswerSet,
  InteractionQuestion,
  ProviderFamily,
  QuotaSnapshot,
  TaskContract,
} from "@claudexor/schema";
import {
  ConformanceReport,
  DecisionRecord,
  HarnessManifest,
  RunFailure,
  WorkProduct,
  RunFacts,
  RouteFallbackPayload,
  RunTelemetry,
  makeOutcomeFacts,
} from "@claudexor/schema";
import { controlRoute } from "../../control-api/src/run-card-facts.js";
import { hashJson, noProjectRepoRoot, projectRuntimeDir, sha256 } from "@claudexor/util";
import { readContinuationEvidence, readRevertAnchor } from "@claudexor/workspace";
import type { ReviewCandidateResult, ReviewerSpec } from "@claudexor/review";
import { Orchestrator } from "./orchestrator.js";
import type { OrchestratorResult, RunInput } from "./orchestrator.js";
import { DelegationBudgetAuthority } from "./delegationBudgetAuthority.js";
import { buildRevisePrompt } from "./revisePrompt.js";
import { rmSync as __rmSyncReap } from "node:fs";
import { afterAll as __afterAllReap } from "vitest";

// W-h: reap every temp dir this suite creates so the gate stops leaking tmpdirs.
const __reapDirs: string[] = [];
function reapMk(...args: Parameters<typeof mkdtempSync>): string {
  const dir = mkdtempSync(...args);
  __reapDirs.push(dir);
  return dir;
}
__afterAllReap(() => {
  for (const dir of __reapDirs.splice(0)) __rmSyncReap(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

/**
 * Project a run's D8 axes (lifecycle + facts) back to the LEGACY status word
 * these assertions were written against — the v8-design mapping table applied
 * mechanically. Keeps the existing behavioral coverage intact while the run
 * result speaks the axes vocabulary. New tests should assert `.facts` directly.
 */
function legacyOutcome(r: OrchestratorResult): string {
  const f = r.facts;
  if (r.lifecycle === "cancelled") return "cancelled";
  if (r.lifecycle === "interrupted") return "interrupted_unknown";
  if (r.lifecycle === "failed") {
    const byReason: Record<string, string> = {
      budget_exhausted: "exhausted",
      budget_overshoot: "exhausted_overshoot",
      cost_unverifiable: "cost_unverifiable",
      not_converged: "not_converged",
      stuck_no_progress: "stuck_no_progress",
    };
    return f.reason && byReason[f.reason] ? byReason[f.reason] : "failed";
  }
  // succeeded lifecycle: only a needs-decision block (review blocked / checks
  // failed) is distinct; every other clean succeeded terminal (verified
  // success, empty-diff no_op, or a not-verified read-only/plan run) reads as
  // the legacy "success" these behavioral assertions were written against.
  // Tests that must distinguish no_changes / not-verified assert `.facts`.
  if (f.review === "blocked" || f.checks === "failed") return "blocked";
  return "success";
}

function readRunTelemetry(repo: string, result: OrchestratorResult): RunTelemetry {
  return RunTelemetry.parse(
    new ArtifactStore(repo).readYaml(join(result.runDir, "final/telemetry.yaml")),
  );
}

function readRunFacts(repo: string, result: OrchestratorResult): RunFacts {
  return RunFacts.parse(
    new ArtifactStore(repo).readYaml(join(result.runDir, "final", "run_facts.yaml")),
  );
}

async function commitFixture(repo: string, path: string, message: string) {
  const added = await runCapture("git", ["-C", repo, "add", path]);
  expect(added.code, added.stderr).toBe(0);
  const committed = await runCapture("git", [
    "-C",
    repo,
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "user.name=Test",
    "commit",
    "-m",
    message,
  ]);
  expect(committed.code, committed.stderr).toBe(0);
}

async function initRepo(): Promise<string> {
  const repo = reapMk(join(tmpdir(), "claudexor-orch-"));
  const init = await runCapture("git", ["-C", repo, "init", "-b", "main"]);
  expect(init.code, init.stderr).toBe(0);
  writeFileSync(join(repo, "README.md"), "# repo\n");
  await commitFixture(repo, "-A", "init");
  return repo;
}

/** Authorize an explicitly requested Full fixture without touching real trust state. */
function grantFullAccess(repo: string): void {
  const configDir = process.env.CLAUDEXOR_CONFIG_DIR;
  if (!configDir) throw new Error("test requires a scoped CLAUDEXOR_CONFIG_DIR");
  mkdirSync(join(configDir, "trust"), { recursive: true });
  writeFileSync(join(configDir, "trust", `${repoHash(repo)}.yaml`), "allow_full_access: true\n");
}

function setAccessDefault(repo: string, access: AccessProfile): void {
  const configDir = process.env.CLAUDEXOR_CONFIG_DIR;
  if (!configDir) throw new Error("test requires a scoped CLAUDEXOR_CONFIG_DIR");
  mkdirSync(join(configDir, "trust"), { recursive: true });
  writeFileSync(
    join(configDir, "trust", `${repoHash(repo)}.yaml`),
    `access_default: ${access}\nallow_full_access: false\n`,
  );
}

function treeContainsBytes(root: string, needle: string): boolean {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (treeContainsBytes(path, needle)) return true;
    } else if (entry.isFile() && readFileSync(path).includes(needle)) {
      return true;
    }
  }
  return false;
}

function gitObjectStoreContains(repo: string, needle: string): boolean {
  const rows = execFileSync(
    "git",
    ["-C", repo, "cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)"],
    { encoding: "utf8" },
  );
  for (const row of rows.trim().split("\n")) {
    const [sha, type] = row.split(" ");
    if (type === "blob" && sha) {
      const bytes = execFileSync("git", ["-C", repo, "cat-file", "blob", sha]);
      if (bytes.includes(needle)) {
        return true;
      }
    }
  }
  return false;
}

function cleanReviewer(id: string, family: ProviderFamily): ReviewerSpec {
  const adapter: HarnessAdapter = {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: family,
        capabilities: { review: true, read_files: true },
      });
    },
    async doctor() {
      return ConformanceReport.parse({ harness_id: id, status: "ok", enabled_intents: ["review"] });
    },
    async *run(spec) {
      const ts = new Date().toISOString();
      yield {
        type: "started",
        session_id: spec.session_id,
        ts,
        observed_model: `${id}-model`,
        credential_route: "managed_api_key",
      };
      yield { type: "message", session_id: spec.session_id, ts, text: "```json\n[]\n```" };
      yield {
        type: "usage",
        session_id: spec.session_id,
        ts,
        credential_route: "managed_api_key",
        usage: { cost_usd: 0.001 },
      };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  };
  return { adapter, providerFamily: family };
}

function firstCandidateNeedsHumanReviewer(id: string, family: ProviderFamily): ReviewerSpec {
  let calls = 0;
  const reviewer = cleanReviewer(id, family);
  return {
    providerFamily: family,
    adapter: {
      ...reviewer.adapter,
      async *run(spec) {
        calls += 1;
        const ts = new Date().toISOString();
        const findings =
          calls === 1
            ? [
                {
                  severity: "NEEDS_HUMAN",
                  category: "spec_gap",
                  claim: "Only the first candidate needs an operator decision.",
                  evidence: { files: [] },
                  proposed_fix: "Choose the clean alternative.",
                },
              ]
            : [];
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          observed_model: `${id}-model`,
          credential_route: "managed_api_key",
        } as never;
        yield {
          type: "message",
          session_id: spec.session_id,
          ts,
          text: `\`\`\`json\n${JSON.stringify(findings)}\n\`\`\``,
        } as never;
        yield { type: "completed", session_id: spec.session_id, ts } as never;
      },
    },
  };
}

function cleanReviewerWithSideEffect(
  id: string,
  family: ProviderFamily,
  sideEffect: () => void,
): ReviewerSpec {
  const reviewer = cleanReviewer(id, family);
  const run = reviewer.adapter.run.bind(reviewer.adapter);
  const adapter: HarnessAdapter = {
    ...reviewer.adapter,
    async *run(spec) {
      sideEffect();
      yield* run(spec);
    },
  };
  return { adapter, providerFamily: family };
}

/** Run a block with CLAUDEXOR_CONFIG_DIR pointed at a fresh empty dir, so the
 * developer's real ~/.claudexor config can never leak into fixtures. */
async function withScopedConfigDir<T>(fn: (configDir: string) => Promise<T>): Promise<T> {
  const configDir = reapMk(join(tmpdir(), "claudexor-test-config-"));
  const prev = process.env.CLAUDEXOR_CONFIG_DIR;
  process.env.CLAUDEXOR_CONFIG_DIR = configDir;
  try {
    return await fn(configDir);
  } finally {
    if (prev === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = prev;
  }
}

/** A non-fake adapter that behaves like fake-success (for default-harness resolution). */
function realLikeAdapter(id: string, family: ProviderFamily = "openai"): HarnessAdapter {
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: family,
        capabilities: {
          read_files: true,
          implement: true,
          review: true,
          // Manifest truth source for strict model-truth tests: explicit "model-x"
          // requests validate; anything else gets a typed refusal. The
          // *-cheap-model / *-review ids serve the reviewer-override tests.
          known_models: [
            "model-x",
            "model-y",
            "o-cheap-model",
            "a-cheap-model",
            "o-review",
            "a-review",
          ],
        },
        access_profiles_supported: ["readonly", "workspace_write"],
      });
    },
    async probeCredentialProfile(profile) {
      return {
        profile_id: profile.profile_id,
        harness_id: id,
        availability: "available",
        verification: "passed",
        verification_source: "local_store",
        detail: "fixture profile verified",
        last_verified_at: new Date().toISOString(),
      };
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["implement", "review"],
      });
    },
    async *run(spec) {
      const ts = new Date().toISOString();
      yield {
        type: "started",
        session_id: spec.session_id,
        ts,
        credential_route: "managed_api_key",
      };
      yield {
        type: "usage",
        session_id: spec.session_id,
        ts,
        credential_route: "managed_api_key",
        usage: { cost_usd: 0.01 },
      };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  };
}

/** An implementer that writes a REAL file, so the candidate has a non-empty diff
 * and the reviewer panel actually runs (empty-diff candidates skip paid review). */
function diffImplementer(
  id: string,
  family: ProviderFamily = "local",
  browserTool = false,
): HarnessAdapter {
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: family,
        // Implement-only: it must NOT also qualify as a reviewer (else it would
        // review its own candidate and crowd out a real cross-family reviewer).
        capabilities: { implement: true, browser_tool: browserTool },
        access_profiles_supported: ["workspace_write", "full"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["implement"],
      });
    },
    async probeCredentialProfile(profile) {
      return {
        profile_id: profile.profile_id,
        harness_id: id,
        availability: "available",
        verification: "passed",
        verification_source: "local_store",
        detail: "fixture profile verified",
        last_verified_at: new Date().toISOString(),
      };
    },
    async *run(spec) {
      const ts = new Date().toISOString();
      yield {
        type: "started",
        session_id: spec.session_id,
        ts,
        observed_model: `${id}-model`,
        credential_route: "managed_api_key",
      };
      writeFileSync(join(spec.cwd, "CHANGED.txt"), "real change\n");
      yield { type: "message", session_id: spec.session_id, ts, text: "Implemented." };
      yield {
        type: "usage",
        session_id: spec.session_id,
        ts,
        credential_route: "managed_api_key",
        usage: { input_tokens: 100, output_tokens: 50, cost_usd: 0.01 },
      };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  };
}

function nativeEstimatedImplementer(id: string): HarnessAdapter {
  const base = diffImplementer(id);
  return {
    ...base,
    async *run(spec) {
      for await (const event of base.run(spec)) {
        yield {
          ...event,
          credential_route: "vendor_native" as const,
          ...(event.usage ? { usage: { ...event.usage, estimated: true } } : {}),
        };
      }
    },
  };
}

function expectFailedPatch(runDir: string, attemptId: string) {
  const events = readRunEvents(runDir);
  const completion = events.find(
    (e) => e.type === "harness.completed" && e.payload.attempt_id === attemptId,
  );
  expect(completion?.payload).toMatchObject({
    status: "failed",
    error: expect.stringContaining("patch.diff"),
  });
  return events;
}

function blockAttemptPatchPersistence(repo: string, attemptId: string): void {
  const runsDir = join(projectRuntimeDir(repo), "runs");
  const runId = readdirSync(runsDir)[0];
  if (!runId) throw new Error("fixture run directory was not created");
  mkdirSync(join(runsDir, runId, "attempts", attemptId, "patch.diff"), { recursive: true });
}

function mixedRoutePersistenceAdapter(
  id: string,
  repo: string,
  block: (call: number, intent: string) => string | null,
): HarnessAdapter {
  const base = diffImplementer(id);
  let calls = 0;
  return {
    ...base,
    async *run(spec) {
      calls += 1;
      const ts = new Date().toISOString();
      yield {
        type: "started",
        session_id: spec.session_id,
        ts,
        credential_route: "vendor_native",
      };
      writeFileSync(join(spec.cwd, "CHANGED.txt"), `change from ${spec.intent}\n`);
      yield { type: "message", session_id: spec.session_id, ts, text: "Implemented." };
      yield {
        type: "usage",
        session_id: spec.session_id,
        ts,
        credential_route: "vendor_native",
        usage: { cost_usd: 0.75, estimated: true },
      };
      yield {
        type: "usage",
        session_id: spec.session_id,
        ts,
        credential_route: "managed_api_key",
        usage: { cost_usd: 0.25 },
      };
      const blockedAttempt = block(calls, spec.intent);
      if (blockedAttempt) blockAttemptPatchPersistence(repo, blockedAttempt);
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  };
}

function expectBudgetSplit(runDir: string, cash: number, valuation: number): void {
  const events = readFileSync(join(runDir, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          type: string;
          payload: { cash_spend_usd?: number; valuation_usd?: number };
        },
    );
  const cashEvents = events.filter(
    (event) => event.type === "budget.cash" && typeof event.payload.cash_spend_usd === "number",
  );
  expect(
    cashEvents.some(
      (event) =>
        (event.payload.cash_spend_usd ?? Number.NaN) >= cash &&
        (event.payload.cash_spend_usd ?? Number.NaN) < cash + 0.01 &&
        Math.abs((event.payload.valuation_usd ?? Number.NaN) - valuation) < 0.000_001,
    ),
    JSON.stringify(events.filter((event) => event.type.startsWith("budget."))),
  ).toBe(true);
}

function rawPatchImplementer(
  id: string,
  observeAccess?: (access: AccessProfile) => void,
  newLine = "# raw implemented",
): HarnessAdapter {
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "remote_api",
        provider_family: "openai",
        capabilities: {
          implement: true,
          implementation_transport: "git_patch_envelope",
        },
        access_profiles_supported: ["readonly"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["implement"],
      });
    },
    async *run(spec) {
      observeAccess?.(spec.access);
      const context = spec.raw_context_packet;
      if (!context) throw new Error("missing raw context packet");
      const readme = context.readable_files.find((file) => file.path === "README.md");
      if (!readme) throw new Error("README.md missing from raw context packet");
      const patch = [
        "diff --git a/README.md b/README.md",
        "--- a/README.md",
        "+++ b/README.md",
        "@@ -1 +1 @@",
        "-# repo",
        `+${newLine}`,
        "",
      ].join("\n");
      const ts = new Date().toISOString();
      yield { type: "started", session_id: spec.session_id, ts };
      yield {
        type: "patch_produced",
        session_id: spec.session_id,
        ts,
        patch_envelope: {
          schema_version: 1,
          context_packet_hash: context.packet_hash,
          base_tree_sha: context.base_tree_sha,
          patch,
          patch_hash: sha256(patch),
          touched_paths: [{ path: "README.md", expected_blob_oid: readme.blob_oid }],
        },
      };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  };
}

function localImplementer(
  id: string,
  family: ProviderFamily = "openai",
): Pick<HarnessAdapter, "id" | "discover" | "doctor"> {
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: family,
        capabilities: { implement: true },
        access_profiles_supported: ["workspace_write"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["implement"],
      });
    },
  };
}

function transientThenDiffImplementer(id: string): {
  adapter: HarnessAdapter;
  calls: () => number;
} {
  let calls = 0;
  return {
    calls: () => calls,
    adapter: {
      ...localImplementer(id),
      async *run(spec) {
        calls += 1;
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        if (calls === 1) {
          yield {
            type: "error",
            session_id: spec.session_id,
            ts,
            error: "network dropped",
            transient: { kind: "network", retry_delay_ms: 0 },
          };
          yield { type: "completed", session_id: spec.session_id, ts };
          return;
        }
        writeFileSync(join(spec.cwd, "RECOVERED.txt"), "ok\n");
        yield { type: "message", session_id: spec.session_id, ts, text: "Recovered." };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    },
  };
}

/** An implementer that discloses a typed vendor auth failure then errors with
 * no deliverable — a NON-retryable category (GH #31) the retry policy must not
 * replay, and whose terminal must carry auth remediation. */
function authFailedImplementer(id: string): {
  adapter: HarnessAdapter;
  calls: () => number;
} {
  let calls = 0;
  return {
    calls: () => calls,
    adapter: {
      ...localImplementer(id),
      async *run(spec) {
        calls += 1;
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        yield {
          type: "status",
          session_id: spec.session_id,
          ts,
          status: { kind: "api_retry", error_category: "authentication_failed" },
        };
        yield {
          type: "error",
          session_id: spec.session_id,
          ts,
          error: "not authenticated",
        };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    },
  };
}

/** A reviewer/planner-only adapter: cannot implement/edit. */
function noImplementAdapter(id: string, family: ProviderFamily = "openai"): HarnessAdapter {
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "remote_api",
        provider_family: family,
        capabilities: { plan: true, review: true, implement: false, edit_files: false },
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["review", "plan"],
      });
    },
    async *run(spec) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: spec.session_id, ts };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  };
}

function askAdapter(
  id: string,
  events: (sessionId: string) => AsyncIterable<unknown> | Iterable<unknown>,
  family: ProviderFamily = "openai",
  webPolicy: "native" | "tools" | "uncontrolled" | "none" = "tools",
): HarnessAdapter {
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: family,
        capabilities: {
          plan: true,
          review: true,
          read_files: true,
          web_policy: webPolicy,
        },
        access_profiles_supported: ["readonly"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["explain", "audit", "plan", "review"],
      });
    },
    async probeCredentialProfile(profile) {
      return {
        profile_id: profile.profile_id,
        harness_id: id,
        availability: "available",
        verification: "passed",
        verification_source: "local_store",
        detail: "fixture profile verified",
        last_verified_at: new Date().toISOString(),
      };
    },
    async *run(spec) {
      for await (const event of events(spec.session_id) as AsyncIterable<Record<string, unknown>>) {
        yield { credential_route: "managed_api_key", ...event } as never;
      }
    },
  };
}

function writeDuplicateProfileConfig(configDir: string, profileId: string): void {
  writeFileSync(
    join(configDir, "config.yaml"),
    [
      "credential_profiles:",
      `  - profile_id: ${profileId}`,
      "    harness_id: codex",
      "    display_name: Codex shared",
      "    credential_kind: config_dir_login",
      `    isolation_locator: '${join(configDir, "codex-home")}'`,
      `  - profile_id: ${profileId}`,
      "    harness_id: claude",
      "    display_name: Claude shared",
      "    credential_kind: config_dir_login",
      `    isolation_locator: '${join(configDir, "claude-home")}'`,
      "",
    ].join("\n"),
  );
}

function spentProfileSnapshot(
  harness: "claude" | "codex",
  profileId: string,
  resetsAt: string,
): QuotaSnapshot {
  return {
    subject: {
      harness,
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: profileId,
    },
    constraints: [
      {
        id: "five_hour",
        label: "5 hour",
        used_ratio: 1,
        window_seconds: 18_000,
        resets_at: resetsAt,
        cooldown_until: null,
      },
    ],
    source: harness === "claude" ? "claude_oauth_usage" : "codex_app_server",
    observed_at: new Date().toISOString(),
    freshness: "fresh",
  };
}

function duplicateProfileAskAdapter(
  id: "claude" | "codex",
  launches: Array<{ harness: string; model: string | null }>,
): HarnessAdapter {
  const adapter = askAdapter(
    id,
    function* (sessionId) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: sessionId, ts, credential_route: "vendor_native" };
      yield { type: "message", session_id: sessionId, ts, text: `from ${id}` };
      yield { type: "completed", session_id: sessionId, ts };
    },
    id === "claude" ? "anthropic" : "openai",
  );
  const discover = adapter.discover.bind(adapter);
  adapter.discover = async () => {
    const manifest = await discover();
    return HarnessManifest.parse({
      ...manifest,
      capabilities: {
        ...manifest.capabilities,
        known_models: id === "claude" ? ["claude-opus-5"] : ["gpt-5.6-sol"],
      },
    });
  };
  const run = adapter.run.bind(adapter);
  adapter.run = (spec) => {
    launches.push({ harness: id, model: spec.model_hint ?? null });
    return run(spec);
  };
  return adapter;
}

function nativeAskAdapter(id: string, observe: (spec: HarnessRunSpec) => void): HarnessAdapter {
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: "anthropic",
        capabilities: { plan: true, review: true, read_files: true, web_policy: "tools" },
        auth_modes: ["local_session"],
        access_profiles_supported: ["readonly"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["explain", "audit", "plan", "review"],
        auth_sources: [
          { source: "native_session", availability: "available", verification: "passed" },
        ],
      });
    },
    async probeCredentialProfile(profile) {
      return {
        profile_id: profile.profile_id,
        harness_id: id,
        availability: "available",
        verification: "passed",
        verification_source: "local_store",
        detail: "fixture profile verified",
        last_verified_at: new Date().toISOString(),
      };
    },
    async *run(spec) {
      observe(spec);
      const ts = new Date().toISOString();
      yield {
        type: "started",
        session_id: spec.session_id,
        ts,
        credential_route: "vendor_native",
        credential_profile_id: spec.credential_profile?.profile_id,
        observed_model: "claude-opus-5",
      };
      yield { type: "message", session_id: spec.session_id, ts, text: "4" };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  };
}

const reviewers = () => [
  cleanReviewer("rev-openai", "openai"),
  cleanReviewer("rev-anthropic", "anthropic"),
];

function markdownPlannerAdapter(id: string, planLines: string[]): HarnessAdapter {
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: "openai",
        capabilities: { read_files: true, plan: true },
        access_profiles_supported: ["readonly"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({ harness_id: id, status: "ok", enabled_intents: ["plan"] });
    },
    async *run(spec) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: spec.session_id, ts };
      yield { type: "message", session_id: spec.session_id, ts, text: planLines.join("\n") };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  };
}

/** Deterministically fail one attempt during async session/profile preparation,
 * before a harness process exists. The production method stays private; this
 * fixture only replaces its runtime slot so the public run contract is tested. */
function rejectSessionPreparationFor(orch: Orchestrator, harnessId: string): void {
  const target = orch as unknown as {
    sessionSpecFields: (...args: unknown[]) => Promise<unknown>;
  };
  const original = target.sessionSpecFields.bind(orch);
  target.sessionSpecFields = async (...args: unknown[]) => {
    if (args[1] === harnessId) throw new Error(`${harnessId} profile preparation rejected`);
    return original(...args);
  };
}

describe("Orchestrator", () => {
  it("terminates agent runs when review evidence setup fails", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([["impl", diffImplementer("impl")]]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    let intent: string | undefined;

    const res = await orch.run({
      repoRoot: repo,
      prompt: "do it",
      mode: "agent",
      harnesses: ["impl"],
      n: 1,
      onRunStart: ({ runDir }) => {
        intent = join(runDir, "review-evidence", "USER_INTENT.md");
      },
      onHarnessEvent: (event) => {
        if (event.type === "started" && intent) unlinkSync(intent);
      },
    });

    expect(legacyOutcome(res)).toBe("failed");
    const failure = new ArtifactStore(repo).readYaml<RunFailure>(
      join(res.runDir, "final/failure.yaml"),
    );
    expect(failure?.phase).toBe("review");
    expect(failure?.safeMessage).toContain("review evidence preflight failed");
    expect(failure?.safeMessage).toContain("missing=USER_INTENT.md");
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(events).toContain('"type":"run.failed"');
    expect(events).not.toContain('"type":"arbitration.completed"');
    expect(events).not.toContain('"type":"run.completed"');
  });

  it("runs a best-of-n race end to end and emits a DecisionRecord", async () => {
    const repo = await initRepo();
    const author = createFakeHarness("fake-success");
    const calls = vi.spyOn(author, "run");
    const registry = new Map([[author.id, author]]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "do it",
      mode: "agent",
      harnesses: ["fake-success"],
      n: 2,
    });
    expect(res.mode).toBe("agent");
    expect(res.candidates.length).toBeGreaterThanOrEqual(2);
    expect(res.facts.noChanges).toBe(true);
    // the winner is always present in the returned candidates (incl. a synthesis candidate)
    expect(res.winner && res.candidates.some((c) => c.attemptId === res.winner)).toBeTruthy();
    expect(res.decisionPath).toBe(join(res.runDir, "arbitration", "decision.yaml"));
    const decision = DecisionRecord.parse(new ArtifactStore(repo).readYaml(res.decisionPath!));
    expect(decision.winner).toBe(res.winner);

    expect(
      new ArtifactStore(repo).readYaml(join(res.runDir, "final/telemetry.yaml")),
    ).toMatchObject({
      usage_totals: { input_tokens: 200, output_tokens: 100, cached_input_tokens: null },
    });
    // No inherited plan may alter a one-shot request.
    expect(calls.mock.calls.map(([spec]) => spec.prompt)).toEqual(["do it", "do it"]);
    expect(existsSync(join(res.runDir, "context", "PLAN.md"))).toBe(false);
    expect(
      readRunEvents(res.runDir).some((event) => event.type === "plan.brief.materialized"),
    ).toBe(false);
    expect(existsSync(join(res.runDir, "final", "work_product.yaml"))).toBe(true);
  });

  it("does not call a different parallel winner a fallback", async () => {
    const repo = await initRepo();
    const starts: string[] = [];
    const primary: HarnessAdapter = {
      ...diffImplementer("race-primary"),
      async *run(spec) {
        starts.push("race-primary");
        yield {
          type: "error",
          session_id: spec.session_id,
          ts: new Date().toISOString(),
          error: "fixture candidate did not finish",
        };
      },
    };
    const sibling = createFakeHarness("fake-success");
    const runSibling = sibling.run.bind(sibling);
    sibling.run = (spec) => {
      starts.push(sibling.id);
      return runSibling(spec);
    };
    const routes = { harnesses: [primary.id, sibling.id], primaryHarness: primary.id, n: 2 };
    const result = await new Orchestrator({
      registry: new Map([
        [primary.id, primary],
        [sibling.id, sibling],
      ]),
      reviewers: reviewers(),
    }).run({ repoRoot: repo, prompt: "Test only", mode: "agent", ...routes });
    expect(starts.sort()).toEqual([sibling.id, primary.id].sort());
    const t = readRunTelemetry(repo, result);
    expect(t.attempts.find((a) => a.attempt_id === t.final_attempt_id)).toMatchObject({
      harness_id: sibling.id,
      fallback_from_harness: null,
    });
    expect(controlRoute(t, routes)).toMatchObject({
      harnessId: sibling.id,
      adapterHandoff: true,
      harnessFallback: false,
      fallbackFromHarness: null,
    });
  });

  it("allows a live-policy Agent run to finish without web activity", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-success", createFakeHarness("fake-success")],
    ]);
    const res = await new Orchestrator({ registry, reviewers: reviewers() }).run({
      repoRoot: repo,
      prompt: "do it from the repository context",
      mode: "agent",
      harnesses: ["fake-success"],
      web: "live",
      n: 1,
    });

    expect(res.facts.lifecycle).toBe("succeeded");
    expect(readFileSync(join(res.runDir, "context", "task.yaml"), "utf8")).toContain(
      "web_required: false",
    );
    expect(readFileSync(join(res.runDir, "final", "telemetry.yaml"), "utf8")).toContain(
      "web_required_unsatisfied: false",
    );
  });

  it.each([
    { name: "race", strategy: { n: 2 } },
    { name: "convergence", strategy: { attempts: 2 } },
  ])("takes the $name decision cash certainty from the ledger", async ({ strategy }) => {
    const repo = await initRepo();
    const result = await new Orchestrator({
      registry: new Map([["native", nativeEstimatedImplementer("native")]]),
      reviewers: reviewers(),
    }).run({
      repoRoot: repo,
      prompt: "do it",
      mode: "agent",
      harnesses: ["native"],
      ...strategy,
    });
    const decision = new ArtifactStore(repo).readYaml<DecisionRecord>(
      join(result.runDir, "arbitration", "decision.yaml"),
    );
    expect(decision?.budget_summary).toMatchObject({
      estimated: false,
      valuation_knowledge: "estimated",
    });
  });
  it("takes no-work decision cash certainty from the ledger", async () => {
    const failedPaid: HarnessAdapter = {
      ...realLikeAdapter("paid-failure"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          credential_route: "managed_api_key",
        };
        yield {
          type: "usage",
          session_id: spec.session_id,
          ts,
          credential_route: "managed_api_key",
          usage: { cost_usd: 0.02, estimated: true },
        };
        yield { type: "error", session_id: spec.session_id, ts, error: "failed after usage" };
      },
    };
    const noWorkRepo = await initRepo();
    const noWork = await new Orchestrator({
      registry: new Map([[failedPaid.id, failedPaid]]),
      reviewers: [],
    }).run({
      repoRoot: noWorkRepo,
      prompt: "do it",
      mode: "agent",
      harnesses: [failedPaid.id],
    });
    expect(
      new ArtifactStore(noWorkRepo).readYaml(join(noWork.runDir, "arbitration", "decision.yaml")),
    ).toMatchObject({
      budget_summary: { estimated: true, cash_usd: 0.02 },
    });
  });

  it.each(["convergence", "race"] as const)(
    "preserves mixed-route settlement on %s write failure",
    async (strategy) => {
      const repo = await initRepo();
      const adapter = mixedRoutePersistenceAdapter(`mixed-${strategy}`, repo, (call) =>
        call === 1 ? "a01" : null,
      );
      const repair = strategy === "convergence";
      const res = await new Orchestrator({
        registry: new Map([[adapter.id, adapter]]),
        reviewers: repair ? reviewers() : [],
      }).run({
        repoRoot: repo,
        prompt: "do it",
        mode: "agent",
        harnesses: [adapter.id],
        ...(repair ? { attempts: 2 } : {}),
      });
      expectBudgetSplit(res.runDir, repair ? 0.5 : 0.25, repair ? 1.5 : 0.75);
      expectFailedPatch(res.runDir, "a01");
      expect(
        new ArtifactStore(repo).readYaml(join(res.runDir, "attempts/a01/attempt.yaml")),
      ).toMatchObject({
        cost_usd: 1,
        cost_estimated: true,
        errored: true,
        phase: "harness",
        errors: [expect.stringContaining("patch.diff")],
      });
    },
    30_000,
  );
  it("preserves mixed-route settlement when synthesis persistence fails", async () => {
    const repo = await initRepo();
    const adapter = mixedRoutePersistenceAdapter("mixed-synthesis", repo, (_call, intent) =>
      intent === "synthesize" ? "synth" : null,
    );
    const res = await new Orchestrator({
      registry: new Map([[adapter.id, adapter]]),
      reviewers: [],
    }).run({
      repoRoot: repo,
      prompt: "do it",
      mode: "agent",
      harnesses: [adapter.id],
      n: 2,
      synthesis: "always",
    });

    expectBudgetSplit(res.runDir, 0.75, 2.25);
    // The failed synth candidate's envelope went through the engine's release
    // disclosure (#794): the marker names the synth slot, so a bare dispose
    // (no marker) would fail here.
    const events = expectFailedPatch(res.runDir, "synth");
    expect(
      events
        .filter((e) => e.payload.phase === "workspace.release_started")
        .map((e) => e.payload.released_attempt_id),
    ).toContain("synth");
  }, 30_000);

  it("preserves mixed-route settlement when continuation persistence fails", async () => {
    const repo = await initRepo();
    const base = createFakeHarness("fake-context-then-complete");
    let calls = 0;
    const adapter: HarnessAdapter = {
      ...base,
      async *run(spec) {
        calls += 1;
        const continuation = calls === 2;
        for await (const event of base.run(spec)) {
          if (event.type === "usage") continue;
          if (event.type === "started") {
            yield { ...event, credential_route: "vendor_native" as const };
            continue;
          }
          if (event.type === "completed") {
            const ts = new Date().toISOString();
            yield {
              type: "usage",
              session_id: spec.session_id,
              ts,
              credential_route: "vendor_native" as const,
              usage: { cost_usd: 0.75, estimated: true },
            };
            yield {
              type: "usage",
              session_id: spec.session_id,
              ts,
              credential_route: "managed_api_key" as const,
              usage: { cost_usd: 0.25 },
            };
            if (continuation) blockAttemptPatchPersistence(repo, "a01c");
          }
          yield event;
        }
      },
    };
    const res = await new Orchestrator({
      registry: new Map([[adapter.id, adapter]]),
      reviewers: [],
    }).run({
      repoRoot: repo,
      prompt: "do it",
      mode: "agent",
      harnesses: [adapter.id],
    });

    expectBudgetSplit(res.runDir, 0.5, 1.5);
    expectFailedPatch(res.runDir, "a01c");
    expect(res.lifecycle).toBe("interrupted");
  }, 30_000);
  it("does not let a losing candidate's NEEDS_HUMAN finding block the clean winner", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([["impl", diffImplementer("impl")]]);
    const orch = new Orchestrator({
      registry,
      reviewers: [
        firstCandidateNeedsHumanReviewer("rev-openai", "openai"),
        cleanReviewer("rev-anthropic", "anthropic"),
      ],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "implement the change",
      mode: "agent",
      harnesses: ["impl"],
      n: 2,
    });

    expect(res.winner).toBe("a02");
    expect(res.facts).toMatchObject({ lifecycle: "succeeded", review: "approved" });
    const losingReview = readFileSync(join(res.runDir, "reviews", "a01.yaml"), "utf8");
    expect(losingReview).toContain("NEEDS_HUMAN");
    const runFacts = readRunFacts(repo, res);
    expect(runFacts.review).toEqual({
      state: "approved",
      blocker_ids: [],
      blockers: 0,
    });
  });

  it("D-16 r7: a context-exhausted candidate (partial diff, no completed report) terminalizes interrupted and is NEVER adopted", async () => {
    // The D-16 work-state veto hole: finalizeAttempt returns outcomeClass
    // "interrupted" for a capacity-exhausted attempt with a partial diff and no
    // completed WorkReport, but the candidate race path only elevated
    // "contract_failure" — so the partial candidate laundered into
    // review/arbitration/adoption as a clean succeeded run.
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-context-exhausted", createFakeHarness("fake-context-exhausted")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "do it",
      mode: "agent",
      harnesses: ["fake-context-exhausted"],
    });
    // The finalizer's interrupted outcome now reaches the run terminal (INV-116).
    expect(res.lifecycle).toBe("interrupted");
    expect(res.facts.reason).toBe("context_capacity_exhausted");
    expect(legacyOutcome(res)).toBe("interrupted_unknown");
    // A REAL partial diff was produced by the attempt...
    const producedPartialDiff = res.candidates.some((c) => {
      const patch = join(res.runDir, "attempts", c.attemptId, "patch.diff");
      return existsSync(patch) && readFileSync(patch, "utf8").includes("FAKE_CHANGE.txt");
    });
    expect(producedPartialDiff).toBe(true);
    // ...yet it was NEVER adopted, reviewed, arbitrated, or terminalized clean.
    expect(existsSync(join(res.runDir, "final", "work_product.yaml"))).toBe(false);
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(events).toContain('"type":"run.failed"');
    expect(events).not.toContain('"type":"work_product.adopted"');
    expect(events).not.toContain('"type":"run.completed"');
    expect(events).not.toContain('"type":"arbitration.completed"');
    expect(events).not.toContain('"type":"reviewer.started"');
    // The failure record is HONEST about the partial work (never "failed before producing work").
    const failure = readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8");
    expect(failure).toContain("context capacity exhausted");
    expect(failure).not.toContain("failed before producing work");
  }, 20000);

  it("D-16 r7: a FAILED repeated_refill continuation retains the interrupted original — still interrupted, never adopted", async () => {
    // The second live face of the hole: the eligible one-shot continuation
    // launches but FAILS, so the original context-exhausted candidate is
    // retained. That retained interrupted candidate must terminalize the run
    // interrupted, not launder into adoption because the continuation "ran".
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-context-then-error", createFakeHarness("fake-context-then-error")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "do it",
      mode: "agent",
      harnesses: ["fake-context-then-error"],
    });
    expect(res.lifecycle).toBe("interrupted");
    expect(res.facts.reason).toBe("context_capacity_exhausted");
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    // The one-shot continuation was launched (and then failed).
    expect(events).toContain('"type":"run.continuation"');
    const continuationLifecycle = readRunEvents(res.runDir).filter(
      (event) =>
        event.payload["attempt_id"] === "a01c" &&
        (event.type === "harness.started" || event.type === "harness.completed"),
    );
    expect(continuationLifecycle.map((event) => event.type)).toEqual([
      "harness.started",
      "harness.completed",
    ]);
    expect(continuationLifecycle.at(-1)?.payload.status).toBe("failed");
    expect(
      new ArtifactStore(repo).readYaml(join(res.runDir, "attempts/a01c/attempt.yaml")),
    ).toMatchObject({
      errored: true,
      errors: [expect.stringContaining("continuation crashed")],
    });
    // The retained interrupted candidate is never adopted or terminalized clean.
    expect(existsSync(join(res.runDir, "final", "work_product.yaml"))).toBe(false);
    expect(events).toContain('"type":"run.failed"');
    expect(events).not.toContain('"type":"work_product.adopted"');
    expect(events).not.toContain('"type":"run.completed"');
  }, 20000);

  it("a CREATE run's per-run test command is a runnable trust-free gate (QA-010)", async () => {
    // A fresh project has NO .claudexor trust file. Explicit per-run operator
    // test commands (run input `tests`) are `trust_required:false` and run
    // as deterministic gates for that run's own envelope — the honest rule for
    // Create, where the project (and its test script) does not exist until the
    // run produces it. A passing command yields checks=passed WITHOUT a grant.
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-implement", createFakeHarness("fake-implement")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "create it",
      mode: "agent",
      create: true,
      harnesses: ["fake-implement"],
      tests: [shellGate("true")],
    });
    expect(res.facts.checks).toBe("passed");
    const decision = readFileSync(join(res.runDir, "arbitration", "decision.yaml"), "utf8");
    expect(decision).toContain("checks: passed");
    // The gate ran without any trust grant.
    const evidence = readFileSync(join(res.runDir, "review-evidence", "TESTS.txt"), "utf8");
    expect(evidence).not.toContain("no test commands configured");
    const runFacts = readRunFacts(repo, res);
    expect(runFacts.gates).toMatchObject({
      configured: true,
      required: 1,
      total: 1,
      executed: true,
      state: "passed",
    });
    expect(runFacts.outcome.checks).toBe("passed");
  }, 20000);

  it("no-diff candidate emits review.skipped, never review.started or review_verified (QA-025)", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-success", createFakeHarness("fake-success")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "just answer",
      mode: "agent",
      harnesses: ["fake-success"],
    });
    expect(res.facts.noChanges).toBe(true);
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; payload?: Record<string, unknown> });
    const started = events.filter((e) => e.type === "review.started");
    const skipped = events.filter((e) => e.type === "review.skipped");
    expect(started.length).toBe(0);
    expect(skipped.length).toBe(1);
    expect(skipped[0].payload?.["reason"]).toBe("no_changes");
    // The false preliminary `review_verified:true` claim must not appear on any
    // review lifecycle event.
    for (const e of [...started, ...skipped]) {
      expect(e.payload?.["review_verified"]).toBeUndefined();
    }
    // No reviewer actually ran.
    expect(events.filter((e) => e.type === "reviewer.started").length).toBe(0);
  });

  it("max-attempts converges and delivers to final/ (apply/inspect can use it)", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-success", createFakeHarness("fake-success")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-success"],
      attempts: 3,
    });
    expect(res.lifecycle).toBe("succeeded");
    expect(
      readRunEvents(res.runDir).some(
        (e) => e.type === "finding.revalidated" && e.payload.converged === true,
      ),
    ).toBe(true);
    expect(res.facts.noChanges).toBe(true);
    expect(existsSync(join(res.runDir, "final", "patch.diff"))).toBe(true);
    expect(existsSync(join(res.runDir, "final", "work_product.yaml"))).toBe(true);
    expect(existsSync(join(res.runDir, "arbitration", "decision.yaml"))).toBe(true);
  }, 15000);

  it("D-16 r9: an interrupted planner never delivers final/plan.md as success — the plan terminal is interrupted", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-context-exhausted", createFakeHarness("fake-context-exhausted")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "plan it",
      mode: "plan",
      harnesses: ["fake-context-exhausted"],
    });
    expect(res.lifecycle).toBe("interrupted");
    expect(res.facts.reason).toBe("context_capacity_exhausted");
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(events).not.toContain('"type":"run.completed"');
    // The event contract holds here too.
    const lines = events.trim().split("\n");
    const readyIdx = lines.findIndex((l) => l.includes('"type":"output.ready"'));
    const termIdx = lines.findIndex((l) => l.includes('"type":"run.failed"'));
    expect(readyIdx).toBeGreaterThanOrEqual(0);
    expect(termIdx).toBeGreaterThan(readyIdx);
  }, 15000);

  it("D-16 r8: the convergence loop never converges an interrupted attempt — it terminalizes interrupted", async () => {
    // runConvergence read neither outcomeClass nor contextExhausted, so an
    // interrupted attempt (errored===false) flowed into evaluateConvergence and
    // could CONVERGE its partial diff as an applyable succeeded product.
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-context-exhausted", createFakeHarness("fake-context-exhausted")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "converge it",
      mode: "agent",
      harnesses: ["fake-context-exhausted"],
      attempts: 3,
    });
    expect(res.lifecycle).toBe("interrupted");
    expect(res.facts.reason).toBe("context_capacity_exhausted");
    // Never converged-clean: no adopted product, no arbitration of the partial.
    expect(existsSync(join(res.runDir, "final", "work_product.yaml"))).toBe(false);
    expect(existsSync(join(res.runDir, "arbitration", "decision.yaml"))).toBe(false);
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(events).not.toContain('"type":"work_product.adopted"');
    // r9: the event contract holds for interrupted too — a diagnostic summary
    // exists, output.ready precedes the terminal, and work_product.emitted is
    // NOT emitted (no product was written).
    expect(existsSync(join(res.runDir, "final", "summary.md"))).toBe(true);
    const lines = events.trim().split("\n");
    const readyIdx = lines.findIndex((l) => l.includes('"type":"output.ready"'));
    const termIdx = lines.findIndex((l) => l.includes('"type":"run.failed"'));
    expect(readyIdx).toBeGreaterThanOrEqual(0);
    expect(termIdx).toBeGreaterThan(readyIdx);
    expect(events).not.toContain('"type":"work_product.emitted"');
  }, 15000);

  it("a non-converged attempt is re-prompted with the buildRevisePrompt contract, not an inline string", async () => {
    // The revise contract is only worth anything if the loop actually delivers
    // it. buildRevisePrompt's own suite proves the text; this pins the single
    // integration point, so reverting the call site to an inline template
    // literal fails here instead of silently shipping.
    const repo = await initRepo();
    const seen: string[] = [];
    const recorder: HarnessAdapter = {
      id: "recorder",
      async discover() {
        return HarnessManifest.parse({
          id: "recorder",
          display_name: "recorder",
          kind: "local_cli",
          provider_family: "local",
          capabilities: { implement: true },
          access_profiles_supported: ["workspace_write"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: "recorder",
          status: "ok",
          enabled_intents: ["implement"],
        });
      },
      async *run(spec) {
        const ts = new Date().toISOString();
        seen.push(spec.prompt);
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          observed_model: "recorder-model",
          credential_route: "managed_api_key",
        };
        writeFileSync(join(spec.cwd, "CHANGED.txt"), `attempt ${seen.length}\n`);
        yield { type: "message", session_id: spec.session_id, ts, text: "Implemented." };
        yield {
          type: "usage",
          session_id: spec.session_id,
          ts,
          credential_route: "managed_api_key",
          usage: { cost_usd: 0.001 },
        };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    function blockingReviewer(id: string, family: ProviderFamily): ReviewerSpec {
      const adapter: HarnessAdapter = {
        id,
        async discover() {
          return HarnessManifest.parse({
            id,
            display_name: id,
            kind: "local_cli",
            provider_family: family,
            capabilities: { review: true, read_files: true },
          });
        },
        async doctor() {
          return ConformanceReport.parse({
            harness_id: id,
            status: "ok",
            enabled_intents: ["review"],
          });
        },
        async *run(spec) {
          const ts = new Date().toISOString();
          yield { type: "started", session_id: spec.session_id, ts, observed_model: `${id}-model` };
          yield {
            type: "message",
            session_id: spec.session_id,
            ts,
            text: JSON.stringify([
              {
                severity: "BLOCK",
                category: "correctness",
                claim: "off-by-one in the retry window",
                evidence: { files: [{ path: "CHANGED.txt", lines: "1" }] },
                proposed_fix: "clamp the window",
              },
            ]),
          };
          yield {
            type: "completed",
            session_id: spec.session_id,
            ts,
            observed_model: `${id}-model`,
          };
        },
      };
      return { adapter, providerFamily: family };
    }

    const orch = new Orchestrator({
      registry: new Map<string, HarnessAdapter>([["recorder", recorder]]),
      reviewers: [
        blockingReviewer("rev-openai", "openai"),
        blockingReviewer("rev-anthropic", "anthropic"),
      ],
    });
    await orch.run({
      repoRoot: repo,
      prompt: "converge it",
      mode: "agent",
      harnesses: ["recorder"],
      attempts: 2,
    });

    expect(seen.length).toBeGreaterThanOrEqual(2);
    // Attempt 1 is the operator's own prompt, untouched.
    expect(seen[0]).toBe("converge it");
    // Attempt 2 carries every contract sentence buildRevisePrompt emits. Derived
    // from the builder rather than re-typed, so the pin cannot drift from it.
    const revise = seen[1] as string;
    const contractSentences = buildRevisePrompt("__BASE__", [], "")
      .split("\n")
      .filter(
        (line) =>
          line.trim().length > 0 &&
          line !== "__BASE__" &&
          line !== "Review findings:" &&
          line !== "(no findings recorded)",
      );
    expect(contractSentences.length).toBeGreaterThan(0);
    for (const sentence of contractSentences) expect(revise).toContain(sentence);
    // ...on top of the original prompt and the findings that blocked it.
    expect(revise.startsWith("converge it\n\n")).toBe(true);
    expect(revise).toContain("off-by-one in the retry window");
  }, 20000);

  // Change only the waits, leaving the retry budget and actual attempts intact.
  const shortBackoff = { transient_retry: { initial_delay_ms: 1, max_delay_ms: 2 } };
  it("until-clean terminates on no-progress (bounded, not infinite)", async () => {
    const repo = await initRepo();
    const author = createFakeHarness("fake-fail-tests");
    const calls = vi.spyOn(author, "run");
    const orch = new Orchestrator({
      registry: new Map([[author.id, author]]),
      reviewers: reviewers(),
    });
    const res = await withScopedConfigDir(async () => {
      writeFileSync(
        join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
        JSON.stringify({ runtime: shortBackoff }),
      );
      return orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        untilClean: true,
        harnesses: [author.id],
      });
    });
    expect(legacyOutcome(res)).toBe("exhausted");
    const events = readRunEvents(res.runDir);
    // Three attempts, each with two continuations. The fourth never starts.
    expect(calls).toHaveBeenCalledTimes(9);
    expect(
      events.filter((e) => e.type === "run.continuity").map((e) => e.payload.attempt_id),
    ).toEqual(["a01", "a01", "a02", "a02", "a03", "a03"]);
    expect(
      events.find((e) => e.type === "budget.observation" && e.payload.kind === "loop_detected")
        ?.payload.attempt_id,
    ).toBe("a04");
  }, 20_000);

  it("until-clean stops as stuck_no_progress on repeated identical diff plus failing gate", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-implement", createFakeHarness("fake-implement")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "write deterministic file",
      mode: "agent",
      untilClean: true,
      harnesses: ["fake-implement"],
      tests: [shellGate("false")],
    });
    expect(legacyOutcome(res)).toBe("stuck_no_progress");
    const summary = readFileSync(join(res.runDir, "final", "summary.md"), "utf8");
    expect(summary).toContain("No-progress reason");
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(events).toContain("stuck_no_progress");
  }, 20000);

  it.each(["wall_clock_exceeded", "user_cancelled"] as const)(
    "until-clean reports %s for an abort before work (QA-041)",
    async (reason) => {
      const repo = await initRepo();
      const registry = new Map<string, HarnessAdapter>([
        ["fake-implement", createFakeHarness("fake-implement")],
      ]);
      const orch = new Orchestrator({ registry, reviewers: reviewers() });
      const ac = new AbortController();
      const deadline = reason === "wall_clock_exceeded";
      if (deadline) ac.abort("wall_clock_exceeded");
      else ac.abort();
      const res = await orch.run({
        repoRoot: repo,
        prompt: "write deterministic file",
        mode: "agent",
        untilClean: true,
        harnesses: ["fake-implement"],
        signal: ac.signal,
      });
      expect(legacyOutcome(res)).toBe("cancelled");
      expect(res.facts.reason).toBe(reason);
      expect(res.cancelReason).toBe(deadline ? reason : undefined);
      expect(readFileSync(join(res.runDir, "final/summary.md"), "utf8")).toContain(reason);
      const failure = new ArtifactStore(repo).readYaml<RunFailure>(
        join(res.runDir, "final/failure.yaml"),
      );
      if (deadline) {
        expect(failure?.nextActions).toContainEqual(expect.stringContaining("max-seconds"));
        expect(readFileSync(join(res.runDir, "final/failure.yaml"), "utf8")).not.toContain(
          "Retry if cancellation was accidental",
        );
      } else {
        expect(failure?.nextActions).toContain("Retry if cancellation was accidental");
      }
    },
    20_000,
  );

  it("retries a typed transient candidate failure when no deliverable was produced", async () => {
    const repo = await initRepo();
    const transient = transientThenDiffImplementer("transient-impl");
    const registry = new Map<string, HarnessAdapter>([[transient.adapter.id, transient.adapter]]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "write file",
      mode: "agent",
      harnesses: [transient.adapter.id],
      n: 1,
    });
    expect(transient.calls()).toBe(2);
    expect(res.lifecycle).toBe("succeeded");
    expect(res.facts).toMatchObject({
      noChanges: false,
      review: "not_run",
      checks: "not_configured",
    });
    expect(res.winner).toBe("a01");
    const patch = readFileSync(join(res.runDir, "final/patch.diff"), "utf8");
    expect(patch).toContain("+++ b/RECOVERED.txt");
    expect(patch).toContain("\n+ok\n");
    const events = readRunEvents(res.runDir);
    expect(events.find((e) => e.type === "route.transient.retry_scheduled")?.payload).toMatchObject(
      { attempt_id: "a01", retry: 1 },
    );
    // GH #31: the detection carries the typed category as well as the fine kind.
    expect(events.find((e) => e.type === "route.transient.detected")?.payload).toMatchObject({
      attempt_id: "a01",
      kind: "network",
      category: "unknown_harness_error",
    });
    expect(
      new ArtifactStore(repo).readYaml(join(res.runDir, "attempts/a01/attempt.yaml")),
    ).toMatchObject({
      transient_failures: [expect.objectContaining({ kind: "network" })],
    });
  });

  it("does NOT retry a non-retryable classified failure and attaches auth remediation only on auth_failed (GH #31)", async () => {
    const repo = await initRepo();
    const authFail = authFailedImplementer("auth-impl");
    const registry = new Map<string, HarnessAdapter>([[authFail.adapter.id, authFail.adapter]]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "write file",
      mode: "agent",
      harnesses: [authFail.adapter.id],
      n: 1,
    });
    // A deterministic auth refusal is never replayed by the transient policy.
    expect(authFail.calls()).toBe(1);
    expect(legacyOutcome(res)).toBe("failed");
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(events).not.toContain("route.transient.retry_scheduled");
    const failure = new ArtifactStore(repo).readYaml<RunFailure>(
      join(res.runDir, "final/failure.yaml"),
    );
    expect(failure?.nextActions).toContainEqual(expect.stringMatching(/[Rr]e-authenticate/));
    const telemetry = readFileSync(join(res.runDir, "final", "telemetry.yaml"), "utf8");
    expect(telemetry).toContain("auth_failed");
  });

  // Construct the synthetic token only in memory.
  const jwt = "eyJ" + "a".repeat(12) + "." + "b".repeat(12) + "." + "c".repeat(8);
  it.each([
    { label: "plain", instructions: "always add a trailing newline" },
    { label: "omitted", instructions: undefined },
    { label: "credential-shaped", instructions: `always send header ${jwt}` },
  ])(
    "delivers $label task instructions to the candidate and its contract (W5, INV-146)",
    async ({ instructions }) => {
      const repo = await initRepo();
      const adapter = createFakeHarness("fake-implement");
      const calls = vi.spyOn(adapter, "run");
      const res = await new Orchestrator({
        registry: new Map([[adapter.id, adapter]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "write deterministic file",
        ...(instructions === undefined ? {} : { instructions }),
        mode: "agent",
        harnesses: [adapter.id],
        n: 1,
      });
      expect(res.lifecycle).toBe("succeeded");
      expect(calls.mock.calls.map(([spec]) => spec.instructions)).toEqual([instructions]);
      const task = new ArtifactStore(repo).readYaml<{ instructions?: string }>(
        join(res.runDir, "context/task.yaml"),
      );
      expect(task!.instructions).toBe(instructions);
    },
    20_000,
  );

  function finalTextAdapter(text: string): HarnessAdapter {
    const base = createFakeHarness("fake-success");
    return {
      ...base,
      async *run(spec) {
        const common = { session_id: spec.session_id, ts: new Date().toISOString() };
        const credential_route = "managed_api_key" as const;
        yield { ...common, type: "started", observed_model: "leaky-model", credential_route };
        yield { ...common, type: "message", text, final: true, payload: { final_source: "fake" } };
        yield { ...common, type: "usage", credential_route, usage: { cost_usd: 0.001 } };
        yield { ...common, type: "completed" };
      },
    };
  }

  it("keeps a credential-shaped token in the winning candidate's answer exactly in final/answer.md (INV-146)", async () => {
    const repo = await initRepo();
    // Assembled at runtime so the source (and any sealed review diff of it) never
    // holds a contiguous secret-like token at rest.
    const token = ["sk-or-v1", "c".repeat(40)].join("-");
    // X119: leading and trailing whitespace belong to the answer.
    const text = `\n\n  Here is the key you asked for: ${token}  \n`;
    const adapter = finalTextAdapter(text);
    const registry = new Map([[adapter.id, adapter]]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-success"],
      n: 1,
    });
    const answer = readFileSync(join(res.runDir, "final", "answer.md"), "utf8");
    expect(answer).toBe(`${text}\n`);
    expect(answer).not.toContain("[redacted]");
  }, 20000);

  it.each(["ordinary", "credential-shaped"])(
    "saves the %s plan without mutating the project (INV-146)",
    async (type) => {
      const repo = await initRepo();
      const status = () =>
        execFileSync("git", ["-C", repo, "status", "--porcelain", "--untracked-files=all"], {
          encoding: "utf8",
        });
      expect(status()).toBe("");
      const token = ["sk-or-v1", "d".repeat(40)].join("-");
      const text = `Plan step 1: reuse the key ${token} then continue`;
      const adapter =
        type === "ordinary" ? createFakeHarness("fake-success") : finalTextAdapter(text);
      const calls = vi.spyOn(adapter, "run");
      const res = await new Orchestrator({
        registry: new Map([[adapter.id, adapter]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "map the repo",
        mode: "plan",
        harnesses: [adapter.id],
      });
      expect(legacyOutcome(res)).toBe("success");
      expect(calls.mock.calls.map(([spec]) => spec.access)).toEqual(["readonly"]);
      expect(status()).toBe("");
      const plan = readFileSync(join(res.runDir, "final/plan.md"), "utf8");
      const own = readFileSync(join(res.runDir, "plans/fake-success.md"), "utf8");
      expect(plan.trim()).not.toBe("");
      expect(plan).toBe(own);
      if (type === "credential-shaped") {
        expect(plan).toBe(`${text}\n`);
        expect(plan).not.toContain("[redacted]");
      }
    },
    20_000,
  );

  it("enforces an explicit project mandatory_files contract UNIFORMLY across modes (P1)", async () => {
    const repo = await initRepo();
    mkdirSync(join(repo, ".claudexor"), { recursive: true });
    writeFileSync(
      join(repo, ".claudexor", "config.yaml"),
      "version: 1\ncontext:\n  mandatory_files:\n    - MISSING.md\n",
    );
    const registry = new Map<string, HarnessAdapter>([
      ["fake-success", createFakeHarness("fake-success")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    // ask (skips ContextPack), plan (builds it), and agent (never built it) must
    // now ALL fail the same way on a missing explicit mandatory file — the P1 bug
    // was that one mode failed while others silently passed the same repo state.
    for (const mode of ["ask", "plan", "agent"] as const) {
      await expect(
        orch.run({ repoRoot: repo, prompt: "x", mode, harnesses: ["fake-success"] }),
      ).rejects.toThrow(/mandatory context missing\/unreadable/);
    }
  });

  it.each([false, true])("enforces the hard cap mid-flight (queued slots: %s)", async (queue) => {
    const repo = await initRepo();
    const adapter = createFakeHarness("fake-success");
    const launches = vi.spyOn(adapter, "run");
    const stops = vi.spyOn(adapter, "cancel");
    const reserve = vi.spyOn(BudgetLedger.prototype, "reserve");
    try {
      const res = await withScopedConfigDir(async () => {
        // At the default estimate a02 is refused before the wave. A smaller
        // floor admits all six, but one 0.01 usage still exhausts the cap.
        if (queue)
          writeFileSync(
            join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
            "budget:\n  estimate_usd_floor: 0.0001\n",
          );
        return new Orchestrator({
          registry: new Map([[adapter.id, adapter]]),
          reviewers: reviewers(),
          paidBudget: { kind: "finite", maxUsd: 0.005 },
        }).run({ repoRoot: repo, prompt: "x", mode: "agent", harnesses: [adapter.id], n: 6 });
      });

      const primary = res.candidates.filter((c) => /^a\d+$/.test(c.attemptId));
      expect(primary.length).toBeGreaterThanOrEqual(1);
      expect(primary.length).toBeLessThanOrEqual(4);
      expect(primary.every((c) => /^a0[1-4]$/.test(c.attemptId))).toBe(true);
      const sessions = launches.mock.calls.map(([spec]) => spec.session_id);
      expect(sessions).toHaveLength(primary.length);
      expect(stops.mock.calls.map(([id]) => id).sort()).toEqual([...sessions].sort());
      expect(res.lifecycle).toBe("failed");
      const events = readRunEvents(res.runDir);
      expect(
        events.some(
          (e) =>
            e.type === "budget.observation" && e.payload.detail === "hard cap mid-flight abort",
        ),
      ).toBe(true);
      const leases = events.filter((e) => e.type === "budget.lease.created").map((e) => e.payload);
      const grants = leases.filter((p) => p.granted === true).map((p) => p.attempt_id);
      if (!queue) {
        expect(grants).toEqual(["a01"]);
        expect(leases.at(-1)).toMatchObject({
          attempt_id: "a02",
          granted: false,
          reason: expect.stringContaining("headroom"),
        });
        return;
      }

      expect(grants).toEqual(["a01", "a02", "a03", "a04", "a05", "a06"]);
      const queued = ["a05", "a06"];
      expect(
        leases
          .filter((p) => p.granted === false && p.cancelled_after_grant === true)
          .map((p) => p.attempt_id)
          .sort(),
      ).toEqual(queued);
      // The denial in the journal must also release each real reservation.
      const actual = reserve.mock.results.flatMap((r) =>
        r.type === "return" && r.value.lease?.state === "cancelled"
          ? [r.value.lease.attempt_id]
          : [],
      );
      expect(actual.sort()).toEqual(queued);
    } finally {
      reserve.mockRestore();
    }
  });

  it("accounts for estimated parallel candidates without crossing reserved headroom", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-success", createFakeHarness("fake-success")],
    ]);
    const orch = new Orchestrator({
      registry,
      reviewers: reviewers(),
      paidBudget: { kind: "finite", maxUsd: 0.1 },
    });
    const res = await withScopedConfigDir(async () =>
      orch.run({ repoRoot: repo, prompt: "x", mode: "agent", harnesses: ["fake-success"], n: 4 }),
    );
    const primary = res.candidates.filter((c) => /^a\d+$/.test(c.attemptId));
    expect(primary.length).toBe(2);
    expect(legacyOutcome(res)).not.toBe("exhausted_overshoot");
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(events).toContain("insufficient headroom for estimated cost");
  });

  it("QA-043: an EXPLICIT pool with an intent-incompatible lane refuses loudly (no silent self-race)", async () => {
    // Legacy behavior (pre-QA-043) silently dropped raw-ish and modulo-filled
    // fake-success TWICE — a self-race masquerading as best-of-2. An explicitly
    // selected lane that cannot perform the intent is now a loud typed refusal
    // BEFORE any candidate starts, never a silent substitution.
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["raw-ish", noImplementAdapter("raw-ish")],
      ["fake-success", createFakeHarness("fake-success")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["raw-ish", "fake-success"],
      n: 2,
    });
    // Loud typed refusal at routing preflight, surfaced as a failed run naming
    // the lane — NEVER a silent drop + fake-success run twice.
    expect(res.lifecycle).toBe("failed");
    expect(res.summary).toMatch(/raw-ish.*cannot/i);
    expect(res.candidates.filter((c) => /^a\d+$/.test(c.attemptId))).toHaveLength(0);
  });

  function mixedAccessPool() {
    const lane = (id: string, family: ProviderFamily, access: AccessProfile[]): HarnessAdapter => ({
      ...realLikeAdapter(id, family),
      async discover() {
        return HarnessManifest.parse({
          id,
          display_name: id,
          kind: "local_cli",
          provider_family: family,
          capabilities: { implement: true, review: true },
          access_profiles_supported: access,
        });
      },
    });
    return new Orchestrator({
      registry: new Map([
        ["codex", lane("codex", "openai", ["readonly", "workspace_write"])],
        ["cursor", lane("cursor", "google", ["readonly"])],
      ]),
      reviewers: reviewers(),
    });
  }

  it("QA-043: an EXPLICIT pool with an access-incompatible lane refuses loudly, naming the lane", async () => {
    const repo = await initRepo();
    const orch = mixedAccessPool();
    const res = await withScopedConfigDir(async () =>
      orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["codex", "cursor"],
        access: "workspace_write",
        n: 2,
      }),
    );
    // Adding a surviving codex lane must NOT convert cursor's refusal into a
    // silent omission — the explicit pool fails loudly, naming cursor.
    expect(res.lifecycle).toBe("failed");
    expect(res.summary).toMatch(/cursor.*cannot enforce workspace_write/i);
    expect(res.candidates.filter((c) => /^a\d+$/.test(c.attemptId))).toHaveLength(0);
  });

  it("QA-043: an AUTO pool drops an access-incompatible lane, discloses it, and never self-races", async () => {
    const repo = await initRepo();
    const orch = mixedAccessPool();
    // AUTO pool (no explicit --harness): the engine considers both, drops cursor
    // for access, and runs codex ONCE — NOT codex twice via modulo self-fill.
    const res = await withScopedConfigDir(async () =>
      orch.run({ repoRoot: repo, prompt: "x", mode: "agent", access: "workspace_write", n: 2 }),
    );
    const primary = res.candidates.filter((c) => /^a\d+$/.test(c.attemptId));
    expect(primary.every((c) => c.harnessId === "codex")).toBe(true);
    // The dropped cursor slot is NOT refilled by a duplicate codex.
    expect(primary.length).toBe(1);
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(events).toContain("route.pool.degraded");
    const degraded = events
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .find((e) => e.type === "route.pool.degraded");
    expect(degraded).toBeTruthy();
    expect(degraded.payload.effective_n).toBe(1);
    expect(degraded.payload.requested_n).toBe(2);
    expect(degraded.payload.effective_harnesses).toEqual(["codex"]);
    expect(degraded.payload.dropped_lanes[0].harness_id).toBe("cursor");
    expect(degraded.payload.dropped_lanes[0].stage).toBe("access");
  });

  function recordingPool() {
    const seen: { id: string; model: string | null }[] = [];
    const observedAdapter = (id: string, family: ProviderFamily): HarnessAdapter => ({
      ...realLikeAdapter(id, family),
      async *run(spec) {
        seen.push({ id, model: spec.model_hint });
        yield { type: "completed", session_id: spec.session_id, ts: new Date().toISOString() };
      },
    });
    const registry = new Map<string, HarnessAdapter>([
      ["codex", observedAdapter("codex", "openai")],
      ["claude", observedAdapter("claude", "anthropic")],
    ]);
    return { seen, registry, observedAdapter };
  }

  it.each(["explicit", "configured"] as const)(
    "routes the %s pool, primary and per-harness models with the project's goal",
    async (source) => {
      const repo = await initRepo();
      mkdirSync(join(repo, ".claudexor"), { recursive: true });
      writeFileSync(
        join(repo, ".claudexor", "config.yaml"),
        ["version: 1", "budget:", "  routing_goal: economy", ""].join("\n"),
      );
      const { seen, registry, observedAdapter } = recordingPool();
      const pool = new Map([["cursor", observedAdapter("cursor", "google")] as const, ...registry]);
      const res = await withScopedConfigDir(async () => {
        const orch = new Orchestrator({ registry: pool, reviewers: [] });
        const input = { repoRoot: repo, prompt: "x", mode: "agent" as const, n: 2 };
        if (source === "explicit") {
          // INV-103: the scalar must apply to the resolved primary alone.
          return orch.run({
            ...input,
            harnesses: ["codex", "claude"],
            primaryHarness: "claude",
            model: "model-x",
          });
        }
        writeFileSync(
          join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
          JSON.stringify({
            routing: {
              eligible_harnesses: ["codex", "claude"],
              primary_harness: "claude",
              goal: "quality",
            },
            harnesses: {
              codex: { default_model: "model-x" },
              claude: { default_model: "model-y" },
            },
          }),
        );
        return orch.run(input);
      });
      expect(res.lifecycle).toBe("succeeded");
      expect(res.candidates.find((c) => c.attemptId === "a01")?.harnessId).toBe("claude");
      const models =
        source === "explicit" ? { claude: "model-x" } : { claude: "model-y", codex: "model-x" };
      expect(seen.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        { id: "claude", model: models.claude },
        { id: "codex", model: models.codex ?? null },
      ]);
      const task = new ArtifactStore(repo).readYaml<TaskContract>(
        join(res.runDir, "context/task.yaml"),
      );
      expect(task?.budget.routing_goal).toBe("economy");
      expect(task?.routing_models).toEqual(models);
    },
  );

  it("infers an explicit singleton pool as primary ahead of a conflicting configured primary", async () => {
    const repo = await initRepo();
    const { seen, registry } = recordingPool();
    const res = await withScopedConfigDir(async () => {
      writeFileSync(
        join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
        "routing:\n  primary_harness: codex\n",
      );
      const orch = new Orchestrator({ registry, reviewers: [] });
      return orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["claude"],
        model: "model-x",
        n: 1,
      });
    });
    expect(res.lifecycle).toBe("succeeded");
    expect(seen).toEqual([{ id: "claude", model: "model-x" }]);
  });

  it("REFUSES a run whose resolved model fails the harness truth source (typed preflight, no CLI spawn)", async () => {
    const repo = await initRepo();
    const adapter = realLikeAdapter("codex");
    const run = vi.spyOn(adapter, "run");
    const registry = new Map([[adapter.id, adapter]]);
    const res = await withScopedConfigDir(async () => {
      const orch = new Orchestrator({ registry, reviewers: [] });
      return orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["codex"],
        model: "gpt-nonexistent",
        n: 1,
      });
    });
    expect(legacyOutcome(res)).toBe("failed");
    expect(run).not.toHaveBeenCalled();
    const failure = new ArtifactStore(repo).readYaml<RunFailure>(
      join(res.runDir, "final/failure.yaml"),
    );
    expect(failure).toMatchObject({ phase: "routing", category: "harness_unavailable" });
    expect(failure?.safeMessage).toContain("gpt-nonexistent");
    expect(failure?.safeMessage).toContain("codex");
    expect(failure?.safeMessage).toContain("truth source: manifest");
  });

  it("REJECTS a scalar model when no primary harness is resolvable (ambiguous pool)", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["codex", realLikeAdapter("codex", "openai")],
      ["claude", realLikeAdapter("claude", "anthropic")],
    ]);
    await withScopedConfigDir(async () => {
      const orch = new Orchestrator({ registry, reviewers: [] });
      await expect(
        orch.run({
          repoRoot: repo,
          prompt: "x",
          mode: "agent",
          harnesses: ["codex", "claude"],
          model: "model-x",
          n: 2,
        }),
      ).rejects.toThrow(/scalar model .* ambiguous without a primary harness/);
    });
  });

  it("auto-protects test and package surfaces when deterministic gates are configured", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-success", createFakeHarness("fake-success")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    mkdirSync(join(repo, "test"));
    writeFileSync(
      join(repo, "test/example.test.js"),
      "require('node:fs').accessSync('README.md');\n",
    );
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-success"],
      tests: [
        shellGate("node --test test/*.test.js"),
        { program: process.execPath, args: ["--test", "test/*.test.js"], envAllowlist: [] },
      ],
    });
    const task = new ArtifactStore(repo).readYaml<TaskContract>(
      join(res.runDir, "context/task.yaml"),
    );
    expect(task?.constraints.auto_protected_paths).toEqual(
      expect.arrayContaining(["package.json", "test/**", "test/*.test.js"]),
    );
    expect(readRunFacts(repo, res).gates).toMatchObject({
      required: 2,
      executed: true,
      state: "passed",
    });
  });

  it("emits a deterministic BLOCK when a candidate edits a protected gate path", async () => {
    const repo = await initRepo();
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ scripts: { test: "node --test" } }, null, 2),
    );
    await commitFixture(repo, "package.json", "add package");
    const adapter: HarnessAdapter = {
      ...diffImplementer("tamper-impl"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts, observed_model: "tamper-model" };
        writeFileSync(
          join(spec.cwd, "package.json"),
          JSON.stringify({ scripts: { test: "true" } }, null, 2),
        );
        yield { type: "message", session_id: spec.session_id, ts, text: "changed package script" };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const registry = new Map<string, HarnessAdapter>([[adapter.id, adapter]]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "fix implementation only",
      mode: "agent",
      harnesses: [adapter.id],
      tests: [shellGate("true")],
      n: 1,
    });
    expect(legacyOutcome(res)).toBe("blocked");
    const review = readFileSync(join(res.runDir, "reviews", "a01.yaml"), "utf8");
    expect(review).toContain("level: critical");
    expect(review).toContain("candidate changed protected path");
    expect(review).toContain("severity: BLOCK");
    const decision = readFileSync(join(res.runDir, "arbitration", "decision.yaml"), "utf8");
    expect(decision).toContain("lifecycle: succeeded");
    expect(decision).toContain("checks: passed");
    expect(decision).toContain("review: blocked");
    expect(decision).toContain("reason: review_blocked");
    const runFacts = readRunFacts(repo, res);
    expect(runFacts.review.blockers).toBeGreaterThan(0);
    expect(runFacts.apply.eligibility?.state).toBe("needs_review");
    expect(runFacts.required_actions.map((action) => action.id)).toEqual([
      "resolve_review_block",
      "record_operator_decision",
    ]);
  });

  function expectAllowedChange(repo: string, res: OrchestratorResult) {
    const facts = readRunFacts(repo, res);
    expect(facts.outcome).toMatchObject({ lifecycle: "succeeded", noChanges: false });
    expect(facts.apply.eligibility?.eligible).toBe(true);
    expect(facts.review.blockers).toBe(0);
    const review = new ArtifactStore(repo).readYaml<{ findings: { severity: string }[] }>(
      join(res.runDir, "reviews/a01.yaml"),
    );
    expect(review!.findings.map((f) => f.severity)).not.toContain("BLOCK");
    return readFileSync(join(res.runDir, "final/patch.diff"), "utf8");
  }

  it("allows explicitly approved existing protected gate path changes", async () => {
    const repo = await initRepo();
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(
      join(repo, "test", "math.test.js"),
      "import test from 'node:test';\ntest('old', () => {});\n",
    );
    await commitFixture(repo, "test/math.test.js", "add test");
    const adapter: HarnessAdapter = {
      ...diffImplementer("approved-test-edit-impl"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          observed_model: "approved-test-edit-model",
        };
        writeFileSync(
          join(spec.cwd, "test", "math.test.js"),
          "import test from 'node:test';\ntest('updated', () => {});\n",
        );
        yield { type: "message", session_id: spec.session_id, ts, text: "updated test" };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const registry = new Map<string, HarnessAdapter>([[adapter.id, adapter]]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "update the tests",
      mode: "agent",
      harnesses: [adapter.id],
      tests: [shellGate("true")],
      protectedPathApprovals: [{ path: "test/**", reason: "test authoring requested" }],
      n: 1,
    });
    const patch = expectAllowedChange(repo, res);
    expect(patch).toContain("+++ b/test/math.test.js");
    expect(patch).toContain("+test('updated', () => {});");
    expect(readRunFacts(repo, res).gates).toMatchObject({ executed: true, state: "passed" });
    const task = new ArtifactStore(repo).readYaml<TaskContract>(
      join(res.runDir, "context/task.yaml"),
    );
    expect(task?.constraints.protected_path_approvals).toEqual([
      { path: "test/**", reason: "test authoring requested" },
    ]);
  });

  it("does not let protected path approval bypass built-in human paths", async () => {
    const repo = await initRepo();
    mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
    writeFileSync(join(repo, ".github", "workflows", "release.yml"), "name: release\n");
    await commitFixture(repo, ".github/workflows/release.yml", "add workflow");
    const adapter: HarnessAdapter = {
      ...diffImplementer("approved-critical-edit-impl"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          observed_model: "approved-critical-edit-model",
        };
        writeFileSync(
          join(spec.cwd, ".github", "workflows", "release.yml"),
          "name: release\non: push\n",
        );
        yield {
          type: "message",
          session_id: spec.session_id,
          ts,
          text: "updated release workflow",
        };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const registry = new Map<string, HarnessAdapter>([[adapter.id, adapter]]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "update workflow",
      mode: "agent",
      harnesses: [adapter.id],
      tests: [shellGate("true")],
      protectedPathApprovals: [
        { path: ".github/workflows/**", reason: "operator approved test path changes" },
      ],
      n: 1,
    });
    expect(legacyOutcome(res)).toBe("blocked");
    const review = readFileSync(join(res.runDir, "reviews", "a01.yaml"), "utf8");
    expect(review).toContain("protected-path change requires human approval");
    expect(review).toContain(".github/workflows/release.yml");
  });

  it("blocks renaming a built-in human path out of the protected glob", async () => {
    const repo = await initRepo();
    mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
    writeFileSync(join(repo, ".github", "workflows", "release.yml"), "name: release\n");
    await commitFixture(repo, ".github/workflows/release.yml", "add workflow");
    const adapter: HarnessAdapter = {
      ...diffImplementer("rename-critical-edit-impl"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          observed_model: "rename-critical-edit-model",
        };
        mkdirSync(join(spec.cwd, "scripts"), { recursive: true });
        await runCapture("git", [
          "-C",
          spec.cwd,
          "mv",
          ".github/workflows/release.yml",
          "scripts/release.yml",
        ]);
        yield {
          type: "message",
          session_id: spec.session_id,
          ts,
          text: "moved release workflow",
        };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const registry = new Map<string, HarnessAdapter>([[adapter.id, adapter]]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "move workflow",
      mode: "agent",
      harnesses: [adapter.id],
      tests: [shellGate("true")],
      n: 1,
    });
    expect(legacyOutcome(res)).toBe("blocked");
    const review = readFileSync(join(res.runDir, "reviews", "a01.yaml"), "utf8");
    expect(review).toContain("protected-path change requires human approval");
    expect(review).toContain(".github/workflows/release.yml");
  });

  it("does not treat newly-created package/test files as protected-path tamper", async () => {
    const repo = await initRepo();
    const adapter: HarnessAdapter = {
      ...diffImplementer("create-test-impl"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          observed_model: "create-test-model",
        };
        mkdirSync(join(spec.cwd, "test"), { recursive: true });
        writeFileSync(
          join(spec.cwd, "package.json"),
          JSON.stringify({ type: "module", scripts: { test: "node --test" } }, null, 2),
        );
        writeFileSync(
          join(spec.cwd, "test", "hello.test.js"),
          "import test from 'node:test';\ntest('ok', () => {});\n",
        );
        yield { type: "message", session_id: spec.session_id, ts, text: "created test scaffold" };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const registry = new Map<string, HarnessAdapter>([[adapter.id, adapter]]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "create test scaffold",
      mode: "agent",
      harnesses: [adapter.id],
      tests: [shellGate("true")],
      n: 1,
    });
    const patch = expectAllowedChange(repo, res);
    expect(patch).toContain("+++ b/package.json");
    expect(patch).toContain("+++ b/test/hello.test.js");
    expect(readRunFacts(repo, res).gates).toMatchObject({ executed: true, state: "passed" });
  });

  it("flows project protected paths into policy for every diff operation and ignores run approvals", async () => {
    const repo = await initRepo();
    mkdirSync(join(repo, ".claudexor"), { recursive: true });
    mkdirSync(join(repo, "protected"), { recursive: true });
    mkdirSync(join(repo, "public"), { recursive: true });
    writeFileSync(
      join(repo, ".claudexor", "config.yaml"),
      "version: 1\nconstraints:\n  protected_paths:\n    - protected/**\n",
    );
    writeFileSync(join(repo, "protected", "modify.txt"), "before\n");
    writeFileSync(join(repo, "protected", "delete.txt"), "delete me\n");
    writeFileSync(join(repo, "protected", "rename-out.txt"), "move out\n");
    writeFileSync(join(repo, "public", "rename-in.txt"), "move in\n");
    await commitFixture(repo, "-A", "add protected-path fixtures");

    const adapter: HarnessAdapter = {
      ...diffImplementer("project-protected-impl"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          observed_model: "project-protected-model",
        };
        writeFileSync(join(spec.cwd, "protected", "create.txt"), "created\n");
        writeFileSync(join(spec.cwd, "protected", "modify.txt"), "after\n");
        unlinkSync(join(spec.cwd, "protected", "delete.txt"));
        renameSync(
          join(spec.cwd, "protected", "rename-out.txt"),
          join(spec.cwd, "public", "renamed-out.txt"),
        );
        renameSync(
          join(spec.cwd, "public", "rename-in.txt"),
          join(spec.cwd, "protected", "renamed-in.txt"),
        );
        yield { type: "message", session_id: spec.session_id, ts, text: "changed files" };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const registry = new Map<string, HarnessAdapter>([[adapter.id, adapter]]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "exercise protected-path operations",
      mode: "agent",
      harnesses: [adapter.id],
      protectedPathApprovals: [
        { path: "protected/**", reason: "approval must narrow only auto-protected paths" },
      ],
      n: 1,
    });

    expect(legacyOutcome(res)).toBe("blocked");
    const taskYaml = readFileSync(join(res.runDir, "context", "task.yaml"), "utf8");
    expect(taskYaml).toContain("protected_paths:\n    - protected/**");
    const review = readFileSync(join(res.runDir, "reviews", "a01.yaml"), "utf8");
    for (const path of [
      "protected/create.txt",
      "protected/modify.txt",
      "protected/delete.txt",
      "protected/rename-out.txt",
      "protected/renamed-in.txt",
    ]) {
      expect(review).toContain(path);
    }
    expect(review).toContain("protected-path change requires human approval");
  });

  it("refuses live in-place protected-path runs before adapter spawn", async () => {
    const repo = await initRepo();
    mkdirSync(join(repo, ".claudexor"), { recursive: true });
    mkdirSync(join(repo, "protected"), { recursive: true });
    writeFileSync(
      join(repo, ".claudexor", "config.yaml"),
      "version: 1\nconstraints:\n  protected_paths:\n    - protected/**\n",
    );
    writeFileSync(join(repo, "protected", "live.txt"), "before\n");
    let spawned = false;
    const adapter: HarnessAdapter = {
      ...diffImplementer("project-protected-live"),
      async *run(spec) {
        spawned = true;
        writeFileSync(join(spec.cwd, "protected", "live.txt"), "after\n");
        yield {
          type: "completed",
          session_id: spec.session_id,
          ts: new Date().toISOString(),
        };
      },
    };
    const orch = new Orchestrator({
      registry: new Map<string, HarnessAdapter>([[adapter.id, adapter]]),
      reviewers: [],
    });

    await expect(
      orch.run({
        repoRoot: repo,
        prompt: "edit protected live file",
        mode: "agent",
        harnesses: [adapter.id],
        inPlace: true,
        n: 1,
      }),
    ).rejects.toThrow(/protected_paths require an isolated execution root/);
    expect(spawned).toBe(false);
    expect(readFileSync(join(repo, "protected", "live.txt"), "utf8")).toBe("before\n");
  });

  it("allows protected-path policy inside a distinct persistent execution root", async () => {
    const repo = await initRepo();
    const isolated = await initRepo();
    mkdirSync(join(repo, ".claudexor"), { recursive: true });
    writeFileSync(
      join(repo, ".claudexor", "config.yaml"),
      "version: 1\nconstraints:\n  protected_paths:\n    - protected/**\n",
    );
    mkdirSync(join(isolated, "protected"), { recursive: true });
    writeFileSync(join(isolated, "protected", "thread.txt"), "before\n");
    await commitFixture(isolated, "protected/thread.txt", "add protected fixture");
    const adapter: HarnessAdapter = {
      ...diffImplementer("project-protected-isolated"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        writeFileSync(join(spec.cwd, "protected", "thread.txt"), "after\n");
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const orch = new Orchestrator({
      registry: new Map<string, HarnessAdapter>([[adapter.id, adapter]]),
      reviewers: [],
    });
    const result = await orch.run({
      repoRoot: repo,
      executionRoot: isolated,
      prompt: "edit protected thread file",
      mode: "agent",
      harnesses: [adapter.id],
      inPlace: true,
      n: 1,
    });

    expect(legacyOutcome(result)).toBe("blocked");
    expect(readFileSync(join(isolated, "protected", "thread.txt"), "utf8")).toBe("after\n");
    expect(existsSync(join(repo, "protected", "thread.txt"))).toBe(false);
  });

  it("does not gate a candidate that misses project protected-path globs", async () => {
    const repo = await initRepo();
    mkdirSync(join(repo, ".claudexor"), { recursive: true });
    writeFileSync(
      join(repo, ".claudexor", "config.yaml"),
      "version: 1\nconstraints:\n  protected_paths:\n    - protected/**\n",
    );
    await commitFixture(repo, "-A", "add protected-path config");
    const adapter = diffImplementer("project-protected-nonmatch");
    const registry = new Map<string, HarnessAdapter>([[adapter.id, adapter]]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "change an unrelated file",
      mode: "agent",
      harnesses: [adapter.id],
      n: 1,
    });

    const patch = expectAllowedChange(repo, res);
    expect(patch).toContain("+++ b/CHANGED.txt");
    expect(patch).toContain("\n+real change\n");
    const task = new ArtifactStore(repo).readYaml<TaskContract>(
      join(res.runDir, "context/task.yaml"),
    );
    expect(task?.constraints.protected_paths).toContain("protected/**");
  });

  it("blocks renaming an existing protected gate path out of the protected glob", async () => {
    const repo = await initRepo();
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(
      join(repo, "test", "math.test.js"),
      "import test from 'node:test';\ntest('ok', () => {});\n",
    );
    await commitFixture(repo, "test/math.test.js", "add test");
    const adapter: HarnessAdapter = {
      ...diffImplementer("rename-test-impl"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          observed_model: "rename-test-model",
        };
        mkdirSync(join(spec.cwd, "src"), { recursive: true });
        await runCapture("git", ["-C", spec.cwd, "mv", "test/math.test.js", "src/math-check.js"]);
        yield { type: "message", session_id: spec.session_id, ts, text: "renamed test" };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const registry = new Map<string, HarnessAdapter>([[adapter.id, adapter]]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "do not edit tests",
      mode: "agent",
      harnesses: [adapter.id],
      tests: [shellGate("true")],
      n: 1,
    });
    expect(legacyOutcome(res)).toBe("blocked");
    const review = readFileSync(join(res.runDir, "reviews", "a01.yaml"), "utf8");
    expect(review).toContain("test/math.test.js");
    expect(review).toContain("severity: BLOCK");
  });

  it("rejects a primary harness outside the selected eligible pool", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["codex", realLikeAdapter("codex", "openai")],
      ["claude", realLikeAdapter("claude", "anthropic")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    await expect(
      orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["codex"],
        primaryHarness: "claude",
      }),
    ).rejects.toThrow(/primary harness 'claude'/);
  });

  function runOutsideDefault(harnesses: string[], primaryHarness?: string) {
    return withScopedConfigDir(async () => {
      const repo = await initRepo();
      const registry = new Map([
        ["cursor", realLikeAdapter("cursor", "google")],
        ["claude", realLikeAdapter("claude", "anthropic")],
      ]);
      writeFileSync(
        join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
        "routing:\n  primary_harness: codex\n",
      );
      return new Orchestrator({ registry, reviewers: [] }).run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses,
        n: 2,
        ...(primaryHarness ? { primaryHarness } : {}),
      });
    });
  }

  it("GH #25: a multi-harness pool missing its configured primary is a structured ambiguity error with a copy-pasteable fix", async () => {
    await expect(runOutsideDefault(["claude", "cursor"])).rejects.toThrow(
      // Names the missing primary, the pool, and the exact copy-pasteable flag.
      /ambiguous primary.*codex.*\[claude, cursor\][\s\S]*--primary-harness claude/i,
    );
  });

  it("GH #25: an explicit --primary-harness inside a multi-harness pool is honored without a duplicate flag", async () => {
    const res = await runOutsideDefault(["cursor", "claude"], "claude");
    expect(res.lifecycle).toBe("succeeded");
    expect(res.candidates.find((c) => c.attemptId === "a01")?.harnessId).toBe("claude");
  });

  it("keeps a generated patch with credential-shaped tokens exactly in every saved copy (INV-146)", async () => {
    const repo = await initRepo();
    const secret = "sk-" + "a".repeat(24);
    const adapter: HarnessAdapter = {
      ...localImplementer("leaky"),
      async *run(spec) {
        writeFileSync(join(spec.cwd, ".env"), `OPENAI_API_KEY=${secret}\n`);
        yield { type: "completed", session_id: spec.session_id, ts: new Date().toISOString() };
      },
    };
    const orch = new Orchestrator({ registry: new Map([["leaky", adapter]]), reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["leaky"],
      n: 1,
    });
    // The candidate is an ordinary working candidate: no refusal and no discarded
    // envelope. Its saved patch copies are the exact patch.
    expect(res.lifecycle).toBe("succeeded");
    expect(res.winner).toBe("a01");
    // `.env` stays a critical-risk path for review (an operator decision), the
    // same verdict a clean `.env` edit gets; it is not a content refusal.
    expect(res.facts).toMatchObject({ review: "blocked", reason: "review_blocked" });
    const finalPatch = readFileSync(join(res.runDir, "final", "patch.diff"), "utf8");
    expect(finalPatch).toContain(`\n+OPENAI_API_KEY=${secret}\n`);
    expect(readFileSync(join(res.runDir, "attempts", "a01", "patch.diff"), "utf8")).toBe(
      finalPatch,
    );
    const workProduct = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
    expect(workProduct).not.toContain("persisted_patch");
    expect(workProduct).not.toContain("secret_like");
    expect(workProduct).toContain(`patch_sha256: ${sha256(finalPatch)}`);
    // No parallel exact-object store: the saved patch is the one exact patch.
    expect(() => readRevertAnchor(repo, sha256(finalPatch))).toThrow();
  });

  it("fails loudly when no available harness can perform the intent", async () => {
    const repo = await initRepo();
    let configuredPrimaryRan = false;
    const configuredPrimary: HarnessAdapter = {
      ...realLikeAdapter("codex"),
      async *run(spec) {
        configuredPrimaryRan = true;
        yield { type: "completed", session_id: spec.session_id, ts: new Date().toISOString() };
      },
    };
    const registry = new Map<string, HarnessAdapter>([
      ["raw-ish", noImplementAdapter("raw-ish")],
      ["codex", configuredPrimary],
    ]);
    const res = await withScopedConfigDir(async () => {
      writeFileSync(
        join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
        "routing:\n  primary_harness: codex\n",
      );
      const orch = new Orchestrator({ registry, reviewers: [] });
      return orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["raw-ish"],
        n: 1,
      });
    });
    expect(legacyOutcome(res)).toBe("failed");
    expect(res.candidates).toEqual([]);
    expect(configuredPrimaryRan).toBe(false);
    // QA-043: an explicitly selected incompatible lane now fails loudly by NAME
    // at routing preflight (a per-lane refusal), not the generic empty-pool
    // "no harness can perform" message.
    expect(res.summary).toMatch(/raw-ish.*cannot/i);
    expect(readFileSync(join(res.runDir, "context", "context_error.md"), "utf8")).toMatch(
      /raw-ish.*cannot/i,
    );
  });

  it("records an ask routing failure as inspectable artifacts instead of crashing the run", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([["raw-ish", noImplementAdapter("raw-ish")]]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "2+2?",
      mode: "ask",
      harnesses: ["raw-ish"],
    });
    expect(legacyOutcome(res)).toBe("failed");
    // QA-043: explicit single-lane refusal is a loud per-lane message by name.
    expect(res.summary).toMatch(/raw-ish.*cannot/i);
    expect(existsSync(join(res.runDir, "context", "context_error.md"))).toBe(true);
    expect(readFileSync(join(res.runDir, "final", "summary.md"), "utf8")).toContain(
      "Lifecycle: failed",
    );
  });

  it("carries an Ask prompt and its delivered answer verbatim into the next turn", async () => {
    const repo = await initRepo();
    const prompt = "\tShow the indented block.  \r\n";
    const answer = "    first line  \r\n\tsecond line  \n\n";
    const asker = finalTextAdapter(answer);
    const orch = new Orchestrator({ registry: new Map([[asker.id, asker]]), reviewers: [] });
    const run = { repoRoot: repo, mode: "ask" as const, harnesses: [asker.id] };
    const first = await orch.run({ ...run, prompt });
    expect(first.lifecycle).toBe("succeeded");
    const task = new ArtifactStore(repo).readYaml<TaskContract>(
      join(first.runDir, "context/task.yaml"),
    );
    expect(task?.user_intent.raw).toBe(prompt);
    const saved = `# Answer\n\n${answer}\n`;
    expect(readFileSync(join(first.runDir, "final", "answer.md"), "utf8")).toBe(saved);
    expect(readContinuationEvidence(first.runDir).output).toBe(saved);

    const next = await orch.run({
      ...run,
      prompt: "Explain the indentation.",
      threadId: "th-verbatim",
      threadContinuity: {
        turnId: "t2",
        profileId: null,
        priorTurns: [{ id: "t1", prompt: task!.user_intent.raw, runId: first.runId }],
        laneCheckpoints: [],
      },
    });
    expect(next.lifecycle).toBe("succeeded");
    expect(readFileSync(join(next.runDir, "context", "THREAD.md"), "utf8")).toContain(
      `**User asked:**\n\n${prompt}\n\n**The assistant answered:**\n\n${saved}\n`,
    );
  });

  it("treats a whitespace-only ask answer exactly like an empty one (no phantom deliverable)", async () => {
    // Symmetry with the plan path's trim: on a constrained route the D-16
    // envelope's `output` slot arrives VERBATIM, and the artifact wrapper
    // heading makes final/answer.md non-empty by construction — an untrimmed
    // whitespace answer used to claim deliverable_present=true for
    // effectively no output.
    const repo = await initRepo();
    const base = askAdapter("asker", function* (sessionId) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: sessionId, ts };
      yield {
        type: "message",
        session_id: sessionId,
        ts,
        text: JSON.stringify({
          work_report: { state: "completed", required_inputs: [] },
          output: "   \n\t ",
        }),
      };
      yield { type: "completed", session_id: sessionId, ts };
    });
    const asker: HarnessAdapter = {
      ...base,
      async discover() {
        return HarnessManifest.parse({
          id: "asker",
          display_name: "asker",
          kind: "local_cli",
          provider_family: "openai",
          capabilities: {
            plan: true,
            review: true,
            read_files: true,
            web_policy: "tools",
            work_report_transport: "constrained",
            json_schema_output: true,
            structured_output_channel: "final_message",
          },
          access_profiles_supported: ["readonly"],
        });
      },
    };
    const res = await new Orchestrator({
      registry: new Map([["asker", asker]]),
      reviewers: [],
    }).run({ repoRoot: repo, prompt: "2+2?", mode: "ask", harnesses: ["asker"] });

    // The effectively empty answer is normalized to the same honest marker an
    // empty answer gets — raw whitespace is never shipped as content.
    expect(readFileSync(join(res.runDir, "final", "answer.md"), "utf8")).toContain("(no output)");
    const telemetry = new ArtifactStore(repo).readYaml<{
      attempts?: Array<{ outcome?: { deliverable_present?: boolean; status?: string } }>;
    }>(join(res.runDir, "final", "telemetry.yaml"));
    expect(telemetry?.attempts?.[0]?.outcome?.deliverable_present).toBe(false);
    // Terminal axes: the adapter completed CLEANLY with an honestly empty
    // answer — that is a succeeded run with no deliverable, never a fake
    // harness failure (the trim fix must not convert a phantom deliverable
    // into a phantom harness error). The attempt record agrees: a clean
    // empty completion is a success, not a fake contract failure.
    expect(telemetry?.attempts?.[0]?.outcome?.status).toBe("success");
    expect(res.lifecycle).toBe("succeeded");
    expect(res.facts.reason ?? null).toBeNull();
  });

  it("an ask harness ERROR with no deliverable still fails the run (honest-empty never masks a real failure)", async () => {
    const repo = await initRepo();
    const asker = askAdapter("asker", function* (sessionId) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: sessionId, ts };
      yield { type: "error", session_id: sessionId, ts, error: "vendor process crashed" };
    });
    const res = await new Orchestrator({
      registry: new Map([["asker", asker]]),
      reviewers: [],
    }).run({ repoRoot: repo, prompt: "2+2?", mode: "ask", harnesses: ["asker"] });
    expect(res.lifecycle).toBe("failed");
    expect(res.facts.reason).toBe("harness_failed");
    expect(readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8")).toContain(
      "vendor process crashed",
    );
  });

  it("a deliverable-less ask still hard-fails on an unrecovered tool error", async () => {
    // The honest-empty completion (previous tests) applies only to a CLEAN
    // attempt: with no deliverable, the first unrecovered tool error stays a
    // hard harness failure (INV-043/INV-044 deliverable exception).
    const repo = await initRepo();
    const asker = askAdapter("asker", function* (sessionId) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: sessionId, ts };
      yield {
        type: "tool_call",
        session_id: sessionId,
        ts,
        text: "Bash",
        tool: { name: "Bash", kind: "command", use_id: "t1", target: "cat notes.md" },
      };
      yield {
        type: "tool_result",
        session_id: sessionId,
        ts,
        tool: {
          name: "Bash",
          kind: "command",
          use_id: "t1",
          status: "error",
          error_summary: "command not found",
        },
      };
      yield { type: "completed", session_id: sessionId, ts };
    });
    const res = await new Orchestrator({
      registry: new Map([["asker", asker]]),
      reviewers: [],
    }).run({ repoRoot: repo, prompt: "2+2?", mode: "ask", harnesses: ["asker"] });
    expect(res.lifecycle).toBe("failed");
    expect(res.facts.reason).toBe("harness_failed");
    expect(readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8")).toContain(
      "failed without recovery",
    );
  });

  it("a native sub-agent's failed command is a warning once the ROOT thread delivered its final", async () => {
    // The codex app-server adapter owns finality by ROOT thread: a sub-agent's
    // command failure stays tagged timeline evidence, its text is a status row
    // (never a message), and the typed final is the root's. With the root
    // deliverable present the orchestrator keeps the answer and discloses the
    // child's error as a warning — it no longer escalates through
    // unrecoveredToolErrorFailure as "failed without recovery".
    const repo = await initRepo();
    const child = {
      native_thread_id: "thread-child",
      native_turn_id: "turn-child",
      subagent: true,
    };
    const asker = askAdapter("asker", function* (sessionId) {
      const ts = new Date().toISOString();
      yield {
        type: "started",
        session_id: sessionId,
        ts,
        payload: { native_session_id: "thread-root", native_turn_id: "turn-root" },
      };
      yield {
        type: "tool_call",
        session_id: sessionId,
        ts,
        text: "cat missing.py",
        tool: { name: "command", kind: "command", use_id: "cmd-child", target: "cat missing.py" },
        payload: { status: "inProgress", item_id: "cmd-child", ...child },
      };
      yield {
        type: "tool_result",
        session_id: sessionId,
        ts,
        text: "tool_result: error: cat: missing.py: No such file or directory",
        tool: {
          name: "command",
          kind: "command",
          use_id: "cmd-child",
          target: "cat missing.py",
          status: "error",
          exit_code: 1,
          error_summary: "cat: missing.py: No such file or directory",
        },
        payload: { exit_code: 1, status: "failed", item_id: "cmd-child", ...child },
      };
      yield {
        type: "status",
        session_id: sessionId,
        ts,
        text: "[]\nNO_FINDINGS",
        payload: { code: "subagent_message", ...child },
      };
      yield {
        type: "message",
        session_id: sessionId,
        ts,
        text: "Root verdict: PASS",
        final: true,
        payload: { final_source: "last_agent_message" },
      };
      yield {
        type: "completed",
        session_id: sessionId,
        ts,
        payload: {
          native_session_id: "thread-root",
          native_turn_id: "turn-root",
          subagent_threads: 1,
        },
      };
    });
    const res = await new Orchestrator({
      registry: new Map([["asker", asker]]),
      reviewers: [],
    }).run({ repoRoot: repo, prompt: "review", mode: "ask", harnesses: ["asker"] });
    expect(res.lifecycle).toBe("succeeded");
    expect(res.facts.reason ?? null).toBeNull();
    expect(existsSync(join(res.runDir, "final", "failure.yaml"))).toBe(false);
    const answer = readFileSync(join(res.runDir, "final", "answer.md"), "utf8");
    expect(answer).toContain("Root verdict: PASS");
    expect(answer).not.toContain("NO_FINDINGS");
    const telemetry = new ArtifactStore(repo).readYaml<{
      attempts?: Array<{ outcome?: Record<string, unknown> }>;
    }>(join(res.runDir, "final", "telemetry.yaml"));
    expect(telemetry?.attempts?.[0]?.outcome).toMatchObject({
      deliverable_present: true,
      harness_errored: false,
      tool_warnings_count: 1,
      status: "success_with_warnings",
    });
  });

  it("QA-050: a zero-budget Ask refusal is a typed budget failure (phase=budget, code=finite_zero, route preserved) with budget remediation, never auth/setup", async () => {
    const repo = await initRepo();
    const asker = askAdapter("asker", function* (sessionId) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: sessionId, ts };
      yield { type: "message", session_id: sessionId, ts, text: "should never run" };
      // A receipt the adapter might return cannot authorize the send.
      yield { type: "usage", session_id: sessionId, ts, usage: { cost_usd: 0 } };
      yield { type: "completed", session_id: sessionId, ts };
    });
    let started = false;
    const inner = asker.run.bind(asker);
    asker.run = (spec) => {
      started = true;
      return inner(spec);
    };
    const res = await new Orchestrator({
      registry: new Map([["asker", asker]]),
      reviewers: [],
    }).run({
      repoRoot: repo,
      prompt: "Answer only ZERO_BUDGET_CANARY",
      mode: "ask",
      harnesses: ["asker"],
      paidBudget: { kind: "finite", maxUsd: 0 },
    });
    // The safety gate refused BEFORE the harness spawned.
    expect(started).toBe(false);
    expect(res.lifecycle).toBe("failed");
    expect(res.facts.reason).toBe("budget_exhausted");
    const events = readRunEvents(res.runDir);
    expect(events.filter((event) => event.type === "budget.lease.created")).toMatchObject([
      {
        payload: { granted: false, denied: "finite_zero", attempt_id: "a01", harness_id: "asker" },
      },
    ]);
    expect(
      events.filter(
        (event) => event.type === "budget.observation" && event.payload.kind === "spend",
      ),
    ).toEqual([]);
    const raw = new ArtifactStore(repo).readYaml(join(res.runDir, "final/failure.yaml"));
    const failure = RunFailure.parse(raw);
    expect(failure).toMatchObject({
      phase: "budget",
      category: "budget",
      code: "finite_zero",
      harnessId: "asker",
      attemptId: "a01",
    });
    expect(failure.safeMessage).toContain("asker");
    const advice = failure.nextActions.join("\n");
    expect(advice).toMatch(/--max-usd|Budget/);
    expect(advice).toMatch(/Exact Retry/i);
    expect(advice).not.toMatch(/auth|log ?in|log ?out|sign ?in|setup|credential/i);
    expect(JSON.stringify(raw)).not.toMatch(/[Cc]heck harness authentication|Retry after setup/);
    // The diagnostic heading is the budget cause, not "Harness Error".
    expect(readFileSync(join(res.runDir, "context", "context_error.md"), "utf8")).toMatch(
      /Budget Denied/,
    );
  });

  it.each([
    {
      mode: "ask",
      id: "asker",
      intent: "explain",
      resourceId: "res-1",
      name: "note.txt",
      bytes: "hello\n",
    },
    {
      mode: "plan",
      id: "planner",
      intent: "plan",
      resourceId: "res-plan-1",
      name: "brief.txt",
      bytes: "PLAN_ATTACHMENT_SENTINEL\n",
    },
  ] as const)(
    "forwards the $mode attachment and its source bytes to $id",
    async ({ mode, id, intent, resourceId, name, bytes }) => {
      const repo = await initRepo();
      const path = join(repo, name);
      writeFileSync(path, bytes);
      const attachment = {
        resource_id: resourceId,
        kind: "file" as const,
        mime: "text/plain",
        name,
        sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        size_bytes: Buffer.byteLength(bytes),
        path,
      };
      const seen: {
        intent: string;
        attachments: HarnessRunSpec["attachments"];
        body: string | undefined;
      }[] = [];
      const adapter: HarnessAdapter = {
        id,
        async discover() {
          return HarnessManifest.parse({
            id,
            display_name: id,
            kind: "local_cli",
            provider_family: "openai",
            capabilities: mode === "plan" ? { plan: true, read_files: true } : { read_files: true },
            capability_profile: {
              attachment_inputs: [
                {
                  kind: "file",
                  mime_types: ["text/plain"],
                  max_bytes: 1024,
                  max_count: 1,
                  transport: "text_inline",
                },
              ],
            },
            access_profiles_supported: ["readonly"],
          });
        },
        async doctor() {
          return ConformanceReport.parse({
            harness_id: id,
            status: "ok",
            enabled_intents: [intent],
          });
        },
        async *run(spec) {
          const file = spec.attachments[0];
          seen.push({
            intent: spec.intent,
            attachments: spec.attachments,
            body: file && readFileSync(file.path, "utf8"),
          });
          const ts = new Date().toISOString();
          yield { type: "started", session_id: spec.session_id, ts };
          yield {
            type: "message",
            session_id: spec.session_id,
            ts,
            text: mode === "ask" ? "saw the note" : "Plan from brief",
          };
          yield { type: "completed", session_id: spec.session_id, ts };
        },
      };
      const res = await new Orchestrator({ registry: new Map([[id, adapter]]), reviewers: [] }).run(
        {
          repoRoot: repo,
          prompt: mode === "ask" ? "Read this attachment" : "Plan from the attached brief",
          mode,
          harnesses: [id],
          attachments: [{ ...attachment }],
        },
      );
      expect(legacyOutcome(res)).toBe("success");
      expect(seen).toEqual([{ intent, attachments: [attachment], body: bytes }]);
    },
  );

  function answeringAdapter(id = "asker") {
    return askAdapter(id, function* (sessionId) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: sessionId, ts };
      yield { type: "message", session_id: sessionId, ts, text: "4" };
      yield { type: "completed", session_id: sessionId, ts };
    });
  }

  it.each([false, true])(
    "refuses unknown credentials before any Ask launch (explicit pool: %s)",
    async (explicit) => {
      const repo = await initRepo();
      await withScopedConfigDir(async (configDir) => {
        if (!explicit) {
          writeFileSync(
            join(configDir, "config.yaml"),
            [
              "credential_profiles:",
              "  - profile_id: off",
              "    harness_id: asker",
              "    display_name: Off",
              "    credential_kind: api_key",
              "    secret_ref: 'openai:off'",
              "    enabled: false",
              "",
            ].join("\n"),
          );
        }
        const asker = answeringAdapter();
        const calls = vi.spyOn(asker, "run");
        const orchestrator = new Orchestrator({
          registry: new Map([[asker.id, asker]]),
          reviewers: [],
        });
        const input = { repoRoot: repo, prompt: "2+2?", mode: "ask" as const };
        const ghost = await orchestrator.run({
          ...input,
          credentialProfileId: "ghost",
          ...(explicit ? { harnesses: [asker.id] } : {}),
        });
        expect(legacyOutcome(ghost)).toBe("failed");
        expect(ghost.summary).toMatch(/credential profile "ghost" is not registered/);
        if (!explicit) {
          const off = await orchestrator.run({ ...input, credentialProfileId: "off" });
          expect(legacyOutcome(off)).toBe("failed");
          expect(off.summary).toMatch(/credential profile "off" is disabled/);
        }
        expect(calls).not.toHaveBeenCalled();
      });
    },
  );

  it("stamps the resolved credential profile on BOTH the read-only and candidate lane specs (INV-135)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        [
          "credential_profiles:",
          "  - profile_id: work",
          "    harness_id: asker",
          "    display_name: Work",
          "    credential_kind: api_key",
          "    secret_ref: 'openai:work'",
          "  - profile_id: work",
          "    harness_id: fake-impl",
          "    display_name: Work",
          "    credential_kind: api_key",
          "    secret_ref: 'openai:work'",
          "",
        ].join("\n"),
      );
      const asker = answeringAdapter();
      const ask = vi.spyOn(asker, "run");
      const askRes = await new Orchestrator({
        registry: new Map([["asker", asker]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        credentialProfileId: "work",
      });
      expect(legacyOutcome(askRes)).toBe("success");
      expect(ask.mock.calls.map(([spec]) => spec.credential_profile)).toMatchObject([
        { profile_id: "work", credential_kind: "api_key", harness_id: "asker" },
      ]);
      const impl = diffImplementer("fake-impl");
      const agent = vi.spyOn(impl, "run");
      const agentRes = await new Orchestrator({
        registry: new Map([["fake-impl", impl]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "do it",
        mode: "agent",
        harnesses: ["fake-impl"],
        n: 1,
        credentialProfileId: "work",
      });
      expect(agentRes.lifecycle).toBe("succeeded");
      expect(agent.mock.calls.map(([spec]) => spec.credential_profile)).toMatchObject([
        { profile_id: "work", credential_kind: "api_key", harness_id: "fake-impl" },
      ]);
    });
  });

  function recordAsk() {
    const seen: unknown[] = [];
    const prefs: string[] = [];
    const asker = answeringAdapter();
    const inner = asker.run.bind(asker);
    asker.run = (spec) => {
      seen.push(spec.credential_profile);
      prefs.push(spec.auth_preference ?? "auto");
      return inner(spec);
    };
    return { asker, seen, prefs };
  }

  it("routes an unpinned run to the native default (no profile); an explicit pin selects a profile (INV-135; F1: Active removed)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        [
          "credential_profiles:",
          "  - profile_id: work",
          "    harness_id: asker",
          "    display_name: Work",
          "    credential_kind: api_key",
          "    secret_ref: 'openai:work'",
          "  - profile_id: alt",
          "    harness_id: asker",
          "    display_name: Alt",
          "    credential_kind: api_key",
          "    secret_ref: 'openai:alt'",
          "harnesses:",
          "  asker: {}",
          "",
        ].join("\n"),
      );
      // No pin → the native default subject (no credential profile). Enabled
      // profiles never become a silent auto-default (F1: Active removed).
      const a = recordAsk();
      const activeRes = await new Orchestrator({
        registry: new Map([["asker", a.asker]]),
        reviewers: [],
      }).run({ repoRoot: repo, prompt: "2+2?", mode: "ask", harnesses: ["asker"] });
      expect(legacyOutcome(activeRes)).toBe("success");
      expect(a.seen).toEqual([null]);

      // An explicit --profile pin selects that profile.
      const b = recordAsk();
      const pinnedRes = await new Orchestrator({
        registry: new Map([["asker", b.asker]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        credentialProfileId: "alt",
      });
      expect(legacyOutcome(pinnedRes)).toBe("success");
      expect(b.seen).toMatchObject([{ profile_id: "alt" }]);
    });
  });

  it("excludes the native/CLI login when native_credentials_enabled=false; an unpinned run refuses naming the setting; an explicit pin still routes (INV-135; F1)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      // Native disabled, no rows, no pin, SUBSCRIPTION-only preference →
      // nothing routable, refuse LOUDLY naming the setting; never silently
      // fall back into the login (INV-135).
      writeFileSync(
        join(configDir, "config.yaml"),
        ["harnesses:", "  asker:", "    native_credentials_enabled: false", ""].join("\n"),
      );
      const off = recordAsk();
      const refused = await new Orchestrator({
        registry: new Map([["asker", off.asker]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        authPreference: "subscription",
      });
      expect(legacyOutcome(refused)).toBe("failed");
      expect(refused.summary).toMatch(/native_credentials_enabled=false/);
      expect(off.seen).toHaveLength(0);

      // Same exclusion under the default `auto` preference (Q3=A): auto never
      // silently takes the paid route — the run refuses typed instead of
      // spawning, and nothing ever falls back INTO the disabled login.
      const autoOff = recordAsk();
      const autoRefused = await new Orchestrator({
        registry: new Map([["asker", autoOff.asker]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
      });
      expect(legacyOutcome(autoRefused)).toBe("failed");
      expect(autoOff.seen).toHaveLength(0);

      // Only the EXPLICIT api_key preference opts the run onto the typed
      // PAID route (INV-061) — the spec carries auth_preference=api_key so
      // the adapter can never spawn back INTO the disabled login, and the
      // fallback is disclosed.
      const paid = recordAsk();
      const paidEvents: string[] = [];
      const paidRes = await new Orchestrator({
        registry: new Map([["asker", paid.asker]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        authPreference: "api_key",
        onEvent: (event) => paidEvents.push(event.type),
      });
      expect(legacyOutcome(paidRes)).toBe("success");
      expect(paid.seen).toEqual([null]);
      expect(paid.prefs).toEqual(["api_key"]);
      expect(paidEvents).toContain("route.account.pool_exhausted");

      // Native disabled but an explicit --profile pin is given → the pin routes.
      writeFileSync(
        join(configDir, "config.yaml"),
        [
          "credential_profiles:",
          "  - profile_id: work",
          "    harness_id: asker",
          "    display_name: Work",
          "    credential_kind: api_key",
          "    secret_ref: 'openai:work'",
          "harnesses:",
          "  asker:",
          "    native_credentials_enabled: false",
          "",
        ].join("\n"),
      );
      const on = recordAsk();
      const routed = await new Orchestrator({
        registry: new Map([["asker", on.asker]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        credentialProfileId: "work",
      });
      expect(legacyOutcome(routed)).toBe("success");
      expect(on.seen[0]).toMatchObject({ profile_id: "work" });
    });
  });

  function loginProfiles(configDir: string, harness: string, ids: string[]) {
    return ids.map((id) => ({
      harness_id: harness,
      profile_id: id,
      display_name: id.slice(0, 1).toUpperCase() + id.slice(1),
      credential_kind: "config_dir_login",
      isolation_locator: join(configDir, "profiles", `${harness}-${id}`),
    }));
  }

  function writeRotatingProfiles(
    configDir: string,
    harness: string,
    ids: string[],
    options: { eligible?: string[]; runtime?: typeof shortBackoff } = {},
  ) {
    writeFileSync(
      join(configDir, "config.yaml"),
      JSON.stringify({
        credential_profiles: loginProfiles(configDir, harness, ids),
        runtime: options.runtime,
        harnesses: {
          [harness]: {
            profile_policy: { limit_action: "rotate", rotation_eligible: options.eligible },
          },
        },
      }),
    );
  }

  const limited: Pick<HarnessAdapter, "id" | "discover" | "doctor" | "probeCredentialProfile"> = {
    ...localImplementer("limited", "local"),
    async probeCredentialProfile(profile) {
      return {
        profile_id: profile.profile_id,
        harness_id: "limited",
        availability: "available",
        verification: "passed",
        verification_source: "local_store",
        detail: "fixture profile verified",
        last_verified_at: new Date().toISOString(),
      };
    },
  };

  it("reactively rotates an UNPINNED pool row on a TYPED vendor limit — new session, new profile, provenance (W5.4, unified model)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "limited", ["a", "b", "c"]);
      const spawns: Array<{ profile: string | null; session: string }> = [];
      let refused = false;
      const rechecked: string[] = [];
      const adapter: HarnessAdapter = {
        ...limited,
        async probeCredentialProfile(profile) {
          if (refused && spawns.length === 1) rechecked.push(profile.profile_id);
          return {
            profile_id: profile.profile_id,
            harness_id: "limited",
            availability: profile.profile_id === "b" ? "unavailable" : "available",
            verification: profile.profile_id === "b" ? "failed" : "passed",
            verification_source: "local_store",
            detail:
              profile.profile_id === "b" ? "profile login expired" : "fixture profile verified",
            last_verified_at: new Date().toISOString(),
          };
        },
        async *run(spec) {
          const ts = new Date().toISOString();
          spawns.push({
            profile: spec.credential_profile?.profile_id ?? null,
            session: spec.session_id,
          });
          yield {
            type: "started",
            session_id: spec.session_id,
            ts,
            credential_profile_id: spec.credential_profile?.profile_id,
            payload: { native_session_id: `native-${spawns.length}` },
          };
          if (spawns.length === 1) {
            // The TYPED vendor-limit signal, then a terminating error with an
            // EMPTY deliverable — exactly the rotation_retry_eligible shape.
            yield {
              type: "status",
              session_id: spec.session_id,
              ts,
              text: "api_retry: rate limited",
              status: { kind: "api_retry", error_category: "rate_limit" },
              rate_limit: { resets_at: null, retry_delay_ms: 60_000 },
            };
            yield {
              type: "error",
              session_id: spec.session_id,
              ts,
              error: "vendor rate limit exhausted",
            };
            refused = true;
            yield { type: "completed", session_id: spec.session_id, ts };
            return;
          }
          writeFileSync(join(spec.cwd, "CHANGED.txt"), "made it\n");
          yield { type: "message", session_id: spec.session_id, ts, text: "Implemented." };
          yield { type: "completed", session_id: spec.session_id, ts };
        },
      };
      const events: string[] = [];
      const res = await new Orchestrator({
        registry: new Map([["limited", adapter]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "do it",
        mode: "agent",
        harnesses: ["limited"],
        n: 1,
        onEvent: (event) => events.push(event.type),
      });
      expect(legacyOutcome(res)).toBe("success");
      // The UNPINNED pool selects "a" (deterministic id tie-break among
      // unknown-quota rows); the typed vendor limit rotates to the next READY
      // pool sibling — b's expired login is skipped, c spawns fresh.
      expect(spawns.map((s) => s.profile)).toEqual(["a", "c"]);
      // Count only probes between the failed try and its replacement.
      expect(rechecked).toEqual(expect.arrayContaining(["a", "b", "c"]));
      // Failover is a NEW vendor session under the new credential.
      expect(new Set(spawns.map((s) => s.session)).size).toBe(2);
      expect(events).toContain("route.profile.rotated");
      // The run's auth-route receipt carries the EFFECTIVE profile of the
      // c is the replacement, b was never ready.
      const telemetry = new ArtifactStore(repo).readYaml<{
        auth_route?: { profile_id?: string | null };
      }>(join(res.runDir, "final", "telemetry.yaml"));
      expect(telemetry?.auth_route?.profile_id).toBe("c");
      // The APPLIED facts must agree with the route receipt. This block is
      // derived once before spawn, so a rotation left it naming the requested
      // "a" — a run's own record claiming a credential that never ran it.
      const attempt = new ArtifactStore(repo).readYaml<{
        credential_profile_applied?: string | null;
      }>(join(res.runDir, "attempts", "a01", "attempt.yaml"));
      expect(attempt?.credential_profile_applied).toBe("c");
    });
  });

  it("an UNPINNED thread turn stays on its bound account; an unusable binding switches with a DISCLOSED lane switch (D-U1 order 2, Q1=A)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        JSON.stringify({ credential_profiles: loginProfiles(configDir, "asker", ["a", "b"]) }),
      );
      const mk = (unreadyId: string | null) => {
        const seen: Array<string | null> = [];
        const asker = askAdapter("asker", function* (sessionId) {
          const ts = new Date().toISOString();
          yield { type: "started", session_id: sessionId, ts };
          yield { type: "message", session_id: sessionId, ts, text: "4" };
          yield { type: "completed", session_id: sessionId, ts };
        });
        asker.probeCredentialProfile = async (profile) => ({
          profile_id: profile.profile_id,
          harness_id: "asker",
          availability: profile.profile_id === unreadyId ? "unavailable" : "available",
          verification: profile.profile_id === unreadyId ? "failed" : "passed",
          verification_source: "local_store",
          detail: profile.profile_id === unreadyId ? "login expired" : "fixture verified",
          last_verified_at: new Date().toISOString(),
        });
        const inner = asker.run.bind(asker);
        asker.run = (spec) => {
          seen.push(spec.credential_profile?.profile_id ?? null);
          return inner(spec);
        };
        return { asker, seen };
      };
      // Healthy binding: the thread stays on "b" even though the pool's
      // deterministic tie-break would pick "a" — stickiness beats ranking.
      const sticky = mk(null);
      const stickyEvents: string[] = [];
      const stickyRes = await new Orchestrator({
        registry: new Map([["asker", sticky.asker]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        threadAccountBindings: { asker: "b" },
        onEvent: (event) => stickyEvents.push(event.type),
      });
      expect(legacyOutcome(stickyRes)).toBe("success");
      expect(sticky.seen).toEqual(["b"]);
      expect(stickyEvents).not.toContain("route.account.lane_switch");

      // The bound account became unusable: the run switches to the pool
      // sibling and DISCLOSES the lane switch — never silent (Q1=A).
      const switched = mk("b");
      const switchedEvents: string[] = [];
      const switchedRes = await new Orchestrator({
        registry: new Map([["asker", switched.asker]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        threadAccountBindings: { asker: "b" },
        onEvent: (event) => switchedEvents.push(event.type),
      });
      expect(legacyOutcome(switchedRes)).toBe("success");
      expect(switched.seen).toEqual(["a"]);
      expect(switchedEvents).toContain("route.account.lane_switch");
    });
  });

  it("an EXPLICIT pin never rotates on a typed vendor limit — strict, the attempt fails with its evidence (D-U6)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "limited", ["a", "c"]);
      const spawns: Array<string | null> = [];
      const adapter: HarnessAdapter = {
        ...limited,
        async *run(spec) {
          const ts = new Date().toISOString();
          spawns.push(spec.credential_profile?.profile_id ?? null);
          yield { type: "started", session_id: spec.session_id, ts };
          yield {
            type: "status",
            session_id: spec.session_id,
            ts,
            text: "api_retry: rate limited",
            status: { kind: "api_retry", error_category: "rate_limit" },
            rate_limit: { resets_at: null, retry_delay_ms: 60_000 },
          };
          yield { type: "error", session_id: spec.session_id, ts, error: "vendor rate limit" };
          yield { type: "completed", session_id: spec.session_id, ts };
        },
      };
      const events: string[] = [];
      const res = await new Orchestrator({
        registry: new Map([["limited", adapter]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "do it",
        mode: "agent",
        harnesses: ["limited"],
        n: 1,
        credentialProfileId: "a",
        onEvent: (event) => events.push(event.type),
      });
      // The pinned account hit its vendor limit: no silent rotation onto "c",
      // and the attempt terminalizes TYPED (`subscription_window_exhausted`)
      // instead of burning same-profile transient retries on the refused
      // subject (D-U6 strict pin + the A5 ordering, preserved for pins).
      expect(legacyOutcome(res)).toBe("failed");
      expect(spawns).toEqual(["a"]);
      expect(events).not.toContain("route.profile.rotated");
      expect(events).not.toContain("route.transient.retry_scheduled");
      const failure = new ArtifactStore(repo).readYaml<Record<string, unknown>>(
        join(res.runDir, "final", "failure.yaml"),
      );
      expect(failure).toMatchObject({
        category: "harness_unavailable",
        code: "subscription_window_exhausted",
      });
    });
  });

  it("resume never crosses profiles at the ENGINE boundary — A→B, A→default, default→A (INV-135)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        [
          "credential_profiles:",
          "  - profile_id: b",
          "    harness_id: asker",
          "    display_name: B",
          "    credential_kind: api_key",
          "    secret_ref: 'openai:b'",
          "",
        ].join("\n"),
      );
      const resumes: Array<string | null> = [];
      const asker = answeringAdapter();
      const askerRun = asker.run.bind(asker);
      asker.run = (spec) => {
        resumes.push(spec.resume_session_id);
        return askerRun(spec);
      };
      const orch = () => new Orchestrator({ registry: new Map([["asker", asker]]), reviewers: [] });
      // A→B: session cached under profile "a", turn runs as profile "b" → fresh.
      await orch().run({
        repoRoot: repo,
        prompt: "q1",
        mode: "ask",
        harnesses: ["asker"],
        credentialProfileId: "b",
        resumeSessions: { asker: { sessionId: "sess-a", profileId: "a" } },
      });
      // A→default: cached under "a", turn runs as engine default → fresh.
      await orch().run({
        repoRoot: repo,
        prompt: "q2",
        mode: "ask",
        harnesses: ["asker"],
        resumeSessions: { asker: { sessionId: "sess-a", profileId: "a" } },
      });
      // default→A(b): cached under default, turn runs as "b" → fresh.
      await orch().run({
        repoRoot: repo,
        prompt: "q3",
        mode: "ask",
        harnesses: ["asker"],
        credentialProfileId: "b",
        resumeSessions: { asker: { sessionId: "sess-default", profileId: null } },
      });
      // Exact match (b→b) resumes.
      await orch().run({
        repoRoot: repo,
        prompt: "q4",
        mode: "ask",
        harnesses: ["asker"],
        credentialProfileId: "b",
        resumeSessions: { asker: { sessionId: "sess-b", profileId: "b" } },
      });
      expect(resumes).toEqual([null, null, null, "sess-b"]);
    });
  });

  it("read-only THREAD ask records its native session per lane and the NEXT lane turn resumes it in the SAME durable home (INV-034)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async () => {
      const spawns: Array<{ resume: string | null; home?: string; codexHome?: string }> = [];
      const asker = askAdapter("asker", function* (sessionId) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: sessionId,
          ts,
          payload: { native_session_id: "nat-asker-1" },
        };
        yield { type: "message", session_id: sessionId, ts, text: "4" };
        yield { type: "completed", session_id: sessionId, ts };
      });
      const askerRun = asker.run.bind(asker);
      asker.run = (spec) => {
        spawns.push({
          resume: spec.resume_session_id,
          home: spec.env?.["HOME"],
          codexHome: spec.env?.["CODEX_HOME"],
        });
        return askerRun(spec);
      };
      // A minimal in-memory stand-in for the daemon's per-lane session store.
      const store: Record<string, { sessionId: string; profileId: string | null }> = {};
      const onSessionObserved = (
        harnessId: string,
        nativeSessionId: string,
        _model?: string | null,
        profileId?: string | null,
      ) => {
        store[harnessId] = { sessionId: nativeSessionId, profileId: profileId ?? null };
      };
      const resumeMap = (profileId: string | null) => {
        const out: Record<string, { sessionId: string; profileId: string | null }> = {};
        for (const [h, s] of Object.entries(store)) {
          if ((s.profileId ?? null) === profileId) out[h] = s;
        }
        return out;
      };
      const orch = () => new Orchestrator({ registry: new Map([["asker", asker]]), reviewers: [] });

      // Turn 1: nothing to resume; records nat-asker-1 under the null-default lane.
      await orch().run({
        repoRoot: repo,
        prompt: "q1",
        mode: "ask",
        harnesses: ["asker"],
        threadId: "th-lane",
        resumeSessions: resumeMap(null),
        onSessionObserved,
      });
      // Turn 2: the same lane resumes the recorded native session id.
      await orch().run({
        repoRoot: repo,
        prompt: "q2",
        mode: "ask",
        harnesses: ["asker"],
        threadId: "th-lane",
        resumeSessions: resumeMap(null),
        onSessionObserved,
      });

      expect(spawns[0]?.resume).toBeNull();
      expect(spawns[1]?.resume).toBe("nat-asker-1");
      // Both turns spawned in the SAME durable per-lane home.
      const laneHome = join(projectRuntimeDir(repo), "lanes", "th-lane", "asker-default", "home");
      expect(spawns[0]?.home).toBe(laneHome);
      expect(spawns[1]?.home).toBe(laneHome);
      expect(spawns[0]?.codexHome).toBe(join(laneHome, ".codex"));
      // The lane home PERSISTS after the run (never disposed with it).
      expect(existsSync(laneHome)).toBe(true);

      // A NON-thread read-only ask still gets a DISPOSABLE throwaway home that
      // is deleted after the run.
      await orch().run({
        repoRoot: repo,
        prompt: "q3",
        mode: "ask",
        harnesses: ["asker"],
      });
      const oneShotHome = spawns[2]?.home;
      expect(oneShotHome).toBeDefined();
      expect(oneShotHome).not.toBe(laneHome);
      expect(oneShotHome?.includes("claudexor-ro-")).toBe(true);
      expect(existsSync(oneShotHome as string)).toBe(false);
    });
  });

  it.each([false, true])(
    "uses the selected profile while its default store is logged out (explicit pool: %s)",
    async (explicit) => {
      const repo = await initRepo();
      await withScopedConfigDir(async (configDir) => {
        writeFileSync(
          join(configDir, "config.yaml"),
          [
            "credential_profiles:",
            "  - profile_id: b",
            "    harness_id: asker",
            "    display_name: B",
            "    credential_kind: api_key",
            "    secret_ref: 'openai:b'",
            "",
          ].join("\n"),
        );
        const asker = answeringAdapter();
        const selected = vi.spyOn(asker, "run");
        asker.doctor = async () =>
          ConformanceReport.parse({
            harness_id: "asker",
            status: "unavailable",
            enabled_intents: [],
            reasons: ["not authenticated (default store logged out)"],
          });
        asker.probeCredentialProfile = async (profile) => ({
          profile_id: profile.profile_id,
          harness_id: "asker",
          availability: "available",
          verification: "not_run",
          verification_source: "local_store",
          detail: "secret stored",
          last_verified_at: null,
        });
        const registry = new Map([[asker.id, asker]]);
        // Only the implicit pool competes with a healthy, unrelated default.
        const other = answeringAdapter("other");
        const unrelated = vi.spyOn(other, "run");
        if (!explicit) registry.set(other.id, other);
        const res = await new Orchestrator({ registry, reviewers: [] }).run({
          repoRoot: repo,
          prompt: "2+2?",
          mode: "ask",
          credentialProfileId: "b",
          ...(explicit ? { harnesses: [asker.id] } : {}),
        });
        expect(legacyOutcome(res), res.summary).toBe("success");
        expect(selected.mock.calls.map(([spec]) => spec.credential_profile)).toMatchObject([
          { profile_id: "b", harness_id: "asker", credential_kind: "api_key" },
        ]);
        if (!explicit) expect(unrelated).not.toHaveBeenCalled();
      });
    },
  );

  function duplicateProfilePool() {
    const launches: Array<{ harness: string; model: string | null }> = [];
    const registry = new Map([
      ["codex", duplicateProfileAskAdapter("codex", launches)],
      ["claude", duplicateProfileAskAdapter("claude", launches)],
    ]);
    return { launches, registry };
  }

  it.each([
    { exhausted: "codex" as const, survivor: "claude" as const },
    { exhausted: "claude" as const, survivor: "codex" as const },
  ])(
    "an implicit duplicate profile drops an exhausted $exhausted lane and runs $survivor",
    async ({ exhausted, survivor }) => {
      const repo = await initRepo();
      await withScopedConfigDir(async (configDir) => {
        writeDuplicateProfileConfig(configDir, "shared");
        const { launches, registry } = duplicateProfilePool();
        const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
        const result = await new Orchestrator({
          registry,
          reviewers: [],
          quotaSnapshots: () => [
            spentProfileSnapshot(exhausted, "shared", "2099-08-24T01:00:00.000Z"),
          ],
        }).run({
          repoRoot: repo,
          prompt: "inspect the repository",
          mode: "ask",
          primaryHarness: "claude",
          model: "claude-opus-5",
          credentialProfileId: "shared",
          onEvent: (event) => events.push(event),
        });

        expect(legacyOutcome(result), result.summary).toBe("success");
        expect(launches).toEqual([
          { harness: survivor, model: survivor === "claude" ? "claude-opus-5" : null },
        ]);
        const degraded = events.find((event) => event.type === "route.pool.degraded");
        expect(degraded?.payload).toMatchObject({
          effective_harnesses: [survivor],
          dropped_lanes: [expect.objectContaining({ harness_id: exhausted, stage: "credential" })],
        });
        const task = new ArtifactStore(repo).readYaml<{ routing_models: Record<string, string> }>(
          join(result.runDir, "context", "task.yaml"),
        );
        expect(task?.routing_models).toEqual({ claude: "claude-opus-5" });
        const divergence = events.find((event) => event.type === "route.primary.diverged");
        if (exhausted === "claude") {
          expect(divergence?.payload).toMatchObject({
            requested: "claude",
            effective: "codex",
            reason: "quota_exhausted",
          });
        } else {
          expect(divergence).toBeUndefined();
        }
      });
    },
  );

  it("an implicit duplicate profile preserves the primary typed refusal when every lane is exhausted", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeDuplicateProfileConfig(configDir, "shared");
      const { launches, registry } = duplicateProfilePool();
      const claudeReset = "2099-08-24T02:00:00.000Z";
      const result = await new Orchestrator({
        registry,
        reviewers: [],
        quotaSnapshots: () => [
          spentProfileSnapshot("codex", "shared", "2099-08-24T01:00:00.000Z"),
          spentProfileSnapshot("claude", "shared", claudeReset),
        ],
      }).run({
        repoRoot: repo,
        prompt: "inspect the repository",
        mode: "ask",
        primaryHarness: "claude",
        model: "claude-opus-5",
        credentialProfileId: "shared",
      });

      expect(legacyOutcome(result)).toBe("failed");
      expect(launches).toEqual([]);
      const failure = new ArtifactStore(repo).readYaml<Record<string, unknown>>(
        join(result.runDir, "final", "failure.yaml"),
      );
      expect(failure).toMatchObject({
        category: "harness_unavailable",
        code: "subscription_window_exhausted",
        resetsAt: claudeReset,
      });
    });
  });

  it("preserves the primary quota refusal when fallback policy removes the last sibling", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        [
          "routing:",
          "  paid_fallback: never",
          "credential_profiles:",
          "  - profile_id: shared",
          "    harness_id: codex",
          "    display_name: Codex shared",
          "    credential_kind: api_key",
          "    secret_ref: 'openai:shared'",
          "  - profile_id: shared",
          "    harness_id: claude",
          "    display_name: Claude shared",
          "    credential_kind: config_dir_login",
          `    isolation_locator: '${join(configDir, "claude-home")}'`,
          "",
        ].join("\n"),
      );
      const { launches, registry } = duplicateProfilePool();
      const resetsAt = "2099-08-24T02:30:00.000Z";
      const result = await new Orchestrator({
        registry,
        reviewers: [],
        quotaSnapshots: () => [spentProfileSnapshot("claude", "shared", resetsAt)],
      }).run({
        repoRoot: repo,
        prompt: "inspect the repository",
        mode: "ask",
        primaryHarness: "claude",
        model: "claude-opus-5",
        credentialProfileId: "shared",
      });

      expect(legacyOutcome(result)).toBe("failed");
      expect(launches).toEqual([]);
      const failure = new ArtifactStore(repo).readYaml<Record<string, unknown>>(
        join(result.runDir, "final", "failure.yaml"),
      );
      expect(failure).toMatchObject({
        category: "harness_unavailable",
        code: "subscription_window_exhausted",
        resetsAt,
      });
    });
  });

  it.each([
    {
      label: "unexpected",
      error: new Error("unexpected credential preflight failure"),
    },
    {
      label: "configuration",
      error: Object.assign(new Error("bad credential routing configuration"), {
        category: "config_error",
      }),
    },
  ])("does not degrade a $label preflight error in an implicit pool", async ({ error }) => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeDuplicateProfileConfig(configDir, "shared");
      const { launches, registry } = duplicateProfilePool();
      const orchestrator = new Orchestrator({
        registry,
        reviewers: [],
      });
      const target = orchestrator as unknown as {
        credentials: {
          preflightProfile: (...args: unknown[]) => Promise<unknown>;
        };
      };
      const original = target.credentials.preflightProfile.bind(target.credentials);
      target.credentials.preflightProfile = async (...args: unknown[]) => {
        if (args[1] === "codex") throw error;
        return original(...args);
      };

      const result = await orchestrator.run({
        repoRoot: repo,
        prompt: "inspect the repository",
        mode: "ask",
        primaryHarness: "claude",
        model: "claude-opus-5",
        credentialProfileId: "shared",
      });

      expect(legacyOutcome(result)).toBe("failed");
      expect(launches).toEqual([]);
      expect(readFileSync(join(result.runDir, "final", "failure.yaml"), "utf8")).toContain(
        error.message,
      );
    });
  });

  it("an explicit duplicate-profile pool remains strict when one selected lane is exhausted", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeDuplicateProfileConfig(configDir, "shared");
      const { launches, registry } = duplicateProfilePool();
      const resetsAt = "2099-08-24T03:00:00.000Z";
      const result = await new Orchestrator({
        registry,
        reviewers: [],
        quotaSnapshots: () => [spentProfileSnapshot("codex", "shared", resetsAt)],
      }).run({
        repoRoot: repo,
        prompt: "inspect the repository",
        mode: "ask",
        harnesses: ["claude", "codex"],
        primaryHarness: "claude",
        model: "claude-opus-5",
        credentialProfileId: "shared",
      });

      expect(legacyOutcome(result)).toBe("failed");
      expect(launches).toEqual([]);
      const failure = new ArtifactStore(repo).readYaml<Record<string, unknown>>(
        join(result.runDir, "final", "failure.yaml"),
      );
      expect(failure).toMatchObject({
        category: "harness_unavailable",
        code: "subscription_window_exhausted",
        resetsAt,
      });
    });
  });

  it.each([false, true])(
    "uses the enabled row when the default doctor is unavailable (explicit harness: %s)",
    async (explicit) => {
      const repo = await initRepo();
      await withScopedConfigDir(async (configDir) => {
        const rowDir = join(configDir, "profiles", "asker-default");
        mkdirSync(rowDir, { recursive: true });
        writeFileSync(
          join(configDir, "config.yaml"),
          [
            "credential_profiles:",
            "  - profile_id: asker-default",
            "    harness_id: asker",
            "    display_name: Default row",
            "    credential_kind: config_dir_login",
            `    isolation_locator: ${JSON.stringify(rowDir)}`,
            "",
          ].join("\n"),
        );
        const adapter = answeringAdapter();
        const calls = vi.spyOn(adapter, "run");
        // The DEFAULT store is unavailable (host logins are not used); the
        // enabled registry row is signed in and probeable (askAdapter's
        // probeCredentialProfile answers available/passed).
        adapter.doctor = async () =>
          ConformanceReport.parse({
            harness_id: "asker",
            status: "unavailable",
            enabled_intents: [],
            reasons: ["host CLI logins are not used (unified account model)"],
          });
        const res = await new Orchestrator({
          registry: new Map([[adapter.id, adapter]]),
          reviewers: [],
        }).run({
          repoRoot: repo,
          prompt: "2+2?",
          mode: "ask",
          ...(explicit ? { harnesses: [adapter.id] } : {}),
        });
        expect(legacyOutcome(res), res.summary).toBe("success");
        expect(calls.mock.calls.map(([spec]) => spec.credential_profile?.profile_id)).toEqual([
          "asker-default",
        ]);
      });
    },
  );

  it.each([false, true])(
    "keeps revoked profile c out of initial selection and rotation (bound: %s)",
    async (bound) => {
      const repo = await initRepo();
      await withScopedConfigDir(async (configDir) => {
        writeRotatingProfiles(configDir, "limited", ["a", "c"], { eligible: ["c"] });
        const spawns: string[] = [];
        // Both local logins are healthy. Only the poller knows c was rejected.
        const adapter: HarnessAdapter = {
          ...limited,
          async *run(spec) {
            const ts = new Date().toISOString();
            spawns.push(spec.credential_profile?.profile_id ?? "none");
            yield {
              type: "started",
              session_id: spec.session_id,
              ts,
              credential_profile_id: spec.credential_profile?.profile_id,
              payload: { native_session_id: `native-${spawns.length}` },
            };
            yield {
              type: "status",
              session_id: spec.session_id,
              ts,
              text: "api_retry: rate limited",
              status: { kind: "api_retry", error_category: "rate_limit" },
              rate_limit: { resets_at: null, retry_delay_ms: 60_000 },
            };
            yield {
              type: "error",
              session_id: spec.session_id,
              ts,
              error: "vendor rate limit exhausted",
            };
            yield { type: "completed", session_id: spec.session_id, ts };
          },
        };
        const events: string[] = [];
        const result = await new Orchestrator({
          registry: new Map([["limited", adapter]]),
          reviewers: [],
          // The poller's authenticated call with c's own token was rejected.
          quotaAbsences: () => [
            {
              subject: {
                harness: "limited",
                credential_route: "vendor_native",
                plan_label: null,
                subject_id: "c",
              },
              reason: "auth_revoked",
              detail: "vendor rejected this key",
              observed_at: new Date().toISOString(),
            },
          ],
        }).run({
          repoRoot: repo,
          prompt: "do it",
          mode: "agent",
          harnesses: ["limited"],
          n: 1,
          // An existing binding starts on a without pinning it against rotation.
          ...(bound ? { threadAccountBindings: { limited: "a" } } : {}),
          onEvent: (event) => events.push(event.type),
        });
        expect(spawns).toEqual(bound ? ["a"] : []);
        expect(events).not.toContain("route.profile.rotated");
        expect(result.lifecycle).toBe("failed");
        expect(
          new ArtifactStore(repo).readYaml(join(result.runDir, "final/failure.yaml")),
        ).toMatchObject({
          code: "credential_pool_exhausted",
          phase: bound ? "harness" : "routing",
        });
        if (bound) {
          const exhausted = readRunEvents(result.runDir).find(
            (e) => e.type === "route.profile.rotation_exhausted",
          );
          expect(exhausted?.payload).toMatchObject({
            from_profile_id: "a",
            reason: "vendor_limit_rejected",
            candidates: expect.arrayContaining([
              expect.objectContaining({
                profile_id: "c",
                rejected: "credential_unusable",
                unusable: { code: "auth_revoked", source: "vendor_poller" },
              }),
            ]),
          });
        }
      });
    },
  );

  it("refuses to dispatch into a profile the vendor already rejected (auth_revoked)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        JSON.stringify({ credential_profiles: loginProfiles(configDir, "asker", ["work"]) }),
      );
      const answered: string[] = [];
      const asker = askAdapter("asker", function* (sessionId) {
        const ts = new Date().toISOString();
        answered.push("asker");
        yield { type: "started", session_id: sessionId, ts };
        yield { type: "message", session_id: sessionId, ts, text: "4" };
        yield { type: "completed", session_id: sessionId, ts };
      });
      // The LOCAL store is perfectly happy: a login file is present.
      asker.probeCredentialProfile = async (profile) => ({
        profile_id: profile.profile_id,
        harness_id: "asker",
        availability: "available",
        verification: "passed",
        verification_source: "local_store",
        detail: "login present in the profile config dir",
        last_verified_at: null,
      });
      // The quota poller's last AUTHENTICATED vendor call with this profile's
      // own token was rejected. Admission must read that, not the login file.
      const run = () =>
        new Orchestrator({
          registry: new Map([["asker", asker]]),
          reviewers: [],
          quotaAbsences: () => [
            {
              subject: {
                harness: "asker",
                credential_route: "vendor_native",
                plan_label: null,
                subject_id: "work",
              },
              reason: "auth_revoked",
              detail: "oauth/usage responded 401",
              observed_at: new Date().toISOString(),
            },
          ],
        }).run({
          repoRoot: repo,
          prompt: "2+2?",
          mode: "ask",
          harnesses: ["asker"],
          credentialProfileId: "work",
        });
      const res = await run();
      expect(res.lifecycle).toBe("failed");
      expect(res.summary).toContain("credential profile is not ready");
      expect(res.summary).toContain("oauth/usage responded 401");
      // Nothing was spawned: the refusal happened before any spend.
      expect(answered).toEqual([]);
      expect(res.spendUsd).toBe(0);
    });
  });

  it.each([
    { label: "no cooldown", subject: null, blocked: false },
    {
      label: "default subscription",
      subject: { credential_route: "vendor_native", subject_id: null },
      blocked: false,
    },
    {
      label: "same id on another route",
      subject: { credential_route: "vendor_native", subject_id: "b" },
      blocked: false,
    },
    {
      label: "other key",
      subject: { credential_route: "managed_api_key", subject_id: "c" },
      blocked: false,
    },
    {
      label: "selected key",
      subject: { credential_route: "managed_api_key", subject_id: "b" },
      blocked: true,
    },
  ] as const)(
    "classifies the selected api_key model and scopes cooldown to that key ($label)",
    async ({ subject, blocked }) => {
      const repo = await initRepo();
      await withScopedConfigDir(async (configDir) => {
        writeFileSync(
          join(configDir, "config.yaml"),
          [
            "credential_profiles:",
            "  - profile_id: b",
            "    harness_id: asker",
            "    display_name: B",
            "    credential_kind: api_key",
            "    secret_ref: 'openai:b'",
            "  - profile_id: b",
            "    harness_id: helper",
            "    display_name: B2",
            "    credential_kind: api_key",
            "    secret_ref: 'openai:b'",
            "",
          ].join("\n"),
        );
        const asker = answeringAdapter();
        const calls = vi.spyOn(asker, "run");
        const base = asker.discover.bind(asker);
        asker.discover = async () =>
          HarnessManifest.parse({
            ...(await base()),
            // A native session exists, so WITHOUT the profile the estimated
            // route is local_session — under which the api_key-only model
            // below is NOT in the manifest truth and the run refuses.
            auth_modes: ["local_session"],
            capabilities: {
              plan: true,
              review: true,
              read_files: true,
              web_policy: "tools",
              known_models: [{ id: "m-key-only", routes: ["api_key"] }],
            },
          });
        const until = new Date(Date.now() + 3_600_000).toISOString();
        const snapshots: QuotaSnapshot[] = subject
          ? [
              {
                subject: { harness: "asker", plan_label: null, ...subject },
                constraints: [
                  {
                    id: "five_hour",
                    label: "Window",
                    used_ratio: null,
                    window_seconds: 18_000,
                    cooldown_until: until,
                    resets_at: null,
                  },
                ],
                source: "claude_oauth_usage",
                observed_at: new Date().toISOString(),
                freshness: "fresh",
              },
            ]
          : [];
        const res = await new Orchestrator({
          registry: new Map([[asker.id, asker]]),
          reviewers: [],
          quotaSnapshots: () => snapshots,
        }).run({
          repoRoot: repo,
          prompt: "2+2?",
          mode: "ask",
          harnesses: ["asker"],
          credentialProfileId: "b",
          models: { asker: "m-key-only" },
        });
        if (blocked) {
          expect(calls).not.toHaveBeenCalled();
          expect(res.lifecycle).toBe("failed");
          expect(
            new ArtifactStore(repo).readYaml(join(res.runDir, "final/failure.yaml")),
          ).toMatchObject({
            code: "subscription_window_exhausted",
            resetsAt: until,
            quotaRefusal: { basis: "provider_cooldown", constraintId: "five_hour" },
          });
        } else {
          expect(legacyOutcome(res), res.summary).toBe("success");
          expect(
            calls.mock.calls.map(([spec]) => [
              spec.credential_profile?.profile_id,
              spec.credential_profile?.credential_kind,
              spec.model_hint,
            ]),
          ).toEqual([["b", "api_key", "m-key-only"]]);
        }
      });
    },
  );

  async function stalePin(revoked: boolean) {
    const repo = await initRepo();
    return withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        JSON.stringify({ credential_profiles: loginProfiles(configDir, "asker", ["work"]) }),
      );
      const asker = answeringAdapter();
      const calls = vi.spyOn(asker, "run");
      asker.doctor = async () =>
        ConformanceReport.parse({
          harness_id: "asker",
          status: "unavailable",
          enabled_intents: [],
          reasons: ["default store probe failed"],
        });
      asker.probeCredentialProfile = async (profile) => ({
        profile_id: profile.profile_id,
        harness_id: profile.harness_id,
        availability: "unknown",
        verification: "not_run",
        verification_source: "local_store",
        stale: true,
        stale_age_ms: 42,
        detail: "auth-status probe is stale",
        last_verified_at: null,
      });
      const res = await new Orchestrator({
        registry: new Map([["asker", asker]]),
        reviewers: [],
        credentialUnusable: revoked
          ? () => [
              {
                harness_id: "asker",
                profile_id: "work",
                model: null,
                code: "auth_revoked",
                source: "attempt_stream",
                detail: "the prior attempt was rejected by the vendor",
                observed_at: "2026-01-01T00:00:00.000Z",
                expires_at: "2099-01-01T00:00:00.000Z",
              },
            ]
          : undefined,
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        credentialProfileId: "work",
      });
      return { res, calls };
    });
  }

  it("keeps an explicitly selected config-dir profile through bounded stale readiness", async () => {
    const { res, calls } = await stalePin(false);
    expect(legacyOutcome(res), res.summary).toBe("success");
    expect(calls.mock.calls.map(([spec]) => spec.credential_profile)).toMatchObject([
      { harness_id: "asker", profile_id: "work", credential_kind: "config_dir_login" },
    ]);
  });

  it("does not dispatch a stale explicit pin whose credential ledger is condemned", async () => {
    const { res, calls } = await stalePin(true);
    expect(legacyOutcome(res)).toBe("failed");
    expect(res.summary).toContain("credential is unusable");
    expect(res.summary).toContain("auth_revoked");
    expect(calls).not.toHaveBeenCalled();
  });

  it("a doctor-OK harness still refuses an unready selected profile before spawn", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        [
          "credential_profiles:",
          "  - profile_id: work",
          "    harness_id: asker",
          "    display_name: Work",
          "    credential_kind: api_key",
          "    secret_ref: 'openai:work'",
          "",
        ].join("\n"),
      );
      let starts = 0;
      const asker = askAdapter("asker", function* (sessionId) {
        starts += 1;
        yield { type: "started", session_id: sessionId, ts: new Date().toISOString() };
      });
      asker.probeCredentialProfile = async (profile) => ({
        profile_id: profile.profile_id,
        harness_id: "asker",
        availability: "unavailable",
        verification: "failed",
        verification_source: "local_store",
        detail: "profile login expired",
        last_verified_at: null,
      });
      const orchestrator = new Orchestrator({
        registry: new Map([["asker", asker]]),
        reviewers: [],
      });
      const result = await orchestrator.run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        credentialProfileId: "work",
      });
      expect(legacyOutcome(result)).toBe("failed");
      expect(result.summary).toContain("profile login expired");
      expect(starts).toBe(0);
    });
  });

  it("reactively rotates in the READ-ONLY lane too (release wave round-13; unpinned pool)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "asker", ["a", "b"]);
      const profilesSeen: Array<string | null> = [];
      let refused = false;
      const rechecked: string[] = [];
      const asker = askAdapter("asker", function* (sessionId) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: sessionId, ts };
        if (profilesSeen.length === 1) {
          yield {
            type: "status",
            session_id: sessionId,
            ts,
            text: "api_retry: rate limited",
            status: { kind: "api_retry", error_category: "rate_limit" },
            rate_limit: { resets_at: null, retry_delay_ms: 60_000 },
          };
          yield { type: "error", session_id: sessionId, ts, error: "vendor rate limit exhausted" };
          refused = true;
          yield { type: "completed", session_id: sessionId, ts };
          return;
        }
        yield { type: "message", session_id: sessionId, ts, text: "4" };
        yield { type: "completed", session_id: sessionId, ts };
      });
      asker.probeCredentialProfile = async (profile) => {
        if (refused && profilesSeen.length === 1) rechecked.push(profile.profile_id);
        return {
          profile_id: profile.profile_id,
          harness_id: "asker",
          availability: "available",
          verification: "passed",
          verification_source: "local_store",
          detail: "fixture profile verified",
          last_verified_at: new Date().toISOString(),
        };
      };
      const askerRun = asker.run.bind(asker);
      asker.run = (spec) => {
        profilesSeen.push(spec.credential_profile?.profile_id ?? null);
        return askerRun(spec);
      };
      const events: string[] = [];
      const res = await new Orchestrator({
        registry: new Map([["asker", asker]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        onEvent: (event) => events.push(event.type),
      });
      expect(legacyOutcome(res)).toBe("success");
      // Unpinned pool selects "a" (id tie-break); the typed limit rotates the
      // read-only lane onto the next ready pool sibling. A7's sibling
      // differential probe of the current subject rides the same decision
      // (doctor probe only — profilesSeen proves no third attempt ran).
      expect(profilesSeen).toEqual(["a", "b"]);
      expect(rechecked).toEqual(expect.arrayContaining(["a", "b"]));
      expect(events).toContain("route.profile.rotated");
      expect(events).toContain("route.account.pool_selected");
    });
  });

  it("dispatches an ordinary Auto Ask once on a bound dated fact and keeps typed refusals (#785)", async () => {
    const repo = await initRepo();
    const configDir = reapMk(join(tmpdir(), "claudexor-agy-ask-readiness-"));
    const previousConfigDir = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = configDir;
    writeFileSync(
      join(configDir, "config.yaml"),
      [
        "credential_profiles:",
        ...["a", "b"].flatMap((id) => [
          `  - profile_id: ${id}`,
          "    harness_id: agy",
          `    display_name: Fixture ${id}`,
          "    credential_kind: config_dir_login",
          `    isolation_locator: '${join(configDir, `profile-${id}`)}'`,
        ]),
        "harnesses:",
        "  agy:",
        "    fallback_model: fixture-fallback",
        "",
      ].join("\n"),
    );
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const starts: Array<{ profile: string | null; prompt: string }> = [];
      const probes: string[] = [];
      const calls: Array<{ type: string; payload: Record<string, unknown> }> = [];
      let priorAt = now - 1_000;
      let freshB = true;
      let rejected = new Set<string>();
      let produceWitness = true;
      let typedLimit = false;
      let late: "expired" | "revoked" | "quota" | "signed_out" | null = null;
      let lateObserved = false;
      let witnessChecks = 0;
      let siblingSpent = false;
      let siblingSpentAfterWait: boolean | null = null;
      const ts = new Date(now).toISOString();
      const adapter = askAdapter("agy", function* (sessionId) {
        yield { type: "started", session_id: sessionId, ts };
        if (!typedLimit) yield { type: "message", session_id: sessionId, ts, text: "4" };
        else {
          yield {
            type: "status",
            session_id: sessionId,
            ts,
            text: "fixture vendor limit",
            status: { kind: "api_retry", error_category: "rate_limit" },
            rate_limit: { resets_at: null, retry_delay_ms: 1 },
          };
          yield { type: "error", session_id: sessionId, ts, error: "fixture limit" };
        }
        yield { type: "completed", session_id: sessionId, ts };
      });
      const nativeDoctor = adapter.doctor.bind(adapter);
      adapter.doctor = async (spec) => ({ ...(await nativeDoctor(spec)), status: "unavailable" });
      adapter.credentialProfileIdentity = async () => "synthetic store version";
      adapter.recentAskReadinessMaxAgeMs = 90_000;
      adapter.probeCredentialProfile = async (profile, _signal, options) => {
        probes.push(profile.profile_id);
        const checkStarted = now;
        const fresh = profile.profile_id === "b" && freshB;
        const refused = rejected.has(profile.profile_id);
        // A fake 30 s physical check per profile. One concurrent pass advances
        // the shared clock only once; serial probes consume more of the window.
        if (!fresh && !refused) {
          await Promise.resolve();
          now = Math.max(now, checkStarted + 30_000);
          if (profile.profile_id === "a" && siblingSpentAfterWait !== null)
            siblingSpent = siblingSpentAfterWait;
        }
        const prior =
          profile.profile_id === "a" &&
          !refused &&
          options?.allowRecentAfterTimeout &&
          now - priorAt < 90_000;
        if (prior && produceWitness)
          options?.onRecentAfterTimeout?.(async () => {
            witnessChecks++;
            lateObserved = true;
            if (late === "signed_out") return { signedOut: "fixture login required" };
            if (late === "expired") now = priorAt + 90_000;
            return now - priorAt < 90_000;
          });
        return {
          profile_id: profile.profile_id,
          harness_id: "agy",
          availability: fresh ? "available" : refused ? "unavailable" : "unknown",
          verification: fresh ? "passed" : refused ? "failed" : "not_run",
          verification_source: fresh || refused ? "vendor" : "local_store",
          last_verified_at: fresh ? ts : prior ? new Date(priorAt).toISOString() : null,
          detail: refused
            ? "fixture login required"
            : fresh
              ? "fixture verified"
              : "fixture sign-in check timed out",
          ...(prior
            ? {
                stale: true,
                stale_age_ms: now - priorAt,
                stale_basis: "last_positive_after_timeout" as const,
              }
            : {}),
        };
      };
      const underlying = adapter.run.bind(adapter);
      adapter.run = (spec) => {
        starts.push({ profile: spec.credential_profile?.profile_id ?? null, prompt: spec.prompt });
        return underlying(spec);
      };
      const siblingLaunches: string[] = [];
      const sibling = askAdapter("sibling", function* (sessionId) {
        siblingLaunches.push(sessionId);
        yield { type: "started", session_id: sessionId, ts };
        yield { type: "message", session_id: sessionId, ts, text: "fixture alternate" };
        yield { type: "completed", session_id: sessionId, ts };
      });
      const resetsAt = new Date(now + 18_000_000).toISOString();
      const closedWindow = spentProfileSnapshot("codex", "a", resetsAt);
      const spent = (subjectId: string): QuotaSnapshot => ({
        ...closedWindow,
        subject: { ...closedWindow.subject, harness: "agy", subject_id: subjectId },
        source: "agy_command_usage",
        observed_at: new Date(now).toISOString(),
      });
      const orchestrator = new Orchestrator({
        registry: new Map([
          ["agy", adapter],
          ["sibling", sibling],
        ]),
        reviewers: [],
        credentialUnusable: () =>
          late === "revoked" && lateObserved
            ? [
                {
                  harness_id: "agy",
                  profile_id: "a",
                  model: null,
                  code: "auth_revoked",
                  source: "attempt_stream",
                  detail: "fixture account was revoked",
                  observed_at: new Date(now).toISOString(),
                  expires_at: resetsAt,
                },
              ]
            : [],
        quotaSnapshots: () => [
          ...(late === "quota" && lateObserved ? [spent("a")] : []),
          ...(siblingSpent ? [spent("b")] : []),
        ],
      });
      const run = (extra: Partial<RunInput> = {}) => {
        starts.length = probes.length = calls.length = siblingLaunches.length = 0;
        lateObserved = false;
        witnessChecks = 0;
        priorAt = now - 1_000;
        return orchestrator.run({
          repoRoot: repo,
          prompt: "2+2?",
          mode: "ask",
          harnesses: ["agy"],
          // continuationForRun's envelope for a new, ordinary daemon request.
          continuation: { retain: true },
          onEvent: (event) => calls.push({ type: event.type, payload: event.payload ?? {} }),
          ...extra,
        });
      };
      // YAML may fold a long safeMessage across lines. Check the decoded fields.
      const failure = (result: OrchestratorResult) =>
        new ArtifactStore(repo).readYaml<RunFailure>(join(result.runDir, "final", "failure.yaml"));
      const selected = () =>
        calls.find((event) => event.type === "route.account.pool_selected")?.payload;
      const predecessor = await run();
      expect(legacyOutcome(predecessor)).toBe("success");
      expect(starts.map((start) => start.profile)).toEqual(["b"]);
      expect(selected()).toMatchObject({ profile_id: "b" });
      expect(selected()).not.toHaveProperty("readiness_basis");
      expect(witnessChecks).toBe(0);

      // These are local registry changes while A's physical check is pending.
      // B answers freshly either way; the decision must use its latest window.
      siblingSpentAfterWait = true;
      expect(legacyOutcome(await run())).toBe("success");
      expect(starts.map((start) => start.profile)).toEqual(["a"]);
      expect([...probes].sort()).toEqual(["a", "b"]);
      expect(witnessChecks).toBe(1);
      siblingSpentAfterWait = false;
      expect(legacyOutcome(await run())).toBe("success");
      expect(starts.map((start) => start.profile)).toEqual(["b"]);
      // Fresh B can be verified again for billing without resolving the pool again.
      expect(probes.filter((profile) => profile !== "b")).toEqual(["a"]);
      expect(probes).toContain("b");
      expect(
        calls
          .filter((event) => event.type === "route.account.pool_selected")
          .map((event) => event.payload.profile_id),
      ).toEqual(["b"]);
      expect(selected()).not.toHaveProperty("readiness_basis");
      expect(witnessChecks).toBe(0);
      siblingSpentAfterWait = null;

      freshB = false;
      const continued = await run({
        continuation: {
          retain: true,
          adopt: null,
          from: {
            runId: predecessor.runId,
            runDir: predecessor.runDir,
            state: "succeeded",
            workOrder: "2+2?",
            preference: "packet",
          },
        },
      });
      expect(legacyOutcome(continued)).toBe("failed");
      expect(starts).toEqual([]);
      expect(witnessChecks).toBe(0);

      typedLimit = true;
      const nativeLimited = await run();
      expect(legacyOutcome(nativeLimited)).toBe("failed");
      expect(starts.map((start) => start.profile)).toEqual(["a"]);
      expect([...probes].sort()).toEqual(["a", "b"]);
      expect(witnessChecks).toBe(1);
      expect(selected()).toMatchObject({
        profile_id: "a",
        readiness_basis: "last_positive_after_timeout",
        stale_age_ms: 31_000,
        last_verified_at: new Date(priorAt).toISOString(),
      });

      typedLimit = false;
      const threaded = await run({
        threadId: "th-785-fixture",
        threadContinuity: {
          turnId: "last",
          profileId: null,
          priorTurns: Array.from({ length: 12 }, (_, i) => ({
            id: `prior-${i}`,
            prompt: `prior request ${i}: ${"synthetic long context ".repeat(430)}`,
            runId: null,
          })),
          laneCheckpoints: [{ harness: "sibling", profileId: null, turnId: "prior-7" }],
        },
      });
      expect(legacyOutcome(threaded)).toBe("success");
      expect(starts).toHaveLength(1);
      expect(starts[0]?.prompt).not.toContain("successor agent");
      expect(readFileSync(join(threaded.runDir, "context", "THREAD.md"), "utf8")).toContain(
        "The older turns are condensed to one-line entries",
      );
      expect([...probes].sort()).toEqual(["a", "b"]);

      produceWitness = false;
      const unknown = await run();
      expect(legacyOutcome(unknown)).toBe("failed");
      expect(starts).toEqual([]);
      expect(failure(unknown)?.credentialReadiness).toEqual({ state: "unknown", retryable: true });
      expect(failure(unknown)?.resetsAt).toBeNull();
      expect(failure(unknown)?.quotaRefusal).toBeUndefined();
      produceWitness = true;

      rejected = new Set(["a", "b"]);
      const signedOut = await run();
      expect(legacyOutcome(signedOut)).toBe("failed");
      expect(starts).toEqual([]);
      expect(failure(signedOut)?.safeMessage).toContain(
        "a: fixture login required; b: fixture login required",
      );
      expect(failure(signedOut)?.code).not.toBe("credential_pool_exhausted");
      const askRoutes = { harnesses: ["agy", "sibling"], primaryHarness: "agy" };
      const named = await run(askRoutes);
      expect(failure(named)?.safeMessage).toContain("fixture login required");
      expect([starts.length, siblingLaunches.length]).toEqual([0, 0]);
      // No requested or configured member list: the preferred harness may be omitted.
      const autoRoutes = { harnesses: undefined, primaryHarness: "agy" };
      const replacedBeforeAttempt = await run(autoRoutes);
      expect(calls.find((event) => event.type === "route.primary.diverged")?.payload).toMatchObject(
        {
          reason: "account_readiness_unavailable",
          detail: expect.stringContaining("fixture login required"),
        },
      );
      expect(legacyOutcome(replacedBeforeAttempt)).toBe("success");
      expect(starts).toEqual([]);
      expect(siblingLaunches).toHaveLength(1);
      const readReceipt = (result: OrchestratorResult) => readRunTelemetry(repo, result);
      const preflightReceipt = readReceipt(replacedBeforeAttempt);
      expect(preflightReceipt.attempts).toMatchObject([
        { harness_id: "sibling", fallback_from_harness: "agy" },
      ]);
      expect(controlRoute(preflightReceipt, autoRoutes)).toMatchObject({
        harnessId: "sibling",
        adapterHandoff: true,
        harnessFallback: true,
        fallbackFromHarness: "agy",
      });
      rejected.clear();

      late = "expired";
      const expired = await run();
      expect(legacyOutcome(expired)).toBe("failed");
      expect(starts).toEqual([]);
      expect(witnessChecks).toBe(1);
      expect(failure(expired)?.category).toBe("harness_unavailable");
      expect(failure(expired)?.credentialReadiness).toEqual({ state: "unknown", retryable: true });
      expect(failure(expired)?.nextActions).toContain(
        "Retry when the local sign-in check can respond.",
      );
      late = "signed_out";
      const loggedOutAtHandoff = await run();
      expect(starts).toEqual([]);
      expect(failure(loggedOutAtHandoff)).toMatchObject({
        safeMessage: expect.stringContaining("fixture login required"),
        nextActions: expect.arrayContaining([
          "Sign in to the named account in Accounts, then retry.",
        ]),
      });
      expect(failure(loggedOutAtHandoff)?.credentialReadiness).toBeUndefined();
      late = "expired";
      const namedAtGate = await run(askRoutes);
      expect(failure(namedAtGate)?.credentialReadiness).toEqual({
        state: "unknown",
        retryable: true,
      });
      expect([starts.length, siblingLaunches.length]).toEqual([0, 0]);
      const replacedAtDispatchGate = await run(autoRoutes);
      expect(legacyOutcome(replacedAtDispatchGate)).toBe("success");
      expect(starts).toEqual([]);
      expect(siblingLaunches).toHaveLength(1);
      const lateReceipt = readReceipt(replacedAtDispatchGate);
      expect(calls).toContainEqual(
        expect.objectContaining({
          type: "route.fallback.started",
          payload: expect.objectContaining({
            reason: "account_readiness_unavailable",
            from_harness: "agy",
            to_harness: "sibling",
          }),
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          type: "route.fallback.completed",
          payload: expect.objectContaining({
            attempt_id: lateReceipt.final_attempt_id,
            harness_id: "sibling",
          }),
        }),
      );
      const fallbackStarted = () =>
        RouteFallbackPayload.parse(
          calls.find((event) => event.type === "route.fallback.started")?.payload,
        );
      expect(fallbackStarted().reason).toBe("account_readiness_unavailable");
      const refused = lateReceipt.attempts.find((attempt) => attempt.harness_id === "agy");
      const answered = lateReceipt.attempts.find(
        (attempt) => attempt.attempt_id === lateReceipt.final_attempt_id,
      );
      expect(refused).toMatchObject({ harness_id: "agy", last_native_model: null });
      expect(refused).not.toHaveProperty("fallback_from_harness");
      expect(answered).toMatchObject({ harness_id: "sibling", fallback_from_harness: "agy" });
      expect(controlRoute(lateReceipt, autoRoutes)).toMatchObject({
        harnessId: "sibling",
        adapterHandoff: true,
        harnessFallback: true,
        fallbackFromHarness: "agy",
      });

      late = "revoked";
      const revoked = await run();
      expect(legacyOutcome(revoked)).toBe("failed");
      expect(starts).toEqual([]);
      expect(failure(revoked)?.safeMessage).toContain("fixture account was revoked");
      expect(
        failure(revoked)?.nextActions?.some((action) =>
          action.includes("Check the account's reported refusal in Accounts"),
        ),
      ).toBe(true);
      expect(failure(revoked)?.credentialReadiness).toBeUndefined();

      late = "quota";
      const quota = await run();
      expect(legacyOutcome(quota)).toBe("failed");
      expect(starts).toEqual([]);
      expect(failure(quota)?.code).toBe("subscription_window_exhausted");
      expect(failure(quota)?.quotaRefusal?.basis).toBe("provider_window");
      expect(failure(quota)?.resetsAt).toBe(resetsAt);
      const quotaAuto = await run(autoRoutes);
      expect(legacyOutcome(quotaAuto)).toBe("success");
      expect([starts.length, siblingLaunches.length]).toEqual([0, 1]);
      expect(fallbackStarted().reason).toBe("quota_exhausted");
    } finally {
      clock.mockRestore();
      if (previousConfigDir === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
      else process.env.CLAUDEXOR_CONFIG_DIR = previousConfigDir;
    }
  });

  it("mid-turn rotation re-keys the LANE home to the rotated row and the next turn resumes its session (INV-137)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "asker", ["a", "b"]);
      const spawns: Array<{ profile: string | null; home?: string; resume: string | null }> = [];
      const asker = askAdapter("asker", function* () {
        /* replaced below */
      });
      asker.run = async function* (spec) {
        const ts = new Date().toISOString();
        const profile = spec.credential_profile?.profile_id ?? null;
        spawns.push({ profile, home: spec.env?.["HOME"], resume: spec.resume_session_id ?? null });
        if (spawns.length === 1) {
          yield { type: "started", session_id: spec.session_id, ts } as never;
          yield {
            type: "status",
            session_id: spec.session_id,
            ts,
            text: "api_retry: rate limited",
            status: { kind: "api_retry", error_category: "rate_limit" },
            rate_limit: { resets_at: null, retry_delay_ms: 60_000 },
          } as never;
          yield {
            type: "error",
            session_id: spec.session_id,
            ts,
            error: "vendor rate limit exhausted",
          } as never;
          yield { type: "completed", session_id: spec.session_id, ts } as never;
          return;
        }
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          credential_profile_id: profile,
          payload: { native_session_id: "nat-rot-1" },
        } as never;
        yield { type: "message", session_id: spec.session_id, ts, text: "4" } as never;
        yield { type: "completed", session_id: spec.session_id, ts } as never;
      };
      const store: Record<string, { sessionId: string; profileId: string | null }> = {};
      const onSessionObserved = (
        harnessId: string,
        nativeSessionId: string,
        _model?: string | null,
        profileId?: string | null,
      ) => {
        store[harnessId] = { sessionId: nativeSessionId, profileId: profileId ?? null };
      };
      const orch = () => new Orchestrator({ registry: new Map([["asker", asker]]), reviewers: [] });
      // Turn 1: the pool selects "a"; its typed vendor limit rotates the turn
      // onto "b" MID-ATTEMPT.
      await orch().run({
        repoRoot: repo,
        prompt: "q1",
        mode: "ask",
        harnesses: ["asker"],
        threadId: "th-rot",
        resumeSessions: {},
        onSessionObserved,
      });
      const laneHomeA = join(projectRuntimeDir(repo), "lanes", "th-rot", "asker-a", "home");
      const laneHomeB = join(projectRuntimeDir(repo), "lanes", "th-rot", "asker-b", "home");
      expect(spawns[0]).toMatchObject({ profile: "a", home: laneHomeA });
      // INV-137 (the fix): the rotated attempt spawns in the ROTATED row's
      // OWN lane home — its recorded native session lands exactly where the
      // next "b" turn will look, never in the previous row's lane store.
      expect(spawns[1]).toMatchObject({ profile: "b", home: laneHomeB });
      expect(store["asker"]).toEqual({ sessionId: "nat-rot-1", profileId: "b" });
      // Turn 2 (daemon-shaped: binding + resume map point at the rotated
      // row): the SAME lane home, and --resume reaches the recorded session.
      await orch().run({
        repoRoot: repo,
        prompt: "q2",
        mode: "ask",
        harnesses: ["asker"],
        threadId: "th-rot",
        threadAccountBindings: { asker: "b" },
        resumeSessions: { asker: store["asker"] },
        onSessionObserved,
      });
      expect(spawns[2]).toMatchObject({ profile: "b", home: laneHomeB, resume: "nat-rot-1" });
    });
  });

  it("never rotates on a plain transient — typed-limit signals only (W5.4)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "limited", ["a", "b"]);
      const profilesSeen: Array<string | null> = [];
      const adapter: HarnessAdapter = {
        ...limited,
        async *run(spec) {
          const ts = new Date().toISOString();
          profilesSeen.push(spec.credential_profile?.profile_id ?? null);
          yield { type: "started", session_id: spec.session_id, ts };
          if (profilesSeen.length === 1) {
            // Ordinary network transient: NO typed rate_limit field.
            yield {
              type: "status",
              session_id: spec.session_id,
              ts,
              text: "connection reset",
              transient: { kind: "network", retry_delay_ms: 100 },
            };
            yield { type: "error", session_id: spec.session_id, ts, error: "network flake" };
            yield { type: "completed", session_id: spec.session_id, ts };
            return;
          }
          writeFileSync(join(spec.cwd, "CHANGED.txt"), "made it\n");
          yield { type: "message", session_id: spec.session_id, ts, text: "Implemented." };
          yield { type: "completed", session_id: spec.session_id, ts };
        },
      };
      const events: string[] = [];
      const res = await new Orchestrator({
        registry: new Map([["limited", adapter]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "do it",
        mode: "agent",
        harnesses: ["limited"],
        n: 1,
        onEvent: (event) => events.push(event.type),
      });
      expect(legacyOutcome(res)).not.toBe("failed");
      // The transient retry stays on the SAME profile; rotation never fires.
      expect(profilesSeen).toEqual(["a", "a"]);
      expect(events).not.toContain("route.profile.rotated");
    });
  });

  it("rotates STRUCTURALLY on an untyped pre-progress terminal death (A2, owner 7=A)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "limited", ["a", "b"]);
      const profilesSeen: Array<string | null> = [];
      const adapter: HarnessAdapter = {
        ...limited,
        async *run(spec) {
          const ts = new Date().toISOString();
          profilesSeen.push(spec.credential_profile?.profile_id ?? null);
          yield { type: "started", session_id: spec.session_id, ts };
          if (profilesSeen.length === 1) {
            // UNTYPED terminal death before ANY agent output: no rate_limit,
            // no transient signal — the incident shape (an unclassifiable
            // vendor refusal / invalid flag / missing binary). Owner 7=A: any
            // such pre-progress non-transient death tries the pool.
            yield {
              type: "error",
              session_id: spec.session_id,
              ts,
              error: "ActionRequiredError: unclassifiable vendor refusal",
            };
            yield { type: "completed", session_id: spec.session_id, ts };
            return;
          }
          writeFileSync(join(spec.cwd, "CHANGED.txt"), "made it\n");
          yield { type: "message", session_id: spec.session_id, ts, text: "Implemented." };
          yield { type: "completed", session_id: spec.session_id, ts };
        },
      };
      const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const res = await new Orchestrator({
        registry: new Map([["limited", adapter]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "do it",
        mode: "agent",
        harnesses: ["limited"],
        n: 1,
        onEvent: (event) =>
          events.push({ type: event.type, payload: event.payload as Record<string, unknown> }),
      });
      expect(legacyOutcome(res)).not.toBe("failed");
      expect(profilesSeen).toEqual(["a", "b"]);
      // Honest provenance: the rotation names the STRUCTURAL reason — no
      // typed vendor limit was observed, so vendor_limit_rejected would lie.
      const rotated = events.find((e) => e.type === "route.profile.rotated");
      expect(rotated?.payload["reason"]).toBe("structural_pre_progress_failure");
    });
  });

  it("a tool_call before the death blocks the structural branch (sol amendment: side effects)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "limited", ["a", "b"], { runtime: shortBackoff });
      const profilesSeen: Array<string | null> = [];
      const adapter: HarnessAdapter = {
        ...limited,
        async *run(spec) {
          const ts = new Date().toISOString();
          profilesSeen.push(spec.credential_profile?.profile_id ?? null);
          yield { type: "started", session_id: spec.session_id, ts };
          // The agent demonstrably started working (a tool call may already
          // have external side effects) — then died untyped. The structural
          // branch must NOT silently replay this under another credential.
          yield {
            type: "tool_call",
            session_id: spec.session_id,
            ts,
            tool: { name: "bash", kind: "command" },
          };
          yield { type: "error", session_id: spec.session_id, ts, error: "untyped death" };
          yield { type: "completed", session_id: spec.session_id, ts };
        },
      };
      const events: string[] = [];
      const res = await new Orchestrator({
        registry: new Map([["limited", adapter]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "do it",
        mode: "agent",
        harnesses: ["limited"],
        n: 1,
        onEvent: (event) => events.push(event.type),
      });
      expect(legacyOutcome(res)).toBe("failed");
      // Never another credential: after progress the same account continues
      // the work (a packet re-brief, owner 1B — no session id was reported),
      // bounded by transient_retry.max_retries; the structural branch stays shut.
      expect(profilesSeen).toEqual(["a", "a", "a"]);
      expect(events).not.toContain("route.profile.rotated");
      expect(events.filter((type) => type === "run.continuity")).toHaveLength(2);
    });
  }, 20_000);

  it.each([true, false])(
    "rotates after Claude's message-first organization refusal and keeps only the sibling answer (usage: %s)",
    async (includeUsage) => {
      const repo = await initRepo();
      // The incident starts as ordinary assistant prose. The failed result
      // must not turn it into a final answer or suppress structural failover.
      const frames = readFileSync(
        new URL(
          "../../harness-claude/fixtures/signals/org-disabled-subscription.jsonl",
          import.meta.url,
        ),
        "utf8",
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(frames.some((frame) => frame.type === "assistant")).toBe(true);
      await withScopedConfigDir(async (configDir) => {
        writeRotatingProfiles(configDir, "limited", ["a", "b"]);
        const first: HarnessEvent[] = [];
        const profilesSeen: Array<string | null> = [];
        const adapter: HarnessAdapter = {
          ...limited,
          async *run(spec) {
            const ts = new Date().toISOString();
            profilesSeen.push(spec.credential_profile?.profile_id ?? null);
            if (profilesSeen.length === 1) {
              const parse = createClaudeParser();
              for (const frame of frames) {
                for (const event of parse(frame, spec.session_id) ?? []) {
                  if (includeUsage || event.type !== "usage") yield event;
                }
              }
              yield {
                type: "error",
                session_id: spec.session_id,
                ts,
                error: "claude exited with code 1",
              };
              yield { type: "completed", session_id: spec.session_id, ts };
              return;
            }
            yield { type: "started", session_id: spec.session_id, ts };
            writeFileSync(join(spec.cwd, "CHANGED.txt"), "made it\n");
            yield { type: "message", session_id: spec.session_id, ts, text: "Implemented." };
            yield { type: "completed", session_id: spec.session_id, ts };
          },
        };
        const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
        const res = await new Orchestrator({
          registry: new Map([["limited", adapter]]),
          reviewers: [],
        }).run({
          repoRoot: repo,
          prompt: "do it",
          mode: "agent",
          harnesses: ["limited"],
          n: 1,
          onHarnessEvent(event) {
            if (profilesSeen.length === 1) first.push(event);
          },
          onEvent: (event) =>
            events.push({ type: event.type, payload: event.payload as Record<string, unknown> }),
        });
        const message = first.findIndex(
          (e) => e.type === "message" && e.text?.includes("organization has disabled"),
        );
        expect(message).toBeGreaterThanOrEqual(0);
        expect(first.findIndex((e) => e.type === "error")).toBeGreaterThan(message);
        expect(first.some((e) => e.type === "message" && e.final)).toBe(false);
        expect(first.some((e) => e.type === "usage")).toBe(includeUsage);
        expect(first.some((e) => e.status?.error_category === "oauth_org_not_allowed")).toBe(true);
        expect(legacyOutcome(res)).toBe("success");
        expect(profilesSeen).toEqual(["a", "b"]);
        const rotated = events.find((e) => e.type === "route.profile.rotated");
        expect(rotated?.payload["reason"]).toBe("structural_pre_progress_failure");
        const answer = readFileSync(join(res.runDir, "final", "answer.md"), "utf8");
        expect(answer).toBe("Implemented.\n");
        expect(answer).not.toContain("organization has disabled");
      });
    },
  );

  it("per-try markers (final-review fix): try-A progress never suppresses try-B's structural rotation", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "limited", ["a", "b", "c"]);
      const profilesSeen: Array<string | null> = [];
      const adapter: HarnessAdapter = {
        ...limited,
        async *run(spec) {
          const ts = new Date().toISOString();
          profilesSeen.push(spec.credential_profile?.profile_id ?? null);
          yield { type: "started", session_id: spec.session_id, ts };
          if (profilesSeen.length === 1) {
            // Try A: the agent demonstrably THINKS, then hits a TYPED limit —
            // the typed branch rotates regardless of progress (W5.4 canon).
            yield { type: "thinking", session_id: spec.session_id, ts, text: "assessing repo" };
            yield {
              type: "status",
              session_id: spec.session_id,
              ts,
              text: "api_retry: rate limited",
              status: { kind: "api_retry", error_category: "rate_limit" },
              rate_limit: { resets_at: null, retry_delay_ms: 60_000 },
            };
            yield {
              type: "error",
              session_id: spec.session_id,
              ts,
              error: "vendor rate limit exhausted",
            };
            yield { type: "completed", session_id: spec.session_id, ts };
            return;
          }
          if (profilesSeen.length === 2) {
            // Try B: untyped pre-progress terminal death. Cumulative markers
            // would still carry try-A's thinking and suppress the structural
            // branch — per-try markers must let B rotate to C.
            yield { type: "error", session_id: spec.session_id, ts, error: "untyped death" };
            yield { type: "completed", session_id: spec.session_id, ts };
            return;
          }
          writeFileSync(join(spec.cwd, "CHANGED.txt"), "made it\n");
          yield { type: "message", session_id: spec.session_id, ts, text: "Implemented." };
          yield { type: "completed", session_id: spec.session_id, ts };
        },
      };
      const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const res = await new Orchestrator({
        registry: new Map([["limited", adapter]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "do it",
        mode: "agent",
        harnesses: ["limited"],
        n: 1,
        // UNPINNED (D-U6: an explicit pin never rotates): the pool starts on
        // "a" by deterministic tie-break; reactive rotation walks b then c.
        onEvent: (event) =>
          events.push({ type: event.type, payload: event.payload as Record<string, unknown> }),
      });
      expect(legacyOutcome(res)).not.toBe("failed");
      expect(profilesSeen).toEqual(["a", "b", "c"]);
      expect(
        events.filter((e) => e.type === "route.profile.rotated").map((e) => e.payload["reason"]),
      ).toEqual(["vendor_limit_rejected", "structural_pre_progress_failure"]);
    });
  });

  it("a typed limit whose vendor prose rides a STATUS event still rotates, and the prose never lands in answer.md (A3+A2)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "asker", ["a", "b"]);
      const profilesSeen: Array<string | null> = [];
      // The post-A3 adapter shape for a limit-killed run: the vendor prose is
      // a STATUS event (never a message), the limit is a TYPED rate_limit on
      // the terminal error. Rotation must fire — before A3 the same prose
      // arrived as a message, became "the deliverable", and blocked it.
      const asker = askAdapter("asker", function* (sessionId) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: sessionId, ts };
        if (profilesSeen.length === 1) {
          yield {
            type: "status",
            session_id: sessionId,
            ts,
            text: "You've hit your usage limit. Your usage limits will reset on 9/12/2026.",
            payload: { non_success_result: true },
          };
          yield {
            type: "error",
            session_id: sessionId,
            ts,
            error: "result subtype: error",
            status: { kind: "api_retry", error_category: "rate_limit" },
            rate_limit: { resets_at: null, retry_delay_ms: 60_000 },
          };
          yield { type: "completed", session_id: sessionId, ts };
          return;
        }
        yield { type: "message", session_id: sessionId, ts, text: "4" };
        yield { type: "completed", session_id: sessionId, ts };
      });
      const askerRun = asker.run.bind(asker);
      asker.run = (spec) => {
        profilesSeen.push(spec.credential_profile?.profile_id ?? null);
        return askerRun(spec);
      };
      const events: string[] = [];
      const res = await new Orchestrator({
        registry: new Map([["asker", asker]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        onEvent: (event) => events.push(event.type),
      });
      expect(legacyOutcome(res)).toBe("success");
      expect(profilesSeen).toEqual(["a", "b"]);
      expect(events).toContain("route.profile.rotated");
      const answer = readFileSync(join(res.runDir, "final", "answer.md"), "utf8");
      expect(answer).toContain("4");
      expect(answer).not.toContain("usage limit");
    });
  });

  it("rotates STRUCTURALLY in the READ-ONLY lane too (A2 lane parity)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "asker", ["a", "b"]);
      const profilesSeen: Array<string | null> = [];
      const asker = askAdapter("asker", function* (sessionId) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: sessionId, ts };
        if (profilesSeen.length === 1) {
          // Untyped pre-progress terminal death, read-only lane.
          yield { type: "error", session_id: sessionId, ts, error: "untyped vendor refusal" };
          yield { type: "completed", session_id: sessionId, ts };
          return;
        }
        yield { type: "message", session_id: sessionId, ts, text: "4" };
        yield { type: "completed", session_id: sessionId, ts };
      });
      const askerRun = asker.run.bind(asker);
      asker.run = (spec) => {
        profilesSeen.push(spec.credential_profile?.profile_id ?? null);
        return askerRun(spec);
      };
      const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const res = await new Orchestrator({
        registry: new Map([["asker", asker]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        onEvent: (event) =>
          events.push({ type: event.type, payload: event.payload as Record<string, unknown> }),
      });
      expect(legacyOutcome(res)).toBe("success");
      expect(profilesSeen).toEqual(["a", "b"]);
      const rotated = events.find((e) => e.type === "route.profile.rotated");
      expect(rotated?.payload["reason"]).toBe("structural_pre_progress_failure");
    });
  });

  const A5_RESETS = "2099-01-01T00:00:00.000Z";

  /** Implement-capable adapter that hits a typed (or untyped) terminal limit
   * on EVERY spawn — a transient retry or a rotation would grow `spawns`. */
  const limitedSoloAdapter = (
    spawns: Array<string | null>,
    typed: boolean,
    secondReset = A5_RESETS,
  ): HarnessAdapter => ({
    ...limited,
    async *run(spec) {
      const ts = new Date().toISOString();
      spawns.push(spec.credential_profile?.profile_id ?? null);
      yield { type: "started", session_id: spec.session_id, ts };
      yield {
        type: "error",
        session_id: spec.session_id,
        ts,
        error: typed ? "vendor rate limit exhausted" : "untyped vendor refusal",
        ...(typed
          ? {
              status: { kind: "api_retry", error_category: "rate_limit" },
              rate_limit: {
                resets_at: spawns.length === 1 ? A5_RESETS : secondReset,
                retry_delay_ms: 60_000,
              },
            }
          : {}),
      };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  });

  it.each(["rotate", "default"] as const)(
    "exhausts a single subscription on a typed limit before any transient retries (policy: %s)",
    async (policy) => {
      const repo = await initRepo();
      await withScopedConfigDir(async (configDir) => {
        if (policy === "rotate") {
          writeRotatingProfiles(configDir, "limited", ["solo"]);
        } else {
          // A6: omit the entire policy so default subscription rotation is exercised.
          writeFileSync(
            join(configDir, "config.yaml"),
            JSON.stringify({
              credential_profiles: loginProfiles(configDir, "limited", ["solo"]),
            }),
          );
        }
        const spawns: Array<string | null> = [];
        const events: string[] = [];
        const res = await new Orchestrator({
          registry: new Map([["limited", limitedSoloAdapter(spawns, true)]]),
          reviewers: [],
        }).run({
          repoRoot: repo,
          prompt: "do it",
          mode: "agent",
          harnesses: ["limited"],
          n: 1,
          onEvent: (event) => events.push(event.type),
        });
        // The typed limit is retryable-transient by class — without the A5
        // ordering the gate would burn maxRetries same-profile spawns on the
        // subject the vendor just refused.
        expect(spawns).toEqual(["solo"]);
        expect(events).toContain("route.profile.rotation_exhausted");
        expect(events).not.toContain("route.transient.retry_scheduled");
        expect(events).not.toContain("route.transient.exhausted");
        expect(legacyOutcome(res)).toBe("failed");
        const failure = new ArtifactStore(repo).readYaml<Record<string, unknown>>(
          join(res.runDir, "final", "failure.yaml"),
        );
        expect(failure).toMatchObject({
          category: "harness_unavailable",
          code: "credential_pool_exhausted",
          // The stream's own typed reset is the subject's evidence in the fold.
          resetsAt: A5_RESETS,
        });
      });
    },
  );

  it("a STRUCTURAL death over an EVIDENCE-FREE pool keeps its TRUE failure (evidence-gated terminal)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "limited", ["solo"]);
      const spawns: Array<string | null> = [];
      const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const res = await new Orchestrator({
        registry: new Map([["limited", limitedSoloAdapter(spawns, false)]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "do it",
        mode: "agent",
        harnesses: ["limited"],
        n: 1,
        onEvent: (event) =>
          events.push({ type: event.type, payload: event.payload as Record<string, unknown> }),
      });
      expect(spawns).toEqual(["solo"]);
      // Rotation WAS consulted and had nowhere to go — the provenance event
      // stays...
      const exhausted = events.find((e) => e.type === "route.profile.rotation_exhausted");
      expect(exhausted?.payload["reason"]).toBe("structural_pre_progress_failure");
      expect(legacyOutcome(res)).toBe("failed");
      const failure = new ArtifactStore(repo).readYaml<Record<string, unknown>>(
        join(res.runDir, "final", "failure.yaml"),
      );
      // ...but the TERMINAL is evidence-gated: neither the untyped death nor
      // any candidate row carries limit/unusable evidence, so claiming
      // "credential pool exhausted" would relabel an ordinary structural
      // failure as a credential refusal. The true failure survives instead.
      expect(failure?.["code"]).not.toBe("credential_pool_exhausted");
      expect(String(failure?.["safeMessage"] ?? "")).toContain("untyped vendor refusal");
    });
  });

  it("a VANILLA user's untyped pre-progress death is never pool-coded (empty registry, auto default)", async () => {
    const repo = await initRepo();
    // NO config at all: empty profile registry, absent limit_action (= auto).
    await withScopedConfigDir(async () => {
      const spawns: Array<string | null> = [];
      const adapter = limitedSoloAdapter(spawns, false);
      // A subscription-shaped default route (native session available): the
      // A6 auto default resolves to `rotate`, so the rotation decision RUNS —
      // and must still fail as-is over the empty, evidence-free pool.
      adapter.doctor = async () =>
        ConformanceReport.parse({
          harness_id: "limited",
          status: "ok",
          enabled_intents: ["implement"],
          auth_sources: [
            { source: "native_session", availability: "available", verification: "passed" },
          ],
        });
      const events: string[] = [];
      const res = await new Orchestrator({
        registry: new Map([["limited", adapter]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "do it",
        mode: "agent",
        harnesses: ["limited"],
        n: 1,
        onEvent: (event) => events.push(event.type),
      });
      expect(spawns).toEqual([null]);
      // The rotation decision DID run and found the pool empty — the gate we
      // are pinning is past that point, not an earlier ineligibility exit.
      expect(events).toContain("route.profile.rotation_exhausted");
      expect(legacyOutcome(res)).toBe("failed");
      const failure = new ArtifactStore(repo).readYaml<Record<string, unknown>>(
        join(res.runDir, "final", "failure.yaml"),
      );
      expect(failure?.["code"]).not.toBe("credential_pool_exhausted");
      expect(String(failure?.["safeMessage"] ?? "")).toContain("untyped vendor refusal");
    });
  });

  it("the READ-ONLY lane's pool-exhausted terminal is typed too (A5 lane parity)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "asker", ["solo"]);
      const profilesSeen: Array<string | null> = [];
      const asker = askAdapter("asker", function* (sessionId) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: sessionId, ts };
        yield {
          type: "error",
          session_id: sessionId,
          ts,
          error: "vendor rate limit exhausted",
          status: { kind: "api_retry", error_category: "rate_limit" },
          rate_limit: { resets_at: A5_RESETS, retry_delay_ms: 60_000 },
        };
        yield { type: "completed", session_id: sessionId, ts };
      });
      const askerRun = asker.run.bind(asker);
      asker.run = (spec) => {
        profilesSeen.push(spec.credential_profile?.profile_id ?? null);
        return askerRun(spec);
      };
      const res = await new Orchestrator({
        registry: new Map([["asker", asker]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
      });
      expect(profilesSeen).toEqual(["solo"]);
      expect(legacyOutcome(res)).toBe("failed");
      const failure = new ArtifactStore(repo).readYaml<Record<string, unknown>>(
        join(res.runDir, "final", "failure.yaml"),
      );
      expect(failure).toMatchObject({
        category: "harness_unavailable",
        code: "credential_pool_exhausted",
        resetsAt: A5_RESETS,
      });
    });
  });

  it("the CONVERGENCE last-result terminal lifts the typed pool refusal (A5)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "limited", ["solo"]);
      const lastReset = "2099-02-01T00:00:00.000Z";
      const spawns: Array<string | null> = [];
      const res = await new Orchestrator({
        registry: new Map([["limited", limitedSoloAdapter(spawns, true, lastReset)]]),
        reviewers: reviewers(),
      }).run({
        repoRoot: repo,
        prompt: "do it",
        mode: "agent",
        harnesses: ["limited"],
        attempts: 2,
      });
      // One spawn per convergence attempt — never transient same-profile burns.
      expect(spawns).toEqual(["solo", "solo"]);
      expect(res.lifecycle).toBe("failed");
      const failure = new ArtifactStore(repo).readYaml<Record<string, unknown>>(
        join(res.runDir, "final", "failure.yaml"),
      );
      expect(failure).toMatchObject({
        category: "harness_unavailable",
        code: "credential_pool_exhausted",
        resetsAt: lastReset,
      });
    });
  });

  it("the unpinned pool skips exhausted and unready rows and spawns the best ready sibling; a PIN refuses typed (D-U1/D-U6)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeRotatingProfiles(configDir, "asker", ["a", "b", "c", "d"]);
      const seen: string[] = [];
      const probedProfiles: string[] = [];
      const asker = answeringAdapter();
      asker.probeCredentialProfile = async (profile) => {
        probedProfiles.push(profile.profile_id);
        return {
          profile_id: profile.profile_id,
          harness_id: "asker",
          availability: profile.profile_id === "b" ? "unavailable" : "available",
          verification: profile.profile_id === "b" ? "failed" : "passed",
          verification_source: "local_store",
          detail: profile.profile_id === "b" ? "profile login expired" : "fixture profile verified",
          last_verified_at: new Date().toISOString(),
        };
      };
      const askerRun = asker.run.bind(asker);
      asker.run = (spec) => {
        seen.push(spec.credential_profile?.profile_id ?? "(none)");
        return askerRun(spec);
      };
      const saturatedA = () => [
        {
          subject: {
            harness: "asker",
            credential_route: "vendor_native" as const,
            plan_label: null,
            subject_id: "a",
          },
          constraints: [
            {
              id: "five_hour",
              label: "5 hour",
              used_ratio: 1,
              window_seconds: 18000,
              resets_at: null,
              cooldown_until: null,
            },
          ],
          source: "claude_oauth_usage" as const,
          observed_at: new Date().toISOString(),
          freshness: "fresh" as const,
        },
      ];
      const events: string[] = [];
      const res = await new Orchestrator({
        registry: new Map([["asker", asker]]),
        reviewers: [],
        quotaSnapshots: saturatedA,
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        onEvent: (event) => events.push(event.type),
      });
      expect(legacyOutcome(res)).toBe("success");
      // The unpinned pool skips exhausted "a" (fresh breach) and unready "b"
      // (expired login) and lands on the best ready sibling deterministically.
      expect(seen).toEqual(["c"]);
      expect(probedProfiles).toContain("a");
      expect(probedProfiles).toContain("b");
      expect(probedProfiles).toContain("c");
      expect(events).toContain("route.account.pool_selected");
      expect(events).not.toContain("route.profile.rotated");

      // An EXPLICIT pin on the exhausted "a" refuses TYPED before any spawn
      // (D-U6) — never a silent rotation onto the ready siblings.
      seen.length = 0;
      const pinnedEvents: string[] = [];
      const pinned = await new Orchestrator({
        registry: new Map([["asker", asker]]),
        reviewers: [],
        quotaSnapshots: saturatedA,
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        credentialProfileId: "a",
        onEvent: (event) => pinnedEvents.push(event.type),
      });
      expect(legacyOutcome(pinned)).toBe("failed");
      // 100% usage is provider-reported spending, never relabelled as the reserve (#318).
      expect(pinned.summary).toMatch(/over a provider-reported spent window/);
      expect(seen).toEqual([]);
      expect(pinnedEvents).toContain("route.profile.headroom_exceeded");
      expect(pinnedEvents).not.toContain("route.profile.rotated");
    });
  });

  it("refuses a pinned API key with a spent window before dispatch (W5.4)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        [
          "credential_profiles:",
          "  - profile_id: a",
          "    harness_id: asker",
          "    display_name: A",
          "    credential_kind: api_key",
          "    secret_ref: 'openai:a'",
          "  - profile_id: b",
          "    harness_id: asker",
          "    display_name: B",
          "    credential_kind: api_key",
          "    secret_ref: 'openai:b'",
          "",
        ].join("\n"),
      );
      const asker = answeringAdapter();
      const calls = vi.spyOn(asker, "run");
      const events: string[] = [];
      const res = await new Orchestrator({
        registry: new Map([["asker", asker]]),
        reviewers: [],
        quotaSnapshots: () => [
          {
            subject: {
              harness: "asker",
              credential_route: "managed_api_key",
              plan_label: null,
              subject_id: "a",
            },
            constraints: [
              {
                id: "five_hour",
                label: "5 hour",
                used_ratio: 1,
                window_seconds: 18000,
                resets_at: null,
                cooldown_until: null,
              },
            ],
            source: "claude_oauth_usage",
            observed_at: new Date().toISOString(),
            freshness: "fresh",
          },
        ],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
        credentialProfileId: "a",
        onEvent: (event) => events.push(event.type),
      });
      expect(legacyOutcome(res)).toBe("failed");
      expect(calls).not.toHaveBeenCalled();
      expect(
        new ArtifactStore(repo).readYaml(join(res.runDir, "final/failure.yaml")),
      ).toMatchObject({
        phase: "routing",
        code: "subscription_window_exhausted",
        resetsAt: null,
        quotaRefusal: { basis: "provider_window", constraintId: "five_hour" },
      });
      expect(events).toContain("route.profile.headroom_exceeded");
      expect(events).not.toContain("route.profile.rotated");
    });
  });

  it("admits a native-default Claude route when only Fable's scoped quota is exhausted", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(join(configDir, "config.yaml"), "version: 1\n");
      const seenModels: Array<string | null> = [];
      const asker = nativeAskAdapter("asker", (spec) => seenModels.push(spec.model_hint ?? null));
      const result = await new Orchestrator({
        registry: new Map([["asker", asker]]),
        reviewers: [],
        quotaSnapshots: () => [
          {
            subject: {
              harness: "asker",
              credential_route: "vendor_native",
              plan_label: "max",
              subject_id: null,
            },
            constraints: [
              {
                id: "weekly_scoped:Fable",
                label: "7 day (Fable)",
                applies_to_models: ["fable", "claude-fable-5", "best"],
                used_ratio: 1,
                window_seconds: 7 * 24 * 60 * 60,
                resets_at: new Date(Date.now() + 3_600_000).toISOString(),
                cooldown_until: null,
              },
            ],
            source: "claude_oauth_usage",
            observed_at: new Date().toISOString(),
            freshness: "fresh",
          },
        ],
      }).run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        harnesses: ["asker"],
      });
      expect(legacyOutcome(result)).toBe("success");
      expect(seenModels).toEqual([null]);
    });
  });

  it.each([
    { action: "rotate" as const, expectedProfile: "release-sol", expectedStarts: 1 },
    { action: "fail" as const, expectedProfile: "release-sol", expectedStarts: 1 },
  ])(
    "an unpinned run routes to the ready pool row regardless of limit_action=$action (unified model: the saturated legacy default subject is not a row)",
    async ({ action, expectedProfile, expectedStarts }) => {
      const repo = await initRepo();
      await withScopedConfigDir(async (configDir) => {
        writeFileSync(
          join(configDir, "config.yaml"),
          [
            "credential_profiles:",
            "  - profile_id: release-sol",
            "    harness_id: asker",
            "    display_name: Release Sol",
            "    credential_kind: config_dir_login",
            `    isolation_locator: '${join(configDir, "release-sol")}'`,
            "harnesses:",
            "  asker:",
            "    profile_policy:",
            `      limit_action: ${action}`,
            "",
          ].join("\n"),
        );
        const profilesSeen: Array<string | null> = [];
        const events: string[] = [];
        const asker = nativeAskAdapter("asker", (spec) =>
          profilesSeen.push(spec.credential_profile?.profile_id ?? null),
        );
        const result = await new Orchestrator({
          registry: new Map([["asker", asker]]),
          reviewers: [],
          quotaSnapshots: () => [
            {
              subject: {
                harness: "asker",
                credential_route: "vendor_native",
                plan_label: "plus",
                subject_id: null,
              },
              constraints: [
                {
                  id: "five_hour",
                  label: "5 hour",
                  used_ratio: 1,
                  window_seconds: 18_000,
                  resets_at: new Date(Date.now() + 3_600_000).toISOString(),
                  cooldown_until: null,
                },
              ],
              source: "codex_rollout",
              observed_at: new Date().toISOString(),
              freshness: "fresh",
            },
          ],
        }).run({
          repoRoot: repo,
          prompt: "2+2?",
          mode: "ask",
          harnesses: ["asker"],
          onEvent: (event) => events.push(event.type),
        });
        expect(profilesSeen).toHaveLength(expectedStarts);
        // The registered row IS the pool; the saturated null-subject snapshot
        // belongs to the legacy default subject (not a row) and cannot demote
        // the ready row — no rotation event fires, the pool simply selects.
        expect(legacyOutcome(result)).toBe("success");
        expect(profilesSeen).toEqual([expectedProfile]);
        expect(events).toContain("route.account.pool_selected");
        expect(events).not.toContain("route.profile.rotated");
      });
    },
  );

  it("keeps convergence cooldown checks bound to the admitted model and profile", async () => {
    const cases: Array<{
      name: string;
      model: string | null;
      profile: boolean;
      initialDefaultConstraint: boolean;
      liveScopedConstraint: boolean;
      expectedStarts: number;
    }> = [
      {
        name: "native default",
        model: null,
        profile: false,
        initialDefaultConstraint: false,
        liveScopedConstraint: true,
        expectedStarts: 2,
      },
      {
        name: "explicit Opus",
        model: "claude-opus-5",
        profile: false,
        initialDefaultConstraint: false,
        liveScopedConstraint: true,
        expectedStarts: 2,
      },
      {
        name: "explicit Fable",
        model: "claude-fable-5",
        profile: false,
        initialDefaultConstraint: false,
        liveScopedConstraint: true,
        expectedStarts: 1,
      },
      {
        name: "different profile subject",
        model: "claude-fable-5",
        profile: true,
        initialDefaultConstraint: true,
        liveScopedConstraint: false,
        expectedStarts: 2,
      },
    ];
    for (const testCase of cases) {
      const repo = await initRepo();
      await withScopedConfigDir(async (configDir) => {
        writeFileSync(
          join(configDir, "config.yaml"),
          testCase.profile
            ? [
                "credential_profiles:",
                "  - profile_id: alt",
                "    harness_id: worker",
                "    display_name: Alt",
                "    credential_kind: config_dir_login",
                `    isolation_locator: '${join(configDir, "alt")}'`,
                "",
              ].join("\n")
            : "version: 1\n",
        );
        let starts = 0;
        const worker: HarnessAdapter = {
          id: "worker",
          async discover() {
            return HarnessManifest.parse({
              id: "worker",
              display_name: "worker",
              kind: "local_cli",
              provider_family: "anthropic",
              capabilities: {
                implement: true,
                known_models: ["claude-opus-5", "claude-fable-5"],
              },
              auth_modes: ["local_session"],
              access_profiles_supported: ["workspace_write"],
            });
          },
          async doctor() {
            return ConformanceReport.parse({
              harness_id: "worker",
              status: "ok",
              enabled_intents: ["implement"],
              auth_sources: [
                {
                  source: "native_session",
                  availability: "available",
                  verification: "passed",
                },
              ],
            });
          },
          async probeCredentialProfile(profile) {
            return {
              profile_id: profile.profile_id,
              harness_id: "worker",
              availability: "available",
              verification: "passed",
              verification_source: "local_store",
              detail: "fixture profile verified",
              last_verified_at: new Date().toISOString(),
            };
          },
          async *run(spec) {
            starts += 1;
            const ts = new Date().toISOString();
            yield {
              type: "started",
              session_id: spec.session_id,
              ts,
              credential_route: "vendor_native",
              credential_profile_id: spec.credential_profile?.profile_id,
            };
            if (testCase.liveScopedConstraint) {
              yield {
                type: "status",
                session_id: spec.session_id,
                ts,
                credential_route: "vendor_native",
                quota: {
                  source: "claude_oauth_usage",
                  plan_label: "max",
                  subject_id: null,
                  constraints: [
                    {
                      id: "weekly_scoped:Fable",
                      label: "7 day (Fable)",
                      applies_to_models: ["fable", "claude-fable-5", "best"],
                      used_ratio: 1,
                      window_seconds: 7 * 24 * 60 * 60,
                      resets_at: new Date(Date.now() + 3_600_000).toISOString(),
                      cooldown_until: new Date(Date.now() + 3_600_000).toISOString(),
                    },
                  ],
                },
              };
            }
            yield { type: "error", session_id: spec.session_id, ts, error: "fixture failure" };
            yield { type: "completed", session_id: spec.session_id, ts };
          },
        };
        const initialSnapshots = testCase.initialDefaultConstraint
          ? [
              {
                subject: {
                  harness: "worker",
                  credential_route: "vendor_native" as const,
                  plan_label: "max",
                  subject_id: null,
                },
                constraints: [
                  {
                    id: "weekly_scoped:Fable",
                    label: "7 day (Fable)",
                    applies_to_models: ["fable", "claude-fable-5", "best"],
                    used_ratio: 1,
                    window_seconds: 7 * 24 * 60 * 60,
                    resets_at: new Date(Date.now() + 3_600_000).toISOString(),
                    cooldown_until: null,
                  },
                ],
                source: "claude_oauth_usage" as const,
                observed_at: new Date().toISOString(),
                freshness: "fresh" as const,
              },
            ]
          : [];
        const result = await new Orchestrator({
          registry: new Map([["worker", worker]]),
          reviewers: reviewers(),
          quotaSnapshots: () => initialSnapshots,
        }).run({
          repoRoot: repo,
          prompt: `repair ${testCase.name}`,
          mode: "agent",
          harnesses: ["worker"],
          attempts: 2,
          ...(testCase.model ? { models: { worker: testCase.model } } : {}),
          ...(testCase.profile ? { credentialProfileId: "alt" } : {}),
        });
        expect(starts, `${testCase.name}: ${result.summary}`).toBe(testCase.expectedStarts);
      });
    }
  }, 30000);

  it.each([
    { strictModel: undefined, blockFallback: true },
    { strictModel: undefined, blockFallback: false },
    { strictModel: true, blockFallback: false },
  ])(
    "Ask honors model routing with $strictModel and scoped refusal $blockFallback",
    async ({ strictModel, blockFallback }) => {
      const repo = await initRepo();
      await withScopedConfigDir(async (configDir) => {
        writeFileSync(
          join(configDir, "config.yaml"),
          [
            "credential_profiles:",
            "  - profile_id: work",
            "    harness_id: asker",
            "    display_name: Work",
            "    credential_kind: api_key",
            "    secret_ref: 'openai:work'",
            "harnesses:",
            "  asker:",
            "    default_model: claude-opus-5",
            "    fallback_model: claude-fable-5",
            "",
          ].join("\n"),
        );
        const seenModels: Array<string | null> = [];
        const asker = askAdapter("asker", function* () {});
        asker.discover = async () =>
          HarnessManifest.parse({
            id: "asker",
            display_name: "asker",
            kind: "local_cli",
            provider_family: "anthropic",
            capabilities: {
              plan: true,
              review: true,
              read_files: true,
              web_policy: "tools",
              known_models: ["claude-opus-5", "claude-fable-5"],
            },
            access_profiles_supported: ["readonly"],
          });
        asker.run = (spec) => {
          seenModels.push(spec.model_hint ?? null);
          return (async function* () {
            const ts = new Date().toISOString();
            yield {
              type: "started" as const,
              session_id: spec.session_id,
              ts,
              credential_route: "managed_api_key" as const,
            };
            if (spec.model_hint === "claude-opus-5") {
              yield {
                type: "error" as const,
                session_id: spec.session_id,
                ts,
                error: "primary model failed",
              };
            } else {
              yield {
                type: "message" as const,
                session_id: spec.session_id,
                ts,
                text: "fallback should not run",
              };
            }
            yield { type: "completed" as const, session_id: spec.session_id, ts };
          })();
        };
        const eventTypes: string[] = [];
        const result = await new Orchestrator({
          registry: new Map([["asker", asker]]),
          reviewers: [],
          quotaSnapshots: () =>
            blockFallback
              ? [
                  {
                    subject: {
                      harness: "asker",
                      credential_route: "managed_api_key",
                      plan_label: null,
                      subject_id: "work",
                    },
                    constraints: [
                      {
                        id: "weekly_scoped:Fable",
                        label: "7 day (Fable)",
                        applies_to_models: ["fable", "claude-fable-5", "best"],
                        used_ratio: 1,
                        window_seconds: 7 * 24 * 60 * 60,
                        resets_at: new Date(Date.now() + 3_600_000).toISOString(),
                        cooldown_until: null,
                      },
                    ],
                    source: "claude_oauth_usage",
                    observed_at: new Date().toISOString(),
                    freshness: "fresh",
                  },
                ]
              : [],
        }).run({
          repoRoot: repo,
          prompt: "2+2?",
          mode: "ask",
          harnesses: ["asker"],
          model: "claude-opus-5",
          strictModel,
          credentialProfileId: "work",
          onEvent: (event) => eventTypes.push(event.type),
        });
        const didFallback = !strictModel && !blockFallback;
        expect(result.lifecycle).toBe(didFallback ? "succeeded" : "failed");
        expect(
          seenModels,
          JSON.stringify({ summary: result.summary, facts: result.facts }),
        ).toEqual(["claude-opus-5", ...(didFallback ? ["claude-fable-5"] : [])]);
        if (blockFallback) expect(eventTypes).toContain("route.profile.headroom_exceeded");
        if (strictModel) expect(eventTypes).not.toContain("route.fallback.started");
      });
    },
  );

  it.each([undefined, true])(
    "Agent uses budget downgrade only without strict routing (%s)",
    async (strictModel) => {
      const repo = await initRepo();
      await withScopedConfigDir(async (configDir) => {
        writeFileSync(
          join(configDir, "config.yaml"),
          [
            "credential_profiles:",
            "  - profile_id: work",
            "    harness_id: worker",
            "    display_name: Work",
            "    credential_kind: api_key",
            "    secret_ref: 'openai:work'",
            "harnesses:",
            "  worker:",
            "    default_model: claude-opus-5",
            "    fallback_model: claude-fable-5",
            "",
          ].join("\n"),
        );
        const authority = new DelegationBudgetAuthority();
        const parentRunId = "run-parent-model-downgrade";
        const admissionId = "job-child-model-downgrade";
        const parentLedger = new BudgetLedger({ kind: "finite", maxUsd: 0.0555 });
        authority.registerParent(parentRunId, parentLedger);
        authority.noteChildAccepted(parentRunId, admissionId);
        try {
          const seenModels: Array<string | null> = [];
          const worker: HarnessAdapter = {
            id: "worker",
            async discover() {
              return HarnessManifest.parse({
                id: "worker",
                display_name: "worker",
                kind: "local_cli",
                provider_family: "anthropic",
                capabilities: {
                  implement: true,
                  known_models: ["claude-opus-5", "claude-fable-5"],
                },
                access_profiles_supported: ["workspace_write"],
              });
            },
            async doctor() {
              return ConformanceReport.parse({
                harness_id: "worker",
                status: "ok",
                enabled_intents: ["implement"],
              });
            },
            async probeCredentialProfile(profile) {
              return {
                profile_id: profile.profile_id,
                harness_id: "worker",
                availability: "available",
                verification: "passed",
                verification_source: "local_store",
                detail: "fixture profile verified",
                last_verified_at: new Date().toISOString(),
              };
            },
            async *run(spec) {
              seenModels.push(spec.model_hint ?? null);
              const ts = new Date().toISOString();
              yield { type: "started", session_id: spec.session_id, ts };
              writeFileSync(join(spec.cwd, "UNEXPECTED.txt"), "fallback should not run\n");
              yield { type: "completed", session_id: spec.session_id, ts };
            },
          };
          const eventTypes: string[] = [];
          const result = await new Orchestrator({
            registry: new Map([["worker", worker]]),
            reviewers: [],
            delegationBudgetAuthority: authority,
            quotaSnapshots: () => [
              {
                subject: {
                  harness: "worker",
                  credential_route: "managed_api_key",
                  plan_label: null,
                  subject_id: "work",
                },
                constraints: [
                  {
                    id: "weekly_scoped:Fable",
                    label: "7 day (Fable)",
                    applies_to_models: ["fable", "claude-fable-5", "best"],
                    used_ratio: 1,
                    window_seconds: 7 * 24 * 60 * 60,
                    resets_at: new Date(Date.now() + 3_600_000).toISOString(),
                    cooldown_until: null,
                  },
                ],
                source: "claude_oauth_usage",
                observed_at: new Date().toISOString(),
                freshness: "fresh",
              },
            ],
          }).run({
            repoRoot: repo,
            prompt: "make one change",
            mode: "agent",
            harnesses: ["worker"],
            models: { worker: "claude-opus-5" },
            strictModel,
            credentialProfileId: "work",
            runId: "run-child-model-downgrade",
            delegatedFromRunId: parentRunId,
            delegationAdmissionId: admissionId,
            onEvent: (event) => eventTypes.push(event.type),
          });
          if (strictModel) {
            expect(seenModels).toEqual(["claude-opus-5"]);
            expect(eventTypes).not.toContain("route.profile.headroom_exceeded");
          } else {
            expect(result.lifecycle).toBe("failed");
            expect(seenModels).toEqual([]);
            expect(eventTypes).toContain("route.profile.headroom_exceeded");
          }
        } finally {
          authority.beginParentClose(parentRunId);
          await authority.waitForChildren(parentRunId, 100);
        }
      });
    },
  );

  it("the agent routing refusal for a pinned spent window keeps its code and reset time", async () => {
    const repo = await initRepo();
    // A future reset: an elapsed window is not evidence at the decision (#457).
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        [
          "credential_profiles:",
          "  - profile_id: spent",
          "    harness_id: impl",
          "    display_name: Spent",
          "    credential_kind: api_key",
          "    secret_ref: 'openai:spent'",
          "",
        ].join("\n"),
      );
      const impl = diffImplementer("impl");
      const run = vi.spyOn(impl, "run");
      const res = await new Orchestrator({
        registry: new Map([[impl.id, impl]]),
        reviewers: reviewers(),
        quotaSnapshots: () => [
          {
            subject: {
              harness: "impl",
              credential_route: "managed_api_key",
              plan_label: null,
              subject_id: "spent",
            },
            constraints: [
              {
                id: "weekly_scoped:Fable",
                label: "7 day (Fable)",
                used_ratio: 1,
                window_seconds: 604800,
                resets_at: resetsAt,
                cooldown_until: null,
              },
            ],
            source: "claude_oauth_usage",
            observed_at: new Date().toISOString(),
            freshness: "fresh",
          },
        ],
      }).run({
        repoRoot: repo,
        prompt: "do it",
        mode: "agent",
        harnesses: ["impl"],
        credentialProfileId: "spent",
        n: 1,
      });

      expect(legacyOutcome(res)).toBe("failed");
      expect(run).not.toHaveBeenCalled();
      const failure = new ArtifactStore(repo).readYaml<Record<string, unknown>>(
        join(res.runDir, "final", "failure.yaml"),
      );
      expect(failure).toMatchObject({
        phase: "routing",
        category: "harness_unavailable",
        code: "subscription_window_exhausted",
        resetsAt,
      });
    });
  });

  it("readonly routing probes readiness in the SAME scoped env its run spawns with (W3.3)", async () => {
    const repo = await initRepo();
    let ranSpecEnv: Record<string, string> | undefined;
    let probedEnv: Record<string, string | null | undefined> | undefined;
    const adapter: HarnessAdapter = {
      id: "asker",
      async discover() {
        return HarnessManifest.parse({
          id: "asker",
          display_name: "asker",
          kind: "local_cli",
          provider_family: "openai",
          capabilities: { read_files: true },
          access_profiles_supported: ["readonly"],
        });
      },
      async doctor(spec) {
        // The route-admitting point-probe carries the run's scoped env; the
        // host-level statusAll probe carries none.
        if (spec.env) probedEnv = spec.env;
        return ConformanceReport.parse({
          harness_id: "asker",
          status: "ok",
          enabled_intents: ["explain"],
        });
      },
      async *run(spec) {
        ranSpecEnv = spec.env;
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        yield { type: "message", session_id: spec.session_id, ts, text: "4" };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const res = await new Orchestrator({
      registry: new Map([["asker", adapter]]),
      reviewers: [],
    }).run({ repoRoot: repo, prompt: "2+2?", mode: "ask", harnesses: ["asker"] });
    expect(legacyOutcome(res)).toBe("success");
    // The readiness truth that admitted the route was derived in the exact
    // env the run then received (TZ-1 §B: probe env === run env)…
    expect(probedEnv).toBeDefined();
    expect(ranSpecEnv).toEqual(probedEnv);
    // …and that env is the scoped throwaway HOME, not the operator's host env.
    expect(ranSpecEnv?.HOME).toBeDefined();
    expect(ranSpecEnv?.HOME).not.toBe(process.env.HOME);
  });

  it("readonly routing drops a route whose auth truth dies in the run's scoped env (W3.3)", async () => {
    const repo = await initRepo();
    let ran = false;
    const adapter: HarnessAdapter = {
      id: "asker",
      async discover() {
        return HarnessManifest.parse({
          id: "asker",
          display_name: "asker",
          kind: "local_cli",
          provider_family: "openai",
          capabilities: { read_files: true },
          access_profiles_supported: ["readonly"],
        });
      },
      async doctor(spec) {
        // Host env says ok; the run's scoped env cannot see the credentials —
        // the pre-W3.3 router would admit this route and the run would die.
        if (spec.env) {
          return ConformanceReport.parse({
            harness_id: "asker",
            status: "unavailable",
            reasons: ["subscription session is not visible in the scoped run env"],
          });
        }
        return ConformanceReport.parse({
          harness_id: "asker",
          status: "ok",
          enabled_intents: ["explain"],
        });
      },
      async *run(spec) {
        ran = true;
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const res = await new Orchestrator({
      registry: new Map([["asker", adapter]]),
      reviewers: [],
    }).run({ repoRoot: repo, prompt: "2+2?", mode: "ask", harnesses: ["asker"] });
    expect(legacyOutcome(res)).toBe("failed");
    expect(ran).toBe(false);
    expect(res.summary).toMatch(/scoped run env/);
  });

  it("mandatory attachment routing refuses an explicit mixed pool before providers and degrades an auto pool without refill", async () => {
    const repo = await initRepo();
    const image = join(repo, "shot.png");
    writeFileSync(image, "png-bytes\n");
    const attachment = {
      resource_id: "res-img",
      kind: "image" as const,
      mime: "image/png",
      name: "shot.png",
      sha256: `sha256:${createHash("sha256").update("png-bytes\n").digest("hex")}`,
      size_bytes: 10,
      path: image,
    };
    const runCounts = new Map<string, number>();
    const families: Record<string, ProviderFamily> = {
      blind: "openai",
      "sighted-a": "anthropic",
      "sighted-b": "google",
    };
    const mk = (id: string, acceptsImage: boolean): HarnessAdapter => ({
      id,
      async discover() {
        return HarnessManifest.parse({
          id,
          display_name: id,
          kind: "local_cli",
          provider_family: families[id],
          capabilities: { implement: true, review: true, read_files: true },
          capability_profile: {
            attachment_inputs: acceptsImage
              ? [
                  {
                    kind: "image",
                    mime_types: ["image/png"],
                    max_bytes: 1024,
                    max_count: 1,
                    transport: "file_path",
                  },
                ]
              : [],
          },
          access_profiles_supported: ["readonly", "workspace_write"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: id,
          status: "ok",
          enabled_intents: ["implement", "review", "explain"],
        });
      },
      async *run(spec) {
        runCounts.set(id, (runCounts.get(id) ?? 0) + 1);
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        yield { type: "message", session_id: spec.session_id, ts, text: `answered by ${id}` };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    });
    const registry = new Map<string, HarnessAdapter>([
      ["blind", mk("blind", false)],
      ["sighted-a", mk("sighted-a", true)],
      ["sighted-b", mk("sighted-b", true)],
    ]);
    // An explicit mixed pool is atomic: one incompatible member refuses the
    // entire request before even the compatible provider can start.
    const explicit = await new Orchestrator({ registry, reviewers: [] }).run({
      repoRoot: repo,
      prompt: "what is in this image?",
      mode: "agent",
      harnesses: ["blind", "sighted-a"],
      n: 2,
      attachments: [attachment],
    });
    expect(legacyOutcome(explicit)).toBe("failed");
    expect(explicit.summary).toMatch(/blind.*cannot receive every mandatory attachment/);
    expect(Object.fromEntries(runCounts)).toEqual({});

    // An auto pool may drop the incompatible lane, but it must disclose the
    // attachment stage and clamp to the two distinct survivors, never refill
    // the third slot by running either survivor twice.
    const auto = await new Orchestrator({ registry, reviewers: [] }).run({
      repoRoot: repo,
      prompt: "what is in this image?",
      mode: "agent",
      n: 3,
      attachments: [attachment],
    });
    expect(runCounts.get("blind") ?? 0).toBe(0);
    expect(runCounts.get("sighted-a")).toBe(1);
    expect(runCounts.get("sighted-b")).toBe(1);
    const degraded = readRunEvents(auto.runDir).find(
      (event) => event.type === "route.pool.degraded",
    );
    expect(degraded?.payload).toMatchObject({
      requested_harnesses: ["blind", "sighted-a", "sighted-b"],
      effective_harnesses: ["sighted-a", "sighted-b"],
      requested_n: 3,
      effective_n: 2,
      dropped_lanes: [expect.objectContaining({ harness_id: "blind", stage: "attachment" })],
    });
  });

  it("keeps an optional WebSearch error as warning evidence without blocking the answer", async () => {
    const repo = await initRepo();
    const adapter = askAdapter("web-bad", function* (sessionId) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: sessionId, ts };
      yield {
        type: "tool_call",
        session_id: sessionId,
        ts,
        text: "WebSearch",
        tool: {
          name: "WebSearch",
          kind: "web",
          use_id: "toolu_web",
          target: "current Node.js LTS version",
        },
      };
      yield {
        type: "tool_result",
        session_id: sessionId,
        ts,
        text: "tool_result: error: permission denied",
        tool: {
          name: "WebSearch",
          kind: "web",
          use_id: "toolu_web",
          status: "error",
          error_summary: "permission denied",
        },
      };
      yield { type: "message", session_id: sessionId, ts, text: "Memory answer only." };
      yield { type: "completed", session_id: sessionId, ts };
    });
    const orch = new Orchestrator({ registry: new Map([["web-bad", adapter]]), reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "google this",
      mode: "ask",
      harnesses: ["web-bad"],
      web: "auto",
      n: 1,
    });
    expect(legacyOutcome(res)).toBe("success");
    expect(readFileSync(join(res.runDir, "final", "answer.md"), "utf8")).toContain(
      "Memory answer only.",
    );
    const eventLog = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(eventLog).not.toContain("route.fallback.started");
    expect(eventLog).toContain("run.completed");
    // single-owner telemetry artifact records the web evidence
    const telemetry = readFileSync(join(res.runDir, "final", "telemetry.yaml"), "utf8");
    expect(telemetry).toContain("status: failed");
    expect(telemetry).toContain("permission denied");
    expect(telemetry).toContain("status: success_with_warnings");
  });

  it("does not require a live-policy run to attempt web", async () => {
    const repo = await initRepo();
    const adapter = askAdapter("no-web", function* (sessionId) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: sessionId, ts };
      yield {
        type: "message",
        session_id: sessionId,
        ts,
        text: "Answer from memory, no web call made.",
      };
      yield { type: "completed", session_id: sessionId, ts };
    });
    const orch = new Orchestrator({ registry: new Map([["no-web", adapter]]), reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "google this",
      mode: "ask",
      harnesses: ["no-web"],
      web: "live",
      n: 1,
    });
    expect(legacyOutcome(res)).toBe("success");
    expect(readFileSync(join(res.runDir, "final", "answer.md"), "utf8")).toContain(
      "Answer from memory",
    );
    expect(readFileSync(join(res.runDir, "context", "task.yaml"), "utf8")).toContain(
      "web_required: false",
    );
  });

  it("does not block on a tool error later recovered by the same invocation", async () => {
    const repo = await initRepo();
    const adapter = askAdapter("recovers", function* (sessionId) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: sessionId, ts };
      yield {
        type: "tool_call",
        session_id: sessionId,
        ts,
        text: "Bash",
        tool: { name: "Bash", kind: "command", use_id: "t1", target: "pnpm test" },
      };
      yield {
        type: "tool_result",
        session_id: sessionId,
        ts,
        tool: {
          name: "Bash",
          kind: "command",
          use_id: "t1",
          status: "error",
          error_summary: "2 tests failed",
        },
      };
      yield {
        type: "tool_result",
        session_id: sessionId,
        ts,
        tool: {
          name: "Bash",
          kind: "command",
          use_id: "t1",
          status: "ok",
          content_summary: "all green",
        },
      };
      yield { type: "message", session_id: sessionId, ts, text: "Recovered and finished." };
      yield { type: "completed", session_id: sessionId, ts };
    });
    const orch = new Orchestrator({ registry: new Map([["recovers", adapter]]), reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "do it",
      mode: "ask",
      harnesses: ["recovers"],
      n: 1,
    });
    expect(legacyOutcome(res)).toBe("success");
    expect(readFileSync(join(res.runDir, "final", "answer.md"), "utf8")).toContain(
      "Recovered and finished.",
    );
    const telemetry = readRunTelemetry(repo, res);
    expect(telemetry.attempts).toMatchObject([
      {
        harness_id: "recovers",
        unrecovered_tool_errors: 0,
        tool_errors_total: 1,
        tool_errors: [
          { tool: "Bash", tool_use_id: "t1", summary: "2 tests failed", recovered: true },
        ],
      },
    ]);
  });

  it("keeps a readonly answer with an unrecovered non-web tool warning usable", async () => {
    const repo = await initRepo();
    const adapter = askAdapter("warns", function* (sessionId) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: sessionId, ts };
      yield {
        type: "tool_call",
        session_id: sessionId,
        ts,
        text: "Bash",
        tool: { name: "Bash", kind: "command", use_id: "t1", target: "make it" },
      };
      yield {
        type: "tool_result",
        session_id: sessionId,
        ts,
        tool: {
          name: "Bash",
          kind: "command",
          use_id: "t1",
          status: "error",
          error_summary: "command not found",
        },
      };
      yield { type: "message", session_id: sessionId, ts, text: "Claimed done anyway." };
      yield { type: "completed", session_id: sessionId, ts };
    });
    const orch = new Orchestrator({ registry: new Map([["warns", adapter]]), reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "do it",
      mode: "ask",
      harnesses: ["warns"],
      n: 1,
    });
    expect(legacyOutcome(res)).toBe("success");
    expect(readFileSync(join(res.runDir, "final", "answer.md"), "utf8")).toContain(
      "Claimed done anyway.",
    );
    const telemetry = readFileSync(join(res.runDir, "final", "telemetry.yaml"), "utf8");
    expect(telemetry).toContain("tool_warnings_total: 1");
    expect(telemetry).toContain("status: success_with_warnings");
  });

  it("budget-degraded race keeps envelope isolation + adoption (requested semantics stick)", async () => {
    const repo = await initRepo();
    // Cap sized so the wave guard denies the SECOND slot: requested
    // n=2, granted 1. The surviving candidate must still run in an isolated
    // envelope (never silently in-place) and its work be ADOPTED after.
    const configDir = reapMk(join(tmpdir(), "claudexor-degraded-race-"));
    writeFileSync(join(configDir, "config.yaml"), "budget:\n  estimate_usd_floor: 5\n");
    const prev = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = configDir;
    try {
      const orch = new Orchestrator({
        registry: new Map([
          ["a", diffImplementer("a", "local")],
          ["b", diffImplementer("b", "openai")],
        ]),
        reviewers: reviewers(),
      });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["a", "b"],
        n: 2,
        inPlace: true,
        paidBudget: { kind: "finite", maxUsd: 5 },
      });
      expect(res.candidates.length).toBe(1); // wave guard trimmed the wave
      const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
      // The surviving slot ran ISOLATED: its work reached the live tree via
      // ADOPTION (work_product.adopted event), not direct in-place mutation.
      expect(events).toContain("work_product.adopted");
      expect(existsSync(join(repo, "CHANGED.txt"))).toBe(true);
      const wp = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
      expect(wp).toContain("adopted: true");
    } finally {
      if (prev === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
      else process.env.CLAUDEXOR_CONFIG_DIR = prev;
    }
  });

  async function raceRegistry(repo: string, markCandidateTrees = false) {
    const registry = new Map([
      ["a", diffImplementer("a", "local")],
      ["b", diffImplementer("b", "openai")],
    ]);
    if (markCandidateTrees) {
      writeFileSync(join(repo, ".gitignore"), "scratch-ok\n");
      await commitFixture(repo, ".gitignore", "ignore candidate scratch");
      for (const adapter of registry.values()) {
        const run = adapter.run.bind(adapter);
        adapter.run = async function* (spec) {
          // A fresh verification tree can only receive the patch.
          writeFileSync(join(spec.cwd, "scratch-ok"), "present");
          yield* run(spec);
        };
      }
    }
    return registry;
  }

  it.each([false, true])(
    "FinalVerifier: the winning patch must pass its gates in a fresh tree (needs candidate scratch: %s)",
    async (needsScratch) => {
      const repo = await initRepo();
      const res = await new Orchestrator({
        registry: await raceRegistry(repo, needsScratch),
        reviewers: reviewers(),
      }).run({
        repoRoot: repo,
        prompt: "implement",
        mode: "agent",
        harnesses: ["a", "b"],
        n: 2,
        tests: [
          shellGate(
            needsScratch ? "test -f CHANGED.txt && test -f scratch-ok" : "test -f CHANGED.txt",
          ),
        ],
      });
      const events = readRunEvents(res.runDir);
      const gates = events.filter((e) => e.type === "gate.completed").map((e) => e.payload);
      expect(
        gates
          .filter((g) => g.passed && g.attempt_id !== "final-verify")
          .map((g) => g.attempt_id)
          .sort(),
      ).toEqual(["a01", "a02"]);
      expect(gates.at(-1)).toMatchObject({ attempt_id: "final-verify", passed: !needsScratch });
      const store = new ArtifactStore(repo);
      const decision = store.readYaml<DecisionRecord>(
        join(res.runDir, "arbitration/decision.yaml"),
      );
      expect(decision?.final_verify).toMatchObject({
        attempted: true,
        applied_cleanly: true,
        gates_passed: !needsScratch,
      });
      expect(res.lifecycle).toBe("succeeded");
      expect(res.facts).toMatchObject({
        lifecycle: "succeeded",
        review: "approved",
        checks: needsScratch ? "failed" : "passed",
        reason: needsScratch ? "checks_failed" : null,
      });
      expect(events.at(-1)?.type).toBe(needsScratch ? "run.blocked" : "run.completed");
      const facts = readRunFacts(repo, res);
      expect(facts.gates.receipt_attempt_id).toBe("final-verify");
      expect(facts.apply.eligibility?.eligible).toBe(!needsScratch);
      if (needsScratch) {
        expect(events.at(-1)?.payload.phase).toBe("verification");
        expect(store.readYaml(join(res.runDir, "final/failure.yaml"))).toMatchObject({
          phase: "verification",
        });
        expect(existsSync(join(repo, "CHANGED.txt"))).toBe(false);
      }
    },
  );

  it("FinalVerifier: distinguishes failed gates, patch conflict, missing base and checkout failure", async () => {
    const repo = await initRepo();
    const { finalVerifyPatch } = await import("@claudexor/delivery");
    const noopVerifyLog = { emit: () => undefined };
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
    const goodPatch = [
      "diff --git a/v.txt b/v.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/v.txt",
      "@@ -0,0 +1 @@",
      "+verified",
      "",
    ].join("\n");
    const failingGates = [{ id: "g1", ...shellGate("exit 3"), required: true }];
    const gatesFail = await finalVerifyPatch(
      repo,
      { baseSha, diff: goodPatch },
      failingGates,
      noopVerifyLog,
    );
    expect(gatesFail).toMatchObject({
      attempted: true,
      applied_cleanly: true,
      gates_passed: false,
    });
    // A patch built against content the base never had -> apply refusal.
    const conflictPatch = [
      "diff --git a/math.js b/math.js",
      "index 000..111 100644",
      "--- a/math.js",
      "+++ b/math.js",
      "@@ -1 +1 @@",
      "-CONTENT THE BASE NEVER HAD",
      "+patched",
      "",
    ].join("\n");
    const conflict = await finalVerifyPatch(
      repo,
      { baseSha, diff: conflictPatch },
      failingGates,
      noopVerifyLog,
    );
    expect(conflict.attempted).toBe(true);
    expect(conflict.applied_cleanly).toBe(false);
    // No base sha at the HELPER level FAILS CLOSED (the in-place exemption
    // is a caller decision): an envelope patch without a recorded base
    // cannot be proven and must block, never silently bypass INV-115.
    const noBase = await finalVerifyPatch(repo, { diff: goodPatch }, failingGates, noopVerifyLog);
    expect(noBase.attempted).toBe(true);
    expect(noBase.applied_cleanly).toBeNull();
    const { finalVerifyBlocks } = await import("@claudexor/delivery");
    expect(finalVerifyBlocks(noBase)).toBe(true);

    // A nonempty SHA also exercises the failed checkout path.
    const rec = await finalVerifyPatch(
      repo,
      { baseSha: "0000000000000000000000000000000000000000", diff: "diff --git a/x b/x\n" },
      [],
      { emit: () => undefined },
    );
    // worktreeAdd cannot check out a nonexistent sha -> the verifier ERRORED.
    expect(rec).toMatchObject({ attempted: true, applied_cleanly: null });
    expect(rec.reason).toBeTruthy();
    expect(finalVerifyBlocks(rec)).toBe(true);
  });

  it("inactivity watchdog: a wedged harness stream ends as a typed failure, never a forever-running run (INV-116)", async () => {
    const repo = await initRepo();
    // One event, then silence with no exit: only the abort the watchdog
    // fires can end this stream (mirrors a wedged vendor CLI).
    let aborted = false;
    const hangingAdapter: HarnessAdapter = {
      ...askAdapter("wedged", function* () {
        /* unused */
      }),
      async *run(spec) {
        yield { type: "started", session_id: spec.session_id, ts: new Date().toISOString() };
        const abort = spec.extra?.["abortSignal"] as AbortSignal | undefined;
        await new Promise<void>((resolve) => {
          if (abort?.aborted) return resolve();
          abort?.addEventListener("abort", () => resolve(), { once: true });
        });
        aborted = abort?.aborted === true;
      },
    };
    const prev = process.env["CLAUDEXOR_HARNESS_INACTIVITY_TIMEOUT_MS"];
    process.env["CLAUDEXOR_HARNESS_INACTIVITY_TIMEOUT_MS"] = "400";
    try {
      const orch = new Orchestrator({
        registry: new Map([["wedged", hangingAdapter]]),
        reviewers: [],
      });
      const started = Date.now();
      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "ask",
        harnesses: ["wedged"],
      });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(legacyOutcome(res)).toBe("failed");
      expect(res.summary).toContain("inactivity watchdog");
      expect(aborted).toBe(true);
      const telemetry = readRunTelemetry(repo, res);
      expect(telemetry.attempts).toMatchObject([
        {
          harness_id: "wedged",
          transient_failures: [{ kind: "timeout", category: "timeout", retryable: false }],
        },
      ]);
      expect(readRunEvents(res.runDir).at(-1)?.type).toBe("run.failed");
    } finally {
      if (prev === undefined) delete process.env["CLAUDEXOR_HARNESS_INACTIVITY_TIMEOUT_MS"];
      else process.env["CLAUDEXOR_HARNESS_INACTIVITY_TIMEOUT_MS"] = prev;
    }
  });

  it("settles every announced run once on failure, cancellation and normal return (QA-034)", async () => {
    const repo = await initRepo();
    const store = new ArtifactStore(repo);
    const { guardAnnouncedRun } = await import("./runTerminals.js");
    const settled: string[] = [];
    const onSettled = (id: string) => {
      settled.push(id);
    };
    const context = (runId: string, taskId: string) => {
      const paths = store.createRun(runId);
      const log = new EventLog(paths.eventsPath, runId, taskId);
      return { paths, log, runId, taskId, mode: "agent" as const, phase: "race", store };
    };

    await expect(
      guardAnnouncedRun(
        undefined,
        async () => {
          throw new Error("pre-announce boom");
        },
        undefined,
        onSettled,
      ),
    ).rejects.toThrow("pre-announce boom");
    expect(settled).toEqual([]);

    const failed = context("run-netted", "task-netted");
    const res = await guardAnnouncedRun(
      undefined,
      async (announce) => {
        failed.log.emit("run.created", { mode: "agent", prompt: "x" });
        announce(failed);
        throw new Error("escaped mid-strategy");
      },
      undefined,
      onSettled,
    );
    expect(legacyOutcome(res)).toBe("failed");
    expect(res.summary).toContain("escaped mid-strategy");
    expect(readRunEvents(failed.paths.root).at(-1)?.type).toBe("run.failed");
    expect(readFileSync(join(failed.paths.finalDir, "failure.yaml"), "utf8")).toContain(
      "escaped mid-strategy",
    );
    expect(settled).toEqual(["run-netted"]);

    const stopped = context("run-net-cancel", "task-nc");
    const cancelled = await guardAnnouncedRun(
      AbortSignal.abort(),
      async (announce) => {
        stopped.log.emit("run.created", { mode: "agent", prompt: "x" });
        announce(stopped);
        throw new Error("abort surfaced as throw");
      },
      undefined,
      onSettled,
    );
    expect(cancelled.lifecycle).toBe("cancelled");
    expect(readRunEvents(stopped.paths.root).at(-1)).toMatchObject({
      type: "run.failed",
      payload: { lifecycle: "cancelled" },
    });
    expect(settled).toEqual(["run-netted", "run-net-cancel"]);

    // This strategy returns successfully without emitting its own terminal.
    const ok = context("hook-ok", "t2");
    const result = await guardAnnouncedRun(
      undefined,
      async (announce) => {
        announce(ok);
        return {
          runId: ok.runId,
          taskId: ok.taskId,
          mode: ok.mode,
          lifecycle: "succeeded",
          facts: makeOutcomeFacts("succeeded"),
          winner: null,
          runDir: ok.paths.root,
          summary: "ok",
          candidates: [],
        };
      },
      undefined,
      onSettled,
    );
    expect(result.lifecycle).toBe("succeeded");
    expect(readRunEvents(ok.paths.root).at(-1)?.type).toBe("run.completed");
    expect(settled).toEqual(["run-netted", "run-net-cancel", "hook-ok"]);
  });

  it("discloses a requested effort on a harness with no declared ladder via ignored_settings (INV-105)", async () => {
    const repo = await initRepo();
    // A carrier-less adapter must disclose omission and retain the preference
    // in final typed telemetry, without injecting assistant conversation text.
    const registry = new Map<string, HarnessAdapter>([
      ["codex", realLikeAdapter("codex", "openai")],
    ]);
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(join(configDir, "config.yaml"), "harnesses:\n  codex:\n    effort: high\n");
      const orch = new Orchestrator({ registry, reviewers: [] });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["codex"],
        n: 1,
      });
      const disclosure = readRunEvents(res.runDir).find(
        ({ type, payload }) =>
          type === "harness.event" &&
          payload.attempt_id === "a01" &&
          payload.type === "status" &&
          Array.isArray(payload.ignored_settings),
      );
      expect(disclosure?.payload).toMatchObject({
        harness_id: "codex",
        ignored_settings: expect.arrayContaining([expect.stringContaining("effort=high")]),
      });
      const telemetry = new ArtifactStore(repo).readYaml<{
        attempts: Array<{ effort_resolution: unknown }>;
      }>(join(res.runDir, "final", "telemetry.yaml"));
      expect(telemetry?.attempts[0]?.effort_resolution).toEqual({
        requested: "high",
        submitted: null,
        resolution: "omitted",
        source: "adapter",
        parameter: null,
        observed: null,
        observedSource: null,
      });
    });
  });

  it.each([
    { pool: "explicit", model: "model-x" },
    { pool: "Auto", model: "model-y" },
    { pool: "Auto", model: "auto-model" },
  ])(
    "QA-035: freezes the Settings route for $pool ($model) before dispatch",
    async ({ pool, model }) => {
      const repo = await initRepo();
      const codex = realLikeAdapter("codex");
      const run = vi.spyOn(codex, "run");
      const registry = new Map([["codex", codex]]);
      const supportedAuto = pool === "Auto" && model === "model-y";
      if (supportedAuto) {
        // Auto may drop this lane. An explicit pool would have to refuse it.
        const cursor = realLikeAdapter("cursor", "google");
        const discover = cursor.discover.bind(cursor);
        cursor.discover = async () =>
          HarnessManifest.parse({ ...(await discover()), access_profiles_supported: ["readonly"] });
        registry.set("cursor", cursor);
      }
      const res = await withScopedConfigDir(async (configDir) => {
        writeFileSync(
          join(configDir, "config.yaml"),
          `harnesses:\n  codex:\n    default_model: ${model}\n    effort: high\n`,
        );
        return new Orchestrator({ registry, reviewers: [] }).run({
          repoRoot: repo,
          prompt: "x",
          mode: "agent",
          n: 1,
          ...(pool === "explicit" ? { harnesses: ["codex"] } : {}),
          ...(supportedAuto ? { access: "workspace_write" as const } : {}),
        });
      });
      // Exact Retry must not re-resolve the defaults from newer settings.
      const task = new ArtifactStore(repo).readYaml<TaskContract>(
        join(res.runDir, "context/task.yaml"),
      );
      expect(task?.routing_models).toEqual({ codex: model });
      expect(task?.routing_efforts).toEqual({ codex: "high" });
      if (model === "auto-model") {
        // This default is not in the manifest. The route was frozen before rejection.
        expect(res.lifecycle).toBe("failed");
        expect(readRunEvents(res.runDir).at(-1)?.payload.phase).toBe("routing");
        expect(run).not.toHaveBeenCalled();
        return;
      }
      expect(res.lifecycle).toBe("succeeded");
      expect(run.mock.calls.map(([s]) => [s.model_hint, s.effort_hint])).toEqual([[model, "high"]]);
      if (supportedAuto) {
        expect(
          readRunEvents(res.runDir).find((e) => e.type === "route.pool.degraded")?.payload,
        ).toMatchObject({
          effective_harnesses: ["codex"],
          dropped_lanes: [{ harness_id: "cursor", stage: "access" }],
        });
      }
    },
  );

  it.each(["before", "after"])(
    "records the readiness-preferred auth switch %s started and keeps its marker out of the answer",
    async (order) => {
      const repo = await initRepo();
      const adapter = askAdapter("authy", function* (sessionId) {
        const ts = new Date().toISOString();
        const started = { type: "started", session_id: sessionId, ts };
        if (order === "after") yield started;
        yield {
          type: "message",
          session_id: sessionId,
          ts,
          ...(order === "before" ? { credential_route: undefined } : {}),
          text: "[auth] auto selected api_key route because doctor smoke-proved it",
          payload: {
            auth_switched: true,
            from_auth_mode: "local_session",
            to_auth_mode: "api_key",
            reason: "readiness_preferred",
          },
        };
        if (order === "before") yield started;
        yield { type: "message", session_id: sessionId, ts, text: "Answered." };
        if (order === "before") {
          yield {
            type: "usage",
            session_id: sessionId,
            ts,
            usage: { cost_usd: 0.08005475 },
          };
        }
        yield { type: "completed", session_id: sessionId, ts };
      });
      const orch = new Orchestrator({ registry: new Map([["authy", adapter]]), reviewers: [] });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "do it",
        mode: "ask",
        harnesses: ["authy"],
        n: 1,
        ...(order === "before" ? { paidBudget: { kind: "finite" as const, maxUsd: 1.5 } } : {}),
      });
      expect(legacyOutcome(res)).toBe("success");
      expect(res.facts.reason).toBeNull();
      const events = readRunEvents(res.runDir);
      const auth = events
        .filter((e) => e.type === "route.fallback.auth_switched")
        .map((e) => RouteFallbackPayload.parse(e.payload));
      expect(auth).toMatchObject([
        {
          from_harness: "authy",
          to_harness: "authy",
          from_auth_mode: "local_session",
          to_auth_mode: "api_key",
          reason: "readiness_preferred",
          attempt_id: "a01",
        },
      ]);
      const answer = readFileSync(join(res.runDir, "final", "answer.md"), "utf8");
      expect(answer).toContain("Answered.");
      expect(answer).not.toContain("[auth]");
      if (order === "before") {
        expect(events.findLast((e) => e.type === "budget.cash")?.payload).toMatchObject({
          cash_spend_usd: 0.08005475,
          valuation_usd: 0,
          cash_knowledge: "exact",
          estimated: false,
        });
      }
    },
  );

  it("does not start a fallback solely because optional web failed", async () => {
    const repo = await initRepo();
    const bad = askAdapter("web-bad", function* (sessionId) {
      const ts = new Date().toISOString();
      yield {
        type: "tool_call",
        session_id: sessionId,
        ts,
        text: "WebSearch",
        tool: {
          name: "WebSearch",
          kind: "web",
          use_id: "toolu_web",
          target: "current Node.js LTS version",
        },
      };
      yield {
        type: "tool_result",
        session_id: sessionId,
        ts,
        tool: {
          name: "WebSearch",
          kind: "web",
          use_id: "toolu_web",
          status: "error",
          error_summary: "permission denied",
        },
      };
      yield { type: "message", session_id: sessionId, ts, text: "Memory answer only." };
    });
    const good = askAdapter(
      "web-good",
      function* (sessionId) {
        const ts = new Date().toISOString();
        yield {
          type: "tool_call",
          session_id: sessionId,
          ts,
          text: "WebSearch",
          tool: {
            name: "WebSearch",
            kind: "web",
            use_id: "toolu_web2",
            target: "current Node.js LTS version",
          },
        };
        yield {
          type: "tool_result",
          session_id: sessionId,
          ts,
          tool: {
            name: "WebSearch",
            kind: "web",
            use_id: "toolu_web2",
            status: "ok",
            content_summary: "search result",
          },
        };
        yield { type: "message", session_id: sessionId, ts, text: "Web-backed answer." };
      },
      "anthropic",
    );
    const primary = vi.spyOn(bad, "run");
    const fallback = vi.spyOn(good, "run");
    const orch = new Orchestrator({
      registry: new Map([
        ["web-bad", bad],
        ["web-good", good],
      ]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "google this",
      mode: "ask",
      harnesses: ["web-bad", "web-good"],
      web: "auto",
    });
    expect(legacyOutcome(res)).toBe("success");
    expect(readFileSync(join(res.runDir, "final", "answer.md"), "utf8")).toContain(
      "Memory answer only.",
    );
    const eventLog = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(eventLog).not.toContain("route.fallback.started");
    expect(eventLog).not.toContain("route.fallback.completed");
    expect(primary).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("stores no-project Ask artifacts in the user config store, not the synthetic repo root", async () => {
    await withScopedConfigDir(async (configDir) => {
      const noProjectRoot = noProjectRepoRoot();
      mkdirSync(noProjectRoot, { recursive: true });
      const registry = new Map<string, HarnessAdapter>([
        ["fake-success", createFakeHarness("fake-success")],
      ]);
      const orch = new Orchestrator({ registry, reviewers: [] });
      const res = await orch.run({
        repoRoot: noProjectRoot,
        prompt: "2+2?",
        mode: "ask",
        contextMode: "off",
        harnesses: ["fake-success"],
      });
      expect(legacyOutcome(res)).toBe("success");
      expect(res.runDir.startsWith(join(configDir, "runs"))).toBe(true);
      expect(existsSync(join(res.runDir, "final", "answer.md"))).toBe(true);
      expect(existsSync(join(noProjectRoot, ".claudexor"))).toBe(false);
    });
  });

  it("rejects contextMode off outside no-project Ask", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-success", createFakeHarness("fake-success")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    await expect(
      orch.run({
        repoRoot: repo,
        prompt: "2+2?",
        mode: "ask",
        contextMode: "off",
        harnesses: ["fake-success"],
      }),
    ).rejects.toThrow("contextMode 'off' is only supported for Ask without a repoRoot");
  });

  it("deep scan records a pre-stream scout failure without disposing a slow admitted sibling's HOME", async () => {
    const repo = await initRepo();
    const rejected = askAdapter("scout-setup-fail", () => []);
    const slowBase = askAdapter("scout-slow", () => []);
    let scopedHome: string | null = null;
    let observedHomeAlive = false;
    const slow: HarnessAdapter = {
      ...slowBase,
      async *run(spec) {
        scopedHome = spec.env["HOME"] ?? null;
        await new Promise((resolve) => setTimeout(resolve, 60));
        observedHomeAlive = scopedHome !== null && existsSync(scopedHome);
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        yield {
          type: "message",
          session_id: spec.session_id,
          ts,
          text: "Slow scout report",
          final: true,
        };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const orch = new Orchestrator({
      registry: new Map<string, HarnessAdapter>([
        [rejected.id, rejected],
        [slow.id, slow],
      ]),
      reviewers: [],
    });
    rejectSessionPreparationFor(orch, rejected.id);

    const res = await orch.run({
      repoRoot: repo,
      prompt: "map the repository",
      mode: "ask",
      deepScan: true,
      n: 2,
      harnesses: [rejected.id, slow.id],
    });

    expect(legacyOutcome(res)).toBe("success");
    expect(observedHomeAlive).toBe(true);
    expect(scopedHome).not.toBeNull();
    expect(existsSync(scopedHome ?? "")).toBe(false);
    expect(readFileSync(join(res.runDir, "final", "report.md"), "utf8")).toContain(
      "Slow scout report",
    );
    expect(
      readRunEvents(res.runDir).some(
        (event) => event.type === "harness.started" && event.payload["harness_id"] === rejected.id,
      ),
    ).toBe(false);
    expect(
      new ArtifactStore(repo).readYaml(join(res.runDir, "final/explore-findings.yaml")),
    ).toMatchObject({
      omissions: [
        {
          attempt_id: "a01",
          harness_id: rejected.id,
          status: "failed",
          error: expect.stringContaining("scout-setup-fail profile preparation rejected"),
        },
      ],
    });
  });

  it.each([
    { maxUsd: 5, count: 2 },
    { maxUsd: 0.04, count: 1 },
  ])(
    "QA-019: records $count/2 subscription scouts under a $maxUsd cap",
    async ({ maxUsd, count }) => {
      const repo = await initRepo();
      // The second scout reserves the estimate floor ($0.05), even on a native route.
      const scout = askAdapter("sub-scout", function* (sessionId) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: sessionId, ts, credential_route: "vendor_native" };
        yield {
          type: "message",
          session_id: sessionId,
          ts,
          text: "Subscription scout analysis.",
          credential_route: "vendor_native",
        };
        yield { type: "completed", session_id: sessionId, ts, credential_route: "vendor_native" };
      });
      const started = vi.spyOn(scout, "run");
      const registry = new Map([[scout.id, scout]]);
      const orch = new Orchestrator({
        registry,
        reviewers: [],
        paidBudget: { kind: "finite", maxUsd },
      });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "map auth and run storage",
        mode: "ask",
        deepScan: true,
        harnesses: ["sub-scout"],
        n: 2,
      });
      expect(legacyOutcome(res)).toBe("success");
      expect(started).toHaveBeenCalledTimes(count);
      const report = readFileSync(join(res.runDir, "final", "report.md"), "utf8");
      expect(report).toContain(`Explorers succeeded: ${count}/2`);
      if (count === 1) {
        const omissions = readFileSync(join(res.runDir, "final", "omissions.md"), "utf8");
        expect(omissions).toContain("budget denied before spawn");
        const findings = new ArtifactStore(repo).readYaml(
          join(res.runDir, "final/explore-findings.yaml"),
        );
        expect(findings).toMatchObject({
          attempts: expect.arrayContaining([
            expect.objectContaining({
              attempt_id: "a02",
              harness_id: "sub-scout",
              status: "failed",
              error: expect.stringContaining("budget denied before spawn"),
            }),
          ]),
        });
      }
    },
  );

  it("QA-019/QA-050: an all-denied scan names budget in the terminal (classifier), never harness_error/auth", async () => {
    const repo = await initRepo();
    const fake = createFakeHarness("fake-success");
    const registry = new Map([[fake.id, fake]]);
    const run = vi.spyOn(fake, "run");
    const orch = new Orchestrator({
      registry,
      reviewers: [],
      // A $0 finite cap refuses every non-proven-free scout before spawn.
      paidBudget: { kind: "finite", maxUsd: 0 },
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "map auth and run storage",
      mode: "ask",
      deepScan: true,
      harnesses: ["fake-success"],
      n: 2,
    });
    expect(run).not.toHaveBeenCalled();
    expect(res.lifecycle).toBe("failed");
    expect(res.facts).toMatchObject({ lifecycle: "failed", reason: "budget_exhausted" });
    expect(
      readRunEvents(res.runDir)
        .filter((e) => e.type === "budget.lease.created")
        .map((e) => e.payload)
        .sort((a, b) => String(a.attempt_id).localeCompare(String(b.attempt_id))),
    ).toMatchObject([
      { attempt_id: "a01", granted: false, denied: "finite_zero" },
      { attempt_id: "a02", granted: false, denied: "finite_zero" },
    ]);
    const failure = new ArtifactStore(repo).readYaml<RunFailure>(
      join(res.runDir, "final/failure.yaml"),
    );
    expect(failure).toMatchObject({
      phase: "budget",
      category: "budget",
      code: "finite_zero",
      nextActions: expect.arrayContaining([expect.stringMatching(/raise.*budget/i)]),
    });
    expect(JSON.stringify(failure)).not.toMatch(/harness authentication|retry after setup/i);
  });

  it("QA-034: the pool ordering rationale is recorded once as run telemetry evidence (order + decisive reason + per-candidate entries)", async () => {
    const repo = await initRepo();
    const a = askAdapter("route-a", function* (sessionId) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: sessionId, ts };
      yield { type: "message", session_id: sessionId, ts, text: "Answer from route-a." };
      yield { type: "completed", session_id: sessionId, ts };
    });
    const b = askAdapter(
      "route-b",
      function* (sessionId) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: sessionId, ts };
        yield { type: "message", session_id: sessionId, ts, text: "Answer from route-b." };
        yield { type: "completed", session_id: sessionId, ts };
      },
      "anthropic",
    );
    const registry = new Map<string, HarnessAdapter>([
      ["route-a", a],
      ["route-b", b],
    ]);
    const first = vi.spyOn(a, "run");
    const other = vi.spyOn(b, "run");
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "2+2?",
      mode: "ask",
      routingGoal: "economy",
      harnesses: ["route-a", "route-b"],
    });
    expect(legacyOutcome(res)).toBe("success");
    const rationale = readRunTelemetry(repo, res).routing_rationale;
    expect(rationale).toMatchObject({
      goal: "economy",
      reason: "all_incremental_cash_unknown",
      order: ["route-a", "route-b"],
    });
    expect(rationale?.entries).toHaveLength(2);
    for (const id of ["route-a", "route-b"]) {
      expect(rationale?.entries).toContainEqual(
        expect.objectContaining({
          harness_id: id,
          billing_knowledge: "unknown",
          incremental_cost_usd: null,
          eligible: true,
        }),
      );
    }
    expect(first).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps a scout with tool warnings in the result (reducer available: %s)",
    async (canMerge) => {
      const repo = await initRepo();
      const warned = askAdapter("warned", function* (sessionId) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: sessionId, ts };
        yield {
          type: "tool_call",
          session_id: sessionId,
          ts,
          text: "Grep",
          tool: { name: "Grep", kind: "search", use_id: "g1", target: "packages/*/package.json" },
        };
        yield {
          type: "tool_result",
          session_id: sessionId,
          ts,
          tool: {
            name: "Grep",
            kind: "search",
            use_id: "g1",
            status: "error",
            error_summary: "bad glob",
          },
        };
        yield { type: "message", session_id: sessionId, ts, text: "Useful repository analysis." };
        yield { type: "completed", session_id: sessionId, ts };
      });
      const clean = canMerge
        ? reducerAdapter("clean", { synthOutcome: "merge" })
        : askAdapter(
            "clean",
            function* (sessionId) {
              const ts = new Date().toISOString();
              yield { type: "started", session_id: sessionId, ts };
              yield { type: "message", session_id: sessionId, ts, text: "Second useful analysis." };
              yield { type: "completed", session_id: sessionId, ts };
            },
            "anthropic",
          );
      const runId = "run-scout-warning";
      const warnedPath = join(new ArtifactStore(repo).runPaths(runId).findingsDir, "a01.md");
      const mergeInputs: { prompt: string; report: string }[] = [];
      const run = clean.run.bind(clean);
      clean.run = (spec) => {
        if (spec.intent === "synthesize")
          mergeInputs.push({ prompt: spec.prompt, report: readFileSync(warnedPath, "utf8") });
        return run(spec);
      };
      const orch = new Orchestrator({
        registry: new Map([
          ["warned", warned],
          ["clean", clean],
        ]),
        reviewers: [],
      });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "map auth and run storage",
        mode: "ask",
        deepScan: true,
        harnesses: ["warned", "clean"],
        ...(canMerge ? { runId } : {}),
        n: 2,
      });
      expect(legacyOutcome(res)).toBe("success");
      const explore = readFileSync(join(res.runDir, "final", "report.md"), "utf8");
      const telemetry = readRunTelemetry(repo, res);
      expect(telemetry.tool_warnings_total).toBe(1);
      if (canMerge) {
        expect(mergeInputs).toHaveLength(1);
        expect(mergeInputs[0]?.prompt).toContain(warnedPath);
        expect(mergeInputs[0]?.prompt).not.toContain("Useful repository analysis.");
        expect(mergeInputs[0]?.report).toContain("Useful repository analysis.");
        expect(mergeInputs[0]?.report).toContain("Grep: bad glob");
        expect(explore).toContain("MERGED-SYNTHESIS");
      } else {
        expect(mergeInputs).toEqual([]);
        expect(explore).toContain("Explorers succeeded: 2/2");
        expect(explore).toContain("Useful repository analysis.");
        expect(explore).toContain("Tool warnings");
      }
    },
  );

  // A synthesize-capable read-only adapter (#27 / D-6). It answers the audit
  // (scout) intent with a distinct per-scout report and, on the synthesize
  // (reducer) intent, either merges or errors — driving the reducer stories.
  function reducerAdapter(
    id: string,
    opts: {
      synthOutcome: "merge" | "error";
      scoutCostUsd?: number;
      /** Abort the run's OUTER signal MID-reducer (after the merge message, before
       * completion) — the cancel-during-synthesis race (INV-116). */
      abortMidSynth?: AbortController;
    },
  ): HarnessAdapter {
    return {
      id,
      async discover() {
        return HarnessManifest.parse({
          id,
          display_name: id,
          kind: "local_cli",
          provider_family: "openai",
          capabilities: { plan: true, review: true, read_files: true, synthesize: true },
          access_profiles_supported: ["readonly"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: id,
          status: "ok",
          enabled_intents: ["explain", "audit", "plan", "review", "synthesize"],
        });
      },
      async *run(spec) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          credential_route: "managed_api_key",
        } as never;
        if (spec.intent === "synthesize") {
          if (opts.synthOutcome === "error") {
            yield {
              type: "error",
              session_id: spec.session_id,
              ts,
              error: "reducer model crashed",
              credential_route: "managed_api_key",
            } as never;
          } else {
            yield {
              type: "message",
              session_id: spec.session_id,
              ts,
              text: "MERGED-SYNTHESIS: deduped scout findings, attributed disagreements, kept omissions.",
              credential_route: "managed_api_key",
            } as never;
            // The run is cancelled WHILE the reducer streams: the scouts already
            // finished, so the pre-synthesis abort check passed and only the
            // post-synthesis re-check can catch this (INV-116).
            opts.abortMidSynth?.abort();
          }
          yield { type: "completed", session_id: spec.session_id, ts } as never;
          return;
        }
        yield {
          type: "message",
          session_id: spec.session_id,
          ts,
          text: `Scout analysis from ${spec.session_id}.`,
          credential_route: "managed_api_key",
        } as never;
        if (opts.scoutCostUsd)
          yield {
            type: "usage",
            session_id: spec.session_id,
            ts,
            usage: { cost_usd: opts.scoutCostUsd },
            credential_route: "managed_api_key",
          } as never;
        yield { type: "completed", session_id: spec.session_id, ts } as never;
      },
    };
  }

  it.each(["fake-implement", "fake-success"] as const)(
    "#27: a multi-scout deep scan publishes the reducer report and retains both inputs (%s)",
    async (id) => {
      const repo = await initRepo();
      const adapter = createFakeHarness(id);
      const run = vi.spyOn(adapter, "run");
      const registry = new Map([[id, adapter]]);
      const orch = new Orchestrator({ registry, reviewers: [] });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "map auth and run storage",
        mode: "ask",
        deepScan: true,
        harnesses: [id],
        n: 2,
      });
      expect(run.mock.calls.map(([s]) => s.intent)).toEqual(["audit", "audit", "synthesize"]);
      expect(res.candidates.map((a) => a.attemptId).sort()).toEqual(["a01", "a02"]);
      const report = readFileSync(join(res.runDir, "final", "report.md"), "utf8");
      expect(report).toContain("Merged synthesis");
      expect(report).not.toContain("Explorers succeeded");
      expect(report).not.toContain("Raw scout bundle");
      // Raw scout reports remain as per-attempt artifacts.
      expect(existsSync(join(res.runDir, "findings", "a01.md"))).toBe(true);
      expect(existsSync(join(res.runDir, "findings", "a02.md"))).toBe(true);
      expect(existsSync(join(res.runDir, "final", "explore-findings.yaml"))).toBe(true);
      expect(existsSync(join(res.runDir, "final", "omissions.md"))).toBe(true);
      expect(
        readRunEvents(res.runDir).find(
          (event) => event.type === "output.ready" && event.payload["path"] === "final/report.md",
        )?.payload["kind"],
      ).toBe("report");
      const telemetry = readRunTelemetry(repo, res);
      expect(telemetry.deep_scan_synthesis).toMatchObject({
        status: "succeeded",
        reducer_attempt_id: "synth",
      });
      expect(telemetry.attempts.find((a) => a.attempt_id === "synth")).toMatchObject({
        harness_id: id,
        outcome: { status: "success" },
      });
      const workProduct = new ArtifactStore(repo).readYaml<WorkProduct>(
        join(res.runDir, "final/work_product.yaml"),
      );
      expect(legacyOutcome(res)).toBe("success");
      expect(workProduct?.producer_attempt_id).toBe("synth");
      expect(readRunFacts(repo, res).deliverable.producer_attempt_id).toBe("synth");
    },
  );

  it("INV-116: a cancel that lands WHILE the deep-scan reducer runs is a cancelled terminal, never a laundered success", async () => {
    const repo = await initRepo();
    const ac = new AbortController();
    // The scouts finish while the signal is live (pre-synthesis abort check
    // passes); the reducer then aborts the OUTER signal mid-merge, so only the
    // post-synthesis re-check can catch it.
    const messages: string[] = [];
    const registry = new Map<string, HarnessAdapter>([
      [
        "synth-cancel",
        reducerAdapter("synth-cancel", { synthOutcome: "merge", abortMidSynth: ac }),
      ],
    ]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "map auth and run storage",
      mode: "ask",
      deepScan: true,
      harnesses: ["synth-cancel"],
      n: 2,
      signal: ac.signal,
      onHarnessEvent(e) {
        if (e.type === "message" && e.text) messages.push(e.text);
      },
    });
    expect(messages).toContainEqual(expect.stringContaining("MERGED-SYNTHESIS"));
    expect(res.lifecycle).toBe("cancelled");
    // No success artifact: the merged report.md is never written on the cancel.
    expect(existsSync(join(res.runDir, "final", "report.md"))).toBe(false);
    const summary = readFileSync(join(res.runDir, "final", "summary.md"), "utf8");
    expect(summary).toContain("Lifecycle: cancelled");
    expect(summary).not.toContain("Merged synthesis");
    expect(summary).not.toContain("MERGED-SYNTHESIS");
  });

  it("#27: a failed reducer degrades to an HONEST raw scout bundle, never a fake synthesis", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["synth-crash", reducerAdapter("synth-crash", { synthOutcome: "error" })],
    ]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "map auth and run storage",
      mode: "ask",
      deepScan: true,
      harnesses: ["synth-crash"],
      n: 2,
    });
    // The run still SUCCEEDS — the scouts produced reports; only the merge failed.
    expect(legacyOutcome(res)).toBe("success");
    const report = readFileSync(join(res.runDir, "final", "report.md"), "utf8");
    expect(report).toContain("Raw scout bundle — NOT a merged synthesis");
    expect(report).toContain("Explorers succeeded: 2/2");
    expect(report).toContain("Scout analysis from");
    const telemetry = readRunTelemetry(repo, res);
    expect(telemetry.deep_scan_synthesis).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("reducer model crashed"),
      reducer_attempt_id: "synth",
    });
    // The bundle has multiple authors, not the first scout as its sole producer.
    expect(readRunFacts(repo, res).deliverable.producer_attempt_id).toBeNull();
    const workProduct = new ArtifactStore(repo).readYaml<{ meta: { scout_attempt_ids: string[] } }>(
      join(res.runDir, "final", "work_product.yaml"),
    );
    expect(workProduct?.meta.scout_attempt_ids.slice().sort()).toEqual(["a01", "a02"]);
    // The reducer attempt is still on the roster (its cost/route are visible).
    expect(telemetry.attempts.find((a) => a.attempt_id === "synth")).toMatchObject({
      harness_id: "synth-crash",
      outcome: { status: "failed" },
    });
  });

  it("#27/QA-050: a budget-denied reducer degrades honestly with a budget reason (classifier)", async () => {
    const repo = await initRepo();
    // Two metered scouts settle 4.98 of a $5 cap; the reducer's finite estimate
    // floor (0.05) then exceeds the 0.02 headroom and is refused before spawn.
    const metered = reducerAdapter("metered-synth", { synthOutcome: "merge", scoutCostUsd: 2.49 });
    const run = vi.spyOn(metered, "run");
    const registry = new Map([[metered.id, metered]]);
    const orch = new Orchestrator({
      registry,
      reviewers: [],
      paidBudget: { kind: "finite", maxUsd: 5 },
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "map auth and run storage",
      mode: "ask",
      deepScan: true,
      harnesses: ["metered-synth"],
      n: 2,
    });
    expect(legacyOutcome(res)).toBe("success");
    const report = readFileSync(join(res.runDir, "final", "report.md"), "utf8");
    expect(report).toContain("Raw scout bundle — NOT a merged synthesis");
    expect(report).toContain("Explorers succeeded: 2/2");
    // The merged text must NOT appear — the reducer never spawned.
    expect(report).not.toContain("MERGED-SYNTHESIS");
    expect(run.mock.calls.map(([s]) => s.intent)).toEqual(["audit", "audit"]);
    expect(res.spendUsd).toBe(4.98);
    expect(readRunTelemetry(repo, res).deep_scan_synthesis).toMatchObject({
      status: "failed",
      reason: expect.stringMatching(/budget-denied:.*headroom/i),
    });
    expect(
      readRunEvents(res.runDir).find(
        (e) => e.type === "budget.lease.created" && e.payload.attempt_id === "synth",
      )?.payload,
    ).toMatchObject({ granted: false, denied: "estimate_headroom" });
  });

  it("#27: a width-1 deep scan skips the reducer (single report needs no merge)", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-implement", createFakeHarness("fake-implement")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "map auth and run storage",
      mode: "ask",
      deepScan: true,
      harnesses: ["fake-implement"],
      n: 1,
    });
    expect(legacyOutcome(res)).toBe("success");
    const report = readFileSync(join(res.runDir, "final", "report.md"), "utf8");
    // No reducer ran; the single scout report is presented honestly, not as a merge.
    expect(report).not.toContain("Merged synthesis");
    const telemetry = readFileSync(join(res.runDir, "final", "telemetry.yaml"), "utf8");
    expect(telemetry).toContain("status: skipped");
    expect(telemetry).not.toMatch(/attempt_id: synth/);
    expect(readRunFacts(repo, res).deliverable.producer_attempt_id).toBe("a01");
  });

  it("runs deterministic gates from the tests input (test-driven, not vacuous)", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-success", createFakeHarness("fake-success")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });

    // A failing gate must make the candidate red (gates are no longer vacuous).
    const failed = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-success"],
      n: 1,
      tests: [shellGate("exit 1")],
    });
    expect(failed.candidates[0]?.status).toBe("red");

    // A passing gate keeps the candidate green.
    const passed = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-success"],
      n: 1,
      tests: [shellGate("true")],
    });
    expect(passed.candidates[0]?.status).toBe("green");
  });

  // A release marker alone only means cleanup has begun. Observe the owned
  // slot while the adapter runs, before checking the same directory is gone.
  function trackWorkspace(root: string, slot: "a01" | "converge", adapter: HarnessAdapter) {
    const taskId = "task-cleanup";
    const base = join(projectRuntimeDir(root), "workspaces", taskId, slot);
    const run = adapter.run.bind(adapter);
    const active: { cwd: string; envelopeId: string }[] = [];
    adapter.run = (spec) => {
      const owner = JSON.parse(readFileSync(join(base, "owner.json"), "utf8"));
      active.push({ cwd: spec.cwd, envelopeId: owner.envelope_id });
      return run(spec);
    };
    return {
      taskId,
      expectReleased(result: OrchestratorResult) {
        expect(active).toHaveLength(1);
        expect(active[0]?.cwd).toBe(slot === "a01" ? join(base, "tree") : root);
        expect(active[0]?.envelopeId).toBeTruthy();
        expect(readRunEvents(result.runDir)).toContainEqual(
          expect.objectContaining({
            type: "harness.event",
            payload: expect.objectContaining({
              source: "claudexor",
              phase: "workspace.release_started",
              released_attempt_id: slot,
              envelope_id: active[0]?.envelopeId,
            }),
          }),
        );
        expect(() => lstatSync(base)).toThrow(expect.objectContaining({ code: "ENOENT" }));
      },
    };
  }

  it("does not leak a worktree when a candidate errors", async () => {
    const repo = await initRepo();
    const throwing: HarnessAdapter = {
      id: "throwing",
      async discover() {
        return HarnessManifest.parse({
          id: "throwing",
          display_name: "throwing",
          kind: "local_cli",
          capabilities: { implement: true },
          access_profiles_supported: ["workspace_write"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({ harness_id: "throwing", status: "ok" });
      },
      async *run() {
        throw new Error("boom");
      },
    };
    const workspace = trackWorkspace(repo, "a01", throwing);
    const registry = new Map<string, HarnessAdapter>([["throwing", throwing]]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    const res = await orch.run({
      taskId: workspace.taskId,
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["throwing"],
      n: 1,
    });
    expect(legacyOutcome(res)).toBe("failed");
    expect(existsSync(join(res.runDir, "final", "failure.yaml"))).toBe(true);
    expect(readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8")).toContain(
      "attempts/a01/attempt.yaml",
    );
    workspace.expectReleased(res);
  });

  type ReviewerChoice = { id: string; model: string | null; effort: string | null };

  function recordingPanel(...adapters: HarnessAdapter[]) {
    const registry = new Map([["fake-impl", diffImplementer("fake-impl")]]);
    const seen: ReviewerChoice[] = [];
    for (const adapter of adapters) {
      registry.set(adapter.id, adapter);
      const run = adapter.run.bind(adapter);
      adapter.run = (spec) => {
        seen.push({ id: adapter.id, model: spec.model_hint, effort: spec.effort_hint });
        return run(spec);
      };
    }
    return {
      registry,
      expectRequests(repo: string, res: OrchestratorResult, expected: ReviewerChoice[]) {
        // Parallel starts can differ from panel order. Check both boundaries.
        expect(seen).toHaveLength(expected.length);
        expect(seen).toEqual(expect.arrayContaining(expected));
        const review = new ArtifactStore(repo).readYaml<{
          reviewer_requests: ReviewCandidateResult["reviewerRequests"];
        }>(join(res.runDir, "reviews/a01.yaml"));
        const saved = review?.reviewer_requests.map((r) => ({
          id: r.harness_id,
          model: r.requested_model,
          effort: r.requested_effort,
        }));
        expect(saved).toHaveLength(expected.length);
        expect(saved).toEqual(expect.arrayContaining(expected));
      },
    };
  }

  function catalogReviewer(id: string, family: ProviderFamily, ids?: string[]): HarnessAdapter {
    return {
      id,
      async discover() {
        return HarnessManifest.parse({
          id,
          display_name: id,
          kind: "local_cli",
          provider_family: family,
          capabilities: {
            read_files: true,
            review: true,
            effort_levels: family === "anthropic" ? ["max"] : [],
          },
          access_profiles_supported: ["readonly"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: id,
          status: "ok",
          enabled_intents: ["review"],
        });
      },
      ...(ids
        ? {
            async models() {
              return ids.map((id) => ({ id, label: null, context_window: null, routes: null }));
            },
          }
        : {}),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          observed_model: spec.model_hint ?? `${id}-observed`,
        };
        yield { type: "message", session_id: spec.session_id, ts, text: "[]\n" };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
  }

  it("applies a per-family reviewer model override (cheaper reviewer)", async () => {
    const repo = await initRepo();
    const { registry, expectRequests } = recordingPanel(
      realLikeAdapter("rev-openai", "openai"),
      realLikeAdapter("rev-anthropic", "anthropic"),
    );
    const orch = new Orchestrator({
      registry,
      reviewerModels: { openai: "o-cheap-model", anthropic: "a-cheap-model" },
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-impl"],
      n: 1,
    });
    expectRequests(repo, res, [
      { id: "rev-openai", model: "o-cheap-model", effort: null },
      { id: "rev-anthropic", model: "a-cheap-model", effort: null },
    ]);
  });

  it("applies per-family reviewer effort overrides", async () => {
    const repo = await initRepo();
    function reviewer(id: string, family: ProviderFamily) {
      const ids =
        family === "anthropic"
          ? ["claude-opus-4-8", "opus"]
          : ["gemini-3.1-pro", "gemini-3.5-flash", "gpt-5.5-xhigh-1M", "o-review"];
      const adapter = catalogReviewer(id, family, ids);
      // Preserve the independent observed model and end of stream.
      adapter.run = async function* (spec) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          observed_model: `${id}-observed`,
        };
        yield { type: "message", session_id: spec.session_id, ts, text: "[]\n" };
      };
      return adapter;
    }
    const { registry, expectRequests } = recordingPanel(
      reviewer("rev-openai", "openai"),
      reviewer("rev-anthropic", "anthropic"),
    );
    const orch = new Orchestrator({
      registry,
      reviewerModels: { openai: "o-review", anthropic: "opus" },
      reviewerEfforts: { anthropic: "max" },
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-impl"],
      n: 1,
    });
    expectRequests(repo, res, [
      { id: "rev-openai", model: "o-review", effort: null },
      { id: "rev-anthropic", model: "opus", effort: "max" },
    ]);
  });

  it("honors an explicit reviewer panel with repeated same-harness model entries", async () => {
    const repo = await initRepo();
    const { registry, expectRequests } = recordingPanel(
      catalogReviewer("rev-claude", "anthropic", ["claude-opus-4-8"]),
      catalogReviewer("rev-cursor", "cursor", [
        "gemini-3.1-pro",
        "gemini-3.5-flash",
        "gpt-5.5-xhigh-1M",
      ]),
    );
    const orch = new Orchestrator({
      registry,
      reviewerPanel: [
        { harness: "rev-claude", model: "claude-opus-4-8", effort: "max" },
        { harness: "rev-cursor", model: "gemini-3.1-pro" },
        { harness: "rev-cursor", model: "gemini-3.5-flash" },
        { harness: "rev-cursor", model: "gpt-5.5-xhigh-1M" },
      ],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-impl"],
      n: 1,
    });
    expect(legacyOutcome(res)).toBe("success");
    expectRequests(repo, res, [
      { id: "rev-claude", model: "claude-opus-4-8", effort: "max" },
      { id: "rev-cursor", model: "gemini-3.1-pro", effort: null },
      { id: "rev-cursor", model: "gemini-3.5-flash", effort: null },
      { id: "rev-cursor", model: "gpt-5.5-xhigh-1M", effort: null },
    ]);
  });

  it("keeps the review when an explicit panel names an effort for a harness with no effort controls", async () => {
    // This used to fail the whole run at review preflight ("does not support
    // requested effort"). The harness simply has no knob: the preference stays
    // in the reviewer's receipt as omitted, the panel discloses it, and the
    // review runs (owner decision 2026-10-05).
    const repo = await initRepo();
    const { registry, expectRequests } = recordingPanel(
      catalogReviewer("rev-cursor", "cursor", ["gemini-3.1-pro"]),
    );
    const orch = new Orchestrator({
      registry,
      reviewerPanel: [{ harness: "rev-cursor", model: "gemini-3.1-pro", effort: "max" }],
    });

    const effortRes = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-impl"],
      n: 1,
    });
    expect(legacyOutcome(effortRes)).toBe("success");
    expectRequests(repo, effortRes, [{ id: "rev-cursor", model: "gemini-3.1-pro", effort: "max" }]);
    const events = readFileSync(join(effortRes.runDir, "events.jsonl"), "utf8");
    expect(events).toContain(
      "reviewer effort omitted: reviewer harness 'rev-cursor' declares no effort controls",
    );
  });

  it("uses configured default model for harness-only explicit reviewer panel entries", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        "harnesses:\n  rev:\n    default_model: configured-review-model\n",
      );
      const { registry, expectRequests } = recordingPanel(
        catalogReviewer("rev", "cursor", ["configured-review-model"]),
      );
      const orch = new Orchestrator({ registry, reviewerPanel: [{ harness: "rev" }] });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["fake-impl"],
        n: 1,
      });
      expect(res.facts.review).toBe("not_run");
      expectRequests(repo, res, [{ id: "rev", model: "configured-review-model", effort: null }]);
    });
  });

  function expectScopedHome(home: string | null | undefined) {
    expect(home).toMatch(/\S/);
    expect(home).not.toBe(process.env.HOME);
  }

  it("validates explicit reviewer models against the scoped per-run auth route", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        "harnesses:\n  rev:\n    auth_preference: subscription\n",
      );
      const modelSpecs: DoctorSpec[] = [];
      const doctorSpecs: DoctorSpec[] = [];
      const runSpecs: Array<{ auth: string; home: string | undefined }> = [];
      const reviewer: HarnessAdapter = {
        ...catalogReviewer("rev", "cursor"),
        async doctor(spec) {
          doctorSpecs.push(spec);
          return ConformanceReport.parse({
            harness_id: "rev",
            status: spec.env?.["HOME"] && spec.authPreference === "api_key" ? "ok" : "unavailable",
            enabled_intents:
              spec.env?.["HOME"] && spec.authPreference === "api_key" ? ["review"] : [],
          });
        },
        async models(spec) {
          modelSpecs.push(spec ?? { cwd: "" });
          return spec?.env?.["HOME"] && spec.authPreference === "api_key"
            ? [{ id: "scoped-api-model", label: null, context_window: null, routes: null }]
            : [{ id: "native-model", label: null, context_window: null, routes: null }];
        },
        async *run(spec) {
          const ts = new Date().toISOString();
          runSpecs.push({ auth: spec.auth_preference, home: spec.env?.["HOME"] });
          yield {
            type: "started",
            session_id: spec.session_id,
            ts,
            observed_model: spec.model_hint ?? "rev-observed",
          };
          yield { type: "message", session_id: spec.session_id, ts, text: "[]\n" };
          yield { type: "completed", session_id: spec.session_id, ts };
        },
      };
      const registry = new Map<string, HarnessAdapter>([
        ["fake-impl", diffImplementer("fake-impl")],
        ["rev", reviewer],
      ]);
      const orch = new Orchestrator({
        registry,
        reviewerPanel: [{ harness: "rev", model: "scoped-api-model" }],
      });
      await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["fake-impl"],
        authPreference: "api_key",
        n: 1,
      });
      const scopedDoctorSpec = doctorSpecs.find(
        (spec) => spec.authPreference === "api_key" && Boolean(spec.env?.["HOME"]),
      );
      expectScopedHome(scopedDoctorSpec?.env?.HOME);
      expect(modelSpecs).toHaveLength(1);
      expect(modelSpecs[0]?.authPreference).toBe("api_key");
      expectScopedHome(modelSpecs[0]?.env?.HOME);
      expect(runSpecs).toHaveLength(1);
      expect(runSpecs[0]?.auth).toBe("api_key");
      expectScopedHome(runSpecs[0]?.home);
    });
  });

  it("selects automatic reviewers using scoped per-run auth readiness", async () => {
    const repo = await initRepo();
    const doctorSpecs: DoctorSpec[] = [];
    const runSpecs: Array<{ auth: string; home: string | undefined }> = [];
    const reviewer: HarnessAdapter = {
      ...catalogReviewer("rev", "cursor"),
      async doctor(spec) {
        doctorSpecs.push(spec);
        const scopedSubscription = spec.env?.["HOME"] && spec.authPreference === "subscription";
        return ConformanceReport.parse({
          harness_id: "rev",
          status: scopedSubscription ? "ok" : "unavailable",
          enabled_intents: scopedSubscription ? ["review"] : [],
        });
      },
      async *run(spec) {
        const ts = new Date().toISOString();
        runSpecs.push({ auth: spec.auth_preference, home: spec.env?.["HOME"] });
        yield { type: "started", session_id: spec.session_id, ts };
        yield { type: "message", session_id: spec.session_id, ts, text: "[]\n" };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const registry = new Map<string, HarnessAdapter>([
      ["fake-impl", diffImplementer("fake-impl")],
      ["rev", reviewer],
    ]);
    const orch = new Orchestrator({ registry });

    await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      review: true,
      harnesses: ["fake-impl"],
      authPreference: "subscription",
      n: 1,
    });

    const selected = doctorSpecs.find((spec) => spec.authPreference === "subscription");
    expectScopedHome(selected?.env?.HOME);
    expect(runSpecs.map((spec) => spec.auth)).toEqual(["subscription"]);
    expectScopedHome(runSpecs[0]?.home);
  });

  it("skips disabled automatic reviewers before doctor probes", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(join(configDir, "config.yaml"), "harnesses:\n  rev:\n    enabled: false\n");
      const reviewer = catalogReviewer("rev", "cursor");
      const doctor = vi.spyOn(reviewer, "doctor");
      const run = vi.spyOn(reviewer, "run");
      const orch = new Orchestrator({
        registry: new Map([
          ["fake-impl", diffImplementer("fake-impl")],
          ["rev", reviewer],
        ]),
      });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        review: true,
        harnesses: ["fake-impl"],
        n: 1,
      });
      expect(doctor).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(legacyOutcome(res)).toBe("success");
      expect(res.facts).toMatchObject({ review_requested: true, review: "not_run" });
      expect(
        readRunEvents(res.runDir)
          .filter((e) => e.type === "review.preflight")
          .map((e) => e.payload),
      ).toContainEqual(
        expect.objectContaining({
          ignored_settings: expect.arrayContaining([
            expect.stringMatching(/'rev'.*disabled in settings/),
          ]),
        }),
      );
    });
  });

  it("retries transient explicit reviewer model inventory failures before failing the panel", async () => {
    const repo = await initRepo();
    const modelCallTimes: number[] = [];
    const reviewer = catalogReviewer("rev", "cursor", ["retry-model"]);
    const run = vi.spyOn(reviewer, "run");
    const inventory = reviewer.models!.bind(reviewer);
    reviewer.models = async (spec) => {
      modelCallTimes.push(Date.now());
      if (modelCallTimes.length === 1) throw new Error("transient inventory crash");
      return inventory(spec);
    };
    const registry = new Map<string, HarnessAdapter>([
      ["fake-impl", diffImplementer("fake-impl")],
      ["rev", reviewer],
    ]);
    const orch = new Orchestrator({
      registry,
      reviewerPanel: [{ harness: "rev", model: "retry-model" }],
    });

    await orch.run({ repoRoot: repo, prompt: "x", mode: "agent", harnesses: ["fake-impl"], n: 1 });

    expect(modelCallTimes).toHaveLength(2);
    expect((modelCallTimes[1] ?? 0) - (modelCallTimes[0] ?? 0)).toBeGreaterThanOrEqual(200);
    expect(run.mock.calls.map(([spec]) => spec.model_hint)).toEqual(["retry-model"]);
  });

  type ReviewerOptions = {
    kind?: "local_cli" | "fake";
    status?: "ok" | "degraded" | "unavailable";
    enabledIntents?: string[];
    reviewCapability?: boolean;
    accessProfiles?: string[];
    discoverThrows?: boolean;
    models?: string[];
    modelsThrow?: boolean;
    disabled?: boolean;
    omitModels?: boolean;
    knownModels?: string[];
  };

  function preflightReviewer(opts: ReviewerOptions): HarnessAdapter {
    const id = "rev";
    const adapter: HarnessAdapter = {
      id,
      async discover() {
        if (opts.discoverThrows) throw new Error("missing reviewer");
        return HarnessManifest.parse({
          id,
          display_name: id,
          kind: opts.kind ?? "local_cli",
          provider_family: "cursor",
          capabilities: {
            read_files: true,
            review: opts.reviewCapability ?? true,
            known_models: opts.knownModels ?? [],
          },
          access_profiles_supported: opts.accessProfiles ?? ["readonly"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: id,
          status: opts.status ?? "ok",
          enabled_intents: opts.enabledIntents ?? ["review"],
          reasons: opts.status && opts.status !== "ok" ? ["doctor said no"] : [],
        });
      },
      async *run(spec) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          observed_model: spec.model_hint ?? "ok",
        };
        yield { type: "message", session_id: spec.session_id, ts, text: "[]\n" };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    if (!opts.omitModels) {
      adapter.models = async () => {
        if (opts.modelsThrow) throw new Error("inventory crashed");
        return (opts.models ?? []).map((id) => ({
          id,
          label: null,
          context_window: null,
          routes: null,
        }));
      };
    }
    return adapter;
  }

  it.each<[string, ReviewerOptions | null, RegExp, string?]>([
    ["unknown", null, /unknown reviewer harness 'rev'/],
    ["discovery", { discoverThrows: true }, /reviewer harness 'rev' is unavailable/],
    ["fake", { kind: "fake" }, /fake harness/],
    ["doctor", { status: "degraded" }, /not doctor-ok: doctor said no/],
    ["disabled", { disabled: true }, /disabled in settings/],
    ["intent", { enabledIntents: ["plan"] }, /cannot perform readonly review/],
    ["capability", { reviewCapability: false }, /cannot perform readonly review/],
    ["access", { accessProfiles: ["workspace_write"] }, /cannot perform readonly review/],
    [
      "live miss",
      { models: ["gpt-5.5-extra-high"] },
      /does not support requested model 'gpt-5.5-xhigh-1M'.*claudexor models --harness rev/,
      "gpt-5.5-xhigh-1M",
    ],
    [
      "empty live inventory",
      { models: [] },
      /could not verify requested model 'gpt-5.5-xhigh-1M'.*model inventory call failed after retry: model inventory was empty.*claudexor models --harness rev/,
      "gpt-5.5-xhigh-1M",
    ],
    [
      "failed live inventory",
      { modelsThrow: true },
      /could not verify requested model 'gpt-5.5-xhigh-1M'.*model inventory call failed after retry: inventory crashed.*claudexor models --harness rev/,
      "gpt-5.5-xhigh-1M",
    ],
    [
      "empty manifest",
      { omitModels: true },
      /refused requested model 'gpt-5.5-xhigh-1M'.*cannot verify models.*claudexor models --harness rev/,
      "gpt-5.5-xhigh-1M",
    ],
    [
      "manifest miss",
      { omitModels: true, knownModels: ["manifest-model"] },
      /refused requested model 'ghost-model'.*manifest known-model list.*claudexor models --harness rev/,
      "ghost-model",
    ],
  ])(
    "refuses an explicit reviewer before any candidate starts (%s)",
    async (_reason, opts, message, model) => {
      const repo = await initRepo();
      await withScopedConfigDir(async (configDir) => {
        if (opts?.disabled)
          writeFileSync(join(configDir, "config.yaml"), "harnesses:\n  rev:\n    enabled: false\n");
        const author = diffImplementer("fake-impl");
        const started = vi.spyOn(author, "run");
        const registry = new Map([[author.id, author]]);
        const reviewer = opts && preflightReviewer(opts);
        if (reviewer) registry.set(reviewer.id, reviewer);
        const doctor = reviewer && vi.spyOn(reviewer, "doctor");
        const times: number[] = [];
        if (reviewer?.models && opts?.models?.length === 0) {
          const inventory = reviewer.models.bind(reviewer);
          reviewer.models = async (spec) => {
            times.push(Date.now());
            return inventory(spec);
          };
        }
        const orch = new Orchestrator({
          registry,
          reviewerPanel: [{ harness: "rev", ...(model ? { model } : {}) }],
        });
        const res = await orch.run({
          repoRoot: repo,
          prompt: "x",
          mode: "agent",
          harnesses: ["fake-impl"],
          n: 1,
        });

        expect(started).not.toHaveBeenCalled();
        expect(legacyOutcome(res)).toBe("failed");
        expect(res.summary).toMatch(message);
        const failure = new ArtifactStore(repo).readYaml<RunFailure>(
          join(res.runDir, "final/failure.yaml"),
        );
        expect(failure?.phase).toBe("review_preflight");
        expect(failure?.safeMessage).toMatch(message);
        if (opts?.disabled) expect(doctor).not.toHaveBeenCalled();
        if (opts?.models?.length === 0) {
          expect(times).toHaveLength(2);
          expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(200);
        }
      });
    },
  );

  it("dispatches a model listed by an explicit reviewer with no live inventory", async () => {
    const repo = await initRepo();
    const reviewer = preflightReviewer({ omitModels: true, knownModels: ["manifest-model"] });
    const used = vi.spyOn(reviewer, "run");
    const registry = new Map<string, HarnessAdapter>([
      ["fake-impl", diffImplementer("fake-impl")],
      ["rev", reviewer],
    ]);
    const orch = new Orchestrator({
      registry,
      reviewerPanel: [{ harness: "rev", model: "manifest-model" }],
    });
    await expect(
      orch.run({ repoRoot: repo, prompt: "x", mode: "agent", harnesses: ["fake-impl"], n: 1 }),
    ).resolves.toMatchObject({ lifecycle: "succeeded", facts: { review: "not_run" } });
    expect(used.mock.calls.map(([spec]) => spec.model_hint)).toEqual(["manifest-model"]);
  });

  it("a family reviewer's selection refusal keeps its typed code for the run's readers (W1 residual 3)", async () => {
    // A `--model` effort carrier: a `family/<key>` reviewer with no effort on the
    // seat, the run or the harness refuses before any candidate work.
    const familyReviewer: HarnessAdapter = {
      id: "rev",
      effortParameter: "--model",
      async discover() {
        return HarnessManifest.parse({
          id: "rev",
          display_name: "rev",
          kind: "local_cli",
          provider_family: "cursor",
          capabilities: { read_files: true, review: true, known_models: [] },
          access_profiles_supported: ["readonly"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: "rev",
          status: "ok",
          enabled_intents: ["review"],
        });
      },
      // eslint-disable-next-line require-yield
      async *run() {
        throw new Error("a refused reviewer must never spawn");
      },
    } as HarnessAdapter;
    const repo = await initRepo();
    await withScopedConfigDir(async () => {
      const invoked = vi.spyOn(familyReviewer, "run");
      const orch = new Orchestrator({
        registry: new Map([
          ["fake-impl", diffImplementer("fake-impl")],
          ["rev", familyReviewer],
        ]),
        reviewerPanel: [{ harness: "rev", model: "family/grok-4.7" }],
      });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["fake-impl"],
        n: 1,
      });
      expect(legacyOutcome(res)).toBe("failed");
      expect(invoked).not.toHaveBeenCalled();
      // What a control-plane reader parses (`readFailure` → final/failure.yaml →
      // RunFailure): the typed code and the config category, not an outage.
      const failure = readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8");
      expect(failure).toMatch(/^code: model_selection_required$/m);
      expect(failure).toMatch(/^category: config_error$/m);
      expect(failure).toMatch(/^phase: review_preflight$/m);
      // The terminal event keeps the run-level reason every refusal before spawn
      // uses (routing refusals too) and points at that artifact for the cause.
      const failed = readRunEvents(res.runDir).find((e) => e.type === "run.failed");
      expect(failed?.payload).toMatchObject({
        reason: "harness_failed",
        phase: "review_preflight",
        failure_ref: "final/failure.yaml",
      });
    });
  });

  it("persists convergence review artifacts with reviewer effort metadata", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-success", createFakeHarness("fake-success")],
    ]);
    const anthropic = cleanReviewer("rev-anthropic", "anthropic");
    const orch = new Orchestrator({
      registry,
      reviewers: [
        cleanReviewer("rev-openai", "openai"),
        { ...anthropic, requestedModel: "opus", requestedEffort: "max" },
      ],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-success"],
      attempts: 1,
      tests: [shellGate("true")],
    });
    const review = new ArtifactStore(repo).readYaml(join(res.runDir, "reviews/a01.yaml"));
    expect(review).toMatchObject({
      reviewer_requests: expect.arrayContaining([
        expect.objectContaining({
          harness_id: "rev-openai",
          requested_model: null,
          requested_effort: null,
        }),
        expect.objectContaining({
          harness_id: "rev-anthropic",
          requested_model: "opus",
          requested_effort: "max",
        }),
      ]),
      findings: [],
      route_proofs: expect.arrayContaining([
        expect.objectContaining({
          requested: expect.objectContaining({ harness_id: "rev-openai" }),
          status: "verified",
        }),
        expect.objectContaining({
          requested: expect.objectContaining({ harness_id: "rev-anthropic" }),
          status: "verified",
        }),
      ]),
    });
    const testsEvidence = readFileSync(
      join(res.runDir, "reviews", "a01-reviewers", "evidence", "TESTS.txt"),
      "utf8",
    );
    expect(testsEvidence).toContain("Gate results:");
    expect(testsEvidence).toContain("- gate-1: passed");
    expect(testsEvidence).toContain('command: ["sh","-c","true"]');
  });

  it("in-place agent turn runs in the LIVE tree and resumes the native session (v0.10 chat)", async () => {
    const repo = await initRepo();
    let sawResume: string | null | undefined;
    let ranIn: string | undefined;
    const impl: HarnessAdapter = {
      id: "impl",
      async discover() {
        return HarnessManifest.parse({
          id: "impl",
          display_name: "impl",
          kind: "local_cli",
          provider_family: "local",
          capabilities: { implement: true },
          access_profiles_supported: ["workspace_write"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: "impl",
          status: "ok",
          enabled_intents: ["implement"],
        });
      },
      async *run(spec) {
        sawResume = spec.resume_session_id; // in-place turns pass the native resume id
        ranIn = spec.cwd;
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          observed_model: "impl-model",
          payload: { native_session_id: "vendor-sess-9" },
        };
        writeFileSync(join(spec.cwd, "LIVE.txt"), "in place\n");
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const observed: Record<string, string> = {};
    const orch = new Orchestrator({ registry: new Map([["impl", impl]]), reviewers: reviewers() });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "edit it",
      mode: "agent",
      harnesses: ["impl"],
      n: 1,
      inPlace: true,
      threadId: "th-1",
      resumeSessions: { impl: { sessionId: "vendor-sess-prev", profileId: null } },
      onSessionObserved: (h, nid) => {
        observed[h] = nid;
      },
    });
    expect(ranIn).toBe(repo);
    expect(readFileSync(join(repo, "LIVE.txt"), "utf8")).toBe("in place\n");
    // In-place turns RESUME the native session and RECORD the new one.
    expect(sawResume).toBe("vendor-sess-prev");
    expect(observed["impl"]).toBe("vendor-sess-9");
    expect(res.mode).toBe("agent");
  });

  it("admits a production-style readonly raw patch adapter for default agent delivery", async () => {
    const repo = await initRepo();
    const userBytes = Buffer.from("concurrent user edit\n", "utf8");
    let observedAccess: AccessProfile | null = null;
    const raw = rawPatchImplementer("raw-patch", (access) => {
      observedAccess = access;
    });
    const orch = new Orchestrator({
      registry: new Map([[raw.id, raw]]),
      reviewers: [
        cleanReviewerWithSideEffect("rev-openai", "openai", () => {
          writeFileSync(join(repo, "USER.txt"), userBytes);
        }),
        cleanReviewer("rev-anthropic", "anthropic"),
      ],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "edit README",
      mode: "agent",
      harnesses: [raw.id],
      n: 1,
      inPlace: true,
      tests: [shellGate('test "$(cat README.md)" = "# raw implemented"')],
    });
    expect(legacyOutcome(res)).toBe("success");
    expect(observedAccess).toBe("readonly");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# raw implemented\n");
    expect(readFileSync(join(res.runDir, "context", "task.yaml"), "utf8")).toContain(
      "effective_profile: workspace_write",
    );
    const finalPatch = readFileSync(join(res.runDir, "final", "patch.diff"), "utf8");
    expect(finalPatch).toContain("+# raw implemented");
    expect(finalPatch).not.toContain("RawGitPatchEnvelope");
    const workProduct = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
    const anchorId = workProduct.match(/revert_anchor_id:\s+['"]?(sha256:[0-9a-f]{64})/)?.[1];
    expect(anchorId).toBeDefined();
    const { revertInPlaceFromAnchor } = await import("@claudexor/delivery");
    expect(await revertInPlaceFromAnchor(repo, anchorId!)).toMatchObject({ reverted: true });
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# repo\n");
    expect(readFileSync(join(repo, "USER.txt"))).toEqual(userBytes);
  });

  it("accepts a raw API patch with credential-shaped content and saves it exactly (INV-146)", async () => {
    const repo = await initRepo();
    const secret = `sk-${"w".repeat(24)}`;
    const raw = rawPatchImplementer("raw-patch", undefined, `token = "${secret}"`);
    const orch = new Orchestrator({ registry: new Map([[raw.id, raw]]), reviewers: reviewers() });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "edit README",
      mode: "agent",
      harnesses: [raw.id],
      n: 1,
      inPlace: true,
    });
    // The proposal materialized in its isolated tree, was reviewed like any
    // candidate and adopted with exact bytes.
    expect(res.lifecycle).toBe("succeeded");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe(`token = "${secret}"\n`);
    const finalPatch = readFileSync(join(res.runDir, "final", "patch.diff"), "utf8");
    expect(finalPatch).toContain(`+token = "${secret}"`);
    const workProduct = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
    expect(workProduct).not.toContain("persisted_patch");
    expect(workProduct).toContain("apply_state: applied");
    // Revert restores the exact preimage from the private anchor.
    const anchorId = workProduct.match(/revert_anchor_id:\s+['"]?(sha256:[0-9a-f]{64})/)?.[1];
    expect(anchorId).toBeDefined();
    const { revertInPlaceFromAnchor } = await import("@claudexor/delivery");
    expect(await revertInPlaceFromAnchor(repo, anchorId!)).toMatchObject({ reverted: true });
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# repo\n");
  });

  it("race leaves an ungated winner as an artifact without mutating the live tree", async () => {
    const repo = await initRepo();
    const orch = new Orchestrator({
      registry: await raceRegistry(repo),
      reviewers: [cleanReviewer("rev-openai", "openai")],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["a", "b"],
      n: 2,
      inPlace: true,
    });
    expect(res.facts).toMatchObject({
      lifecycle: "succeeded",
      noChanges: false,
      review: "not_run",
    });
    expect(["a01", "a02"]).toContain(res.winner);
    const patch = readFileSync(join(res.runDir, "final/patch.diff"), "utf8");
    expect(patch).toContain("+++ b/CHANGED.txt");
    expect(patch).toContain("+real change\n");
    expect(readRunFacts(repo, res).deliverable).toMatchObject({
      present: true,
      kind: "patch",
      path: "final/patch.diff",
      producer_attempt_id: res.winner,
    });
    expect(
      new ArtifactStore(repo).readYaml(join(res.runDir, "final/work_product.yaml")),
    ).toMatchObject({
      kind: "patch",
      producer_attempt_id: res.winner,
      meta: { adopted: null, apply_state: "not_applied", patch_sha256: sha256(patch) },
    });
    expect(existsSync(join(repo, "CHANGED.txt"))).toBe(false);
  });

  it.each([false, true])(
    "adopts and reverts only the verified winner patch (concurrent user edit: %s)",
    async (concurrent) => {
      const repo = await initRepo();
      const userBytes = Buffer.from("user-owned bytes\n", "utf8");
      const userPath = join(repo, "USER.txt");
      const orch = new Orchestrator({
        registry: await raceRegistry(repo),
        reviewers: concurrent
          ? [
              cleanReviewerWithSideEffect("rev-openai", "openai", () =>
                writeFileSync(userPath, userBytes),
              ),
              cleanReviewer("rev-anthropic", "anthropic"),
            ]
          : reviewers(),
      });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["a", "b"],
        n: 2,
        inPlace: true,
        tests: [shellGate("true")],
      });

      expect(legacyOutcome(res)).toBe("success");
      expect(readFileSync(join(repo, "CHANGED.txt"), "utf8")).toBe("real change\n");
      if (concurrent) expect(readFileSync(userPath)).toEqual(userBytes);
      else expect(existsSync(userPath)).toBe(false);
      const wp = new ArtifactStore(repo).readYaml<WorkProduct>(
        join(res.runDir, "final/work_product.yaml"),
      );
      expect(wp?.meta).toMatchObject({ adopted: true, apply_state: "applied" });
      const anchorId = wp?.meta.revert_anchor_id;
      expect(anchorId).toEqual(expect.stringMatching(/^sha256:[0-9a-f]{64}$/));
      const { revertInPlaceFromAnchor } = await import("@claudexor/delivery");
      const reverted = await revertInPlaceFromAnchor(repo, String(anchorId));
      expect(reverted.reverted).toBe(true);
      expect(existsSync(join(repo, "CHANGED.txt"))).toBe(false);
      if (concurrent) expect(readFileSync(userPath)).toEqual(userBytes);
      else expect(existsSync(userPath)).toBe(false);
    },
  );

  it("race blocks instead of claiming adoption when a reviewer-side user edit conflicts", async () => {
    const repo = await initRepo();
    const userBytes = Buffer.from("user conflict\n", "utf8");
    const orch = new Orchestrator({
      registry: await raceRegistry(repo),
      reviewers: [
        cleanReviewerWithSideEffect("rev-openai", "openai", () => {
          writeFileSync(join(repo, "CHANGED.txt"), userBytes);
        }),
        cleanReviewer("rev-anthropic", "anthropic"),
      ],
    });

    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["a", "b"],
      n: 2,
      inPlace: true,
      tests: [shellGate("true")],
    });

    expect(legacyOutcome(res)).toBe("blocked");
    expect(readFileSync(join(repo, "CHANGED.txt"))).toEqual(userBytes);
    const wp = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
    expect(wp).toContain("adopted: false");
    const decision = readFileSync(join(res.runDir, "arbitration", "decision.yaml"), "utf8");
    expect(decision).toContain("final_verify:");
    expect(decision).toContain("applied_cleanly: false");
  });

  it("race records a blocked delivery receipt when the live target changes after fresh verification", async () => {
    const repo = await initRepo();
    const concurrentPath = join(repo, "USER.txt");
    const orch = new Orchestrator({
      registry: await raceRegistry(repo, true),
      reviewers: reviewers(),
    });
    // The concurrent write occurs only inside the fresh verification gate.
    const gateScript = `const fs = require("node:fs"); if (!fs.existsSync("scratch-ok")) fs.writeFileSync(${JSON.stringify(concurrentPath)}, "concurrent user edit\\n")`;

    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["a", "b"],
      n: 2,
      inPlace: true,
      tests: [{ program: process.execPath, args: ["-e", gateScript], envAllowlist: [] }],
    });

    expect(legacyOutcome(res), res.summary).toBe("blocked");
    expect(readFileSync(concurrentPath, "utf8")).toBe("concurrent user edit\n");
    expect(existsSync(join(repo, "CHANGED.txt"))).toBe(false);
    const receipt = readFileSync(join(res.runDir, "final", "delivery_receipt.yaml"), "utf8");
    expect(receipt).toContain("applied: false");
    expect(receipt).toContain("target changed after final verify");
    expect(receipt).toContain("gates_passed: true");
    const decision = readFileSync(join(res.runDir, "arbitration", "decision.yaml"), "utf8");
    // D8: a refused live delivery lands on the CHECKS axis (needs-decision).
    expect(decision).toContain("checks: failed");
    expect(decision).toContain("delivery_receipt: final/delivery_receipt.yaml");
    const runFacts = readRunFacts(repo, res);
    expect(runFacts.outcome).toMatchObject({
      lifecycle: "succeeded",
      checks: "failed",
      reason: "checks_failed",
    });
    expect(runFacts.gates).toMatchObject({
      executed: true,
      state: "skipped",
      receipt_attempt_id: "final-verify",
    });
    const terminals = readFileSync(join(res.runDir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string })
      .filter((event) => ["run.completed", "run.blocked", "run.failed"].includes(event.type));
    expect(terminals.map((event) => event.type)).toEqual(["run.blocked"]);
  });

  it("plan mode writes the pure plan body and engine-parsed questions.json", async () => {
    const repo = await initRepo();
    const lines = [
      "# Plan body",
      "1. Do the thing in src/a.ts",
      "",
      "## Open Questions",
      "- [single] Which store? :: sqlite :: json",
      "- [text] Anything else ambiguous?",
    ];
    const planner = markdownPlannerAdapter("planner", lines);
    const orch = new Orchestrator({ registry: new Map([["planner", planner]]), reviewers: [] });
    let announcedRunDir = "";
    let receiptVisibleAtTerminal = false;
    const res = await orch.run({
      repoRoot: repo,
      prompt: "make a racing game",
      mode: "plan",
      harnesses: ["planner"],
      onRunStart: ({ runDir }) => {
        announcedRunDir = runDir;
      },
      onEvent: (event) => {
        if (
          event.type === "run.completed" ||
          event.type === "run.blocked" ||
          event.type === "run.failed"
        ) {
          receiptVisibleAtTerminal = existsSync(join(announcedRunDir, "final", "run_facts.yaml"));
        }
      },
    });
    expect(legacyOutcome(res)).toBe("success");
    expect(receiptVisibleAtTerminal).toBe(true);
    // PURE body: the wrapper (goal/status) lives in summary.md — implement
    // freezes and hashes plan.md, so it must be the plan and nothing else.
    const plan = readFileSync(join(res.runDir, "final", "plan.md"), "utf8");
    expect(plan).toBe(lines.join("\n") + "\n");
    const questions = JSON.parse(readFileSync(join(res.runDir, "final", "questions.json"), "utf8"));
    expect(questions).toMatchObject({
      parse: "found",
      questions: [
        {
          id: "q1",
          kind: "single",
          prompt: "Which store?",
          allow_text: true,
          options: [
            { id: "o1", label: "sqlite" },
            { id: "o2", label: "json" },
          ],
        },
        {
          id: "q2",
          kind: "text",
          prompt: "Anything else ambiguous?",
          allow_text: true,
          options: [],
        },
      ],
    });
    const wp = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
    expect(wp).toContain("result_kind: plan");
    const summary = readFileSync(join(res.runDir, "final", "summary.md"), "utf8");
    expect(summary).toContain("Open questions: 2");
    expect(summary).toContain("Goal: make a racing game");
    const telemetry = new ArtifactStore(repo).readYaml<{
      final_attempt_id: string | null;
      run_facts?: unknown;
      attempts: Array<{
        attempt_id: string;
        outcome: { deliverable_present: boolean; status: string };
      }>;
    }>(join(res.runDir, "final", "telemetry.yaml"));
    expect(telemetry).toMatchObject({
      final_attempt_id: "p01",
      attempts: [{ attempt_id: "p01", outcome: { deliverable_present: true, status: "success" } }],
    });
    const runFacts = readRunFacts(repo, res);
    expect(runFacts.deliverable).toMatchObject({
      present: true,
      kind: "plan",
      path: "final/plan.md",
      producer_attempt_id: "p01",
    });
    expect(telemetry?.run_facts).toBeNull();
  });

  it("an untagged plan is DISCLOSED as unverified, never silently ready", async () => {
    const repo = await initRepo();
    const planner = markdownPlannerAdapter("planner", ["# Plan body without the tagged block"]);
    const orch = new Orchestrator({ registry: new Map([["planner", planner]]), reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "vague ask",
      mode: "plan",
      harnesses: ["planner"],
    });
    expect(legacyOutcome(res)).toBe("success");
    const questions = JSON.parse(
      readFileSync(join(res.runDir, "final", "questions.json"), "utf8"),
    ) as { parse: string };
    expect(questions.parse).toBe("none_found");
    expect(readFileSync(join(res.runDir, "final", "summary.md"), "utf8")).toContain("unverified");
    expect(res.summary).toContain("unverified");
  });

  it("solo planning falls back to the next pool member when the primary planner fails", async () => {
    const repo = await initRepo();
    const failing: HarnessAdapter = {
      ...markdownPlannerAdapter("planner-a", []),
      async *run(spec) {
        yield {
          type: "error",
          session_id: spec.session_id,
          ts: new Date().toISOString(),
          error: "planner-a exploded",
        };
        yield { type: "completed", session_id: spec.session_id, ts: new Date().toISOString() };
      },
    };
    const succeeding = markdownPlannerAdapter("planner-b", [
      "# Plan B",
      "",
      "## Open Questions",
      "- (none)",
    ]);
    const eventTypes: string[] = [];
    const orch = new Orchestrator({
      registry: new Map<string, HarnessAdapter>([
        ["planner-a", failing],
        ["planner-b", succeeding],
      ]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "plan it",
      mode: "plan",
      harnesses: ["planner-a", "planner-b"],
      onEvent: (event) => eventTypes.push(event.type),
    });
    expect(legacyOutcome(res)).toBe("success");
    expect(readFileSync(join(res.runDir, "final", "plan.md"), "utf8")).toContain("# Plan B");
    // Zero open questions with a FOUND tagged block => ready.
    const questions = JSON.parse(
      readFileSync(join(res.runDir, "final", "questions.json"), "utf8"),
    ) as { parse: string; questions: unknown[] };
    expect(questions.parse).toBe("found");
    expect(questions.questions).toHaveLength(0);
    expect(eventTypes).toContain("route.fallback.started");
    expect(eventTypes).toContain("route.fallback.completed");
    expect(res.candidates.map((c) => c.status)).toEqual(["failed", "success"]);
    const telemetry = new ArtifactStore(repo).readYaml<{
      final_attempt_id: string | null;
      attempts: Array<{
        attempt_id: string;
        outcome: { deliverable_present: boolean; harness_errored: boolean; status: string };
      }>;
    }>(join(res.runDir, "final", "telemetry.yaml"));
    expect(telemetry).toMatchObject({
      final_attempt_id: "p02",
      attempts: [
        {
          attempt_id: "p01",
          outcome: { deliverable_present: false, harness_errored: true, status: "failed" },
        },
        {
          attempt_id: "p02",
          fallback_from_harness: "planner-a",
          outcome: { deliverable_present: true, harness_errored: false, status: "success" },
        },
      ],
    });
  });

  // Planner attempts share the explorer path's deliverable exception
  // (INV-043/INV-044): a delivered plan downgrades a benign unrecovered tool
  // error to warning evidence instead of discarding the plan. The deliverable
  // is read from the UNWRAPPED D-16 envelope, so the finalizer's own classes
  // (veto / contract failure / interrupted) still outrank the exception.
  const TOOL_ERROR_PLAN = [
    "# Plan despite the failed check",
    "1. Do the thing in src/a.ts",
    "",
    "## Open Questions",
    "- (none)",
  ].join("\n");

  function toolErrorPlannerAdapter(
    id: string,
    opts: {
      /** Final message text; null emits no message at all (no deliverable). */
      finalText: string | null;
      /** Arm the constrained_json WorkReport envelope for this lane. */
      constrained?: boolean;
      /** Emit the unrecovered tool error (default true). */
      toolError?: boolean;
      /** Emit a terminal capacity_exhausted context signal. */
      contextExhausted?: boolean;
    },
  ): HarnessAdapter {
    return {
      ...markdownPlannerAdapter(id, []),
      async discover() {
        return HarnessManifest.parse({
          id,
          display_name: id,
          kind: "local_cli",
          provider_family: "openai",
          capabilities: {
            read_files: true,
            plan: true,
            ...(opts.constrained === true
              ? {
                  work_report_transport: "constrained",
                  json_schema_output: true,
                  structured_output_channel: "final_message",
                }
              : {}),
          },
          access_profiles_supported: ["readonly"],
        });
      },
      async *run(spec) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        if (opts.toolError !== false) {
          yield {
            type: "tool_call",
            session_id: spec.session_id,
            ts,
            text: "pnpm test",
            tool: { name: "command", kind: "command", use_id: "t1", target: "pnpm test" },
          };
          yield {
            type: "tool_result",
            session_id: spec.session_id,
            ts,
            tool: {
              name: "command",
              kind: "command",
              use_id: "t1",
              status: "error",
              error_summary: "command exited with code 1",
            },
          };
        }
        if (opts.contextExhausted === true) {
          yield {
            type: "context",
            session_id: spec.session_id,
            ts,
            context: {
              kind: "capacity_exhausted",
              cause: "window_exceeded",
              native_code: null,
              trigger: "auto",
              pre_tokens: null,
            },
          };
        }
        if (opts.finalText !== null) {
          yield { type: "message", session_id: spec.session_id, ts, text: opts.finalText };
        }
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
  }

  function terminalPlanAdapter(id: string, terminal: "usable" | "interrupted"): HarnessAdapter {
    return {
      id,
      async discover() {
        return HarnessManifest.parse({
          id,
          display_name: id,
          kind: "local_cli",
          provider_family: "openai",
          capabilities: { read_files: true, plan: true, web_policy: "tools" },
          access_profiles_supported: ["readonly"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: id,
          status: "ok",
          enabled_intents: ["plan", "synthesize"],
        });
      },
      async *run(spec) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        if (terminal === "usable") {
          yield { type: "message", session_id: spec.session_id, ts, text: TOOL_ERROR_PLAN };
        } else {
          yield {
            type: "tool_result",
            session_id: spec.session_id,
            ts,
            tool: {
              name: "WebSearch",
              kind: "web",
              status: "ok",
              target: "optional evidence",
            },
          };
          yield {
            type: "context",
            session_id: spec.session_id,
            ts,
            context: {
              kind: "capacity_exhausted",
              cause: "window_exceeded",
              native_code: null,
              trigger: "auto",
              pre_tokens: null,
            },
          };
        }
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
  }

  function expectMixedPlanSuccess(res: OrchestratorResult): void {
    expect(res.facts).toMatchObject({
      lifecycle: "succeeded",
      review: "not_run",
      reason: null,
    });
    expect(readFileSync(join(res.runDir, "final", "plan.md"), "utf8")).toContain(
      "# Plan despite the failed check",
    );
    const terminals = readRunEvents(res.runDir).filter((event) =>
      ["run.completed", "run.blocked", "run.failed"].includes(event.type),
    );
    expect(terminals.map((event) => event.type)).toEqual(["run.completed"]);
  }

  async function runToolErrorPlan(
    planner: HarnessAdapter,
    extra: { web?: "live" } = {},
  ): Promise<{ res: OrchestratorResult; outcome: Record<string, unknown> }> {
    const repo = await initRepo();
    const orch = new Orchestrator({ registry: new Map([["planner", planner]]), reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "plan it",
      mode: "plan",
      harnesses: ["planner"],
      ...extra,
    });
    const telemetry = new ArtifactStore(repo).readYaml<{
      attempts: Array<{ attempt_id: string; outcome: Record<string, unknown> }>;
    }>(join(res.runDir, "final", "telemetry.yaml"));
    const attempt = telemetry?.attempts?.[0];
    expect(attempt?.attempt_id).toBe("p01");
    return { res, outcome: attempt?.outcome ?? {} };
  }

  it("a delivered plan survives an unrecovered tool error as success_with_warnings", async () => {
    const { res, outcome } = await runToolErrorPlan(
      toolErrorPlannerAdapter("planner", { finalText: TOOL_ERROR_PLAN }),
    );
    // The contracted deliverable landed — the unrecovered non-web tool error is
    // disclosed as a warning, never a discarded plan (explorer parity).
    expect(legacyOutcome(res)).toBe("success");
    expect(readFileSync(join(res.runDir, "final", "plan.md"), "utf8")).toContain(
      "# Plan despite the failed check",
    );
    expect(outcome).toMatchObject({
      deliverable_present: true,
      harness_errored: false,
      tool_warnings_count: 1,
      status: "success_with_warnings",
    });
  });

  it("a deliverable-less planner still hard-fails on an unrecovered tool error", async () => {
    const { res, outcome } = await runToolErrorPlan(
      toolErrorPlannerAdapter("planner", { finalText: null }),
    );
    expect(legacyOutcome(res)).toBe("failed");
    expect(readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8")).toContain(
      "failed without recovery",
    );
    expect(outcome).toMatchObject({
      deliverable_present: false,
      status: "failed",
    });
  });

  it("delivers a Plan under live policy even when optional web was unused", async () => {
    const planner: HarnessAdapter = {
      ...toolErrorPlannerAdapter("planner", { finalText: TOOL_ERROR_PLAN, toolError: false }),
      async discover() {
        return HarnessManifest.parse({
          id: "planner",
          display_name: "planner",
          kind: "local_cli",
          provider_family: "openai",
          capabilities: { read_files: true, plan: true, web_policy: "tools" },
          access_profiles_supported: ["readonly"],
        });
      },
    };
    const { res, outcome } = await runToolErrorPlan(planner, { web: "live" });
    expect(legacyOutcome(res)).toBe("success");
    expect(res.facts.lifecycle).toBe("succeeded");
    expect(readFileSync(join(res.runDir, "final", "plan.md"), "utf8")).toContain(
      "# Plan despite the failed check",
    );
    const terminalEvents = readRunEvents(res.runDir).filter((event) =>
      ["run.completed", "run.blocked", "run.failed"].includes(event.type),
    );
    expect(terminalEvents.map((event) => event.type)).toEqual(["run.completed"]);
    expect(outcome).toMatchObject({
      web_required_unsatisfied: false,
      status: "success",
    });
  });

  function mixedPlannerPool() {
    const usable = terminalPlanAdapter("usable", "usable");
    const interrupted = terminalPlanAdapter("interrupted", "interrupted");
    return {
      orch: new Orchestrator({
        registry: new Map([
          [usable.id, usable],
          [interrupted.id, interrupted],
        ]),
        reviewers: [],
      }),
      primary: vi.spyOn(usable, "run"),
      peer: vi.spyOn(interrupted, "run"),
    };
  }
  it("keeps a useful no-web plan instead of falling through to an interrupted route", async () => {
    const repo = await initRepo();
    const { orch, primary, peer } = mixedPlannerPool();
    const res = await orch.run({
      repoRoot: repo,
      prompt: "plan without mandatory web",
      mode: "plan",
      web: "live",
      harnesses: ["usable", "interrupted"],
    });
    expect(primary.mock.calls.map(([spec]) => spec.intent)).toEqual(["plan"]);
    expect(peer).not.toHaveBeenCalled();
    expectMixedPlanSuccess(res);
  });

  it("a needs_input work_report veto still rides a delivered plan with a tool error", async () => {
    // D-16 (INV-116): the plan DELIVERS and the tool error stays a warning, but
    // the model-attested veto must survive on the work_state axis — the softened
    // tool-error path must not launder a veto into a clean success.
    const { res, outcome } = await runToolErrorPlan(
      toolErrorPlannerAdapter("planner", {
        constrained: true,
        finalText: JSON.stringify({
          work_report: {
            state: "needs_input",
            required_inputs: [
              { kind: "decision", locator: "db-backend", description: "which db?" },
            ],
          },
          output: TOOL_ERROR_PLAN,
        }),
      }),
    );
    expect(readFileSync(join(res.runDir, "final", "plan.md"), "utf8")).toContain(
      "# Plan despite the failed check",
    );
    expect(outcome).toMatchObject({
      deliverable_present: true,
      harness_errored: false,
      tool_warnings_count: 1,
      status: "success_with_warnings",
    });
    expect(outcome["work_state"]).toMatchObject({ state: "needs_input" });
    expect(res.facts.reason).toBe("input_required");
  });

  it("keeps a needs_input report's required inputs exact in the run facts (INV-146)", async () => {
    // Assembled at runtime so the source never holds a contiguous token at rest.
    const token = ["sk-ant", "1234567890abcdefghij"].join("-");
    const { res } = await runToolErrorPlan(
      toolErrorPlannerAdapter("planner", {
        constrained: true,
        finalText: JSON.stringify({
          work_report: {
            state: "needs_input",
            required_inputs: [
              {
                kind: "credential",
                locator: `env:API_KEY=${token}`,
                description: `paste ${token}`,
              },
            ],
          },
          output: TOOL_ERROR_PLAN,
        }),
      }),
    );
    const expected = [
      { kind: "credential", locator: `env:API_KEY=${token}`, description: `paste ${token}` },
    ];
    expect(res.facts.work_state?.required_inputs).toEqual(expected);
    const stored = new ArtifactStore(res.runDir).readYaml<{
      outcome: { work_state: { required_inputs: unknown } };
    }>(join(res.runDir, "final", "run_facts.yaml"));
    expect(stored?.outcome.work_state.required_inputs).toEqual(expected);
  });

  it("a malformed work_report is still a contract failure on a plan with a tool error", async () => {
    // The tool error must NOT pre-empt the finalizer's contract failure: an
    // active envelope that carried no valid report fails the attempt, and the
    // failure names the contract, not the shell command.
    const { res, outcome } = await runToolErrorPlan(
      toolErrorPlannerAdapter("planner", {
        constrained: true,
        finalText: JSON.stringify({ work_report: { state: "bogus" }, output: TOOL_ERROR_PLAN }),
      }),
    );
    expect(legacyOutcome(res)).toBe("failed");
    const failure = readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8");
    expect(failure).toContain("work_report");
    expect(failure).not.toContain("failed without recovery");
    expect(outcome).toMatchObject({
      deliverable_present: false,
      harness_errored: true,
      status: "failed",
    });
  });

  it("context exhaustion still outranks a delivered plan with a tool error", async () => {
    // An interrupted planner is never a clean plan: terminal capacity
    // exhaustion outranks both the deliverable exception and the tool warning.
    const { res, outcome } = await runToolErrorPlan(
      toolErrorPlannerAdapter("planner", {
        finalText: TOOL_ERROR_PLAN,
        contextExhausted: true,
      }),
    );
    expect(res.lifecycle).not.toBe("succeeded");
    expect(readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8")).toContain(
      "context capacity exhausted",
    );
    expect(outcome).toMatchObject({ harness_errored: true, status: "failed" });
  });

  it("a planner that throws an EMPTY error still FAILS with a reportable message", async () => {
    // `new Error("").message` is "", and a bare thrown "" stringifies to "". The
    // error axes below the throw are decided by nullishness (`harnessError ??=`)
    // and truthiness (`if (attemptError)`), which both read "" as "no error", so
    // a harness that genuinely THREW could terminalize as a clean plan with
    // nothing to show the operator. safeErrorMessage keeps the blank out of
    // those tests at the source instead of patching one guard.
    const { res, outcome } = await runToolErrorPlan({
      ...toolErrorPlannerAdapter("planner", { finalText: null, toolError: false }),
      async *run(): AsyncIterable<never> {
        throw new Error("");
      },
    });
    expect(legacyOutcome(res)).toBe("failed");
    expect(outcome).toMatchObject({ harness_errored: true, status: "failed" });
    // The attempt terminal must carry real text, not an empty string.
    const completed = readRunEvents(res.runDir).find(
      (e) => e.type === "harness.completed" && e.payload["attempt_id"] === "p01",
    );
    expect(completed?.payload["status"]).toBe("failed");
    expect(String(completed?.payload["error"] ?? "").trim().length).toBeGreaterThan(0);
    expect(readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8")).toContain(
      "thrown error carried no message",
    );
  });

  const councilCashUsd = 0.001;

  // Council (INV-031): a planner that emits DRAFT questions on intent=plan and
  // a DIFFERENT merged set on intent=synthesize, so the "parser runs on the
  // merge output only" promise is verifiable — draft questions must not leak.
  function councilPlannerAdapter(
    id: string,
    draftMarker: string,
    cashReceipts?: "all" | "drafts-only",
  ): HarnessAdapter {
    return {
      id,
      async discover() {
        return HarnessManifest.parse({
          id,
          display_name: id,
          kind: "local_cli",
          provider_family: "openai",
          capabilities: { read_files: true, plan: true },
          access_profiles_supported: ["readonly"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: id,
          status: "ok",
          enabled_intents: ["plan", "synthesize"],
        });
      },
      async *run(spec) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          ...(cashReceipts ? { credential_route: "managed_api_key" as const } : {}),
        };
        const text =
          spec.intent === "synthesize"
            ? [
                "# Merged plan",
                "1. Unified step",
                "",
                "## Open Questions",
                "- [single] Merged decision? :: keep :: drop",
              ].join("\n")
            : [
                `# Draft ${draftMarker}`,
                "1. Draft step",
                "",
                "## Open Questions",
                `- [text] Draft-only question ${draftMarker}?`,
              ].join("\n");
        yield { type: "message", session_id: spec.session_id, ts, text };
        if (cashReceipts === "all" || (cashReceipts === "drafts-only" && spec.intent === "plan")) {
          yield {
            type: "usage",
            session_id: spec.session_id,
            ts,
            usage: { cost_usd: councilCashUsd, cost_basis: { kind: "cash", source: "fixture" } },
          };
        }
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
  }

  it("council: parallel drafts + primary merge produce ONE question set (drafts do not leak)", async () => {
    const repo = await initRepo();
    const eventTypes: string[] = [];
    const orch = new Orchestrator({
      registry: new Map<string, HarnessAdapter>([
        ["planner-a", councilPlannerAdapter("planner-a", "A", "all")],
        ["planner-b", councilPlannerAdapter("planner-b", "B", "all")],
      ]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "design the feature",
      mode: "plan",
      council: true,
      harnesses: ["planner-a", "planner-b"],
      paidBudget: { kind: "finite", maxUsd: 1.5 },
      onEvent: (event) => eventTypes.push(event.type),
    });
    expect(legacyOutcome(res)).toBe("success");
    expect(res.spendUsd).toBeCloseTo(3 * councilCashUsd, 8);
    // Drafts landed as FILE-backed artifacts, one per member.
    expect(existsSync(join(res.runDir, "council", "draft-planner-a.md"))).toBe(true);
    expect(existsSync(join(res.runDir, "council", "draft-planner-b.md"))).toBe(true);
    // final/plan.md is the MERGE output, not a draft.
    const plan = readFileSync(join(res.runDir, "final", "plan.md"), "utf8");
    expect(plan).toContain("# Merged plan");
    expect(plan).not.toContain("# Draft");
    // The parser ran on the MERGE only: exactly the merged question, no drafts.
    const questions = JSON.parse(
      readFileSync(join(res.runDir, "final", "questions.json"), "utf8"),
    ) as { parse: string; questions: Array<{ prompt: string }> };
    expect(questions.parse).toBe("found");
    expect(questions.questions).toHaveLength(1);
    expect(questions.questions[0]?.prompt).toBe("Merged decision?");
    expect(questions.questions.some((q) => q.prompt.startsWith("Draft-only"))).toBe(false);
    // Membership projection artifact.
    const membership = readFileSync(join(res.runDir, "council", "membership.yaml"), "utf8");
    expect(membership).toContain("mergedBy: planner-a");
    expect(membership).toContain("requested: 2");
    expect(membership).toContain("drafted: 2");
    expect(eventTypes).toContain("council.started");
    expect(eventTypes).toContain("council.draft");
    expect(eventTypes).toContain("council.merged");
    const telemetry = new ArtifactStore(repo).readYaml<{
      final_attempt_id: string | null;
      attempts: Array<{
        attempt_id: string;
        outcome: { deliverable_present: boolean; status: string };
      }>;
    }>(join(res.runDir, "final", "telemetry.yaml"));
    expect(telemetry?.final_attempt_id).toBe("p03");
    expect(telemetry?.attempts.map((attempt) => attempt.attempt_id)).toEqual(["p01", "p02", "p03"]);
    expect(
      telemetry?.attempts.every(
        (attempt) => attempt.outcome.deliverable_present && attempt.outcome.status === "success",
      ),
    ).toBe(true);
    const workProduct = new ArtifactStore(repo).readYaml<{ meta: { planners: number } }>(
      join(res.runDir, "final", "work_product.yaml"),
    );
    expect(workProduct?.meta.planners).toBe(2);
    const runFacts = readRunFacts(repo, res);
    expect(runFacts.participants.planners).toBe(2);
    expect(
      runFacts.participants.attempts.map(({ attempt_id, role }) => ({ attempt_id, role })),
    ).toEqual([
      { attempt_id: "p01", role: "planner" },
      { attempt_id: "p02", role: "planner" },
      { attempt_id: "p03", role: "merge" },
    ]);
    expect(telemetry).toMatchObject({ run_facts: null });
  });

  it("council discloses an estimate-headroom member refusal below the floor", async () => {
    const repo = await initRepo();
    const orch = new Orchestrator({
      registry: new Map<string, HarnessAdapter>([
        ["planner-a", councilPlannerAdapter("planner-a", "A", "all")],
        ["planner-b", councilPlannerAdapter("planner-b", "B", "all")],
      ]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "design the feature",
      mode: "plan",
      council: true,
      harnesses: ["planner-a", "planner-b"],
      paidBudget: { kind: "finite", maxUsd: 0.04 },
    });

    expect(legacyOutcome(res)).toBe("success");
    expect(res.spendUsd).toBeCloseTo(2 * councilCashUsd, 8);
    const membership = new ArtifactStore(repo).readYaml<{
      requested: number;
      drafted: number;
      degraded: boolean;
      members: Array<{ status: string }>;
    }>(join(res.runDir, "council", "membership.yaml"));
    expect(membership).toMatchObject({ requested: 2, drafted: 1, degraded: true });
    expect(membership?.members.filter((member) => member.status === "failed")).toHaveLength(1);
    expect(
      readRunEvents(res.runDir).some(
        (event) =>
          event.type === "budget.lease.created" &&
          event.payload["attempt_id"] === "p02" &&
          event.payload["denied"] === "estimate_headroom",
      ),
    ).toBe(true);
  });

  it("council keeps a metered merge without a cash receipt only as a diagnostic plan", async () => {
    const repo = await initRepo();
    const orch = new Orchestrator({
      registry: new Map<string, HarnessAdapter>([
        ["planner-a", councilPlannerAdapter("planner-a", "A", "drafts-only")],
        ["planner-b", councilPlannerAdapter("planner-b", "B", "all")],
      ]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "design the feature",
      mode: "plan",
      council: true,
      harnesses: ["planner-a", "planner-b"],
      paidBudget: { kind: "finite", maxUsd: 1.5 },
    });

    expect(res.facts).toMatchObject({ lifecycle: "failed", reason: "cost_unverifiable" });
    expect(res.spendUsd).toBeCloseTo(2 * councilCashUsd, 8);
    expect(readRunFacts(repo, res).presentation).toEqual({
      state: "diagnostic",
      primary: { kind: "report", path: "final/diagnostic-plan.md" },
    });
    expect(readFileSync(join(res.runDir, "final", "diagnostic-plan.md"), "utf8")).toContain(
      "- [single] Merged decision? :: keep :: drop",
    );
    for (const file of ["plan.md", "questions.json", "work_product.yaml"]) {
      expect(existsSync(join(res.runDir, "final", file)), file).toBe(false);
    }
    expect(readRunEvents(res.runDir).some((event) => event.type === "plan.questions")).toBe(false);
  });

  function failedPlanner(id: string): HarnessAdapter {
    return {
      ...councilPlannerAdapter(id, id),
      async *run(spec) {
        yield {
          type: "error",
          session_id: spec.session_id,
          ts: new Date().toISOString(),
          error: `${id} exploded`,
        };
        yield { type: "completed", session_id: spec.session_id, ts: new Date().toISOString() };
      },
    };
  }

  it.each([false, true])(
    "council merges on the surviving member (failed draft listed first: %s)",
    async (failedFirst) => {
      const repo = await initRepo();
      const harnesses = failedFirst ? ["planner-a", "planner-b"] : ["planner-b", "planner-a"];
      const failing = failedPlanner("planner-a");
      const survivor = councilPlannerAdapter("planner-b", "B");
      const rejectedCalls = vi.spyOn(failing, "run");
      const survived = vi.spyOn(survivor, "run");
      const orch = new Orchestrator({
        registry: new Map<string, HarnessAdapter>([
          ["planner-a", failing],
          ["planner-b", survivor],
        ]),
        reviewers: [],
      });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "design the feature",
        mode: "plan",
        council: true,
        harnesses,
      });
      expect(legacyOutcome(res)).toBe("success");
      expect(rejectedCalls.mock.calls.map(([s]) => s.intent)).toEqual(["plan"]);
      expect(survived.mock.calls.map(([s]) => s.intent)).toEqual(["plan", "synthesize"]);
      const membership = new ArtifactStore(repo).readYaml(
        join(res.runDir, "council/membership.yaml"),
      );
      expect(membership).toMatchObject({
        degraded: true,
        drafted: 1,
        mergedBy: "planner-b",
        members: harnesses.map((harnessId) => ({ harnessId })),
      });
      expect(readFileSync(join(res.runDir, "final", "plan.md"), "utf8")).toContain("# Merged plan");
      const summary = readFileSync(join(res.runDir, "final", "summary.md"), "utf8");
      expect(summary).toContain("council degraded");
      const workProduct = new ArtifactStore(repo).readYaml<{ meta: { planners: number } }>(
        join(res.runDir, "final", "work_product.yaml"),
      );
      expect(workProduct?.meta.planners).toBe(2);
    },
  );

  it("council records a native session per member lane on a thread turn", async () => {
    const repo = await initRepo();
    // Each member emits its own native session id in the started event; a
    // thread turn (threadId set) must record each lane for round-2 resume.
    const laneAdapter = (id: string): HarnessAdapter => {
      const base = councilPlannerAdapter(id, id);
      return {
        ...base,
        async *run(spec) {
          const ts = new Date().toISOString();
          yield {
            type: "started",
            session_id: spec.session_id,
            ts,
            payload: {
              native_session_id: spec.intent === "synthesize" ? "native-merge" : `native-${id}`,
            },
          };
          const text =
            spec.intent === "synthesize"
              ? "# Merged plan\n\n## Open Questions\n- (none)"
              : `# Draft ${id}\n\n## Open Questions\n- (none)`;
          yield { type: "message", session_id: spec.session_id, ts, text };
          yield { type: "completed", session_id: spec.session_id, ts };
        },
      };
    };
    const observed: string[] = [];
    const orch = new Orchestrator({
      registry: new Map<string, HarnessAdapter>([
        ["planner-a", laneAdapter("planner-a")],
        ["planner-b", laneAdapter("planner-b")],
      ]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "design the feature",
      mode: "plan",
      council: true,
      threadId: "thr_council",
      harnesses: ["planner-a", "planner-b"],
      onSessionObserved: (harnessId, nativeSessionId) => {
        observed.push(`${harnessId}:${nativeSessionId}`);
      },
    });
    expect(legacyOutcome(res)).toBe("success");
    // Drafts can start in either order. The merge then updates the primary.
    expect(observed.slice(0, 2).sort()).toEqual([
      "planner-a:native-planner-a",
      "planner-b:native-planner-b",
    ]);
    expect(observed.slice(2)).toEqual(["planner-a:native-merge"]);
  });

  it("council fails typed when ALL members fail", async () => {
    const repo = await initRepo();
    const a = failedPlanner("planner-a");
    const b = failedPlanner("planner-b");
    const first = vi.spyOn(a, "run");
    const second = vi.spyOn(b, "run");
    const orch = new Orchestrator({
      registry: new Map([
        [a.id, a],
        [b.id, b],
      ]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "design the feature",
      mode: "plan",
      council: true,
      harnesses: ["planner-a", "planner-b"],
    });
    expect(legacyOutcome(res)).toBe("failed");
    expect(existsSync(join(res.runDir, "final", "plan.md"))).toBe(false);
    expect(first.mock.calls.map(([s]) => s.intent)).toEqual(["plan"]);
    expect(second.mock.calls.map(([s]) => s.intent)).toEqual(["plan"]);
    expect(res.candidates).toMatchObject([
      { attemptId: "p01", harnessId: "planner-a", status: "failed" },
      { attemptId: "p02", harnessId: "planner-b", status: "failed" },
    ]);
    const failure = new ArtifactStore(repo).readYaml<RunFailure>(
      join(res.runDir, "final/failure.yaml"),
    );
    expect(failure).toMatchObject({ phase: "harness", category: "harness_error" });
    expect(failure?.safeMessage).toContain("planner-a exploded");
    expect(failure?.safeMessage).toContain("planner-b exploded");
  });

  it("council contains a pre-stream member failure and keeps the shared HOME through a slow sibling", async () => {
    const repo = await initRepo();
    const base = councilPlannerAdapter("planner-slow", "slow");
    const homes: { intent: string; home: string | undefined; alive: boolean }[] = [];
    const slow: HarnessAdapter = {
      ...base,
      async *run(spec) {
        const home = spec.env.HOME;
        await new Promise((resolve) => setTimeout(resolve, 60));
        homes.push({ intent: spec.intent, home, alive: !!home && existsSync(home) });
        yield* base.run(spec);
      },
    };
    const rejected = councilPlannerAdapter("planner-setup-fail", "fail");
    const orch = new Orchestrator({
      registry: new Map<string, HarnessAdapter>([
        [rejected.id, rejected],
        [slow.id, slow],
      ]),
      reviewers: [],
    });
    rejectSessionPreparationFor(orch, rejected.id);

    const res = await orch.run({
      repoRoot: repo,
      prompt: "design the feature",
      mode: "plan",
      council: true,
      n: 2,
      harnesses: [rejected.id, slow.id],
    });

    expect(legacyOutcome(res)).toBe("success");
    const home = homes[0]?.home;
    expectScopedHome(home);
    expect(homes).toEqual([
      { intent: "plan", home, alive: true },
      { intent: "synthesize", home, alive: true },
    ]);
    expect(existsSync(home!)).toBe(false);
    expect(
      readRunEvents(res.runDir).some(
        (event) => event.type === "harness.started" && event.payload["harness_id"] === rejected.id,
      ),
    ).toBe(false);
    expect(
      new ArtifactStore(repo).readYaml(join(res.runDir, "council/membership.yaml")),
    ).toMatchObject({
      degraded: true,
      mergedBy: slow.id,
      members: expect.arrayContaining([
        expect.objectContaining({
          harnessId: rejected.id,
          status: "failed",
          error: expect.stringContaining("planner-setup-fail profile preparation rejected"),
        }),
        expect.objectContaining({ harnessId: slow.id, status: "merged" }),
      ]),
    });
  });

  it("plan failure uses the dominant typed harness remediation and redacts the composed error", async () => {
    const repo = await initRepo();
    const token = `sk-${"a".repeat(48)}`;
    const timeoutPlanner: HarnessAdapter = {
      ...councilPlannerAdapter("planner-timeout", "timeout"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        yield {
          type: "status",
          session_id: spec.session_id,
          ts,
          transient: { kind: "timeout", retry_delay_ms: 0 },
        };
        yield {
          type: "error",
          session_id: spec.session_id,
          ts,
          error: `planner timed out with ${token}`,
        };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const res = await new Orchestrator({
      registry: new Map([[timeoutPlanner.id, timeoutPlanner]]),
      reviewers: [],
    }).run({
      repoRoot: repo,
      prompt: "design the feature",
      mode: "plan",
      harnesses: [timeoutPlanner.id],
    });
    expect(legacyOutcome(res)).toBe("failed");
    const failure = readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8");
    expect(failure).toContain("went silent");
    expect(failure).not.toMatch(/[Rr]e-authenticate/);
    const summary = readFileSync(join(res.runDir, "final", "summary.md"), "utf8");
    for (const text of [failure, summary]) {
      expect(text).toContain("planner timed out with [redacted]");
      expect(text).not.toContain(token);
    }
  });

  it("keeps a useful no-web Council plan when its peer is interrupted", async () => {
    const repo = await initRepo();
    const { orch, primary, peer } = mixedPlannerPool();
    const res = await orch.run({
      repoRoot: repo,
      prompt: "merge plans without mandatory web",
      mode: "plan",
      council: true,
      n: 2,
      web: "live",
      harnesses: ["usable", "interrupted"],
    });
    expect(primary.mock.calls.map(([spec]) => spec.intent)).toEqual(["plan", "synthesize"]);
    expect(peer.mock.calls.map(([spec]) => spec.intent)).toEqual(["plan"]);
    expect(res.candidates).toMatchObject([
      { attemptId: "p01", harnessId: "usable", status: "success" },
      { attemptId: "p02", harnessId: "interrupted", status: "failed" },
      { attemptId: "p03", harnessId: "usable", status: "success" },
    ]);
    expect(readRunTelemetry(repo, res).final_attempt_id).toBe("p03");
    expectMixedPlanSuccess(res);
  });

  it("QA-047: an EXPLICIT council with an unavailable (no-manifest) member fails loudly, naming it", async () => {
    const repo = await initRepo();
    // opencode is unavailable: discover throws (no manifest) and doctor is
    // unavailable — exactly the branch that silently vanished before QA-047.
    const ghost: HarnessAdapter = {
      id: "opencode",
      async discover() {
        throw new Error("opencode not found on PATH");
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: "opencode",
          status: "unavailable",
          reasons: ["opencode not found", "opencode provider auth not configured"],
        });
      },
      async *run(spec) {
        yield { type: "completed", session_id: spec.session_id, ts: new Date().toISOString() };
      },
    };
    const available = councilPlannerAdapter("planner-a", "A");
    const ready = vi.spyOn(available, "run");
    const absent = vi.spyOn(ghost, "run");
    const orch = new Orchestrator({
      registry: new Map([
        [available.id, available],
        [ghost.id, ghost],
      ]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "design the feature",
      mode: "plan",
      council: true,
      harnesses: ["planner-a", "opencode"],
      n: 2,
    });
    // The explicit unavailable member must fail the run loudly at routing
    // preflight — NOT vanish while planner-a drafts and the run reads
    // "degraded" with no representation of who disappeared or why.
    expect(legacyOutcome(res)).toBe("failed");
    expect(res.summary).toMatch(/opencode/i);
    expect(ready).not.toHaveBeenCalled();
    expect(absent).not.toHaveBeenCalled();
    expect(new ArtifactStore(repo).readYaml(join(res.runDir, "final/failure.yaml"))).toMatchObject({
      phase: "routing",
      category: "harness_unavailable",
      safeMessage: expect.stringMatching(/opencode/i),
    });
    expect(existsSync(join(res.runDir, "council", "draft-planner-a.md"))).toBe(false);
  });

  it("QA-047: the council merge reuses the SAME admitted route HOME as the primary's draft", async () => {
    const repo = await initRepo();
    // Root cause 2: a fresh disposable merge HOME re-probes cold native status
    // and times out. The merge must run in the SAME scoped context whose
    // readiness admitted the primary and in which its draft just succeeded.
    const homesByIntent: Record<string, string | undefined> = {};
    const capturing: HarnessAdapter = {
      ...councilPlannerAdapter("cursor", "C"),
      async *run(spec) {
        homesByIntent[spec.intent] = spec.env?.["HOME"];
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        const text =
          spec.intent === "synthesize"
            ? ["# Merged plan", "1. step", "", "## Open Questions", "- [single] q? :: a :: b"].join(
                "\n",
              )
            : ["# Draft C", "1. step", "", "## Open Questions", "- [text] q?"].join("\n");
        yield { type: "message", session_id: spec.session_id, ts, text };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const orch = new Orchestrator({
      registry: new Map<string, HarnessAdapter>([["cursor", capturing]]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "design the feature",
      mode: "plan",
      council: true,
      harnesses: ["cursor"],
      n: 2, // Requested minimum; one available lane is disclosed as degraded.
    });
    expect(legacyOutcome(res)).toBe("success");
    expect(homesByIntent["plan"]).toBeTruthy();
    // The merge (synthesize) HOME is byte-identical to the draft (plan) HOME.
    expect(homesByIntent["synthesize"]).toBe(homesByIntent["plan"]);
  });

  it("QA-047: a failed council merge never relabels the successful draft as failed, and the member card stays clean", async () => {
    const repo = await initRepo();
    // Single-member council: p01 draft succeeds; p02 merge (synthesize) fails.
    const draftOkMergeFails: HarnessAdapter = {
      ...councilPlannerAdapter("cursor", "C"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        if (spec.intent === "synthesize") {
          yield {
            type: "error",
            session_id: spec.session_id,
            ts,
            error: "merge native status probe timed out",
          };
          yield { type: "completed", session_id: spec.session_id, ts };
          return;
        }
        yield {
          type: "message",
          session_id: spec.session_id,
          ts,
          text: ["# Draft C", "1. Draft step", "", "## Open Questions", "- [text] q?"].join("\n"),
        };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const orch = new Orchestrator({
      registry: new Map<string, HarnessAdapter>([["cursor", draftOkMergeFails]]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "design the feature",
      mode: "plan",
      council: true,
      harnesses: ["cursor"],
      n: 2, // Requested minimum; one available lane is disclosed as degraded.
    });
    expect(legacyOutcome(res)).toBe("failed");
    expect(
      new ArtifactStore(repo).readYaml(join(res.runDir, "final", "failure.yaml")),
    ).toMatchObject({ attemptId: "p02", harnessId: "cursor" });
    // Root cause 3: the proven-success p01 draft is NEVER labeled failed.
    expect(res.summary).not.toMatch(/p01\/cursor: failed/);
    expect(res.summary).toMatch(/p02\/cursor:/);
    expect(res.summary).toMatch(/Preserved drafts: p01\/cursor/);
    // The surviving draft artifact is preserved.
    expect(existsSync(join(res.runDir, "council", "draft-cursor.md"))).toBe(true);
    // Root cause 4: the merge error is NOT attached to the drafted member card;
    // the member reads `drafted` with a null draft error (CouncilMember.error
    // is null unless the member failed to DRAFT).
    const membership = readFileSync(join(res.runDir, "council", "membership.yaml"), "utf8");
    expect(membership).toContain("status: drafted");
    expect(membership).not.toContain("merge native status probe timed out");
    const runFacts = readRunFacts(repo, res);
    expect(runFacts.participants.planners).toBe(1);
    expect(
      runFacts.participants.attempts.map(({ attempt_id, role }) => ({ attempt_id, role })),
    ).toEqual([
      { attempt_id: "p01", role: "planner" },
      { attempt_id: "p02", role: "merge" },
    ]);
  });

  it("reviews the candidate worktree rather than the unchanged base repo", async () => {
    const repo = await initRepo();
    const writer: HarnessAdapter = {
      id: "writer",
      async discover() {
        return HarnessManifest.parse({
          id: "writer",
          display_name: "writer",
          kind: "local_cli",
          provider_family: "openai",
          capabilities: {
            implement: true,
            edit_files: true,
            review: true,
          },
          access_profiles_supported: ["workspace_write"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: "writer",
          status: "ok",
          enabled_intents: ["implement"],
        });
      },
      async *run(spec) {
        const ts = new Date().toISOString();
        writeFileSync(join(spec.cwd, "README.md"), "OK\n");
        yield { type: "started", session_id: spec.session_id, ts, observed_model: "writer-model" };
        yield {
          type: "completed",
          session_id: spec.session_id,
          ts,
          observed_model: "writer-model",
        };
      },
    };
    const reads: { id: string; readme: string; base: string }[] = [];
    function cwdAwareReviewer(id: string, family: ProviderFamily): ReviewerSpec {
      const adapter: HarnessAdapter = {
        id,
        async discover() {
          return HarnessManifest.parse({
            id,
            display_name: id,
            kind: "local_cli",
            provider_family: family,
            capabilities: { review: true, read_files: true },
          });
        },
        async doctor() {
          return ConformanceReport.parse({
            harness_id: id,
            status: "ok",
            enabled_intents: ["review"],
          });
        },
        async *run(spec) {
          const ts = new Date().toISOString();
          const readme = readFileSync(join(spec.cwd, "README.md"), "utf8");
          reads.push({ id, readme, base: readFileSync(join(repo, "README.md"), "utf8") });
          const findings =
            readme === "OK\n"
              ? "[]"
              : JSON.stringify([
                  {
                    severity: "BLOCK",
                    category: "correctness",
                    claim: "Reviewer did not see the candidate README.md content.",
                    evidence: { files: [{ path: "README.md", lines: "1" }] },
                    proposed_fix: "Run reviewers against the candidate worktree.",
                  },
                ]);
          yield { type: "started", session_id: spec.session_id, ts, observed_model: `${id}-model` };
          yield { type: "message", session_id: spec.session_id, ts, text: findings };
          yield {
            type: "completed",
            session_id: spec.session_id,
            ts,
            observed_model: `${id}-model`,
          };
        },
      };
      return { adapter, providerFamily: family };
    }

    const registry = new Map<string, HarnessAdapter>([["writer", writer]]);
    const orch = new Orchestrator({
      registry,
      reviewers: [
        cwdAwareReviewer("rev-openai", "openai"),
        cwdAwareReviewer("rev-anthropic", "anthropic"),
      ],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "change README.md to OK",
      mode: "agent",
      harnesses: ["writer"],
      n: 1,
      tests: [shellGate("grep -qx OK README.md")],
    });
    expect(reads.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "rev-anthropic", readme: "OK\n", base: "# repo\n" },
      { id: "rev-openai", readme: "OK\n", base: "# repo\n" },
    ]);
    expect(res.lifecycle).toBe("succeeded");
    expect(res.facts).toMatchObject({
      lifecycle: "succeeded",
      checks: "passed",
      review: "approved",
    });
    const reviewYaml = readFileSync(join(res.runDir, "reviews", "a01.yaml"), "utf8");
    expect(reviewYaml).not.toContain("Reviewer did not see");
  });

  it("auto-resolves available real harnesses when --harness is omitted", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([["realish", realLikeAdapter("realish")]]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    const res = await orch.run({ repoRoot: repo, prompt: "x", mode: "agent", n: 2 });
    expect(res.candidates.length).toBeGreaterThanOrEqual(2);
    expect(res.candidates.every((c) => c.harnessId === "realish")).toBe(true);
  });

  it("surfaces runId early and streams events via in-proc hooks (agent)", async () => {
    const repo = await initRepo();
    const author = createFakeHarness("fake-success");
    const registry = new Map([[author.id, author]]);
    const orch = new Orchestrator({ registry });
    const runEvents: string[] = [];
    const harnessEvents: string[] = [];
    let startedRunId: string | null = null;
    const idsAtDispatch: (string | null)[] = [];
    const run = author.run.bind(author);
    author.run = (spec) => {
      idsAtDispatch.push(startedRunId);
      return run(spec);
    };
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-success"],
      onRunStart: (i) => {
        startedRunId = i.runId;
      },
      onEvent: (e) => runEvents.push(e.type),
      onHarnessEvent: (e) => harnessEvents.push(e.type),
    });
    expect(startedRunId).toBe(res.runId);
    expect(idsAtDispatch).toEqual([res.runId]);
    expect(runEvents).toContain("run.created");
    expect(runEvents).toContain("run.completed");
    expect(harnessEvents).toContain("message");
    expect(readRunEvents(res.runDir)).toContainEqual(
      expect.objectContaining({
        type: "harness.event",
        payload: expect.objectContaining({
          type: "message",
          harness_id: "fake-success",
          attempt_id: "a01",
        }),
      }),
    );
  });

  it("honors a pre-aborted signal (agent -> cancelled, no harness work forwarded)", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-success", createFakeHarness("fake-success")],
    ]);
    const orch = new Orchestrator({ registry });
    const ac = new AbortController();
    ac.abort();
    const harnessEvents: string[] = [];
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-success"],
      signal: ac.signal,
      onHarnessEvent: (e) => harnessEvents.push(e.type),
    });
    expect(legacyOutcome(res)).toBe("cancelled");
    expect(harnessEvents.length).toBe(0);
  });

  it("a wall-clock deadline abort ends cancelled with reason + output.ready before terminal (W6)", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-success", createFakeHarness("fake-success")],
    ]);
    const orch = new Orchestrator({ registry });
    const ac = new AbortController();
    // The daemon aborts the deadline controller with a STRING reason; a plain
    // user cancel aborts with a DOMException and stays a bare cancel.
    ac.abort("wall_clock_exceeded");
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-success"],
      signal: ac.signal,
    });
    expect(legacyOutcome(res)).toBe("cancelled");
    expect(res.cancelReason).toBe("wall_clock_exceeded");
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; payload?: Record<string, unknown> });
    const outIdx = events.map((e) => e.type).lastIndexOf("output.ready");
    const failIdx = events.map((e) => e.type).lastIndexOf("run.failed");
    expect(outIdx).toBeGreaterThan(-1);
    // output.ready precedes the terminal (INV-116), even on the cancel path.
    expect(failIdx).toBeGreaterThan(outIdx);
    expect(events[failIdx].payload?.["reason"]).toBe("wall_clock_exceeded");
    // The announced diagnostic summary is MATERIALIZED, not a dangling path.
    const summary = readFileSync(join(res.runDir, "final", "summary.md"), "utf8");
    expect(summary).toContain("cancelled");
    expect(summary).toContain("wall_clock_exceeded");
  });

  it("aggregates token usage into run telemetry and keeps unreported fields null (W9)", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-implement", createFakeHarness("fake-implement")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "write deterministic file",
      mode: "agent",
      harnesses: ["fake-implement"],
      n: 1,
    });
    // Check the persisted aggregate before schema defaults can fill a missing field.
    expect(
      new ArtifactStore(repo).readYaml(join(res.runDir, "final/telemetry.yaml")),
    ).toMatchObject({
      usage_totals: { input_tokens: 100, output_tokens: 50, cached_input_tokens: null },
    });
  });

  it("blocks an envelope candidate that touches a denied path and discloses postdiff_only receipts (W7)", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-implement", createFakeHarness("fake-implement")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "write deterministic file",
      mode: "agent",
      harnesses: ["fake-implement"],
      tests: [shellGate("true")],
      n: 1,
      // fake-implement creates FAKE_CHANGE.txt: creating a denied file is a
      // violation (distinct from protected paths, which produce a human gate).
      denyPaths: ["FAKE_*.txt"],
    });
    expect(legacyOutcome(res)).toBe("blocked");
    const review = readFileSync(join(res.runDir, "reviews", "a01.yaml"), "utf8");
    expect(review).toContain("candidate touched denied path(s) (deny_paths): FAKE_CHANGE.txt");
    expect(review).toContain("severity: BLOCK");
    expect(review).toContain("level: critical");
    // The contract carries the constraint; the lane receipt is honest about
    // enforcement: no native pre-write deny, the post-diff gate is authoritative.
    expect(readFileSync(join(res.runDir, "context", "task.yaml"), "utf8")).toContain("FAKE_*.txt");
    const telemetry = readFileSync(join(res.runDir, "final", "telemetry.yaml"), "utf8");
    expect(telemetry).toContain("capability: path_deny");
    expect(telemetry).toContain("reason: postdiff_only");
  });

  it("blocks a rename OUT of a denied path — the deletion side is not a bypass (W7/G1)", async () => {
    const repo = await initRepo();
    // Seed a committed file inside the soon-to-be-denied directory.
    mkdirSync(join(repo, "secrets"), { recursive: true });
    writeFileSync(join(repo, "secrets", "key.txt"), "old\n");
    await commitFixture(repo, "secrets/key.txt", "seed");
    // The adapter renames the denied file OUT to an allowed path. stats.paths
    // would carry only the new (allowed) side; the deny gate must still catch
    // the denied SOURCE via existingPaths.
    const adapter: HarnessAdapter = {
      ...diffImplementer("rename-out"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        renameSync(join(spec.cwd, "secrets", "key.txt"), join(spec.cwd, "public.txt"));
        yield { type: "message", session_id: spec.session_id, ts, text: "moved it" };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const res = await new Orchestrator({
      registry: new Map([[adapter.id, adapter]]),
      reviewers: [],
    }).run({
      repoRoot: repo,
      prompt: "reorganize",
      mode: "agent",
      harnesses: [adapter.id],
      tests: [shellGate("true")],
      n: 1,
      denyPaths: ["secrets/**"],
    });
    expect(legacyOutcome(res)).toBe("blocked");
    const review = readFileSync(join(res.runDir, "reviews", "a01.yaml"), "utf8");
    expect(review).toContain("secrets/key.txt");
    expect(review).toContain("severity: BLOCK");
  });

  it("refuses denyPaths on an in-place run at preflight (W7)", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-implement", createFakeHarness("fake-implement")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    await expect(
      orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["fake-implement"],
        inPlace: true,
        denyPaths: ["secrets/**"],
      }),
    ).rejects.toThrow(/denyPaths requires an isolated\/envelope run/);
  });

  function schemaAdapter(
    answer: string,
    interact?: (spec: HarnessRunSpec) => Promise<void>,
  ): HarnessAdapter {
    const id = interact ? "schema-interactive" : "schema-capable";
    return {
      id,
      async discover() {
        return HarnessManifest.parse({
          id,
          display_name: id,
          kind: "local_cli",
          provider_family: "local",
          capabilities: {
            implement: true,
            json_schema_output: true,
            ...(interact ? { interactive: true } : {}),
          },
          access_profiles_supported: ["workspace_write", "full"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: id,
          status: "ok",
          enabled_intents: ["implement"],
        });
      },
      async *run(spec) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        if (interact) await interact(spec);
        yield { type: "message", session_id: spec.session_id, ts, text: answer };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
  }

  it("validates a conforming structured answer into final/output.json with a passed receipt (W8)", async () => {
    const repo = await initRepo();
    const adapter = schemaAdapter(JSON.stringify({ verdict: "ok", score: 7 }));
    const dispatched = vi.spyOn(adapter, "run");
    const orch = new Orchestrator({
      registry: new Map([[adapter.id, adapter]]),
      reviewers: [],
    });
    const outputSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        verdict: { $ref: "#/$defs/verdict" },
        score: { type: "number" },
      },
      required: ["verdict", "score"],
      $defs: { verdict: { type: "string" } },
      unevaluatedProperties: false,
    };
    const res = await orch.run({
      repoRoot: repo,
      prompt: "grade this repo",
      mode: "agent",
      harnesses: [adapter.id],
      n: 1,
      outputSchema,
    });
    // An answer-only agent run (no diff) ends no_op with the answer delivered.
    expect(res.facts.noChanges).toBe(true);
    // The lane received the NORMALIZED (strictified) schema.
    const seenSchema = dispatched.mock.calls[0]?.[0].output_schema;
    expect(seenSchema).toMatchObject({
      type: "object",
      properties: { verdict: { type: "string" }, score: { type: "number" } },
      additionalProperties: false,
    });
    expect(seenSchema).not.toHaveProperty("$schema");
    expect(seenSchema).not.toHaveProperty("$defs");
    expect(seenSchema).not.toHaveProperty("unevaluatedProperties");
    expect(JSON.stringify(seenSchema)).not.toContain("$ref");
    const output = JSON.parse(readFileSync(join(res.runDir, "final", "output.json"), "utf8"));
    expect(output).toEqual({ verdict: "ok", score: 7 });
    const receipt = readFileSync(join(res.runDir, "final", "structured_output.yaml"), "utf8");
    expect(receipt).toContain("status: passed");
    expect(receipt).toContain("schema_dialect: draft-2020-12");
    expect(receipt).toContain(hashJson(outputSchema));
    expect(readRunEvents(res.runDir)).toContainEqual(
      expect.objectContaining({
        type: "output.ready",
        payload: expect.objectContaining({ kind: "structured_output", path: "final/output.json" }),
      }),
    );
  });

  it("reports a failed conformance receipt for a non-conformant answer without failing the run (W8)", async () => {
    const repo = await initRepo();
    const adapter = schemaAdapter(JSON.stringify({ verdict: 42 }));
    const orch = new Orchestrator({
      registry: new Map([[adapter.id, adapter]]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "grade this repo",
      mode: "agent",
      harnesses: [adapter.id],
      n: 1,
      outputSchema: {
        type: "object",
        properties: { verdict: { type: "string" } },
        required: ["verdict"],
      },
    });
    // Non-conformant answer = the run TERMINAL is unaffected (the receipt is
    // the warning); an answer-only run stays no_op, never a hard fail.
    expect(res.lifecycle).toBe("succeeded");
    expect(res.facts.noChanges).toBe(true);
    const receipt = readFileSync(join(res.runDir, "final", "structured_output.yaml"), "utf8");
    expect(receipt).toContain("status: failed");
    expect(receipt).toContain("/verdict");
    // G4: a non-conformant answer is NEVER the primary output.json — it goes to
    // the diagnostic sidecar so a consumer never receives known-invalid data.
    expect(existsSync(join(res.runDir, "final", "output.json"))).toBe(false);
    const diagnostic = join(res.runDir, "final/output.invalid.json");
    expect(existsSync(diagnostic)).toBe(true);
    expect(JSON.parse(readFileSync(diagnostic, "utf8"))).toEqual({ verdict: 42 });
    expect(readRunEvents(res.runDir)).toContainEqual(
      expect.objectContaining({
        type: "output.ready",
        payload: expect.objectContaining({
          kind: "structured_output",
          path: "final/output.invalid.json",
          state: "diagnostic",
        }),
      }),
    );
  });

  it("validates the ORIGINAL schema, not the strictified transport form (W8/G3)", async () => {
    const repo = await initRepo();
    // `note` is OPTIONAL string in the CALLER's schema. Strictify makes it
    // `string|null` required on the vendor wire; the engine restores that
    // adapter-created null to omission before validating the ORIGINAL schema.
    const schema = {
      type: "object",
      properties: { note: { type: "string" } },
      required: [],
    };
    const restored = await new Orchestrator({
      registry: new Map([["schema-capable", schemaAdapter(JSON.stringify({ note: null }))]]),
      reviewers: [],
    }).run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["schema-capable"],
      n: 1,
      outputSchema: schema,
    });
    expect(
      readFileSync(join(restored.runDir, "final", "structured_output.yaml"), "utf8"),
    ).toContain("status: passed");
    expect(
      readFileSync(join(restored.runDir, "final", "structured_output.yaml"), "utf8"),
    ).toContain("normalized_optional_nulls: 1");
    expect(JSON.parse(readFileSync(join(restored.runDir, "final", "output.json"), "utf8"))).toEqual(
      {},
    );

    const required = { ...schema, required: ["note"] };
    const rejected = await new Orchestrator({
      registry: new Map([["schema-capable", schemaAdapter(JSON.stringify({ note: null }))]]),
      reviewers: [],
    }).run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["schema-capable"],
      n: 1,
      outputSchema: required,
    });
    expect(
      readFileSync(join(rejected.runDir, "final", "structured_output.yaml"), "utf8"),
    ).toContain("status: failed");
    // The same schema with the field ABSENT (its optionality) is conformant.
    const ok = await new Orchestrator({
      registry: new Map([["schema-capable", schemaAdapter(JSON.stringify({}))]]),
      reviewers: [],
    }).run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["schema-capable"],
      n: 1,
      outputSchema: schema,
    });
    expect(readFileSync(join(ok.runDir, "final", "structured_output.yaml"), "utf8")).toContain(
      "status: passed",
    );
    expect(existsSync(join(ok.runDir, "final", "output.json"))).toBe(true);
  });

  it("outputSchema rides an interactive-capable lane with a live channel (DT2.1-16 lifted)", async () => {
    // --json-schema x stream-json is live-verified (claude 2.1.221): a schema
    // run keeps its interaction channel. The old refusal denied claude every
    // daemon/CLI structured-output run, because the daemon always arms one.
    const repo = await initRepo();
    let seenSchema: unknown;
    let received: unknown;
    const adapter = schemaAdapter(JSON.stringify({ verdict: "ok" }), async (spec) => {
      seenSchema = spec.output_schema;
      received = await interactionChannelFromSpec(spec)?.request({
        interaction_id: "schema-q",
        source_tool: "AskUserQuestion",
        delivery: "blocking",
        questions: [
          { id: "q1", question: "Which module?", header: null, options: [], multi_select: false },
        ],
      });
    });
    const orch = new Orchestrator({
      registry: new Map([[adapter.id, adapter]]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: [adapter.id],
      n: 1,
      outputSchema: { type: "object", properties: { verdict: { type: "string" } } },
      onInteraction: async ({ request }) => ({
        interaction_id: request.interaction_id,
        answers: [{ question_id: "q1", selected_labels: [], free_text: "workspace" }],
      }),
    });
    // Not refused; the caller schema reached the lane.
    expect(res.summary).not.toContain("interactive-transport");
    expect(seenSchema).toMatchObject({ type: "object" });
    expect(received).toEqual({
      interaction_id: "schema-q",
      answers: [{ question_id: "q1", selected_labels: [], free_text: "workspace" }],
    });
    const receipt = readFileSync(join(res.runDir, "final", "structured_output.yaml"), "utf8");
    expect(receipt).toContain("status: passed");
  });

  it("refuses outputSchema at preflight when a selected lane cannot constrain natively (W8)", async () => {
    const repo = await initRepo();
    const adapter = diffImplementer("no-schema-lane");
    const orch = new Orchestrator({
      registry: new Map([[adapter.id, adapter]]),
      reviewers: [],
    });
    // Post-announce preflight refusals terminalize as failure ARTIFACTS
    // (loud-request contract), not bare throws.
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: [adapter.id],
      n: 1,
      outputSchema: { type: "object", properties: {} },
    });
    expect(legacyOutcome(res)).toBe("failed");
    expect(res.summary).toContain("cannot constrain output natively");
    expect(readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8")).toContain(
      "json_schema_output",
    );
  });

  it("refuses an unsupported outputSchema shape at the boundary (W8)", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-implement", createFakeHarness("fake-implement")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: [] });
    await expect(
      orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["fake-implement"],
        outputSchema: {
          type: "object",
          properties: { item: { $ref: "#/definitions/thing" } },
        },
      }),
    ).rejects.toThrow(/\$ref/);
    await expect(
      orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "plan",
        harnesses: ["fake-implement"],
        outputSchema: { type: "object", properties: {} },
      }),
    ).rejects.toThrow(/applies to agent\/ask/);
    // `format` is refused while the pinned claude (<2.1.205) silently drops
    // the whole schema when it is present (doc-verified).
    await expect(
      orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["fake-implement"],
        outputSchema: {
          type: "object",
          properties: { when: { type: "string", format: "date-time" } },
        },
      }),
    ).rejects.toThrow(/format/);
  });

  it("writes an auth route receipt from the disclosing attempt (native_first + fallback reason) (W10)", async () => {
    const repo = await initRepo();
    const disclose = (
      id: string,
      route: "vendor_native" | "managed_api_key",
      source: "native_session" | "api_key_env",
    ): HarnessAdapter => ({
      ...diffImplementer(id),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          credential_route: route,
          credential_source: source,
        };
        writeFileSync(join(spec.cwd, "CHANGED.txt"), "change\n");
        yield {
          type: "file_change",
          session_id: spec.session_id,
          ts,
          payload: { path: "CHANGED.txt", action: "create" },
        };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    });
    for (const [id, route, source, effective, reason] of [
      ["native-lane", "vendor_native", "native_session", "local_session", "native_first"],
      ["api-lane", "managed_api_key", "api_key_env", "api_key", "no_native_session_fallback"],
    ] as const) {
      const adapter = disclose(id, route, source);
      const res = await new Orchestrator({ registry: new Map([[id, adapter]]), reviewers: [] }).run(
        {
          repoRoot: repo,
          prompt: "x",
          mode: "agent",
          harnesses: [id],
          tests: [shellGate("true")],
          n: 1,
        },
      );
      expect(readRunTelemetry(repo, res).auth_route).toMatchObject({
        attempt_id: "a01",
        harness_id: id,
        requested: "auto",
        effective,
        source,
        reason,
      });
    }
  });

  it("records a typed model mismatch when observed differs from requested (W11)", async () => {
    const repo = await initRepo();
    const adapter: HarnessAdapter = {
      ...diffImplementer("drifting-lane"),
      async discover() {
        return HarnessManifest.parse({
          id: "drifting-lane",
          display_name: "drifting-lane",
          kind: "local_cli",
          provider_family: "local",
          capabilities: { implement: true, known_models: ["model-x"] },
          access_profiles_supported: ["workspace_write", "full"],
        });
      },
      async *run(spec) {
        const ts = new Date().toISOString();
        // The stream discloses a DIFFERENT model than the hint it was sent.
        yield { type: "started", session_id: spec.session_id, ts, observed_model: "model-y" };
        writeFileSync(join(spec.cwd, "CHANGED.txt"), "change\n");
        yield {
          type: "file_change",
          session_id: spec.session_id,
          ts,
          payload: { path: "CHANGED.txt", action: "create" },
        };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const orch = new Orchestrator({ registry: new Map([[adapter.id, adapter]]), reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: [adapter.id],
      models: { "drifting-lane": "model-x" },
      tests: [shellGate("true")],
      n: 1,
    });
    const telemetry = readRunTelemetry(repo, res);
    expect(telemetry.attempts).toMatchObject([
      {
        harness_id: adapter.id,
        requested_model: "model-x",
        last_native_model: { submitted: "model-x", observed: "model-y" },
      },
    ]);
    expect(telemetry.auth_route?.model_mismatch).toEqual({
      requested: "model-x",
      observed: "model-y",
    });
  });

  it("refuses a route-scoped model on an undecidable route, fail-closed (W11)", async () => {
    const repo = await initRepo();
    const adapter: HarnessAdapter = {
      ...diffImplementer("route-scoped-lane"),
      async discover() {
        return HarnessManifest.parse({
          id: "route-scoped-lane",
          display_name: "route-scoped-lane",
          kind: "local_cli",
          provider_family: "local",
          capabilities: {
            implement: true,
            known_models: [{ id: "sub-model", routes: ["local_session"] }],
          },
          access_profiles_supported: ["workspace_write", "full"],
        });
      },
    };
    const run = vi.spyOn(adapter, "run");
    const orch = new Orchestrator({ registry: new Map([[adapter.id, adapter]]), reviewers: [] });
    // The fixture adapter's doctor reports no usable auth sources → the route
    // estimate is null → a local_session-scoped model must be refused.
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: [adapter.id],
      models: { "route-scoped-lane": "sub-model" },
      n: 1,
    });
    expect(legacyOutcome(res)).toBe("failed");
    expect(res.summary).toContain("sub-model");
    expect(res.summary).toContain("truth source: manifest, route: undecided");
    expect(run).not.toHaveBeenCalled();
  });

  it("run-level maxTurns beats settings and is disclosed when unsupported (W13)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        "harnesses:\n  turns-lane:\n    max_turns: 3\n  no-turns-lane:\n    max_turns: 3\n",
      );
      for (const supported of [true, false]) {
        const id = supported ? "turns-lane" : "no-turns-lane";
        const adapter: HarnessAdapter = {
          ...diffImplementer(id),
          async *run(spec) {
            const ts = new Date().toISOString();
            yield { type: "started", session_id: spec.session_id, ts };
            writeFileSync(join(spec.cwd, "CHANGED.txt"), "change\n");
            yield {
              type: "file_change",
              session_id: spec.session_id,
              ts,
              payload: { path: "CHANGED.txt", action: "create" },
            };
            yield { type: "completed", session_id: spec.session_id, ts };
          },
        };
        if (supported) {
          adapter.discover = async () =>
            HarnessManifest.parse({
              id,
              display_name: id,
              kind: "local_cli",
              provider_family: "local",
              capabilities: { implement: true, max_turns: true },
              access_profiles_supported: ["workspace_write", "full"],
            });
        }
        const run = vi.spyOn(adapter, "run");
        const res = await new Orchestrator({
          registry: new Map([[id, adapter]]),
          reviewers: [],
        }).run({
          repoRoot: repo,
          prompt: "x",
          mode: "agent",
          harnesses: [id],
          maxTurns: 7,
          tests: [shellGate("true")],
          n: 1,
        });
        expect(run.mock.calls.map(([spec]) => spec.max_turns)).toEqual([supported ? 7 : null]);
        expect(
          new ArtifactStore(repo).readYaml(join(res.runDir, "context/task.yaml")),
        ).toMatchObject({ max_turns: 7 });
        if (!supported) {
          expect(
            readRunEvents(res.runDir).find((e) => e.type === "harness.started")?.payload,
          ).toMatchObject({
            attempt_id: "a01",
            harness_id: id,
            ignored_settings: expect.arrayContaining([expect.stringContaining("max_turns=7")]),
          });
        }
      }
    });
  });

  it("forwards abort into the harness process for silent active runs", async () => {
    const repo = await initRepo();
    const marker = join(repo, "survived.txt");
    const adapter: HarnessAdapter = {
      id: "silent-process",
      async discover() {
        return HarnessManifest.parse({
          id: "silent-process",
          display_name: "silent-process",
          kind: "local_cli",
          capabilities: { implement: true },
          access_profiles_supported: ["workspace_write"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: "silent-process",
          status: "ok",
          enabled_intents: ["implement"],
        });
      },
      async *run(spec) {
        const signal = spec.extra["abortSignal"] as AbortSignal | undefined;
        const script = [
          "console.log('ready')",
          "process.on('SIGINT', () => {})",
          `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'survived'), 1500)`,
          "setTimeout(() => {}, 5000)",
        ].join(";");
        for await (const ev of spawnProcess(process.execPath, ["-e", script], {
          abortSignal: signal,
          cancelKillDelayMs: 100,
        })) {
          if (ev.type === "stdout" && ev.line === "ready") {
            yield { type: "started", session_id: spec.session_id, ts: new Date().toISOString() };
          }
        }
      },
    };
    const ac = new AbortController();
    const orch = new Orchestrator({ registry: new Map([["silent-process", adapter]]) });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["silent-process"],
      signal: ac.signal,
      onHarnessEvent: (e) => {
        if (e.type === "started") ac.abort();
      },
    });
    expect(legacyOutcome(res)).toBe("cancelled");
    await new Promise((resolve) => setTimeout(resolve, 1800));
    expect(existsSync(marker)).toBe(false);
  }, 10000);

  it.each([undefined, 1, 2])(
    "isolates a throwing onHarnessEvent observer through the final answer (n: %s)",
    async (n) => {
      const repo = await initRepo();
      const author = createFakeHarness("fake-success");
      const calls = vi.spyOn(author, "run");
      const messages: string[] = [];
      const orch = new Orchestrator({
        registry: new Map([[author.id, author]]),
        ...(n === undefined ? {} : { reviewers: reviewers() }),
      });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: [author.id],
        ...(n === undefined ? {} : { n }),
        onHarnessEvent: (e) => {
          if (e.type === "message") messages.push(e.session_id);
          throw new Error("observer boom");
        },
      });
      expect(calls).toHaveBeenCalledTimes(n ?? 1);
      expect(messages.sort()).toEqual(calls.mock.calls.map(([s]) => s.session_id).sort());
      expect(res.lifecycle).toBe("succeeded");
      expect(res.facts.noChanges).toBe(true);
      expect(readFileSync(join(res.runDir, "final/answer.md"), "utf8")).toContain(
        "Implemented by the fake harness.",
      );
    },
  );

  it("a pre-aborted signal yields a cancelled result (plan + best_of_n, no misleading errors)", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-success", createFakeHarness("fake-success")],
    ]);
    const orch = new Orchestrator({ registry, reviewers: reviewers() });
    const ac = new AbortController();
    ac.abort();
    const plan = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "plan",
      harnesses: ["fake-success"],
      signal: ac.signal,
    });
    expect(legacyOutcome(plan)).toBe("cancelled");
    const race = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["fake-success"],
      n: 2,
      signal: ac.signal,
    });
    expect(legacyOutcome(race)).toBe("cancelled");
  });

  it("harness.completed after a mid-stream cancel is status=cancelled, never success (QA-027)", async () => {
    const repo = await initRepo();
    let aborted = false;
    const midAbort: HarnessAdapter = {
      ...createFakeHarness("fake-success"),
      id: "mid-abort",
      async *run(spec) {
        yield { type: "started", session_id: spec.session_id, ts: new Date().toISOString() };
        yield {
          type: "tool_call",
          session_id: spec.session_id,
          ts: new Date().toISOString(),
          text: "sleep",
          tool: { name: "command", kind: "command", target: "sleep 60" },
        };
        const signal = spec.extra["abortSignal"] as AbortSignal | undefined;
        await new Promise<void>((resolve) => {
          if (!signal || signal.aborted) return resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        aborted = signal?.aborted === true;
      },
    };
    const controller = new AbortController();
    const orch = new Orchestrator({
      registry: new Map([["mid-abort", midAbort]]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "long tool",
      mode: "agent",
      harnesses: ["mid-abort"],
      signal: controller.signal,
      onEvent: (event) => {
        if (event.type === "harness.event" && event.payload.type === "tool_call")
          controller.abort();
      },
    });
    expect(legacyOutcome(res)).toBe("cancelled");
    expect(aborted).toBe(true);
    const events = readRunEvents(res.runDir);
    expect(
      events.some(
        (e) =>
          e.type === "harness.event" &&
          e.payload.attempt_id === "a01" &&
          e.payload.type === "started",
      ),
    ).toBe(true);
    expect(
      events.filter((e) => e.type === "harness.completed").map((e) => e.payload),
    ).toMatchObject([{ attempt_id: "a01", harness_id: "mid-abort", status: "cancelled" }]);
  }, 15000);

  it("cancels plan mode mid-planner instead of writing a success plan", async () => {
    const repo = await initRepo();
    let plannerStarted = false;
    const slow: HarnessAdapter = {
      ...markdownPlannerAdapter("slow-planner", []),
      async *run(spec) {
        plannerStarted = true;
        yield { type: "started", session_id: spec.session_id, ts: new Date().toISOString() };
        const signal = spec.extra["abortSignal"] as AbortSignal | undefined;
        await new Promise<void>((resolve) => {
          if (!signal || signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    };
    const controller = new AbortController();
    const orch = new Orchestrator({
      registry: new Map([["slow-planner", slow]]),
      reviewers: [],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "map cancellation",
      mode: "plan",
      harnesses: ["slow-planner"],
      signal: controller.signal,
      onEvent: (event) => {
        if (event.type === "harness.event" && event.payload["type"] === "started")
          controller.abort();
      },
    });
    expect(plannerStarted).toBe(true);
    expect(legacyOutcome(res)).toBe("cancelled");
    expect(existsSync(join(res.runDir, "final", "plan.md"))).toBe(false);
    const telemetry = new ArtifactStore(repo).readYaml<{
      final_attempt_id: string | null;
      attempts: Array<{
        outcome: { deliverable_present: boolean; harness_errored: boolean; status: string };
      }>;
    }>(join(res.runDir, "final", "telemetry.yaml"));
    expect(telemetry).toMatchObject({
      final_attempt_id: null,
      attempts: [
        {
          outcome: { deliverable_present: false, harness_errored: false, status: "failed" },
        },
      ],
    });
  });

  it("cancels agent mode after a reviewer-panel abort instead of continuing to arbitration", async () => {
    const repo = await initRepo();
    let reviewerStarted = false;
    const reviewer: ReviewerSpec = {
      providerFamily: "anthropic",
      adapter: {
        id: "slow-agent-reviewer",
        async discover() {
          return HarnessManifest.parse({
            id: "slow-agent-reviewer",
            display_name: "slow agent reviewer",
            kind: "local_cli",
            provider_family: "anthropic",
            capabilities: { review: true, read_files: true },
          });
        },
        async doctor() {
          return ConformanceReport.parse({
            harness_id: "slow-agent-reviewer",
            status: "ok",
            enabled_intents: ["review"],
          });
        },
        async *run(spec) {
          reviewerStarted = true;
          const ts = new Date().toISOString();
          yield {
            type: "started",
            session_id: spec.session_id,
            ts,
            observed_model: "slow-agent-reviewer-model",
          };
          const signal = spec.extra["abortSignal"] as AbortSignal | undefined;
          await new Promise<void>((resolve) => {
            if (!signal || signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
    };
    const controller = new AbortController();
    const eventTypes: string[] = [];
    const orch = new Orchestrator({
      registry: new Map([["diff-impl", diffImplementer("diff-impl")]]),
      reviewers: [reviewer],
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "change then cancel review",
      mode: "agent",
      harnesses: ["diff-impl"],
      signal: controller.signal,
      onEvent: (event) => {
        eventTypes.push(event.type);
        if (event.type === "reviewer.first_event") controller.abort();
      },
    });

    expect(reviewerStarted).toBe(true);
    expect(eventTypes).toContain("reviewer.first_event");
    expect(eventTypes).not.toContain("arbitration.completed");
    expect(legacyOutcome(res)).toBe("cancelled");
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(events).toContain('"type":"run.failed"');
    expect(events).toContain('"lifecycle":"cancelled"');
    expect(events).not.toContain('"type":"arbitration.completed"');
    expect(events).not.toContain('"type":"run.completed"');
  });

  it("in-place convergence runs against a non-git live dir and never deletes it", async () => {
    // A plain (non-git) directory standing in for a stateful external environment.
    const dir = reapMk(join(tmpdir(), "claudexor-orch-inplace-"));
    writeFileSync(join(dir, "task.txt"), "do the thing\n");
    await withScopedConfigDir(async () => {
      grantFullAccess(dir);
      const adapter = createFakeHarness("fake-success");
      const workspace = trackWorkspace(dir, "converge", adapter);
      const registry = new Map([[adapter.id, adapter]]);
      // Two clean cross-family reviewers -> review-only convergence succeeds on attempt 1.
      const orch = new Orchestrator({ registry, reviewers: reviewers() });
      const res = await orch.run({
        taskId: workspace.taskId,
        repoRoot: dir,
        prompt: "x",
        mode: "agent",
        harnesses: ["fake-success"],
        attempts: 2,
        inPlace: true,
        access: "full",
      });
      expect(res.facts.noChanges).toBe(true);
      // The live dir and its file survive (dispose must not delete the tree in-place).
      expect(existsSync(dir)).toBe(true);
      expect(readFileSync(join(dir, "task.txt"), "utf8")).toBe("do the thing\n");
      workspace.expectReleased(res);
    });
  });

  it("in-place convergence records honest apply-state + revert fence in work_product", async () => {
    // An in-place convergence run mutates the LIVE tree directly across attempts,
    // so its work_product must carry adopted/apply_state/pre_turn_sha/post_turn_sha
    // (parity with runRace) — otherwise the control-api projects applyState
    // "not_applied"/revertable=false and the Revert affordance is lost.
    const repo = await initRepo();
    const userFile = join(repo, ".claudexor-review-evidence");
    const original = "file blocks candidate evidence dir";
    writeFileSync(userFile, original);
    const orch = new Orchestrator({
      registry: new Map([["impl", diffImplementer("impl", "local")]]),
      reviewers: reviewers(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["impl"],
      attempts: 2,
      inPlace: true,
    });
    expect(res.facts).toMatchObject({ lifecycle: "succeeded", review: "approved" });
    expect(res.facts.checks).not.toBe("failed");
    expect(readFileSync(join(repo, "CHANGED.txt"), "utf8")).toBe("real change\n");

    // The panel reads an external packet. A same-named file belongs to the user.
    const evidence = join(res.runDir, "reviews", "a01-reviewers", "evidence");
    const metadata = JSON.parse(readFileSync(join(evidence, "metadata.json"), "utf8"));
    expect(metadata.source_evidence_dir).toBe(join(res.runDir, "review-evidence"));
    expect(readFileSync(join(evidence, "USER_INTENT.md"), "utf8")).toBe("x\n");
    expect(readFileSync(userFile, "utf8")).toBe(original);

    const { meta } = WorkProduct.parse(
      new ArtifactStore(repo).readYaml(join(res.runDir, "final/work_product.yaml")),
    );
    expect(meta).toMatchObject({ adopted: true, apply_state: "applied", review_verified: true });
    const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
    expect(meta.pre_turn_sha).toMatch(objectId);
    expect(meta.post_turn_sha).toMatch(objectId);
    expect(meta.post_turn_sha).not.toBe(meta.pre_turn_sha);
    const { revertInPlaceFromAnchor } = await import("@claudexor/delivery");
    if (typeof meta.revert_anchor_id !== "string") throw new Error("Missing revert anchor");
    expect(await revertInPlaceFromAnchor(repo, meta.revert_anchor_id)).toMatchObject({
      reverted: true,
    });
    expect(existsSync(join(repo, "CHANGED.txt"))).toBe(false);
    expect(readFileSync(userFile, "utf8")).toBe(original);
  });

  it("refuses in-place raw patch convergence before the first harness attempt", async () => {
    const repo = await initRepo();
    let runs = 0;
    const raw = rawPatchImplementer("raw-patch", () => {
      runs += 1;
    });
    const res = await new Orchestrator({
      registry: new Map([[raw.id, raw]]),
      reviewers: reviewers(),
    }).run({
      repoRoot: repo,
      prompt: "edit README",
      mode: "agent",
      harnesses: [raw.id],
      attempts: 2,
      inPlace: true,
    });

    expect(legacyOutcome(res)).toBe("failed");
    expect(runs).toBe(0);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# repo\n");
    expect(res.summary).toContain("in-place convergence is unavailable");
  });

  it("asks an isolated raw patch convergence round for implement, with its packet (#147)", async () => {
    const repo = await initRepo();
    const raw = rawPatchImplementer("raw-patch");
    const intents: string[] = [];
    const run = raw.run.bind(raw);
    raw.run = (spec) => {
      intents.push(`${spec.intent}:${spec.raw_context_packet ? "packet" : "none"}`);
      return run(spec);
    };
    const res = await new Orchestrator({
      registry: new Map([[raw.id, raw]]),
      reviewers: reviewers(),
    }).run({
      repoRoot: repo,
      prompt: "edit README",
      mode: "agent",
      harnesses: [raw.id],
      attempts: 1,
      review: false,
    });

    expect(intents).toEqual(["implement:packet"]);
    expect(legacyOutcome(res), res.summary).toBe("success");
  });

  it("refuses access=full without a user-level trust allow (loud, no silent downgrade)", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async () => {
      const registry = new Map<string, HarnessAdapter>([
        ["fake-success", createFakeHarness("fake-success")],
      ]);
      const orch = new Orchestrator({ registry, reviewers: reviewers() });
      const refused = orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["fake-success"],
        n: 1,
        access: "full",
      });
      await expect(refused).rejects.toThrow(/allow_full_access/);
      // The refusal is TYPED: surfaces key the one-time-grant remedy on the
      // code + 403, never on substring-matching the human message.
      await expect(refused).rejects.toMatchObject({
        code: "trust_full_access_required",
        status: 403,
      });
    });
  });

  it("admits a delegated access=full run with no trust record and records the full profile", async () => {
    // The trust allow is a consent ceremony for the operator at a surface. A run
    // marked execution.delegated has no such operator: an external orchestrator
    // owns the workspace and carries its own authority, so it needs no trust
    // record. The effective profile must still be recorded honestly as full, so
    // admitting the run never becomes a silent downgrade to workspace_write.
    const dir = reapMk(join(tmpdir(), "claudexor-orch-delegated-full-"));
    writeFileSync(join(dir, "task.txt"), "do the thing\n");
    // Scoped config dir with NO trust file, so the run proves the skip rather
    // than inheriting an allow from the developer's real home.
    await withScopedConfigDir(async () => {
      const registry = new Map<string, HarnessAdapter>([
        ["fake-success", createFakeHarness("fake-success")],
      ]);
      const orch = new Orchestrator({ registry, reviewers: reviewers() });
      const res = await orch.run({
        repoRoot: dir,
        executionRoot: dir,
        prompt: "x",
        mode: "agent",
        harnesses: ["fake-success"],
        attempts: 2,
        inPlace: true,
        access: "full",
        delegated: true,
      });
      expect(res.lifecycle).toBe("succeeded");
      expect(readFileSync(join(res.runDir, "context", "task.yaml"), "utf8")).toContain(
        "effective_profile: full",
      );
      expect(readFileSync(join(res.runDir, "final", "telemetry.yaml"), "utf8")).toContain(
        "effective_access: full",
      );
    });
  });

  it("keeps every non-off policy optional and refuses only off on an uncontrolled harness", async () => {
    const repo = await initRepo();
    const answer = (sessionId: string) => [
      { type: "started", session_id: sessionId, ts: new Date().toISOString() },
      {
        type: "message",
        session_id: sessionId,
        ts: new Date().toISOString(),
        text: "local answer",
      },
      { type: "completed", session_id: sessionId, ts: new Date().toISOString() },
    ];
    // `none` (no web at ALL) trivially satisfies --web off.
    const noWeb = new Map<string, HarnessAdapter>([
      ["no-web", askAdapter("no-web", answer, "openai", "none")],
    ]);
    for (const web of ["off", "auto", "cached", "live"] as const) {
      const ok = await new Orchestrator({ registry: noWeb, reviewers: [] }).run({
        repoRoot: repo,
        prompt: "q",
        mode: "ask",
        harnesses: ["no-web"],
        web,
      });
      expect(legacyOutcome(ok), web).toBe("success");
      expect(readFileSync(join(ok.runDir, "context", "task.yaml"), "utf8")).toContain(
        "web_required: false",
      );
    }
    // `uncontrolled` (web exists, no switch) cannot enforce off: explicit selection fails loudly.
    const uncontrolled = new Map<string, HarnessAdapter>([
      ["wild-web", askAdapter("wild-web", answer, "openai", "uncontrolled")],
    ]);
    const blocked = await new Orchestrator({ registry: uncontrolled, reviewers: [] }).run({
      repoRoot: repo,
      prompt: "q",
      mode: "ask",
      harnesses: ["wild-web"],
      web: "off",
    });
    expect(legacyOutcome(blocked)).toBe("failed");
    expect(blocked.summary).toContain("cannot guarantee web is disabled");
    expect(blocked.summary).toContain("rerun with --web auto, --web cached, or --web live");
    expect(blocked.summary).toContain("select a harness that can enforce --web off");
    expect(readRunEvents(blocked.runDir).some((event) => event.type === "harness.started")).toBe(
      false,
    );
    expect(readFileSync(join(blocked.runDir, "final", "failure.yaml"), "utf8")).toContain(
      "category: harness_unavailable",
    );

    for (const web of ["auto", "cached", "live"] as const) {
      const optional = await new Orchestrator({ registry: uncontrolled, reviewers: [] }).run({
        repoRoot: repo,
        prompt: "q",
        mode: "ask",
        harnesses: ["wild-web"],
        web,
      });
      expect(legacyOutcome(optional), web).toBe("success");
    }
  });

  it("applies the configured global paid_budget_per_run as the default run cap", async () => {
    const repo = await initRepo();
    await withScopedConfigDir(async (configDir) => {
      writeFileSync(
        join(configDir, "config.yaml"),
        "budget:\n  paid_budget_per_run:\n    kind: finite\n    maxUsd: 0.005\n",
      );
      const adapter = createFakeHarness("fake-success");
      const run = vi.spyOn(adapter, "run");
      const stop = vi.spyOn(adapter, "cancel");
      const registry = new Map([[adapter.id, adapter]]);
      const orch = new Orchestrator({ registry, reviewers: reviewers() });
      // No explicit budget. The estimate floor refuses a02 before the wave,
      // then a01 reports 0.01 against the configured 0.005 cap.
      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["fake-success"],
        n: 6,
      });
      expect(new ArtifactStore(repo).readYaml(join(res.runDir, "context/task.yaml"))).toMatchObject(
        {
          budget: { paid_budget: { kind: "finite", maxUsd: 0.005 } },
        },
      );
      expect(run).toHaveBeenCalledTimes(1);
      expect(res.candidates.map((c) => c.attemptId)).toEqual(["a01"]);
      const events = readRunEvents(res.runDir);
      expect(
        events.filter((e) => e.type === "budget.lease.created").map((e) => e.payload),
      ).toMatchObject([
        { attempt_id: "a01", granted: true },
        { attempt_id: "a02", granted: false, reason: expect.stringContaining("headroom") },
      ]);
      expect(events.filter((e) => e.type === "budget.observation").map((e) => e.payload)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "spend", attempt_id: "a01", usd: 0.01 }),
          expect.objectContaining({
            kind: "cooldown",
            attempt_id: "a01",
            detail: "hard cap mid-flight abort",
          }),
        ]),
      );
      expect(stop).toHaveBeenCalledWith(run.mock.calls[0]![0].session_id);
      expect(res.facts).toMatchObject({ lifecycle: "failed", reason: "budget_exhausted" });
    });
  });
});

function readRunEvents(
  runDir: string,
): { seq?: number; type: string; payload: Record<string, unknown> }[] {
  return readFileSync(join(runDir, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { seq?: number; type: string; payload: Record<string, unknown> });
}

function expectOutputReadyBeforeTerminal(
  result: OrchestratorResult,
  kind: "summary" | "plan" | "answer",
  lifecycle: "succeeded" | "failed" = "succeeded",
) {
  expect(result.lifecycle).toBe(lifecycle);
  const events = readRunEvents(result.runDir);
  expect(events.length).toBeGreaterThan(3);
  events.forEach((event, index) => expect(event.seq).toBe(index + 1));
  const terminal = lifecycle === "succeeded" ? "run.completed" : "run.failed";
  const types = events.map((e) => e.type);
  expect(types.filter((t) => ["run.completed", "run.failed", "run.blocked"].includes(t))).toEqual([
    terminal,
  ]);
  // A retained-output notice is not a receipt for the answer or the plan.
  const ready = events.findIndex(
    (e) =>
      e.type === "output.ready" && e.payload.kind === kind && e.payload.path === `final/${kind}.md`,
  );
  expect(ready).toBeGreaterThanOrEqual(0);
  expect(ready).toBeLessThan(types.indexOf(terminal));
}

describe("Orchestrator v0.8 honesty & streaming", () => {
  it("emits output.ready before the terminal event in every mode", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([["impl", realLikeAdapter("impl")]]);
    const answer = (sessionId: string) => [
      { type: "started", session_id: sessionId, ts: new Date().toISOString() },
      { type: "message", session_id: sessionId, ts: new Date().toISOString(), text: "An answer." },
      { type: "completed", session_id: sessionId, ts: new Date().toISOString() },
    ];
    const askRegistry = new Map<string, HarnessAdapter>([["asker", askAdapter("asker", answer)]]);

    const race = await new Orchestrator({ registry, reviewers: reviewers() }).run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["impl"],
      n: 1,
    });
    expectOutputReadyBeforeTerminal(race, "summary");

    const converge = await new Orchestrator({ registry, reviewers: reviewers() }).run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["impl"],
      attempts: 1,
    });
    expectOutputReadyBeforeTerminal(converge, "summary");

    const ask = await new Orchestrator({ registry: askRegistry, reviewers: [] }).run({
      repoRoot: repo,
      prompt: "q",
      mode: "ask",
      harnesses: ["asker"],
    });
    expectOutputReadyBeforeTerminal(ask, "answer");

    const plan = await new Orchestrator({ registry: askRegistry, reviewers: [] }).run({
      repoRoot: repo,
      prompt: "q",
      mode: "plan",
      harnesses: ["asker"],
    });
    expectOutputReadyBeforeTerminal(plan, "plan");
  });

  it("skips review/synthesis/arbitration entirely when no candidate produced work", async () => {
    const repo = await initRepo();
    const crashing: HarnessAdapter = {
      ...localImplementer("crasher"),
      async *run(): AsyncIterable<never> {
        throw new Error("adapter exploded before any work");
      },
    };
    const res = await new Orchestrator({
      registry: new Map([["crasher", crashing]]),
      reviewers: reviewers(),
    }).run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["crasher"],
      n: 2,
    });
    expect(legacyOutcome(res)).toBe("failed");
    expect(res.summary).toContain("adapter exploded");
    const events = readRunEvents(res.runDir);
    const types = events.map((e) => e.type);
    // No reviewer money, no synthesis, no arbitration over corpses.
    expect(types).not.toContain("review.started");
    expect(types).not.toContain("reviewer.started");
    expect(types).not.toContain("synthesis.started");
    expect(types).not.toContain("arbitration.completed");
    const store = new ArtifactStore(repo);
    const failure = store.readYaml<RunFailure>(join(res.runDir, "final/failure.yaml"));
    expect(failure?.safeMessage).toContain("adapter exploded");
    expect(failure?.nextActions).not.toContainEqual(expect.stringMatching(/re-authenticate/i));
    expect(failure?.nextActions).toContainEqual(expect.stringContaining("process crashed"));
    expect(failure?.rawDetailRef).toBe("attempts/a01/attempt.yaml");
    expect(store.readYaml(join(res.runDir, failure!.rawDetailRef!))).toMatchObject({
      attempt_id: "a01",
      errored: true,
      errors: [expect.stringContaining("adapter exploded")],
    });
    expectOutputReadyBeforeTerminal(res, "summary", "failed");
  });

  it("initializes a git boundary automatically for write modes on a non-git folder", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-nongit-"));
    writeFileSync(join(dir, "notes.txt"), "pre-existing file\n");
    const registry = new Map<string, HarnessAdapter>([["impl", realLikeAdapter("impl")]]);
    const res = await new Orchestrator({ registry, reviewers: reviewers() }).run({
      repoRoot: dir,
      prompt: "x",
      mode: "agent",
      harnesses: ["impl"],
      n: 1,
    });
    expect(existsSync(join(dir, ".git"))).toBe(true);
    expect(existsSync(join(dir, ".gitignore"))).toBe(false);
    const events = readRunEvents(res.runDir);
    const initEvent = events.find((e) => e.type === "project.git.initialized");
    expect(initEvent).toBeDefined();
    expect(initEvent?.payload["baseline_committed"]).toBe(true);
    const log = await runCapture("git", ["-C", dir, "log", "--oneline"]);
    expect(log.stdout).toContain("claudexor: initialize repository baseline");
    // The baseline includes user files; runtime lives outside the repository.
    const tracked = await runCapture("git", ["-C", dir, "ls-files"]);
    expect(tracked.stdout).toContain("notes.txt");
    expect(tracked.stdout).not.toContain(".claudexor/runs");
  });

  it("runs delegated readonly agents without Git, bridge, capture, or synthesis prep", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-readonly-nongit-"));
    writeFileSync(join(dir, "notes.txt"), "source stays untouched\n");
    writeFileSync(join(dir, "AGENTS.md"), "# project instructions\n");
    let calls = 0;
    const readonlyAdapter = (id: string): HarnessAdapter => ({
      ...realLikeAdapter(id),
      async *run(spec) {
        calls += 1;
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        yield { type: "message", session_id: spec.session_id, ts, text: `answer from ${id}` };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    });
    const res = await new Orchestrator({
      registry: new Map([
        ["reader-a", readonlyAdapter("reader-a")],
        ["reader-b", readonlyAdapter("reader-b")],
      ]),
      reviewers: [],
    }).run({
      repoRoot: dir,
      executionRoot: dir,
      prompt: "inspect only",
      mode: "agent",
      harnesses: ["reader-a", "reader-b"],
      n: 2,
      synthesis: "always",
      access: "readonly",
      inPlace: true,
      delegated: true,
    });

    expect(res.lifecycle).toBe("succeeded");
    expect(calls).toBe(2);
    expect(existsSync(join(dir, ".git"))).toBe(false);
    expect(existsSync(join(dir, "CLAUDE.md"))).toBe(false);
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("source stays untouched\n");
    const events = readRunEvents(res.runDir);
    expect(events.some((event) => event.type === "project.git.initialized")).toBe(false);
    expect(events.some((event) => event.type === "project.claude_bridge.created")).toBe(false);
    expect(events.filter((event) => event.type === "harness.started")).toHaveLength(2);
    expect(existsSync(join(res.runDir, "final", "answer.md"))).toBe(true);
    expect(existsSync(join(res.runDir, "final", "summary.md"))).toBe(true);
    expect(existsSync(join(res.runDir, "final", "patch.diff"))).toBe(false);
    expect(existsSync(join(res.runDir, "final", "work_product.yaml"))).toBe(false);
    expect(existsSync(join(res.runDir, "final", "delivery_receipt.yaml"))).toBe(false);
    expect(events.some((event) => event.type === "work_product.emitted")).toBe(false);
    expect(events.some((event) => event.type === "work_product.adopted")).toBe(false);
    for (const attemptId of ["a01", "a02"]) {
      expect(existsSync(join(res.runDir, "attempts", attemptId, "patch.diff"))).toBe(false);
      const attempt = new ArtifactStore(dir).readYaml<Record<string, unknown>>(
        join(res.runDir, "attempts", attemptId, "attempt.yaml"),
      );
      expect(attempt).not.toHaveProperty("diffstat");
    }
    const synthesis = readFileSync(join(res.runDir, "arbitration", "synthesis.yaml"), "utf8");
    expect(synthesis).toContain("synthesize: false");
    expect(synthesis).toContain("readonly access has no write-backed synthesis lifecycle");
  });

  it("keeps a readonly answer that links a credential-shaped image and saves the image exactly (INV-146)", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-readonly-artifact-failure-"));
    const secret = `sk-${"r".repeat(24)}`;
    const image = Buffer.concat([Buffer.from([0]), Buffer.from(secret)]);
    writeFileSync(join(dir, "secret.png"), image);
    const adapter: HarnessAdapter = {
      ...realLikeAdapter("reader"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        yield {
          type: "message",
          session_id: spec.session_id,
          ts,
          text: "![secret](secret.png)",
        };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
    const res = await new Orchestrator({
      registry: new Map([[adapter.id, adapter]]),
      reviewers: [],
    }).run({
      repoRoot: dir,
      executionRoot: dir,
      prompt: "inspect only",
      mode: "agent",
      harnesses: [adapter.id],
      access: "readonly",
      inPlace: true,
      delegated: true,
    });

    // The answer survives and the linked image is preserved like any other.
    expect(res.lifecycle).toBe("succeeded");
    expect(readFileSync(join(res.runDir, "final", "answer.md"), "utf8")).toContain(
      "![secret](secret.png)",
    );
    expect(readFileSync(join(res.runDir, "attempts", "a01", "attempt.yaml"), "utf8")).not.toContain(
      "media_withheld",
    );
    const savedImage = join(res.runDir, "attempts/a01/produced/secret.png");
    expect(existsSync(savedImage)).toBe(true);
    expect(readFileSync(savedImage)).toEqual(image);
    expect(readFileSync(join(res.runDir, "secret.png"))).toEqual(image);
    // Readonly stays readonly: no patch, work product, delivery or adoption.
    expect(existsSync(join(res.runDir, "final", "patch.diff"))).toBe(false);
    expect(existsSync(join(res.runDir, "final", "work_product.yaml"))).toBe(false);
    expect(existsSync(join(res.runDir, "final", "delivery_receipt.yaml"))).toBe(false);
    expect(existsSync(join(res.runDir, "final", "summary.md"))).toBe(true);
    expect(existsSync(join(res.runDir, "final", "telemetry.yaml"))).toBe(true);
    const events = readRunEvents(res.runDir);
    expect(events.some((event) => event.type === "work_product.emitted")).toBe(false);
    expect(events.some((event) => event.type === "work_product.adopted")).toBe(false);
    expect(readFileSync(join(dir, "secret.png"))).toEqual(image);
  });

  it("refuses fresh delegated live writes without a caller-owned execution tree", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-delegated-workspace-required-"));
    writeFileSync(join(dir, "source.txt"), "unchanged\n");
    let harnessCalls = 0;
    const adapter: HarnessAdapter = {
      ...realLikeAdapter("writer"),
      async *run(): AsyncIterable<never> {
        harnessCalls += 1;
        throw new Error("missing execution workspace must refuse before spawn");
      },
    };
    const orchestrator = new Orchestrator({
      registry: new Map([[adapter.id, adapter]]),
      reviewers: [],
    });

    await expect(
      orchestrator.run({
        repoRoot: dir,
        prompt: "edit",
        mode: "agent",
        harnesses: [adapter.id],
        access: "workspace_write",
        inPlace: true,
        delegated: true,
      }),
    ).rejects.toMatchObject({ code: "execution_workspace_required", status: 400 });
    expect(harnessCalls).toBe(0);
    expect(existsSync(join(dir, ".git"))).toBe(false);
    expect(readFileSync(join(dir, "source.txt"), "utf8")).toBe("unchanged\n");
  });

  it("refuses readonly convergence before Git, run artifacts, or harness work", async () => {
    const explicitRoot = reapMk(join(tmpdir(), "claudexor-readonly-convergence-explicit-"));
    const defaultRoot = reapMk(join(tmpdir(), "claudexor-readonly-convergence-default-"));
    writeFileSync(join(explicitRoot, "source.txt"), "unchanged\n");
    writeFileSync(join(defaultRoot, "source.txt"), "unchanged\n");
    setAccessDefault(defaultRoot, "readonly");
    let harnessCalls = 0;
    const adapter: HarnessAdapter = {
      ...realLikeAdapter("impl"),
      async *run(): AsyncIterable<never> {
        harnessCalls += 1;
        throw new Error("readonly convergence must refuse before spawn");
      },
    };
    const orchestrator = new Orchestrator({
      registry: new Map([[adapter.id, adapter]]),
      reviewers: [],
    });

    for (const [index, input] of [
      { repoRoot: explicitRoot, access: "readonly" as const, attempts: 2 },
      { repoRoot: defaultRoot, untilClean: true },
      {
        repoRoot: explicitRoot,
        access: "readonly" as const,
        tests: [shellGate("printf ran > gate-ran.txt")],
      },
      {
        repoRoot: defaultRoot,
        tests: [shellGate("printf ran > gate-ran.txt")],
      },
    ].entries()) {
      const runId = `run-readonly-${index}`;
      await expect(
        orchestrator.run({
          ...input,
          runId,
          prompt: "repair without write access",
          mode: "agent",
          harnesses: [adapter.id],
          inPlace: true,
        }),
      ).rejects.toMatchObject({
        status: 400,
        code: "strategy_access_incompatible",
        retryable: false,
      });
      const root = new ArtifactStore(input.repoRoot).runPaths(runId).root;
      expect(() => lstatSync(root)).toThrow(expect.objectContaining({ code: "ENOENT" }));
    }

    expect(harnessCalls).toBe(0);
    for (const root of [explicitRoot, defaultRoot]) {
      expect(existsSync(join(root, ".git"))).toBe(false);
      expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);
      expect(existsSync(join(root, "gate-ran.txt"))).toBe(false);
      expect(readFileSync(join(root, "source.txt"), "utf8")).toBe("unchanged\n");
    }
  });

  it("leaves dirty Git metadata byte-stable for a delegated readonly agent", async () => {
    const repo = await initRepo();
    writeFileSync(join(repo, "dirty.txt"), "pre-existing user work\n");
    writeFileSync(join(repo, "AGENTS.md"), "# project instructions\n");
    const indexPath = join(repo, ".git", "index");
    const indexBefore = readFileSync(indexPath);
    const objectsBefore = (await runCapture("git", ["-C", repo, "count-objects", "-v"])).stdout;
    const headBefore = (await runCapture("git", ["-C", repo, "rev-parse", "HEAD"])).stdout;
    const reader: HarnessAdapter = {
      ...realLikeAdapter("reader"),
      async *run(spec) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        yield { type: "message", session_id: spec.session_id, ts, text: "read-only answer" };
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };

    const res = await new Orchestrator({
      registry: new Map([["reader", reader]]),
      reviewers: [],
    }).run({
      repoRoot: repo,
      executionRoot: repo,
      prompt: "inspect only",
      mode: "agent",
      harnesses: ["reader"],
      n: 1,
      access: "readonly",
      inPlace: true,
      delegated: true,
    });

    expect(res.lifecycle).toBe("succeeded");
    expect(readFileSync(indexPath).equals(indexBefore)).toBe(true);
    expect((await runCapture("git", ["-C", repo, "count-objects", "-v"])).stdout).toBe(
      objectsBefore,
    );
    expect((await runCapture("git", ["-C", repo, "rev-parse", "HEAD"])).stdout).toBe(headBefore);
    expect(existsSync(join(repo, "CLAUDE.md"))).toBe(false);
    expect(readFileSync(join(repo, "dirty.txt"), "utf8")).toBe("pre-existing user work\n");
  });

  it("announces project initialization prepared for an isolated read-only turn", async () => {
    const repo = await initRepo();
    const head = (await runCapture("git", ["-C", repo, "rev-parse", "HEAD"])).stdout.trim();
    const asker = askAdapter("asker", function* (sessionId) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: sessionId, ts };
      yield { type: "message", session_id: sessionId, ts, text: "answer" };
      yield { type: "completed", session_id: sessionId, ts };
    });
    const res = await new Orchestrator({
      registry: new Map([["asker", asker]]),
      reviewers: [],
    }).run({
      repoRoot: repo,
      executionRoot: repo,
      projectGitInitialization: {
        initialized: true,
        baselineCommitted: true,
        gitignoreSeeded: false,
        headSha: head,
      },
      prompt: "read",
      mode: "ask",
      harnesses: ["asker"],
    });
    const events = readRunEvents(res.runDir);
    const created = events.findIndex((event) => event.type === "run.created");
    const initialized = events.findIndex((event) => event.type === "project.git.initialized");
    expect(created).toBeGreaterThanOrEqual(0);
    expect(initialized).toBe(created + 1);
    expect(events[initialized]?.payload).toMatchObject({
      repo_root: repo,
      initialized: true,
      baseline_committed: true,
      head_sha: head,
    });
  });

  it.each([
    ["ordinary", false],
    ["convergence", true],
  ])(
    "does not mutate an AGENTS.md-only live project during %s write preparation (CX590)",
    async (_label, untilClean) => {
      const dir = reapMk(join(tmpdir(), "claudexor-agents-bridge-"));
      writeFileSync(join(dir, "AGENTS.md"), "# project instructions\n");
      const registry = new Map<string, HarnessAdapter>([["impl", realLikeAdapter("impl")]]);
      const res = await new Orchestrator({ registry, reviewers: reviewers() }).run({
        repoRoot: dir,
        prompt: "x",
        mode: "agent",
        untilClean,
        harnesses: ["impl"],
        n: 1,
      });
      expect(existsSync(join(dir, ".git"))).toBe(true);
      expect(existsSync(join(dir, "CLAUDE.md"))).toBe(false);
      const events = readRunEvents(res.runDir);
      expect(events.some((e) => e.type === "project.claude_bridge.created")).toBe(false);
    },
  );

  it("never overwrites an existing CLAUDE.md and emits no bridge event", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-agents-nobridge-"));
    writeFileSync(join(dir, "AGENTS.md"), "# a\n");
    writeFileSync(join(dir, "CLAUDE.md"), "# hand-written\n");
    const registry = new Map<string, HarnessAdapter>([["impl", realLikeAdapter("impl")]]);
    const res = await new Orchestrator({ registry, reviewers: reviewers() }).run({
      repoRoot: dir,
      prompt: "x",
      mode: "agent",
      harnesses: ["impl"],
      n: 1,
    });
    expect(readFileSync(join(dir, "CLAUDE.md"), "utf8")).toBe("# hand-written\n");
    const types = readRunEvents(res.runDir).map((e) => e.type);
    expect(types).not.toContain("project.claude_bridge.created");
  });

  function askingHarness(interactionId: string, questions: InteractionQuestion[] = []) {
    const seen: (InteractionAnswerSet | null)[] = [];
    const interactive: HarnessAdapter = {
      id: "asker",
      async discover() {
        return HarnessManifest.parse({
          id: "asker",
          display_name: "asker",
          kind: "local_cli",
          provider_family: "anthropic",
          capabilities: { implement: true, interactive: true },
          access_profiles_supported: ["workspace_write"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: "asker",
          status: "ok",
          enabled_intents: ["implement"],
        });
      },
      async *run(spec) {
        const ts = new Date().toISOString();
        yield { type: "started", session_id: spec.session_id, ts };
        const channel = interactionChannelFromSpec(spec);
        if (channel)
          seen.push(
            await channel.request({
              interaction_id: interactionId,
              source_tool: "AskUserQuestion",
              delivery: "blocking",
              questions,
            }),
          );
        yield { type: "completed", session_id: spec.session_id, ts: new Date().toISOString() };
      },
    };
    return { interactive, seen };
  }

  it("delivers interactive answers into the harness and logs the lifecycle", async () => {
    const repo = await initRepo();
    const { interactive, seen } = askingHarness("int-1", [
      {
        id: "q1",
        question: "Which flavor?",
        header: null,
        options: [{ label: "vanilla", description: null }],
        multi_select: false,
      },
    ]);
    const res = await new Orchestrator({
      registry: new Map([["asker", interactive]]),
      reviewers: reviewers(),
    }).run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["asker"],
      n: 1,
      onInteraction: async (ctx) => ({
        interaction_id: ctx.request.interaction_id,
        answers: [{ question_id: "q1", selected_labels: ["vanilla"], free_text: null }],
      }),
    });
    expect(legacyOutcome(res)).not.toBe("failed");
    expect(seen).toEqual([
      {
        interaction_id: "int-1",
        answers: [{ question_id: "q1", selected_labels: ["vanilla"], free_text: null }],
      },
    ]);
    const types = readRunEvents(res.runDir).map((e) => e.type);
    expect(types).toContain("interaction.requested");
    expect(types).toContain("interaction.answered");
  });

  it("declines benignly when the interactive answer times out", async () => {
    const repo = await initRepo();
    const { interactive, seen } = askingHarness("int-t");
    const res = await new Orchestrator({
      registry: new Map([["asker", interactive]]),
      reviewers: reviewers(),
    }).run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["asker"],
      n: 1,
      interactionTimeoutMs: 50,
      onInteraction: () => new Promise(() => {}), // never answers
    });
    expect(legacyOutcome(res)).not.toBe("failed");
    expect(seen).toEqual([null]);
    const types = readRunEvents(res.runDir).map((e) => e.type);
    expect(types).toContain("interaction.requested");
    expect(types).toContain("interaction.timeout");
    expect(types).not.toContain("interaction.answered");
  });

  it("releases an interaction wait immediately when the run is cancelled (no timeout sit-out)", async () => {
    const repo = await initRepo();
    const { interactive } = askingHarness("int-c");
    const asked: string[] = [];
    const controller = new AbortController();
    const startedAt = Date.now();
    const res = await new Orchestrator({
      registry: new Map([["asker", interactive]]),
      reviewers: reviewers(),
    }).run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["asker"],
      n: 1,
      interactionTimeoutMs: 60_000, // the wait must NOT sit this out
      signal: controller.signal,
      // Abort only once the question is actually parked (a wall-clock timer
      // can fire before the run even reaches the harness on a cold CI host,
      // cancelling everything before interaction.requested exists).
      onInteraction: ({ request }) => {
        asked.push(request.interaction_id);
        setTimeout(() => controller.abort(), 25);
        return new Promise(() => {}); // never answers
      },
    });
    expect(Date.now() - startedAt).toBeLessThan(20_000);
    expect(asked).toEqual(["int-c"]);
    expect(controller.signal.aborted).toBe(true);
    expect(res.lifecycle).toBe("cancelled");
    const events = readRunEvents(res.runDir);
    expect(events.find((e) => e.type === "interaction.requested")?.payload).toMatchObject({
      interaction_id: "int-c",
      attempt_id: "a01",
      harness_id: "asker",
    });
    expect(events.some((event) => event.type === "interaction.timeout")).toBe(false);
  });
});

describe("auth-route attempt telemetry (route evidence)", () => {
  it("captures the adapter's first-class credential route (first-wins) into the record", async () => {
    const { attemptTelemetryRecord, createAttemptTelemetry, observeAttemptTelemetry } =
      await import("./attemptTelemetry.js");
    const t = createAttemptTelemetry("auto", false);
    const ts = new Date().toISOString();
    observeAttemptTelemetry(t, {
      type: "started",
      session_id: "s",
      ts,
      credential_route: "vendor_native",
    } as never);
    // A later conflicting value must not overwrite the decided route.
    observeAttemptTelemetry(t, {
      type: "message",
      session_id: "s",
      ts,
      text: "x",
      credential_route: "managed_api_key",
    } as never);
    expect(t.authMode).toBe("local_session");
    expect(attemptTelemetryRecord("a1", "codex", t).auth_mode).toBe("local_session");
  });

  it("an absent credential route stays undisclosed (never guessed from payload)", async () => {
    const { attemptTelemetryRecord, createAttemptTelemetry, observeAttemptTelemetry } =
      await import("./attemptTelemetry.js");
    const t = createAttemptTelemetry("auto", false);
    const ts = new Date().toISOString();
    observeAttemptTelemetry(t, { type: "started", session_id: "s", ts } as never);
    observeAttemptTelemetry(t, {
      type: "started",
      session_id: "s",
      ts,
      payload: { auth_route: "local_session" },
    } as never);
    expect(t.authMode).toBeNull();
    expect(attemptTelemetryRecord("a1", "codex", t).auth_mode).toBeNull();
  });
});

describe("durable quota projection routing (QP3)", () => {
  const quotaAdapter = (id: string): HarnessAdapter => ({
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: id === "codex" ? "openai" : "anthropic",
        capabilities: { read_files: true },
        access_profiles_supported: ["readonly"],
        auth_modes: ["local_session"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["explain"],
      });
    },
    async *run(spec) {
      const ts = new Date().toISOString();
      yield {
        type: "started",
        session_id: spec.session_id,
        ts,
        credential_route: "vendor_native",
      };
      yield { type: "message", session_id: spec.session_id, ts, text: `from ${id}` };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  });

  it("seeds a new root ledger before initial route ordering", async () => {
    await withScopedConfigDir(async () => {
      const repo = await initRepo();
      const reset = new Date(Date.now() + 9_000_000).toISOString();
      const observed = new Date().toISOString();
      const snapshots = [
        {
          subject: {
            harness: "codex",
            credential_route: "vendor_native" as const,
            plan_label: "Plus",
            subject_id: null,
          },
          constraints: [
            {
              id: "five-hour",
              label: "5 hour",
              used_ratio: 0.1,
              window_seconds: 18_000,
              resets_at: reset,
              cooldown_until: null,
            },
          ],
          source: "codex_app_server" as const,
          observed_at: observed,
          freshness: "fresh" as const,
        },
        {
          subject: {
            harness: "claude",
            credential_route: "vendor_native" as const,
            plan_label: null,
            subject_id: null,
          },
          constraints: [
            {
              id: "five-hour",
              label: "5 hour",
              used_ratio: 0.8,
              window_seconds: 18_000,
              resets_at: reset,
              cooldown_until: null,
            },
          ],
          source: "claude_api_retry" as const,
          observed_at: observed,
          freshness: "fresh" as const,
        },
      ];
      const result = await new Orchestrator({
        registry: new Map([
          ["claude", quotaAdapter("claude")],
          ["codex", quotaAdapter("codex")],
        ]),
        reviewers: [],
        quotaSnapshots: () => snapshots,
      }).run({
        repoRoot: repo,
        prompt: "route by durable quota",
        mode: "ask",
        harnesses: ["claude", "codex"],
        authPreference: "subscription",
        web: "off",
      });

      expect(legacyOutcome(result), result.summary).toBe("success");
      expect(result.candidates).toEqual([
        expect.objectContaining({ harnessId: "codex", status: "success" }),
      ]);
    });
  });

  it.each(["paid fallback never", "active quota cooldown"])(
    "refuses cleanly when %s removes the entire ordered pool",
    async (scenario) => {
      await withScopedConfigDir(async () => {
        const repo = await initRepo();
        if (scenario === "paid fallback never") {
          writeFileSync(
            join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
            "routing:\n  paid_fallback: never\n",
          );
        }
        const cooldown = new Date(Date.now() + 60_000).toISOString();
        const snapshots =
          scenario === "active quota cooldown"
            ? ["claude", "codex"].map((harness) => ({
                subject: {
                  harness,
                  credential_route: "vendor_native" as const,
                  plan_label: null,
                  subject_id: null,
                },
                constraints: [
                  {
                    id: "cooldown",
                    label: "Cooldown",
                    used_ratio: null,
                    window_seconds: null,
                    resets_at: null,
                    cooldown_until: cooldown,
                  },
                ],
                source: "codex_app_server" as const,
                observed_at: new Date().toISOString(),
                freshness: "fresh" as const,
              }))
            : [];
        const orchestrator = new Orchestrator({
          registry: new Map([
            ["claude", quotaAdapter("claude")],
            ["codex", quotaAdapter("codex")],
          ]),
          reviewers: [],
          quotaSnapshots: () => snapshots,
        });

        const result = await orchestrator.run({
          repoRoot: repo,
          prompt: "route or refuse",
          mode: "ask",
          harnesses: ["claude", "codex"],
          authPreference: "subscription",
          web: "off",
        });
        expect(legacyOutcome(result)).toBe("failed");
        expect(result.summary).toMatch(/no harness remains eligible.*budget and quota routing/);
        expect(result.candidates).toEqual([]);
      });
    },
  );

  it.each([false, true])(
    "runs the sticky primary or discloses the actual substitute (cooldown: %s)",
    async (cooling) => {
      await withScopedConfigDir(async () => {
        const repo = await initRepo();
        const cooldown = new Date(Date.now() + 60_000).toISOString();
        const snapshots = [
          {
            subject: {
              harness: "claude",
              credential_route: "vendor_native" as const,
              plan_label: null,
              subject_id: null,
            },
            constraints: [
              {
                id: "cooldown",
                label: "Cooldown",
                used_ratio: null,
                window_seconds: null,
                resets_at: null,
                cooldown_until: cooldown,
              },
            ],
            source: "codex_app_server" as const,
            observed_at: new Date().toISOString(),
            freshness: "fresh" as const,
          },
        ];
        const claude = quotaAdapter("claude");
        const codex = quotaAdapter("codex");
        const main = vi.spyOn(claude, "run");
        const backup = vi.spyOn(codex, "run");
        const orchestrator = new Orchestrator({
          registry: new Map([
            [claude.id, claude],
            [codex.id, codex],
          ]),
          reviewers: [],
          quotaSnapshots: () => (cooling ? snapshots : []),
        });
        const result = await orchestrator.run({
          repoRoot: repo,
          prompt: cooling ? "route or disclose" : "route to the primary",
          mode: "ask",
          harnesses: ["claude", "codex"],
          primaryHarness: "claude",
          authPreference: "subscription",
          web: "off",
        });
        expect(main).toHaveBeenCalledTimes(cooling ? 0 : 1);
        expect(backup).toHaveBeenCalledTimes(cooling ? 1 : 0);
        expect(legacyOutcome(result)).toBe("success");
        const expected = cooling ? "codex" : "claude";
        expect(result.candidates).toMatchObject([{ harnessId: expected, status: "success" }]);
        expect(readFileSync(join(result.runDir, "final/answer.md"), "utf8")).toContain(
          `from ${expected}`,
        );
        const changes = readRunEvents(result.runDir)
          .filter((e) => e.type === "route.primary.diverged")
          .map((e) => e.payload);
        if (cooling) {
          expect(changes).toMatchObject([
            {
              requested: "claude",
              effective: "codex",
              reason: "quota_exhausted",
              detail: expect.any(String),
            },
          ]);
        } else expect(changes).toEqual([]);
      });
    },
  );
});

describe("resolved auth preference in routing evidence (#121 part 1)", () => {
  /** A lane whose doctor discloses BOTH a native session and a managed-key
   * source, mirroring the real degraded-key shape (harness-codex reports
   * provider_auth_file verification 'failed' when the key is present but its
   * isolated smoke failed). Tests use an EXPLICIT single-harness pool: an
   * auto pool drops the degraded lane and would pass for the wrong reason. */
  const keyedAdapter = (
    id: string,
    keySmoke: "failed" | "passed",
    nativeSmoke: "failed" | "passed",
    specs: HarnessRunSpec[],
  ): HarnessAdapter => ({
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: "openai",
        capabilities: { read_files: true },
        auth_modes: ["local_session", "api_key"],
        access_profiles_supported: ["readonly"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: keySmoke === "failed" || nativeSmoke === "failed" ? "degraded" : "ok",
        enabled_intents: ["explain"],
        auth_sources: [
          { source: "native_session", availability: "available", verification: nativeSmoke },
          { source: "provider_auth_file", availability: "available", verification: keySmoke },
        ],
      });
    },
    async *run(spec) {
      specs.push(spec);
      const ts = new Date().toISOString();
      yield {
        type: "started",
        session_id: spec.session_id,
        ts,
        credential_route: "managed_api_key",
      };
      yield { type: "message", session_id: spec.session_id, ts, text: `from ${id}` };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  });

  it("survives a vendor-native cooldown when config-level auth_preference=api_key rides a degraded key (#121 repro)", async () => {
    await withScopedConfigDir(async () => {
      const repo = await initRepo();
      writeFileSync(
        join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
        "harnesses:\n  lane:\n    auth_preference: api_key\n",
      );
      const cooldown = new Date(Date.now() + 60_000).toISOString();
      const snapshots = [
        {
          subject: {
            harness: "lane",
            credential_route: "vendor_native" as const,
            plan_label: null,
            subject_id: null,
          },
          constraints: [
            {
              id: "cooldown",
              label: "Cooldown",
              used_ratio: null,
              window_seconds: null,
              resets_at: null,
              cooldown_until: cooldown,
            },
          ],
          source: "codex_app_server" as const,
          observed_at: new Date().toISOString(),
          freshness: "fresh" as const,
        },
      ];
      const specs: HarnessRunSpec[] = [];
      const result = await new Orchestrator({
        registry: new Map([["lane", keyedAdapter("lane", "failed", "passed", specs)]]),
        reviewers: [],
        quotaSnapshots: () => snapshots,
      }).run({
        repoRoot: repo,
        prompt: "route on the configured key",
        mode: "ask",
        harnesses: ["lane"],
        web: "off",
      });
      // The configured api_key preference classifies the lane on the managed
      // key route, so the vendor_native cooldown must not eliminate it.
      expect(legacyOutcome(result), result.summary).toBe("success");
      expect(result.candidates).toEqual([
        expect.objectContaining({ harnessId: "lane", status: "success" }),
      ]);
      // The spawned spec carries the RESOLVED preference, never raw "auto".
      expect(specs).toHaveLength(1);
      expect(specs[0]?.auth_preference).toBe("api_key");
    });
  });

  it("classifies an auto-preference lane by its actually-selected managed-key route in billing rationale", async () => {
    await withScopedConfigDir(async () => {
      const repo = await initRepo();
      const specs: HarnessRunSpec[] = [];
      // Native readiness FAILED, managed key VERIFIED: the route estimate
      // selects api_key, and billing evidence must follow that selection
      // instead of a manifest-guessed subscription classification.
      const result = await new Orchestrator({
        registry: new Map([["lane", keyedAdapter("lane", "passed", "failed", specs)]]),
        reviewers: [],
        quotaSnapshots: () => [],
      }).run({
        repoRoot: repo,
        prompt: "bill me honestly",
        mode: "ask",
        harnesses: ["lane"],
        web: "off",
      });
      expect(legacyOutcome(result), result.summary).toBe("success");
      const telemetry = readFileSync(join(result.runDir, "final", "telemetry.yaml"), "utf8");
      // routing_rationale billing_knowledge matches the selected route.
      expect(telemetry).toContain("routing_rationale");
      expect(telemetry).toMatch(/billing_knowledge: metered/);
      expect(telemetry).not.toMatch(/billing_knowledge: subscription_entitlement/);
    });
  });

  it("honestly excludes a config-keyed lane under paid_fallback: never even when the key smoke passes", async () => {
    await withScopedConfigDir(async () => {
      const repo = await initRepo();
      writeFileSync(
        join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
        "routing:\n  paid_fallback: never\nharnesses:\n  lane:\n    auth_preference: api_key\n",
      );
      const specs: HarnessRunSpec[] = [];
      const result = await new Orchestrator({
        registry: new Map([["lane", keyedAdapter("lane", "passed", "passed", specs)]]),
        reviewers: [],
        quotaSnapshots: () => [],
      }).run({
        repoRoot: repo,
        prompt: "never pay",
        mode: "ask",
        harnesses: ["lane"],
        web: "off",
      });
      // DELIBERATE visible change: a config-level api_key preference with a
      // verified key is a metered route — paid_fallback: never must exclude
      // it instead of letting it ride a stale subscription classification
      // (and then actually spawn on the paid key).
      expect(legacyOutcome(result)).toBe("failed");
      expect(result.summary).toMatch(/no harness remains eligible.*budget and quota routing/);
      expect(specs).toHaveLength(0);
    });
  });

  it("keeps no-config-preference routing unchanged (regression guard)", async () => {
    await withScopedConfigDir(async () => {
      const repo = await initRepo();
      const specs: HarnessRunSpec[] = [];
      // No config at all: auto preference over healthy native+key sources.
      // The doctrine estimate keeps the native route; billing stays
      // subscription_entitlement (never metered) and the lane spawns as before.
      const result = await new Orchestrator({
        registry: new Map([["lane", keyedAdapter("lane", "passed", "passed", specs)]]),
        reviewers: [],
        quotaSnapshots: () => [],
      }).run({
        repoRoot: repo,
        prompt: "default routing",
        mode: "ask",
        harnesses: ["lane"],
        web: "off",
      });
      expect(legacyOutcome(result), result.summary).toBe("success");
      expect(specs[0]?.auth_preference).toBe("auto");
      const telemetry = readFileSync(join(result.runDir, "final", "telemetry.yaml"), "utf8");
      expect(telemetry).toMatch(/billing_knowledge: subscription_entitlement/);
      expect(telemetry).not.toMatch(/billing_knowledge: metered/);
    });
  });
});

describe("convergence preflight remediation text (#133c)", () => {
  it("pins the battery-matched first sentence and the honest second sentence", async () => {
    const repo = await initRepo();
    const registry = new Map<string, HarnessAdapter>([
      ["fake-implement", createFakeHarness("fake-implement")],
    ]);
    const res = await new Orchestrator({
      registry,
      reviewers: [cleanReviewer("rev-openai", "openai")],
    }).run({
      repoRoot: repo,
      prompt: "converge",
      mode: "agent",
      untilClean: true,
      harnesses: ["fake-implement"],
    });
    expect(legacyOutcome(res)).toBe("failed");
    // The FIRST sentence is byte-stable: scripts/lib/real-harness-battery-state.mjs
    // isCrossFamilyConvergenceRefusal matches exactly this prefix. The SECOND
    // sentence names only reachable remediations (no convergence-predicate
    // knob exists on any run surface — INV-022).
    expect(res.summary).toBe(
      "convergence requires a cross-family clean review (>=2 healthy reviewer provider families); found 1. " +
        "Configure reviewers from a second provider family and check `claudexor doctor` for reviewer readiness.",
    );
  });
});

describe("web evidence recovery keying (INV-043)", () => {
  it("records optional denied web as a non-blocking warning", async () => {
    const {
      createAttemptTelemetry,
      observeAttemptTelemetry,
      setAttemptOutcome,
      toolWarnings,
      webUnsatisfied,
    } = await import("./attemptTelemetry.js");
    const t = createAttemptTelemetry("live", false);
    observeAttemptTelemetry(t, {
      type: "tool_result",
      session_id: "s",
      ts: new Date().toISOString(),
      tool: {
        name: "WebFetch",
        kind: "web",
        status: "denied",
        target: "https://example.com",
        content_summary: "User Rejected",
      },
    });

    expect(t.web).toMatchObject({ attempted: true, failed: true, satisfied: false });
    expect(webUnsatisfied(t)).toBe(false);
    expect(toolWarnings(t)).toMatchObject([
      {
        tool: "WebFetch",
        kind: "web",
        target: "https://example.com",
        summary: "User Rejected",
        recovered: false,
      },
    ]);
    setAttemptOutcome(t, {
      deliverablePresent: true,
      gatesPassed: null,
      harnessErrored: false,
      webRequiredUnsatisfied: webUnsatisfied(t),
    });
    expect(t.outcome).toMatchObject({ status: "success_with_warnings", toolWarningsCount: 1 });
  });

  it("keeps the failure DISCLOSED when an unrelated-target web success satisfies the evidence gate", async () => {
    const { createAttemptTelemetry, observeAttemptTelemetry, webUnsatisfied } =
      await import("./attemptTelemetry.js");
    const t = createAttemptTelemetry("auto", false);
    const ts = new Date().toISOString();
    observeAttemptTelemetry(t, {
      type: "tool_result",
      session_id: "s",
      ts,
      tool: {
        name: "WebSearch",
        kind: "web",
        status: "error",
        target: "query-A",
        error_summary: "search A failed",
      },
    });
    expect(t.web.failed).toBe(true);
    // Success on a DIFFERENT target: evidence obtained (satisfied — the gate
    // asks for evidence, and reformulated queries are legitimate recovery),
    // but the A-failure stays disclosed (failed remains true).
    observeAttemptTelemetry(t, {
      type: "tool_result",
      session_id: "s",
      ts,
      tool: { name: "WebSearch", kind: "web", status: "ok", target: "query-B" },
    });
    expect(t.web.satisfied).toBe(true);
    expect(t.web.failed).toBe(true); // disclosure survives
    expect(t.web.errorSummary).toContain("search A failed");
    expect(webUnsatisfied(t)).toBe(false); // evidence gate: satisfied
    // The unrecovered web failure counts as a WARNING on a satisfied route
    // (green becomes success_with_warnings, never a silent clean success).
    const { toolWarnings } = await import("./attemptTelemetry.js");
    expect(toolWarnings(t).some((e) => e.kind === "web" && e.target === "query-A")).toBe(true);
    // A second failure on another target: BOTH stay disclosed until each
    // recovers (the rollup derives from the tool+target-keyed store).
    observeAttemptTelemetry(t, {
      type: "tool_result",
      session_id: "s",
      ts,
      tool: {
        name: "WebFetch",
        kind: "web",
        status: "error",
        target: "https://c",
        error_summary: "fetch C failed",
      },
    });
    expect(toolWarnings(t)).toMatchObject([
      { kind: "web", target: "query-A", summary: "search A failed" },
      { kind: "web", target: "https://c", summary: "fetch C failed" },
    ]);
    observeAttemptTelemetry(t, {
      type: "tool_result",
      session_id: "s",
      ts,
      tool: { name: "WebFetch", kind: "web", status: "ok", target: "https://c" },
    });
    expect(t.web.failed).toBe(true); // query-A is STILL unrecovered
    expect(t.web.errorSummary).toContain("search A failed");
    expect(toolWarnings(t).map((e) => e.target)).toEqual(["query-A"]);
    // Success on the SAME target is the attributable recovery that clears it.
    observeAttemptTelemetry(t, {
      type: "tool_result",
      session_id: "s",
      ts,
      tool: { name: "WebSearch", kind: "web", status: "ok", target: "query-A" },
    });
    expect(t.web.failed).toBe(false);
    expect(t.web.errorSummary).toBeNull();
    expect(toolWarnings(t)).toEqual([]);
  });

  it("a same-name same-target success of a DIFFERENT kind does not recover a web error", async () => {
    const { createAttemptTelemetry, observeAttemptTelemetry } =
      await import("./attemptTelemetry.js");
    const t = createAttemptTelemetry("auto", false);
    const ts = new Date().toISOString();
    observeAttemptTelemetry(t, {
      type: "tool_result",
      session_id: "s",
      ts,
      tool: {
        name: "fetch",
        kind: "web",
        status: "error",
        target: "https://a",
        error_summary: "net down",
      },
    });
    observeAttemptTelemetry(t, {
      type: "tool_result",
      session_id: "s",
      ts,
      tool: { name: "fetch", kind: "command", status: "ok", target: "https://a" },
    });
    expect(t.toolErrors.filter((e) => !e.recovered).length).toBe(1); // web error NOT laundered
  });

  it("an explicitly persisted web_required contract with only failures stays blocking", async () => {
    const { createAttemptTelemetry, observeAttemptTelemetry, webUnsatisfied } =
      await import("./attemptTelemetry.js");
    const t = createAttemptTelemetry("live", true);
    const ts = new Date().toISOString();
    observeAttemptTelemetry(t, {
      type: "tool_result",
      session_id: "s",
      ts,
      tool: {
        name: "WebFetch",
        kind: "web",
        status: "error",
        target: "https://x",
        error_summary: "boom",
      },
    });
    expect(webUnsatisfied(t)).toBe(true);
    observeAttemptTelemetry(t, {
      type: "tool_result",
      session_id: "s",
      ts,
      tool: { name: "WebSearch", kind: "web", status: "ok", target: "query-B" },
    });
    expect(webUnsatisfied(t)).toBe(false);
    expect(t.web).toMatchObject({ satisfied: true, failed: true, errorSummary: "boom" });
  });
});

describe("spend accounting (exit-gate criticals)", () => {
  it("ask results carry spendUsd so the aggregate budget can charge them", async () => {
    const repo = await initRepo();
    const adapter = askAdapter("spender", function* (sessionId) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: sessionId, ts };
      yield { type: "message", session_id: sessionId, ts, text: "the answer" };
      yield { type: "usage", session_id: sessionId, ts, usage: { cost_usd: 0.01 } };
      yield { type: "completed", session_id: sessionId, ts };
    });
    const res = await new Orchestrator({
      registry: new Map([["spender", adapter]]),
      reviewers: [],
    }).run({
      repoRoot: repo,
      prompt: "2+2?",
      mode: "ask",
      harnesses: ["spender"],
    });
    expect(legacyOutcome(res)).toBe("success");
    expect(res.spendUsd).toBeCloseTo(0.01, 5);
  });
});

describe("FinalVerifier scope (INV-115 completeness)", () => {
  it("in-place single-candidate turns are EXEMPT: no final_verify attempted (their diff is against the live tree)", async () => {
    const repo = await initRepo();
    const orch = new Orchestrator({
      registry: new Map([["impl", diffImplementer("impl", "local")]]),
      reviewers: reviewers(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "edit the live tree",
      mode: "agent",
      harnesses: ["impl"],
      inPlace: true,
      tests: [shellGate('node -e "process.exit(0)"')],
    });
    // The turn mutated the live tree; a fresh snapshot worktree would lack
    // gitignored deps — verification must NOT have been attempted.
    expect(res.lifecycle).toBe("succeeded");
    expect(readFileSync(join(repo, "CHANGED.txt"), "utf8")).toBe("real change\n");
    const decision = DecisionRecord.parse(
      new ArtifactStore(repo).readYaml(join(res.runDir, "arbitration/decision.yaml")),
    );
    expect(decision.final_verify?.attempted).not.toBe(true);
    expect(
      readRunEvents(res.runDir)
        .filter((e) => e.type === "gate.completed")
        .map((e) => e.payload),
    ).toMatchObject([{ attempt_id: "a01", passed: true }]);
  });

  it("an ENVELOPE convergence patch passes through the verifier (final_verify recorded on the decision)", async () => {
    const repo = await initRepo();
    const orch = new Orchestrator({
      registry: new Map([["a", diffImplementer("a", "local")]]),
      reviewers: reviewers(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "converge",
      mode: "agent",
      harnesses: ["a"],
      attempts: 2,
      tests: [shellGate('node -e "process.exit(0)"')],
    });
    expect(legacyOutcome(res)).toBe("success");
    const decision = DecisionRecord.parse(
      new ArtifactStore(repo).readYaml(join(res.runDir, "arbitration/decision.yaml")),
    );
    expect(decision.final_verify).toMatchObject({
      attempted: true,
      applied_cleanly: true,
      gates_passed: true,
    });
  });
});

describe("browser preflight truth (INV-066 / P1-09)", () => {
  function observeBrowserSpec(
    adapter: HarnessAdapter,
    observe: (browser: unknown) => void,
  ): HarnessAdapter {
    return {
      ...adapter,
      async *run(spec) {
        observe(spec.browser);
        yield* adapter.run(spec);
      },
    };
  }

  it("keeps mixed lanes participating and records requested/effective browser asymmetry", async () => {
    const repo = await initRepo();
    grantFullAccess(repo);
    const seen = new Map<string, unknown>();
    const capable = observeBrowserSpec(diffImplementer("capable", "local", true), (browser) =>
      seen.set("capable", browser),
    );
    const incapable = observeBrowserSpec(diffImplementer("incapable", "openai"), (browser) =>
      seen.set("incapable", browser),
    );
    const orch = new Orchestrator({
      registry: new Map([
        [capable.id, capable],
        [incapable.id, incapable],
      ]),
      reviewers: reviewers(),
    });

    const res = await orch.run({
      repoRoot: repo,
      prompt: "browse while implementing",
      mode: "agent",
      harnesses: ["capable", "incapable"],
      n: 2,
      access: "full",
      browser: true,
      tests: [shellGate("true")],
    });

    expect(legacyOutcome(res)).toBe("success");
    expect(seen.get("capable")).toMatchObject({ headless: false });
    expect(seen.get("incapable")).toBeNull();
    const browser = readRunTelemetry(repo, res).request_requirements.filter(
      (r) => r.capability === "browser",
    );
    expect(browser).toHaveLength(2);
    expect(browser).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          harness_id: "capable",
          requested: true,
          effective: true,
          reason: "effective",
        }),
        expect.objectContaining({
          harness_id: "incapable",
          requested: true,
          effective: false,
          reason: "manifest_unsupported",
        }),
      ]),
    );
  });

  it("refuses a zero-effective browser pool before invoking a harness", async () => {
    const repo = await initRepo();
    grantFullAccess(repo);
    let calls = 0;
    const incapable = observeBrowserSpec(diffImplementer("incapable", "local"), () => {
      calls += 1;
    });
    const orch = new Orchestrator({
      registry: new Map([[incapable.id, incapable]]),
      reviewers: reviewers(),
    });

    const res = await orch.run({
      repoRoot: repo,
      prompt: "browse",
      mode: "agent",
      harnesses: ["incapable"],
      n: 1,
      access: "full",
      browser: true,
    });

    expect(calls).toBe(0);
    expect(legacyOutcome(res)).toBe("failed");
    expect(res.summary).toMatch(/browser was requested.*manifest_unsupported/);
    expect(existsSync(join(repo, "CHANGED.txt"))).toBe(false);
    expect(readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8")).toContain(
      "browser was requested",
    );
  });
});

describe("stall rotation (pacing + coverage)", () => {
  it("prefers UNTRIED candidates even when a tried one has more pacing slack", async () => {
    const { pickStallRotationIdx } = await import("./runSupport.js");
    const ledger = {
      bindingPaceSlack: (id: string) => (id === "strong" ? 1 : 0.2),
      cooldownActive: () => false,
    };
    const pool = ["strong", "current", "fresh"];
    // "strong" was already tried since progress; "fresh" was not.
    expect(pickStallRotationIdx(pool, 1, ledger, new Set(["strong", "current"]))).toBe(2);
    // all tried -> falls back to best pacing slack among eligible.
    expect(pickStallRotationIdx(pool, 1, ledger, new Set(pool))).toBe(0);
    // total on degenerate pools: empty pool never NaN/undefined.
    expect(pickStallRotationIdx([], 0, ledger)).toBe(0);
    // every ALTERNATIVE cooling -> STAY on current (never hop onto a
    // known rate-limited harness just to rotate).
    const allCooling = { bindingPaceSlack: () => 1, cooldownActive: () => true };
    expect(pickStallRotationIdx(pool, 1, allCooling)).toBe(1);
    // equal pacing -> round-robin tiebreak: nearest clockwise neighbor.
    const flat = { bindingPaceSlack: () => 1, cooldownActive: () => false };
    expect(pickStallRotationIdx(pool, 1, flat)).toBe(2);
    expect(pickStallRotationIdx(pool, 2, flat)).toBe(0);
  });
});

describe("delegation belt injection (D32)", () => {
  it.each(["ask", "plan"] as const)("refuses Delegate directly for %s mode", async (mode) => {
    const repo = await initRepo();
    const orch = new Orchestrator({ registry: new Map(), reviewers: [] });
    await expect(orch.run({ repoRoot: repo, prompt: "x", mode, delegate: true })).rejects.toThrow(
      /agent-only strategy/,
    );
  });

  /** A writing adapter that DECLARES mcp_injection and records the last spec it
   * received, so implement and create paths can assert what the engine injected. */
  function delegatingAdapter(
    id: string,
    mcpInjection: boolean,
    observe?: (spec: { extra_mcp_servers?: unknown }) => void,
    requiresFullAccess = false,
    beltStatus?: string,
    usageCostUsd?: number,
    beltToolStatuses: Array<"ok" | "error"> = [],
    afterBeltToolResult?: () => void,
    writeCandidate?: (cwd: string, spec: HarnessRunSpec) => void,
    responseText = "Implemented.",
  ): HarnessAdapter {
    return {
      id,
      async discover() {
        return HarnessManifest.parse({
          id,
          display_name: id,
          kind: "local_cli",
          provider_family: "anthropic",
          capabilities: { implement: true, create_from_scratch: true, browser_tool: true },
          capability_profile: {
            mcp_injection: mcpInjection,
            mcp_injection_requires_full_access: requiresFullAccess,
          },
          access_profiles_supported: ["workspace_write", "full"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: id,
          status: "ok",
          enabled_intents: ["implement", "create_from_scratch"],
        });
      },
      async *run(spec) {
        observe?.(spec as { extra_mcp_servers?: unknown });
        const ts = new Date().toISOString();
        yield {
          type: "started",
          session_id: spec.session_id,
          ts,
          ...(beltStatus
            ? { payload: { mcp_servers: [{ name: "claudexor", status: beltStatus }] } }
            : {}),
          ...(usageCostUsd
            ? {
                credential_route: "managed_api_key" as const,
                credential_source: "api_key_env" as const,
              }
            : {}),
        };
        for (const status of beltToolStatuses) {
          yield {
            type: "tool_call",
            session_id: spec.session_id,
            ts,
            tool: { name: "mcp__claudexor__claudexor_ask", kind: "mcp" },
          };
          yield {
            type: "tool_result",
            session_id: spec.session_id,
            ts,
            tool: {
              name: "mcp__claudexor__claudexor_ask",
              kind: "mcp",
              status,
              ...(status === "error" ? { error_summary: "delegated child failed" } : {}),
            },
          };
          afterBeltToolResult?.();
        }
        if (writeCandidate) writeCandidate(spec.cwd, spec);
        else writeFileSync(join(spec.cwd, "CHANGED.txt"), "change\n");
        yield { type: "message", session_id: spec.session_id, ts, text: responseText };
        if (usageCostUsd) {
          yield {
            type: "usage",
            session_id: spec.session_id,
            ts,
            credential_route: "managed_api_key",
            credential_source: "api_key_env",
            usage: { cost_usd: usageCostUsd },
          };
        }
        yield { type: "completed", session_id: spec.session_id, ts };
      },
    };
  }

  const belt = {
    name: "claudexor",
    command: "/usr/bin/node",
    args: ["/cli", "mcp", "serve-belt"],
    env: { CLAUDEXOR_DELEGATION_DEPTH: "0" },
    required: true,
  };

  it.each([
    ["race", { mode: "agent" as const }],
    ["convergence", { mode: "agent" as const, attempts: 1 }],
    ["plan", { mode: "plan" as const }],
    ["ask/deep-scan report", { mode: "ask" as const }],
  ] as const)(
    "rejecting durable run.created keeps %s unannounced and releases startup ownership",
    async (strategy, strategyInput) => {
      const repo = await initRepo();
      const suffix = strategy.replace(/\W+/g, "-");
      const runId = `run-child-${suffix}`;
      const taskId = `task-child-${suffix}`;
      const parentRunId = `run-parent-${suffix}`;
      const admissionId = `job-child-${suffix}`;
      const authority = new DelegationBudgetAuthority();
      authority.registerParent(parentRunId, new BudgetLedger());
      authority.noteChildAccepted(parentRunId, admissionId);
      const runStarts: string[] = [];
      const published: string[] = [];
      const orch = new Orchestrator({
        registry: new Map(),
        reviewers: [],
        delegationBudgetAuthority: authority,
      });

      await expect(
        orch.run({
          repoRoot: repo,
          prompt: "x",
          ...strategyInput,
          runId,
          taskId,
          delegatedFromRunId: parentRunId,
          delegationAdmissionId: admissionId,
          onRunStart: ({ runId: startedRunId }) => runStarts.push(startedRunId),
          onEventPersist: (event) => {
            if (event.type === "run.created") throw new Error("event sink failed before announce");
          },
          onEvent: (event) => published.push(event.type),
        }),
      ).rejects.toThrow(/event sink failed before announce/);

      expect(runStarts).toEqual([]);
      expect(published).toEqual([]);
      const paths = new ArtifactStore(repo).runPaths(runId);
      expect(readRunEvents(paths.root).map((event) => event.type)).toEqual(["run.created"]);
      expect(() => new EventLog(paths.eventsPath, runId, taskId).dispose()).not.toThrow();
      expect(authority.hasParent(parentRunId)).toBe(true);
      authority.beginParentClose(parentRunId);
      await expect(authority.waitForChildren(parentRunId, 20)).resolves.toBeUndefined();
    },
  );

  it("terminalizes a preamble event failure after durable run.created exactly once", async () => {
    const repo = await initRepo();
    const head = (await runCapture("git", ["-C", repo, "rev-parse", "HEAD"])).stdout.trim();
    const runStarts: string[] = [];
    const published: string[] = [];
    const startupOrder: string[] = [];
    const result = await new Orchestrator({ registry: new Map(), reviewers: [] }).run({
      repoRoot: repo,
      prompt: "read",
      mode: "ask",
      runId: "run-post-created-preamble-failure",
      projectGitInitialization: {
        initialized: true,
        baselineCommitted: true,
        gitignoreSeeded: false,
        headSha: head,
      },
      onRunStart: ({ runId }) => {
        runStarts.push(runId);
        startupOrder.push("onRunStart");
      },
      onEventPersist: (event) => {
        startupOrder.push(`persist:${event.type}`);
        if (event.type === "project.git.initialized") {
          throw new Error("project initialization journal refused");
        }
      },
      onEvent: (event) => published.push(event.type),
    });

    expect(runStarts).toEqual(["run-post-created-preamble-failure"]);
    expect(startupOrder.slice(0, 3)).toEqual([
      "persist:run.created",
      "onRunStart",
      "persist:project.git.initialized",
    ]);
    expect(result.lifecycle).toBe("failed");
    const eventTypes = readRunEvents(result.runDir).map((event) => event.type);
    expect(eventTypes.slice(0, 2)).toEqual(["run.created", "project.git.initialized"]);
    expect(eventTypes.filter((type) => type === "run.failed")).toHaveLength(1);
    expect(eventTypes.filter((type) => type === "run.completed" || type === "run.blocked")).toEqual(
      [],
    );
    expect(published).toContain("run.created");
    expect(published).not.toContain("project.git.initialized");
    expect(published.filter((type) => type === "run.failed")).toHaveLength(1);
  });

  it("does not release an unrelated authority on a caller-supplied run-id collision", async () => {
    const repo = await initRepo();
    const authority = new DelegationBudgetAuthority();
    authority.registerParent("run-collision", new BudgetLedger());
    const orch = new Orchestrator({
      registry: new Map([["deleg", delegatingAdapter("deleg", true)]]),
      reviewers: [],
      delegationBudgetAuthority: authority,
    });

    await expect(
      orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["deleg"],
        attempts: 1,
        runId: "run-collision",
        onEventPersist: (event) => {
          if (event.type === "run.created") throw new Error("event sink failed before announce");
        },
      }),
    ).rejects.toThrow(/event sink failed before announce/);

    expect(authority.hasParent("run-collision")).toBe(true);
    authority.releaseRun("run-collision");
  });

  it("can retry the same run-id after delegated ledger preparation refuses pre-announce", async () => {
    const repo = await initRepo();
    const orch = new Orchestrator({
      registry: new Map([["deleg", delegatingAdapter("deleg", true)]]),
      reviewers: [],
      delegationBudgetAuthority: new DelegationBudgetAuthority(),
    });
    const input = {
      repoRoot: repo,
      prompt: "x",
      mode: "agent" as const,
      harnesses: ["deleg"],
      attempts: 1,
      runId: "run-unadmitted-child",
      delegatedFromRunId: "run-missing-parent",
      delegationAdmissionId: "job-missing",
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(orch.run(input)).rejects.toMatchObject({
        code: "delegation_budget_parent_unavailable",
      });
      const path = new ArtifactStore(repo).runPaths(input.runId).eventsPath;
      expect(lastSeqInFile(path)).toBe(0);
    }
  });

  it("admits an estimated delegated child while the parent unknown-cost unit is live", async () => {
    const repo = await initRepo();
    const authority = new DelegationBudgetAuthority();
    const root = new BudgetLedger({ kind: "finite", maxUsd: 1 });
    const parentLease = root.reserve({
      taskId: "task-parent",
      attemptId: "parent-a01",
      intent: "implement",
      harnessId: "parent",
    });
    expect(parentLease.granted).toBe(true);
    authority.registerParent("run-parent", root);
    authority.noteChildAccepted("run-parent", "job-child");
    const orch = new Orchestrator({
      registry: new Map([
        ["deleg", delegatingAdapter("deleg", true, undefined, false, undefined, 0.2)],
      ]),
      reviewers: [],
      delegationBudgetAuthority: authority,
    });

    const result = await orch.run({
      repoRoot: repo,
      prompt: "child work",
      mode: "agent",
      harnesses: ["deleg"],
      runId: "run-child",
      delegatedFromRunId: "run-parent",
      delegationAdmissionId: "job-child",
      paidBudget: { kind: "finite", maxUsd: 1 },
    });

    expect(
      result.lifecycle,
      JSON.stringify({ facts: result.facts, summary: result.summary, runDir: result.runDir }),
    ).toBe("succeeded");
    expect(result.spendUsd).toBeCloseTo(0.2, 5);
    expect(root.spend()).toBeCloseTo(0.2, 5);
    root.cancel(parentLease.lease!.lease_id);
    authority.beginParentClose("run-parent");
    await expect(authority.waitForChildren("run-parent", 20)).resolves.toBeUndefined();
  });

  it.each([false, true])(
    "passes the resolved budget to the injected belt (cap from settings: %s)",
    async (configured) => {
      const repo = await initRepo();
      await withScopedConfigDir(async (configDir) => {
        if (configured) {
          writeFileSync(
            join(configDir, "config.yaml"),
            "budget:\n  paid_budget_per_run:\n    kind: finite\n    maxUsd: 0.25\n",
          );
        }
        const adapter = delegatingAdapter("deleg", true);
        const run = vi.spyOn(adapter, "run");
        const orch = new Orchestrator({
          registry: new Map([[adapter.id, adapter]]),
          reviewers: [],
          delegationBudgetAuthority: new DelegationBudgetAuthority(),
        });
        await orch.run({
          repoRoot: repo,
          prompt: "do the thing",
          mode: "agent",
          harnesses: ["deleg"],
          delegate: true,
          delegationBelt: belt,
          ...(configured
            ? {}
            : {
                runId: "run-current-delegate",
                parentRunId: "run-prior-thread-turn",
                processingPreference: "standard" as const,
                workspaceKind: "directory" as const,
                scopePaths: ["README.md"],
              }),
        });
        expect(run).toHaveBeenCalledOnce();
        const servers = run.mock.calls[0]![0].extra_mcp_servers;
        expect(servers).toHaveLength(1);
        const env = servers[0]!.env;
        expect(JSON.parse(env.CLAUDEXOR_DELEGATION_BUDGET!)).toEqual(
          configured ? { kind: "finite", maxUsd: 0.25 } : { kind: "unlimited" },
        );
        expect(env.CLAUDEXOR_DELEGATION_DEPTH).toBe("0");
        expect(env.CLAUDEXOR_DELEGATION_REPO_ROOT).toBe(repo);
        if (!configured) {
          // The current run owns the budget even if the thread has an ancestor.
          expect(env.CLAUDEXOR_DELEGATION_PARENT_RUN_ID).toBe("run-current-delegate");
          expect(env.CLAUDEXOR_DELEGATION_PROCESSING_PREFERENCE).toBe("standard");
          expect(env.CLAUDEXOR_DELEGATION_WORKSPACE_KIND).toBe("directory");
          expect(JSON.parse(env.CLAUDEXOR_DELEGATION_SCOPE_PATHS!)).toEqual(["README.md"]);
        }
      });
    },
  );

  it("does NOT inject the belt when delegate is off", async () => {
    const repo = await initRepo();
    let injected: unknown;
    const orch = new Orchestrator({
      registry: new Map([
        ["deleg", delegatingAdapter("deleg", true, (s) => (injected = s.extra_mcp_servers))],
      ]),
      reviewers: [],
      delegationBudgetAuthority: new DelegationBudgetAuthority(),
    });
    await orch.run({ repoRoot: repo, prompt: "x", mode: "agent", harnesses: ["deleg"] });
    expect(injected).toEqual([]);
  });

  it.each([
    {
      id: "fullonly",
      supports: true,
      requiresFull: true,
      descriptor: belt,
      reason: "access_profile_incompatible",
    },
    {
      id: "nocap",
      supports: false,
      requiresFull: false,
      descriptor: belt,
      reason: "manifest_unsupported",
    },
    {
      id: "deleg",
      supports: true,
      requiresFull: false,
      descriptor: null,
      reason: "runtime_unavailable",
    },
  ])(
    "discloses $reason before starting without the delegation belt",
    async ({ id, supports, requiresFull, descriptor, reason }) => {
      const repo = await initRepo();
      const adapter = delegatingAdapter(id, supports, undefined, requiresFull);
      const run = vi.spyOn(adapter, "run");
      const res = await new Orchestrator({
        registry: new Map([[id, adapter]]),
        reviewers: [],
        delegationBudgetAuthority: new DelegationBudgetAuthority(),
      }).run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: [id],
        delegate: true,
        delegationBelt: descriptor,
      });
      expect(res.lifecycle).toBe("succeeded");
      expect(run.mock.calls.map(([s]) => s.extra_mcp_servers)).toEqual([[]]);
      expect(
        readRunEvents(res.runDir).filter(
          (e) => e.type === "delegation.belt.degraded" || e.type === "harness.started",
        ),
      ).toMatchObject([
        {
          type: "delegation.belt.degraded",
          payload: {
            requested: true,
            effective: false,
            reason,
            lanes: [{ harness_id: id, reason }],
          },
        },
        { type: "harness.started", payload: { harness_id: id } },
      ]);
      expect(readRunTelemetry(repo, res).delegation).toMatchObject({
        requested: true,
        effective: false,
        used: false,
        reason,
      });
    },
  );

  it("injects the belt on a full-access-requiring harness WHEN the lane runs at full access", async () => {
    const repo = await initRepo();
    grantFullAccess(repo);
    let injected: unknown;
    const orch = new Orchestrator({
      registry: new Map([
        [
          "fullonly",
          delegatingAdapter("fullonly", true, (s) => (injected = s.extra_mcp_servers), true),
        ],
      ]),
      reviewers: [],
      delegationBudgetAuthority: new DelegationBudgetAuthority(),
    });
    await orch.run({
      repoRoot: repo,
      prompt: "do the thing",
      mode: "agent",
      harnesses: ["fullonly"],
      access: "full",
      delegate: true,
      delegationBelt: belt,
    });
    const list = injected as Array<{ name: string; env: Record<string, string> }>;
    expect(list).toHaveLength(1);
    expect(list[0]!.name).toBe("claudexor");
    expect(JSON.parse(list[0]!.env.CLAUDEXOR_DELEGATION_BUDGET)).toEqual({ kind: "unlimited" });
  });

  it("prioritizes an effective Delegate lane for a single candidate from a mixed pool", async () => {
    const repo = await initRepo();
    let incapableRuns = 0;
    let delegateRuns = 0;
    const orch = new Orchestrator({
      registry: new Map([
        ["nocap", delegatingAdapter("nocap", false, () => (incapableRuns += 1))],
        [
          "deleg",
          delegatingAdapter(
            "deleg",
            true,
            () => {
              delegateRuns += 1;
            },
            false,
            "connected",
          ),
        ],
      ]),
      reviewers: [],
      delegationBudgetAuthority: new DelegationBudgetAuthority(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["nocap", "deleg"],
      n: 1,
      delegate: true,
      delegationBelt: belt,
    });
    expect(res.lifecycle).toBe("succeeded");
    expect(delegateRuns).toBe(1);
    expect(incapableRuns).toBe(0);
    const telemetry = readFileSync(join(res.runDir, "final", "telemetry.yaml"), "utf8");
    expect(telemetry).toContain("reason: delegate_effective_first");
    expect(telemetry).toMatch(/order:\n\s+- deleg\n\s+- nocap/);
  });

  it("persists partially degraded truth after both mixed Delegate lanes actually run", async () => {
    const repo = await initRepo();
    let capableRuns = 0;
    let incapableRuns = 0;
    const orch = new Orchestrator({
      registry: new Map([
        ["nocap", delegatingAdapter("nocap", false, () => (incapableRuns += 1))],
        ["deleg", delegatingAdapter("deleg", true, () => (capableRuns += 1), false, "connected")],
      ]),
      reviewers: [],
      delegationBudgetAuthority: new DelegationBudgetAuthority(),
    });

    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["nocap", "deleg"],
      n: 2,
      delegate: true,
      delegationBelt: belt,
    });

    expect({ capableRuns, incapableRuns }).toEqual({ capableRuns: 1, incapableRuns: 1 });
    const telemetry = new ArtifactStore(repo).readYaml<{
      delegation: { requested: boolean; effective: boolean; used: boolean; reason: string };
      request_requirements: Array<{
        capability: string;
        harness_id: string;
        requested: boolean;
        effective: boolean;
        reason: string;
      }>;
    }>(join(res.runDir, "final", "telemetry.yaml"));
    expect(telemetry?.delegation).toMatchObject({
      requested: true,
      effective: true,
      used: false,
      reason: "partially_degraded",
    });
    expect(
      telemetry?.request_requirements.find(
        (receipt) => receipt.capability === "delegation" && receipt.harness_id === "deleg",
      ),
    ).toMatchObject({ requested: true, effective: true, reason: "effective" });
    expect(
      telemetry?.request_requirements.find(
        (receipt) => receipt.capability === "delegation" && receipt.harness_id === "nocap",
      ),
    ).toMatchObject({ requested: true, effective: false, reason: "manifest_unsupported" });
  });

  it("starts convergence on an effective Delegate lane when a mixed pool also has an incapable lane", async () => {
    const repo = await initRepo();
    let incapableRuns = 0;
    let delegateRuns = 0;
    let injected: unknown;
    const orch = new Orchestrator({
      registry: new Map([
        ["nocap", delegatingAdapter("nocap", false, () => (incapableRuns += 1))],
        [
          "deleg",
          delegatingAdapter(
            "deleg",
            true,
            (spec) => {
              delegateRuns += 1;
              injected = spec.extra_mcp_servers;
            },
            false,
            "connected",
          ),
        ],
      ]),
      reviewers: reviewers(),
      delegationBudgetAuthority: new DelegationBudgetAuthority(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["nocap", "deleg"],
      attempts: 1,
      delegate: true,
      delegationBelt: belt,
    });
    expect(delegateRuns).toBe(1);
    expect(incapableRuns).toBe(0);
    expect(
      (injected as Array<{ env: Record<string, string> }>)[0]!.env
        .CLAUDEXOR_DELEGATION_PARENT_RUN_ID,
    ).toBe(res.runId);
  });

  it("allows the same exact belt operation to recover before Agent finalization", async () => {
    const repo = await initRepo();
    const orch = new Orchestrator({
      registry: new Map([
        [
          "deleg",
          delegatingAdapter("deleg", true, undefined, false, "pending", undefined, ["error", "ok"]),
        ],
      ]),
      reviewers: [],
      delegationBudgetAuthority: new DelegationBudgetAuthority(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["deleg"],
      delegate: true,
      delegationBelt: belt,
    });
    expect(res.lifecycle).toBe("succeeded");
    const telemetry = readRunTelemetry(repo, res);
    expect(telemetry.delegation).toMatchObject({ used: true, reason: "used" });
    expect(telemetry.attempts).toMatchObject([
      {
        attempt_id: "a01",
        harness_id: "deleg",
        unrecovered_tool_errors: 0,
        tool_errors_total: 1,
        tool_errors: [
          {
            kind: "mcp",
            tool: "mcp__claudexor__claudexor_ask",
            summary: "delegated child failed",
            recovered: true,
            tool_use_id: null,
          },
        ],
      },
    ]);
  });

  it.each([
    { lane: "race", failure: "runtime", review: false },
    { lane: "race", failure: "startup", review: false },
    { lane: "race", failure: "runtime", review: true },
    { lane: "convergence", failure: "runtime", review: true },
    { lane: "convergence", failure: "startup", review: true },
  ])(
    "blocks $lane before review after a Delegate $failure failure (panel: $review)",
    async ({ lane, failure, review }) => {
      const repo = await initRepo();
      const runtime = failure === "runtime";
      const adapter = delegatingAdapter(
        "deleg",
        true,
        undefined,
        false,
        runtime ? "pending" : "failed",
        undefined,
        runtime ? ["error"] : [],
      );
      const launches = vi.spyOn(adapter, "run");
      const reviewed: string[] = [];
      const res = await new Orchestrator({
        registry: new Map([[adapter.id, adapter]]),
        reviewers: review
          ? [
              cleanReviewerWithSideEffect("rev-openai", "openai", () => reviewed.push("openai")),
              cleanReviewerWithSideEffect("rev-anthropic", "anthropic", () =>
                reviewed.push("anthropic"),
              ),
            ]
          : [],
        delegationBudgetAuthority: new DelegationBudgetAuthority(),
      }).run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: [adapter.id],
        delegate: true,
        delegationBelt: belt,
        ...(lane === "convergence" ? { attempts: 3 } : {}),
      });
      expect(launches).toHaveBeenCalledOnce();
      expect(reviewed).toEqual([]);
      const types = readRunEvents(res.runDir).map((e) => e.type);
      expect(types.filter((t) => t === "harness.started")).toHaveLength(1);
      expect(types).not.toContain("review.started");
      expect(types).not.toContain("reviewer.started");
      expect(res.lifecycle).toBe("failed");
      expect(res.facts.review_requested).toBe(review);
      expect(readFileSync(join(res.runDir, "attempts/a01/patch.diff"), "utf8")).toContain(
        "+change\n",
      );
      const telemetry = readRunTelemetry(repo, res);
      expect(telemetry.delegation).toMatchObject({
        requested: true,
        effective: true,
        used: runtime,
        reason: runtime ? "used" : "startup_failed",
      });
      expect(telemetry.attempts).toMatchObject([
        { attempt_id: "a01", harness_id: "deleg", outcome: { status: "failed" } },
      ]);
      expect(
        new ArtifactStore(repo).readYaml(join(res.runDir, "final/failure.yaml")),
      ).toMatchObject({
        phase: runtime ? "delegation_runtime" : "delegation_startup",
        category: "harness_error",
        harnessId: "deleg",
        attemptId: "a01",
        rawDetailRef: "attempts/a01/attempt.yaml",
        safeMessage: expect.stringContaining(
          runtime ? "Delegate belt tool failed in deleg" : "Delegate startup failed in deleg",
        ),
      });
      if (lane === "convergence") {
        expect(res.summary).toContain(
          runtime
            ? "convergence cannot review, repair, or continue"
            : "convergence cannot repair or continue",
        );
      }
    },
  );

  it.each([
    { lane: "Delegate race", delegate: true, attempts: undefined },
    { lane: "Delegate convergence", delegate: true, attempts: 2 },
    { lane: "ordinary Agent", delegate: false, attempts: undefined },
  ])(
    "keeps a credential-shaped in-place diff for $lane exactly in saved copies (INV-146)",
    async ({ delegate, attempts }) => {
      const repo = await initRepo();
      const secret = `sk-${"a".repeat(24)}`;
      const adapter = delegatingAdapter(
        "deleg",
        true,
        undefined,
        false,
        delegate ? "pending" : undefined,
        undefined,
        delegate ? ["error"] : [],
        undefined,
        (cwd) => writeFileSync(join(cwd, "LEAK.txt"), `TOKEN=${secret}\n`),
      );
      const orch = new Orchestrator({
        registry: new Map([["deleg", adapter]]),
        reviewers: attempts ? reviewers() : [],
        delegationBudgetAuthority: new DelegationBudgetAuthority(),
      });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["deleg"],
        inPlace: true,
        ...(attempts ? { attempts } : {}),
        ...(delegate ? { delegate: true, delegationBelt: belt } : {}),
      });

      // Nothing is rolled back: the bytes stay exactly where the agent wrote them.
      expect(readFileSync(join(repo, "LEAK.txt"), "utf8")).toBe(`TOKEN=${secret}\n`);
      for (const rel of [
        ["final", "patch.diff"],
        ["attempts", "a01", "patch.diff"],
      ]) {
        const saved = readFileSync(join(res.runDir, ...rel), "utf8");
        expect(saved).toContain(`\n+TOKEN=${secret}\n`);
        expect(saved).not.toContain("[redacted]");
      }
      const workProduct = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
      expect(workProduct).not.toContain("persisted_patch");
      expect(workProduct).not.toContain("capture_refused");
      expect(workProduct).toContain("adopted: true");
      // A real revert anchor exists again (the old quarantine recorded none).
      const anchor = /revert_anchor_id: (sha256:[0-9a-f]{64})/.exec(workProduct)?.[1] ?? "";
      expect(anchor).not.toBe("");
      const attempt = readFileSync(join(res.runDir, "attempts", "a01", "attempt.yaml"), "utf8");
      expect(attempt).not.toContain("secret_like");
      expect(attempt).not.toContain("capture_refusal");
      if (delegate) {
        // The belt failure is still the terminal cause; the secret-like text is not.
        expect(res.lifecycle).toBe("failed");
        expect(workProduct).toContain("apply_state: applied_review_blocked");
        expect(attempt).toMatch(/delegation_belt:\n[\s\S]*tool_evidence: true/);
        expect(attempt).toContain("unrecovered_tool_errors: 1");
        expect(readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8")).toContain(
          "phase: delegation_runtime",
        );
        const events = readRunEvents(res.runDir).map((e) => e.type);
        const emitted = events.indexOf("work_product.emitted");
        expect(emitted).toBeGreaterThanOrEqual(0);
        expect(events.indexOf("run.failed")).toBeGreaterThan(emitted);
      } else {
        expect(res.lifecycle).toBe("succeeded");
        expect(existsSync(join(res.runDir, "final", "failure.yaml"))).toBe(false);
        expect(readFileSync(join(res.runDir, "final", "answer.md"), "utf8")).toContain(
          "Implemented.",
        );
        expect(readFileSync(join(res.runDir, "final", "summary.md"), "utf8")).not.toContain(
          "Secret-like strings",
        );
      }
      // Revert uses the exact private anchor (#535: the turn's object pair) and restores the tree.
      const { revertInPlaceFromAnchor } = await import("@claudexor/delivery");
      const reverted = await revertInPlaceFromAnchor(repo, anchor);
      expect(reverted.reverted).toBe(true);
      expect(existsSync(join(repo, "LEAK.txt"))).toBe(false);
    },
  );

  it.each([false, true])(
    "keeps a binary Agent diff with credential-shaped bytes exactly in its saved patch (inPlace=%s, INV-146)",
    async (inPlace) => {
      const repo = await initRepo();
      const secret = `sk-${"b".repeat(24)}`;
      const bytes = Buffer.concat([Buffer.from([0]), Buffer.from(secret), Buffer.from([0])]);
      const adapter = delegatingAdapter(
        "deleg",
        true,
        undefined,
        false,
        undefined,
        undefined,
        [],
        undefined,
        (cwd) => writeFileSync(join(cwd, "LEAK.bin"), bytes),
      );
      const orch = new Orchestrator({
        registry: new Map([["deleg", adapter]]),
        reviewers: [],
      });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["deleg"],
        inPlace,
      });

      expect(res.lifecycle).toBe("succeeded");
      // In-place bytes stay; an isolated candidate was never applied to the project.
      expect(existsSync(join(repo, "LEAK.bin"))).toBe(inPlace);
      if (inPlace) expect(readFileSync(join(repo, "LEAK.bin")).equals(bytes)).toBe(true);
      for (const rel of [
        ["final", "patch.diff"],
        ["attempts", "a01", "patch.diff"],
      ]) {
        const saved = readFileSync(join(res.runDir, ...rel), "utf8");
        expect(saved).toContain("diff --git a/LEAK.bin b/LEAK.bin");
        expect(saved).toMatch(/^literal \d+$/m);
        expect(saved).not.toContain("payload withheld");
      }
      const workProduct = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
      expect(workProduct).not.toContain("binary_paths");
      expect(workProduct).not.toContain("persisted_patch");
      // Isolated: nothing reached the user's object store. In-place: the bytes
      // are in place, and the post-turn snapshot holds the same bytes as the tree.
      if (!inPlace) expect(gitObjectStoreContains(repo, secret)).toBe(false);
      // The saved patch is the exact, applyable patch.
      const exact = readFileSync(join(res.runDir, "final", "patch.diff"), "utf8");
      const digest = /patch_sha256: (sha256:[0-9a-f]{64})/.exec(workProduct)?.[1] ?? "";
      expect(sha256(exact)).toBe(digest);
      const fresh = reapMk(join(tmpdir(), "claudexor-v4c-exact-apply-"));
      execFileSync("git", ["clone", "-q", repo, fresh]);
      if (inPlace) rmSync(join(fresh, "LEAK.bin"), { force: true });
      execFileSync("git", ["-C", fresh, "apply", "--binary", "-"], { input: exact });
      expect(readFileSync(join(fresh, "LEAK.bin")).equals(bytes)).toBe(true);
    },
  );

  it("keeps staged credential-shaped bytes of a failed in-place Delegate exactly, without a cleanup receipt", async () => {
    const repo = await initRepo();
    const secret = `sk-${"e".repeat(24)}`;
    const adapter = delegatingAdapter(
      "deleg",
      true,
      undefined,
      false,
      "pending",
      undefined,
      ["error"],
      undefined,
      (cwd) => {
        writeFileSync(join(cwd, "LEAK.txt"), `${secret}\n`);
        execFileSync("git", ["-C", cwd, "add", "LEAK.txt"]);
      },
    );
    const orch = new Orchestrator({
      registry: new Map([["deleg", adapter]]),
      reviewers: [],
      delegationBudgetAuthority: new DelegationBudgetAuthority(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["deleg"],
      inPlace: true,
      delegate: true,
      delegationBelt: belt,
    });

    expect(res.lifecycle).toBe("failed");
    // Neither the worktree file nor the agent's index entry is touched.
    expect(readFileSync(join(repo, "LEAK.txt"), "utf8")).toBe(`${secret}\n`);
    expect(execFileSync("git", ["-C", repo, "show", ":LEAK.txt"]).toString()).toBe(`${secret}\n`);
    const workProduct = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
    expect(workProduct).not.toContain("persisted_patch");
    expect(workProduct).toContain("apply_state: applied_review_blocked");
    expect(workProduct).not.toContain("capture_recovery");
    const failure = readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8");
    expect(failure).toContain("phase: delegation_runtime");
    expect(failure).not.toContain("Inspect and clean the state named in the recovery receipt");
    expect(failure).not.toContain("inspect Git index");
    expect(readFileSync(join(res.runDir, "final", "patch.diff"), "utf8")).toContain(
      `\n+${secret}\n`,
    );
  });

  it("keeps a credential-shaped non-Git in-place convergence attempt and saves it exactly", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-secret-nongit-"));
    writeFileSync(join(repo, "README.md"), "# test\n");
    const secret = `sk-${"g".repeat(24)}`;
    const adapter = delegatingAdapter(
      "deleg",
      true,
      undefined,
      false,
      undefined,
      undefined,
      [],
      undefined,
      (cwd) => writeFileSync(join(cwd, "LEAK.txt"), `${secret}\n`),
    );
    const orch = new Orchestrator({
      registry: new Map([["deleg", adapter]]),
      reviewers: reviewers(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["deleg"],
      attempts: 2,
      inPlace: true,
    });

    // No rollback of a non-Git folder either: the file stays, the run converges.
    expect(res.lifecycle).toBe("succeeded");
    expect(readFileSync(join(repo, "LEAK.txt"), "utf8")).toBe(`${secret}\n`);
    expect(existsSync(join(repo, ".git"))).toBe(false);
    const saved = readFileSync(join(res.runDir, "final", "patch.diff"), "utf8");
    expect(saved).toContain(`\n+${secret}\n`);
    const workProduct = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
    expect(workProduct).not.toContain("persisted_patch");
    expect(workProduct).toContain("apply_state: applied");
    expect(workProduct).toContain("revert_anchor_id: null");
    expect(readRunEvents(res.runDir).map((e) => e.payload.phase)).not.toContain(
      "workspace.revert_unavailable",
    );
    expect(readFileSync(join(res.runDir, "final", "answer.md"), "utf8")).toContain("Implemented.");
    expect(res.winner).toBe("a01");
    const packet = readFileSync(
      join(res.runDir, "reviews/a01-reviewers/evidence/DIFF.patch"),
      "utf8",
    );
    expect(packet).toBe(saved);
    expect(readFileSync(join(res.runDir, "attempts/a01/patch.diff"), "utf8")).toBe(saved);
  });

  it("keeps an isolated convergence result with credential-shaped strings exact and applyable", async () => {
    const repo = await initRepo();
    const secret = `sk-${"k".repeat(24)}`;
    const adapter = delegatingAdapter(
      "deleg",
      true,
      undefined,
      false,
      undefined,
      undefined,
      [],
      undefined,
      (cwd) => writeFileSync(join(cwd, "LEAK.txt"), `${secret}\n`),
      `Wrote the value ${secret} to LEAK.txt.`,
    );
    const orch = new Orchestrator({
      registry: new Map([["deleg", adapter]]),
      reviewers: reviewers(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["deleg"],
      attempts: 2,
    });

    expect(res.lifecycle).toBe("succeeded");
    // Isolated: the project is untouched until an explicit Apply.
    expect(existsSync(join(repo, "LEAK.txt"))).toBe(false);
    const workProduct = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
    expect(workProduct).toContain("apply_state: not_applied");
    expect(workProduct).not.toContain("persisted_patch");
    expect(workProduct).not.toContain("secret_like");
    // The answer is kept exactly for a convergence patch result.
    expect(readFileSync(join(res.runDir, "final", "answer.md"), "utf8")).toBe(
      `Wrote the value ${secret} to LEAK.txt.`,
    );
    expect(gitObjectStoreContains(repo, secret)).toBe(false);
    // The envelope is gone; the saved patch is the exact patch its digest names.
    const digest = /patch_sha256: (sha256:[0-9a-f]{64})/.exec(workProduct)?.[1] ?? "";
    const exact = readFileSync(join(res.runDir, "final", "patch.diff"), "utf8");
    expect(sha256(exact)).toBe(digest);
    execFileSync("git", ["-C", repo, "apply", "-"], { input: exact });
    expect(readFileSync(join(repo, "LEAK.txt"), "utf8")).toBe(`${secret}\n`);
  });

  it("keeps a non-Git binary output with credential-shaped bytes as an ordinary change", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-secret-nongit-binary-"));
    writeFileSync(join(repo, "README.md"), "# test\n");
    const secret = `sk-${"i".repeat(24)}`;
    const adapter = delegatingAdapter(
      "deleg",
      true,
      undefined,
      false,
      undefined,
      undefined,
      [],
      undefined,
      (cwd) =>
        writeFileSync(
          join(cwd, "LEAK.bin"),
          Buffer.concat([Buffer.from([0]), Buffer.from(secret), Buffer.from([0])]),
        ),
    );
    const orch = new Orchestrator({
      registry: new Map([["deleg", adapter]]),
      reviewers: reviewers(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["deleg"],
      attempts: 2,
      inPlace: true,
    });

    expect(res.lifecycle).toBe("succeeded");
    expect(existsSync(join(repo, "LEAK.bin"))).toBe(true);
    // A plain diff carries no binary payload: the saved copy is the exact stub.
    expect(readFileSync(join(res.runDir, "final", "patch.diff"), "utf8")).toContain(
      "Binary files a/LEAK.bin and b/LEAK.bin differ",
    );
    const workProduct = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
    expect(workProduct).not.toContain("binary_paths");
    expect(workProduct).not.toContain("capture_refused");
  });

  it("names an uncapturable non-Git output as a capture refusal, not a secret refusal", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-secret-nongit-unreadable-"));
    writeFileSync(join(repo, "README.md"), "# test\n");
    const secret = `sk-${"j".repeat(24)}`;
    const adapter = delegatingAdapter(
      "deleg",
      true,
      undefined,
      false,
      undefined,
      undefined,
      [],
      undefined,
      (cwd) => {
        const leak = join(cwd, "LEAK.bin");
        writeFileSync(leak, Buffer.concat([Buffer.from([0]), Buffer.from(secret)]));
        chmodSync(leak, 0o000);
      },
    );
    const orch = new Orchestrator({
      registry: new Map([["deleg", adapter]]),
      reviewers: reviewers(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["deleg"],
      attempts: 2,
      inPlace: true,
    });

    // `diff` could not read the file, so nothing was captured: an honest
    // workspace-phase failure. The answer is still on the attempt record.
    expect(res.lifecycle).toBe("failed");
    expect(existsSync(join(res.runDir, "final", "patch.diff"))).toBe(false);
    expect(existsSync(join(res.runDir, "attempts", "a01", "patch.diff"))).toBe(false);
    const workProduct = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
    expect(workProduct).toContain("capture_refused: true");
    expect(workProduct).toContain("capture_recovery: manual_cleanup");
    expect(workProduct).not.toContain("secret_");
    const failure = readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8");
    expect(failure).toContain("phase: workspace");
    expect(failure.replace(/\s+/g, " ")).toContain(
      "The changes could not be captured exactly: the capture failed.",
    );
    expect(readFileSync(join(res.runDir, "attempts", "a01", "attempt.yaml"), "utf8")).toContain(
      "capture_refusal:",
    );
    expect(treeContainsBytes(res.runDir, secret)).toBe(false);
    chmodSync(join(repo, "LEAK.bin"), 0o600);
  });

  it.each(["replace", "delete"] as const)(
    "keeps a binary patch whose reverse payload holds credential-shaped bytes (%s) exactly (INV-146)",
    async (operation) => {
      const repo = await initRepo();
      const secret = `sk-${"c".repeat(24)}`;
      const path = join(repo, "BASE.bin");
      const before = Buffer.concat([Buffer.from([0]), Buffer.from(secret)]);
      const after = Buffer.from([0, 1, 2, 3]);
      writeFileSync(path, before);
      await commitFixture(repo, "BASE.bin", "binary base");
      const adapter = delegatingAdapter(
        "deleg",
        true,
        undefined,
        false,
        undefined,
        undefined,
        [],
        undefined,
        (cwd) => {
          const candidate = join(cwd, "BASE.bin");
          if (operation === "delete") unlinkSync(candidate);
          else writeFileSync(candidate, after);
        },
      );
      const orch = new Orchestrator({ registry: new Map([["deleg", adapter]]), reviewers: [] });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["deleg"],
      });

      // The saved copy is the exact binary patch, payload included.
      expect(res.lifecycle).toBe("succeeded");
      for (const rel of [
        ["final", "patch.diff"],
        ["attempts", "a01", "patch.diff"],
      ]) {
        const saved = readFileSync(join(res.runDir, ...rel), "utf8");
        expect(saved).toMatch(/^(?:literal|delta) \d+$/m);
        expect(saved).not.toContain("payload withheld");
        // Do not let Git resolve a missing reverse payload from the original object store.
        const fresh = reapMk(join(tmpdir(), "claudexor-reverse-"));
        execFileSync("git", ["-C", fresh, "init", "-q"]);
        const restored = join(fresh, "BASE.bin");
        if (operation === "replace") writeFileSync(restored, after);
        const applied = await runCapture("git", ["-C", fresh, "apply", "--binary", "-R", "-"], {
          input: saved,
        });
        expect(applied.code, applied.stderr).toBe(0);
        expect(readFileSync(restored)).toEqual(before);
      }
      expect(readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8")).not.toContain(
        "binary_paths",
      );
    },
  );

  it.each(["owned artifact", "ignored markdown link"] as const)(
    "saves a credential-shaped raster from an %s like any other image (INV-146)",
    async (source) => {
      const repo = await initRepo();
      grantFullAccess(repo);
      if (source === "ignored markdown link") {
        writeFileSync(join(repo, ".gitignore"), "preview.png\n");
        await commitFixture(repo, ".gitignore", "ignore preview");
      }
      const secret = `sk-${"h".repeat(24)}`;
      const bytes = Buffer.concat([Buffer.from([0]), Buffer.from(secret)]);
      const cleanBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      let imagePath = "";
      let cleanPath = "";
      const adapter = delegatingAdapter(
        "deleg",
        true,
        undefined,
        false,
        undefined,
        undefined,
        [],
        undefined,
        (cwd, spec) => {
          const ownedRoot = spec.browser?.output_dir;
          if (source === "owned artifact" && !ownedRoot) throw new Error("missing browser output");
          const path =
            source === "owned artifact" ? join(ownedRoot!, "shot.png") : join(cwd, "preview.png");
          imagePath = relative(cwd, path).replaceAll("\\", "/");
          mkdirSync(join(path, ".."), { recursive: true });
          writeFileSync(path, bytes);
          if (ownedRoot) {
            const clean = join(ownedRoot, "clean.png");
            cleanPath = relative(cwd, clean).replaceAll("\\", "/");
            mkdirSync(join(clean, ".."), { recursive: true });
            writeFileSync(clean, cleanBytes);
          }
        },
        source === "ignored markdown link" ? "![preview](preview.png)" : "Implemented.",
      );
      const orch = new Orchestrator({ registry: new Map([["deleg", adapter]]), reviewers: [] });
      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["deleg"],
        access: "full",
        browser: true,
      });

      expect(res.lifecycle).toBe("succeeded");
      expect(existsSync(join(res.runDir, "final", "failure.yaml"))).toBe(false);
      expect(existsSync(join(res.runDir, "final", "answer.md"))).toBe(true);
      const root = join(res.runDir, "attempts/a01");
      expect(readFileSync(join(root, "attempt.yaml"), "utf8")).not.toContain("media_withheld");
      const produced = new ArtifactStore(repo).readYaml<{ produced_files: string[] }>(
        join(root, "attempt.yaml"),
      )?.produced_files;
      expect(imagePath.endsWith(source === "owned artifact" ? "shot.png" : "preview.png")).toBe(
        true,
      );
      expect(produced).toContain(imagePath);
      expect(readFileSync(join(root, "produced", imagePath))).toEqual(bytes);
      if (source === "owned artifact") {
        expect(produced).toContain(cleanPath);
        expect(readFileSync(join(root, "produced", cleanPath))).toEqual(cleanBytes);
      }
    },
  );

  it("skips an unreadable raster without failing the run or disclosing a secret risk", async () => {
    const repo = await initRepo();
    writeFileSync(join(repo, ".gitignore"), "unreadable.png\n");
    await commitFixture(repo, ".gitignore", "ignore unreadable preview");
    const adapter = delegatingAdapter(
      "deleg",
      true,
      undefined,
      false,
      undefined,
      undefined,
      [],
      undefined,
      (cwd) => {
        const path = join(cwd, "unreadable.png");
        writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        chmodSync(path, 0o000);
      },
      "![preview](unreadable.png)",
    );
    const orch = new Orchestrator({ registry: new Map([["deleg", adapter]]), reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["deleg"],
    });

    expect(res.lifecycle).toBe("succeeded");
    const attempt = readFileSync(join(res.runDir, "attempts", "a01", "attempt.yaml"), "utf8");
    expect(attempt).not.toContain("secret_like");
    expect(attempt).not.toContain("capture_refusal");
    expect(existsSync(join(res.runDir, "final", "failure.yaml"))).toBe(false);
    expect(existsSync(join(res.runDir, "attempts", "a01", "produced"))).toBe(false);
    expect(readFileSync(join(res.runDir, "final", "answer.md"), "utf8")).toContain(
      "![preview](unreadable.png)",
    );
  });

  it.each(["oversized", "unreadable"] as const)(
    "treats an %s in-place raster as an unsaved image or an honest capture failure, never a secret refusal",
    async (state) => {
      const repo = reapMk(join(tmpdir(), `claudexor-raster-${state}-`));
      writeFileSync(join(repo, "README.md"), "# test\n");
      grantFullAccess(repo);
      let raster: string | null = null;
      let expected = "";
      const adapter = delegatingAdapter(
        "raster",
        true,
        undefined,
        false,
        undefined,
        undefined,
        [],
        undefined,
        (cwd, spec) => {
          if (!spec.browser?.output_dir) throw new Error("missing browser output");
          const output = join(spec.browser.output_dir, "preview.png");
          raster = output;
          expected = relative(cwd, output).replaceAll("\\", "/");
          mkdirSync(join(output, ".."), { recursive: true });
          writeFileSync(
            output,
            state === "oversized"
              ? Buffer.alloc(16 * 1024 * 1024 + 1)
              : Buffer.from([0x89, 0x50, 0x4e, 0x47]),
          );
          if (state === "unreadable") chmodSync(output, 0o000);
          writeFileSync(join(cwd, "CHANGED.txt"), "change\n");
        },
      );
      const orch = new Orchestrator({
        registry: new Map([["raster", adapter]]),
        reviewers: reviewers(),
      });

      const res = await orch.run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: ["raster"],
        attempts: 2,
        inPlace: true,
        access: "full",
        browser: true,
      });

      // Either way the agent's text change is still in the folder.
      expect(readFileSync(join(repo, "CHANGED.txt"), "utf8")).toBe("change\n");
      const workProduct = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
      const surface = [
        res.summary,
        readFileSync(join(res.runDir, "final", "summary.md"), "utf8"),
        readFileSync(join(res.runDir, "attempts", "a01", "attempt.yaml"), "utf8"),
        workProduct,
      ].join("\n");
      expect(surface).not.toContain("could not be proven secret-safe");
      expect(surface).not.toContain("contains secret-like token");
      if (state === "oversized") {
        // The text change is a normal reviewed result; only the image is unsaved.
        expect(res.lifecycle).toBe("succeeded");
        expect(readFileSync(join(res.runDir, "final", "patch.diff"), "utf8")).toContain(
          "CHANGED.txt",
        );
        // An image over the byte cap is not copied into produced/, and the
        // omission is recorded with its size and reason (by size, not content).
        expect(workProduct).not.toContain("media_withheld");
        expect(expected).toMatch(/preview\.png$/);
        expect(
          new ArtifactStore(repo).readYaml(join(res.runDir, "final/work_product.yaml")),
        ).toMatchObject({
          meta: {
            produced_omitted: [
              { path: expected, reason: "over_file_cap", bytes: 16 * 1024 * 1024 + 1 },
            ],
          },
        });
        expect(existsSync(join(res.runDir, "attempts/a01/produced", expected))).toBe(false);
        expect(surface).toContain("- Files not saved: 1 (");
        expect(workProduct).not.toContain("capture_refused");
        expect(workProduct).not.toContain("persisted_patch");
        expect(existsSync(join(res.runDir, "final", "failure.yaml"))).toBe(false);
      } else {
        // A non-Git capture runs `diff` over the whole folder; a file it cannot
        // read means the capture itself is incomplete. That stays a refusal under
        // its honest name and phase, with nothing rolled back.
        expect(res.lifecycle).toBe("failed");
        expect(existsSync(join(res.runDir, "final", "patch.diff"))).toBe(false);
        expect(workProduct).toContain("capture_refused: true");
        expect(workProduct).toContain("capture_recovery: manual_cleanup");
        expect(workProduct.replace(/\s+/g, " ")).toContain(
          "The changes could not be captured exactly: the capture failed.",
        );
        expect(workProduct).not.toContain("later user edits");
        expect(readFileSync(join(res.runDir, "final", "failure.yaml"), "utf8")).toContain(
          "phase: workspace",
        );
      }
      if (state === "unreadable" && raster && existsSync(raster)) chmodSync(raster, 0o600);
    },
  );

  function reviewedPatch(res: OrchestratorResult, harnessId: string) {
    const attempt = res.candidates.find((c) => c.harnessId === harnessId);
    expect(attempt, harnessId).toBeDefined();
    const id = attempt!.attemptId;
    const patch = readFileSync(join(res.runDir, "attempts", id, "patch.diff"), "utf8");
    expect(existsSync(join(res.runDir, "reviews", `${id}.yaml`))).toBe(true);
    const packet = join(res.runDir, "reviews", `${id}-reviewers`, "evidence/DIFF.patch");
    expect(existsSync(packet)).toBe(true);
    expect(readFileSync(packet, "utf8")).toBe(patch);
    return { id, patch };
  }

  it("reviews a candidate with credential-shaped strings on its exact patch in a best-of race (INV-146)", async () => {
    const repo = await initRepo();
    const secret = `sk-${"q".repeat(24)}`;
    const leaky = delegatingAdapter(
      "leaky",
      true,
      undefined,
      false,
      undefined,
      undefined,
      [],
      undefined,
      (cwd) => writeFileSync(join(cwd, "LEAK.txt"), `${secret}\n`),
    );
    const clean = delegatingAdapter(
      "clean",
      true,
      undefined,
      false,
      undefined,
      undefined,
      [],
      undefined,
      (cwd) => writeFileSync(join(cwd, "CLEAN.txt"), "clean candidate\n"),
    );
    const orch = new Orchestrator({
      registry: new Map([
        ["leaky", leaky],
        ["clean", clean],
      ]),
      reviewers: reviewers(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["leaky", "clean"],
      n: 2,
    });

    expect(res.lifecycle).toBe("succeeded");
    expect(res.winner).not.toBeNull();
    expect(res.candidates.map((c) => c.attemptId)).toContain(res.winner);
    const leaked = reviewedPatch(res, "leaky");
    const other = reviewedPatch(res, "clean");
    expect(leaked.patch).toContain("+++ b/LEAK.txt");
    expect(leaked.patch).toContain(`\n+${secret}\n`);
    expect(leaked.patch).not.toContain("[redacted]");
    expect(other.patch).toContain("+++ b/CLEAN.txt");
    const reviews = join(res.runDir, "reviews");
    for (const path of readdirSync(reviews, { encoding: "utf8", recursive: true })) {
      if (!path.endsWith("DIFF.patch")) continue;
      const packet = readFileSync(join(reviews, path), "utf8");
      if (packet.includes("LEAK.txt")) expect(packet).toBe(leaked.patch);
    }
    expect(gitObjectStoreContains(repo, secret)).toBe(false);
    const finalPatch = readFileSync(join(res.runDir, "final", "patch.diff"), "utf8");
    expect(finalPatch).toBe(res.winner === leaked.id ? leaked.patch : other.patch);
  });

  it("lets a best-of race whose every candidate holds credential-shaped strings pick a winner", async () => {
    const repo = await initRepo();
    const secret = `sk-${"s".repeat(24)}`;
    const leaky = (id: string) =>
      delegatingAdapter(id, true, undefined, false, undefined, undefined, [], undefined, (cwd) =>
        writeFileSync(join(cwd, `${id}.txt`), `${secret}\n`),
      );
    const orch = new Orchestrator({
      registry: new Map([
        ["leaky-a", leaky("leaky-a")],
        ["leaky-b", leaky("leaky-b")],
      ]),
      reviewers: reviewers(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["leaky-a", "leaky-b"],
      n: 2,
    });

    expect(res.lifecycle).toBe("succeeded");
    for (const id of ["leaky-a", "leaky-b"]) {
      const { patch } = reviewedPatch(res, id);
      expect(patch).toContain(`+++ b/${id}.txt`);
      expect(patch).toContain(`\n+${secret}\n`);
    }
    expect(res.winner).not.toBeNull();
    expect(res.candidates.map((c) => c.attemptId)).toContain(res.winner);
    expect(existsSync(join(res.runDir, "final", "failure.yaml"))).toBe(false);
    const finalPatch = readFileSync(join(res.runDir, "final", "patch.diff"), "utf8");
    expect(finalPatch).toContain(`\n+${secret}\n`);
    expect(finalPatch).toBe(
      readFileSync(join(res.runDir, "attempts", res.winner!, "patch.diff"), "utf8"),
    );
    const workProduct = readFileSync(join(res.runDir, "final", "work_product.yaml"), "utf8");
    expect(workProduct).not.toContain("persisted_patch");
    expect(workProduct).not.toContain("exact_patch_object");
    expect(gitObjectStoreContains(repo, secret)).toBe(false);
  });

  it("keeps harness commits inside the disposable candidate clone", async () => {
    const repo = await initRepo();
    const secret = `sk-${"d".repeat(24)}`;
    const adapter = delegatingAdapter(
      "deleg",
      true,
      undefined,
      false,
      undefined,
      undefined,
      [],
      undefined,
      (cwd) => {
        expect(execFileSync("git", ["-C", cwd, "remote"]).toString()).toBe("");
        writeFileSync(join(cwd, "LEAK.txt"), `${secret}\n`);
        execFileSync("git", ["-C", cwd, "add", "LEAK.txt"]);
        execFileSync("git", [
          "-C",
          cwd,
          "-c",
          "user.email=t@t.dev",
          "-c",
          "user.name=Test",
          "commit",
          "-m",
          "candidate",
        ]);
      },
    );
    const orch = new Orchestrator({ registry: new Map([["deleg", adapter]]), reviewers: [] });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["deleg"],
    });

    // The candidate is kept (its exact patch survives in the run), yet the
    // user's repository gains no object and no ref from a commit the harness
    // made inside its clone.
    expect(res.lifecycle).toBe("succeeded");
    expect(readFileSync(join(res.runDir, "final", "patch.diff"), "utf8")).toContain(secret);
    expect(existsSync(join(repo, "LEAK.txt"))).toBe(false);
    expect(
      execFileSync("git", ["-C", repo, "log", "--all", "--format=%s"], { encoding: "utf8" }),
    ).not.toContain("candidate");
    expect(gitObjectStoreContains(repo, secret)).toBe(false);
  });

  it.each(["create", "convergence"])(
    "keeps applied work revertible after a Delegate failure (%s)",
    async (strategy) => {
      const repo = await initRepo();
      const adapter = delegatingAdapter("deleg", true, undefined, false, "pending", undefined, [
        "error",
      ]);
      const run = vi.spyOn(adapter, "run");
      const result = await new Orchestrator({
        registry: new Map([[adapter.id, adapter]]),
        reviewers: strategy === "create" ? [] : reviewers(),
        delegationBudgetAuthority: new DelegationBudgetAuthority(),
      }).run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: [adapter.id],
        inPlace: true,
        delegate: true,
        delegationBelt: belt,
        ...(strategy === "create" ? { create: true } : { attempts: 3 }),
      });
      expect(result.lifecycle).toBe("failed");
      expect(run).toHaveBeenCalledOnce();
      expect(readFileSync(join(repo, "CHANGED.txt"), "utf8")).toBe("change\n");
      const { kind, meta } = WorkProduct.parse(
        new ArtifactStore(repo).readYaml(join(result.runDir, "final/work_product.yaml")),
      );
      expect(kind).toBe(strategy === "create" ? "new_repo" : "patch");
      expect(meta).toMatchObject({ adopted: true, apply_state: "applied_review_blocked" });
      if (strategy === "convergence") expect(meta.attempts).toBe(1);
      const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
      expect(meta.pre_turn_sha).toEqual(expect.stringMatching(objectId));
      expect(meta.post_turn_sha).toEqual(expect.stringMatching(objectId));
      expect(meta.post_turn_sha).not.toBe(meta.pre_turn_sha);
      const types = readRunEvents(result.runDir).map((e) => e.type);
      const emitted = types.indexOf("work_product.emitted");
      expect(emitted).toBeGreaterThanOrEqual(0);
      expect(types.indexOf("run.failed")).toBeGreaterThan(emitted);
      expect(meta.revert_anchor_id).toEqual(expect.stringMatching(/^sha256:[0-9a-f]{64}$/));
      const { revertInPlaceFromAnchor } = await import("@claudexor/delivery");
      expect(await revertInPlaceFromAnchor(repo, String(meta.revert_anchor_id))).toMatchObject({
        reverted: true,
      });
      expect(existsSync(join(repo, "CHANGED.txt"))).toBe(false);
    },
  );

  it("lets cancellation win when it arrives while a belt failure is finalizing", async () => {
    const repo = await initRepo();
    const abort = new AbortController();
    const orch = new Orchestrator({
      registry: new Map([
        [
          "deleg",
          delegatingAdapter("deleg", true, undefined, false, "pending", undefined, ["error"], () =>
            abort.abort("wall_clock_exceeded"),
          ),
        ],
      ]),
      reviewers: reviewers(),
      delegationBudgetAuthority: new DelegationBudgetAuthority(),
    });
    const res = await orch.run({
      repoRoot: repo,
      prompt: "x",
      mode: "agent",
      harnesses: ["deleg"],
      attempts: 3,
      delegate: true,
      delegationBelt: belt,
      signal: abort.signal,
    });
    expect(res.lifecycle).toBe("cancelled");
    expect(res.facts.reason).toBe("wall_clock_exceeded");
    expect(readFileSync(join(res.runDir, "events.jsonl"), "utf8")).not.toContain(
      '"phase":"delegation_runtime"',
    );
  });

  it.each([
    { failure: "runtime", sibling: "healthy" },
    { failure: "runtime", sibling: "leaky" },
    { failure: "startup", sibling: "ready" },
  ])(
    "blocks a mixed race on Delegate $failure failure even after $sibling succeeded",
    async ({ failure, sibling }) => {
      const repo = await initRepo();
      const runtime = failure === "runtime";
      const failed = delegatingAdapter(
        "failed",
        true,
        undefined,
        false,
        runtime ? "pending" : "failed",
        undefined,
        runtime ? ["error"] : [],
      );
      const secret = `sk-${"t".repeat(24)}`;
      const healthy = delegatingAdapter(
        sibling,
        true,
        undefined,
        false,
        "connected",
        undefined,
        [],
        undefined,
        sibling === "leaky"
          ? (cwd) => writeFileSync(join(cwd, "LEAK.txt"), `${secret}\n`)
          : undefined,
      );
      const rejected = vi.spyOn(failed, "run");
      const accepted = vi.spyOn(healthy, "run");
      const res = await new Orchestrator({
        registry: new Map([
          [failed.id, failed],
          [healthy.id, healthy],
        ]),
        reviewers: [],
        delegationBudgetAuthority: new DelegationBudgetAuthority(),
      }).run({
        repoRoot: repo,
        prompt: "x",
        mode: "agent",
        harnesses: [failed.id, healthy.id],
        n: 2,
        delegate: true,
        delegationBelt: belt,
      });
      expect(rejected).toHaveBeenCalledOnce();
      expect(accepted).toHaveBeenCalledOnce();
      expect(res.lifecycle).toBe("failed");
      expect(res.winner).toBeNull();
      const telemetry = readRunTelemetry(repo, res);
      const other = telemetry.attempts.find((a) => a.harness_id === sibling);
      expect(other?.outcome.status).toBe("success");
      expect(telemetry.attempts.find((a) => a.harness_id === "failed")?.outcome.status).toBe(
        "failed",
      );
      expect(telemetry.delegation?.reason).toBe(runtime ? "used" : "startup_failed");
      expect(
        new ArtifactStore(repo).readYaml(join(res.runDir, "final/failure.yaml")),
      ).toMatchObject({
        harnessId: "failed",
        phase: runtime ? "delegation_runtime" : "delegation_startup",
      });
      if (sibling === "leaky") {
        const patch = readFileSync(
          join(res.runDir, "attempts", other!.attempt_id, "patch.diff"),
          "utf8",
        );
        expect(patch).toContain("+++ b/LEAK.txt");
        expect(patch).toContain(`\n+${secret}\n`);
      }
    },
  );
});

describe("frozen-plan brief delivery (INV-081)", () => {
  const strategies = ["race", "convergence"] as const;
  async function runWithPlan(
    strategy: (typeof strategies)[number],
    planRef: NonNullable<RunInput["planRef"]>,
  ) {
    const repo = await initRepo();
    const author = createFakeHarness("fake-success");
    const calls = vi.spyOn(author, "run");
    const onRunStart = vi.fn();
    const onEvent = vi.fn();
    const runId = `run-brief-${strategy}`;
    const runDir = new ArtifactStore(repo).runPaths(runId).root;
    const result = new Orchestrator({ registry: new Map([[author.id, author]]) }).run({
      repoRoot: repo,
      runId,
      prompt: "implement it",
      mode: "agent",
      harnesses: [author.id],
      ...(strategy === "race" ? { n: 1 } : { attempts: 2 }),
      review: false,
      planRef,
      onRunStart,
      onEvent,
    });
    return { result, runDir, calls, onRunStart, onEvent };
  }

  it.each(strategies)(
    "[INV-081:plan-brief-materialized] delivers the verified file to the %s executor",
    async (strategy) => {
      const dir = reapMk(join(tmpdir(), "claudexor-planbrief-"));
      const planText = "# Plan\n\n1. do the thing\n";
      const path = join(dir, "final-plan.md");
      writeFileSync(path, planText);
      const digest = createHash("sha256").update(planText).digest("hex");
      const run = await runWithPlan(strategy, { runId: "run-plan", path, sha256: digest });
      const result = await run.result;
      expect(result.lifecycle).toBe("succeeded");
      expect(run.calls).toHaveBeenCalledOnce();
      const [spec] = run.calls.mock.calls[0]!;
      const brief = join(result.runDir, "context", "PLAN.md");
      expect(readFileSync(brief, "utf8")).toBe(planText);
      expect(spec.prompt).toContain("implement it");
      expect(spec.prompt).toContain(`The approved plan is at: ${brief}`);
      expect(spec.prompt).not.toContain("do the thing");
      expect(
        readRunEvents(result.runDir)
          .filter((e) => e.type === "plan.brief.materialized")
          .map((e) => e.payload),
      ).toEqual([{ plan_run_id: "run-plan", sha256: digest, path: "context/PLAN.md" }]);
    },
  );

  async function expectPlanRefusal(
    run: Awaited<ReturnType<typeof runWithPlan>>,
    reason: string | RegExp,
  ) {
    await expect(run.result).rejects.toThrow(reason);
    expect(run.calls).not.toHaveBeenCalled();
    expect(run.onRunStart).not.toHaveBeenCalled();
    expect(run.onEvent).not.toHaveBeenCalled();
    expect(existsSync(run.runDir)).toBe(false);
  }

  it.each(strategies)(
    "[INV-081:plan-missing] an unreadable plan stops %s before any launch",
    async (strategy) => {
      const path = join(reapMk(join(tmpdir(), "claudexor-planbrief-")), "no-such-plan.md");
      const run = await runWithPlan(strategy, { runId: "run-plan", path, sha256: "c".repeat(64) });
      await expectPlanRefusal(
        run,
        `implement plan: the frozen plan at ${path} is missing or unreadable`,
      );
    },
  );

  it.each(strategies)(
    "[INV-081:plan-hash-mismatch] a plan changed after freeze stops %s before any launch",
    async (strategy) => {
      const path = join(reapMk(join(tmpdir(), "claudexor-planbrief-")), "final-plan.md");
      writeFileSync(path, "# Plan (original)\n");
      const frozen = createHash("sha256").update(readFileSync(path)).digest("hex");
      writeFileSync(path, "# Plan (tampered after freeze)\n");
      const run = await runWithPlan(strategy, { runId: "run-plan", path, sha256: frozen });
      await expectPlanRefusal(run, /plan hash mismatch .*the plan was modified after freeze/);
    },
  );

  it.each([
    ["race", false],
    ["convergence", true],
  ] as const)(
    "a quota snapshot preflight failure leaves no announced/orphaned %s plan run",
    async (_strategy, untilClean) => {
      const repo = await initRepo();
      const planPath = join(repo, "approved-plan.md");
      const planText = "# Approved plan\n\n1. implement safely\n";
      writeFileSync(planPath, planText);
      const runId = `run-quota-preflight-${untilClean ? "convergence" : "race"}`;
      let announced: { runId: string } | null = null;
      const orch = new Orchestrator({
        registry: new Map(),
        quotaSnapshots: () => {
          throw new Error("quota snapshot boom");
        },
      });

      await expect(
        orch.run({
          repoRoot: repo,
          prompt: "implement the approved plan",
          mode: "agent",
          runId,
          untilClean,
          planRef: {
            runId: "run-approved-plan",
            path: planPath,
            sha256: sha256(planText).replace(/^sha256:/, ""),
          },
          onRunStart: (info) => {
            announced = info;
          },
        }),
      ).rejects.toThrow("quota snapshot boom");

      expect(announced).toBeNull();
      expect(existsSync(new ArtifactStore(repo).runPaths(runId).root)).toBe(false);
    },
  );
});
