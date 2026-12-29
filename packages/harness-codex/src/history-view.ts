import { lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { measureSection } from "@claudexor/util";

/**
 * Codex's index of its conversations for reading their history by pages. It is a view: every row
 * is computed from a rollout file, `thread/resume` writes back what is missing, and the model's
 * context never comes from it. Codex adds each conversation and forgets none, so the rows of those
 * whose files are gone stay for good, though nothing can read them (openai/codex#41269).
 * Another schema of it has another file name, and is left alone.
 */
const CODEX_HISTORY_VIEW = "thread_history_1.sqlite";
/** A smaller one is not worth the replay of what is still alive in it. */
const SMALLEST_BYTES = 16 * 1024 * 1024;
const SQLITE_BUSY = 5;

/**
 * Remove the view of `home` once most conversations in it have no file left. The bytes it held, or
 * null when it stays: small, mostly alive, not in Codex's own journal mode, or open in a process.
 */
export async function dropOutgrownHistoryView(
  home: string,
  known: ReadonlySet<string>,
  dryRun: boolean,
): Promise<{ path: string; bytes: number } | null> {
  const path = join(home, CODEX_HISTORY_VIEW);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size < SMALLEST_BYTES) return null;
  const { DatabaseSync } = await import("node:sqlite");
  type View = InstanceType<typeof DatabaseSync>;
  const ask = (options: object, question: (view: View) => boolean): boolean => {
    const view = new DatabaseSync(path, { ...options, timeout: 0 });
    try {
      return question(view);
    } finally {
      view.close();
    }
  };
  const mostlyGone = (view: View) => {
    // Without a write-ahead log an idle reader holds no lock, and nothing could show it is there.
    if (view.prepare("PRAGMA journal_mode").get()?.["journal_mode"] !== "wal") return false;
    const rows = view.prepare("SELECT thread_id FROM thread_history_projection_state").all();
    const gone = rows.filter((row) => !known.has(String(row["thread_id"]).toLowerCase()));
    return gone.length * 2 > rows.length;
  };
  // SQLite leaves the log only while no other connection, in any process, has the file open, and
  // takes the log and its index away with it. The file goes next: nothing waits for the disk.
  const closedByAll = (view: View) => {
    view.exec("PRAGMA synchronous=OFF");
    return view.prepare("PRAGMA journal_mode=MEMORY").get()?.["journal_mode"] === "memory";
  };
  return measureSection("retention.candidate", () => {
    try {
      if (!ask({ readOnly: true }, mostlyGone)) return null;
      if (!dryRun && !ask({}, closedByAll)) return null;
      if (!dryRun) unlinkSync(path);
      return { path, bytes: stat.size };
    } catch (error) {
      if (((error as { errcode?: number }).errcode ?? 0) % 256 === SQLITE_BUSY) return null;
      throw new Error(`${path} kept: ${String(error)}`, { cause: error });
    }
  });
}
