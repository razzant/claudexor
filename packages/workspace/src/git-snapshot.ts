import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAPTURE_BUFFER_BUDGET_BYTES,
  CaptureOutputExceeded,
  WorkspaceError,
} from "@claudexor/core";
import { lstatPresent, reachableFile } from "./fs-presence.js";
import {
  nestedRepositoryExcludes,
  untrackedNestedRepositories,
} from "./git-nested-repositories.js";
import {
  diskProgress,
  gitObserved,
  GitOperationError,
  proofStallMs,
  treeBlobBytes,
} from "./git-observed.js";
import { git, gitEnv, removeAfterDirectGit, revParse, SCRATCH_INDEX_CONFIG } from "./git-run.js";
import { pathspecBatches } from "./object-compose.js";
import { outsideSparseCheckout, sparsePatternsApply } from "./object-sparse.js";

type GitEnv = Record<string, string>;

/** The worktree top and `cwd`'s prefix below it. `--show-cdup` is only `../` steps, so no
 * worktree path, whatever its spelling, is parsed. */
async function worktreeTop(
  cwd: string,
  env: GitEnv,
  label: string,
  signal?: AbortSignal,
): Promise<{ top: string; prefix: string }> {
  const { stdout } = await gitObserved(cwd, ["rev-parse", "--show-cdup", "--show-prefix"], {
    env,
    label: `rev-parse (${label})`,
    signal,
  });
  const lineEnd = stdout.indexOf("\n");
  return {
    top: join(realpathSync(cwd), stdout.slice(0, lineEnd)),
    prefix: stdout.slice(lineEnd + 1, -1),
  };
}

/** The NUL-delimited path names a Git listing prints, read byte-faithfully: a
 * lossy `toString("utf8")` could turn one path into another or into none (a
 * replacement character names no file and `git add` would refuse or mis-add),
 * so the raw stdout is decoded strictly, one name at a time. A name that is
 * not valid UTF-8 cannot be carried on to `git add` by its literal path, so
 * the capture is refused rather than guessed or omitted. The listing keeps
 * the capture buffer's explicit bound: a projection replaces the bounded
 * in-memory capture, so it enforces the same budget itself. */
async function gitNulNames(
  cwd: string,
  args: string[],
  options: { env: Record<string, string | null>; label: string; signal?: AbortSignal },
): Promise<string[]> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  await gitObserved(cwd, args, {
    env: options.env,
    label: options.label,
    signal: options.signal,
    stdout: {
      write(chunk) {
        bytes += chunk.length;
        if (bytes > CAPTURE_BUFFER_BUDGET_BYTES) throw new CaptureOutputExceeded("stdout");
        chunks.push(chunk);
      },
      end: () => "",
    },
  });
  return decodeNulNames(Buffer.concat(chunks), options.label);
}

/** Split raw NUL-delimited stdout into path names, decoding each one strictly.
 * A name that is not valid UTF-8 cannot be carried on to `git add` by its
 * literal path, so this refuses ({@link GitOperationError} `capture_read_failed`)
 * rather than guessing a replacement or omitting the file. */
export function decodeNulNames(data: Buffer, label: string): string[] {
  const names: string[] = [];
  for (let start = 0; start < data.length;) {
    const end = data.indexOf(0, start);
    const record = data.subarray(start, end === -1 ? data.length : end);
    if (record.length > 0) {
      let name: string;
      try {
        name = STRICT_UTF8.decode(record);
      } catch {
        throw new GitOperationError(
          "capture_read_failed",
          `git ${label}: a listed path name is not valid UTF-8; refusing the capture instead of guessing it`,
        );
      }
      names.push(name);
    }
    start = end === -1 ? data.length : end + 1;
  }
  return names;
}

