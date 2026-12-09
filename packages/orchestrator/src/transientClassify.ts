/**
 * Typed harness-failure taxonomy (GH #31): the SINGLE place that classifies an
 * adapter/stream failure at the adapter→orchestrator boundary into a
 * `HarnessFailureCategory` + `retryable` verdict, preserving the safe provider
 * metadata. Governance is fully typed — only typed event fields
 * (`transient`/`rate_limit`/`status.error_category`) and the run loop's typed
 * exit disclosure are read, never prose. The retry policy gates on `retryable`;
 * required-actions attach auth guidance only on `auth_failed`.
 */
import {
  VendorFailureEvidence,
  type HarnessEvent,
  type HarnessFailureCategory,
} from "@claudexor/schema";
import { endsPendingLimit } from "./quota-refusal-scope.js";

/**
 * A single classified transient failure. `kind` keeps the fine-grained adapter
 * label; `category` is the typed taxonomy the retry policy and required-actions
 * read; `retryable` is the centralized gate. Provider metadata (HTTP status,
 * retry delay, kill signal, adapter code) is preserved as disclosed evidence —
 * never fabricated.
 */
export interface TransientFailureObservation {
  kind: NonNullable<HarnessEvent["transient"]>["kind"];
  category: HarnessFailureCategory;
  retryable: boolean;
  retryDelayMs: number | null;
  httpStatus: number | null;
  signal: string | null;
  /** The adapter proved the vendor denied this credential's subscription access
   * (organization refusal or verification hold), beyond a category inferred from
   * prose. In memory only, for refusal scope and the in-run account hop. */
  entitlementDenied?: true;
  /** Adapter-proven unpaid invoice, not merely the vendor's generic billing category. */
  cursorUnpaidInvoice?: true;
  /** The try's own account refused it before any send (`recordAccountRefusal`).
   * In memory only, for the in-run decision. */
  accountScoped?: true;
  adapterCode: string | null;
}

/**
 * The DEFAULT retry verdict per category, for signals an adapter DISCLOSED
 * mid-stream as recoverable (a typed transient or a rate limit): retrying
 * replays the work with a fresh session. Auth / capability / config are
 * deterministic refusals. `retryable` is a property of each OBSERVATION, not of
 * its category: terminal exit evidence (`classifyCompletedCrash`) and adapter
 * throws (`classifyAdapterThrow`) are give-ups and always carry an explicit
 * `retryable: false` whatever this table says for their category — the watchdog
 * exists to STOP a wedged stream, and a child that already exited is settled,
 * not replayed. They are still classified and disclosed, but the run terminates
 * on them.
 */
const CATEGORY_RETRYABLE: Record<HarnessFailureCategory, boolean> = {
  timeout: true,
  rate_limited: true,
  unknown_harness_error: true,
  process_crash: false,
  auth_failed: false,
  capability_refused: false,
  config_error: false,
};

function observation(
  category: HarnessFailureCategory,
  extra: Partial<Omit<TransientFailureObservation, "category" | "retryable">> = {},
): TransientFailureObservation {
  return {
    kind: extra.kind ?? "unknown",
    category,
    retryable: CATEGORY_RETRYABLE[category],
    retryDelayMs: extra.retryDelayMs ?? null,
    httpStatus: extra.httpStatus ?? null,
    signal: extra.signal ?? null,
    adapterCode: extra.adapterCode ?? null,
    ...(extra.entitlementDenied ? { entitlementDenied: true as const } : {}),
    ...(extra.cursorUnpaidInvoice ? { cursorUnpaidInvoice: true as const } : {}),
  };
}

/** A typed `transient` signal: a `timeout` kind is the timeout category; every
 * other adapter-declared transient is a generic retryable harness error. */
export function classifyTransientSignal(
  t: NonNullable<HarnessEvent["transient"]>,
): TransientFailureObservation {
  const category: HarnessFailureCategory =
    t.kind === "timeout" ? "timeout" : "unknown_harness_error";
  return observation(category, { kind: t.kind, retryDelayMs: t.retry_delay_ms ?? null });
}

