/** Failure record for the Agent convergence loop; does not perform admission. */
import { isBudgetTerminal } from "@claudexor/budget";
import type { HarnessRequestRefusal, RunOutcomeFacts } from "@claudexor/schema";
import {
  budgetFailureRecord,
  settlementNextActions,
  type BudgetFailureMapping,
} from "./budgetFailure.js";
import type { CandidateRun } from "./candidateEvidence.js";
import { captureRefusalNextActions } from "./captureRefusal.js";
import { harnessFailureNextActions } from "./harnessFailure.js";
import {
  cancelledNextActions,
  type DeclaredFailure,
  type writeFailure,
} from "./runTerminalResults.js";
import { captureInspectionActions } from "./secretDiff.js";

/**
 * The convergence terminal names the last attempt (its harness and id, which
 * `writeFailure` records as the failure's author) only for that attempt's own
 * failure. A run-wide budget stop, a cancel or a decision is no attempt's: it
 * names none, and a budget mapping then names the lane it refused itself.
 */
export function convergenceAuthor(
  lastRun: CandidateRun | null | undefined,
  facts: RunOutcomeFacts,
  decisionBlock: boolean,
  cause: string | null,
  declared: unknown,
): { harnessId: string | null; attemptId: string | null } {
  const own =
    facts.lifecycle === "failed" &&
    !decisionBlock &&
    !isBudgetTerminal(facts.reason) &&
    (cause !== null || declared !== undefined || lastRun?.errored === true);
  return own && lastRun
    ? { harnessId: lastRun.harnessId, attemptId: lastRun.attemptId }
    : { harnessId: null, attemptId: null };
}

/** An exact-mode rejection's declared remedy outranks earlier try observations. */
export function modeRefusalActions(
  run: CandidateRun | null | undefined,
  declared: DeclaredFailure | null | undefined,
): string[] | undefined {
  if (
    run?.telemetry.effortResolution?.resolution === "rejected" &&
    declared?.category === "config_error"
  )
    return declared.nextActions;
}

/** Remediation for the last convergence round; the caller still owns budget
 * and publication overrides. An old refusal never replaces a newer terminal. */
function convergenceFailureGuidance(
  lastRun: CandidateRun | null | undefined,
  facts: RunOutcomeFacts,
  decisionBlock: boolean,
  budgetSpeaks: boolean,
  admissionRefusal?: DeclaredFailure,
): { billing: boolean; nextActions: string[] } {
  if (admissionRefusal !== undefined)
    return {
      billing: false,
      nextActions: admissionRefusal.nextActions ?? ["Inspect the route refusal and retained work"],
    };
  const capture = lastRun?.captureRefusal;
  const billing =
    lastRun?.errored === true &&
    lastRun.telemetry.billingRefused === true &&
    facts.reason === "not_converged" &&
    !decisionBlock &&
    !budgetSpeaks &&
    !capture;
  if (billing)
    return {
      billing,
      nextActions: harnessFailureNextActions("config_error", lastRun.telemetry.transientFailures),
    };
  if (facts.lifecycle === "cancelled")
    return { billing, nextActions: cancelledNextActions(facts.reason) };
  if (decisionBlock)
    return {
      billing,
      nextActions: [
        "Review the blocking findings on the run's turn",
        "Accept the risk to apply this exact patch, or discard the change",
      ],
    };
  if (facts.reason === "stuck_no_progress")
    return {
      billing,
      nextActions: [
        "Inspect the stable patch",
        "Inspect the failing gate output",
        "Fix the gate or provide a different repair instruction",
      ],
    };
  const modeActions =
    facts.lifecycle === "failed" && !isBudgetTerminal(facts.reason) && !budgetSpeaks
      ? modeRefusalActions(lastRun, lastRun?.declaredFailure)
      : undefined;
  return {
    billing,
    nextActions: capture
      ? captureRefusalNextActions(capture)
      : (modeActions ?? [
          "Open diagnostics",
          "Inspect latest patch and review findings",
          "Retry with more attempts or a narrower prompt",
        ]),
  };
}

/** Classify a convergence terminal without giving an unsent repair the previous
 * attempt's identity, vendor failure, or generic retry actions. */
export function convergenceFailureDetails(input: {
  lastRun: CandidateRun | null;
  facts: RunOutcomeFacts;
  decisionBlock: boolean;
  cause: string | null;
  admissionRefusal?: DeclaredFailure | undefined;
  cancelledMedia?: HarnessRequestRefusal | undefined;
  budget: BudgetFailureMapping | null;
  runDir: string;
}): Omit<Parameters<typeof writeFailure>[2], "safeMessage"> {
  const { lastRun, facts, decisionBlock, cause, admissionRefusal, cancelledMedia, budget, runDir } =
    input;
  const routeStopped = admissionRefusal !== undefined;
  const budgetTerminal = isBudgetTerminal(facts.reason);
  const declared =
    !decisionBlock && facts.lifecycle === "failed" && !budgetTerminal
      ? routeStopped
        ? admissionRefusal
        : lastRun?.declaredFailure
      : undefined;
  const inspect = captureInspectionActions(lastRun?.captureRefusal);
  const guidance = convergenceFailureGuidance(
    lastRun,
    facts,
    decisionBlock,
    Boolean(budget),
    admissionRefusal,
  );
  const category = routeStopped
    ? "harness_unavailable"
    : guidance.billing
      ? "harness_error"
      : "internal";
  return {
    phase: decisionBlock ? "review" : "convergence",
    category: budgetTerminal
      ? "budget"
      : facts.lifecycle === "cancelled"
        ? "cancelled"
        : decisionBlock
          ? "policy"
          : (declared?.category ?? category),
    code: cancelledMedia?.kind ?? declared?.code ?? null,
    resetsAt: declared?.resetsAt ?? null,
    requestRefusal: cancelledMedia ?? declared?.requestRefusal,
    quotaRefusal: declared?.quotaRefusal,
    rawContextShortfall: declared?.rawContextShortfall,
    credentialReadiness: declared?.credentialReadiness,
    ...convergenceAuthor(
      routeStopped ? null : lastRun,
      facts,
      decisionBlock,
      cause,
      declared ?? undefined,
    ),
    vendorFailure: cause && !routeStopped ? lastRun?.telemetry.vendorFailure : null,
    runDir,
    nextActions: [...settlementNextActions(facts.reason, guidance.nextActions), ...inspect],
    ...(budget ? budgetFailureRecord(budget, { runDir, followUps: inspect }) : {}),
  };
}
