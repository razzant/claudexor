import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readRunFilesPage,
  type RunFileRows,
  type RunFilesRead,
  type RunFilesReader,
} from "@claudexor/workspace";
import { runRetentionPass, type RetentionDeps } from "./retention.js";
import { readRuns } from "./retention-run-files.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const POLICY = { runsMaxAgeDays: 30, reviewsMaxAgeDays: 14, keepLastRunsPerProject: 0 };
const OLD = new Date("2020-01-01");

function store(): string {
  const root = mkdtempSync(join(tmpdir(), "retention-run-files-"));
  roots.push(root);
  return join(root, "runs");
}
function seedRun(runsDir: string, id: string, files: Record<string, string> = {}): string {
  const dir = join(runsDir, id);
  mkdirSync(join(dir, "final"), { recursive: true });
  for (const [name, text] of Object.entries({ "failure.yaml": "code: x\n", ...files }))
    writeFileSync(join(dir, "final", name), text);
  utimesSync(dir, OLD, OLD);
  return dir;
}
/** The worker's page over the same files, from this process. */
const page =
  (budgetMs = 50): RunFilesReader =>
  async (read, runs) =>
    readRunFilesPage(read, runs, budgetMs);
const pass = (runsDirs: string[], deps: Partial<RetentionDeps> = {}, dryRun = false) =>
  runRetentionPass(
    POLICY,
    { dry_run: dryRun },
    {
      projects: () => runsDirs.map((runsDir) => ({ root: runsDir, runsDir, reviewsDir: null })),
      records: () => [],
      referencedRunIds: () => new Set(),
      ...deps,
    },
  );

