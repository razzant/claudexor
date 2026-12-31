import { RunPreparationError } from "@claudexor/core";
import { ProcessingBudgetAdmissionError } from "./processing-dispatch.js";
import { classifyBudgetFailure } from "./budgetFailure.js";
import { join } from "node:path";
import { cancelReasonFromSignalToken } from "./runTerminals.js";
import type { ArtifactStore } from "@claudexor/artifact-store";
import type { EventLog } from "@claudexor/event-log";
import {
  RunFailure,
  RunFailureCode,
  cancelSummaryOf,
  type ModeKind,
  type RunOutcomeFacts,
  type RunReason,
  type RunResumable,
  type VendorFailureEvidence,
  type PoolAttemptFailure,
  HarnessRequestRefusal,
  QuotaRefusal,
  RawContextShortfall,
} from "@claudexor/schema";
import { orderedAppender, redactSecrets } from "@claudexor/util";
import { poolFailure, redactVendorFailure, lastVendorSentence } from "./pool-attempt-evidence.js";
import { inputFailureActions, notRetryableActions, vendorFailureAction } from "./harnessFailure.js";
import type { OrchestratorResult } from "./orchestrator.js";
import { resumableTerminal, type ContinuityTerminalFacts } from "./continuity-terminal.js";
import { terminalOutcomeFacts } from "./terminalOutcome.js";
import { captureInventorySummary } from "./captureRefusal.js";
import { unsavedOutputLines } from "./producedOmissions.js";

export const MEDIA_DELIVERY_WARNING =
  "The request with native media was attempted and may have reached the provider, but no usable answer came back; it may have been processed and billed, so it was not re-sent automatically or on another account";

/** A cancelled attempt may only have drained this into telemetry, not its error result. */
export function lastUnknownMediaDelivery(
  attempts: readonly { telemetry?: { requestRefusal?: HarnessRequestRefusal | undefined } }[],
) {
  return attempts
    .map((attempt) => attempt.telemetry?.requestRefusal)
    .findLast((refusal) => refusal?.kind === "delivery_unknown");
}

