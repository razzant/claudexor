import type { HarnessEvent, HarnessRequestRefusal } from "@claudexor/schema";
import { normalizeRetryDelayMs, redactSecrets } from "@claudexor/util";
import { providerHttpMessage, type ChatResult } from "./parse.js";
import {
  isTerminalProviderCompletion,
  providerCompletionErrorEvent,
  redactAndBound,
} from "./providerError.js";

/**
 * Every failed outcome of the chat POST and whether the engine may send it
 * again, decided by how far the request got and by which signal ended it, not
 * by the shape of the error alone.
 *
 * Until the body is handed to `fetch` nothing reached the provider: ordinary
 * retry rules hold, and a body that cannot be built at all is a local failure
 * a retry would only repeat. After that, a text request stays cheap to repeat,
 * as do a 429 and a connection that never opened. A request carrying native
 * media (video, audio, PDF) may already have been processed and billed when it
 * timed out, was cancelled by the engine, dropped, came back unreadable, without
 * a choice or with one that holds no message, met a gateway timeout or server error, or answered a
 * provider error inside HTTP 200: it fails `delivery_unknown` (a typed
 * `request_refusal`, which stops retries and account rotation) and keeps its
 * diagnostics and usage. A Stop or deadline still ends the run as such: the
 * engine ignores events drained after its own stop.
 */
type FailureFields = Pick<HarnessEvent, "error" | "request_refusal" | "rate_limit" | "transient">;
type UnknownReason = Extract<HarnessRequestRefusal, { kind: "delivery_unknown" }>["reason"];
/** How far the POST got: not begun, its body being built, sent, or answered. */
export type PostStage = "no" | "serializing" | "sent" | "answered";

const TRANSIENT_STATUS = new Set([408, 502, 503, 504]);

/** Connection failures that end a POST before any byte reached the provider. */
const NOT_CONNECTED_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function deliveryUnknown(
  instanceId: string,
  cause: string,
  reason: UnknownReason,
  httpStatus?: number,
): FailureFields {
  return {
    error: `${instanceId}: the POST with native media was attempted and may have reached the provider, but no usable answer came back (${cause}); the provider may have processed and billed it, so it is not re-sent automatically`,
    request_refusal: {
      kind: "delivery_unknown",
      source: "raw_api_post",
      reason,
      ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    },
  };
}

/**
 * A non-OK HTTP answer to the POST. Its body stays as redacted, bounded evidence;
 * a 429 keeps the native reset its Retry-After names.
 */
