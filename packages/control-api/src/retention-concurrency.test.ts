import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runRetentionPass, type RetentionRunRecord } from "./retention.js";
import { fileAllocation } from "../test-support/file-allocation.js";
import type { Retirement } from "./retention-removal.js";

let beforeCommit: (path: string, retirement: Retirement) => void = () => {};
vi.mock("./retention-removal.js", async (original) => {
  const actual = await original<typeof import("./retention-removal.js")>();
  return {
    ...actual,
    prepareRetirement: async (...args: Parameters<typeof actual.prepareRetirement>) => {
      const retirement = await actual.prepareRetirement(...args);
      beforeCommit(join(args[0], args[1]), retirement);
      return retirement;
    },
  };
});

function oldRun(runsDir: string, id: string, text = "terminal evidence"): string {
  const path = join(runsDir, id);
  mkdirSync(join(path, "final"), { recursive: true });
  writeFileSync(join(path, "final", "failure.yaml"), text);
  const old = new Date("2020-01-01");
  utimesSync(path, old, old);
  return path;
}

const roots: string[] = [];
afterEach(() => {
  beforeCommit = () => {};
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

it.each(["reference", "active record", "work product", "custody", "age", "terminal evidence"])(
  "rechecks %s after asynchronous retirement preparation, while still retiring an unchanged neighbor",
  async (kind) => {
    const root = mkdtempSync(join(tmpdir(), "retention-recheck-"));
    roots.push(root);
    const runsDir = join(root, "runs");
    const held = oldRun(runsDir, "held");
    const neighbor = oldRun(runsDir, "neighbor");
    const referenced = new Set<string>();
    const records: RetentionRunRecord[] = [];
    let changed = false;
    beforeCommit = (path) => {
      if (path !== held) return;
      changed = true;
      if (kind === "reference") referenced.add("held");
      if (kind === "active record") records.push({ runId: "held", state: "running" });
      if (kind === "work product")
        writeFileSync(
          join(held, "final", "work_product.yaml"),
          "kind: patch\nmeta:\n  apply_state: pending\n",
        );
      if (kind === "custody")
        writeFileSync(join(held, "final", "retained-envelope.json"), "unreadable pointer");
      if (kind === "age") utimesSync(held, new Date(), new Date());
      if (kind === "terminal evidence") rmSync(join(held, "final", "failure.yaml"));
    };
    const receipt = await runRetentionPass(
      { runsMaxAgeDays: 30, reviewsMaxAgeDays: 14, keepLastRunsPerProject: 0 },
      { dry_run: false },
      {
        projects: () => [{ root, runsDir, reviewsDir: null }],
        records: () => records,
        referencedRunIds: () => new Set(referenced),
      },
    );
    expect(changed).toBe(true);
    expect(receipt.deleted_runs.map((run) => run.run_id)).toEqual(["neighbor"]);
    expect(existsSync(join(held, "final"))).toBe(true);
    expect(existsSync(join(neighbor, "tombstone.yaml"))).toBe(true);
    const reason = {
      reference: "referenced",
      "active record": "active",
      "work product": "actionable",
      custody: "actionable",
      age: "young",
      "terminal evidence": "unknown_state",
    } as const;
    expect(receipt.kept[reason[kind as keyof typeof reason]]).toBe(1);
  },
);

it("keeps an honest partial run receipt when SQL ownership changes during the next retirement preparation", async () => {
  const root = mkdtempSync(join(tmpdir(), "retention-partial-"));
  roots.push(root);
  const runsDir = join(root, "runs");
  const paths = ["first", "second"].map((id) => oldRun(runsDir, id, "terminal"));
  const bytes = new Map(
    paths.map((path) => [path, fileAllocation(join(path, "final", "failure.yaml"))]),
  );
  let current = true;
  let retry = false;
  beforeCommit = () => {
    if (paths.some((path) => existsSync(join(path, "tombstone.yaml")))) current = false;
  };
  const receipt = await runRetentionPass(
    { runsMaxAgeDays: 30, reviewsMaxAgeDays: 14, keepLastRunsPerProject: 0 },
    { dry_run: false },
    {
      projects: () => [{ root, runsDir, reviewsDir: null }],
      records: () => [],
      referencedRunIds: () => new Set(),
      referencesCurrent: () => current,
      onTruncated: () => {
        retry = true;
      },
    },
  );
  expect(receipt.deleted_runs).toHaveLength(1);
  const removed = join(runsDir, receipt.deleted_runs[0]!.run_id);
  expect(existsSync(join(removed, "final"))).toBe(false);
  expect(receipt.freed_bytes).toBe(bytes.get(removed));
  expect(receipt.errors.join()).toContain("references changed");
  expect(retry).toBe(true);
  expect(paths.filter((path) => existsSync(join(path, "final")))).toHaveLength(1);
});

it("holds a namespace whose registration changed mid-pass while an independent one retires (#503)", async () => {
  const root = mkdtempSync(join(tmpdir(), "retention-deferral-"));
  roots.push(root);
  const changing = join(root, "changing");
  const independent = join(root, "independent");
  const held = oldRun(join(changing, "runs"), "held");
  const other = oldRun(join(independent, "runs"), "other");
  // Not a registered owner at inventory: no keep-last would protect its history.
  const deferred = new Set<string>();
  beforeCommit = (path) => {
    if (path === held) deferred.add(changing);
  };
  const receipt = await runRetentionPass(
    { runsMaxAgeDays: 30, reviewsMaxAgeDays: 14, keepLastRunsPerProject: 5 },
    { dry_run: false },
    {
      projects: () => [
        { root: changing, runsDir: join(changing, "runs"), reviewsDir: null, keepLastRuns: false },
        {
          root: independent,
          runsDir: join(independent, "runs"),
          reviewsDir: null,
          keepLastRuns: false,
        },
      ],
      records: () => [],
      referencedRunIds: () => new Set(),
      referencesCurrent: () => true,
      deferredRuntimes: () => deferred,
    },
  );
  expect(receipt.deleted_runs.map((run) => run.run_id)).toEqual(["other"]);
  expect(existsSync(join(held, "final"))).toBe(true);
  expect(existsSync(join(held, "tombstone.yaml"))).toBe(false);
  expect(existsSync(join(other, "tombstone.yaml"))).toBe(true);
  expect(receipt.holds).toContainEqual(
    expect.objectContaining({ class: "references_changed", count: 1 }),
  );
  expect(receipt.truncated).toBe(false);
  expect(receipt.effects).toBeUndefined();
});

it("keeps a changed namespace's review debris while an independent one retires (#503)", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "retention-reviews-")));
  roots.push(root);
  const review = (project: string) => {
    const path = join(project, ".claudexor", "reviews", "diff-1");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "review.md"), "debris");
    const old = new Date("2020-01-01");
    utimesSync(path, old, old);
    return path;
  };
  const changing = join(root, "changing");
  const independent = join(root, "independent");
  const kept = review(changing);
  const gone = review(independent);
  const receipt = await runRetentionPass(
    { runsMaxAgeDays: 30, reviewsMaxAgeDays: 14, keepLastRunsPerProject: 5 },
    { dry_run: false },
    {
      projects: () =>
        [changing, independent].map((project) => ({
          root: project,
          runsDir: join(project, "runs"),
          reviewsDir: join(project, ".claudexor", "reviews"),
          keepLastRuns: false,
        })),
      records: () => [],
      referencedRunIds: () => new Set(),
      referencesCurrent: () => true,
      deferredRuntimes: () => new Set([changing]),
    },
  );
  expect(existsSync(kept)).toBe(true);
  expect(existsSync(gone)).toBe(false);
  expect(receipt.deleted_reviews.map((tree) => tree.path)).toEqual([gone]);
  expect(receipt.holds).toContainEqual(
    expect.objectContaining({ class: "references_changed", count: 1 }),
  );
});

