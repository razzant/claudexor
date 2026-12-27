import { modelHandoff } from "./observed-model-telemetry.js";
import {
  bindProcessingAdmission,
  processingAdmissionForLease,
  processingAttemptCostEvidence,
  updateProcessingStreamHold,
  ProcessingBudgetAdmissionError,
} from "./processing-dispatch.js";
import { join } from "node:path";
import type { ArtifactStore, RunPaths } from "@claudexor/artifact-store";
import type { BudgetLedger } from "@claudexor/budget";
import { claudeWriterHooks } from "./claude-writer-proof.js";
import { bindWriterOpening } from "./runEventLog.js";
import {
  AnswerAssembly,
  appendHarnessEvent,
  countsAsAgentProgress,
  type InteractionChannel,
  type ProcessingAdmission,
  withInactivityWatchdog,
} from "@claudexor/core";
import type { EventLog } from "@claudexor/event-log";
import type {
  ExternalContextPolicy,
  ActiveTaskContract,
  HarnessEvent,
  HarnessRunSpec,
  Intent,
} from "@claudexor/schema";
import { pacedByAppends, redactSecrets, safeInvoke } from "@claudexor/util";
import {
  attemptInterruption,
  finalizeAttempt,
  interruptionDetail,
  unrecoveredToolErrorFailure,
  webEvidenceFailure,
  type AttemptOutcomeClass,
} from "./attemptFinalize.js";
import {
  unwrapAttemptAnswer,
  type UnwrappedAnswer,
  type WorkReportEnvelopeMode,
} from "./workReportEnvelope.js";
import {
  createAttemptTelemetry,
  observeAttemptTelemetry,
  setAttemptOutcome,
  telemetrySummary,
  unrecoveredToolErrors,
  webUnsatisfied,
  type AttemptTelemetry,
} from "./attemptTelemetry.js";
import { settleGrantedAttemptLease } from "./attemptUsageCost.js";
import { reasoningModeTerminal } from "./continuity-terminal.js";
import { observeUsageSpend } from "./laneStreamEvents.js";
import type { ProfilePolicy } from "./credential-profiles.js";
import {
  observeThreadSession,
  observeUntoldSession,
  rejectThreadSession,
} from "./inrun-continuity-thread.js";
import { otherSession } from "./inrun-native-try.js";
import { deferMissingPlanSession } from "./missing-thread-session.js";
import { sessionOriginCwd } from "./native-session-root.js";
import { recordPlanSession } from "./native-session-store.js";
import type { BudgetDenial } from "./budgetFailure.js";
import {
  declaredFailure,
  requestRefusalFailure,
  type DeclaredFailure,
} from "./runTerminalResults.js";
import { endsPendingLimit, nonRotatingTypedLimitError } from "./quota-refusal-scope.js";
import { marksAgentProgress } from "./attemptOutputMarkers.js";
import { loginRefused } from "./transientClassify.js";
import { runModelGovernedRoute } from "./modelGovernance.js";
import type { RoutedAdapter, RunInput } from "./orchestrator.js";
import {
  harnessEventPayload,
  laneSuspension,
  observeAuthSwitch,
  observeBudgetSignals,
  safeErrorMessage,
} from "./runSupport.js";

/** Result of one planner spawn; caller-specific artifact/fallback bookkeeping
 * remains with solo-plan and Council owners. */
export interface PlannerAttemptOutcome {
  attemptId: string;
  harnessId: string;
  status: "success" | "failed" | "blocked";
  outcomeClass: AttemptOutcomeClass;
  error: string | null;
  /** Original harness failure before a report-contract failure is overlaid. */
  harnessFailedBeforeReport: boolean;
  reportProblem?: UnwrappedAnswer["reportProblem"];
  text: string | null;
  telemetry: AttemptTelemetry | null;
  budgetDenied: boolean;
  budgetDenial?: BudgetDenial | null;
  declaredFailure?: DeclaredFailure;
}

/** Preserve the same typed outcome in solo, Council and merge failure paths. */
export function plannerAttemptSummary(outcome: PlannerAttemptOutcome) {
  return {
    attemptId: outcome.attemptId,
    harnessId: outcome.harnessId,
    status: outcome.status,
    outcomeClass: outcome.outcomeClass,
    // The typed limit that interrupted this attempt (#299); null when none did.
    interruption:
      outcome.outcomeClass === "interrupted"
        ? (attemptInterruption(outcome.telemetry) ?? "context_capacity_exhausted")
        : null,
    error: outcome.error,
    declaredFailure: outcome.declaredFailure,
  };
}

