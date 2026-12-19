import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ControlProblem, ModelFailureFact } from "@claudexor/schema";
import { codexCapabilityRefusal } from "./model-capability-refusal.js";
import { providerProblem, readResponsesStream } from "./responses.js";

const FIXED_NOW_MS = Date.parse("2026-12-10T18:00:00.000Z");
const route = {
  source: "codex",
  credentialProfileId: "account-a",
  accountFingerprint: "fixture-account-fingerprint-a",
  model: "gpt-6.2-sol",
};

const VOLATILE_TIMING_KEYS = new Set([
  "timeToFirstChunkMs",
  "silenceMs",
  "lastChunkAfterResponseMs",
  "largestSilenceMs",
  "lastEventAfterResponseMs",
  "eventSilenceMs",
]);

function stableProblem(problem: ControlProblem | null): ControlProblem | null {
  if (!problem) return problem;
  return {
    ...problem,
    context: Object.fromEntries(
      Object.entries(problem.context).filter(([k]) => !VOLATILE_TIMING_KEYS.has(k)),
    ),
  };
}

function sseStream(eventType: string, payload: unknown): Response {
  const wire = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
  return new Response(wire, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "x-request-id": "req_00000000000000000000000000000001",
    },
  });
}

describe("Codex production failure fixtures", () => {
  it("matches every case in the shared failure contract", async () => {
    const fixture = JSON.parse(
      readFileSync(new URL("../fixtures/model-failure-problems.json", import.meta.url), "utf8"),
    ) as {
      cases: Record<string, { dispatchState: string; problem: unknown }>;
    };

    const outstanding = new Set(Object.keys(fixture.cases));
    function expected(name: string) {
      expect(outstanding.delete(name), name).toBe(true);
      return fixture.cases[name]!.problem;
    }
    for (const [name, entry] of Object.entries(fixture.cases)) {
      expect(entry.dispatchState, name).toBe("response_received");
      const problem = ControlProblem.parse(entry.problem);
      expect(ModelFailureFact.safeParse(problem.context.failure).success, name).toBe(true);
    }

    const sseOverload = await readResponsesStream(
      sseStream("error", {
        type: "error",
        sequence_number: 3,
        error: {
          message: "Our servers are currently overloaded. Please try again later.",
          type: "service_unavailable_error",
          param: null,
          code: "server_is_overloaded",
          headers: { "retry-after": "364", "retry-after-ms": "364000" },
        },
      }),
      route,
      false,
      { typedRefusals: true },
      () => FIXED_NOW_MS,
    );
    expect(stableProblem(sseOverload.problem)).toEqual(expected("sse_error_server_is_overloaded"));

    const sseServerError = await readResponsesStream(
      sseStream("response.failed", {
        type: "response.failed",
        response: {
          status: "failed",
          error: { code: "server_error", message: "Internal error." },
          usage: { input_tokens: 1200, output_tokens: 0 },
        },
      }),
      route,
      false,
      { typedRefusals: true },
      () => FIXED_NOW_MS,
    );
    expect(stableProblem(sseServerError.problem)).toEqual(
      expected("sse_response_failed_server_error"),
    );

    const sseServerErrorStarted = await readResponsesStream(
      sseStream("response.failed", {
        type: "response.failed",
        response: {
          status: "failed",
          error: { code: "server_error", message: "Stream aborted mid-generation." },
          usage: { input_tokens: 1200, output_tokens: 42 },
        },
      }),
      route,
      false,
      { typedRefusals: true },
      () => FIXED_NOW_MS,
    );
    expect(stableProblem(sseServerErrorStarted.problem)).toEqual(
      expected("sse_response_failed_server_error_started"),
    );

    expect(
      providerProblem(
        503,
        { error: { code: "server_is_overloaded", type: "service_unavailable_error" } },
        new Headers({
          "retry-after": "45",
          "x-request-id": "req_00000000000000000000000000000002",
        }),
        FIXED_NOW_MS,
      ),
    ).toEqual(expected("http_503_overload_retry_after"));

    expect(
      providerProblem(
        429,
        { error: { code: "rate_limit_exceeded", type: "rate_limit_error" } },
        new Headers({
          "retry-after": "12",
          "x-request-id": "req_00000000000000000000000000000003",
        }),
        FIXED_NOW_MS,
      ),
    ).toEqual(expected("http_429_rate_limit"));

    expect(
      providerProblem(
        429,
        { error: { code: "usage_limit_reached", resets_at: 1900000000 } },
        new Headers({
          "retry-after": "60",
          "x-request-id": "req_00000000000000000000000000000004",
        }),
        FIXED_NOW_MS,
      ),
    ).toEqual(expected("http_429_quota_exhausted"));

    const sseContentRefusal = await readResponsesStream(
      sseStream("response.failed", {
        type: "response.failed",
        response: {
          status: "failed",
          error: { code: "cyber_policy", message: "Declined." },
        },
      }),
      route,
      false,
      { typedRefusals: true },
      () => FIXED_NOW_MS,
    );
    expect(stableProblem(sseContentRefusal.problem)).toEqual(
      expected("sse_content_refusal_cyber_policy"),
    );

    expect(
      providerProblem(
        400,
        { error: { code: "context_length_exceeded", param: "input" } },
        undefined,
        FIXED_NOW_MS,
      ),
    ).toEqual(expected("http_400_context_length_exceeded"));

    const capBody = {
      error: {
        code: "model_not_supported",
        message:
          "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
      },
    };
    expect(
      codexCapabilityRefusal(
        providerProblem(400, capBody, undefined, FIXED_NOW_MS),
        400,
        capBody,
        "gpt-6.2-sol",
      ),
    ).toEqual(expected("http_400_capability_refusal"));
    expect([...outstanding]).toEqual([]);
  });
});
