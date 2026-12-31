import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { jobTicketName } from "./windows-job-ticket.js";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { isAbsolute, join, toNamespacedPath } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ProcessTreeTerminationOutcome } from "./process-tree.js";
import { isRunScopeMarkerName } from "./process-scope.js";

// Only a scope opened by this daemon owns a Job. An inherited host marker
// must not enroll setup, the quota poller or other shared launches.
export interface TerminalJobRegistrar {
  open(marker: string, folders: readonly string[]): Promise<void>;
  finish(marker: string, settled: boolean): Promise<void>;
}
interface Job {
  stop(): void;
  empty: Promise<boolean>;
  onConfirmed(cb: () => void): void;
  retire(): void;
}
interface Scope {
  directory: string;
  boot: string | undefined;
  active?: Set<string>;
  terminal?: TerminalJobRegistrar;
  onLoss?: (reason: string) => void;
  live: Set<Job>;
  settling?: Promise<boolean>;
  pruned?: boolean;
  lost: boolean;
  closed: boolean;
  settled: boolean;
}
const scopes = new Map<string, Scope>();
const controls = new WeakMap<ChildProcess, Job>();
export const WINDOWS_JOB_UNCONFIRMED = "Windows Job termination not confirmed";

/** A direct exit is not evidence that a session writer is gone. Allow the
 * helper's trailing empty frame to arrive, never stop a live service here. */
export function pendingWriter(child: ChildProcess): Promise<boolean> | undefined {
  const job = controls.get(child);
  return job && boundedEmpty([job], 100).then((empty) => !empty);
}

export async function openWindowsJobs(
  marker: string,
  directory: string,
  active?: Set<string>,
  boot?: string,
  terminal?: TerminalJobRegistrar,
  onLoss?: (reason: string) => void,
): Promise<void> {
  if (!isRunScopeMarkerName(marker) || scopes.has(marker)) throw new Error("Invalid Job scope");
  await mkdir(directory, { recursive: true });
  scopes.set(marker, {
    directory,
    active,
    boot,
    terminal,
    onLoss,
    live: new Set(),
    lost: false,
    closed: false,
    settled: false,
  });
}

/** Snapshot this association in the async launch context: a late continuation
 * still belongs to the closed scope, not to an unscoped plain spawn. */
export function windowsJobScope(marker: string | undefined): Scope | undefined {
  return marker ? scopes.get(marker) : undefined;
}

/** During a boot only the native owner can retire its ticket, after no
 * launch or an observed zero. Startup archives proven prior boots first. */
export async function pendingWindowsJobs(directory: string): Promise<Set<string>> {
  let files: string[];
  try {
    files = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
  return new Set(files.filter((f) => f.endsWith(".pending")).map((f) => f.split(".")[0]!));
}

async function boundedEmpty(jobs: Job[], ms: number): Promise<boolean> {
  if (!jobs.length) return true;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.all(jobs.map((j) => j.empty)).then((results) => results.every(Boolean)),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function settleWindowsJobs(
  marker: string,
  ms: number,
  onPruned?: () => void,
): Promise<boolean> {
  const scope = scopes.get(marker);
  if (!scope) return true;
  scope.closed = true;
  if (!scope.settling) {
    const jobs = [...scope.live];
    for (const job of jobs) job.stop();
    scope.settling = boundedEmpty(jobs, ms).then((empty) => {
      scope.settled = true;
      for (const job of jobs) job.retire();
      scopes.delete(marker);
      return empty && !scope.lost;
    });
  }
  const settled = await scope.settling;
  if (scope.pruned) onPruned?.();
  return settled;
}

/** Creation was authorized but the helper could not report the actual exit. */
export class WindowsJobLost extends Error {
  readonly code = "windows_job_unconfirmed";
  constructor(cause: Error) {
    super("Windows Job supervision lost; command termination unconfirmed", { cause });
    this.name = "WindowsJobLost";
  }
}

/** The native Windows Job helper binary itself is missing, invalid, or failed to start. */
export class WindowsJobHelperError extends Error {
  readonly code = "windows_job_helper_unavailable";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "WindowsJobHelperError";
  }
}

export function stopWindowsJob(child: ChildProcess): boolean {
  const job = controls.get(child);
  job?.stop();
  return !!job;
}

function invokeConfirmed(confirmed: () => void): void {
  try {
    void Promise.resolve(confirmed()).catch(() => {});
  } catch {
    // Best-effort post-exit confirmation must never become an unhandled rejection.
  }
}

/** A direct close alone cannot release a session writer that belongs to a Job. */
export function afterWindowsJob(child: ChildProcess, confirmed: () => void): void {
  const job = controls.get(child);
  if (!job) confirmed();
  else job.onConfirmed(confirmed);
}

export function cancelWindowsJob(
  child: ChildProcess,
  ms: number,
): Promise<ProcessTreeTerminationOutcome> | undefined {
  const job = controls.get(child);
  if (!job) return undefined;
  job.stop();
  return boundedEmpty([job], ms).then((empty) =>
    empty
      ? { state: "confirmed", pgids: [] }
      : {
          state: "unconfirmed",
          survivors: [],
          unresolved: child.pid ? [{ pgid: child.pid, reason: "windows_job_unconfirmed" }] : [],
        },
  );
}

export function helperPath(): string {
  const adjacent = fileURLToPath(new URL("./native/claudexor-conpty-helper.exe", import.meta.url));
  const dev = fileURLToPath(new URL("../dist/native/claudexor-conpty-helper.exe", import.meta.url));
  const candidate = import.meta.url.endsWith("/src/windows-run-job.ts") ? dev : adjacent;
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(candidate);
  } catch (cause) {
    throw new WindowsJobHelperError(`Windows Job helper is unavailable at ${candidate}`, { cause });
  }
  if (!stat.isFile()) {
    throw new WindowsJobHelperError(`Invalid Windows Job helper at ${candidate}`);
  }
  return candidate;
}