/** A typed `rate_limit` signal is a first-class transient category (not only a
 * W5.4 rotation signal). */
export function classifyRateLimit(retryDelayMs: number | null): TransientFailureObservation {
  return observation("rate_limited", { retryDelayMs });
}

export function classifyPermissionDenial(): TransientFailureObservation {
  return observation("capability_refused", { adapterCode: "permission_denied" });
}

/** Map the vendor's typed `status.error_category` onto the taxonomy. Only the
 * deterministic FAILURE classes are surfaced here; rate limits arrive via the
 * dedicated `rate_limit` signal, and transient/overload retries the vendor
 * drives itself are not our failures (returns null → not recorded). */
export function classifyStatusError(event: HarnessEvent): TransientFailureObservation | null {
  const ec = event.status?.error_category;
  if (!ec) return null;
  let category: HarnessFailureCategory | null;
  switch (ec) {
    case "authentication_failed":
      category = "auth_failed";
      break;
    case "oauth_org_not_allowed":
    case "verification_required":
    case "model_not_found":
      category = "capability_refused";
      break;
    case "billing_error":
    case "invalid_request":
    case "max_output_tokens":
      category = "config_error";
      break;
    default:
      // rate_limit/overloaded/server_error/unknown: not surfaced from status.
      category = null;
  }
  if (!category) return null;
  return observation(category, {
    retryDelayMs: event.status?.retry_delay_ms ?? null,
    adapterCode: ec,
    ...(ec === "billing_error" && event.payload?.["cursor_billing_refusal"] === true
      ? { cursorUnpaidInvoice: true as const }
      : {}),
    // The adapter's proof of an account-wide denial, never a model's absence.
    ...((ec === "oauth_org_not_allowed" || ec === "verification_required") &&
    event.payload?.["entitlement_denied"] === true
      ? { entitlementDenied: true as const }
      : {}),
  });
}

/**
 * Classify the run loop's TYPED exit evidence on the `completed` payload (never
 * prose): a spawn failure is a config/environment error (retrying replays the
 * same missing binary/bad config); a non-aborted signal kill or a silent
 * non-zero exit is a settled crash. A harness that VOICED its own error
 * (`harness_reported_error`) and then exited non-zero did not crash — the exit
 * code is the CLI's way of saying "that turn failed" — so it is an
 * `unknown_harness_error`; a signal kill stays a crash whatever preceded it.
 * Exit evidence is a give-up, never a retry signal: every observation here
 * carries `retryable: false`. The adapter-attached `vendor_failure` is read by
 * `completionVendorFailure`, with or without exit evidence, and decides
 * nothing here. An aborted completion (our watchdog/cancel) is never a crash.
 * A voiced exit that follows a vendor quota refusal observed in the SAME try
 * (`afterQuotaRefusal`) closes that refusal: it stays `rate_limited`.
 * Returns null when the completion carries no exit evidence.
 */
export function classifyCompletedCrash(
  payload: Record<string, unknown> | undefined,
  afterQuotaRefusal = false,
): TransientFailureObservation | null {
  if (!payload || payload["aborted"]) return null;
  const spawnFailed = payload["spawn_failed"] === true;
  const signal = typeof payload["exit_signal"] === "string" ? payload["exit_signal"] : null;
  const exitCode = typeof payload["exit_code"] === "number" ? payload["exit_code"] : null;
  if (spawnFailed) {
    return observation("config_error", { signal, adapterCode: "spawn_failed" });
  }
  if (signal !== null || (exitCode !== null && exitCode !== 0)) {
    const voiced = payload["harness_reported_error"] === true && signal === null;
    return {
      ...observation(
        voiced ? (afterQuotaRefusal ? "rate_limited" : "unknown_harness_error") : "process_crash",
        {
          signal,
          adapterCode: exitCode !== null ? `exit_${exitCode}` : null,
        },
      ),
      retryable: false,
    };
  }
  return null;
}