export function writeFailure(
  store: ArtifactStore,
  paths: ReturnType<ArtifactStore["runPaths"]>,
  failure: {
    phase: string;
    category: string;
    /** Machine-readable sub-code (typed budget-denial reason); null/omitted when
     * the category alone is sufficient. Consumed by surfaces to pick remediation
     * without parsing safeMessage (QA-050). */
    code?: RunFailureCode | null;
    safeMessage: string;
    harnessId?: string | null;
    /** The failure's author only; a reference to inspect belongs in rawDetailRef. */
    attemptId?: string | null;
    rawDetailRef?: string;
    logRefs?: string[];
    eventRefs?: string[];
    runDir?: string;
    /** Structural reopen time for a windowed refusal (spent subscription
     * quota); null/omitted when the failure has no such time. */
    resetsAt?: string | null;
    /** The vendor's own typed failure for the attempt this record speaks for;
     * null/omitted when no vendor-typed evidence exists. Opaque evidence. */
    vendorFailure?: VendorFailureEvidence | null;
    requestRefusal?: HarnessRequestRefusal;
    /** Typed sizes behind `raw_context_exceeds_window` (#147). */
    rawContextShortfall?: RawContextShortfall;
    captureFailure?: RunFailure["captureFailure"];
    /** Every failed try with its own account, in order (empty = none). */
    poolAttempts?: readonly PoolAttemptFailure[];
    /** Typed basis of a quota-admission refusal (#318); omitted otherwise. */
    quotaRefusal?: QuotaRefusal;
    credentialReadiness?: RunFailure["credentialReadiness"];
    nextActions?: string[];
  },
): void {
  const vendor = failure.vendorFailure ?? null;
  const outdated =
    failure.requestRefusal?.kind === "vendor_cli_too_old" ? failure.requestRefusal : null;
  const installation = [
    outdated?.binary_path,
    outdated?.installed_version && `(reported version ${outdated.installed_version})`,
  ]
    .filter(Boolean)
    .join(" ");
  store.writeYaml(join(paths.finalDir, "failure.yaml"), {
    phase: failure.phase,
    category: failure.category,
    code: failure.code ?? null,
    harnessId: failure.harnessId ?? null,
    attemptId: failure.attemptId ?? null,
    // Every writer names an attempt only when it is the failure's author (a
    // terminal over several failed attempts passes none), so the name is the proof.
    ...(failure.attemptId ? { attemptIsAuthor: true } : {}),
    safeMessage: redactSecrets(failure.safeMessage),
    lastVendorError:
      failure.poolAttempts?.at(-1)?.lastVendorError ??
      (vendor?.message ? lastVendorSentence(vendor.message) : null),
    rawDetailRef: failure.rawDetailRef ?? null,
    logRefs: failure.logRefs ?? [],
    eventRefs: failure.eventRefs ?? [],
    runDir: failure.runDir ?? paths.root,
    resetsAt: failure.resetsAt ?? null,
    ...(failure.requestRefusal ? { requestRefusal: failure.requestRefusal } : {}),
    ...(failure.rawContextShortfall ? { rawContextShortfall: failure.rawContextShortfall } : {}),
    ...(failure.captureFailure ? { captureFailure: failure.captureFailure } : {}),
    ...(failure.quotaRefusal ? { quotaRefusal: failure.quotaRefusal } : {}),
    ...(failure.credentialReadiness ? { credentialReadiness: failure.credentialReadiness } : {}),
    // Vendor failure text is a diagnostic derivative: masked like safeMessage (INV-146).
    vendorFailure: vendor && redactVendorFailure(vendor),
    poolAttempts: (failure.poolAttempts ?? []).map((row) => ({
      ...row,
      profileDisplayName: row.profileDisplayName && redactSecrets(row.profileDisplayName),
      error: redactSecrets(row.error),
      vendorFailure: row.vendorFailure && redactVendorFailure(row.vendorFailure),
    })),
    nextActions: [
      ...new Set([
        ...(failure.quotaRefusal?.basis === "owner_reserve"
          ? [
              failure.resetsAt == null
                ? "Your reserve leaves no quota for new work. Choose another account or change the reserve in Settings"
                : "Your saved quota reserve (headroom_threshold or the account's weekly reserve) holds the account back, not a provider limit; wait for the reset, choose another account, or change the reserve in Settings",
            ]
          : []),
        // An untyped harness failure names the vendor's own record first; a
        // typed refusal keeps its own remedy (#633).
        ...(vendor &&
        failure.category === "harness_error" &&
        !failure.code &&
        !failure.requestRefusal &&
        !failure.quotaRefusal
          ? [vendorFailureAction(vendor)]
          : []),
        ...(inputFailureActions(failure) ??
          (failure.code === "vendor_cli_too_old"
            ? [
                `Update the Claude Code CLI${installation ? ` at ${installation}` : ""}`,
                "Use harness maintenance Update for claude (CLI: claudexor harness update claude --yes), then decide whether to retry the requested model",
                "Open diagnostics",
              ]
            : failure.code === "credential_source_unconfirmed"
              ? [
                  "Check the vendor's own configuration for a per-model API key or managed policy that replaces session login; Claudexor does not read or change it",
                  "Retry once the vendor reports session login, or choose another model or account",
                ]
              : failure.requestRefusal?.kind === "vendor_not_retryable"
                ? notRetryableActions(failure.requestRefusal)
                : failure.requestRefusal?.kind === "delivery_unknown"
                  ? [
                      MEDIA_DELIVERY_WARNING,
                      ...(failure.requestRefusal.vendor_refusal
                        ? notRetryableActions(failure.requestRefusal.vendor_refusal)
                        : []),
                      "Check the provider's activity log before running it again; a retry is a new request and may consume quota or credits",
                    ]
                  : failure.requestRefusal?.kind === "provider_refused"
                    ? failure.requestRefusal.source === "claude_stdout"
                      ? [
                          "The provider refused this request instead of answering it; Claudexor did not retry, continue or send it from another account",
                          "Review the request or choose another model or harness before running it again; a new run is a new paid request",
                        ]
                      : [
                          "The provider refused this request instead of answering it; it was not retried, continued or sent from another account",
                          "Read the refusal in final/retained-output.md before changing the request or running it again; a new run is a new paid request",
                        ]
                    : failure.code === "raw_context_exceeds_window"
                      ? [
                          "Choose a model with a larger context window",
                          "Reduce context.mandatory_files in the project's .claudexor/config.yaml",
                          "Or use a harness that reads project files itself",
                        ]
                      : failure.code === "model_selection_required"
                        ? [
                            "List the route's models with `claudexor models --harness <id>`",
                            "Save one once with `claudexor settings set harness.<id>.default_model <model>`, or pass it for this run",
                          ]
                        : (failure.nextActions ?? []))),
        ...(failure.captureFailure ? (failure.nextActions ?? []) : []),
      ]),
    ],
  });
}

