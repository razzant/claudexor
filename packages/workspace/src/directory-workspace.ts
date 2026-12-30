import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  WorkspaceFilesManifest,
  WorkspaceEnvelope,
  type AccessProfile,
  type WorkspaceFileState,
  type WorkspaceFileChange,
  type WorkspacePreparedPayload,
} from "@claudexor/schema";
import { nowIso, sha256 } from "@claudexor/util";
import { envelopeBaseOf } from "./envelope-custody.js";
import type { RunContentIndex } from "./content-index.js";
import type { DirectoryProgress } from "./directory-progress.js";
import {
  adoptImmutableFile,
  fileSpaceFailure,
  hasImmutableFile,
  ImmutableFileMismatch,
} from "./file-copy.js";
import { throwIfCancelled } from "./git-run.js";
import {
  directoryInventory,
  materializeWorkspaceFile,
  readWorkspaceFile,
  sameWorkspaceFile,
  workspaceFilePath,
} from "./files-io.js";

interface DirectoryBaseline {
  sourceRoot: string;
  scopePaths: string[];
  isolation: "live" | "envelope";
  entries: Array<{ path: string; state: WorkspaceFileState }>;
}

export async function createDirectoryEnvelope(input: {
  sourceRoot: string;
  envelopeRoot: string;
  envelopeId: string;
  homeDir: string;
  harnessConfigDirs: Record<string, string>;
  taskId: string;
  attemptId: string;
  scopePaths?: string[];
  inPlace?: boolean;
  accessProfile?: AccessProfile;
  signal?: AbortSignal;
  progress?: DirectoryProgress;
  /** The run's immutable bytes: a baseline shares what another attempt's already holds. */
  contentIndex?: RunContentIndex;
}): Promise<WorkspaceEnvelope> {
  const executionRoot = input.inPlace ? input.sourceRoot : join(input.envelopeRoot, "tree");
  const scopePaths = input.scopePaths ?? [];
  // The envelope still provisions HOME for delegated selection; live readers
  // need no write-oriented file preimages. Harness HOME selection is unchanged.
  if (!input.inPlace || input.accessProfile !== "readonly") {
    await prepareDirectoryWorkspace({
      ...input,
      executionRoot,
      scopePaths,
      inPlace: input.inPlace === true,
    });
  }
  return WorkspaceEnvelope.parse({
    id: input.envelopeId,
    task_id: input.taskId,
    attempt_id: input.attemptId,
    repo_root: input.sourceRoot,
    worktree_path: executionRoot,
    base_ref: null,
    base_sha: null,
    branch_name: null,
    workspace_kind: "directory",
    scope_paths: scopePaths,
    home_dir: input.homeDir,
    harness_config_dirs: input.harnessConfigDirs,
    policy_profile: input.accessProfile ?? "workspace_write",
    dirty_policy: "snapshot",
    created_at: nowIso(),
  });
}

/** Uses the existing envelope's baseline/tree directories, never another store.
 * A copy that runs out of room is the typed space refusal, metadata writes included. */
export async function prepareDirectoryWorkspace(
  input: Parameters<typeof prepareDirectory>[0],
): Promise<void> {
  try {
    await prepareDirectory(input);
  } catch (error) {
    throw fileSpaceFailure(error, "directory preparation");
  }
  if (!input.inPlace) throwIfCancelled(input.signal);
}

