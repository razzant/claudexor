import { describe, expect, it } from "vitest";
import type { RunTelemetry } from "@claudexor/schema";
import { controlRoute } from "./run-card-facts.js";

const request = { primaryHarness: "worker", model: "requested", models: { worker: "specific" } };
const tried = {
  attempt_id: "first",
  harness_id: "worker",
  observed_model: "earlier-model",
  last_native_model: { submitted: "specific", observed: "earlier-model", model_fallback: false },
};
const decided = {
  attempt_id: "deciding",
  harness_id: "reserve",
  fallback_from_harness: "worker" as string | null,
  observed_model: "obsolete-same-attempt-model",
  last_native_model: {
    submitted: "reserve-hint",
    observed: null as string | null,
    model_fallback: false,
  },
};
function route(
  final: (Omit<typeof decided, "last_native_model"> & { last_native_model?: unknown }) | null,
  finalAttemptId: string | null = "deciding",
) {
  const attempts = final ? [tried, { ...tried, attempt_id: "deciding" }, final] : [tried];
  return controlRoute({ final_attempt_id: finalAttemptId, attempts } as RunTelemetry, request);
}

describe("deciding run route", () => {
  it("reports engine substitution without stealing a model label from any older attempt or try", () => {
    expect(route(decided)).toEqual({
      requestedHarness: "worker",
      requestedModel: "specific",
      submittedModel: "reserve-hint",
      submittedNativeModel: null,
      harnessId: "reserve",
      adapterHandoff: true,
      harnessFallback: true,
      fallbackFromHarness: "worker",
      modelFallback: false,
      fallbackFromModel: null,
      observedModel: null,
      soleHarness: null,
      verified: false,
    });
  });

  it("uses only the selected physical try's observation", () => {
    expect(
      route({
        ...decided,
        last_native_model: {
          submitted: "reserve-hint",
          observed: "reported",
          model_fallback: false,
        },
      }),
    ).toMatchObject({ submittedModel: "reserve-hint", observedModel: "reported", verified: true });
  });

  it("keeps the engine decision separate from vendor observations and from preflight", () => {
    const sameHarness = { ...decided, harness_id: "worker", fallback_from_harness: null };
    expect(
      route({
        ...sameHarness,
        last_native_model: { submitted: "reserve-hint", observed: null, model_fallback: true },
      }),
    ).toMatchObject({
      adapterHandoff: true,
      harnessFallback: false,
      modelFallback: true,
      observedModel: null,
      verified: false,
    });
    expect(
      route({
        ...sameHarness,
        last_native_model: {
          submitted: "specific",
          observed: "Specific display name",
          model_fallback: false,
        },
      }),
    ).toMatchObject({
      adapterHandoff: true,
      harnessFallback: false,
      modelFallback: false,
      verified: true,
    });
    expect(route({ ...decided, last_native_model: null })).toMatchObject({
      adapterHandoff: false,
      harnessId: "reserve",
      submittedModel: null,
      harnessFallback: null,
      modelFallback: null,
      observedModel: null,
      verified: false,
    });
    expect(
      route({ ...decided, last_native_model: { submitted: "only prepared", observed: null } }),
    ).toMatchObject({
      adapterHandoff: null,
      submittedModel: null,
      harnessFallback: null,
      modelFallback: null,
      observedModel: null,
      verified: false,
    });
    expect(controlRoute(null, request)).toMatchObject({
      requestedHarness: "worker",
      requestedModel: "specific",
      adapterHandoff: null,
      harnessId: null,
      observedModel: null,
      verified: false,
    });
    expect(controlRoute(null, {})).toBeNull();
  });

  it.each([null, "not-in-journal"])("does not invent a decisive try when id is %s", (id) => {
    expect(route(null, id)).toMatchObject({
      requestedModel: "specific",
      submittedModel: null,
      harnessId: null,
      harnessFallback: null,
      observedModel: null,
      verified: false,
    });
  });
});
