import { describe, expect, it } from "vitest";
import { promptWithInstructions } from "./instructions.js";

describe("promptWithInstructions (cursor/opencode/raw-api delivery)", () => {
  it("returns the bare prompt when there are no instructions", () => {
    expect(promptWithInstructions({ prompt: "do the thing" })).toBe("do the thing");
    expect(promptWithInstructions({ prompt: "do the thing", instructions: "   " })).toBe(
      "do the thing",
    );
  });

  it("prefixes a delimited system block above the prompt", () => {
    const out = promptWithInstructions({ prompt: "do the thing", instructions: "be terse" });
    expect(out).toBe("[SYSTEM INSTRUCTIONS]\nbe terse\n[END SYSTEM INSTRUCTIONS]\n\ndo the thing");
  });
});
