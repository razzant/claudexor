import { threadHistoryQuery } from "./thread-history.js";
import { accountResourceQuery } from "./account-resource-query.js";
import {
  CONTROL_THREAD_ATTACHMENTS_HEADER,
  ControlProblem,
  ControlRunControlResponse,
  ModeKind,
  RunExecution,
  ResourceAttachmentRef,
  type ProcessingPreference,
  type PromptCacheTtl,
  normalizeCancelReasonCode,
  taskGroupLaunchMetadata,
} from "@claudexor/schema";
import { connectDaemonIfRunning, ensureDaemon, enqueueAndAwait } from "./daemon-run.js";
import { CliError, controlProblemError, unsentAction } from "./cli-error.js";
import { controlApiFetch, type ControlApiAddress } from "./live.js";
import { makeInteractionBridge } from "./interaction-bridge.js";
import { absentDaemonRecovery, daemonUnavailableError } from "./mcp-daemon-unavailable.js";
import {
  isRecoverableRunDetailIntegrityProblem,
  projectDegradedRecoveryRunDetail,
  projectRecoveryRunDetail,
} from "./mcp-run-projections.js";
import {
  keyedLaunchNeedsProject,
  projectLaunchHandle,
  requestsNoProjectAsk,
} from "./mcp-launch-handle.js";
import { answerInteraction, projectRunInteractions } from "./mcp-run-interactions.js";
import { readRunDetailResponse } from "./run-detail-response.js";
import { runDetailPath } from "./run-detail-path.js";
import { catalogQuery } from "./mcp-catalog-query.js";
import { threadQuery } from "./mcp-thread-query.js";
import { runTimeLimitQuery } from "./mcp-run-time-limit.js";
import { runMessageQuery } from "./mcp-run-message.js";
import { runContinueQuery } from "./mcp-run-continue.js";
import { runWaitQuery } from "./mcp-run-wait.js";
import { runsWaitQuery } from "./mcp-runs-wait.js";
import { taskGroupRunsQuery } from "./task-group-runs.js";
import { runEventReadQuery } from "./mcp-run-event-read.js";
import { journalRecoveryQuery } from "./mcp-journal-recovery.js";
import { uploadQuery } from "./upload-query.js";
import { deferredMessageQuery } from "./mcp-deferred-message.js";

export interface SurfaceRunnerHooks {
  onEvent?: (event: any) => void;
  onInteraction?: (ctx: any) => Promise<any | null>;
  signal?: AbortSignal;
  /** ACP only: a lost observer does not cancel a daemon run. */
  disconnected?: AbortSignal;
}

export interface McpSurfaceRunnerOptions {
  /** Connection policy, independent of Delegate lineage/tool identity. */
  requireExistingDaemon?: boolean;
  /** Belt-only lineage bound by the bridge from its injected environment.
   * Raw tool arguments can never switch the generic MCP runner into this path. */
  delegationParentRunId?: string | null;
  /** Original project root from the engine descriptor, never from child arguments. */
  delegationRepoRoot?: string | null;
  delegationProcessingPreference?: ProcessingPreference;
  /** Belt-only: the parent run's captured lifetime; the generic MCP run has no such argument. */
  delegationPromptCacheTtl?: PromptCacheTtl;
  delegationExecution?: Pick<RunExecution, "workspaceKind" | "scopePaths">;
  /** ACP-aware bridges inject this; the packaged belt does not initialize ACP. */
  acpSessionQuery?: (
    input: any,
    hooks: SurfaceRunnerHooks | undefined,
    bridges: {
      cancel: typeof makeCancelBridge;
      interactions: typeof makeInteractionBridge;
    },
  ) => Promise<unknown>;
}

/**
 * Shared MCP/ACP runner. All product modes cross the daemon's /v2 boundary;
 * interactive questions bridge through pendingInteractions and typed answers.
 */
