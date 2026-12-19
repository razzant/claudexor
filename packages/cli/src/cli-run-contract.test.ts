import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { runCaptureRaw, type CaptureResult } from "@claudexor/core";
import {
  RunFailure,
  RunTelemetry,
  SCHEMA_VERSION,
  TaskContract,
  makeOutcomeFacts,
  requiredActionsFor,
  validateRunFactsInvariants,
} from "@claudexor/schema";

const require = createRequire(import.meta.url);
const tsxLoader = pathToFileURL(require.resolve("tsx")).href;
const cliSource = fileURLToPath(new URL("./cli.ts", import.meta.url));
const tempRoots: string[] = [];
const cliTimeoutMs = 30_000;
// The longest cases run five children serially. Leave time to report the last child's stop.
vi.setConfig({ testTimeout: 5 * cliTimeoutMs + 30_000 });

function checkedCliResult(
  args: string[],
  result: CaptureResult,
  elapsedMs: number,
  pid: number | undefined,
  directExit: string,
) {
  if (result.termination || result.drain || elapsedMs >= cliTimeoutMs) {
    const stop = result.termination;
    const outcome = stop?.status === "unconfirmed" ? stop.reason : stop?.proof;
    const drain = outcome === "direct_child_alive" ? "abandoned" : (result.drain ?? "complete");
    throw new Error(
      [
        `claudexor ${args.join(" ")} exceeded ${cliTimeoutMs}ms (elapsed ${Math.round(elapsedMs)}ms)`,
        `pid=${pid} direct exit=${directExit} drain=${drain} stop=${outcome ?? "none"}`,
        `stdout tail: ${result.stdout.slice(-2048)}`,
        `stderr tail: ${result.stderr.slice(-2048)}`,
      ].join("\n"),
    );
  }
  return result;
}

