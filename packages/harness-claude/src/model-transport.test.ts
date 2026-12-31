import { describe, expect, it } from "vitest";
import { ModelCallRequest } from "@claudexor/schema";
import { mapClaudeRun } from "./model-stream.js";

const request = ModelCallRequest.parse({
  source: "claude",
  account: { mode: "auto" },
  model: "haiku",
  messages: [{ role: "user", content: "Say hello." }],
});
const turn = { session_id: "test", user_message_uuids: ["turn"] };
const resultSentinel = "fixture-result-marker";
const stderrSentinel = "fixture-stderr-marker";
const network = { connection: "network", connection_code: "ENOTFOUND" };
const notice = {
  ...turn,
  type: "assistant",
  message: { model: "<synthetic>" },
  parent_tool_use_id: null,
  is_api_error_message: true,
  api_error: "connection_failed",
  api_error_params: network,
};
const end = {
  ...turn,
  type: "result",
  subtype: "success",
  is_error: true,
  user_message_uuid: "turn",
  terminal_reason: "api_error",
  api_error: "connection_failed",
  stop_reason: "stop_sequence",
  result: `${resultSentinel} ECONNRESET`,
  duration_api_ms: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  },
  modelUsage: {},
};
const retry = { type: "system", subtype: "api_retry", error: "unknown", error_status: null };

function run(frames: readonly unknown[], { cancelled = false, stdoutEnded = true } = {}) {
  return mapClaudeRun({
    request,
    context: { typedRefusals: true },
    route: {
      source: "claude",
      credentialProfileId: "test",
      accountFingerprint: null,
      model: "haiku",
    },
    appliedOptions: {},
    toolReply: false,
    nowMs: 0,
    responseIdentity: "test",
    resolutions: undefined,
    cancelled,
    exit: {
      code: 1,
      signal: null,
      stdout: Buffer.from(frames.map((frame) => JSON.stringify(frame) + "\n").join("")),
      stdoutEnded,
      stderr: `${stderrSentinel} No response from API. ECONNREFUSED`,
    },
  });
}

