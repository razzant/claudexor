import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { unrenderedResultNotice } from "./resultNotice.js";
import type {
  CaptureChangeInventory,
  GitObjectResult,
  PatchViewUnavailable,
} from "@claudexor/schema";
import type { Stats } from "node:fs";
import {
  basename,
  dirname,
  extname,
  join,
  relative as pathRelative,
  resolve,
  sep,
} from "node:path";
import type { ArtifactStore } from "@claudexor/artifact-store";
import {
  CLAUDEXOR_ARTIFACT_DIR,
  CLAUDEXOR_BROWSER_ARTIFACT_SUBDIR,
  isBrowserServiceFile,
  summarizeDiffPaths,
} from "@claudexor/core";
import type { EventLog } from "@claudexor/event-log";
import { samePlace } from "@claudexor/workspace";
import {
  unsavedOutputHold,
  type DirectorySourceHolder,
  type SourceHold,
} from "./captureRefusal.js";
import {
  candidatePathStatus,
  closeOwnedFolder,
  endedFolder,
  lstatIfPresent,
  ownedFolder,
  portable,
  type OwnedFolder,
} from "./ownedOutputs.js";
import {
  fileState,
  MAX_OUTPUT_BYTES,
  MAX_TOTAL_BYTES,
  producedRecord,
  type CollectedOutputs,
  type ProducedOmission,
  type ProducedOmissionReason,
} from "./producedOmissions.js";

const RASTER_OUTPUT_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
/** The engine's own envelope ids. Any other folder of the shared root is the project's. */
const ENVELOPE_ID = /^env-[0-9a-f]{12}$/i;

/** Without `replace` a taken name is refused, so the file opened is the caller's own. */
function openNoFollow(path: string, mode: number, replace: boolean): number {
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_NOFOLLOW |
    (replace ? constants.O_TRUNC : constants.O_EXCL);
  return openSync(path, flags, mode);
}

function writeAndClose(fd: number, data: string | Buffer): void {
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

type OutputFailure = { ok: false } & Pick<ProducedOmission, "reason" | "bytes" | "state">;
type OutputRead = { ok: true; bytes: Buffer; stat: Stats } | OutputFailure;

/** A file that cannot be read is still known as it was just seen: `state` (`fileState`). */
function outputBytes(
  source: string,
  state: string,
  maxBytes: number,
  totalCapped: boolean,
): OutputRead {
  let fd: number | null = null;
  let size: number | null = null;
  const tooLarge = (): OutputRead => ({
    ok: false,
    reason: totalCapped ? "over_total_cap" : "over_file_cap",
    bytes: size,
  });
  try {
    fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    size = stat.size;
    if (!stat.isFile()) return { ok: false, reason: "not_regular_file", bytes: null };
    if (stat.size > maxBytes) return tooLarge();
    const bytes = readFileSync(fd);
    size = bytes.length;
    if (bytes.length > maxBytes) return tooLarge();
    // A file that changed meanwhile is still being written: these are not its final bytes.
    const after = fstatSync(fd);
    if (after.size !== size || after.mtimeMs !== stat.mtimeMs)
      return { ok: false, reason: "unreadable", bytes: size, state: fileState(after) };
    return { ok: true, bytes, stat };
  } catch {
    // An unreadable or raced output is skipped and disclosed; a filesystem
    // race never turns into an untyped attempt crash.
    return { ok: false, reason: "unreadable", bytes: size, state };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // The bytes are already bounded in memory or the read failed closed.
      }
    }
  }
}

/** Give an engine-owned file a second name. A name that is taken stays as it is, whoever
 * took it and whenever. */
function placeNew(file: string, name: string): void {
  try {
    linkSync(file, name); // Whole from the start.
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    // Not every filesystem has hard links. An exclusive copy is refused a taken name too,
    // but can be seen while it is written.
    copyFileSync(file, name, constants.COPYFILE_EXCL);
  }
}

