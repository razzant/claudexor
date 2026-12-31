import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { ControlRunStartRequest, SCHEMA_VERSION, Thread } from "@claudexor/schema";
import { continuationForRun } from "./continue-from-run.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mintRunScopeMarker, type ScopeReapOutcome } from "@claudexor/core";
import { projectRuntimeDir } from "@claudexor/util";
import {
  confirmThreadRelease,
  ensureGitRepository,
  envelopeBaseOf,
  WorkspaceManager,
  ensureThreadWorktree,
  readThreadPreparation,
  recordDigest,
  threadPreparationRecordPath,
} from "@claudexor/workspace";
import { runStartupCrashGc } from "./daemon-lifecycle.js";
import { jobTicketName, recoverJobTickets } from "../../core/src/windows-job-ticket.js";
import {
  assertRecoveryReady,
  holdUnrecoveredRun,
  sweepOrphanWorkspaces,
} from "./orphan-sweeper.js";
import { reusedFolder } from "./reused-folder.js";
import { DaemonRunScopeIndex, daemonRunScopeIndex } from "./run-scope-index.js";
import { resolveThreadExecutionWorkspace } from "./thread-execution-workspace.js";
import {
  preparationQuietFor,
  threadPreparationScope,
  withinPreparationScope,
} from "./thread-preparation-scope.js";
import { threadPurgeEffect } from "./thread-purge.js";

const marker = mintRunScopeMarker();
const reason = "Windows Job termination not confirmed";
const unsettled: ScopeReapOutcome = {
  coverage: "tree_only",
  census: "unsupported",
  censusFailure: null,
  ended: [],
  survivors: [],
  unreadable: [],
  reusedGroups: [],
  settled: false,
  incomplete: true,
  completeness: "not_provable",
  completenessReason: reason,
  restricted: false,
  durationMs: 1,
};

