/**
 * The end of a working copy kept for a stopped run (A9). A copy is worth keeping while the
 * run may still be continued in it, so it follows the window every finished run has. Past it
 * the pass releases a copy proven to hold nothing of its own; one with edits, and one nobody
 * can compare, stays until it is continued, applied or discarded, and keeps its run.
 */
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { setImmediate as yieldToAdmission } from "node:timers/promises";
import { dirname, join } from "node:path";
import type { EnvelopeCustody, GcRunDeletion } from "@claudexor/schema";
import {
  absentPath,
  envelopeBaseOf,
  envelopeDiskBytesAsync,
  envelopeUntouched,
  readEnvelopeCustodyStrict,
  releaseRetainedEnvelope,
} from "@claudexor/workspace";
import type { RetentionProject, RetentionRunRecord } from "./retention.js";
import { recordKeepReason } from "./retention-candidates.js";

export async function releaseUntouchedCopies(input: {
  projects: readonly RetentionProject[];
  records: ReadonlyMap<string, RetentionRunRecord>;
  referenced: ReadonlySet<string>;
  /** Copies kept at or before this instant are past the window. */
  cutoff: number;
  dryRun: boolean;
  signal?: AbortSignal;
  deferred: (project: RetentionProject) => boolean;
  refreshProof: () => Promise<void>;
  proofCurrent: () => boolean;
  errors: string[];
}): Promise<GcRunDeletion[]> {
  const released: GcRunDeletion[] = [];
  /** The holder is live, or a thread, a queued successor or another retained command names it. */
  const named = (runId: string): boolean => {
    const reason = recordKeepReason(runId, input.records.get(runId), input.referenced, 0);
    return reason === "active" || reason === "referenced";
  };
  const due = (base: string): EnvelopeCustody | null => {
    const custody = readEnvelopeCustodyStrict(base);
    return custody?.state === "retained" &&
      // Kept because its capture was refused: it holds work by definition.
      custody.continuation_eligible !== false &&
      custody.retained_at !== null &&
      Date.parse(custody.retained_at) <= input.cutoff &&
      // A store that was moved or copied names another place: never act on that one.
      envelopeBaseOf(custody.envelope) === base &&
      !named(custody.holder_run_id)
      ? custody
      : null;
  };
  await input.refreshProof();
  if (!input.proofCurrent()) return released;
  for (const project of input.projects) {
    if (project.namespaceMaintenance === false) continue;
    for (const base of await copyBases(join(dirname(project.runsDir), "workspaces"))) {
      if (input.signal?.aborted) return released;
      try {
        const custody = due(base);
        if (!custody || !(await envelopeUntouched(custody.envelope))) continue;
        const bytes = custody.bytes ?? (await envelopeDiskBytesAsync(base)) ?? 0;
        await input.refreshProof();
        if (!input.proofCurrent() || input.signal?.aborted) return released;
        if (input.deferred(project)) break;
        // Nothing awaits from this check to the end of custody, the release's first step: a
        // successor accepted before it is named above, one accepted later finds no copy.
        if (due(base)?.retained_at !== custody.retained_at) continue;
        if (!input.dryRun) await releaseRetainedEnvelope(custody);
        // The release is done either way; files that would not go are left to the crash sweep.
        const left = !input.dryRun && existsSync(base);
        if (left) input.errors.push(`kept copy ${base}: released, but its files are still there`);
        released.push({
          run_id: custody.holder_run_id,
          project_root: project.root,
          freed_bytes: left ? 0 : bytes,
        });
      } catch (error) {
        input.errors.push(`kept copy ${base}: ${String(error)}`);
      }
      await yieldToAdmission();
    }
  }
  return released;
}

/** `<workspaces>/<task>/<attempt>`, without following a link; most namespaces hold none. */
async function copyBases(workspaces: string): Promise<string[]> {
  const directories = async (path: string): Promise<string[]> => {
    try {
      const entries = await readdir(path, { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory()).map((entry) => join(path, entry.name));
    } catch (error) {
      if (absentPath(error)) return [];
      throw error;
    }
  };
  const bases: string[] = [];
  for (const task of await directories(workspaces)) bases.push(...(await directories(task)));
  return bases;
}
