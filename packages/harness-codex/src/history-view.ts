import { lstatSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { workerEntry } from "@claudexor/util";
import {
  HISTORY_VIEW_ROLE,
  type HistoryViewJob,
  type HistoryViewOutcome,
} from "./history-view-worker.js";

/**
 * Codex's index of its conversations for reading their history by pages. Every row is computed from
 * a rollout file. Codex adds each conversation and forgets none, so the rows of those whose files
 * are gone stay for good, though nothing can read them (openai/codex#41269). Another schema of it
 * has another file name, and is left alone.
 */
const CODEX_HISTORY_VIEW = "thread_history_1.sqlite";
/** A smaller one is not worth a visit. */
const SMALLEST_BYTES = 1024 * 1024;
/** What one pass gives one home. A large index is done in several. */
const BUDGET_MS = 30_000;

/** Forget the conversations of `home` that have no file any more, on a thread of its own. */
export async function forgetVanishedConversations(
  home: string,
  signal?: AbortSignal,
  budgetMs = BUDGET_MS,
): Promise<HistoryViewOutcome> {
  const view = join(home, CODEX_HISTORY_VIEW);
  const stat = lstatSync(view, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size < SMALLEST_BYTES)
    return { freedBytes: 0, more: false };
  const worker = new Worker(workerEntry(import.meta.url, "history-view-worker.js"), {
    workerData: { role: HISTORY_VIEW_ROLE, home, view, budgetMs } satisfies HistoryViewJob,
    name: "claudexor-codex-history-view",
  });
  const stop = () => void worker.terminate();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    return await new Promise<HistoryViewOutcome>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", (error) => reject(new Error(`${view}: ${String(error)}`)));
      // Each statement is whole or absent, so a stopped visit is one with more to do.
      worker.once("exit", () => resolve({ freedBytes: 0, more: true }));
    });
  } finally {
    signal?.removeEventListener("abort", stop);
    await worker.terminate();
  }
}