it("reports a lower bound when a committed retirement stops partway (#503)", async () => {
  const root = mkdtempSync(join(tmpdir(), "retention-partial-"));
  roots.push(root);
  const project = join(root, "project");
  const partial = oldRun(join(project, "runs"), "partial");
  writeFileSync(join(partial, "events.jsonl"), "{}\n");
  // Its age is the run directory's mtime, which that write just refreshed.
  utimesSync(partial, new Date("2020-01-01"), new Date("2020-01-01"));
  beforeCommit = (path, retirement) => {
    if (path !== partial) return;
    // The first child goes, the next one is refused: bytes left the disk uncounted.
    retirement.finish = async () => {
      rmSync(join(partial, "events.jsonl"));
      throw Object.assign(new Error("EACCES: permission denied, rm 'final'"), { code: "EACCES" });
    };
  };
  const receipt = await runRetentionPass(
    { runsMaxAgeDays: 30, reviewsMaxAgeDays: 14, keepLastRunsPerProject: 5 },
    { dry_run: false },
    {
      projects: () => [
        { root: project, runsDir: join(project, "runs"), reviewsDir: null, keepLastRuns: false },
      ],
      records: () => [],
      referencedRunIds: () => new Set(),
      referencesCurrent: () => true,
    },
  );
  expect(existsSync(join(partial, "events.jsonl"))).toBe(false);
  expect(receipt.deleted_runs).toEqual([]);
  expect(receipt.effects).toBe("unknown");
  expect(receipt.errors).toContainEqual(expect.stringContaining("runs/partial: EACCES"));
  // The committed marker and the rest stay: the next pass finishes the tree.
  expect(existsSync(join(partial, "tombstone.yaml"))).toBe(true);
  expect(existsSync(join(partial, "final"))).toBe(true);
});
