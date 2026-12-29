import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isMainThread, parentPort, workerData } from "node:worker_threads";

export const HISTORY_VIEW_ROLE = "codex-history-view";

export interface HistoryViewJob {
  role: typeof HISTORY_VIEW_ROLE;
  home: string;
  view: string;
  budgetMs: number;
}

/** The bytes given back, and whether a later pass has more to do. */
export interface HistoryViewOutcome {
  freedBytes: number;
  more: boolean;
}

/** The tables, and their order, of Codex's own `thread/delete`. The row that names the conversation
 * goes last, so one left half removed is found again. */
const TABLES = [
  "thread_items",
  "thread_realtime_items",
  "thread_turns",
  "thread_history_projection_state",
];
/** One call each: Codex waits five seconds for the lock, and a stop for the call it meets. Cutting
 * the file is the slow part: on a loaded disk a megabyte took half a second. */
const ROWS = 64;
const PAGES = 512;
const SQLITE_BUSY = 5;
const ROLLOUT_ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;

/** Every id that a file name of the home holds, whatever Codex calls the file next. */
function rolloutIds(home: string): Set<string> {
  const names = ["sessions", "archived_sessions"].flatMap((store) => {
    try {
      return readdirSync(join(home, store), { recursive: true, encoding: "utf8" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  });
  return new Set(names.join("\n").toLowerCase().match(ROLLOUT_ID));
}

/** Remove the rows of conversations that have no rollout file any more, and hand their pages back.
 * SQLite's own locks make this safe beside a running Codex, at any moment of its life. */
export async function forgetVanished(job: HistoryViewJob): Promise<HistoryViewOutcome> {
  const { DatabaseSync } = await import("node:sqlite");
  const view = new DatabaseSync(job.view, { timeout: 1000 });
  const pragma = (name: string) =>
    Number(Object.values(view.prepare(`PRAGMA ${name}`).get() ?? {})[0]);
  const end = performance.now() + job.budgetMs;
  const late = () => performance.now() >= end;
  let pages = 0;
  const outcome = (more: boolean) => ({
    freedBytes: (pages - pragma("page_count")) * pragma("page_size"),
    more,
  });
  try {
    view.exec("PRAGMA synchronous=NORMAL");
    pages = pragma("page_count");
    // Codex writes a rollout before its rows. So the index is read before the folders: whatever
    // begins in between has a file, or is not on the list.
    const indexed = view.prepare("SELECT thread_id FROM thread_history_projection_state").all();
    const kept = rolloutIds(job.home);
    for (const { thread_id: id } of indexed) {
      if (kept.has(String(id).toLowerCase())) continue;
      for (const table of TABLES) {
        const rows = view.prepare(
          `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE thread_id = ? LIMIT ${ROWS})`,
        );
        do {
          if (late()) return outcome(true);
        } while (Number(rows.run(id!).changes) === ROWS);
      }
    }
    for (let free = pragma("freelist_count"); free > 0;) {
      if (late()) return outcome(true);
      view.exec(`PRAGMA incremental_vacuum(${PAGES}); PRAGMA wal_checkpoint(PASSIVE)`);
      const left = pragma("freelist_count");
      if (left >= free) break; // a file made without this mode keeps its pages for new rows
      free = left;
    }
    return outcome(false);
  } catch (error) {
    // Codex holds the lock. What was done so far stays done, and is not counted.
    if (((error as { errcode?: number }).errcode ?? 0) % 256 === SQLITE_BUSY)
      return { freedBytes: 0, more: true };
    throw error;
  } finally {
    view.close();
  }
}

const job = workerData as HistoryViewJob | null | undefined;
if (!isMainThread && job?.role === HISTORY_VIEW_ROLE)
  void forgetVanished(job).then((outcome) => parentPort?.postMessage(outcome));
