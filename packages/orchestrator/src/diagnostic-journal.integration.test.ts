import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HarnessAdapter } from "@claudexor/core";
import { runCapture } from "@claudexor/core";
import { ConformanceReport, HarnessManifest, type HarnessEvent } from "@claudexor/schema";
import { codexTerminalEvents } from "../../harness-codex/src/app-server-threads.js";
import { parseAgyEvent } from "../../harness-agy/src/parse.js";
import { createClaudeParser } from "../../harness-claude/src/parse.js";
import { codexAppServerEvents } from "../../harness-codex/src/app-server-protocol.js";
import { parseCodexEvent } from "../../harness-codex/src/parse.js";
import { createGrokParser } from "../../harness-grok/src/parse.js";
import { parseOpenCodeEvent } from "../../harness-opencode/src/parse.js";
import {
  withClaudeApiFailureParser,
  withClaudeVendorFailure,
} from "../../harness-claude/src/vendor-failure.js";
import { Orchestrator } from "./orchestrator.js";

// Every journal that persists harness events (the run's events.jsonl and the
// attempt journals of planner and read-only attempts) masks diagnostics — the
// adapter's native error object included — while the model's working text is
// kept byte-exact (INV-146). The vendor failure comes from the real Codex
// terminal-failure producer. Synthetic token-shaped values only, assembled at
// runtime.

const reapDirs: string[] = [];
function reapMk(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  reapDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of reapDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

async function initRepo(): Promise<string> {
  const repo = reapMk("claudexor-diagnostic-journal-");
  await runCapture("git", ["-C", repo, "init", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "# repo\n");
  await runCapture("git", ["-C", repo, "add", "-A"]);
  await runCapture("git", [
    "-C",
    repo,
    ...["-c", "user.email=t@t.dev", "-c", "user.name=t"],
    ...["commit", "-m", "init"],
  ]);
  return repo;
}

const VENDOR_SECRET = ["sk-proj", "V3nd0rDiagnosticOnly", "q7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0Y"].join(
  "-",
);
const WORKING_SECRET = ["ghp", "W0rkingContent7Lm2Xv9Rk4Tz8Nw3Bp6Hs1J"].join("_");
const WORKING_TEXT = `Fixture for the auth test: const token = "${WORKING_SECRET}";`;

type Lane = "ask" | "agent" | "plan";

function adapterFor(id: string, lane: Lane, run: HarnessAdapter["run"]): HarnessAdapter {
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: "local",
        capabilities:
          lane === "agent" ? { implement: true } : { plan: true, review: true, read_files: true },
        access_profiles_supported: [lane === "agent" ? "workspace_write" : "readonly"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: lane === "agent" ? ["implement"] : ["explain", "audit", "plan", "review"],
      });
    },
    run,
  };
}

function stubAdapter(lane: Lane) {
  return adapterFor("stub", lane, async function* (spec) {
    const ts = new Date().toISOString();
    yield { type: "started", session_id: spec.session_id, ts };
    yield { type: "message", session_id: spec.session_id, ts, text: WORKING_TEXT };
    // The real Codex app-server terminal producer for a failed turn: its
    // error event carries the native error object as `payload`.
    const failed = codexTerminalEvents({
      pendingTerminal: {
        status: "failed",
        error: { message: `upstream rejected the request authorized by ${VENDOR_SECRET}` },
      },
      systemError: false,
      sessionId: spec.session_id,
      parseState: {},
    });
    for (const event of failed.events) yield event;
    yield {
      type: "completed",
      session_id: spec.session_id,
      ts,
      payload: {
        vendor_failure: { code: "auth", message: `key ${VENDOR_SECRET}`, source: "fixture" },
      },
    };
  });
}

function journals(runDir: string, lane: Lane) {
  const main = join(runDir, "events.jsonl");
  const attempts = join(runDir, "attempts");
  const files = [main];
  if (existsSync(attempts)) {
    for (const id of readdirSync(attempts)) {
      const path = join(attempts, id, "events.jsonl");
      if (existsSync(path)) files.push(path);
    }
  }
  if (lane !== "agent") {
    expect(files).toContain(join(attempts, lane === "ask" ? "a01" : "p01", "events.jsonl"));
  }
  return files.map((path) => {
    expect(existsSync(path), path).toBe(true);
    const raw = readFileSync(path, "utf8");
    const events = raw
      .trim()
      .split("\n")
      .flatMap((line): HarnessEvent[] => {
        const row = JSON.parse(line);
        if (path !== main) return [row];
        return row.type === "harness.event" ? [row.payload] : [];
      });
    return { path, raw, events };
  });
}

