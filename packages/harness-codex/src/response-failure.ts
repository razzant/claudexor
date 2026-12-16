import type {
  ControlProblem,
  ModelFailureCause,
  ModelFailureFact,
  ModelFailureGeneration,
  ModelFailureScope,
} from "@claudexor/schema";
import { codexWorkspaceUsageLimit } from "./account-resources.js";
import { responseRequestId } from "./response-diagnostics.js";

/** Upper transport bound for parsed vendor Retry-After values (1 year: preserves
 * multi-day quota resets while preventing JS timer/date overflow). Soft ordering
 * applies its own 15-minute ceiling in AccountObservationLedger. */
const MAX_RETRY_AFTER_MS = 365 * 24 * 60 * 60_000;

const QUOTA_CODES = new Set(["usage_limit_reached", "quota_exceeded", "insufficient_quota"]);
const BILLING_CODES = new Set(["billing_hard_limit_reached", "insufficient_balance"]);
const OVERFLOW_CODES = new Set(["context_length_exceeded", "string_above_max_length"]);
const CAPABILITY_CODES = new Set(["model_not_found", "model_not_supported", "model_unavailable"]);
const OVERLOAD_CODES = new Set([
  "server_is_overloaded",
  "server_overloaded",
  "overloaded_error",
  "service_unavailable_error",
]);
const SERVER_ERROR_CODES = new Set(["server_error", "request_timeout"]);
const RATE_LIMIT_CODES = new Set([
  "rate_limit_exceeded",
  "rate_limit_error",
  "resource_unavailable",
]);
const AUTH_PROBLEM_CODES = new Set([
  "auth_required",
  "auth_refresh_failed",
  "auth_revoked",
  "auth_changed",
  "auth_unavailable",
]);
const BAD_REQUEST_PROBLEM_CODES = new Set([
  "invalid_request",
  "unsupported_parameter",
  "invalid_continuation",
  "model_request_invalid",
  "model_retry_invalid",
]);

