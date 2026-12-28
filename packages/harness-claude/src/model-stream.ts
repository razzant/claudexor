import type { CaptureTermination, ModelAdapterContext } from "@claudexor/core";
import type {
  ControlProblem,
  ModelCallOptions,
  ModelCallRequest,
  ModelCallResult,
  ModelRoute,
} from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";
import {
  claudeUsage,
  counter,
  failedOutcome,
  foreignKeySource,
  generationOf,
  nonBlank,
  parseStream,
  record,
  resultsDisagree,
  textReply,
  visibleRequests,
  type ChunkReceipt,
  type Generation,
  type ParsedStream,
} from "./model-frames.js";
import { apiFailureProblem, claudeRateLimitObservations, problem } from "./model-failure.js";
import { firstInput, statedLimits } from "./model-limits.js";
import { checkClaudeToolReply } from "./model-prompt.js";
import { answeredModel, respondingModels } from "./model-verdict.js";
import { claudeCostBasis } from "./processing.js";
import { asksForCache, reportedCacheTtl } from "./prompt-cache.js";

/**
 * The captured `claude -p --output-format stream-json` stdout of one model
 * step, mapped to one result. Pure over the stream; its only effects are the
 * context's own callbacks. The frames are read in model-frames.ts, typed
 * failures in model-failure.ts; a reply is returned only when the stream
 * proves which text it is.
 */

/** The structured-output tool Claude Code materializes for `--json-schema`. */
const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";
const COST_SOURCE = "claude.cli";

/** One finished `claude -p` child, as its capture read it. */
export interface ClaudeModelSpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Every stdout byte the reader received, exactly. */
  stdout: Buffer;
  stderr: string;
  /** The stdout reader observed EOF: no forced or failed close ended it. */
  stdoutEnded: boolean;
  /** Our stop's bounded drain force-closed the pipes. */
  drain?: "truncated";
  /** Present iff a stop was asked for: what became of the child. */
  termination?: CaptureTermination;
  /** When the capture received each rate-limit frame, by the offset of its
   * ending LF (rateLimitReceipts); a frame it lacks dates from the launch's end. */
  rateLimitReceivedAt?: readonly ChunkReceipt[];
}

/** Claude Code's `total_cost_usd` is a list-price valuation only when the
 * result states that basis (the rule Agent usage reads, processing.ts); no
 * cash receipt is invented, and an amount of unstated basis values nothing.
 * Results that disagree leave the total unknown: none is switched in. */
function claudeCost(
  frame: Record<string, unknown> | null,
  stream: ParsedStream,
  disagree: boolean,
): ModelCallResult["cost"] {
  const totalUsd = disagree ? null : frame?.total_cost_usd;
  const total =
    typeof totalUsd === "number" && Number.isFinite(totalUsd) && totalUsd >= 0 ? totalUsd : null;
  const listed = total !== null && claudeCostBasis(frame).kind === "valuation";
  const requests = visibleRequests(stream);
  const models = respondingModels(stream);
  return {
    knowledge: "unknown",
    billing: "unknown",
    source: COST_SOURCE,
    provenance: [
      disagree
        ? `Claude Code reported ${stream.results.length} results with different usage or total_cost_usd (amount or stated price basis); this launch's usage and cost are unknown.`
        : total === null
          ? "Claude Code reported no total_cost_usd."
          : listed
            ? "Claude Code reported total_cost_usd as a list-price valuation (modelUsage costBasis=list); no cash receipt was supplied."
            : `Claude Code reported total_cost_usd ${total} without a stated price basis; it is claimed as neither a valuation nor a cash amount.`,
      ...(requests
        ? [
            `Claude Code disclosed ${requests.providerResponses} provider responses, ${requests.apiRetries} API retries${requests.refusalRetries ? `, ${requests.refusalRetries} refusal retries` : ""} and ${requests.continuationRequests} continuation requests in this one launch; usage comes from the CLI's top-level counters and may omit auxiliary work.`,
            ...(requests.lastInputTokens === null
              ? []
              : [`The last response read ${requests.lastInputTokens} input tokens.`]),
          ]
        : []),
      // An earlier response of another model stays disclosed whatever the
      // verdict on the reply says (INV-014).
      ...(models.length > 1
        ? [
            `Claude Code's provider responses in this launch came from more than one model, in order: ${models.join(", ")}; the model verdict reads the last.`,
          ]
        : []),
    ],
    estimatedUsd: null,
    cashUsd: null,
    valuationUsd: listed ? total : null,
    valuationKnowledge: listed ? "estimated" : "unknown",
  };
}