describe("harness event journals mask diagnostics, never working content (INV-146)", () => {
  it.each(["agent", "ask", "plan"] as const)(
    "%s: no journal holds the vendor's credential-shaped error; the working text stays exact",
    async (lane) => {
      const repo = await initRepo();
      const res = await new Orchestrator({
        registry: new Map([["stub", stubAdapter(lane)]]),
        reviewers: [],
      }).run({
        repoRoot: repo,
        prompt: lane === "ask" ? "explain the fixture" : "do it",
        mode: lane,
        harnesses: ["stub"],
      });
      const masked = "upstream rejected the request authorized by [redacted]";
      for (const { path, raw, events } of journals(res.runDir, lane)) {
        expect(raw, path).not.toContain(VENDOR_SECRET);
        expect(events.find((e) => e.type === "message")?.text, path).toBe(WORKING_TEXT);
        expect(
          events.find((e) => e.type === "error"),
          path,
        ).toMatchObject({
          error: masked,
          payload: { type: "turn.failed", error: { message: masked } },
        });
        expect(events.find((e) => e.type === "completed")?.payload, path).toMatchObject({
          vendor_failure: { code: "auth", message: "key [redacted]", source: "fixture" },
        });
      }
    },
    30_000,
  );
});

// The Claude adapter's own stream path: the real stream parser behind the
// API-failure wrapper, then the vendor-failure wrapper, as index.ts composes
// them. A native API failure arrives as a `result` frame whose `result` prose is
// the vendor's diagnostic; a successful result and a non-API-failure result
// (max turns: the prose is partial work) are working content.
const CLAUDE_VENDOR_SECRET = [
  "sk-ant-api03",
  "Cl4udeApiFailure7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0Yc",
].join("-");
const CLAUDE_CONTEXT_SECRET = [
  "sk-ant-api03",
  "Cl4udeContextTerminal7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0",
].join("-");
const CLAUDE_ANSWER = `Fixture plan: set ANTHROPIC_API_KEY=${["sk-ant-api03", "Cl4udeWorkingAnswer7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0"].join("-")} in the test env.`;
const CLAUDE_PARTIAL = `Partial work so far: const key = "${["sk-ant-api03", "Cl4udePartialWork7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0Yc"].join("-")}";`;

function claudeResult(frame: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "result",
    session_id: "native-claude",
    duration_ms: 1,
    num_turns: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
    ...frame,
  };
}

function claudeStreamAdapter(
  result: Record<string, unknown>,
  failedExit: boolean,
  before: Record<string, unknown>[] = [],
): HarnessAdapter {
  return adapterFor("claude-stream", "plan", (spec) => {
    const parse = withClaudeApiFailureParser(createClaudeParser(), null);
    const frames = [
      {
        type: "system",
        subtype: "init",
        session_id: "native-claude",
        claude_code_version: "2.1.288",
        model: "claude-fable-5-1",
      },
      ...before,
      claudeResult(result),
    ];
    async function* stream() {
      const ts = new Date().toISOString();
      for (const frame of frames)
        for (const event of parse(frame, spec.session_id) ?? []) yield event;
      // The CLI run loop's exit record: a failed exit with a harness-reported error.
      yield {
        type: "completed" as const,
        session_id: spec.session_id,
        ts,
        payload: failedExit ? { exit_code: 1, harness_reported_error: true } : { exit_code: 0 },
      };
    }
    return withClaudeVendorFailure(stream());
  });
}

async function planJournals(adapter: HarnessAdapter) {
  const repo = await initRepo();
  const res = await new Orchestrator({
    registry: new Map([[adapter.id, adapter]]),
    reviewers: [],
  }).run({ repoRoot: repo, prompt: "plan the fixture", mode: "plan", harnesses: [adapter.id] });
  const outcome = {
    lifecycle: res.lifecycle,
    reason: res.facts.reason,
    candidates: res.candidates,
  };
  return { entries: journals(res.runDir, "plan"), outcome };
}

function expectMaskedCopies(events: HarnessEvent[], path: string, text: string) {
  expect(events.find((e) => e.type === "message")?.text, path).toBe(text);
  expect(
    events.find((e) => e.type === "status" && e.payload?.["non_success_result"] === true)?.text,
    path,
  ).toBe(text);
}