async function prepareDirectory(input: {
  sourceRoot: string;
  executionRoot: string;
  envelopeRoot: string;
  scopePaths: string[];
  inPlace: boolean;
  /** Preparation's stop, checked before and inside both scans and between copied entries. */
  signal?: AbortSignal;
  contentIndex?: RunContentIndex;
  progress?: DirectoryProgress;
}): Promise<void> {
  const { sourceRoot, executionRoot, envelopeRoot, scopePaths, inPlace, signal, progress } = input;
  const content = join(envelopeRoot, "baseline", "content");
  throwIfCancelled(signal);
  const entries = await directoryInventory(
    sourceRoot,
    scopePaths,
    inPlace ? undefined : content,
    [],
    signal,
    input.contentIndex,
    progress?.count,
  );
  if (!inPlace) {
    throwIfCancelled(signal);
    progress?.start("copying");
    await mkdir(executionRoot, { recursive: true });
    for (const [path, state] of entries) {
      throwIfCancelled(signal);
      const target = await workspaceFilePath(executionRoot, path);
      throwIfCancelled(signal);
      await materializeWorkspaceFile(
        target,
        state,
        state.kind === "file" ? join(content, state.sha256.slice(7)) : undefined,
        false, // A directory continueFrom run prepares a fresh copy.
      );
      progress?.copied();
    }
    throwIfCancelled(signal);
    progress?.start("rechecking");
    const current = await directoryInventory(
      sourceRoot,
      scopePaths,
      undefined,
      [],
      signal,
      undefined,
      progress?.count,
    );
    if (
      current.size !== entries.size ||
      [...entries].some(([path, state]) => !sameWorkspaceFile(state, current.get(path) ?? null))
    )
      throw new Error("Selected source footprint changed while the directory copy was prepared");
  }
  throwIfCancelled(signal);
  const baseline: DirectoryBaseline = {
    sourceRoot,
    scopePaths,
    isolation: inPlace ? "live" : "envelope",
    entries: [...entries].map(([path, state]) => ({ path, state })),
  };
  await writeFile(join(envelopeRoot, "directory-baseline.json"), JSON.stringify(baseline) + "\n");
}

/** What an isolated copy held when it was prepared, read from its own baseline
 * (never a second source scan); null for live directory work. A selected path
 * is missing only when no entry of that exact path was recorded: a copied empty
 * directory or symbolic link is present, and `.` names the source root itself. */
export async function directoryPreparation(
  env: WorkspaceEnvelope,
): Promise<Omit<WorkspacePreparedPayload, "attempt_id"> | null> {
  if (env.workspace_kind !== "directory" || env.worktree_path === env.repo_root) return null;
  const baseline = JSON.parse(
    await readFile(join(envelopeBaseOf(env), "directory-baseline.json"), "utf8"),
  ) as DirectoryBaseline;
  if (baseline.isolation !== "envelope") return null;
  const present = new Set(baseline.entries.map((entry) => entry.path));
  const count = (kind: WorkspaceFileState["kind"]) =>
    baseline.entries.filter((entry) => entry.state.kind === kind).length;
  return {
    source_root: baseline.sourceRoot,
    scope_paths: baseline.scopePaths,
    copied: { files: count("file"), directories: count("directory"), symlinks: count("symlink") },
    missing_paths: baseline.scopePaths.filter((path) => path !== "." && !present.has(path)),
  };
}

async function sameInode(a: string, b: string): Promise<boolean> {
  const [first, second] = await Promise.all([
    lstat(a).catch(() => null),
    lstat(b).catch(() => null),
  ]);
  return first !== null && second !== null && first.dev === second.dev && first.ino === second.ino;
}

export interface CapturedWorkspaceFiles {
  manifest: WorkspaceFilesManifest;
  manifestPath: string;
  manifestSha256: string;
  changedPaths: string[];
  noChanges: boolean | null;
}

interface DirectoryCaptureInput {
  executionRoot: string;
  envelopeRoot: string;
  runRoot: string;
  observedPaths?: string[];
  excludedPaths?: string[];
  /** `false` hashes everything and writes nothing: the same manifest digest, for
   * comparison with a retained capture. */
  retainContent?: boolean;
  /** The run's immutable bytes: a blob another of its names holds is linked, not written again. */
  contentIndex?: RunContentIndex;
}

/** Complete bytes live under the run artifact tree; a preview is never apply input.
 * The manifest's source is the tree its baseline was read from (a delegated
 * run's bound execution root), never a caller-supplied identity. */
export async function captureDirectoryWorkspace(
  input: DirectoryCaptureInput,
): Promise<CapturedWorkspaceFiles> {
  try {
    return await captureDirectory(input);
  } catch (error) {
    throw fileSpaceFailure(error, "directory capture");
  }
}

