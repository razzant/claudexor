import { describe, expect, it } from "vitest";
import {
  isPreviousRunUnconfirmed,
  isWorkspaceWarning,
  previousRunUnconfirmed,
  revertUnavailable,
} from "./index.js";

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
    expect(isWorkspaceWarning({ ...status, title: "x", text: "y" })).toBe(true);
    for (const other of [
      { ...status, source: "codex" },
      { ...status, type: "message" },
      { ...status, phase: "workspace.release_started" },
      { type: "status", title: status.title, text: status.text },
    ])
      expect(isWorkspaceWarning(other)).toBe(false);
  });

  it("keeps the public previous-run predicate specific to that warning", () => {
    const previous = previousRunUnconfirmed(["run-a"]);
    expect(isPreviousRunUnconfirmed(previous)).toBe(true);
    expect(isPreviousRunUnconfirmed({ ...previous, source: "adapter" })).toBe(false);
    expect(isPreviousRunUnconfirmed({ ...previous, type: "message" })).toBe(false);
    expect(isPreviousRunUnconfirmed(revertUnavailable("missing snapshot"))).toBe(false);
  });
});
