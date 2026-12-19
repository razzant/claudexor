import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelAdapter, ModelAdapterContext } from "@claudexor/core";
import { composeBaseEnv, providerScrubEnv, runCapture } from "@claudexor/core";
import type {
  ControlModelCatalogResponse,
  ControlProblem,
  CredentialProfile,
  EffortResolution,
  HarnessModel,
  ModelCallOptions,
  ModelCallRequest,
  ModelCallResult,
  ModelCatalogEntry,
  ModelFailureEvidence,
  ModelRoute,
  ModelUsage,
} from "@claudexor/schema";
import { resolveSecret } from "@claudexor/secrets";
import { ensureDir, nativeHarnessStateRoot, redactSecrets } from "@claudexor/util";
import {
  CLAUDE_EFFORT_SNAPSHOT,
  claudeEffortResolution,
  resolveClaudeBin,
} from "./effort-probe.js";
import { probeAuthStatus } from "./index.js";
import {
  CLAUDE_TOOL_REPLY_SCHEMA,
  checkClaudeToolReply,
  ClaudeModelError,
  renderClaudeModelPrompt,
  usesToolReply,
  validateClaudeToolChoice,
} from "./model-prompt.js";
import { probeClaudeModels } from "./model-probe.js";
import { probeClaudeCredentialProfile, resolveClaudeProfileRoute } from "./profile.js";
import { claudeQuotaEvents, claudeQuotaReset } from "./quota.js";

export { ClaudeModelError } from "./model-prompt.js";

type Env = Record<string, string | null | undefined>;

/** The structured-output tool Claude Code materializes for `--json-schema`. */
const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";
/** One model turn plus the StructuredOutput tool turn (live-verified 2.1.340). */
const TOOL_REPLY_MAX_TURNS = "2";
const COST_SOURCE = "claude.cli";

/** What one `claude -p` child needs; the seam tests replace. */
export interface ClaudeModelSpawnRequest {
  bin: string;
  args: string[];
  cwd: string;
  env: Env;
  /** The rendered transcript, written to stdin (never argv: Windows' 8,191-char
   * command line and `.cmd` shim quoting cannot carry arbitrary text). */
  input: string;
  abortSignal: AbortSignal;
}
export interface ClaudeModelSpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface ClaudeModelAdapterDeps {
  spawn?: (request: ClaudeModelSpawnRequest) => Promise<ClaudeModelSpawnResult>;
  resolveBin?: () => string;
  probeAuthStatus?: typeof probeAuthStatus;
  resolveProfileSecret?: (ref: string) => string | null;
  probeModels?: typeof probeClaudeModels;
  /** Parent of the per-call scratch working directories. */
  scratchRoot?: () => string;
  /** Per-call transcript framing nonce (16+ alphanumerics). */
  nonce?: () => string;
  now?: () => number;
}

/** Default spawn: the shared process owner. An abort kills the whole tree. */
function spawnClaude(request: ClaudeModelSpawnRequest): Promise<ClaudeModelSpawnResult> {
  return runCapture(request.bin, request.args, {
    cwd: request.cwd,
    env: request.env,
    input: request.input,
    abortSignal: request.abortSignal,
    cancelSignal: "SIGTERM",
    cancelKillDelayMs: 2000,
  });
}