async function captureDirectory(input: DirectoryCaptureInput): Promise<CapturedWorkspaceFiles> {
  const baseline = JSON.parse(
    await readFile(join(input.envelopeRoot, "directory-baseline.json"), "utf8"),
  ) as DirectoryBaseline;
  const before = new Map(baseline.entries.map(({ path, state }) => [path, state]));
  const contentPrefix = "final/files/content";
  const retain = input.retainContent !== false;
  const content = retain ? join(input.runRoot, contentPrefix) : undefined;
  const paths =
    baseline.isolation === "envelope"
      ? ["."]
      : [...baseline.scopePaths, ...(input.observedPaths ?? [])];
  const baselineContent = join(input.envelopeRoot, "baseline", "content");
  const index = input.contentIndex;
  const after = await directoryInventory(
    input.executionRoot,
    paths,
    content,
    input.excludedPaths,
    undefined,
    index,
  );
  const entries: WorkspaceFileChange[] = [];
  const excluded = (path: string) =>
    (input.excludedPaths ?? []).some((prefix) => path === prefix || path.startsWith(prefix + "/"));
  // The folder Claudexor made to hold an excluded child is no change either: it was not
  // there before and holds nothing else. Any other entry in it makes it the run's own.
  const madeForExcluded = (path: string) =>
    !before.has(path) &&
    after.get(path)?.kind === "directory" &&
    (input.excludedPaths ?? []).some((prefix) => prefix.startsWith(path + "/")) &&
    ![...after.keys()].some((other) => other.startsWith(path + "/") && !excluded(other));
  const observed = (input.observedPaths ?? []).filter((path) => path !== ".");
  for (const path of [...new Set([...before.keys(), ...after.keys(), ...observed])].sort()) {
    if (excluded(path) || madeForExcluded(path)) continue;
    const old = before.get(path);
    if (old?.kind === "file" && baseline.isolation === "envelope") {
      // An unchanged file's output already holds these bytes: verify, write nothing.
      const name = old.sha256.slice(7);
      const saved = join(baselineContent, name);
      const target = content ? join(content, name) : undefined;
      let intact: boolean;
      try {
        if (target && !(await hasImmutableFile(target, old, index)))
          intact = await adoptImmutableFile(saved, target, old, index);
        // The output holds the bytes; the saved baseline must too. One inode with
        // the verified output is that proof, without reading a large file again.
        else if (target && (await sameInode(saved, target))) intact = true;
        else intact = await hasImmutableFile(saved, old, index);
      } catch (error) {
        // Only bytes that differ break the baseline; a read or a copy that failed
        // (no room included) keeps its own typed cause.
        if (!(error instanceof ImmutableFileMismatch)) throw error;
        intact = false;
      }
      if (!intact) throw new Error(`Baseline bytes no longer match: ${path}`);
    }
    const withRef = (
      state: WorkspaceFileState | null,
      retained: boolean,
    ): WorkspaceFileState | null =>
      state?.kind === "file" && retained
        ? { ...state, artifactPath: `${contentPrefix}/${state.sha256.slice(7)}` }
        : state;
    let knownAbsent = baseline.scopePaths.some(
      (scope) => scope === "." || path === scope || path.startsWith(scope + "/"),
    );
    // New output outside the input footprint may add an absent target, but
    // an existing unselected file is not a captured baseline to overwrite.
    if (!old && !knownAbsent && baseline.isolation === "envelope")
      knownAbsent =
        (await readWorkspaceFile(await workspaceFilePath(baseline.sourceRoot, path, true))) ===
        null;
    entries.push({
      path,
      before: old
        ? withRef(old, baseline.isolation === "envelope")
        : knownAbsent
          ? null
          : "unknown",
      after: withRef(after.get(path) ?? null, true),
    });
  }
  const manifest = WorkspaceFilesManifest.parse({
    version: 1,
    sourceRoot: baseline.sourceRoot,
    executionRoot: input.executionRoot,
    isolation: baseline.isolation,
    scopePaths: baseline.scopePaths,
    complete: true,
    entries,
  });
  const manifestPath = "final/files/manifest.json";
  const text = JSON.stringify(manifest) + "\n";
  if (retain) {
    await mkdir(join(input.runRoot, "final/files"), { recursive: true });
    const path = join(input.runRoot, manifestPath);
    await writeFile(`${path}.pending`, text);
    await rename(`${path}.pending`, path);
  }
  const changedPaths = entries
    .filter((entry) => !sameWorkspaceFile(entry.before, entry.after))
    .map((entry) => entry.path);
  return {
    manifest,
    manifestPath,
    manifestSha256: sha256(text),
    changedPaths,
    noChanges: entries.some(
      (entry) => entry.before !== "unknown" && !sameWorkspaceFile(entry.before, entry.after),
    )
      ? false
      : changedPaths.length > 0
        ? null
        : baseline.isolation === "envelope" || baseline.scopePaths.includes(".")
          ? true
          : null,
  };
}
