/**
 * Crash GC: a daemon crash leaves two kinds of debris behind — workspace
 * envelopes (private clone + scoped home WITH SEEDED CREDENTIALS) and
 * `claudexor-ro-*` read-only tmp homes. The sweep runs at daemon startup BEFORE
 * any new work is accepted, when none of this daemon's jobs can own an envelope
 * (running jobs were flipped to interrupted, queued jobs have not materialized
 * task ids); one of another process is recognized by its live owner.
 *
 * The verdicts belong there, and so does what an orphan left in the project. Its own
 * files do not: deleting the trees of twenty interrupted runs takes minutes, and
 * nothing adopts an envelope without retained custody. The orphan is marked released,
 * which no later start judges again, and its files are deleted after admission, one
 * envelope at a time; what a stop leaves of them the next start deletes.
 *
 * It walks Claudexor's own runtime namespaces and the one-shot store, never the
 * projects: startup waits for it, and a used install remembers thousands of
 * projects with nothing left in them. It looks for no refs there either: an attempt
 * runs in a private clone and leaves no branch in the user's repository. Each envelope
 * is disposed against the execution root its
 * owner record names (#503). One whose record names none (an engine older than
 * 5.1.0, or a crash before the record was written) is kept and disclosed: cleanup
 * never guesses a tree. Below
 * the config root, which may itself be a link, the sweep follows none: what a link
 * leads to may be another store's, so it stays.
 *
 * LIVE-OWNER GUARD: a live pid keeps the envelope even when the owner's start
 * time cannot be confirmed. A recycled pid can delay cleanup of the scoped
 * home until a later startup sees that pid gone.
 *
 * CONTINUATION CUSTODY: an envelope retained for `continueFrom` is never an
 * orphan — it is kept (route-scoped auth stripped again) until adoption or
 * discard; an envelope whose holder run died mid-attempt with changed files is
 * kept the same way (`host_restart`), so the interrupted run can be continued.
 */
import { existsSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath, { join } from "node:path";
import { mapBounded } from "@claudexor/core";
import {
  WorkspaceManager,
  absentPath,
  envelopePreparationVerdict,
  envelopeTreeChanged,
  hasVerifiedRetainedPointer,
  isReleasedEnvelope,
  processStartTime,
  readEnvelopeCustody,
  readEnvelopeCustodyStrict,
  readEnvelopeOwner,
  readEnvelopeRecoveryRecord,
  recoverOrphanCustody,
  removeReleasedEnvelope,
  withScopeMarker,
  worktreeRepository,
  type PreparationQuietRead,
  type PreparationCleanupRunner,
} from "@claudexor/workspace";
import {
  canonicalProjectRoot,
  oneShotRuntimeDir,
  ownedRuntimeNamespaceDir,
  userConfigDir,
} from "@claudexor/util";

const RO_HOME_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Concurrent reads while looking for namespaces that hold envelopes. */
const NAMESPACE_READS = 32;

/** Deletes the files of one released orphan; the answer says whether they are gone. */
export type OrphanRemoval = (signal: AbortSignal) => Promise<string>;

export interface OrphanSweep {
  /** What was kept, retained or refused, and why. */
  actions: string[];
  /** The released orphans, their files still on disk: admission need not wait for them. */
  orphans: OrphanRemoval[];
}

export interface WindowsJobSweepCheck {
  pending: boolean;
  /** Shared folder-disjointness rule: true when a pending ticket may touch `folder`. */
  isBlocked?: (folder: string) => Promise<boolean>;
  runComparison?: PreparationCleanupRunner;
}

// Archiving a Windows ticket permits a sweep, not necessarily recovery of
// every pointer. A recycled PID can still keep the only edited copy hidden.
let deferred: Set<string> | undefined;
let inventoryIncomplete = false;

/** Hold a run whose unfinished copy could not be checked or retained before restart,
 * so Continue refuses with 409 instead of silently starting on a fresh copy. */
export function holdUnrecoveredRun(runId: string): void {
  deferred ??= new Set();
  deferred.add(runId);
}

export function assertRecoveryReady(runId: string): void {
  if (!deferred || (!inventoryIncomplete && !deferred.has(runId))) return;
  throw Object.assign(new Error("Workspace recovery incomplete; check startup logs and restart"), {
    code: "workspace_still_in_use",
    status: 409,
    retryable: true,
    context: { predecessor: runId, processes: [], omitted: 0 },
    requiredActions: [
      "Resolve any Job, owner or inventory hold, restart the daemon and retry Continue.",
    ],
  });
}

/** `quiet`: the release criterion of an unfinished preparation (with the scope index). */
export async function sweepOrphanWorkspaces(
  quiet?: PreparationQuietRead,
  pendingJobs?: boolean | WindowsJobSweepCheck,
): Promise<OrphanSweep> {
  const pending = typeof pendingJobs === "boolean" ? pendingJobs : pendingJobs?.pending;
  const isBlocked = typeof pendingJobs === "object" ? pendingJobs.isBlocked : undefined;
  deferred = pending === undefined ? undefined : new Set();
  inventoryIncomplete = pending !== undefined;
  const sweep: OrphanSweep = { actions: [], orphans: [] };
  const { actions } = sweep;
  const gaps: string[] = [];
  const inventory: Inventory = {
    gaps,
    holds: deferred,
    only: !!pending,
    isBlocked,
    runComparison: typeof pendingJobs === "object" ? pendingJobs.runComparison : undefined,
  };
  for (const runtime of await occupiedNamespaces(gaps)) {
    // Before anything is read through it.
    const link = namespaceLink(runtime, "workspaces");
    if (link) gaps.push(`kept namespace ${runtime}: ${link}`);
    else await sweepEnvelopeNamespace(runtime, sweep, inventory, quiet);
  }
  // Explicitly ephemeral runs keep their envelopes in the one-shot namespace (#503).
  // Like retention, this never follows a linked store: it may hold another one's envelopes.
  const oneShot = oneShotRuntimeDir();
  const linked = [oneShot, join(oneShot, "workspaces")].find(presentButNotPlainDirectory);
  if (linked) gaps.push(`kept namespace ${linked}: not a plain directory`);
  else await sweepEnvelopeNamespace(oneShot, sweep, inventory, quiet);
  inventoryIncomplete = pending !== undefined && gaps.length > 0;
  for (const gap of gaps) actions.push(gap);
  if (!pending) actions.push(...sweepReadOnlyHomes());
  return sweep;
}

/**
 * The runtime namespaces that hold envelopes, found in Claudexor's own store. The
 * store lists every one, whoever registered its root; the command history lists
 * every project ever used, nearly all of them with nothing left to sweep, and
 * admission waits for this pass.
 */
async function occupiedNamespaces(actions: string[]): Promise<string[]> {
  const projects = join(userConfigDir(), "projects");
  if (presentButNotPlainDirectory(projects)) {
    actions.push(`kept namespace ${projects}: not a plain directory`);
    return [];
  }
  const entries = await readdir(projects, { withFileTypes: true }).catch((error: unknown) => {
    if (!absentPath(error)) actions.push(`kept namespaces under ${projects}: ${messageOf(error)}`);
    return [];
  });
  const occupied = await mapBounded(entries, NAMESPACE_READS, async (entry) => {
    const runtime = join(projects, entry.name);
    if (entry.isSymbolicLink()) return runtime;
    // One that cannot be read counts as occupied: the link check then names the reason.
    return lstat(join(runtime, "workspaces")).then(
      () => runtime,
      (error: unknown) => (absentPath(error) ? null : runtime),
    );
  });
  return occupied.filter((runtime) => runtime !== null);
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The refusal to walk these segments of a namespace: a link below the config root.
 * Only a check: every path stays as recorded, so a linked config root keeps its spelling. */
function namespaceLink(runtime: string, ...segments: string[]): string | null {
  try {
    ownedRuntimeNamespaceDir(runtime, ...segments);
    return null;
  } catch (error) {
    return messageOf(error);
  }
}

/** The namespace and segments of a path below `projects`, or null for one outside it
 * (on Windows a path on another drive has no relative form and stays absolute). */
export function storeSegments(projects: string, root: string, path = nodePath): string[] | null {
  const below = path.relative(projects, root);
  if (!below || path.isAbsolute(below)) return null;
  const segments = below.split(path.sep);
  return segments[0] === ".." ? null : segments;
}

/** The link an execution root inside the store (a thread tree) is reached through,
 * whichever spelling of a linked config root its record holds. */
function linkedStoreRoot(root: string): string | null {
  for (const config of [userConfigDir(), canonicalProjectRoot(userConfigDir())]) {
    const [namespace, ...segments] = storeSegments(join(config, "projects"), root) ?? [];
    if (namespace) return namespaceLink(join(userConfigDir(), "projects", namespace), ...segments);
  }
  return null;
}

function presentButNotPlainDirectory(path: string): boolean {
  try {
    return !lstatSync(path).isDirectory();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

interface Inventory extends Pick<WindowsJobSweepCheck, "isBlocked" | "runComparison"> {
  gaps: string[];
  holds: Set<string> | undefined;
  only: boolean;
}

function holdUnrecovered(base: string, { holds, gaps }: Inventory): void {
  if (!holds) return;
  try {
    const custody = readEnvelopeCustodyStrict(base);
    if (custody && custody.continuation_eligible !== false) holds.add(custody.holder_run_id);
  } catch (error) {
    gaps.push(`cannot inventory envelope ${base}: ${messageOf(error)}`);
  }
}

/** Envelopes of one engine runtime namespace. */
async function sweepEnvelopeNamespace(
  runtimeRoot: string,
  { actions, orphans }: OrphanSweep,
  inventory: Inventory,
  quiet?: PreparationQuietRead,
): Promise<void> {
  const { gaps } = inventory;
  const workspacesDir = join(runtimeRoot, "workspaces");
  for (const taskId of listed(workspacesDir, gaps)) {
    const taskDir = join(workspacesDir, taskId);
    // Every path below this one is read, recovered or removed, so a link here would
    // carry all of that into whatever it reaches (#503). Checked before anything is.
    if (presentButNotPlainDirectory(taskDir)) {
      gaps.push(`kept envelope ${taskId} under ${runtimeRoot}: not a plain directory`);
      continue;
    }
    for (const attemptId of listed(taskDir, gaps)) {
      const base = join(taskDir, attemptId);
      if (presentButNotPlainDirectory(base)) {
        gaps.push(
          `kept envelope ${taskId}/${attemptId} under ${runtimeRoot}: not a plain directory`,
        );
        continue;
      }
      const hold = () => holdUnrecovered(base, inventory);
      const verdict = await sweepEnvelope(
        runtimeRoot,
        taskId,
        attemptId,
        hold,
        inventory,
        quiet,
      ).catch((error: unknown) => {
        hold();
        return `kept envelope ${taskId}/${attemptId} under ${runtimeRoot}: ${messageOf(error)}`;
      });
      if (typeof verdict === "string") actions.push(verdict);
      else if (verdict) orphans.push(verdict);
    }
  }
}

/** The entries of a directory; one that is there and cannot be read is named. */
function listed(dir: string, actions: string[]): string[] {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (!absentPath(error)) actions.push(`kept envelopes under ${dir}: ${messageOf(error)}`);
    return [];
  }
}

/** Keep or repair one envelope, saying which and why, or release it as an orphan.
 * Under pending Windows Jobs (`inventory.only`), global deletion protection stays on
 * (no orphan is released or removed), while envelopes provably disjoint from pending
 * tickets still recover their continuation custody pointers. */
async function sweepEnvelope(
  runtimeRoot: string,
  taskId: string,
  attemptId: string,
  hold: () => void,
  inventory: Inventory,
  quiet?: PreparationQuietRead,
): Promise<string | OrphanRemoval | null> {
  const base = join(runtimeRoot, "workspaces", taskId, attemptId);
  const removal = (under: string): OrphanRemoval => {
    const envelope = `orphan envelope ${taskId}/${attemptId} under ${under}`;
    return async (signal) =>
      (await removeReleasedEnvelope(base, signal))
        ? `disposed ${envelope}`
        : `left the rest of ${envelope} to the next start`;
  };
  if (isReleasedEnvelope(base)) return inventory.only ? null : removal(runtimeRoot);
  const recovery = readEnvelopeRecoveryRecord(base);
  const execRoot = recovery?.executionRoot ?? null;
  const kept = (reason: string): string => {
    hold();
    return `kept envelope ${taskId}/${attemptId} under ${execRoot ?? runtimeRoot}: ${reason}`;
  };
  // A tree behind a link may be another store's: never resolve it for ticket matching.
  const link = execRoot && linkedStoreRoot(execRoot);
  if (link) return kept(link);
  if (inventory.only) {
    if (!inventory.isBlocked) {
      hold();
      return null;
    }
    const custody = readEnvelopeCustodyStrict(base);
    if (!custody) return null;
    if (await inventory.isBlocked(custody.envelope.worktree_path))
      return kept("pending Windows Job may still write to this workspace");
  }
  // LIVE-OWNER GUARD: an envelope created by a still-running process
  // (in-process CLI run, MCP/ACP serve, another daemon) is NOT an orphan.
  // The startup premise "nothing can own an envelope" only covers
  // daemon-tracked jobs; owner.json (pid + start time)
  // covers everyone else. Fail-safe: a live-looking owner means KEEP.
  const owner = liveOwnerReason(base);
  if (owner) {
    // With no conflicting tickets, an unconfirmed (e.g. recycled) PID
    // still protects the envelope from disposal, but does not block Continue
    // when valid retained custody and its matching run pointer are ALREADY
    // proven on disk and neither a linked root nor pending preparation exists.
    const alreadyRecovered =
      !owner.confirmed && !owner.preparationPending && verifiedRetainedPointer(base);
    if (!alreadyRecovered) hold();
    return `kept envelope ${taskId}/${attemptId} under ${execRoot ?? runtimeRoot}: ${owner.reason}`;
  }
  // An unfinished preparation (owner.json `preparing`) is read before any
  // change: while what its stop left may still run, the base stays (r10 C),
  // and where no read can prove its end only an operator's confirmation frees it.
  const preparation = await envelopePreparationVerdict(base, quiet);
  if (preparation.status === "held")
    return kept(
      `its stopped preparation may still run (${preparation.reasons.join("; ")})${preparation.operatorMayConfirm ? "; 'claudexor gc preparations' shows it, and releases it once you confirm its processes ended" : ""}`,
    );
  // A private clone or directory copy left no worktree registration in the project.
  const selfContained =
    (recovery?.workspaceKind === "directory" && recovery.workspaceMode === "isolated") ||
    existsSync(join(base, "private-clone-v1"));
  // Windows supplies a Job inventory even when it has no pending tickets.
  const legacyWindows =
    inventory.holds !== undefined && !selfContained && recovery?.workspaceMode !== "in_place";
  const held = await recoverOrphanCustody(base, (envelope) =>
    compareOrphanTree(envelope, inventory, legacyWindows),
  );
  if (held) {
    // A capture-refused source is kept for inspection only, not continuation.
    const purpose =
      readEnvelopeCustody(base)?.continuation_eligible === false
        ? "for inspection"
        : "for continueFrom";
    return `${held === "kept" ? "kept retained" : "retained interrupted"} envelope ${taskId}/${attemptId} under ${execRoot ?? runtimeRoot} ${purpose}`;
  }
  if (inventory.only)
    return `kept envelope ${taskId}/${attemptId} under ${execRoot ?? runtimeRoot}: deferred while Windows Job cleanup is pending`;
  if (!execRoot) return kept("no execution root");
  // Legacy Git removes the actual working tree before its Job could settle.
  if (legacyWindows)
    return `kept envelope ${taskId}/${attemptId} under ${execRoot}: legacy linked worktree needs manual cleanup on Windows`;
  // An in-place envelope, a live directory's included, may still own a folder in a missing
  // root, which may be a disk that is away. A private clone or a directory copy left nothing
  // there, and a one-shot run's root was temporary from the start.
  if (!selfContained && runtimeRoot !== oneShotRuntimeDir() && !existsSync(execRoot))
    return kept("execution root is not there");
  const manager = new WorkspaceManager(execRoot, { runtimeRoot });
  if (selfContained || recovery?.workspaceMode === "in_place") {
    manager.releaseOrphan(taskId, attemptId);
    return removal(execRoot);
  }
  // An engine without private clones registered a worktree and a branch in the project.
  await manager.disposeOrphan(taskId, attemptId);
  return `disposed orphan envelope ${taskId}/${attemptId} under ${execRoot}`;
}

async function compareOrphanTree(
  envelope: Parameters<typeof envelopeTreeChanged>[0],
  { isBlocked, runComparison }: Inventory,
  legacyWindows: boolean,
): Promise<boolean | null> {
  const tree = envelope.worktree_path;
  const folders = [tree];
  if (legacyWindows) {
    const found = lstatSync(tree, { throwIfNoEntry: false });
    if (!found) return null;
    if (!found.isDirectory())
      throw new Error("its legacy linked worktree is not a plain directory");
    if (!runComparison)
      throw new Error("no Windows Job scope for legacy linked worktree comparison");
    const repository = worktreeRepository(tree);
    if (!repository) throw new Error("cannot locate the repository of its legacy linked worktree");
    // A linked tree shares Git state with its repository, even when the working
    // directories are disjoint. The pending check already covered the tree above.
    for (const folder of new Set([envelope.repo_root, repository])) {
      if (await isBlocked?.(folder))
        throw new Error("pending Windows Job may still write to its legacy worktree repository");
      folders.push(folder);
    }
  }
  if (!runComparison) return envelopeTreeChanged(envelope);
  let changed: boolean | null = null;
  await runComparison(async (marker) => {
    if (legacyWindows && !marker)
      throw new Error("no Windows Job scope for legacy linked worktree comparison");
    changed = await envelopeTreeChanged(
      envelope,
      legacyWindows && marker ? withScopeMarker(undefined, marker) : undefined,
    );
  }, folders);
  return changed;
}

function verifiedRetainedPointer(base: string): boolean {
  try {
    return hasVerifiedRetainedPointer(base);
  } catch {
    return false;
  }
}

/** A clock jump can age even the newest edit. Missing or different `ps` text
 * (locale, time zone) cannot establish that a live pid was recycled either. */
function liveOwnerReason(
  base: string,
): { reason: string; confirmed: boolean; preparationPending: boolean } | null {
  const owner = readEnvelopeOwner(base);
  const pid = owner?.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM also means the process exists.
    if ((error as NodeJS.ErrnoException)?.code !== "EPERM") return null;
  }
  const confirmed = typeof owner?.started === "string" && processStartTime(pid) === owner.started;
  const preparationPending =
    owner?.preparation?.preparing === true || owner?.preparation?.held !== undefined;
  return {
    confirmed,
    preparationPending,
    reason: confirmed
      ? `live owner pid ${pid}`
      : `possible live owner pid ${pid} (start time unconfirmed)`,
  };
}

/** Read-only scoped homes and verify worktree dirs leak on crash; ro homes can hold injected API-route material. */
function sweepReadOnlyHomes(): string[] {
  const actions: string[] = [];
  const tmp = tmpdir();
  for (const entry of safeReaddir(tmp)) {
    if (!entry.startsWith("claudexor-ro-") && !entry.startsWith("claudexor-verify-")) continue;
    const full = join(tmp, entry);
    try {
      if (Date.now() - statSync(full).mtimeMs < RO_HOME_MAX_AGE_MS) continue;
      rmSync(full, { recursive: true, force: true });
      actions.push(`deleted stale tmp dir ${entry}`);
    } catch {
      /* best-effort */
    }
  }
  return actions;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