describe("runs read off the request thread", () => {
  it("gives the receipt of the inline reader, whatever a page returns", async () => {
    const first = store();
    const second = store();
    for (let i = 0; i < 5; i += 1) seedRun(first, `free-${i}`);
    seedRun(first, "patch", { "work_product.yaml": "kind: patch\nmeta: {}\n" });
    seedRun(first, "torn", { "work_product.yaml": "[torn" });
    seedRun(first, "expired", {});
    writeFileSync(join(first, "expired", "tombstone.yaml"), "run_id: expired\n");
    rmSync(join(seedRun(second, "unproven"), "final", "failure.yaml"));
    seedRun(second, "named");
    seedRun(second, "running");
    const deps = {
      records: () => [{ runId: "running", state: "running" }],
      referencedRunIds: () => new Set(["named"]),
    };
    const receipts = [];
    for (const readRunFiles of [undefined, page(), page(0)]) {
      const { started_at, finished_at, ...receipt } = await pass(
        [first, second],
        { ...deps, readRunFiles },
        true,
      );
      expect(Date.parse(finished_at)).toBeGreaterThanOrEqual(Date.parse(started_at));
      receipts.push(receipt);
    }
    expect(receipts[1]).toEqual(receipts[0]);
    expect(receipts[2]).toEqual(receipts[0]);
    expect(receipts[0]).toMatchObject({
      examined_runs: 10,
      kept: { actionable: 2, unknown_state: 1, referenced: 1, active: 1 },
      truncated: false,
    });
    expect(receipts[0]!.deleted_runs).toHaveLength(5);
  });

  it("reads no file of a kept run on the request thread, and reads a retired one again there", async () => {
    const runsDir = store();
    const kept = [
      seedRun(runsDir, "patch", { "work_product.yaml": "kind: patch\nmeta: {}\n" }),
      seedRun(runsDir, "named"),
    ];
    const free = seedRun(runsDir, "free");
    let away = false;
    const evidence = new Map<string, boolean | undefined>();
    const onThread: string[] = [];
    const touched: string[] = [];
    const spies = (["readFileSync", "existsSync", "lstatSync", "statSync"] as const).map((name) => {
      const original = fs[name] as (...args: unknown[]) => unknown;
      return vi.spyOn(fs, name).mockImplementation(((path: unknown, ...rest: unknown[]) => {
        if (typeof path === "string") (away ? touched : onThread).push(path);
        return original.call(fs, path, ...rest);
      }) as never);
    });
    syncBuiltinESMExports();
    try {
      const receipt = await pass([runsDir], {
        referencedRunIds: () => new Set(["named"]),
        readRunFiles: async (read, runs) => {
          away = true;
          if (read === "keep") for (const run of runs) evidence.set(run.dir, run.evidence);
          try {
            return readRunFilesPage(read, runs, 50);
          } finally {
            away = false;
          }
        },
      });
      expect(receipt.deleted_runs.map((run) => run.run_id)).toEqual(["free"]);
    } finally {
      for (const spy of spies) spy.mockRestore();
      syncBuiltinESMExports();
    }
    // A run its records keep costs no evidence read anywhere, the worker included.
    const evidenceOf = (dir: string) =>
      touched.filter((path) => path.startsWith(join(dir, "final")));
    expect(evidenceOf(kept[1]!)).toEqual([]);
    expect(evidenceOf(free)).not.toEqual([]);
    expect([...evidence]).toEqual(
      expect.arrayContaining([
        [kept[0], true],
        [kept[1], false],
        [free, true],
      ]),
    );
    for (const dir of kept) expect(onThread.filter((path) => path.startsWith(dir))).toEqual([]);
    expect(onThread).toContain(join(free, "final", "work_product.yaml"));
  });

  it.each(["held", "expired", "replaced"])(
    "never deletes on a stale row: the run was %s after its files were read",
    async (change) => {
      const runsDir = store();
      const stale = seedRun(runsDir, "stale");
      const neighbor = seedRun(runsDir, "neighbor");
      let changed = false;
      const receipt = await pass([runsDir], {
        readRunFiles: async (read, runs) => {
          const rows = readRunFilesPage(read, runs, 0);
          if (read === "keep" && !changed && runs[0]!.dir === stale) {
            changed = true;
            if (change === "held")
              writeFileSync(join(stale, "final", "work_product.yaml"), "kind: patch\nmeta: {}\n");
            if (change === "expired") writeFileSync(join(stale, "tombstone.yaml"), "run_id: x\n");
            if (change === "replaced") {
              fs.renameSync(stale, `${runsDir}-aside`);
              seedRun(runsDir, "stale");
            }
          }
          return rows;
        },
      });
      expect(changed).toBe(true);
      expect(receipt.deleted_runs.map((run) => run.run_id)).toEqual(["neighbor"]);
      expect(existsSync(join(stale, "final", "failure.yaml"))).toBe(true);
      expect(existsSync(join(neighbor, "final"))).toBe(false);
    },
  );

  it("a lost worker ends the walk: what it had not read stays, and the next pass finishes", async () => {
    // More projects than one read-ahead batch, so the loss falls between two batches.
    const first = store();
    const stores = Array.from({ length: 66 }, (_, i) => join(first, "..", `runs-${i}`));
    for (const index of [0, 63, 64]) seedRun(stores[index]!, "free");
    let calls = 0;
    const lost: RunFilesReader = async (read, runs) => {
      calls += 1;
      if (calls > 1) throw new Error("the maintenance worker exited with code 1");
      return readRunFilesPage(read, runs, Infinity); // the whole first batch, on any disk
    };
    const cut = await pass(stores, { readRunFiles: lost });
    expect(cut.truncated).toBe(true);
    expect(cut.errors.join("\n")).toContain("the maintenance worker exited with code 1");
    expect(cut.holds).toMatchObject([{ class: "cleanup_suppressed" }]);
    expect(cut.errors.join("\n")).not.toContain("references changed");
    expect(cut.deleted_runs).toHaveLength(2);
    const rest = await pass(stores, { readRunFiles: page() });
    expect(rest.deleted_runs).toHaveLength(1);
    expect(rest.truncated).toBe(false);
  });

  it("ends a page at its budget, and a listing at the pass's cancellation", async () => {
    const runsDir = store();
    const runs = ["a", "b", "c"].map((id) => ({ dir: seedRun(runsDir, id) }));
    expect(readRunFilesPage("keep", runs, 0)).toHaveLength(1);
    expect(readRunFilesPage("keep", runs, Infinity)).toHaveLength(3);
    const stop = new AbortController();
    let listed = 0;
    const reader = vi.fn() as unknown as RunFilesReader;
    const walk = async () => {
      const targets = function* () {
        for (const run of runs) {
          listed += 1;
          stop.abort(new Error("stopping"));
          yield run;
        }
      };
      for await (const row of readRuns("keep", targets(), reader, stop.signal)) void row;
    };
    await expect(walk()).rejects.toThrow("stopping");
    expect(listed).toBe(1);
    expect(reader).not.toHaveBeenCalled();
  });

  it("sends the rest of a short page again and keeps each row with its run", async () => {
    const runs = Array.from({ length: 600 }, (_, i) => ({ dir: `run-${i}`, tag: i }));
    const sizes: number[] = [];
    const reader = (async (_read: RunFilesRead, page: readonly { dir: string }[]) => {
      sizes.push(page.length);
      return page.slice(0, 100).map(({ dir }) => [dir]);
    }) as unknown as RunFilesReader;
    const seen: Array<[number, RunFileRows["anchors"]]> = [];
    for await (const [run, row] of readRuns("anchors", runs, reader)) seen.push([run.tag, row]);
    expect(seen).toEqual(runs.map((run) => [run.tag, [run.dir]]));
    expect(Math.max(...sizes)).toBe(256);
  });
});
