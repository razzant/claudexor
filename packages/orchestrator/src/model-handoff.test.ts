import { describe, expect, it } from "vitest";
import { HarnessModel, type ProcessingReceipt } from "@claudexor/schema";
import { engineModelHandoff } from "./model-handoff.js";

// Fictional catalog rows: the shapes a live enumeration and a frozen hint list produce.
const live = (id: string, resolved?: string) =>
  HarnessModel.parse({ id, label: null, ...(resolved ? { resolved_model: resolved } : {}) });
const hint = (id: string) => HarnessModel.parse({ id, label: null, origin: "hint" });
const sent = (model: string | null, submittedNative: string | null = null) => ({
  model_hint: model,
  processing: submittedNative ? ({ submittedNative } as unknown as ProcessingReceipt) : undefined,
  credential_profile: null,
});

describe("engineModelHandoff", () => {
  it("is no fallback without an engine override", () => {
    expect(engineModelHandoff(undefined, sent("m"), [], undefined)).toEqual({
      submitted: "m",
      native: null,
      modelFallback: false,
    });
    expect(engineModelHandoff("m", sent("m"), [], undefined)).toEqual({
      submitted: "m",
      native: null,
      modelFallback: false,
    });
  });

  it("a live alias of the replaced model is not a fallback (earlier alias spelling)", () => {
    const rows = [live("model-full-id"), live("short", "model-full-id")];
    expect(engineModelHandoff("model-full-id", sent("short"), rows, undefined)).toEqual({
      submitted: "short",
      native: null,
      modelFallback: false,
      fallbackFrom: "model-full-id",
    });
  });

  it("live rows naming two different models prove the fallback", () => {
    const rows = [live("chosen"), live("reserve")];
    expect(engineModelHandoff("chosen", sent("reserve"), rows, undefined)).toMatchObject({
      submitted: "reserve",
      modelFallback: true,
      fallbackFrom: "chosen",
    });
  });

  it.each([
    ["no catalog", []],
    ["hint-only rows", [hint("chosen"), hint("reserve")]],
    ["only one spelling listed", [live("chosen")]],
  ] as const)("different strings the catalog does not explain stay unproven (%s)", (_n, rows) => {
    expect(engineModelHandoff("chosen", sent("reserve"), rows, undefined)).toEqual({
      submitted: "reserve",
      native: null,
      modelFallback: null,
      // The override and its replaced id stay visible either way.
      fallbackFrom: "chosen",
    });
  });

  it("an override of the harness default is recorded but not proven", () => {
    expect(engineModelHandoff(null, sent("reserve"), [live("reserve")], undefined)).toEqual({
      submitted: "reserve",
      native: null,
      modelFallback: null,
      fallbackFrom: null,
    });
  });

  it("a model-id effort carrier records the id it sent beside the hint", () => {
    expect(
      engineModelHandoff(undefined, sent("family", "family-high"), [], { parameter: "--model" }),
    ).toEqual({ submitted: "family", native: "family-high", modelFallback: false });
    // A flag carrier's submittedNative is a service mode, never a model id.
    expect(
      engineModelHandoff(undefined, sent("family", "fastMode=true"), [], { parameter: "--effort" }),
    ).toEqual({ submitted: "family", native: null, modelFallback: false });
    expect(
      engineModelHandoff(undefined, sent("family", "family"), [], { parameter: "--model" }),
    ).toEqual({ submitted: "family", native: null, modelFallback: false });
  });
});
