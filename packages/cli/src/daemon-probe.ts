import { interruptibleRead } from "./interruptible-read.js";
import {
  DAEMON_RPC_TIMEOUT_MS,
  readToken,
  canonicalDefaultSocketPath,
  defaultSocketPath,
  inspectDaemonWriterLease,
  inspectRawDaemonWriterLease,
  interruptedRootMigration,
  recoverableWindowsWriterLease,
  rotateToken,
  sameDaemonLeaseOwnerRecord,
  windowsWriterLockHeld,
  windowsWriterTag,
  writerLeaseAnchorPath,
  type DaemonLeaseOwner,
  type DaemonWriterLeaseStatus,
  DaemonTransportError,
  DaemonClient,
} from "@claudexor/daemon";
import {
  createAsyncProcessIdentityReader,
  executeWin32ProcessTimesAsync,
  type ProcessIdentity,
} from "@claudexor/core";
import { daemonOwner, EXTERNAL_DAEMON_REMEDY } from "./daemon-owner.js";
import type { DetachedDaemonLaunch } from "./daemon-launch.js";
import { CliError, NoDaemonReply } from "./cli-error.js";
import { IncompleteControlPointer, type ControlApiAddress } from "./control-api-address.js";
import { recordEngineSkew } from "./engine-skew.js";
import { controlApiAddress, controlApiFetch, handshakeControlApi } from "./live.js";

function daemonBusy(Type = CliError) {
  return new Type("operational", "daemon did not answer in time. Its state is unknown.", {
    ...(daemonOwner() === "external" && { requiredActions: [EXTERNAL_DAEMON_REMEDY] }),
    code: "daemon_busy",
    retryable: true,
  });
}

function refused(cause: unknown): boolean {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

const transportTimeouts = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** Silence and busy replies are retryable. Only the latter contradict a handshake. */
function readFailure(error: unknown) {
  const problem = error as NodeJS.ErrnoException | undefined;
  const code = (problem?.cause as NodeJS.ErrnoException | undefined)?.code ?? problem?.code;
  if (error instanceof NoDaemonReply || (code && transportTimeouts.has(code))) return "silence";
  if (error instanceof DOMException && error.name === "TimeoutError") return "silence";
  if (error instanceof DaemonTransportError && (error.code === "daemon_busy" || code === "EAGAIN"))
    return "silence";
  if (problem?.code === "daemon_busy" || problem?.code === "store_busy") return "busy";
}

export const DAEMON_START_READY_TIMEOUT_MS = 90_000;
export const DAEMON_CONTROL_API_FRESH_START_TAIL_MS = 10_000;

export function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal?.aborted || ms <= 0) return resolve();
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    }
    signal?.addEventListener("abort", finish, { once: true });
  });
}

interface ProbeOptions {
  signal?: AbortSignal;
  /** Start waits for normal admission. A detached launch also waits through absence. */
  purpose?: "start" | "wait" | "ensure";
  launch?: DetachedDaemonLaunch;
  timeoutMs?: number;
}

function unavailable(message: string, retryable = true, Type = CliError) {
  return new Type("operational", message, {
    code: "daemon_unavailable",
    retryable,
    ...(daemonOwner() === "external" && { requiredActions: [EXTERNAL_DAEMON_REMEDY] }),
  });
}

function sameDiscoveryTag(
  left: DaemonLeaseOwner | null | undefined,
  right: DaemonLeaseOwner | null | undefined,
): boolean {
  if (!left || !right) return left === right;
  return left.pid === right.pid && left.token === right.token;
}

function inspectWithoutSyncIdentity(path: string, observed?: ProcessIdentity) {
  return inspectDaemonWriterLease(path, {
    observation: {
      observe(pid) {
        // Every Windows identity check must use its own async observation off the discovery thread.
        if (!observed || observed.pid !== pid) throw daemonBusy(NoDaemonReply);
        return { identity: observed, linuxState: null };
      },
    },
  });
}

