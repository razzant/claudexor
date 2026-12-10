#!/usr/bin/env node
/**
 * Generates sanitized cross-repo ControlProblem contract fixtures directly from
 * the production Codex wire parser (`providerProblem`, `readResponsesStream`,
 * `contentRefusalProblem`, `codexCapabilityRefusal`).
 *
 * Run after `pnpm build`. Pass `--check` to assert zero drift.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "prettier";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixturePath = join(repoRoot, "packages/harness-codex/fixtures/model-failure-problems.json");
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

function stableProblem(problem) {
  if (!problem) return problem;
  const context = Object.fromEntries(
    Object.entries(problem.context ?? {}).filter(([k]) => !VOLATILE_TIMING_KEYS.has(k)),
  );
  return { ...problem, context };
}

function sseStream(eventType, payload) {
  const wire = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
  return new Response(wire, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "x-request-id": "req_00000000000000000000000000000001",
    },
  });
}

async function generate() {
  const responses = await import(join(repoRoot, "packages/harness-codex/dist/responses.js"));
  const capability = await import(
    join(repoRoot, "packages/harness-codex/dist/model-capability-refusal.js")
  );
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));

  const sseOverload = await responses.readResponsesStream(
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

  const sseServerError = await responses.readResponsesStream(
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

  const sseServerErrorStarted = await responses.readResponsesStream(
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

  const http503Overload = responses.providerProblem(
    503,
    { error: { code: "server_is_overloaded", type: "service_unavailable_error" } },
    new Headers({ "retry-after": "45", "x-request-id": "req_00000000000000000000000000000002" }),
    FIXED_NOW_MS,
  );

  const http429RateLimit = responses.providerProblem(
    429,
    { error: { code: "rate_limit_exceeded", type: "rate_limit_error" } },
    new Headers({ "retry-after": "12", "x-request-id": "req_00000000000000000000000000000003" }),
    FIXED_NOW_MS,
  );

  const http429Quota = responses.providerProblem(
    429,
    { error: { code: "usage_limit_reached", resets_at: 1900000000 } },
    new Headers({ "retry-after": "60", "x-request-id": "req_00000000000000000000000000000004" }),
    FIXED_NOW_MS,
  );

  const sseContentRefusal = await responses.readResponsesStream(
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

  const http400Overflow = responses.providerProblem(
    400,
    { error: { code: "context_length_exceeded", param: "input" } },
    undefined,
    FIXED_NOW_MS,
  );

  const capBody = {
    error: {
      code: "model_not_supported",
      message: "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
    },
  };
  const http400Capability = capability.codexCapabilityRefusal(
    responses.providerProblem(400, capBody, undefined, FIXED_NOW_MS),
    400,
    capBody,
    "gpt-6.2-sol",
  );

  return {
    claudexorVersion: pkg.version,
    generatedBy: [
      "providerProblem",
      "readResponsesStream",
      "contentRefusalProblem",
      "codexCapabilityRefusal",
    ],
    fixedClock: new Date(FIXED_NOW_MS).toISOString(),
    cases: {
      sse_error_server_is_overloaded: {
        dispatchState: "response_received",
        problem: stableProblem(sseOverload.problem),
      },
      sse_response_failed_server_error: {
        dispatchState: "response_received",
        problem: stableProblem(sseServerError.problem),
      },
      sse_response_failed_server_error_started: {
        dispatchState: "response_received",
        problem: stableProblem(sseServerErrorStarted.problem),
      },
      http_503_overload_retry_after: {
        dispatchState: "response_received",
        problem: stableProblem(http503Overload),
      },
      http_429_rate_limit: {
        dispatchState: "response_received",
        problem: stableProblem(http429RateLimit),
      },
      http_429_quota_exhausted: {
        dispatchState: "response_received",
        problem: stableProblem(http429Quota),
      },
      sse_content_refusal_cyber_policy: {
        dispatchState: "response_received",
        problem: stableProblem(sseContentRefusal.problem),
      },
      http_400_context_length_exceeded: {
        dispatchState: "response_received",
        problem: stableProblem(http400Overflow),
      },
      http_400_capability_refusal: {
        dispatchState: "response_received",
        problem: stableProblem(http400Capability),
      },
    },
  };
}

const body = await format(JSON.stringify(await generate()), { parser: "json", printWidth: 100 });
if (process.argv.includes("--check")) {
  if (!existsSync(fixturePath) || readFileSync(fixturePath, "utf8") !== body) {
    console.error(
      "Codex failure contract fixture drift (regenerate: node scripts/gen-codex-failure-fixtures.mjs)",
    );
    process.exit(1);
  }
  console.log("Codex failure contract fixture fresh");
} else {
  mkdirSync(dirname(fixturePath), { recursive: true });
  writeFileSync(fixturePath, body);
  console.log(`wrote Codex failure contract fixture to ${fixturePath}`);
}