/** Inputs shared by solo fallback, Council drafts, and the Council merge. */
export interface PlannerAttemptArgs {
  input: RunInput;
  contract: ActiveTaskContract;
  taskId: string;
  runId: string;
  log: EventLog;
  store: ArtifactStore;
  paths: RunPaths;
  ledger: BudgetLedger;
  routed: RoutedAdapter;
  /** Re-admit a subsequent planner attempt before pricing or preparing its spec. */
  readmit?: () => Promise<RoutedAdapter>;
  attemptId: string;
  laneRun: boolean;
  fallbackHome: Record<string, string>;
  promptBody: string;
  intent: Intent;
  /** Conservative admission floor for a parallel Council member or a real
   * Delegate child that overlaps its still-running parent. */
  reservationEstimateUsd?: number;
}

export interface PreparedPlannerAttempt {
  knobs: {
    webPolicy: ExternalContextPolicy;
    ignored: string[];
    model: string | null;
  };
  effectiveWeb: ExternalContextPolicy;
  spec: HarnessRunSpec;
  plannerAbort: AbortController;
  planInteraction: InteractionChannel | undefined;
  planWorkMode: WorkReportEnvelopeMode;
  /** The prompt runs without the thread's record: that could not be built or written (INV-137). */
  untold: boolean;
}

/** Narrow owner boundary: Orchestrator prepares its private route/session
 * fields; this module owns the planner lease, stream, telemetry, and outcome. */
export interface PlannerAttemptDeps {
  prepare(
    args: PlannerAttemptArgs,
    admission: ProcessingAdmission,
    started: () => void,
  ): Promise<PreparedPlannerAttempt>;
  billingKnowledge(
    input: RunInput,
    harnessId: string,
    routed: RoutedAdapter,
  ): "metered" | "subscription_entitlement" | "unknown";
  inactivityTimeoutMs(repoRoot: string): number | null;
  profilePolicy?(repoRoot: string, harnessId: string): Pick<ProfilePolicy, "limit_action">;
  quotaEventSink?: (harnessId: string, event: HarnessEvent) => void;
}

