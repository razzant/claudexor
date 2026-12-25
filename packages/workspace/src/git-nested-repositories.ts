import { WorkspaceError } from "@claudexor/core";
import { gitEnv, SCRATCH_INDEX_CONFIG } from "./git-run.js";

/** Submodule paths the working tree's own `.gitmodules` declares, relative to
 * the worktree top (where the file lives, whatever directory the capture runs
 * in): a submodule the candidate added on purpose is captured as its commit
 * link, as before. No file, or no declared path, declares nothing. The file is
 * named relative to the capture directory (`--show-cdup` is only `../`
 * steps), so no worktree path, whatever its spelling, is parsed here. */
async function declaredSubmodulePaths(
  repo: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const cdup = await gitEnv(repo, ["rev-parse", "--show-cdup"], env, undefined, signal);
  if (cdup.code !== 0) return new Set();
  const listed = await gitEnv(
    repo,
    [
      "config",
      "--file",
      `${cdup.stdout.trim()}.gitmodules`,
      "--null",
      "--get-regexp",
      "^submodule\\..*\\.path$",
    ],
    env,
    undefined,
    signal,
  );
  if (listed.code !== 0) return new Set();
  // --null: each entry is "key\nvalue\0", so a path keeps its spaces and newlines.
  return new Set(
    listed.stdout
      .split("\0")
      .filter((entry) => entry.includes("\n"))
      .map((entry) => entry.slice(entry.indexOf("\n") + 1))
      .filter((path) => path.length > 0),
  );
}

/**
 * Untracked nested repositories that no `.gitmodules` entry declares, as
 * worktree-top-relative paths: `git ls-files --others` names each one with a
 * trailing slash because Git never descends into another repository, and
 * `--full-name` keeps the names top-relative when the capture runs in a
 * subdirectory, matching both the patch paths and the `:(top)` exclusions.
 * Read against the caller's scratch index (`env`), so the set is "not in the
 * base tree", never the user's staging state.
 *
 * A patch cannot carry another repository (Git records a commit link, or
 * refuses a repository without a commit outright), so callers leave these out
 * of their `git add` with `nestedRepositoryExcludes` instead of failing.
 */
export async function untrackedNestedRepositories(
  repo: string,
  env: Record<string, string>,
  pathspec: string[],
  label: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const listed = await gitEnv(
    repo,
    [
      ...SCRATCH_INDEX_CONFIG,
      "ls-files",
      "--others",
      "--exclude-standard",
      "--full-name",
      "-z",
      "--",
      ...pathspec,
    ],
    env,
    undefined,
    signal,
  );
  if (listed.code !== 0) {
    throw new WorkspaceError(`${label} could not list untracked files: ${listed.stderr.trim()}`);
  }
  const nested = listed.stdout
    .split("\0")
    .filter((entry) => entry.endsWith("/"))
    .map((entry) => entry.slice(0, -1));
  if (nested.length === 0) return [];
  const declared = await declaredSubmodulePaths(repo, env, signal);
  return nested.filter((path) => !declared.has(path));
}

/** Exclusion pathspecs for `untrackedNestedRepositories` paths: top-relative
 * and literal, so a name with glob characters never swallows a sibling. */
export function nestedRepositoryExcludes(paths: string[]): string[] {
  return paths.map((path) => `:(exclude,top,literal)${path}`);
}

/** Exclusion pathspecs for folders relative to the one Git runs in: a project may be a
 * subdirectory of its repository. A folder the ignore rules leave out gets none: `add`
 * fails on a pathspec that names an ignored path, even to exclude it. */
export async function folderExcludes(repo: string, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const checked = await gitEnv(
    repo,
    [...SCRATCH_INDEX_CONFIG, "check-ignore", "-z", "--stdin"],
    {},
    `${paths.join("\0")}\0`,
  );
  // Exit 0 names the ignored ones; any other answer leaves the decision to `add`.
  const ignored = new Set(checked.code === 0 ? checked.stdout.split("\0") : []);
  return paths.filter((path) => !ignored.has(path)).map((path) => `:(exclude,literal)${path}`);
}