/**
 * Take the new regular files a sparse checkout holds outside its patterns (#734) into the
 * scratch index `env` names, before the caller's `add -A`. Git refuses such a file there
 * (exit 1) and `add -A --sparse` would record every omitted tracked file as a deletion, so
 * the files are listed by Git itself: as untracked and not ignored against the capture
 * base, and as the additions staged in the user's own index relative to that same base —
 * a staged file is not untracked, and a working ignore rule that arrived after staging
 * must not turn its capture into a silent omission. Both lists are scoped by Git (`--others
 * --exclude-standard`, `diff --cached`) to `pathspec`, and each file is added by literal
 * top-relative path from its current bytes; the listings are read byte-faithfully, and a
 * name that is not valid UTF-8 refuses the capture rather than being guessed or omitted. A
 * staged file whose working copy is gone is a staged deletion Git's `add -A` records, so
 * it stays out. `add -A` then leaves the taken files
 * as they are, as it leaves any tracked file outside the patterns. The omitted
 * `.gitignore` files, absent from the disk, are marked skip-worktree first, which is how
 * Git reads their rules from the index in the user's own checkout: an allow rule there
 * keeps a file, and a rule there keeps an ignored one out.
 * `base`: the exact capture base (`HEAD` for a snapshot, the caller's base for a
 * candidate capture). `pathspec`: what the caller's `add -A` covers. A checkout that is
 * not sparse, or a Git older than 2.41 that cannot tell the paths outside the patterns,
 * changes nothing here: Git's own refusal of the file then stays.
 */
export async function addSparseNewFiles(
  cwd: string,
  env: GitEnv,
  base: string,
  pathspec: readonly string[],
  progress: () => Promise<number>,
  signal?: AbortSignal,
): Promise<void> {
  if (!(await sparsePatternsApply(cwd, env, signal))) return;
  const { top } = await worktreeTop(cwd, env, "sparse new files", signal);
  const list = async (args: string[], label: string) =>
    gitNulNames(cwd, [...SCRATCH_INDEX_CONFIG, "ls-files", "--full-name", "-z", ...args], {
      env,
      label,
      signal,
    });
  const rulesFiles = await list(["--", ":(top,glob)**/.gitignore"], "ls-files (ignore files)");
  const omitted = await outsideSparseCheckout(top, rulesFiles, env, signal);
  if (omitted === null) return;
  const hidden = omitted.filter((path) => lstatPresent(join(top, path)) === undefined);
  if (hidden.length > 0)
    // At the top: the names are top-relative, whatever directory the caller runs in.
    await gitObserved(
      top,
      [...SCRATCH_INDEX_CONFIG, "update-index", "--skip-worktree", "-z", "--stdin"],
      {
        env,
        label: "update-index (omitted ignore files)",
        input: `${hidden.join("\0")}\0`,
        signal,
      },
    );
  const untracked = (
    await list(["--others", "--exclude-standard", "--", ...pathspec], "ls-files (new files)")
  ).filter((name) => !name.endsWith("/")); // a trailing slash names a nested repository
  // Staged additions are a fact of the user's own index, read-only here
  // (GIT_OPTIONAL_LOCKS=0): `--others` on the scratch index cannot see them,
  // and the ignore rules do not apply to what is already staged. GIT_INDEX_FILE
  // is removed with `null`, not `delete`: deleting the key from the patch would
  // leave the daemon's own inherited value in force, and this read must use the
  // linked worktree's real index, never the capture's scratch index. `--no-renames`
  // keeps a staged rename's new path an addition; `--no-relative` keeps the names
  // top-relative whatever the user's `diff.relative` says.
  const stagedEnv: Record<string, string | null> = {
    ...env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_INDEX_FILE: null,
  };
  const staged = (
    await gitNulNames(
      cwd,
      [
        ...SCRATCH_INDEX_CONFIG,
        "diff",
        "--cached",
        "--no-renames",
        "--no-relative",
        "--name-only",
        "--diff-filter=A",
        "-z",
        base,
        "--",
        ...pathspec,
      ],
      { env: stagedEnv, label: "diff --cached (staged new files)", signal },
    )
  ).filter((name) => reachableFile(top, name)); // present, not a directory, not a nested repository
  // Staged additions are already Git's fact about the user's index, so the ignore
  // rules do not apply to taking them (-f); an ignored file the user never staged
  // is still never force-added. A stage match outside the requested scope or the
  // caller's excludes is simply not listed here, not an error.
  const stagedNames = new Set(staged);
  const outside = new Set(
    (await outsideSparseCheckout(top, [...new Set([...untracked, ...staged])], env, signal)) ?? [],
  );
  for (const [paths, force] of [
    [untracked.filter((path) => outside.has(path) && !stagedNames.has(path)), ""],
    [staged.filter((path) => outside.has(path)), "-f"],
  ] as const)
    for (const batch of pathspecBatches(paths))
      await gitObserved(
        cwd,
        [...SCRATCH_INDEX_CONFIG, "add", "--sparse", ...(force ? [force] : []), "--", ...batch],
        {
          env,
          label: "add --sparse (new files)",
          progress,
          signal,
        },
      );
}

