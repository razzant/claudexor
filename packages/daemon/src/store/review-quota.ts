import { statSync } from "node:fs";
import { join } from "node:path";
import { QuotaRegistry } from "../quota-registry.js";
import { affectsAdmission } from "../quota-registry-replay.js";
import { daemonDir } from "../token.js";
import { readBody } from "./blob-files.js";
import { encodeJournalCursor } from "./cursors.js";
import { readEventRows } from "./event-store.js";
import { globalGeneration } from "./generations.js";
import { loadEngineRuntime } from "./runtime.js";

function readOnly(): never {
  throw new Error("Review cannot publish quota observations");
}

/** Standalone reviews have no writer, refreshers, payer grants or daemon.
 * Keep only this panel's replay, and age its readings at every decision. */
export async function reviewQuotaReader() {
  const root = daemonDir();
  const path = join(root, "engine.sqlite");
  const dir = join(root, "resource-store", "blobs");
  // Callbacks are synchronous. Defer a runtime failure until a journal is required.
  const open = await loadEngineRuntime().then(
    ({ sqlite }) =>
      () =>
        new sqlite.DatabaseSync(path, { readOnly: true }),
    (error: unknown) => () => {
      throw error;
    },
  );
  let cache: { key: string; nextSeq: number; quota: QuotaRegistry; types: string[] } | undefined;
  return () => {
    const file = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!file) {
      cache = undefined;
      return;
    }
    const db = open();
    try {
      db.exec("BEGIN");
      const generation = globalGeneration(db);
      if (generation?.name !== "global" || generation.status !== "ready")
        throw new Error("The subscription quota journal is unavailable for review");
      const { pid, epoch, nextSeq } = generation;
      const meta = db.prepare("SELECT value FROM meta WHERE key='store_id'").get();
      // A copy can have the same store id, epoch and sequence as its source.
      const key = JSON.stringify([
        String(file.dev),
        String(file.ino),
        String(file.birthtimeNs),
        meta?.["value"],
        pid,
        epoch,
      ]);
      if (cache?.key === key && nextSeq >= cache.nextSeq) {
        const { types } = cache;
        const changed = `SELECT 1 FROM event INDEXED BY event_type
          WHERE pid = ? AND type IN (${types.map(() => "?").join(",")}) AND seq >= ? LIMIT 1`;
        if (nextSeq === cache.nextSeq || !db.prepare(changed).get(pid, ...types, cache.nextSeq)) {
          cache.nextSeq = nextSeq;
          return cache.quota.readAdmission();
        }
      }
      const inputs = new Set<string>();
      const blobs = { read: (digest: string) => readBody(db, dir, digest) };
      const quota = new QuotaRegistry(
        {
          records: (after, types) => {
            for (const type of types) if (affectsAdmission(type)) inputs.add(type);
            return readEventRows(db, blobs, generation, after, types);
          },
          cursorFor: ({ partition, epoch, seq }) => encodeJournalCursor(partition, epoch, seq),
          append: readOnly,
          appendBatch: readOnly,
        },
        [],
        undefined,
        undefined,
        undefined,
        { currentPayer: () => null },
      );
      cache = meta?.["value"] && file.ino ? { key, nextSeq, quota, types: [...inputs] } : undefined;
      return quota.readAdmission();
    } finally {
      db.close();
    }
  };
}
