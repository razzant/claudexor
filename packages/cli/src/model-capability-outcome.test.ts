import { describe, expect, it, vi } from "vitest";
import type { CapabilityBinding, ModelCapabilityLedger } from "@claudexor/daemon";
import { ModelCallRequest, ModelCallResult, type ModelRoutingEvidence } from "@claudexor/schema";
import { contentRefusalOutcome, modelCapabilityOutcome } from "./model-capability-outcome.js";

describe("model-capability-outcome content_refusal defense-in-depth", () => {
  const baseResult = (over: Partial<ModelCallResult> = {}): ModelCallResult =>
    ModelCallResult.parse({
      outcome: "failed",
      message: null,
      route: {
        source: "claude",
        model: "claude-opus-5-6",
        credentialProfileId: "claude-a",
        accountFingerprint: "fp-a",
      },
      usage: {
        input_tokens: 100,
        output_tokens: 0,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: null,
      },
      appliedOptions: {},
      problem: {
        code: "provider_refused",
        message: "Claude declined the content of this request (frontier_llm).",
        retryable: true,
        context: {
          httpStatus: 403,
          refusalCategory: "frontier_llm",
          failure: { cause: "content_refusal", scope: "request", generation: "unknown" },
        },
      },
      cost: {
        knowledge: "unknown",
        billing: "unknown",
        source: "claude.cli",
        provenance: ["fixture"],
        estimatedUsd: null,
        cashUsd: null,
        valuationUsd: null,
        valuationKnowledge: "unknown",
      },
      ...over,
    });

  it("short-circuits contentRefusalOutcome on failure.cause=content_refusal for any source even without callback", () => {
    const routing: ModelRoutingEvidence = {
      selectionReason: "listed",
      retryOfOperationId: "op-prev",
      poolEvents: [],
    };
    const outcome = contentRefusalOutcome(baseResult(), false, routing);
    expect(outcome).not.toBeNull();
    expect(outcome?.problem?.retryable).toBe(false);
    expect(outcome?.routing?.differentialOutcome).toBe("inconclusive");
  });

  it("never classifies an HTTP 4xx content_refusal as an account-penalizing unclassified refusal", async () => {
    const ledger = {
      current: () => true,
      servedAfter: () => false,
      served: vi.fn(),
      refuse: vi.fn(),
      offer: vi.fn(),
      settleRetry: vi.fn(),
      live: () => [],
    } as unknown as ModelCapabilityLedger;
    const binding: CapabilityBinding = {
      harnessId: "claude",
      profileId: "claude-a",
      model: "opus",
      fingerprint: "fp-a",
      generation: 1,
      revision: 1,
      order: 1,
    };
    const request = ModelCallRequest.parse({
      source: "claude",
      model: "opus",
      account: { mode: "auto" },
      messages: [{ role: "user", content: "Hello" }],
    });
    const out = await modelCapabilityOutcome({
      request,
      result: baseResult(),
      operationId: "op-1",
      binding,
      retry: null,
      ledger,
      routing: { selectionReason: "listed", poolEvents: [] },
      dispatched: true,
      hasAlternative: async () => ({ clean: true, capable: true }),
    });
    expect(ledger.offer).not.toHaveBeenCalled();
    expect(ledger.refuse).not.toHaveBeenCalled();
    expect(out.problem?.context["retryOnOtherAccount"]).toBeUndefined();
  });
});