export function emptyResult(
  route: ModelRoute,
  appliedOptions: ModelCallOptions = {},
): ModelCallResult {
  return {
    outcome: "failed",
    message: null,
    route,
    usage: claudeUsage(null),
    appliedOptions,
    problem: null,
    cost: {
      knowledge: "unknown",
      billing: "unknown",
      source: COST_SOURCE,
      provenance: ["No Claude Code result reported a cost for this call."],
      estimatedUsd: null,
      cashUsd: null,
      valuationUsd: null,
      valuationKnowledge: "unknown",
    },
  };
}

/** A tool surface or an executed tool beyond the StructuredOutput carrier
 * breaks the lockdown. `init` lists what the CLI offers; a loopback stand saw
 * the request also declare a DeferredToolPlaceholder beside the carrier,
 * which `init` does not list, so it counts only if it ran. A model that
 * imitates a caller function as a native call is refused by the CLI ("No such
 * tool", an error result): nothing ran, and its structured reply still decides. */
function unexpectedToolUse(stream: ParsedStream, toolReply: boolean): string | null {
  const allowed = toolReply ? new Set([STRUCTURED_OUTPUT_TOOL]) : new Set<string>();
  const offered = stream.inits.flatMap((init) =>
    Array.isArray(init.tools) ? init.tools.map(String) : [],
  );
  const extraOffered = offered.filter((name) => !allowed.has(name));
  if (extraOffered.length > 0) return `Claude Code offered tools: ${extraOffered.join(", ")}`;
  const executed = stream.executedTools.filter((name) => !allowed.has(name));
  if (executed.length > 0) return `tools ran: ${[...new Set(executed)].join(", ")}`;
  return null;
}

/** The generation a failure fact names; unreadable as unknown. */
function factGeneration(value: ControlProblem): Generation {
  const generation = record(value.context.failure)?.generation;
  return generation === "not_started" || generation === "started" ? generation : "unknown";
}

/** Preserve a second diagnosis without giving the host a new retry or
 * account signal. Only copy recognized facts, never the CLI's error text. */
function statuslessDiagnostic({ code, context }: ControlProblem) {
  if (context.httpStatus !== undefined) return null;
  if (code === "provider_refused" && context.entitlementDenial !== undefined)
    return { code, entitlementDenial: context.entitlementDenial };
  if (code === "context_overflow") return { code, terminalReason: context.terminalReason };
  if (code !== "vendor_cli_too_old") return null;
  const version = nonBlank(context.installedVersion);
  return { code, ...(version ? { installedVersion: redactSecrets(version).slice(0, 80) } : {}) };
}

/** Map one finished child to a result. Pure over the captured stream. A
 * terminal result the stream holds whole stands even when the caller
 * cancelled after it; a cut stream returns no reply and no tool call. */