export function mcpSurfaceRunner(options: McpSurfaceRunnerOptions = {}) {
  return async (p: any, hooks?: SurfaceRunnerHooks) => {
    const { mode: op, ...input } = p ?? {};
    const { delegationParentRunId: parent, requireExistingDaemon: existing = false } = options;
    const beltContext = Boolean(parent);
    const signal = hooks?.signal;
    if (op === "__thread_history" || op === "__thread_prompt") {
      // Receipt negotiation stays on the MCP result, outside the history query.
      if (op === "__thread_history") delete input.includeRouteReceipt;
      return threadHistoryQuery(input, op === "__thread_prompt", beltContext, signal);
    }
    if (typeof op === "string" && op.startsWith("__upload_"))
      return uploadQuery(op.slice("__upload_".length), input, beltContext, signal);
    if (op === "__next_message" || op === "__next_message_read")
      return deferredMessageQuery(p, beltContext, signal);
    if (op === "__task_group_runs") return taskGroupRunsQuery(input, beltContext, signal);
    if (op === "__runs_wait") return runsWaitQuery(input, beltContext, signal);
    if (op === "__run_wait") return runWaitQuery(input, beltContext, signal);
    if (op === "__run_event_read") return runEventReadQuery(input, beltContext, signal);
    if (op === "__run_message") return runMessageQuery(p, beltContext, signal);
    if (op === "__run_continue") return runContinueQuery(p, beltContext, signal);
    if (op === "__run_time_limit") return runTimeLimitQuery(p, beltContext, signal);
    if (op === "__account_resources")
      return accountResourceQuery("resources", p, existing, beltContext, signal);
    if (op === "__account_reset")
      return accountResourceQuery("reset", p, existing, beltContext, signal);
    if (op === "__status" || op === "__capabilities" || op === "__accounts")
      return catalogQuery(op, existing, { fresh: p.fresh === true, beltContext, signal });
    if (
      [
        "__runs_list",
        "__run_inspect",
        "__run_status",
        "__run_result",
        "__run_cancel",
        "__run_interactions",
        "__run_answer",
        "__apply_check",
      ].includes(op)
    )
      return recoveryQuery(
        op,
        typeof p.runId === "string" ? p.runId : "",
        parent ? { ...p, delegatedFromRunId: parent } : p,
        { beltContext, signal },
      );
    if (op === "__journal_recovery") return journalRecoveryQuery(p, signal);
    if (op === "__thread_create" || op === "__thread_turn" || op === "__thread_read")
      return threadQuery(p, existing, beltContext, signal);
    if (typeof op === "string" && op.startsWith("__acp_session_")) {
      if (!options.acpSessionQuery) {
        throw new Error("ACP session operation reached a non-ACP surface");
      }
      return options.acpSessionQuery(p, hooks, {
        cancel: makeCancelBridge,
        interactions: makeInteractionBridge,
      });
    }
    const mode = ModeKind.parse(op ?? "agent");
    const attachments =
      p?.attachments === undefined ? undefined : ResourceAttachmentRef.array().parse(p.attachments);
    const metadata = taskGroupLaunchMetadata(p, beltContext);
    // A replayable launch key names one stable scope (a project, or an explicit
    // no-project Ask); it never follows whatever directory this process runs in.
    const noProject = requestsNoProjectAsk(p, mode, beltContext);
    const explicitRoot = typeof p?.repoPath === "string" && p.repoPath.trim().length > 0;
    if (
      p?.idempotencyKey !== undefined &&
      !options.delegationRepoRoot &&
      !explicitRoot &&
      !noProject
    )
      throw keyedLaunchNeedsProject(mode);
    const connection = existing
      ? await connectDaemonIfRunning(undefined, { signal })
      : await ensureDaemon(undefined, signal);
    if (!connection) throw daemonUnavailableError(beltContext, "no run was started");
    const { client, addr, engine } = connection;
    const repoRoot = options.delegationRepoRoot ?? (explicitRoot ? p.repoPath : process.cwd());
    const processingPreference = parent
      ? options.delegationProcessingPreference
      : p?.processingPreference;
    const body: Record<string, unknown> = {
      ...metadata,
      prompt: String(p?.prompt ?? ""),
      ...(attachments !== undefined ? { attachments } : {}),
      mode,
      scope: noProject ? { kind: "none" } : { kind: "project", root: repoRoot },
      execution: options.delegationParentRunId
        ? { ...options.delegationExecution, isolation: "envelope" }
        : RunExecution.parse(p?.execution ?? { isolation: "envelope" }),
      ...(p?.harness ? { harnesses: [String(p.harness)] } : {}),
      ...(p?.primaryHarness ? { primaryHarness: String(p.primaryHarness) } : {}),
      ...(p?.race === true
        ? { n: typeof p?.n === "number" ? p.n : 2 }
        : typeof p?.n === "number"
          ? { n: p.n }
          : {}),
      ...(p?.create === true ? { create: true } : {}),
      ...(p?.deepScan === true ? { deepScan: true } : {}),
      ...(p?.council === true ? { council: true } : {}),
      ...(Array.isArray(p?.tests) ? { tests: p.tests } : {}),
      ...(p?.paidBudget ? { paidBudget: p.paidBudget } : {}),
      ...(p?.maxSeconds !== undefined ? { maxSeconds: p.maxSeconds } : {}),
      ...(p?.timeLimitMode !== undefined ? { timeLimitMode: p.timeLimitMode } : {}),
      ...(p?.credentialProfileId ? { credentialProfileId: String(p.credentialProfileId) } : {}),
      ...(p?.access ? { access: String(p.access) } : {}),
      // `externalContextPolicy` is the control-api-parity alias of `web`; the
      // validator already enforced equality when both are present. Honor the
      // alias alone too — dropping it would silently run the daemon default.
      ...(p?.web
        ? { web: String(p.web) }
        : p?.externalContextPolicy
          ? { web: String(p.externalContextPolicy) }
          : {}),
      ...(p?.model ? { model: String(p.model) } : {}),
      ...(p?.effort ? { effort: String(p.effort) } : {}),
      ...(processingPreference !== undefined ? { processingPreference } : {}),
      ...(options.delegationParentRunId && options.delegationPromptCacheTtl !== undefined
        ? { promptCacheTtl: options.delegationPromptCacheTtl }
        : {}),
      ...(typeof p?.review === "boolean" ? { review: p.review } : {}),
      ...(Array.isArray(p?.reviewerPanel) ? { reviewerPanel: p.reviewerPanel } : {}),
      ...(p?.reviewerModels && typeof p.reviewerModels === "object"
        ? { reviewerModels: p.reviewerModels }
        : {}),
      ...(p?.reviewerEfforts && typeof p.reviewerEfforts === "object"
        ? { reviewerEfforts: p.reviewerEfforts }
        : {}),
      ...(Array.isArray(p?.protectedPathApprovals)
        ? { protectedPathApprovals: p.protectedPathApprovals }
        : {}),
      ...(parent ? { parentRunId: parent, delegatedFromRunId: parent } : {}),
    };
    const interactionBridge = hooks?.onInteraction
      ? makeInteractionBridge(addr, hooks.onInteraction, hooks.signal)
      : undefined;
    // After submission the blocking caller still cancels via the poll bridge.
    const cancelBridge = signal ? makeCancelBridge(addr, signal) : undefined;
    const onPollTick =
      interactionBridge || cancelBridge
        ? async (info: { runId: string }) => {
            cancelBridge?.(info);
            await interactionBridge?.(info);
          }
        : undefined;
    let out: Awaited<ReturnType<typeof enqueueAndAwait>>;
    try {
      out = await enqueueAndAwait(client, addr, body, {
        waitForTerminal: p?.deferred !== true,
        ...(signal && { signal }),
        ...(p?.deferred === true ? { acceptUnbound: true } : {}),
        ...(p?.idempotencyKey !== undefined ? { idempotencyKey: p.idempotencyKey } : {}),
        ...(parent ? { internalDaemonEnqueue: true } : {}),
        ...(onPollTick ? { onPollTick } : {}),
      });
    } finally {
      // The run is no longer observed here: close prompts it left open.
      interactionBridge?.close();
    }
    return projectLaunchHandle(addr, out, { deferred: p?.deferred === true, mode, engine });
  };
}

