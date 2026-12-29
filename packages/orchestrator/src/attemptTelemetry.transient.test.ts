import { describe, expect, it } from "vitest";
import {
  attemptTelemetryRecord,
  classifyAdapterThrow,
  createAttemptTelemetry,
  observeAttemptTelemetry,
} from "./attemptTelemetry.js";
import { RESUME_SESSION_MISSING } from "@claudexor/core";
import { AttemptTelemetryRecord, RunTelemetry, type HarnessEvent } from "@claudexor/schema";
import { beginNativeRetry } from "./native-retry-telemetry.js";
import { dominantHarnessFailureCategory } from "./harnessFailure.js";

// GH #31: the typed harness-failure taxonomy classifies every adapter/stream
// transient failure at the adapter→orchestrator boundary. These tests pin the
// classification (timeout, rate_limited ±Retry-After, auth, signal-kill, config)
// and the `retryable` verdict the centralized retry policy reads.

const ts = "2026-07-23T00:00:00.000Z";

function ev(partial: Record<string, unknown> & { type: string }): HarnessEvent {
  return { session_id: "s", ts, ...partial } as unknown as HarnessEvent;
}

function fresh() {
  return createAttemptTelemetry("auto", false);
}

it("retains the two native context numbers and clears the receipt before a retry starts", () => {
  const t = fresh();
  const first = { requested_tokens: 872_000, observed_tokens: 828_400 };
  observeAttemptTelemetry(t, ev({ type: "completed", native_context_window: first }));
  expect(attemptTelemetryRecord("a01", "codex", t).native_context_window).toEqual(first);

  beginNativeRetry(t);
  expect(attemptTelemetryRecord("a01", "codex", t).native_context_window).toBeUndefined();
  const next = { requested_tokens: 500_000, observed_tokens: null };
  observeAttemptTelemetry(t, ev({ type: "completed", native_context_window: next }));
  expect(attemptTelemetryRecord("a01", "codex", t).native_context_window).toEqual(next);
});

it("records why the ordinary window was kept until a later try asks for a longer one", () => {
  const t = fresh();
  const kept = { requested_tokens: null, observed_tokens: 258_400 };
  const reason = "model_list_late";
  observeAttemptTelemetry(
    t,
    ev({
      type: "completed",
      native_context_window: kept,
      native_context_window_default_reason: reason,
    }),
  );
  const record = attemptTelemetryRecord("a01", "codex", t);
  expect(record.native_context_window).toEqual(kept);
  expect(record.native_context_window_default_reason).toBe(reason);
  expect(AttemptTelemetryRecord.parse(record).native_context_window_default_reason).toBe(reason);

  beginNativeRetry(t);
  const long = { requested_tokens: 872_000, observed_tokens: 828_400 };
  observeAttemptTelemetry(t, ev({ type: "completed", native_context_window: long }));
  expect(
    attemptTelemetryRecord("a01", "codex", t).native_context_window_default_reason,
  ).toBeUndefined();
});

