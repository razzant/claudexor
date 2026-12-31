/**
 * The folder a start gives its agents and an earlier run may have worked in: the thread's
 * tree, a caller-owned root, the live project, or the kept copy a `continueFrom` adopts.
 * If a daemon crashed around that run and its processes were never confirmed gone, two
 * agents could write into one folder. So before anything is prepared there, what still
 * runs in it is ended (`run-scope-recheck.ts`), and a process that is found and cannot be
 * confirmed stopped refuses the start (#888). The start then records its own folder, for
 * the same question after a crash of this daemon.
 */
import { waitForRead } from "@claudexor/core";
import { noProjectRepoRoot } from "@claudexor/util";
import type { CommandQueries, ProjectThreadPort } from "@claudexor/daemon";
import type { RunInput } from "@claudexor/orchestrator";
import {
  ControlRunStartRequest,
  resolveRunAccess,
  type AccessProfile,
  type Thread,
} from "@claudexor/schema";
import { accessOfRun, copiesOfRun } from "@claudexor/workspace";
import type { DaemonRunScopeIndex } from "./run-scope-index.js";
import type { PlacedRun, PlaceUnrecorded, UnclearedRun } from "./run-scope-recheck.js";
import { stoppedBeforeRun } from "./run-start-acceptance.js";
import { reusedExecutionFolder } from "./thread-execution-workspace.js";
import { isPreparationId } from "./thread-preparation-scope.js";
import { windowsEnvelopeFolders } from "./windows-job-reuse.js";

/** What a recorded request tells about the folder its run worked in. */
const RecordedStart = ControlRunStartRequest.pick({
  mode: true,
  access: true,
  scope: true,
  execution: true,
  threadId: true,
  continueFrom: true,
}).strip();

/** Where a run of an older engine worked, whose index row names no folder. Its request tells the
 * folder it asked for at once. Its own files add the copies it held or made: checks of live work run
 * in such a copy too. Null when no record tells. */
function placeRun(
  run: { runId: string; runDir?: string; taskId?: string },
  past: ReturnType<typeof RecordedStart.parse>,
  thread: Thread | undefined,
): PlacedRun | null {
  // Access it left out went by the default of its day, and today's tells nothing of that. Until its
  // files do, it is taken for writing: only what writes can harm.
  const folder = reusedExecutionFolder(past, thread, "workspace_write");
  const folders = folder ? [folder] : [];
  const { runDir } = run;
  const { scope, access: asked } = past;
  const reads = resolveRunAccess(past, "workspace_write").effective === "readonly";
  if (scope.kind !== "project" || reads) return { folders };
  const mayHaveRead =
    asked || folder ? undefined : reusedExecutionFolder(past, thread, "readonly")!;
  // It may have gone on in a copy that it handed on since.
  const tookOver = !folder && past.continueFrom !== undefined;
  if (!runDir) return tookOver || mayHaveRead ? null : { folders };
  return {
    folders,
    mayHaveRead,
    more: async (going) => {
      const access = asked ?? (await accessOfRun(runDir, going));
      if (access === "readonly") return mayHaveRead ? [mayHaveRead] : [];
      // Without its access on record, a copy that its session names may be one it only read about.
      const tookOverOf = tookOver && access ? scope.root : undefined;
      const copies = await copiesOfRun({ ...run, runDir, tookOverOf }, going);
      return copies.length > 0 || !(tookOver || (mayHaveRead && !access)) ? copies : null;
    },
  };
}

/** Ids one addressed command selection takes at most. */
const IDS_AT_ONCE = 1000;
/** Processes a refusal names at most; of the others it says how many they are. */
const NAMED_PROCESSES = 10;

function stillInUse(folder: string, held: readonly UnclearedRun[]): Error {
  const all = held.flatMap(({ runId, pids }) => pids.map((pid) => ({ pid, runId })));
  const processes = all.slice(0, NAMED_PROCESSES);
  const omitted = all.length - processes.length;
  const named = processes.map(({ pid, runId }) => `process ${pid} of run ${runId}`).join(", ");
  return Object.assign(
    // A refusal is kept and answered with a bounded text: the folder, which can be long, is last.
    new Error(
      `Could not confirm stopped: ${named}${omitted > 0 ? ` and ${omitted} more` : ""}. No agent ` +
        "was started: processes left from before the engine restarted may still change files in " +
        `${folder}.`,
    ),
    {
      status: 409,
      code: "workspace_still_in_use",
      retryable: true,
      requiredActions: [
        "Start it again: Claudexor looks again and stops what it can before an agent gets this folder.",
        "If the refusal repeats, start the work in another folder.",
      ],
      context: { processes, omitted, folder },
    },
  );
}

function accessChanged(from: AccessProfile, to: AccessProfile): Error {
  return Object.assign(
    new Error(
      `No agent was started: the default access of this project changed from ${from} to ${to} ` +
        `while the start was being prepared, and its folder was chosen for ${from}.`,
    ),
    {
      status: 409,
      code: "access_default_changed",
      retryable: true,
      requiredActions: ["Start it again: it then goes by the current default access."],
    },
  );
}

