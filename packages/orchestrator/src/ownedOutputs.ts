/**
 * Whose the files in an envelope's owned artifact folder are. An attempt answers for what
 * is not as it found it there, and for what nobody could answer for before. Any other file
 * keeps the answer it has: the attempt before saved it (its checks may have rewritten it
 * since), or it belongs to the run this one continues.
 */
import { existsSync, lstatSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { join, relative as pathRelative, resolve, sep } from "node:path";
import { CLAUDEXOR_ARTIFACT_DIR, CLAUDEXOR_BROWSER_ARTIFACT_SUBDIR } from "@claudexor/core";
import { measureWork } from "@claudexor/util";
import type { WorkspaceEnvelope } from "@claudexor/schema";
import type { ArtifactHandover, WorkspaceManager } from "@claudexor/workspace";
import { fileState, type CollectedOutputs } from "./producedOmissions.js";

export function lstatIfPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export const portable = (path: string): string => path.split(sep).join("/");

type CandidatePathStatus =
  | { kind: "safe"; path: string; stat: Stats }
  | { kind: "missing" | "symlink" | "unsafe" | "unreadable" };

/** Lexically contain a path and reject symlinks or unreadable/non-directory
 * intermediate components before any candidate output is inspected. */
export function candidatePathStatus(root: string, raw: string): CandidatePathStatus {
  const target = resolve(root, raw);
  if (target === root || !target.startsWith(root + sep)) return { kind: "unsafe" };
  const parts = pathRelative(root, target).split(sep).filter(Boolean);
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]!);
    let stat: Stats | null;
    try {
      stat = lstatIfPresent(current);
    } catch {
      return { kind: "unreadable" };
    }
    if (!stat) return { kind: "missing" };
    if (stat.isSymbolicLink()) {
      return { kind: index === parts.length - 1 ? "symlink" : "unsafe" };
    }
    if (index < parts.length - 1 && !stat.isDirectory()) return { kind: "unsafe" };
    if (index === parts.length - 1) return { kind: "safe", path: target, stat };
  }
  return { kind: "unsafe" };
}

/** Every regular file in this envelope's owned artifact child with its state, in path
 * order. A child that is missing, linked or not this envelope's own lists nothing, and a
 * link inside it is never followed. What cannot be looked at is there with null: a file, or a
 * folder with all that is in it. */
export function ownedFiles(root: string, artifactRelativeDir: string): Map<string, string | null> {
  const files = new Map<string, string | null>();
  const prefix = `${CLAUDEXOR_ARTIFACT_DIR}/`;
  if (!artifactRelativeDir.startsWith(prefix)) return files;
  if (!/^[A-Za-z0-9._-]+$/.test(artifactRelativeDir.slice(prefix.length))) return files;
  const visit = (raw: string): void => {
    const path = portable(pathRelative(root, resolve(root, raw)));
    const status = candidatePathStatus(root, raw);
    if (status.kind === "unreadable") files.set(path, null);
    if (status.kind !== "safe") return;
    if (status.stat.isFile()) files.set(path, fileState(status.stat));
    if (!status.stat.isDirectory()) return;
    let names: string[];
    try {
      names = readdirSync(status.path).sort();
    } catch {
      files.set(path, null);
      return;
    }
    for (const name of names) visit(join(status.path, name));
  };
  measureWork("file.walk", () => visit(artifactRelativeDir));
  return files;
}

/** The owned folder of one envelope, across this run's attempts in it. */
export interface OwnedFolder {
  /** Its files when the attempt at work started, by portable path and state. Null: nobody
   * could look at it then, so whose its present version is cannot be told. */
  found: ReadonlyMap<string, string | null>;
  /** Those of them nobody could answer for before. */
  owed: ReadonlySet<string>;
  /** What the attempt before answered for, with its copies under `attemptDir`. `copies` has the
   * file each of them is of, by the copy's name: a link may have spelled it another way. */
  last?: { attemptDir: string; outputs: CollectedOutputs; copies?: ReadonlyMap<string, string> };
  /** What was left to the attempt at work. It still tells of a file that could not be looked at
   * when the attempt started. */
  handed?: ArtifactHandover;
  /** What that attempt saw there as it ended, whose that is, and its copies (`endedFolder`). */
  ended?: {
    files: ReadonlyMap<string, string | null>;
    whose: (path: string) => Whose;
    copies: ReadonlyMap<string, string>;
  };
  /** For the next attempt. A run that continues here reads the same from the marker. */
  left: ArtifactHandover;
}

