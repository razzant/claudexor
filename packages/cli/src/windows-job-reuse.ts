import { existsSync, lstatSync, realpath } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  openWindowsJobs,
  pendingWindowsJobs,
  recoverWindowsJobs,
  settleWindowsJobs,
  type TerminalJobRegistrar,
} from "@claudexor/core";
import { userConfigDir } from "@claudexor/util";
import type { WorkspaceEnvelope } from "@claudexor/schema";
import { absentPath, envelopeBaseOf, worktreeRepository } from "@claudexor/workspace";
import type { RunScopeEntry } from "./run-scope-index-rows.js";
import type { UnclearedRun } from "./run-scope-recheck.js";
import type { WindowsJobSweepCheck } from "./orphan-sweeper.js";

const realpathNative = promisify(realpath.native);

/** A legacy copy also works in its project and common Git directory. Read the
 * linked registration directly: running Git there would itself need admission. */
export function windowsEnvelopeFolders(env: WorkspaceEnvelope): string[] {
  const tree = env.worktree_path;
  if (
    tree === env.repo_root ||
    env.workspace_kind === "directory" ||
    existsSync(join(envelopeBaseOf(env), "private-clone-v1"))
  )
    return [tree];
  if (!lstatSync(tree, { throwIfNoEntry: false })?.isDirectory())
    throw new Error("its legacy linked worktree is not a plain directory");
  const repository = worktreeRepository(tree);
  if (!repository) throw new Error("cannot locate the repository of its legacy linked worktree");
  return [...new Set([tree, env.repo_root, repository])];
}

export interface InspectedWindowsFolder {
  path: string;
  id?: string;
  gone?: true;
  missingTail?: readonly string[];
}

export interface WindowsTicketScopeContext {
  directory: string;
  entries: () => readonly RunScopeEntry[];
  active: ReadonlySet<string>;
  /** This daemon's runtime config root (defaults to `userConfigDir()`). */
  runtimeRoot?: string;
}

export interface WindowsTicketScanCache {
  byMarker?: Map<string, RunScopeEntry>;
  pending?: Set<string> | null;
  pendingRefreshed?: boolean;
  folders: Map<string, Promise<InspectedWindowsFolder | null>>;
  runtimeRoot?: Promise<string | undefined>;
}

function createWindowsTicketScanCache(): WindowsTicketScanCache {
  return { folders: new Map() };
}