/** Give a copy an attempt saved another name, in the next attempt or the run root, and
 * return its size. Where that fails, or the copy is larger than what is `left`, the
 * omission names the saved copy, if it was seen there. */
function nameAgain(
  saved: string,
  target: string,
  path: string,
  left = Infinity,
): number | ProducedOmission {
  let omission: ProducedOmission = { path, reason: "copy_failed", bytes: null };
  try {
    const stat = lstatSync(saved);
    if (!stat.isFile()) throw new Error("the attempt's copy is no regular file");
    omission = { ...omission, bytes: stat.size, kept_at: saved };
    if (stat.size > left) return { ...omission, reason: "over_total_cap" };
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    placeNew(saved, target);
    return stat.size;
  } catch {
    return omission;
  }
}

/** One bounded copy to a new name, written under a temporary one in the attempt's folder
 * first: a run can be read while its files are saved, and its file list leaves out exactly
 * that file (`listArtifacts`). A failure is an answer, never a throw. */
function copyOutput(
  source: string,
  state: string,
  attemptDir: string,
  target: string,
  budget: ReturnType<typeof outputBudget>,
): { ok: true; bytes: number } | OutputFailure {
  const read = outputBytes(source, state, budget.maxBytes, budget.totalCapped);
  if (!read.ok) return read;
  const bytes = read.bytes.length;
  const partial = join(attemptDir, `.produced-${randomUUID()}.tmp`);
  let fd: number | null = null;
  try {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    fd = openNoFollow(partial, read.stat.mode & 0o777, false);
    writeAndClose(fd, read.bytes);
    placeNew(partial, target);
    return { ok: true, bytes };
  } catch {
    return { ok: false, reason: "copy_failed", bytes, state: fileState(read.stat) };
  } finally {
    // A temporary name this copy was refused belongs to whoever took it.
    if (fd !== null) {
      try {
        rmSync(partial, { force: true });
      } catch {
        // It stays under its temporary name, and no record names it as saved.
      }
    }
  }
}

/** The per-file cap, shrunk to what is left of the combined budget. */
function outputBudget(total: number): { maxBytes: number; totalCapped: boolean } {
  const left = MAX_TOTAL_BYTES - total;
  return { maxBytes: Math.min(MAX_OUTPUT_BYTES, left), totalCapped: left < MAX_OUTPUT_BYTES };
}

/** Stage large synthesis evidence in the envelope, returning an idempotent
 * cleanup that callers run before any diff/gate/review. */
export function stageFileBackedContext(worktreePath: string, content?: string): () => void {
  if (content === undefined) return () => {};
  const path = join(worktreePath, ".claudexor-synthesis-input.md");
  let original: { bytes: Buffer; mode: number } | null = null;
  const existing = lstatIfPresent(path);
  if (existing) {
    const stat = existing;
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("synthesis input path already exists and is not a regular file");
    }
    original = { bytes: readFileSync(path), mode: stat.mode & 0o777 };
  }
  writeAndClose(openNoFollow(path, 0o600, existing !== null), content);
  return () => {
    rmSync(path, { recursive: true, force: true });
    if (original) {
      writeAndClose(openNoFollow(path, original.mode, false), original.bytes);
      chmodSync(path, original.mode);
    }
  };
}

/** A candidate's saved-file copy as synthesis is given it (see `savedCandidate.ts`). */
type SynthesisSavedFiles = {
  dir: string;
  unavailable: readonly { path: string; reason: string }[];
  failed?: boolean;
};

/** Where synthesis reads an object result without a patch view (#535): a copy of
 * the files its saved tree holds, kept until synthesis ends, and the exact changed
 * paths. The candidate's workspace is no source: a gate may have rewritten it. A
 * copy that failed is no source either: synthesis gets each file's cause and no
 * directory, whatever the failed copy left in its own. */
