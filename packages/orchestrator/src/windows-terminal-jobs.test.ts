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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { EventLog } from "@claudexor/event-log";
import { ArtifactStore } from "@claudexor/artifact-store";
import { createFakeHarness } from "@claudexor/harness-fake";
import {
  isProcessScopeDescendantsStopped,
  makeOutcomeFacts,
  RunProcessScopeOutcome,
  WINDOWS_JOB_DESCENDANTS_STOPPED_REASON,
} from "@claudexor/schema";
import {
  ENVELOPE_CUSTODY_FILE,
  WorkspaceManager,
  envelopeBaseOf,
  retainForContinuation,
  retainedEnvelopeOfRun,
} from "@claudexor/workspace";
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
import { Orchestrator, type RunInput } from "./orchestrator.js";
import { openRunScopeCustody } from "./runScope.js";
import { announcedRunContext } from "./runTerminalContext.js";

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

it("preserves edited copy on indeterminate tree diff while disposing clean or absent trees", async () => {
  const initRepo = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, windowsHide: true });
    git("init", "-q");
    writeFileSync(join(dir, "a.txt"), "base\n");
    git("add", "a.txt");
    git(
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "user.name=fixture",
      "commit",
      "-qm",
      "base",
    );
  };
  const root = mkdtempSync(join(tmpdir(), "cx-diff-null-"));
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    const manager = new WorkspaceManager(repo, { runtimeRoot: join(root, "runtime") });
    const facts = makeOutcomeFacts("failed");

    // 1) Positive: present edited tree whose Git metadata cannot be compared must NOT be disposed.
    const storeA = new ArtifactStore(root, { claudexorDir: join(root, "store-a") });
    const pathsA = storeA.createRun("run-diff-null");
    const logA = new EventLog(pathsA.eventsPath, "run-diff-null", "task-diff-null");
    const onUnconfirmedA = vi.fn();
    const keptA = forRun(
      { continuation: { retain: true, onRetentionUnconfirmed: onUnconfirmedA } },
      true,
      "run-diff-null",
      pathsA,
      logA,
    );
    const envA = await keptA.envelope(manager, {
      taskId: "task-diff-null",
      attemptId: "a01",
      baseRef: "HEAD",
    });
    writeFileSync(join(envA.worktree_path, "only-copy.txt"), "must survive");
    rmSync(join(envA.worktree_path, ".git"), { recursive: true, force: true });
    writeFileSync(join(envA.worktree_path, ".git"), "corrupt-gitdir-pointer");
    await keptA.settle(manager, envA, []);
    logA.emit("run.created", { prompt: "test" });
    logA.emit("run.failed", { facts });
    await expect(
      flushContinuationTerminal(
        {
          store: storeA,
          paths: pathsA,
          log: logA,
          runId: "run-diff-null",
          taskId: "task-diff-null",
          mode: "agent",
          phase: "settle",
        },
        facts,
      ),
    ).rejects.toThrow(/compare/i);
    expect(onUnconfirmedA).toHaveBeenCalledWith("run-diff-null");
    expect(readFileSync(join(envA.worktree_path, "only-copy.txt"), "utf8")).toBe("must survive");
    expect(readFileSync(pathsA.eventsPath, "utf8")).toContain('"stage":"retain"');
    logA.dispose();

    // 2) Negative control: genuinely clean tree disposes without holding.
    const storeB = new ArtifactStore(root, { claudexorDir: join(root, "store-b") });
    const pathsB = storeB.createRun("run-clean");
    const logB = new EventLog(pathsB.eventsPath, "run-clean", "task-clean");
    const onUnconfirmedB = vi.fn();
    const keptB = forRun(
      { continuation: { retain: true, onRetentionUnconfirmed: onUnconfirmedB } },
      true,
      "run-clean",
      pathsB,
      logB,
    );
    const envB = await keptB.envelope(manager, {
      taskId: "task-clean",
      attemptId: "a01",
      baseRef: "HEAD",
    });
    await keptB.settle(manager, envB, []);
    logB.emit("run.created", { prompt: "test" });
    logB.emit("run.failed", { facts });
    await flushContinuationTerminal(
      {
        store: storeB,
        paths: pathsB,
        log: logB,
        runId: "run-clean",
        taskId: "task-clean",
        mode: "agent",
        phase: "settle",
      },
      facts,
    );
    expect(onUnconfirmedB).not.toHaveBeenCalled();
    expect(existsSync(envB.worktree_path)).toBe(false);
    logB.dispose();

    // 3) Negative control: genuinely absent tree (ENOENT) disposes without holding.
    const storeC = new ArtifactStore(root, { claudexorDir: join(root, "store-c") });
    const pathsC = storeC.createRun("run-absent");
    const logC = new EventLog(pathsC.eventsPath, "run-absent", "task-absent");
    const onUnconfirmedC = vi.fn();
    const keptC = forRun(
      { continuation: { retain: true, onRetentionUnconfirmed: onUnconfirmedC } },
      true,
      "run-absent",
      pathsC,
      logC,
    );
    const envC = await keptC.envelope(manager, {
      taskId: "task-absent",
      attemptId: "a01",
      baseRef: "HEAD",
    });
    rmSync(envC.worktree_path, { recursive: true, force: true });
    await keptC.settle(manager, envC, []);
    logC.emit("run.created", { prompt: "test" });
    logC.emit("run.failed", { facts });
    await flushContinuationTerminal(
      {
        store: storeC,
        paths: pathsC,
        log: logC,
        runId: "run-absent",
        taskId: "task-absent",
        mode: "agent",
        phase: "settle",
      },
      facts,
    );
    expect(onUnconfirmedC).not.toHaveBeenCalled();
    expect(existsSync(envelopeBaseOf(envC))).toBe(false);
    logC.dispose();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("uses strict custody reads on adoption and settlement, preserving edits on corrupt custody", async () => {
  const root = mkdtempSync(join(tmpdir(), "cx-strict-custody-"));
  try {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true });
    git("init", "-q");
    writeFileSync(join(repo, "a.txt"), "base\n");
    git("add", "a.txt");
    git(
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "user.name=fixture",
      "commit",
      "-qm",
      "base",
    );
    const manager = new WorkspaceManager(repo, { runtimeRoot: join(root, "runtime") });
    const facts = makeOutcomeFacts("failed");

    // 1) Corrupt custody during settlement holds run and preserves edited copy.
    const storeA = new ArtifactStore(root, { claudexorDir: join(root, "store-a") });
    const pathsA = storeA.createRun("run-corrupt-settle");
    const logA = new EventLog(pathsA.eventsPath, "run-corrupt-settle", "task-corrupt-settle");
    const onUnconfirmedA = vi.fn();
    const keptA = forRun(
      { continuation: { retain: true, onRetentionUnconfirmed: onUnconfirmedA } },
      true,
      "run-corrupt-settle",
      pathsA,
      logA,
    );
    const envA = await keptA.envelope(manager, {
      taskId: "task-corrupt-settle",
      attemptId: "a01",
      baseRef: "HEAD",
    });
    writeFileSync(join(envA.worktree_path, "edit-a.txt"), "precious");
    writeFileSync(join(envelopeBaseOf(envA), ENVELOPE_CUSTODY_FILE), "{torn");
    await keptA.settle(manager, envA, []);
    logA.emit("run.created", { prompt: "test" });
    logA.emit("run.failed", { facts });
    await expect(
      flushContinuationTerminal(
        {
          store: storeA,
          paths: pathsA,
          log: logA,
          runId: "run-corrupt-settle",
          taskId: "task-corrupt-settle",
          mode: "agent",
          phase: "settle",
        },
        facts,
      ),
    ).rejects.toThrow(/custody/i);
    expect(onUnconfirmedA).toHaveBeenCalledWith("run-corrupt-settle");
    expect(readFileSync(join(envA.worktree_path, "edit-a.txt"), "utf8")).toBe("precious");
    expect(readFileSync(pathsA.eventsPath, "utf8")).toContain('"stage":"custody"');
    logA.dispose();

    // 2) Corrupt custody immediately after creation/adoption holds run and keeps envelope out of immediate disposal.
    const storeB = new ArtifactStore(root, { claudexorDir: join(root, "store-b") });
    const pathsB = storeB.createRun("run-corrupt-open");
    const logB = new EventLog(pathsB.eventsPath, "run-corrupt-open", "task-corrupt-open");
    const onUnconfirmedB = vi.fn();
    const keptB = forRun(
      { continuation: { retain: true, onRetentionUnconfirmed: onUnconfirmedB } },
      true,
      "run-corrupt-open",
      pathsB,
      logB,
    );
    let createdB: Awaited<ReturnType<WorkspaceManager["create"]>> | undefined;
    const corruptingManager = Object.create(manager) as WorkspaceManager;
    corruptingManager.create = async (opts) => {
      createdB = await manager.create(opts);
      writeFileSync(join(createdB.worktree_path, "edit-b.txt"), "keep-me");
      writeFileSync(join(envelopeBaseOf(createdB), ENVELOPE_CUSTODY_FILE), "{corrupt");
      return createdB;
    };
    await expect(
      keptB.envelope(corruptingManager, {
        taskId: "task-corrupt-open",
        attemptId: "a01",
        baseRef: "HEAD",
      }),
    ).rejects.toThrow(/custody/i);
    expect(onUnconfirmedB).toHaveBeenCalledWith("run-corrupt-open");
    // Even if caller cleanup invokes settle(), the envelope stays pending and is not destroyed.
    await keptB.settle(manager, createdB!, []);
    expect(readFileSync(join(createdB!.worktree_path, "edit-b.txt"), "utf8")).toBe("keep-me");
    logB.dispose();

    // 3) Negative control: genuinely absent custody (ENOENT) disposes cleanly without holding.
    const storeC = new ArtifactStore(root, { claudexorDir: join(root, "store-c") });
    const pathsC = storeC.createRun("run-enoent");
    const logC = new EventLog(pathsC.eventsPath, "run-enoent", "task-enoent");
    const onUnconfirmedC = vi.fn();
    const keptC = forRun(
      { continuation: { retain: true, onRetentionUnconfirmed: onUnconfirmedC } },
      true,
      "run-enoent",
      pathsC,
      logC,
    );
    const envC = await keptC.envelope(manager, {
      taskId: "task-enoent",
      attemptId: "a01",
      baseRef: "HEAD",
    });
    rmSync(join(envelopeBaseOf(envC), ENVELOPE_CUSTODY_FILE));
    await keptC.settle(manager, envC, []);
    logC.emit("run.created", { prompt: "test" });
    logC.emit("run.failed", { facts });
    await flushContinuationTerminal(
      {
        store: storeC,
        paths: pathsC,
        log: logC,
        runId: "run-enoent",
        taskId: "task-enoent",
        mode: "agent",
        phase: "settle",
      },
      facts,
    );
    expect(onUnconfirmedC).not.toHaveBeenCalled();
    expect(existsSync(envC.worktree_path)).toBe(false);
    logC.dispose();

    // 4) Adopted retained envelope keeps custody readable through strict read on normal path.
    const prevRunDir = join(root, "prev-run");
    mkdirSync(prevRunDir, { recursive: true });
    const envD = await manager.create({
      taskId: "task-adopt",
      attemptId: "a01",
      baseRef: "HEAD",
      custody: { runId: "run-prev", runDir: prevRunDir },
    });
    writeFileSync(join(envD.worktree_path, "adopted.txt"), "from-prev");
    const adopt = retainForContinuation(
      envD,
      { runId: "run-prev", runDir: prevRunDir },
      "cancelled",
    );
    const storeD = new ArtifactStore(root, { claudexorDir: join(root, "store-d") });
    const pathsD = storeD.createRun("run-adopt-ok");
    const logD = new EventLog(pathsD.eventsPath, "run-adopt-ok", "task-adopt-ok");
    const keptD = forRun(
      { continuation: { retain: true, adopt } },
      true,
      "run-adopt-ok",
      pathsD,
      logD,
    );
    const adoptedEnv = await keptD.envelope(manager, {
      taskId: "task-adopt-ok",
      attemptId: "a01",
      baseRef: "HEAD",
    });
    expect(adoptedEnv.id).toBe(envD.id);
    logD.dispose();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("places execution root and envelopes before commands on convergence, directory, and best-of races with synthesis (Windows)", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-win-place-")));
  try {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true });
    git("init", "-q");
    writeFileSync(join(repo, "a.txt"), "base\n");
    git("add", "a.txt");
    git(
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "user.name=fixture",
      "commit",
      "-qm",
      "base",
    );

    const runScenario = async (
      label: string,
      input: Pick<
        RunInput,
        "attempts" | "n" | "workspaceKind" | "scopePaths" | "synthesis" | "review"
      >,
      windowsMode: boolean,
    ) => {
      const marker = mintRunScopeMarker();
      const recorded: string[] = [];
      const seenBeforeHarness: Array<{
        intent: string;
        cwd: string;
        hasBaseFile: boolean;
        recorded: string[];
      }> = [];
      let callIndex = 0;
      const wrap = (kind: "fake-implement" | "fake-work-complete") => {
        const fake = createFakeHarness(kind);
        return {
          ...fake,
          async *run(spec: Parameters<typeof fake.run>[0]) {
            seenBeforeHarness.push({
              intent: spec.intent,
              cwd: spec.cwd,
              hasBaseFile: existsSync(join(spec.cwd, "a.txt")),
              recorded: [...recorded],
            });
            if (spec.intent === "implement") {
              writeFileSync(join(spec.cwd, `candidate-${++callIndex}.txt`), `${kind}\n`);
            }
            yield* fake.run(spec);
          },
        };
      };
      const agentA = wrap("fake-implement");
      const agentB = wrap("fake-work-complete");
      const recordFolder = vi.fn(async (_m: string, folder: string) => {
        recorded.push(folder);
      });
      await new Orchestrator({
        registry: new Map([
          [agentA.id, agentA],
          [agentB.id, agentB],
        ]),
        reviewers: [],
        runScopes: {
          open: async () => ({ marker }),
          settle: async () => ({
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
            completenessReason: "no census",
            restricted: false,
            durationMs: 1,
          }),
          recordFolder,
          ...(windowsMode ? { recordWindowsFolder: recordFolder } : {}),
        },
      }).run({
        repoRoot: repo,
        prompt: label,
        harnesses: input.n === 2 ? [agentA.id, agentB.id] : [agentA.id],
        ...input,
      });
      return { recorded, seenBeforeHarness, recordFolder };
    };

    // Fresh attempts:1 convergence on Windows records both execRoot and convergence envelope BEFORE harness runs.
    const conv = await runScenario("convergence", { attempts: 1, review: false }, true);
    expect(conv.seenBeforeHarness).toHaveLength(1);
    expect(conv.seenBeforeHarness[0]!.cwd).not.toBe(repo);
    expect(conv.seenBeforeHarness[0]!.recorded).toContain(repo);
    expect(conv.seenBeforeHarness[0]!.recorded).toContain(conv.seenBeforeHarness[0]!.cwd);

    // Multi-candidate directory race (n=2, valid review default + non-empty scopePaths) records
    // execRoot and each candidate's copied envelope BEFORE its harness runs.
    const dirRace = await runScenario(
      "dir-race-2",
      { n: 2, workspaceKind: "directory", scopePaths: ["."] },
      true,
    );
    const dirImplements = dirRace.seenBeforeHarness.filter((r) => r.intent === "implement");
    expect(dirImplements).toHaveLength(2);
    for (const run of dirImplements) {
      expect(run.cwd).not.toBe(repo);
      expect(run.hasBaseFile).toBe(true);
      expect(run.recorded).toContain(repo);
      expect(run.recorded).toContain(run.cwd);
    }

    // Multi-candidate git race with synthesis (n=2, synthesis:"always") records execRoot,
    // both candidate envelopes, and the synthesis envelope BEFORE each harness runs.
    const synthRace = await runScenario("git-race-synth", { n: 2, synthesis: "always" }, true);
    const gitImplements = synthRace.seenBeforeHarness.filter((r) => r.intent === "implement");
    const gitSynth = synthRace.seenBeforeHarness.filter((r) => r.intent === "synthesize");
    expect(gitImplements).toHaveLength(2);
    expect(gitSynth).toHaveLength(1);
    for (const run of [...gitImplements, ...gitSynth]) {
      expect(run.cwd).not.toBe(repo);
      expect(run.recorded).toContain(repo);
      expect(run.recorded).toContain(run.cwd);
    }

    // Negative control (POSIX custodian without recordWindowsFolder): non-singleton paths do not call recordFolder.
    const posixConv = await runScenario("posix-convergence", { attempts: 1, review: false }, false);
    expect(posixConv.recordFolder).not.toHaveBeenCalled();
    const posixRace = await runScenario(
      "posix-race-2",
      { n: 2, workspaceKind: "directory", scopePaths: ["."] },
      false,
    );
    expect(posixRace.recordFolder).not.toHaveBeenCalled();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, 120000);

