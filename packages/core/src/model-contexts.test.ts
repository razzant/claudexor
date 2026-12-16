import { describe, expect, it } from "vitest";
import { ModelSelectionRequiredError } from "./errors.js";
import { validateModel } from "./model.js";
import { assertSendableNativeModel } from "./model-families.js";
import {
  modelContextRefusal,
  modelSelectorDetail,
  selectModelContext,
  selectorGrammarRefused,
} from "./model-contexts.js";

const SELECTOR = "context/1m/gemini-4-neon-xhigh";
const NATIVE = "gemini-4-neon[context=1m,reasoning_effort=xhigh]";
const cursorLike = { modelContexts: async () => [], effortParameter: "--model" };

describe("context selectors", () => {
  it("are vocabulary only of an adapter that publishes their offers", () => {
    expect(modelSelectorDetail(cursorLike).contextSelectors).toBe(true);
    expect(modelSelectorDetail({}).contextSelectors).toBe(false);
    expect(selectorGrammarRefused(cursorLike, "context/1M/x")).toBe(true);
    expect(selectorGrammarRefused(cursorLike, SELECTOR)).toBe(false);
    // Elsewhere the same string is an ordinary manual id: never refused as grammar.
    expect(selectorGrammarRefused({}, "context/1M/x")).toBe(false);
    expect(() => assertSendableNativeModel(SELECTOR)).not.toThrow();
    expect(() => assertSendableNativeModel(SELECTOR, true)).toThrow(ModelSelectionRequiredError);
  });

  it("judge the expansion against the list, and refuse only a malformed one", () => {
    const detail = { contextSelectors: true };
    expect(validateModel(SELECTOR, [NATIVE], "api", "authoritative", detail).status).toBe("ok");
    const forwarded = validateModel(SELECTOR, ["gemini-4-neon-xhigh"], "api", "advisory", detail);
    expect(forwarded.status).not.toBe("rejected");
    expect(forwarded.message).toContain(`expands to "${NATIVE}"`);
    const malformed = validateModel("context/1m/gemini-4-neon", [], "api", "advisory", detail);
    expect(malformed).toMatchObject({ status: "rejected" });
    expect(malformed.message).toContain("never forwarded");
    // Without the vocabulary the string is judged as the id it is.
    const plain = validateModel(SELECTOR, [SELECTOR], "api", "authoritative");
    expect(plain.status).toBe("ok");
    expect(validateModel(SELECTOR, [], "api", "advisory").message).not.toContain("expands");
  });

  it("send their own level exactly and refuse a contradicting effort or another prepared id", () => {
    expect(selectModelContext(undefined, SELECTOR)).toMatchObject({
      model: NATIVE,
      effort: { requested: null, submitted: "xhigh", resolution: "exact", parameter: "--model" },
    });
    expect(selectModelContext("xhigh", SELECTOR).effort.requested).toBe("xhigh");
    expect(() => selectModelContext("high", SELECTOR)).toThrow(ModelSelectionRequiredError);
    expect(modelContextRefusal(SELECTOR, "xhigh", NATIVE)).toBeNull();
    expect(modelContextRefusal(SELECTOR, null, `${NATIVE}-fast`)).toContain(
      "instead of its own expansion",
    );
    expect(modelContextRefusal(SELECTOR, null, null)).toContain('"no model"');
    for (const bad of [
      "context//x-high",
      "context/1m/a[b]-high",
      "context/1m/x-high-low",
      "context/1m",
    ])
      expect(modelContextRefusal(bad, null)).toContain("the grammar is");
  });
});
