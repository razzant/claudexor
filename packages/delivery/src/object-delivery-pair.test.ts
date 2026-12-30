import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureWorkingTreeTransient,
  createPairRevertAnchor,
  createRevertAnchor,
  composeOnTarget,
  GitOperationError,
  isolatedCloneAdd,
  snapshotTree,
  worktreeTopLevel,
} from "@claudexor/workspace";
import { revertInPlaceFromAnchor, verifyAndDeliver } from "./index.js";
import { targetSnapshots } from "./object-custody.js";

// #535 repair r1 (F7): the delivery pair (T, M) must be in the project store
// before the target is mutated, and a replay of an already-applied delivery
// must hand back that pair. A fault in the store transfer (no space, a killed
// Git child, the prune-lock wait) is injected at the store import.
let retainFault: Error | null = null;
let attempted: Parameters<typeof import("@claudexor/workspace").retainInObjectStore>[0] | undefined;
// The same kind of fault earlier on the path: the import, the snapshot, the composition.
let importFault: Error | null = null;
let snapshotFault: Error | null = null;
let composeFault: Error | null = null;
vi.mock("@claudexor/workspace", async (original) => {
  const actual = await original<typeof import("@claudexor/workspace")>();
  return {
    ...actual,
    retainInObjectStore: async (...args: Parameters<typeof actual.retainInObjectStore>) => {
      if (retainFault) {
        attempted = args[0];
        throw retainFault;
      }
      return actual.retainInObjectStore(...args);
    },
    importIntoRepository: async (...args: Parameters<typeof actual.importIntoRepository>) => {
      if (importFault) throw importFault;
      return actual.importIntoRepository(...args);
    },
    snapshotTree: async (...args: Parameters<typeof actual.snapshotTree>) => {
      if (snapshotFault) throw snapshotFault;
      return actual.snapshotTree(...args);
    },
    composeOnTarget: async (...args: Parameters<typeof actual.composeOnTarget>) => {
      if (composeFault) throw composeFault;
      return actual.composeOnTarget(...args);
    },
  };
});

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)
beforeEach(() => {
  retainFault = null;
  attempted = undefined;
  importFault = null;
  snapshotFault = null;
  composeFault = null;
  process.env["CLAUDEXOR_CONFIG_DIR"] = mkdtempSync(join(tmpdir(), "cx-delivery-pair-config-"));
  dirs.push(process.env["CLAUDEXOR_CONFIG_DIR"]);
});
const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const git = (repo: string, args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { env: ENV })
    .toString("utf8")
    .trim();

/** A user repo, a run directory owning the delivery, and a captured object result. */
async function fixture() {
  const repo = mkdtempSync(join(tmpdir(), "cx-delivery-pair-"));
  const run = mkdtempSync(join(tmpdir(), "cx-delivery-pair-run-"));
  dirs.push(repo, run);
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "a.txt"), "base\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  const clone = join(mkdtempSync(join(tmpdir(), "cx-delivery-pair-clone-")), "tree");
  dirs.push(join(clone, ".."));
  await isolatedCloneAdd(repo, clone, "claudexor/t/a01", git(repo, ["rev-parse", "HEAD"]));
  writeFileSync(join(clone, "a.txt"), "candidate\n");
  writeFileSync(join(clone, "new.txt"), "new\n");
  const captured = await captureWorkingTreeTransient(clone, "HEAD", [], {
    projectRoot: repo,
    owner: run,
  });
  expect(captured.captureIncomplete).toBe(false);
  return { repo, run, result: captured.result!, renderedPatch: captured.patch };
}

const noSpace = () =>
  new GitOperationError("capture_space_insufficient", "object copy needs more space than is free");

it.skipIf(process.platform === "win32")(
  "reverts only the linked worktree ending in a space",
  async () => {
    const { repo } = await fixture();
    const linked = repo + " ";
    git(repo, ["worktree", "add", "--detach", linked, "HEAD"]);
    dirs.push(linked);
    const pre = await snapshotTree(linked);
    for (const dir of [repo, linked]) writeFileSync(join(dir, "a.txt"), "same edit\n");
    const anchor = await createRevertAnchor(linked, pre, await snapshotTree(linked));
    expect.soft(await worktreeTopLevel(linked)).toMatch(/ $/);
    expect((await revertInPlaceFromAnchor(linked, anchor)).reverted).toBe(true);
    expect.soft(readFileSync(join(repo, "a.txt"), "utf8")).toBe("same edit\n");
    expect(readFileSync(join(linked, "a.txt"), "utf8")).toBe("base\n");
  },
);

it("composes a second edit of an accepted ignored file onto a target in a repository subdirectory (#594)", async () => {
  const repo = mkdtempSync(join(tmpdir(), "cx-delivery-sub-"));
  dirs.push(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, ".gitignore"), "*.log\n");
  mkdirSync(join(repo, "sub"));
  writeFileSync(join(repo, "sub", "kept.txt"), "kept\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  const log = join(repo, "sub", "result.log");
  const treeWith = (text: string) => {
    writeFileSync(log, text);
    const index = { ...ENV, GIT_INDEX_FILE: join(repo, ".git", "pair-index") };
    execFileSync("git", ["-C", repo, "read-tree", "HEAD"], { env: index });
    execFileSync("git", ["-C", repo, "add", "-f", "sub/result.log"], { env: index });
    return execFileSync("git", ["-C", repo, "write-tree"], { env: index }).toString("utf8").trim();
  };
  const candidate = treeWith("second\n");
  const base = treeWith("first\n");
  const result = { base_tree: base, candidate_tree: candidate } as Parameters<
    typeof targetSnapshots
  >[2];

  const snapshot = await targetSnapshots(join(repo, "sub"), repo, result, true);
  const target = git(repo, ["rev-parse", `${await snapshot()}^{tree}`]);

  expect(git(repo, ["ls-tree", "-r", "--name-only", target])).toContain("sub/result.log");
  expect(target).toBe(base);
  expect(await composeOnTarget({ repo, base, target, candidate })).toMatchObject({
    ok: true,
    tree: candidate,
  });
});