// Windows needs a process birth time. Validate the raw record strictly before
// spawning PowerShell off the discovery thread, then recheck the generation.
async function discoveryLease(path: string, signal: AbortSignal) {
  if (process.platform !== "win32") return inspectDaemonWriterLease(path);
  const raw = inspectRawDaemonWriterLease(path);
  if (raw.status !== "owned") return inspectWithoutSyncIdentity(path);
  const { owner } = raw;
  const beforeTag = windowsWriterTag(raw.path);
  const reader = createAsyncProcessIdentityReader({
    runWin32Reader: executeWin32ProcessTimesAsync,
  });
  const observed = await interruptibleRead(signal, () => reader.read(owner.pid)).catch((error) => {
    // Direct operator commands have no outer probe to classify this deadline.
    if (signal.aborted && readFailure(error)) throw daemonBusy(NoDaemonReply);
    throw error;
  });
  if (signal.aborted) throw daemonBusy(NoDaemonReply);
  const afterRaw = inspectRawDaemonWriterLease(path);
  if (afterRaw.status === "absent") return inspectWithoutSyncIdentity(path);
  if (
    afterRaw.status !== "owned" ||
    afterRaw.path !== raw.path ||
    !sameDaemonLeaseOwnerRecord(afterRaw.owner, owner) ||
    !sameDiscoveryTag(beforeTag, windowsWriterTag(afterRaw.path))
  ) {
    throw daemonBusy(NoDaemonReply);
  }
  const lease = inspectWithoutSyncIdentity(path, observed);
  if (
    lease.status !== "owned" ||
    lease.path !== raw.path ||
    !sameDaemonLeaseOwnerRecord(lease.owner, owner) ||
    !sameDiscoveryTag(beforeTag, windowsWriterTag(lease.path))
  ) {
    throw daemonBusy(NoDaemonReply);
  }
  return lease;
}

type LeaseObserver = (lease: DaemonWriterLeaseStatus, socketPath: string) => void;

export async function assertAbsent(
  signal = AbortSignal.timeout(DAEMON_RPC_TIMEOUT_MS),
  purpose?: ProbeOptions["purpose"],
  onLease?: LeaseObserver,
  launchState?: { launched: boolean; refusedWriterPid?: number },
) {
  const { launched, refusedWriterPid } = launchState ?? {};
  const mayRecover =
    !launched && daemonOwner() !== "external" && (purpose === "start" || purpose === "ensure");
  let taggedRecovery = false;
  const canonical = canonicalDefaultSocketPath();
  const paths = new Set([canonical]);
  if (daemonOwner() !== "external") paths.add(defaultSocketPath());
  for (const path of paths) {
    const lease = await discoveryLease(path, signal);
    if (
      lease.status === "absent" ||
      (lease.status === "owned" && lease.capability.status === "proven_stale")
    ) {
      onLease?.(lease, path);
      continue;
    }
    if (
      mayRecover &&
      lease.status === "unknown" &&
      lease.path === writerLeaseAnchorPath(canonical) &&
      interruptedRootMigration(lease.path, lease.reason)
    ) {
      continue;
    }
    // After launch the same proof may invalidate a refused writer's old
    // handshake. Only the pre-launch caller may use it to start a daemon.
    const refusedTag =
      launched &&
      daemonOwner() !== "external" &&
      refusedWriterPid !== undefined &&
      lease.status === "unknown"
        ? (windowsWriterTag(lease.path) ?? undefined)
        : undefined;
    if (
      (mayRecover || (refusedTag && refusedTag.pid === refusedWriterPid)) &&
      recoverableWindowsWriterLease(path, canonical, lease, refusedTag)
    ) {
      taggedRecovery = true;
      continue;
    }
    onLease?.(lease, path);
    throw daemonBusy(NoDaemonReply);
  }
  return taggedRecovery ? ("tagged_recovery" as const) : undefined;
}

function closed(error: unknown) {
  if (!(error instanceof DaemonTransportError) || error.code !== "daemon_unavailable") return false;
  const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
  return error.cause === undefined || code === "ECONNRESET" || code === "EPIPE";
}

type Health = {
  ok?: boolean;
  servingMode?: string;
  controlEndpoint?: string | null;
  pid?: number;
  stopping?: boolean;
};
async function socketProbe(
  deadline: number,
  opts: ProbeOptions | undefined,
  signal: AbortSignal,
  onLease?: LeaseObserver,
  expectedToken?: string,
  refusedWriterPid?: number,
) {
  const { purpose, launch, signal: host } = opts ?? {};
  const launchState = { launched: !!launch };
  const token = readToken();
  if (expectedToken && token !== expectedToken) throw daemonBusy();
  const expired = () => Date.now() >= deadline || signal.aborted;
  if (expired()) throw daemonBusy(NoDaemonReply);
  if (!token) {
    return (await assertAbsent(signal, purpose, onLease, launchState)) ?? null;
  }
  const path = daemonOwner() === "external" ? canonicalDefaultSocketPath() : defaultSocketPath();
  const client = new DaemonClient(path, token);
  try {
    const health = (await client.health(Math.max(1, deadline - Date.now()), host)) as Health;
    if (health?.ok !== true) throw daemonBusy();
    if (health.stopping === true)
      throw new CliError("operational", "daemon is stopping. Reconnect after shutdown.", {
        code: "daemon_stopping",
        retryable: true,
        requiredActions: ["reconnect"],
      });
    return { client, token, health };
  } catch (error) {
    if (!(error instanceof DaemonTransportError)) throw error;
    if (expired() || readFailure(error)) throw daemonBusy(NoDaemonReply);
    if (readToken() !== token) throw daemonBusy(expectedToken ? CliError : NoDaemonReply);
    if (expired()) throw daemonBusy(NoDaemonReply);
    if (refused(error.cause)) {
      return (
        (await assertAbsent(signal, purpose, onLease, { ...launchState, refusedWriterPid })) ?? null
      );
    }
    if (purpose) throw daemonBusy(NoDaemonReply);
    // Only read-only discovery rechecks a closed socket.
    if (!opts || !closed(error)) await assertAbsent(signal, purpose, onLease, launchState);
    throw error;
  }
}

