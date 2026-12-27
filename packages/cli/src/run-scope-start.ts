/**
 * The daemon start's pass over the run-scope index (`run-scope-index.ts`): settle or
 * disclose every row whose owner is not provably live, before anything is admitted.
 *
 * A life may leave hundreds of rows with nothing running any more. One look at the
 * processes answers for all of them; only a row it finds somebody alive for is reaped,
 * one after another, each with a settlement deadline of its own. Where the look could
 * not finish and saw nobody, the row is left for the next start.
 */
import type {
  KnownProcessIdentity,
  ProcessTableReader,
  ScopeReapOptions,
  ScopeReapOutcome,
} from "@claudexor/core";
import { reapSources, type RunScopeEntry } from "./run-scope-index-rows.js";

/** The look's budget: the rows share its few reads, which end sooner by their own limits. */
const LOOK_DEADLINE_MS = 30_000;

export interface StartSettlementDeps {
  /** Null when that cannot be read: no proof of life either. */
  ownerLive: (owner: KnownProcessIdentity | null) => Promise<boolean | null>;
  reap: (opts: ScopeReapOptions) => Promise<ScopeReapOutcome>;
  table: ProcessTableReader | null;
  /** Retire or keep the row by its outcome; returns the disclosure. */
  record: (entry: RunScopeEntry, outcome: ScopeReapOutcome) => string;
}

/** Returns what was done with each row, in their order. */
export async function settleRowsAtStart(
  entries: readonly RunScopeEntry[],
  { ownerLive, reap, table, record }: StartSettlementDeps,
): Promise<string[]> {
  const attempt = async (
    entry: RunScopeEntry,
    options: Partial<ScopeReapOptions>,
  ): Promise<ScopeReapOutcome | string> => {
    try {
      return await reap({ marker: entry.marker, ...reapSources(entry), ...options });
    } catch (error) {
      return `reap failed (${error instanceof Error ? error.message : String(error)}); kept`;
    }
  };
  let snapshot: ReturnType<ProcessTableReader["snapshot"]> | undefined;
  const look: Partial<ScopeReapOptions> = {
    lookOnly: true,
    deadlineMs: LOOK_DEADLINE_MS,
    ...(table && {
      table: { row: (pid) => table.row(pid), snapshot: () => (snapshot ??= table.snapshot()) },
    }),
  };
  const looks = await Promise.all(
    entries.map(async (entry) => ({
      entry,
      seen: (await ownerLive(entry.owner))
        ? `owner ${entry.owner?.pid} is live; untouched`
        : await attempt(entry, look),
    })),
  );
  const actions: string[] = [];
  for (const { entry, seen } of looks) {
    const alive = typeof seen !== "string" && seen.unreadable.length > 0;
    const outcome = alive ? await attempt(entry, table ? { table } : {}) : seen;
    actions.push(
      typeof outcome === "string"
        ? `scope ${entry.marker.slice(-8)} of run ${entry.run_id}: ${outcome}`
        : record(entry, outcome),
    );
  }
  return actions;
}
