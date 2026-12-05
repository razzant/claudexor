import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COMMAND_EXIT_OBSERVED, HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { claudeArgsForSpec } from "./index.js";
import { createClaudeParser, parseClaudeEvent } from "./parse.js";
import { createClaudeQuestionTracker, type ClaudeQuestionInput } from "./question-outcome.js";

/** One native AskUserQuestion tool_use frame with neutral question text. */
function askFrame(id: string) {
  return {
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id,
          name: "AskUserQuestion",
          input: { questions: [{ question: "Which stack?", options: [], multiSelect: false }] },
        },
      ],
    },
  };
}

/** The native error tool_result for one tool-use id. */
function errorResultFrame(id: string, content: string) {
  return {
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content }] },
  };
}

describe("parseClaudeEvent", () => {
  it("maps system init to a started event with observed model", () => {
    const out = parseClaudeEvent(
      { type: "system", subtype: "init", model: "claude-opus", tools: ["Read"] },
      "s1",
    );
    expect(out).toHaveLength(1);
    expect(out?.[0]?.type).toBe("started");
    expect(out?.[0]?.observed_model).toBe("claude-opus");
    expect(() => HarnessEvent.parse(out?.[0])).not.toThrow();
  });

  it("fails closed when a required injected MCP server is missing from init", () => {
    const parse = createClaudeParser({ requiredMcpServers: ["claudexor"] });
    const out = parse(
      { type: "system", subtype: "init", model: "claude-opus", mcp_servers: [] },
      "s-required",
    );
    expect(out?.[0]?.payload?.["mcp_servers"]).toEqual([{ name: "claudexor", status: "failed" }]);
    expect(out?.[1]).toMatchObject({
      type: "error",
      payload: { code: "required_mcp_startup_failed" },
    });
  });

  it.each(["connected", "ready", "ok"])(
    "preserves %s required MCP startup evidence from Claude init",
    (status) => {
      const parse = createClaudeParser({ requiredMcpServers: ["claudexor"] });
      const out = parse(
        {
          type: "system",
          subtype: "init",
          mcp_servers: [{ name: "claudexor", status }],
        },
        "s-required",
      );
      expect(out?.[0]?.payload?.["mcp_servers"]).toEqual([{ name: "claudexor", status }]);
      expect(out).toHaveLength(1);
    },
  );

  it.each(["pending", "connecting", "starting"])(
    "does not turn an asynchronous required MCP %s status into a false startup failure",
    (status) => {
      const parse = createClaudeParser({ requiredMcpServers: ["claudexor"] });
      const out = parse(
        {
          type: "system",
          subtype: "init",
          mcp_servers: [{ name: "claudexor", status }],
        },
        "s-required",
      );
      expect(out).toHaveLength(1);
      expect(out?.[0]?.payload?.["mcp_servers"]).toEqual([{ name: "claudexor", status }]);
      expect(out?.some((event) => event.type === "error")).toBe(false);
    },
  );

  it.each(["failed", "error", "disconnected", "disabled"])(
    "stops on a required MCP server with terminal or unknown status %s",
    (status) => {
      const parse = createClaudeParser({ requiredMcpServers: ["claudexor"] });
      const out = parse(
        {
          type: "system",
          subtype: "init",
          mcp_servers: [{ name: "claudexor", status }],
        },
        "s-required",
      );
      expect(out?.[0]?.payload?.["mcp_servers"]).toEqual([{ name: "claudexor", status: "failed" }]);
      expect(out?.filter((event) => event.type === "error")).toHaveLength(1);
      expect(out?.[1]?.payload?.["code"]).toBe("required_mcp_startup_failed");
    },
  );

  it("fails closed on a required MCP server with a malformed status", () => {
    const parse = createClaudeParser({ requiredMcpServers: ["claudexor"] });
    const out = parse(
      {
        type: "system",
        subtype: "init",
        mcp_servers: [{ name: "claudexor", status: 42 }],
      },
      "s-required",
    );
    expect(out?.[0]?.payload?.["mcp_servers"]).toEqual([{ name: "claudexor", status: "failed" }]);
    expect(out?.[1]?.payload?.["code"]).toBe("required_mcp_startup_failed");
  });

  it("keeps pending provisional but still fails a later explicit status", () => {
    const parse = createClaudeParser({ requiredMcpServers: ["claudexor"] });
    const pending = parse(
      {
        type: "system",
        subtype: "init",
        mcp_servers: [{ name: "claudexor", status: "pending" }],
      },
      "s-required",
    );
    const failed = parse(
      {
        type: "system",
        subtype: "init",
        mcp_servers: [{ name: "claudexor", status: "error" }],
      },
      "s-required",
    );
    expect(pending).toHaveLength(1);
    expect(failed?.[1]?.payload?.["code"]).toBe("required_mcp_startup_failed");
  });

  it("does not synthesize a fatal for an optional failed MCP server", () => {
    const parse = createClaudeParser();
    const out = parse(
      {
        type: "system",
        subtype: "init",
        mcp_servers: [{ name: "optional_docs", status: "failed" }],
      },
      "s-optional",
    );
    expect(out).toHaveLength(1);
    expect(out?.[0]?.payload?.["mcp_servers"]).toEqual([
      { name: "optional_docs", status: "failed" },
    ]);
  });

  it("returns null for unrecognized shapes so the run loop can count drops", () => {
    expect(parseClaudeEvent({ type: "totally_new_event" }, "s1")).toBeNull();
    expect(parseClaudeEvent({ type: "system", subtype: "compact" }, "s1")).toEqual([]);
  });

  it("maps api_retry to a TYPED status event (never a thinking block) with rate_limit/transient signals", () => {
    const out = parseClaudeEvent(
      {
        type: "system",
        subtype: "api_retry",
        error: "overloaded",
        attempt: 2,
        max_retries: 10,
        retry_delay_ms: 2500,
      },
      "s1",
    )?.[0];
    // A native retry is transient STATUS for the activity feed — mapping it
    // to `thinking` used to plant "api_retry: 529…" junk in the chat's
    // reasoning disclosure (F2.5 W-C2).
    expect(out?.type).toBe("status");
    expect(out?.status?.kind).toBe("api_retry");
    expect(out?.status?.attempt).toBe(2);
    expect(out?.status?.max_retries).toBe(10);
    expect(out?.status?.retry_delay_ms).toBe(2500);
    // error_category is the DOCUMENTED enum, never free-form prose (sol #7).
    expect(out?.status?.error_category).toBe("overloaded");
    expect(out?.rate_limit?.retry_delay_ms).toBe(2500);
    expect(out?.transient?.kind).toBe("service_unavailable");
    expect(out?.transient?.retry_delay_ms).toBe(2500);
    expect(() => HarnessEvent.parse(out)).not.toThrow();
  });

  it("normalizes fractional retry delays upward and rejects malformed retry counters", () => {
    const out = parseClaudeEvent(
      {
        type: "system",
        subtype: "api_retry",
        error: "overloaded",
        attempt: 1.5,
        max_retries: Number.POSITIVE_INFINITY,
        retry_delay_ms: 572.5484158884485,
      },
      "s-fractional-retry",
    )?.[0];
    expect(out?.status).toMatchObject({ kind: "api_retry", retry_delay_ms: 573 });
    expect(out?.status?.attempt).toBeUndefined();
    expect(out?.status?.max_retries).toBeUndefined();
    expect(out?.rate_limit?.retry_delay_ms).toBe(573);
    expect(out?.transient?.retry_delay_ms).toBe(573);
    expect(() => HarnessEvent.parse(out)).not.toThrow();
  });

  it("collapses an unrecognized api_retry error to the 'unknown' category (sol #7)", () => {
    const out = parseClaudeEvent(
      { type: "system", subtype: "api_retry", error: "SOME-NEW-VENDOR-STRING sk-secret" },
      "s1",
    )?.[0];
    expect(out?.status?.error_category).toBe("unknown");
    // The prose is redacted AND bounded, never the raw field.
    expect(out?.text?.length ?? 0).toBeLessThanOrEqual(520);
  });

  it("a FAILED result is never a typed final — its prose rides a status event, not a message (sol #1 + A3)", () => {
    const failed = parseClaudeEvent(
      { type: "result", subtype: "error_during_execution", result: "partial output" },
      "s1",
    ) as HarnessEvent[];
    // A3 deliverable hygiene: no message at all — the answer assembly must
    // never adopt a failed result's prose as answer material.
    expect(failed.some((e) => e.type === "message")).toBe(false);
    const status = failed.find((e) => e.payload?.["non_success_result"] === true);
    expect(status?.type).toBe("status");
    expect(status?.text).toBe("partial output");
    expect(failed.some((e) => e.type === "error")).toBe(true);
  });

  it("suppresses a COMPLETE subagent assistant frame's text and thinking (sol #8)", () => {
    const out = parseClaudeEvent(
      {
        type: "assistant",
        parent_tool_use_id: "tu_sub",
        message: {
          content: [
            { type: "text", text: "subagent narration" },
            { type: "thinking", thinking: "subagent reasoning" },
            { type: "tool_use", id: "tu_e", name: "Edit", input: { file_path: "src/a.ts" } },
          ],
        },
      },
      "s1",
    ) as HarnessEvent[];
    // Its text/thinking never enter narration; its file edit is still real.
    expect(out.some((e) => e.type === "message")).toBe(false);
    expect(out.some((e) => e.type === "thinking")).toBe(false);
    expect(out.some((e) => e.type === "file_change")).toBe(true);
  });

  it("maps stream_event text deltas to delta messages and skips other frames (W-C4)", () => {
    const delta = parseClaudeEvent(
      {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "chu" } },
      },
      "s1",
    );
    expect(delta?.[0]?.type).toBe("message");
    expect(delta?.[0]?.text).toBe("chu");
    expect(delta?.[0]?.payload?.["delta"]).toBe(true);
    expect(() => HarnessEvent.parse(delta?.[0])).not.toThrow();

    // Subagent frames and non-text frames are recognized plumbing, never text.
    expect(
      parseClaudeEvent(
        {
          type: "stream_event",
          parent_tool_use_id: "tu_1",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "sub" } },
        },
        "s1",
      ),
    ).toEqual([]);
    expect(
      parseClaudeEvent({ type: "stream_event", event: { type: "message_start" } }, "s1"),
    ).toEqual([]);
    expect(
      parseClaudeEvent(
        {
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "x" } },
        },
        "s1",
      ),
    ).toEqual([]);
  });

  it("splits an assistant message into text + typed edit/tool events", () => {
    const out = parseClaudeEvent(
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Editing file." },
            { type: "tool_use", id: "tu_e", name: "Edit", input: { file_path: "src/a.ts" } },
            { type: "tool_use", id: "tu_b", name: "Bash", input: { command: "ls" } },
            { type: "tool_use", id: "tu_w", name: "WebSearch", input: { query: "claudexor" } },
          ],
        },
      },
      "s1",
    ) as HarnessEvent[];
    const types = out.map((e) => e.type);
    expect(types).toEqual(["message", "file_change", "tool_call", "tool_call"]);
    const fc = out.find((e) => e.type === "file_change");
    expect(fc?.payload?.["path"]).toBe("src/a.ts");
    expect(fc?.tool?.kind).toBe("file");
    const bash = out.find((e) => e.tool?.name === "Bash");
    expect(bash?.tool?.kind).toBe("command");
    const web = out.find((e) => e.tool?.name === "WebSearch");
    expect(web?.tool?.kind).toBe("web");
    expect(web?.tool?.target).toContain("claudexor");
    for (const e of out) expect(() => HarnessEvent.parse(e)).not.toThrow();
  });

  it("maps result to usage (with cached tokens) and final text (+ error on non-success subtype)", () => {
    const ok = parseClaudeEvent(
      {
        type: "result",
        subtype: "success",
        result: "[]",
        total_cost_usd: 0.25,
        usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 10 },
      },
      "s1",
    ) as HarnessEvent[];
    expect(ok.map((e) => e.type)).toEqual(["usage", "message"]);
    expect(ok[0]?.usage?.cost_usd).toBe(0.25);
    expect(ok[0]?.usage?.cached_input_tokens).toBe(100);
    expect(ok[0]?.usage?.input_token_usage).toEqual({
      total_tokens: 110,
      cache_read_tokens: 90,
      cache_write_tokens: 10,
    });
    expect(ok[1]?.text).toBe("[]");
    // The terminal result is claude's TYPED final answer (F2.5 W-C1).
    expect(ok[1]?.final).toBe(true);

    // #299: error_max_turns (an is_error result; the CLI then exits 1) is ONE
    // typed error carrying `turn_limit`, never a final answer. The engine
    // reports interrupted / turn_limit_reached and never resumes under the cap.
    const maxTurns = parseClaudeEvent(
      {
        type: "result",
        subtype: "error_max_turns",
        is_error: true,
        num_turns: 12,
        errors: ["Reached maximum number of turns (12)"],
      },
      "s1",
    ) as HarnessEvent[];
    expect(maxTurns.map((e) => e.type)).toEqual(["usage", "error"]);
    expect(maxTurns[1]?.turn_limit).toEqual({ native_code: "error_max_turns", num_turns: 12 });
    expect(maxTurns[1]?.error).toContain("max-turns limit reached after 12 turns");
    expect(maxTurns.some((e) => e.final)).toBe(false);
    for (const e of maxTurns) expect(() => HarnessEvent.parse(e)).not.toThrow();

    // Other non-success subtypes remain real errors.
    const realError = parseClaudeEvent(
      { type: "result", subtype: "error_during_execution" },
      "s1",
    ) as HarnessEvent[];
    expect(realError.map((e) => e.type)).toEqual(["usage", "error"]);
  });

  it("surfaces structured_output as the final message and treats retry exhaustion as benign (W8)", () => {
    // --json-schema runs: the typed structured_output value IS the answer —
    // pure JSON for the engine's single validator, never the prose result.
    const structured = parseClaudeEvent(
      {
        type: "result",
        subtype: "success",
        result: "Here is your answer in prose.",
        structured_output: { verdict: "ok", score: 7 },
      },
      "s1",
    ) as HarnessEvent[];
    expect(structured.map((e) => e.type)).toEqual(["usage", "message"]);
    expect(JSON.parse(structured[1]?.text ?? "")).toEqual({ verdict: "ok", score: 7 });
    expect(structured[1]?.payload?.["structured_output"]).toBe(true);
    expect(structured[1]?.final).toBe(true);

    // Exhausted structured-output retries = a CONFORMANCE failure (the engine
    // receipt reports it), never a run failure.
    const exhausted = parseClaudeEvent(
      { type: "result", subtype: "error_max_structured_output_retries" },
      "s1",
    ) as HarnessEvent[];
    expect(exhausted.map((e) => e.type)).toEqual(["usage", "thinking"]);
    expect(exhausted[1]?.payload?.["structured_output_retries_exhausted"]).toBe(true);
  });

  it("emits typed tool_result with its exact detail resolved to the originating tool", () => {
    const parse = createClaudeParser();
    parse(
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "Write",
              input: { file_path: "/tmp/hello.txt" },
            },
          ],
        },
      },
      "s1",
    );
    const out = parse(
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: [{ type: "text", text: "created /tmp/hello.txt" }],
            },
          ],
        },
      },
      "s1",
    ) as HarnessEvent[];
    expect(out).toHaveLength(1);
    expect(out[0]?.type).toBe("tool_result");
    expect(out[0]?.tool?.status).toBe("ok");
    expect(out[0]?.tool?.use_id).toBe("toolu_1");
    expect(out[0]?.tool?.name).toBe("Write");
    expect(out[0]?.tool?.kind).toBe("file");
    expect(out[0]?.tool?.content_summary).toContain("/tmp/hello.txt");
    expect(() => HarnessEvent.parse(out[0])).not.toThrow();
  });

  it("stamps a successful WebFetch result as a verified retrieval (QA-042)", () => {
    const parse = createClaudeParser();
    parse(
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "toolu_wf", name: "WebFetch", input: { url: "https://x" } },
          ],
        },
      },
      "s1",
    );
    const out = parse(
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_wf",
              content: [{ type: "text", text: "Page content here" }],
            },
          ],
        },
      },
      "s1",
    ) as HarnessEvent[];
    expect(out[0]?.tool?.kind).toBe("web");
    expect(out[0]?.tool?.status).toBe("ok");
    // Claude exposes typed content -> a VERIFIED retrieval (unlike codex dispatch).
    expect(out[0]?.tool?.web_retrieval).toBe("verified");
    expect(out[0]?.tool?.web_content).toBe("page");
    expect(() => HarnessEvent.parse(out[0])).not.toThrow();
  });

  it("stamps a successful WebSearch as verified search results, not a fetched page (#118)", () => {
    const parse = createClaudeParser();
    parse(
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "toolu_ws", name: "WebSearch", input: { query: "claudexor" } },
          ],
        },
      },
      "s1",
    );
    const out = parse(
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_ws",
              content:
                'Web search results for query: "claudexor"\n\nLinks: [{"title":"Claudexor","url":"https://example.com/"}]',
            },
          ],
        },
      },
      "s1",
    ) as HarnessEvent[];
    expect(out[0]?.tool).toMatchObject({
      kind: "web",
      status: "ok",
      web_retrieval: "verified",
      web_content: "search_results",
    });
    expect(() => HarnessEvent.parse(out[0])).not.toThrow();
  });

  it("maps Claude policy-denied tool results to denied diagnostics", () => {
    const parse = createClaudeParser({ deniedTools: ["WebSearch"] });
    parse(
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "toolu_web", name: "WebSearch", input: { query: "x" } },
          ],
        },
      },
      "s1",
    );
    const out = parse(
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_web",
              is_error: true,
              content: [{ type: "text", text: "WebSearch denied by policy" }],
            },
          ],
        },
      },
      "s1",
    ) as HarnessEvent[];
    expect(out[0]?.type).toBe("tool_result");
    expect(out[0]?.text).toContain("tool_result: denied");
    expect(out[0]?.tool?.status).toBe("denied");
    expect(out[0]?.tool?.kind).toBe("web");
    expect(out[0]?.tool?.error_summary).toBeUndefined();
    expect(out[0]?.tool?.content_summary).toContain("WebSearch denied by policy");
    // A denial retrieved nothing: no retrieval stamp, least of all "verified".
    expect(out[0]?.tool?.web_retrieval).toBeUndefined();
    expect(out[0]?.tool?.web_content).toBeUndefined();
    expect(() => HarnessEvent.parse(out[0])).not.toThrow();
  });

  it("keeps an MCP result's line breaks while other tool results stay on one line", () => {
    const parse = createClaudeParser();
    parse(
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "toolu_page",
              name: "mcp__browser__browser_snapshot",
              input: {},
            },
            {
              type: "tool_use",
              id: "toolu_nav",
              name: "mcp__browser__browser_navigate",
              input: {},
            },
            { type: "tool_use", id: "toolu_sh", name: "Bash", input: { command: "cat page.md" } },
          ],
        },
      },
      "s1",
    );
    const text = "### Page\r\n-   Page URL:  http://x/\n\n  - nested\t item\n### Snapshot";
    const out = parse(
      {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "toolu_page", content: [{ type: "text", text }] },
            {
              type: "tool_result",
              tool_use_id: "toolu_nav",
              is_error: true,
              content: "### Error\nError: net::ERR_CONNECTION_REFUSED",
            },
            { type: "tool_result", tool_use_id: "toolu_sh", content: text },
          ],
        },
      },
      "s1",
    ) as HarnessEvent[];
    expect(out.map((event) => event.tool?.content_summary)).toEqual([
      "### Page\n- Page URL: http://x/\n - nested item\n### Snapshot",
      "### Error\nError: net::ERR_CONNECTION_REFUSED",
      "### Page - Page URL: http://x/ - nested item ### Snapshot",
    ]);
    // The error detail and the event text stay on one line.
    expect(out[1]?.tool?.error_summary).toBe("### Error Error: net::ERR_CONNECTION_REFUSED");
    expect(out[1]?.text).toBe("tool_result: error: ### Error Error: net::ERR_CONNECTION_REFUSED");
  });

  it("preserves an MCP belt isError result as exact error evidence", () => {
    const parse = createClaudeParser();
    parse(
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "toolu_belt",
              name: "mcp__claudexor__claudexor_run",
              input: { prompt: "x" },
            },
          ],
        },
      },
      "s1",
    );
    const out = parse(
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_belt",
              is_error: true,
              content: [{ type: "text", text: "delegated sub-run child-failed ended failed" }],
            },
          ],
        },
      },
      "s1",
    ) as HarnessEvent[];
    expect(out[0]?.tool).toMatchObject({
      name: "mcp__claudexor__claudexor_run",
      kind: "mcp",
      status: "error",
    });
    expect(out[0]?.tool?.error_summary).toContain("child-failed");
  });

  it("keeps Claude sibling-cancelled prose as a normal error without structured signal", () => {
    const parse = createClaudeParser();
    parse(
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "toolu_grep", name: "Grep", input: { pattern: "x" } }],
        },
      },
      "s1",
    );
    const out = parse(
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_grep",
              is_error: true,
              content: [{ type: "text", text: "Cancelled: parallel tool call Bash(...) errored" }],
            },
          ],
        },
      },
      "s1",
    ) as HarnessEvent[];
    expect(out[0]?.type).toBe("tool_result");
    expect(out[0]?.tool?.status).toBe("error");
    expect(out[0]?.tool?.kind).toBe("search");
    expect(() => HarnessEvent.parse(out[0])).not.toThrow();
  });

  it("does not classify arbitrary error prose as denied without the typed deny set", () => {
    const parse = createClaudeParser();
    parse(
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "toolu_web", name: "WebSearch", input: { query: "x" } },
          ],
        },
      },
      "s1",
    );
    const out = parse(
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_web",
              is_error: true,
              content: [{ type: "text", text: "WebSearch denied by policy" }],
            },
          ],
        },
      },
      "s1",
    ) as HarnessEvent[];
    expect(out[0]?.tool?.status).toBe("error");
  });

  it("forwards model/effort/max-turns hints on claude's declared ladder", () => {
    const spec = HarnessRunSpec.parse({
      session_id: "ses-test",
      intent: "review",
      prompt: "review",
      cwd: "/tmp",
      access: "readonly",
      model_hint: "opus",
      // claude --effort accepts the full low..max ladder (verified v2.1.165),
      // so `max` passes through unclamped.
      effort_hint: "max",
      max_turns: 12,
    });
    expect(claudeArgsForSpec(spec)).toEqual([
      "-p",
      "--input-format",
      "text",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "plan",
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-chrome",
      "--model",
      "opus",
      "--effort",
      "max",
      "--max-turns",
      "12",
      "--tools",
      "Read,Glob,Grep,WebSearch,WebFetch,AskUserQuestion",
      "--allowedTools",
      "Read,Glob,Grep,WebSearch,WebFetch",
      "--disallowedTools",
      "Bash,Write,Edit,MultiEdit,NotebookEdit,Agent,Skill",
    ]);
  });

  it("never lets a request widen the readonly built-in tool surface", () => {
    const spec = HarnessRunSpec.parse({
      session_id: "ses-readonly-widen",
      intent: "review",
      prompt: "review",
      cwd: "/tmp",
      access: "readonly",
      external_context_policy: "off",
      tool_permission_policy: {
        web: "off",
        allow: ["Bash", "Write", "Agent", "Read"],
        deny: ["Glob"],
      },
    });
    const args = claudeArgsForSpec(spec);
    const tools = args[args.indexOf("--tools") + 1];
    const allowed = args[args.indexOf("--allowedTools") + 1];
    const denied = args[args.indexOf("--disallowedTools") + 1];
    expect(tools).toBe("Read,Grep,AskUserQuestion");
    expect(allowed).toBe("Read,Grep");
    expect(denied).toContain("Bash");
    expect(denied).toContain("Write");
    expect(denied).toContain("Agent");
    expect(denied).toContain("Glob");
  });

  it("asks for the stdin replay echo on the interactive argv only (the live-input receipt), never on a one-shot run", () => {
    const spec = HarnessRunSpec.parse({
      session_id: "ses-replay-flag",
      intent: "implement",
      prompt: "do it",
      cwd: "/tmp",
      access: "full",
    });
    const interactive = claudeArgsForSpec(spec, true);
    expect(interactive).toContain("--replay-user-messages");
    expect(interactive).toContain("--input-format");
    // One-shot runs pipe no stdin frames, so there is nothing to echo.
    const oneShot = claudeArgsForSpec(spec, false);
    expect(oneShot).not.toContain("--replay-user-messages");
    expect(oneShot).not.toContain("do it");
    expect(oneShot[oneShot.indexOf("--input-format") + 1]).toBe("text");
  });

  it("keeps the readonly AskUserQuestion channel open without pre-approving it", () => {
    const spec = HarnessRunSpec.parse({
      session_id: "ses-readonly-ask",
      intent: "review",
      prompt: "review",
      cwd: "/tmp",
      access: "readonly",
    });
    const args = claudeArgsForSpec(spec, true);
    const tools = (args[args.indexOf("--tools") + 1] ?? "").split(",");
    const allowed = (args[args.indexOf("--allowedTools") + 1] ?? "").split(",");
    const denied = (args[args.indexOf("--disallowedTools") + 1] ?? "").split(",");
    // In --tools so the readonly interactive run can raise questions at all…
    expect(tools).toContain("AskUserQuestion");
    // …but NOT in --allowedTools: pre-approval would suppress the
    // control_request the interaction bridge listens for.
    expect(allowed).not.toContain("AskUserQuestion");
    // The mutation surface stays denied.
    for (const tool of ["Bash", "Write", "Edit"]) expect(denied).toContain(tool);
  });

  it("maps web policy off to comma-form disallowed tools and merges user deny lists", () => {
    const spec = HarnessRunSpec.parse({
      session_id: "ses-test",
      intent: "implement",
      prompt: "do it",
      cwd: "/tmp",
      access: "workspace_write",
      external_context_policy: "off",
      tool_permission_policy: { web: "off", allow: [], deny: ["Bash(rm:*)"] },
    });
    const args = claudeArgsForSpec(spec);
    const denyIdx = args.indexOf("--disallowedTools");
    expect(denyIdx).toBeGreaterThan(-1);
    const denyValue = args[denyIdx + 1] ?? "";
    expect(denyValue).toContain("WebSearch");
    expect(denyValue).toContain("WebFetch");
    expect(denyValue).toContain("Bash(rm:*)");
    // workspace_write pre-approves bare Bash (the capability-loss fix); the
    // caller's narrower deny PATTERN rides beside it and wins by precedence.
    const allowValue = args[args.indexOf("--allowedTools") + 1] ?? "";
    expect(allowValue).toContain("Bash");
  });

  it("workspace_write pre-approves Bash; readonly and an explicit deny do not", () => {
    // Live-verified (claude 2.1.221): under acceptEdits the interaction
    // bridge denies every non-edit-shaped command (python3/pytest/curl) and
    // neither dontAsk nor auto helps — only the allowlist restores the
    // declared workspace_write capability. Claude has no FS/network sandbox,
    // so this is BROADER than codex's seatbelt: disclosed as the typed
    // write_mechanism="tool_policy" capability, never a name branch.
    const base = {
      session_id: "ses-test",
      intent: "implement" as const,
      prompt: "x",
      cwd: "/tmp",
      external_context_policy: "live" as const,
      tool_permission_policy: { web: "live" as const, allow: [], deny: [] },
    };
    const write = claudeArgsForSpec(HarnessRunSpec.parse({ ...base, access: "workspace_write" }));
    const writeAllow = (write[write.indexOf("--allowedTools") + 1] ?? "").split(",");
    expect(writeAllow).toContain("Bash");

    const readonly = claudeArgsForSpec(HarnessRunSpec.parse({ ...base, access: "readonly" }));
    const roAllow = (readonly[readonly.indexOf("--allowedTools") + 1] ?? "").split(",");
    expect(roAllow).not.toContain("Bash");
    const roDeny = (readonly[readonly.indexOf("--disallowedTools") + 1] ?? "").split(",");
    expect(roDeny).toContain("Bash");

    const denied = claudeArgsForSpec(
      HarnessRunSpec.parse({
        ...base,
        access: "workspace_write",
        tool_permission_policy: { web: "live" as const, allow: [], deny: ["Bash"] },
      }),
    );
    const deniedAllow = (denied[denied.indexOf("--allowedTools") + 1] ?? "").split(",");
    expect(deniedAllow).not.toContain("Bash");
  });

  it("workspace_write pre-approves the read tools outside the working folder; a caller's narrowing wins", () => {
    // A delegated run whose subject sits beside its own working folder reads it
    // in place; acceptEdits alone leaves Read/Glob/Grep there to the bridge,
    // which denies them. Claude applies a Read(...) allow pattern to the whole
    // read family, so it keeps all three bare tools out; deny rules win on
    // their own, so a deny pattern keeps them and a bare deny skips one tool.
    const base = {
      session_id: "ses-test",
      intent: "implement" as const,
      prompt: "x",
      cwd: "/tmp/seat",
      external_context_policy: "live" as const,
    };
    const allowOf = (args: string[]) => {
      expect(args).toContain("--allowedTools");
      return (args[args.indexOf("--allowedTools") + 1] ?? "").split(",");
    };
    const argsFor = (
      access: "workspace_write" | "full" | "inherit_native",
      allow: string[],
      deny: string[],
    ) =>
      claudeArgsForSpec(
        HarnessRunSpec.parse({
          ...base,
          access,
          tool_permission_policy: { web: "live" as const, allow, deny },
        }),
      );
    const write = argsFor("workspace_write", [], []);
    expect(allowOf(write)).toEqual(expect.arrayContaining(["Read", "Glob", "Grep", "Bash"]));
    expect(
      write.slice(write.indexOf("--permission-mode"), write.indexOf("--permission-mode") + 2),
    ).toEqual(["--permission-mode", "acceptEdits"]);

    for (const pattern of ["Read(./**)", "Grep(src/**)"]) {
      const narrowed = allowOf(argsFor("workspace_write", [pattern], []));
      expect(narrowed).toEqual(expect.arrayContaining([pattern, "Bash"]));
      for (const tool of ["Read", "Glob", "Grep"]) expect(narrowed).not.toContain(tool);
    }

    const denyPattern = argsFor("workspace_write", [], ["Read(./.env)"]);
    expect(allowOf(denyPattern)).toEqual(expect.arrayContaining(["Read", "Glob", "Grep", "Bash"]));
    expect(denyPattern[denyPattern.indexOf("--disallowedTools") + 1]).toBe("Read(./.env)");

    const bareDeny = allowOf(argsFor("workspace_write", [], ["Grep"]));
    expect(bareDeny).toEqual(expect.arrayContaining(["Read", "Glob", "Bash"]));
    expect(bareDeny).not.toContain("Grep");

    for (const access of ["full", "inherit_native"] as const) {
      expect(allowOf(argsFor(access, [], []))).not.toContain("Read");
    }
  });

  it("Bash pre-approval never widens inherit_native or a caller-scoped shell", () => {
    const base = {
      session_id: "ses-test",
      intent: "implement" as const,
      prompt: "x",
      cwd: "/tmp",
      external_context_policy: "live" as const,
    };
    // inherit_native defers to the user's own claude settings — injecting
    // --allowedTools Bash would silently override them.
    const native = claudeArgsForSpec(
      HarnessRunSpec.parse({
        ...base,
        access: "inherit_native",
        tool_permission_policy: { web: "live" as const, allow: [], deny: [] },
      }),
    );
    const nativeAllow = native.indexOf("--allowedTools");
    expect(nativeAllow === -1 || !native[nativeAllow + 1]?.split(",").includes("Bash")).toBe(true);

    // A caller who SCOPED the shell with a Bash(...) allow pattern made an
    // explicit narrowing; bare Bash must not ride beside it.
    const scoped = claudeArgsForSpec(
      HarnessRunSpec.parse({
        ...base,
        access: "workspace_write",
        tool_permission_policy: { web: "live" as const, allow: ["Bash(git *)"], deny: [] },
      }),
    );
    const scopedAllow = (scoped[scoped.indexOf("--allowedTools") + 1] ?? "").split(",");
    expect(scopedAllow).toContain("Bash(git *)");
    expect(scopedAllow).not.toContain("Bash");
  });

  it("a caller deny of AskUserQuestion keeps it out of readonly --tools", () => {
    const spec = HarnessRunSpec.parse({
      session_id: "ses-test",
      intent: "explain",
      prompt: "x",
      cwd: "/tmp",
      access: "readonly",
      external_context_policy: "live",
      tool_permission_policy: { web: "live", allow: [], deny: ["AskUserQuestion"] },
    });
    const args = claudeArgsForSpec(spec, true);
    const tools = (args[args.indexOf("--tools") + 1] ?? "").split(",");
    expect(tools).not.toContain("AskUserQuestion");
  });

  it("translates a headless ExitPlanMode error result to a benign thinking event", () => {
    const parse = createClaudeParser();
    parse(
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "toolu_p", name: "ExitPlanMode", input: { plan: "The plan." } },
          ],
        },
      },
      "s1",
    );
    const out = parse(
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_p",
              is_error: true,
              content: "needs approval",
            },
          ],
        },
      },
      "s1",
    ) as HarnessEvent[];
    expect(out).toHaveLength(1);
    expect(out[0]?.type).toBe("thinking");
    expect(out[0]?.text).toContain("plan mode ended");
  });

  it("records an AskUserQuestion error result neutrally with its native detail: a benign thinking event, never a decline or a blocking tool error (#622)", () => {
    const parse = createClaudeParser();
    parse(askFrame("toolu_q"), "s1");
    const out = parse(
      errorResultFrame("toolu_q", "Tool permission request failed: AbortError: Stream closed"),
      "s1",
    ) as HarnessEvent[];
    expect(out).toEqual([
      {
        type: "thinking",
        session_id: "s1",
        ts: expect.any(String),
        text: "AskUserQuestion returned an error instead of answers: Tool permission request failed: AbortError: Stream closed",
        payload: { tool: "AskUserQuestion", tool_use_id: "toolu_q" },
      },
    ]);
    // Neither a decline claim nor an unrecovered tool error over a flow-control tool.
    expect(out[0]?.text).not.toMatch(/declin|no user answer/i);
    expect(out.some((event) => event.type === "tool_result")).toBe(false);
    expect(() => HarnessEvent.parse(out[0])).not.toThrow();
  });

  it("names the session input Claudexor observed when a question was asked, by its tool-use id (#622)", () => {
    let input: "open" | "closed" | "none" = "open";
    const parse = createClaudeParser({ questionInput: () => input });
    parse(askFrame("toolu_open"), "s1");
    input = "closed";
    parse(askFrame("toolu_late"), "s1");
    // The result order differs from the ask order: each keeps the state it was asked under.
    const late = parse(errorResultFrame("toolu_late", "Stream closed"), "s1") as HarnessEvent[];
    const open = parse(errorResultFrame("toolu_open", "No user answer"), "s1") as HarnessEvent[];
    expect(late[0]?.text).toBe(
      "AskUserQuestion returned an error instead of answers; this session's input was already closed when Claudexor read the question: Stream closed",
    );
    expect(late[0]?.payload).toEqual({
      tool: "AskUserQuestion",
      tool_use_id: "toolu_late",
      session_input: "closed",
    });
    expect(open[0]?.text).toBe(
      "AskUserQuestion returned an error instead of answers: No user answer",
    );
    expect(open[0]?.payload?.["session_input"]).toBe("open");
    const headless = createClaudeParser({ questionInput: () => "none" });
    headless(askFrame("toolu_h"), "s2");
    const none = headless(errorResultFrame("toolu_h", "not available"), "s2") as HarnessEvent[];
    expect(none[0]?.text).toBe(
      "AskUserQuestion returned an error instead of answers; this run has no answer channel: not available",
    );
    expect(none[0]?.payload?.["session_input"]).toBe("none");
  });

  it("retires every question at its own result, answered or failed: many of both leave nothing remembered (#622)", () => {
    let input: ClaudeQuestionInput = "open";
    const tracker = createClaudeQuestionTracker(() => input);
    const parse = createClaudeParser({ questionInput: () => input });
    for (let i = 0; i < 200; i++) {
      input = i % 3 === 0 ? "closed" : "open";
      const failed = i % 2 === 1;
      tracker.asked(`toolu-${i}`);
      const record = tracker.result(`toolu-${i}`, failed, "detail", "s1", "ts");
      // An answered question has no record; a failed one keeps its own state.
      expect(record?.payload?.["session_input"] ?? null).toBe(failed ? input : null);
      // The parser routes both through the same tracker: an answered question
      // is an ordinary ok result, a failed one the benign record.
      parse(askFrame(`toolu-${i}`), "s1");
      const out = parse(
        {
          type: "user",
          message: {
            content: [
              { type: "tool_result", tool_use_id: `toolu-${i}`, is_error: failed, content: "x" },
            ],
          },
        },
        "s1",
      ) as HarnessEvent[];
      expect(out.map((event) => event.type)).toEqual([failed ? "thinking" : "tool_result"]);
    }
    // A later result naming any of them finds nothing remembered.
    input = "closed";
    for (let i = 0; i < 200; i++)
      expect(tracker.result(`toolu-${i}`, true, "", "s1", "ts")?.payload).toEqual({
        tool: "AskUserQuestion",
        tool_use_id: `toolu-${i}`,
      });
  });

  it("keeps a real work-tool error a visible tool_result error beside a question's benign record", () => {
    const parse = createClaudeParser({ questionInput: () => "closed" });
    parse(
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "make check" } },
          ],
        },
      },
      "s1",
    );
    const out = parse(errorResultFrame("toolu_bash", "exit status 2"), "s1") as HarnessEvent[];
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      type: "tool_result",
      text: "tool_result: error: exit status 2",
      tool: { name: "Bash", use_id: "toolu_bash", status: "error", error_summary: "exit status 2" },
    });
  });

  it("records an AskUserQuestion permission request the closed session could not route, with its exact input and ids (#622)", () => {
    const input = {
      questions: [
        {
          question: "Which fixture module should the new test use?",
          header: "Fixture",
          options: [
            { label: "Shared", description: "The existing shared module" },
            { label: "Local", description: "A new local helper" },
          ],
          multiSelect: false,
        },
      ],
    };
    const request = {
      type: "control_request",
      request_id: "ask-late",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        input,
        tool_use_id: "toolu_late",
      },
    };
    const closed = createClaudeParser({ questionInput: () => "closed" })(request, "s1");
    expect(closed).toEqual([
      {
        type: "status",
        session_id: "s1",
        ts: expect.any(String),
        text: "AskUserQuestion ask-late could not be answered: this session's input was already closed when Claudexor read the request",
        payload: {
          code: "interaction_answer_unavailable",
          reason: "input_closed",
          interaction_id: "ask-late",
          tool_use_id: "toolu_late",
          input,
        },
      },
    ]);
    expect(() => HarnessEvent.parse(closed![0])).not.toThrow();
    // One-shot input: the run never had an answer channel.
    expect(
      createClaudeParser({ questionInput: () => "none" })(request, "s1")?.[0]?.payload,
    ).toMatchObject({ reason: "no_answer_channel", interaction_id: "ask-late" });
    // Without session knowledge (fixture replays) or for other control requests,
    // nothing is claimed: the frame stays unrecognized as before.
    expect(parseClaudeEvent(request, "s1")).toBeNull();
    expect(
      createClaudeParser({ questionInput: () => "closed" })(
        { ...request, request: { ...request.request, tool_name: "Bash" } },
        "s1",
      ),
    ).toBeNull();
  });

  it("builds interactive args with stream-json input, stdio permission prompts, and the prompt on stdin", () => {
    const spec = HarnessRunSpec.parse({
      session_id: "ses-test",
      intent: "plan",
      prompt: "make a plan",
      cwd: "/tmp",
      access: "readonly",
    });
    const args = claudeArgsForSpec(spec, true);
    expect(args).toContain("--input-format");
    expect(args).toContain("stream-json");
    // Live-verified switch: without it the CLI auto-denies AskUserQuestion
    // instead of raising a control_request (fixtures/protocol/control-handshake.jsonl).
    const promptToolIdx = args.indexOf("--permission-prompt-tool");
    expect(promptToolIdx).toBeGreaterThan(-1);
    expect(args[promptToolIdx + 1]).toBe("stdio");
    // The prompt must NOT travel as an argv prompt in interactive mode.
    expect(args).not.toContain("make a plan");
    // One-shot mode owns text stdin without control-channel flags.
    const oneShot = claudeArgsForSpec(spec);
    expect(oneShot).not.toContain("make a plan");
    expect(oneShot[oneShot.indexOf("--input-format") + 1]).toBe("text");
    expect(oneShot).not.toContain("--permission-prompt-tool");
  });

  it("recognizes control-protocol plumbing frames without counting them as dropped", () => {
    expect(
      parseClaudeEvent(
        {
          type: "control_response",
          response: { subtype: "success", request_id: "req_claudexor_init" },
        },
        "s1",
      ),
    ).toEqual([]);
    expect(parseClaudeEvent({ type: "control_cancel_request" }, "s1")).toEqual([]);
  });
});

