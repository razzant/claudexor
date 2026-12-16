import { makeOutcomeFacts, type RunOutcomeFacts } from "@claudexor/schema";
import type { ArtifactStore, RunPaths } from "@claudexor/artifact-store";
import type { BudgetTerminal } from "@claudexor/budget";
import type { EventLog } from "@claudexor/event-log";
import type { AttemptTelemetry } from "./attemptTelemetry.js";
import {
  budgetFailureRecord,
  classifyBudgetFailure,
  type BudgetFailureMapping,
} from "./budgetFailure.js";
import { writeFailure } from "./runTerminals.js";

/**
 * D-16 plan terminal facts (extracted from planRun.ts so the plan finalizer does
 * not absorb the work_state fold — complexity ratchet). The plan finalizer
 * previously ALWAYS emitted a clean succeeded and ignored the winning planner /
 * merge attempt's model-attested work_state; a capable route that reported
 * needs_input / incomplete or exhausted its context then read as done and exited
 * 0. This folds the WINNER's telemetry (selected by winnerAttemptId) into the
 * terminal facts — parity with the read-only report path (INV-116).
 */
export interface PlanTerminalFacts {
  planFacts: RunOutcomeFacts;
  planVetoed: boolean;
  budgetFailure: BudgetFailureMapping | null;
  /** The summary.md lifecycle bullet, honest about non-clean outcomes. */
  lifecycleLine: string;
  /** The plan-result summary suffix disclosing a veto/interruption ("" when clean). */
  summarySuffix: string;
}

/** As with Ask, the settled budget can fail a run that produced text. Otherwise
 * context exhaustion without a completion interrupts, and needs_input/incomplete
 * veto a clean exit without changing the succeeded lifecycle. */
export function resolvePlanTerminalFacts(
  attemptTelemetries: { attemptId: string; telemetry: AttemptTelemetry }[],
  winnerAttemptId: string | null,
  budgetTerminal: BudgetTerminal,
): PlanTerminalFacts {
  const winnerTelemetry = attemptTelemetries.find(
    (t) => t.attemptId === winnerAttemptId,
  )?.telemetry;
  const winnerWorkState = winnerTelemetry?.outcome?.workState;
  if (budgetTerminal) {
    const budgetFailure = classifyBudgetFailure({ denial: null, terminal: budgetTerminal });
    return {
      planFacts: makeOutcomeFacts("failed", {
        reason: budgetFailure.reason,
        noChanges: true,
        ...(winnerWorkState ? { work_state: winnerWorkState } : {}),
      }),
      planVetoed: false,
      budgetFailure,
      lifecycleLine: `- Lifecycle: failed (${budgetFailure.reason})`,
      summarySuffix: "",
    };
  }
  const planFacts =
    winnerTelemetry?.contextExhausted && winnerWorkState?.state !== "completed"
      ? makeOutcomeFacts("interrupted", { reason: "context_capacity_exhausted", noChanges: true })
      : winnerWorkState?.state === "needs_input" || winnerWorkState?.state === "incomplete"
        ? makeOutcomeFacts("succeeded", {
            noChanges: true,
            reason: winnerWorkState.state === "needs_input" ? "input_required" : "work_incomplete",
            work_state: winnerWorkState,
          })
        : winnerWorkState
          ? makeOutcomeFacts("succeeded", { noChanges: true, work_state: winnerWorkState })
          : makeOutcomeFacts("succeeded", { noChanges: true });
  const planVetoed =
    planFacts.work_state?.state === "needs_input" || planFacts.work_state?.state === "incomplete";
  const lifecycleLine =
    planFacts.lifecycle === "interrupted"
      ? "- Lifecycle: interrupted (context exhausted — partial plan)"
      : planVetoed
        ? `- Lifecycle: succeeded, ${planFacts.work_state?.state === "needs_input" ? "needs input" : "incomplete"} (plan only — no files changed)`
        : "- Lifecycle: succeeded (plan only — no files changed)";
  const summarySuffix = planVetoed
    ? ` — ${planFacts.work_state?.state === "needs_input" ? "needs input" : "incomplete"}`
    : planFacts.lifecycle === "interrupted"
      ? " — interrupted (context exhausted)"
      : "";
  return { planFacts, planVetoed, budgetFailure: null, lifecycleLine, summarySuffix };
}

/** Emit the terminal using the same budget mapping as a plan without text. */
export function emitPlanTerminal(
  store: ArtifactStore,
  paths: RunPaths,
  log: EventLog,
  { planFacts: facts, planVetoed, budgetFailure }: PlanTerminalFacts,
): void {
  if (facts.lifecycle !== "succeeded") {
    const failure = budgetFailure
      ? budgetFailureRecord(budgetFailure, { runDir: paths.root })
      : {
          phase: "harness",
          category: "harness_error",
          safeMessage: `plan ended ${facts.lifecycle}${facts.reason ? ` (${facts.reason.replaceAll("_", " ")})` : ""}`,
          runDir: paths.root,
          nextActions: ["Inspect the partial plan", "Re-run with a narrower scope"],
        };
    writeFailure(store, paths, failure);
    log.emit("run.failed", {
      lifecycle: facts.lifecycle,
      facts,
      reason: facts.reason,
      phase: failure.phase,
      ...(budgetFailure ? { error: budgetFailure.safeMessage } : {}),
      failure_ref: "final/failure.yaml",
    });
  } else if (planVetoed) {
    log.emit("run.blocked", { lifecycle: facts.lifecycle, facts, reason: facts.reason });
  } else {
    log.emit("run.completed", { lifecycle: facts.lifecycle, facts, reason: null });
  }
}
