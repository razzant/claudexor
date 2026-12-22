import { isAbsolute, resolve } from "node:path";
import {
  composeSpawnEnv,
  envPath,
  harnessBinaryIdentityOnPath,
  runCaptureRaw,
} from "@claudexor/core";
import { rateLimitReceipts } from "./model-frames.js";
import type { ClaudeModelSpawnResult } from "./model-stream.js";

type Env = Record<string, string | null | undefined>;

/** What one `claude -p` child needs; the seam tests replace. */
export interface ClaudeModelSpawnRequest {
  bin: string;
  args: string[];
  cwd: string;
  env: Env;
  /** One stream-json user frame on stdin; Windows' command-line limit and
   * `.cmd` shim quoting cannot carry arbitrary text. */
  input: string;
  abortSignal: AbortSignal;
}

/** Resolve explicitly relative overrides from the child's cwd. Bare names
 * still use the same PATH search as the login probe and spawn. */
export function launcherIn(bin: string, cwd: string): string {
  return isAbsolute(bin) || !/[\\/]/.test(bin) ? bin : resolve(cwd, bin);
}

/** Same selection as the spawn layer, using only passive core file identity.
 * The version may be unknown even when files and their replacement are observable. */
export function launcherIdentity(bin: string, env: Env): string | null {
  const platform = process.platform;
  const childEnv = composeSpawnEnv("mirror_native", env);
  const path =
    envPath(childEnv, platform) ?? (platform === "win32" ? envPath(process.env, platform) : "");
  const identity = harnessBinaryIdentityOnPath(bin, path ?? "", platform, childEnv);
  if (!identity) return null;
  return JSON.stringify([
    identity.path,
    identity.ino,
    identity.size,
    identity.mtimeMs,
    identity.interpreter,
  ]);
}

/** Shared byte-exact process owner, with combined buffer budget and tree stop. */
export async function spawnClaude(
  request: ClaudeModelSpawnRequest,
): Promise<ClaudeModelSpawnResult> {
  const receipts = rateLimitReceipts(Date.now);
  const exit = await runCaptureRaw(request.bin, request.args, {
    cwd: request.cwd,
    env: request.env,
    input: request.input,
    abortSignal: request.abortSignal,
    cancelSignal: "SIGTERM",
    cancelKillDelayMs: 2000,
    stdoutBytes: true,
    onOutput: (stream, chunk) => {
      if (stream === "stdout") receipts.write(chunk);
    },
  });
  return {
    code: exit.code,
    signal: exit.signal,
    stdout: exit.stdoutBytes ?? Buffer.alloc(0),
    stderr: exit.stderr,
    stdoutEnded: exit.stdoutEnded === true,
    ...(exit.drain ? { drain: exit.drain } : {}),
    ...(exit.termination ? { termination: exit.termination } : {}),
    rateLimitReceivedAt: receipts.times,
  };
}
