import { isTerminalLifecycle, type GcKeepCounts } from "@claudexor/schema";
import type { RunKeepFacts } from "@claudexor/workspace";
import type { RetentionRunRecord } from "./retention.js";

type KeepReason = Exclude<keyof GcKeepCounts, "recent">;

const finishedAt = (record: RetentionRunRecord | undefined) => Date.parse(record?.finishedAt ?? "");

/** The reasons its own records give to keep a run: no file of it is worth reading. */
export function recordKeepReason(
  runId: string,
  record: RetentionRunRecord | undefined,
  referenced: ReadonlySet<string>,
  cutoff: number,
): KeepReason | null {
  if (record && !isTerminalLifecycle(record.state)) return "active";
  if (referenced.has(runId)) return "referenced";
  return finishedAt(record) > cutoff ? "young" : null;
}

/** The same guards judge an inventory candidate and its final deletion recheck: the live
 * records first, then the facts of the run's files. */
export function runKeepReason(
  facts: RunKeepFacts,
  runId: string,
  record: RetentionRunRecord | undefined,
  referenced: ReadonlySet<string>,
  cutoff: number,
  report: (error: unknown) => void,
): KeepReason | null {
  const recorded = recordKeepReason(runId, record, referenced, cutoff);
  if (recorded) return recorded;
  const { evidence } = facts;
  // Unread: its records kept it when the files were read, and no longer do.
  if (!evidence || (!record && !evidence.terminal)) return "unknown_state";
  if (ageStampOf(facts, record) > cutoff) return "young";
  evidence.unreadable.forEach(report);
  return evidence.actionable ? "actionable" : null;
}

export function ageStampOf(facts: RunKeepFacts, record: RetentionRunRecord | undefined): number {
  const finished = finishedAt(record);
  return Number.isFinite(finished) ? finished : facts.mtimeMs;
}
