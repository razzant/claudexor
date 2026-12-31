import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { EventLog } from "@claudexor/event-log";
import { ArtifactStore } from "@claudexor/artifact-store";
import { makeOutcomeFacts } from "@claudexor/schema";
import { WorkspaceManager, retainedEnvelopeOfRun } from "@claudexor/workspace";
import {
  mintRunScopeMarker,
  openWindowsJobs,
  settleWindowsJobs,
  withinRunScope,
  runCapture,
  pendingWindowsJobs,
} from "@claudexor/core";
import { flushContinuationTerminal, forRun } from "./continuation-custody.js";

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
