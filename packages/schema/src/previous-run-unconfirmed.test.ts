import { describe, expect, it } from "vitest";
import { isPreviousRunUnconfirmed, previousRunUnconfirmed } from "./previous-run-unconfirmed.js";

describe("the warning about an earlier run in this folder (#888)", () => {
  it("names the runs, at most five of them", () => {
    expect(previousRunUnconfirmed(["run-a"])).toMatchObject({
      type: "status",
      source: "claudexor",
      phase: "workspace.previous_run_unconfirmed",
      text: expect.stringContaining("run-a"),
    });
    const seven = ["a", "b", "c", "d", "e", "f", "g"].map((id) => `run-${id}`);
    const { text } = previousRunUnconfirmed(seven);
    expect(seven.filter((id) => text.includes(id))).toEqual(seven.slice(0, 5));
    expect(text).toContain("2 more");
  });

  it("is told by its typed fields, never by its words", () => {
    const status = previousRunUnconfirmed(["run-a"]);
    expect(isPreviousRunUnconfirmed({ ...status, title: "x", text: "y" })).toBe(true);
    for (const other of [
      { ...status, source: "codex" },
      { ...status, type: "message" },
      { ...status, phase: "workspace.release_started" },
      { type: "status", title: status.title, text: status.text },
    ])
      expect(isPreviousRunUnconfirmed(other)).toBe(false);
  });
});