async function runCli(args: string[], cwd = process.cwd(), config?: string) {
  let pid: number | undefined;
  let directExit = "not observed";
  const started = performance.now();
  const argv = ["--import", tsxLoader, cliSource, ...args];
  const result = await runCaptureRaw(process.execPath, argv, {
    cwd,
    env: config ? { CLAUDEXOR_CONFIG_DIR: config } : {},
    timeoutMs: cliTimeoutMs,
    cancelDeadlineMs: 2_000,
    exitDrainMs: 500,
    exitDrainMaxMs: 2_000,
    onCaptured: (childPid) => {
      pid = childPid;
    },
    onExit: (code, signal) => {
      directExit = `code=${code} signal=${signal}`;
    },
  });
  return checkedCliResult(args, result, performance.now() - started, pid, directExit);
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

describe("run-command pre-daemon machine contract", () => {
  it("rejects a late successful exit even when its JSON is complete", () => {
    const result: CaptureResult = { code: 0, signal: null, stdout: "{}\n", stderr: "" };
    const read = () => checkedCliResult(["inspect"], result, cliTimeoutMs, 7, "code=0 signal=null");
    expect(read).toThrow(/inspect exceeded.*\n.*direct exit=code=0 signal=null/);
  });

  it("renders missing prompts for all five run verbs as exactly one NDJSON failure", async () => {
    for (const verb of ["agent", "ask", "best-of", "plan", "create"]) {
      const result = await runCli([verb, "--json-stream"]);
      expect(result.code, `${verb}: ${result.stderr}`).toBe(2);
      expect(result.stderr, verb).toBe("");
      expect(result.stdout.endsWith("\n"), verb).toBe(true);
      const lines = result.stdout.split("\n");
      expect(lines, verb).toHaveLength(2);
      expect(lines[1], verb).toBe("");
      expect(JSON.parse(lines[0] ?? "{}"), verb).toEqual({
        ok: false,
        exitCode: 2,
        code: "invalid_argument",
        message: "claudexor: missing prompt",
        error: "claudexor: missing prompt",
      });
    }
  });

  it("refuses conflicting output flags for runs-wait", async () => {
    const result = await runCli([
      "runs-wait",
      "--targets-json",
      '[{"runId":"r"}]',
      "--json",
      "--json-stream",
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      exitCode: 2,
      code: "invalid_argument",
      message: expect.stringMatching(/--json\b.*--json-stream\b.*pass one/),
    });
  });

  it("advertises only mode-applicable controls in dedicated Ask/Plan help", async () => {
    const cases = [
      {
        verb: "ask",
        present: ["--deep-scan", "--n", "--output-schema", "--attach"],
        absent: [
          "--attempts",
          "--council",
          "--test",
          "--in-place",
          "--reviewer-panel",
          "--reviewer-panel-json",
        ],
      },
      {
        verb: "plan",
        present: ["--council", "--n", "--attach"],
        absent: [
          "--attempts",
          "--deep-scan",
          "--synthesis",
          "--test",
          "--allow-protected-path",
          "--deny-path",
          "--output-schema",
          "--reviewer-panel",
          "--reviewer-panel-json",
          "--reviewer-model",
          "--reviewer-effort",
          "--in-place",
        ],
      },
    ];
    for (const fixture of cases) {
      const result = await runCli([fixture.verb, "--help"]);
      expect(result.code, `${fixture.verb}: ${result.stderr}`).toBe(0);
      expect(result.stderr, fixture.verb).toBe("");
      const lines = result.stdout.split("\n");
      const heading = lines.indexOf("Flags:");
      expect(heading, fixture.verb).toBeGreaterThan(-1);
      const flags = lines.slice(heading + 1).map((line) => line.trim().split(/\s+/)[0]);
      for (const flag of fixture.present) expect(flags, fixture.verb).toContain(flag);
      for (const flag of fixture.absent) expect(result.stdout, fixture.verb).not.toContain(flag);
    }
  });

  it("rejects Agent controls before daemon startup on agent --mode plan", async () => {
    const result = await runCli([
      "agent",
      "plan it",
      "--mode",
      "plan",
      "--reviewer-model",
      "openai=gpt-test",
      "--json",
    ]);
    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      exitCode: 2,
      code: "invalid_argument",
      message: expect.stringContaining("--reviewer-model"),
    });
  });

  it("inspect drains a large failed run projection before exiting", async () => {
    const root = mkdtempSync(join(tmpdir(), "claudexor-cli-inspect-terminal-"));
    tempRoots.push(root);
    const project = join(root, "project");
    const config = join(root, "config");
    mkdirSync(project, { recursive: true });
    const store = new ArtifactStore(project, { claudexorDir: config });
    const paths = store.createRun("run-failed-inspect");
    const outcome = makeOutcomeFacts("failed", { reason: "harness_failed" });
    store.writeYaml(
      join(paths.contextDir, "task.yaml"),
      TaskContract.parse({
        schema_version: SCHEMA_VERSION,
        task_id: "task-failed-inspect",
        created_at: "2026-07-29T00:00:00.000Z",
        repo: { root: project, base_ref: "HEAD" },
        mode: { kind: "ask" },
        user_intent: { raw: "inspect a failed run" },
        tests: { commands: [] },
      }),
    );
    const failure = RunFailure.parse({
      phase: "harness",
      category: "harness_unavailable",
      code: null,
      safeMessage: "Provider is unavailable.",
      runDir: paths.root,
      nextActions: ["Choose another harness and retry."],
    });
    store.writeYaml(join(paths.finalDir, "failure.yaml"), failure);
    // Larger than a pipe's 64 KiB high-water mark. The CLI used to call process.exit(0)
    // immediately after writing this projection, producing truncated but successful JSON.
    const diagnostic = `Provider is unavailable.\n${"diagnostic context\n".repeat(5_000)}`;
    store.writeText(join(paths.finalDir, "summary.md"), diagnostic);
    store.writeYaml(
      join(paths.finalDir, "run_facts.yaml"),
      validateRunFactsInvariants({
        schema_version: SCHEMA_VERSION,
        run_id: "run-failed-inspect",
        task_id: "task-failed-inspect",
        mode: "ask",
        outcome,
        deliverable: { present: false, kind: null, path: null, producer_attempt_id: null },
        presentation: {
          state: "diagnostic",
          primary: { kind: "diagnostic", path: "final/summary.md" },
        },
        participants: { planners: 0, attempts: [] },
        gates: {
          configured: false,
          required: 0,
          total: 0,
          executed: false,
          state: "not_configured",
          receipt_attempt_id: null,
        },
        review: { state: "not_run", blocker_ids: [], blockers: 0 },
        apply: { eligibility: null, operator_decision_present: false },
        required_actions: requiredActionsFor(outcome, false),
        generated_at: "2026-07-29T00:00:01.000Z",
      }),
    );

    const json = await runCli(["inspect", "run-failed-inspect", "--json"], project, config);
    expect(json.code, json.stderr).toBe(0);
    expect(json.stderr).toBe("");
    expect(Buffer.byteLength(json.stdout, "utf8")).toBeGreaterThan(64 * 1024);
    expect(JSON.parse(json.stdout)).toMatchObject({
      lifecycle: "failed",
      outputReadyState: "diagnostic",
      failure: {
        category: "harness_unavailable",
        code: null,
        nextActions: ["Choose another harness and retry."],
      },
      primaryOutput: {
        kind: "diagnostic",
        path: "final/summary.md",
        text: diagnostic,
      },
      runFacts: { outcome: { lifecycle: "failed", reason: "harness_failed" } },
    });

    const human = await runCli(["inspect", "run-failed-inspect"], project, config);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toContain("lifecycle: failed (harness_failed)");
    expect(human.stdout).toContain("failure: harness_unavailable phase=harness");
    expect(human.stdout).toContain("next action: Choose another harness and retry.");
    // No vendor-typed evidence on the record: the failure line says nothing extra.
    expect(human.stdout).not.toContain("vendor_code=");
    expect(JSON.parse(json.stdout).failure.vendorFailure).toBeNull();

    // The vendor's own typed failure is shown as a fact token beside the
    // engine's classification, labelled with the channel it was read from.
    const vendorFailure = {
      code: "server_overloaded",
      message: "Selected model is at capacity. Please try a different model.",
      source: "codex_rollout",
    };
    store.writeYaml(
      join(paths.finalDir, "failure.yaml"),
      RunFailure.parse({ ...failure, harnessId: "codex", vendorFailure }),
    );
    const humanVendor = await runCli(["inspect", "run-failed-inspect"], project, config);
    expect(humanVendor.code, humanVendor.stderr).toBe(0);
    expect(humanVendor.stdout).toContain(
      "failure: harness_unavailable phase=harness harness=codex vendor_code=server_overloaded (codex_rollout)",
    );
    const jsonVendor = await runCli(["inspect", "run-failed-inspect", "--json"], project, config);
    expect(jsonVendor.code, jsonVendor.stderr).toBe(0);
    expect(JSON.parse(jsonVendor.stdout).failure.vendorFailure).toEqual(vendorFailure);

    // A refused capture's bounded inventory is printed as such: not exact, not a patch.
    store.writeYaml(
      join(paths.finalDir, "failure.yaml"),
      RunFailure.parse({
        ...failure,
        captureFailure: {
          code: "capture_output_exceeded",
          message: "stdout exceeded the 268435456-byte combined capture buffer budget",
          bufferBudgetBytes: 268435456,
          stream: "stdout",
          inventory: {
            exact: false,
            changedFiles: 3,
            largest: [
              { path: "media/capture.mov", change: "added", sizeBytes: 283115520 },
              { path: "notes.md", change: "modified", sizeBytes: 812 },
            ],
          },
        },
      }),
    );
    const humanInventory = await runCli(["inspect", "run-failed-inspect"], project, config);
    expect(humanInventory.code, humanInventory.stderr).toBe(0);
    expect(humanInventory.stdout).toContain(
      [
        "Largest changed files (inventory, not exact, not a patch): 3 changed, 1 not listed",
        "- added media/capture.mov · 270.0 MiB (283115520 bytes)",
        "- modified notes.md · 812 bytes",
      ].join("\n"),
    );
  });

  it("inspect classifies unrecovered tools by attempt outcome instead of web kind", async () => {
    const root = mkdtempSync(join(tmpdir(), "claudexor-cli-inspect-tool-outcomes-"));
    tempRoots.push(root);
    const project = join(root, "project");
    const config = join(root, "config");
    mkdirSync(project, { recursive: true });
    const store = new ArtifactStore(project, { claudexorDir: config });
    const paths = store.createRun("run-tool-outcomes");
    store.writeYaml(
      join(paths.contextDir, "task.yaml"),
      TaskContract.parse({
        schema_version: SCHEMA_VERSION,
        task_id: "task-tool-outcomes",
        created_at: "2026-08-14T00:00:00.000Z",
        repo: { root: project, base_ref: "HEAD" },
        mode: { kind: "ask" },
        user_intent: { raw: "inspect tool outcomes" },
        tests: { commands: [] },
      }),
    );
    store.writeYaml(
      join(paths.finalDir, "telemetry.yaml"),
      RunTelemetry.parse({
        schema_version: SCHEMA_VERSION,
        run_id: "run-tool-outcomes",
        task_id: "task-tool-outcomes",
        mode: "ask",
        requested_access: "readonly",
        effective_access: "readonly",
        external_context_policy: "auto",
        effective_web_mode: "auto",
        final_attempt_id: "a-web",
        web: { attempted: true, status: "failed", error_summary: "web denied" },
        attempts: [
          {
            attempt_id: "a-web",
            harness_id: "cursor",
            web: { attempted: true, status: "failed", error_summary: "web denied" },
            tool_errors: [
              {
                tool: "WebFetch",
                kind: "web",
                target: "https://example.com",
                summary: "web denied",
              },
            ],
            outcome: {
              deliverable_present: true,
              tool_warnings_count: 1,
              status: "success_with_warnings",
            },
          },
          {
            attempt_id: "a-command",
            harness_id: "codex",
            native_context_window: { requested_tokens: 872_000, observed_tokens: 828_400 },
            web: {},
            tool_errors: [
              {
                tool: "command",
                kind: "command",
                target: "npm test",
                summary: "command failed",
              },
            ],
            outcome: {
              deliverable_present: false,
              harness_errored: true,
              tool_warnings_count: 1,
              status: "failed",
            },
          },
          {
            attempt_id: "a-unconfirmed",
            harness_id: "codex",
            native_context_window: { requested_tokens: null, observed_tokens: null },
            web: {},
          },
          {
            attempt_id: "a-required-web",
            harness_id: "claude",
            web: { required: true, attempted: true, status: "failed" },
            tool_errors: [
              {
                tool: "WebSearch",
                kind: "web",
                target: "required query",
                summary: "required web failed",
              },
            ],
            outcome: {
              deliverable_present: true,
              web_required_unsatisfied: true,
              tool_warnings_count: 1,
              status: "blocked",
            },
          },
          {
            attempt_id: "a-recovered",
            harness_id: "claude",
            web: {},
            tool_errors: [
              {
                tool: "Read",
                kind: "file",
                target: "README.md",
                summary: "temporary read failure",
                recovered: true,
              },
            ],
            outcome: { deliverable_present: true, status: "success" },
          },
          {
            attempt_id: "a-reported",
            harness_id: "cursor",
            web: {},
            reported_command_outcomes: {
              total: 1,
              recent: [
                {
                  tool: "shell",
                  target: "pnpm dev",
                  tool_use_id: "call-dev-server",
                  command_outcome: {
                    state: "completion_reported",
                    completion_status: "aborted",
                    background_reason: "requested",
                    shell_id: "148510",
                  },
                },
              ],
            },
            outcome: { deliverable_present: true, status: "success" },
          },
        ],
        generated_at: "2026-08-14T00:00:01.000Z",
      }),
    );
    store.writeText(join(paths.finalDir, "summary.md"), "Tool outcome summary.\n");

    const result = await runCli(["inspect", "run-tool-outcomes", "--json"], project, config);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    const inspected = JSON.parse(result.stdout);
    expect(inspected.telemetry.attempts[0]).not.toHaveProperty("native_context_window");
    expect(inspected.telemetry.attempts.slice(1, 3)).toMatchObject([
      {
        attempt_id: "a-command",
        native_context_window: { requested_tokens: 872_000, observed_tokens: 828_400 },
      },
      {
        attempt_id: "a-unconfirmed",
        native_context_window: { requested_tokens: null, observed_tokens: null },
      },
    ]);
    expect(inspected).toMatchObject({
      toolWarnings: [{ attemptId: "a-web", tool: "WebFetch", summary: "web denied" }],
      toolErrors: [
        { attemptId: "a-command", tool: "command", summary: "command failed" },
        {
          attemptId: "a-required-web",
          tool: "WebSearch",
          summary: "required web failed",
        },
      ],
      // #546: a vendor's word about a command, kept apart from both lists above.
      reportedCommands: [
        {
          attemptId: "a-reported",
          tool: "shell",
          target: "pnpm dev",
          report:
            "Completion reported (aborted); exit code unknown · handed off to background · shell 148510",
        },
      ],
    });

    const human = await runCli(["inspect", "run-tool-outcomes"], project, config);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout.split("\n").filter((line) => line.startsWith("context window:"))).toEqual([
      "context window: attempt=a-command requested_raw=872000 observed_usable=828400",
      "context window: attempt=a-unconfirmed requested_raw=unconfirmed observed_usable=unknown",
    ]);
    expect(human.stdout).toContain("tool warnings (non-blocking):");
    expect(human.stdout).toContain("a-web WebFetch: web denied");
    expect(human.stdout).toContain("tool errors (unrecovered):");
    expect(human.stdout).toContain("a-required-web WebSearch: required web failed");
    expect(human.stdout).not.toContain("a-recovered Read");
    expect(human.stdout).toContain("reported command outcomes (not tool errors):");
    expect(human.stdout).toContain(
      "a-reported shell: Completion reported (aborted); exit code unknown · handed off to background · shell 148510 (pnpm dev)",
    );
  });

  // C2: the human list shows the last eight reports; it says how many it hides.
  it("inspect says how many reported command outcomes its human list does not show", async () => {
    const root = mkdtempSync(join(tmpdir(), "claudexor-cli-inspect-many-reports-"));
    tempRoots.push(root);
    const project = join(root, "project");
    const config = join(root, "config");
    mkdirSync(project, { recursive: true });
    const store = new ArtifactStore(project, { claudexorDir: config });
    const paths = store.createRun("run-many-reports");
    store.writeYaml(
      join(paths.contextDir, "task.yaml"),
      TaskContract.parse({
        schema_version: SCHEMA_VERSION,
        task_id: "task-many-reports",
        created_at: "2026-08-14T00:00:00.000Z",
        repo: { root: project, base_ref: "HEAD" },
        mode: { kind: "agent" },
        user_intent: { raw: "start many jobs" },
        tests: { commands: [] },
      }),
    );
    // The writer keeps the latest 20 reports and the true count (23).
    const recent = Array.from({ length: 20 }, (_, index) => ({
      tool: "shell",
      target: `job ${index + 4}`,
      tool_use_id: `call-${index + 4}`,
      command_outcome: {
        state: "completion_reported",
        completion_status: index === 0 ? "aborted" : "success",
        background_reason: "requested",
        shell_id: String(index + 4),
      },
    }));
    store.writeYaml(
      join(paths.finalDir, "telemetry.yaml"),
      RunTelemetry.parse({
        schema_version: SCHEMA_VERSION,
        run_id: "run-many-reports",
        task_id: "task-many-reports",
        mode: "agent",
        requested_access: "workspace_write",
        effective_access: "workspace_write",
        external_context_policy: "auto",
        effective_web_mode: "auto",
        final_attempt_id: "a-many",
        web: {},
        attempts: [
          {
            attempt_id: "a-many",
            harness_id: "cursor",
            web: {},
            reported_command_outcomes: { total: 23, recent },
            outcome: { deliverable_present: true, status: "success" },
          },
        ],
        generated_at: "2026-08-14T00:00:01.000Z",
      }),
    );
    store.writeText(join(paths.finalDir, "summary.md"), "Many reports.\n");

    const human = await runCli(["inspect", "run-many-reports"], project, config);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toContain("reported command outcomes (not tool errors; showing 8 of 23):");
    const listed = human.stdout.split("\n").filter((line) => line.startsWith("  - a-many shell: "));
    expect(listed).toEqual(
      Array.from(
        { length: 8 },
        (_, index) =>
          `  - a-many shell: Completion reported; exit code unknown · handed off to background · shell ${index + 16} (job ${index + 16})`,
      ),
    );
    // The hidden aborted report is not printed; the header says it exists.
    expect(human.stdout).not.toContain("(aborted)");
  });
});
