import { join } from "node:path";
import type { ArtifactStore, RunPaths } from "@claudexor/artifact-store";
import type { BudgetLedger } from "@claudexor/budget";
import type { EventLog } from "@claudexor/event-log";
import {
  makeOutcomeFacts,
  type ModeKind,
  type FallbackReason,
  type ActiveTaskContract,
} from "@claudexor/schema";
import type { OrchestratorResult } from "./orchestrator.js";
import {
  createAttemptTelemetry,
  setAttemptOutcome,
  type AttemptTelemetry,
} from "./attemptTelemetry.js";
import { AskReadinessRefusal } from "./account-admission-refusal.js";
import {
  attemptInterruption,
  readOnlyNoSuccessTerminal,
  type AttemptInterruption,
} from "./attemptFinalize.js";
import { budgetFailureRecord, classifyBudgetFailure, type BudgetDenial } from "./budgetFailure.js";
import {
  declaredFailureSpeaks,
  threadRecoveryActions,
  unanimousDeclaredFailure,
} from "./candidateEvidence.js";
import {
  carryingAttempts,
  resumableTerminal,
  type ContinuityTerminalFacts,
} from "./continuity-terminal.js";
import {
  attemptCauseLines,
  attemptVendorFailure,
  failedAttemptsNextActions,
  withVendorCause,
} from "./harnessFailure.js";
import { poolFailure } from "./pool-attempt-evidence.js";
import { writeFailure, declaredFailure } from "./runTerminalResults.js";
import { safeErrorMessage } from "./runSupport.js";

/** One read-only (Ask/Plan chain or deep-scan scout) attempt as its terminals see it. */
export interface ReadonlyAttempt extends ContinuityTerminalFacts {
  attemptId: string;
  harnessId: string;
  status: "success" | "failed" | "blocked";
  report: string;
  error: string | null;
  telemetry: AttemptTelemetry;
  /** A local continuity failure ended the attempt; native failures are evidence, not its cause. */
  finishFailed?: boolean;
  /** QA-019: this scout was refused BEFORE spawn by the budget gate — it
   * belongs in the denominator/omissions but never ran the harness, so the
   * all-denied terminal still routes through the QA-050 budget classifier. */
  budgetDenied?: boolean;
  askRefusalReason?: FallbackReason;
  /** A5: the typed refusal (exhausted credential pool / spent window) this
   * attempt died on, so the chain terminal can speak it machine-readably. */
  declaredFailure?: ReturnType<typeof declaredFailure>;
}

/** Keep a refused scout in the denominator without inventing an adapter entry. */
export function readonlyAttemptNotSent(
  contract: ActiveTaskContract,
  ids: { attemptId: string; harnessId: string },
  refusal: { budget: string } | { cause: unknown },
): ReadonlyAttempt & { error: string } {
  const telemetry = createAttemptTelemetry(
    contract.external_context.policy,
    contract.external_context.web_required,
    contract.external_context.effective_mode,
  );
  const budgetDenied = "budget" in refusal;
  setAttemptOutcome(telemetry, {
    deliverablePresent: false,
    gatesPassed: null,
    harnessErrored: !budgetDenied,
    webRequiredUnsatisfied: false,
  });
  const declared = budgetDenied ? undefined : declaredFailure(refusal.cause);
  return {
    ...ids,
    status: "failed",
    report: "",
    error: budgetDenied
      ? `budget denied before spawn: ${refusal.budget}`
      : `read-only attempt setup failed: ${safeErrorMessage(refusal.cause)}`,
    telemetry,
    ...(budgetDenied ? { budgetDenied: true } : {}),
    ...(!budgetDenied && refusal.cause instanceof AskReadinessRefusal
      ? { askRefusalReason: refusal.cause.fallbackReason }
      : {}),
    ...(declared && declaredFailureSpeaks(declared) ? { declaredFailure: declared } : {}),
  };
}

interface ReadonlyTerminalContext {
  store: ArtifactStore;
  paths: RunPaths;
  log: EventLog;
  runId: string;
  taskId: string;
  mode: ModeKind;
  ledger: BudgetLedger;
  attempts: ReadonlyAttempt[];
  attemptTelemetries: { attemptId: string; harnessId: string; telemetry: AttemptTelemetry }[];
  budgetStopped: boolean;
  budgetDenial: BudgetDenial | null;
  writeTelemetry(): void;
}