// Legacy writers can truncate the descriptor before publishing it. Corruption
// is a typed refusal, never an invitation to send a bearer to another address.
function pointer(legacy: boolean, retryIncomplete = false) {
  try {
    return controlApiAddress(legacy);
  } catch (error) {
    if (retryIncomplete && error instanceof IncompleteControlPointer) return null;
    if (error instanceof CliError) throw error;
    return null;
  }
}

function checkGeneration(addr: ControlApiAddress, current: ControlApiAddress | null) {
  if (current?.baseUrl !== addr.baseUrl || current.token !== addr.token) throw daemonBusy();
}

function publishedAddress(legacy: boolean, known?: ControlApiAddress) {
  const addr = pointer(legacy, !!known);
  if (known) checkGeneration(known, addr);
  if (!addr)
    throw unavailable(
      "daemon is up but its Control API address is missing",
      true,
      IncompleteControlPointer,
    );
  return addr;
}

async function controlProbe(
  socket: Extract<Awaited<ReturnType<typeof socketProbe>>, { client: DaemonClient }>,
  addr: ControlApiAddress,
  deadline: AbortSignal,
  end: number,
  mode: "startup" | "attach" | "read",
  onLease: LeaseObserver,
) {
  const { health, client } = socket;
  // Keep the in-flight request for the whole budget unless its generation changes.
  const changed = new AbortController();
  const signal = AbortSignal.any([deadline, changed.signal]);
  const verify = () => {
    if (Date.now() < end) checkGeneration(addr, pointer(health.controlEndpoint === undefined));
  };
  const watch = setInterval(() => {
    try {
      verify();
    } catch (error) {
      changed.abort(error);
    }
  }, 1000);
  try {
    const res = await controlApiFetch(addr, "/healthz", { signal, redirect: "manual" });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      if (mode === "startup" || res.status === 503) throw daemonBusy();
      throw unavailable(`daemon health check failed (HTTP ${res.status})`);
    }
    if (((await res.json()) as { ok?: unknown } | null)?.ok !== true) throw daemonBusy();
    verify();
    signal.throwIfAborted();
    if (Date.now() >= end) throw daemonBusy(NoDaemonReply);
    const engine = await handshakeControlApi(addr, undefined, signal);
    changed.signal.throwIfAborted();
    verify();
    return { client, addr, engine, ...(health.pid !== undefined && { pid: health.pid }) };
  } catch (error) {
    changed.signal.throwIfAborted();
    const failure = readFailure(error);
    if (error instanceof SyntaxError) throw daemonBusy();
    if (failure !== "silence" && error instanceof CliError) throw error;
    verify();
    if (failure) throw error;
    if (mode === "startup" || signal.aborted || Date.now() >= end) throw daemonBusy(NoDaemonReply);
    if (refused((error as Error)?.cause)) await assertAbsent(signal, undefined, onLease);
    else if (mode === "attach") throw daemonBusy(NoDaemonReply);
    throw unavailable("claudexord answered but its Control API is unavailable");
  } finally {
    clearInterval(watch);
  }
}

// Leave a final socket and HTTP attempt inside the overall startup budget.
const FINAL_PROBE_MS = 50;