/** Model-override keys the CLI would fold into `--model` resolution. */
function isModelOverrideEnvKey(key: string): boolean {
  return key === "ANTHROPIC_MODEL" || /^ANTHROPIC_DEFAULT_[A-Z0-9_]*MODEL$/.test(key);
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function counter(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function nonBlank(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function claudeUsage(value: unknown): ModelUsage {
  const usage = record(value);
  return {
    input_tokens: counter(usage?.input_tokens),
    output_tokens: counter(usage?.output_tokens),
    cached_input_tokens: counter(usage?.cache_read_input_tokens),
    cache_write_tokens: counter(usage?.cache_creation_input_tokens),
    reasoning_tokens: counter(record(usage?.output_tokens_details)?.thinking_tokens),
  };
}

function emptyResult(route: ModelRoute, appliedOptions: ModelCallOptions = {}): ModelCallResult {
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

/** Claude Code's `total_cost_usd` is a list-price valuation; only an API-key
 * route meters it. A subscription route never invents a cash receipt. */
function claudeCost(totalUsd: unknown, apiKeyRoute: boolean): ModelCallResult["cost"] {
  const total =
    typeof totalUsd === "number" && Number.isFinite(totalUsd) && totalUsd >= 0 ? totalUsd : null;
  return {
    knowledge: apiKeyRoute && total !== null ? "estimated" : "unknown",
    billing: apiKeyRoute ? "metered" : "unknown",
    source: COST_SOURCE,
    provenance: [
      total === null
        ? "Claude Code reported no total_cost_usd."
        : apiKeyRoute
          ? "Claude Code total_cost_usd on an API-key route (list-price estimate)."
          : "Claude Code total_cost_usd on a subscription route is a list-price valuation, not cash.",
    ],
    estimatedUsd: apiKeyRoute ? total : null,
    cashUsd: null,
    valuationUsd: total,
    valuationKnowledge: total === null ? "unknown" : "estimated",
  };
}

/** Refuse unsupported explicit options before auth, catalog or spawn. */
function validateOptions(options: ModelCallOptions): void {
  for (const option of ["maxOutputTokens", "temperature", "serviceTier"] as const) {
    if (options[option] !== undefined)
      throw new ClaudeModelError(
        "unsupported_parameter",
        `The Claude Code model transport does not support ${option}.`,
        { parameter: option },
      );
  }
}

function problem(
  code: string,
  message: string,
  context: Record<string, unknown> = {},
  retryable = false,
): ControlProblem {
  return new ClaudeModelError(code, message, context, retryable).problem;
}

interface ParsedStream {
  init: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  /** Last model id an assistant frame (not the CLI's synthetic one) disclosed. */
  assistantModel: string | null;
  /** tool_use id -> tool name, for every tool call the model emitted. */
  toolUses: Map<string, string>;
  /** Names of tools whose call came back as a non-error result (it ran). */
  executedTools: string[];
  rateLimits: Record<string, unknown>[];
}

function parseStream(stdout: string): ParsedStream {
  const parsed: ParsedStream = {
    init: null,
    result: null,
    assistantModel: null,
    toolUses: new Map(),
    executedTools: [],
    rateLimits: [],
  };
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let frame: Record<string, unknown> | null;
    try {
      frame = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (!frame) continue;
    if (frame.type === "system" && frame.subtype === "init") parsed.init = frame;
    else if (frame.type === "result") parsed.result = frame;
    else if (frame.type === "rate_limit_event") {
      const info = record(frame.rate_limit_info);
      if (info) parsed.rateLimits.push(info);
    } else if (frame.type === "assistant") {
      const message = record(frame.message);
      const model = nonBlank(message?.model);
      if (model && model !== "<synthetic>") parsed.assistantModel = model;
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        const entry = record(block);
        if (entry?.type === "tool_use" && typeof entry.id === "string")
          parsed.toolUses.set(entry.id, String(entry.name ?? ""));
      }
    } else if (frame.type === "user") {
      const message = record(frame.message);
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        const entry = record(block);
        if (entry?.type !== "tool_result" || entry.is_error === true) continue;
        const id = typeof entry.tool_use_id === "string" ? entry.tool_use_id : "";
        parsed.executedTools.push(parsed.toolUses.get(id) ?? "(unknown tool)");
      }
    }
  }
  return parsed;
}

/** A tool surface or an executed tool beyond the StructuredOutput carrier
 * breaks the lockdown. A model that imitates a caller function as a native
 * call is refused by the CLI ("No such tool", an error result): nothing ran,
 * and its structured reply still decides. */
function unexpectedToolUse(stream: ParsedStream, toolReply: boolean): string | null {
  const allowed = toolReply ? new Set([STRUCTURED_OUTPUT_TOOL]) : new Set<string>();
  const offered = Array.isArray(stream.init?.tools) ? stream.init.tools.map(String) : [];
  const extraOffered = offered.filter((name) => !allowed.has(name));
  if (extraOffered.length > 0) return `Claude Code offered tools: ${extraOffered.join(", ")}`;
  const executed = stream.executedTools.filter((name) => !allowed.has(name));
  if (executed.length > 0) return `tools ran: ${[...new Set(executed)].join(", ")}`;
  return null;
}

/** A rejected rate-limit window proves a spent quota, with its reset time. */
function quotaProblem(stream: ParsedStream, status: number, nowMs: number): ControlProblem {
  const rejected = stream.rateLimits.filter((info) => info.status === "rejected");
  if (rejected.length === 0)
    return problem(
      "rate_limited",
      "Claude rate-limited this request (HTTP 429).",
      {
        httpStatus: status,
        failure: { cause: "rate_limit", scope: "account", generation: "not_started" },
      },
      true,
    );
  const info = rejected[rejected.length - 1]!;
  const ts = new Date(nowMs).toISOString();
  const constraints = claudeQuotaEvents(info, "model-operation", ts).flatMap(
    (event) => event.quota?.constraints ?? [],
  );
  const resetsAt = claudeQuotaReset(info.resetsAt);
  return problem("quota_exhausted", "The Claude account's usage limit is reached.", {
    httpStatus: status,
    ...(typeof info.rateLimitType === "string" ? { vendorCode: info.rateLimitType } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(constraints.length > 0 ? { quotaConstraints: constraints } : {}),
    failure: { cause: "quota", scope: "account", generation: "not_started" },
  });
}

/** Native `api_error_status` / `api_error_code` decide; result prose never does. */
function apiFailureProblem(
  result: Record<string, unknown>,
  stream: ParsedStream,
  nowMs: number,
): ControlProblem {
  const status = result.api_error_status as number;
  const vendorCode = nonBlank(result.api_error_code);
  const base = { httpStatus: status, ...(vendorCode ? { vendorCode } : {}) };
  if (status === 429) return quotaProblem(stream, status, nowMs);
  if (status === 401)
    return problem("auth_required", "Claude rejected the account's credentials (HTTP 401).", {
      ...base,
      failure: { cause: "auth", scope: "account", generation: "not_started" },
    });
  if (status === 403)
    return problem("provider_refused", "Claude refused this account (HTTP 403).", {
      ...base,
      failure: { cause: "auth", scope: "account", generation: "not_started" },
    });
  if (status === 404)
    return problem(
      "model_unavailable",
      "Claude does not serve the requested model to this account.",
      {
        ...base,
        failure: { cause: "capability", scope: "model", generation: "not_started" },
      },
    );
  if (status === 413 || result.terminal_reason === "prompt_too_long")
    return problem("context_overflow", "The conversation exceeds the model's context window.", {
      ...base,
      failure: { cause: "context_overflow", scope: "request", generation: "not_started" },
    });
  if (status >= 500)
    return problem(
      "provider_failed",
      `Claude failed to serve the request (HTTP ${status}).`,
      {
        ...base,
        failure: {
          cause: status === 529 ? "overload" : "server_error",
          scope: "provider",
          generation: "unknown",
        },
      },
      true,
    );
  return problem("invalid_request", `Claude rejected the request (HTTP ${status}).`, {
    ...base,
    failure: { cause: "bad_request", scope: "request", generation: "not_started" },
  });
}

function catalogEntry(row: HarnessModel): ModelCatalogEntry {
  return {
    id: row.id,
    label: row.label ?? null,
    isDefault: row.id === "default",
    contextWindow: row.context_window ?? null,
    maxContextWindow: null,
    maxOutputTokens: null,
    inputModalities: [],
    // Claude's ladder is CLI-wide, not per model; unverified for this account.
    reasoningEfforts: [...CLAUDE_EFFORT_SNAPSHOT],
    reasoningEffortsVerified: false,
    defaultReasoningEffort: null,
    supportedOptions: ["reasoningEffort", "parallelToolCalls", "cacheKey"],
  };
}

/** The `[1m]`-style context selector is part of the request, not the model id. */
function baseSelector(model: string): string {
  return model.replace(/\[[^\]]*\]$/, "");
}

/**
 * Claude Code (`claude -p`) as a raw model source: one locked-down, stateless
 * generation per call, never a harness session. No settings, MCP servers,
 * slash commands, built-in tools or persisted session; the caller's functions
 * travel as text and come back through a fixed structured-output contract.
 */
export function createClaudeModelAdapter(deps: ClaudeModelAdapterDeps = {}): ModelAdapter {
  const spawn = deps.spawn ?? spawnClaude;
  const resolveBin = deps.resolveBin ?? resolveClaudeBin;
  const now = deps.now ?? Date.now;
  const nonce = deps.nonce ?? (() => randomBytes(16).toString("hex"));
  const scratchRoot =
    deps.scratchRoot ?? (() => join(nativeHarnessStateRoot(), "claude", "model-call"));
  const probeModels = deps.probeModels ?? probeClaudeModels;
  const runtime = {
    probeAuthStatus: deps.probeAuthStatus ?? probeAuthStatus,
    resolveProfileSecret: deps.resolveProfileSecret ?? ((ref: string) => resolveSecret(ref)),
  };
  /** Per profile: picker selector -> the exact model it resolves to. */
  const aliases = new Map<string, Map<string, string>>();
  const readPicker = async (profile: CredentialProfile, signal: AbortSignal) => {
    const rows = await probeModels(
      { cwd: tmpdir(), credentialProfile: profile, abortSignal: signal },
      { resolveProfileSecret: runtime.resolveProfileSecret },
    );
    const resolved = new Map<string, string>();
    for (const row of rows) if (row.resolved_model) resolved.set(row.id, row.resolved_model);
    aliases.set(profile.profile_id, resolved);
    return rows;
  };

  /** Typed readiness before any catalog read or spawn. */
  const checkProfile = async (profile: CredentialProfile, signal: AbortSignal) => {
    const status = await probeClaudeCredentialProfile(profile, runtime, signal);
    signal.throwIfAborted();
    if (status.availability === "available" && status.verification !== "failed") return;
    if (status.availability === "unknown" && status.stale) return;
    if (status.availability === "unknown")
      throw new ClaudeModelError(
        "credential_probe_failed",
        `The Claude account could not be verified: ${redactSecrets(status.detail ?? "unknown")}`,
        { credentialProfileId: profile.profile_id },
        true,
      );
    throw new ClaudeModelError(
      "auth_required",
      `The Claude account is not ready: ${redactSecrets(status.detail ?? "not logged in")}`,
      {
        credentialProfileId: profile.profile_id,
        failure: { cause: "auth", scope: "account", generation: "not_started" },
      },
    );
  };

  return {
    id: "claude",
    // The picker proves presence, never absence (model-probe.ts, INV-104).
    inventoryAbsence: "advisory",
    async catalog(context): Promise<ControlModelCatalogResponse> {
      await checkProfile(context.profile, context.signal);
      const rows = await readPicker(context.profile, context.signal);
      context.signal.throwIfAborted();
      return {
        sourceProgram: null,
        source: "claude",
        credentialProfileId: context.profile.profile_id,
        accountFingerprint: null,
        observedAt: new Date(now()).toISOString(),
        provenance: "claude_cli_initialize",
        clientVersion: null,
        clientVersionSource: null,
        models: rows.map(catalogEntry),
      };
    },
    async invoke(
      request: ModelCallRequest,
      context: ModelAdapterContext,
    ): Promise<ModelCallResult> {
      const route: ModelRoute = {
        source: "claude",
        credentialProfileId: context.profile.profile_id,
        accountFingerprint: null,
        model: request.model,
      };
      const toolReply = usesToolReply(request);
      let appliedOptions: ModelCallOptions = {};
      let effortResolution: EffortResolution | undefined;
      let dispatched = false;
      let scratch: string | null = null;
      let stdout = "";
      const withEffort = (result: ModelCallResult): ModelCallResult => ({
        ...result,
        ...(request.nativeContinuation === undefined ? {} : { nativeContinuation: null }),
        ...(effortResolution ? { effortResolution } : {}),
      });
      const failureEvidence = (
        stage: string,
        complete: boolean,
      ): ModelFailureEvidence | undefined =>
        context.captureFailureEvidence
          ? {
              bodyBase64: Buffer.from(stdout, "utf8").toString("base64"),
              receivedBytes: Buffer.byteLength(stdout, "utf8"),
              bodyComplete: complete,
              stage,
              errors: [],
              causeCycle: false,
            }
          : undefined;
      try {
        if (
          request.source !== "claude" ||
          (request.account.mode === "pin" &&
            request.account.profileId !== context.profile.profile_id)
        )
          throw new ClaudeModelError(
            "invalid_request",
            "The selected profile does not match the requested Claude route.",
          );
        if (
          context.catalog &&
          (context.catalog.source !== "claude" ||
            context.catalog.credentialProfileId !== context.profile.profile_id)
        )
          throw new ClaudeModelError(
            "auth_changed",
            "The model catalog does not belong to the selected Claude account.",
          );
        validateOptions(request.options);
        validateClaudeToolChoice(request);
        // cacheKey is accepted and ignored: no Claude Code flag carries it.
        effortResolution = claudeEffortResolution(
          request.options.reasoningEffort,
          CLAUDE_EFFORT_SNAPSHOT,
          "versioned_snapshot",
        );
        if (effortResolution.resolution === "rejected")
          throw new ClaudeModelError(
            "unsupported_parameter",
            effortResolution.reason ?? "The requested reasoningEffort is not supported.",
            { parameter: "reasoningEffort" },
          );
        const effort = effortResolution.submitted;
        appliedOptions = {
          ...(effort ? { reasoningEffort: effort } : {}),
          ...(toolReply && request.options.parallelToolCalls !== undefined
            ? { parallelToolCalls: request.options.parallelToolCalls }
            : {}),
        };
        const nonceValue = nonce();
        const rendered = renderClaudeModelPrompt(request, nonceValue);

        await checkProfile(context.profile, context.signal);
        const resolved = await resolveClaudeProfileRoute(
          context.profile,
          {},
          runtime,
          context.signal,
        );
        if (resolved.refusal !== null)
          throw new ClaudeModelError("auth_required", redactSecrets(resolved.refusal), {
            failure: { cause: "auth", scope: "account", generation: "not_started" },
          });
        const env: Env =
          resolved.subscriptionSource === "native_session"
            ? { ...resolved.nativeEnv }
            : { ...providerScrubEnv() };
        if (resolved.route === "api_key" && resolved.key) env.ANTHROPIC_API_KEY = resolved.key;
        else if (resolved.subscriptionSource === "oauth_token_env" && resolved.oauthToken)
          env.CLAUDE_CODE_OAUTH_TOKEN = resolved.oauthToken;
        for (const key of [...Object.keys(composeBaseEnv("mirror_native")), ...Object.keys(env)])
          if (isModelOverrideEnvKey(key)) env[key] = null;

        // A fresh, empty, non-repository working directory per call.
        const root = scratchRoot();
        ensureDir(root);
        scratch = mkdtempSync(join(root, "call-"));
        const systemPromptPath = join(scratch, "system-prompt.txt");
        writeFileSync(systemPromptPath, rendered.systemPrompt, "utf8");
        const args = [
          "-p",
          "--input-format",
          "text",
          // stream-json, not json: the same terminal result frame plus the init
          // frame (offered tools), assistant frames (tools actually used, the
          // answering model) and rate_limit_event frames (quota resets).
          "--output-format",
          "stream-json",
          "--verbose",
          "--setting-sources",
          "",
          "--strict-mcp-config",
          "--disable-slash-commands",
          "--no-session-persistence",
          "--tools",
          "",
          "--model",
          request.model,
          "--system-prompt-file",
          systemPromptPath,
          ...(effort ? ["--effort", effort] : []),
          ...(toolReply
            ? [
                "--json-schema",
                JSON.stringify(CLAUDE_TOOL_REPLY_SCHEMA),
                "--max-turns",
                TOOL_REPLY_MAX_TURNS,
              ]
            : ["--max-turns", "1"]),
        ];
        const bin = resolveBin();
        context.signal.throwIfAborted();
        await context.onDispatch(route);
        dispatched = true;
        let exit: ClaudeModelSpawnResult;
        try {
          exit = await spawn({
            bin,
            args,
            cwd: scratch,
            env,
            input: rendered.prompt,
            abortSignal: context.signal,
          });
        } catch (error) {
          if (context.signal.aborted) throw error;
          // The shared spawn owner throws only when no child started.
          const result = emptyResult(route, appliedOptions);
          result.problem = problem(
            "transport_not_delivered",
            `Claude Code could not be started; generation did not start: ${redactSecrets(
              error instanceof Error ? error.message : String(error),
            ).slice(0, 300)}`,
            {
              generationStarted: false,
              failure: {
                cause: "transport_not_delivered",
                scope: "unknown",
                generation: "not_started",
              },
            },
            true,
          );
          return withEffort(result);
        }
        stdout = exit.stdout;
        if (context.signal.aborted) throw context.signal.reason ?? new Error("aborted");
        // Alias resolution for substitution evidence; the probe is cached and
        // total (hint rows on failure), so this never fails the answered call.
        if (!aliases.has(context.profile.profile_id))
          await readPicker(context.profile, context.signal).catch(() => undefined);
        return withEffort(
          mapClaudeRun({
            request,
            context,
            route,
            appliedOptions,
            exit,
            toolReply,
            apiKeyRoute: resolved.route === "api_key",
            nowMs: now(),
            responseIdentity: nonceValue,
            aliases: aliases.get(context.profile.profile_id),
            failureEvidence,
          }),
        );
      } catch (error) {
        const result = emptyResult(route, appliedOptions);
        result.route = { ...route, model: null };
        if (dispatched) {
          result.outcome = "unknown";
          result.problem = problem(
            context.signal.aborted ? "cancelled" : "transport_unknown",
            context.signal.aborted
              ? "The Claude model call was cancelled after dispatch; its outcome is unknown."
              : "The Claude generation outcome is unknown; it was not retried.",
            { failure: { cause: "transport_unknown", scope: "unknown", generation: "unknown" } },
          );
          const evidence = failureEvidence("claude_cli_stdout", false);
          if (evidence) result.failureEvidence = evidence;
        } else if (error instanceof ClaudeModelError) {
          result.problem = error.problem;
        } else {
          result.problem = context.signal.aborted
            ? problem("cancelled", "The model operation was cancelled before dispatch.")
            : problem("model_unavailable", "The Claude model request could not be prepared.", {
                detail: redactSecrets(error instanceof Error ? error.message : String(error)).slice(
                  0,
                  300,
                ),
              });
        }
        return withEffort(result);
      } finally {
        if (scratch) rmSync(scratch, { recursive: true, force: true });
      }
    },
  };
}

/** Map one finished child to a result. Pure over the captured stream. */
function mapClaudeRun(args: {
  request: ModelCallRequest;
  context: ModelAdapterContext;
  route: ModelRoute;
  appliedOptions: ModelCallOptions;
  exit: ClaudeModelSpawnResult;
  toolReply: boolean;
  apiKeyRoute: boolean;
  nowMs: number;
  responseIdentity: string;
  aliases: ReadonlyMap<string, string> | undefined;
  failureEvidence: (stage: string, complete: boolean) => ModelFailureEvidence | undefined;
}): ModelCallResult {
  const { request, context, exit, toolReply } = args;
  const stream = parseStream(exit.stdout);
  const frame = stream.result;
  const result = emptyResult({ ...args.route, model: null }, args.appliedOptions);
  const fail = (outcome: ModelCallResult["outcome"], value: ControlProblem): ModelCallResult => {
    result.outcome = outcome;
    result.problem = value;
    const evidence = args.failureEvidence("claude_cli_stdout", exit.code !== null);
    if (evidence) result.failureEvidence = evidence;
    return result;
  };
  if (!frame) {
    return fail(
      "unknown",
      problem(
        "provider_failed",
        `Claude Code exited without a result (${exit.signal ? `signal ${exit.signal}` : `exit ${exit.code}`}).`,
        {
          exitCode: exit.code,
          ...(exit.signal ? { exitSignal: exit.signal } : {}),
          ...(exit.stderr.trim() ? { stderr: redactSecrets(exit.stderr.trim()).slice(-500) } : {}),
          failure: { cause: "unknown", scope: "unknown", generation: "unknown" },
        },
      ),
    );
  }
  // The answering model, as the provider disclosed it. A picker alias (or a
  // `[1m]` selector) resolving to its own exact model is not a substitution.
  const observed = stream.assistantModel ?? nonBlank(stream.init?.model);
  const resolvesTo = args.aliases?.get(request.model);
  const answered =
    observed !== null &&
    (observed === resolvesTo ||
      observed === baseSelector(request.model) ||
      observed === args.aliases?.get(baseSelector(request.model)))
      ? request.model
      : observed;
  result.route = { ...args.route, model: answered };
  result.usage = claudeUsage(frame.usage);
  result.cost = claudeCost(frame.total_cost_usd, args.apiKeyRoute);

  const status = frame.api_error_status;
  if (frame.is_error === true && Number.isInteger(status) && (status as number) >= 400) {
    result.route = { ...args.route, model: null };
    return fail("failed", apiFailureProblem(frame, stream, args.nowMs));
  }
  if (frame.stop_reason === "refusal") {
    context.onContentRefusal?.();
    const text = nonBlank(frame.result);
    if (context.typedRefusals && text)
      result.message = { role: "assistant", content: [{ type: "refusal", refusal: text }] };
    return fail(
      "failed",
      problem(
        context.typedRefusals ? "provider_content_refused" : "provider_refused",
        "Claude declined the content of this request.",
        {
          stopReason: "refusal",
          failure: { cause: "content_refusal", scope: "request", generation: "unknown" },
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
        "Claude did not produce a complete reply within its turn budget; it was not retried.",
        {
          nativeSubtype: frame.subtype,
          ...(counter(frame.num_turns) !== null ? { numTurns: frame.num_turns } : {}),
          failure: { cause: "unknown", scope: "request", generation: "started" },
        },
      ),
    );
  }
  if (frame.is_error === true || frame.subtype !== "success") {
    return fail(
      "failed",
      problem("provider_failed", "Claude Code reported a failed result.", {
        ...(typeof frame.subtype === "string" ? { nativeSubtype: frame.subtype } : {}),
        ...(typeof frame.terminal_reason === "string"
          ? { terminalReason: frame.terminal_reason }
          : {}),
        failure: { cause: "unknown", scope: "unknown", generation: "unknown" },
      }),
    );
  }
  const violation = unexpectedToolUse(stream, toolReply);
  if (violation)
    return fail(
      "failed",
      problem("malformed_output", `The reply broke the transport's tool lockdown: ${violation}.`, {
        reason: "unexpected_tool_use",
        failure: { cause: "unknown", scope: "request", generation: "started" },
      }),
    );
  const truncated = frame.stop_reason === "max_tokens";
  if (!toolReply) {
    const text = typeof frame.result === "string" ? frame.result : null;
    if (text === null)
      return fail(
        "failed",
        problem("malformed_output", "Claude Code returned no text result.", {
          failure: { cause: "unknown", scope: "request", generation: "started" },
        }),
      );
    result.outcome = truncated ? "incomplete" : "completed";
    result.message = { role: "assistant", content: text };
    return result;
  }
  let structured: unknown = frame.structured_output;
  if (structured === undefined && typeof frame.result === "string") {
    try {
      structured = JSON.parse(frame.result);
    } catch {
      structured = undefined;
    }
  }
  const identity = nonBlank(frame.uuid) ?? nonBlank(frame.session_id) ?? args.responseIdentity;
  const check = checkClaudeToolReply(structured, request, identity);
  if (!check.ok)
    return fail(
      truncated ? "incomplete" : "failed",
      problem("malformed_output", `Claude's structured reply is invalid: ${check.reason}.`, {
        reason: check.reason,
        failure: { cause: "unknown", scope: "request", generation: "started" },
      }),
    );
  result.outcome = truncated ? "incomplete" : "completed";
  result.message = {
    role: "assistant",
    content: check.content,
    ...(check.toolCalls.length > 0 ? { tool_calls: check.toolCalls } : {}),
  };
  return result;
}
