import { describe, expect, it } from "vitest";
import {
  TryModels,
  continuityComparedModel,
  continuityReceipt,
} from "./inrun-continuity-receipt.js";
import type { HarnessEvent } from "@claudexor/schema";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";

/**
 * A continued try of a `family/<key>` lane attests its model against the listed
 * member that try submitted, never against the selector the vendor never saw.
 */
describe("in-run continuity compares a family try through its submitted member", () => {
  const receipt = (requested: string | null, submitted: string | null, observed: string | null) =>
    continuityReceipt({
      deps: { runId: "run-1", attemptId: "att-1" } as unknown as InRunContinuityDeps,
      continued: {
        carrier: "native_moved",
        cause: "vendor_limit",
        fromProfileId: "a",
        toProfileId: "b",
        memory: "full",
        inputDelivery: "confirmed",
        summarized: false,
      },
      tryIndex: 1,
      requestedModel: continuityComparedModel(requested, submitted),
      observedModel: observed,
      nativeRejected: false,
      identity: "matched_before_effects",
      reingestedTokens: null,
    });

  it("an intended member is a match, another member a mismatch", () => {
    // The earlier comparison used the selector and called this intended match a mismatch.
    expect(
      receipt("family/gemini-3.7-flash", "gemini-3.7-flash-low", "gemini-3.7-flash-low"),
    ).toMatchObject({ observedModel: "gemini-3.7-flash-low", modelMismatch: false });
    expect(
      receipt("family/gemini-3.7-flash", "gemini-3.7-flash-low", "gemini-3.7-flash-high")
        .modelMismatch,
    ).toBe(true);
  });

  it("without the try's own submitted member the comparison is unknown, not a mismatch", () => {
    expect(receipt("family/gemini-3.7-flash", null, "gemini-3.7-flash-low").modelMismatch).toBe(
      null,
    );
  });

  it("a native id is compared as requested, unchanged", () => {
    expect(continuityComparedModel("m1", "m1-fast")).toBe("m1");
    expect(receipt("m1", "m1-fast", "m1").modelMismatch).toBe(false);
    expect(receipt("m1", null, "m2").modelMismatch).toBe(true);
  });
});

describe("one try's model evidence (TryModels)", () => {
  const ev = (fields: Partial<HarnessEvent>) => fields as HarnessEvent;
  const submitted = (id: string) =>
    ev({ processing: { submittedNative: id } as HarnessEvent["processing"] });

  it("compares a family try through the first member its events carry", () => {
    const models = new TryModels();
    models.begin("family/grok-4.7");
    // No receipt yet: unknown, never the selector.
    expect(models.compared).toBe(null);
    models.observe(submitted("grok-4.7-high"));
    models.observe(ev({ observed_model: "grok-4.7-high" }));
    models.observe(submitted("grok-4.7-low"));
    models.observe(ev({ observed_model: "grok-4.7-low" }));
    expect({ compared: models.compared, observed: models.observed }).toEqual({
      compared: "grok-4.7-high",
      observed: "grok-4.7-high",
    });
  });

  it("starts each try afresh and keeps a native request as requested", () => {
    const models = new TryModels();
    models.begin("family/grok-4.7");
    models.observe(submitted("grok-4.7-high"));
    models.observe(
      ev({
        observed_model: "Grok 4.7 High",
        observed_model_catalog_match: {
          label: "Grok 4.7 High",
          id: "grok-4.7-high",
          source: "account_catalog",
          profile_id: "a",
        },
      }),
    );
    expect([models.compared, models.observed, models.observedCatalogId]).toEqual([
      "grok-4.7-high",
      "Grok 4.7 High",
      "grok-4.7-high",
    ]);
    models.begin("family/grok-4.7");
    expect([models.compared, models.observed, models.observedCatalogId]).toEqual([
      null,
      null,
      null,
    ]);
    models.begin("m1");
    models.observe(submitted("m1-fast"));
    models.observe(ev({ observed_model: "" }));
    expect({ compared: models.compared, observed: models.observed }).toEqual({
      compared: "m1",
      observed: null,
    });
  });
});

describe("a Cursor display label is compared through its same-event catalog proof (W2 item 9)", () => {
  const ev = (fields: Partial<HarnessEvent>) => fields as HarnessEvent;
  const match = (label: string, id: string) =>
    ({ label, id, source: "account_catalog", profile_id: "b" }) as const;
  const receiptOf = (models: TryModels) =>
    continuityReceipt({
      deps: { runId: "run-1", attemptId: "att-1" } as unknown as InRunContinuityDeps,
      continued: {
        carrier: "native_moved",
        cause: "vendor_limit",
        fromProfileId: "a",
        toProfileId: "b",
        memory: "full",
        inputDelivery: "confirmed",
        summarized: false,
      },
      tryIndex: 1,
      requestedModel: models.compared,
      observedModel: models.observed,
      observedCatalogId: models.observedCatalogId,
      nativeRejected: false,
      identity: "matched_before_effects",
      reingestedTokens: null,
    });
  const tryWith = (observedEvent: Partial<HarnessEvent>) => {
    const models = new TryModels();
    models.begin("family/grok-4.7");
    models.observe(
      ev({ processing: { submittedNative: "grok-4.7-high" } as HarnessEvent["processing"] }),
    );
    models.observe(ev(observedEvent));
    return receiptOf(models);
  };

  it("the label its account lists for the submitted member is a match; the raw label is kept", () => {
    expect(
      tryWith({
        observed_model: "Grok 4.7 High",
        observed_model_catalog_match: match("Grok 4.7 High", "grok-4.7-high"),
      }),
    ).toMatchObject({ observedModel: "Grok 4.7 High", modelMismatch: false });
  });

  it("a proof for another member is a mismatch; a label without proof never matches by itself", () => {
    expect(
      tryWith({
        observed_model: "Grok 4.7 Low",
        observed_model_catalog_match: match("Grok 4.7 Low", "grok-4.7-low"),
      }).modelMismatch,
    ).toBe(true);
    expect(tryWith({ observed_model: "Grok 4.7 High" }).modelMismatch).toBe(true);
    // A proof whose label is not this event's observed string proves nothing.
    expect(
      tryWith({
        observed_model: "Grok 4.7 High",
        observed_model_catalog_match: match("Other label", "grok-4.7-high"),
      }).modelMismatch,
    ).toBe(true);
  });
});