export async function runPlannerAttempt(
  deps: PlannerAttemptDeps,
  args: PlannerAttemptArgs,
): Promise<PlannerAttemptOutcome> {
  const { input, contract, taskId, log, paths, ledger, attemptId } = args;
  const failedPreparation = (error: string): PlannerAttemptOutcome => ({
    attemptId,
    harnessId: args.routed.adapter.id,
    status: "failed",
    outcomeClass: "clean",
    error,
    harnessFailedBeforeReport: true,
    text: null,
    telemetry: null,
    budgetDenied: false,
  });
  if (input.signal?.aborted) return failedPreparation("planner cancelled before dispatch");
  if (args.readmit) {
    try {
      const routed = await args.readmit();
      input.signal?.throwIfAborted();
      args = { ...args, routed };
    } catch (error) {
      return {
        ...failedPreparation(`planner route not admitted: ${safeErrorMessage(error)}`),
        declaredFailure: declaredFailure(error),
      };
    }
  }
  const { routed } = args;
  const adapter = routed.adapter;
  const lease = ledger.reserve({
    taskId,
    attemptId,
    intent: args.intent,
    harnessId: adapter.id,
    cost: processingAttemptCostEvidence(
      adapter.id,
      attemptId,
      args.reservationEstimateUsd,
      deps.billingKnowledge(input, adapter.id, routed),
      routed.processing,
      routed.quotaAdmission.credit,
    ),
  });
  if (!lease.granted) {
    log.emit("budget.lease.created", {
      granted: false,
      reason: lease.reason,
      denied: lease.denied,
      attempt_id: attemptId,
      harness_id: adapter.id,
    });
    return {
      attemptId,
      harnessId: adapter.id,
      status: "failed",
      outcomeClass: "clean",
      error: lease.reason ?? "budget lease denied",
      harnessFailedBeforeReport: false,
      text: null,
      telemetry: null,
      budgetDenied: true,
      budgetDenial: {
        code: lease.denied ?? "hard_cap",
        reason: lease.reason ?? "budget lease denied",
        harnessId: adapter.id,
        attemptId,
      },
    };
  }

  let physicalStarted = false;
  const markStarted = () => {
    physicalStarted = true;
    ledger.markPhysicalDispatchStarted(lease.lease!.lease_id);
  };
  const admission = processingAdmissionForLease(ledger, lease.lease!, adapter.id, attemptId);
  // Prepare spec and telemetry under the lease before announcing the harness.
  const preparation = await (async () => {
    const prepared = await deps.prepare(args, admission, markStarted);
    return {
      ...prepared,
      attemptEventsPath: join(paths.attemptsDir, attemptId, "events.jsonl"),
      answer: new AnswerAssembly(),
      telemetry: createAttemptTelemetry(
        prepared.knobs.webPolicy,
        contract.external_context.web_required,
        prepared.effectiveWeb,
        [],
        prepared.knobs.model,
      ),
    };
  })().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  if (!preparation.ok) {
    if (!physicalStarted) ledger.cancel(lease.lease!.lease_id);
    else
      settleGrantedAttemptLease({
        ledger,
        leaseId: lease.lease?.lease_id ?? "",
        attemptId,
        harnessId: adapter.id,
        costUsd: 0,
        costEstimated: false,
        preStreamFailureSource: "planner-pre-stream",
      });
    return {
      ...failedPreparation(`planner attempt setup failed: ${safeErrorMessage(preparation.error)}`),
      declaredFailure: declaredFailure(preparation.error),
    };
  }

  const { knobs, spec, plannerAbort, planInteraction, planWorkMode, untold } = preparation.value;
  const { attemptEventsPath, answer, telemetry } = preparation.value;
  bindProcessingAdmission(spec, ledger, lease.lease!, adapter.id, attemptId, undefined, admission);
  spec.extra["markPhysicalDispatchStarted"] = markStarted;
  const onAbort = () => {
    plannerAbort.abort();
    void adapter.cancel?.(spec.session_id)?.catch(() => {});
  };
  if (input.signal) {
    if (input.signal.aborted) onAbort();
    else input.signal.addEventListener("abort", onAbort, { once: true });
  }
  let cost = 0;
  let costEstimated = false;
  let harnessError: string | null = null;
  let processingDenial: BudgetDenial | null = null;
  let declared: DeclaredFailure | undefined;
  let lastLimit: {
    resetsAt: string | null;
    constraintId: string | null;
    reopening: "unknown" | null;
  } | null = null;
  const budgetSignalState = { quotaPressureDisclosed: false };
  let session: HarnessEvent | null = null;
  try {
    log.emit("harness.started", {
      harness_id: adapter.id,
      attempt_id: attemptId,
      ...(adapter.id === "claude" ? { session_id: spec.session_id } : {}),
      external_context_policy: knobs.webPolicy,
      ...(knobs.ignored.length > 0 ? { ignored_settings: knobs.ignored } : {}),
    });
    if (!input.signal?.aborted) {
      const pacing = { waiting: false, version: 0 };
      // A fresh launch too: a Stop can end it by signal, with no exit code. Only
      // its recorded reap or observed exit then lets another account resume it.
      const context =
        adapter.id === "claude"
          ? claudeWriterHooks(
              (type, data, publish) => log.emit(type, data, publish),
              attemptId,
              spec.session_id,
              spec.resume_session_id ?? null,
              spec.credential_profile?.profile_id ?? null,
              bindWriterOpening(log, paths.eventsPath),
              pacing,
            )
          : undefined;
      const originCwd = sessionOriginCwd(adapter, spec.cwd);
      const observeSession = untold ? observeUntoldSession : observeThreadSession;
      const lane = { input, harness: adapter.id, telemetry };
      const watchedPlan = withInactivityWatchdog(
        runModelGovernedRoute(routed, spec, {
          onHandoff: modelHandoff(telemetry),
          telemetry,
          context,
        }),
        {
          timeoutMs: deps.inactivityTimeoutMs(input.repoRoot),
          countsAsProgress: countsAsAgentProgress,
          onTimeout: onAbort,
          ...laneSuspension(pacing, planInteraction),
          stopSignal: input.signal,
        },
      );
      const files = [paths.eventsPath, attemptEventsPath];
      for await (const ev of pacedByAppends(watchedPlan, files, pacing)) {
        // A read after Stop is evidence only: stored, never shown live.
        const stoppedBefore = input.signal?.aborted === true;
        const shown = !stoppedBefore && ev.payload?.["buffered"] !== true;
        if (shown) safeInvoke(input.onHarnessEvent, ev);
        const worked =
          telemetry.outputMarkers.sawAgentProgress ||
          answer.hasFinal() ||
          ev.request_refusal?.kind === "delivery_unknown";
        const mismatch = otherSession(ev, spec.resume_session_id, adapter, worked);
        if (args.laneRun && !stoppedBefore && !mismatch) {
          observeSession(lane, ev, { originCwd });
          if (ev.type === "started") session = ev;
        }
        observeAuthSwitch(log, adapter.id, attemptId, ev);
        // Re-sampled: the callback above may itself have pressed Stop.
        log.emit(
          "harness.event",
          harnessEventPayload(adapter.id, attemptId, ev, stoppedBefore, spec),
          shown && !input.signal?.aborted,
        );
        appendHarnessEvent(attemptEventsPath, ev);
        // The bounded Stop drain retains physical facts, never answer material.
        observeAttemptTelemetry(telemetry, ev, input.signal?.aborted);
        if (input.signal?.aborted) continue;
        if (mismatch) {
          harnessError = redactSecrets(mismatch);
          session = null;
          if (args.laneRun && !worked) rejectThreadSession(input, adapter.id, spec);
          if (ev.type === "started") onAbort();
          break;
        }
        if (ev.rate_limit)
          lastLimit = {
            resetsAt: ev.rate_limit.resets_at ?? null,
            constraintId: ev.rate_limit.constraint_id ?? null,
            reopening: ev.rate_limit.reopening ?? null,
          };
        // Recovery or a different typed refusal supersedes the last quota limit.
        else if (marksAgentProgress(ev) || endsPendingLimit(ev)) lastLimit = null;
        if (ev.plan_progress) {
          log.emit("plan.progress", {
            attempt_id: attemptId,
            harness_id: adapter.id,
            items: ev.plan_progress.items,
          });
        }
        observeBudgetSignals(ledger, log, adapter.id, attemptId, ev, budgetSignalState);
        deps.quotaEventSink?.(adapter.id, ev);
        const spend = observeUsageSpend(
          ev,
          (type, payload) => log.emit(type, payload),
          adapter.id,
          attemptId,
          telemetry.usageCost,
        );
        cost += spend.costUsd;
        costEstimated ||= spend.estimated;
        const streamDenial = updateProcessingStreamHold(
          spec,
          telemetry.usageCost,
          ledger,
          lease.lease!.lease_id,
          adapter.id,
          attemptId,
        );
        if (streamDenial) {
          processingDenial = streamDenial;
          harnessError = streamDenial.reason;
          onAbort();
          break;
        }
        answer.observe(ev);
        if (ev.type === "error")
          harnessError = ev.error ? redactSecrets(ev.error) : "harness emitted an error";
      }
    }
  } catch (error) {
    harnessError = safeErrorMessage(error);
    declared = declaredFailure(error);
    if (error instanceof ProcessingBudgetAdmissionError) processingDenial = error.denial;
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    if (!physicalStarted) ledger.cancel(lease.lease!.lease_id);
    else
      settleGrantedAttemptLease({
        ledger,
        leaseId: lease.lease?.lease_id ?? "",
        attemptId,
        harnessId: adapter.id,
        costUsd: cost,
        costEstimated,
        authMode: telemetry.authMode,
        usageCost: telemetry.usageCost,
        preStreamFailureSource: "planner-pre-stream",
      });
  }
  await recordPlanSession(join(paths.attemptsDir, attemptId), adapter, spec, session);

  // Retain typed refusal evidence for dispatch even when the stream throws.
  if (telemetry.requestRefusal) {
    declared = requestRefusalFailure(telemetry.requestRefusal);
    harnessError ??= telemetry.requestRefusal.kind;
  }
  const deferred =
    args.laneRun && !session && !processingDenial && !answer.machineText()
      ? deferMissingPlanSession(input, adapter.id, spec, telemetry, harnessError)
      : null;
  const modeRefusal =
    deferred ||
    input.signal?.aborted ||
    processingDenial ||
    telemetry.requestRefusal ||
    telemetry.billingRefused
      ? null
      : reasoningModeTerminal(spec, telemetry.effortResolution);
  if (deferred) {
    declared = { category: "harness_error", code: null, resetsAt: null, nextActions: [deferred] };
    harnessError = `${deferred} ${harnessError}`;
  } else if (modeRefusal) {
    declared = declaredFailure(modeRefusal);
    harnessError = redactSecrets(
      telemetry.effortResolution?.reason ?? harnessError ?? modeRefusal.message,
    );
  }

  const planUnwrapped = unwrapAttemptAnswer(
    answer.machineText() ?? "",
    harnessError !== null && !answer.hasFinal(),
    planWorkMode,
    { sideToolReport: telemetry.sideToolWorkReport ?? undefined },
  );
  const planText = planUnwrapped.deliverable;
  const hasPlanText = planText.trim().length > 0;
  const harnessFailedBeforeReport = harnessError !== null;
  const webBlocked = !deferred && !modeRefusal && webUnsatisfied(telemetry);
  if (!harnessError && webBlocked) harnessError = webEvidenceFailure(telemetry.web);
  harnessError ??= unrecoveredToolErrorFailure(unrecoveredToolErrors(telemetry), hasPlanText);
  const finalized = finalizeAttempt({
    deliverableEvidence: hasPlanText,
    harnessErrored: harnessError !== null && !webBlocked,
    workReport: planUnwrapped.workReport,
    workReportSource: planUnwrapped.source,
    workReportViolation: planUnwrapped.contractViolation,
    workReportUnverified: planUnwrapped.unverified ?? null,
    interruption: attemptInterruption(telemetry),
  });
  if (!harnessError && finalized.outcomeClass === "contract_failure") {
    harnessError = `work_report contract: ${planUnwrapped.contractViolation}`;
  }
  if (!harnessError && finalized.outcomeClass === "interrupted") {
    harnessError = interruptionDetail(finalized.reason);
  }
  const attemptError =
    harnessError ??
    (finalized.deliverablePresent ? null : "planner produced no plan text") ??
    (input.signal?.aborted ? "planner cancelled" : null);
  if (attemptError && telemetry.lastCreditSessionId && !telemetry.tryQuotaRefusal)
    telemetry.creditContinuationStopped = true;
  // A stricter cause (context, contract, other typed refusal, Stop) takes priority.
  const pinnedId = input.credentialProfileId;
  const agyActionableLimit =
    adapter.id === "agy" && Boolean(lastLimit?.resetsAt || lastLimit?.reopening === "unknown");
  if (
    harnessFailedBeforeReport &&
    !telemetry.contextExhausted &&
    !loginRefused(telemetry) &&
    lastLimit &&
    (pinnedId != null || agyActionableLimit) &&
    !webBlocked &&
    !processingDenial &&
    !telemetry.billingRefused &&
    !telemetry.requestRefusal &&
    !input.signal?.aborted &&
    declared === undefined
  ) {
    const profile =
      spec.credential_profile ??
      (pinnedId != null
        ? { profile_id: pinnedId, credential_kind: "config_dir_login" as const }
        : null);
    const stopped = nonRotatingTypedLimitError({
      harness: adapter.id,
      profile,
      defaultRouteWasVendorNative: routed.authRouteEstimate === "local_session",
      policy: deps.profilePolicy?.(input.repoRoot, adapter.id) ?? { limit_action: "rotate" },
      pinned: pinnedId != null,
      policyTerminal: agyActionableLimit,
      model: spec.model_hint,
      limit: lastLimit,
      afterProgress: telemetry.outputMarkers.sawAgentProgress,
    });
    if (stopped?.error) declared = declaredFailure(stopped.error);
  }
  setAttemptOutcome(telemetry, {
    deliverablePresent: finalized.deliverablePresent,
    gatesPassed: null,
    harnessErrored: (harnessError !== null && !webBlocked) || finalized.harnessErrored,
    webRequiredUnsatisfied: webBlocked,
    workState: finalized.workState,
  });
  if (attemptError) {
    log.emit("harness.completed", {
      harness_id: adapter.id,
      attempt_id: attemptId,
      status: webBlocked ? "blocked" : "failed",
      error: attemptError,
      ...telemetrySummary(telemetry),
    });
    return {
      attemptId,
      harnessId: adapter.id,
      status: webBlocked ? "blocked" : "failed",
      outcomeClass: finalized.outcomeClass,
      error: attemptError,
      harnessFailedBeforeReport,
      reportProblem: planUnwrapped.reportProblem,
      text: hasPlanText ? planText : null,
      telemetry,
      budgetDenied: processingDenial !== null,
      ...(processingDenial ? { budgetDenial: processingDenial } : {}),
      ...(declared?.category || declared?.code ? { declaredFailure: declared } : {}),
    };
  }
  log.emit("harness.completed", {
    harness_id: adapter.id,
    attempt_id: attemptId,
    status: "success",
    ...telemetrySummary(telemetry),
  });
  return {
    attemptId,
    harnessId: adapter.id,
    status: "success",
    outcomeClass: finalized.outcomeClass,
    error: null,
    harnessFailedBeforeReport,
    reportProblem: planUnwrapped.reportProblem,
    text: planText,
    telemetry,
    budgetDenied: false,
  };
}
