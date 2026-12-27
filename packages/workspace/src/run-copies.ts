/**
 * Where a run worked, by its own files (#888). Asked for a run whose row in the daemon's run-scope
 * index names no folder: an older engine's. Only files at known addresses are read, off the
 * daemon's thread, one after another, and each only while the one who asks is `going`. What cannot
 * be read throws: it is no sign that there was no copy.
 */
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { EnvelopeCustody } from "@claudexor/schema";
import { absentPath, ENVELOPE_CUSTODY_FILE, parseEnvelopeCustody } from "./envelope-custody.js";
import { envelopeRuntimeRoot, physicalEnvelopeBase } from "./envelope-recovery.js";
import { parsePointer, pointerPath } from "./retained-envelopes.js";

/** What a read tells while there is time for it, or null for what is not there. */
async function told<T>(read: () => Promise<T>, going: () => boolean): Promise<T | null> {
  if (!going()) throw new Error("there was no time to read it");
  try {
    return await read();
  } catch (error) {
    if (absentPath(error)) return null;
    throw error;
  }
}
const textOf = (path: string, going: () => boolean) => told(() => readFile(path, "utf8"), going);
const namesIn = async (dir: string, going: () => boolean) =>
  (await told(() => readdir(dir), going)) ?? [];

async function custodyAt(base: string, going: () => boolean): Promise<EnvelopeCustody | null> {
  const path = join(base, ENVELOPE_CUSTODY_FILE);
  const text = await textOf(path, going);
  return text === null ? null : parseEnvelopeCustody(path, text);
}

/** The access the run's agents got, by the contract recorded before the first of them. */
export async function accessOfRun(
  runDir: string,
  going: () => boolean,
): Promise<string | undefined> {
  const contract = await textOf(join(runDir, "context", "task.yaml"), going);
  // Not parsed as a whole: it holds the prompt too, which has no bound and is indented there.
  return /^access:\n(?: .*\n)*? +effective_profile: (\w+)$/m.exec(contract ?? "")?.[1];
}

/** The copies of its project that a run worked in and that a later run may be given. */
export async function copiesOfRun(
  run: {
    runId: string;
    /** `<runtime>/runs/<run>`: copies are made at `<runtime>/workspaces/<task>/<attempt>/tree`. */
    runDir: string;
    taskId?: string;
    /** The root it worked for, when it may have gone on in a copy that another run left of it. */
    tookOverOf?: string;
  },
  going: () => boolean,
): Promise<string[]> {
  const { runId, runDir, taskId, tookOverOf } = run;
  const workspaces = join(dirname(dirname(runDir)), "workspaces");
  const copies = new Set<string>();
  // Those it holds, and those made for its task, whoever went on in them since.
  const attempts = await namesIn(join(runDir, "attempts"), going);
  for (const path of [pointerPath(runDir), ...attempts.map((id) => pointerPath(runDir, id))]) {
    const text = await textOf(path, going);
    const custody = text === null ? null : await custodyAt(parsePointer(path, text), going);
    if (custody?.holder_run_id === runId) copies.add(custody.envelope.worktree_path);
  }
  if (taskId)
    for (const id of await namesIn(join(workspaces, taskId), going)) {
      const custody = await custodyAt(join(workspaces, taskId, id), going);
      if (custody) copies.add(custody.envelope.worktree_path);
    }
  if (copies.size > 0 || tookOverOf === undefined) return [...copies];
  // One that it took over and handed on is told only by the folders its sessions ran in. It may be
  // in the project's own namespace or the one-shot one, whichever of them this run has. Until a
  // resumed session starts, its record still names the folder of the run before.
  for (const id of attempts) {
    const text = await textOf(join(runDir, "attempts", id, "session-capsule.json"), going);
    const cwd = text === null ? undefined : (JSON.parse(text) as { cwd?: unknown } | null)?.cwd;
    if (typeof cwd !== "string") continue;
    const base = dirname(cwd);
    if (dirname(dirname(base)) !== workspaces && !envelopeRuntimeRoot(base)) continue;
    const envelope = (await custodyAt(base, going))?.envelope;
    if (envelope?.worktree_path !== cwd || envelope.repo_root !== tookOverOf) continue;
    if (physicalEnvelopeBase(envelope, workspaces) === base) copies.add(cwd);
  }
  return [...copies];
}

/** Whether a folder is where such a copy would be, so that files not read yet may name it. */
export function placedLikeCopy(folder: string): boolean {
  const attempt = dirname(folder);
  return basename(folder) === "tree" && basename(dirname(dirname(attempt))) === "workspaces";
}
