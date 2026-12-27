import { constants, accessSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export type ProcessIdentityPlatform = "linux" | "darwin" | "win32";
export type ProcessIdentitySource = "procfs_stat" | "proc_pidinfo" | "win32_process_times";
export type ProcessIdentityUnknownReason =
  | "invalid_pid"
  | "unsupported_platform"
  | "permission_denied"
  | "malformed_response"
  | "helper_unavailable"
  | "helper_failed"
  | "io_error";

export interface KnownProcessIdentity {
  status: "known";
  pid: number;
  platform: ProcessIdentityPlatform;
  source: ProcessIdentitySource;
  /** Opaque locale-independent kernel birth token, compared byte-for-byte. */
  startToken: string;
  /** Kernel-observed process-group id at the same observation. */
  processGroupId: number;
}

export interface MissingProcessIdentity {
  status: "missing";
  pid: number;
  platform: string;
}

export interface UnknownProcessIdentity {
  status: "unknown";
  pid: number;
  platform: string;
  reason: ProcessIdentityUnknownReason;
}

export type ProcessIdentity =
  KnownProcessIdentity | MissingProcessIdentity | UnknownProcessIdentity;
export type ProcessIdentityComparison = "same" | "different" | "missing" | "unknown";

export type LinuxProcessState =
  "R" | "S" | "D" | "Z" | "T" | "t" | "X" | "x" | "K" | "W" | "P" | "I";

export interface ProcessObservation {
  readonly identity: ProcessIdentity;
  /** Mutable Linux execution state from the same proc-stat read as identity. */
  readonly linuxState: LinuxProcessState | null;
}

export interface ProcessIdentityReader {
  read(pid: number): ProcessIdentity;
  self(): ProcessIdentity;
}

export interface ProcessObservationReader {
  observe(pid: number): ProcessObservation;
}

export interface ProcessHelperExecution {
  status: number | null;
  stdout: string;
  stderr: string;
  errorCode?: string;
}
/** @deprecated Use {@link ProcessHelperExecution} — the shape is not Darwin-specific. */
export type DarwinHelperExecution = ProcessHelperExecution;

export interface ProcessIdentityServiceOptions {
  platform?: string;
  selfPid?: number;
  readTextFile?: (path: string) => string;
  /** Absolute path to the bundled proc_pidinfo helper; null disables it. */
  darwinHelperPath?: string | null;
  runDarwinHelper?: (path: string, pid: number) => ProcessHelperExecution;
  /**
   * OPT-IN win32 birth-time reader. Absent (the default service) keeps win32
   * `unsupported_platform`, so a consumer that fails closed there today — run
   * capture, the orphan reaper — is untouched. A lane that needs a Windows
   * identity passes {@link executeWin32ProcessTimes} explicitly and owns the
   * cost, as the daemon writer lease does for its records.
   */
  runWin32Reader?: (pid: number) => ProcessHelperExecution;
}

const LINUX_PROCESS_STATES = new Set<LinuxProcessState>([
  "R",
  "S",
  "D",
  "Z",
  "T",
  "t",
  "X",
  "x",
  "K",
  "W",
  "P",
  "I",
]);

function validPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function canonicalUnsigned(value: string): boolean {
  return value === "0" || /^[1-9][0-9]*$/.test(value);
}

function canonicalPositive(value: string): boolean {
  return /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
}

function unknown(
  pid: number,
  platform: string,
  reason: ProcessIdentityUnknownReason,
): UnknownProcessIdentity {
  return { status: "unknown", pid, platform, reason };
}

/** The fields of a Linux proc stat from field 3 on; field 2, a name, may hold anything. */
const statFields = (raw: string): string[] =>
  raw
    .slice(raw.lastIndexOf(")") + 2)
    .trim()
    .split(/ +/);

/** Parse Linux proc stat fields 3 (state), 5 (pgrp), and 22 (starttime). */
export function parseLinuxProcStatObservation(
  raw: string,
  expectedPid: number,
): ProcessObservation {
  const malformed = (reason: ProcessIdentityUnknownReason): ProcessObservation => ({
    identity: unknown(expectedPid, "linux", reason),
    linuxState: null,
  });
  if (!validPositiveInteger(expectedPid)) return malformed("invalid_pid");
  const firstSpace = raw.indexOf(" ");
  const commEnd = raw.lastIndexOf(")");
  if (firstSpace <= 0 || commEnd <= firstSpace + 1) return malformed("malformed_response");
  const parsedPid = raw.slice(0, firstSpace);
  if (!canonicalPositive(parsedPid) || Number(parsedPid) !== expectedPid) {
    return malformed("malformed_response");
  }
  if (raw[firstSpace + 1] !== "(" || raw[commEnd + 1] !== " ") {
    return malformed("malformed_response");
  }
  const fieldsFromState = statFields(raw);
  const state = fieldsFromState[0];
  const processGroup = fieldsFromState[2];
  const startTicks = fieldsFromState[19];
  if (
    !state ||
    !LINUX_PROCESS_STATES.has(state as LinuxProcessState) ||
    !processGroup ||
    !canonicalPositive(processGroup) ||
    !startTicks ||
    !canonicalUnsigned(startTicks)
  ) {
    return malformed("malformed_response");
  }
  return {
    identity: {
      status: "known",
      pid: expectedPid,
      platform: "linux",
      source: "procfs_stat",
      startToken: `linux:${startTicks}`,
      processGroupId: Number(processGroup),
    },
    linuxState: state as LinuxProcessState,
  };
}

/** Legacy identity-only projection; persisted and wire-facing bytes stay unchanged. */
export function parseLinuxProcStat(raw: string, expectedPid: number): ProcessIdentity {
  return parseLinuxProcStatObservation(raw, expectedPid).identity;
}

export function observeProcess(
  identity: ProcessIdentityReader,
  pid: number,
  observation?: ProcessObservationReader,
): ProcessObservation {
  if (observation) return observation.observe(pid);
  return { identity: identity.read(pid), linuxState: null };
}

/** Strict parser for the bundled Darwin helper's locale-independent protocol. */
export function parseDarwinHelperOutput(raw: string, expectedPid: number): ProcessIdentity {
  if (!validPositiveInteger(expectedPid)) return unknown(expectedPid, "darwin", "invalid_pid");
  const line = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (line.includes("\n") || line.includes("\r"))
    return unknown(expectedPid, "darwin", "malformed_response");
  const fields = line.split("\t");
  if (fields.length !== 5 || fields[0] !== "claudexor-process-identity-v2") {
    return unknown(expectedPid, "darwin", "malformed_response");
  }
  const [, pidText, pgidText, seconds, micros] = fields;
  if (
    !pidText ||
    !canonicalPositive(pidText) ||
    Number(pidText) !== expectedPid ||
    !pgidText ||
    !canonicalPositive(pgidText) ||
    !seconds ||
    !canonicalUnsigned(seconds) ||
    !micros ||
    !/^[0-9]{6}$/.test(micros)
  ) {
    return unknown(expectedPid, "darwin", "malformed_response");
  }
  return {
    status: "known",
    pid: expectedPid,
    platform: "darwin",
    source: "proc_pidinfo",
    startToken: `darwin:${seconds}:${micros}`,
    processGroupId: Number(pgidText),
  };
}

/** One process: same pid and kernel birth, in any group (`setsid`/`setpgid` keep the process). */
export function compareProcessBirth(
  expected: KnownProcessIdentity,
  observed: ProcessIdentity,
): ProcessIdentityComparison {
  if (observed.status !== "known") return observed.status;
  return expected.pid === observed.pid &&
    expected.platform === observed.platform &&
    expected.source === observed.source &&
    expected.startToken === observed.startToken
    ? "same"
    : "different";
}

/** The same process still in its recorded group: the authority to signal that group through it. */
export function compareProcessIdentity(
  expected: KnownProcessIdentity,
  observed: ProcessIdentity,
): ProcessIdentityComparison {
  const birth = compareProcessBirth(expected, observed);
  if (birth !== "same" || observed.status !== "known") return birth;
  return expected.processGroupId === observed.processGroupId ? "same" : "different";
}

export function isKnownProcessIdentity(value: unknown): value is KnownProcessIdentity {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<KnownProcessIdentity>;
  if (
    candidate.status !== "known" ||
    !validPositiveInteger(candidate.pid as number) ||
    !validPositiveInteger(candidate.processGroupId as number)
  )
    return false;
  if (candidate.platform === "linux") {
    return (
      candidate.source === "procfs_stat" &&
      typeof candidate.startToken === "string" &&
      /^linux:(0|[1-9][0-9]*)$/.test(candidate.startToken)
    );
  }
  if (candidate.platform === "darwin") {
    return (
      candidate.source === "proc_pidinfo" &&
      typeof candidate.startToken === "string" &&
      /^darwin:(0|[1-9][0-9]*):[0-9]{6}$/.test(candidate.startToken)
    );
  }
  if (candidate.platform === "win32") {
    return (
      candidate.source === "win32_process_times" &&
      typeof candidate.startToken === "string" &&
      /^win32:[1-9][0-9]*$/.test(candidate.startToken) &&
      // Windows has no process groups: a win32 handle is leader-only.
      candidate.processGroupId === candidate.pid
    );
  }
  return false;
}

function bundledDarwinHelperPath(): string | null {
  // The helper is built into `dist/native`. Resolve it whether this module runs
  // from `dist` (production) or `src` (tsx/vitest) — the `dist` fallback keeps
  // process-identity usable under the src-run test harness.
  const candidates = [
    new URL("./native/claudexor-process-identity", import.meta.url),
    new URL("../dist/native/claudexor-process-identity", import.meta.url),
  ];
  for (const url of candidates) {
    const candidate = fileURLToPath(url);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* try the next layout */
    }
  }
  return null;
}

