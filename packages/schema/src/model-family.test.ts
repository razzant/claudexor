import { describe, expect, it } from "vitest";
import {
  HarnessModelFamily,
  effortVariantFamily,
  isModelFamilySelector,
  modelFamilySelectorKey,
} from "./model-family.js";
import { quotaSnapshotAvailability } from "./quota-availability.js";

describe("family/<key> selector grammar", () => {
  it("recognizes every string in the grammar and extracts only well-formed keys", () => {
    expect(isModelFamilySelector("family/grok-4.7")).toBe(true);
    expect(isModelFamilySelector("family/")).toBe(true);
    expect(isModelFamilySelector("grok-4.7-high")).toBe(false);
    expect(isModelFamilySelector("Family/grok-4.7")).toBe(false);
    expect(isModelFamilySelector(null)).toBe(false);
    expect(modelFamilySelectorKey("family/gemini-3.8-flash")).toBe("gemini-3.8-flash");
    expect(modelFamilySelectorKey("family/")).toBeNull();
    expect(modelFamilySelectorKey("family/a b")).toBeNull();
    expect(modelFamilySelectorKey("gemini-3.8-flash")).toBeNull();
  });

  it("keeps the legacy family algorithm: one level token removed, every other token kept", () => {
    expect(effortVariantFamily("grok-4.7-high-fast")).toEqual({
      key: "grok-4.7-fast",
      level: "high",
    });
    expect(effortVariantFamily("gpt-5.5-extra-high")).toEqual({
      key: "gpt-5.5-extra",
      level: "high",
    });
    expect(effortVariantFamily("gpt-5.3-codex")).toEqual({ key: "gpt-5.3-codex", level: null });
    expect(effortVariantFamily("x-low-high")).toBeNull();
  });

  it("publishes a strict family shape with two or more levels", () => {
    const family = {
      selector: "family/grok-4.7",
      label: null,
      effortLevels: ["low", "high"],
      members: [
        { effort: "low", id: "grok-4.7-low" },
        { effort: "high", id: "grok-4.7-high" },
      ],
    };
    expect(HarnessModelFamily.parse(family)).toEqual(family);
    expect(HarnessModelFamily.safeParse({ ...family, extra: 1 }).success).toBe(false);
    const effortLevels = ["low"];
    const members = [family.members[0]];
    for (const short of [{ effortLevels }, { members }, { effortLevels, members }]) {
      expect(HarnessModelFamily.safeParse({ ...family, ...short }).success).toBe(false);
    }
  });
});

describe("quota availability scopes a selector by its key", () => {
  const exhausted = (scope: Record<string, unknown>) => ({
    constraints: [
      {
        id: "gemini-window",
        kind: "window",
        used_ratio: 1,
        resets_at: "2099-01-01T00:00:00.000Z",
        ...scope,
      },
    ],
  });

  it("a gemini-scoped window blocks family/gemini-* and not family/claude-*", () => {
    const snapshot = exhausted({ applies_to_model_prefixes: ["gemini-"] }) as unknown as Parameters<
      typeof quotaSnapshotAvailability
    >[0];
    expect(quotaSnapshotAvailability(snapshot, { model: "family/gemini-4-neon" }).state).toBe(
      "exhausted",
    );
    expect(quotaSnapshotAvailability(snapshot, { model: "family/claude-opus-5-5" }).state).toBe(
      "available",
    );
  });

  it("an exact window on one member never refuses the unresolved selector", () => {
    const high = exhausted({
      applies_to_models: ["gemini-3.7-flash-high"],
    }) as unknown as Parameters<typeof quotaSnapshotAvailability>[0];
    // The earlier key-substring match read "gemini-3.7-flash-high" as covering the key.
    expect(quotaSnapshotAvailability(high, { model: "family/gemini-3.7-flash" }).state).toBe(
      "available",
    );
    expect(quotaSnapshotAvailability(high, { model: "gemini-3.7-flash-high" }).state).toBe(
      "exhausted",
    );
    expect(quotaSnapshotAvailability(high, { model: "gemini-3.7-flash-low" }).state).toBe(
      "available",
    );
    const named = exhausted({
      applies_to_models: ["family/gemini-3.7-flash"],
    }) as unknown as Parameters<typeof quotaSnapshotAvailability>[0];
    expect(quotaSnapshotAvailability(named, { model: "family/gemini-3.7-flash" }).state).toBe(
      "exhausted",
    );
    const malformed = exhausted({
      applies_to_model_prefixes: ["gemini-"],
    }) as unknown as Parameters<typeof quotaSnapshotAvailability>[0];
    expect(quotaSnapshotAvailability(malformed, { model: "family/" }).state).toBe("available");
  });
});

describe("one recognizer: whitespace counts only in the family namespace", () => {
  it("trims around a selector and never around a native id", () => {
    expect(isModelFamilySelector(" family/grok-4.7")).toBe(true);
    expect(modelFamilySelectorKey(" family/grok-4.7 ")).toBe("grok-4.7");
    expect(modelFamilySelectorKey(" family/ ")).toBeNull();
    expect(isModelFamilySelector(" grok-4.7-high")).toBe(false);
  });
});
