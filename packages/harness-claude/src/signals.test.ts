import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HarnessEvent } from "@claudexor/schema";
import { createClaudeParser } from "./parse.js";

/**
 * D-16c fixture-parity: the SIGNAL-bearing claude frames (context
 * exhaustion, compaction boundary, the typed rate-limit heartbeat) map onto
 * typed HarnessEvents — never dropped, never prose-matched. These fixtures
 * live in fixtures/signals/ (out of the top-level conformance loop, which
 * asserts tool/usage shapes every fixture must carry).
 */
const SIGNALS = fileURLToPath(new URL("../fixtures/signals", import.meta.url));

function parseFixture(name: string): HarnessEvent[] {
  const parser = createClaudeParser();
  const out: HarnessEvent[] = [];
  let dropped = 0;
  for (const line of readFileSync(`${SIGNALS}/${name}`, "utf8").split("\n").filter(Boolean)) {
    const events = parser(JSON.parse(line), "sig");
    if (events === null) {
      dropped += 1;
      continue;
    }
    for (const ev of events) {
      expect(() => HarnessEvent.parse(ev)).not.toThrow();
      out.push(ev);
    }
  }
  // Every frame in these captures is recognized plumbing or a typed signal:
  // a clean run must never report a dropped event (QA-015).
  expect(dropped).toBe(0);
  return out;
}

