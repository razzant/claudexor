// #694 r12: a Git step that joins a preparation scope never starts the user's
// fsmonitor (an auto-started `git fsmonitor--daemon` would carry the scope's
// marker and be ended with it at settlement). Real Git, with `core.fsmonitor`
// set in the USER's repository to a hook that logs each call: an unscoped step
// calls it (the control), a scoped one does not; the user's config is unchanged.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintRunScopeMarker } from "@claudexor/core";
import { afterEach, describe, expect, it } from "vitest";
import { git, statusPorcelain } from "./git.js";
import { withScopeMarker } from "./git-run.js";

import { shellQuote } from "../../core/src/test-support/process-fixtures.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0);

function repoWithFsmonitorHook() {
  // The owned path carries a space, an apostrophe and a percent: the hook is
  // handed to Git as a shell command, so it must be shell-quoted (no Git
  // percent expansion applies to core.fsmonitor).
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cx fs'mon 100%-")));
  dirs.push(root);
  const repo = join(root, "repo");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { env }).toString();
  execFileSync("git", ["init", "-q", repo], { env });
  writeFileSync(join(repo, "a"), "a\n");
  git("add", "a");
  git("-c", "user.name=t", "-c", "user.email=t@x", "commit", "-qm", "a");
  const log = join(root, "hook.log");
  const hook = join(root, "fsmonitor-hook.sh");
  // A v2 hook that answers "everything may have changed" after logging the call.
  writeFileSync(hook, `#!/bin/sh\necho called >> ${shellQuote(log)}\nprintf '/\\0'\n`, {
    mode: 0o755,
  });
  git("config", "core.fsmonitor", shellQuote(hook));
  git("config", "core.fsmonitorHookVersion", "2");
  writeFileSync(join(repo, "b"), "b\n");
  return {
    repo,
    git,
    calls: () =>
      existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0,
  };
}

describe.runIf(process.platform !== "win32")(
  "a scoped Git step never starts the user's fsmonitor (#694 r12)",
  () => {
    it("disables fsmonitor and stat shortcuts for scoped Git only, without changing config", async () => {
      const w = repoWithFsmonitorHook();
      w.git("config", "core.ignoreStat", "true");
      const configPath = join(w.repo, ".git", "config");
      const config = readFileSync(configPath);
      const ignoreStat = async (signal?: AbortSignal) => {
        const result = await git(
          w.repo,
          ["config", "--bool", "core.ignoreStat"],
          undefined,
          signal,
        );
        expect(result.code).toBe(0);
        return result.stdout.trim();
      };
      for (const signal of [undefined, new AbortController().signal]) {
        const before = w.calls();
        expect(await statusPorcelain(w.repo, signal)).toContain("?? b");
        expect(w.calls()).toBeGreaterThan(before);
        expect(await ignoreStat(signal)).toBe("true");
      }
      const control = w.calls();
      const scoped = withScopeMarker(undefined, mintRunScopeMarker());
      expect(await statusPorcelain(w.repo, scoped)).toContain("?? b");
      expect(w.calls()).toBe(control);
      expect(await ignoreStat(scoped)).toBe("false");
      expect(readFileSync(configPath)).toEqual(config);
    });
  },
);