describe("Claude API-failure prose is a diagnostic in every journal (INV-146)", () => {
  it("masks the API-failure prose in the CLI's synthetic turn and the result's status copy", async () => {
    const prose = `API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key ${CLAUDE_VENDOR_SECRET}"}}`;
    const { entries } = await planJournals(
      claudeStreamAdapter(
        { subtype: "success", is_error: true, api_error_status: 401, result: prose },
        true,
        [
          // The CLI's own API-error turn, as recorded in fixtures/signals.
          {
            type: "assistant",
            session_id: "native-claude",
            error: "authentication_failed",
            is_api_error_message: true,
            message: {
              id: "synthetic-1",
              type: "message",
              role: "assistant",
              model: "<synthetic>",
              content: [{ type: "text", text: prose }],
            },
          },
        ],
      ),
    );
    for (const { path, raw, events } of entries) {
      expect(raw, path).not.toContain(CLAUDE_VENDOR_SECRET);
      expectMaskedCopies(events, path, prose.replace(CLAUDE_VENDOR_SECRET, "[redacted]"));
    }
  }, 30_000);

  it("masks a context-terminal API failure's prose and keeps its context outcome", async () => {
    // The recorded prompt_too_long shape (fixtures/signals/terminal-prompt-too-long.jsonl).
    const contextTerminal = (prose: string) =>
      claudeStreamAdapter(
        {
          subtype: "success",
          is_error: true,
          api_error_status: 400,
          terminal_reason: "prompt_too_long",
          result: prose,
        },
        true,
        [
          {
            type: "assistant",
            session_id: "native-claude",
            error: "invalid_request",
            is_api_error_message: true,
            message: {
              id: "synthetic-2",
              type: "message",
              role: "assistant",
              model: "<synthetic>",
              content: [{ type: "text", text: prose }],
            },
          },
        ],
      );
    const leaked = await planJournals(
      contextTerminal(`Prompt is too long; request authorized by ${CLAUDE_CONTEXT_SECRET}`),
    );
    const plain = await planJournals(contextTerminal("Prompt is too long; plain fixture prose"));
    for (const { path, raw, events } of leaked.entries) {
      expect(raw, path).not.toContain(CLAUDE_CONTEXT_SECRET);
      expectMaskedCopies(events, path, "Prompt is too long; request authorized by [redacted]");
      expect(events.find((e) => e.type === "context")?.context, path).toMatchObject({
        cause: "prompt_too_long",
      });
      expect(raw, path).not.toContain("api_error_status");
    }
    expect(leaked.outcome).toEqual(plain.outcome);
    expect(leaked.outcome).toMatchObject({
      lifecycle: "interrupted",
      reason: "context_capacity_exhausted",
    });
  }, 60_000);

  it("keeps a successful Claude answer exact", async () => {
    const { entries } = await planJournals(
      claudeStreamAdapter({ subtype: "success", is_error: false, result: CLAUDE_ANSWER }, false),
    );
    for (const { path, events } of entries) {
      expect(events.find((e) => e.type === "message" && e.final === true)?.text, path).toBe(
        CLAUDE_ANSWER,
      );
    }
  }, 30_000);

  it("keeps the partial output of a non-API-failure result exact", async () => {
    const { entries } = await planJournals(
      claudeStreamAdapter(
        { subtype: "error_max_turns", is_error: true, result: CLAUDE_PARTIAL },
        false,
      ),
    );
    for (const { path, events } of entries) {
      expect(
        events.find((e) => e.type === "status" && e.payload?.["non_success_result"] === true)?.text,
        path,
      ).toBe(CLAUDE_PARTIAL);
    }
  }, 30_000);
});

