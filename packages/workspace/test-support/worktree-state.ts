import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { expect } from "vitest";
import { git } from "../src/git.js";

// A failed read cannot establish that a branch or registration is gone.
export function branchExists(repo: string, branch: string) {
  return refExists(repo, `refs/heads/${branch}`);
}
export async function refExists(repo: string, ref: string) {
  const { code, stderr } = await git(repo, ["show-ref", "--verify", "--quiet", ref]);
  expect([0, 1], stderr).toContain(code);
  if (code === 1) expect(stderr).toBe("");
  return code === 0;
}

interface WorktreeRegistration {
  path: string;
  head: string | null;
  branch: string | null;
}

// Read Git directly, independently of the product's registration matcher. A
// failing list throws; a blank NUL field ends a record, not just a path line.
export function registrations(repo: string): WorktreeRegistration[] {
  const output = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain", "-z"], {
    encoding: "utf8",
  });
  const records = output.split("\0\0");
  if (records.pop() !== "" || records.length === 0) throw new Error("Incomplete Git worktree list");
  return records.map((record) => {
    const [path, ...fields] = record.split("\0");
    if (!path?.startsWith("worktree ")) throw new Error(`Invalid Git worktree record: ${record}`);
    const field = (prefix: string) =>
      fields.find((value) => value.startsWith(prefix))?.slice(prefix.length) ?? null;
    return { path: path.slice("worktree ".length), head: field("HEAD "), branch: field("branch ") };
  });
}

export function findLiveRegistration(repo: string, tree: string): WorktreeRegistration | undefined {
  const listed = registrations(repo);
  const expected = statSync(tree, { bigint: true, throwIfNoEntry: false });
  if (!expected?.isDirectory()) return undefined;
  return listed.find(({ path }) => {
    const actual = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!actual?.isDirectory()) return false;
    if (expected.ino !== 0n && actual.ino !== 0n)
      return expected.dev === actual.dev && expected.ino === actual.ino;
    return realpathSync.native(tree) === realpathSync.native(path);
  });
}

export function expectRegistered(repo: string, tree: string, head: string, branch: string | null) {
  const entry = findLiveRegistration(repo, tree);
  if (!entry) throw new Error(`Git has no registration for directory ${JSON.stringify(tree)}`);
  expect(entry).toMatchObject({ head, branch: branch === null ? null : `refs/heads/${branch}` });
  return entry;
}

export function expectRegistrationGone(repo: string, before: WorktreeRegistration) {
  // No filesystem comparison after removal: a stale entry still lists the old
  // Git spelling even when neither realpath nor stat can resolve it.
  expect(registrations(repo).map(({ path }) => path)).not.toContain(before.path);
}
