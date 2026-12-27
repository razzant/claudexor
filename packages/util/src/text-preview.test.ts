import { describe, expect, it } from "vitest";
import { byteEndsPreview, bytePreview, displayPreview } from "./text-preview.js";

describe("displayPreview: a bounded label with a visible cut (#651)", () => {
  it("keeps text that fits exactly", () => {
    expect(displayPreview("Which rollout?", 500)).toBe("Which rollout?");
    expect(displayPreview("x".repeat(500), 500)).toBe("x".repeat(500));
  });

  it("marks a cut with an ellipsis inside the bound", () => {
    const preview = displayPreview("x".repeat(501), 500);
    expect(preview).toBe(`${"x".repeat(499)}…`);
    expect(preview).toHaveLength(500);
  });

  it("never splits a surrogate pair at the cut", () => {
    // The rocket straddles the 499-unit prefix: it is dropped whole.
    const straddling = displayPreview(`${"x".repeat(498)}🚀${"y".repeat(10)}`, 500);
    expect(straddling).toBe(`${"x".repeat(498)}…`);
    expect(straddling).not.toMatch(/\p{Surrogate}/u);
    // Ending exactly at the prefix boundary, it is kept whole.
    expect(displayPreview(`${"x".repeat(497)}🚀${"y".repeat(10)}`, 500)).toBe(
      `${"x".repeat(497)}🚀…`,
    );
  });
});

describe("bytePreview: the start of a text within a byte budget (#577)", () => {
  it("keeps text that fits exactly, and does not count the mark of a cut", () => {
    expect(bytePreview("жж", 4)).toBe("жж");
    expect(bytePreview("жжж", 4)).toBe("жж…");
  });

  it("never splits a character at the cut", () => {
    expect(bytePreview("aжж", 4)).toBe("aж…");
    expect(bytePreview("aa🚀b", 5)).toBe("aa…");
    expect(bytePreview("aa🚀b", 6)).toBe("aa🚀…");
  });
});

describe("byteEndsPreview: both ends of a text within a byte budget", () => {
  it("keeps text that fits exactly, and cuts a longer one in the middle", () => {
    expect(byteEndsPreview("abcdef", 6)).toBe("abcdef");
    expect(byteEndsPreview("abcdefg", 6)).toBe("abc…efg");
    expect(byteEndsPreview("abcdefg", 5)).toBe("abc…fg");
  });

  it("never splits a character at either side of the cut", () => {
    expect(byteEndsPreview("жжжж", 6)).toBe("ж…ж");
    expect(byteEndsPreview("aa🚀bbbb🚀aa", 8)).toBe("aa…aa");
    expect(byteEndsPreview("aa🚀bbbb🚀aa", 12)).toBe("aa🚀…🚀aa");
  });
});