describe("claude D-16 signal fixtures", () => {
  it("required-mcp-connected: preserves the current native startup status", () => {
    const parser = createClaudeParser({ requiredMcpServers: ["claudexor"] });
    const raw = JSON.parse(
      readFileSync(join(SIGNALS, "required-mcp-connected.jsonl"), "utf8").trim(),
    );
    const events = parser(raw, "sig") ?? [];
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("started");
    // The native receipt passes through verbatim, including 2.1.281's `source`.
    expect(events[0]?.payload?.["mcp_servers"]).toEqual([
      { name: "claudexor", status: "connected", source: "dynamic" },
    ]);
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(() => HarnessEvent.parse(events[0])).not.toThrow();
  });

  it("preserves the historical 2.1.165 async pending startup without a fatal", () => {
    // Exact sanitized native frame from the 2026-07-26 recording. The 2.1.261
    // and 2.1.281 probes waited for handshake and emitted connected; this keeps
    // the older provisional-status regression without calling it fresh proof.
    const raw = {
      type: "system",
      subtype: "init",
      cwd: "/tmp/fixture-repo",
      session_id: "00000000-0000-4000-8000-000000000000",
      tools: ["Task", "AskUserQuestion", "Bash", "Edit", "Read", "Write", "ToolSearch"],
      mcp_servers: [{ name: "claudexor", status: "pending" }],
      model: "claude-opus-4-8[1m]",
      permissionMode: "acceptEdits",
      slash_commands: [],
      apiKeySource: "none",
      claude_code_version: "2.1.165",
      output_style: "default",
      agents: [],
      skills: [],
      plugins: [],
      analytics_disabled: false,
      product_feedback_disabled: false,
      uuid: "fixture-uuid-required-mcp-pending",
      memory_paths: { auto: "/home/user/.claude/projects/-tmp-fixture-repo/memory/" },
      fast_mode_state: "off",
    };
    const events = createClaudeParser({ requiredMcpServers: ["claudexor"] })(raw, "sig") ?? [];
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("started");
    expect(events[0]?.payload?.["mcp_servers"]).toEqual([{ name: "claudexor", status: "pending" }]);
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(() => HarnessEvent.parse(events[0])).not.toThrow();
  });

  it("terminal-prompt-too-long: capacity_exhausted (prompt_too_long), no final answer", () => {
    const events = parseFixture("terminal-prompt-too-long.jsonl");
    const ctx = events.filter((e) => e.type === "context");
    expect(ctx).toHaveLength(1);
    expect(ctx[0]?.context?.kind).toBe("capacity_exhausted");
    expect(ctx[0]?.context?.cause).toBe("prompt_too_long");
    expect(ctx[0]?.context?.native_code).toBe("prompt_too_long");
    // The is_error result prose must NOT become the authoritative final answer.
    expect(events.some((e) => e.type === "message" && e.final === true)).toBe(false);
  });

  it("compact-boundary: compaction_completed carries trigger + pre_tokens; run still completes", () => {
    const events = parseFixture("compact-boundary.jsonl");
    const ctx = events.filter((e) => e.type === "context");
    expect(ctx).toHaveLength(1);
    expect(ctx[0]?.context?.kind).toBe("compaction_completed");
    expect(ctx[0]?.context?.trigger).toBe("auto");
    expect(ctx[0]?.context?.pre_tokens).toBe(153000);
    // A completed run emits its final answer; no capacity exhaustion here.
    expect(ctx.some((e) => e.context?.kind === "capacity_exhausted")).toBe(false);
    expect(events.some((e) => e.type === "message" && e.final === true)).toBe(true);
  });

  it("terminal-completed-rate-limit-event: typed rate_limit heartbeat is recognized, not dropped, and the allowed status arms no signal", () => {
    const events = parseFixture("terminal-completed-rate-limit-event.jsonl");
    // status:"allowed" is a routine heartbeat — recognized (dropped==0 above)
    // but it must NOT emit a rate_limit signal that would arm rotation.
    expect(events.some((e) => e.rate_limit !== undefined)).toBe(false);
    const windows = events.flatMap((event) => event.quota?.constraints ?? []);
    expect(windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "five_hour", used_ratio: 0.07 }),
        expect.objectContaining({ id: "seven_day", used_ratio: 0.01 }),
      ]),
    );
    expect(windows.some((window) => window.id === "seven_day_overage_included")).toBe(false);
    expect(
      events.some(
        (event) =>
          (event.payload?.["native_quota"] as Record<string, unknown> | undefined)?.[
            "window_id"
          ] === "seven_day_overage_included",
      ),
    ).toBe(true);
    // Native system metadata is likewise recognized plumbing.
    expect(events.some((e) => e.type === "context")).toBe(false);
    expect(events.some((e) => e.type === "message" && e.final === true)).toBe(true);
  });

  it("treats the current native allowed_warning heartbeat as advisory, not a cooldown", () => {
    const events = parseFixture("allowed-warning-rate-limit-event.jsonl");
    expect(events).toHaveLength(1);
    expect(events[0]?.quota?.constraints).toEqual([
      expect.objectContaining({ id: "seven_day", used_ratio: 0.9 }),
    ]);
    expect(events[0]?.rate_limit).toBeUndefined();
  });

  it("maps a limiting rate_limit_event to a typed rate_limit signal with resets_at", () => {
    const parser = createClaudeParser();
    const out = parser(
      {
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          resetsAt: 1784774400,
          rateLimitType: "seven_day_opus",
        },
        session_id: "sig",
      },
      "sig",
    );
    expect(out).toHaveLength(2);
    const rejections = out?.filter((event) => event.rate_limit);
    expect(rejections).toHaveLength(1);
    const rejection = rejections?.[0];
    expect(out?.find((event) => event.quota)?.quota?.constraints[0]).toMatchObject({
      used_ratio: null,
      applies_to_models: ["opus"],
      applies_to_model_prefixes: ["claude-opus-"],
    });
    expect(rejection?.type).toBe("status");
    expect(rejection?.rate_limit?.resets_at).toBe(new Date(1784774400 * 1000).toISOString());
    expect(rejection?.rate_limit).toEqual(
      expect.objectContaining({
        constraint_id: "seven_day_opus",
        applies_to_models: ["opus"],
        applies_to_model_prefixes: ["claude-opus-"],
      }),
    );
    expect(() => HarnessEvent.parse(out?.[0])).not.toThrow();
  });

  it("keeps generic rejecting windows account-wide", () => {
    const out = createClaudeParser()(
      {
        type: "rate_limit_event",
        rate_limit_info: { status: "blocked", rateLimitType: "seven_day" },
        session_id: "sig",
      },
      "sig",
    );
    expect(out?.[0]?.rate_limit).toMatchObject({ resets_at: null, retry_delay_ms: null });
    expect(out?.[0]?.rate_limit).not.toHaveProperty("constraint_id");
    expect(out?.[0]?.rate_limit).not.toHaveProperty("applies_to_models");
    expect(out?.[0]?.rate_limit).not.toHaveProperty("applies_to_model_prefixes");
  });

  it("org-disabled-subscription: typed oauth_org_not_allowed status; result prose is never answer material", () => {
    const events = parseFixture("org-disabled-subscription.jsonl");
    // A1: the plain-prose entitlement failure (live incident 2026-08-17,
    // run-ea06645118d7) becomes a TYPED status event downstream consumers can
    // read (attemptTelemetry → capability_refused) — no prose governance.
    const typed = events.filter((e) => e.status?.error_category === "oauth_org_not_allowed");
    expect(typed).toHaveLength(1);
    expect(typed[0]?.type).toBe("status");
    expect(typed[0]?.payload?.["entitlement_denied"]).toBe(true);
    // A3 deliverable hygiene: the NON-SUCCESS result's prose rides a status
    // event (timeline visibility), never a message the answer assembly could
    // adopt; the mid-stream assistant message still flows (it is model output).
    expect(events.filter((e) => e.type === "message")).toHaveLength(1);
    expect(events.some((e) => e.type === "message" && e.final === true)).toBe(false);
    const resultStatus = events.find((e) => e.payload?.["non_success_result"] === true);
    expect(resultStatus?.type).toBe("status");
    expect(resultStatus?.text).toContain("organization has disabled");
  });

  it("only the exact vendor code or the recorded result proves a subscription-wide denial", () => {
    const retry = (error: string) =>
      createClaudeParser()({ type: "system", subtype: "api_retry", attempt: 1, error }, "sig")?.[0];
    expect(retry("oauth_org_not_allowed")).toMatchObject({
      status: { error_category: "oauth_org_not_allowed" },
      payload: { entitlement_denied: true },
    });
    // The fallback keeps the category and the vendor's words for diagnostics and
    // retry, but prose about one model proves nothing about the others.
    const prose = "Your organization is not allowed to use claude-opus-5-5";
    const fromProse = retry(prose);
    expect(fromProse?.status?.error_category).toBe("oauth_org_not_allowed");
    expect(fromProse?.text).toContain(prose);
    expect(fromProse?.payload?.["entitlement_denied"]).toBeUndefined();
    expect(retry("model_not_found")?.payload?.["entitlement_denied"]).toBeUndefined();
  });

  it("a successful result never emits the entitlement status even if prose echoes the phrase", () => {
    const result =
      "Report: the org message 'organization has disabled Claude subscription access' was seen in logs.";
    const out = createClaudeParser()(
      {
        type: "result",
        subtype: "success",
        result,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      "sig",
    );
    expect(out?.find((event) => event.type === "message" && event.final)).toMatchObject({
      text: result,
    });
    expect(out?.some((e) => e.status?.error_category === "oauth_org_not_allowed")).toBe(false);
  });

  it("maps rapid_refill_breaker terminal_reason to the continuation-eligible repeated_refill cause", () => {
    const parser = createClaudeParser();
    const out = parser(
      {
        type: "result",
        subtype: "success",
        is_error: true,
        terminal_reason: "rapid_refill_breaker",
      },
      "sig",
    );
    const ctx = (out ?? []).filter((e) => e.type === "context");
    expect(ctx).toHaveLength(1);
    expect(ctx[0]?.context?.cause).toBe("repeated_refill");
    expect(ctx[0]?.context?.native_code).toBe("rapid_refill_breaker");
  });
});