/**
 * Take the paths an accepted raw patch wrote (#594) into the scratch index `env`
 * names, whatever the ignore rules say: each one that is a file or symlink Git can
 * reach, by its literal top-relative path, never a directory and never another ignored
 * file. `cwd` is where the caller's own `add` runs, the repository's top level or a
 * subdirectory: `scope` says whether that add covers the whole tree or only `cwd`, and
 * a kept path outside it stays out. The view's exact exclusions and sparse patterns still win.
 */
export async function addKeptPaths(
  cwd: string,
  env: GitEnv,
  keep: readonly string[],
  excludes: readonly string[],
  progress: () => Promise<number>,
  scope: "tree" | "cwd",
  signal?: AbortSignal,
): Promise<void> {
  if (keep.length === 0) return;
  const { top, prefix: cwdPrefix } = await worktreeTop(cwd, env, "kept paths", signal);
  const prefix = scope === "cwd" ? cwdPrefix : "";
  const reachable = keep.filter((path) => path.startsWith(prefix) && reachableFile(top, path));
  // `git add` refuses out-of-pattern paths; delivery names that refusal before writing.
  const outside = new Set((await outsideSparseCheckout(top, reachable, env, signal)) ?? []);
  const present = reachable.filter((path) => !outside.has(path));
  for (const batch of pathspecBatches(present))
    await gitObserved(cwd, [...SCRATCH_INDEX_CONFIG, "add", "-f", "--", ...batch, ...excludes], {
      env,
      label: "add -f (accepted paths)",
      progress,
      signal,
    });
}

// Path names only: a leading U+FEFF is a character of the name, so it is kept
// (the default decoder would drop it from each record and name another file).
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Entries of an index the user marked so that Git skips their bytes: assume-unchanged
 * (a lowercase `ls-files -v` tag) and skip-worktree (`S`). A name stdin cannot carry
 * back to Git (not valid UTF-8) is only counted. */
export interface MarkedEntries {
  assumed: string[];
  skipped: string[];
  unnamed: number;
  /** Merged (stage 0) entries of the wanted paths, as `--index-info` lines. */
  held: { path: string; info: string }[];
}

/** The marked entries of the index `env` names, read as a stream (only marked ones are
 * kept), and the entries of `wanted` paths in the same pass. */
export async function markedEntries(
  top: string,
  env: GitEnv,
  wanted: ReadonlySet<string> = new Set(),
  signal?: AbortSignal,
): Promise<MarkedEntries> {
  const marked: MarkedEntries = { assumed: [], skipped: [], unnamed: 0, held: [] };
  const staged = wanted.size > 0; // `-s`: "<tag> <mode> <oid> <stage>\t<path>"
  const take = (record: Buffer) => {
    const tag = record[0] ?? 0;
    const assumed = tag >= 0x61 && tag <= 0x7a; // a lowercase tag
    const skipped = tag === 0x53 || tag === 0x73; // S or s
    const tab = staged ? record.indexOf(0x09) : 1;
    if ((!assumed && !skipped && !staged) || record.length < 3 || tab < 1) return;
    let path: string;
    try {
      path = STRICT_UTF8.decode(record.subarray(tab + 1));
    } catch {
      if (assumed || skipped) marked.unnamed += 1;
      return;
    }
    if (assumed) marked.assumed.push(path);
    if (skipped) marked.skipped.push(path);
    if (staged && wanted.has(path)) {
      const [mode, oid, stage] = record.subarray(2, tab).toString("latin1").split(" ");
      if (stage === "0") marked.held.push({ path, info: `${mode} ${oid}\t${path}` });
    }
  };
  let carry = Buffer.alloc(0);
  await gitObserved(
    top,
    [...SCRATCH_INDEX_CONFIG, "ls-files", "-v", ...(staged ? ["-s"] : []), "-z"],
    {
      env,
      label: "ls-files -v (snapshot)",
      signal,
      stdout: {
        write(chunk) {
          const data = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
          let start = 0;
          for (let end = data.indexOf(0); end !== -1; end = data.indexOf(0, start)) {
            take(data.subarray(start, end));
            start = end + 1;
          }
          carry = Buffer.from(data.subarray(start));
        },
        end: () => "",
      },
    },
  );
  return marked;
}