it("emits preparationPrunedDescendants once at run end (best-effort) and updates process_scope.yaml", async () => {
  for (const scenario of [
    { prepPruned: true, runPruned: false, incomplete: false, expectCount: 1, expectReason: true },
    { prepPruned: true, runPruned: true, incomplete: false, expectCount: 1, expectReason: true },
    { prepPruned: true, runPruned: false, incomplete: true, expectCount: 1, expectReason: false },
    { prepPruned: false, runPruned: false, incomplete: false, expectCount: 0, expectReason: false },
  ]) {
    const root = mkdtempSync(join(tmpdir(), "cx-prep-pruned-"));
    try {
      const store = new ArtifactStore(root);
      const runId = `run-pp-${scenario.prepPruned}-${scenario.runPruned}-${scenario.incomplete}`;
      const paths = store.createRun(runId);
      const log = new EventLog(paths.eventsPath, runId, "task-pp");
      const outcome: ScopeReapOutcome = {
        coverage: "tree_only",
        census: "unsupported",
        censusFailure: null,
        ended: [],
        survivors: [],
        unreadable: [],
        reusedGroups: [],
        settled: false,
        incomplete: scenario.incomplete,
        completeness: "not_provable",
        completenessReason: scenario.incomplete
          ? "Windows Job termination not confirmed"
          : scenario.runPruned
            ? WINDOWS_JOB_DESCENDANTS_STOPPED_REASON
            : "no census",
        restricted: false,
        durationMs: 1,
        ...(scenario.runPruned ? { prunedDescendants: true } : {}),
      };
      const custody = await openRunScopeCustody(
        { open: async () => ({ marker: mintRunScopeMarker() }), settle: async () => outcome },
        runId,
        {
          repoRoot: root,
          ...(scenario.prepPruned ? { preparationPrunedDescendants: true } : {}),
        },
      );
      custody.announced(() => {})(
        announcedRunContext(
          { log, store, paths, runId, taskId: "task-pp", mode: "agent", phase: "race" },
          {} as never,
          () => false,
        ),
      );
      log.emit("run.created", { mode: "agent", prompt: "test" });
      log.emit("run.completed", { lifecycle: "succeeded", facts: makeOutcomeFacts("succeeded") });
      await custody.barrier(async () => {});
      await log.commitDeferredTerminal();
      log.dispose();
      const events = readFileSync(paths.eventsPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> });
      const warnings = events.filter(
        (ev) => ev.type === "harness.event" && isProcessScopeDescendantsStopped(ev.payload),
      );
      expect(warnings).toHaveLength(scenario.expectCount);
      if (scenario.expectCount === 1) {
        // Notice lands right before the deferred terminal so bounded timelines retain it.
        expect(events.at(-1)?.type).toBe("run.completed");
        expect(events.at(-2)?.type).toBe("harness.event");
      }
      const scope = RunProcessScopeOutcome.parse(
        store.readYaml(join(paths.finalDir, "process_scope.yaml")),
      );
      if (scenario.incomplete) {
        expect(scope.incomplete).toBe(true);
        expect(scope.completeness_reason).toContain(outcome.completenessReason);
        expect(scope.completeness_reason).toContain(WINDOWS_JOB_DESCENDANTS_STOPPED_REASON);
      } else {
        const reason = scenario.expectReason
          ? WINDOWS_JOB_DESCENDANTS_STOPPED_REASON
          : outcome.completenessReason;
        expect(scope.completeness_reason).toBe(reason);
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }
});