describe("raw Claude transport failures", () => {
  it.each(["connection_failed", "no_response"])("keeps %s diagnostics private", (apiError) => {
    const result = run([{ ...end, api_error: apiError }]);
    expect(result).toMatchObject({
      outcome: "unknown",
      message: null,
      problem: {
        code: "transport_unknown",
        retryable: false,
        context: {
          apiError,
          failure: { cause: "transport_unknown", scope: "unknown", generation: "unknown" },
        },
      },
    });
    const serialized = JSON.stringify(result.problem);
    expect(serialized).not.toContain(resultSentinel);
    expect(serialized).not.toContain(stderrSentinel);
    expect(result.problem?.context).not.toHaveProperty("requestDelivery");
    expect(result.problem?.context).not.toHaveProperty("generationStarted");
    expect(result.problem?.context).not.toHaveProperty("errorCode");
  });

  it("keeps progress and counts when a later request gets no response", () => {
    const output = {
      type: "assistant",
      message: { model: "haiku", content: [{ type: "text", text: "Half" }] },
    };
    const result = run([
      output,
      retry,
      notice,
      {
        ...end,
        api_error_status: null,
        api_error: "no_response",
        usage: { ...end.usage, output_tokens: 2 },
      },
    ]);
    expect(result).toMatchObject({
      outcome: "incomplete",
      message: null,
      route: { model: "haiku" },
      usage: { output_tokens: 2 },
      problem: {
        code: "transport_unknown",
        retryable: false,
        context: {
          apiError: "no_response",
          providerResponses: 1,
          apiRetries: 1,
          failure: { cause: "transport_unknown", scope: "unknown", generation: "started" },
        },
      },
    });
    expect(result.problem?.context).not.toHaveProperty("errorCode");
    expect(result.problem?.context).not.toHaveProperty("requestDelivery");
  });

  it("keeps an unanswered launch unknown despite zero counters and eleven retries", () => {
    const retries = Array.from({ length: 11 }, (_, index) => ({ ...retry, attempt: index + 1 }));
    const result = run([...retries, { ...end, api_error_status: null, api_error: "no_response" }]);
    expect(result).toMatchObject({
      outcome: "unknown",
      message: null,
      problem: {
        code: "transport_unknown",
        retryable: false,
        context: { apiError: "no_response", apiRetries: 11, providerResponses: 0 },
      },
    });
    expect(result.problem?.context).not.toHaveProperty("requestDelivery");
  });

  it("reports only exact network codes and never infers delivery from them", () => {
    for (const code of ["ECONNRESET", "ENOTFOUND", "ECONNREFUSED"]) {
      const result = run([
        { ...notice, api_error_params: { ...network, connection_code: code } },
        end,
      ]);
      expect(result.problem).toMatchObject({
        code: "transport_unknown",
        retryable: false,
        context: { errorCode: code, failure: { generation: "unknown" } },
      });
      expect(result.problem?.context).not.toHaveProperty("requestDelivery");
    }
  });

  it("ignores stale, foreign, contradictory and forged connection details", () => {
    for (const frames of [
      [notice, retry, end],
      [notice, { type: "other" }, end],
      [notice, { ...notice, api_error_params: undefined }, end],
      [{ ...notice, message: { model: "haiku" } }, end],
      [{ ...notice, message: { ...notice.message, role: "user" } }, end],
      [{ ...notice, type: "user" }, end],
      [{ ...notice, parent_tool_use_id: "side" }, end],
      [{ ...notice, parent_tool_use_id: undefined }, end],
      [{ ...notice, is_api_error_message: "true" }, end],
      [{ ...notice, api_error: "no_response" }, end],
      [{ ...notice, api_error_status: 401 }, end],
      [{ ...notice, api_error_code: "OTHER" }, end],
      [{ ...notice, session_id: "other" }, end],
      [
        { ...notice, session_id: "" },
        { ...end, session_id: "" },
      ],
      [{ ...notice, user_message_uuids: ["other"] }, end],
      [{ ...notice, user_message_uuid: "other" }, end],
      [notice, { ...end, user_message_uuid: "other" }],
      [notice, { ...end, user_message_uuids: ["turn", "other"] }],
      [notice, { ...end, parent_tool_use_id: "side" }],
      [notice, { ...end, api_error_code: "OTHER" }],
      [notice, { ...end, api_error_params: { ...network, connection_code: "ECONNRESET" } }],
      [{ ...notice, api_error_params: { ...network, connection: "other" } }, end],
      ...["EOTHER", "ENOTFOUND ", "enotfound", ["ENOTFOUND"]].map((connection_code) => [
        { ...notice, api_error_params: { ...network, connection_code } },
        end,
      ]),
    ]) {
      const problem = run(frames).problem!;
      expect(problem.code).toBe("transport_unknown");
      expect(problem.context, JSON.stringify(frames)).not.toHaveProperty("errorCode");
    }
  });

  it("requires a failed API result with an exact category and absent or null status", () => {
    for (const fields of [
      { is_error: false, subtype: "error_during_execution" },
      { terminal_reason: "other" },
      { api_error: undefined },
      { api_error: "connection_failed " },
      { api_error: ["no_response"] },
      ...[0, 200, "503", false, {}].map((api_error_status) => ({ api_error_status })),
    ]) {
      const problem = run([notice, { ...end, ...fields }]).problem!;
      expect(problem).toMatchObject({
        code: "provider_failed",
        context: { failure: { cause: "unknown" } },
      });
      expect(problem.context).not.toHaveProperty("apiError");
      expect(problem.context).not.toHaveProperty("errorCode");
    }
  });

  it("preserves more specific outcomes and stream integrity checks", () => {
    for (const [frames, code] of [
      [[{ ...end, api_error_status: 401 }], "auth_required"],
      [[{ ...end, api_error_status: 429 }], "rate_limited"],
      [[{ ...end, api_error_status: 503 }], "provider_failed"],
      [[{ ...end, api_error_code: "verification_required" }], "provider_refused"],
      [[{ ...end, terminal_reason: "prompt_too_long" }], "context_overflow"],
      [[{ ...end, stop_reason: "refusal" }], "provider_content_refused"],
      [[{ type: "user", refusal_retry: true }, end], "provider_content_refused"],
      [
        [{ type: "rate_limit_event", rate_limit_info: { status: "rejected" } }, end],
        "subscription_window_exhausted",
      ],
      [
        [{ type: "system", subtype: "init", apiKeySource: "other" }, end],
        "credential_source_unconfirmed",
      ],
      [[{ type: "system", subtype: "compact_boundary" }, end], "context_overflow"],
      [[{ ...end, subtype: "error_max_turns" }], "malformed_output"],
      [[end, end], "malformed_output"],
      [[null, end], "malformed_output"],
    ] as const) {
      const problem = run(frames).problem!;
      expect(problem.code).toBe(code);
      expect(problem.context).not.toHaveProperty("apiError");
    }
    expect(run([notice, end], { cancelled: true }).problem?.code).toBe("cancelled");
    expect(run([notice, end], { stdoutEnded: false }).problem?.code).toBe("provider_incomplete");
  });
});
