import { lstatSync } from "node:fs";
import { join } from "node:path";
import {
  type AttemptExecutionEvidence,
  ControlBudgetSnapshot,
  PaidBudget,
  TaskContract,
  isTerminalLifecycle,
  type DecisionRecord,
} from "@claudexor/schema";
import { isVanishedErrno, safeArtifactRoot } from "./artifact-paths.js";
import { safeReadStructuredArtifact } from "./run-artifact-read.js";
import { paramsRecord, type DaemonRunRecord } from "./run-record.js";
import { projectionRead } from "./projection-context.js";
import { type RunEventsIntegrity, evidenceLevel } from "./run-timeline.js";
import { readRunEventFacts, type RunEventFacts } from "./run-event-facts.js";
import {
  type BudgetEventFold,
  controllableSpend,
  decisionCashAnchor,
  emptyBudgetFold,
  eventAttemptExecution,
  foldBudgetEvents,
  normalizeLegacyBudgetComponents,
  reportedCash,
  statesUnsettledAmounts,
} from "./budget-valuation.js";

/** Bounded readers pass their own event snapshot; complete projections pass,
 * or read, the run's folded event facts. */
export function budgetSnapshot(
  rec: DaemonRunRecord,
  decision: DecisionRecord | null,
  events?: Record<string, unknown>[] | RunEventFacts,
  integrity?: RunEventsIntegrity,
  maxBytes?: number,
): ControlBudgetSnapshot {
  return projectionRead(rec.runDir ?? rec.id, `budget:${maxBytes ?? "all"}`, () => {
    const facts = Array.isArray(events) ? undefined : (events ?? readRunEventFacts(rec));
    return computeBudgetSnapshot(
      rec,
      decision,
      facts?.budget ?? foldBudgetEvents(events as Record<string, unknown>[]),
      integrity ?? facts?.integrity ?? readRunEventFacts(rec).integrity,
      maxBytes,
    );
  });
}

/**
 * Per-attempt amounts of a terminal run cut before any settlement: its events state
 * what no decision, telemetry or `budget.cash` does. Unreadable telemetry, a refused
 * link included, is not proof that the run missed its own accounting, so the events
 * do not replace it.
 */
export function unsettledAttemptExecution(
  rec: DaemonRunRecord,
  decision: DecisionRecord | null,
  { budget }: RunEventFacts,
): AttemptExecutionEvidence[] | undefined {
  if (!isTerminalLifecycle(rec.state) || !statesUnsettledAmounts(budget)) return undefined;
  if (decisionCashAnchor(decision?.budget_summary).spendUsd !== null) return undefined;
  if (!rec.runDir || budget.attempts.size === 0) return undefined;
  try {
    const root = safeArtifactRoot(rec.runDir);
    // Absence comes from the lstat errno alone; it follows no link.
    if (root) lstatSync(join(root, "final/telemetry.yaml"));
    return undefined;
  } catch (err) {
    return isVanishedErrno(err) ? eventAttemptExecution(budget) : undefined;
  }
}

function computeBudgetSnapshot(
  rec: DaemonRunRecord,
  decision: DecisionRecord | null,
  read: BudgetEventFold,
  integrity?: RunEventsIntegrity,
  maxBytes?: number,
): ControlBudgetSnapshot {
  // Only the cumulative `budget.cash` outlives a cut prefix. Without one, a tail's
  // amounts are a part of the total and may have lost the frame that states their
  // origin, so they give neither cash nor valuation.
  const partial = integrity?.tailTruncated === true && read.lastCash === null;
  const fold = partial ? emptyBudgetFold() : read;
  const p = paramsRecord(rec);
  // The ENGINE-EFFECTIVE cap lives in the immutable contract (request input,
  // surface default, or the configured global per-run default); request params
  // alone under-report a config-defaulted cap as "no cap".
  const contractBudget = safeReadStructuredArtifact(
    rec,
    "context/task.yaml",
    TaskContract,
    maxBytes,
  )?.budget.paid_budget;
  const paidBudget = PaidBudget.safeParse(p["paidBudget"]).data ??
    contractBudget ?? { kind: "unlimited" as const };
  const anchor = decisionCashAnchor(decision?.budget_summary);
  let spendUsd = anchor.spendUsd;
  let source: "decision" | "events" | "settings" | "unknown" =
    spendUsd === null && !anchor.totalUnknown ? "unknown" : "decision";
  // Subscription VALUATION (QA-023c/QA-017b) beside cash — computed by the pure
  // event fold so an UNKNOWN valuation stays null, never a fabricated $0.
  const normalized = normalizeLegacyBudgetComponents(decision?.budget_summary ?? null, fold);
  let { valuationUsd, valuationKnowledge } = normalized;
  let estimated = normalized.cashEstimated;
  // The decision's stated unknown outlives an earlier settlement's certainty.
  let cashKnowledge = anchor.totalUnknown ? "unknown" : fold.cashKnowledge;
  if (source === "unknown") {
    // The CASH truth for a decision-less run (plan/ask/explore — they never
    // write a decision record) is the ledger's own `budget.cash` disclosure:
    // cumulative, last-wins, subscription work settles to 0 there (W4.3).
    // A run interrupted before its first settlement has only its reported
    // amounts, each read by its own origin: a list price is never cash.
    if (partial) {
      cashKnowledge = "unknown";
      source = "events";
    } else if (fold.lastCash !== null) {
      spendUsd = fold.lastCash;
      source = "events";
      estimated = fold.lastCashEstimated;
    } else {
      const reported = reportedCash(fold);
      if (reported) {
        spendUsd = reported.usd;
        cashKnowledge ??= reported.knowledge;
        estimated = true;
      }
      if (reported || fold.sawUsage) source = "events";
    }
    if (fold.observationEstimated && fold.lastCash === null) estimated = true;
  }
  const controllableSpendUsd = controllableSpend(fold, spendUsd);
  if (cashKnowledge === "unknown") spendUsd = null;
  if (cashKnowledge !== undefined) estimated = cashKnowledge !== "exact";
  const remainingUsd =
    paidBudget.kind === "finite" && controllableSpendUsd !== null
      ? Math.max(0, paidBudget.maxUsd - controllableSpendUsd)
      : null;
  // Disclose when the spend fallback read incomplete/unreadable canonical
  // events (QA-074): a partial event set can silently drop a spend tick, so the
  // projected spend must never present as clean when its evidence was not. A
  // tail that left the spend unknown is as partial.
  const level = integrity ? evidenceLevel(integrity) : "complete";
  const evidence = partial && source === "events" && level === "complete" ? "incomplete" : level;
  return ControlBudgetSnapshot.parse({
    cashKnowledge,
    paidBudget,
    spendUsd,
    controllableSpendUsd,
    valuationUsd,
    valuationKnowledge,
    remainingUsd,
    estimated,
    source,
    evidence,
  });
}