/** A read-only chain with no successful attempt (QA-036/QA-050/A5). */
export function readOnlyChainFailureResult(
  input: ReadonlyTerminalContext & {
    fallbackReason: FallbackReason | null;
  },
): OrchestratorResult {
  const { store, paths, log, runId, taskId, mode, ledger, attempts, attemptTelemetries } = input;
  const { budgetStopped, budgetDenial } = input;
  const last = attempts[attempts.length - 1];
  const webBlocked =
    !last?.finishFailed &&
    !last?.askRefusalReason &&
    !threadRecoveryActions(last) &&
    attempts.some((a) => a.status === "blocked");
  // QA-050: a budget refusal is a BUDGET failure, not a harness one — route
  // it through the shared classifier so phase/category/code/route and the
  // remediation are budget-typed (never auth/setup) across every mode.
  const budgetMapping =
    budgetStopped && !webBlocked
      ? classifyBudgetFailure({ denial: budgetDenial, terminal: ledger.terminal() })
      : null;
  // A typed limit that ended the last attempt is its outcome (#299), below budget and web.
  const interruption =
    budgetMapping || webBlocked || last?.finishFailed ? null : attemptInterruption(last?.telemetry);
  // The last attempt speaks, with the vendor's own failure for its last try (#633).
  const vendor = last?.finishFailed
    ? null
    : attemptVendorFailure(attemptTelemetries, last?.attemptId);
  // An in-stream budget stop can be followed by a local finish failure.
  // Keep the actual stop reason: the generic denial copy assumes no dispatch.
  const budgetMessage =
    budgetMapping && last?.finishFailed && last.error !== null
      ? `${budgetDenial?.reason ?? budgetMapping.safeMessage}\n\n${last.error}`
      : budgetMapping?.safeMessage;
  const { message: singleError, poolAttempts } = poolFailure(
    budgetMessage ??
      (last?.error != null ? withVendorCause(last.error, vendor) : null) ??
      (budgetStopped ? "budget exhausted before any attempt" : "harness failed"),
    attempts,
  );
  if (input.fallbackReason || webBlocked) {
    log.emit("route.fallback.exhausted", {
      harness_id: last?.harnessId ?? null,
      attempt_id: last?.attemptId ?? null,
      reason: input.fallbackReason ?? "web_evidence_unsatisfied",
      error: singleError,
    });
  }
  const partialReport = [...attempts].reverse().find((a) => a.report)?.report ?? "";
  input.writeTelemetry();
  store.writeText(
    join(paths.contextDir, "context_error.md"),
    `# ${budgetMapping ? "Budget Denied" : interruption ? "Interrupted" : "Harness Error"}\n\n${singleError}\n`,
  );
  const roEventRefs = attempts.map((a) => `attempts/${a.attemptId}/events.jsonl`);
  if (budgetMapping) {
    writeFailure(store, paths, {
      ...budgetFailureRecord(budgetMapping, { eventRefs: roEventRefs, runDir: paths.root }),
      safeMessage: singleError,
      poolAttempts,
    });
  } else {
    // A5: the terminal already speaks with the LAST attempt's message; its
    // typed refusal rides along machine-readably instead of reducing to it.
    const roDeclared = webBlocked ? undefined : last?.declaredFailure;
    writeFailure(store, paths, {
      phase: "harness",
      category: webBlocked ? "policy" : (roDeclared?.category ?? "harness_error"),
      code: roDeclared?.code ?? null,
      harnessId: last?.harnessId,
      attemptId: last?.attemptId,
      safeMessage: singleError,
      eventRefs: roEventRefs,
      runDir: paths.root,
      resetsAt: roDeclared?.resetsAt ?? null,
      requestRefusal: roDeclared?.requestRefusal,
      quotaRefusal: roDeclared?.quotaRefusal,
      credentialReadiness: roDeclared?.credentialReadiness,
      vendorFailure: vendor,
      poolAttempts,
      // #31: auth/billing guidance must come from attempts whose cause is native.
      nextActions: last?.finishFailed
        ? ["Open diagnostics"]
        : interruption
          ? interruptionNextActions(interruption)
          : (roDeclared?.nextActions ?? failedAttemptsNextActions(attempts, attemptTelemetries)),
    });
  }
  // QA-036: re-check the DELIVERABLE through the shared finalizer helper —
  // a blocked Ask that produced NO answer can no longer read as a succeeded
  // "Needs review" run (exit 0); it is an honest failure (exit 1).
  const roTerminal = readOnlyNoSuccessTerminal({
    webBlocked,
    hasDeliverable: partialReport.trim().length > 0,
    budgetStopped,
    attemptsCount: attempts.length,
  });
  const terminalFacts = interruption
    ? makeOutcomeFacts("interrupted", { reason: interruption })
    : makeOutcomeFacts(roTerminal.lifecycle, {
        ...(roTerminal.review ? { review: roTerminal.review } : {}),
        reason: budgetMapping?.reason ?? roTerminal.reason,
      });
  const terminalHarnessId = budgetMapping?.harnessId ?? last?.harnessId;
  store.writeText(
    join(paths.finalDir, "summary.md"),
    `# Run ${runId} (${mode})\n\n- Harness: ${terminalHarnessId ?? "none"}\n- Lifecycle: ${terminalFacts.lifecycle}${terminalFacts.reason ? ` (${terminalFacts.reason})` : ""}\n\n${singleError}\n`,
  );
  log.emit("output.ready", { kind: "summary", path: "final/summary.md", state: "diagnostic" });
  if (terminalFacts.lifecycle === "succeeded") {
    log.emit("run.blocked", {
      lifecycle: terminalFacts.lifecycle,
      facts: terminalFacts,
      harness_id: terminalHarnessId,
      error: singleError,
      pool_attempts: poolAttempts,
      failure_ref: "final/failure.yaml",
      ...resumableTerminal(store, paths, carryingAttempts(attempts, paths.root), true),
    });
  } else {
    log.emit("run.failed", {
      lifecycle: terminalFacts.lifecycle,
      facts: terminalFacts,
      reason: terminalFacts.reason,
      phase: budgetMapping?.phase,
      harness_id: terminalHarnessId,
      error: singleError,
      pool_attempts: poolAttempts,
      failure_ref: "final/failure.yaml",
      ...resumableTerminal(store, paths, carryingAttempts(attempts, paths.root), true),
    });
  }
  return {
    spendUsd: ledger.spend(),
    runId,
    taskId,
    mode,
    lifecycle: terminalFacts.lifecycle,
    facts: terminalFacts,
    winner: null,
    runDir: paths.root,
    summary: singleError,
    candidates: attempts.map((a) => ({
      attemptId: a.attemptId,
      harnessId: a.harnessId,
      status: a.status,
    })),
  };
}