describe("plan progress", () => {
  it("accumulates TaskCreate/TaskUpdate into a whole-list plan_progress (current claude surface)", () => {
    const sid = "s-task-" + Math.random();
    const call = (name: string, input: Record<string, unknown>) =>
      parseClaudeEvent(
        { type: "assistant", message: { content: [{ type: "tool_use", id: "t", name, input }] } },
        sid,
      )?.find((e) => e.type === "tool_call");
    const c1 = call("TaskCreate", {
      subject: "step one",
      description: "d",
      activeForm: "doing one",
    });
    expect(c1?.plan_progress?.items).toEqual([
      { id: "claude-1", title: "step one", status: "pending" },
    ]);
    call("TaskCreate", { subject: "step two" });
    const upd = call("TaskUpdate", { taskId: "1", status: "in_progress" });
    expect(upd?.plan_progress?.items).toEqual([
      { id: "claude-1", title: "step one", status: "in_progress" },
      { id: "claude-2", title: "step two", status: "pending" },
    ]);
    const done = call("TaskUpdate", { taskId: "1", status: "completed" });
    expect(done?.plan_progress?.items?.[0]?.status).toBe("completed");
    // RESUMED-SESSION honesty: an unknown task id CREATES the entry with the
    // CLI's own numbering (the accumulator started fresh mid-conversation).
    const resumed = call("TaskUpdate", { taskId: "99", status: "completed" });
    expect(resumed?.plan_progress?.items?.find((i) => i.id === "claude-99")?.status).toBe(
      "completed",
    );
    // A status-less update is still a no-op (nothing to record).
    const noop = call("TaskUpdate", { taskId: "1" });
    expect(noop?.plan_progress).toBeUndefined();
    const duplicate = call("TaskUpdate", { taskId: "1", status: "completed" });
    expect(duplicate?.plan_progress).toBeUndefined();
  });

  it("maps TodoWrite todos to the TYPED plan_progress field on the tool_call event", () => {
    const sid = `s-todo-${Math.random()}`;
    const raw = {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "TodoWrite",
            input: {
              todos: [
                { content: "write tests", status: "completed", activeForm: "writing tests" },
                { content: "fix bug", status: "in_progress", activeForm: "fixing bug" },
                { content: "ship", status: "pending", activeForm: "shipping" },
              ],
            },
          },
        ],
      },
    };
    const out = parseClaudeEvent(raw, sid);
    const ev = out?.find((e) => e.type === "tool_call");
    expect(ev?.plan_progress?.items).toEqual([
      { id: "claude-0", title: "write tests", status: "completed" },
      { id: "claude-1", title: "fix bug", status: "in_progress" },
      { id: "claude-2", title: "ship", status: "pending" },
    ]);
    const replay = parseClaudeEvent(raw, sid)?.find((e) => e.type === "tool_call");
    expect(replay?.plan_progress).toBeUndefined();
  });
});