const folders = new WeakMap<WorkspaceEnvelope, OwnedFolder>();

/** `path`, portable, is the owned folder or something in it. */
const isWithin = (owned: string, path: string): boolean => `${path}/`.startsWith(`${owned}/`);

export const ownedFolder = (envelope: WorkspaceEnvelope): OwnedFolder | undefined =>
  folders.get(envelope);

/** What `states` says of `path`: its state, null where nobody could look at it or at a folder
 * it is in, or can tell whose it is, undefined where it was not there. Its own entry comes
 * before that of a folder. */
function stateIn(
  states: ReadonlyMap<string, string | null>,
  path: string,
): string | null | undefined {
  const state = states.get(path);
  if (state !== undefined) return state;
  for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1))
    if (states.get(path.slice(0, end)) === null) return null;
  return undefined;
}

/** What the attempt before left, by path. Null: nobody can tell whose the file is. */
const leftStates = ({ found, unsaved }: ArtifactHandover) =>
  new Map<string, string | null>(Object.entries(found ?? unsaved ?? {}));

const hasCopy = (copies: string | undefined, path: string): boolean =>
  !!copies && existsSync(join(copies, path));

/** Nobody has saved the file as it is now. The attempt before ended and left it out as it `was`.
 * Or that attempt was cut off, and `was` is how it had found the file. */
function isOwed(
  left: ArtifactHandover,
  path: string,
  was: string | undefined,
  state: string,
): boolean {
  if (!left.found) return was === state;
  return was !== state && !hasCopy(left.copies, path);
}

function remember(wsm: WorkspaceManager, envelope: WorkspaceEnvelope, folder: OwnedFolder): void {
  folders.set(envelope, folder);
  wsm.handOverArtifacts(envelope, folder.left);
}

/** An attempt starts. Returns the Browser's folder, made here, or "" without a Browser. */
export function openOwnedFolder(
  wsm: WorkspaceManager,
  envelope: WorkspaceEnvelope,
  browser: boolean,
  attemptDir: string,
): string {
  const made = browser && wsm.ownedArtifactRelativeDirectory(envelope) === null;
  if (browser) wsm.ensureArtifactDirectory(envelope);
  const owned = wsm.ownedArtifactRelativeDirectory(envelope);
  if (owned === null) {
    if (browser) throw new Error("browser artifact ownership marker was not persisted");
    return "";
  }
  const before = folders.get(envelope);
  const left = before?.left ?? wsm.artifactHandover(envelope);
  // A folder made just now is empty, also when it cannot be looked at.
  const found = made
    ? new Map<string, string | null>()
    : ownedFiles(resolve(envelope.worktree_path), owned);
  const known = leftStates(left);
  const owed = new Set<string>();
  const answered = new Map(found);
  for (const [path, state] of found) {
    const was = stateIn(known, path);
    // If this attempt is cut off, the next one cannot tell either.
    if (was === null) answered.set(path, null);
    else if (state !== null && isOwed(left, path, was, state)) {
      owed.add(path);
      answered.delete(path);
    }
  }
  remember(wsm, envelope, {
    found,
    owed,
    last: before?.last,
    handed: left,
    left: { found: Object.fromEntries(answered), copies: join(attemptDir, "produced") },
  });
  return browser ? join(envelope.worktree_path, owned, CLAUDEXOR_BROWSER_ARTIFACT_SUBDIR) : "";
}

