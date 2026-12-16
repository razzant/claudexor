import { describe, expect, it } from "vitest";
import { buildRouteProof, classifyDiversity } from "./route.js";

const SELECTOR_1M = "context/1m/gemini-4-neon-xhigh";
const SELECTOR_300K = "context/300k/gemini-4-neon-xhigh";
const NATIVE_1M = "gemini-4-neon[context=1m,reasoning_effort=xhigh]";
const NATIVE_300K = "gemini-4-neon[context=300k,reasoning_effort=xhigh]";
// What Cursor's stream reports for these two pairs (a recorded `--print` run).
const LABEL_1M = "Gemini 4 Neon 1M Extra High";
const LABEL_300K = "Gemini 4 Neon 300K Extra High";

/** One seat's proof: its request and, when given, the model its stream reported. */
const seat = (model_hint: string, observed: string | null, harness_id = "cursor") =>
  buildRouteProof(
    {
      harness_id,
      provider_family: harness_id === "cursor" ? "cursor" : "openai",
      model_hint,
    },
    observed ? { model_id: observed, evidence_source: "stream_event" } : {},
  );
const statuses = (proofs: ReturnType<typeof seat>[], submitted?: (string | undefined)[]) =>
  classifyDiversity(proofs, submitted).map((proof) => proof.status);

describe("a context seat's route proof", () => {
  it("keeps the request beside the report; `verified` is no window check", () => {
    expect(seat(SELECTOR_1M, LABEL_1M)).toMatchObject({
      requested: { harness_id: "cursor", model_hint: SELECTOR_1M },
      observed: { model_id: LABEL_1M, evidence_source: "stream_event" },
      status: "verified",
    });
    // A label of another window is still the stream's report for this account,
    // never a proven window, token limit or price, and never rewritten.
    expect(seat(SELECTOR_1M, LABEL_300K)).toMatchObject({
      requested: { model_hint: SELECTOR_1M },
      observed: { model_id: LABEL_300K },
      status: "verified",
    });
    expect(seat(SELECTOR_1M, null)).toMatchObject({
      requested: { model_hint: SELECTOR_1M },
      observed: { model_id: null, evidence_source: "unavailable" },
      status: "unverified",
    });
  });
});

describe("classifyDiversity compares a context seat by its own level", () => {
  it("never calls one level at two windows a collapse, as sent or raw", () => {
    // Both streams happen to report one label; the windows are one model.
    const windows = [seat(SELECTOR_1M, LABEL_1M), seat(SELECTOR_300K, LABEL_1M)];
    expect(statuses(windows, [NATIVE_1M, NATIVE_300K])).toEqual(["verified", "verified"]);
    // A seat whose preparation stated no sent id keeps its raw selector: the same level.
    expect(statuses(windows)).toEqual(["verified", "verified"]);
    expect(statuses(windows, [NATIVE_1M, undefined])).toEqual(["verified", "verified"]);
  });

  it("is that level for a native seat that asked for it", () => {
    const pair = [seat(SELECTOR_1M, LABEL_1M), seat("gemini-4-neon-xhigh", LABEL_1M)];
    expect(statuses(pair, [NATIVE_1M, "gemini-4-neon-xhigh"])).toEqual(["verified", "verified"]);
    expect(statuses(pair)).toEqual(["verified", "verified"]);
  });

  it("treats the same native argument as one level for both an explicit id and a selector", () => {
    const pair = [seat(NATIVE_1M, LABEL_1M), seat(SELECTOR_1M, LABEL_1M)];
    expect(statuses(pair, [NATIVE_1M, NATIVE_1M])).toEqual(["verified", "verified"]);
    expect(statuses(pair)).toEqual(["verified", "verified"]);
    expect(statuses([...pair, seat("gemini-4-neon-high", LABEL_1M)])).toEqual(
      Array(3).fill("same_model_fallback"),
    );
  });

  it("still flags another level reported as the same model", () => {
    const pair = [seat(SELECTOR_1M, LABEL_1M), seat("gemini-4-neon-high", LABEL_1M)];
    expect(statuses(pair, [NATIVE_1M, "gemini-4-neon-high"])).toEqual([
      "same_model_fallback",
      "same_model_fallback",
    ]);
    expect(statuses(pair)).toEqual(["same_model_fallback", "same_model_fallback"]);
  });

  it("names no model for a malformed selector, as for a family whose member is unknown", () => {
    const pair = [seat("context/1m/gemini 4 neon-xhigh", "x"), seat("gemini-4-neon-xhigh", "x")];
    expect(statuses(pair)).toEqual(["verified", "verified"]);
  });

  it("keeps a `context/` string a manual id where no adapter expands it", () => {
    // That harness sends the string itself, so two of them are two models.
    const manual = [seat(SELECTOR_1M, "m", "codex"), seat(SELECTOR_300K, "m", "codex")];
    expect(statuses(manual)).toEqual(["same_model_fallback", "same_model_fallback"]);
  });
});
