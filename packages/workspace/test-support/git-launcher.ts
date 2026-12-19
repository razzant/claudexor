import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shellQuote } from "../../core/src/test-support/process-fixtures.js";
export function recordGitCalls(root: string) {
  const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  // The spawn layer searches the HOME-relative launcher directories first.
  const home = join(root, "home");
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const calls = join(root, "calls");
  writeFileSync(
    join(bin, "git"),
    [
      "#!/bin/sh",
      `echo "$*" >> ${shellQuote(calls)}`,
      `exec ${shellQuote(REAL_GIT)} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  const started = () =>
    existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [];
  return { home, started, reset: () => writeFileSync(calls, "") };
}
