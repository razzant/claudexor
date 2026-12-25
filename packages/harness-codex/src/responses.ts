import type { ModelAdapterContext } from "@claudexor/core";
import type {
  ControlProblem,
  ModelCallOptions,
  ModelCallRequest,
  ModelCallResult,
  ModelMessage,
  ModelRoute,
  ModelUsage,
} from "@claudexor/schema";
import { ModelMessage as ModelMessageSchema } from "@claudexor/schema";
import { ResponseFailureCapture } from "./failure-evidence.js";
import {
  incompleteReason,
  responseParameter,
  responseRequestId,
  vendorErrorCode,
} from "./response-diagnostics.js";
import {
  classifyCodexFailure,
  parseCodexRetryAfter,
  textAccountDenialProblem,
  withFailureFact,
} from "./response-failure.js";
import { boundReached } from "./response-bounds.js";

export const CODEX_CONTINUATION_FORMAT = "codex.responses.v1";
type RefusalOptions = Pick<ModelAdapterContext, "typedRefusals" | "onContentRefusal">;

/** Carries only deliberate public diagnostics, never a provider body or credentials. */
export class CodexModelError extends Error {
  readonly problem: ControlProblem;
  constructor(
    code: string,
    message: string,
    context: Record<string, unknown> = {},
    retryable = false,
  ) {
    super(message);
    this.name = "CodexModelError";
    this.problem = {
      code,
      message,
      context,
      retryable,
      fieldErrors: {},
      requiredActions: [],
      evidenceRefs: [],
    };
  }
}

