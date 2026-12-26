import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { BlobFiles } from "../blob-files.js";
import { Obligations } from "../obligations.js";
import { SqlResourceStore } from "../resources.js";
import { EngineStore } from "../store.js";

export function builtWorker(name: string): string {
  const path = resolve(import.meta.dirname, "../../../dist/store", name);
  if (!existsSync(path)) throw new Error(`build the daemon before this test: ${path}`);
  return path;
}
/** Finish currently queued writes in a fixture with manual flusher ticks. */
export async function tickStore(store: EngineStore) {
  const done = store.flushed();
  store.flusherControl.tick();
  await done;
  await nextTurn(); // the proof clears its obligations one turn after its waiters
}
export async function resourceFixture(
  root: string,
  options: { manualTick?: boolean; now?: () => Date; clear?: boolean } = {},
) {
  const store = await EngineStore.open({
    daemonDir: join(root, "daemon"),
    workerEntry: builtWorker("flusher-worker.js"),
    flusherHooks: { manualTick: options.manualTick ?? false },
    ...(options.now ? { now: options.now } : {}),
  });
  const blobs = new BlobFiles(store);
  const logs: string[] = [];
  let resources: SqlResourceStore;
  const obligations = new Obligations(store, {
    log: (line) => logs.push(line),
    onCleared: (rows) => {
      if (options.clear !== false) resources.onObligationsCleared(rows);
    },
  });
  resources = new SqlResourceStore(store, blobs, obligations, (line) => logs.push(line));
  let closing: Promise<void> | undefined;
  return {
    store,
    blobs,
    obligations,
    resources,
    logs,
    tick: () => tickStore(store),
    /** One close: a later caller gets its outcome, not a success it never saw (#376). */
    close() {
      return (closing ??= (async () => {
        obligations.close();
        await store.close();
        await resources.drainCleanup();
      })());
    },
  };
}
export type ResourceFixture = Awaited<ReturnType<typeof resourceFixture>>;
export async function* chunks(...bytes: Array<Uint8Array | string>): AsyncIterable<Uint8Array> {
  for (const value of bytes) yield typeof value === "string" ? Buffer.from(value) : value;
}
export const uploadRequest = {
  purpose: "model" as const,
  kind: "file" as const,
  mime: "application/json",
  name: "request.json",
  sizeBytes: 4,
};
export async function uploaded(f: ResourceFixture, key = "create") {
  const status = f.resources.create(uploadRequest, key);
  await f.resources.write(status.uploadId, chunks("test"));
  return status;
}

/** Count bindings even when their target upload is gone. */
export const uploadBindingCount = (f: Pick<ResourceFixture, "store">) =>
  Number(
    (
      f.store.prepare("SELECT count(*) AS n FROM idempotency WHERE owner='upload'").get() as {
        n: number;
      }
    ).n,
  );