async function cancelRun(addr: ControlApiAddress, runId: string) {
  const res = await controlApiFetch(addr, `/runs/${encodeURIComponent(runId)}/control`, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      control: {
        kind: "cancel",
        reason: "MCP host requested durable run cancellation",
        reason_code: "host_cancelled",
      },
    }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (!ControlProblem.safeParse(body).success)
      throw new CliError("operational", "Invalid cancellation response", {
        code: "invalid_service_response",
      });
    throw controlProblemError(res.status, body, `cancel failed (HTTP ${res.status})`);
  }
  const control = ControlRunControlResponse.safeParse(body).data;
  if (
    !control ||
    control.accepted !== (control.status === "applied" || control.status === "queued")
  )
    throw new CliError("operational", "Missing cancellation confirmation", {
      code: "invalid_service_response",
    });
  if (!control.accepted)
    throw new CliError("operational", control.message ?? `Cancellation ${control.status}`, {
      code: control.status,
      retryable: false,
      context: { runId },
    });
  const deferred = control.deferredMessage;
  return {
    summary: deferred
      ? `${control.message ?? "cancel applied"} (run ${runId})`
      : `cancellation acknowledged for run ${runId}`,
    runId,
    acknowledged: true,
    ...(deferred ? { deferredMessage: deferred } : {}),
  };
}

/**
 * Recover a lost handle through the existing daemon without starting one.
 */
