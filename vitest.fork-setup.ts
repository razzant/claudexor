import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    forkTraceDir: string | null;
  }
}

type WorkerReply = { __vitest_worker_response__?: boolean; type?: string };

function progress(dir: string | null, pid: number) {
  if (!dir) return { gap: "no trace directory" };
  try {
    // A kill during a write can leave a partial final line.
    const lines = readFileSync(join(dir, String(pid)), "utf8").split("\n");
    const gap = lines.pop() ? "torn final record" : undefined;
    const { file, active, lastStarted, lastFinished } = JSON.parse(lines.pop() ?? "");
    return { file, active, lastStarted, lastFinished, gap };
  } catch {
    return { gap: "no readable checkpoint" };
  }
}

export function setup(project: TestProject) {
  let dir: string | null = null;
  try {
    dir = mkdtempSync(join(tmpdir(), "cx-vitest-"));
  } catch {
    // Still report exit status if temp storage is unavailable.
  }
  project.provide("forkTraceDir", dir);
  const checkpoints = new Map<number, { owners: number; ambiguous: boolean }>();
  const children = channel("child_process");
  function observe(message: unknown) {
    const child = (message as { process: ChildProcess }).process;
    // Node publishes before pid and spawnargs are populated. Vitest 4 forks
    // dist/workers/forks.js with IPC and no arguments after the entrypoint.
    child.once("spawn", () => {
      const pid = child.pid;
      const entry = child.spawnargs.at(-1)?.replaceAll("\\", "/");
      if (!pid || !child.connected || !entry?.endsWith("/vitest/dist/workers/forks.js")) return;
      // A pending exit or a failed unlink makes this PID's file ambiguous for both forks.
      const previous = checkpoints.get(pid);
      const checkpoint = previous ?? { owners: 0, ambiguous: false };
      if (previous) checkpoint.ambiguous = true;
      checkpoint.owners++;
      checkpoints.set(pid, checkpoint);
      // Vitest 4 removes its unexpected-exit listener before requesting a stop.
      // After acknowledging it, a fork can exit naturally before the pool kills it.
      let stopped = false;
      child.on("message", (reply: WorkerReply | null) => {
        if (reply?.__vitest_worker_response__ && reply.type === "stopped") stopped = true;
      });
      child.prependOnceListener("exit", (code, signal) => {
        const unexpected = !stopped && !child.killed;
        const state =
          unexpected && !checkpoint.ambiguous ? progress(dir, pid) : { gap: "reused pid" };
        if (--checkpoint.owners === 0) {
          try {
            if (dir) rmSync(join(dir, String(pid)), { force: true });
            checkpoints.delete(pid);
          } catch {
            // Keep the claim until a later exit or final teardown removes the file.
          }
        }
        if (!unexpected) return;
        const hex =
          process.platform === "win32" && code !== null
            ? `0x${(code >>> 0).toString(16).padStart(8, "0")}`
            : undefined;
        const report = JSON.stringify({
          pid,
          code,
          hex,
          signal,
          totals: "possibly_incomplete",
          ...state,
        });
        process.stderr.write(`[vitest-fork-exit] ${report}\n`);
      });
    });
  }
  children.subscribe(observe);
  return () => {
    children.unsubscribe(observe);
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        process.stderr.write("[vitest-fork-trace] Could not remove checkpoints\n");
      }
    }
  };
}
