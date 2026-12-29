import { once } from "node:events";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { workerEntry } from "@claudexor/util";
import { HISTORY_VIEW_ROLE, type HistoryViewJob } from "./history-view-worker.js";

/**
 * Codex's index of its conversations for reading their history by pages. Every row is computed from
 * a rollout file. Codex adds each conversation and forgets none, so the rows of those whose files
 * are gone stay for good, though nothing can read them (openai/codex#41269). Another schema of it
 * has another file name, and is left alone.
 */
const CODEX_HISTORY_VIEW = "thread_history_1.sqlite";
/** A smaller one is not worth a visit. */
const SMALLEST_BYTES = 1024 * 1024;
/** What one pass gives one home. A larger index is done in several. */
const BUDGET_MS = 10 * 60_000;

/** Forget the conversations of `home` that have no file any more, on a thread of its own: the bytes
 * the disk has back, and whether a later pass has more to do. */
export async function forgetVanishedConversations(
  home: string,
  signal?: AbortSignal,
  budgetMs = BUDGET_MS,
): Promise<{ freedBytes: number; more: boolean }> {
  if (signal?.aborted) return { freedBytes: 0, more: true };
  const view = join(home, CODEX_HISTORY_VIEW);
  const stat = lstatSync(view, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size < SMALLEST_BYTES)
    return { freedBytes: 0, more: false };
  const held = () =>
    [view, `${view}-wal`]
      .map((file) => lstatSync(file, { throwIfNoEntry: false })?.size ?? 0)
      .reduce((sum, size) => sum + size);
  const before = held();
  // A running Codex may have added more than went.
  const outcome = (more: boolean) => ({ freedBytes: Math.max(0, before - held()), more });
  const worker = new Worker(workerEntry(import.meta.url, "history-view-worker.js"), {
    workerData: { role: HISTORY_VIEW_ROLE, home, view, budgetMs } satisfies HistoryViewJob,
    name: "claudexor-codex-history-view",
  });
  try {
    const [more] = (await once(worker, "message", { signal })) as [boolean];
    return outcome(more);
  } catch (error) {
    // A stop does not wait for the call the thread is in: its transaction is whole or absent.
    if (signal?.aborted) return outcome(true);
    throw new Error(`${view}: ${String(error)}`, { cause: error });
  } finally {
    // A failure on the way out has nobody left to hear it, and would end the process.
    worker.on("error", () => {});
    void worker.terminate();
  }
}
