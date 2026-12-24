/**
 * Crash GC: a daemon crash leaves two kinds of debris behind — workspace
 * envelopes (private clone + scoped home WITH SEEDED CREDENTIALS) and
 * `claudexor-ro-*` read-only tmp homes. The sweep runs at daemon startup BEFORE
 * any new work is accepted, when none of this daemon's jobs can own an envelope
 * (running jobs were flipped to interrupted, queued jobs have not materialized
 * task ids); one of another process is recognized by its live owner.
 *
 * It walks Claudexor's own runtime namespaces and the one-shot store, never the
 * projects: startup waits for it, and a used install remembers thousands of
 * projects with nothing left in them. It starts no Git in a project and deletes no
 * ref there: attempts and verifications have private clones, so neither leaves a
 * branch in the user's repository. Each envelope is disposed against the execution root its
 * owner record names (#503); a legacy record belongs to its namespace's own root,
 * and an envelope with neither is kept: cleanup never moves to another tree. Below
 * the config root, which may itself be a link, the sweep follows none: what a link
 * leads to may be another store's, so it stays.
 *
 * LIVE-OWNER GUARD: envelopes carry owner.json (pid + kernel start time);
 * a live owner's envelopes survive the sweep. When start-time recycling
 * proof is unavailable on either side (ps-less/sandboxed env, legacy
 * marker), a live pid keeps the envelope only while its working dirs are
 * FRESH (24h window over the newest of base/tree/home/owner.json mtimes) —
 * a declared tradeoff: brief proof-less windows never kill in-flight work,
 * while a recycled pid cannot pin a seeded-credential home forever.
 *
 * CONTINUATION CUSTODY: an envelope retained for `continueFrom` is never an
 * orphan — it is kept (route-scoped auth stripped again) until adoption or
 * discard; an envelope whose holder run died mid-attempt with changed files is
 * kept the same way (`host_restart`), so the interrupted run can be continued.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { mapBounded } from "@claudexor/core";
import {
  WorkspaceManager,
  envelopePreparationVerdict,
  processStartTime,
  readEnvelopeCustody,
  readEnvelopeRecoveryRecord,
  recoverOrphanCustody,
  type PreparationQuietRead,
} from "@claudexor/workspace";
import {
  oneShotRuntimeDir,
  ownedRuntimeNamespaceDir,
  projectRuntimeDir,
  userConfigDir,
} from "@claudexor/util";

const RO_HOME_MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface SweepInput {
  /** Roots the command history recorded. Read only when a record that names no
   * execution root is found: its namespace's own root is then looked up here. */
  knownProjectRoots: () => readonly string[];
  /** Caller-owned execution roots recorded by delegated commands (same lookup). */
  knownExecutionRoots?: () => readonly string[];
  /** The release criterion of an unfinished preparation (with the scope index). */
  quiet?: PreparationQuietRead;
}

/** Concurrent directory reads while looking for namespaces that hold envelopes. */
const NAMESPACE_READS = 32;

export async function sweepOrphanWorkspaces(input: SweepInput): Promise<string[]> {
  const actions: string[] = [];
  const rootOf = recordedRootLookup(input);
  for (const runtime of await occupiedNamespaces(actions))
    actions.push(...(await sweepEnvelopeNamespace(runtime, () => rootOf(runtime), input.quiet)));
  // Explicitly ephemeral runs keep their envelopes in the one-shot namespace (#503).
  // Like retention, this never follows a linked store: it may hold another one's envelopes.
  const oneShot = oneShotRuntimeDir();
  const linked = [oneShot, join(oneShot, "workspaces")].find(presentButNotPlainDirectory);
  if (linked) actions.push(`kept namespace ${linked}: not a plain directory`);
  else actions.push(...(await sweepEnvelopeNamespace(oneShot, () => null, input.quiet)));
  actions.push(...sweepReadOnlyHomes());
  return actions;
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
  const names = await readdir(projects).catch(() => [] as string[]);
  const occupied = await mapBounded(names, NAMESPACE_READS, async (name) => {
    const entries = await readdir(join(projects, name, "workspaces")).catch(() => []);
    return entries.length > 0 ? join(projects, name) : null;
  });
  return occupied.filter((runtime): runtime is string => {
    if (runtime === null) return false;
    const link = namespaceLink(runtime, "workspaces");
    if (link) actions.push(`kept namespace ${runtime}: ${link}`);
    return !link;
  });
}