describe("structured output flag", () => {
  it("claudeArgsForSpec adds inline --json-schema only when output_schema is set", async () => {
    const { claudeArgsForSpec } = await import("./index.js");
    const { HarnessRunSpec } = await import("@claudexor/schema");
    const spec = HarnessRunSpec.parse({
      session_id: "s1",
      intent: "explain",
      prompt: "plan",
      cwd: "/tmp",
      access: "readonly",
      output_schema: { type: "object", properties: { tool_calls: { type: "array" } } },
    });
    const args = claudeArgsForSpec(spec);
    const i = args.indexOf("--json-schema");
    expect(i).toBeGreaterThan(-1);
    expect(JSON.parse(args[i + 1]!)).toMatchObject({ type: "object" });
    const bare = claudeArgsForSpec(
      HarnessRunSpec.parse({
        session_id: "s2",
        intent: "explain",
        prompt: "q",
        cwd: "/tmp",
        access: "readonly",
      }),
    );
    expect(bare).not.toContain("--json-schema");
  });
});

describe("claude normalized input measurement", () => {
  function normalized(usage: Record<string, unknown>) {
    return parseClaudeEvent({ type: "result", usage }, "counters")?.find(
      (event) => event.type === "usage",
    )?.usage?.input_token_usage;
  }
  it("keeps reads and writes separate, including measured zero", () => {
    expect(
      normalized({
        input_tokens: 100,
        cache_read_input_tokens: 80,
        cache_creation_input_tokens: 10,
      }),
    ).toEqual({
      total_tokens: 190,
      cache_read_tokens: 80,
      cache_write_tokens: 10,
    });
    expect(
      normalized({ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
    ).toEqual({
      total_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
    });
  });
  it.each([0, 1, 2])("preserves each independently missing component %s", (missing) => {
    const fields = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
    const native: Record<string, unknown> = Object.fromEntries(
      fields.map((field, index) => [field, [100, 80, 10][index]]),
    );
    delete native[fields[missing]!];
    expect(normalized(native)).toEqual({
      total_tokens: null,
      cache_read_tokens: missing === 1 ? null : 80,
      cache_write_tokens: missing === 2 ? null : 10,
    });
  });
  it.each([undefined, null, -1, 0.5, "10", Infinity, NaN])(
    "preserves unknown write rather than treating %j as zero",
    (value) => {
      expect(
        normalized({
          input_tokens: 100,
          cache_read_input_tokens: 80,
          cache_creation_input_tokens: value,
        }),
      ).toEqual({
        total_tokens: null,
        cache_read_tokens: 80,
        cache_write_tokens: null,
      });
    },
  );
});

/**
 * Native queue fold (live-input.ts): a live message that arrives during the
 * final text runs as the NEXT native turn of the same process, so one run can
 * carry two `system/init` and two `result` frames with a CUMULATIVE
 * total_cost_usd. Recorded on 2.1.283 (fixtures/stream-json/).
 */
describe("claude parser: multi-turn session folding", () => {
  const init = {
    type: "system",
    subtype: "init",
    model: "claude-sonnet-5",
    session_id: "native-1",
  };
  const resultWithCost = (total: number) => ({
    type: "result",
    subtype: "success",
    total_cost_usd: total,
    usage: { input_tokens: 10, output_tokens: 5 },
    result: "ok",
  });

  it("emits ONE started across two inits; an init after a result is a typed native_turn_started status", () => {
    const parse = createClaudeParser();
    const first = parse(init, "s1") as HarnessEvent[];
    expect(first.map((e) => e.type)).toEqual(["started"]);
    // The recorded boundary: result#1 closes the first native turn, then the
    // same process re-inits for the queued message (an init with NO result
    // before it is still a fresh start — see the required-MCP re-init pins).
    parse(resultWithCost(0.1), "s1");
    const second = parse(init, "s1") as HarnessEvent[];
    expect(second).toEqual([
      expect.objectContaining({
        type: "status",
        payload: { code: "native_turn_started", turn: 2 },
      }),
    ]);
    expect(second.some((e) => e.type === "started")).toBe(false);
    for (const ev of [...first, ...second]) expect(() => HarnessEvent.parse(ev)).not.toThrow();
  });

  it("emits the first result's cost in full and every later result's cost as the delta of the cumulative total", () => {
    const parse = createClaudeParser();
    const first = parse(resultWithCost(0.0963518), "s1") as HarnessEvent[];
    expect(first.find((e) => e.type === "usage")?.usage?.cost_usd).toBe(0.0963518);
    const second = parse(resultWithCost(0.114749), "s1") as HarnessEvent[];
    expect(second.find((e) => e.type === "usage")?.usage?.cost_usd).toBeCloseTo(0.0183972, 10);
    expect(second.some((e) => e.type === "status")).toBe(false);
    // Tokens stay per turn (never differenced).
    expect(second.find((e) => e.type === "usage")?.usage?.input_tokens).toBe(10);
    // A fresh parser (another run) starts from the full value again: the
    // cumulative memory is per parser, never shared across runs.
    const other = createClaudeParser()(resultWithCost(0.5), "s2") as HarnessEvent[];
    expect(other.find((e) => e.type === "usage")?.usage?.cost_usd).toBe(0.5);
    // A result without total_cost_usd leaves the cost unknown and the memory untouched.
    const unknown = parse({ type: "result", subtype: "success", result: "ok" }, "s1");
    expect(unknown?.find((e) => e.type === "usage")?.usage?.cost_usd).toBeUndefined();
    const third = parse(resultWithCost(0.2), "s1") as HarnessEvent[];
    expect(third.find((e) => e.type === "usage")?.usage?.cost_usd).toBeCloseTo(0.085251, 10);
  });

  it("clamps a negative delta to 0 and discloses it as a status event", () => {
    const parse = createClaudeParser();
    parse(resultWithCost(0.2), "s1");
    const out = parse(resultWithCost(0.15), "s1") as HarnessEvent[];
    expect(out.find((e) => e.type === "usage")?.usage?.cost_usd).toBe(0);
    expect(out).toContainEqual(
      expect.objectContaining({
        type: "status",
        payload: { code: "usage_cost_delta_negative", total_cost_usd: 0.15, previous: 0.2 },
      }),
    );
  });

  it("treats the --replay-user-messages echo and command_lifecycle frames as recognized plumbing (no events, never dropped)", () => {
    const parse = createClaudeParser();
    expect(
      parse(
        {
          type: "user",
          isReplay: true,
          uuid: "u-1",
          message: { role: "user", content: [{ type: "text", text: "Also say MANGO." }] },
        },
        "s1",
      ),
    ).toEqual([]);
    expect(
      parse({ type: "command_lifecycle", command_uuid: "u-1", state: "queued" }, "s1"),
    ).toEqual([]);
    // A non-replay user frame with a tool_result still parses as before.
    parse(
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "toolu_r", name: "Bash", input: { command: "echo" } }],
        },
      },
      "s1",
    );
    const out = parse(
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_r", content: "ok" }] },
      },
      "s1",
    ) as HarnessEvent[];
    expect(out.map((e) => e.type)).toEqual(["tool_result"]);
  });
});

