/**
 * Typed harness-failure taxonomy (GH #31): the SINGLE place that classifies an
 * adapter/stream failure at the adapter→orchestrator boundary into a
 * `HarnessFailureCategory` + `retryable` verdict, preserving the safe provider
 * metadata. Governance is fully typed — only typed event fields
 * (`transient`/`rate_limit`/`status.error_category`) and the run loop's typed
 * exit disclosure are read, never prose. The retry policy gates on `retryable`;
 * required-actions attach auth guidance only on `auth_failed`.
 */
import { isFinalAccessRefusal, RESUME_SESSION_MISSING } from "@claudexor/core";
import {
  VendorFailureEvidence,
  type HarnessEvent,
  type HarnessFailureCategory,
} from "@claudexor/schema";
import { marksAgentProgress } from "./attemptOutputMarkers.js";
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
  /** The adapter rejected the answer for missing input reads. In memory only. */
  ownInputUnread?: true;
  /** The try's own account refused it before any send (`recordAccountRefusal`).
   * In memory only, for the in-run decision. */
  accountScoped?: true;
  /** The vendor's final refusal of the login (`isFinalAccessRefusal`): it decides
   * its native try whatever retry signal stands beside it. In memory only. */
  final?: true;
  /** The process has begun another native turn since this refusal, so work seen
   * from here on is a new answer of the vendor's. In memory only. */
  turnOver?: true;
  /** A login refusal its own try outlived (`settleLoginRefusals`): it stays on
   * record and explains nothing. In memory only. */
  retired?: true;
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
    ...(extra.ownInputUnread ? { ownInputUnread: true as const } : {}),
    ...(extra.final ? { final: true as const } : {}),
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

/** A refused tool or unread input says nothing about the login or model.
 * Only a vendor-attested denial can carry permission_denied. */
export function classifyPermissionDenial(event: HarnessEvent): TransientFailureObservation {
  return observation("capability_refused", {
    adapterCode: event.permission_denial ? "permission_denied" : "agy_own_input_unread",
    ...(event.payload?.["own_input_unread"] === true ? { ownInputUnread: true as const } : {}),
  });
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
  const httpStatus = event.payload?.["api_error_status"];
  return observation(category, {
    retryDelayMs: event.status?.retry_delay_ms ?? null,
    httpStatus: Number.isInteger(httpStatus) ? (httpStatus as number) : null,
    adapterCode: ec,
    ...(ec === "billing_error" && event.payload?.["cursor_billing_refusal"] === true
      ? { cursorUnpaidInvoice: true as const }
      : {}),
    // The adapter's proof of an account-wide denial, never a model's absence.
    ...((ec === "oauth_org_not_allowed" || ec === "verification_required") &&
    event.payload?.["entitlement_denied"] === true
      ? { entitlementDenied: true as const }
      : {}),
    ...(isFinalAccessRefusal(event) ? { final: true as const } : {}),
  });
}

/** A login refusal only a retry notice named is provisional: the CLI renews its
 * token and tries again, so it ends no quota refusal observed before it. */
const isLoginNotice = (f: TransientFailureObservation): boolean =>
  f.category === "auth_failed" && !f.final;

/** A refusal of the login itself, never of one model, tool or request. */
const isLoginRefusal = (f: TransientFailureObservation): boolean =>
  f.final === true || f.category === "auth_failed" || f.entitlementDenied === true;

/** The account's own spent window: a limit that names its reset, or says that
 * none is known, unlike a bare backoff. */
const namesWindow = (ev: HarnessEvent): boolean =>
  Boolean(ev.rate_limit?.resets_at || ev.rate_limit?.reopening === "unknown");

/** The model answered now. A tool's result may belong to an earlier call, and a
 * message that is not final may be the CLI's own error text. */
const modelAnswered = (ev: HarnessEvent): boolean =>
  ev.type === "message" ? ev.final === true : ev.type !== "tool_result" && marksAgentProgress(ev);