/** Whose a file is as an attempt ends: the attempt's own; owed, because nobody could save it
 * before; or answered for already. Unknown: a look at it failed, in this attempt or before, and
 * nothing shows that it is new or unsaved, so nobody can tell who wrote what is there now.
 * Named: still unknown, as the attempt before has said in its record, which is repeated. */
type Whose = "own" | "owed" | "answered" | "unknown" | "named";

/** The folder as an attempt ends: its `files` as they are seen now, the name the folder has for
 * a path (`listed`), `whose` that file is, and by the name of each copy its file (`copies`). */
export function endedFolder(root: string, owned: string | null, folder?: OwnedFolder) {
  const files = owned ? ownedFiles(root, owned) : new Map<string, string | null>();
  // Where the filesystem ignores letter case, a link may spell a name another way. What is gone,
  // or is a link itself, keeps the name it has. The path that a file `resolved` to ends in the
  // names it has here, since none of them is a link: the folder itself need not be resolved.
  const listed = (path: string, resolved = ""): string => {
    if (!owned || !isWithin(owned, path) || files.has(path)) return path;
    const depth = path.split("/").length - owned.split("/").length;
    if (resolved) return [owned, ...resolved.split(sep).slice(-depth)].join("/");
    const { kind } = candidatePathStatus(root, path);
    if (kind !== "safe" && kind !== "unreadable") return path;
    try {
      const real = (at: string) => realpathSync.native(join(root, at));
      const name = portable(join(owned, pathRelative(real(owned), real(path))));
      return isWithin(owned, name) ? name : path;
    } catch {
      return path;
    }
  };
  const { found, owed, last } = folder ?? {};
  const handed: ArtifactHandover = folder?.handed ?? {};
  const known = leftStates(handed);
  const whose = (named: string): Whose => {
    const path = listed(named);
    if (!owned || !isWithin(owned, path)) return "own";
    const [then, now] = [found && stateIn(found, path), stateIn(files, path)];
    if (then !== null && now !== null && then !== now) return "own";
    // It is gone, or could not be looked at now: whatever answer it had stays.
    if (!now) return "answered";
    if (owed?.has(path)) return "owed";
    const was = stateIn(known, path);
    // An attempt of this run that ended so has named the file or its folder.
    if (was === null) return last && !handed.found ? "named" : "unknown";
    if (then !== null) return "answered";
    // Only the look at the start failed. What was known before that still tells.
    if (handed.found && was === now) return "answered";
    return isOwed(handed, path, was, now) ? "owed" : "unknown";
  };
  /** A link finds a file as `state`, also where the listing could not look. False where the whole
   * folder was listed without that name: nobody can say which of its files this is. */
  const sees = (path: string, state: string): boolean => {
    if (!owned || !isWithin(owned, path)) return true;
    if (stateIn(files, path) === null) files.set(path, state);
    return files.has(path);
  };
  const copies = new Map<string, string>();
  if (folder) folder.ended = { files, whose, copies };
  return { files, listed, sees, whose, copies };
}

/** The attempt has answered. What it could not save there is left to the next one. */
export function closeOwnedFolder(
  wsm: WorkspaceManager,
  envelope: WorkspaceEnvelope,
  last: { attemptDir: string; outputs: CollectedOutputs },
): void {
  const owned = wsm.ownedArtifactRelativeDirectory(envelope);
  const ended = folders.get(envelope)?.ended;
  if (owned === null || !ended) return;
  const { files, whose, copies } = ended;
  const unsaved: Record<string, string | null> = {};
  // Its own file, or one that was owed already, is owed as it was left out.
  for (const { path, state } of last.outputs.producedOmitted ?? [])
    if (state && isWithin(owned, path) && ["own", "owed"].includes(whose(path)))
      unsaved[path] = state;
  // The attempt's checks come next: what nobody could look at before them is nobody's after.
  for (const [path, state] of files)
    if (state === null || ["unknown", "named"].includes(whose(path))) unsaved[path] = null;
  const left = Object.keys(unsaved).length ? { unsaved } : {};
  remember(wsm, envelope, { found: new Map(), owed: new Set(), last: { ...last, copies }, left });
}