describe("transient failure taxonomy (GH #31)", () => {
  it("classifies a typed transient timeout as timeout (retryable)", () => {
    const t = fresh();
    observeAttemptTelemetry(t, ev({ type: "status", transient: { kind: "timeout" } }));
    expect(t.transientFailures).toHaveLength(1);
    expect(t.transientFailures[0]?.category).toBe("timeout");
    expect(t.transientFailures[0]?.retryable).toBe(true);
  });

  it("classifies a generic transient (network) as unknown_harness_error (retryable)", () => {
    const t = fresh();
    observeAttemptTelemetry(t, ev({ type: "status", transient: { kind: "network" } }));
    expect(t.transientFailures[0]?.category).toBe("unknown_harness_error");
    expect(t.transientFailures[0]?.retryable).toBe(true);
  });

  it.each([4000, 2500, null])(
    "records a rate limit for rotation and retry (delay: %s)",
    (delay) => {
      const t = fresh();
      const rate_limit = delay === null ? {} : { retry_delay_ms: delay };
      observeAttemptTelemetry(t, ev({ type: "status", rate_limit }));
      expect(t.rateLimits).toMatchObject([{ retryDelayMs: delay }]);
      expect(t.transientFailures).toMatchObject([
        { category: "rate_limited", retryable: true, retryDelayMs: delay },
      ]);
    },
  );

  it("a cursor-shaped A1 vendor-limit ERROR event arms the rotation predicate (rateLimits grows)", () => {
    // Exact shape harness-cursor emits since A1 for the live incident stderr
    // ("ActionRequiredError: You've hit your usage limit… resets … 9/12/2026"):
    // a terminal error event carrying the typed rate_limit signal, model-scoped
    // to the requested model, resets_at honestly null (day-granular vendor
    // date rides as payload evidence only).
    const t = fresh();
    observeAttemptTelemetry(
      t,
      ev({
        type: "error",
        error: "ActionRequiredError: You've hit your usage limit",
        rate_limit: {
          resets_at: null,
          retry_delay_ms: null,
          applies_to_models: ["gemini-3.7-flash-high"],
        },
        status: { kind: "api_retry", error_category: "rate_limit" },
        payload: { cursor_vendor_limit: true, vendor_reset_day: "2026-09-12" },
      }),
    );
    // Feeds the W5.4 reactive-rotation predicate (sawTypedLimit)…
    expect(t.rateLimits).toHaveLength(1);
    expect(t.rateLimits[0]?.resetsAt).toBeNull();
    // …and lands exactly ONE transient observation (rate_limit error_category
    // is deliberately NOT double-counted through classifyStatusError).
    expect(t.transientFailures).toHaveLength(1);
    expect(t.transientFailures[0]?.category).toBe("rate_limited");
  });

  it("a claude-shaped A1 entitlement status classifies capability_refused (NOT retryable)", () => {
    // Exact shape harness-claude emits since A1 for the org-disabled plain
    // prose ("Your organization has disabled Claude subscription access…").
    const t = fresh();
    observeAttemptTelemetry(
      t,
      ev({
        type: "status",
        text: "entitlement: Your organization has disabled Claude subscription access for Claude Code",
        status: { kind: "api_retry", error_category: "oauth_org_not_allowed" },
        payload: { entitlement_denied: true },
      }),
    );
    expect(t.transientFailures).toHaveLength(1);
    expect(t.transientFailures[0]?.category).toBe("capability_refused");
    expect(t.transientFailures[0]?.retryable).toBe(false);
    expect(t.rateLimits).toHaveLength(0);
  });

  it("persists a normalized fractional-vendor delay through final telemetry", () => {
    const t = fresh();
    observeAttemptTelemetry(
      t,
      ev({
        type: "status",
        status: {
          kind: "api_retry",
          error_category: "authentication_failed",
          retry_delay_ms: 573,
        },
      }),
    );
    const attempt = attemptTelemetryRecord("a01", "claude", t);
    expect(attempt.transient_failures[0]?.retry_delay_ms).toBe(573);
    const run = RunTelemetry.parse({
      schema_version: 2,
      run_id: "run-fractional-final",
      task_id: "task-fractional-final",
      mode: "ask",
      requested_access: "readonly",
      effective_access: "readonly",
      external_context_policy: "auto",
      effective_web_mode: "auto",
      web_required: false,
      web: {},
      attempts: [attempt],
      final_attempt_id: "a01",
      generated_at: "2026-07-28T00:00:00Z",
    });
    expect(run.attempts[0]?.transient_failures[0]?.retry_delay_ms).toBe(573);
  });

  it("classifies invalid_request as config_error and model_not_found as capability_refused (both non-retryable)", () => {
    const cfg = fresh();
    observeAttemptTelemetry(
      cfg,
      ev({ type: "status", status: { kind: "api_retry", error_category: "invalid_request" } }),
    );
    expect(cfg.transientFailures[0]?.category).toBe("config_error");
    expect(cfg.transientFailures[0]?.retryable).toBe(false);

    const cap = fresh();
    observeAttemptTelemetry(
      cap,
      ev({ type: "status", status: { kind: "api_retry", error_category: "model_not_found" } }),
    );
    expect(cap.transientFailures[0]?.category).toBe("capability_refused");
    expect(cap.transientFailures[0]?.retryable).toBe(false);
  });

  it.each(["overloaded", "server_error"])(
    "does not classify a vendor-driven %s retry as a failure",
    (error_category) => {
      const t = fresh();
      observeAttemptTelemetry(
        t,
        ev({ type: "status", status: { kind: "api_retry", error_category } }),
      );
      expect(t.transientFailures).toHaveLength(0);
    },
  );

  it("classifies a spawn failure as config_error, and an aborted completion as neither", () => {
    const spawn = fresh();
    observeAttemptTelemetry(spawn, ev({ type: "completed", payload: { spawn_failed: true } }));
    expect(spawn.transientFailures).toMatchObject([{ category: "config_error", retryable: false }]);

    // An aborted completion (our watchdog/cancel) is never a crash.
    const aborted = fresh();
    observeAttemptTelemetry(
      aborted,
      ev({ type: "completed", payload: { aborted: true, exit_signal: "SIGKILL" } }),
    );
    expect(aborted.transientFailures).toHaveLength(0);
  });

  it("classifyAdapterThrow maps the inactivity watchdog to timeout and any other throw to process_crash — neither auto-retried", () => {
    const timeout = classifyAdapterThrow({ errorName: "HarnessInactivityTimeoutError" });
    expect(timeout.category).toBe("timeout");
    expect(timeout.retryable).toBe(false);

    const crash = classifyAdapterThrow({ errorName: "TypeError" });
    expect(crash.category).toBe("process_crash");
    expect(crash.retryable).toBe(false);
  });

  it("serializes the typed category/retryable/metadata onto the attempt telemetry record", () => {
    const t = fresh();
    observeAttemptTelemetry(
      t,
      ev({
        type: "status",
        status: { kind: "api_retry", error_category: "authentication_failed" },
      }),
    );
    expect(t.transientFailures).toMatchObject([
      { category: "auth_failed", retryable: false, adapterCode: "authentication_failed" },
    ]);
    const record = attemptTelemetryRecord("a01", "codex", t);
    expect(record.transient_failures[0]?.category).toBe("auth_failed");
    expect(record.transient_failures[0]?.retryable).toBe(false);
    expect(record.transient_failures[0]?.adapter_code).toBe("authentication_failed");
  });
});

