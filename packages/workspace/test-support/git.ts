import { execFileSync } from "node:child_process";

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  // Since Git 2.55 the maintenance that `git commit` leaves in the background holds
  // `objects/maintenance.lock` until it ends, so a listing of the object directory would
  // see that file come and go. What a command starts here ends before it returns.
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.autoDetach",
  GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
// #650: a synchronous child blocks this worker, so Vitest's testTimeout cannot fire
// while it runs. Each Git child gets that same limit: one that lasts this long has
// already failed its test, so the bound only decides when that failure surfaces.
// SIGKILL cannot be ignored. The bound ends this child only.
const GIT_BOUND_MS = 30_000;
type GitFailure = NodeJS.ErrnoException & {
  status: number | null;
  signal: string | null;
  stderr: Buffer | null;
};
// These fixtures pass command lines of about 59,000 characters; a failure keeps both ends.
const clip = (text: string) =>
  text.length <= 1_000
    ? text
    : `${text.slice(0, 500)}…${text.length - 1_000} characters…${text.slice(-500)}`;
export const gitWithin =
  (timeoutMs: number, maxBuffer = 1 << 26) =>
  (repo: string, args: string[], env: Record<string, string> = {}, input?: string) => {
    const argv = ["-C", repo, ...args];
    try {
      return execFileSync("git", argv, {
        env: { ...ENV, ...env },
        input,
        stdio: "pipe", // diagnostics reach the error, not the run log
        maxBuffer,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      })
        .toString("utf8")
        .trim();
    } catch (error) {
      // The same error, its fields kept: the command and its ending lead the message.
      const failure = error as GitFailure;
      const { code, status, signal } = failure;
      const ending = code === "ETIMEDOUT" ? `timed out after ${timeoutMs} ms` : "failed";
      failure.message = `${clip(`git ${argv.join(" ")}`)} ${ending} (status ${status}, signal ${signal}): ${clip(failure.message)}`;
      throw failure;
    }
  };
export const git = gitWithin(GIT_BOUND_MS);

/** Whether `repo` holds `oid`. Absence is exactly `cat-file -e` finishing with
 * status 1 and no diagnostics; any other ending is a failed read and throws. */
export function holdsObject(
  repo: string,
  oid: string,
  env: Record<string, string> = {},
  run = git,
): boolean {
  try {
    run(repo, ["cat-file", "-e", oid], env);
    return true;
  } catch (error) {
    // `code` comes first: a timed-out child can still carry status 1 beside it.
    const { code, status, signal, stderr } = error as GitFailure;
    if (code === undefined && signal === null && status === 1 && stderr?.length === 0) return false;
    throw error;
  }
}

/** Ask the receiving repository for the objects it can read, including dangling blobs. */
export function objectIds(repo: string, env: Record<string, string>): string[] {
  return git(repo, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"], env)
    .split("\n")
    .filter(Boolean)
    .sort();
}
