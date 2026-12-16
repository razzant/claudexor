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
export async function registrations(repo: string) {
  const { code, stdout, stderr } = await git(repo, ["worktree", "list", "--porcelain"]);
  expect(code, stderr).toBe(0);
  return stdout;
}
