import { execFileSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createAccountEvidence } from "@claudexor/daemon";
import { createDaemonAgentRunner } from "./daemon-agent-runner.js";
import * as orchestrators from "./run-orchestrator.js";
import * as scopes from "./run-scope-index.js";
import {
  ControlRunStartRequest,
  SCHEMA_VERSION,
  Thread,
  type WorkspaceEnvelope,
} from "@claudexor/schema";
import { continuationForRun } from "./continue-from-run.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mintRunScopeMarker,
  observeRunOwnedLaunches,
  settleWindowsJobs,
  WINDOWS_JOB_UNCONFIRMED,
  withinRunScope,
  withinTerminalJobs,
  type ScopeReapOutcome,
} from "@claudexor/core";
import { noProjectRepoRoot, projectRuntimeDir } from "@claudexor/util";
import {
  confirmThreadRelease,
  ENVELOPE_CUSTODY_FILE,
  ensureGitRepository,
  envelopeBaseOf,
  pointerPath,
  PreparationHeld,
  processStartTime,
  RAW_ACCEPTED_REF,
  releaseThreadPreparation,
  retainForContinuation,
  retainedEnvelopeOfRun,
  WorkspaceManager,
  ensureThreadWorktree,
  readThreadPreparation,
  recordDigest,
  threadPreparationRecordPath,
  threadGeneration,
  writeThreadPreparation,
} from "@claudexor/workspace";
import { runStartupCrashGc } from "./daemon-lifecycle.js";
import { jobTicketName, recoverJobTickets } from "../../core/src/windows-job-ticket.js";
import {
  assertRecoveryReady,
  holdUnrecoveredRun,
  sweepOrphanWorkspaces,
} from "./orphan-sweeper.js";
import { reusedFolder } from "./reused-folder.js";
import { preflightRunGitRequirement } from "./request-preflight.js";
import { DaemonRunScopeIndex, daemonRunScopeIndex } from "./run-scope-index.js";
import { resolveThreadExecutionWorkspace } from "./thread-execution-workspace.js";
import {
  preparationQuietFor,
  threadPreparationScope,
  withinPreparationScope,
} from "./thread-preparation-scope.js";
import { threadPurgeEffect } from "./thread-purge.js";
import { WindowsJobScopeBridge } from "./windows-job-reuse.js";
import { heldPreparationServices } from "./held-preparations.js";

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
  const initRepo = (dir: string): string => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, windowsHide: true }).toString().trim();
    git("init", "-q");
    git("add", "a.txt");
    git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
    return git("rev-parse", "HEAD");
  };
  const crashedCopy = async (id: string, repo: string, linked: boolean) => {
    const runDir = join(root, id);
    mkdirSync(runDir);
    const env = await new WorkspaceManager(repo).create({
      taskId: id,
      attemptId: "a01",
      baseRef: "HEAD",
      custody: { runId: id, runDir },
    });
    const base = envelopeBaseOf(env);
    const ownerFile = join(base, "owner.json");
    const owner = JSON.parse(readFileSync(ownerFile, "utf8"));
    writeFileSync(ownerFile, JSON.stringify({ ...owner, pid: 999_999_990 }));
    if (linked) {
      rmSync(join(base, "private-clone-v1"));
      rmSync(env.worktree_path, { recursive: true });
      execFileSync("git", ["worktree", "add", "-b", `claudexor/${id}/a01`, env.worktree_path], {
        cwd: repo,
        windowsHide: true,
      });
    }
    return env;
  };
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-job-prep-")));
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

  it("withdraws an ordinary Windows scope if its index cannot be written", async () => {
    const blocked = join(root, "not-a-directory");
    writeFileSync(blocked, "block index writes");
    const index = new DaemonRunScopeIndex({
      path: join(blocked, "index.json"),
      windowsJobs: jobs,
      roots: () => [],
    });
    const abortOpen = vi.spyOn(WindowsJobScopeBridge.prototype, "abortOpen");
    await expect(index.open("ordinary-run")).rejects.toThrow();
    expect(abortOpen).toHaveBeenCalledOnce();
    expect(index.list()).toEqual([]);
  });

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

  it("keeps legacy linked worktree orphans and recovers edits only through a placed Windows Job", async () => {
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, root);
    initRepo(project);
    const runDir = join(root, "legacy-run");
    mkdirSync(runDir);
    const runId = "legacy-run";
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: project, windowsHide: true, encoding: "utf8" });
    const legacyTree = async (taskId: string, withCustody: boolean) => {
      const env = await new WorkspaceManager(project).create({
        taskId,
        attemptId: "a01",
        baseRef: "HEAD",
        ...(withCustody ? { custody: { runId, runDir } } : {}),
      });
      const base = envelopeBaseOf(env);
      const ownerPath = join(base, "owner.json");
      const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
      writeFileSync(ownerPath, JSON.stringify({ ...owner, pid: 999_999_990 }));
      rmSync(join(base, "private-clone-v1"));
      rmSync(env.worktree_path, { recursive: true });
      git("worktree", "add", "-b", `claudexor/${taskId}/a01`, env.worktree_path);
      writeFileSync(join(env.worktree_path, "only-copy.txt"), taskId);
      return env;
    };
    const orphan = await legacyTree("legacy-orphan", false);
    const interrupted = await legacyTree("legacy-interrupted", true);
    const gitDir = join(project, ".git");
    const indexPath = join(root, "scope-index.json");
    const openIndex = () =>
      new DaemonRunScopeIndex({ path: indexPath, windowsJobs: jobs, roots: () => [] });
    const prior = openIndex();
    const { marker: priorMarker } = await prior.open("run-in-shared-git-dir");
    await prior.recordFolder(priorMarker, gitDir);
    const pending = join(jobs, `${priorMarker}.fixture.pending`);
    writeFileSync(pending, "");

    const launches: Array<{ args: readonly string[]; marker?: string; folders?: string[] }> = [];
    const startup = async (
      runScopes: NonNullable<Parameters<typeof runStartupCrashGc>[0]["runScopes"]>,
    ) => {
      const logPath = join(root, "sweep.log");
      const remove = await runStartupCrashGc({ daemonDir: root, logPath, runScopes });
      await remove(new AbortController().signal);
      return readFileSync(logPath, "utf8");
    };
    const resume = (id: string) =>
      continuationForRun(
        ControlRunStartRequest.parse({
          prompt: "",
          continueFrom: id,
          scope: { kind: "project", root: project },
        }),
        {
          getByRunId: () => ({
            runId: id,
            runDir: id === runId ? runDir : root,
            state: "interrupted",
            params: {},
          }),
        },
      );
    let next = openIndex();
    const stopObserving = observeRunOwnedLaunches(({ args, marker }) => {
      if (args[0] !== "-C") return;
      launches.push({
        args,
        marker,
        folders: next.list().find((row) => row.marker === marker)?.folders,
      });
    });
    try {
      // A ticket at the shared Git directory is disjoint from the bare tree path.
      expect(await startup(next)).toContain(
        "pending Windows Job may still write to its legacy worktree repository",
      );
      expect(launches).toEqual([]);
      expect(() => resume(runId)).toThrow(/restart/i);
      expect(resume("unrelated-run").adopt).toBeNull();
      rmSync(pending);
      await prior.settle("run-in-shared-git-dir", priorMarker);

      expect(
        await startup({
          settleDeadOwners: async () => [],
          windowsJobCheck: async () => ({ pending: false }),
        }),
      ).toContain("no Windows Job scope for legacy linked worktree comparison");
      expect(launches).toEqual([]);
      expect(() => resume(runId)).toThrow(/restart/i);
      expect(resume("unrelated-run").adopt).toBeNull();

      next = openIndex();
      expect(await startup(next)).toContain(
        "legacy linked worktree needs manual cleanup on Windows",
      );
      expect(launches).toEqual([
        expect.objectContaining({
          args: expect.arrayContaining(["status"]),
          marker: expect.any(String),
          folders: expect.arrayContaining([interrupted.worktree_path, project, gitDir]),
        }),
      ]);
      expect(resume(runId).adopt?.envelope.id).toBe(interrupted.id);
      expect(resume("unrelated-run").adopt).toBeNull();
      for (const env of [orphan, interrupted]) {
        expect(readFileSync(join(env.worktree_path, "only-copy.txt"), "utf8")).toBe(env.task_id);
        expect(git("branch", "--list", `claudexor/${env.task_id}/a01`)).toContain(
          `claudexor/${env.task_id}/a01`,
        );
      }
    } finally {
      stopObserving();
    }
  }, 120000);

  it("sees tickets created by startup comparison before launching Git in a sibling linked copy", async () => {
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, root);
    initRepo(project);
    const other = join(root, "independent");
    mkdirSync(other);
    writeFileSync(join(other, "a.txt"), "contents\n");
    initRepo(other);
    const shared = [
      await crashedCopy("shared-1", project, true),
      await crashedCopy("shared-2", project, true),
    ];
    for (const env of shared) {
      // A clean status still probes accepted raw records, including ls-files.
      execFileSync("git", ["update-ref", RAW_ACCEPTED_REF, "HEAD^{tree}"], {
        cwd: env.worktree_path,
        windowsHide: true,
      });
    }
    const independent = await crashedCopy("independent-edits", other, true);
    writeFileSync(join(independent.worktree_path, "only-copy.txt"), "saved");
    const clean = await crashedCopy("private-clean", other, false);
    const index = new DaemonRunScopeIndex({
      path: join(root, "scope-index.json"),
      windowsJobs: jobs,
      roots: () => [],
    });
    const check = await index.windowsJobCheck();
    expect(check?.pending).toBe(false);
    let lost: string | undefined;
    const settle = WindowsJobScopeBridge.prototype.settle;
    vi.spyOn(WindowsJobScopeBridge.prototype, "settle").mockImplementation(async function (
      this: WindowsJobScopeBridge,
      marker,
      ms,
    ) {
      const outcome = await settle.call(this, marker, ms);
      // Lose the end receipt; use actual scope placement, active-marker retirement and scanning.
      return marker === lost ? { ...outcome, empty: false } : outcome;
    });
    const launched: Array<{ args: readonly string[]; marker?: string }> = [];
    const stopObserving = observeRunOwnedLaunches(({ args, marker }) => {
      if (!shared.some((env) => args.includes(env.worktree_path))) return;
      launched.push({ args, marker });
      if (args.includes("status") && marker && !lost) {
        lost = marker;
        writeFileSync(join(jobs, `${marker}.fixture.pending`), "");
      }
    });
    try {
      const sweep = await sweepOrphanWorkspaces(undefined, check);
      expect(sweep.actions.join("\n")).toContain(reason);
      expect(sweep.actions.join("\n")).toContain(
        "pending Windows Job may still write to its legacy worktree repository",
      );
      expect(sweep.orphans).toEqual([]);
    } finally {
      stopObserving();
    }
    expect(lost).toEqual(expect.any(String));
    expect(launched.filter(({ args }) => args.includes("status"))).toHaveLength(1);
    for (const command of ["show-ref", "ls-tree", "ls-files"])
      expect(launched.find(({ args }) => args.includes(command))).toMatchObject({ marker: lost });
    expect(launched.every(({ args }) => args.includes("core.fsmonitor=false"))).toBe(true);
    for (const env of shared) {
      expect(() => assertRecoveryReady(env.task_id)).toThrow(/restart/i);
      expect(existsSync(join(env.worktree_path, "a.txt"))).toBe(true);
    }
    expect(existsSync(clean.worktree_path)).toBe(true);
    expect(() => assertRecoveryReady(independent.task_id)).not.toThrow();
    expect(
      retainedEnvelopeOfRun(join(root, independent.task_id), independent.task_id)?.envelope.id,
    ).toBe(independent.id);
  }, 120000);

  it("checks and places shared Git for retained and capsule-recovered Continue", async () => {
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, root);
    initRepo(project);
    const retained = await crashedCopy("retained", project, true);
    const capsule = await crashedCopy("capsule", project, true);
    const privateClone = await crashedCopy("private", project, false);
    for (const env of [retained, privateClone]) {
      const id = env.task_id;
      retainForContinuation(env, { runId: id, runDir: join(root, id) }, "host_restart");
    }
    const attempt = join(root, "capsule", "attempts", "a01");
    mkdirSync(attempt, { recursive: true });
    writeFileSync(
      join(attempt, "session-capsule.json"),
      JSON.stringify({
        harness: "fake",
        nativeSessionId: "native",
        holderProfileId: null,
        file: null,
        mtimeMs: null,
        cwd: capsule.worktree_path,
        requestedModel: null,
      }),
    );
    const openIndex = () =>
      new DaemonRunScopeIndex({
        path: join(root, "scope-index.json"),
        windowsJobs: jobs,
        roots: () => [],
      });
    const prior = openIndex();
    const { marker } = await prior.open("job-in-common-git");
    const gitDir = join(project, ".git");
    await prior.recordFolder(marker, gitDir);
    const lateTicket = join(jobs, `${marker}.fixture.pending`);
    const next = openIndex();
    await sweepOrphanWorkspaces(undefined, await next.windowsJobCheck());
    const signal = new AbortController().signal;
    const use = (env: WorkspaceEnvelope, mode: "agent" | "ask" = "agent") => {
      const id = env.task_id;
      const request = ControlRunStartRequest.parse({
        prompt: "go on",
        mode,
        continueFrom: id,
        scope: { kind: "project", root: project },
      });
      const continuation = continuationForRun(request, {
        getByRunId: () => ({ runId: id, runDir: join(root, id), state: "interrupted", params: {} }),
      });
      expect(continuation.adopt?.envelope.id).toBe(env.id);
      return reusedFolder({
        request,
        continuation,
        accessDefault: "workspace_write",
        protectedPaths: [],
        threads: { getThread: () => undefined },
        commands: { select: () => [] },
        index: next,
        signal,
        deadlineHeld: false,
      })!;
    };
    const legacy = use(retained);
    await legacy.recheck();
    writeFileSync(lateTicket, ""); // New since both sweep and this request's first check.
    const held = { status: 409, code: "workspace_still_in_use" };
    await expect(use(retained).recheck()).rejects.toMatchObject(held);
    await expect(use(capsule).recheck()).rejects.toMatchObject(held);
    const run = await next.open("continuing");
    await expect(legacy.record(run.marker, undefined)).rejects.toMatchObject(held);
    await use(privateClone).recheck();
    await use(capsule, "ask").recheck();
    rmSync(lateTicket);
    await legacy.record(run.marker, undefined);
    expect(next.list().find((row) => row.marker === run.marker)?.folders).toEqual(
      expect.arrayContaining([retained.worktree_path, project, gitDir]),
    );
    await next.settle("continuing", run.marker);
    await prior.settle("job-in-common-git", marker);
  }, 120000);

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
    const comparisons: Array<{ marker?: string; folders?: string[] }> = [];
    const stopObserving = observeRunOwnedLaunches(({ args, marker }) => {
      if (args.includes("status"))
        comparisons.push({
          marker,
          folders: next.list().find((row) => row.marker === marker)?.folders,
        });
    });
    try {
      const remove = await runStartupCrashGc({ daemonDir: root, runScopes: next });
      await remove(new AbortController().signal);
    } finally {
      stopObserving();
    }
    expect(comparisons).toHaveLength(2);
    for (const env of [envB, envBClean]) {
      const paths = [env.worktree_path, realpathSync.native(env.worktree_path)];
      expect(
        comparisons.some(
          ({ marker, folders }) => marker && folders?.some((f) => paths.includes(f)),
        ),
      ).toBe(true);
    }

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
    expect(realpathSync.native(recordedC[0]!)).toBe(realpathSync.native(projectC));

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

  it("places fresh convergence and noProjectAsk on Windows without blocking B", async () => {
    const projectB = join(root, "project-b-conv");
    mkdirSync(projectB, { recursive: true });
    const indexPath = join(root, "conv-scopes.json");
    const winIndex = new DaemonRunScopeIndex({
      path: indexPath,
      windowsJobs: jobs,
      roots: () => [],
    });
    const signal = new AbortController().signal;

    // Fresh attempts:1 convergence on project A records project A even though planned === null.
    const convReq = ControlRunStartRequest.parse({
      prompt: "fix it",
      mode: "agent",
      attempts: 1,
      scope: { kind: "project", root: project },
    });
    const convFolder = reusedFolder({
      request: convReq,
      continuation: { adopt: null },
      accessDefault: "workspace_write",
      protectedPaths: [],
      threads: { getThread: () => undefined },
      commands: { select: () => [] },
      index: winIndex,
      signal,
      deadlineHeld: false,
    });
    const runA = await winIndex.open("run-conv-a");
    await convFolder?.record(runA.marker, undefined);
    const convFolders = winIndex.list().find((e) => e.marker === runA.marker)?.folders ?? [];
    expect(convFolders).toHaveLength(1);
    expect(realpathSync.native(convFolders[0]!)).toBe(realpathSync.native(project));

    const ticketA = join(jobs, `${runA.marker}.fixture.pending`);
    writeFileSync(ticketA, "");
    const next = new DaemonRunScopeIndex({
      path: indexPath,
      windowsJobs: jobs,
      roots: () => [],
    });
    await expect(next.recheckFolder(project, signal)).rejects.toMatchObject({
      status: 409,
      code: "workspace_still_in_use",
    });
    await expect(next.recheckFolder(projectB, signal)).resolves.toEqual([]);
    rmSync(ticketA);

    // noProjectAsk places NO_PROJECT_ROOT and does not block unrelated project B.
    const isolatedHome = join(root, "isolated-home");
    mkdirSync(isolatedHome, { recursive: true });
    vi.stubEnv("HOME", isolatedHome);
    vi.stubEnv("USERPROFILE", isolatedHome);
    const noProject = noProjectRepoRoot();
    mkdirSync(noProject, { recursive: true, mode: 0o700 });
    const askReq = ControlRunStartRequest.parse({
      prompt: "question",
      mode: "ask",
      scope: { kind: "none" },
    });
    const askFolder = reusedFolder({
      request: askReq,
      continuation: { adopt: null },
      accessDefault: "workspace_write",
      protectedPaths: [],
      threads: { getThread: () => undefined },
      commands: { select: () => [] },
      index: winIndex,
      signal,
      deadlineHeld: false,
    });
    const runAsk = await winIndex.open("run-ask-none");
    await askFolder?.record(runAsk.marker, undefined);
    const askFolders = winIndex.list().find((e) => e.marker === runAsk.marker)?.folders ?? [];
    expect(askFolders).toHaveLength(1);
    expect(realpathSync.native(askFolders[0]!)).toBe(realpathSync.native(noProject));
    const ticketAsk = join(jobs, `${runAsk.marker}.fixture.pending`);
    writeFileSync(ticketAsk, "");
    const afterAsk = new DaemonRunScopeIndex({
      path: indexPath,
      windowsJobs: jobs,
      roots: () => [],
    });
    await expect(afterAsk.recheckFolder(projectB, signal)).resolves.toEqual([]);
    rmSync(ticketAsk);

    // Negative control: POSIX index leaves fresh isolated and noProjectAsk folders undefined.
    const posixIndex = new DaemonRunScopeIndex({
      path: join(root, "conv-posix.json"),
      roots: () => [],
    });
    const posixConv = reusedFolder({
      request: convReq,
      continuation: { adopt: null },
      accessDefault: "workspace_write",
      protectedPaths: [],
      threads: { getThread: () => undefined },
      commands: { select: () => [] },
      index: posixIndex,
      signal,
      deadlineHeld: false,
    });
    const posixRun = await posixIndex.open("run-posix-conv");
    await posixConv?.record(posixRun.marker, undefined);
    expect(posixIndex.list().find((e) => e.marker === posixRun.marker)?.folders).toBeUndefined();

    await winIndex.settle("run-conv-a", runA.marker);
    await winIndex.settle("run-ask-none", runAsk.marker);
    await posixIndex.settle("run-posix-conv", posixRun.marker);
  });

  it("waits for folder publication on immediate retry and before terminal cleanup", async () => {
    const path = join(root, "placement.json");
    const index = new DaemonRunScopeIndex({ path, windowsJobs: jobs, roots: () => [] });
    const prep = threadPreparationScope(index, "placement", undefined, [project]);
    const { marker } = await prep.openScope();
    const folders = () => JSON.parse(readFileSync(path, "utf8")).entries[0].folders;
    const block = `${path}.tmp`;
    mkdirSync(block);
    try {
      for (let i = 0; i < 2; i++)
        await expect(prep.noteFolder!(tree)).rejects.toThrow(/Windows Job/);
      expect(folders()).toEqual([project]);
      rmSync(block, { recursive: true });
      await prep.noteFolder!(tree);
      expect(folders()).toEqual([project, tree]);
      await withinRunScope(marker, async () => {
        await prep.settleScope();
        mkdirSync(block);
        const work = vi.fn(async () => {});
        await expect(withinTerminalJobs(work, [tree])).rejects.toThrow(/Windows Job/);
        expect(work).not.toHaveBeenCalled();
        expect(index.list().some((row) => row.run_id.startsWith("terminal-job:"))).toBe(false);
      });
    } finally {
      rmSync(block, { force: true, recursive: true });
      await prep.settleScope();
    }
  });

  it("scopes failed checkout cleanup in a placed Job and confirms before unlink", async () => {
    const head = initRepo(project);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: project, windowsHide: true }).toString().trim();
    const projectB = join(root, "project-b-cleanup");
    mkdirSync(projectB, { recursive: true });
    const indexPath = join(root, "cleanup-scopes.json");
    const index = new DaemonRunScopeIndex({
      path: indexPath,
      windowsJobs: jobs,
      roots: () => [],
    });
    const makeHeldWorktree = (id: string) => {
      const target = join(projectRuntimeDir(project), "threads", id, "tree");
      mkdirSync(join(projectRuntimeDir(project), "threads", id), { recursive: true });
      const branch = `claudexor/thread-${id}`;
      git("worktree", "add", "-b", branch, target, head);
      writeThreadPreparation({
        schema: 1,
        thread_id: id,
        tree: target,
        scope: { marker },
        opened_at: new Date().toISOString(),
        own_registration: true,
        own_branch: { name: branch, tip: head },
      });
      return { target, branch };
    };

    // 1) Positive: cleanup Git commands launch inside a fresh placed cleanup scope,
    //    and preparation.json is removed only AFTER cleanup settlement completes.
    const clean = makeHeldWorktree("th-cleanup-ok");
    const realProject = realpathSync.native(project);
    const realCleanTarget = realpathSync.native(clean.target);
    const prepOk = threadPreparationScope(index, "job-cleanup-ok", undefined, [project]);
    const launches: Array<{ binary: string; marker: string | undefined }> = [];
    const stopObserving = observeRunOwnedLaunches((launch) =>
      launches.push({ binary: launch.binary, marker: launch.marker }),
    );
    let recordExistedAtSettle = false;
    let cleanupFoldersAtSettle: readonly string[] | undefined;
    const origSettle = index.settle.bind(index);
    const settleSpy = vi.spyOn(index, "settle").mockImplementation(async (runId, m) => {
      recordExistedAtSettle = existsSync(threadPreparationRecordPath(clean.target));
      cleanupFoldersAtSettle = index.list().find((e) => e.marker === m)?.folders;
      return origSettle(runId, m);
    });
    try {
      const service = heldPreparationServices({
        roots: () => ({ projects: () => [project], execution: () => [] }),
        jobs: () => [],
        readWriter: null,
        quiet: prepOk.quiet,
        runCleanup: () => prepOk.runCleanup,
      });
      const [held] = (await service.heldPreparations()).preparations;
      expect(held?.path).toBe(clean.target);
      await expect(
        service.releasePreparation(
          { selector: held!.selector, digest: held!.digest, confirm_processes_ended: true },
          (_threadId, work) => work(),
        ),
      ).resolves.toMatchObject({ outcome: "released" });
    } finally {
      stopObserving();
      settleSpy.mockRestore();
    }
    expect(launches.length).toBeGreaterThan(0);
    for (const launch of launches) {
      expect(launch.marker).toBeTruthy();
      expect(launch.marker).not.toBe(marker);
    }
    expect(recordExistedAtSettle).toBe(true);
    expect(cleanupFoldersAtSettle?.some((f) => f === project || f === realProject)).toBe(true);
    expect(cleanupFoldersAtSettle?.some((f) => f === clean.target || f === realCleanTarget)).toBe(
      true,
    );
    expect(existsSync(threadPreparationRecordPath(clean.target))).toBe(false);

    const purgeId = "th-cleanup-purge";
    const purge = makeHeldWorktree(purgeId);
    const recorded = readThreadPreparation(purge.target)!;
    writeThreadPreparation({
      ...recorded,
      cleanup_basis: { generation: threadGeneration(recorded), basis: "platform_limit" },
    });
    vi.spyOn(scopes, "daemonRunScopeIndex").mockReturnValue(index);
    const purgeGit: Array<{ args: readonly string[]; marker?: string }> = [];
    const observePurge = observeRunOwnedLaunches(({ args, marker }) =>
      purgeGit.push({ args, marker }),
    );
    try {
      await threadPurgeEffect(project)({
        id: purgeId,
        repo: { root: project },
        workspace: { mode: "isolated", worktree_path: purge.target },
      } as Thread);
    } finally {
      observePurge();
    }
    expect(purgeGit.some(({ args }) => args.includes("update-ref"))).toBe(true);
    expect(purgeGit.every(({ marker }) => marker)).toBe(true);
    expect(existsSync(purge.target)).toBe(false);

    // 2) Negative control: unconfirmed cleanup settlement keeps preparation.json held with the
    //    cleanup scope's marker, blocks project A & tree, and does not block unrelated project B.
    const heldCase = makeHeldWorktree("th-cleanup-held");
    const prepHeld = threadPreparationScope(index, "job-cleanup-held", undefined, [project]);
    let cleanupMarker = "";
    const bridgeSpy = vi
      .spyOn(WindowsJobScopeBridge.prototype, "settle")
      .mockImplementationOnce(async (m) => {
        cleanupMarker = m;
        writeFileSync(join(jobs, `${m}.fixture.pending`), "");
        await settleWindowsJobs(m, 0);
        return { empty: false, pruned: false };
      });
    try {
      await expect(
        releaseThreadPreparation(project, heldCase.target, prepHeld.quiet, {
          platformLimit: true,
          runCleanup: prepHeld.runCleanup,
        }),
      ).rejects.toThrow(PreparationHeld);
    } finally {
      bridgeSpy.mockRestore();
    }
    const recordPath = threadPreparationRecordPath(heldCase.target);
    expect(existsSync(recordPath)).toBe(true);
    expect(readThreadPreparation(heldCase.target)).toMatchObject({
      scope: { marker: cleanupMarker },
      held: { reason: "scope_unsettled" },
    });
    const bytes = readFileSync(recordPath);
    await expect(
      confirmThreadRelease(project, heldCase.target, {
        quiet: prepHeld.quiet,
        digest: recordDigest(bytes),
        readWriter: null,
      }),
    ).resolves.toMatchObject({ outcome: "refused", reasons: [WINDOWS_JOB_UNCONFIRMED] });

    const next = new DaemonRunScopeIndex({
      path: indexPath,
      windowsJobs: jobs,
      roots: () => [],
    });
    const signal = new AbortController().signal;
    await expect(next.recheckFolder(project, signal)).rejects.toMatchObject({
      status: 409,
      code: "workspace_still_in_use",
    });
    await expect(next.recheckFolder(heldCase.target, signal)).rejects.toMatchObject({
      status: 409,
      code: "workspace_still_in_use",
    });
    await expect(next.recheckFolder(projectB, signal)).resolves.toEqual([]);
    rmSync(join(jobs, `${cleanupMarker}.fixture.pending`), { force: true });

    // If cleanup itself failed too, removing the ticket cannot resurrect the
    // saved platform-limit decision, even on an immediate retry.
    const both = makeHeldWorktree("th-cleanup-both");
    const quiet = async () => ({ status: "quiet" as const, unproven: "no census" });
    const bothPath = threadPreparationRecordPath(both.target);
    const before = readThreadPreparation(both.target)!;
    writeThreadPreparation({
      ...before,
      cleanup_basis: { generation: threadGeneration(before), basis: "platform_limit" },
    });
    const lost = vi
      .spyOn(WindowsJobScopeBridge.prototype, "settle")
      .mockImplementationOnce(async (m) => {
        await settleWindowsJobs(m, 5000);
        cleanupMarker = m;
        writeFileSync(join(jobs, `${m}.fixture.pending`), "");
        return { empty: false, pruned: false };
      });
    const stop = observeRunOwnedLaunches(({ args }) => {
      if (args.includes("remove")) throw new Error("Git cleanup failed");
    });
    const rename = fs.renameSync;
    const rejectHold = vi.spyOn(fs, "renameSync").mockImplementation((src, dest) => {
      if (dest === bothPath && readFileSync(src, "utf8").includes('"scope_unsettled"'))
        throw new Error("Cannot write hold");
      rename(src, dest);
    });
    syncBuiltinESMExports();
    try {
      await expect(
        releaseThreadPreparation(project, both.target, quiet, {
          platformLimit: true,
          runCleanup: prepHeld.runCleanup,
        }),
      ).rejects.toThrow(PreparationHeld);
    } finally {
      stop();
      lost.mockRestore();
      rejectHold.mockRestore();
      syncBuiltinESMExports();
    }
    const last = readThreadPreparation(both.target);
    expect(last?.scope?.marker).toBe(cleanupMarker);
    expect(last?.held).toBeUndefined();
    expect(last?.cleanup_basis).toBeUndefined();
    rmSync(join(jobs, `${cleanupMarker}.fixture.pending`));
    await expect(releaseThreadPreparation(project, both.target, quiet)).rejects.toMatchObject({
      context: { release_requires: "operator_confirmation" },
    });
    expect(existsSync(join(both.target, ".git"))).toBe(true);
  }, 120000);

  it("scopes Git preflight, checkout and ready-tree reads over two ordinary turns", async () => {
    initRepo(project);
    const path = join(root, "prep-scopes.json");
    const index = new DaemonRunScopeIndex({ path, windowsJobs: jobs, roots: () => [] });
    vi.spyOn(scopes, "daemonRunScopeIndex").mockReturnValue(index);
    const run = vi.fn(async (_input: Record<string, unknown>) => ({}));
    vi.spyOn(orchestrators, "buildRunOrchestrator").mockReturnValue({ run } as never);
    const thread = Thread.parse({
      schema_version: SCHEMA_VERSION,
      id: "th",
      created_at: "2026-10-12T13:00:00.000Z",
      updated_at: "2026-10-12T13:00:00.000Z",
      repo: { root: project, base_ref: "HEAD" },
      workspace: { mode: "isolated" },
    });
    const runner = createDaemonAgentRunner({
      threads: {
        assertKnownIds: (threadId: string, turnId: string) => ({ threadId, turnId }),
        getThread: () => thread,
        getTurn: () => undefined,
        setThreadWorktree: (_id: string, folder: string) => {
          thread.workspace.worktree_path = folder;
        },
        turnsFor: () => [],
        laneCheckpointsForThread: () => [],
        resumeMapAuto: () => ({}),
        accountBindings: () => ({}),
      } as never,
      accounts: createAccountEvidence(),
      commands: { getByRunId: () => undefined, select: () => [] },
      interactions: {} as never,
      liveInputs: {} as never,
      bus: {} as never,
      resources: () => ({}) as never,
      quotaStore: () => ({}) as never,
      delegationBudgetAuthority: {} as never,
    });
    const turn = (turnId: string, mode = "agent") =>
      runner(
        {
          threadId: thread.id,
          turnId,
          prompt: "work",
          mode,
          harnesses: ["fake-success"],
          scope: { kind: "project", root: project },
        },
        { jobId: turnId, signal: new AbortController().signal, onRunStart: () => {} },
      );
    const settle = index.settle.bind(index);
    const settled: string[] = [];
    vi.spyOn(index, "settle").mockImplementation(async (id, m) => {
      settled.push(m);
      const outcome = await settle(id, m);
      if (settled.length === 1) outcome.prunedDescendants = true;
      return outcome;
    });
    const launches: Array<{ args: readonly string[]; marker?: string; folders?: string[] }> = [];
    const stop = observeRunOwnedLaunches(({ args, marker }) => {
      const rows = JSON.parse(readFileSync(path, "utf8")).entries;
      const row = rows.find((entry: { marker: string }) => entry.marker === marker);
      launches.push({ args, marker, folders: row?.folders });
    });
    try {
      for (const id of ["first", "second"]) {
        launches.length = 0;
        await turn(id);
        // The turn's preflight and the repository's own capability probe.
        const probes = launches.filter((l) => l.args.includes("--version"));
        expect(probes.length).toBeGreaterThanOrEqual(2);
        expect(launches[0]?.folders).toContain(project);
        expect(settled.at(-1)).toBeTruthy();
        for (const launch of launches) {
          expect(launch.marker, launch.args.join(" ")).toBe(settled.at(-1));
          if (launch.args.includes(tree)) expect(launch.folders).toContain(tree);
        }
        if (id === "first") {
          expect(launches.some((l) => l.args.includes("--git-common-dir"))).toBe(true);
          expect(launches.some((l) => l.args.includes("worktree") && l.args.includes("list"))).toBe(
            true,
          );
          expect(run.mock.calls[0]![0]["preparationPrunedDescendants"]).toBe(true);
        } else {
          const head = expect.arrayContaining([tree, "rev-parse", "HEAD"]);
          expect(launches.at(-1)?.args).toEqual(head);
          expect(launches.at(-1)?.folders).toContain(tree);
          expect(run.mock.calls[1]![0]["preparationPrunedDescendants"]).toBeUndefined();
        }
      }
      expect(new Set(settled).size).toBe(2);
      expect(run).toHaveBeenCalledTimes(2);
      launches.length = 0;
      await turn("read", "ask");
      expect(launches).toEqual([]);
      expect(settled).toHaveLength(2);

      if (process.platform === "win32") {
        const { lstatSync } = fs;
        const helperProbe = vi.spyOn(fs, "lstatSync").mockImplementation(((
          file: unknown,
          ...args: unknown[]
        ) => {
          if (String(file).endsWith("claudexor-conpty-helper.exe"))
            throw Object.assign(new Error("missing helper"), { code: "ENOENT" });
          return (lstatSync as (...args: unknown[]) => unknown)(file, ...args);
        }) as typeof lstatSync);
        syncBuiltinESMExports();
        try {
          const failure = {
            code: "git_failed",
            message: expect.stringContaining("Windows Job helper"),
          };
          await expect(turn("missing")).rejects.toMatchObject(failure);
          const direct = ControlRunStartRequest.parse({
            prompt: "work",
            scope: { kind: "project", root: project },
          });
          await expect(preflightRunGitRequirement(direct)).rejects.toMatchObject(failure);
          expect(run).toHaveBeenCalledTimes(3);
        } finally {
          helperProbe.mockRestore();
          syncBuiltinESMExports();
        }
      }
    } finally {
      stop();
    }
  }, 120000);

  it("refuses an unreadable ancestor before adoption and retries on the edited copy", async () => {
    initRepo(project);
    const runDir = join(root, "prior");
    const runId = "prior";
    mkdirSync(runDir);
    const env = await new WorkspaceManager(project).create({
      taskId: "prior",
      attemptId: "a01",
      baseRef: "HEAD",
      custody: { runId, runDir },
    });
    writeFileSync(join(env.worktree_path, "edited"), "kept");
    const request = ControlRunStartRequest.parse({
      prompt: "",
      continueFrom: "head",
      scope: { kind: "project", root: project },
    });
    const resume = () =>
      continuationForRun(request, {
        getByRunId: (id) => ({
          runId: id,
          runDir: id === runId ? runDir : root,
          state: "failed",
          params: id === runId ? {} : { continueFrom: runId },
        }),
      });
    expect(resume().adopt).toBeNull();
    retainForContinuation(env, { runId, runDir }, "cancelled");
    const refusal = expect.objectContaining({
      status: 409,
      code: "continuation_evidence_unavailable",
      retryable: true,
    });
    for (const path of [pointerPath(runDir), join(envelopeBaseOf(env), ENVELOPE_CUSTODY_FILE)]) {
      const saved = readFileSync(path);
      const { readFileSync: read } = fs;
      fs.readFileSync = ((file: unknown, ...args: unknown[]) => {
        if (file === path) throw Object.assign(new Error("I/O"), { code: "EIO" });
        return (read as (...args: unknown[]) => unknown)(file, ...args);
      }) as typeof read;
      syncBuiltinESMExports();
      try {
        expect(resume).toThrow(refusal);
        expect(retainedEnvelopeOfRun(runDir, runId)).toBeNull();
      } finally {
        fs.readFileSync = read;
        syncBuiltinESMExports();
      }
      writeFileSync(path, "{");
      expect(resume).toThrow(refusal);
      expect(retainedEnvelopeOfRun(runDir, runId)).toBeNull();
      writeFileSync(path, saved);
    }
    const adopted = resume().adopt!.envelope;
    expect(adopted.id).toBe(env.id);
    expect(readFileSync(join(adopted.worktree_path, "edited"), "utf8")).toBe("kept");
  });

  it("allows a verified copy under an uncertain PID only outside pending Jobs", async () => {
    initRepo(project);
    const runDir = join(root, "run-retained-live");
    mkdirSync(runDir, { recursive: true });
    const runId = "run-retained-live";
    const env = await new WorkspaceManager(project).create({
      taskId: "task-retained-live",
      attemptId: "a01",
      baseRef: "HEAD",
      custody: { runId, runDir },
    });
    const base = envelopeBaseOf(env);
    writeFileSync(join(env.worktree_path, "kept.txt"), "saved-edits\n");
    retainForContinuation(env, { runId, runDir }, "pool_exhausted");
    const ownerPath = join(base, "owner.json");
    const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as Record<string, unknown>;
    writeFileSync(ownerPath, JSON.stringify({ ...owner, pid: process.pid, started: "older" }));

    // 1) Positive: no pending tickets + unconfirmed recycled PID + valid retained custody & pointer.
    const cleanSweep = await sweepOrphanWorkspaces(undefined, { pending: false });
    expect(cleanSweep.actions.some((a) => a.includes("possible live owner pid"))).toBe(true);
    expect(existsSync(env.worktree_path)).toBe(true);
    expect(() => assertRecoveryReady(runId)).not.toThrow();

    const other = join(root, "other");
    mkdirSync(other);
    const indexPath = join(root, "scope-index.json");
    const openIndex = () =>
      new DaemonRunScopeIndex({ path: indexPath, windowsJobs: jobs, roots: () => [] });
    const prior = openIndex();
    const active = await prior.open("run-other");
    await prior.recordFolder(active.marker, other);
    writeFileSync(join(jobs, `${active.marker}.fixture.pending`), "");
    const sweep = async () => sweepOrphanWorkspaces(undefined, await openIndex().windowsJobCheck());
    expect((await sweep()).orphans).toEqual([]);
    expect(() => assertRecoveryReady(runId)).not.toThrow();
    // Unknown placement still holds.
    writeFileSync(ticket, "");
    await sweep();
    expect(() => assertRecoveryReady(runId)).toThrow(/restart/i);
    rmSync(ticket);
    // A matching ticket still holds even with an existing pointer.
    await prior.recordFolder(active.marker, env.worktree_path);
    await sweep();
    expect(() => assertRecoveryReady(runId)).toThrow(
      expect.objectContaining({ status: 409, code: "workspace_still_in_use" }),
    );
    rmSync(join(jobs, `${active.marker}.fixture.pending`));
    await prior.settle("run-other", active.marker);

    // 3) Negative control: confirmed live owner (matching start time) still holds.
    const ownStart = processStartTime(process.pid);
    if (ownStart) {
      writeFileSync(ownerPath, JSON.stringify({ ...owner, pid: process.pid, started: ownStart }));
      await sweepOrphanWorkspaces(undefined, { pending: false });
      expect(() => assertRecoveryReady(runId)).toThrow(
        expect.objectContaining({ status: 409, code: "workspace_still_in_use" }),
      );
      writeFileSync(ownerPath, JSON.stringify({ ...owner, pid: process.pid, started: "older" }));
    }

    // 4) Negative control: missing or corrupt pointer still holds.
    const ptr = pointerPath(runDir);
    writeFileSync(ptr, "{corrupt");
    await sweepOrphanWorkspaces(undefined, { pending: false });
    expect(() => assertRecoveryReady(runId)).toThrow(
      expect.objectContaining({ status: 409, code: "workspace_still_in_use" }),
    );
    rmSync(ptr, { force: true });
    await sweepOrphanWorkspaces(undefined, { pending: false });
    expect(() => assertRecoveryReady(runId)).toThrow(
      expect.objectContaining({ status: 409, code: "workspace_still_in_use" }),
    );
  }, 120000);
});
