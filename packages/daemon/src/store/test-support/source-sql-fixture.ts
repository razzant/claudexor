import { join } from "node:path";
import { EngineStore } from "../store.js";
import { createPartition, currentGeneration } from "../partitions.js";
import { setGlobalGenerationInTx } from "../generations.js";
import { createSqlDaemonServices } from "../sql-daemon-services.js";
import { builtWorker } from "./resource-fixture.js";

/** The daemon store owners run from current source; the flusher and lazy
 * maintenance worker run from the daemon's built dist, as do workspace-package
 * imports. `builtWorker` checks existence, not freshness: rebuild the daemon
 * after changing a worker or its protocol. */
export async function sourceSqlFixture(
  root: string,
  now?: () => Date,
  log?: (line: string) => void,
) {
  const maintenance = { workerEntry: builtWorker("maintenance-worker.js") };
  const store = await EngineStore.open({
    daemonDir: join(root, "daemon"),
    workerEntry: builtWorker("flusher-worker.js"),
    ...(now ? { now } : {}),
  });
  if (!currentGeneration(store, "global"))
    store.transaction(() => setGlobalGenerationInTx(store, createPartition(store, "global").pid));
  const graph = createSqlDaemonServices(store, {
    purgeFiles: async () => [root],
    maintenance,
    ...(log ? { log } : {}),
  });
  let closing: Promise<void> | undefined;
  return {
    store,
    graph,
    /** One close: a later caller gets its outcome, not a success it never saw (#376). */
    close() {
      return (closing ??= (async () => {
        await graph.close();
        await store.close();
      })());
    },
  };
}
