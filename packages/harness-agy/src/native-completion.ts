import type {
  HarnessEvent,
  HarnessRequestRefusal,
  RateLimitSignal,
  VendorFailureEvidence,
} from "@claudexor/schema";
import { nowIso, redactSecrets } from "@claudexor/util";
import { agyInferenceQuotaSignal } from "./quota-signal.js";
import {
  AGY_READONLY_MIN_CLI_VERSION,
  AGY_STRICT_OVER_ACCEPT_EDITS_MIN_CLI_VERSION,
} from "./vendor-cli-version.js";

const AGY_ERROR = "AGY_ERROR: ";
const PLAIN_STDERR_ERROR_RE =
  /^(?:(?:agy|jetski)\s*:\s*)?(?:error|fatal|resource_exhausted)\s*[:(]/i;
const GENERIC_RESULT_CODES = new Set(["", "ERROR", "FAILED", "UNKNOWN"]);
const GENERIC_RESULT_ERROR_RE = /^agy terminal status (?:ERROR|FAILED|unknown)$/i;
const GENERIC_STEP_ERROR_RE = /^agy reported an error step$/i;

interface TerminalStderrError {
  words: string;
  status: string | null;
  /** When the line was read live: relative resets and quota-ordering `ts` count from here. */
  observedAt: string;
}

function isUndecisiveVendorFailure(
  event: HarnessEvent,
  expectedSource: "agy_result" | "agy_step",
): boolean {
  if (event.rate_limit) return false;
  const vf = event.payload?.["vendor_failure"];
  if (vf && typeof vf === "object" && !Array.isArray(vf)) {
    const rec = vf as Record<string, unknown>;
    if (rec["source"] !== expectedSource) return false;
    if (typeof rec["message"] === "string" && rec["message"].trim()) return false;
    const code = typeof rec["code"] === "string" ? rec["code"].trim().toUpperCase() : "";
    return GENERIC_RESULT_CODES.has(code);
  }
  const text = event.error?.trim() ?? "";
  return (
    text === "" ||
    (expectedSource === "agy_result"
      ? GENERIC_RESULT_ERROR_RE.test(text)
      : GENERIC_STEP_ERROR_RE.test(text))
  );
}

function isUndecisiveTerminalError(event: HarnessEvent): boolean {
  return isUndecisiveVendorFailure(event, "agy_result");
}

function isMeaningfulStepError(event: HarnessEvent): boolean {
  return !isUndecisiveVendorFailure(event, "agy_step");
}

function withoutActionableLimit(event: HarnessEvent): HarnessEvent {
  if (!event.rate_limit) return event;
  const { rate_limit: _dropped, ...rest } = event;
  return rest;
}

function stderrErrorEvent(
  entry: TerminalStderrError,
  sessionId: string,
  rateLimit?: RateLimitSignal,
): HarnessEvent {
  const vendorFailure: VendorFailureEvidence = {
    code: entry.status,
    message: redactSecrets(entry.words.trim()).slice(0, 4000),
    source: "agy_stderr",
  };
  return {
    type: "error",
    session_id: sessionId,
    ts: entry.observedAt,
    error: redactSecrets(entry.words.trim()).slice(0, 1000),
    payload: { vendor_failure: vendorFailure },
    ...(rateLimit ? { rate_limit: rateLimit } : {}),
  };
}

/** A structured non-quota step observed AFTER the stderr quota line is the
 * later fact: the quota line was past by then (retried, or overtaken by a
 * different failure), so it is not the cause of this try's end. Both instants
 * are real observation times (a tail replay dates its line at completion). */
function supersedesStderrQuota(step: HarnessEvent, stderrQuota: HarnessEvent): boolean {
  if (step.rate_limit) return false;
  const stepAt = Date.parse(step.ts);
  const lineAt = Date.parse(stderrQuota.ts);
  return Number.isFinite(stepAt) && Number.isFinite(lineAt) && stepAt > lineAt;
}

export interface AgyTerminalSelection {
  finalError: HarnessEvent | undefined;
  missingResultError: HarnessEvent | undefined;
  sawTerminalResult: boolean;
}

/** Pure terminal-error and quota arbitration for AGY completion (#819).
 * Kept strictly separated from #818's permission-denial emission in `wrap`. */
export function selectAgyTerminalError(input: {
  sessionId: string;
  completedTs: string;
  aborted: boolean;
  signalKill: boolean;
  failed: boolean;
  hasAnswer: boolean;
  permissionDenied: boolean;
  sawTerminalResult: boolean;
  pendingTerminalError: HarnessEvent | undefined;
  pendingStepError: HarnessEvent | undefined;
  pendingEmptySuccess: HarnessEvent | undefined;
  stderrQuota: HarnessEvent | null;
  terminalStderrError: TerminalStderrError | undefined;
  agyErrorNotRetryable: boolean;
}): AgyTerminalSelection {
  const interrupted = input.aborted || input.signalKill;
  let sawTerminalResult = input.sawTerminalResult;
  let finalError: HarnessEvent | undefined;
  let missingResultError: HarnessEvent | undefined;
  const effectiveTerminalError =
    input.pendingTerminalError &&
    isUndecisiveTerminalError(input.pendingTerminalError) &&
    input.pendingStepError &&
    isMeaningfulStepError(input.pendingStepError)
      ? undefined
      : input.pendingTerminalError;

  if (effectiveTerminalError) {
    finalError = effectiveTerminalError;
    if (finalError.rate_limit) {
      if (input.stderrQuota?.rate_limit) {
        const enriched = enrichRateLimit(finalError.rate_limit, input.stderrQuota.rate_limit);
        if (enriched !== finalError.rate_limit) {
          finalError = { ...finalError, rate_limit: enriched };
        }
      }
    } else if (input.failed && input.stderrQuota && isUndecisiveTerminalError(finalError)) {
      finalError = {
        ...finalError,
        ts: input.stderrQuota.ts,
        error: input.stderrQuota.error,
        rate_limit: input.stderrQuota.rate_limit,
        payload: {
          ...finalError.payload,
          vendor_failure: input.stderrQuota.payload?.["vendor_failure"],
        },
      };
    }
  } else if (input.pendingStepError) {
    const stepError = input.pendingStepError;
    const stderrNonQuota =
      !interrupted &&
      input.stderrQuota === null &&
      (input.terminalStderrError !== undefined || input.agyErrorNotRetryable);
    sawTerminalResult = true;
    if (interrupted) {
      // Interruption prevented terminal confirmation: preserve the diagnostic
      // without publishing an actionable rate-limit cooldown.
      finalError = withoutActionableLimit(stepError);
    } else if (
      input.failed &&
      input.stderrQuota &&
      !supersedesStderrQuota(stepError, input.stderrQuota)
    ) {
      // The final vendor record decides scope and reset; the earlier step
      // only fills a missing reset of the same scope.
      finalError = input.stderrQuota;
      if (stepError.rate_limit && input.stderrQuota.rate_limit) {
        const enriched = enrichRateLimit(input.stderrQuota.rate_limit, stepError.rate_limit);
        if (enriched !== input.stderrQuota.rate_limit) {
          finalError = { ...input.stderrQuota, rate_limit: enriched };
        }
      }
    } else if (stderrNonQuota) {
      if (input.terminalStderrError) {
        finalError = stderrErrorEvent(input.terminalStderrError, input.sessionId);
      }
    } else {
      finalError = stepError;
      if (stepError.rate_limit && input.stderrQuota?.rate_limit) {
        const enriched = enrichRateLimit(stepError.rate_limit, input.stderrQuota.rate_limit);
        if (enriched !== stepError.rate_limit) {
          finalError = { ...stepError, rate_limit: enriched };
        }
      }
    }
  } else if (input.pendingEmptySuccess) {
    // The placeholder only says no answer came; a classified quota record says why.
    finalError = input.failed && input.stderrQuota ? input.stderrQuota : input.pendingEmptySuccess;
    sawTerminalResult = true;
  } else if (
    !sawTerminalResult &&
    !input.aborted &&
    !(input.permissionDenied && !input.hasAnswer)
  ) {
    missingResultError = {
      type: "error",
      session_id: input.sessionId,
      ts: input.completedTs,
      error:
        "agy ended without its terminal result (no typed final or vendor status); any streamed text is retained evidence only, and the cause is unknown",
    };
  }

  return { finalError, missingResultError, sawTerminalResult };
}

/** The vendor's machine record of a headless turn that failed (one stderr line
 * `AGY_ERROR: {json}`, printed before agy exits 3): the record when the rest of
 * a line with the marker is a JSON object, `null` when it is not (that record
 * is unreadable), `undefined` for a line without the marker. */
function agyErrorRecord(line: string): Record<string, unknown> | null | undefined {
  if (!line.startsWith(AGY_ERROR)) return undefined;
  try {
    const value: unknown = JSON.parse(line.slice(AGY_ERROR.length));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function quotaScopeKind(signal: RateLimitSignal): "third_party" | "individual" {
  return (signal.applies_to_models?.length ?? 0) > 0 ||
    (signal.applies_to_model_prefixes?.length ?? 0) > 0
    ? "third_party"
    : "individual";
}

function enrichRateLimit(base: RateLimitSignal, extra: RateLimitSignal): RateLimitSignal {
  if (
    base.resets_at !== null ||
    extra.resets_at === null ||
    quotaScopeKind(base) !== quotaScopeKind(extra)
  ) {
    return base;
  }
  const { reopening: _reopening, ...rest } = base;
  return {
    ...rest,
    resets_at: extra.resets_at,
    retry_delay_ms: extra.retry_delay_ms,
  };
}

function vendorFailureSource(event: HarnessEvent | undefined): string | null {
  const vf = event?.payload?.["vendor_failure"];
  return vf &&
    typeof vf === "object" &&
    !Array.isArray(vf) &&
    typeof (vf as Record<string, unknown>)["source"] === "string"
    ? ((vf as Record<string, unknown>)["source"] as string)
    : null;
}

/** The vendor's headless diagnostic, observed independently of model stdout.
 * Keep only the native permission fact, before the diagnostic tail can evict it,
 * the last `AGY_ERROR` record, and the last terminal stderr error line (read
 * live, then again from the replayed tail, where the last marker line is the
 * same one or absent). Generic empty output, non-error warnings and
 * permission-looking model prose are not evidence.
 *
 * The same wrap reconciles the try's terminal failure records once on the run
 * loop's ONE `completed`, draining every pending slot before it. The terminal
 * record (result error, else the final stderr record) decides the quota scope
 * and reset; an earlier quota step only fills a missing reset of the same scope.
 * An independent non-quota terminal error supersedes an earlier step error, an
 * empty-success placeholder yields to a classified quota record, the vendor
 * failure rides `completed` (including classified stderr-only non-zero exits),
 * and a stream that ended without its terminal `result` frame and without an
 * error is an honest failure rather than a typed final or empty success. A
 * relative stderr reset counts from when the line was read live. A non-quota
 * voiced failure whose last `AGY_ERROR` record says exactly `retryable: false`
 * emits `vendor_not_retryable` so the engine neither retries, continues nor
 * rotates it; a confirmed terminal inference-quota limit takes precedence. */
export function createAgyNativeCompletion() {
  let permission: string | undefined;
  let agyError: Record<string, unknown> | undefined;
  let terminalStderrError: TerminalStderrError | undefined;
  let settingsRejected = false;
  /** Last meaningful terminal stderr line and when it was read, so replaying
   * the bounded tail does not re-date that entry to completion time. */
  let lastStderrTiming: { key: string; at: string } | undefined;
  /** Live (`replayAt` unset) or the tail replayed at completion (`replayAt` = its time
   * when the line was not read live). */
  const observe = (text: string, replayAt?: string): void => {
    const now = nowIso();
    permission ??=
      /^jetski: no output produced — a tool required the "([a-z_]+)" permission that headless mode cannot prompt for, so it was auto-denied\./m.exec(
        text,
      )?.[1];
    // A CLI without `--settings` rejects it while parsing arguments, before any
    // model or account access: official 1.1.13, 1.3.4 and 1.4.9 print exactly
    // this line, then usage text that evicts it from the exit detail. Another
    // wording keeps the run loop's generic exit error.
    settingsRejected ||= /^flags? provided but not defined: --?settings\b/m.test(text);
    // The last terminal error line decides (`AGY_ERROR` or plain error/fatal
    // line); an unreadable `AGY_ERROR` clears both verdicts, and warnings or
    // unrelated lines never set or overwrite the terminal error.
    const live = replayAt === undefined;
    let nextTiming = lastStderrTiming;
    const readAt = (key: string): string => {
      const normalized = key.trim();
      const at = live ? now : lastStderrTiming?.key === normalized ? lastStderrTiming.at : replayAt;
      nextTiming = { key: normalized, at };
      return at;
    };
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trimEnd();
      const record = agyErrorRecord(line);
      if (record !== undefined) {
        agyError = record ?? undefined;
        const shortError =
          typeof record?.["short_error"] === "string" && record["short_error"].trim()
            ? record["short_error"]
            : undefined;
        const status = record?.["status"];
        if (shortError) {
          terminalStderrError = {
            words: shortError,
            status: typeof status === "string" && status && status.length <= 128 ? status : null,
            observedAt: readAt(line),
          };
        } else {
          terminalStderrError = undefined;
          nextTiming = undefined;
        }
        continue;
      }
      const trimmed = line.trim();
      if (PLAIN_STDERR_ERROR_RE.test(trimmed)) {
        terminalStderrError = { words: trimmed, status: null, observedAt: readAt(trimmed) };
      }
    }
    lastStderrTiming = nextTiming;
  };
  const observeStderr = (text: string): void => observe(text);
  const denial = (denied: string, hasAnswer: boolean, at: HarnessEvent): HarnessEvent => ({
    type: hasAnswer ? "status" : "error",
    session_id: at.session_id,
    ts: at.ts,
    ...(hasAnswer
      ? {
          text: `agy headless tool permission refused: ${denied}; retained answer is not proof of that tool's success`,
        }
      : { error: `agy headless tool permission refused: ${denied}` }),
    permission_denial: { permission: denied, source: "agy_native_stderr" },
    payload: { code: "permission_denied" },
  });
  const stderrQuotaEvent = (sessionId: string): HarnessEvent | null => {
    if (!terminalStderrError) return null;
    const rateLimit = agyInferenceQuotaSignal(
      terminalStderrError.words,
      terminalStderrError.observedAt,
    );
    if (!rateLimit) return null;
    return stderrErrorEvent(terminalStderrError, sessionId, rateLimit);
  };
  async function* wrap(stream: AsyncIterable<HarnessEvent>): AsyncGenerator<HarnessEvent> {
    let hasAnswer = false;
    let sawTerminalResult = false;
    let pendingStepError: HarnessEvent | undefined;
    let pendingTerminalError: HarnessEvent | undefined;
    let pendingEmptySuccess: HarnessEvent | undefined;
    for await (const event of stream) {
      if (event.type === "message" && event.final === true && event.text?.trim()) hasAnswer = true;
      if (event.type === "message" && event.final === true) {
        sawTerminalResult = true;
        pendingStepError = undefined;
        pendingTerminalError = undefined;
        pendingEmptySuccess = undefined;
      }
      if (event.type === "error") {
        if (event.payload?.["code"] === "agy_empty_success") {
          pendingEmptySuccess = event;
          continue;
        }
        if (vendorFailureSource(event) === "agy_step") {
          if (pendingStepError?.rate_limit && event.rate_limit) {
            const enriched = enrichRateLimit(event.rate_limit, pendingStepError.rate_limit);
            pendingStepError =
              enriched === event.rate_limit ? event : { ...event, rate_limit: enriched };
          } else {
            pendingStepError = event;
          }
          continue;
        }
        if (
          isUndecisiveTerminalError(event) &&
          ((pendingStepError && isMeaningfulStepError(pendingStepError)) ||
            (pendingTerminalError && !isUndecisiveTerminalError(pendingTerminalError)))
        ) {
          pendingEmptySuccess = undefined;
          sawTerminalResult = true;
          continue;
        }
        if (pendingTerminalError) yield pendingTerminalError;
        let nextError = event;
        if (nextError.rate_limit && pendingStepError?.rate_limit) {
          const enriched = enrichRateLimit(nextError.rate_limit, pendingStepError.rate_limit);
          if (enriched !== nextError.rate_limit) nextError = { ...nextError, rate_limit: enriched };
        }
        pendingStepError = undefined;
        pendingEmptySuccess = undefined;
        pendingTerminalError = nextError;
        sawTerminalResult = true;
        continue;
      }
      if (event.type === "completed") {
        // Retained normalized recordings can replay the historical diagnostic.
        const tail = event.payload?.["stderr_tail"];
        if (typeof tail === "string") observe(tail, event.ts);
        if (permission) {
          if (!hasAnswer) pendingEmptySuccess = undefined;
          yield denial(permission, hasAnswer, event);
        }
        const aborted = event.aborted === true || event.payload?.["aborted"] === true;
        const signalKill = Boolean(event.payload?.["exit_signal"]);
        const nonZeroExit =
          typeof event.payload?.["exit_code"] === "number" && event.payload["exit_code"] !== 0;
        const voiced = event.payload?.["harness_reported_error"] === true;
        const recoveredStep =
          hasAnswer && !pendingTerminalError && !pendingStepError && !pendingEmptySuccess;
        const failed = !aborted && !signalKill && voiced && !recoveredStep;
        const stderrQuota = !aborted && !signalKill ? stderrQuotaEvent(event.session_id) : null;

        const selected = selectAgyTerminalError({
          sessionId: event.session_id,
          completedTs: event.ts,
          aborted,
          signalKill,
          failed,
          hasAnswer,
          permissionDenied: Boolean(permission),
          sawTerminalResult,
          pendingTerminalError,
          pendingStepError,
          pendingEmptySuccess,
          stderrQuota,
          terminalStderrError,
          agyErrorNotRetryable: agyError?.["retryable"] === false,
        });
        sawTerminalResult = selected.sawTerminalResult;
        const { finalError, missingResultError } = selected;

        // No pending slot outlives `completed`.
        pendingStepError = pendingTerminalError = pendingEmptySuccess = undefined;
        if (missingResultError) yield missingResultError;
        if (finalError) yield finalError;

        const finalIsQuota = Boolean(finalError?.rate_limit);
        const agyErrorWords =
          typeof agyError?.["short_error"] === "string" ? agyError["short_error"] : "";
        const agyErrorIsQuota = Boolean(agyInferenceQuotaSignal(agyErrorWords, event.ts));
        if (failed && !finalIsQuota && !agyErrorIsQuota && agyError?.["retryable"] === false) {
          const id = agyError["error_id"];
          const refusal: HarnessRequestRefusal = {
            kind: "vendor_not_retryable",
            source: "agy_stderr",
            error_id: typeof id === "string" && id && id.length <= 128 ? id : null,
          };
          yield {
            type: "error",
            session_id: event.session_id,
            ts: event.ts,
            error: `agy marked the failed request not retryable${agyErrorWords.trim() ? `: ${redactSecrets(agyErrorWords.trim()).slice(0, 1000)}` : ""}`,
            request_refusal: refusal,
          };
        }

        const finalVendorFailure = finalError?.payload?.["vendor_failure"];
        const finalVendorSource = vendorFailureSource(finalError);
        const attachVendor =
          !aborted &&
          !signalKill &&
          finalVendorFailure !== undefined &&
          (voiced || (nonZeroExit && finalVendorSource === "agy_stderr"));
        if (attachVendor) {
          yield {
            ...event,
            payload: {
              ...event.payload,
              ...(voiced ? {} : { harness_reported_error: true }),
              vendor_failure: finalVendorFailure,
            },
          };
        } else if (recoveredStep && voiced && event.payload) {
          const { harness_reported_error: _cleared, ...restPayload } = event.payload;
          yield { ...event, payload: restPayload };
        } else {
          yield event;
        }
        continue;
      }
      yield event;
    }
    // A stream that ended without `completed` still names its failure once;
    // an unconfirmed provisional step keeps its diagnostic without publishing
    // an actionable rate-limit cooldown.
    if (pendingTerminalError) yield pendingTerminalError;
    else if (pendingStepError) yield withoutActionableLimit(pendingStepError);
    else if (pendingEmptySuccess)
      yield permission && !hasAnswer
        ? denial(permission, false, pendingEmptySuccess)
        : pendingEmptySuccess;
  }
  /** The run loop's translation of a stderr-only nonzero exit. */
  const parseStderrFailure = (tail: string, sessionId: string): HarnessEvent | null => {
    observe(tail, nowIso());
    if (settingsRejected) {
      return {
        type: "error",
        session_id: sessionId,
        ts: nowIso(),
        error: `agy rejected --settings before starting: readonly runs need agy ${AGY_READONLY_MIN_CLI_VERSION} or newer for session-only settings, and workspace_write runs send them only to an agy observed as ${AGY_STRICT_OVER_ACCEPT_EDITS_MIN_CLI_VERSION} or newer; update agy. Full runs do not need it.`,
        payload: { code: "agy_session_settings_unsupported" },
      };
    }
    return stderrQuotaEvent(sessionId);
  };
  return { observeStderr, parseStderrFailure, wrap };
}
