import { describe, expect, it } from "vitest";
import { RunFailure } from "./control-run-failure.js";
import { runFactsForReader } from "./thread-history-reader.js";

describe("native attachment failure vocabulary", () => {
  it.each(["native_attachment_unavailable", "delivery_unknown"] as const)(
    "keeps the diagnosis of %s visible without passing a new detail to a v1 or v2 reader",
    (code) => {
      const failure = RunFailure.parse({
        code,
        category: "harness_error",
        safeMessage: "Codex native media fixture",
        nextActions: ["Inspect before retrying"],
        requestRefusal: {
          kind: code,
          source: "codex_app_server",
          reason: code === "delivery_unknown" ? "network" : "model",
        },
      });
      const summary = { failure };
      expect(runFactsForReader(summary, true, true, "3")).toBe(summary);
      for (const version of [undefined, "1", "2"] as const) {
        const projected = runFactsForReader(summary, true, true, version).failure;
        expect(projected).toMatchObject({
          code: version && code === "delivery_unknown" ? code : null,
          safeMessage: failure.safeMessage,
          nextActions: failure.nextActions,
        });
        expect(projected).not.toHaveProperty("requestRefusal");
      }
    },
  );

  it("keeps the vendor's own refusal inside an unknown delivery, for a v3 reader only", () => {
    const requestRefusal = {
      kind: "delivery_unknown",
      source: "agy_print",
      reason: "provider_error",
      vendor_refusal: { kind: "vendor_not_retryable", source: "agy_stderr", error_id: "fx-1" },
    } as const;
    const failure = RunFailure.parse({
      code: "delivery_unknown",
      category: "harness_error",
      safeMessage: "Antigravity fixture",
      requestRefusal,
    });
    expect(failure.requestRefusal).toEqual(requestRefusal);
    expect(runFactsForReader({ failure }, true, true, "3").failure).toBe(failure);
    for (const version of ["1", "2"] as const)
      expect(runFactsForReader({ failure }, true, true, version).failure).not.toHaveProperty(
        "requestRefusal",
      );
  });

  it("keeps the previous raw API refusal in the v1 and v2 vocabularies", () => {
    const failure = RunFailure.parse({
      code: "delivery_unknown",
      category: "harness_error",
      safeMessage: "Raw provider fixture",
      requestRefusal: { kind: "delivery_unknown", source: "raw_api_post", reason: "network" },
    });
    for (const version of ["1", "2", "3"] as const)
      expect(runFactsForReader({ failure }, true, true, version).failure).toBe(failure);
  });
});