// A harness that VOICED its own error and then exited non-zero did not crash.
// The relabel is behaviour-neutral: exit evidence never becomes a retry signal
// (the explicit `retryable: false` in classifyCompletedCrash — `unknown_harness_error`
// is `true` in the category table, so removing that override turns these red),
// and the vendor's code is opaque evidence that feeds no other telemetry input.
describe("harness-reported terminal error (exit evidence)", () => {
  const vendorFailure = {
    code: "server_overloaded",
    message: "Selected model is at capacity. Please try a different model.",
    source: "codex_rollout",
  };
  const completed = (payload: Record<string, unknown>) => {
    const t = fresh();
    observeAttemptTelemetry(t, ev({ type: "completed", payload }));
    return t;
  };

  it("labels a voiced non-zero exit unknown_harness_error, never retryable, exit code preserved", () => {
    const t = completed({ exit_code: 1, harness_reported_error: true });
    expect(t.transientFailures).toHaveLength(1);
    expect(t.transientFailures[0]?.category).toBe("unknown_harness_error");
    expect(t.transientFailures[0]?.retryable).toBe(false);
    expect(t.transientFailures[0]?.adapterCode).toBe("exit_1");
    expect(t.vendorFailure).toBeNull();
  });

  it("keeps the voiced exit's vendor details in memory but out of attempt telemetry", () => {
    const t = completed({
      exit_code: 1,
      harness_reported_error: true,
      vendor_failure: vendorFailure,
    });
    expect(t.vendorFailure).toEqual(vendorFailure);
    expect(t.transientFailures).toMatchObject([
      { category: "unknown_harness_error", retryable: false },
    ]);
    const record = attemptTelemetryRecord("a01", "codex", t);
    expect(record.transient_failures[0]?.category).toBe("unknown_harness_error");
    expect(JSON.stringify(record)).not.toContain("server_overloaded");
    expect(record.transient_failures[0]).not.toHaveProperty("vendorFailure");
  });

  it("#414: keeps the vendor failure of a voiced completion with NO exit evidence, deciding nothing", () => {
    const t = completed({ harness_reported_error: true, vendor_failure: vendorFailure });
    expect(t.vendorFailure).toEqual(vendorFailure);
    expect(t.transientFailures).toHaveLength(0);
    expect(t.rateLimits).toHaveLength(0);
  });

  it("#414: a signal kill, a cancel or an unvoiced completion carries no vendor evidence", () => {
    for (const payload of [
      { exit_signal: "SIGKILL", harness_reported_error: true, vendor_failure: vendorFailure },
      { aborted: true, harness_reported_error: true, vendor_failure: vendorFailure },
      { exit_code: 1, vendor_failure: vendorFailure },
    ])
      expect(completed(payload).vendorFailure, JSON.stringify(payload)).toBeNull();
  });

  it("a typed missing session is itself the reason of its exit, for that first try only", () => {
    const exit = ev({
      type: "completed",
      credential_route: "vendor_native",
      payload: {
        code: RESUME_SESSION_MISSING,
        native_session_id: "gone",
        exit_code: 1,
        harness_reported_error: true,
      },
    });
    const t = fresh();
    observeAttemptTelemetry(t, exit);
    expect(t.missingResume).toMatchObject({ tryId: "s", sessionId: "gone", defer: false });
    expect(t.transientFailures).toEqual([]);
    beginNativeRetry(t);
    observeAttemptTelemetry(t, exit);
    expect(t.missingResume).toBeUndefined();
    expect(t.transientFailures).toMatchObject([
      { category: "unknown_harness_error", adapterCode: "exit_1" },
    ]);
  });

  it("keeps a SILENT non-zero exit a process_crash (unchanged)", () => {
    const t = completed({ exit_code: 1 });
    expect(t.transientFailures).toMatchObject([
      { category: "process_crash", retryable: false, adapterCode: "exit_1" },
    ]);
  });

  it.each([{}, { harness_reported_error: true }])(
    "keeps a signal kill a process crash (%j)",
    (flags) => {
      const t = completed({ exit_signal: "SIGKILL", ...flags });
      expect(t.transientFailures).toMatchObject([
        { category: "process_crash", signal: "SIGKILL", retryable: false },
      ]);
    },
  );

  it.each([{}, { harness_reported_error: true }])(
    "classifies neither an aborted nor a clean exit (%j)",
    (flags) => {
      expect(completed({ aborted: true, exit_code: 1, ...flags }).transientFailures).toHaveLength(
        0,
      );
      expect(completed({ exit_code: 0, ...flags }).transientFailures).toHaveLength(0);
    },
  );

  it("drops a malformed vendor_failure to null without changing the classification", () => {
    for (const bad of [
      42,
      "server_overloaded",
      { code: "x".repeat(129), source: "codex_rollout" },
    ]) {
      const t = completed({ exit_code: 1, harness_reported_error: true, vendor_failure: bad });
      expect(t.transientFailures).toHaveLength(1);
      expect(t.transientFailures[0]?.category).toBe("unknown_harness_error");
      expect(t.transientFailures[0]?.retryable).toBe(false);
      expect(t.vendorFailure).toBeNull();
    }
  });

  it("a vendor code that NAMES a limit feeds no rate-limit input and adds no second observation", () => {
    const t = completed({
      exit_code: 1,
      harness_reported_error: true,
      vendor_failure: { ...vendorFailure, code: "usage_limit_exceeded" },
    });
    expect(t.rateLimits).toHaveLength(0);
    expect(t.transientFailures).toHaveLength(1);
    expect(t.transientFailures[0]?.category).toBe("unknown_harness_error");
  });
});