/** The refusal to walk these segments of a namespace: a link below the config root.
 * Only a check: every path stays as recorded, so a linked config root keeps its spelling. */
function namespaceLink(runtime: string, ...segments: string[]): string | null {
  try {
    ownedRuntimeNamespaceDir(runtime, ...segments);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The link an execution root inside the store (a thread tree) is reached through. */
function linkedStoreRoot(root: string): string | null {
  const [namespace, ...segments] = relative(join(userConfigDir(), "projects"), root).split(sep);
  if (!namespace || namespace === ".." || isAbsolute(namespace)) return null;
  return namespaceLink(join(userConfigDir(), "projects", namespace), ...segments);
}

/** Namespace to root through the recorded roots; the history is read at most once. */
function recordedRootLookup(input: SweepInput): (runtime: string) => string | null {
  let byRuntime: Map<string, string> | null = null;
  return (runtime) => {
    byRuntime ??= new Map(
      [
        ...knownProjectRoots(input.knownExecutionRoots ?? (() => [])),
        ...knownProjectRoots(input.knownProjectRoots),
      ].map((root) => [projectRuntimeDir(root), root]),
    );
    return byRuntime.get(runtime) ?? null;
  };
}

function presentButNotPlainDirectory(path: string): boolean {
  try {
    return !lstatSync(path).isDirectory();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** Project roots this daemon has ever run against (command journal scope roots).
 *
 * STRICTLY READ-ONLY: crash-GC runs inside the two-stage startup BETWEEN the
 * read-only preparation and the prepared activation, so this scan must never
 * create or open-for-write anything under the journal tree. (Opening a writer
 * here used to create journal.bin on a clean root, which failed activation's
 * revalidation and trapped every FRESH root on the recovery plane.) The roots
 * come from the prepared in-memory command projection, so the journal file is
 * not read a second time; an unreadable projection means no sweep. */
function knownProjectRoots(read: () => readonly string[]): string[] {
  try {
    return [...new Set(read().filter((root) => existsSync(root)))];
  } catch {
    return [];
  }
}

/** Envelopes of one engine runtime namespace; `legacyRoot` finds the tree a record
 * without `execution_root` was created for (null: none can be assumed). */
async function sweepEnvelopeNamespace(
  runtimeRoot: string,
  legacyRoot: () => string | null,
  quiet?: PreparationQuietRead,
): Promise<string[]> {
  const actions: string[] = [];
  const workspacesDir = join(runtimeRoot, "workspaces");
  if (!existsSync(workspacesDir)) return actions;
  for (const taskId of safeReaddir(workspacesDir)) {
    const taskDir = join(workspacesDir, taskId);
    // Every path below this one is read, recovered or removed, so a link here would
    // carry all of that into whatever it reaches (#503). Checked before anything is.
    if (presentButNotPlainDirectory(taskDir)) {
      actions.push(`kept envelope ${taskId} under ${runtimeRoot}: not a plain directory`);
      continue;
    }
    for (const attemptId of safeReaddir(taskDir)) {
      if (presentButNotPlainDirectory(join(taskDir, attemptId))) {
        actions.push(
          `kept envelope ${taskId}/${attemptId} under ${runtimeRoot}: not a plain directory`,
        );
        continue;
      }
      const execRoot =
        readEnvelopeRecoveryRecord(join(taskDir, attemptId))?.executionRoot ?? legacyRoot();
      const where = execRoot ?? runtimeRoot;
      // LIVE-OWNER GUARD: an envelope created by a still-running process
      // (in-process CLI run, MCP/ACP serve, another daemon) is NOT an orphan.
      // The startup premise "nothing can own an envelope" only covers
      // daemon-tracked jobs; owner.json (pid + command, recycling-guarded)
      // covers everyone else. Fail-safe: a live-looking owner means KEEP.
      const owner = envelopeOwner(join(taskDir, attemptId));
      if (owner) {
        actions.push(
          `kept envelope ${taskId}/${attemptId} under ${where}: live owner pid ${owner}`,
        );
        continue;
      }
      // A tree behind a link may be another store's, and one that is gone cannot be
      // disposed against: neither is read, recovered or removed.
      const unreachable =
        execRoot && (linkedStoreRoot(execRoot) ?? (existsSync(execRoot) ? null : "it is gone"));
      if (unreachable) {
        actions.push(
          `kept envelope ${taskId}/${attemptId} under ${where}: execution root: ${unreachable}`,
        );
        continue;
      }
      // An unfinished preparation (owner.json `preparing`) is read before any
      // change: while what its stop left may still run, the base stays (r10 C),
      // and where no read can prove its end only an operator's confirmation frees it.
      const preparation = await envelopePreparationVerdict(join(taskDir, attemptId), quiet);
      if (preparation.status === "held") {
        actions.push(
          `kept envelope ${taskId}/${attemptId} under ${where}: its stopped preparation may still run (${preparation.reasons.join("; ")})${preparation.operatorMayConfirm ? "; 'claudexor gc preparations' shows it, and releases it once you confirm its processes ended" : ""}`,
        );
        continue;
      }
      const held = await recoverOrphanCustody(join(taskDir, attemptId));
      if (held) {
        // A capture-refused source is kept for inspection only, not continuation.
        const purpose =
          readEnvelopeCustody(join(taskDir, attemptId))?.continuation_eligible === false
            ? "for inspection"
            : "for continueFrom";
        actions.push(
          `${held === "kept" ? "kept retained" : "retained interrupted"} envelope ${taskId}/${attemptId} under ${where} ${purpose}`,
        );
        continue;
      }
      if (!execRoot) {
        actions.push(`kept envelope ${taskId}/${attemptId} under ${where}: no execution root`);
        continue;
      }
      try {
        await new WorkspaceManager(execRoot, { runtimeRoot }).disposeOrphan(taskId, attemptId);
        actions.push(`disposed orphan envelope ${taskId}/${attemptId} under ${execRoot}`);
      } catch (err) {
        actions.push(
          `FAILED to dispose orphan envelope ${taskId}/${attemptId} under ${execRoot}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return actions;
}

/** How long an envelope may be KEPT on live-pid evidence alone when
 * start-time recycling proof is unavailable on either side. Bounds scoped
 * auth/scratch retention: a recycled pid cannot pin a route-scoped home forever. */
const OWNERLESS_PROOF_KEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The live owner pid recorded in the envelope's owner.json, or null when the
 * marker is missing, the pid is dead, or the pid was RECYCLED (the live
 * process's kernel start time no longer matches the recorded one — command
 * names/titles mutate, start times never do). FAIL-SAFE, bounded: when
 * start-time evidence is unavailable on either side (`ps` missing/sandboxed,
 * legacy marker), a LIVE pid keeps the envelope only while it is FRESH —
 * in-flight work survives, but a recycled pid cannot retain route-scoped
 * homes indefinitely. A pid alive under another uid (EPERM) counts as alive. */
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
    // Recycling proof requires BOTH sides; with both present they must match.
    if (recorded !== null && live !== null) return live === recorded ? raw.pid : null;
    // No recycling proof available: bounded keep on freshness. Freshness is
    // the NEWEST mtime across the envelope base, owner.json, and a BOUNDED
    // recursive walk of the working dirs — editing an EXISTING file bumps
    // only the file's mtime, not its parent directory's, so directory stats
    // alone would sweep a live owner that edits in place. A live long-running
    // owner keeps extending its own window; a recycled pid cannot pin a
    // route-scoped home forever.
    const newestMtime = Math.max(
      safeMtime(envelopeBase),
      safeMtime(join(envelopeBase, "owner.json")),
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
