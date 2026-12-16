import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { CredentialProfile, ModelCallRequest, ModelFailureFact } from "@claudexor/schema";
import { CODEX_HTTP_CLIENT_VERSION } from "./http-client-version.js";
import { createCodexModelAdapter } from "./model.js";

const request = ModelCallRequest.parse({
  source: "codex",
  model: "fixture-model",
  account: { mode: "pin", profileId: "fixture" },
  messages: [{ role: "user", content: "fixture" }],
});
const now = () => 1_800_000_000_000;
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const quota = { code: "vendor_limit_rejected", cause: "quota" } as const;
const billing = { code: "billing_error", cause: "billing" } as const;
const spendLimits = [
  "api_key_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_spend_limit_exceeded",
];

async function invoke(response: Response) {
  const profile = CredentialProfile.parse({
    profile_id: "fixture",
    harness_id: "codex",
    display_name: "Fixture",
    credential_kind: "config_dir_login",
    isolation_locator: join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", "fixture"),
  });
  const onDispatch = vi.fn(async () => {});
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    if (init?.method === "POST") {
      expect(onDispatch).toHaveBeenCalledTimes(1);
      return response;
    }
    return Response.json({ models: [] });
  });
  const refresh = vi.fn(async () => {
    throw new Error("Fixture must not refresh");
  });
  const adapter = createCodexModelAdapter({
    fetch,
    refresh,
    now,
    requestCompression: () => false,
    profileIdentity: async () => "fixture",
    clientVersion: async () => ({
      version: CODEX_HTTP_CLIENT_VERSION,
      source: "verified_transport",
    }),
    readAuthFile: async () =>
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          account_id: "fixture-account",
          access_token: `fixture.${Buffer.from('{"exp":2100000000}').toString("base64url")}.signature`,
        },
      }),
  });
  onTestFinished(() => adapter.close?.());
  const result = await adapter.invoke(request, {
    profile,
    onDispatch,
    signal: new AbortController().signal,
  });
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  expect(refresh).not.toHaveBeenCalled();
  return result;
}

// Pinned Codex 68bee04c: api_bridge_tests.rs distinguishes these exact 429
// envelopes from pacing; responses_error.rs reads the same nested SSE errors.
it.each([
  ...["credit_balance_exhausted", "organization_usage_limit_exceeded"].map((vendorCode) => ({
    vendorCode,
    expected: quota,
  })),
  ...spendLimits.map((vendorCode) => ({ vendorCode, expected: billing })),
])(
  "keeps explicit HTTP $vendorCode terminal on the physical text call",
  async ({ vendorCode, expected }) => {
    const { outcome, problem, cost, usage } = await invoke(
      Response.json(
        { error: { code: vendorCode, type: "insufficient_quota" } },
        { status: 429, headers: { "retry-after": "60" } },
      ),
    );
    expect(outcome).toBe("failed");
    expect(problem).toMatchObject({
      code: expected.code,
      retryable: false,
      context: { vendorCode, reportedRetryAfterMs: 60_000 },
    });
    expect(ModelFailureFact.parse(problem!.context.failure)).toEqual({
      cause: expected.cause,
      scope: "account",
      generation: "not_started",
    });
    expect(problem!.context).not.toHaveProperty("retryAfterMs");
    expect(problem!.context).not.toHaveProperty("resetsAt");
    expect(usage.output_tokens).toBeNull();
    expect(cost).toMatchObject({ knowledge: "unknown", cashUsd: null });
  },
);