/**
 * The vendor's own typed failure a try's completion carries (#414): any
 * completion the harness voiced its error on, with OS exit evidence or none (a
 * Codex app-server turn has neither code nor signal). A signal kill is a crash
 * whatever preceded it and an aborted completion is a cancel: neither carries
 * vendor evidence, and malformed evidence is unknown (null). Opaque evidence
 * for the try's account row and its attempt's failure record; decides nothing.
 */
export function completionVendorFailure(
  ev: Pick<HarnessEvent, "type" | "aborted" | "payload">,
): VendorFailureEvidence | null {
  const payload = ev.payload;
  if (ev.type !== "completed" || ev.aborted || !payload || payload["aborted"]) return null;
  if (payload["harness_reported_error"] !== true || typeof payload["exit_signal"] === "string")
    return null;
  const vendor = VendorFailureEvidence.safeParse(payload["vendor_failure"]);
  return vendor.success ? vendor.data : null;
}

export interface FailureTelemetryState {
  billingRefused?: true;
  transientFailures: TransientFailureObservation[];
  rateLimits: { retryDelayMs: number | null; resetsAt: string | null }[];
  tryQuotaRefusal?: boolean;
  vendorFailure: VendorFailureEvidence | null;
}

/**
 * Observe failure and quota-refusal signals on one event and classify the
 * try's `completed` exit against the latest active cause of THAT try.
 * An authoritative non-quota terminal (typed non-429 API error, request
 * refusal, deterministic status refusal, permission denial, billing) or a
 * bare backoff clears an earlier quota refusal flag; a `completed` event
 * consumes and clears it so neither a subsequent frame nor a later try can
 * borrow it.
 */
export function observeFailureTelemetry(t: FailureTelemetryState, ev: HarnessEvent): void {
  const statusFailure = classifyStatusError(ev);
  if (statusFailure?.adapterCode === "billing_error") t.billingRefused = true;
  if (ev.transient && !t.billingRefused)
    t.transientFailures.push(classifyTransientSignal(ev.transient));
  if (ev.permission_denial) t.transientFailures.push(classifyPermissionDenial());
  if (ev.rate_limit && !t.billingRefused) {
    t.rateLimits.push({
      retryDelayMs: ev.rate_limit.retry_delay_ms ?? null,
      resetsAt: ev.rate_limit.resets_at ?? null,
    });
    t.transientFailures.push(classifyRateLimit(ev.rate_limit.retry_delay_ms ?? null));
    t.tryQuotaRefusal = Boolean(ev.rate_limit.resets_at || ev.rate_limit.reopening === "unknown");
  }
  if (
    endsPendingLimit(ev) ||
    Boolean(statusFailure) ||
    Boolean(ev.permission_denial) ||
    t.billingRefused
  ) {
    t.tryQuotaRefusal = false;
  }
  if (statusFailure) t.transientFailures.push(statusFailure);
  if (ev.type === "completed") {
    const vendorFailure = completionVendorFailure(ev);
    const crash = classifyCompletedCrash(
      ev.payload,
      t.tryQuotaRefusal === true && vendorFailure !== null,
    );
    if (crash) t.transientFailures.push(crash);
    t.vendorFailure = vendorFailure;
    t.tryQuotaRefusal = false;
  }
}

/**
 * Classify an adapter/stream throw. The inactivity watchdog surfaces a typed
 * `HarnessInactivityTimeoutError` (timeout); every other throw is a process
 * crash. A THROWN failure is a give-up, not a mid-stream recoverable transient:
 * the watchdog already aborted a wedged stream and a crashed child is settled,
 * so it is classified and disclosed but never auto-retried here (preserving the
 * pre-#31 terminate-on-throw behavior). Never parses prose — `errorName` is the
 * constructor name.
 */
export function classifyAdapterThrow(opts: {
  errorName: string | null;
  signal?: string | null;
}): TransientFailureObservation {
  const isTimeout = opts.errorName === "HarnessInactivityTimeoutError";
  const base = observation(isTimeout ? "timeout" : "process_crash", {
    kind: isTimeout ? "timeout" : "unknown",
    signal: opts.signal ?? null,
  });
  return { ...base, retryable: false };
}
