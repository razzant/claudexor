import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadTasksFromJsonl, writePredictions } from "./swebench.js";

const dirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "claudexor-bench-"));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // Synchronous cleanup has no elapsed-time verdict (#376).

describe("swebench predictions", () => {
  it("writes a .json prediction list with instance_id (official harness shape)", () => {
    const path = join(tmp(), "preds.json");
    const rows = [
      { instance_id: "a__b-1", model_name_or_path: "claudexor", model_patch: "diff --git" },
    ];
    writePredictions(structuredClone(rows), path);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(rows);
  });

  it("writes .jsonl predictions one id-bearing object per line", () => {
    const path = join(tmp(), "preds.jsonl");
    const rows = [
      { instance_id: "a__b-1", model_name_or_path: "claudexor", model_patch: "p1" },
      { instance_id: "a__b-2", model_name_or_path: "second-model", model_patch: "p2" },
    ];
    writePredictions(structuredClone(rows), path);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines.map((line) => JSON.parse(line))).toEqual(rows);
  });

  it("loads tasks from JSONL", () => {
    const f = join(tmp(), "t.jsonl");
    writeFileSync(
      f,
      JSON.stringify({ instance_id: "x__y-1", problem_statement: "fix it", repo: "x/y" }) + "\n",
    );
    expect(loadTasksFromJsonl(f)).toMatchObject([
      { instance_id: "x__y-1", problem_statement: "fix it", repo: "x/y" },
    ]);
  });
});
