import { lstat, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { globalRunStores, userConfigDir } from "@claudexor/util";
import type { RunFilesReader, RunFilesTarget } from "@claudexor/workspace";
import { addNativeSessions } from "./native-run-sessions.js";
import { RETIRING } from "./retention-removal.js";
import { readRuns } from "./retention-run-files.js";

async function optionalStat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
async function directories(path: string): Promise<string[]> {
  const stat = await optionalStat(path);
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error(`native references require a plain directory: ${path}`);
  return (await readdir(path, { withFileTypes: true })).flatMap((entry) => {
    if (entry.isSymbolicLink())
      throw new Error(`native references cannot follow ${join(path, entry.name)}`);
    return entry.isDirectory() ? [entry.name] : [];
  });
}
/** Every retained run can be a continuation source. A corrupt or unreadable
 * capsule/resumable record aborts the entire native pass BEFORE any unlink.
 * A run that `past` names is read only as the source of another. */
export async function retainedNativeSessions(
  sessions: Map<string, Set<string>>,
  ignoredRunIds: ReadonlySet<string> = new Set(),
  signal?: AbortSignal,
  runDirs: ReadonlySet<string> = new Set(),
  seen = new Set<string>(),
  reader?: RunFilesReader,
  past: (runId: string) => boolean = () => false,
): Promise<Map<string, Set<string>>> {
  const wanted = (dir: string) => !seen.has(dir) && !ignoredRunIds.has(basename(dir));
  let sources = new Set<string>();
  const read = async (runs: AsyncIterable<RunFilesTarget> | Iterable<RunFilesTarget>) => {
    for await (const [{ dir }, row] of readRuns("native", runs, reader, signal)) {
      if (!row) continue;
      seen.add(dir);
      addNativeSessions(sessions, row);
      for (const source of row.sources) sources.add(source);
    }
  };
  async function* stored(): AsyncGenerator<RunFilesTarget> {
    const projects = join(userConfigDir(), "projects");
    const runStores: string[] = [];
    for (const hash of await directories(projects))
      if (/^[0-9a-f]{64}$/.test(hash)) runStores.push(join(projects, hash, "runs"));
    // The folderless Ask and one-shot stores hold retained runs too (#503).
    runStores.push(...globalRunStores().map((store) => store.runsDir));
    for (const runs of runStores) {
      signal?.throwIfAborted();
      for (const id of await directories(runs)) {
        const dir = join(runs, id);
        if (id !== RETIRING && !past(id) && wanted(dir)) yield { dir };
      }
    }
  }
  await read(stored());
  for (const dir of runDirs) if (!past(basename(dir))) sources.add(dir);
  // Terminal ancestry is immutable: each ancestor is read once, wherever it is stored.
  while (sources.size > 0) {
    const next = [...sources].filter(wanted).map((dir) => ({ dir }));
    sources = new Set();
    await read(next);
  }
  return sessions;
}
