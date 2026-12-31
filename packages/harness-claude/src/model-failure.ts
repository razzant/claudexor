import type { ControlProblem, HarnessEvent } from "@claudexor/schema";
import { claudeRateLimitEvents, isClaudeRateLimitRefusal } from "./context-signals.js";
import { isSuccessResultFrame } from "./interactive.js";
import {
  claudeUsage,
  nonBlank,
  record,
  type Generation,
  type ParsedStream,
} from "./model-frames.js";
import { ClaudeModelError } from "./model-refusal.js";
import {
  claudeApiRetryEvents,
  claudeBillingEvents,
  claudeEntitlementEvents,
  isClaudeEntitlementDenial,
} from "./retry-signals.js";
import {
  CLAUDE_SUBSCRIPTION_DENIED_CODE,
  CLAUDE_VERIFICATION_REQUIRED_CODE,
  CLAUDE_VERSION_TOO_OLD_CODE,
} from "./vendor-failure.js";

/**
 * The typed failures of one finished `claude -p` model step, read from what
 * the native session route already types: the result's API status and code,
 * the rate-limit frames and the org-disabled denial of a failed result or of
 * its retried requests. Pure.
 */

export function problem(
  code: string,
  message: string,
  context: Record<string, unknown> = {},
  retryable = false,
): ControlProblem {
  return new ClaudeModelError(code, message, context, retryable).problem;
}

const SESSION = "model-operation";

/** The window a refusal event spent (account-wide "" or one family's); null
 * for a measurement. */
const refusalScope = (event: HarnessEvent) =>
  event.rate_limit ? String(event.rate_limit.constraint_id ?? "") : null;
const refusalResetMs = (event: HarnessEvent) =>
  event.rate_limit?.resets_at ? Date.parse(event.rate_limit.resets_at) : -Infinity;

/** The launch's rate-limit frames as the native session route reads them
 * (context-signals.ts), each timed when the capture received it, else at the
 * launch's end. Every measurement stays. Of one window's refusals only the
 * latest named reset stays, as quotaProblem reads them: the cooldown owner
 * keeps a window's newest refusal, and a later frame with an earlier reset
 * must not shorten the pause. The host stamps its own credential binding on
 * them. */
export function claudeRateLimitObservations(stream: ParsedStream, nowMs: number): HarnessEvent[] {
  const events = stream.rateLimits.flatMap((info, index) =>
    claudeRateLimitEvents(
      { type: "rate_limit_event", rate_limit_info: info },
      SESSION,
      new Date(stream.rateLimitTimes[index] ?? nowMs).toISOString(),
    ),
  );
  const ts = new Date(nowMs).toISOString();
  for (const frame of stream.results) events.push(...claudeBillingEvents(frame, SESSION, ts));
  if (stream.apiRetries.includes("billing_error"))
    events.push(...claudeApiRetryEvents({ error: "billing_error" }, SESSION, ts));
  const longest = new Map<string, HarnessEvent>();
  for (const event of events) {
    const scope = refusalScope(event);
    if (scope === null) continue;
    const kept = longest.get(scope);
    if (!kept || refusalResetMs(event) > refusalResetMs(kept)) longest.set(scope, event);
  }
  return events.filter((event) => {
    const scope = refusalScope(event);
    return scope === null || longest.get(scope) === event;
  });
}

/** A rate-limit window the CLI reported as refusing (`rejected`, `blocked`). */
const refusingWindow = (info: Record<string, unknown>) =>
  isClaudeRateLimitRefusal({ type: "rate_limit_event", rate_limit_info: info });

/** One refused window as the native session route records it
 * (context-signals.ts): the vendor's name for it, its reset when reported and
 * the model family it binds (a weekly Opus window refuses Opus, never Sonnet). */
interface RefusedWindow {
  vendorCode?: string;
  resetsAt?: string;
  quotaScope?: Record<string, unknown>;
}

const resetMs = (window: RefusedWindow) =>
  window.resetsAt === undefined ? -Infinity : Date.parse(window.resetsAt);
