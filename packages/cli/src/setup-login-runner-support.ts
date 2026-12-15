import type { ChildProcess, spawn } from "node:child_process";
import {
  WINDOWS_RUNTIME_ENV_KEYS,
  interpretedCommand,
  killOwnedProcessTree,
  pickAllowlistedEnv,
  type HarnessInterpreter,
} from "@claudexor/core";
import {
  SETUP_LOGIN_PROTOCOL_VERSION,
  atomicPrivateJson,
  type SetupLoginManifest,
  type SetupLoginRunnerResult,
} from "./setup-login-protocol.js";

export function persistRunnerResult(
  manifest: SetupLoginManifest,
  result: Omit<
    SetupLoginRunnerResult,
    "version" | "jobId" | "executionId" | "commandDigest" | "manifestDigest"
  >,
): void {
  atomicPrivateJson(manifest.resultPath, {
    version: SETUP_LOGIN_PROTOCOL_VERSION,
    jobId: manifest.jobId,
    executionId: manifest.executionId,
    commandDigest: manifest.commandDigest,
    manifestDigest: manifest.manifestDigest,
    ...result,
  } satisfies SetupLoginRunnerResult);
}

export function persistRunnerFailure(
  manifest: SetupLoginManifest,
  now: () => Date,
  permitIssuedAt: string | null,
  errorCode: NonNullable<SetupLoginRunnerResult["errorCode"]>,
  outputTail?: string,
  codexCapabilityMiss?: SetupLoginRunnerResult["codexCapabilityMiss"],
): void {
  persistRunnerCommandFailure(
    manifest,
    now,
    permitIssuedAt,
    errorCode,
    false,
    outputTail,
    codexCapabilityMiss,
  );
}

export function persistRunnerCommandFailure(
  manifest: SetupLoginManifest,
  now: () => Date,
  permitIssuedAt: string | null,
  errorCode: NonNullable<SetupLoginRunnerResult["errorCode"]>,
  commandStarted: boolean,
  outputTail?: string,
  codexCapabilityMiss?: SetupLoginRunnerResult["codexCapabilityMiss"],
): void {
  persistRunnerResult(manifest, {
    permitIssuedAt,
    commandStarted,
    errorCode,
    exitCode: null,
    signal: null,
    finishedAt: now().toISOString(),
    ...(outputTail === undefined ? {} : { outputTail }),
    ...(codexCapabilityMiss ? { codexCapabilityMiss } : {}),
  });
}

export function waitForRunnerExit(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });
}

/** Run `<binary> login --help` captured, bounded to 10s. Fails OPEN: only a
 * COMPLETED probe whose help text lacks the flag reports unsupported. */
export function probeLoginHelp(
  binary: string,
  spawnProcess: typeof spawn,
  probeEnv: NodeJS.ProcessEnv,
  interpreter?: HarnessInterpreter,
): Promise<{ completed: boolean; output: string }> {
  return new Promise((resolveProbe) => {
    const PROBE_OUTPUT_CAP = 65_536;
    const chunks: Buffer[] = [];
    let retainedBytes = 0;
    let settled = false;
    const settle = (completed: boolean) => {
      if (settled) return;
      settled = true;
      resolveProbe({ completed, output: Buffer.concat(chunks).toString("utf8") });
    };
    let probe: ReturnType<typeof spawn>;
    try {
      const invocation = interpretedCommand(binary, ["login", "--help"], probeEnv, interpreter);
      probe = spawnProcess(invocation.binary, invocation.args, {
        // The real vendor spawn's scrubbed allowlist env, never the Terminal's.
        env: invocation.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true, // captured help, unlike the sign-in: no console window
      });
    } catch {
      settle(false);
      return;
    }
    // Byte-accurate retention (UTF-16 string length under-counts multibyte
    // output); decode ONCE at settle so split UTF-8 never corrupts.
    const retain = (chunk: Buffer) => {
      if (retainedBytes >= PROBE_OUTPUT_CAP) return;
      const slice = chunk.subarray(0, PROBE_OUTPUT_CAP - retainedBytes);
      chunks.push(Buffer.from(slice));
      retainedBytes += slice.length;
    };
    probe.stdout?.on("data", retain);
    probe.stderr?.on("data", retain);
    probe.on("error", () => settle(false));
    // `close` (streams drained) + exit code 0: an errored-but-chatty probe
    // (old CLI printing \"unrecognized subcommand\") must fail OPEN to the
    // real spawn, and `exit` could race the final help-output chunks.
    probe.on("close", (code) => settle(code === 0 && retainedBytes > 0));
    const timer = setTimeout(() => {
      try {
        killOwnedProcessTree(probe, "SIGKILL");
      } catch {
        // best-effort
      }
      settle(false);
    }, 10_000);
    timer.unref?.();
  });
}

/** The bootstrap itself never needs model/provider credentials. */
export function runnerBootstrapEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return pickAllowlistedEnv(source, [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "COLORTERM",
    "NO_COLOR",
    "SHELL",
    "USER",
    "LOGNAME",
    "CLAUDEXOR_CONFIG_DIR",
    "CLAUDEXOR_CODEX_NATIVE_HOME",
    "CLAUDEXOR_CLAUDE_NATIVE_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "all_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "CODEX_CA_CERTIFICATE",
    ...WINDOWS_RUNTIME_ENV_KEYS,
  ]);
}