export function mapClaudeRun(args: {
  request: ModelCallRequest;
  context: Pick<ModelAdapterContext, "typedRefusals" | "onContentRefusal" | "onRateLimits">;
  route: ModelRoute;
  appliedOptions: ModelCallOptions;
  exit: ClaudeModelSpawnResult;
  toolReply: boolean;
  nowMs: number;
  responseIdentity: string;
  /** Picker selector -> exact model, as the operation's selected catalog read them. */
  resolutions: ReadonlyMap<string, string> | undefined;
  /** The caller cancelled and our stop reached this launch. */
  cancelled: boolean;
}): ModelCallResult {
  const { request, context, exit, toolReply, cancelled } = args;
  const stream = parseStream(exit.stdout, exit.rateLimitReceivedAt);
  // A capture cut short is never a complete result (runCaptureRaw's rule): no
  // EOF, the drain closed the pipes, or the direct child outlived the stop's
  // bound. Bytes not read may hold any frame, a second result included.
  const cut =
    !exit.stdoutEnded ||
    exit.drain === "truncated" ||
    (exit.termination?.status === "unconfirmed" &&
      exit.termination.reason === "direct_child_alive");
  const frame = stream.results.at(-1) ?? null;
  const result = emptyResult({ ...args.route, model: null }, args.appliedOptions);
  // A cut capture or a second result may hold a generation the bytes read do
  // not show: neither ever proves that none started. Any result's output does.
  const read = generationOf(stream);
  const generation: Generation =
    read === "not_started" && (cut || stream.results.length > 1) ? "unknown" : read;
  // Withholding a reply must not erase usage the CLI actually reported; results
  // that disagree report none for the launch (no zero is invented).
  const disagree = resultsDisagree(stream);
  result.usage = claudeUsage(disagree ? null : frame?.usage);
  // Only a caller that asked about the cache sees the lifetime its writes got.
  const cacheTtl =
    disagree || !asksForCache(request.options) ? null : reportedCacheTtl(frame?.usage);
  if (cacheTtl) result.appliedOptions = { ...args.appliedOptions, promptCacheTtl: cacheTtl };
  result.cost = claudeCost(frame, stream, disagree);
  /** Set once the stream has a result: the adapter's own verdict on a
   * terminal response (model-verdict.ts); unknown stays absent. */
  let mismatch: ModelCallResult["modelMismatch"] = undefined;
  const judged = (value: ModelCallResult): ModelCallResult => {
    if (mismatch !== undefined && (value.outcome === "completed" || value.outcome === "incomplete"))
      value.modelMismatch = mismatch;
    return value;
  };
  const fail = (outcome: ModelCallResult["outcome"], value: ControlProblem): ModelCallResult => {
    result.outcome = outcome;
    result.problem = {
      ...value,
      // Only a request that provably never generated may be sent again.
      retryable: value.retryable && outcome === "failed",
      context: { ...value.context, ...(visibleRequests(stream) ?? {}) },
    };
    return judged(result);
  };
  /** A launch whose reply cannot be returned. Neither unknown delivery nor
   * observed generation is unsent, and no partial or tool call is passed on. */
  const withhold = (
    reason: string,
    message: string,
    code = "malformed_output",
    extra: Record<string, unknown> = {},
  ): ModelCallResult => {
    result.message = null;
    return fail(
      "incomplete",
      problem(code, message, {
        reason,
        ...extra,
        failure: {
          cause: "unknown",
          scope: "request",
          generation: generation === "started" ? "started" : "unknown",
        },
      }),
    );
  };
  // A launch that announced a key instead of the managed login was not this
  // route, whatever it answered. Keep the usage but never return the message.
  const keySource = foreignKeySource(stream);
  if (keySource !== null) {
    // Only a typed refusal in its result proves the key generated nothing: no
    // result, a quiet end or a server failure may still have used it.
    const typed =
      frame?.is_error === true ? apiFailureProblem(frame, stream, generation, args.nowMs) : null;
    const sent: Generation = typed
      ? factGeneration(typed)
      : generation === "started"
        ? "started"
        : "unknown";
    return fail(
      failedOutcome(sent),
      problem(
        "credential_source_unconfirmed",
        "Claude Code used an API key source instead of the managed claude.ai login; the reply is withheld.",
        {
          reportedSource: redactSecrets(keySource).slice(0, 80),
          failure: { cause: "auth", scope: "account", generation: sent },
        },
      ),
    );
  }
  // The login's own windows, measured or refusing, reach the account owner
  // once, whatever terminal follows them (INV-135).
  const windows = claudeRateLimitObservations(stream, args.nowMs);
  if (windows.length > 0) context.onRateLimits?.(windows);
  if (!frame) {
    const ended = exit.signal ? `signal ${exit.signal}` : `exit ${exit.code}`;
    // No result, so no verdict; who already answered stays disclosed (INV-014).
    const models = respondingModels(stream);
    return fail(
      generation === "started" ? "incomplete" : "unknown",
      problem(
        cancelled ? "cancelled" : "provider_failed",
        cancelled
          ? `The Claude model call was cancelled before Claude Code reported a result (${ended}).`
          : `Claude Code exited without a result (${ended}).`,
        {
          exitCode: exit.code,
          ...(exit.signal ? { exitSignal: exit.signal } : {}),
          ...(exit.stderr.trim() ? { stderr: redactSecrets(exit.stderr.trim()).slice(-500) } : {}),
          ...(models.length > 0 ? { respondingModels: models } : {}),
          failure: {
            cause: "unknown",
            scope: "unknown",
            generation: generation === "started" ? "started" : "unknown",
          },
        },
      ),
    );
  }
  const answered = answeredModel(stream, request.model, args.resolutions);
  result.route = { ...args.route, model: answered.model };
  mismatch = answered.mismatch;
  // Kept beside a later failure too: a size refusal needs the number most. A
  // cut or doubled capture may hide the row that contradicts it.
  const limits =
    cut || stream.unreadable > 0 || stream.results.length > 1
      ? undefined
      : statedLimits(frame, answered, request.model, args.resolutions);
  if (limits) {
    const firstInputTokens = firstInput(stream, answered, result.usage.input_tokens);
    result.modelLimits = { ...limits, ...(firstInputTokens && { firstInputTokens }) };
  }

  // The CLI summarized the caller's conversation (a generation of its own)
  // and answered that instead. A typed failure after it still decides.
  const compaction = stream.compaction && {
    nativeCompaction: {
      trigger: nonBlank(stream.compaction.trigger),
      preTokens: counter(stream.compaction.pre_tokens),
    },
  };
  const refusalProved = frame.stop_reason === "refusal" || stream.refusal !== null;
  const wholeRefusal =
    refusalProved && !cut && stream.unreadable === 0 && stream.results.length === 1 && !compaction;
  // A refusing window wins inside apiFailureProblem. We already reported it
  // above, so classify a trailing 5xx separately to retain any subscription denial.
  const status = counter(frame.api_error_status);
  const failureStream =
    wholeRefusal && status !== null && status >= 500 && status < 600
      ? { ...stream, rateLimits: [], rateLimitTimes: [] }
      : stream;
  const apiFailure =
    frame.is_error === true
      ? apiFailureProblem(frame, failureStream, generation, args.nowMs)
      : null;
  const competing = wholeRefusal ? apiFailure : null;
  const concurrentFailure = competing && statuslessDiagnostic(competing);
  const keepRefusal =
    concurrentFailure !== null ||
    competing?.code === "provider_failed" ||
    competing?.code === "rate_limited" ||
    (competing?.code === "subscription_window_exhausted" &&
      (competing.context.httpStatus === 429 || competing.context.httpStatus === undefined));
  if (apiFailure && !keepRefusal) {
    // Output already streamed keeps the generation started, whatever failed after it.
    const failed = factGeneration(apiFailure);
    if (failed !== "started") result.route = { ...args.route, model: null };
    return fail(
      failedOutcome(failed),
      compaction
        ? { ...apiFailure, context: { ...apiFailure.context, ...compaction } }
        : apiFailure,
    );
  }
  if (compaction)
    return fail(
      "incomplete",
      problem(
        "context_overflow",
        "Claude Code compacted the conversation instead of sending it; the reply is withheld.",
        {
          ...compaction,
          failure: { cause: "context_overflow", scope: "request", generation: "started" },
        },
      ),
    );
  if (cut)
    return fail(
      generation === "started" ? "incomplete" : "unknown",
      problem(
        cancelled ? "cancelled" : "provider_incomplete",
        "Claude Code's run was cut off before it provably ended; no reply is returned.",
        {
          reason: "stream_cut",
          failure: {
            cause: "unknown",
            scope: "request",
            generation: generation === "started" ? "started" : "unknown",
          },
        },
      ),
    );
  // A line the parse could not read may be any frame: a response, a resume
  // or a tool that ran. A second result contradicts the first. This also
  // precludes passing on the text from a nominal refusal in either case.
  if (stream.unreadable > 0 || stream.results.length > 1)
    return withhold(
      stream.results.length > 1 ? "several_results" : "unreadable_stream",
      "Claude Code's stream does not show one complete reply; the reply is withheld.",
    );
  const violation = unexpectedToolUse(stream, toolReply);
  /** A turn that broke the tool lockdown returns no text, a refusal included. */
  const lockdownBroken = (extra?: Record<string, unknown>): ModelCallResult =>
    withhold(
      "unexpected_tool_use",
      `The reply broke the transport's tool lockdown: ${violation}.`,
      undefined,
      extra,
    );
  const failedResult = frame.is_error === true || frame.subtype !== "success";
  if (refusalProved) {
    // The host keeps a refusal out of account evidence even when its text is withheld.
    context.onContentRefusal?.();
    if (violation) return lockdownBroken({ stopReason: "refusal" });
    const refusalRetries = stream.refusal?.retries ?? 0;
    const rawCategory = stream.refusal?.category ?? null;
    const refusalCategory = rawCategory ? redactSecrets(rawCategory).slice(0, 256) : null;
    // Any hidden post-refusal retry output (including a valid StructuredOutput
    // emitted on Response #2), extra response, API retry, or error frame text
    // is unconditionally withheld. Only a single clean terminal refusal keeps
    // its typed refusal message contract.
    const singleCleanRefusal =
      !failedResult &&
      refusalRetries === 0 &&
      frame.stop_reason === "refusal" &&
      !Number.isInteger(frame.api_error_status) &&
      stream.messages.length <= 1 &&
      stream.apiRetries.length === 0 &&
      stream.resumes === 0;
    const text = singleCleanRefusal ? nonBlank(frame.result) : null;
    if (context.typedRefusals && text)
      result.message = { role: "assistant", content: [{ type: "refusal", refusal: text }] };
    else result.message = null;
    return fail(
      "failed",
      problem(
        context.typedRefusals ? "provider_content_refused" : "provider_refused",
        refusalCategory
          ? `Claude declined the content of this request (${refusalCategory}).`
          : "Claude declined the content of this request.",
        {
          stopReason: "refusal",
          ...(refusalCategory ? { refusalCategory } : {}),
          ...(refusalRetries > 0 ? { midLaunchRefusal: true } : {}),
          ...(concurrentFailure ? { concurrentFailure } : {}),
          failure: {
            cause: "content_refusal",
            scope: "request",
            generation: generation === "started" ? "started" : "unknown",
          },
        },
      ),
    );
  }
  if (
    frame.subtype === "error_max_turns" ||
    frame.subtype === "error_max_structured_output_retries"
  ) {
    return fail(
      "incomplete",
      problem(
        "malformed_output",
        "Claude Code exhausted its turn budget. Claudexor did not launch it again.",
        {
          nativeSubtype: frame.subtype,
          failure: { cause: "unknown", scope: "request", generation: "started" },
        },
      ),
    );
  }
  if (failedResult) {
    // No API status says the request was refused before generating.
    return fail(
      generation === "started" ? "incomplete" : "unknown",
      problem(
        cancelled ? "cancelled" : "provider_failed",
        cancelled
          ? "The Claude model call was cancelled; Claude Code reported a failed result."
          : "Claude Code reported a failed result.",
        {
          ...(typeof frame.subtype === "string" ? { nativeSubtype: frame.subtype } : {}),
          ...(typeof frame.terminal_reason === "string"
            ? { terminalReason: frame.terminal_reason }
            : {}),
          failure: {
            cause: "unknown",
            scope: "unknown",
            generation: generation === "started" ? "started" : "unknown",
          },
        },
      ),
    );
  }
  if (violation) return lockdownBroken();
  const truncated = frame.stop_reason === "max_tokens";
  const stopReason = typeof frame.stop_reason === "string" ? frame.stop_reason : null;
  if (!toolReply) {
    if (typeof frame.result !== "string")
      return withhold("no_text_result", "Claude Code returned no text result.");
    const reply = textReply(stream, frame.result);
    if ("reason" in reply)
      return withhold(
        reply.reason,
        "Claude Code's stream does not prove which text is the reply; it is withheld.",
      );
    result.message = { role: "assistant", content: reply.text };
    const ended = stopReason === "end_turn" || stopReason === "stop_sequence";
    result.outcome = ended ? "completed" : "incomplete";
    if (!ended)
      result.problem = problem("provider_incomplete", "Claude returned an incomplete response.", {
        reason: truncated ? "max_output_tokens" : null,
        stopReason,
      });
    return judged(result);
  }
  if (stream.resumes > 0)
    return withhold(
      "resumed_reply",
      "Claude Code resumed a cut structured reply; no tool call is returned.",
    );
  // A syntactically valid object alone does not prove the turn finished.
  if (stopReason !== "tool_use" && stopReason !== "end_turn" && stopReason !== "stop_sequence")
    return withhold(
      truncated ? "max_output_tokens" : "unconfirmed_stop",
      "Claude Code did not finish the structured reply; no tool call is returned.",
      "provider_incomplete",
      { stopReason },
    );
  // Only the native `structured_output` carrier proves a schema-checked reply:
  // JSON in the prose `result` may be any text the model wrote.
  const identity = nonBlank(frame.uuid) ?? nonBlank(frame.session_id) ?? args.responseIdentity;
  const check = checkClaudeToolReply(frame.structured_output, request, identity);
  if (!check.ok)
    return withhold(check.reason, `Claude's structured reply is invalid: ${check.reason}.`);
  result.outcome = "completed";
  result.message = {
    role: "assistant",
    content: check.content,
    ...(check.toolCalls.length > 0 ? { tool_calls: check.toolCalls } : {}),
  };
  return judged(result);
}