async function recoveryQuery(
  mode: string,
  runId: string,
  input: Record<string, unknown> = {},
  context: { beltContext?: boolean; signal?: AbortSignal } = {},
): Promise<unknown> {
  const action =
    mode === "__run_cancel" ? "Cancellation" : mode === "__run_answer" ? "Answer" : null;
  const { signal } = context;
  let conn;
  try {
    conn = await connectDaemonIfRunning(undefined, { signal });
    signal?.throwIfAborted();
    if (!conn) return absentDaemonRecovery(mode, context.beltContext);
  } catch (error) {
    if (action) throw unsentAction(action, error);
    if (!(error instanceof CliError)) throw error;
    if (error.code === "daemon_busy")
      throw new CliError(
        error.category,
        `${error.message} Retry the state read. Do not start the work again.`,
        error,
      );
    if (error.code === "daemon_stopping")
      throw new CliError(error.category, `Run state was not read. ${error.message}`, error);
    throw error;
  }
  const { addr } = conn;
  const get = async (path: string, runDetail = false): Promise<Record<string, unknown>> => {
    const res = runDetail
      ? await controlApiFetch(addr, path, { headers: { [CONTROL_THREAD_ATTACHMENTS_HEADER]: "1" } })
      : await controlApiFetch(addr, path);
    if (res.ok) {
      return runDetail
        ? readRunDetailResponse(res)
        : ((await res.json()) as Record<string, unknown>);
    }
    const body: unknown = await res.json().catch(() => ({}));
    const error = controlProblemError(res.status, body, `HTTP ${res.status} for ${path}`);
    Object.assign(error, {
      mcpRecoveryTypedControlProblem: ControlProblem.safeParse(body).success,
    });
    throw error;
  };
  if (mode === "__runs_list") {
    // GET /runs is a BOUNDED keyset page (QA-052): a single read undercounts the
    // daemon-tracked total whenever more pages exist. Walk the opaque cursor to
    // completion so the count and list are honest, with a hard page ceiling that
    // keeps the walk finite even against a huge retained set. Truncation (the
    // ceiling was hit) is disclosed rather than silently reported as the total.
    const MAX_PAGES = 50;
    const PAGE_LIMIT = 1_000; // RUN_LIST_MAX_LIMIT; 50 * 1000 = 50k hard ceiling
    // The recovery listing returns only the FIRST page's rows (the newest runs,
    // enough to recover a lost handle). Deeper pages are walked ONLY to keep the
    // count honest — their rows are counted then discarded, so the walk never
    // holds up to 50k row objects in memory. `total` is the SUM of page lengths;
    // `truncated` discloses when the page ceiling cut the walk short.
    let total = 0;
    let sample: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    let truncated = false;
    for (let page = 0; ; page += 1) {
      const query = new URLSearchParams({ limit: String(PAGE_LIMIT) });
      if (cursor) query.set("cursor", cursor);
      const body = await get(`/runs?${query.toString()}`);
      const runs = Array.isArray(body["runs"]) ? (body["runs"] as Record<string, unknown>[]) : [];
      total += runs.length;
      if (page === 0) sample = runs;
      const next = typeof body["nextCursor"] === "string" ? (body["nextCursor"] as string) : null;
      if (body["hasMore"] !== true || !next) break;
      if (page + 1 >= MAX_PAGES) {
        truncated = true;
        break;
      }
      cursor = next;
    }
    return {
      summary: truncated
        ? `${total}+ daemon-tracked run(s) (listing truncated at ${MAX_PAGES} pages)`
        : `${total} daemon-tracked run(s)`,
      truncated,
      total,
      runs: sample.map((r) => ({
        runId: r["runId"] ?? r["id"] ?? null,
        status: r["status"] ?? r["state"] ?? null,
        mode: r["mode"] ?? null,
        createdAt: r["createdAt"] ?? null,
      })),
    };
  }
  if (!runId) throw new Error("runId is required");
  if (mode === "__run_inspect" || mode === "__run_status" || mode === "__run_result") {
    const parent =
      typeof input["delegatedFromRunId"] === "string"
        ? (input["delegatedFromRunId"] as string)
        : undefined;
    const scopedRecovery = context.beltContext || parent !== undefined;
    const read = {
      includeFinalMessages: mode === "__run_result" && input["includeFinalMessages"] === true,
    };
    try {
      const detail = await get(
        await runDetailPath(
          addr,
          runId,
          read.includeFinalMessages,
          conn.engine,
          mode === "__run_result",
        ),
        true,
      );
      return projectRecoveryRunDetail(mode, runId, detail, parent, read);
    } catch (error) {
      if (scopedRecovery || !isRecoverableRunDetailIntegrityProblem(error)) {
        throw error;
      }
      return projectDegradedRecoveryRunDetail(runId, error, read);
    }
  }
  if (action) {
    try {
      if (mode === "__run_answer") return await answerInteraction(addr, runId, input);
      return await cancelRun(addr, runId);
    } catch (error) {
      if (
        error instanceof TypeError &&
        (error.cause as NodeJS.ErrnoException | undefined)?.code === "ECONNREFUSED"
      )
        throw new CliError("operational", `${action} was not sent. Control connection refused.`, {
          code: "daemon_unavailable",
          retryable: true,
          context: { runId },
        });
      const problem = error instanceof CliError ? error : undefined;
      const code = problem ? (problem.code ?? "invalid_service_response") : "delivery_unknown";
      let effect;
      switch (code) {
        case "next_message_hold_failed":
          effect = "Stop could not save the next message hold. The run may already have stopped.";
          break;
        case "terminal_publication_incomplete":
          effect = "Stop could not confirm result publication. The writer may still be running.";
          break;
        case "delegation_cancel_incomplete":
          effect =
            "Cancellation is incomplete. The parent or some children may already have stopped.";
          break;
        case "delivery_unknown":
        case "daemon_busy":
        case "daemon_unavailable":
        case "invalid_service_response":
        case "internal_error":
        case "store_busy":
        case "store_flush_unavailable":
          effect = `${action} outcome unknown.`;
          break;
        default:
          throw error;
      }
      const read = mode === "__run_answer" ? "claudexor_run_wait" : "claudexor_run_status";
      const check = `Check ${read} for ${runId} before acting again.`;
      throw new CliError(
        "operational",
        [effect, check, problem?.message].filter(Boolean).join(" "),
        {
          ...problem,
          code,
          retryable: false,
          requiredActions: [check, ...(problem?.requiredActions ?? [])],
          context: {
            ...problem?.context,
            runId,
            ...(mode === "__run_answer" && { interactionId: input["interactionId"] }),
          },
        },
      );
    }
  }
  if (mode === "__run_interactions") {
    return projectRunInteractions(runId, await get(`/runs/${encodeURIComponent(runId)}`));
  }
  // __apply_check: the server-side dry gate + patch check (no mutation).
  const res = await controlApiFetch(addr, `/runs/${encodeURIComponent(runId)}/apply/check`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    return {
      summary: `apply check refused: ${typeof body["message"] === "string" ? body["message"] : `HTTP ${res.status}`}`,
      runId,
      eligible: false,
    };
  }
  // HTTP 200 carries the ApplyResult; `ok:false` means `git apply --check`
  // itself failed — an honest conflict verdict, never "applies cleanly".
  if (body["ok"] !== true) {
    const stderr =
      typeof body["stderr"] === "string" && body["stderr"].trim()
        ? `: ${body["stderr"].trim()}`
        : "";
    // A Git result's typed refusal (#535) names its reason; it is not a patch conflict.
    const refusal = (body["refusal"] ?? {}) as { code?: unknown; pathCount?: unknown };
    const paths =
      typeof refusal.pathCount === "number" && refusal.pathCount > 0
        ? ` (${refusal.pathCount} path(s))`
        : "";
    return {
      summary:
        typeof refusal.code === "string"
          ? `apply check refused: ${refusal.code}${paths}${stderr}`
          : `apply check failed: the patch does NOT apply cleanly${stderr}`,
      runId,
      eligible: false,
      check: body,
    };
  }
  return {
    summary: "apply check passed: the patch applies cleanly to the original project",
    runId,
    eligible: true,
    check: body,
  };
}

/**
 * Once a run is bound, forward a typed abort cause, defaulting untyped host
 * signals to host_cancelled. Poll ticks preserve aborts that race run-binding.
 * Answers whether the daemon has taken the cancel.
 */
export function makeCancelBridge(
  addr: ControlApiAddress,
  signal: AbortSignal,
): (info: { runId: string }) => Promise<boolean> {
  let posted = false;
  let inFlight = false;
  return async ({ runId }) => {
    if (posted || inFlight || !signal.aborted || !runId) return posted;
    inFlight = true;
    try {
      const response = await controlApiFetch(addr, `/runs/${encodeURIComponent(runId)}/control`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          control: {
            kind: "cancel",
            reason: "calling surface cancelled the run",
            reason_code: normalizeCancelReasonCode(signal.reason) ?? "host_cancelled",
          },
        }),
      });
      posted = response.ok;
    } catch {
      posted = false;
    } finally {
      inFlight = false;
    }
    return posted;
  };
}

export { makeInteractionBridge };
