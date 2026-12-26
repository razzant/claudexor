import { describe, expect, it } from "vitest";
import { RoutingPreflightError } from "@claudexor/budget";
import { routingFailureClassification } from "./orchestrator.js";
import { dispatchFallbackStopped } from "./routing-failure.js";

/**
 * A-1/D-9/#22: a routing preflight refusal (quality routing with no comparable
 * user-declared tier for the intent) is a CONFIGURATION error, not a
 * harness-availability problem. Every strategy's routing catch runs the throw
 * through this one classifier, so it must map RoutingPreflightError → config_error
 * (with config remediation) and every other routing throw → harness_unavailable.
 */
describe("routingFailureClassification", () => {
  it("classifies a RoutingPreflightError as config_error with config remediation", () => {
    const err = new RoutingPreflightError(
      "quality routing requires a comparable user-declared tier for intent 'implement'",
    );
    expect(err.code).toBe("routing_preflight_refused");
    const result = routingFailureClassification(err);
    expect(result.category).toBe("config_error");
    expect(result.code).toBeNull();
    expect(result.nextActions?.join(" ")).not.toMatch(/re-?authenticate|log ?in|sign ?in/i);
    expect(result.nextActions).toEqual([
      expect.stringMatching(/check .*settings/i),
      "Open diagnostics",
      expect.stringMatching(/retry .*configur/i),
    ]);
  });

  it("detects the refusal by typed code (robust across duplicate package copies)", () => {
    // A structurally-equal error from another @claudexor/budget copy carries the
    // same typed `code` but fails instanceof; the classifier must still catch it.
    const cloned = Object.assign(new Error("preflight refused"), {
      code: "routing_preflight_refused",
    });
    expect(routingFailureClassification(cloned).category).toBe("config_error");
  });

  it.each([
    new Error("no harness remains eligible for 'implement' after budget and quota routing"),
    Object.assign(new Error("x"), { code: "not_a_real_code" }),
  ])("keeps unrelated errors untyped and free of config remediation (%s)", (err) => {
    const result = routingFailureClassification(err);
    expect(result.category).toBe("harness_unavailable");
    expect(result.nextActions).toBeUndefined();
    expect(result.code).toBeNull();
  });

  it("is null-safe for a non-object throw", () => {
    expect(routingFailureClassification("boom").category).toBe("harness_unavailable");
    expect(routingFailureClassification(undefined).category).toBe("harness_unavailable");
  });

  /**
   * Quota admission moved INTO routing (the account that will actually spawn is
   * the one whose windows are checked), so a spent subscription window is now
   * thrown here rather than inside a candidate attempt. The per-slot catch that
   * records `CandidateRun.declaredFailure` never sees it, which makes this
   * classifier the last place that can carry the typed refusal. If it drops the
   * code, `final/failure.yaml` says `code: null` and a scheduler is back to
   * parsing prose for the reopen time.
   */
  it("carries a typed refusal's code and reset time through the routing terminal", () => {
    const resetsAt = "2026-08-02T18:00:00.000Z";
    const err = Object.assign(new Error("credential profile is over its headroom threshold"), {
      code: "subscription_window_exhausted",
      category: "harness_unavailable",
      resetsAt,
    });
    const result = routingFailureClassification(err);
    expect(result.category).toBe("harness_unavailable");
    expect(result.code).toBe("subscription_window_exhausted");
    expect(result.resetsAt).toBe(resetsAt);
  });

  it("stops solo fallback dispatch on provider_refused to preserve attachment no-resend guarantees", () => {
    expect(
      dispatchFallbackStopped({ code: "provider_refused" }, {}, { adapter: { id: "claude" } }),
    ).toBe(true);
  });
});