/**
 * What a later event of a native try proves about the login refusals before it.
 * The try's telemetry and the account ledger share this one rule:
 * - the account's own spent window retires them all: the vendor knew the login;
 * - the model's answer retires a notice, and a final refusal once the process
 *   has begun another native turn (a queued message); until then nothing more
 *   was asked, so events that trail the refusal prove nothing;
 * - another typed final failure retires a login notice, the turn limit and a
 *   full context included, but not a 403 with no exact cause.
 * A bare backoff, an untyped error and an exit leave every refusal standing.
 */
export function settleLoginRefusals(
  ev: HarnessEvent,
  standing: () => Iterable<TransientFailureObservation>,
): void {
  const nextTurn = ev.payload?.["code"] === "native_turn_started";
  const known = namesWindow(ev);
  const answered = modelAnswered(ev);
  const status = ev.type === "error" ? ev.payload?.["api_error_status"] : undefined;
  const ended =
    isFinalAccessRefusal(ev) ||
    (Number.isInteger(status) && status !== 403) ||
    Boolean(ev.turn_limit) ||
    ev.context?.kind === "capacity_exhausted" ||
    ev.request_refusal?.kind === "provider_refused";
  if (!nextTurn && !known && !answered && !ended) return;
  for (const f of standing()) {
    if (!isLoginRefusal(f)) continue;
    if (nextTurn) f.turnOver = true;
    if (known || (answered && (!f.final || f.turnOver)) || (ended && isLoginNotice(f)))
      f.retired = true;
  }
}

/** The login's final refusal that decides a native try, or null: no retry signal
 * before or after it replays the work on that account. */
export function endingRefusal(
  failures: readonly TransientFailureObservation[],
): TransientFailureObservation | null {
  return failures.findLast((f) => f.final) ?? null;
}

/** The latest signal that asked for a retry: its kind and delay are the retry's
 * own, whatever exit evidence follows it. */
export function retrySignal(
  failures: readonly TransientFailureObservation[],
): TransientFailureObservation | null {
  return failures.findLast((f) => f.retryable) ?? null;
}

/** Whether a native try may be retried on its account. */
export function retryableTry(failures: readonly TransientFailureObservation[]): boolean {
  return endingRefusal(failures) === null && retrySignal(failures) !== null;
}

/** The one refusal that speaks for a try, for its failure record, the ledger and
 * the differential alike: the login's final one, else the widest (`wide`: the
 * credential, not one model), the latest among equals. */
export function speakingRefusal<T extends { refusal: TransientFailureObservation; wide: boolean }>(
  refusals: readonly T[],
): T | undefined {
  return (
    refusals.findLast((r) => r.refusal.final) ?? refusals.findLast((r) => r.wide) ?? refusals.at(-1)
  );
}

/** The category of that refusal, or null when nothing refused the try. */
export function refusalCategory(
  failures: readonly TransientFailureObservation[],
): HarnessFailureCategory | null {
  const refusals = failures
    .filter((f) => f.category === "auth_failed" || f.category === "capability_refused")
    .map((refusal) => ({ refusal, wide: isLoginRefusal(refusal) }));
  return speakingRefusal(refusals)?.refusal.category ?? null;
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
  /** Only this try can prove the rejected resume. */
  missingResume?: { tryId: string; sessionId: string; profileId: string | null; defer: boolean };
  /** Its stale binding is retired, nothing was sent and its process is known to have ended: the
   * next planner of a pool may still answer the turn. */
  resumeSettled?: true;
  /** The recovery attempt can outlive its first process. Once it works, only a
   * continuation or a repair can follow, never Ask's original-prompt fallback. */
  recoveryTurn?: "pending" | "progressed" | "packet_failed";
  /** This try reached the turn write and its outcome is still unresolved. */
  recoverySend?: { sawRootProgress: boolean };
  billingRefused?: true; // A vendor billing refusal ends this operation, not just this try.
  /** Adapter-declared transients, classified into the GH #31 taxonomy the retry policy gates on. */
  transientFailures: TransientFailureObservation[];
  /** Where the current native try's failures begin (`beginNativeRetry`). */
  tryStart?: number;
  /** TYPED vendor rate-limit signals seen this attempt (W5.4): the rotation predicate's input. */
  rateLimits: { retryDelayMs: number | null; resetsAt: string | null }[];
  /** This try observed a quota refusal that names a reset or none (not a bare
   * backoff); reset per try, so a later try's exit never borrows it. */
  tryQuotaRefusal?: boolean;
  /** #414: typed vendor failure from the current try; reset per try. */
  vendorFailure: VendorFailureEvidence | null;
}

