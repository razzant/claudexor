import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  awaitDaemonTermination,
  inspectDaemonWriterLease,
  type DaemonClient as DaemonClientType,
} from "@claudexor/daemon";
import { harnessRuntimeEnv } from "@claudexor/core";
import { hashJson } from "@claudexor/util";
import { CliError, controlProblemError, withAcceptedReceipt } from "./cli-error.js";
import { daemonOwner, managedDaemonUnavailable } from "./daemon-owner.js";
import {
  CLI_DAEMON_LAUNCH_SOURCES,
  launchDetachedDaemon,
  type CliDaemonLaunchSource,
  type DetachedDaemonLaunch,
} from "./daemon-launch.js";
import { probeDaemon, pause, DAEMON_START_READY_TIMEOUT_MS } from "./daemon-probe.js";
export { DAEMON_START_READY_TIMEOUT_MS } from "./daemon-probe.js";
import { controlApiFetch, followRun, type ControlApiAddress } from "./live.js";
import { mergeDaemonRunOutcome } from "./daemon-outcome.js";
import {
  ControlRunState,
  isTerminalLifecycle,
  taskGroupLaunchMetadata,
  acceptedReceiptMetadata,
  CONTROL_STORE_IDENTITY_HEADER,
  type TaskGroupReceipt,
  type RunOutcomeFacts,
} from "@claudexor/schema";
import { acceptedPreRunFailure, runStartError } from "./run-start-acceptance.js";

/** A null result proves absence. No read-only caller may start a replacement. */
export const connectDaemonIfRunning = probeDaemon;

export function waitForDaemonReady(
  timeoutMs = DAEMON_START_READY_TIMEOUT_MS,
  launch?: DetachedDaemonLaunch,
) {
  return connectDaemonIfRunning(Date.now() + timeoutMs, { purpose: "wait", launch });
}

export function launchDaemon(launchSource: CliDaemonLaunchSource) {
  return launchDetachedDaemon({
    entryPath:
      process.env["CLAUDEXOR_DAEMON_ENTRY"] ??
      fileURLToPath(new URL("./claudexord.js", import.meta.url)),
    launchSource,
    env: harnessRuntimeEnv(),
  });
}

/** Auto-start only on absence. A busy daemon or a typed handshake refusal
 * never authorizes a replacement or an in-process fallback (#93). */
export async function ensureDaemon(
  timeoutMs = DAEMON_START_READY_TIMEOUT_MS,
  signal?: AbortSignal,
) {
  // Attach before any token/root creation. Recovery-only is a real connection;
  // its existing route admission errors remain authoritative.
  if (daemonOwner() === "external") {
    const connection = await connectDaemonIfRunning(undefined, { signal });
    if (!connection) throw managedDaemonUnavailable();
    return connection;
  }
  const deadline = Date.now() + timeoutMs;
  const probe = { purpose: "ensure", signal } as const;
  let connection = await connectDaemonIfRunning(deadline, probe);
  if (!connection) {
    signal?.throwIfAborted();
    const launch = launchDaemon(CLI_DAEMON_LAUNCH_SOURCES.ensureDaemon);
    try {
      connection = await connectDaemonIfRunning(deadline, { ...probe, launch, timeoutMs });
      if (!connection) throw launch.callerError("socket_wait", timeoutMs);
    } finally {
      launch.closeCapture();
    }
  }
  // C7d: acting paths must not proceed into a wall of daemon_recovery_only
  // route refusals — name the recovery state once, typed and retryable.
  if (connection.engine.servingMode !== "normal") {
    throw new CliError(
      "operational",
      "daemon is serving recovery only; product routes are closed until journal recovery completes",
      {
        code: "daemon_recovery_only",
        retryable: true,
        requiredActions: [
          "inspect `claudexor daemon logs` and the /recovery control surface",
          "retry after journal recovery completes",
        ],
      },
    );
  }
  return connection;
}

export interface DaemonRunOutcome extends Partial<TaskGroupReceipt> {
  runId: string;
  runDir: string;
  /** Daemon job state or the lifecycle confirmed by the run stream. */
  status: string;
  jobId: string;
  outcomeFacts?: RunOutcomeFacts;
  streamIncomplete?: boolean;
  error?: string;
  errorCode?: string;
  errorStatus?: number;
  errorRetryable?: boolean;
  errorRequiredActions?: string[];
  errorContext?: Record<string, unknown>;
}

