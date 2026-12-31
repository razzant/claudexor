import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { ControlRunStartRequest } from "@claudexor/schema";
import { continuationForRun } from "./continue-from-run.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mintRunScopeMarker, type ScopeReapOutcome } from "@claudexor/core";
import { projectRuntimeDir } from "@claudexor/util";
import {
  confirmThreadRelease,
  envelopeBaseOf,
  WorkspaceManager,
  ensureThreadWorktree,
  readThreadPreparation,
  recordDigest,
  threadPreparationRecordPath,
} from "@claudexor/workspace";
import { runStartupCrashGc } from "./daemon-lifecycle.js";
import { jobTicketName, recoverJobTickets } from "../../core/src/windows-job-ticket.js";
import { DaemonRunScopeIndex, daemonRunScopeIndex } from "./run-scope-index.js";
import { preparationQuietFor, withinPreparationScope } from "./thread-preparation-scope.js";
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
    const startup = (pending: boolean) =>
      runStartupCrashGc({
        daemonDir: root,
        runScopes: {
          settleDeadOwners: async () => [],
          hasPendingWindowsJobs: async () => pending,
        },
      });
    const resume = () =>
      continuationForRun(ControlRunStartRequest.parse({ prompt: "", continueFrom: "run-old" }), {
        getByRunId: () => ({ runId: "run-old", runDir: root, state: "interrupted", params: {} }),
      });
    await startup(true);
    expect(resume).toThrow(/restart/i);
    expect(readFileSync(record, "utf8")).toBe("{");
    await startup(false);
    expect(resume).toThrow(/restart/i);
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
});