// The clock schedules attempts. Keep the last handshake through any amount of
// silence, until contrary evidence or a new handshake supersedes it.
export async function probeDaemon(
  deadline = Date.now() + DAEMON_RPC_TIMEOUT_MS,
  opts: ProbeOptions = {},
) {
  const { purpose, launch, timeoutMs = DAEMON_START_READY_TIMEOUT_MS } = opts;
  const now = Date.now();
  const timeout = AbortSignal.timeout(Math.max(0, deadline - now));
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  const attachEnd = Math.min(deadline, now + 2 * DAEMON_RPC_TIMEOUT_MS);
  const tail = Math.min(DAEMON_CONTROL_API_FRESH_START_TAIL_MS, timeoutMs);
  const publicationMs = purpose === "wait" && launch ? deadline - now : tail;
  let starting = !!launch || purpose === "wait";
  let publicationEnd: number | undefined;
  let phase = "socket_wait";
  type Connection = Awaited<ReturnType<typeof controlProbe>>;
  let last: { connection: Connection; legacy: boolean } | undefined;
  let problem: CliError | undefined;
  const budgetEnd = () => (starting ? deadline : attachEnd);
  const end = () => Math.min(budgetEnd(), publicationEnd ?? deadline);
  const stage = () => (purpose === "wait" ? "readiness_wait" : phase);
  const expired = () => Date.now() >= end() || timeout.aborted;
  // Ownership can settle a launch race. Only a handshake can establish readiness.
  let otherWriter = false;
  const observeWriter = (pid?: number) => {
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return;
    if (launch) otherWriter = pid !== launch.pid;
    if (last?.connection.pid !== undefined && last.connection.pid !== pid) problem ??= daemonBusy();
  };
  const onLease: LeaseObserver = (lease, leaseSocketPath) => {
    if (lease.status !== "owned" || lease.capability.status !== "capable") return;
    if (
      launch &&
      daemonOwner() !== "external" &&
      lease.capability.reason === "legacy_process_present" &&
      windowsWriterTag(lease.path)
    ) {
      if (!launch.failure() && !expired()) return;
      if (recoverableWindowsWriterLease(leaseSocketPath, canonicalDefaultSocketPath(), lease)) {
        return;
      }
    }
    observeWriter(lease.owner.pid);
  };
  const probeSocket = (token?: string, refusedWriterPid?: number) =>
    socketProbe(end(), opts, signal, onLease, token, refusedWriterPid);
  const checkLaunch = async (handshook?: { pid?: number }) => {
    const failure = launch?.failure();
    if (!launch || !failure || otherWriter) return;
    if (failure.kind === "preclaim_exit" && !expired()) {
      const canonical = canonicalDefaultSocketPath();
      onLease(await discoveryLease(canonical, signal), canonical);
      if (otherWriter && handshook?.pid === launch.pid) throw daemonBusy();
      if (!otherWriter && !handshook && windowsWriterLockHeld(writerLeaseAnchorPath(canonical))) {
        return;
      }
    }
    if (!otherWriter) throw launch.callerError(stage(), timeoutMs);
  };
  // An inconclusive probe says nothing new about a malformed pointer.
  const noteBusy = () => {
    if (problem?.code !== "control_pointer_invalid") problem = daemonBusy();
  };

  for (let delay = 150; !expired(); delay = Math.min(1000, delay * 2)) {
    opts.signal?.throwIfAborted();
    const limit = end();
    const final = limit - Date.now() <= FINAL_PROBE_MS;
    try {
      await checkLaunch();
      if (expired()) break;
      const prior = problem ? undefined : last;
      const known = prior?.connection.addr;
      if (prior) checkGeneration(prior.connection.addr, pointer(prior.legacy, true));
      if (expired()) break;
      const socket = await probeSocket(known?.token, prior?.connection.pid).catch((error) => {
        if (prior && !expired() && readFailure(error) === "silence")
          checkGeneration(prior.connection.addr, pointer(prior.legacy, true));
        if (!closed(error) || signal.aborted || expired()) throw error;
        return probeSocket().catch((next) => {
          // One inconclusive recheck ends the read without another retry.
          throw readFailure(next) ? error : next;
        });
      });
      opts.signal?.throwIfAborted();
      if (!socket || socket === "tagged_recovery") {
        // Only a completed absence check covers every lease path.
        otherWriter = false;
        recordEngineSkew(null);
        const departed = phase !== "socket_wait";
        if (departed) problem = unavailable("daemon stopped during discovery");
        if (!launch && purpose !== "wait") {
          // A positive tagged proof can finish after the attach window. Only
          // that proof may use the remainder of the overall startup budget.
          const tooLate =
            socket === "tagged_recovery" ? Date.now() >= deadline || signal.aborted : expired();
          if (tooLate || (departed && purpose !== "start")) break;
          return null;
        }
      } else {
        observeWriter(socket.health.pid);
        phase = last ? "normal_admission_wait" : "control_api_wait";
        const { controlEndpoint: endpoint, servingMode } = socket.health;
        if (!expired()) {
          if (servingMode === "recovery_only" || endpoint === "pending") starting = true;
          if (endpoint === "pending") publicationEnd = undefined;
        }
        if (endpoint === null && servingMode === "normal")
          throw unavailable(
            "daemon socket is live but the Control API is disabled by CLAUDEXOR_NO_CONTROL_API=1",
            false,
          );
        if (endpoint === "pending") {
          problem = daemonBusy();
          throw problem;
        }
        if (endpoint === null) throw daemonBusy();
        if (known && endpoint !== undefined && endpoint !== known.baseUrl) throw daemonBusy();
        if (expired()) break;
        const legacy = endpoint === undefined;
        let addr;
        try {
          addr = publishedAddress(legacy, known);
        } catch (error) {
          if (!final || !(error instanceof IncompleteControlPointer)) throw error;
          // Keep this reading even if time runs out before the re-read.
          problem = error;
          // A shorter publication window can run to completion. Otherwise
          // keep half the final attempt for health and handshake.
          const retryAt = Math.min(limit, budgetEnd() - FINAL_PROBE_MS / 2);
          await pause(retryAt - Date.now(), signal);
          if (signal.aborted || Date.now() >= budgetEnd()) break;
          addr = publishedAddress(legacy);
        }
        if (problem instanceof IncompleteControlPointer) problem = daemonBusy();
        if (addr.token !== socket.token || (endpoint !== undefined && endpoint !== addr.baseUrl))
          throw daemonBusy();
        publicationEnd = undefined;
        const readSignal =
          starting || deadline === attachEnd
            ? signal
            : AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, attachEnd - Date.now()))]);
        const mode = starting ? "startup" : purpose ? "attach" : "read";
        if (expired()) break;
        const result = await controlProbe(socket, addr, readSignal, budgetEnd(), mode, onLease);
        if (!purpose || result.engine.servingMode === "normal") {
          await checkLaunch({ pid: result.pid });
          opts.signal?.throwIfAborted();
          return result;
        }
        starting = true;
        last = { connection: result, legacy };
        problem = undefined;
      }
    } catch (error) {
      opts.signal?.throwIfAborted();
      const failure = readFailure(error);
      const keepHandshake = last && !problem && failure === "silence";
      if (!keepHandshake) recordEngineSkew(null);
      if (failure === "busy" && phase === "socket_wait") phase = "control_api_wait"; // store_busy
      if (error instanceof IncompleteControlPointer) {
        publicationEnd ??= Date.now() + publicationMs;
        problem = error;
      } else if (closed(error)) {
        noteBusy();
        break;
      } else if (!failure) throw last ? afterRecovery(error) : error;
      else if (!keepHandshake) noteBusy();
    }
    const remaining = end() - Date.now();
    const reserve = Math.min(FINAL_PROBE_MS, Math.floor(remaining / 4));
    const wait = final && end() === limit ? remaining : Math.min(delay, remaining - reserve);
    await pause(wait, signal);
  }
  opts.signal?.throwIfAborted();
  const ownLaunch = otherWriter ? undefined : launch;
  if (ownLaunch?.failure()) problem = ownLaunch.callerError(stage(), timeoutMs);
  else if (!problem && last) return last.connection;
  else if (ownLaunch && problem?.code !== "control_pointer_invalid")
    problem = ownLaunch.callerError(stage(), publicationEnd ? publicationMs : timeoutMs);
  else if (!launch && !problem && purpose === "wait" && phase === "socket_wait") return null;
  recordEngineSkew(null);
  problem ??= daemonBusy();
  throw last ? afterRecovery(problem) : problem;
}

function afterRecovery(error: unknown) {
  if (!(error instanceof Error)) return error;
  const problem = error as CliError;
  const message = `${problem.message} Last confirmed mode: recovery_only.`;
  return new CliError(problem.category ?? "operational", message, {
    ...problem,
    context: { ...problem.context, lastKnownServingMode: "recovery_only" },
  });
}

export async function rotateStoppedDaemonToken() {
  const deadline = Date.now() + DAEMON_RPC_TIMEOUT_MS;
  const signal = AbortSignal.timeout(DAEMON_RPC_TIMEOUT_MS);
  if (await socketProbe(deadline, undefined, signal))
    throw new Error("daemon is running; stop it first (claudexor daemon stop), then rotate");
  rotateToken();
}

// Direct socket RPCs (including job status) do not go through discovery.
export async function operatorError(error: unknown) {
  if (error instanceof DaemonTransportError && error.code === "daemon_unavailable") {
    try {
      await assertAbsent();
      if (refused(error.cause)) return unavailable("daemon is not running");
    } catch (failure) {
      return failure;
    }
  }
  return error;
}
