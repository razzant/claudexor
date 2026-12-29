import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { projectRuntimeDir } from "@claudexor/util";
import {
  WorkspaceManager,
  envelopeBaseOf,
  readEnvelopeCustody,
  retainForContinuation,
  retainForInspection,
  retainedEnvelopeOfRun,
  writeEnvelopeCustody,
} from "@claudexor/workspace";
import { afterEach, describe, expect, it } from "vitest";
import { runRetentionPass, type RetentionDeps } from "./retention.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-07-17T00:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW - days * DAY_MS).toISOString();
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args]);

type Work = (tree: string) => void;
const sideCommit: Work = (tree) => {
  git(tree, "checkout", "-qb", "side");
  writeFileSync(join(tree, "a.txt"), "committed\n");
  git(tree, "commit", "-qam", "work");
  git(tree, "checkout", "-q", "-");
};
const stashedEdit: Work = (tree) => {
  writeFileSync(join(tree, "a.txt"), "stashed\n");
  git(tree, "stash", "-q");
};
const thenPacked =
  (work: Work): Work =>
  (tree) => {
    work(tree);
    git(tree, "gc", "-q");
  };

/** A project with stopped runs, each holding the working copy it was given. */
function sandbox({ shallow = false } = {}) {
  let root = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-kept-copies-")));
  roots.push(root);
  git(root, "init", "-q");
  writeFileSync(join(root, "a.txt"), "a\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  if (shallow) {
    git(root, "commit", "-qm", "second", "--allow-empty");
    git(root, "clone", "-q", "--depth", "1", pathToFileURL(root).href, join(root, "shallow"));
    root = join(root, "shallow");
  }
  const runsDir = join(projectRuntimeDir(root), "runs");
  const manager = new WorkspaceManager(root);
  const records: Array<{ runId: string; state: string; finishedAt: string }> = [];
  const keep = async (
    runId: string,
    options: {
      days?: number;
      work?: Work;
      retain?: typeof retainForInspection;
    } = {},
  ) => {
    const runDir = join(runsDir, runId);
    mkdirSync(join(runDir, "final"), { recursive: true });
    writeFileSync(join(runDir, "final", "summary.md"), "# stopped\n");
    const holder = { runId, runDir };
    const env = await manager.create({
      taskId: `task-${runId}`,
      attemptId: "a01",
      baseRef: "HEAD",
      dirtyPolicy: "snapshot",
      custody: holder,
    });
    options.work?.(env.worktree_path);
    if (options.retain) options.retain(env, holder);
    else retainForContinuation(env, holder, "cancelled");
    const base = envelopeBaseOf(env);
    const at = daysAgo(options.days ?? 60);
    writeEnvelopeCustody(base, { ...readEnvelopeCustody(base)!, retained_at: at });
    records.push({ runId, state: "cancelled", finishedAt: at });
    return { base, runDir, tree: env.worktree_path };
  };
  const pass = (overrides: Partial<RetentionDeps> = {}, dryRun = false) =>
    runRetentionPass(
      { runsMaxAgeDays: 30, reviewsMaxAgeDays: 14, keepLastRunsPerProject: 5 },
      { dry_run: dryRun },
      {
        projects: () => [{ root, runsDir, reviewsDir: join(root, ".claudexor", "reviews") }],
        records: () => records,
        referencedRunIds: () => new Set(),
        now: () => NOW,
        ...overrides,
      },
    );
  return { root, runsDir, keep, pass };
}