function unrenderedCandidateLocator(candidate: {
  savedFiles?: SynthesisSavedFiles | null;
  changedPaths?: string[];
}): string {
  const saved = candidate.savedFiles;
  if (!saved)
    return "\nThis candidate's saved files are not available to synthesis: its changed files cannot be read.";
  if (saved.failed)
    return (
      `\nThe copy of the files this result saved failed, so synthesis cannot read them: their content is unknown and they are not deleted (each with why the copy failed): ${JSON.stringify(saved.unavailable)}.` +
      ` Changed paths, as JSON (a listed path not named there was deleted): ${JSON.stringify(candidate.changedPaths ?? [])}`
    );
  return (
    `\nThe files this result saved are copied to ${saved.dir} (kept until synthesis ends): read the changed files there and never edit them.` +
    ` Changed paths, as JSON (a listed path absent there was deleted): ${JSON.stringify(candidate.changedPaths ?? [])}` +
    (saved.unavailable.length
      ? ` These could not be copied and are not deleted, so their content is unknown (each with why it could not): ${JSON.stringify(saved.unavailable)}`
      : "")
  );
}

export function buildFileBackedSynthesisInput(input: {
  instructions: string;
  findings: readonly string[];
  candidates: readonly {
    label: string;
    attemptId: string;
    diff: string;
    /** An object result without a patch view (#535) is given as a bounded
     * notice plus a copy of its saved files and its exact changed paths. */
    patchViewUnavailable?: PatchViewUnavailable;
    result?: GitObjectResult;
    inventory?: CaptureChangeInventory;
    changedPaths?: string[];
    savedFiles?: SynthesisSavedFiles | null;
    files?: {
      manifestPath: string;
      manifestSha256: string;
      artifactRoot: string;
      manifest: unknown;
    };
  }[];
}): { prompt: string; content: string } {
  const diffs = input.candidates
    .map((candidate) => {
      const files = candidate.files
        ? `\n\nComplete directory candidate files are retained at ${candidate.files.artifactRoot}; read the manifest at ${candidate.files.manifestPath} (sha256 ${candidate.files.manifestSha256}) and inspect every referenced postimage before editing.\n${JSON.stringify(candidate.files.manifest)}`
        : "";
      const body = candidate.patchViewUnavailable
        ? unrenderedResultNotice(candidate) + unrenderedCandidateLocator(candidate)
        : candidate.diff;
      return `### ${candidate.label} (${candidate.attemptId})\n${body}${files}`;
    })
    .join("\n\n");
  return {
    prompt:
      `${input.instructions}\n\n` +
      "Read `.claudexor-synthesis-input.md` completely before editing. " +
      "It contains the findings and candidate diffs. Do not modify that temporary file.",
    content:
      `# Findings to fix\n\n${input.findings.map((finding) => `- ${finding}`).join("\n") || "(none)"}` +
      `\n\n# Candidate diffs\n\n${diffs}`,
  };
}

/**
 * Preserve what a candidate produced for its reader before the disposable
 * envelope is removed: the images it changed or linked, and every file the run
 * saved through the Browser. That folder is excluded from the candidate's own
 * result, so this is how its files outlive cleanup. What the attempt before saved
 * there and nobody touched since is named again from that copy. The Browser folder
 * of another envelope is never an output here, linked or not. Text/source truth
 * remains in patch.diff or the directory result.
 */