/** The native Codex API bridge distinguishes these account denials from 429 pacing. */
function codexTextAccountDenial(
  status: number | null,
  code: string | null,
  type: string | null,
  workspaceReason: string | null,
): { cause: "quota" | "billing"; vendorCode: string; workspaceReason?: string } | null {
  if (status !== 429 && status !== null) return null;
  switch (code) {
    case "api_key_spend_limit_exceeded":
    case "project_spend_limit_exceeded":
    case "organization_spend_limit_exceeded":
      return { cause: "billing", vendorCode: code };
  }
  if (
    status === 429 &&
    type === "usage_limit_reached" &&
    workspaceReason !== null &&
    codexWorkspaceUsageLimit(workspaceReason)
  )
    return { cause: "quota", vendorCode: type, workspaceReason };
  // The Codex API bridge reads the HTTP error type; terminal streams use the code.
  const usageNotIncluded = "usage_not_included";
  if ((status === 429 ? type : code) === usageNotIncluded)
    return { cause: "quota", vendorCode: usageNotIncluded };
  if (
    code === "credit_balance_exhausted" ||
    (status === 429 && code === "organization_usage_limit_exceeded")
  )
    return { cause: "quota", vendorCode: code };
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Text generation only. A delay or an ordinary quota reset does not say when
 * the independently denied usage will reopen. */
export function textAccountDenialProblem(
  status: number | null,
  value: unknown,
  headers: Headers,
  nowMs: number,
): ControlProblem | null {
  const error = asRecord(asRecord(value)?.error);
  const denial = codexTextAccountDenial(
    status,
    typeof error?.code === "string" ? error.code : null,
    typeof error?.type === "string" ? error.type : null,
    headers.get("x-codex-rate-limit-reached-type"),
  );
  if (!denial) return null;
  const billing = denial.cause === "billing";
  const requestId = responseRequestId(headers);
  const { retryAfterMs } = parseCodexRetryAfter(headers, error, nowMs);
  const rawReset = error?.resets_at;
  const reset =
    typeof rawReset === "number" && Number.isSafeInteger(rawReset) && rawReset >= 0
      ? new Date(rawReset * 1000)
      : null;
  return withFailureFact(
    {
      code: billing ? "billing_error" : "vendor_limit_rejected",
      message: billing
        ? "Codex reported a spending limit."
        : "Codex reported an account usage restriction.",
      retryable: false,
      fieldErrors: {},
      requiredActions: [],
      evidenceRefs: [],
      context: {
        ...(status !== null ? { httpStatus: status } : {}),
        ...(requestId ? { requestId } : {}),
        vendorCode: denial.vendorCode,
        ...(denial.workspaceReason ? { rateLimitReachedType: denial.workspaceReason } : {}),
        ...(reset && Number.isFinite(reset.getTime())
          ? { reportedResetsAt: reset.toISOString() }
          : {}),
        ...(retryAfterMs !== undefined ? { reportedRetryAfterMs: retryAfterMs } : {}),
      },
    },
    {
      cause: denial.cause,
      scope: "account",
      generation: status === null ? "unknown" : "not_started",
    },
  );
}

function headerFromRecord(obj: Record<string, unknown> | null, name: string): string | null {
  if (!obj) return null;
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(obj)) {
    if (k.toLowerCase() !== want) continue;
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return null;
}

function parseNonNegativeNumber(raw: string | null): number | null {
  if (!raw || !/^\d+(?:\.\d+)?$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function isHttpDateCandidate(raw: string): boolean {
  // Reject signed numbers like "-1" or "-60" that V8 Date.parse accepts as calendar dates.
  return /[a-zA-Z]/.test(raw) && !/^[+-]?\d+(?:\.\d+)?$/.test(raw);
}

function parseRetrySource(
  retryAfterMsRaw: string | null,
  retryAfterRaw: string | null,
  nowMs: number,
): { retryAfterMs?: number; retryDateIso?: string } | null {
  const ms = parseNonNegativeNumber(retryAfterMsRaw);
  if (ms !== null) {
    return { retryAfterMs: Math.min(Math.round(ms), MAX_RETRY_AFTER_MS) };
  }
  const sec = parseNonNegativeNumber(retryAfterRaw);
  if (sec !== null) {
    return { retryAfterMs: Math.min(Math.round(sec * 1000), MAX_RETRY_AFTER_MS) };
  }
  if (retryAfterRaw && isHttpDateCandidate(retryAfterRaw)) {
    const parsed = Date.parse(retryAfterRaw);
    if (Number.isFinite(parsed)) {
      return {
        retryAfterMs: Math.min(Math.max(0, Math.round(parsed - nowMs)), MAX_RETRY_AFTER_MS),
        retryDateIso: new Date(parsed).toISOString(),
      };
    }
  }
  return null;
}

/**
 * Parse Retry-After / retry-after-ms from HTTP response headers and nested SSE
 * or JSON `error.headers`, anchored once at `nowMs`.
 */
export function parseCodexRetryAfter(
  headers: Headers | undefined,
  error: Record<string, unknown> | null,
  nowMs: number,
): { retryAfterMs?: number; retryDateIso?: string } {
  const fromHttp = headers
    ? parseRetrySource(
        headers.get("retry-after-ms")?.trim() ?? null,
        headers.get("retry-after")?.trim() ?? null,
        nowMs,
      )
    : null;
  if (fromHttp) return fromHttp;
  const errorHeaders = asRecord(error?.headers);
  return (
    parseRetrySource(
      headerFromRecord(errorHeaders, "retry-after-ms"),
      headerFromRecord(errorHeaders, "retry-after"),
      nowMs,
    ) ?? {}
  );
}

/**
 * Classify a Codex failure BEFORE display redaction into the closed
 * `ModelFailureFact` vocabulary. Preserves the hidden-type boundary: a non-empty
 * unrecognized `code` is never overridden by `type`; failed-inference two-field
 * `cyber_policy` precedence lives exclusively in `contentRefusalProblem`.
 */
export function classifyCodexFailure(args: {
  status: number | null;
  codeText: string | null;
  typeText: string | null;
  problemCode: string;
  retryAfterMs?: number;
  generation?: ModelFailureGeneration;
}): ModelFailureFact {
  const { status, codeText, typeText, problemCode, retryAfterMs } = args;
  const generation: ModelFailureGeneration =
    args.generation ??
    (status !== null && status >= 400 && status < 500 ? "not_started" : "unknown");
  const effective = codeText ?? typeText;

  let cause: ModelFailureCause;
  let scope: ModelFailureScope;

  if (problemCode === "provider_content_refused" || effective === "cyber_policy") {
    return { cause: "content_refusal", scope: "request", generation: "unknown" };
  } else if (status !== null && status >= 500) {
    cause =
      status === 503 || status === 529 || (effective !== null && OVERLOAD_CODES.has(effective))
        ? "overload"
        : "server_error";
    scope = "unknown";
  } else if (
    problemCode === "subscription_window_exhausted" ||
    (effective !== null && QUOTA_CODES.has(effective))
  ) {
    cause = "quota";
    scope = "account";
  } else if (
    status === 401 ||
    effective === "invalid_token" ||
    AUTH_PROBLEM_CODES.has(problemCode)
  ) {
    cause = "auth";
    scope = "account";
  } else if (effective !== null && BILLING_CODES.has(effective)) {
    cause = "billing";
    scope = "account";
  } else if (effective !== null && OVERFLOW_CODES.has(effective)) {
    cause = "context_overflow";
    scope = "request";
  } else if (
    problemCode === "model_capability_refused" ||
    problemCode === "model_unavailable" ||
    (effective !== null && CAPABILITY_CODES.has(effective))
  ) {
    cause = "capability";
    scope = "model";
  } else if (effective !== null && OVERLOAD_CODES.has(effective)) {
    cause = "overload";
    scope = "unknown";
  } else if (effective !== null && SERVER_ERROR_CODES.has(effective)) {
    cause = "server_error";
    scope = "unknown";
  } else if (
    status === 429 ||
    problemCode === "rate_limited" ||
    (effective !== null && RATE_LIMIT_CODES.has(effective))
  ) {
    cause = "rate_limit";
    scope = "account";
  } else if (problemCode === "transport_not_delivered" || status === 408) {
    return {
      cause: "transport_not_delivered",
      scope: "unknown",
      generation: "not_started",
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  } else if (problemCode === "transport_unknown") {
    return { cause: "transport_unknown", scope: "unknown", generation: "unknown" };
  } else if (
    BAD_REQUEST_PROBLEM_CODES.has(problemCode) ||
    (status !== null && status >= 400 && status < 500 && status !== 403)
  ) {
    cause = "bad_request";
    scope = "request";
  } else {
    cause = "unknown";
    scope = "unknown";
  }

  return {
    cause,
    scope,
    generation,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

export function withFailureFact(
  problem: ControlProblem,
  failure: ModelFailureFact,
): ControlProblem {
  return {
    ...problem,
    context: {
      ...problem.context,
      failure,
    },
  };
}