describe("tool targets are the agent's own actions, kept exact (INV-146)", () => {
  it("keeps a credential-shaped command in the tool target", () => {
    const token = ["ghp", "q7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0Yc2Ae9U"].join("_");
    const out = parseClaudeEvent(
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "Bash",
              input: { command: `curl -H "Authorization: ${token}"` },
            },
          ],
        },
      },
      "s1",
    );
    expect(out?.[0]?.tool?.target).toBe(`Bash: curl -H "Authorization: ${token}"`);
  });
});

describe("claude command result: observed end versus request or handoff (#450)", () => {
  const fixture = (name: string) =>
    readFileSync(fileURLToPath(new URL(`../fixtures/stream-json/${name}`, import.meta.url)), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { direction: string; frame: unknown })
      .filter((record) => record.direction === "cli->client")
      .map((record) => record.frame);
  const commandResults = (frames: unknown[]) => {
    const parse = createClaudeParser();
    return frames
      .flatMap((frame) => parse(frame, "s1") ?? [])
      .filter((e) => e.type === "tool_result" && e.tool?.kind === "command");
  };
  const bash = (id: string, input: Record<string, unknown> = { command: "make test" }) => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name: "Bash", input }] },
  });
  const started = (id: string, is_backgrounded: boolean, task = `task-${id}`) => ({
    type: "system",
    subtype: "task_started",
    task_id: task,
    tool_use_id: id,
    is_backgrounded,
    task_type: "local_bash",
  });
  const notified = (id: string, status: string, task = `task-${id}`) => ({
    type: "system",
    subtype: "task_notification",
    task_id: task,
    tool_use_id: id,
    status,
  });
  const result = (id: string, is_error = false, tool_use_result?: Record<string, unknown>) => ({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, content: "x", is_error }] },
    ...(tool_use_result ? { tool_use_result } : {}),
  });
  // The synchronous structured result the recorded 2.1.283 CLI attaches to a quick Bash.
  const sync = (extra: Record<string, unknown> = {}) => ({
    stdout: "x",
    stderr: "",
    interrupted: false,
    isImage: false,
    noOutputExpected: false,
    ...extra,
  });
  const rows = (events: HarnessEvent[]) =>
    events.map((e) => [e.tool?.use_id, e.tool?.status, e.payload?.["code"]]);

  it("types the recorded quick foreground result by its synchronous structured result", () => {
    // Recorded 2.1.283: no task frames; the result frame carries `tool_use_result`.
    expect(rows(commandResults(fixture("recorded-live-final-text-2.1.283.jsonl")))).toEqual([
      ["toolu_fixture-4", "ok", COMMAND_EXIT_OBSERVED],
    ]);
  });

  it("never reads an end from an interrupted, unrecognized or shared structured result", () => {
    const tool = (
      id: string,
      name: string,
      input: Record<string, unknown> = { command: "ls" },
    ) => ({
      type: "assistant",
      message: { content: [{ type: "tool_use", id, name, input }] },
    });
    const twoResults = {
      type: "user",
      message: {
        content: ["t-pair-1", "t-pair-2"].map((id) => ({
          type: "tool_result",
          tool_use_id: id,
          content: "x",
          is_error: false,
        })),
      },
      tool_use_result: sync(),
    };
    expect(
      rows(
        commandResults([
          bash("t-quick"),
          result("t-quick", false, sync()),
          bash("t-interrupted"),
          result("t-interrupted", false, sync({ interrupted: true })),
          // A key outside the recorded synchronous shape (here a background id) proves no end.
          bash("t-moved"),
          started("t-moved", false),
          result("t-moved", false, sync({ backgroundTaskId: "task-t-moved" })),
          // The call's own result contradicts a completed foreground task: it decides.
          bash("t-done-int"),
          started("t-done-int", false),
          notified("t-done-int", "completed"),
          result("t-done-int", false, sync({ interrupted: true })),
          bash("t-done-moved"),
          started("t-done-moved", false),
          notified("t-done-moved", "completed"),
          result("t-done-moved", false, sync({ backgroundTaskId: "task-t-done-moved" })),
          // The input asked for a background run; the start said background.
          bash("t-asked", { command: "make watch", run_in_background: true }),
          result("t-asked", false, sync()),
          bash("t-bg-start"),
          started("t-bg-start", true),
          result("t-bg-start", false, sync()),
          // A start that does not say foreground is no foreground claim.
          bash("t-unsaid"),
          { ...started("t-unsaid", false), is_backgrounded: undefined },
          result("t-unsaid", false, sync()),
          // One structured result for two calls belongs to neither; only an
          // independent completed foreground task proves its own call's end.
          bash("t-pair-1"),
          bash("t-pair-2"),
          started("t-pair-1", false),
          notified("t-pair-1", "completed"),
          twoResults,
          // No structured result at all: the shape of a result before this observation.
          bash("t-plain"),
          result("t-plain"),
          // Claude's built-in PowerShell runs a command too; BashOutput ends none.
          tool("t-ps", "PowerShell"),
          result("t-ps", false, sync()),
          tool("t-output", "BashOutput", { bash_id: "task-1" }),
          result("t-output", false, sync()),
        ]),
      ),
    ).toEqual([
      ["t-quick", "ok", COMMAND_EXIT_OBSERVED],
      ["t-interrupted", "ok", undefined],
      ["t-moved", "ok", undefined],
      ["t-done-int", "ok", undefined],
      ["t-done-moved", "ok", undefined],
      ["t-asked", "ok", undefined],
      ["t-bg-start", "ok", undefined],
      ["t-unsaid", "ok", undefined],
      ["t-pair-1", "ok", COMMAND_EXIT_OBSERVED],
      ["t-pair-2", "ok", undefined],
      ["t-plain", "ok", undefined],
      ["t-ps", "ok", COMMAND_EXIT_OBSERVED],
      ["t-output", "ok", undefined],
    ]);
  });

  it("reads a user text message (string content) as no tool results", () => {
    // The shape the client sends (outgoing in protocol/control-handshake.jsonl line 2);
    // a parser that meets it must stay harmless, not read it as results.
    const parse = createClaudeParser();
    expect(
      parse(
        {
          type: "user",
          message: { role: "user", content: "Reply DONE." },
          parent_tool_use_id: null,
        },
        "s1",
      ),
    ).toEqual([]);
  });

  it("types the recorded foreground completions and nothing on the background handoff", () => {
    // Recorded 2.1.283: task_started is_backgrounded:false, then task_notification
    // completed for the same task, then the result.
    expect(rows(commandResults(fixture("recorded-live-fold-2.1.283.jsonl")))).toEqual([
      ["toolu_fixture-4", "ok", COMMAND_EXIT_OBSERVED],
      ["toolu_fixture-5", "ok", COMMAND_EXIT_OBSERVED],
    ]);
    // The background handoff's result returns before its task completes.
    const handoff = commandResults(fixture("scripted-quota-refusal.jsonl"));
    expect(rows(handoff)).toEqual([["toolu_fixture-q2", "ok", undefined]]);
    // The reported status and the command facts every other reader uses stay as they were.
    for (const event of handoff) {
      expect(event).not.toHaveProperty("payload");
      expect(event.tool).not.toHaveProperty("command_outcome");
      expect(event.tool).not.toHaveProperty("exit_code");
    }
  });

  it("needs the same call's foreground start and its completed task, never a request or a start", () => {
    expect(
      rows(
        commandResults([
          // Started in the foreground, no completion before the result.
          bash("t-started"),
          started("t-started", false),
          result("t-started"),
          // A completion naming another task of the call, and one naming no open call.
          bash("t-other"),
          started("t-other", false),
          notified("t-other", "completed", "task-elsewhere"),
          notified("t-unknown", "completed"),
          result("t-other"),
          // A background task that completed: still no foreground end.
          bash("t-back", { command: "make watch", run_in_background: true }),
          started("t-back", true),
          notified("t-back", "completed"),
          result("t-back"),
          // A completion that is not `completed`, and a completed foreground error.
          bash("t-stopped"),
          started("t-stopped", false),
          notified("t-stopped", "stopped"),
          result("t-stopped"),
          bash("t-failed"),
          started("t-failed", false),
          notified("t-failed", "completed"),
          result("t-failed", true),
          // The positive case.
          bash("t-done"),
          started("t-done", false),
          notified("t-done", "completed"),
          result("t-done"),
        ]),
      ),
    ).toEqual([
      ["t-started", "ok", undefined],
      ["t-other", "ok", undefined],
      ["t-back", "ok", undefined],
      ["t-stopped", "ok", undefined],
      ["t-failed", "error", undefined],
      ["t-done", "ok", COMMAND_EXIT_OBSERVED],
    ]);
  });
});