export function persistCandidateOutputs(input: {
  worktreePath: string;
  attemptDir: string;
  changedPaths: readonly string[];
  /** This envelope's marker-owned artifact child; null without one. */
  artifactRelativeDir?: string | null;
  /** That child as the attempt found it (`openOwnedFolder`); without it, every file there
   * is this attempt's. */
  folder?: OwnedFolder;
  /** False where the run retains its workspace files itself (directory results). */
  workspaceMedia?: boolean;
  /** Keep a file that could not be saved past cleanup and say where it stays. */
  holdSource?: (path: string) => SourceHold;
}): { preserved: string[]; omitted: ProducedOmission[] } {
  const root = resolve(input.worktreePath);
  const owned = input.artifactRelativeDir ?? null;
  const browserDir = owned && join(root, owned, CLAUDEXOR_BROWSER_ARTIFACT_SUBDIR) + sep;
  const isOutput = (raw: string): boolean => {
    const path = resolve(root, raw);
    if (browserDir && path.startsWith(browserDir)) return !isBrowserServiceFile(basename(path));
    return (
      input.workspaceMedia !== false && RASTER_OUTPUT_EXTENSIONS.has(extname(path).toLowerCase())
    );
  };
  let total = 0;
  const omitted = new Map<string, ProducedOmission>();
  /** One answer for each path: the first, until a later one knows the file's `state`. */
  const omit = (
    path: string,
    reason: ProducedOmissionReason,
    bytes: number | null,
    state?: string | null,
  ) => {
    if (omitted.has(path) && (!state || omitted.get(path)?.state)) return;
    omitted.set(path, { path, reason, bytes, ...(state !== undefined && { state }) });
  };
  const candidates = new Map<
    string,
    { relative: string; path: string; source: string; state: string }
  >();
  // One candidate set before the first write: a file may be both linked and
  // found in the owned child, and both share one O_EXCL name and one byte cap.
  const { files, listed, sees, whose, copies } = endedFolder(root, owned, input.folder);
  for (const [path, state] of files) if (state === null) omit(path, "unreadable", null, null);
  /** It has its answer. Where nobody can tell who wrote what is there now, the answer stays, and
   * that version is named beside it and held. */
  const answered = (named: string): boolean => {
    const path = listed(named);
    const answer = whose(path);
    if (answer === "unknown" && isOutput(path)) omit(path, "unreadable", null, files.get(path));
    return answer !== "own" && answer !== "owed";
  };
  const own = [...files.keys()].filter((path) => files.get(path) && !answered(path));
  const last = input.folder?.last;

  for (const raw of [...input.changedPaths, ...own]) {
    if (!isOutput(raw)) continue;
    const at = listed(portable(raw));
    // It has its answer, also when it cannot be looked at again now.
    if (files.get(at) && answered(at)) continue;
    const status = candidatePathStatus(root, raw);
    // A link to a file that does not exist names nothing the run produced.
    if (status.kind === "missing") continue;
    if (status.kind !== "safe") {
      const reason = status.kind === "unsafe" ? "unsafe_path" : status.kind;
      // Only a path the folder's listing found is known to be there, and only that is held.
      omit(at, reason, null, reason === "unreadable" ? files.get(at) : undefined);
      continue;
    }
    let native = pathRelative(root, status.path);
    const relative = () => portable(native);
    if (!status.stat.isFile()) {
      omit(relative(), "not_regular_file", null);
      continue;
    }
    const state = fileState(status.stat);
    let identity = "";
    let foreign = false;
    try {
      // The filesystem says whose Browser folder this is: where it ignores letter case, a
      // link may spell it another way. The run's own file is saved under the folder's own name.
      const [top, id, child, ...file] = native.split(sep);
      const inBrowserOf = (envelopeDir: string): boolean =>
        file.length > 0 &&
        samePlace(
          join(root, top!, id!, child!),
          join(root, envelopeDir, CLAUDEXOR_BROWSER_ARTIFACT_SUBDIR),
        );
      if (owned && inBrowserOf(owned))
        native = join(owned, CLAUDEXOR_BROWSER_ARTIFACT_SUBDIR, ...file);
      else foreign = ENVELOPE_ID.test(id!) && inBrowserOf(`${CLAUDEXOR_ARTIFACT_DIR}/${id}`);
      // realpath returns the filesystem's canonical spelling, so case and
      // Unicode-normalization aliases on macOS collapse before any O_EXCL
      // destination write. The already-verified lexical path remains the
      // source used by the no-follow copy fence.
      identity = realpathSync.native(join(root, native));
    } catch {
      // Which file it is cannot be told: it is left out below, unless it has its answer.
    }
    if (foreign) {
      omit(relative(), "not_owned", status.stat.size);
      continue;
    }
    const path = listed(relative(), identity);
    // The listing may not have seen it. Now it has its answer, or gets one from here on. A name
    // that a whole listing lacks came later, or nobody can resolve now which file it spells.
    if (!sees(path, state)) identity = "";
    if (identity) omitted.delete(path);
    if (files.has(path) && answered(path)) continue;
    // Nobody can say which file it is, or no address reaches it: a run's file is asked for with
    // either separator, so a name with a backslash has none.
    if (!identity) omit(path, "unreadable", null, state);
    else if (path.includes("\\")) omit(path, "unsupported_name", status.stat.size, state);
    else if (!candidates.has(identity))
      candidates.set(identity, { relative: relative(), path, source: status.path, state });
  }

  // A file that an earlier attempt left unsaved comes last, linked or not, unless this one
  // changed it: it may take only the budget that this attempt's own files leave.
  const late = (path: string) => Number(whose(path) === "owed");
  const ordered = [...candidates.values()].sort((a, b) => late(a.path) - late(b.path));
  const saved = (attemptDir: string, path: string) => join(attemptDir, "produced", path);
  for (const { relative, path, source, state } of ordered) {
    const target = saved(input.attemptDir, relative);
    const copied = copyOutput(source, state, input.attemptDir, target, outputBudget(total));
    omitted.delete(path); // This is its answer, whatever a later look met.
    if (copied.ok) {
      total += copied.bytes;
      copies.set(relative, path);
    } else omit(path, copied.reason, copied.bytes, copied.state);
  }

  // The answers the attempt before gave still hold: its copy, whatever its checks did to
  // the file since, or why there is none. Its copies take what the new files leave of the
  // budget; one that does not fit stays where that attempt has it.
  const elsewhere: ProducedOmission[] = [];
  for (const name of last?.outputs.producedFiles ?? []) {
    const path = last!.copies?.get(name) ?? name;
    if (!answered(path)) continue;
    const from = saved(last!.attemptDir, name);
    const named = nameAgain(from, saved(input.attemptDir, name), path, MAX_TOTAL_BYTES - total);
    // What is there now is named beside the copy only when nobody can tell who wrote it.
    for (const at of [name, path]) if (omitted.get(at)?.state === undefined) omitted.delete(at);
    if (typeof named === "number") {
      total += named;
      copies.set(name, path);
    } else elsewhere.push(named);
  }
  // A file left out with a `state` is there, only this attempt could not save it: it is held.
  for (const left of omitted.values())
    if (left.state !== undefined) Object.assign(left, input.holdSource?.(left.path));
  for (const left of last?.outputs.producedOmitted ?? []) {
    if (!answered(left.path)) continue;
    // Without a state, what has an address is the copy of an earlier attempt. What was known of
    // the file itself comes before a look that failed now.
    if (left.state === undefined && left.kept_at) elsewhere.push(left);
    else if (left.state || !omitted.has(left.path)) omitted.set(left.path, left);
  }
  // What nobody knew of a file before is as this attempt saw it, if it did.
  const seen = (left: ProducedOmission): ProducedOmission =>
    left.state === null ? { ...left, state: files.get(left.path) ?? null } : left;
  return { preserved: [...copies.keys()], omitted: [...omitted.values(), ...elsewhere].map(seen) };
}

