import { lstatSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CaptureTermination } from "@claudexor/core";
import { defaultProbePidAlive } from "@claudexor/core";
import { ensureDir, nativeHarnessStateRoot } from "@claudexor/util";

/**
 * The scratch a Claude model step needs on disk: one stable, empty,
 * non-repository working directory shared by every step (nothing that depends
 * on it may change the prompt between steps), and one call directory per step
 * that holds its system prompt file only.
 *
 * A call directory is `call-<owner pid>-<mkdtemp suffix>`. The owner pid lets
 * a later daemon life reclaim what a crash left behind
 * (`reclaimClaudeModelScratch`).
 */
const CALL_DIR = /^call-([1-9]\d*)-[A-Za-z0-9]{6}$/;
const SYSTEM_PROMPT_FILE = "system-prompt.txt";

/** The default parent of the stable working directory and the call directories. */
export function claudeModelScratchRoot(): string {
  return join(nativeHarnessStateRoot(), "claude", "model-call");
}

/** The stable working directory under `root`, created when missing. */
export function stepCwd(root: string): string {
  const cwd = join(root, "cwd");
  ensureDir(cwd);
  return cwd;
}

/** Create this step's call directory beside the stable working directory, with
 * its system prompt file (owner-only). */
export function openCallDir(
  root: string,
  systemPrompt: string,
): { dir: string; systemPromptPath: string } {
  const dir = mkdtempSync(join(root, `call-${process.pid}-`));
  const systemPromptPath = join(dir, SYSTEM_PROMPT_FILE);
  try {
    writeFileSync(systemPromptPath, systemPrompt, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    removeCallDir(dir);
    throw error;
  }
  return { dir, systemPromptPath };
}

/** Remove one call directory: its prompt file, then the directory once empty.
 * Anything else in it is not ours and keeps it. Never throws. */
function removeCallDir(dir: string): boolean {
  try {
    rmSync(join(dir, SYSTEM_PROMPT_FILE), { force: true });
    rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

/** Remove the call directory now. While the direct child may still hold the
 * prompt file open (Windows keeps an open file, so its directory, until it is
 * closed), one more try follows its exit; a later boot reclaims the rest. */
export function releaseCallDir(dir: string, termination: CaptureTermination | undefined): void {
  if (removeCallDir(dir)) return;
  if (termination?.status === "unconfirmed" && !termination.directExited)
    void termination.directExit.then(() => removeCallDir(dir));
}

/**
 * Reclaim the call directories a previous process left behind (a crash keeps
 * its prompt file): only real `call-<pid>-…` directories whose owner pid is
 * gone (signal 0 answers ESRCH); never this process's own, a live or
 * unreadable owner's, a link or another name. The daemon runs it at its
 * exclusive boot, before admission. Best effort.
 */
export function reclaimClaudeModelScratch(root = claudeModelScratchRoot()): string[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const actions: string[] = [];
  for (const name of names) {
    const owner = Number(CALL_DIR.exec(name)?.[1]);
    if (!Number.isSafeInteger(owner) || owner === process.pid || defaultProbePidAlive(owner))
      continue;
    const dir = join(root, name);
    try {
      if (!lstatSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    actions.push(`${name}: ${removeCallDir(dir) ? "removed" : "kept, not removable"}`);
  }
  return actions;
}
