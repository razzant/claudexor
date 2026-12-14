import { runMutation } from "./mutation.js";
import { RETENTION_AGE_REVISIT_MS } from "./retention-pages.js";
import { START_CLAIM_NONTERMINAL_SQL } from "./schema.js";
import type { EngineStore } from "./store.js";

const CLAIM_PAGE_SIZE = 100;

// A runless turn may still dispatch or retry. A turn with a run may have an
// unfinished dispatch too. Seek the latter in a partial index, not all of the
// turn's retained attempts. Archived generations keep the same protection.
const FORGETTABLE = `NOT (c.state = 'consumed' AND (
  (c.target_kind = 'command' AND EXISTS (
    SELECT 1 FROM command WHERE id = c.target_id AND ${START_CLAIM_NONTERMINAL_SQL}))
  OR (c.target_kind = 'turn' AND (
    EXISTS (SELECT 1 FROM turn t JOIN thread h ON h.id=t.thread_id AND h.pid=t.pid
      JOIN partition p ON p.id=t.pid
      WHERE t.id=c.target_id AND t.pid=c.pid AND c.observes_existing=0 AND t.run_id IS NULL
        AND t.dispatched_at IS NULL AND h.state <> 'purged' AND p.status <> 'archived')
    OR EXISTS (SELECT 1 FROM command INDEXED BY command_nonterminal_turn
      WHERE turn_id = c.target_id AND turn_id IS NOT NULL AND ${START_CLAIM_NONTERMINAL_SQL})))))`;

// Project eligibility rather than filtering on it: the LIMIT bounds examined
// candidates even when none can be deleted. The page index also breaks age ties.
const PAGE_SQL = `SELECT c.id, c.updated_at, ${FORGETTABLE} AS forgettable
  FROM start_claim c INDEXED BY start_claim_age
  WHERE (c.updated_at, c.id) > (?1, ?2) AND c.updated_at < ?3
  ORDER BY c.updated_at, c.id LIMIT ?4`;

/** Scan progress for the existing history pruner, never deletion authority. */
export class StartClaimPruner {
  // With a keyset, `at` is the sweep start; without one it is the last completion.
  private sweep?: { at: number; retentionMs: number; after?: [string, string] };

  constructor(private readonly store: EngineStore) {}

  /** One bounded page per call. True only while this sweep has another page to check. */
  prune(now: number, retentionMs: number): boolean {
    let sweep = this.sweep;
    if (!sweep || retentionMs !== sweep.retentionMs || now < sweep.at) {
      sweep = { at: now, retentionMs };
    } else if (!sweep.after) {
      if (now - sweep.at < RETENTION_AGE_REVISIT_MS) return false;
      sweep = { at: now, retentionMs };
    }

    // Bound the sweep's upper age as well as each page; new ages are for the next sweep.
    const before = new Date(sweep.at - retentionMs).toISOString();
    const page = this.store
      .prepare(PAGE_SQL)
      .all(...(sweep.after ?? ["", ""]), before, CLAIM_PAGE_SIZE) as Array<{
      id: string;
      updated_at: string;
      forgettable: number;
    }>;
    const victims = page.filter((row) => row.forgettable === 1);
    if (victims.length) {
      runMutation(this.store, (tx) => {
        // Recheck the exact aged row and its work inside the deciding transaction.
        const remove = tx.prepare(
          `DELETE FROM start_claim AS c WHERE c.id = ? AND c.updated_at = ? AND ${FORGETTABLE}`,
        );
        for (const row of victims) remove.run(row.id, row.updated_at);
      });
    }
    if (page.length === CLAIM_PAGE_SIZE) {
      const last = page[page.length - 1]!;
      this.sweep = { ...sweep, after: [last.updated_at, last.id] };
      return true;
    }
    this.sweep = { at: now, retentionMs };
    return false;
  }
}