it.each([
  ["workspace_member_usage_limit_reached", quota.code, "reportedResetsAt"],
  ["workspace_owner_credits_depleted", quota.code, "reportedResetsAt"],
  ["rate_limit_reached", "subscription_window_exhausted", "resetsAt"],
  ["unknown_workspace_code", "subscription_window_exhausted", "resetsAt"],
])(
  "interprets only a recognized workspace diagnosis %s with an HTTP usage window",
  async (reason, code, dateField) => {
    const { problem } = await invoke(
      Response.json(
        { error: { type: "usage_limit_reached", resets_at: 1900000000 } },
        { status: 429, headers: { "x-codex-rate-limit-reached-type": reason } },
      ),
    );
    expect(problem?.code).toBe(code);
    expect(problem?.context[dateField]).toBe(new Date(1900000000000).toISOString());
    if (code === quota.code) {
      expect(problem?.context.rateLimitReachedType).toBe(reason);
      expect(problem?.context).not.toHaveProperty("resetsAt");
      expect(problem?.retryable).toBe(false);
    } else {
      expect(problem?.context).not.toHaveProperty("rateLimitReachedType");
    }
  },
);

it.each([
  [429, { type: "credit_balance_exhausted" }, "rate_limited"],
  [429, { code: "usage_not_included" }, "rate_limited"],
  [429, { message: "usage_not_included" }, "rate_limited"],
  [503, { type: "usage_not_included" }, "provider_failed"],
  [429, { code: "opaque", message: "credit_balance_exhausted" }, "rate_limited"],
  [503, { code: "credit_balance_exhausted" }, "provider_failed"],
] as const)("preserves other HTTP %s %j behavior", async (status, error, expected) => {
  const { problem } = await invoke(Response.json({ error }, { status }));
  expect(problem?.code).toBe(expected);
});

it("maps the vendor's HTTP 429 usage_not_included type without a reopening promise", async () => {
  // api_bridge.rs reads the HTTP error type; the SSE decoder reads the code.
  const { problem } = await invoke(
    Response.json(
      { error: { type: "usage_not_included", resets_at: 1900000000 } },
      { status: 429, headers: { "retry-after": "60" } },
    ),
  );
  expect(problem).toMatchObject({
    code: quota.code,
    retryable: false,
    context: {
      vendorCode: "usage_not_included",
      failure: { cause: quota.cause, scope: "account", generation: "not_started" },
    },
  });
  expect(problem!.context).not.toHaveProperty("resetsAt");
  expect(problem!.context).not.toHaveProperty("retryAfterMs");
});

it("does not use an ordinary window's timestamp to reopen an explicit credit refusal", async () => {
  const { problem } = await invoke(
    Response.json(
      {
        error: {
          code: "credit_balance_exhausted",
          type: "usage_limit_reached",
          resets_at: 1900000000,
        },
      },
      { status: 429 },
    ),
  );
  expect(problem).toMatchObject({
    code: quota.code,
    retryable: false,
    context: {
      vendorCode: "credit_balance_exhausted",
      reportedResetsAt: new Date(1900000000000).toISOString(),
    },
  });
  expect(problem!.context).not.toHaveProperty("resetsAt");
});

it.each([
  ["credit_balance_exhausted", quota],
  ["usage_not_included", quota],
  ["project_spend_limit_exceeded", billing],
] as const)("preserves generation evidence for SSE %s", async (vendorCode, expected) => {
  for (const started of [false, true]) {
    const error = { code: vendorCode };
    const wire = started
      ? frame({ type: "response.failed", response: { error, usage: { output_tokens: 4 } } })
      : frame({ type: "error", error });
    const { outcome, problem, usage } = await invoke(new Response(wire));
    expect(outcome).toBe("failed");
    expect(problem?.code).toBe(expected.code);
    expect(problem?.retryable).toBe(false);
    expect(problem?.context.vendorCode).toBe(vendorCode);
    expect(problem?.context.failure).toEqual({
      cause: expected.cause,
      scope: "account",
      generation: started ? "started" : "unknown",
    });
    expect(usage.output_tokens).toBe(started ? 4 : null);
  }
});

it("does not treat a stream's usage_not_included type as the vendor code", async () => {
  const { problem } = await invoke(
    new Response(frame({ type: "error", error: { type: "usage_not_included" } })),
  );
  expect(problem?.code).toBe("provider_failed");
  expect(problem?.context.failure).toMatchObject({ cause: "unknown" });
});