function relativeLinksInMarkdown(markdown: string): string[] {
  const paths: string[] = [];
  for (const match of markdown.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    const raw = match[1];
    if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("#")) continue;
    try {
      paths.push(decodeURIComponent(raw).replace(/^\.\//, ""));
    } catch {
      // Invalid URL escapes are not a usable file target.
    }
  }
  return [...new Set(paths)];
}

/**
 * Save an attempt's output files as soon as its changes are captured: its checks may
 * rewrite or delete them, and a later write of the attempt may fail. What could not be
 * saved is part of the answer; nothing is thrown.
 */
export function collectCandidateOutputs(
  input: DirectorySourceHolder & {
    attemptDir: string;
    captured: { diff: string; patchViewUnavailable?: unknown; changedPaths?: string[] };
    answerText?: string;
  },
): CollectedOutputs {
  const { wsm, envelope, holder, attemptDir, captured } = input;
  const changedPaths = captured.patchViewUnavailable
    ? (captured.changedPaths ?? [])
    : summarizeDiffPaths(captured.diff).paths;
  const { preserved, omitted } = persistCandidateOutputs({
    ...{ worktreePath: envelope.worktree_path, attemptDir },
    changedPaths: [...changedPaths, ...relativeLinksInMarkdown(input.answerText ?? "")],
    // By marker: an earlier attempt of this envelope may have had the Browser.
    artifactRelativeDir: wsm.ownedArtifactRelativeDirectory(envelope),
    folder: ownedFolder(envelope),
    workspaceMedia: envelope.workspace_kind !== "directory",
    holdSource: unsavedOutputHold({
      ...{ wsm, envelope, holder },
      inPlace: envelope.worktree_path === envelope.repo_root,
    }),
  });
  const outputs = {
    producedFiles: preserved,
    ...(omitted.length ? { producedOmitted: omitted } : {}),
  };
  closeOwnedFolder(wsm, envelope, { attemptDir, outputs });
  return outputs;
}

/** The attempt's run-end files, awaited off the main thread (#688). */
export async function writeCandidateAttemptArtifacts(input: {
  store: ArtifactStore;
  attemptDir: string;
  /** Saved before the checks ran (`collectCandidateOutputs`). */
  outputs: CollectedOutputs;
  /** The EXACT candidate diff: the diffstat is computed on it. */
  diff: string;
  /** Set for an object result without a rendered view (#535). */
  patchViewUnavailable?: unknown;
  changedPaths?: string[];
  /** False when no candidate patch may be retained (readonly or uncaptured):
   * even an empty patch.diff would falsely imply an inspectable patch exists. */
  persistPatch?: boolean;
  answerText?: string;
  record: Record<string, unknown>;
}): Promise<void> {
  // A capture refusal must not strand the completed answer only in memory or
  // the stream transcript. Persist the exact selected answer per attempt.
  if (input.answerText) {
    await input.store.writeTextAsync(join(input.attemptDir, "answer.md"), input.answerText);
  }
  // An unrendered object result has no patch view: no patch.diff, never an empty one (F).
  const unrendered = input.patchViewUnavailable !== undefined;
  const persistPatch = input.persistPatch !== false && !unrendered;
  if (persistPatch) {
    await input.store.writePatchAsync(join(input.attemptDir, "patch.diff"), input.diff);
  }
  const stats = unrendered
    ? { paths: input.changedPaths ?? [], additions: null, deletions: null }
    : summarizeDiffPaths(input.diff);
  await input.store.writeYamlAsync(join(input.attemptDir, "attempt.yaml"), {
    ...input.record,
    ...(persistPatch || unrendered
      ? {
          diffstat: {
            files: stats.paths.length,
            additions: stats.additions,
            deletions: stats.deletions,
          },
        }
      : {}),
    ...producedRecord(input.outputs),
  });
}

/** Give the delivered attempt's saved files a second name in the run root and announce
 * them, so a file list shows them beside the result. The attempt keeps its own announced
 * copy, and a file that cannot be named here is recorded with that one. */
export function publishWinnerOutputs(
  paths: { root: string; attemptsDir: string },
  winner: {
    attemptId: string;
    producedFiles?: readonly string[];
    producedOmitted?: ProducedOmission[];
  },
  log: Pick<EventLog, "emit">,
): void {
  for (const path of winner.producedFiles ?? []) {
    const saved = join(paths.attemptsDir, winner.attemptId, "produced", path);
    const named = nameAgain(saved, join(paths.root, path), path);
    if (typeof named === "number") log.emit("output.ready", { kind: "artifact", path });
    else (winner.producedOmitted ??= []).push(named);
  }
}