/**
 * The snapshot's clean check: `git status`. No stat shortcut of the user's
 * configuration applies (`STAT_TRUST_OFF`, no untracked cache), and an entry the
 * user marked assume-unchanged or skip-worktree is compared like any other in a
 * private copy of the index, so the check answers what the snapshot's `add -A`
 * would record. Only an absent skip-worktree file the sparse-checkout patterns
 * leave out stays as the index has it: a sparse checkout leaves such a file absent
 * on purpose, and `add -A` skips it too. A marked file that is gone otherwise is a
 * deletion (a clean check that trusted the mark held HEAD's blob where a dirty
 * worktree's snapshot held the deletion). `git status` still trusts the index's stat
 * cache for every other file, as the user's own does: an edit that kept a file's
 * size and times (with `core.checkStat=minimal` and `core.trustctime=false`, a
 * restored mtime is enough) reads as unchanged. So the `exact` paths, the ones the
 * caller decides on, are re-added to the private copy without stat data, and the
 * check reads exactly those files (bar the out-of-pattern absences above) by
 * content. The copy keeps the user's index time, so an entry Git would compare as
 * racily clean is still compared. The user's own index is never written. Null: the
 * comparison could not be set up (or this Git cannot evaluate the sparse
 * patterns), so the caller reads every file instead.
 */