describe("Windows Job preparation and cleanup without a surviving PID", () => {
  let root: string, project: string, jobs: string, ticket: string, tree: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cx-job-prep-"));
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", join(root, "config"));
    project = join(root, "project");
    mkdirSync(project);
    writeFileSync(join(project, "a.txt"), "contents\n");
    jobs = join(root, "windows-jobs");
    mkdirSync(jobs);
    ticket = join(jobs, `${marker}.fixture.pending`);
    tree = join(projectRuntimeDir(project), "threads", "th", "tree");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }, 0);

  it("keeps a completed tree held; neither a missing index row nor confirmation frees a pending Job", async () => {
    const quiet = preparationQuietFor({ list: () => [] }, jobs);
    await expect(
      ensureThreadWorktree(project, "th", {
        beforeUse: async () => expect(existsSync(ticket)).toBe(false),
        openScope: async () => ({ marker }),
        settleScope: async () => {
          writeFileSync(ticket, "");
          return unsettled;
        },
        quiet,
      }),
    ).rejects.toMatchObject({
      code: "termination_unconfirmed",
      context: { preparation: { unresolved: [reason] } },
    });
    expect(readThreadPreparation(tree)).toMatchObject({
      complete: true,
      held: { reason: "scope_unsettled" },
    });
    const path = threadPreparationRecordPath(tree);
    const bytes = readFileSync(path);
    const input = { quiet, digest: recordDigest(bytes), readWriter: null };
    await expect(confirmThreadRelease(project, tree, input)).resolves.toMatchObject({
      outcome: "refused",
      reasons: [reason],
    });
    expect(readFileSync(path)).toEqual(bytes);
    rmSync(ticket);
    await expect(confirmThreadRelease(project, tree, input)).resolves.toMatchObject({
      outcome: "completed",
    });
    expect(existsSync(join(tree, ".git"))).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it("does not clean up even an early failed preparation under the ordinary platform limit", async () => {
    const controller = new AbortController();
    await expect(
      ensureThreadWorktree(project, "th", {
        signal: controller.signal,
        openScope: async () => {
          controller.abort("stop");
          return { marker };
        },
        settleScope: async () => unsettled,
        quiet: async () => ({ status: "quiet", unproven: "no census" }),
      }),
    ).rejects.toThrow(reason);
    expect(readThreadPreparation(tree)).toMatchObject({ early: true, scope: { marker } });
  });

  it("refuses handoff without a new tree, but not for unsupported census alone", async () => {
    const work = (outcome: ScopeReapOutcome) =>
      withinPreparationScope(
        {
          openScope: async () => ({ marker }),
          settleScope: async () => outcome,
          closeAfter: async (error) => error,
        },
        true,
        async () => "ready",
      );
    await expect(work(unsettled)).rejects.toMatchObject({ status: 409 });
    await expect(
      work({ ...unsettled, incomplete: false, completenessReason: "no census" }),
    ).resolves.toBe("ready");
  });

  it("does not continue on a fresh copy when a pending Job deferred crash recovery", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: project, windowsHide: true });
    git("init", "-q");
    git("add", "a.txt");
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    );
    const runDir = join(root, "run");
    mkdirSync(runDir);
    const runId = "run-interrupted";
    const env = await new WorkspaceManager(project).create({
      taskId: "task-interrupted",
      attemptId: "a01",
      baseRef: "HEAD",
      custody: { runId, runDir },
    });
    const owner = join(envelopeBaseOf(env), "owner.json");
    const original = JSON.parse(readFileSync(owner, "utf8"));
    writeFileSync(owner, JSON.stringify({ ...original, pid: process.pid, started: "older" }));
    writeFileSync(join(env.worktree_path, "only-copy.txt"), "not in base");
    const resume = (id: string) =>
      continuationForRun(
        ControlRunStartRequest.parse({
          prompt: "",
          continueFrom: id,
          scope: { kind: "project", root: project },
        }),
        { getByRunId: () => ({ runId: id, runDir, state: "interrupted", params: {} }) },
      );
    // A terminal Git Job has no index row. Change only the measured boot,
    // never simulate the outcome of the ticket, sweep or continuation check.
    const probe = (n: number) => async () =>
      `cx-job-v1 0000000${n} 0123456789abcde${n} ${"a".repeat(160)}\n`;
    const boot = await recoverJobTickets(jobs, probe(1), vi.fn());
    expect(boot).toBeDefined();
    ticket = join(jobs, jobTicketName(marker, boot));
    writeFileSync(ticket, "");
    const start = async () => {
      const runScopes = new DaemonRunScopeIndex({
        path: join(root, "run-scopes.json"),
        windowsJobs: jobs,
        roots: () => [],
      });
      const remove = await runStartupCrashGc({ daemonDir: root, runScopes });
      await remove(new AbortController().signal);
      return runScopes;
    };
    await recoverJobTickets(jobs, probe(1), vi.fn());
    const same = await start();
    expect(existsSync(ticket)).toBe(true);
    await expect(same.recheckFolder(project, new AbortController().signal)).rejects.toMatchObject({
      status: 409,
    });
    expect(() => resume(runId)).toThrow(
      expect.objectContaining({ status: 409, code: "workspace_still_in_use", retryable: true }),
    );
    expect(resume("run-other").adopt).toBeNull();
    await recoverJobTickets(jobs, probe(2), vi.fn());
    expect(existsSync(ticket)).toBe(false);
    expect(() => resume(runId)).toThrow(/restart/i);
    // The ticket is gone, but a reused PID still prevents pointer recovery.
    await start();
    expect(() => resume(runId)).toThrow(expect.objectContaining({ status: 409 }));
    expect(resume("run-other").adopt).toBeNull();
    writeFileSync(owner, JSON.stringify({ ...original, pid: 999_999_990 }));
    const next = await start();
    await expect(next.recheckFolder(project, new AbortController().signal)).resolves.toEqual([]);
    const kept = resume(runId).adopt?.envelope;
    expect(kept?.id).toBe(env.id);
    expect(readFileSync(join(kept!.worktree_path, "only-copy.txt"), "utf8")).toBe("not in base");
  }, 120000);

  it("does not infer absence from an unreadable custody record during inventory", async () => {
    const base = join(projectRuntimeDir(project), "workspaces", "task", "a01");
    mkdirSync(base, { recursive: true });
    const record = join(base, "continuation-custody.json");
    writeFileSync(record, "{");
    const startup = (pending: boolean, withMatcher = false) =>
      runStartupCrashGc({
        daemonDir: root,
        runScopes: {
          settleDeadOwners: async () => [],
          ...(withMatcher
            ? {
                windowsJobCheck: async () => ({
                  pending,
                  isBlocked: async () => false,
                }),
              }
            : { hasPendingWindowsJobs: async () => pending }),
        },
      });
    const resume = () =>
      continuationForRun(ControlRunStartRequest.parse({ prompt: "", continueFrom: "run-old" }), {
        getByRunId: () => ({ runId: "run-old", runDir: root, state: "interrupted", params: {} }),
      });
    await startup(true);
    expect(resume).toThrow(/restart/i);
    expect(readFileSync(record, "utf8")).toBe("{");
    await startup(true, true);
    expect(resume).toThrow(/restart/i);
    expect(readFileSync(record, "utf8")).toBe("{");
    await startup(false);
    expect(resume).toThrow(/restart/i);
    // POSIX sweep (pendingJobs undefined) never arms Windows recovery holds on gaps.
    await sweepOrphanWorkspaces(undefined, undefined);
    expect(() => assertRecoveryReady("run-old")).not.toThrow();
    rmSync(record);
    await startup(false);
    expect(resume().adopt).toBeNull();
  });

  it("defers orphan release and purge without an index row, then permits both", async () => {
    const index = new DaemonRunScopeIndex({
      path: join(root, "run-scopes.json"),
      roots: () => [],
      windowsJobs: jobs,
    });
    vi.spyOn(daemonRunScopeIndex(), "hasPendingWindowsJobs").mockImplementation(() =>
      index.hasPendingWindowsJobs(),
    );
    const runtime = projectRuntimeDir(project);
    const base = join(runtime, "workspaces", "task", "a01");
    const lane = join(runtime, "lanes", "th");
    mkdirSync(lane, { recursive: true });
    mkdirSync(base, { recursive: true });
    const owner = join(base, "owner.json");
    writeFileSync(
      owner,
      JSON.stringify({
        pid: 999_999_990,
        envelope_id: "env-task",
        workspace_mode: "isolated",
        execution_root: project,
      }),
    );
    writeFileSync(join(base, "private-clone-v1"), "");
    const sweep = async () => {
      const remove = await runStartupCrashGc({ daemonDir: root, runScopes: index });
      await remove(new AbortController().signal);
    };
    const purge = () => threadPurgeEffect(project)({ id: "th", repo: null } as never);
    writeFileSync(ticket, "");
    await sweep();
    await expect(purge()).rejects.toThrow(reason);
    expect(existsSync(owner)).toBe(true);
    expect(existsSync(lane)).toBe(true);
    rmSync(ticket);
    await sweep();
    await purge();
    expect(existsSync(base)).toBe(false);
    expect(existsSync(lane)).toBe(false);
  });

  it("recovers project B Continue custody on the same boot while holding project A and keeping global deletion protection", async () => {
    const init = (dir: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "a.txt"), "base\n");
      const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, windowsHide: true });
      git("init", "-q");
      git("add", "a.txt");
      git(
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        "base",
      );
    };
    const projectB = join(root, "project-b");
    init(project);
    init(projectB);
    const runDirA = join(root, "run-a");
    const runDirB = join(root, "run-b");
    const runDirBClean = join(root, "run-b-clean");
    for (const d of [runDirA, runDirB, runDirBClean]) mkdirSync(d);
    const envA = await new WorkspaceManager(project).create({
      taskId: "task-a",
      attemptId: "a01",
      baseRef: "HEAD",
      custody: { runId: "run-a", runDir: runDirA },
    });
    const envB = await new WorkspaceManager(projectB).create({
      taskId: "task-b",
      attemptId: "a01",
      baseRef: "HEAD",
      custody: { runId: "run-b", runDir: runDirB },
    });
    const envBClean = await new WorkspaceManager(projectB).create({
      taskId: "task-b-clean",
      attemptId: "a01",
      baseRef: "HEAD",
      custody: { runId: "run-b-clean", runDir: runDirBClean },
    });
    writeFileSync(join(envA.worktree_path, "edit-a.txt"), "from-A");
    writeFileSync(join(envB.worktree_path, "edit-b.txt"), "from-B");
    for (const env of [envA, envB, envBClean]) {
      const ownerPath = join(envelopeBaseOf(env), "owner.json");
      const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
      writeFileSync(ownerPath, JSON.stringify({ ...owner, pid: 999_999_990 }));
    }
    const indexPath = join(root, "run-scopes.json");
    const prior = new DaemonRunScopeIndex({
      path: indexPath,
      windowsJobs: jobs,
      roots: () => [],
    });
    const opened = await prior.open("run-a");
    await prior.recordFolder(opened.marker, envA.worktree_path);
    const ticketA = join(jobs, `${opened.marker}.fixture.pending`);
    writeFileSync(ticketA, "");
    const next = new DaemonRunScopeIndex({
      path: indexPath,
      windowsJobs: jobs,
      roots: () => [],
    });
    vi.spyOn(daemonRunScopeIndex(), "hasPendingWindowsJobs").mockImplementation(() =>
      next.hasPendingWindowsJobs(),
    );
    const remove = await runStartupCrashGc({ daemonDir: root, runScopes: next });
    await remove(new AbortController().signal);

    // Project B Continue recovers its edited copy on the same boot.
    const resume = (id: string, dir: string, repo: string) =>
      continuationForRun(
        ControlRunStartRequest.parse({
          prompt: "",
          continueFrom: id,
          scope: { kind: "project", root: repo },
        }),
        { getByRunId: () => ({ runId: id, runDir: dir, state: "interrupted", params: {} }) },
      );
    const keptB = resume("run-b", runDirB, projectB).adopt?.envelope;
    expect(keptB?.id).toBe(envB.id);
    expect(readFileSync(join(keptB!.worktree_path, "edit-b.txt"), "utf8")).toBe("from-B");

    // Global deletion protection remains active: clean orphan B is NOT deleted and purge defers.
    expect(existsSync(envelopeBaseOf(envBClean))).toBe(true);
    await expect(threadPurgeEffect(projectB)({ id: "th-b", repo: null } as never)).rejects.toThrow(
      reason,
    );

    // Project A Continue is held with 409, even after ticket disappears belatedly without restart.
    expect(() => resume("run-a", runDirA, project)).toThrow(
      expect.objectContaining({ status: 409, code: "workspace_still_in_use" }),
    );
    rmSync(ticketA);
    expect(() => resume("run-a", runDirA, project)).toThrow(/restart/i);

    // After restart recovery runs, project A Continue adopts its original edited copy.
    const afterRestart = new DaemonRunScopeIndex({
      path: indexPath,
      windowsJobs: jobs,
      roots: () => [],
    });
    const removeAfter = await runStartupCrashGc({ daemonDir: root, runScopes: afterRestart });
    await removeAfter(new AbortController().signal);
    const keptA = resume("run-a", runDirA, project).adopt?.envelope;
    expect(keptA?.id).toBe(envA.id);
    expect(readFileSync(join(keptA!.worktree_path, "edit-a.txt"), "utf8")).toBe("from-A");
    await prior.settle("run-a", opened.marker);
  }, 120000);

  it("holds Continue before restart when unretained custody is reported and places thread preparation folders", async () => {
    const projectB = join(root, "project-b-prep");
    mkdirSync(projectB);
    const treeA = join(projectRuntimeDir(project), "threads", "th-a", "tree");
    const treeB = join(projectRuntimeDir(projectB), "threads", "th-b", "tree");
    const indexPath = join(root, "prep-scopes.json");
    const prior = new DaemonRunScopeIndex({
      path: indexPath,
      windowsJobs: jobs,
      roots: () => [],
    });
    const prep = threadPreparationScope(prior, "job-a", undefined, [project]);
    await prep.noteFolder?.(treeA);
    const { marker: prepMarker } = await prep.openScope();
    const prepTicket = join(jobs, `${prepMarker}.fixture.pending`);
    writeFileSync(prepTicket, "");

    const other = new DaemonRunScopeIndex({
      path: indexPath,
      windowsJobs: jobs,
      roots: () => [],
    });
    const signal = new AbortController().signal;
    await expect(other.recheckFolder(project, signal)).rejects.toMatchObject({ status: 409 });
    await expect(other.recheckFolder(treeA, signal)).rejects.toMatchObject({ status: 409 });
    await expect(other.recheckFolder(projectB, signal)).resolves.toEqual([]);
    await expect(other.recheckFolder(treeB, signal)).resolves.toEqual([]);

    // Pre-restart unretained hold blocks Continue on the affected run without blocking others.
    holdUnrecoveredRun("run-lost-helper");
    const runDir = join(root, "run-lost");
    mkdirSync(runDir);
    const resume = (id: string) =>
      continuationForRun(ControlRunStartRequest.parse({ prompt: "", continueFrom: id }), {
        getByRunId: () => ({ runId: id, runDir, state: "failed", params: {} }),
      });
    expect(() => resume("run-lost-helper")).toThrow(
      expect.objectContaining({ status: 409, code: "workspace_still_in_use" }),
    );
    expect(resume("run-healthy").adopt).toBeNull();

    rmSync(prepTicket);
    await prior.settle("thread-preparation:job-a", prepMarker);
  });

  it("rechecks uninitialized roots before auto-init on Windows, allows healthy Git and B, and stays no-op on POSIX", async () => {
    const projectB = join(root, "project-b-uninit");
    mkdirSync(projectB);
    writeFileSync(join(projectB, "b.txt"), "contents\n");
    const indexPath = join(root, "autoinit-scopes.json");
    const prior = new DaemonRunScopeIndex({
      path: indexPath,
      windowsJobs: jobs,
      roots: () => [],
    });
    const held = await prior.open("run-a");
    await prior.recordFolder(held.marker, project);
    const ticketA = join(jobs, `${held.marker}.fixture.pending`);
    writeFileSync(ticketA, "");

    const next = new DaemonRunScopeIndex({
      path: indexPath,
      windowsJobs: jobs,
      roots: () => [],
    });
    const signal = new AbortController().signal;

    // 1) New isolated thread on uninitialized project A refuses 409 BEFORE git init;
    //    uninitialized project B initializes cleanly and creates tree B.
    const makeThread = (id: string, dir: string) =>
      Thread.parse({
        schema_version: SCHEMA_VERSION,
        id,
        created_at: "2026-10-12T13:00:00.000Z",
        updated_at: "2026-10-12T13:00:00.000Z",
        repo: { root: dir, base_ref: "HEAD" },
        workspace: { mode: "isolated" },
      });
    const prepareIsolated = async (id: string, dir: string) => {
      const thread = makeThread(id, dir);
      const request = ControlRunStartRequest.parse({
        prompt: "work",
        threadId: thread.id,
        scope: { kind: "project", root: dir },
      });
      const folder = reusedFolder({
        request,
        continuation: { adopt: null },
        accessDefault: "workspace_write",
        protectedPaths: [],
        threads: { getThread: (tid) => (tid === thread.id ? thread : undefined) },
        commands: { select: () => [] },
        index: next,
        signal,
        deadlineHeld: false,
      });
      expect(folder?.beforeProjectMutation).toBeDefined();
      const prep = threadPreparationScope(next, `job-${id}`, undefined, [dir]);
      return withinPreparationScope(prep, false, () =>
        resolveThreadExecutionWorkspace({
          threadId: thread.id,
          repoRoot: dir,
          mode: "agent",
          requestedInPlace: false,
          protectedPaths: [],
          threads: {
            getThread: (tid) => (tid === thread.id ? thread : undefined),
            setThreadWorktree: (_tid, path) => {
              thread.workspace.worktree_path = path;
            },
          },
          signal,
          preparation: {
            ...prep,
            beforeUse: async (t) => {
              await folder?.beforeUse?.(t);
              await prep.noteFolder?.(t);
            },
            beforeProjectMutation: folder?.beforeProjectMutation,
          },
        }),
      );
    };
    await expect(prepareIsolated("th-a", project)).rejects.toMatchObject({
      status: 409,
      code: "workspace_still_in_use",
    });
    expect(existsSync(join(project, ".git"))).toBe(false);
    expect(readThreadPreparation(join(projectRuntimeDir(project), "threads", "th-a", "tree"))).toBe(
      null,
    );

    const readyB = await prepareIsolated("th-b", projectB);
    expect(existsSync(join(projectB, ".git"))).toBe(true);
    expect(existsSync(join(readyB.executionRoot!, ".git"))).toBe(true);

    // 2) Fresh envelope auto-init (beforeAutoInit) refuses uninitialized A BEFORE git init,
    //    records and allows uninitialized C, and does not run on healthy Git repo A.
    const projectC = join(root, "project-c-uninit");
    mkdirSync(projectC);
    writeFileSync(join(projectC, "c.txt"), "contents\n");
    const runFresh = await next.open("run-fresh");
    await expect(
      ensureGitRepository(project, {
        signal,
        beforeMutation: async () => {
          await next.beforeAutoInit(runFresh.marker, project, signal);
          return signal;
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: "workspace_still_in_use" });
    expect(existsSync(join(project, ".git"))).toBe(false);

    const initC = await ensureGitRepository(projectC, {
      signal,
      beforeMutation: async () => {
        await next.beforeAutoInit(runFresh.marker, projectC, signal);
        return signal;
      },
    });
    expect(initC.initialized).toBe(true);
    const recordedC = next.list().find((e) => e.marker === runFresh.marker)?.folders ?? [];
    expect(recordedC).toHaveLength(1);
    expect(realpathSync(recordedC[0]!)).toBe(realpathSync(projectC));

    // Healthy Git repo A with pending ticket A never invokes beforeAutoInit.
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: project, windowsHide: true });
    git("init", "-q");
    git("add", "a.txt");
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    );
    const healthyA = await ensureGitRepository(project, {
      signal,
      beforeMutation: async () => {
        await next.beforeAutoInit(runFresh.marker, project, signal);
        return signal;
      },
    });
    expect(healthyA.initialized).toBe(false);

    // 3) POSIX (no windowsJobs): no preparation folder recording, no beforeProjectMutation,
    //    and beforeAutoInit is a no-op.
    const posixIndex = new DaemonRunScopeIndex({
      path: join(root, "posix-scopes.json"),
      roots: () => [],
    });
    const posixThread = makeThread("th-posix", project);
    const posixFolder = reusedFolder({
      request: ControlRunStartRequest.parse({
        prompt: "work",
        threadId: posixThread.id,
        scope: { kind: "project", root: project },
      }),
      continuation: { adopt: null },
      accessDefault: "workspace_write",
      protectedPaths: [],
      threads: { getThread: (tid) => (tid === posixThread.id ? posixThread : undefined) },
      commands: { select: () => [] },
      index: posixIndex,
      signal,
      deadlineHeld: false,
    });
    expect(posixFolder?.beforeProjectMutation).toBeUndefined();
    const posixPrep = threadPreparationScope(posixIndex, "job-posix", undefined, [project]);
    expect(posixPrep.noteFolder).toBeUndefined();
    const { marker: posixPrepMarker } = await posixPrep.openScope();
    expect(posixIndex.list().find((e) => e.marker === posixPrepMarker)?.folders).toBeUndefined();
    await posixIndex.beforeAutoInit(posixPrepMarker, project, signal);
    expect(posixIndex.list().find((e) => e.marker === posixPrepMarker)?.folders).toBeUndefined();
    await posixPrep.settleScope();

    rmSync(ticketA);
    await next.settle("run-fresh", runFresh.marker);
    await prior.settle("run-a", held.marker);
  }, 120000);
});