/** Wait for binding and, for blocking callers, the terminal job state. */
export async function enqueueAndAwait(
  client: DaemonClientType,
  addr: ControlApiAddress,
  body: Record<string, unknown>,
  opts: {
    waitForTerminal: boolean;
    signal?: AbortSignal;
    /** Caller-owned HTTP admission key; omitted keeps transport-generated keys. */
    idempotencyKey?: string;
    /** Deferred MCP callers can use the job ID before binding. */
    acceptUnbound?: boolean;
    /** Belt-only path: enqueue through the authenticated daemon socket so
     * server-owned delegation lineage never becomes forgeable on POST /runs. */
    internalDaemonEnqueue?: boolean;
    startTimeoutMs?: number;
    /** Keep interaction prompts off the polling path. This hook is awaited. */
    onPollTick?: (info: { runId: string }) => void | Promise<void>;
  } = { waitForTerminal: true },
): Promise<DaemonRunOutcome> {
  taskGroupLaunchMetadata(body, opts.internalDaemonEnqueue);
  // Delegate accounts per invocation, so it cannot accept replay keys.
  if (opts.internalDaemonEnqueue && opts.idempotencyKey !== undefined) {
    throw new CliError("usage", "Caller idempotency keys are not supported by the Delegate belt.", {
      code: "delegation_idempotency_unsupported",
      retryable: false,
    });
  }
  // Thread turns inherit scope and lineage. Never register the caller's cwd (INV-071).
  const threadId = opts.internalDaemonEnqueue ? undefined : body["threadId"];
  const turnThreadId = typeof threadId === "string" ? threadId : "";
  opts.signal?.throwIfAborted();
  if (!turnThreadId) await ensureRunProject(addr, body);
  opts.signal?.throwIfAborted();
  let jobId = "";
  let runId = "";
  let runDir = "";
  let metadata: Partial<TaskGroupReceipt> = {};
  if (opts.internalDaemonEnqueue) {
    const accepted = await client.enqueue(body, {
      clientId: "delegation-belt",
      operation: "delegated-run",
    });
    jobId = accepted.id;
  } else {
    const url = turnThreadId ? `/threads/${encodeURIComponent(turnThreadId)}/turns` : "/runs";
    const startRes = await controlApiFetch(addr, url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [CONTROL_STORE_IDENTITY_HEADER]: "1",
        ...(opts.idempotencyKey !== undefined ? { "Idempotency-Key": opts.idempotencyKey } : {}),
      },
      body: JSON.stringify(turnThreadId ? threadTurnBody(body) : body),
    });
    const startText = await startRes.text();
    const start = startText ? (JSON.parse(startText) as Record<string, unknown>) : {};
    if (!startRes.ok) {
      const failedJob = opts.acceptUnbound ? acceptedPreRunFailure(startRes.status, start) : null;
      if (failedJob) return failedJob;
      throw runStartError(startRes.status, start);
    }
    jobId = String(start["jobId"] ?? "");
    metadata = acceptedReceiptMetadata(start);
    runId = typeof start["runId"] === "string" ? (start["runId"] as string) : "";
    runDir = typeof start["runDir"] === "string" ? (start["runDir"] as string) : "";
    // The daemon already waited for binding before answering 202: the
    // accepted job itself is the durable handle.
    if (opts.acceptUnbound && jobId && (!runId || !runDir)) {
      const state = ControlRunState.safeParse(start["state"]);
      return { jobId, runId, runDir, status: state.data ?? "", ...metadata };
    }
  }

  // First Ctrl-C requests cancellation and waits for the terminal. A second detaches.
  let sigCount = 0;
  const onSignal = (): void => {
    sigCount += 1;
    if (sigCount >= 2) process.exit(130);
    process.stderr.write("\ncancelling daemon run (Ctrl-C again to detach)...\n");
    void controlApiFetch(addr, `/runs/${encodeURIComponent(jobId)}/control`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        control: {
          kind: "cancel",
          reason: "ctrl-c on the waiting CLI",
          reason_code: "user_cancelled",
        },
      }),
    })
      .then(async (res) => {
        if (!res.ok) {
          process.stderr.write(
            `cancel request failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}\n`,
          );
        }
      })
      .catch((err: unknown) => {
        process.stderr.write(
          `cancel request failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    // A status that binds the job can itself be the last terminal we ever see.
    const startDeadline = Date.now() + (opts.startTimeoutMs ?? 30_000);
    const outcome = (record: Awaited<ReturnType<typeof client.status>> | null) =>
      mergeDaemonRunOutcome(
        { runId, runDir, jobId, ...metadata, status: opts.acceptUnbound ? "" : "running" },
        record,
      );
    while ((!runId || !runDir) && jobId && Date.now() < startDeadline) {
      const rec = await client.status(jobId);
      if (rec.id !== jobId) throw new Error("daemon returned a different job before binding");
      if (isTerminalLifecycle(rec.state)) {
        runId ||= rec.runId ?? "";
        return outcome(rec);
      }
      if (rec.runId && rec.runDir) {
        runId = rec.runId;
        runDir = rec.runDir;
        break;
      }
      await pause(120);
    }
    if (!runId || !runDir) {
      throw new Error(`could not confirm run binding within the timeout (jobId ${jobId})`);
    }
    if (!opts.waitForTerminal && !jobId) return outcome(null);
    for (;;) {
      const rec = await client.status(jobId).catch((error: unknown) => {
        if (!opts.acceptUnbound || opts.waitForTerminal) throw error;
        return null;
      });
      if (!opts.waitForTerminal || !rec || isTerminalLifecycle(rec.state)) return outcome(rec);
      await opts.onPollTick?.({ runId: rec.runId ?? runId });
      await pause(250);
    }
  } catch (error) {
    // The job stays accepted whatever failed here; keep its receipt.
    if (!jobId && !runId) throw error;
    throw withAcceptedReceipt(
      error,
      { jobId, ...metadata, ...(runId && { runId }) },
      !opts.internalDaemonEnqueue,
    );
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

/** A lost stream can still have a confirmed terminal. A queued or running job
 * must never produce a terminal frame just because observation ended. */
export async function followAcceptedRun(
  client: DaemonClientType,
  addr: ControlApiAddress,
  started: DaemonRunOutcome,
  json: boolean,
) {
  try {
    if (!json) process.stdout.write(`Following run ${started.runId}\n`);
    const stream = await followRun(started.runId, json, addr).catch((error) => {
      if (!(error instanceof CliError && error.code === "run_observation_lost")) throw error;
      return error;
    });
    // Binding may already have returned the terminal socket status.
    const lost = stream instanceof CliError;
    const status = lost || isTerminalLifecycle(started.status) ? started.status : stream.status;
    const final = started.jobId
      ? await client.status(started.jobId).catch((error) => {
          if (!isTerminalLifecycle(status)) throw error;
          return null;
        })
      : null;
    const facts = lost ? undefined : stream.facts;
    const out = mergeDaemonRunOutcome({ ...started, status }, final, facts);
    if (lost) {
      if (!isTerminalLifecycle(out.status)) throw stream;
      out.streamIncomplete = true;
      if (!json)
        process.stderr.write(
          `claudexor: ${stream.message}. Run output may be incomplete. Read it with \`claudexor follow ${started.runId}\`.\n`,
        );
    } else if (stream.streamIncomplete) out.streamIncomplete = true;
    return out;
  } catch (error) {
    throw withAcceptedReceipt(error, started);
  }
}