describe("a working copy kept for a stopped run", () => {
  it("ends with the run window when it holds nothing of its own, and its run stays", async () => {
    const f = sandbox();
    const old = await f.keep("run-old");
    const young = await f.keep("run-young", { days: 29 });

    const preview = await f.pass({}, true);
    expect(preview.released_copies.map((copy) => copy.run_id)).toEqual(["run-old"]);
    expect(existsSync(old.base)).toBe(true);

    const receipt = await f.pass();
    expect(receipt.errors).toEqual([]);
    expect(receipt.released_copies).toEqual(preview.released_copies);
    expect(receipt.released_copies[0]!.freed_bytes).toBeGreaterThan(0);
    expect(receipt.freed_bytes).toBe(receipt.released_copies[0]!.freed_bytes);
    expect(existsSync(old.base)).toBe(false);
    expect(retainedEnvelopeOfRun(old.runDir, "run-old")).toBeNull();
    // The run itself is under the ordinary rule: here among the newest that are kept.
    expect(readFileSync(join(old.runDir, "final", "summary.md"), "utf8")).toBe("# stopped\n");
    expect(retainedEnvelopeOfRun(young.runDir, "run-young")?.state).toBe("retained");
    expect((await f.pass()).released_copies).toEqual([]);
  });

  it.each([
    ["an edited file", (tree: string) => writeFileSync(join(tree, "a.txt"), "edited\n")],
    ["a new file", (tree: string) => writeFileSync(join(tree, "new.txt"), "new\n")],
    ["a deleted file", (tree: string) => rmSync(join(tree, "a.txt"))],
    [
      "a commit",
      (tree: string) => {
        writeFileSync(join(tree, "a.txt"), "committed\n");
        git(tree, "commit", "-qam", "work");
      },
    ],
    ["a commit on another branch", sideCommit],
    ["a stashed edit", stashedEdit],
    ["a commit on another branch that Git has packed", thenPacked(sideCommit)],
    ["a stashed edit that Git has packed", thenPacked(stashedEdit)],
  ])("stays with %s, whether or not its project folder still exists", async (_name, work) => {
    const f = sandbox();
    const copy = await f.keep("run-work", { work });
    expect((await f.pass()).released_copies).toEqual([]);
    rmSync(f.root, { recursive: true, force: true });
    expect((await f.pass()).released_copies).toEqual([]);
    expect(retainedEnvelopeOfRun(copy.runDir, "run-work")?.state).toBe("retained");
    expect(existsSync(copy.tree)).toBe(true);
  });

  it("ends for a run that started from unsaved edits, whose base is on no branch", async () => {
    const f = sandbox();
    writeFileSync(join(f.root, "a.txt"), "unsaved\n");
    const { tree } = await f.keep("run-old");
    expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("unsaved\n");
    expect((await f.pass()).released_copies.map((copy) => copy.run_id)).toEqual(["run-old"]);
  });

  it("tells the pack a shallow project is cloned with from one Git wrote in the copy", async () => {
    const f = sandbox({ shallow: true });
    // An object that is found again renews the date of the pack that has it.
    const work: Work = (tree) => git(tree, "hash-object", "-w", "a.txt");
    const untouched = await f.keep("run-untouched", { work });
    const packed = await f.keep("run-packed", { work: thenPacked(sideCommit) });
    expect(readdirSync(join(untouched.tree, ".git", "objects", "pack"))).not.toEqual([]);
    expect((await f.pass()).released_copies.map((copy) => copy.run_id)).toEqual(["run-untouched"]);
    expect(existsSync(packed.tree)).toBe(true);
  });

  it("answers for itself once the project folder whose objects it borrows is gone", async () => {
    const f = sandbox();
    const copy = await f.keep("run-orphan");
    rmSync(f.root, { recursive: true, force: true });
    expect((await f.pass()).released_copies.map((released) => released.run_id)).toEqual([
      "run-orphan",
    ]);
    expect(existsSync(copy.base)).toBe(false);
  });

  it("stays while something still names its run, and when it was kept for inspection", async () => {
    const f = sandbox();
    const named = await f.keep("run-named");
    const inspected = await f.keep("run-inspected", { retain: retainForInspection });
    const receipt = await f.pass({ referencedRunIds: () => new Set(["run-named"]) });
    expect(receipt.released_copies).toEqual([]);
    const example = `run-inspected: ${inspected.base}`;
    expect(receipt.kept_copies).toEqual([{ reason: "work", count: 1, example }]);
    expect(existsSync(named.base)).toBe(true);
    expect(existsSync(inspected.base)).toBe(true);
    expect((await f.pass()).released_copies.map((copy) => copy.run_id)).toEqual(["run-named"]);
    expect(existsSync(inspected.base)).toBe(true);
  });

  it("reports a custody record it cannot read and keeps that copy", async () => {
    const f = sandbox();
    const torn = await f.keep("run-torn");
    writeFileSync(join(torn.base, "continuation-custody.json"), "{");
    const fine = await f.keep("run-fine");
    const receipt = await f.pass();
    expect(receipt.released_copies.map((copy) => copy.run_id)).toEqual(["run-fine"]);
    expect(receipt.errors.some((error) => error.includes(torn.base))).toBe(true);
    expect(existsSync(torn.tree)).toBe(true);
    expect(existsSync(fine.base)).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a folder it cannot list and goes on with the others",
    async () => {
      const f = sandbox();
      const closed = dirname((await f.keep("run-closed")).base);
      await f.keep("run-open");
      chmodSync(closed, 0o000);
      try {
        const receipt = await f.pass();
        expect(receipt.released_copies.map((copy) => copy.run_id)).toEqual(["run-open"]);
        expect(receipt.errors).toContainEqual(expect.stringContaining(`kept copies in ${closed}`));
      } finally {
        chmodSync(closed, 0o700);
      }
    },
  );

  it("counts the old copies that stay, by reason, and holds nothing for them", async () => {
    const f = sandbox();
    const work: Work = (tree) => writeFileSync(join(tree, "new.txt"), "new\n");
    for (const run of ["run-one", "run-two"]) await f.keep(run, { work });
    const { base } = await f.keep("run-moved");
    const custody = readEnvelopeCustody(base)!;
    const envelope = { ...custody.envelope, home_dir: join(f.root, "elsewhere", "home") };
    writeEnvelopeCustody(base, { ...custody, envelope });
    const receipt = await f.pass();
    expect(receipt.released_copies).toEqual([]);
    expect(receipt.kept_copies).toHaveLength(2);
    expect(receipt.kept_copies).toContainEqual({
      reason: "work",
      count: 2,
      example: expect.stringMatching(/^run-(one|two): /),
    });
    expect(receipt.kept_copies).toContainEqual({
      reason: "unproven",
      count: 1,
      example: `run-moved: ${base}`,
    });
    expect(receipt.holds).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "releases a copy whose record spells its place through a link",
    async () => {
      const f = sandbox();
      const { base } = await f.keep("run-linked");
      const runtime = dirname(f.runsDir);
      const link = join(f.root, "runtime");
      symlinkSync(runtime, link);
      const linked = (path: string) => join(link, relative(runtime, path));
      const custody = readEnvelopeCustody(base)!;
      const { home_dir, worktree_path } = custody.envelope;
      const places = { home_dir: linked(home_dir), worktree_path: linked(worktree_path) };
      writeEnvelopeCustody(base, { ...custody, envelope: { ...custody.envelope, ...places } });
      const receipt = await f.pass();
      expect(receipt.errors).toEqual([]);
      expect(receipt.released_copies.map((copy) => copy.run_id)).toEqual(["run-linked"]);
      expect(existsSync(base)).toBe(false);
    },
  );
});