/** The longer of two reports: a named reset over none, else the later one. */
const later = (a: RefusedWindow, b: RefusedWindow) => (resetMs(b) > resetMs(a) ? b : a);
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Every window the launch reported refusing proves a spent quota. Reports of
 * one window (account-wide, or one family's) keep its latest named reset, so
 * no window is lost to the order the CLI's requests met them. The problem
 * names the window this request waits for longest; `quotaWindows` lists each
 * when there are several. */
function quotaProblem(
  stream: ParsedStream,
  base: Record<string, unknown>,
  generation: Generation,
  nowMs: number,
): ControlProblem {
  const refusing = stream.rateLimits.filter(refusingWindow);
  if (refusing.length === 0)
    return problem(
      "rate_limited",
      "Claude rate-limited this request.",
      { ...base, failure: { cause: "rate_limit", scope: "account", generation } },
      true,
    );
  const windows = new Map<string, RefusedWindow>();
  const constraints = new Map<string, unknown>();
  const reports = refusing.map((info) => {
    const events = claudeRateLimitEvents(
      { type: "rate_limit_event", rate_limit_info: info },
      SESSION,
      new Date(nowMs).toISOString(),
    );
    for (const constraint of events.flatMap((event) => event.quota?.constraints ?? []))
      constraints.set(JSON.stringify(constraint), constraint);
    const limit = events.find((event) => event.rate_limit)?.rate_limit;
    const window: RefusedWindow = {
      ...(typeof info.rateLimitType === "string" ? { vendorCode: info.rateLimitType } : {}),
      ...(limit?.resets_at ? { resetsAt: limit.resets_at } : {}),
      // The window's own scope, as the native session route records it.
      ...(limit?.constraint_id !== undefined
        ? {
            quotaScope: {
              constraint_id: limit.constraint_id,
              ...(limit.applies_to_models ? { applies_to_models: limit.applies_to_models } : {}),
              ...(limit.applies_to_model_prefixes
                ? { applies_to_model_prefixes: limit.applies_to_model_prefixes }
                : {}),
            },
          }
        : {}),
    };
    return window;
  });
  // Ordered by name, so equal resets resolve the same way in any frame order.
  reports.sort((a, b) => byName(a.vendorCode ?? "", b.vendorCode ?? ""));
  for (const window of reports) {
    const id = String(window.quotaScope?.constraint_id ?? "");
    const kept = windows.get(id);
    windows.set(id, kept ? later(kept, window) : window);
  }
  // Account-wide first: on equal resets it binds every model.
  const each = [...windows.entries()].sort(([a], [b]) => byName(a, b)).map(([, w]) => w);
  return problem("subscription_window_exhausted", "The Claude account's usage limit is reached.", {
    ...base,
    ...each.reduce(later),
    ...(each.length > 1 ? { quotaWindows: each } : {}),
    ...(constraints.size > 0 ? { quotaConstraints: [...constraints.values()] } : {}),
    failure: { cause: "quota", scope: "account", generation },
  });
}

/** The exact API codes of an account-wide subscription denial
 * (vendor-failure.ts), and the error category the credential observer reads. */
const ENTITLEMENT_DENIALS = new Map<string, "oauth_org_not_allowed" | "verification_required">([
  [CLAUDE_SUBSCRIPTION_DENIED_CODE, "oauth_org_not_allowed"],
  [CLAUDE_VERIFICATION_REQUIRED_CODE, "verification_required"],
]);

/** The conversation was refused by its size. `prompt_too_long` is the
 * provider's refusal. `blocking_limit` is Claude Code's own check, made before
 * it sends the next request; that name alone says only that a limit blocked
 * the turn, and the vendor's typed `api_error` says it was the prompt. */
const isSizeRefusal = (frame: Record<string, unknown>): boolean =>
  frame.terminal_reason === "prompt_too_long" ||
  (frame.terminal_reason === "blocking_limit" && frame.api_error === "prompt_too_long");

/** Whether the CLI's own size check shows that the launch sent nothing before
 * it. An earlier request can go unreported: a structured reply's correction, an
 * attempt that broke mid-stream and was sent again, a summary of the CLI's own.
 * The result's account must therefore say zero itself, count by count, and name
 * no model; a missing or malformed count proves nothing. */
function sentNothingBefore(frame: Record<string, unknown>): boolean {
  const usage = claudeUsage(frame.usage);
  const models = record(frame.modelUsage);
  return (
    // A sum of the uncached, read and written input: null unless all are stated.
    usage.input_tokens === 0 &&
    usage.output_tokens === 0 &&
    models !== null &&
    Object.keys(models).length === 0
  );
}

/** Native `api_error_status` / `api_error_code`, a refusing window, a
 * size refusal or the org-disabled denial the native route types on a failed
 * result (retry-signals.ts) decide; other result text never does. */
export function apiFailureProblem(
  frame: Record<string, unknown>,
  stream: ParsedStream,
  generation: Generation,
  nowMs: number,
): ControlProblem | null {
  const status = Number.isInteger(frame.api_error_status) ? (frame.api_error_status as number) : 0;
  const vendorCode = nonBlank(frame.api_error_code);
  const base = { ...(status ? { httpStatus: status } : {}), ...(vendorCode ? { vendorCode } : {}) };
  if (status === 429 || stream.rateLimits.some(refusingWindow))
    return quotaProblem(stream, base, generation, nowMs);
  if (isSizeRefusal(frame)) {
    const local = frame.terminal_reason === "blocking_limit";
    return problem("context_overflow", "The conversation exceeds the model's context window.", {
      ...base,
      terminalReason: frame.terminal_reason,
      failure: {
        cause: "context_overflow",
        scope: "request",
        generation:
          local && generation === "not_started" && !sentNothingBefore(frame)
            ? "unknown"
            : generation,
      },
    });
  }
  // A body the API refused by size, not a context window the model measured.
  if (status === 413)
    return problem("request_too_large", "Claude rejected the request as too large (HTTP 413).", {
      ...base,
      failure: { cause: "bad_request", scope: "request", generation },
    });
  if (vendorCode === CLAUDE_VERSION_TOO_OLD_CODE) {
    // The installed client is the fault, for every account: update it.
    const installedVersion = nonBlank(stream.inits[0]?.claude_code_version);
    return problem(
      "vendor_cli_too_old",
      "The installed Claude Code is too old for the requested model; update Claude Code.",
      {
        ...base,
        ...(installedVersion ? { installedVersion } : {}),
        failure: { cause: "bad_request", scope: "request", generation },
      },
    );
  }
  if (status === 401)
    return problem("auth_required", "Claude rejected the account's credentials (HTTP 401).", {
      ...base,
      failure: { cause: "auth", scope: "account", generation },
    });
  // The exact code, or the org-disabled denial a failed result carries with no
  // code or status in the recorded shape, or the exact category a retried
  // request carried (retry-signals.ts): every model of this login is refused.
  const ts = new Date(nowMs).toISOString();
  const denied = [
    ...claudeEntitlementEvents(frame.result, isSuccessResultFrame(frame), SESSION, ts),
    ...stream.apiRetries.flatMap((error) => claudeApiRetryEvents({ error }, SESSION, ts)),
  ].filter(isClaudeEntitlementDenial);
  const entitlementDenial =
    (vendorCode ? ENTITLEMENT_DENIALS.get(vendorCode) : undefined) ??
    (denied.length > 0 ? "oauth_org_not_allowed" : undefined);
  if (status === 403 || entitlementDenial)
    return problem(
      "provider_refused",
      status === 403
        ? "Claude refused this account (HTTP 403)."
        : "Claude refused this account's subscription access.",
      {
        ...base,
        ...(entitlementDenial ? { entitlementDenial } : {}),
        failure: { cause: "auth", scope: "account", generation },
      },
    );
  // Only the vendor's typed code says the model is absent. A bare 404 names no
  // cause: an unclassified refusal for the host (model-capability-outcome.ts).
  if (status === 404 && vendorCode === "model_not_found")
    return problem(
      "model_unavailable",
      "Claude does not serve the requested model to this account.",
      { ...base, failure: { cause: "capability", scope: "model", generation } },
    );
  if (status === 404)
    return problem(
      "provider_refused",
      "Claude refused the request (HTTP 404) with no typed cause.",
      { ...base, failure: { cause: "unknown", scope: "unknown", generation } },
    );
  if (status >= 500)
    return problem(
      "provider_failed",
      `Claude failed to serve the request (HTTP ${status}).`,
      {
        ...base,
        failure: {
          cause: status === 529 ? "overload" : "server_error",
          scope: "provider",
          generation: generation === "not_started" ? "unknown" : generation,
        },
      },
      true,
    );
  if (status >= 400)
    return problem("invalid_request", `Claude rejected the request (HTTP ${status}).`, {
      ...base,
      failure: { cause: "bad_request", scope: "request", generation },
    });
  return null;
}

/** Only after refusals, capture integrity and turn limits have been settled.
 * A CLI transport symptom says nothing about the delivery of earlier attempts
 * or this one, even if the launch reports zero tokens and no retries. */
export function failedResultProblem(
  frame: Record<string, unknown>,
  connectionCode: string | null,
  generation: "started" | "unknown",
  cancelled: boolean,
): ControlProblem {
  const apiError =
    !cancelled &&
    frame.is_error === true &&
    frame.terminal_reason === "api_error" &&
    frame.api_error_status == null &&
    (frame.api_error === "connection_failed" || frame.api_error === "no_response")
      ? frame.api_error
      : null;
  const context = {
    ...(typeof frame.subtype === "string" ? { nativeSubtype: frame.subtype } : {}),
    ...(typeof frame.terminal_reason === "string" ? { terminalReason: frame.terminal_reason } : {}),
    failure: { cause: apiError ? "transport_unknown" : "unknown", scope: "unknown", generation },
  };
  if (cancelled)
    return problem(
      "cancelled",
      "The Claude model call was cancelled; Claude Code reported a failed result.",
      context,
    );
  if (!apiError)
    return problem("provider_failed", "Claude Code reported a failed result.", context);
  return problem(
    "transport_unknown",
    apiError === "connection_failed"
      ? "Claude Code reported a connection failure."
      : "Claude Code received no response from the API.",
    { ...context, apiError, ...(connectionCode ? { errorCode: connectionCode } : {}) },
  );
}
