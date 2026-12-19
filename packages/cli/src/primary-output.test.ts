import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { primaryOutputForCli } from "./primary-output.js";

const tempRoots: string[] = [];

function createRun() {
  const root = mkdtempSync(join(tmpdir(), "claudexor-cli-primary-output-"));
  tempRoots.push(root);
  const finalDir = join(root, "final");
  mkdirSync(finalDir);
  return { root, finalDir };
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

describe("primaryOutputForCli", () => {
  it("uses the agent answer before the patch and never promotes the legacy summary", () => {
    const { root, finalDir } = createRun();
    writeFileSync(join(finalDir, "summary.md"), "summary text\n");
    expect(primaryOutputForCli(root, "agent")).toBeNull();

    const patch = { kind: "patch", path: "final/patch.diff", text: "diff --git a/a b/a\n" };
    writeFileSync(join(finalDir, "patch.diff"), patch.text);
    expect(primaryOutputForCli(root, "agent")).toEqual(patch);

    writeFileSync(join(finalDir, "answer.md"), "agent answer\n");
    expect(primaryOutputForCli(root, "agent")).toEqual({
      kind: "answer",
      path: "final/answer.md",
      text: "agent answer\n",
    });
    writeFileSync(join(finalDir, "answer.md"), " \n");
    expect(primaryOutputForCli(root, "agent")).toEqual(patch);
  });

  it("promotes a cancelled Ask summary as a diagnostic without promoting successful summaries", () => {
    const { root, finalDir } = createRun();
    writeFileSync(join(finalDir, "summary.md"), "Ask was cancelled while waiting for input.\n");

    expect(primaryOutputForCli(root, "ask", { lifecycle: "cancelled" })).toMatchObject({
      kind: "diagnostic",
      path: "final/summary.md",
    });
    expect(primaryOutputForCli(root, "ask", { lifecycle: "succeeded" })).toBeNull();
  });

  it("uses immutable presentation facts instead of re-selecting an earlier output", () => {
    const { root, finalDir } = createRun();
    writeFileSync(join(finalDir, "answer.md"), "Earlier answer\n");
    writeFileSync(join(finalDir, "summary.md"), "Late diagnostic\n");

    expect(
      primaryOutputForCli(root, "ask", {
        lifecycle: "cancelled",
        presentation: {
          state: "diagnostic",
          primary: { kind: "diagnostic", path: "final/summary.md" },
        },
      }),
    ).toEqual({
      kind: "diagnostic",
      path: "final/summary.md",
      text: "Late diagnostic\n",
    });
  });

  it("renders a typed RunFailure using its safe message", () => {
    const { root } = createRun();

    expect(
      primaryOutputForCli(root, "agent", {
        failure: {
          phase: "execute",
          category: "auth",
          code: null,
          harnessId: "claude",
          attemptId: "a01",
          safeMessage: "Authentication expired",
          rawDetailRef: null,
          resetsAt: null,
          vendorFailure: null,
          poolAttempts: [],
          logRefs: [],
          eventRefs: [],
          runDir: root,
          nextActions: ["Run claudexor auth login claude"],
        },
      }),
    ).toMatchObject({ kind: "diagnostic", text: "Authentication expired" });
  });
});