export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
export function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
function counter(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function responseUsage(value: unknown): ModelUsage {
  const usage = record(value);
  return {
    input_tokens: counter(usage?.input_tokens),
    output_tokens: counter(usage?.output_tokens),
    cached_input_tokens: counter(record(usage?.input_tokens_details)?.cached_tokens),
    cache_write_tokens: counter(record(usage?.input_tokens_details)?.cache_write_tokens),
    reasoning_tokens: counter(record(usage?.output_tokens_details)?.reasoning_tokens),
  };
}

export function emptyModelResult(route: ModelRoute): ModelCallResult {
  return {
    outcome: "failed",
    message: null,
    route,
    usage: responseUsage(null),
    appliedOptions: {},
    problem: null,
    cost: {
      knowledge: "unknown",
      billing: "unknown",
      source: "codex.responses",
      provenance: ["Codex Responses does not report incremental cash or token valuation."],
      estimatedUsd: null,
      cashUsd: null,
      valuationUsd: null,
      valuationKnowledge: "unknown",
    },
  };
}

function invalid(message: string): never {
  throw new CodexModelError("invalid_request", message);
}

/** Blocks are translated structurally; caller text and JSON schemas are never rewritten. */
function content(value: ModelMessage["content"], role: string): unknown[] {
  if (value === null) return [];
  if (typeof value === "string")
    return [{ type: role === "assistant" ? "output_text" : "input_text", text: value }];
  return value.map((block) => {
    if (block.type === "text" || block.type === "input_text" || block.type === "output_text") {
      if (typeof block.text !== "string") invalid("Text content requires a string.");
      return { type: role === "assistant" ? "output_text" : "input_text", text: block.text };
    }
    if (block.type === "refusal") {
      if (role !== "assistant" || typeof block.refusal !== "string")
        invalid("A refusal must be an assistant content part with a string refusal.");
      return { type: "refusal", refusal: block.refusal };
    }
    if (block.type === "image_url" || block.type === "input_image") {
      if (role !== "user" && role !== "tool")
        invalid("Images are supported in user messages and tool results.");
      const image = record(block.image_url);
      const url = typeof block.image_url === "string" ? block.image_url : image?.url;
      const detail = image?.detail ?? block.detail;
      if (typeof url !== "string" || !url)
        invalid("Image content requires an image URL or data URL.");
      if (detail !== undefined && !["auto", "low", "high", "original"].includes(String(detail))) {
        invalid("Image detail is not supported.");
      }
      return { type: "input_image", image_url: url, ...(detail !== undefined ? { detail } : {}) };
    }
    invalid("This content block is not supported by the Codex model transport.");
  });
}

function replay(message: ModelMessage, route: ModelRoute): unknown[] | null {
  const native = message.nativeContinuation;
  if (!native) return null;
  // The same account may answer with another model, or disclose none. That
  // continuation stays bound to the model that produced it and is never
  // replayed here; the message uses its canonical projection instead. A message
  // with nothing but its continuation has no projection and still refuses.
  const otherModel = native.route.model !== route.model;
  if (
    message.role !== "assistant" ||
    native.format !== CODEX_CONTINUATION_FORMAT ||
    !route.accountFingerprint ||
    native.route.accountFingerprint !== route.accountFingerprint ||
    native.route.source !== route.source ||
    native.route.credentialProfileId !== route.credentialProfileId ||
    !Array.isArray(native.payload) ||
    !native.payload.every((item) => typeof record(item)?.type === "string") ||
    (otherModel && !message.content?.length && !message.tool_calls?.length)
  ) {
    throw new CodexModelError(
      "invalid_continuation",
      "Native continuation must match the exact account, profile and format, and a turn another model answered must carry its own content or tool calls.",
    );
  }
  return otherModel ? null : native.payload;
}

export function validateCodexModelOptions(options: ModelCallOptions): void {
  const { maxOutputTokens, temperature, cachePrefixMessages, promptCacheTtl } = options;
  const refused = { maxOutputTokens, temperature, cachePrefixMessages, promptCacheTtl };
  for (const [parameter, value] of Object.entries(refused)) {
    if (value === undefined) continue;
    const message = `Codex Responses does not support ${parameter}.`;
    throw new CodexModelError("unsupported_parameter", message, { parameter });
  }
}

/** Preserve instruction roles and text parts instead of joining them into one bounded string. */
export function buildResponsesRequest(
  request: ModelCallRequest,
  route: ModelRoute,
): Record<string, unknown> {
  validateCodexModelOptions(request.options);
  const input: unknown[] = [];
  for (const message of request.messages) {
    if (message.tool_calls?.length && message.role !== "assistant")
      invalid("Only assistant messages can contain tool calls.");
    if (message.name !== undefined && message.role !== "tool")
      invalid("Named conversation messages are not supported by Codex Responses.");
    const native = replay(message, route);
    if (native) {
      input.push(...native);
      continue;
    }
    if (message.role === "tool") {
      if (!message.tool_call_id) invalid("Tool results require the original tool_call_id.");
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id,
        output:
          typeof message.content === "string" ? message.content : content(message.content, "tool"),
        ...(message.name !== undefined ? { name: message.name } : {}),
      });
      continue;
    }
    const parts = content(message.content, message.role);
    if (parts.length > 0) {
      // The Codex subscription backend rejects `system` roles in `input`.
      // Keep the caller's canonical role untouched and project only this
      // provider-specific wire copy to the equivalent high-priority
      // `developer` role. Existing developer/user/assistant/tool roles remain
      // unchanged and retain their order and content parts. A caller that
      // supplies both system and developer therefore gets one wire priority
      // level for those two source roles on this Codex route.
      const wireRole = message.role === "system" ? "developer" : message.role;
      input.push({ type: "message", role: wireRole, content: parts });
    }
    if (message.tool_calls?.length) {
      for (const call of message.tool_calls)
        input.push({
          type: "function_call",
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
    }
  }
  const options = request.options;
  return {
    model: request.model,
    instructions: "",
    input,
    tools: request.tools.map(({ function: fn }) => ({
      type: "function",
      name: fn.name,
      ...(fn.description !== undefined ? { description: fn.description } : {}),
      parameters: fn.parameters,
      // The native default is strict; ordinary caller schemas must not be silently strictified.
      strict: fn.strict ?? false,
    })),
    tool_choice:
      typeof request.toolChoice === "string"
        ? request.toolChoice
        : { type: "function", name: request.toolChoice.function.name },
    ...(options.parallelToolCalls !== undefined
      ? { parallel_tool_calls: options.parallelToolCalls }
      : {}),
    ...(options.reasoningEffort !== undefined
      ? { reasoning: { effort: options.reasoningEffort } }
      : {}),
    ...(options.serviceTier !== undefined ? { service_tier: options.serviceTier } : {}),
    ...(options.cacheKey !== undefined ? { prompt_cache_key: options.cacheKey } : {}),
    store: false,
    stream: true,
    include: ["reasoning.encrypted_content"],
  };
}

function providerError(value: unknown): Record<string, unknown> | null {
  const envelope = record(value);
  return record(envelope?.error) ?? envelope;
}

export function providerProblem(
  status: number | null,
  value: unknown,
  headers?: Headers,
  nowMs: number = Date.now(),
): ControlProblem {
  const error = providerError(value);
  const codeText = text(error?.code);
  const typeText = text(error?.type);
  const vendorType = vendorErrorCode(typeText);
  const vendorCode = vendorErrorCode(codeText ?? typeText);
  // The backend's own usage refusal is `usage_limit_reached`; the CLI renames it
  // `usage_limit_exceeded` only on its rollout/app-server path (retry-signals.ts).
  // An HTTP 5xx is always a server failure/overload, never a spent quota window.
  const serverStatus = status !== null && status >= 500;
  const quota =
    !serverStatus &&
    (vendorCode === "usage_limit_reached" ||
      vendorCode === "quota_exceeded" ||
      vendorCode === "insufficient_quota");
  const code = quota
    ? "subscription_window_exhausted"
    : !serverStatus && vendorCode === "unsupported_parameter"
      ? "unsupported_parameter"
      : !serverStatus && vendorCode === "model_not_found"
        ? "model_unavailable"
        : status === 401
          ? "auth_required"
          : status === 429
            ? "rate_limited"
            : status === 403
              ? "provider_refused"
              : status === null || status >= 500
                ? "provider_failed"
                : "invalid_request";
  const context: Record<string, unknown> = status === null ? {} : { httpStatus: status };
  if (vendorCode) context.vendorCode = vendorCode;
  // The provider can spell a refusal's class in `type` behind an unknown
  // `code`. The recognized class is display-only here. The separate
  // contentRefusalProblem below still reads the error's own fields.
  if (vendorType && codeText !== null && vendorCode === null)
    context.diagnosticVendorType = vendorType;
  if (typeof error?.param === "string") context.parameter = responseParameter(error.param);
  const requestId = responseRequestId(headers);
  if (requestId) context.requestId = requestId;
  const { retryAfterMs, retryDateIso } = parseCodexRetryAfter(headers, error, nowMs);
  const failure = classifyCodexFailure({
    status,
    codeText,
    typeText,
    problemCode: code,
    retryAfterMs,
  });
  const isServerCause =
    serverStatus || failure.cause === "overload" || failure.cause === "server_error";
  if (retryAfterMs !== undefined) context.retryAfterMs = retryAfterMs;
  if (retryDateIso && !isServerCause) context.resetsAt = retryDateIso;
  const reset = counter(error?.resets_at);
  if (!isServerCause && reset !== null && Number.isFinite(new Date(reset * 1000).getTime()))
    context.resetsAt = new Date(reset * 1000).toISOString();
  context.failure = failure;
  return new CodexModelError(
    code,
    status === null
      ? "Codex reported a failed response."
      : `Codex model request was refused (HTTP ${status}).`,
    context,
    status === 429 || (status !== null && status >= 500),
  ).problem;
}

/** Only for failed inference. Read both structured fields independently of
 * the generic diagnostic projection, then publish only the known refusal code. */
export function contentRefusalProblem(
  problem: ControlProblem,
  value: unknown,
  options: RefusalOptions,
): ControlProblem | null {
  const error = providerError(value);
  const vendorCode = "cyber_policy";
  if (error?.code !== vendorCode && error?.type !== vendorCode) return null;
  options.onContentRefusal?.();
  return {
    ...problem,
    ...(options.typedRefusals
      ? { code: "provider_content_refused", message: "Codex declined the content of this request." }
      : {}),
    context: {
      ...problem.context,
      vendorCode,
      // MODEL_CAPABILITY_ROUTING: content refusals keep generation unknown.
      failure: { cause: "content_refusal", scope: "request", generation: "unknown" },
    },
    retryable: false,
  };
}

function appliedOptions(response: Record<string, unknown>): ModelCallOptions {
  const effort = text(record(response.reasoning)?.effort);
  const tier = text(response.service_tier);
  const cacheKey = text(response.prompt_cache_key);
  return {
    ...(effort?.trim() ? { reasoningEffort: effort } : {}),
    ...(tier?.trim() ? { serviceTier: tier } : {}),
    ...(cacheKey?.trim() ? { cacheKey } : {}),
    ...(typeof response.parallel_tool_calls === "boolean"
      ? { parallelToolCalls: response.parallel_tool_calls }
      : {}),
  };
}

function responseMessage(
  items: Record<string, unknown>[],
  route: ModelRoute,
  options: RefusalOptions,
): ModelMessage {
  const parts: Array<{ type: "text"; text: string } | { type: "refusal"; refusal: string }> = [];
  for (const item of items) {
    if (item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const block of item.content) {
      const part = record(block);
      if (part?.type === "output_text" && typeof part.text === "string")
        parts.push({ type: "text", text: part.text });
      if (part?.type === "refusal" && typeof part.refusal === "string")
        parts.push({ type: "refusal", refusal: part.refusal });
    }
  }
  const refused = parts.some((part) => part.type === "refusal");
  if (refused) options.onContentRefusal?.();
  const calls: NonNullable<ModelMessage["tool_calls"]> = [];
  for (const item of items) {
    if (item.type !== "function_call") continue;
    if (!text(item.call_id) || !text(item.name) || typeof item.arguments !== "string")
      throw new CodexModelError(
        "response_rejected",
        "Codex returned a malformed completed tool call.",
      );
    calls.push({
      id: item.call_id as string,
      type: "function",
      function: { name: item.name as string, arguments: item.arguments },
    });
  }
  return ModelMessageSchema.parse({
    role: "assistant",
    content:
      refused && options.typedRefusals
        ? parts
        : parts.length
          ? parts.map((part) => (part.type === "text" ? part.text : part.refusal)).join("")
          : null,
    ...(calls.length ? { tool_calls: calls } : {}),
    nativeContinuation: { route, format: CODEX_CONTINUATION_FORMAT, payload: items },
  });
}

/** SSE frames use a streaming UTF-8 decoder. Only a provider terminal makes a response final. */
export async function readResponsesStream(
  response: Response,
  selected: ModelRoute,
  captureFailureEvidence = false,
  refusals: RefusalOptions = {},
  now: () => number = Date.now,
): Promise<ModelCallResult> {
  const result = emptyModelResult({ ...selected, model: null });
  const capture = new ResponseFailureCapture(captureFailureEvidence);
  capture.response(response);
  capture.stage = "read";
  result.outcome = "unknown";
  if (!response.body) {
    result.problem = new CodexModelError(
      "transport_unknown",
      "Codex returned no response stream.",
      { failure: { cause: "transport_unknown", scope: "unknown", generation: "unknown" } },
    ).problem;
    return capture.finish(result);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let data: string[] = [];
  let terminal = false;
  let sawOutput = false;
  const done = new Map<number, Record<string, unknown>>();
  const failedProblem = (value: unknown, started = false, at = now()) => {
    const base =
      textAccountDenialProblem(null, value, response.headers, at) ??
      providerProblem(null, value, response.headers, at);
    const problem = contentRefusalProblem(base, value, refusals) ?? base;
    if (!started || record(problem.context.failure)?.cause === "content_refusal") return problem;
    const prev = record(problem.context.failure);
    return prev
      ? withFailureFact(problem, {
          ...(prev as unknown as Parameters<typeof withFailureFact>[1]),
          generation: "started",
        })
      : problem;
  };
  const consume = () => {
    if (!data.length || terminal) {
      data = [];
      return;
    }
    const raw = data.join("\n");
    data = [];
    if (raw === "[DONE]") return;
    capture.stage = "json";
    const event = record(JSON.parse(raw));
    capture.stage = "event";
    if (!event) throw new Error("invalid SSE object");
    capture.event(event.type);
    if (
      (event.type === "response.output_text.delta" ||
        event.type === "response.refusal.delta" ||
        event.type === "response.function_call_arguments.delta" ||
        event.type === "response.reasoning_summary_text.delta") &&
      typeof event.delta === "string" &&
      event.delta.length > 0
    ) {
      sawOutput = true;
    }
    if (event.type === "response.output_item.done") {
      const item = record(event.item),
        index = counter(event.output_index);
      if (!item || index === null) throw new Error("invalid output item");
      done.set(index, item);
      sawOutput = true;
    }
    if (event.type === "error") {
      result.problem = failedProblem(event, sawOutput);
      result.outcome = "failed";
      capture.terminalStatus = "failed";
      terminal = true;
      return;
    }
    if (
      !["response.completed", "response.incomplete", "response.failed"].includes(String(event.type))
    )
      return;
    capture.stage = "terminal";
    const final = record(event.response);
    if (!final) throw new Error("missing terminal response");
    const expectedStatus = String(event.type).slice("response.".length);
    if (final.status !== undefined && final.status !== expectedStatus)
      throw new Error("contradictory terminal response");
    result.route = { ...selected, model: text(final.model) };
    result.usage = responseUsage(final.usage);
    result.appliedOptions = appliedOptions(final);
    result.outcome =
      event.type === "response.completed"
        ? "completed"
        : event.type === "response.incomplete"
          ? "incomplete"
          : "failed";
    // Provider finality precedes host message conversion. A local rejection
    // cannot undo this fact or turn its reported usage into unknown work.
    terminal = true;
    capture.terminalStatus = result.outcome;
    if (result.outcome === "failed") {
      const started =
        sawOutput ||
        (result.usage.output_tokens ?? 0) > 0 ||
        (result.usage.reasoning_tokens ?? 0) > 0;
      result.problem = failedProblem(final, started);
      return;
    }
    capture.stage = "message";
    if (Array.isArray(final.output))
      final.output.forEach((item, index) => {
        const object = record(item);
        if (!object) throw new Error("invalid terminal item");
        done.set(index, object);
      });
    else if (event.type === "response.completed" && done.size === 0)
      throw new Error("missing completed output");
    result.message = responseMessage(
      [...done].sort(([a], [b]) => a - b).map(([, item]) => item),
      result.route,
      refusals,
    );
    if (result.outcome === "incomplete")
      result.problem = new CodexModelError(
        "provider_incomplete",
        "Codex returned an incomplete response.",
        { reason: incompleteReason(record(final.incomplete_details)?.reason) },
      ).problem;
  };
  const lines = (flush = false) => {
    for (;;) {
      const match = /\r\n|\r|\n/.exec(buffer);
      if (!match) break;
      // A CR at the chunk edge might be the first half of CRLF.
      if (!flush && match[0] === "\r" && match.index === buffer.length - 1) break;
      const line = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      if (line === "") consume();
      else if (line === "data") data.push("");
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
  };
  try {
    while (!terminal) {
      capture.stage = "read";
      const chunk = await reader.read();
      if (chunk.done) {
        capture.bodyComplete = true;
        capture.stage = "decode";
        buffer += decoder.decode();
        lines(true);
        break;
      }
      capture.receive(chunk.value);
      capture.stage = "decode";
      buffer += decoder.decode(chunk.value, { stream: true });
      lines();
    }
    if (!terminal) {
      capture.stage = "read";
      result.problem = new CodexModelError(
        "transport_unknown",
        "Codex stream ended without a terminal response.",
        { failure: { cause: "transport_unknown", scope: "unknown", generation: "unknown" } },
      ).problem;
    }
  } catch (error) {
    capture.caught(error);
    result.message = null;
    result.problem = new CodexModelError(
      terminal ? "response_rejected" : "transport_unknown",
      terminal
        ? "Codex returned a terminal response whose message could not be used."
        : `Codex response stream was interrupted or malformed.${boundReached(error)}`,
      terminal
        ? {}
        : { failure: { cause: "transport_unknown", scope: "unknown", generation: "unknown" } },
    ).problem;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return capture.finish(result);
}