/** The typed provenance an error declared about its own terminal. */
export interface DeclaredFailure {
  preparationRefused?: true;
  requestRefusal?: HarnessRequestRefusal;
  quotaRefusal?: QuotaRefusal;
  rawContextShortfall?: RawContextShortfall;
  category?: RunFailure["category"];
  credentialReadiness?: RunFailure["credentialReadiness"];
  nextActions?: string[];
  code: RunFailureCode | null;
  resetsAt: string | null;
}

export function requestRefusalFailure(requestRefusal: HarnessRequestRefusal): DeclaredFailure {
  return {
    category:
      requestRefusal.kind === "input_too_large" ||
      requestRefusal.kind === "process_argument_too_large"
        ? "validation"
        : requestRefusal.kind === "vendor_not_retryable" ||
            requestRefusal.kind === "delivery_unknown" ||
            requestRefusal.kind === "provider_refused"
          ? "harness_error"
          : "harness_unavailable",
    code: requestRefusal.kind,
    resetsAt: null,
    requestRefusal,
  };
}

/**
 * The typed provenance an ERROR carries about its own terminal.
 *
 * A refusal that knows exactly what it is (a spent quota window, and when it
 * reopens) must not be flattened into `internal` / `code: null` just because it
 * travelled as an exception: the terminal then states less than the thrower
 * knew, and the only remaining signal is prose. `failTerminally` already read
 * `code` this way; category and reset time follow the same rule. Everything is
 * validated against the schema, so an unrelated error carrying a `category`
 * property of its own cannot smuggle in a bogus classification.
 *
 * `CandidateRun` keeps typed refusals across the per-slot catch, including
 * local preparation failures without a wire code.
 */
export function declaredFailure(err: unknown): DeclaredFailure {
  const record = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  const code = RunFailureCode.safeParse(record["code"]);
  const category = RunFailure.shape.category.safeParse(record["category"]);
  const resetsAt = RunFailure.shape.resetsAt.safeParse(record["resetsAt"]);
  const refusal = HarnessRequestRefusal.safeParse(record["requestRefusal"]);
  const quota = QuotaRefusal.safeParse(record["quotaRefusal"]);
  const shortfall = RawContextShortfall.safeParse(record["rawContextShortfall"]);
  const readiness = RunFailure.shape.credentialReadiness.safeParse(record["credentialReadiness"]);
  const actions = RunFailure.shape.nextActions.safeParse(record["nextActions"]);
  return {
    ...(err instanceof RunPreparationError ? { preparationRefused: true as const } : {}),
    ...(readiness.success && readiness.data ? { credentialReadiness: readiness.data } : {}),
    ...(actions.success && actions.data.length ? { nextActions: actions.data } : {}),
    ...(typeof record["category"] === "string" && category.success
      ? { category: category.data }
      : {}),
    code: code.success ? code.data : null,
    resetsAt: resetsAt.success ? resetsAt.data : null,
    ...(refusal.success ? { requestRefusal: refusal.data } : {}),
    ...(quota.success ? { quotaRefusal: quota.data } : {}),
    ...(shortfall.success ? { rawContextShortfall: shortfall.data } : {}),
  };
}

/**
 * A run event that did not land is part of the run's failure, never a second
 * throw out of its terminal (#704). A terminal takes the failure its journal
 * holds for a line nobody awaited before it appends its own lines, so they
 * still append, and states it with any failure the failure net consumed under
 * the run directory (`consumed`). Returns the statement, or "" when there is none.
 */
function lostEventsStatement(eventsPath: string, consumed: readonly unknown[] = []): string {
  const failures = [...consumed];
  try {
    orderedAppender.throwHeld(eventsPath);
  } catch (error) {
    failures.push(error);
  }
  const messages = failures
    .flatMap((failure) => (failure instanceof AggregateError ? failure.errors : [failure]))
    .map((cause) => redactSecrets(cause instanceof Error ? cause.message : String(cause)));
  return messages.length > 0
    ? `Run events did not reach the journal: ${[...new Set(messages)].join("; ")}`
    : "";
}

/**
 * The one statement of a cancellation, shared by every cancelled terminal: the
 * cancel first (a STRING abort reason, e.g. the maxSeconds deadline, is named),
 * then the run's earlier failed tries; `markdown` is its summary.md.
 */
