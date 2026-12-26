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
 * LIVE-OWNER GUARD: envelopes carry owner.json (pid + kernel start time);
 * a live owner's envelopes survive the sweep. When the start times do not
 * match or one is unavailable (ps-less/sandboxed env, legacy marker), a live
 * pid keeps the envelope only while its working dirs are FRESH (24h window over
 * the newest of base/tree/home/owner.json mtimes); two that differ also need a record
 * of this boot —
 * a declared tradeoff: brief proof-less windows never kill in-flight work,
 * while a recycled pid cannot pin a seeded-credential home forever.
 *
 * CONTINUATION CUSTODY: an envelope retained for `continueFrom` is never an
 * orphan — it is kept (route-scoped auth stripped again) until adoption or
 * discard; an envelope whose holder run died mid-attempt with changed files is
 * kept the same way (`host_restart`), so the interrupted run can be continued.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import nodePath, { join } from "node:path";
import { mapBounded } from "@claudexor/core";
import {
  WorkspaceManager,
  absentPath,
  envelopePreparationVerdict,
  isReleasedEnvelope,
  processStartTime,
  readEnvelopeCustody,
  readEnvelopeRecoveryRecord,
  recoverOrphanCustody,
  removeReleasedEnvelope,
  type PreparationQuietRead,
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

/** `quiet`: the release criterion of an unfinished preparation (with the scope index). */
export async function sweepOrphanWorkspaces(quiet?: PreparationQuietRead): Promise<OrphanSweep> {
  const sweep: OrphanSweep = { actions: [], orphans: [] };
  const { actions } = sweep;
  for (const runtime of await occupiedNamespaces(actions)) {
    // Before anything is read through it.
    const link = namespaceLink(runtime, "workspaces");
    if (link) actions.push(`kept namespace ${runtime}: ${link}`);
    else await sweepEnvelopeNamespace(runtime, sweep, quiet);
  }
  // Explicitly ephemeral runs keep their envelopes in the one-shot namespace (#503).
  // Like retention, this never follows a linked store: it may hold another one's envelopes.
  const oneShot = oneShotRuntimeDir();
  const linked = [oneShot, join(oneShot, "workspaces")].find(presentButNotPlainDirectory);
  if (linked) actions.push(`kept namespace ${linked}: not a plain directory`);
  else await sweepEnvelopeNamespace(oneShot, sweep, quiet);
  actions.push(...sweepReadOnlyHomes());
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

/** Envelopes of one engine runtime namespace. */
async function sweepEnvelopeNamespace(
  runtimeRoot: string,
  { actions, orphans }: OrphanSweep,
  quiet?: PreparationQuietRead,
): Promise<void> {
  const workspacesDir = join(runtimeRoot, "workspaces");
  for (const taskId of listed(workspacesDir, actions)) {
    const taskDir = join(workspacesDir, taskId);
    // Every path below this one is read, recovered or removed, so a link here would
    // carry all of that into whatever it reaches (#503). Checked before anything is.
    if (presentButNotPlainDirectory(taskDir)) {
      actions.push(`kept envelope ${taskId} under ${runtimeRoot}: not a plain directory`);
      continue;
    }
    for (const attemptId of listed(taskDir, actions)) {
      // One envelope that cannot be read or repaired stays, and stops no other.
      const verdict = await sweepEnvelope(runtimeRoot, taskId, attemptId, quiet).catch(
        (error: unknown) =>
          `kept envelope ${taskId}/${attemptId} under ${runtimeRoot}: ${messageOf(error)}`,
      );
      if (typeof verdict === "string") actions.push(verdict);
      else orphans.push(verdict);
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

/** Keep or repair one envelope, saying which and why, or release it as an orphan. */
async function sweepEnvelope(
  runtimeRoot: string,
  taskId: string,
  attemptId: string,
  quiet?: PreparationQuietRead,
): Promise<string | OrphanRemoval> {
  const base = join(runtimeRoot, "workspaces", taskId, attemptId);
  if (presentButNotPlainDirectory(base))
    return `kept envelope ${taskId}/${attemptId} under ${runtimeRoot}: not a plain directory`;
  const removal = (under: string): OrphanRemoval => {
    const envelope = `orphan envelope ${taskId}/${attemptId} under ${under}`;
    return async (signal) =>
      (await removeReleasedEnvelope(base, signal))
        ? `disposed ${envelope}`
        : `left the rest of ${envelope} to the next start`;
  };
  if (isReleasedEnvelope(base)) return removal(runtimeRoot);
  const recovery = readEnvelopeRecoveryRecord(base);
  const execRoot = recovery?.executionRoot ?? null;
  const kept = (reason: string): string =>
    `kept envelope ${taskId}/${attemptId} under ${execRoot ?? runtimeRoot}: ${reason}`;
  // LIVE-OWNER GUARD: an envelope created by a still-running process
  // (in-process CLI run, MCP/ACP serve, another daemon) is NOT an orphan.
  // The startup premise "nothing can own an envelope" only covers
  // daemon-tracked jobs; owner.json (pid + command, recycling-guarded)
  // covers everyone else. Fail-safe: a live-looking owner means KEEP.
  const owner = envelopeOwner(base);
  if (owner) return kept(`live owner pid ${owner}`);
  // A tree behind a link may be another store's: nothing of it is recovered or removed.
  const link = execRoot && linkedStoreRoot(execRoot);
  if (link) return kept(link);
  // An unfinished preparation (owner.json `preparing`) is read before any
  // change: while what its stop left may still run, the base stays (r10 C),
  // and where no read can prove its end only an operator's confirmation frees it.
  const preparation = await envelopePreparationVerdict(base, quiet);
  if (preparation.status === "held")
    return kept(
      `its stopped preparation may still run (${preparation.reasons.join("; ")})${preparation.operatorMayConfirm ? "; 'claudexor gc preparations' shows it, and releases it once you confirm its processes ended" : ""}`,
    );
  const held = await recoverOrphanCustody(base);
  if (held) {
    // A capture-refused source is kept for inspection only, not continuation.
    const purpose =
      readEnvelopeCustody(base)?.continuation_eligible === false
        ? "for inspection"
        : "for continueFrom";
    return `${held === "kept" ? "kept retained" : "retained interrupted"} envelope ${taskId}/${attemptId} under ${execRoot ?? runtimeRoot} ${purpose}`;
  }
  if (!execRoot) return kept("no execution root");
  // An in-place envelope, a live directory's included, may still own a folder in a missing
  // root, which may be a disk that is away. A private clone or a directory copy left nothing
  // there, and a one-shot run's root was temporary from the start.
  const selfContained =
    (recovery?.workspaceKind === "directory" && recovery.workspaceMode === "isolated") ||
    existsSync(join(base, "private-clone-v1"));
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

/** How long an envelope may be KEPT on live-pid evidence alone when
 * the start times do not match or one is unavailable. Bounds scoped
 * auth/scratch retention: a recycled pid cannot pin a route-scoped home forever. */
const OWNERLESS_PROOF_KEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The live owner pid recorded in the envelope's owner.json, or null when the
 * marker is missing or the pid is dead. A live pid whose kernel start time is
 * the recorded one owns it (command names/titles mutate, start times never do).
 * FAIL-SAFE, bounded: when the two do not match or one is unavailable (`ps`
 * missing/sandboxed, legacy marker), a LIVE pid keeps the envelope only while it
 * is FRESH — in-flight work survives, but a recycled pid cannot retain
 * route-scoped homes indefinitely. Different texts are not proof of recycling:
 * `ps` prints them in its reader's language and time zone. A pid alive under another uid (EPERM) counts as alive. */
function envelopeOwner(envelopeBase: string): number | null {
  try {
    const raw = JSON.parse(readFileSync(join(envelopeBase, "owner.json"), "utf8")) as {
      pid?: unknown;
      started?: unknown;
    };
    if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0) return null;
    let alive = false;
    try {
      process.kill(raw.pid, 0);
      alive = true;
    } catch (err) {
      // EPERM = the pid EXISTS but belongs to another security boundary —
      // that is a live process, not a dead one.
      alive = (err as NodeJS.ErrnoException)?.code === "EPERM";
    }
    if (!alive) return null;
    const recorded = typeof raw.started === "string" ? raw.started : null;
    const live = processStartTime(raw.pid);
    if (recorded !== null && live === recorded) return raw.pid;
    // Pids start over with the machine: no process outlives the boot its record predates.
    // Only beside two start times that differ. Alone it proves nothing: the boot time is
    // reckoned from the clock, which may have been set forward since the record was written.
    const bootedAt = Date.now() - os.uptime() * 1000;
    const written = safeMtime(join(envelopeBase, "owner.json"));
    if (recorded !== null && live !== null && written > 0 && written < bootedAt) return null;
    // Not proven the same process: bounded keep on freshness. Freshness is
    // the NEWEST mtime across the envelope base, owner.json, and a BOUNDED
    // recursive walk of the working dirs — editing an EXISTING file bumps
    // only the file's mtime, not its parent directory's, so directory stats
    // alone would sweep a live owner that edits in place. A live long-running
    // owner keeps extending its own window; a recycled pid cannot pin a
    // route-scoped home forever.
    const newestMtime = Math.max(
      safeMtime(envelopeBase),
      written,
      newestMtimeUnder(join(envelopeBase, "tree")),
      newestMtimeUnder(join(envelopeBase, "home")),
    );
    return Date.now() - newestMtime < OWNERLESS_PROOF_KEEP_MAX_AGE_MS ? raw.pid : null;
  } catch {
    return null;
  }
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

function safeMtime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** Newest mtime under a dir via a BOUNDED walk (freshness evidence, not an
 * exhaustive index): caps visited entries so a huge worktree cannot stall the
 * startup sweep; the newest-first ordering is not needed — any fresh entry
 * proves liveness. */
function newestMtimeUnder(root: string, maxEntries = 512): number {
  let newest = safeMtime(root);
  let visited = 0;
  const stack = [root];
  while (stack.length > 0 && visited < maxEntries) {
    const dir = stack.pop()!;
    for (const entry of safeReaddir(dir)) {
      if (visited >= maxEntries) break;
      visited += 1;
      const full = join(dir, entry);
      try {
        const st = statSync(full);
        if (st.mtimeMs > newest) newest = st.mtimeMs;
        if (st.isDirectory()) stack.push(full);
      } catch {
        /* raced deletion — skip */
      }
    }
  }
  return newest;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
