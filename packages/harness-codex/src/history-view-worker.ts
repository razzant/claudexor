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

/** The tables, in the order of Codex's own `thread/delete`. */
const TABLES = [
  "thread_items",
  "thread_realtime_items",
  "thread_turns",
  "thread_history_projection_state",
];
/** Cut off in one call, 2 MiB. On a loaded disk a megabyte took half a second, and the end of the
 * process waits for the call it meets. */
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
 * SQLite's own locks make this safe beside a running Codex. True when a later visit has more to do. */
export async function forgetVanished(job: HistoryViewJob): Promise<boolean> {
  const { DatabaseSync } = await import("node:sqlite");
  const view = new DatabaseSync(job.view, { timeout: 1000 });
  const idle = new Int32Array(new SharedArrayBuffer(4));
  const end = performance.now() + job.budgetMs;
  /** One transaction, then as long a rest: a running Codex waits for the same lock. */
  const paced = (transaction: () => void) => {
    const started = performance.now();
    transaction();
    Atomics.wait(idle, 0, 0, performance.now() - started);
  };
  const free = () => Number(view.prepare("PRAGMA freelist_count").get()?.["freelist_count"]);
  try {
    view.exec("PRAGMA synchronous=NORMAL");
    // Asked for before the first row goes: an index of another layout is refused whole.
    const deletes = TABLES.map((table) => view.prepare(`DELETE FROM ${table} WHERE thread_id = ?`));
    // Codex writes a rollout before its rows. So the index is read before the folders: whatever
    // begins in between has a file, or is not on the list.
    const indexed = view.prepare("SELECT thread_id FROM thread_history_projection_state").all();
    const kept = rolloutIds(job.home);
    for (const { thread_id: id } of indexed) {
      if (kept.has(String(id).toLowerCase())) continue;
      if (performance.now() >= end) return true;
      // Whole, as Codex does it: were the file to come back from another account, what is left of
      // a half would pass for all of it.
      paced(() => {
        view.exec("BEGIN IMMEDIATE");
        for (const rows of deletes) rows.run(id!);
        view.exec("COMMIT");
      });
    }
    for (let pages = free(); pages > 0;) {
      if (performance.now() >= end) return true;
      paced(() => view.exec(`PRAGMA incremental_vacuum(${PAGES})`));
      const written = view.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
      // A reader still needs the log: the file is not cut, and more would only make the log longer.
      if (written?.["log"] !== written?.["checkpointed"]) return true;
      const left = free();
      if (left >= pages) break; // a file made without this mode keeps its pages for new rows
      pages = left;
    }
    return false;
  } catch (error) {
    if (((error as { errcode?: number }).errcode ?? 0) % 256 === SQLITE_BUSY) return true;
    throw error;
  } finally {
    view.close();
  }
}

const job = workerData as HistoryViewJob | null | undefined;
if (!isMainThread && job?.role === HISTORY_VIEW_ROLE)
  void forgetVanished(job).then((more) => parentPort?.postMessage(more));
