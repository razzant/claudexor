import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { finalizePlanRun } from "./planFinalize.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a plan is published whole or not at all", () => {
  const PLAN = "# Plan\n\n1. Step one\n2. Step two";

  function finalize(writeText?: ArtifactStore["writeText"]) {
    const root = mkdtempSync(join(tmpdir(), "claudexor-plan-finalize-"));
    dirs.push(root);
    const store = new ArtifactStore(root, { claudexorDir: root });
    const paths = store.createRun("run-1");
    if (writeText) store.writeText = writeText;
    const run = () =>
      finalizePlanRun(
        { writeRunTelemetry: () => {} } as never,
        {
          runId: "run-1",
          taskId: "task-1",
          input: { prompt: "plan it" },
          plans: [{ id: "h", text: PLAN }],
          planAttempts: [],
          attemptTelemetries: [],
          store,
          paths,
          ledger: { terminal: () => null, spend: () => 0 },
          log: { emit: () => {} },
          council: null,
        } as never,
      );
    return { run, finalDir: paths.finalDir };
  }

  it("a write that breaks off leaves neither a part of the plan nor its temporary file", () => {
    const { run, finalDir } = finalize((path, text) => {
      writeFileSync(path, text.slice(0, 12));
      throw new Error("ENOSPC");
    });
    expect(run).toThrow("ENOSPC");
    expect(readdirSync(finalDir)).toEqual([]);
  });

  it("control: a write that succeeds puts the whole plan in its place", () => {
    const { run, finalDir } = finalize();
    expect(run().lifecycle).toBe("succeeded");
    expect(readFileSync(join(finalDir, "plan.md"), "utf8")).toBe(`${PLAN}\n`);
    expect(existsSync(join(finalDir, "questions.json"))).toBe(true);
    expect(readdirSync(finalDir).filter((name) => name.includes("part"))).toEqual([]);
  });
});