export function cancellationStatement(
  runId: string,
  mode: ModeKind,
  cancelSignal: AbortSignal | undefined,
  attempts: readonly (ContinuityTerminalFacts & {
    telemetry?: { requestRefusal?: HarnessRequestRefusal | undefined };
  })[],
  /** A media POST of unknown outcome the prepared record already states, when
   * the attempts no longer carry it. */
  recordedMediaRefusal?: HarnessRequestRefusal,
): {
  cancelReason?: string;
  summary: string;
  markdown: string;
  poolAttempts: PoolAttemptFailure[];
  /** A media POST that may have been billed: every cancelled terminal states it. */
  mediaRefusal?: HarnessRequestRefusal;
} {
  const cancelReason =
    typeof cancelSignal?.reason === "string" && cancelSignal.reason
      ? cancelSignal.reason
      : undefined;
  const { message, poolAttempts } = poolFailure(cancelSummaryOf(cancelReason), attempts);
  const mediaRefusal =
    lastUnknownMediaDelivery(attempts) ??
    (recordedMediaRefusal?.kind === "delivery_unknown" ? recordedMediaRefusal : undefined);
  const summary = mediaRefusal ? `${message}\n\n${MEDIA_DELIVERY_WARNING}` : message;
  return {
    ...(cancelReason ? { cancelReason } : {}),
    summary,
    markdown: `# Run ${runId} (${mode})\n\n- Lifecycle: cancelled${cancelReason ? `\n- Reason: ${cancelReason}` : ""}${unsavedOutputLines(attempts)}\n\n${summary}\n`,
    poolAttempts,
    ...(mediaRefusal ? { mediaRefusal } : {}),
  };
}

/** The cancelled terminal's failure record for a media POST of unknown outcome:
 * the cancellation's category and statement, the refusal's code and actions.
 * A record already prepared with capture facts keeps them and its references,
 * as `clearFailureArtifact` would, beside the media warning; `prepared` is that
 * record as its caller read it (null: known absence; omitted: read here once). */
export function writeCancelledMediaFailure(
  store: ArtifactStore,
  paths: ReturnType<ArtifactStore["runPaths"]>,
  statement: { summary: string; poolAttempts: PoolAttemptFailure[] },
  mediaRefusal: HarnessRequestRefusal,
  prepared?: RunFailure | null,
): RunFailure["phase"] {
  const kept = RunFailure.safeParse(
    prepared !== undefined ? prepared : store.readYaml(join(paths.finalDir, "failure.yaml")),
  );
  const capture = kept.success && kept.data.captureFailure ? kept.data : undefined;
  const phase = capture ? capture.phase : "harness";
  writeFailure(store, paths, {
    phase,
    category: "cancelled",
    code: "delivery_unknown",
    requestRefusal: mediaRefusal,
    safeMessage: statement.summary,
    poolAttempts: statement.poolAttempts,
    ...(capture
      ? {
          harnessId: capture.harnessId,
          attemptId: capture.attemptIsAuthor ? capture.attemptId : null,
          ...(capture.rawDetailRef ? { rawDetailRef: capture.rawDetailRef } : {}),
          logRefs: capture.logRefs,
          eventRefs: capture.eventRefs,
          ...(capture.runDir ? { runDir: capture.runDir } : {}),
          captureFailure: capture.captureFailure,
          nextActions: capture.nextActions,
        }
      : {}),
  });
  return phase;
}

/**
 * Terminal result for a cancelled run: emits run.failed with status
 * "cancelled" so every mode ends consistently. `writeTelemetry` carries the
 * PARTIAL attempt telemetry collected before the abort — a cancelled run
 * must still account for what it spent and observed; it used to be
 * written only by convergence.
 */