/** A deep scan whose every explorer failed: no synthesizable deliverable (QA-036). */
export function deepScanFailureResult(input: ReadonlyTerminalContext): OrchestratorResult {
  const { store, paths, log, runId, taskId, mode, ledger, attempts, attemptTelemetries } = input;
  const { budgetStopped, budgetDenial } = input;
  const blocked = attempts.some((a) => a.status === "blocked");
  // QA-050/QA-019: only a pure-denial scan may claim a budget failure.
  const scanBudgetMapping =
    budgetStopped && !blocked && attempts.every((a) => a.budgetDenied === true)
      ? classifyBudgetFailure({ denial: budgetDenial, terminal: ledger.terminal() })
      : null;
  // D-16 r8: ALL scouts stopped by a typed limit (context or the max-turns cap,
  // also when the vendor then exited non-zero) → the aggregate is interrupted.
  const limits = attempts.map((a) => (a.finishFailed ? null : attemptInterruption(a.telemetry)));
  const allInterrupted = attempts.length > 0 && limits.every((limit) => limit !== null);
  const scanFailFacts = allInterrupted
    ? makeOutcomeFacts("interrupted", { reason: limits[0]! })
    : makeOutcomeFacts("failed", {
        reason: scanBudgetMapping ? scanBudgetMapping.reason : "harness_failed",
      });
  const finishFailures = new Set(attempts.filter((a) => a.finishFailed).map((a) => a.attemptId));
  const nativeCauses = attemptTelemetries.filter((t) => !finishFailures.has(t.attemptId));
  const { message, poolAttempts } = poolFailure(
    scanBudgetMapping
      ? scanBudgetMapping.safeMessage
      : attemptCauseLines(attempts, nativeCauses).join("\n"),
    attempts,
  );
  input.writeTelemetry();
  if (scanBudgetMapping) {
    writeFailure(store, paths, {
      ...budgetFailureRecord(scanBudgetMapping, {
        eventRefs: attempts.map((a) => `attempts/${a.attemptId}/events.jsonl`),
        runDir: paths.root,
      }),
      safeMessage: message,
      poolAttempts,
    });
  } else {
    // Mixed causes stay generic; only unanimous evidence may name the scan's cause.
    const declared = blocked ? null : unanimousDeclaredFailure(attempts);
    // A lone scout is the failure's author; several scouts name no single one
    // (each keeps its own line, events and pool row), only a lane they all shared.
    const sole = attempts.length === 1 ? attempts[0] : undefined;
    const lanes = new Set(attempts.map((a) => a.harnessId));
    writeFailure(store, paths, {
      phase: "harness",
      category: blocked ? "policy" : (declared?.category ?? "harness_error"),
      code: declared?.code,
      attemptId: sole?.attemptId ?? null,
      harnessId: lanes.size === 1 ? (attempts[0]?.harnessId ?? null) : null,
      vendorFailure:
        sole && !sole.finishFailed ? attemptVendorFailure(nativeCauses, sole.attemptId) : null,
      resetsAt: declared?.resetsAt,
      requestRefusal: declared?.requestRefusal,
      quotaRefusal: declared?.quotaRefusal,
      safeMessage: message || "all explorers failed",
      eventRefs: attempts.map((a) => `attempts/${a.attemptId}/events.jsonl`),
      runDir: paths.root,
      poolAttempts,
      nextActions:
        finishFailures.size > 0 && finishFailures.size === attempts.length
          ? ["Open diagnostics"]
          : [
              ...failedAttemptsNextActions(
                attempts.filter((a) => a.status !== "success" && !a.finishFailed),
                nativeCauses,
              ).filter((a) => !a.startsWith("Retry")),
              "Reduce explore width",
              "Retry after setup",
            ],
    });
  }
  // QA-036: no successful explorer means no synthesizable deliverable.
  store.writeText(
    join(paths.finalDir, "summary.md"),
    `# Run ${runId} (${mode})\n\n- Lifecycle: ${scanFailFacts.lifecycle}${scanFailFacts.reason ? ` (${scanFailFacts.reason})` : ""}\n\n${message}\n`,
  );
  log.emit("output.ready", { kind: "summary", path: "final/summary.md", state: "diagnostic" });
  log.emit("run.failed", {
    lifecycle: scanFailFacts.lifecycle,
    facts: scanFailFacts,
    reason: scanFailFacts.reason,
    phase: scanBudgetMapping ? scanBudgetMapping.phase : "harness",
    error: message,
    pool_attempts: poolAttempts,
    failure_ref: "final/failure.yaml",
    ...resumableTerminal(store, paths, attempts, true),
  });
  return {
    spendUsd: ledger.spend(),
    runId,
    taskId,
    mode,
    lifecycle: scanFailFacts.lifecycle,
    facts: scanFailFacts,
    winner: null,
    runDir: paths.root,
    summary: message,
    candidates: attempts.map((a) => ({
      attemptId: a.attemptId,
      harnessId: a.harnessId,
      status: a.status,
    })),
  };
}

/** Remediation of a run a typed limit stopped: its partial output is evidence, never an answer. */
function interruptionNextActions(interruption: AttemptInterruption): string[] {
  return interruption === "turn_limit_reached"
    ? [
        "Inspect the retained partial output (final/retained-output.md)",
        "Continue this run (continueFrom) for more turns, or re-run without a max-turns limit",
      ]
    : [
        "Inspect the retained partial output (final/retained-output.md)",
        "Re-run with a narrower scope",
      ];
}