it("records the HTTP status of the login's final refusal, and none for a notice (#318)", () => {
  const t = fresh();
  const status = { kind: "api_retry", error_category: "authentication_failed" };
  observeAttemptTelemetry(t, ev({ type: "status", status, payload: { api_retry: true } }));
  observeAttemptTelemetry(
    t,
    ev({ type: "error", error: "HTTP 401", status, payload: { api_error_status: 401 } }),
  );
  expect(attemptTelemetryRecord("a01", "claude", t).transient_failures).toMatchObject([
    { category: "auth_failed", http_status: null },
    { category: "auth_failed", http_status: 401 },
  ]);
});

describe("the try's voiced vendor failure (evidence, never a transient)", () => {
  const vendorFailure = { code: "ERROR", message: "stream ended", source: "agy_result" };

  it("keeps a voiced zero-exit failure only until the next try begins", () => {
    const t = fresh();
    observeAttemptTelemetry(
      t,
      ev({
        type: "completed",
        payload: { exit_code: 0, harness_reported_error: true, vendor_failure: vendorFailure },
      }),
    );
    expect(t.transientFailures).toHaveLength(0);
    expect(t.vendorFailure).toEqual(vendorFailure);
    expect(JSON.stringify(attemptTelemetryRecord("a01", "agy", t))).not.toContain("stream ended");

    beginNativeRetry(t);
    expect(t.vendorFailure).toBeNull();
    for (const payload of [
      { exit_code: 0, harness_reported_error: true },
      { aborted: true, harness_reported_error: true, vendor_failure: vendorFailure },
      { exit_signal: "SIGKILL", harness_reported_error: true, vendor_failure: vendorFailure },
      { exit_code: 0, vendor_failure: vendorFailure },
    ]) {
      observeAttemptTelemetry(t, ev({ type: "completed", payload }));
      expect(t.vendorFailure, JSON.stringify(payload)).toBeNull();
    }
  });
});

