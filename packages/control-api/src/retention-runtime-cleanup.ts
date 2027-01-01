import { existsSync } from "node:fs";
import { setImmediate as yieldToAdmission } from "node:timers/promises";
import { dirname, join } from "node:path";
import type { ControlGcReceipt, GcRunDeletion } from "@claudexor/schema";
import { measureSection, prunePatchObjects, redactSecrets } from "@claudexor/util";
import {
  pruneProjectObjectStore,
  type PreparationQuietRead,
  type RunFilesReader,
} from "@claudexor/workspace";
import { hasDueRunAnchors, pruneRunAnchors, survivingAnchorIds } from "./retention-anchors.js";
import { pruneEmptyRuntimeDirectories } from "./retention-directories.js";
import type { RetentionProject } from "./retention.js";

const DEFAULT_MAX_COLD_GIT_STORE_SWEEPS = 50;
const COLD_GIT_STORE_PROBES_PER_TURN = 50;
let coldGitStoreCursor = 0;

export async function sweepProjectRuntimeArtifacts(input: {
  projects: readonly RetentionProject[];
  deletedRuns: readonly GcRunDeletion[];
  runCutoff: number;
  startedAt: string;
  dryRun: boolean;
  plannedUnlinks: Map<string, number>;
  anchorsHeld: boolean;
  maxColdGitStoreSweepsPerPass?: number;
  preparationQuiet?: PreparationQuietRead;
  readRunFiles?: RunFilesReader;
  signal?: AbortSignal;
  deferredRuntimes?: () => ReadonlySet<string>;
  heldRuntimes?: () => ReadonlySet<string>;
  deferred: (project: RetentionProject) => boolean;
  proofCurrent: () => boolean;
  refreshProof: () => Promise<void>;
  isInvalidated: () => boolean;
  holds: ControlGcReceipt["holds"];
  errors: string[];
}): Promise<{ freedBytes: number; effectsUnknown: boolean }> {
  let freedBytes = 0;
  let effectsUnknown = false;
  let namedAnchors: Set<string> | undefined;

  const isSkippedRuntime = (runtime: string) =>
    Boolean(input.deferredRuntimes?.().has(runtime) || input.heldRuntimes?.().has(runtime));

  if (!input.anchorsHeld && input.proofCurrent()) {
    try {
      const dueAnchors = await hasDueRunAnchors(
        input.projects,
        input.runCutoff,
        (project) => isSkippedRuntime(dirname(project.runsDir)),
        input.signal,
      );
      if (dueAnchors) {
        namedAnchors = await survivingAnchorIds(
          input.projects,
          new Set(
            input.deletedRuns.flatMap((run) =>
              input.projects
                .filter((project) => project.root === run.project_root)
                .map((project) => join(project.runsDir, run.run_id)),
            ),
          ),
          input.signal,
          input.readRunFiles,
        );
      }
    } catch (error) {
      const example = `anchors kept: ${redactSecrets(String(error))}`;
      input.holds.push({ class: "anchor_references_unreadable", count: 1, example });
      input.errors.push(example);
    }
  }

  const deletedProjectRoots = new Set(input.deletedRuns.map((run) => run.project_root));
  const maxColdSweeps = input.maxColdGitStoreSweepsPerPass ?? DEFAULT_MAX_COLD_GIT_STORE_SWEEPS;
  const selectedColdStores = new Set<string>();
  const totalProjects = input.projects.length;
  let nextColdCursor = coldGitStoreCursor;
  if (totalProjects > 0 && maxColdSweeps > 0) {
    const start = coldGitStoreCursor % totalProjects;
    let inspected = 0;
    let probes = 0;
    while (inspected < totalProjects && selectedColdStores.size < maxColdSweeps) {
      if (input.isInvalidated() || input.signal?.aborted) break;
      const project = input.projects[(start + inspected) % totalProjects]!;
      inspected += 1;
      const runtime = dirname(project.runsDir);
      if (
        selectedColdStores.has(runtime) ||
        project.namespaceMaintenance === false ||
        deletedProjectRoots.has(project.root) ||
        isSkippedRuntime(runtime) ||
        input.deferred(project)
      ) {
        continue;
      }
      if (probes > 0 && probes % COLD_GIT_STORE_PROBES_PER_TURN === 0) {
        await yieldToAdmission();
        if (input.isInvalidated() || input.signal?.aborted) {
          inspected -= 1;
          break;
        }
      }
      probes += 1;
      if (existsSync(join(runtime, "git-store", "objects"))) {
        selectedColdStores.add(runtime);
      }
    }
    nextColdCursor = (start + inspected) % totalProjects;
  }

  let abortedEarly = false;
  for (const project of input.projects) {
    try {
      if (input.isInvalidated() || input.signal?.aborted) {
        abortedEarly = true;
        break;
      }
      await input.refreshProof();
      if (!input.proofCurrent()) {
        abortedEarly = true;
        break;
      }
      if (project.namespaceMaintenance === false || input.deferred(project)) continue;
      const runtime = dirname(project.runsDir);
      if (namedAnchors) {
        freedBytes += await pruneRunAnchors({
          runtime,
          named: namedAnchors,
          cutoff: input.runCutoff,
          dryRun: input.dryRun,
          planned: input.plannedUnlinks,
          current: () => input.proofCurrent() && !input.deferred(project),
          signal: input.signal,
        });
      }
      freedBytes += await prunePatchObjects(
        runtime,
        input.dryRun,
        input.plannedUnlinks,
        input.signal,
      );
      const retiredOwners = new Set(
        input.deletedRuns
          .filter((run) => run.project_root === project.root)
          .map((run) => join(project.runsDir, run.run_id)),
      );
      if (retiredOwners.size > 0 || selectedColdStores.has(runtime)) {
        const pruned = await pruneProjectObjectStore(runtime, {
          dryRun: input.dryRun,
          retiredOwners,
          retireEmpty: true,
          ...(input.preparationQuiet ? { quiet: input.preparationQuiet } : {}),
        });
        freedBytes += pruned.freedBytes;
        if (pruned.unread)
          input.errors.push(
            `runtime cleanup ${join(runtime, "git-store")}: could not verify which Git objects are still in use, so nothing was deleted. A damaged object repeats this on every pass.`,
          );
      }
      if (!input.dryRun && input.proofCurrent()) {
        measureSection("retention.inventory", () =>
          pruneEmptyRuntimeDirectories(runtime, Date.parse(input.startedAt), (path, error) =>
            input.errors.push(
              `runtime cleanup ${path}: ${error instanceof Error ? error.message : String(error)}`,
            ),
          ),
        );
      }
    } catch (error) {
      if (!input.dryRun) effectsUnknown = true;
      input.errors.push(
        `runtime cleanup: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await yieldToAdmission();
  }

  if (
    !input.dryRun &&
    !abortedEarly &&
    !input.isInvalidated() &&
    !input.signal?.aborted &&
    totalProjects > 0 &&
    maxColdSweeps > 0
  ) {
    coldGitStoreCursor = nextColdCursor;
  }

  return { freedBytes, effectsUnknown };
}