export function cancelledResult(
  log: EventLog,
  runId: string,
  taskId: string,
  mode: ModeKind,
  runDir: string,
  candidates: { attemptId: string; harnessId: string; status: string }[],
  writeTelemetry?: () => void,
  spendUsd?: number | null,
  /** The abort signal that ended the run: a STRING reason (an engine clock:
   * `wall_clock_exceeded` or `run_deadline_expired`) is surfaced; a plain
   * user cancel aborts with a DOMException reason and stays a bare cancel. */
  cancelSignal?: AbortSignal,
  /** Materializes the diagnostic summary the output.ready below announces. */
  store?: ArtifactStore,
  /** A prepared result may already carry independent checks/review/work facts
   * when cancellation wins during the Delegate terminal barrier. */
  priorFacts?: RunOutcomeFacts,
  /** The attempt's continuation facts (cause wall_clock/cancelled, carriers), when any. */
  resumable?: RunResumable | null,
  /** The run's attempts: their earlier failed tries stay diagnostic history
   * beside the cancellation (a cancelled try has no row; no failure record). */
  attempts?: readonly (ContinuityTerminalFacts & {
    telemetry?: { requestRefusal?: HarnessRequestRefusal | undefined };
  })[],
  /** Landing failures the failure net consumed under the run directory (#704). */
  lostEvents?: readonly unknown[],
  /** The failure record written beside the cancellation (a capture that could
   * not be kept): the summary states it and the event references it. */
  failure?: { phase: string; detail: string },
): OrchestratorResult {
  if (writeTelemetry) {
    try {
      writeTelemetry();
    } catch {
      /* partial telemetry is best-effort on the cancel path */
    }
  }
  const statement = cancellationStatement(runId, mode, cancelSignal, attempts ?? []);
  const { cancelReason, mediaRefusal, poolAttempts } = statement;
  // A lost run event is stated beside the cancellation, which it does not change.
  const lost = lostEventsStatement(join(runDir, "events.jsonl"), lostEvents);
  const notes = [failure?.detail, lost].filter(Boolean).join("\n\n");
  const summaryText = notes ? `${statement.summary}\n\n${notes}` : statement.summary;
  const markdown = notes ? `${statement.markdown}\n${notes}\n` : statement.markdown;
  // Materialize the diagnostic summary BEFORE announcing it — output.ready must
  // point at a file that exists (partial-output honesty), and it must precede
  // the terminal in every mode (INV-116).
  let summaryWritten = false;
  if (store) {
    try {
      store.writeText(join(runDir, "final", "summary.md"), markdown);
      summaryWritten = true;
    } catch {
      /* best-effort: a write failure must not mask the cancel terminal */
    }
  }
  let phase = failure?.phase;
  if (store && !failure && mediaRefusal) {
    try {
      // A capture record kept beside the cancellation keeps its facts.
      phase = writeCancelledMediaFailure(
        store,
        store.runPaths(runId),
        { summary: summaryText, poolAttempts },
        mediaRefusal,
      );
    } catch {
      // The diagnostic summary still carries the warning if this write failed.
    }
  }
  // output.ready is EVIDENCE (release wave sol #3): announce the summary only
  // when the file actually materialized — a failed write still gets its
  // terminal below, just without a pointer to a nonexistent artifact.
  if (summaryWritten) {
    log.emit("output.ready", { kind: "summary", path: "final/summary.md", state: "diagnostic" });
  }
  const cancelFacts = terminalOutcomeFacts(
    priorFacts,
    "cancelled",
    cancelReasonFromSignalToken(cancelReason),
  );
  if (resumable && store) store.writeYaml(join(runDir, "final", "resumable.yaml"), resumable);
  log.emit("run.failed", {
    lifecycle: "cancelled",
    facts: cancelFacts,
    reason: cancelFacts.reason,
    ...(cancelReason ? { cancel_reason: cancelReason } : {}),
    ...(attempts ? { pool_attempts: poolAttempts } : {}),
    ...(resumable ? { resumable } : {}),
    ...(phase ? { phase, failure_ref: "final/failure.yaml" } : {}),
  });
  return {
    runId,
    taskId,
    mode,
    lifecycle: "cancelled",
    facts: cancelFacts,
    winner: null,
    runDir,
    summary: summaryText,
    candidates,
    ...(spendUsd !== undefined ? { spendUsd } : {}),
    ...(cancelReason ? { cancelReason } : {}),
  };
}

/**
 * Shared post-announce failure terminal. Unexpected throws use its internal
 * defaults; known callers may supply narrow typed provenance. Every run ends
 * with failure.yaml + summary + a terminal run.failed event.
 */