function executeDarwinHelper(path: string, pid: number): ProcessHelperExecution {
  const result = spawnSync(path, ["--pid", String(pid)], {
    encoding: "utf8",
    timeout: 1_500,
    maxBuffer: 64 * 1024,
    env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    errorCode: (result.error as NodeJS.ErrnoException | undefined)?.code,
  };
}

export {
  executeWin32ProcessTimes,
  executeWin32ProcessTimesAsync,
} from "./process-identity-win32.js";

/** Strict parser for the win32 reader's locale-independent protocol. */
export function parseWin32ReaderOutput(raw: string, expectedPid: number): ProcessIdentity {
  if (!validPositiveInteger(expectedPid)) return unknown(expectedPid, "win32", "invalid_pid");
  const line = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  const fields = line.trim().split("\t");
  if (fields.length !== 3 || fields[0] !== "claudexor-process-identity-win32-v1") {
    return unknown(expectedPid, "win32", "malformed_response");
  }
  const [, pidText, fileTime] = fields;
  // The FILETIME is 100-ns ticks since 1601: ~1.3e17 today, well past
  // Number.MAX_SAFE_INTEGER, so it stays an opaque decimal string.
  if (
    !pidText ||
    !canonicalPositive(pidText) ||
    Number(pidText) !== expectedPid ||
    !fileTime ||
    !/^[1-9][0-9]{0,19}$/.test(fileTime)
  ) {
    return unknown(expectedPid, "win32", "malformed_response");
  }
  return {
    status: "known",
    pid: expectedPid,
    platform: "win32",
    source: "win32_process_times",
    startToken: `win32:${fileTime}`,
    // Windows has no process groups; the handle addresses this process only.
    processGroupId: expectedPid,
  };
}

function readLinuxProcessObservation(
  readTextFile: (path: string) => string,
  pid: number,
): ProcessObservation {
  try {
    return parseLinuxProcStatObservation(readTextFile(`/proc/${pid}/stat`), pid);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ESRCH") {
      return { identity: { status: "missing", pid, platform: "linux" }, linuxState: null };
    }
    if (code === "EACCES" || code === "EPERM") {
      return {
        identity: unknown(pid, "linux", "permission_denied"),
        linuxState: null,
      };
    }
    return { identity: unknown(pid, "linux", "io_error"), linuxState: null };
  }
}

