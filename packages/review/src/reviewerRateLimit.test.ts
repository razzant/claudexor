import { describe, expect, it } from "vitest";
import { createReviewerRetryGate } from "./reviewerRateLimit.js";

describe("createReviewerRetryGate", () => {
  it("vetoes transient retries when a terminal provider_refused request_refusal arrived", () => {
    const gate = createReviewerRetryGate();
    gate.observe({ transient: { kind: "service_unavailable", retry_delay_ms: 1000 } });
    expect(gate.allowsRetry("claude-opus-5-6")).toBe(true);
    gate.observe({
      request_refusal: {
        kind: "provider_refused",
        source: "claude_stdout",
        cause: "content_filter",
      },
    });
    expect(gate.allowsRetry("claude-opus-5-6")).toBe(false);
  });
});