export function failTerminally(
  log: EventLog,
  store: ArtifactStore,
  paths: ReturnType<ArtifactStore["runPaths"]>,
  runId: string,
  taskId: string,
  mode: ModeKind,
  phase: string,
  err: unknown,
  spendUsd?: number | null,
  failureMeta: {
    category?: "harness_error" | "internal" | "project";
    captureFailure?: RunFailure["captureFailure"];
    harnessId?: string;
    attemptId?: string;
    rawDetailRef?: string;
    nextActions?: string[];
    /** Actions that follow this terminal's own remedy (an earlier record's capture actions). */
    followUps?: readonly string[];
    /** Statements that follow the cause (a refused publication of a candidate's files). */
    statements?: readonly string[];
    priorFacts?: RunOutcomeFacts;
    /** The leading cause's own reason when the phase does not name it (capture refusal). */
    reason?: RunReason;
    continuity?: readonly ContinuityTerminalFacts[];
    /** Every attempt whose failed tries this terminal names (default: `continuity`). */
    attempts?: readonly ContinuityTerminalFacts[];
    /** Landing failures the failure net consumed under the run directory (#704). */
    lostEvents?: readonly unknown[];
  } = {},
): OrchestratorResult {
  const budget =
    err instanceof ProcessingBudgetAdmissionError
      ? classifyBudgetFailure({ denial: err.denial, terminal: null })
      : null;
  if (budget) phase = budget.phase;
  // A failure held for the run's earlier lines is stated here and taken first,
  // so this terminal's own output and run.failed still append.
  const lost = lostEventsStatement(paths.eventsPath, failureMeta.lostEvents);
  const cause = [
    budget?.safeMessage ?? redactSecrets(err instanceof Error ? err.message : String(err)),
    ...(failureMeta.statements ?? []),
  ].join("\n");
  const attempts = failureMeta.attempts ?? failureMeta.continuity ?? [];
  const { message, poolAttempts } = poolFailure(lost ? `${cause}\n\n${lost}` : cause, attempts);
  const declared = declaredFailure(err);
  const failFacts = terminalOutcomeFacts(
    failureMeta.priorFacts,
    "failed",
    budget?.reason ??
      failureMeta.reason ??
      (phase === "workspace" ? "workspace_unavailable" : "harness_failed"),
  );
  store.writeText(
    join(paths.finalDir, "summary.md"),
    `# Run ${runId} (${mode})\n\n- Lifecycle: failed${failFacts.reason ? ` (${failFacts.reason})` : ""}\n- Phase: ${phase}${unsavedOutputLines(attempts)}\n\n${message}\n${captureInventorySummary(failureMeta.captureFailure)}`,
  );
  writeFailure(store, paths, {
    phase,
    category: budget?.category ?? declared.category ?? failureMeta.category ?? "internal",
    code: declared.code,
    harnessId: budget?.harnessId ?? failureMeta.harnessId,
    attemptId: budget?.attemptId ?? failureMeta.attemptId,
    safeMessage: message,
    rawDetailRef: failureMeta.rawDetailRef,
    captureFailure: failureMeta.captureFailure,
    runDir: paths.root,
    resetsAt: declared.resetsAt,
    requestRefusal: declared.requestRefusal,
    quotaRefusal: declared.quotaRefusal,
    rawContextShortfall: declared.rawContextShortfall,
    credentialReadiness: declared.credentialReadiness,
    poolAttempts,
    nextActions: [
      ...(budget?.nextActions ??
        failureMeta.nextActions ??
        declared.nextActions ?? ["Open diagnostics", "Retry the run"]),
      ...(failureMeta.followUps ?? []),
    ],
  });
  log.emit("output.ready", { kind: "summary", path: "final/summary.md", state: "diagnostic" });
  log.emit("run.failed", {
    lifecycle: "failed",
    facts: failFacts,
    reason: failFacts.reason,
    phase,
    error: message,
    pool_attempts: poolAttempts,
    failure_ref: "final/failure.yaml",
    ...resumableTerminal(store, paths, failureMeta.continuity ?? [], true),
  });
  return {
    runId,
    taskId,
    mode,
    lifecycle: "failed",
    facts: failFacts,
    winner: null,
    runDir: paths.root,
    summary: message,
    candidates: [],
    ...(spendUsd !== undefined ? { spendUsd } : {}),
  };
}

/** What to do next after a cancelled run, by the reason it was cancelled for. */
export function cancelledNextActions(reason: RunReason | null | undefined): string[] {
  switch (reason) {
    case "wall_clock_exceeded":
      return [
        "Inspect the partial work kept from before the deadline",
        "Increase --max-seconds or narrow the scope, then re-run",
      ];
    case "run_deadline_expired":
      return [
        // From the deadline on nothing is launched in the run's scope, its own
        // patch capture included: the work stays in the retained envelope.
        "Inspect the retained work area: no patch is captured after a run's deadline",
        "Start again with a later deadline, or renew it before it passes",
      ];
    default:
      return ["Retry if cancellation was accidental"];
  }
}