export class ProcessIdentityService implements ProcessIdentityReader {
  private readonly platform: string;
  private readonly selfPid: number;
  private readonly readTextFile: (path: string) => string;
  private readonly darwinHelperPath: string | null;
  private readonly runDarwinHelper: (path: string, pid: number) => ProcessHelperExecution;
  private readonly runWin32Reader?: (pid: number) => ProcessHelperExecution;
  private cachedSelf: ProcessIdentity | undefined;

  constructor(options: ProcessIdentityServiceOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.selfPid = options.selfPid ?? process.pid;
    this.readTextFile = options.readTextFile ?? ((path) => readFileSync(path, "utf8"));
    this.darwinHelperPath =
      options.darwinHelperPath === undefined ? bundledDarwinHelperPath() : options.darwinHelperPath;
    this.runDarwinHelper = options.runDarwinHelper ?? executeDarwinHelper;
    this.runWin32Reader = options.runWin32Reader;
  }

  read(pid: number): ProcessIdentity {
    if (!validPositiveInteger(pid)) return unknown(pid, this.platform, "invalid_pid");
    if (this.platform === "linux") return this.readLinux(pid);
    if (this.platform === "darwin") return this.readDarwin(pid);
    if (this.platform === "win32") return this.readWin32(pid);
    return unknown(pid, this.platform, "unsupported_platform");
  }

