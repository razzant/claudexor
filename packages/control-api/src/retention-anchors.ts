import { lstatSync, unlinkSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setImmediate as yieldToAdmission } from "node:timers/promises";
import type { GcHold } from "@claudexor/schema";
import { measureSection, measureWork } from "@claudexor/util";
import type { RunFilesReader, RunFilesTarget } from "@claudexor/workspace";
import { RETIRING } from "./retention-removal.js";
import { readRuns } from "./retention-run-files.js";
import type { RetentionDeps, RetentionProject } from "./retention.js";

/** A held namespace keeps its own anchors too; the name scan still reads its runs. */
export function retentionDeferral(
  deps: Pick<RetentionDeps, "deferredRuntimes" | "heldRuntimes" | "onTruncated">,
  holds: GcHold[],
) {
  // A namespace whose registration changed during this pass keeps everything (#503).
  const heldNamespaces = new Set<string>();
  const deferred = (project: RetentionProject) => {
    const runtime = dirname(project.runsDir);
    if (deps.heldRuntimes?.().has(runtime)) return true;
    if (!deps.deferredRuntimes?.().has(runtime)) return false;
    if (!heldNamespaces.has(runtime)) {
      heldNamespaces.add(runtime);
      holds.push({
        class: "references_changed",
        count: 1,
        example: `namespace ${project.root} kept: its registration or delivery changed during this pass`,
      });
      deps.onTruncated?.();
    }
    return true;
  };
  return deferred;
}

function plainDirectory(path: string): boolean {
  try {
    if (lstatSync(path).isDirectory()) return true;
    throw new Error(`${path} is not a plain directory`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Check whether any project namespace holds an anchor object file older than `cutoff`
 * before reading every surviving run directory in `survivingAnchorIds`. */
export async function hasDueRunAnchors(
  projects: readonly RetentionProject[],
  cutoff: number,
  isDeferred: (project: RetentionProject) => boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  for (const project of projects) {
    signal?.throwIfAborted();
    if (project.namespaceMaintenance === false || isDeferred(project)) continue;
    const runtime = dirname(project.runsDir);
    const anchors = join(runtime, "anchors");
    const objects = join(anchors, "objects");
    let entries;
    try {
      const present = measureSection("retention.inventory", () =>
        [runtime, anchors, objects].every(plainDirectory),
      );
      if (!present) continue;
      entries = await readdir(objects, { withFileTypes: true });
    } catch {
      // Let the per-project cleanup loop classify any broken runtime path.
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/^([0-9a-f]{64})\.(?:patch|pair)$/.test(entry.name)) continue;
      await yieldToAdmission();
      signal?.throwIfAborted();
      try {
        const stat = lstatSync(join(objects, entry.name));
        if (stat.isFile() && stat.mtimeMs < cutoff) return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
      }
    }
  }
  return false;
}

/** References are install-wide: an exact object may live in a different namespace.
 * Unreadable evidence of any run throws, and every anchor stays. */
export async function survivingAnchorIds(
  projects: readonly RetentionProject[],
  deleted: ReadonlySet<string>,
  signal?: AbortSignal,
  reader?: RunFilesReader,
): Promise<Set<string>> {
  async function* survivors(): AsyncGenerator<RunFilesTarget> {
    for (const { runsDir } of projects) {
      signal?.throwIfAborted();
      const present = measureSection("retention.inventory", () =>
        [dirname(runsDir), runsDir].every(plainDirectory),
      );
      if (!present) continue;
      for (const entry of await readdir(runsDir, { withFileTypes: true })) {
        const dir = join(runsDir, entry.name);
        if (entry.name === RETIRING || deleted.has(dir)) continue;
        if (entry.isSymbolicLink()) throw new Error(`linked run ${dir}`);
        if (entry.isDirectory()) yield { dir };
      }
    }
  }
  const ids = new Set<string>();
  for await (const [, named] of readRuns("anchors", survivors(), reader, signal))
    for (const id of named) ids.add(id);
  return ids;
}

/** Unnamed run-owned anchors share the run age window. No await may separate
 * the fresh mtime/link-count check from unlink (publication touches on reuse too). */
export async function pruneRunAnchors(input: {
  runtime: string;
  named: ReadonlySet<string>;
  cutoff: number;
  dryRun: boolean;
  planned: Map<string, number>;
  current: () => boolean;
  signal?: AbortSignal;
}): Promise<number> {
  const anchors = join(input.runtime, "anchors");
  const objects = join(anchors, "objects");
  if (![input.runtime, anchors, objects].every(plainDirectory)) return 0;
  const parents = [input.runtime, anchors, objects].map((path) => ({
    path,
    stat: lstatSync(path),
  }));
  let bytes = 0;
  for (const entry of await readdir(objects, { withFileTypes: true })) {
    // Patch anchors and object-pair anchors (#535) share one id space and age window.
    const anchor = /^([0-9a-f]{64})\.(?:patch|pair)$/.exec(entry.name);
    if (!entry.isFile() || !anchor) continue;
    if (input.named.has(`sha256:${anchor[1]}`)) continue;
    await yieldToAdmission();
    if (input.signal?.aborted) break;
    const freed = measureSection("retention.inventory", () => {
      for (const parent of parents) {
        const current = lstatSync(parent.path);
        if (
          !current.isDirectory() ||
          current.dev !== parent.stat.dev ||
          current.ino !== parent.stat.ino
        )
          throw new Error(`anchor directory changed: ${parent.path}`);
      }
      const path = join(objects, entry.name);
      const observed = lstatSync(path);
      if (!observed.isFile() || observed.mtimeMs >= input.cutoff) return 0;
      if (!input.current()) return null;
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.mtimeMs >= input.cutoff) return 0;
      const key = `${stat.dev}:${stat.ino}`;
      const unlinks = input.dryRun ? (input.planned.get(key) ?? 0) : 0;
      if (!input.dryRun)
        measureWork({ operation: "store.unlink", site: "anchor" }, () => unlinkSync(path));
      else input.planned.set(key, unlinks + 1);
      return stat.nlink === unlinks + 1 ? stat.size : 0;
    });
    if (freed === null) break;
    bytes += freed;
  }
  return bytes;
}