// Tool output is what the model saw, and for a completed tool its bounded
// summary is the only copy Claudexor keeps: it stays exact in the run's
// journal (INV-146). Each producer is the adapter's real parser over native
// frames; the value is a short synthetic credential-shaped fixture.
const TOOL_SECRET = ["ghp", "T00lOutput7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0Y"].join("_");
const mcpResult = (text: string) => ({ content: [{ type: "text", text }] });
type ToolProducer = {
  useId?: string;
  status: "ok" | "error";
  keepNewline?: boolean;
  parse: (sid: string, output: string) => HarnessEvent[];
};
const toolProducers: Record<string, ToolProducer> = {
  "claude tool_result": {
    useId: "t1",
    status: "ok",
    parse: (sid, output) => {
      const parse = createClaudeParser();
      const use = { type: "tool_use", id: "t1", name: "Bash", input: { command: "cat fixture" } };
      const result = {
        type: "tool_result",
        tool_use_id: "t1",
        content: [{ type: "text", text: output }],
      };
      return [
        ...(parse({ type: "assistant", message: { content: [use] } }, sid) ?? []),
        ...(parse({ type: "user", message: { content: [result] } }, sid) ?? []),
      ];
    },
  },
  "codex exec command": {
    useId: "c1",
    status: "ok",
    parse: (sid, output) =>
      parseCodexEvent(
        {
          type: "item.completed",
          item: {
            id: "c1",
            type: "command_execution",
            command: "cat fixture",
            aggregated_output: output,
            exit_code: 0,
            status: "completed",
          },
        },
        sid,
        {},
      ) ?? [],
  },
  "codex exec mcp": {
    useId: "m1",
    status: "ok",
    parse: (sid, output) =>
      parseCodexEvent(
        {
          type: "item.completed",
          item: {
            id: "m1",
            type: "mcp_tool_call",
            server: "fixture",
            tool: "read",
            status: "completed",
            result: mcpResult(output),
          },
        },
        sid,
        {},
      ) ?? [],
  },
  "codex app-server command": {
    useId: "a1",
    status: "ok",
    parse: (sid, output) =>
      codexAppServerEvents(
        {
          method: "item/completed",
          params: {
            item: {
              id: "a1",
              type: "commandExecution",
              command: "cat fixture",
              aggregatedOutput: output,
              exitCode: 0,
              status: "completed",
            },
          },
        },
        sid,
        {},
      ) ?? [],
  },
  "codex app-server mcp": {
    useId: "a2",
    status: "ok",
    parse: (sid, output) =>
      codexAppServerEvents(
        {
          method: "item/completed",
          params: {
            item: {
              id: "a2",
              type: "mcpToolCall",
              server: "fixture",
              tool: "read",
              status: "completed",
              result: mcpResult(output),
            },
          },
        },
        sid,
        {},
      ) ?? [],
  },
  "grok tool_result": {
    useId: "g1",
    status: "ok",
    keepNewline: true,
    parse: (sid, output) => {
      const { parseEvent } = createGrokParser();
      const use = { type: "tool_use", id: "g1", name: "bash", input: { command: "cat fixture" } };
      const result = {
        type: "tool_result",
        tool_use_id: "g1",
        content: output,
        is_error: false,
      };
      return [
        ...(parseEvent({ type: "assistant", message: { content: [use] } }, sid) ?? []),
        ...(parseEvent({ type: "user", message: { content: [result] } }, sid) ?? []),
      ];
    },
  },
  "agy tool DONE": {
    useId: "step-1",
    status: "ok",
    parse: (sid, output) =>
      parseAgyEvent(
        {
          event: "step_update",
          step_update: {
            step_type: "tool",
            state: "DONE",
            step_index: 1,
            tool_info: {
              name: "run_command",
              parameters: { CommandLine: "cat fixture" },
              output: output,
            },
          },
        },
        sid,
      ) ?? [],
  },
  "codex exec mcp failure (the tool's own error output)": {
    useId: "m2",
    status: "error",
    parse: (sid, output) =>
      parseCodexEvent(
        {
          type: "item.completed",
          item: {
            id: "m2",
            type: "mcp_tool_call",
            server: "fixture",
            tool: "read",
            status: "failed",
            error: { message: output },
          },
        },
        sid,
        {},
      ) ?? [],
  },
  "opencode tool failure (the tool's own error output)": {
    status: "error",
    parse: (sid, output) =>
      parseOpenCodeEvent(
        {
          type: "tool",
          tool: "bash",
          status: "error",
          args: { command: "cat fixture" },
          error: output,
        },
        sid,
      ) ?? [],
  },
  "opencode tool completed": {
    status: "ok",
    parse: (sid, output) =>
      parseOpenCodeEvent(
        {
          type: "tool",
          tool: "bash",
          status: "completed",
          args: { command: "cat fixture" },
          output: output,
        },
        sid,
      ) ?? [],
  },
};
const producers = Object.entries(toolProducers);
const toolText = (name: string) => `[${name}] token=${TOOL_SECRET}`;

describe("a tool's output stays exact in the run's journal (INV-146)", () => {
  let events: HarnessEvent[];
  // One real run. Each parser receives distinct text so it cannot borrow a neighbour's result.
  beforeAll(async () => {
    const adapter = adapterFor("tool-output", "agent", async function* (spec) {
      const ts = new Date().toISOString();
      yield { type: "started", session_id: spec.session_id, ts };
      for (const [name, producer] of producers)
        yield* producer.parse(spec.session_id, toolText(name) + "\n");
      yield {
        type: "message",
        session_id: spec.session_id,
        ts,
        text: "Checked the fixture.",
        final: true,
      };
      yield { type: "completed", session_id: spec.session_id, ts };
    });
    const repo = await initRepo();
    const res = await new Orchestrator({
      registry: new Map([[adapter.id, adapter]]),
      reviewers: [],
    }).run({ repoRoot: repo, prompt: "do it", mode: "agent", harnesses: [adapter.id] });
    events = journals(res.runDir, "agent")[0]!.events.filter(
      (event) => event.type === "tool_result",
    );
  }, 30_000);

  it.each(producers)(
    "%s: the short credential-shaped output survives in events.jsonl",
    (name, { useId, status, keepNewline }) => {
      const results = events.filter(
        ({ tool }) => tool?.use_id === useId && tool?.status === status,
      );
      expect(results, name).toHaveLength(1);
      const field = status === "error" ? "error_summary" : "content_summary";
      expect(results[0]!.tool?.[field], name).toBe(toolText(name) + (keepNewline ? "\n" : ""));
    },
  );
});