async function snapshotStatus(
  repo: string,
  objects: GitEnv,
  scratchDir: string,
  exact: readonly string[],
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string } | null> {
  const env: GitEnv = { ...objects, GIT_OPTIONAL_LOCKS: "0" };
  const top = await gitEnv(repo, ["rev-parse", "--show-toplevel"], env, undefined, signal);
  if (top.code !== 0) throw new WorkspaceError(`snapshot top level failed: ${top.stderr.trim()}`);
  const root = top.stdout.trim();
  const marked = await markedEntries(root, env, new Set(exact), signal);
  // A parent that became a file (ENOTDIR) means the marked file is not there.
  const compared: string[] = [];
  const absent: string[] = [];
  for (const path of marked.skipped)
    (lstatPresent(join(root, path)) === undefined ? absent : compared).push(path);
  let kept = new Set<string>();
  if (absent.length > 0) {
    const excluded = await outsideSparseCheckout(root, absent, env, signal);
    if (excluded === null) return null;
    kept = new Set(excluded);
    compared.push(...absent.filter((path) => !kept.has(path)));
  }
  const reread = marked.held.filter(({ path }) => !kept.has(path));
  if (marked.assumed.length > 0 || compared.length > 0 || marked.unnamed > 0 || reread.length > 0) {
    if (marked.unnamed > 0) return null;
    const located = await gitEnv(
      root,
      ["rev-parse", "--path-format=absolute", "--git-path", "index"],
      env,
      undefined,
      signal,
    );
    const userIndex = located.code === 0 ? located.stdout.trim() : "";
    if (!userIndex || !existsSync(userIndex)) return null;
    const copy = join(scratchDir, "status-index");
    const { atimeMs, mtimeMs } = statSync(userIndex);
    copyFileSync(userIndex, `${copy}.copy`);
    // Git compares an entry's times to its index file's own: never later than the user's.
    utimesSync(`${copy}.copy`, atimeMs / 1000, Math.floor(mtimeMs) / 1000);
    renameSync(`${copy}.copy`, copy);
    env["GIT_INDEX_FILE"] = copy;
    for (const [flag, paths] of [
      ["--no-assume-unchanged", marked.assumed],
      ["--no-skip-worktree", compared],
    ] as const) {
      if (paths.length === 0) continue;
      const cleared = await gitEnv(
        root,
        [...SCRATCH_INDEX_CONFIG, "update-index", flag, "-z", "--stdin"],
        env,
        `${paths.join("\0")}\0`,
        signal,
      );
      if (cleared.code !== 0) return null;
    }
    if (reread.length > 0) {
      const unstated = await gitEnv(
        root,
        [...SCRATCH_INDEX_CONFIG, "update-index", "-z", "--index-info"],
        env,
        reread.map(({ info }) => `${info}\0`).join(""),
        signal,
      );
      if (unstated.code !== 0) return null;
    }
  }
  return gitEnv(
    repo,
    [...SCRATCH_INDEX_CONFIG, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    env,
    undefined,
    signal,
  );
}

/**
 * Capture the full dirty working tree (tracked AND untracked) as a dangling
 * commit; null if clean. Plain `git stash create` captures only TRACKED
 * changes, silently dropping the user's new-but-unstaged files from the run's
 * base. We instead seed a scratch index from HEAD, `add -A` into it (which
 * respects .gitignore, so run artifacts stay out), and commit-tree the result.
 * `objects`: where the snapshot's objects go instead (a dry run's scratch), or what
 * opens that place, asked only for a dirty tree (the project store, `storeSnapshot`).
 * What HEAD names stays the repository's own then: a partial clone that still lacks some
 * of it fetches it there, once, and not into a store that would forget it.
 * `exact`: paths the caller decides on, which a clean answer has read by content
 * ({@link snapshotStatus}); a dirty snapshot reads every file anyway.
 * `keep`: paths an accepted raw patch wrote, taken in whatever the ignore rules
 * say ({@link addKeptPaths}); `git status` cannot show them, so they skip its answer.
 * `without`: exclusion pathspecs, usable by `add`, for what the snapshot does not read.
 */
export async function stashCreate(
  repo: string,
  objects: GitEnv | (() => Promise<GitEnv>) = {},
  exact: readonly string[] = [],
  keep: readonly string[] = [],
  signal?: AbortSignal,
  without: readonly string[] = [],
): Promise<string | null> {
  // Unique per call: concurrent envelope creates (a best_of_n wave) must never
  // collide on the scratch index (same pid + same millisecond is real). It lives
  // in the OS temp dir, NOT under `<repo>/.git` — in a linked worktree `.git` is
  // a FILE (gitdir pointer), so a scratch path there fails (review #8).
  const scratchDir = mkdtempSync(join(tmpdir(), "claudexor-snapshot-index-"));
  const lazy = typeof objects === "function";
  let failure: unknown;
  try {
    // NUL form is filename-faithful (newlines, quotes and whitespace are legal
    // path bytes). Runtime is external, so every reported path is user state.
    const status = await snapshotStatus(repo, lazy ? {} : objects, scratchDir, exact, signal);
    if (status && status.code !== 0)
      throw new WorkspaceError(`snapshot status failed: ${status.stderr.trim()}`);
    if (status && status.stdout.length === 0 && keep.length === 0) return null;
    const written = lazy ? await objects() : objects;
    const env: GitEnv = {
      ...written,
      GIT_INDEX_FILE: join(scratchDir, "index"),
      GIT_AUTHOR_NAME: "Claudexor",
      GIT_AUTHOR_EMAIL: "noreply@claudexor.local",
      GIT_COMMITTER_NAME: "Claudexor",
      GIT_COMMITTER_EMAIL: "noreply@claudexor.local",
    };
    // The volume the objects land on, which need not be the repository's.
    const progress = diskProgress(written["GIT_OBJECT_DIRECTORY"] ?? repo);
    const head = await git(repo, ["rev-parse", "HEAD"], undefined, signal);
    if (head.code !== 0)
      throw new WorkspaceError(`snapshot rev-parse HEAD failed: ${head.stderr.trim()}`);
    const headSha = head.stdout.trim();
    const read = await gitEnv(
      repo,
      [...SCRATCH_INDEX_CONFIG, "read-tree", "HEAD"],
      env,
      undefined,
      signal,
    );
    if (read.code !== 0)
      throw new WorkspaceError(`snapshot read-tree failed: ${read.stderr.trim()}`);
    // Bare add runs only against the scratch index. It respects the project's
    // own ignore policy without changing the live index. `.claudexor/` is not a
    // runtime exception in v2: tracked or untracked project config is user state.
    // An undeclared nested repository stays out, as in the candidate capture:
    // `add` refuses one without a commit and would freeze one with a commit as
    // a commit link (`:/` keeps the whole-tree scope of the bare add).
    const scope = [":/", ...without];
    await addSparseNewFiles(repo, env, headSha, scope, progress, signal);
    const nested = await untrackedNestedRepositories(repo, env, scope, "snapshot", signal);
    const excludes = nestedRepositoryExcludes(nested);
    const add = await gitObserved(
      repo,
      [
        ...SCRATCH_INDEX_CONFIG,
        "add",
        "-A",
        ...(nested.length || without.length ? ["--", ...scope, ...excludes] : []),
      ],
      {
        env,
        label: "add -A (snapshot)",
        progress,
        allowFailure: true,
        signal,
        // Re-hashing HEAD's files reads silently: bounded by their bytes, not a flat ten minutes.
        stallMs: proofStallMs(await treeBlobBytes(repo, headSha, lazy ? {} : env, signal)),
      },
    );
    if (add.code !== 0) throw new WorkspaceError(`snapshot add -A failed: ${add.stderr.trim()}`);
    await addKeptPaths(repo, env, keep, excludes, progress, "tree", signal);
    const writeTree = await gitEnv(
      repo,
      [...SCRATCH_INDEX_CONFIG, "write-tree"],
      env,
      undefined,
      signal,
    );
    if (writeTree.code !== 0)
      throw new WorkspaceError(`snapshot write-tree failed: ${writeTree.stderr.trim()}`);
    const tree = writeTree.stdout.trim();
    // Where the clean check did not decide, a tree equal to HEAD's is no change either.
    const undecided = !status || keep.length > 0 || without.length > 0;
    if (undecided && tree === (await revParse(repo, "HEAD^{tree}", signal))) return null;
    const commit = await gitEnv(
      repo,
      [
        "commit-tree",
        tree,
        "-p",
        headSha,
        "-m",
        "claudexor: dirty worktree snapshot (incl. untracked)",
      ],
      env,
      undefined,
      signal,
    );
    if (commit.code !== 0)
      throw new WorkspaceError(`snapshot commit-tree failed: ${commit.stderr.trim()}`);
    const sha = commit.stdout.trim();
    return sha.length > 0 ? sha : null;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // A stopped Git that is itself still running may still write its index.
    removeAfterDirectGit(failure, () => {
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        /* scratch index cleanup is best-effort */
      }
    });
  }
}

/**
 * Capture the CURRENT working-tree state (tracked + untracked, minus `.claudexor`)
 * as a commit sha of the repository itself — always returns one. Dirty trees become
 * a dangling snapshot commit there (via `stashCreate`), which nothing removes unless
 * the caller names it with a ref; a clean tree resolves to HEAD. For what a ref will
 * keep (a thread's branch) and for a delivery's own Git steps in that repository. The
 * per-turn snapshots of a live tree go to the project store (`rawAwareSnapshot`).
 * `exact`, `keep` and `without`: as for {@link stashCreate}.
 */
export async function snapshotTree(
  repo: string,
  exact: readonly string[] = [],
  keep: readonly string[] = [],
  signal?: AbortSignal,
  without: readonly string[] = [],
): Promise<string> {
  const snap = await stashCreate(repo, {}, exact, keep, signal, without);
  return snap ?? (await revParse(repo, "HEAD", signal));
}
