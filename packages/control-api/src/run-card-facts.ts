import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CONTROL_CAPABILITIES_HEADER,
  CONTROL_CONTINUITY_DEGRADED_HEADER,
  CONTROL_FAILURE_CODES_HEADER,
  CONTROL_FAILURE_CODES_VERSION,
  CONTROL_ROUTE_RECEIPT_HEADER,
  CONTROL_THREAD_ATTACHMENTS_HEADER,
  readFailureCodesVersion,
  PlanQuestionsArtifact,
  derivePlanReadiness,
  RunFailure,
  WorkProduct,
  isTerminalLifecycle,
  outcomeFactsFromFailure,
  runFactsForReader,
  type ControlRunDetail,
  type FailureCodesVersion,
  type DecisionRecord,
  type RunOutcomeFacts,
  type WorkState,
  type RunTelemetry,
  type ControlRouteInfo,
} from "@claudexor/schema";
import type { DaemonRunRecord } from "./run-record.js";
import { safeReadStructuredArtifact } from "./run-artifact-read.js";
import { ACCOUNT_CREDITS_HEADER } from "./account-credits-read.js";
export function readFailure(rec: DaemonRunRecord, maxBytes?: number): RunFailure | null {
  const fromArtifact = safeReadStructuredArtifact(rec, "final/failure.yaml", RunFailure, maxBytes);
  if (fromArtifact) return fromArtifact;
  if (!rec.error) return null;
  // A job its deadline ended before any run (queued, or preparing its thread
  // worktree) never produced artifacts. It keeps the failure shape an earlier
  // client reads: category and phase, code null. A reader built before the code
  // drops the whole RunFailure on a member it does not know. The cause travels in
  // outcomeFacts.reason (legacyRunOutcomeFacts) and the job's recorded problem.
  const deadlineExpired = rec.errorCode === "run_deadline_expired";
  return RunFailure.parse({
    category: deadlineExpired ? "cancelled" : "unknown",
    ...(deadlineExpired ? { phase: rec.startedAt ? "preparing" : "queued" } : {}),
    safeMessage: rec.error,
    runDir: rec.runDir ?? null,
  });
}

export function strategyFromParams(
  p: Record<string, unknown>,
): "race" | "attempts" | "until_clean" | "deep_scan" | "create" | null {
  if (p["untilClean"] === true) return "until_clean";
  if (typeof p["attempts"] === "number" && p["attempts"] > 0) return "attempts";
  if (p["create"] === true) return "create";
  if (p["deepScan"] === true) return "deep_scan";
  if (typeof p["n"] === "number" && p["n"] > 1) return "race";
  return null;
}

export function legacyRunOutcomeFacts(
  rec: DaemonRunRecord,
  decision: DecisionRecord | null,
  failure: RunFailure | null,
  workState: WorkState | null = null,
): RunOutcomeFacts | null {
  if (!isTerminalLifecycle(rec.state)) return null;
  // Arbitrated runs already carry work_state on decision.facts (INV-116).
  if (decision) return decision.facts;
  const lifecycle = rec.state as RunOutcomeFacts["lifecycle"];
  // A job its deadline ended before any run keeps that cause on the card, read
  // from the daemon's own record (its failure carries no code); a manual or
  // legacy cancellation with no recorded cause keeps the generic fallback.
  const base =
    lifecycle === "cancelled" && rec.errorCode === "run_deadline_expired"
      ? {
          ...outcomeFactsFromFailure(lifecycle, failure?.category),
          reason: "run_deadline_expired" as const,
        }
      : outcomeFactsFromFailure(lifecycle, failure?.category);
  if (!workState || lifecycle !== "succeeded") return base;
  const vetoed = workState.state === "needs_input" || workState.state === "incomplete";
  return {
    ...base,
    work_state: workState,
    ...(vetoed
      ? {
          reason:
            base.reason ??
            (workState.state === "needs_input" ? "input_required" : "work_incomplete"),
        }
      : {}),
  };
}

export { runFactsForReader } from "@claudexor/schema";

