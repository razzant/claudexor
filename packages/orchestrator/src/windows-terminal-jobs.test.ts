import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { EventLog } from "@claudexor/event-log";
import { ArtifactStore } from "@claudexor/artifact-store";
import {
  isProcessScopeDescendantsStopped,
  makeOutcomeFacts,
  WINDOWS_JOB_DESCENDANTS_STOPPED_REASON,
} from "@claudexor/schema";
import { WorkspaceManager, retainedEnvelopeOfRun } from "@claudexor/workspace";
import {
  mintRunScopeMarker,
  openWindowsJobs,
  settleWindowsJobs,
  withinRunScope,
  runCapture,
  pendingWindowsJobs,
  type ScopeReapOutcome,
} from "@claudexor/core";
import { flushContinuationTerminal, forRun } from "./continuation-custody.js";
import { ensureWriteModeGitBoundary } from "./git-precondition.js";
import { openRunScopeCustody } from "./runScope.js";

it.runIf(process.platform === "win32").each([true, false])(
  "settles a failed copy without a capsule after the Job barrier (edited=%s)",
  async (edited) => {
    const root = mkdtempSync(join(tmpdir(), "cx-terminal-"));
    const jobs = join(root, "tickets");
    const marker = mintRunScopeMarker();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true });
    git("init", "-q");
    git(
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "user.name=fixture",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    );
    const store = new ArtifactStore(root);
    const paths = store.createRun("run-terminal");
    const log = new EventLog(paths.eventsPath, "run-terminal", "task-terminal");
    const kept = forRun({ continuation: { retain: true } }, true, "run-terminal", paths, log);
    const manager = new WorkspaceManager(root);
    await openWindowsJobs(marker, jobs);
    try {
      const env = await kept.envelope(manager, {
        taskId: "task-terminal",
        attemptId: "a01",
        baseRef: "HEAD",
      });
      if (edited) writeFileSync(join(env.worktree_path, "new.txt"), "edited");
      await kept.settle(manager, env, []);
      const facts = makeOutcomeFacts("failed");
      log.emit("run.created", { prompt: "test" });
      log.emit("run.failed", { facts });
      await withinRunScope(marker, async () => {
        expect(await settleWindowsJobs(marker, 5000)).toBe(true);
        await flushContinuationTerminal(
          {
            store,
            paths,
            log,
            runId: "run-terminal",
            taskId: "task-terminal",
            mode: "agent",
            phase: "settle",
          },
          facts,
        );
        await expect(runCapture("git", ["--version"])).rejects.toThrow(
          /no longer accepts launches/,
        );
      });
      expect(!!retainedEnvelopeOfRun(paths.root, "run-terminal")).toBe(edited);
      expect(existsSync(env.worktree_path)).toBe(edited);
      expect(await pendingWindowsJobs(jobs)).toEqual(new Set());
    } finally {
      await settleWindowsJobs(marker, 5000);
      log.dispose();
      rmSync(root, { force: true, recursive: true, maxRetries: 10 });
    }
  },
  120000,
);

it("emits process_scope.descendants_stopped before deferred terminal commit only when pruned", async () => {
  for (const pruned of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), "cx-pruned-warn-"));
    try {
      const store = new ArtifactStore(root);
      const runId = `run-pruned-${pruned}`;
      const paths = store.createRun(runId);
      const log = new EventLog(paths.eventsPath, runId, "task-pruned");
      const outcome: ScopeReapOutcome = {
        coverage: "tree_only",
        census: "unsupported",
        censusFailure: null,
        ended: [],
        survivors: [],
        unreadable: [],
        reusedGroups: [],
        settled: false,
        incomplete: false,
        completeness: "not_provable",
        completenessReason: pruned ? WINDOWS_JOB_DESCENDANTS_STOPPED_REASON : "no census",
        restricted: false,
        durationMs: 1,
        ...(pruned ? { prunedDescendants: true } : {}),
      };
      const custody = await openRunScopeCustody(
        {
          open: async () => ({ marker: mintRunScopeMarker() }),
          settle: async () => outcome,
        },
        runId,
      );
      custody.announced(() => {})({
        store,
        paths,
        log,
        runId,
        taskId: "task-pruned",
        mode: "agent",
        phase: "run",
      });
      log.emit("run.created", { prompt: "test" });
      log.emit("run.completed", { lifecycle: "succeeded", facts: makeOutcomeFacts("succeeded") });
      await custody.barrier(async () => {});
      await log.commitDeferredTerminal();
      log.dispose();
      const events = readFileSync(paths.eventsPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> });
      const warningIndex = events.findIndex(
        (ev) => ev.type === "harness.event" && isProcessScopeDescendantsStopped(ev.payload),
      );
      const terminalIndex = events.findIndex((ev) => ev.type === "run.completed");
      if (pruned) {
        expect(warningIndex).toBeGreaterThan(-1);
        expect(warningIndex).toBeLessThan(terminalIndex);
      } else {
        expect(warningIndex).toBe(-1);
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }
});