export async function httpFailure(
  instanceId: string,
  res: Response,
  carriesMedia: boolean,
  key: string,
): Promise<FailureFields & Pick<HarnessEvent, "payload">> {
  const status = res.status;
  const body = await res.text().catch(() => "");
  const retryAfter = res.headers.get("retry-after");
  const resetsAt = retryAfter ? resetsAtFromRetryAfter(retryAfter) : null;
  const retryDelayMs = normalizeRetryDelayMs(
    retryAfter && Number.isFinite(Number(retryAfter)) ? Number(retryAfter) * 1000 : null,
  );
  const payload =
    status === 429
      ? { resets_at: resetsAt }
      : { body: redactAndBound(body.replaceAll(key, "[REDACTED]")).value };
  // Expose the first redirect/misdirection along with ambiguous upstream failures.
  if (
    carriesMedia &&
    ((status >= 300 && status < 400) || status === 408 || status === 421 || status >= 500)
  )
    return { ...deliveryUnknown(instanceId, `HTTP ${status}`, "http_status", status), payload };
  const providerReason = providerHttpMessage(body)?.replaceAll(key, "[REDACTED]");
  const reason =
    providerReason &&
    redactAndBound(providerReason.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")).value;
  return {
    error: `${instanceId} HTTP ${status}${reason ? `: ${reason}` : ""}`,
    // A 429 is a TYPED rate-limit signal (cooldown/fallback governance
    // reads ev.rate_limit, never prose), with the native reset when known.
    ...(status === 429
      ? { rate_limit: { resets_at: resetsAt, retry_delay_ms: retryDelayMs } }
      : {}),
    ...(status === 429 || TRANSIENT_STATUS.has(status)
      ? {
          transient: {
            kind: status === 408 ? "timeout" : "service_unavailable",
            retry_delay_ms: retryDelayMs,
          },
        }
      : {}),
    payload,
  };
}

function resetsAtFromRetryAfter(header: string): string | null {
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0)
    return new Date(Date.now() + seconds * 1000).toISOString();
  const date = new Date(header);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const NO_ANSWER: Record<NonNullable<ChatResult["unusable_choice"]>, string> = {
  no_choice: "the HTTP 200 answer carried no choice",
  no_message: "the HTTP 200 answer's first choice carried no message",
  unreadable_content: "the HTTP 200 answer's first message carried no readable text content",
};

/**
 * An HTTP 200 that is no usable answer: a provider error in the body, no choice
 * at all, or a first choice without readable text (its finish reason stays as
 * evidence). An explicit empty text is not a malformed reply.
 */
export function answeredFailure(
  instanceId: string,
  sessionId: string,
  ts: string,
  result: ChatResult,
  carriesMedia: boolean,
): HarnessEvent | null {
  if (isTerminalProviderCompletion(result)) {
    const event = providerCompletionErrorEvent(instanceId, sessionId, ts, result);
    if (!carriesMedia) return event;
    const { transient: _transient, rate_limit: _rateLimit, ...diagnostics } = event;
    const cause = "the provider answered with an error inside HTTP 200";
    return { ...diagnostics, ...deliveryUnknown(instanceId, cause, "provider_error") };
  }
  if (!result.unusable_choice) return null;
  const cause = NO_ANSWER[result.unusable_choice];
  const finishReason = result.finish_reason;
  return {
    type: "error",
    session_id: sessionId,
    ts,
    ...(finishReason !== null
      ? { payload: { finish_reason: redactAndBound(finishReason).value } }
      : {}),
    ...(carriesMedia
      ? deliveryUnknown(instanceId, cause, "unreadable_response")
      : {
          error: `${instanceId}: ${cause}`,
          transient: { kind: "service_unavailable", retry_delay_ms: null },
        }),
  };
}

/**
 * A thrown failure. `aborted` says which signal ended the POST: this adapter's
 * own timeout, or the caller's (Stop, deadline, the inactivity watchdog), whose
 * reason may be any value, a plain string included.
 */
export function thrownFailure(
  instanceId: string,
  err: unknown,
  posted: PostStage,
  carriesMedia: boolean,
  aborted: { timedOut: boolean; byCaller: boolean },
): FailureFields {
  const message = redactSecrets(err instanceof Error ? err.message : String(err));
  // The body never left, and a retry would build the same body again.
  if (posted === "serializing")
    return {
      error: `${instanceId}: the request body could not be built (${message}); nothing was sent; send fewer or smaller files`,
    };
  const timeout = aborted.timedOut || (err instanceof DOMException && err.name === "TimeoutError");
  if (carriesMedia && posted !== "no") {
    if (timeout) return deliveryUnknown(instanceId, message, "timeout");
    if (aborted.byCaller) return deliveryUnknown(instanceId, message, "aborted");
    if (posted === "answered") return deliveryUnknown(instanceId, message, "unreadable_response");
    const cause = err instanceof Error ? (err.cause as { code?: unknown } | undefined) : undefined;
    const notConnected = typeof cause?.code === "string" && NOT_CONNECTED_CODES.has(cause.code);
    if (!notConnected) return deliveryUnknown(instanceId, message, "network");
  }
  return {
    error: message,
    transient: { kind: timeout ? "timeout" : "network", retry_delay_ms: null },
  };
}
