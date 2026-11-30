import type { EngineStore } from "./store.js";

type Row = {
  id: string;
  pid: number;
  predecessor_job_id: string;
  successor_job_id: string | null;
  state: string;
};
const COLUMNS = "id,pid,predecessor_job_id,successor_job_id,state";

/** Refresh a single changed `deferred_message` row during live retention reconciliation. */
export function refreshDeferredRetentionRow(
  store: EngineStore,
  retained: (pid: number) => boolean,
  add: (id: string) => void,
  id: string,
): void {
  const row = store.prepare(`SELECT ${COLUMNS} FROM deferred_message WHERE id=?`).get(id) as
    Row | undefined;
  if (!row || !retained(row.pid) || row.state === "cleared") return;
  for (const jobId of [row.predecessor_job_id, row.successor_job_id]) {
    if (!jobId) continue;
    add(jobId);
    const command = store
      .prepare("SELECT run_id FROM command WHERE id=? AND pid=?")
      .get(jobId, row.pid) as { run_id: string | null } | undefined;
    if (command?.run_id) add(command.run_id);
  }
}
