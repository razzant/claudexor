import {
  browserMcpCommand,
  observeCredentialEventOnArrival,
  type ChildStdin,
  type NativeProgramRun,
  type spawnProcess,
} from "@claudexor/core";
import type {
  EffortHint,
  HarnessEvent,
  HarnessRunSpec,
  HarnessRequestRefusal,
} from "@claudexor/schema";
import { nowIso, redactSecrets } from "@claudexor/util";
import { CODEX_MCP_STARTUP_TIMEOUT_SEC, codexBrowserInjected } from "./app-server-mcp-startup.js";
import type { CodexAppServerController } from "./app-server-steer.js";
import { codexNativeWarningEvents, isCodexNativeWarningMethod } from "./app-server-warnings.js";
import { isCodexAsyncAgentMessage } from "./async-questions.js";
import { codexEffortFor } from "./effort-probe.js";
import {
  CODEX_INVALID_REQUEST,
  codexInvalidRequestDiagnostic,
  missingCodexCapability,
} from "./missing-capability.js";
import { parseCodexEvent, type CodexParseState } from "./parse.js";
import { codexRateLimitEvents } from "./quota.js";
import { CodexMalformedReply, CodexRpcError, parseCodexRpcError } from "./rpc-error.js";
import { codexAppServerAccessParams } from "./sandbox.js";
export { CodexMalformedReply, CodexRpcError } from "./rpc-error.js";

export type JsonObject = Record<string, unknown>;

export interface CodexAppServerRunInput {
  bin: string;
  args: string[];
  spec: HarnessRunSpec;
  env: Record<string, string | null | undefined>;
  /** Set only by the adapter's verified managed subscription route. */
  managedSubscription?: boolean;
  spawn?: typeof spawnProcess;
  controller?: CodexAppServerController;
  /** The run's ONE effort receipt (`submitted`); resolved from the snapshot when absent. */
  effort?: EffortHint | null;
  /** An exact run's newest proven own root turn (null: one without an id), told
   * before the first event that follows it (CodexExactTurns). */
  ownTurn?: (turnId: string | null) => void;
  pollIntervalMs?: number;
  cancelDeadlineMs?: number;
  /** Bound on the vendor's `turn/steer` answer (default 30 s); see createCodexSteer. */
  steerDeadlineMs?: number;
  /** Backstop on selected Browser's startup status; see waitForCodexBrowser. */
  browserStartupDeadlineMs?: number;
}

const ACCOUNT_RATE_LIMIT_UPDATE = "account/rateLimits/updated";

/** This account-scoped fact can arrive while the turn is waiting to send.
 * The normal event queue still owns its position in the stream. */
export function codexAppServerQuota({
  spec,
  managedSubscription,
}: Pick<CodexAppServerRunInput, "spec" | "managedSubscription">) {
  const queued = new WeakMap<JsonObject, HarnessEvent[]>();
  return {
    observe(frame: JsonObject): number | null {
      if (!managedSubscription || frame["method"] !== ACCOUNT_RATE_LIMIT_UPDATE) return null;
      const params = asObject(frame["params"]);
      if (!params || typeof params["threadId"] === "string") return null;
      const events = codexRateLimitEvents(params, spec.session_id);
      queued.set(frame, events);
      let windows = 0;
      for (const event of events) {
        // One event per mapped window. Credit depletion alone has neither field.
        if (event.quota || event.payload?.["native_quota"]) windows++;
        event.credential_route = "vendor_native";
        const profileId = spec.credential_profile?.profile_id;
        if (profileId) {
          event.credential_profile_id = profileId;
          if (event.quota) event.quota.subject_id = profileId;
        }
        observeCredentialEventOnArrival(spec, event);
      }
      return windows;
    },
    events: (frame: JsonObject) => queued.get(frame),
  };
}

export class CodexServerRequestRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function codexApprovalDenial(params: JsonObject | null): "decline" | "cancel" {
  const offered = params?.["availableDecisions"];
  return Array.isArray(offered) && !offered.includes("decline") ? "cancel" : "decline";
}