function launchError(binary: string, number: number): Error {
  const codes: Record<number, string> = {
    2: "ENOENT",
    3: "ENOENT",
    5: "EACCES",
    193: "ENOEXEC",
    1223: "ECANCELED",
    1460: "ETIMEDOUT",
  };
  return Object.assign(new Error(`Windows Job launch failed (${number})`), {
    code: codes[number] ?? "EIO",
    path: binary,
  });
}

/** The helper's own exit is NEVER the program's exit. Present only the
 * ChildProcess operations used at the five internal launch sites. Streams
 * go directly to the target. Closing them cannot drop custody of the Job. */
export function spawnWindowsJob(
  scope: Scope,
  marker: string,
  binary: string,
  args: readonly string[],
  options: SpawnOptions,
  launch: (file: string, args: string[], options: SpawnOptions) => ChildProcess,
  onLaunched?: () => void,
): ChildProcess {
  if (scope.closed || scope.lost) throw new Error("Windows Job scope no longer accepts launches");
  if (!isAbsolute(binary))
    throw Object.assign(new Error("Windows Job requires a resolved program"), {
      code: "ENOENT",
      path: binary,
    });
  if (
    !Array.isArray(options.stdio) ||
    options.stdio.length !== 3 ||
    options.shell ||
    options.windowsVerbatimArguments
  )
    throw new Error("Unsupported Windows Job launch shape");
  const ticket = toNamespacedPath(join(scope.directory, jobTicketName(marker, scope.boot)));
  const helperExe = helperPath();
  const helperStartError = (err: unknown): Error => {
    if (err instanceof WindowsJobHelperError) return err;
    if (
      err instanceof Error &&
      (err as NodeJS.ErrnoException).code === "ENOENT" &&
      options.cwd !== undefined &&
      !existsSync(options.cwd)
    )
      return err;
    const detail = err instanceof Error ? err.message : String(err);
    return new WindowsJobHelperError(`Windows Job helper failed to start: ${detail}`, {
      cause: err,
    });
  };
  let helper: ChildProcess;
  try {
    helper = launch(
      helperExe,
      [
        "--run-job",
        String(process.pid),
        ticket,
        options.detached ? "none" : "hidden",
        binary,
        ...args,
      ],
      {
        ...options,
        windowsHide: true,
        detached: true,
        stdio: [...options.stdio, "pipe"],
      },
    );
  } catch (error) {
    throw helperStartError(error);
  }
  const control = helper.stdio[3] as Duplex | null;
  let resolve!: (empty: boolean) => void;
  let stopped = false,
    ended = false,
    failed = false,
    permitted = false,
    retired = false,
    confirmedEmpty = false,
    pruned = false;
  let confirmedCallbacks: Array<() => void> | null = [];
  const job: Job = {
    empty: new Promise<boolean>((done) => {
      resolve = done;
    }),
    stop() {
      if (stopped || ended) return;
      stopped = true;
      control?.write("S");
    },
    onConfirmed(cb) {
      if (retired || scope.settled) return;
      if (confirmedEmpty) {
        invokeConfirmed(cb);
        return;
      }
      confirmedCallbacks?.push(cb);
    },
    retire() {
      retired = true;
      confirmedCallbacks = null;
    },
  };
  scope.live.add(job);
  const target = Object.assign(new EventEmitter(), {
    stdin: helper.stdin,
    stdout: helper.stdout,
    stderr: helper.stderr,
    pid: undefined as number | undefined,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: () => {
      job.stop();
      return true;
    },
  });
  const child = target as unknown as ChildProcess;
  const exited = () => target.exitCode !== null || target.signalCode !== null;
  controls.set(child, job);
  const watchdog = setTimeout(() => fail(new Error("Windows Job launch timed out")), 35_000);
  const finish = (empty: boolean) => {
    if (ended) return;
    ended = true;
    clearTimeout(watchdog);
    scope.live.delete(job);
    if (!empty) scope.lost = true;
    const callbacks = confirmedCallbacks;
    confirmedCallbacks = null;
    if (empty && !retired && !scope.settled) {
      confirmedEmpty = true;
      if (callbacks) for (const cb of callbacks) invokeConfirmed(cb);
    }
    resolve(empty);
  };
  const fail = (err: Error, reason = "control protocol failure") => {
    if (ended || failed) return;
    failed = true;
    control?.destroy();
    finish(!permitted);
    if (permitted && scope.onLoss) invokeConfirmed(() => scope.onLoss!(reason));
    // The target's own exit remains valid. Its pipes may still contain
    // buffered data: let the consumer apply its normal drain policy.
    if (exited()) return;
    target.stdin?.destroy();
    target.stdout?.destroy();
    target.stderr?.destroy();
    target.emit("error", permitted ? new WindowsJobLost(err) : err);
  };
  helper.once("error", (err) => fail(helperStartError(err)));
  if (!control) {
    if (helper.pid) queueMicrotask(() => fail(new Error("Missing Windows Job control pipe")));
    return child;
  }
  let outputs = 0;
  const close = () => {
    if (exited() && outputs === 0) target.emit("close", target.exitCode, target.signalCode);
  };
  for (const output of [target.stdout, target.stderr])
    if (output) {
      outputs++;
      output.once("close", () => {
        outputs--;
        close();
      });
    }
  const receive = (line: string) => {
    if (ended) return;
    if (line === "ready" && !permitted) {
      if (stopped || scope.closed) {
        job.stop();
        return;
      }
      permitted = true;
      control.write("G");
      return;
    }
    if (line === "pruned" && target.pid) {
      pruned = true;
      return;
    }
    if (line === "empty" && exited()) {
      if (pruned && !retired && !scope.settled) scope.pruned = true;
      finish(true);
      control.destroy();
      return;
    }
    const frame = /^(started|exit|stopped|error|fault) (\d{1,10})$/.exec(line);
    const value = Number(frame?.[2]);
    if (frame && value <= 0xffffffff) {
      if (frame[1] === "fault") {
        const reason = `native fault ${value}`;
        fail(new Error(reason), reason);
        return;
      }
      if (frame[1] === "error" && !target.pid) {
        permitted = false;
        fail(launchError(binary, value));
        return;
      }
      if (frame[1] === "started" && permitted && value > 0 && !target.pid) {
        target.pid = value;
        clearTimeout(watchdog);
        try {
          onLaunched?.();
          target.emit("spawn");
        } catch (error) {
          fail(error as Error);
          return;
        }
        if (!stopped) control.write("R");
        return;
      }
      if ((frame[1] === "exit" || frame[1] === "stopped") && target.pid && !exited()) {
        if (frame[1] === "stopped") target.signalCode = "SIGKILL";
        else target.exitCode = value;
        target.stdin?.destroy();
        target.emit("exit", target.exitCode, target.signalCode);
        close();
        return;
      }
    }
    fail(new Error("Windows Job helper failed during launch or supervision"));
  };
  let partial = "";
  control.setEncoding("ascii");
  control.on("data", (chunk: string) => {
    const frames = (partial + chunk).split("\n");
    partial = frames.pop()!;
    for (const line of frames) receive(line);
    if (partial.length > 64) fail(new Error("Invalid Windows Job control frame"));
  });
  control.on("error", (error) => fail(error, "control I/O failure before empty"));
  control.once("close", () =>
    fail(new Error("Windows Job control lost"), "control closed before empty"),
  );
  return child;
}
