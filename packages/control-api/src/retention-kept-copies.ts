/**
 * The end of a working copy kept for a stopped run (A9). A copy is worth keeping while the
 * run may still be continued in it, so it follows the window every finished run has. Past it
 * the pass releases a copy proven to hold nothing of its own; one with edits, and one nobody
 * can compare, stays until it is continued, applied or discarded, keeps its run, and is counted.
 */
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { setImmediate as yieldToAdmission } from "node:timers/promises";
import { dirname, join } from "node:path";
import type { ControlGcReceipt, EnvelopeCustody, GcKeptCopies } from "@claudexor/schema";
import {
  absentPath,
  envelopeBaseOf,
  envelopeDiskBytesAsync,
  envelopeUntouched,
  readEnvelopeCustodyStrict,
  releaseRetainedEnvelope,
  samePlace,
} from "@claudexor/workspace";
import type { RetentionProject, RetentionRunRecord } from "./retention.js";
import { recordKeepReason } from "./retention-candidates.js";

type CopiesReceipt = Pick<ControlGcReceipt, "released_copies" | "kept_copies" | "effects">;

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
}): Promise<CopiesReceipt> {
  const released: ControlGcReceipt["released_copies"] = [];
  const kept: GcKeptCopies[] = [];
  const outcome: CopiesReceipt = { released_copies: released, kept_copies: kept };
  /** The holder is live, or a thread, a queued successor or another retained command names it. */
  const named = (runId: string): boolean => {
    const reason = recordKeepReason(runId, input.records.get(runId), input.referenced, 0);
    return reason === "active" || reason === "referenced";
  };
  const due = (base: string): EnvelopeCustody | null => {
    const custody = readEnvelopeCustodyStrict(base);
    return custody?.state === "retained" &&
      custody.retained_at !== null &&
      Date.parse(custody.retained_at) <= input.cutoff &&
      !named(custody.holder_run_id)
      ? custody
      : null;
  };
  /** Why a due copy stays, or null for one proven to hold nothing of its own. */
  const keepReason = async (
    custody: EnvelopeCustody,
    base: string,
  ): Promise<GcKeptCopies["reason"] | null> => {
    // A store that was moved or copied names another place: never act on that one.
    if (!samePlace(envelopeBaseOf(custody.envelope), base)) return "unproven";
    // Kept because its capture was refused: it holds work by definition.
    if (custody.continuation_eligible === false) return "work";
    const untouched = await envelopeUntouched(custody.envelope, input.signal);
    return untouched ? null : untouched === null ? "unproven" : "work";
  };
  await input.refreshProof();
  if (!input.proofCurrent()) return outcome;
  for (const project of input.projects) {
    if (project.namespaceMaintenance === false) continue;
    const workspaces = join(dirname(project.runsDir), "workspaces");
    for (const base of await copyBases(workspaces, input.errors)) {
      if (input.signal?.aborted) return outcome;
      try {
        const custody = due(base);
        if (!custody) continue;
        const reason = await keepReason(custody, base);
        if (reason) {
          const counted = kept.find((entry) => entry.reason === reason);
          if (counted) counted.count += 1;
          else kept.push({ reason, count: 1, example: `${custody.holder_run_id}: ${base}` });
          continue;
        }
        const bytes = custody.bytes ?? (await envelopeDiskBytesAsync(base)) ?? 0;
        await input.refreshProof();
        if (!input.proofCurrent() || input.signal?.aborted) return outcome;
        if (input.deferred(project)) break;
        // Nothing awaits from this check to the end of custody, the release's first step: a
        // successor accepted before it is named above, one accepted later finds no copy.
        if (due(base)?.retained_at !== custody.retained_at) continue;
        if (!input.dryRun)
          await releaseRetainedEnvelope(custody, { byAge: true, signal: input.signal });
        // The release is done either way: files that would not go, or that a stop left, are an
        // orphan for the sweep of the next start.
        const left = !input.dryRun && existsSync(base);
        if (left) {
          outcome.effects = "unknown";
          input.errors.push(`kept copy ${base}: released, but some of its files are still there`);
        }
        released.push({
          run_id: custody.holder_run_id,
          project_root: project.root,
          freed_bytes: left ? 0 : bytes,
        });
      } catch (error) {
        if (input.signal?.aborted) return outcome;
        input.errors.push(`kept copy ${base}: ${String(error)}`);
      }
      await yieldToAdmission();
    }
  }
  return outcome;
}

/** `<workspaces>/<task>/<attempt>`, without following a link; most namespaces hold none. A folder
 * that cannot be listed is an error of its own copies, not of the pass. */
async function copyBases(workspaces: string, errors: string[]): Promise<string[]> {
  const directories = async (path: string): Promise<string[]> => {
    try {
      const entries = await readdir(path, { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory()).map((entry) => join(path, entry.name));
    } catch (error) {
      if (!absentPath(error)) errors.push(`kept copies in ${path}: ${String(error)}`);
      return [];
    }
  };
  const bases: string[] = [];
  for (const task of await directories(workspaces)) bases.push(...(await directories(task)));
  return bases;
}