/** Server IDs are independent of client IDs; unattended requests never grant authority. */
export function refuseCodexServerRequest(
  message: JsonObject,
  io: Pick<ChildStdin, "write">,
  reason = "this run cannot grant native approval",
): void {
  const method = message["method"];
  if (
    typeof method !== "string" ||
    (typeof message["id"] !== "number" && typeof message["id"] !== "string")
  )
    return;
  const approval =
    method === "item/fileChange/requestApproval" ||
    method === "item/commandExecution/requestApproval";
  io.write(
    `${JSON.stringify({
      id: message["id"],
      ...(approval
        ? { result: { decision: codexApprovalDenial(asObject(message["params"])) } }
        : { error: { code: -32601, message: "Unsupported server request" } }),
    })}\n`,
  );
  throw new CodexServerRequestRefusal(
    approval ? "codex_approval_required" : "codex_request_unsupported",
    approval
      ? `Codex approval refused (${method}): ${reason}; declined without expanding access`
      : `Codex requested an unsupported client action (${method})`,
  );
}

export function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Methods a Codex run cannot complete without. The ordinary END of a real
 * run reads the thread, its goal and the run-owned background terminals, so a
 * confirmed "method not found" there is the same compatibility miss as a
 * missing start method — never a generic exit or a timeout. */
const CODEX_REQUIRED_APP_SERVER_METHODS: readonly string[] = [
  "initialize",
  "thread/start",
  "thread/resume",
  "turn/start",
  "thread/read",
  "thread/goal/get",
  "thread/backgroundTerminals/list",
];

/** Decode the vendor reply; only a missing required run method proves a capability miss. */
export function codexAppServerReply(
  frame: JsonObject,
  method: string,
  program: Pick<NativeProgramRun, "bin" | "evidence">,
  requiredCatalog = false,
): { kind: "result"; result: JsonObject } | { kind: "rpc_error" | "malformed"; error: Error } {
  const rpcError = asObject(frame["error"]);
  if (rpcError) {
    const error = parseCodexRpcError(rpcError);
    const required =
      CODEX_REQUIRED_APP_SERVER_METHODS.includes(method) ||
      (requiredCatalog && method === "model/list");
    if (required && error.code === CODEX_INVALID_REQUEST && !codexRequestRefusal(error)) {
      return {
        kind: "rpc_error",
        error: new CodexRpcError(
          error.code,
          codexInvalidRequestDiagnostic(
            method,
            error.message,
            program.bin,
            program.evidence().version,
            process.platform,
          ),
          error.data,
        ),
      };
    }
    return {
      kind: "rpc_error",
      error:
        error.code === -32601 && required
          ? new CodexServerRequestRefusal(
              "codex_capability_unsupported",
              missingCodexCapability(
                `${method} (JSON-RPC method not found)`,
                program.bin,
                program.evidence().version,
                process.platform,
              ),
            )
          : error,
    };
  }
  const result = asObject(frame["result"]);
  return result
    ? { kind: "result", result }
    : { kind: "malformed", error: new CodexMalformedReply() };
}

/** Native machine evidence, never a match against the vendor's error wording. */
export function codexRequestRefusal(error: unknown): HarnessRequestRefusal | null {
  if (!(error instanceof CodexRpcError)) return null;
  const data = asObject(error.data);
  if (data?.["input_error_code"] !== "input_too_large") return null;
  const measure = (key: string, positive = false): number | null => {
    const value = data[key];
    return typeof value === "number" && Number.isSafeInteger(value) && value >= (positive ? 1 : 0)
      ? value
      : null;
  };
  return {
    kind: "input_too_large",
    scope: "turn_text",
    unit: "unicode_scalars",
    limit: measure("max_chars", true),
    actual: measure("actual_chars"),
    source: "codex.app-server.turn/start",
    native_code: "input_too_large",
  };
}

/** Where a request's answer came from: the vendor's result, its typed refusal, or the transport. */
export type CodexRpcProvenance =
  | { kind: "result"; result: JsonObject }
  | { kind: "rpc_error"; code: number | null; message: string }
  | { kind: "transport"; cause: Error };

/** Typed provenance for a request whose failure must not taint the run. */
export function rpcProvenance(reply: Promise<JsonObject>): Promise<CodexRpcProvenance> {
  return reply.then(
    (result): CodexRpcProvenance => ({ kind: "result", result }),
    (error: unknown): CodexRpcProvenance =>
      error instanceof CodexRpcError
        ? { kind: "rpc_error", code: error.code, message: error.message }
        : { kind: "transport", cause: error instanceof Error ? error : new Error(String(error)) },
  );
}

export {
  CodexAppServerController,
  createCodexSteer,
  type CodexSteerFn,
} from "./app-server-steer.js";