describe("delivery pair custody precedes mutation (F7)", () => {
  it.each([
    ["Git child", noSpace],
    [
      "direct write",
      () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }),
    ],
  ] as const)(
    "apply: a store fault (%s) refuses before any file is written",
    async (_where, fault) => {
      const f = await fixture();
      const head = git(f.repo, ["rev-parse", "HEAD"]);
      retainFault = fault();
      const outcome = await verifyAndDeliver(f.repo, f, {
        mode: "apply",
        projectRoot: f.repo,
        owner: f.run,
      });
      expect(attempted).toMatchObject({
        projectRoot: f.repo,
        owner: f.run,
        pair: { post_tree: f.result.candidate_tree },
      });
      expect(readFileSync(join(f.repo, "a.txt"), "utf8")).toBe("base\n");
      expect(existsSync(join(f.repo, "new.txt"))).toBe(false);
      expect(git(f.repo, ["rev-parse", "HEAD"])).toBe(head);
      expect(outcome).toMatchObject({
        applied: false,
        refused: true,
        treeMutated: false,
        refusal: { code: "space_insufficient" },
      });
    },
  );

  it("commit: a store fault refuses before the commit or any ref is written", async () => {
    const f = await fixture();
    const head = git(f.repo, ["rev-parse", "HEAD"]);
    const refs = git(f.repo, ["show-ref"]);
    retainFault = noSpace();
    const outcome = await verifyAndDeliver(f.repo, f, { mode: "commit", owner: f.run });
    expect(attempted).toMatchObject({
      projectRoot: f.repo,
      owner: f.run,
      pair: { post_tree: f.result.candidate_tree },
    });
    expect(git(f.repo, ["show-ref"])).toBe(refs);
    expect(git(f.repo, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(f.repo, ["status", "--porcelain"])).toBe("");
    expect(outcome).toMatchObject({
      applied: false,
      refused: true,
      treeMutated: false,
      refusal: { code: "space_insufficient" },
    });
    expect(outcome.refusal?.message).toContain(
      "the delivery pair could not be kept for revert, so nothing was written",
    );
  });

  it.each([
    ["the import", () => (importFault = noSpace())],
    ["the composition", () => (composeFault = noSpace())],
    ["the snapshot", () => (snapshotFault = noSpace())],
  ] as const)("a store fault in %s refuses typed with nothing written", async (_where, arm) => {
    const f = await fixture();
    const head = git(f.repo, ["rev-parse", "HEAD"]);
    arm();

    const delivered = await verifyAndDeliver(
      f.repo,
      { result: f.result, renderedPatch: f.renderedPatch },
      { mode: "apply", projectRoot: f.repo, owner: f.run },
      [],
    );

    expect(delivered).toMatchObject({
      applied: false,
      refused: true,
      treeMutated: false,
      refusal: { code: "space_insufficient" },
    });
    expect(git(f.repo, ["rev-parse", "HEAD"])).toBe(head);
    expect(readFileSync(join(f.repo, "a.txt"), "utf8")).toBe("base\n");
    expect(existsSync(join(f.repo, "new.txt"))).toBe(false);
  });

  it("a revert whose import faults answers typed, nothing changed", async () => {
    const f = await fixture();
    const delivered = await verifyAndDeliver(
      f.repo,
      { result: f.result, renderedPatch: f.renderedPatch },
      { mode: "apply", projectRoot: f.repo, owner: f.run },
      [],
    );
    expect(delivered.applied).toBe(true);
    const anchor = await createPairRevertAnchor(f.repo, delivered.deliveryPair!, f.repo);
    importFault = noSpace();

    const reverted = await revertInPlaceFromAnchor(f.repo, anchor, f.repo);

    expect(reverted).toMatchObject({
      reverted: false,
      refusal: { code: "space_insufficient" },
    });
    expect(readFileSync(join(f.repo, "a.txt"), "utf8")).toBe("candidate\n");
    expect(readFileSync(join(f.repo, "new.txt"), "utf8")).toBe("new\n");
  });

  it("a replay of an applied delivery returns its retained pair, so revert stays available", async () => {
    const f = await fixture();
    const first = await verifyAndDeliver(f.repo, f, { mode: "apply", owner: f.run });
    expect(first).toMatchObject({ applied: true, treeMutated: true });
    expect(first.deliveryPair).toBeDefined();
    // The caller died before it recorded the delivery; the replay finds the tree applied.
    const replay = await verifyAndDeliver(f.repo, f, { mode: "apply", owner: f.run });
    expect(replay).toMatchObject({ applied: true, alreadyApplied: true, treeMutated: false });
    expect(replay.deliveryPair).toEqual(first.deliveryPair);
    const anchor = await createPairRevertAnchor(f.repo, replay.deliveryPair!);
    expect((await revertInPlaceFromAnchor(f.repo, anchor)).reverted).toBe(true);
    expect(readFileSync(join(f.repo, "a.txt"), "utf8")).toBe("base\n");
    expect(existsSync(join(f.repo, "new.txt"))).toBe(false);
  });
});
