import { setImmediate as yieldToAdmission } from "node:timers/promises";
import { measureSection } from "@claudexor/util";
import {
  readRunFiles,
  type RunFileRows,
  type RunFilesRead,
  type RunFilesReader,
  type RunFilesTarget,
} from "@claudexor/workspace";

const PAGE_RUNS = 256;
const SECTION = {
  keep: "retention.candidate",
  anchors: "retention.anchors",
  native: "retention.native",
} as const;

/** The caller without a maintenance worker: one run, then a turn for its other work. */
const inline: RunFilesReader = async (read, runs) => {
  await yieldToAdmission();
  return [measureSection(SECTION[read], () => readRunFiles(read, runs[0]!))];
};

/** Every run of `runs` with its row, read in bounded pages. A failed page ends the walk. */
export async function* readRuns<K extends RunFilesRead, T extends RunFilesTarget>(
  read: K,
  runs: AsyncIterable<T> | Iterable<T>,
  reader: RunFilesReader = inline,
  signal?: AbortSignal,
): AsyncGenerator<[run: T, row: RunFileRows[K]]> {
  const rowsOf = async function* (page: readonly T[]): AsyncGenerator<[T, RunFileRows[K]]> {
    const targets = page.map(({ dir, evidence }) => ({ dir, evidence }));
    for (let at = 0; at < page.length;) {
      signal?.throwIfAborted();
      for (const row of await reader(read, targets.slice(at), signal)) yield [page[at++]!, row];
    }
  };
  let page: T[] = [];
  for await (const run of runs) {
    page.push(run);
    if (page.length < PAGE_RUNS) continue;
    yield* rowsOf(page);
    page = [];
  }
  yield* rowsOf(page);
}