export function varyRunFacts(res: ServerResponse, method: string, path: string): void {
  if (method !== "GET") return;
  // Thread detail has no route or failure for the receipt to change.
  if (path === "/runs")
    res.setHeader(
      "Vary",
      `${CONTROL_CAPABILITIES_HEADER}, ${CONTROL_ROUTE_RECEIPT_HEADER}, ${CONTROL_FAILURE_CODES_HEADER}`,
    );
  // Only the run detail carries attempt evidence and the unread-attachment count, so
  // it also varies on the account-credits and thread-attachments read headers.
  else if (/^\/runs\/[^/]+$/.test(path))
    res.setHeader(
      "Vary",
      `${CONTROL_CAPABILITIES_HEADER}, ${CONTROL_ROUTE_RECEIPT_HEADER}, ${CONTROL_FAILURE_CODES_HEADER}, ${ACCOUNT_CREDITS_HEADER}, ${CONTROL_THREAD_ATTACHMENTS_HEADER}`,
    );
  else if (/^\/threads\/[^/]+$/.test(path))
    res.setHeader(
      "Vary",
      `${CONTROL_CAPABILITIES_HEADER}, ${CONTROL_CONTINUITY_DEGRADED_HEADER}, ${CONTROL_THREAD_ATTACHMENTS_HEADER}`,
    );
}

export function readsRouteReceipt(req: IncomingMessage): boolean {
  return req.headers[CONTROL_ROUTE_RECEIPT_HEADER] === "1";
}

/** Whether a thread read asked which turns ran without earlier messages. */
export function readsContinuityDegraded(req: IncomingMessage): boolean {
  return req.headers[CONTROL_CONTINUITY_DEGRADED_HEADER] === "1";
}

/** Omission and unfamiliar values retain the original failure vocabulary. */
export function readsFailureCodes(req: IncomingMessage): FailureCodesVersion | undefined {
  return readFailureCodesVersion(req.headers[CONTROL_FAILURE_CODES_HEADER]);
}

/** A run detail with its summary and children, as its reader reads them (`runFactsForReader`). */
export function detailForReader(
  detail: ControlRunDetail,
  readsRunDeadline: boolean,
  routeReceipt = false,
  failureCodes?: FailureCodesVersion,
): ControlRunDetail {
  if (readsRunDeadline && routeReceipt && failureCodes === CONTROL_FAILURE_CODES_VERSION)
    return detail;
  const project = <T extends Parameters<typeof runFactsForReader>[0]>(run: T) =>
    runFactsForReader(run, readsRunDeadline, routeReceipt, failureCodes);
  const projected = project(detail);
  const summary = project(detail.summary);
  const children = detail.children.map(project);
  return projected === detail &&
    summary === detail.summary &&
    children.every((child, i) => child === detail.children[i])
    ? detail
    : { ...projected, summary, children };
}

export function planProjectionFor(
  rec: DaemonRunRecord,
  mode: string | null | undefined,
  maxBytes?: number,
) {
  const empty = { readiness: null, questions: [] };
  if (mode !== "plan" || !rec.runDir) return empty;
  const a = safeReadStructuredArtifact(
    rec,
    "final/questions.json",
    PlanQuestionsArtifact,
    maxBytes,
  );
  return a ? { readiness: derivePlanReadiness(a), questions: a.questions } : empty;
}

/** Project the recorded auth receipt identically on detail and history. */
export function projectAuthRoute(telemetry: RunTelemetry | null) {
  return telemetry?.auth_route
    ? {
        requested: telemetry.auth_route.requested,
        effective: telemetry.auth_route.effective,
        source: telemetry.auth_route.source,
        reason: telemetry.auth_route.reason,
        harnessId: telemetry.auth_route.harness_id,
        attemptId: telemetry.auth_route.attempt_id,
        profileId: telemetry.auth_route.profile_id,
        modelMismatch: telemetry.auth_route.model_mismatch,
      }
    : null;
}

/**
 * Bind the request separately from one deciding physical try. An earlier
 * attempt/try is never evidence for a final answer it did not produce, and a
 * model is never borrowed from another run.
 *
 * The deciding try is the recorded final answer. A recorded final id the
 * journal does not hold binds nothing. A run that left no final answer binds
 * only a producer the record identifies: a successful reducer, the single
 * delivered scout of a skipped synthesis, or the failure's author. A failure
 * record written before authorship was recorded (`attemptIsAuthor` absent) may
 * name the first of several failed candidates, so its attempt binds only when it
 * is the run's sole recorded attempt. Anything else stays unknown; when every
 * recorded try used one harness, that lineage is reported as `soleHarness`,
 * never as the deciding route or its model.
 */
