/**
 * Run-level view of retained envelopes: the pointer a holder run keeps to its
 * retained envelope, retention, adoption by a `continueFrom` successor, and
 * release (discard, apply, or the successor finishing). The custody record in
 * the envelope base is the authority (`envelope-custody.ts`); the run-dir
 * pointer is only its address, so an absent or stale pointer reads as
 * "nothing retained". Adoption and destructive owners read strictly:
 * unreadable or invalid records cannot prove there is nothing to keep.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  SessionCapsule,
  type EnvelopeCustody,
  type ResumableCause,
  type WorkspaceEnvelope,
} from "@claudexor/schema";
import { nowIso, writeTextAsync } from "@claudexor/util";
import {
  absentPath,
  envelopeBaseOf,
  envelopeTreeChanged,
  liveEnvelopeCustody,
  readEnvelopeCustodyStrict,
  releaseEnvelopeCustody,
  retainEnvelopeCustody,
  retainEnvelopeCustodyAsync,
  stripRouteScopedAuth,
  writeEnvelopeCustody,
} from "./envelope-custody.js";
import { envelopeRuntimeRoot, processStartTime } from "./envelope-recovery.js";
import { samePlace } from "./git.js";
import { WorkspaceManager } from "./manager.js";

/** Run-dir pointer to the run's retained envelope (address only). */
export const RETAINED_ENVELOPE_POINTER = "final/retained-envelope.json";

/** Where the run keeps it, or an attempt the one of its source kept for inspection. */
export function pointerPath(runDir: string, attemptId?: string): string {
  return attemptId
    ? join(runDir, "attempts", attemptId, "retained-envelope.json")
    : join(runDir, RETAINED_ENVELOPE_POINTER);
}

function writePointer(runDir: string, base: string, attemptId?: string): void {
  const path = pointerPath(runDir, attemptId);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ envelope_base: base }) + "\n");
  renameSync(tmp, path);
}

/** The address a pointer names, read strictly: an absent pointer (never
 * written, or removed by release) is null; an unreadable or invalid one,
 * including an empty or relative address (the writer records an absolute
 * envelope base), throws. */
function pointerBaseStrict(runDir: string, attemptId?: string): string | null {
  const path = pointerPath(runDir, attemptId);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (absentPath(error)) return null;
    throw error;
  }
  return parsePointer(path, text);
}

