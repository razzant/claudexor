import { pendingWindowsJobs } from "@claudexor/core";
import { stat } from "node:fs/promises";
import type { RunScopeEntry } from "./run-scope-index-rows.js";
import type { UnclearedRun } from "./run-scope-recheck.js";

/** No PID is a safe signal target here. A lost helper is not cleanup.
 * Only startup can archive a ticket from a proven earlier boot. */
export async function checkWindowsTickets(
  directory: string,
  folder: string,
  signal: AbortSignal,
  entries: readonly RunScopeEntry[],
  active: ReadonlySet<string>,
): Promise<UnclearedRun[]> {
  const refuse = (): never => {
    throw Object.assign(
      new Error("No agent started: an earlier Windows Job may still write to this workspace."),
      {
        status: 409,
        code: "workspace_still_in_use",
        retryable: true,
        requiredActions: [
          "Retry after cleanup. After a full Windows restart, start the daemon again. Verify termination independently before manually archiving any remaining ticket with the daemon stopped.",
        ],
        context: { folder, processes: [], omitted: 0 },
      },
    );
  };
  const pending = await pendingWindowsJobs(directory).catch(refuse);
  for (const marker of pending) {
    if (signal.aborted) throw signal.reason;
    if (active.has(marker)) continue; // normal live-run concurrency belongs to the scheduler
    const previous = entries.find((e) => e.marker === marker);
    if (!previous?.folders?.length) {
      // Directory reads are asynchronous. A live terminal Job may have
      // removed its ticket AND left active while our listing was in flight.
      if ((await pendingWindowsJobs(directory).catch(refuse)).has(marker)) return refuse();
      continue;
    }
    const here = await stat(folder, { bigint: true }).catch(refuse);
    for (const other of previous.folders) {
      const there = await stat(other, { bigint: true }).catch(refuse);
      if (!here.ino || !there.ino || (here.ino === there.ino && here.dev === there.dev))
        return refuse();
    }
  }
  return [];
}