it("notifies onRetentionUnconfirmed when retaining an unfinished copy fails before restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "cx-unretained-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true });
    git("init", "-q");
    git(
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "user.name=fixture",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    );
    const store = new ArtifactStore(root);
    const paths = store.createRun("run-unretained");
    const log = new EventLog(paths.eventsPath, "run-unretained", "task-unretained");
    const onRetentionUnconfirmed = vi.fn();
    const kept = forRun(
      { continuation: { retain: true, onRetentionUnconfirmed } },
      true,
      "run-unretained",
      paths,
      log,
    );
    const manager = new WorkspaceManager(root);
    const env = await kept.envelope(manager, {
      taskId: "task-unretained",
      attemptId: "a01",
      baseRef: "HEAD",
    });
    // Force a retain-stage failure via an unopenable pointer target.
    await kept.settle(manager, env, []);
    const facts = makeOutcomeFacts("failed");
    log.emit("run.created", { prompt: "test" });
    log.emit("run.failed", { facts });
    writeFileSync(join(env.worktree_path, "edit.txt"), "kept");
    mkdirSync(join(paths.finalDir, "retained-envelope.json"), { recursive: true });
    await expect(
      flushContinuationTerminal(
        {
          store,
          paths,
          log,
          runId: "run-unretained",
          taskId: "task-unretained",
          mode: "agent",
          phase: "settle",
        },
        facts,
      ),
    ).rejects.toThrow();
    expect(onRetentionUnconfirmed).toHaveBeenCalledWith("run-unretained");
    log.dispose();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("records auto-init placement before mutation and skips healthy repos", async () => {
  const root = mkdtempSync(join(tmpdir(), "cx-autoinit-place-"));
  try {
    const project = join(root, "plain");
    mkdirSync(project);
    writeFileSync(join(project, "a.txt"), "hello\n");
    const store = new ArtifactStore(root, { claudexorDir: join(root, "runtime") });
    const paths = store.createRun("run-autoinit");
    const log = new EventLog(paths.eventsPath, "run-autoinit", "task-autoinit");
    const recorded: string[] = [];
    const first = await ensureWriteModeGitBoundary(
      project,
      log,
      store,
      paths,
      "run-autoinit",
      "agent",
      undefined,
      undefined,
      async () => {
        // Must fire BEFORE .git exists (before git init runs).
        expect(existsSync(join(project, ".git"))).toBe(false);
        recorded.push(project);
      },
    );
    expect(first).toBeNull();
    expect(recorded).toEqual([project]);
    expect(existsSync(join(project, ".git"))).toBe(true);
    // Healthy repo does not re-trigger beforeMutation.
    const second = await ensureWriteModeGitBoundary(
      project,
      log,
      store,
      paths,
      "run-autoinit",
      "agent",
      undefined,
      undefined,
      async () => {
        recorded.push("unexpected");
      },
    );
    expect(second).toBeNull();
    expect(recorded).toEqual([project]);
    log.dispose();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("refuses auto-init before git init when beforeMutation rejects and preserves typed requiredActions", async () => {
  const root = mkdtempSync(join(tmpdir(), "cx-autoinit-refuse-"));
  try {
    const project = join(root, "uninit");
    mkdirSync(project);
    writeFileSync(join(project, "a.txt"), "hello\n");
    const store = new ArtifactStore(root, { claudexorDir: join(root, "runtime") });
    const paths = store.createRun("run-autoinit-refused");
    const log = new EventLog(paths.eventsPath, "run-autoinit-refused", "task-autoinit-refused");
    const action = "Retry after Windows Job cleanup.";
    const failure = await ensureWriteModeGitBoundary(
      project,
      log,
      store,
      paths,
      "run-autoinit-refused",
      "agent",
      undefined,
      undefined,
      async () => {
        throw Object.assign(
          new Error("No agent started: an earlier Windows Job may still write to this workspace."),
          { status: 409, code: "workspace_still_in_use", requiredActions: [action] },
        );
      },
    );
    expect(failure).toMatchObject({ reason: "workspace_unavailable" });
    expect(existsSync(join(project, ".git"))).toBe(false);
    const failureYaml = readFileSync(join(paths.finalDir, "failure.yaml"), "utf8");
    expect(failureYaml).toContain(action);
    expect(failureYaml).not.toContain("git init");
    log.dispose();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