export function reusedFolder(start: {
  request: ControlRunStartRequest;
  continuation: Pick<NonNullable<RunInput["continuation"]>, "adopt">;
  accessDefault: AccessProfile;
  protectedPaths: readonly string[];
  threads: Pick<ProjectThreadPort, "getThread">;
  commands: Pick<CommandQueries, "select">;
  index: Pick<DaemonRunScopeIndex, "checksFolders" | "recheckFolder" | "recordFolder"> &
    Partial<Pick<DaemonRunScopeIndex, "windowsJobsDir">>;
  signal: AbortSignal;
  /** The job holds a deadline: its turn can be sent again, but never replayed by Retry. */
  deadlineHeld: boolean;
}) {
  const { request, continuation, accessDefault, threads, commands, index, signal } = start;
  if (!index.checksFolders) return undefined;
  /** The folder this start itself gets. Null for work in copies of its own, undefined for a
   * tree whose address only its preparation tells. */
  const own = () => {
    const thread = request.threadId ? threads.getThread(request.threadId) : undefined;
    return reusedExecutionFolder(request, thread, accessDefault, start.protectedPaths);
  };
  /** The kept copy a continuation goes on in: only Git work in a copy of its own adopts one,
   * a question or live work of the same chain gets the project. */
  const kept =
    continuation.adopt && own() === null && request.execution.workspaceKind !== "directory"
      ? continuation.adopt.envelope
      : undefined;
  const keptFolders = (): string[] => {
    if (!kept) return [];
    if (!index.windowsJobsDir?.()) return [kept.worktree_path];
    try {
      return windowsEnvelopeFolders(kept);
    } catch (cause) {
      throw refusal(
        Object.assign(
          new Error("Cannot locate the retained workspace's Git directory", { cause }),
          {
            status: 409,
            code: "continuation_evidence_unavailable",
            retryable: true,
            requiredActions: ["Restore the worktree's Git registration and retry Continue."],
            context: { folder: kept.worktree_path },
          },
        ),
      );
    }
  };

  const place: PlaceUnrecorded = (runIds, going) => {
    // A preparation has a hold of its own on the tree it was making.
    const preparations = runIds.filter(isPreparationId);
    const told = new Map<string, PlacedRun>(preparations.map((id) => [id, { folders: [] }]));
    const asked = new Map<string, Thread | undefined>();
    const threadOf = (id: string) => {
      if (!asked.has(id)) asked.set(id, threads.getThread(id));
      return asked.get(id);
    };
    for (let at = 0; at < runIds.length && going(); at += IDS_AT_ONCE)
      for (const { runId, runDir, taskId, params } of commands.select({
        ids: runIds.slice(at, at + IDS_AT_ONCE),
      })) {
        const past = going() ? RecordedStart.safeParse(params).data : undefined;
        const thread = past?.threadId ? threadOf(past.threadId) : undefined;
        // Nothing is guessed once the thread that knew is gone.
        if (!runId || !past || (past.threadId && !thread)) continue;
        const placed = placeRun({ runId, runDir, taskId }, past, thread);
        if (placed) told.set(runId, placed);
      }
    return told;
  };
  /** A job that holds a deadline is never replayed, so its refused turn must not wait for a
   * Retry: answers to a plan, for one, could not be sent again either. */
  const refusal = (error: unknown): unknown =>
    start.deadlineHeld && error instanceof Error
      ? Object.assign(error, { turnRetryable: false })
      : error;
  /** A stop ends the wait at once; what was asked then ends by itself and acts no more. */
  const untilStopped = <T>(work: Promise<T>): Promise<T> =>
    waitForRead(work, signal).catch((error: unknown) => {
      throw signal.aborted ? stoppedBeforeRun(signal, start.deadlineHeld) : refusal(error);
    });
  /** Runs nothing could be learned about in time: the start goes on and says so. */
  const unconfirmed: string[] = [];
  const look = async (folder: string): Promise<void> => {
    const uncleared = await untilStopped(index.recheckFolder(folder, signal, place));
    const held = uncleared.filter((run) => run.pids.length > 0);
    if (held.length > 0) throw refusal(stillInUse(folder, held));
    unconfirmed.push(...uncleared.map((run) => run.runId));
  };
  const projectRoot = request.scope.kind === "project" ? request.scope.root : undefined;
  return {
    unconfirmed,
    /** Asked before the start prepares its workspace. */
    async recheck(): Promise<void> {
      if (kept) {
        for (const folder of keptFolders()) await look(folder);
      } else {
        const folder = own();
        if (folder) await look(folder);
      }
    },
    /** Asked by the preparation that alone tells the folder, before it touches it. */
    beforeUse: own() === undefined ? look : undefined,
    /** Windows only: check the project root before isolated-thread prep auto-initializes it. */
    beforeProjectMutation:
      index.windowsJobsDir?.() && projectRoot ? () => look(projectRoot) : undefined,
    /** Asked once the workspace is resolved, before an agent is launched in it. The copy a
     * run may leave to a successor is recorded where it is made or adopted. On Windows, fresh
     * isolated and no-project runs also record their known root (and adopted copy) before
     * commands run so a pending Job ticket is never left unplaced. */
    async record(marker: string, resolved: string | undefined): Promise<void> {
      const planned = own();
      const folders: string[] = [];
      if (planned !== null) {
        const folder = resolved ?? planned;
        if (folder) folders.push(folder);
      } else if (index.windowsJobsDir?.()) {
        folders.push(resolved ?? projectRoot ?? noProjectRepoRoot());
        const adopted = keptFolders();
        // The new run may have waited since admission; confirm a shared Git
        // placement again before handing over the scope and the retained copy.
        if (adopted.length > 1) {
          for (const folder of adopted) await look(folder);
        }
        folders.push(...adopted);
      }
      for (const folder of new Set(folders)) {
        const recorded = index.recordFolder(marker, folder);
        if (recorded) await untilStopped(recorded);
      }
    },
    /** Told the access the run gets, before it is announced. Reading and writing work can get
     * different folders, so a default changed meanwhile could skip the check above. */
    assertAccess(effective: AccessProfile): void {
      const planned = resolveRunAccess(request, accessDefault).effective;
      if ((effective === "readonly") !== (planned === "readonly"))
        throw refusal(accessChanged(planned, effective));
    },
  };
}
