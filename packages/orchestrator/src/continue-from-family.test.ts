import { describe, expect, it } from "vitest";
import { continuationModel } from "./continue-from.js";

/**
 * A successor that inherits its hint pins a native id to the predecessor's
 * attested model, but keeps an inherited `family/<key>` selector unpinned so its
 * own preparation picks the member for its own effort (or refuses before spawn).
 */
describe("continuation model pin", () => {
  const listing = () => {
    const calls: string[] = [];
    return {
      calls,
      listed: async (id: string) => {
        calls.push(id);
        return true;
      },
    };
  };

  it("an inherited family selector is never replaced by the predecessor's member", async () => {
    const l = listing();
    await expect(
      continuationModel({
        explicitModel: false,
        inheritModel: true,
        requested: "family/grok-4.7",
        observed: "grok-4.7-high",
        listed: l.listed,
      }),
    ).resolves.toBe("family/grok-4.7");
    // No listing is read on the selector's behalf.
    expect(l.calls).toEqual([]);
  });

  it("an inherited native hint keeps the existing pin to the attested model", async () => {
    const l = listing();
    await expect(
      continuationModel({
        explicitModel: false,
        inheritModel: true,
        requested: "m2",
        observed: "m1",
        listed: l.listed,
      }),
    ).resolves.toBe("m1");
    expect(l.calls).toEqual(["m1"]);
  });

  it("an unlisted attested model, a caller choice and an explicit model stay as requested", async () => {
    await expect(
      continuationModel({
        explicitModel: false,
        inheritModel: true,
        requested: "m2",
        observed: "m1",
        listed: async () => false,
      }),
    ).resolves.toBe("m2");
    for (const flags of [
      { explicitModel: false, inheritModel: false },
      { explicitModel: true, inheritModel: true },
    ])
      await expect(
        continuationModel({ ...flags, requested: "m2", observed: "m1", listed: async () => true }),
      ).resolves.toBe("m2");
  });
});