/** The address in a pointer's text; one that is not an absolute path is thrown. */
export function parsePointer(path: string, text: string): string {
  let pointer: { envelope_base?: unknown } | null;
  try {
    pointer = JSON.parse(text) as { envelope_base?: unknown } | null;
  } catch (error) {
    throw new Error(
      `invalid retained-envelope pointer at ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (typeof pointer?.envelope_base !== "string")
    throw new Error(`invalid retained-envelope pointer at ${path}: envelope_base is missing`);
  if (!isAbsolute(pointer.envelope_base))
    throw new Error(`invalid retained-envelope pointer at ${path}: envelope_base is not absolute`);
  return pointer.envelope_base;
}

/** Address only: keep it observable even when custody is absent, no longer
 * retained, or the pointer itself cannot be read (projections never fail on it). */
export function retainedEnvelopeBase(runDir: string, attemptId?: string): string | null {
  try {
    return pointerBaseStrict(runDir, attemptId);
  } catch {
    return null;
  }
}

/** Only projections may treat a failed lookup as an unavailable result. */
export function retainedEnvelopeOfRun(
  runDir: string,
  runId: string,
  options: { strict?: boolean } = {},
): EnvelopeCustody | null {
  try {
    const base = pointerBaseStrict(runDir);
    const custody = base === null ? null : readEnvelopeCustodyStrict(base);
    return custody?.state === "retained" &&
      custody.holder_run_id === runId &&
      custody.continuation_eligible !== false
      ? custody
      : null;
  } catch (error) {
    if (options.strict) throw error;
    return null;
  }
}

/** True only when `base` already holds valid `retained` continuation custody at
 * its own canonical location AND its holder run's pointer already exists, parses
 * strictly, and addresses this exact base. Throws if custody or an existing
 * pointer is unreadable or corrupt; never mutates anything. */
export function hasVerifiedRetainedPointer(base: string): boolean {
  const custody = readEnvelopeCustodyStrict(base);
  if (!custody || custody.state !== "retained" || custody.continuation_eligible === false)
    return false;
  if (!samePlace(envelopeBaseOf(custody.envelope), base)) return false;
  const pointed = pointerBaseStrict(custody.holder_run_dir);
  return pointed !== null && samePlace(pointed, base);
}

/** Keep `env` for continuation under `holder` (custody first, then the
 * pointer: a crash in between leaves a retained envelope the sweeper keeps). */
export function retainForContinuation(
  env: WorkspaceEnvelope,
  holder: { runId: string; runDir: string },
  cause: ResumableCause | null,
): EnvelopeCustody {
  const custody = retainEnvelopeCustody(env, holder, cause);
  writePointer(holder.runDir, envelopeBaseOf(env));
  return custody;
}

/** `retainForContinuation` at a run end, which is async: the disk-use walk and
 * every write are awaited, never held on the main thread (#704). */
export async function retainForContinuationAsync(
  env: WorkspaceEnvelope,
  holder: { runId: string; runDir: string },
  cause: ResumableCause | null,
): Promise<EnvelopeCustody> {
  const custody = await retainEnvelopeCustodyAsync(env, holder, cause);
  const pointer = JSON.stringify({ envelope_base: envelopeBaseOf(env) }) + "\n";
  await writeTextAsync(pointerPath(holder.runDir), pointer);
  return custody;
}

/** Source kept for inspection (its capture was refused, or an output could not be
 * copied) is addressed per envelope attempt, never by overwriting the run's singular
 * continuation pointer. Custody is durable before its address. */
export function retainForInspection(
  env: WorkspaceEnvelope,
  holder: { runId: string; runDir: string },
): EnvelopeCustody {
  const custody = retainEnvelopeCustody(env, holder, null, false);
  writePointer(holder.runDir, envelopeBaseOf(env), env.attempt_id);
  return custody;
}

/** Addressed inspection sources for GC/discard, read strictly: custody, not a
 * stale pointer, decides whether the source still belongs to this run (absent
 * pointer, released custody or another holder read as not held), while an
 * unreadable or invalid pointer or custody record throws to the caller. */
export function retainedInspectionEnvelopes(runDir: string, runId: string): EnvelopeCustody[] {
  const attempts = join(runDir, "attempts");
  if (!existsSync(attempts)) return [];
  const found = new Map<string, EnvelopeCustody>();
  for (const attempt of readdirSync(attempts)) {
    const base = pointerBaseStrict(runDir, attempt);
    const custody = base ? readEnvelopeCustodyStrict(base) : null;
    if (
      custody?.state === "retained" &&
      custody.holder_run_id === runId &&
      custody.continuation_eligible === false
    )
      found.set(custody.envelope.id, custody);
  }
  return [...found.values()];
}

/** Every source `runId` still holds, read strictly for a destructive owner:
 * its continuation singleton (same rule as `retainedEnvelopeOfRun`) and its
 * addressed inspection sources. Absent or stale addresses and released custody
 * read as nothing held; an unreadable or invalid pointer or custody record
 * throws, so the caller holds and reports instead of reading it as released. */
export function retainedSourcesOfRun(runDir: string, runId: string): EnvelopeCustody[] {
  const custody = retainedEnvelopeOfRun(runDir, runId, { strict: true });
  const singleton = custody ? [custody] : [];
  const found = new Map<string, EnvelopeCustody>(
    [...singleton, ...retainedInspectionEnvelopes(runDir, runId)].map((source) => [
      source.envelope.id,
      source,
    ]),
  );
  return [...found.values()];
}

/** Automatic retention's question (file GC, command pruning): does the run
 * still hold a retained source? An unreadable or invalid address or custody
 * record holds the run and is reported, never read as nothing held. Explicit
 * discard reads the same strict sources and surfaces the failure itself. */
export function holdsRetainedSources(
  runDir: string,
  runId: string,
  report: (error: unknown) => void,
): boolean {
  try {
    return retainedSourcesOfRun(runDir, runId).length > 0;
  } catch (error) {
    report(error);
    return true;
  }
}

/**
 * Hand a retained envelope to its `continueFrom` successor: the same envelope
 * (same path, base and files) now `live` under the successor, the crash-GC
 * owner marker re-stamped to this process, and the predecessor's pointer
 * dropped (its terminal facts stay; custody moved on). The caller verified
 * that the record's holder is the successor's predecessor.
 */
export function adoptRetainedEnvelope(
  custody: EnvelopeCustody,
  successor: { runId: string; runDir: string },
): WorkspaceEnvelope {
  const env = custody.envelope;
  const base = envelopeBaseOf(env);
  writeFileSync(
    join(base, "owner.json"),
    JSON.stringify({
      pid: process.pid,
      started: processStartTime(process.pid),
      created_at: env.created_at,
      envelope_id: env.id,
      workspace_mode: "isolated",
      workspace_kind: env.workspace_kind,
      // The same physical envelope and execution root: adoption never relocates it (#503).
      execution_root: env.repo_root,
      adopted_at: nowIso(),
    }) + "\n",
  );
  writeEnvelopeCustody(base, liveEnvelopeCustody(env, successor));
  try {
    dropPointer(custody);
  } catch {
    // The old address is already stale by holder id. Return the live copy
    // to its new owner so it can settle it even when unlink was refused.
  }
  return env;
}

/** The holder's pointer ends with its custody, unless it names another envelope by now. */
function dropPointer(custody: EnvelopeCustody): void {
  const named = retainedEnvelopeBase(custody.holder_run_dir);
  if (named !== null && samePlace(named, envelopeBaseOf(custody.envelope)))
    rmSync(pointerPath(custody.holder_run_dir), { force: true });
}

/** The end of a retained envelope (discard, apply, its age): custody and pointer end
 * first, so the run stops reporting it; disk cleanup follows. Age alone leaves the run's
 * pointer: it names nothing any more, but says that the run was kept to be continued, so
 * command pruning keeps its command for as long as the run is there. */
export async function releaseRetainedEnvelope(
  custody: EnvelopeCustody,
  { byAge, signal }: { byAge?: boolean; signal?: AbortSignal | undefined } = {},
): Promise<void> {
  if (!byAge) dropPointer(custody);
  if (custody.continuation_eligible === false)
    rmSync(pointerPath(custody.holder_run_dir, custody.envelope.attempt_id), { force: true });
  releaseEnvelopeCustody(envelopeBaseOf(custody.envelope));
  // Dispose where the envelope physically is: its recorded base names the namespace (#503).
  const runtimeRoot = envelopeRuntimeRoot(envelopeBaseOf(custody.envelope)) ?? undefined;
  const manager = new WorkspaceManager(custody.envelope.repo_root, { runtimeRoot });
  await manager.dispose(custody.envelope, undefined, signal);
}

/**
 * Crash recovery of an ownerless envelope (the startup sweeper, before any new
 * work is accepted). `retained`: kept, its route-scoped auth stripped again.
 * `live` with a dead owner: the holder run was interrupted mid-attempt; a tree
 * that differs from its base, or has a session capsule, is retained (`host_restart`) when the
 * holder run's directory still exists. Anything else (`null`) is an ordinary
 * orphan the sweeper disposes as before. What cannot be read or compared throws:
 * the sweeper keeps it and asks again at the next start.
 */
export async function recoverOrphanCustody(
  base: string,
  compare: typeof envelopeTreeChanged = envelopeTreeChanged,
): Promise<"kept" | "retained" | null> {
  // Strict: a record that cannot be read may name the only copy, and `null` disposes.
  const custody = readEnvelopeCustodyStrict(base);
  if (!custody) return null;
  // Its paths are absolute. In a store that was moved or copied they lead to where it came
  // from: another copy's tree, or nothing, which is no sign that nobody needs this one.
  if (!samePlace(envelopeBaseOf(custody.envelope), base))
    throw new Error("its custody record names another place: the store was moved or copied");
  if (custody.state === "retained") {
    stripRouteScopedAuth(custody.envelope);
    writePointer(
      custody.holder_run_dir,
      base,
      custody.continuation_eligible === false ? custody.envelope.attempt_id : undefined,
    );
    return "kept";
  }
  if (!present(custody.holder_run_dir)) return null;
  const session = holderSession(custody.holder_run_dir);
  if (!session.found) {
    const changed = await compare(custody.envelope);
    // A clone borrows its objects from the project: with that disk away Git cannot
    // answer, and a tree nobody could compare may hold the run's only edits.
    if (changed === null && present(custody.envelope.worktree_path))
      throw new Error("Git cannot compare its tree with its base");
    // Edits keep it whatever the session says; without them a session nobody could read does.
    if (changed !== true) {
      if (session.unread) throw session.unread;
      return null;
    }
  }
  retainForContinuation(
    custody.envelope,
    { runId: custody.holder_run_id, runDir: custody.holder_run_dir },
    "host_restart",
  );
  return "retained";
}

/** There, or absent for certain; a path that cannot be looked at throws. */
function present(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if (absentPath(error)) return false;
    throw error;
  }
}

/** Whether an attempt left a session to go on with, and what kept one from being read.
 * An absent or torn capsule is no session. */
function holderSession(runDir: string): { found: boolean; unread?: unknown } {
  const attempts = join(runDir, "attempts");
  let unread: unknown;
  const failed = (error: unknown): void => {
    if (!(error instanceof SyntaxError) && !absentPath(error)) unread ??= error;
  };
  try {
    for (const attempt of readdirSync(attempts))
      try {
        const capsule = readFileSync(join(attempts, attempt, "session-capsule.json"), "utf8");
        if (SessionCapsule.safeParse(JSON.parse(capsule)).success) return { found: true };
      } catch (error) {
        failed(error);
      }
  } catch (error) {
    failed(error);
  }
  return { found: false, unread };
}