describe("a voiced exit after a quota refusal of the same try (#819)", () => {
  const vendor = { code: "RESOURCE_EXHAUSTED", message: "quota refusal", source: "agy_stderr" };
  const voicedExit3 = (vendor_failure: unknown = vendor) =>
    ev({
      type: "completed",
      payload: { exit_code: 3, harness_reported_error: true, vendor_failure },
    });
  const refusal = (rate_limit: Record<string, unknown>) =>
    ev({ type: "error", error: "quota refusal", rate_limit });
  const DATED = { resets_at: "2026-12-09T15:00:00.000Z", retry_delay_ms: 10_800_000 };
  const UNDATED = { resets_at: null, retry_delay_ms: null, reopening: "unknown" };

  it.each([
    ["a dated refusal", DATED],
    ["an undated refusal", UNDATED],
  ])("keeps %s as the try's category", (_label, rateLimit) => {
    const t = fresh();
    observeAttemptTelemetry(t, refusal(rateLimit));
    observeAttemptTelemetry(t, voicedExit3());
    expect(t.transientFailures).toMatchObject([
      { category: "rate_limited", retryDelayMs: rateLimit.retry_delay_ms },
      { category: "rate_limited", adapterCode: "exit_3", retryable: false },
    ]);
    expect(dominantHarnessFailureCategory(t.transientFailures)).toBe("rate_limited");
  });

  it("does not lend the refusal to an exit that carries no vendor failure of its own", () => {
    const t = fresh();
    observeAttemptTelemetry(t, refusal(DATED));
    observeAttemptTelemetry(
      t,
      ev({ type: "completed", payload: { exit_code: 3, harness_reported_error: true } }),
    );
    expect(t.transientFailures.at(-1)!.category).toBe("unknown_harness_error");
  });

  it("does not lend a bare backoff to the exit", () => {
    const t = fresh();
    observeAttemptTelemetry(t, refusal({ resets_at: null, retry_delay_ms: 1000 }));
    observeAttemptTelemetry(t, voicedExit3());
    expect(t.transientFailures.at(-1)!.category).toBe("unknown_harness_error");
  });

  it("a silent exit and a signal kill stay crashes after a refusal", () => {
    const t = fresh();
    observeAttemptTelemetry(t, refusal(DATED));
    observeAttemptTelemetry(t, ev({ type: "completed", payload: { exit_code: 3 } }));
    expect(t.transientFailures.at(-1)!.category).toBe("process_crash");
    const killed = fresh();
    observeAttemptTelemetry(killed, refusal(DATED));
    observeAttemptTelemetry(
      killed,
      ev({ type: "completed", payload: { exit_signal: "SIGKILL", harness_reported_error: true } }),
    );
    expect(killed.transientFailures.at(-1)!.category).toBe("process_crash");
  });

  it("clears the quota-refusal flag when a later typed non-quota terminal arrives in the same try", () => {
    const api500 = fresh();
    observeAttemptTelemetry(api500, refusal(DATED));
    observeAttemptTelemetry(
      api500,
      ev({ type: "error", error: "upstream failed", payload: { api_error_status: 500 } }),
    );
    observeAttemptTelemetry(api500, voicedExit3());
    expect(api500.transientFailures.at(-1)!.category).toBe("unknown_harness_error");
    expect(dominantHarnessFailureCategory(api500.transientFailures)).toBe("unknown_harness_error");

    const reqRefusal = fresh();
    observeAttemptTelemetry(reqRefusal, refusal(DATED));
    observeAttemptTelemetry(
      reqRefusal,
      ev({
        type: "error",
        error: "not retryable",
        request_refusal: { kind: "vendor_not_retryable", source: "agy_stderr", error_id: null },
      }),
    );
    observeAttemptTelemetry(reqRefusal, voicedExit3());
    expect(reqRefusal.transientFailures.at(-1)!.category).toBe("unknown_harness_error");

    const bareBackoff = fresh();
    observeAttemptTelemetry(bareBackoff, refusal(DATED));
    observeAttemptTelemetry(bareBackoff, refusal({ resets_at: null, retry_delay_ms: 1000 }));
    observeAttemptTelemetry(bareBackoff, voicedExit3());
    expect(bareBackoff.transientFailures.at(-1)!.category).toBe("unknown_harness_error");
  });

  it("re-arms the flag when another quota refusal follows a non-quota terminal in the same try", () => {
    const t = fresh();
    observeAttemptTelemetry(t, refusal(DATED));
    observeAttemptTelemetry(
      t,
      ev({ type: "error", error: "upstream failed", payload: { api_error_status: 500 } }),
    );
    observeAttemptTelemetry(t, refusal(UNDATED));
    observeAttemptTelemetry(t, voicedExit3());
    expect(t.transientFailures).toMatchObject([
      { category: "rate_limited", retryDelayMs: 10_800_000 },
      { category: "rate_limited", retryDelayMs: null },
      { category: "rate_limited", adapterCode: "exit_3", retryable: false },
    ]);
    expect(dominantHarnessFailureCategory(t.transientFailures)).toBe("rate_limited");
  });

  it.each([
    { completed: true, retry: true },
    { completed: true, retry: false },
    { completed: false, retry: true },
  ])(
    "does not inherit a previous quota refusal (completed: $completed, retry: $retry)",
    ({ completed, retry }) => {
      const t = fresh();
      observeAttemptTelemetry(t, refusal(DATED));
      if (completed) observeAttemptTelemetry(t, voicedExit3());
      expect(t.transientFailures.at(-1)?.category).toBe("rate_limited");
      if (retry) beginNativeRetry(t);
      observeAttemptTelemetry(t, voicedExit3());
      expect(t.transientFailures).toHaveLength(completed ? 3 : 2);
      expect(t.transientFailures.at(-1)).toMatchObject({
        category: "unknown_harness_error",
        adapterCode: "exit_3",
        retryable: false,
      });
      expect(dominantHarnessFailureCategory(t.transientFailures)).toBe("unknown_harness_error");
    },
  );

  it("retires provisional authentication_failed notices when a terminal provider_refused arrives", () => {
    const t = fresh();
    observeAttemptTelemetry(
      t,
      ev({
        type: "status",
        text: "api_retry: authentication_failed",
        status: { kind: "api_retry", error_category: "authentication_failed" },
        payload: { api_retry: true },
      }),
    );
    expect(t.transientFailures.some((f) => f.category === "auth_failed" && !f.retired)).toBe(true);
    observeAttemptTelemetry(
      t,
      ev({
        type: "error",
        error: "Claude refused this request due to content safety policy.",
        request_refusal: {
          kind: "provider_refused",
          source: "claude_stdout",
          cause: "content_filter",
        },
      }),
    );
    expect(t.transientFailures.every((f) => f.category !== "auth_failed" || f.retired)).toBe(true);
  });
});