  self(): ProcessIdentity {
    this.cachedSelf ??= this.read(this.selfPid);
    return this.cachedSelf;
  }

  private readLinux(pid: number): ProcessIdentity {
    return readLinuxProcessObservation(this.readTextFile, pid).identity;
  }

  private readDarwin(pid: number): ProcessIdentity {
    if (!this.darwinHelperPath) return unknown(pid, "darwin", "helper_unavailable");
    let execution: DarwinHelperExecution;
    try {
      execution = this.runDarwinHelper(this.darwinHelperPath, pid);
    } catch {
      return unknown(pid, "darwin", "helper_failed");
    }
    if (execution.errorCode === "ENOENT" || execution.errorCode === "EACCES") {
      return unknown(pid, "darwin", "helper_unavailable");
    }
    if (execution.status === 3) return { status: "missing", pid, platform: "darwin" };
    if (execution.status === 4) return unknown(pid, "darwin", "permission_denied");
    if (execution.status !== 0) return unknown(pid, "darwin", "helper_failed");
    return parseDarwinHelperOutput(execution.stdout, pid);
  }

  private readWin32(pid: number): ProcessIdentity {
    if (!this.runWin32Reader) return unknown(pid, "win32", "unsupported_platform");
    let execution: ProcessHelperExecution;
    try {
      execution = this.runWin32Reader(pid);
    } catch {
      return unknown(pid, "win32", "helper_failed");
    }
    return win32Identity(execution, pid);
  }
}

/** The win32 reader's exit mapping, one for both readers. */
function win32Identity(execution: ProcessHelperExecution, pid: number): ProcessIdentity {
  if (execution.errorCode) return unknown(pid, "win32", "helper_unavailable");
  if (execution.status === 3) return { status: "missing", pid, platform: "win32" };
  if (execution.status === 4) return unknown(pid, "win32", "permission_denied");
  if (execution.status !== 0) return unknown(pid, "win32", "helper_failed");
  return parseWin32ReaderOutput(execution.stdout, pid);
}

export const defaultProcessIdentityService = new ProcessIdentityService();

/** The asynchronous twin of {@link ProcessIdentityReader} for event-loop-bound owners. */
export interface AsyncProcessIdentityReader {
  read(pid: number): Promise<ProcessIdentity>;
  /**
   * The same single read, to which a process that ended as a whole is missing. A Linux zombie
   * keeps its pid and birth until its parent collects it, for good in a container whose pid 1
   * collects nobody. Absent where the host does not tell that.
   */
  readRunning?(pid: number): Promise<ProcessIdentity>;
}

/** One read of a process as long as it runs ({@link AsyncProcessIdentityReader.readRunning}). */
export const readRunningProcess = (
  reader: AsyncProcessIdentityReader,
  pid: number,
): Promise<ProcessIdentity> => reader.readRunning?.(pid) ?? reader.read(pid);

export interface AsyncProcessIdentityReaderOptions {
  platform?: string;
  /** Absolute path to the bundled proc_pidinfo helper; null disables it. */
  darwinHelperPath?: string | null;
  readTextFile?: (path: string) => Promise<string>;
  runDarwinHelper?: (path: string, pid: number) => Promise<ProcessHelperExecution>;
  /** OPT-IN, as for the synchronous service: {@link executeWin32ProcessTimesAsync}. */
  runWin32Reader?: (pid: number) => Promise<ProcessHelperExecution>;
}

function executeDarwinHelperAsync(path: string, pid: number): Promise<ProcessHelperExecution> {
  return new Promise((resolve) => {
    execFile(
      path,
      ["--pid", String(pid)],
      {
        encoding: "utf8",
        timeout: 1_500,
        maxBuffer: 64 * 1024,
        env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
      },
      (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { code?: unknown }) | null;
        const status =
          failure && typeof failure.code === "number" ? failure.code : failure ? null : 0;
        resolve({
          status,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          ...(failure && typeof failure.code === "string" ? { errorCode: failure.code } : {}),
        });
      },
    );
  });
}