export type CodexRequest = (method: string, params: JsonObject) => Promise<JsonObject>;

export interface CodexThreadLifecycle {
  threadStatus: string | null;
  threadSettled: boolean;
  goalActive: boolean;
  ownedBackground: JsonObject[];
}

async function backgroundTerminals(request: CodexRequest, threadId: string): Promise<JsonObject[]> {
  const terminals: JsonObject[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const result = await request("thread/backgroundTerminals/list", {
      threadId,
      ...(cursor ? { cursor } : {}),
    });
    if (Array.isArray(result["data"]))
      terminals.push(
        ...result["data"].map(asObject).filter((item): item is JsonObject => item !== null),
      );
    const nextCursor =
      typeof result["nextCursor"] === "string" && result["nextCursor"]
        ? result["nextCursor"]
        : undefined;
    if (!nextCursor) return terminals;
    if (seenCursors.has(nextCursor))
      throw new Error("Codex app-server repeated a background terminal cursor");
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
}

/** Quiescence facts of the run's thread: status, goal, and the run-owned background terminals. */
export async function readCodexLifecycle(
  request: CodexRequest,
  threadId: string | null,
  ownedCommandItemIds: ReadonlySet<string>,
): Promise<CodexThreadLifecycle> {
  if (!threadId)
    return { threadStatus: null, threadSettled: false, goalActive: false, ownedBackground: [] };
  const [threadResult, goalResult, terminals] = await Promise.all([
    request("thread/read", { threadId, includeTurns: false }),
    request("thread/goal/get", { threadId }),
    backgroundTerminals(request, threadId),
  ]);
  const status = asObject(asObject(threadResult["thread"])?.["status"]);
  const threadStatus = typeof status?.["type"] === "string" ? status["type"] : null;
  const goal = asObject(goalResult["goal"]);
  return {
    threadStatus,
    threadSettled: threadStatus === "idle" || threadStatus === "systemError",
    goalActive: goal?.["status"] === "active",
    ownedBackground: terminals.filter(
      (terminal) =>
        typeof terminal["itemId"] === "string" && ownedCommandItemIds.has(terminal["itemId"]),
    ),
  };
}

export function codexAppServerThreadParams(
  spec: HarnessRunSpec,
  /** The run's ONE effort receipt (`submitted`); arg-shape callers resolve on the snapshot. */
  effort: EffortHint | null = codexEffortFor(undefined, spec.model_hint, spec.effort_hint),
): JsonObject {
  const mcpServers: Record<string, JsonObject> = {};
  if (spec.browser && codexBrowserInjected(spec)) {
    const browser = browserMcpCommand(spec.browser);
    mcpServers["browser"] = {
      command: browser.command,
      args: browser.args,
      startup_timeout_sec: CODEX_MCP_STARTUP_TIMEOUT_SEC,
      tool_timeout_sec: 120,
    };
  }
  for (const server of spec.extra_mcp_servers) {
    mcpServers[server.name] = {
      command: server.command,
      args: server.args,
      env: server.env,
      required: server.required,
      startup_timeout_sec: CODEX_MCP_STARTUP_TIMEOUT_SEC,
      tool_timeout_sec: 120,
    };
  }
  const config: JsonObject = {
    web_search:
      spec.external_context_policy === "off"
        ? "disabled"
        : spec.external_context_policy === "live"
          ? "live"
          : "cached",
    project_doc_fallback_filenames: ["CLAUDE.md"],
    ...(Object.keys(mcpServers).length ? { mcp_servers: mcpServers } : {}),
  };
  if (effort) config["model_reasoning_effort"] = effort;
  if (spec.processing?.submittedNative) config["service_tier"] = spec.processing.submittedNative;
  return {
    cwd: spec.cwd,
    model: spec.model_hint,
    ...codexAppServerAccessParams(spec),
    ...(spec.instructions?.trim() ? { developerInstructions: spec.instructions } : {}),
    config,
  };
}

function appServerItem(item: JsonObject): JsonObject {
  const type = item["type"];
  if (type === "agentMessage") return { ...item, type: "agent_message" };
  if (type === "commandExecution")
    return {
      ...item,
      type: "command_execution",
      aggregated_output: item["aggregatedOutput"],
      exit_code: item["exitCode"],
    };
  if (type === "fileChange")
    return {
      ...item,
      type: "file_change",
      path: Array.isArray(item["changes"]) ? asObject(item["changes"][0])?.["path"] : undefined,
    };
  if (type === "mcpToolCall") return { ...item, type: "mcp_tool_call" };
  if (type === "webSearch") return { ...item, type: "web_search" };
  if (type === "reasoning")
    return {
      ...item,
      text: [
        ...(Array.isArray(item["summary"]) ? item["summary"] : []),
        ...(Array.isArray(item["content"]) ? item["content"] : []),
      ].join("\n"),
    };
  return item;
}

/** Map official app-server notifications onto the adapter's existing event vocabulary. */
export function codexAppServerEvents(
  notification: JsonObject,
  sessionId: string,
  state: CodexParseState,
  acceptsAnswer = true,
): HarnessEvent[] | null {
  const method = notification["method"];
  const params = asObject(notification["params"]);
  if (!params) return null;
  if (method === ACCOUNT_RATE_LIMIT_UPDATE) return codexRateLimitEvents(params, sessionId);
  if (isCodexNativeWarningMethod(method))
    return codexNativeWarningEvents(method, params, sessionId);
  if (method === "error" && params["willRetry"] === true) {
    // A vendor transport error is an engine diagnostic, masked where it is
    // created (INV-146); it is not the user's working content.
    const safe = JSON.parse(redactSecrets(JSON.stringify(params))) as JsonObject;
    const message = asObject(safe["error"])?.["message"];
    return [
      {
        type: "status",
        session_id: sessionId,
        ts: nowIso(),
        ...(typeof message === "string" ? { text: message } : {}),
        status: { kind: "api_retry" },
        payload: safe,
      },
    ];
  }
  if (method === "item/started" || method === "item/completed") {
    const item = asObject(params["item"]);
    if (!item) return null;
    // Do not expose unattributable output as narration either: answer assembly
    // falls back to narration when no typed final is available.
    if (!acceptsAnswer && item["type"] === "agentMessage" && !isCodexAsyncAgentMessage(item))
      return [];
    const items =
      item["type"] === "fileChange" && Array.isArray(item["changes"])
        ? item["changes"]
            .map(asObject)
            .filter((change): change is JsonObject => typeof change?.["path"] === "string")
            .map((change) => ({ ...appServerItem(item), path: change["path"] }))
        : [appServerItem(item)];
    const events: HarnessEvent[] = [];
    for (const mappedItem of items) {
      const mapped = parseCodexEvent(
        {
          type: method === "item/started" ? "item.started" : "item.completed",
          item: mappedItem,
        },
        sessionId,
        state,
      );
      if (mapped === null) return null;
      events.push(...mapped);
    }
    return events;
  }
  if (method === "turn/plan/updated") {
    const plan = Array.isArray(params["plan"]) ? params["plan"] : [];
    const items = plan.map((raw, index) => {
      const step = asObject(raw);
      return {
        id: `codex-${index}`,
        title: String(step?.["step"] ?? ""),
        status:
          step?.["status"] === "completed"
            ? ("completed" as const)
            : step?.["status"] === "inProgress"
              ? ("in_progress" as const)
              : ("pending" as const),
      };
    });
    const key = JSON.stringify(items);
    if (state.lastPlanProgressKey === key) return [];
    state.lastPlanProgressKey = key;
    return [
      {
        type: "message",
        session_id: sessionId,
        ts: nowIso(),
        text: items.length
          ? `Plan:\n${items.map((item) => `${item.status === "completed" ? "[x]" : "[ ]"} ${item.title}`).join("\n")}`
          : "Plan updated",
        plan_progress: { items },
      },
    ];
  }
  if (method === "thread/tokenUsage/updated") {
    const usage = asObject(asObject(params["tokenUsage"])?.["last"]);
    if (!usage) return null;
    const number = (key: string): number | undefined =>
      typeof usage[key] === "number" ? usage[key] : undefined;
    return [
      {
        type: "usage",
        session_id: sessionId,
        ts: nowIso(),
        usage: {
          input_tokens: number("inputTokens"),
          output_tokens: number("outputTokens"),
          cached_input_tokens: number("cachedInputTokens"),
          input_token_usage: {
            total_tokens: number("inputTokens") ?? null,
            cache_read_tokens: number("cachedInputTokens") ?? null,
            cache_write_tokens: number("cacheWriteInputTokens") ?? null,
          },
        },
      },
    ];
  }
  return null;
}
