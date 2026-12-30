import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { dirname, join } from "node:path";
import {
  fsyncDirectory,
  projectRuntimeDir,
  sha256,
  writePatchObject,
  readFileUtf8BoundedSync,
} from "@claudexor/util";
import { WorkspaceError } from "@claudexor/core";
import { GIT_OBJECTS_V1, GitDeliveryPair } from "@claudexor/schema";
import { repositoryObjectFormat, storeBoundaryCommit, treeOf } from "./git-result.js";
import { gitOutputBytes } from "./git-snapshot.js";
import { repositoryEndpoint, retainInObjectStore } from "./object-store.js";

const ANCHOR_ID = /^sha256:[0-9a-f]{64}$/;

function objectPath(repo: string, id: string): string {
  if (!ANCHOR_ID.test(id)) throw new WorkspaceError("invalid revert anchor id");
  return join(projectRuntimeDir(repo), "anchors", "objects", `${id.slice(7)}.patch`);
}

/** An object revert anchor (#535): the actual pair a delivery or an in-place
 * turn produced. Same id space and directory as patch anchors, so one handle
 * (`revert_anchor_id`) and one retention owner serve both representations. */
function pairPath(repo: string, id: string): string {
  if (!ANCHOR_ID.test(id)) throw new WorkspaceError("invalid revert anchor id");
  return join(projectRuntimeDir(repo), "anchors", "objects", `${id.slice(7)}.pair`);
}

/**
 * Anchor the actual pair (T, M) for revert. Its objects enter the project store
 * owned by the anchor file itself, so they live exactly as long as the anchor
 * (retention prunes anchors by the runs that name them). `repo` is where Git
 * reads the pair; `projectRoot` is the project that keeps it, where retention
 * finds it (a delegated run's or an isolated thread's project).
 */
export async function createPairRevertAnchor(
  repo: string,
  pair: GitDeliveryPair,
  projectRoot = repo,
): Promise<string> {
  const parsed = GitDeliveryPair.parse(pair);
  const text = `${JSON.stringify(parsed)}\n`;
  const id = sha256(text);
  const target = pairPath(projectRoot, id);
  // A reuse claims the anchor before its first await; a gone anchor is published anew.
  // If retention removes it during the Git I/O below, it is published again after custody.
  const created = !touch(target);
  if (created) publishPair(target, text);
  try {
    const boundary = await storeBoundaryCommit(repo, parsed.pre_commit);
    await retainInObjectStore({
      projectRoot,
      source: await repositoryEndpoint(repo),
      roots: [parsed.post_tree, parsed.pre_commit],
      boundary: boundary ? { commit: boundary, tree: await treeOf(repo, boundary) } : null,
      objectFormat: parsed.object_format,
      owner: target,
    });
  } catch (error) {
    // An anchor whose objects never entered the store is none: this call's own goes.
    if (created) rmSync(target, { force: true });
    throw error;
  }
  // Custody holds; a prune whose cutoff passed the claim meanwhile removed the file. Publish
  // it again in this synchronous continuation, before a prune can read its roots unowned.
  if (!touch(target)) publishPair(target, text);
  return id;
}

function publishPair(target: string, text: string): void {
  // Retention may remove the emptied directory too: a publication never depends on it.
  mkdirSync(dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, target);
}

