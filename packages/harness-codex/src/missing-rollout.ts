import type { BigIntStats } from "node:fs";
import { lstat, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { CODEX_SESSION_ID } from "./rollout-lineage.js";

/** Only the store directories themselves may legitimately be absent. A missing
 * descendant after listing its parent means that the observation raced a writer. */
async function directory(path: string, optional: boolean): Promise<BigIntStats | null> {
  try {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isDirectory()) throw new Error("Expected a plain rollout directory");
    return stat;
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Negative proof after a refused resume only. The normal transcript locator
 * skips unreadable directories and stops at one representation. Here even a
 * compressed part, imported name or archive entry vetoes recovery. Inspect
 * names only, never history contents. Any incomplete observation vetoes it too.
 */
export async function missingCodexRollout(
  home: string,
  threadId: string,
  stopped: () => boolean,
  remaining = 100_000,
): Promise<boolean> {
  if (!isAbsolute(home) || !CODEX_SESSION_ID.test(threadId) || stopped()) return false;
  const id = threadId.toLowerCase();
  const seen = new Map<string, BigIntStats | null>();
  const inspect = async (path: string, depth: number): Promise<boolean> => {
    if (stopped()) return false;
    const before = await directory(path, depth === 0);
    seen.set(path, before);
    if (!before) return true;
    for await (const entry of await opendir(path)) {
      if (stopped() || --remaining < 0) return false;
      // An undecodable directory name could otherwise take us into a sibling.
      if (entry.name.includes("\uFFFD") || entry.name.toLowerCase().includes(id)) return false;
      if (entry.isDirectory()) {
        if (depth === 3 || !(await inspect(join(path, entry.name), depth + 1))) return false;
      } else if (!entry.isFile()) return false;
    }
    return true;
  };
  try {
    const root = await realpath(home);
    const store = await directory(root, false);
    for (const name of ["sessions", "archived_sessions"]) {
      if (!(await inspect(join(root, name), 0))) return false;
    }
    for (const [path, before] of seen) {
      if (stopped()) return false;
      const now = await directory(path, before === null);
      if (
        before?.dev !== now?.dev ||
        before?.ino !== now?.ino ||
        before?.mtimeNs !== now?.mtimeNs ||
        before?.ctimeNs !== now?.ctimeNs
      )
        return false;
    }
    const now = await directory(root, false);
    return (
      store?.dev === now?.dev &&
      store?.ino === now?.ino &&
      (await realpath(home)) === root &&
      !stopped()
    );
  } catch {
    return false;
  }
}
