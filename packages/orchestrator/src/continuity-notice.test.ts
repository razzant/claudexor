import { describe, expect, it } from "vitest";
import {
  continuationNotice,
  packetContinuationPrompt,
  workingFolderNote,
} from "./continuity-notice.js";

describe("continuation notice", () => {
  it("is one constant notice naming the cause, never the original prompt", () => {
    const notice = continuationNotice({
      cause: "vendor_limit",
      uncertainInput: null,
      callerText: null,
    });
    expect(notice).toContain(
      "The previous process stopped (a usage limit on the previous account).",
    );
    expect(notice).toContain("Continue the task from where it stopped.");
    expect(notice).toContain("A tool call that was cut off may or may not have taken effect");
    expect(notice).toContain("self-contained final message");
    expect(notice).not.toContain("may not have been delivered");
  });

  it("carries an uncertain last input as a reference to reconcile, then the caller's text", () => {
    const notice = continuationNotice({
      cause: "transport",
      uncertainInput: "  Also rename the helper.  ",
      callerText: "  Then run the tests.\n",
    });
    expect(notice).toContain("(an error without a typed cause)");
    expect(notice).not.toContain("died");
    expect(notice).toContain(
      "may not have been delivered. It was:\n\n  Also rename the helper.  \n\nReconcile it",
    );
    expect(notice.endsWith("\n\n  Then run the tests.\n")).toBe(true);
    expect(notice.indexOf("may not have been delivered")).toBeLessThan(
      notice.indexOf("Then run the tests."),
    );
  });

  it("does not call the workspace unchanged when the earlier work was done in another folder", () => {
    const input = { cause: "vendor_limit", uncertainInput: null, callerText: "Go on." } as const;
    const same = continuationNotice(input);
    expect(same).toContain(" The workspace is as it was left.");
    expect(continuationNotice({ ...input, otherFolder: true })).toBe(
      same.replace(" The workspace is as it was left.", ""),
    );
  });

  it.each([
    ["tree", "This process runs in a different working tree than the previous one"],
    ["session", "The previous process may have worked in another folder"],
    [
      undefined,
      "The previous process ran in this folder, but earlier recorded work was, or may have been, done in another one",
    ],
  ] as const)("names the folder to work in and whose work is elsewhere (%s)", (previous, whose) => {
    const note =
      `${whose}: check which of its changes are present here before continuing.\n` +
      "Work in /work/b: paths recorded in the previous work may name another folder.";
    const folder = { cwd: "/work/b", previous };
    expect(workingFolderNote({ ...folder, patchPath: null })).toBe(note);
    expect(workingFolderNote({ ...folder, patchPath: "/r/final/patch.diff" })).toBe(
      `${note}\nThe saved patch of that work is at: /r/final/patch.diff`,
    );
  });

  it("builds the packet prompt from the original prompt, the notice and the evidence index", () => {
    const prompt = packetContinuationPrompt({
      originalPrompt: "WORK ORDER\n\nEngine constraints: none",
      notice: "NOTICE",
      evidencePath: "/runs/r1/attempts/a01/continuation/evidence-index.md",
      evidenceMarkdown: "# Evidence index\n\n- tool calls: 2",
    });
    expect(prompt).toBe(
      "WORK ORDER\n\nEngine constraints: none\n\nNOTICE\n\n" +
        "Earlier work on this task was done by another process that could not finish. " +
        "Its evidence index is at: /runs/r1/attempts/a01/continuation/evidence-index.md — " +
        "read it before continuing. The same index follows:\n\n# Evidence index\n\n- tool calls: 2",
    );
  });
});