/** Refresh an existing anchor's mtime; false when it does not exist. */
function touch(path: string): boolean {
  const now = new Date();
  try {
    utimesSync(path, now, now);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function createPairRevertAnchorOrNull(
  repo: string,
  pair: GitDeliveryPair | null | undefined,
  projectRoot = repo,
): Promise<string | null> {
  if (!pair) return null;
  try {
    return await createPairRevertAnchor(repo, pair, projectRoot);
  } catch {
    return null;
  }
}

/** The recorded pair of an object anchor; null for a legacy patch anchor. */
export function readRevertPair(projectRoot: string, id: string): GitDeliveryPair | null {
  const path = pairPath(projectRoot, id);
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  if (sha256(text) !== id) throw new WorkspaceError(`revert anchor ${id} is corrupt`);
  return GitDeliveryPair.parse(JSON.parse(text));
}

class RevertScopeError extends WorkspaceError {}

function quotePath(path: Buffer): string {
  const utf8 = isUtf8(path);
  const quoted = JSON.stringify(path.toString(utf8 ? "utf8" : "latin1"));
  const escape = utf8 ? /[\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g : /[\x7f-\xff]/g;
  return quoted.replace(escape, (c) => {
    const hex = c.charCodeAt(0).toString(16);
    return utf8 ? "\\u" + hex.padStart(4, "0") : "\\x" + hex;
  });
}

/** A missing snapshot or an unreadable first tree says nothing about the folder. */
async function atWorktreeRoot(repo: string): Promise<boolean> {
  const args = ["rev-parse", "--show-cdup"];
  const raw = await gitOutputBytes(repo, args, { label: "revert location" }).catch(() => null);
  return raw?.equals(Buffer.from("\n")) ?? false;
}

/** Git may keep a directory's earlier spelling. Check each component from the top
 * down so a symlink into the project cannot pass as another spelling. */
function projectAlias(repo: string, prefix: Buffer, name: Buffer): Buffer | null {
  const depth = prefix.toString().split("/").length - 1;
  const parts = name.toString().split("/", depth + 1);
  if (parts.length <= depth) return null;
  if (!isUtf8(name)) throw new WorkspaceError("unreadable path");
  // Follow symlinks before "..", like git -C. Lossy decoding could name a sibling.
  const physical = realpathSync.native(repo, { encoding: "buffer" });
  if (!isUtf8(physical)) throw new WorkspaceError("unreadable path");
  const expected: string[] = [];
  let path = physical.toString();
  for (let i = 0; i < depth; i++) {
    expected.push(path);
    path = dirname(path);
  }
  parts.pop();
  for (const part of parts) {
    path = join(path, part);
    const a = lstatSync(path, { bigint: true });
    const b = lstatSync(expected.pop()!, { bigint: true });
    if (!a.isDirectory() || !b.isDirectory() || !a.ino || !b.ino)
      throw new WorkspaceError("unverified directory");
    if (a.dev !== b.dev || a.ino !== b.ino) return null;
  }
  return Buffer.from(parts.join("/") + "/");
}

/** A rename across the boundary must expose both names. Git pathspecs never enter this check. */
async function firstOutside(repo: string, prefix: Buffer, pre: string, post: string) {
  const flags = ["--no-renames", "--no-relative", "--ignore-submodules=none"];
  const args = ["diff-tree", "-r", "--name-only", "-z", ...flags, pre, post, "--"];
  const names = await gitOutputBytes(repo, args, { label: "diff-tree (turn scope)" });
  if (names.at(-1) !== 0) throw new WorkspaceError("incomplete turn path list");
  let alias: Buffer | null = null;
  for (let start = 0; start < names.length;) {
    const end = names.indexOf(0, start);
    const name = names.subarray(start, end);
    if (
      !name.subarray(0, prefix.length).equals(prefix) &&
      !(alias && name.subarray(0, alias.length).equals(alias))
    ) {
      alias = projectAlias(repo, prefix, name);
      if (!alias) return quotePath(name);
    }
    start = end + 1;
  }
  return null;
}

/** An in-place turn's pair from its pre/post snapshot commits (no patch is rendered). */
export async function createRevertAnchor(
  repo: string,
  preTurnSha: string,
  postTurnSha: string,
  projectRoot = repo,
): Promise<string> {
  const unknown = new RevertScopeError(
    "Claudexor could not verify that all changes were inside this project folder.",
  );
  // Git also prints an empty prefix outside core.worktree. Require membership first.
  // Only the final line is an ID: a folder can contain LF.
  const args = [
    "rev-parse",
    "--is-inside-work-tree",
    "--show-prefix",
    "--verify",
    "--quiet",
    preTurnSha + "^{tree}",
  ];
  const raw = await gitOutputBytes(repo, args, { label: "rev-parse scope" }).catch(() => null);
  const match = raw && /^true\n(.*)\n([0-9a-f]{40}|[0-9a-f]{64})\n$/s.exec(raw.toString("latin1"));
  if (!match || (match[1] && !match[1].endsWith("/"))) {
    if (await atWorktreeRoot(repo)) throw new WorkspaceError("unreadable pre-turn tree");
    throw unknown;
  }
  const prefix = Buffer.from(match[1]!, "latin1");
  const pre = match[2]!;
  const post = await treeOf(repo, postTurnSha).catch((error) => {
    throw prefix.length ? unknown : error;
  });
  if (prefix.length && pre !== post) {
    const path = await firstOutside(repo, prefix, pre, post).catch(() => undefined);
    if (path === undefined) throw unknown;
    if (path)
      throw new RevertScopeError(`A file outside the project changed during this turn: ${path}.`);
  }
  return createPairRevertAnchor(
    repo,
    {
      schema: GIT_OBJECTS_V1,
      object_format: await repositoryObjectFormat(repo),
      pre_commit: preTurnSha,
      pre_tree: pre,
      post_tree: post,
    },
    projectRoot,
  );
}

/** Persist the exact canonical patch written by a protected delivery. */
function createRevertAnchorFromPatch(repo: string, patch: string): string {
  return persistRevertAnchor(repo, patch);
}

export function createRevertAnchorFromPatchOrNull(repo: string, patch: string): string | null {
  try {
    return createRevertAnchorFromPatch(repo, patch);
  } catch {
    return null;
  }
}

function persistRevertAnchor(repo: string, patch: string): string {
  const id = sha256(patch);
  const target = objectPath(repo, id);
  const targetDir = dirname(target);
  if (existsSync(target)) {
    if (sha256(readFileSync(target, "utf8")) !== id) {
      throw new WorkspaceError(`revert anchor ${id} failed its content digest`);
    }
    fsyncDirectory(targetDir);
  } else {
    writePatchObject(projectRuntimeDir(repo), target, patch);
  }
  // Every publication renews the run-owned anchor, including a fresh hard link
  // to an old cache inode. Sibling unlink ctime does not extend this age window.
  const now = new Date();
  utimesSync(target, now, now);
  return id;
}

export function readRevertAnchor(repo: string, id: string, maxBytes?: number): string {
  const path = objectPath(repo, id);
  const patch =
    maxBytes === undefined ? readFileSync(path, "utf8") : readFileUtf8BoundedSync(path, maxBytes);
  if (sha256(patch) !== id) throw new WorkspaceError(`revert anchor ${id} is corrupt`);
  return patch;
}

/** The typed refusal every consumer of a saved patch shares when a historical
 * saved copy is display-only and its exact bytes cannot be produced. */
export const PATCH_EXACT_BYTES_UNAVAILABLE = "patch_exact_bytes_unavailable";

export type ExactPatchResolution =
  { ok: true; patch: string; fromExactObject: boolean } | { ok: false; detail: string };

/**
 * Resolve the EXACT patch bytes behind a run's saved `final/patch.diff`.
 *
 * A saved copy is byte-exact. Only historical runs whose work product says
 * `persisted_patch: redacted` saved a copy with secret-like strings hidden; it
 * is display-only. Apply, apply/check, the operator-decision binding and
 * eligibility must read the private exact patch object instead (same private
 * store and digest identity as a revert anchor: id === `patch_sha256`). A
 * missing, unrecorded or corrupt object is a typed refusal; the redacted copy
 * is never offered in its place.
 */
export function resolveExactPatch(input: {
  savedCopy: string;
  meta: Record<string, unknown> | null | undefined;
  roots: readonly (string | null | undefined)[];
  maxBytes?: number;
}): ExactPatchResolution {
  if (input.meta?.["persisted_patch"] !== "redacted")
    return { ok: true, patch: input.savedCopy, fromExactObject: false };
  const id = input.meta["exact_patch_object"];
  if (typeof id !== "string" || id !== input.meta["patch_sha256"])
    return {
      ok: false,
      detail:
        "the saved patch copy hides secret-like strings and no exact patch object was recorded for this run",
    };
  for (const root of input.roots) {
    if (!root) continue;
    try {
      return { ok: true, patch: readRevertAnchor(root, id, input.maxBytes), fromExactObject: true };
    } catch (error) {
      if ((error as { code?: string }).code?.startsWith("artifact_read_")) throw error;
      // Try the next recorded root; absence everywhere is the typed refusal below.
    }
  }
  return {
    ok: false,
    detail:
      "the saved patch copy hides secret-like strings and its exact patch object is missing or corrupt",
  };
}

/** Revert is an optional recovery affordance; never advertise it until the
 * immutable anchor has finalized successfully. */
export async function createRevertAnchorOrNull(
  repo: string,
  preTurnSha: string | null,
  postTurnSha: string | null,
  projectRoot = repo,
): Promise<string | null> {
  return createTurnRevertAnchorOrNull(repo, preTurnSha, postTurnSha, projectRoot);
}

export async function createTurnRevertAnchorOrNull(
  repo: string,
  preTurnSha: string | null,
  postTurnSha: string | null,
  projectRoot: string,
  warn?: (reason: string) => void,
): Promise<string | null> {
  if (!preTurnSha || !postTurnSha) {
    if (warn && !(await atWorktreeRoot(repo))) warn("A required Git snapshot is missing.");
    return null;
  }
  try {
    return await createRevertAnchor(repo, preTurnSha, postTurnSha, projectRoot);
  } catch (error) {
    if (error instanceof RevertScopeError) warn?.(error.message);
    return null;
  }
}
