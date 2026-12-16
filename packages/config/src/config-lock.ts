import { statSync, unlinkSync, writeFileSync } from "node:fs";

/**
 * Two-writer safety: run `fn` while holding an advisory lock file
 * (O_EXCL create; stale after 10s). ONE owner of the locking discipline —
 * every read-mutate-write config cycle (global config, per-repo trust files)
 * must go through here so concurrent daemon and CLI writers can never
 * interleave into torn YAML or lose one writer's fields.
 */
export function withConfigLock<T>(path: string, fn: () => T): T {
  const lockPath = `${path}.lock`;
  const LOCK_STALE_MS = 10_000;
  const deadline = Date.now() + LOCK_STALE_MS;
  for (;;) {
    try {
      writeFileSync(lockPath, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let heldSince = 0;
      try {
        heldSince = statSync(lockPath).mtimeMs;
      } catch {
        continue; // holder just released; retry immediately
      }
      if (Date.now() - heldSince > LOCK_STALE_MS) {
        // Stale lock from a crashed writer: break it loudly-in-band.
        try {
          unlinkSync(lockPath);
        } catch {
          /* raced with another breaker */
        }
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`config lock at ${lockPath} is held by another writer; retry in a moment`);
      }
      // Sleep 25ms without spinning the event loop (Atomics.wait is the
      // standard synchronous sleep; config writes are rare and brief).
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      /* already broken as stale */
    }
  }
}