export function controlRoute(
  telemetry: RunTelemetry | null,
  p: Record<string, unknown>,
  failure?: Pick<RunFailure, "attemptId" | "attemptIsAuthor"> | null,
  reportProducerAttemptId?: string,
): ControlRouteInfo | null {
  const attempts = telemetry?.attempts ?? [];
  const byId = (id: string) => attempts.findLast((a) => a.attempt_id === id);
  const named = failure?.attemptId;
  const failureAttemptId =
    named && (failure.attemptIsAuthor || attempts.every((a) => a.attempt_id === named))
      ? named
      : undefined;
  const synthesis = telemetry?.deep_scan_synthesis;
  const finalAttempt = telemetry?.final_attempt_id
    ? byId(telemetry.final_attempt_id)
    : synthesis?.status === "succeeded" && synthesis.reducer_attempt_id
      ? byId(synthesis.reducer_attempt_id)
      : synthesis?.status === "skipped" && reportProducerAttemptId
        ? byId(reportProducerAttemptId)
        : failureAttemptId
          ? byId(failureAttemptId)
          : undefined;
  const lanes = new Set(attempts.map((a) => a.harness_id));
  const soleHarness = !finalAttempt && lanes.size === 1 ? (attempts[0]?.harness_id ?? null) : null;
  const pool = p["harnesses"];
  const primary = p["primaryHarness"];
  const poolMembers = Array.isArray(pool)
    ? pool.filter((x): x is string => typeof x === "string")
    : [];
  const requestedHarness =
    typeof primary === "string"
      ? primary
      : poolMembers.length === 1
        ? (poolMembers[0] ?? null)
        : null;
  const models = p["models"];
  // Auto can carry a harness-scoped model map without an explicit pool. The
  // deciding lane selects an entry; it does not become a requested primary.
  const mapLane = requestedHarness ?? finalAttempt?.harness_id;
  const mapped =
    models && typeof models === "object" && mapLane && Object.hasOwn(models, mapLane)
      ? (models as Record<string, unknown>)[mapLane]
      : undefined;
  const requestedModel =
    typeof mapped === "string" && mapped.trim()
      ? mapped
      : typeof p["model"] === "string" && p["model"].trim()
        ? p["model"]
        : null;
  if (!telemetry && !requestedHarness && !requestedModel) return null;
  const last = finalAttempt?.last_native_model;
  // Receipts written before the per-try handoff (field absent) kept only the
  // attempt's FIRST observation across its native retries. A catalog proof was
  // retained only while no later native try started, so it vouches for its label.
  // Plan planners and the successful deep-scan reducer make one governed
  // adapter call each (no native retry loop), so their observation is bound. Any other legacy
  // label may belong to an earlier try and stays unknown. An explicit null is a
  // current receipt whose deciding try never reached the adapter.
  const singleCallWriter =
    (telemetry?.mode === "plan" && /^p\d{2,}$/.test(finalAttempt?.attempt_id ?? "")) ||
    (synthesis?.status === "succeeded" &&
      synthesis.reducer_attempt_id === "synth" &&
      finalAttempt?.attempt_id === synthesis.reducer_attempt_id);
  const observed =
    last === undefined
      ? (finalAttempt?.observed_model_catalog_match?.label ??
        (singleCallWriter ? (finalAttempt?.observed_model ?? null) : null))
      : (last?.observed ?? null);
  const harnessId = finalAttempt?.harness_id ?? null;
  // Earlier receipt objects included a prepared hint before model admission.
  // The substitution key (true, false or null) is written only at invocation.
  const adapterHandoff =
    last === null ? false : last !== undefined && last.model_fallback !== undefined ? true : null;
  const from = adapterHandoff === true ? finalAttempt?.fallback_from_harness : undefined;
  const harnessFallback = from === undefined || from === harnessId ? null : from !== null;
  return {
    requestedHarness,
    requestedModel,
    adapterHandoff,
    submittedModel: adapterHandoff === true ? (last?.submitted ?? null) : null,
    submittedNativeModel: adapterHandoff === true ? (last?.native ?? null) : null,
    harnessFallback,
    fallbackFromHarness: harnessFallback === true ? (from ?? null) : null,
    modelFallback: adapterHandoff === true ? (last?.model_fallback ?? null) : null,
    fallbackFromModel: adapterHandoff === true ? (last?.fallback_from ?? null) : null,
    observedModel: observed,
    harnessId,
    soleHarness,
    verified: observed !== null,
  };
}

/** A partial scout with a success-class outcome is not necessarily the author. */
export function projectControlRoute(
  rec: DaemonRunRecord,
  telemetry: RunTelemetry | null,
  params: Record<string, unknown>,
  failure?: Pick<RunFailure, "attemptId" | "attemptIsAuthor"> | null,
  maxBytes?: number,
): ControlRouteInfo | null {
  const product =
    telemetry?.deep_scan_synthesis?.status === "skipped"
      ? safeReadStructuredArtifact(rec, "final/work_product.yaml", WorkProduct, maxBytes)
      : null;
  return controlRoute(
    telemetry,
    params,
    failure,
    product?.kind === "report" ? product.producer_attempt_id : undefined,
  );
}