/** The strict thread-turn route derives these fields from the thread. */
function threadTurnBody(body: Record<string, unknown>): Record<string, unknown> {
  const {
    threadId: _threadId,
    scope: _scope,
    execution: _execution,
    turnId: _turnId,
    parentRunId: _parentRunId,
    delegatedFromRunId: _delegatedFromRunId,
    retryOf: _retryOf,
    planRef: _planRef,
    ...rest
  } = body;
  return rest;
}

async function ensureRunProject(
  addr: ControlApiAddress,
  body: Record<string, unknown>,
): Promise<void> {
  const scope = body["scope"];
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) return;
  const project = scope as Record<string, unknown>;
  if (project["kind"] !== "project" || typeof project["root"] !== "string") return;
  const root = project["root"];
  const response = await controlApiFetch(addr, "/projects", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Idempotency-Key": `auto-register-${hashJson(root)}`,
    },
    body: JSON.stringify({ root }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    let problem: unknown;
    try {
      problem = JSON.parse(detail);
    } catch {
      /* untyped transport body */
    }
    throw controlProblemError(
      response.status,
      problem,
      `project registration failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
    );
  }
}

// Run-detail fetch wrappers + terminal projections live in run-detail-fetch.ts
// (ratchet split); re-exported so existing import sites stay stable.
export { exitCodeForState, fetchRunDetail, daemonOutcomeSummary } from "./run-detail-fetch.js";

interface OperatorDaemonStopDeps {
  inspectLease: typeof inspectDaemonWriterLease;
  shutdown(): Promise<unknown>;
  awaitTermination: typeof awaitDaemonTermination;
}

/** Pin strict signal authority before the asynchronous operator-stop RPC. */
export async function stopDaemonForOperator(
  socketPath: string,
  deps: OperatorDaemonStopDeps,
): ReturnType<typeof awaitDaemonTermination> {
  const lease = deps.inspectLease(socketPath);
  const expectedOwner =
    lease.status === "owned" && lease.capability.status === "capable" ? lease.owner : null;
  await deps.shutdown();
  return deps.awaitTermination(socketPath, {
    allowSigkill: expectedOwner !== null,
    ...(expectedOwner === null ? {} : { expectedOwner }),
    requireNoSuccessor: false,
  });
}