/** What explains the attempt's current (at its end: last) native try: never an
 * earlier try, maybe on another account, nor a login refusal the try outlived. */
export function tryFailures(attempt: {
  transientFailures: readonly TransientFailureObservation[];
  tryStart?: number;
}): readonly TransientFailureObservation[] {
  return attempt.transientFailures.slice(attempt.tryStart ?? 0).filter((f) => !f.retired);
}

/** Whether the vendor finally refused the login of the attempt's current try. */
export function loginRefused(attempt: Parameters<typeof tryFailures>[0]): boolean {
  return endingRefusal(tryFailures(attempt)) !== null;
}

/** Whether a typed limit this try saw (`start`: how many came before it) may
 * explain its end: never beside a final refusal of the login. */
export function sawTryLimit(attempt: FailureTelemetryState, start: number): boolean {
  return attempt.rateLimits.length > start && !loginRefused(attempt);
}

/**
 * Observe failure and quota-refusal signals on one event and classify the
 * try's `completed` exit against the latest active cause of THAT try.
 * An authoritative non-quota terminal (typed non-429 API error, request
 * refusal, deterministic status refusal other than a login notice, permission
 * denial, billing) or a bare backoff clears an earlier quota refusal flag; a
 * `completed` event consumes and clears it so neither a subsequent frame nor a
 * later try can borrow it.
 */
export function observeFailureTelemetry(t: FailureTelemetryState, ev: HarnessEvent): void {
  // A child may still be working on an earlier turn. Keep its effects in the
  // ordinary attempt markers, but it cannot confirm this recovery send.
  if (t.recoverySend && ev.payload?.["subagent"] !== true)
    t.recoverySend.sawRootProgress ||= marksAgentProgress(ev);
  settleLoginRefusals(ev, () => tryFailures(t));
  const statusFailure = classifyStatusError(ev);
  if (statusFailure?.adapterCode === "billing_error") t.billingRefused = true;
  if (ev.transient && !t.billingRefused)
    t.transientFailures.push(classifyTransientSignal(ev.transient));
  const refused =
    ev.permission_denial || (ev.type === "error" && ev.payload?.own_input_unread === true);
  if (refused) t.transientFailures.push(classifyPermissionDenial(ev));
  if (ev.rate_limit && !t.billingRefused) {
    t.rateLimits.push({
      retryDelayMs: ev.rate_limit.retry_delay_ms ?? null,
      resetsAt: ev.rate_limit.resets_at ?? null,
    });
    t.transientFailures.push(classifyRateLimit(ev.rate_limit.retry_delay_ms ?? null));
    t.tryQuotaRefusal = namesWindow(ev);
  }
  if (
    endsPendingLimit(ev) ||
    (statusFailure && !isLoginNotice(statusFailure)) ||
    refused ||
    t.billingRefused
  ) {
    t.tryQuotaRefusal = false;
  }
  if (statusFailure) t.transientFailures.push(statusFailure);
  if (ev.type === "completed") {
    const id = ev.payload?.["native_session_id"];
    if (
      !ev.aborted &&
      t.tryStart === undefined &&
      ev.credential_route === "vendor_native" &&
      ev.payload?.["code"] === RESUME_SESSION_MISSING &&
      typeof id === "string" &&
      id
    )
      t.missingResume ??= {
        tryId: ev.session_id,
        defer: ev.payload["termination_unconfirmed"] != null,
        sessionId: id,
        profileId: ev.credential_profile_id ?? null,
      };
    const vendorFailure = completionVendorFailure(ev);
    // The typed miss already says why its process exited (Claude Code exits 1 on it).
    const crash =
      t.missingResume?.tryId === ev.session_id
        ? null
        : classifyCompletedCrash(ev.payload, t.tryQuotaRefusal === true && vendorFailure !== null);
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