/**
 * Identity reads that never block the event loop: `/proc/<pid>/stat` through
 * fs/promises on Linux, the bundled helper through `execFile` on macOS. The
 * parsing and the missing/permission/failed mapping are byte-for-byte the
 * synchronous service's, so a handle captured by one reader compares equal
 * under the other. win32 stays `unsupported_platform` unless a caller opts in
 * with `runWin32Reader` (no asynchronous owner — the scope reaper — censuses
 * Windows at all).
 */
export function createAsyncProcessIdentityReader(
  options: AsyncProcessIdentityReaderOptions = {},
): AsyncProcessIdentityReader {
  const platform = options.platform ?? process.platform;
  const darwinHelperPath =
    options.darwinHelperPath === undefined ? bundledDarwinHelperPath() : options.darwinHelperPath;
  const readTextFile = options.readTextFile ?? ((path: string) => readFile(path, "utf8"));
  const runDarwinHelper = options.runDarwinHelper ?? executeDarwinHelperAsync;
  const readLinux = async (pid: number, running: boolean): Promise<ProcessIdentity> => {
    const missing = { status: "missing", pid, platform: "linux" } as const;
    if (!validPositiveInteger(pid)) return unknown(pid, "linux", "invalid_pid");
    try {
      const raw = await readTextFile(`/proc/${pid}/stat`);
      const { identity, linuxState } = parseLinuxProcStatObservation(raw, pid);
      // `Z` is told of the main thread alone: others may go on and change files. The process
      // has ended once that zombie is the one thread left (field 20).
      return running && linuxState === "Z" && statFields(raw)[17] === "1" ? missing : identity;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ESRCH") return missing;
      if (code === "EACCES" || code === "EPERM") return unknown(pid, "linux", "permission_denied");
      return unknown(pid, "linux", "io_error");
    }
  };
  return {
    ...(platform === "linux" ? { readRunning: (pid: number) => readLinux(pid, true) } : {}),
    async read(pid: number): Promise<ProcessIdentity> {
      if (platform === "linux") return readLinux(pid, false);
      if (!validPositiveInteger(pid)) return unknown(pid, platform, "invalid_pid");
      if (platform === "darwin") {
        if (!darwinHelperPath) return unknown(pid, platform, "helper_unavailable");
        let execution: ProcessHelperExecution;
        try {
          execution = await runDarwinHelper(darwinHelperPath, pid);
        } catch {
          return unknown(pid, platform, "helper_failed");
        }
        if (execution.errorCode === "ENOENT" || execution.errorCode === "EACCES") {
          return unknown(pid, platform, "helper_unavailable");
        }
        if (execution.status === 3) return { status: "missing", pid, platform };
        if (execution.status === 4) return unknown(pid, platform, "permission_denied");
        if (execution.status !== 0) return unknown(pid, platform, "helper_failed");
        return parseDarwinHelperOutput(execution.stdout, pid);
      }
      if (platform === "win32" && options.runWin32Reader) {
        let execution: ProcessHelperExecution;
        try {
          execution = await options.runWin32Reader(pid);
        } catch {
          return unknown(pid, platform, "helper_failed");
        }
        return win32Identity(execution, pid);
      }
      return unknown(pid, platform, "unsupported_platform");
    },
  };
}

export const defaultAsyncProcessIdentityReader = createAsyncProcessIdentityReader();

export function createProcessObservationReader(
  options: ProcessIdentityServiceOptions = {},
): ProcessObservationReader {
  const platform = options.platform ?? process.platform;
  const identity = new ProcessIdentityService(options);
  const readTextFile = options.readTextFile ?? ((path: string) => readFileSync(path, "utf8"));
  return {
    observe(pid: number): ProcessObservation {
      if (platform === "linux") {
        if (!validPositiveInteger(pid)) {
          return { identity: unknown(pid, platform, "invalid_pid"), linuxState: null };
        }
        return readLinuxProcessObservation(readTextFile, pid);
      }
      return { identity: identity.read(pid), linuxState: null };
    },
  };
}

export const defaultProcessObservationReader = createProcessObservationReader();