function canonicalKey(path: string, platform: NodeJS.Platform = process.platform): string {
  let normalized = path;
  if (platform === "win32") {
    if (/^\\\\\?\\UNC\\/i.test(normalized)) normalized = `\\\\${normalized.slice(8)}`;
    else if (/^\\\\\?\\[A-Za-z]:\\/.test(normalized)) normalized = normalized.slice(4);
    normalized = normalized.replace(/\//g, "\\");
    while (normalized.length > 3 && normalized.endsWith("\\")) normalized = normalized.slice(0, -1);
    return normalized
      .split("\\")
      .map((segment, index) => (index === 0 ? segment : segment.replace(/[. ]+$/, "")))
      .join("\\")
      .toLowerCase();
  }
  while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  return normalized;
}

/** Engine-owned runtime tree under this daemon's resolved config root only.
 * A user folder with a matching suffix outside `runtimeRoot` never qualifies. */
function ownedRuntimeSubpath(
  folder: string,
  runtimeRoot: string | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (!runtimeRoot) return false;
  const sep = platform === "win32" ? "\\" : "/";
  const base = canonicalKey(runtimeRoot, platform);
  const key = canonicalKey(folder, platform);
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  if (!key.startsWith(prefix)) return false;
  const rest = key.slice(prefix.length).split(sep);
  if (rest.some((segment) => !segment || segment === "." || segment === "..")) return false;
  if (
    rest.length === 5 &&
    rest[0] === "projects" &&
    /^[0-9a-f]{64}$/i.test(rest[1]!) &&
    rest[2] === "threads" &&
    rest[4] === "tree"
  )
    return true;
  if (
    rest.length === 6 &&
    rest[0] === "projects" &&
    /^[0-9a-f]{64}$/i.test(rest[1]!) &&
    rest[2] === "workspaces" &&
    rest[5] === "tree"
  )
    return true;
  return (
    rest.length === 5 && rest[0] === "one-shot" && rest[1] === "workspaces" && rest[4] === "tree"
  );
}

/** Resolve aliases (symlinks, junctions, subst, 8.3 short names, case) and distinguish
 * genuine absence (`ENOENT` with a clean existing directory ancestor) from dangling links,
 * `..` traversals over missing segments, non-directories, or unreadable paths. */
async function inspectWindowsFolder(
  folder: string,
  signal?: AbortSignal,
): Promise<InspectedWindowsFolder> {
  if (signal?.aborted) throw signal.reason;
  if (!folder) throw new Error("Empty folder path");
  try {
    const resolved = await realpathNative(folder);
    const at = await stat(resolved, { bigint: true });
    return at.ino && at.isDirectory()
      ? { path: resolved, id: `${at.dev}:${at.ino}` }
      : { path: resolved };
  } catch (error) {
    if (!absentPath(error)) throw error;
    const link = await lstat(folder).catch((lerr: unknown) => {
      if (absentPath(lerr)) return null;
      throw lerr;
    });
    if (link) throw new Error(`Unresolved link at ${folder}`);
    if (folder.split(/[\\/]/).includes(".."))
      throw new Error(`Unresolved parent traversal in ${folder}`);
    const parent = dirname(folder);
    const name = basename(folder);
    if (parent === folder) throw error;
    const base = await inspectWindowsFolder(parent, signal);
    if (!base.gone && !base.id)
      throw new Error(`Ancestor directory identity unavailable for ${folder}`);
    if (name === "." || name === "") return { ...base, gone: true };
    return {
      path: join(base.path, name),
      gone: true,
      missingTail: [...(base.missingTail ?? []), name],
    };
  }
}

/** Shared rule for both reuse and startup recovery: returns false ONLY when `target`
 * is provably different from `recorded`. Never clears a ticket on absence or rename. */
export function windowsFoldersMayOverlap(
  target: InspectedWindowsFolder,
  recorded: InspectedWindowsFolder,
  platform: NodeJS.Platform = process.platform,
  runtimeRoot?: string,
): boolean {
  if (canonicalKey(target.path, platform) === canonicalKey(recorded.path, platform)) return true;
  if (recorded.id) {
    if (target.id) return target.id === recorded.id;
    // Recorded directory exists on disk; a genuinely absent target cannot be it.
    return !target.gone;
  }
  if (!recorded.gone) return true;
  // A missing user folder may have been renamed to target. Only absent engine-owned
  // trees under this daemon's real runtime namespace can be ruled out on another path.
  if (!ownedRuntimeSubpath(recorded.path, runtimeRoot, platform)) return true;
  if (platform === "win32") {
    const ambiguous = (segments?: readonly string[]) =>
      segments?.some((segment) => segment.includes("~")) === true;
    if (ambiguous(recorded.missingTail) || ambiguous(target.missingTail)) return true;
  }
  return false;
}

function inspectCached(
  folder: string,
  signal: AbortSignal | undefined,
  cache?: WindowsTicketScanCache,
): Promise<InspectedWindowsFolder | null> {
  if (cache?.folders.has(folder)) return cache.folders.get(folder)!;
  const reading = inspectWindowsFolder(folder, signal).catch((error: unknown) => {
    if (signal?.aborted) throw error;
    return null;
  });
  cache?.folders.set(folder, reading);
  return reading;
}

function resolveRuntimeRoot(
  raw: string,
  signal: AbortSignal | undefined,
  cache?: WindowsTicketScanCache,
): Promise<string | undefined> {
  const read = async (): Promise<string | undefined> => {
    const info = await inspectCached(raw, signal, cache);
    if (!info || (!info.id && !info.gone)) return undefined;
    if (process.platform === "win32" && info.missingTail?.some((segment) => segment.includes("~")))
      return undefined;
    return info.path;
  };
  if (!cache) return read();
  cache.runtimeRoot ??= read();
  return cache.runtimeRoot;
}

/** One shared check for reuse (`checkWindowsTickets`) and startup custody recovery
 * (`orphan-sweeper.ts`). True means a pending ticket outside `active` may still
 * touch `folder` (or ownership/identity cannot be proven). */
export async function windowsTicketsBlockFolder(
  context: WindowsTicketScopeContext,
  folder: string,
  signal?: AbortSignal,
  cache?: WindowsTicketScanCache,
): Promise<boolean> {
  if (signal?.aborted) throw signal.reason;
  const readPending = () => pendingWindowsJobs(context.directory).catch(() => null);
  const refreshPending = async (): Promise<Set<string> | null> => {
    if (cache) {
      if (cache.pendingRefreshed) return cache.pending ?? null;
      cache.pendingRefreshed = true;
      cache.pending = await readPending();
      return cache.pending;
    }
    return readPending();
  };
  const pending = cache && cache.pending !== undefined ? cache.pending : await readPending();
  if (cache && cache.pending === undefined) cache.pending = pending;
  if (!pending) return true;
  const outside = [...pending].filter((marker) => !context.active.has(marker));
  if (outside.length === 0) return false;
  const target = await inspectCached(folder, signal, cache);
  if (!target) return true;
  const runtimeRoot = await resolveRuntimeRoot(
    context.runtimeRoot ?? userConfigDir(),
    signal,
    cache,
  );
  const entries = cache?.byMarker ?? new Map(context.entries().map((row) => [row.marker, row]));
  if (cache) cache.byMarker = entries;
  for (const marker of outside) {
    if (signal?.aborted) throw signal.reason;
    const previous = entries.get(marker);
    if (!previous?.folders?.length) {
      // Directory reads are asynchronous. A live scope may have removed its
      // ticket AND left active while our listing was in flight. Bound refresh
      // to once per startup sweep cache; live reuse (no cache) always refreshes.
      const refreshed = await refreshPending();
      if (!refreshed || refreshed.has(marker)) return true;
      continue;
    }
    for (const other of previous.folders) {
      const recorded = await inspectCached(other, signal, cache);
      if (!recorded || windowsFoldersMayOverlap(target, recorded, process.platform, runtimeRoot))
        return true;
    }
  }
  return false;
}

/** No PID is a safe signal target here. A lost helper is not cleanup.
 * Only startup can archive a ticket from a proven earlier boot. */
export async function checkWindowsTickets(
  directory: string,
  folder: string,
  signal: AbortSignal,
  entries: readonly RunScopeEntry[],
  active: ReadonlySet<string>,
): Promise<UnclearedRun[]> {
  if (
    await windowsTicketsBlockFolder({ directory, entries: () => entries, active }, folder, signal)
  ) {
    throw Object.assign(
      new Error("No agent started: an earlier Windows Job may still write to this workspace."),
      {
        status: 409,
        code: "workspace_still_in_use",
        retryable: true,
        requiredActions: [
          "Retry after cleanup. After a full Windows restart, start the daemon again. Verify termination independently before manually archiving any remaining ticket with the daemon stopped.",
        ],
        context: { folder, processes: [], omitted: 0 },
      },
    );
  }
  return [];
}

/** Windows Job scope bookkeeping owned by DaemonRunScopeIndex: keeps active markers
 * until settlement finishes, records placed terminal Jobs, and shares one folder rule. */
export class WindowsJobScopeBridge {
  private readonly active = new Set<string>();
  private boot?: string;
  private readonly terminal: TerminalJobRegistrar;

  constructor(
    readonly directory: string,
    private readonly deps: {
      load: () => RunScopeEntry[];
      remove: (marker: string) => void;
      own: (entry: RunScopeEntry) => RunScopeEntry;
      owner: () => Promise<RunScopeEntry["owner"]>;
      now: () => string;
      publish: (what: string) => Promise<boolean>;
      log: (message: string) => void;
    },
  ) {
    this.terminal = {
      open: async (marker, folders) => {
        const owner = await deps.owner();
        const normalized = [
          ...new Set(folders.map((f) => (f.split(/[\\/]/).includes("..") ? f : resolve(f)))),
        ];
        const entry = deps.own({
          marker,
          run_id: `terminal-job:${marker.slice(-8)}`,
          owner,
          state: "open",
          opened_at: deps.now(),
          scope_start: null,
          root_groups: [],
          captured: [],
          folders: normalized,
        });
        deps.load().push(entry);
        if (!(await deps.publish(`terminal job ${entry.run_id}`))) {
          deps.remove(marker);
          throw new Error("Could not record Windows Job cleanup folders before launch");
        }
      },
      finish: async (marker, settled) => {
        if (settled) {
          deps.remove(marker);
          await deps.publish(`retire terminal job ${marker}`);
          return;
        }
        const entry = deps.load().find((item) => item.marker === marker);
        if (entry) {
          entry.state = "unresolved";
          deps.log(`Windows Job termination not confirmed for ${entry.run_id}`);
          await deps.publish(`unresolved terminal job ${marker}`);
        }
      },
    };
  }

  async open(marker: string): Promise<void> {
    await openWindowsJobs(marker, this.directory, this.active, this.boot, this.terminal, (reason) =>
      this.deps.log(`Windows Job supervision: ${reason}`),
    );
    this.active.add(marker);
  }

  async abortOpen(marker: string): Promise<void> {
    if (!this.active.has(marker)) return;
    try {
      await settleWindowsJobs(marker, 0);
    } finally {
      this.active.delete(marker);
    }
  }

  async settle(marker: string, deadlineMs: number): Promise<{ empty: boolean; pruned: boolean }> {
    if (!this.active.has(marker)) return { empty: true, pruned: false };
    let pruned = false;
    try {
      const empty = await settleWindowsJobs(marker, deadlineMs, () => {
        pruned = true;
      });
      return { empty, pruned };
    } finally {
      this.active.delete(marker);
    }
  }

  async recover(log: (message: string) => void): Promise<void> {
    this.boot = await recoverWindowsJobs(this.directory, log);
  }

  async pendingOutsideActive(): Promise<boolean> {
    try {
      const pending = await pendingWindowsJobs(this.directory);
      return [...pending].some((marker) => !this.active.has(marker));
    } catch {
      return true;
    }
  }

  async sweepCheck(): Promise<WindowsJobSweepCheck> {
    let cache = createWindowsTicketScanCache();
    const refreshPending = async () => {
      cache = createWindowsTicketScanCache();
      const pending = await pendingWindowsJobs(this.directory).catch(() => null);
      cache.pending = pending;
      return !pending || [...pending].some((marker) => !this.active.has(marker));
    };
    const context: WindowsTicketScopeContext = {
      directory: this.directory,
      entries: () => this.deps.load(),
      active: this.active,
    };
    return {
      pending: await refreshPending(),
      isBlocked: (folder) => windowsTicketsBlockFolder(context, folder, undefined, cache),
      refreshPending,
    };
  }

  recheck(folder: string, signal: AbortSignal): Promise<UnclearedRun[]> {
    return checkWindowsTickets(this.directory, folder, signal, this.deps.load(), this.active);
  }
}
