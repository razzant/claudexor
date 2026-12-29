/** Failure record for the Agent convergence loop; does not perform admission. */
import { isBudgetTerminal } from "@claudexor/budget";
import type { HarnessRequestRefusal, RunOutcomeFacts } from "@claudexor/schema";
import {
  budgetFailureRecord,
  settlementNextActions,
  type BudgetFailureMapping,
} from "./budgetFailure.js";
import { threadRecoveryActions, type CandidateRun } from "./candidateEvidence.js";
import { captureRefusalNextActions } from "./captureRefusal.js";
import { dominantHarnessFailureCategory, harnessFailureNextActions } from "./harnessFailure.js";
import {
  cancelledNextActions,
  type DeclaredFailure,
  type writeFailure,
} from "./runTerminalResults.js";
import { captureInspectionActions } from "./secretDiff.js";
import { loginRefused, tryFailures } from "./transientClassify.js";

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

/** A preparation refusal takes precedence over observations from earlier tries. */
export function modeRefusalActions(
  run: CandidateRun | null | undefined,
  declared: DeclaredFailure | null | undefined,
): string[] | undefined {
  if (run?.harnessId === "agy" && declared?.preparationRefused)
    return ["Check the agy profile's permissions before starting a new run"];
  if (
    run?.telemetry.effortResolution?.resolution === "rejected" &&
    declared?.category === "config_error"
  )
    return declared.nextActions;
}

/** Remediation for the last convergence round; the caller still owns budget
 * and publication overrides. An old refusal never replaces a newer terminal.
 * `accountRefused`: the vendor refused that round's billing or, finally, its
 * login, or the input never arrived. Another round here cannot help. */
function convergenceFailureGuidance(
  lastRun: CandidateRun | null | undefined,
  facts: RunOutcomeFacts,
  decisionBlock: boolean,
  budgetSpeaks: boolean,
  admissionRefusal?: DeclaredFailure,
): { accountRefused: boolean; nextActions: string[] } {
  if (admissionRefusal !== undefined)
    return {
      accountRefused: false,
      nextActions: admissionRefusal.nextActions ?? ["Inspect the route refusal and retained work"],
    };
  const capture = lastRun?.captureRefusal;
  const accountRefused =
    lastRun?.errored === true &&
    (lastRun.telemetry.billingRefused === true ||
      loginRefused(lastRun.telemetry) ||
      tryFailures(lastRun.telemetry).some((f) => f.ownInputUnread)) &&
    facts.reason === "not_converged" &&
    !decisionBlock &&
    !budgetSpeaks &&
    !capture;
  if (accountRefused) {
    const failures = tryFailures(lastRun.telemetry);
    const category = dominantHarnessFailureCategory(failures);
    return { accountRefused, nextActions: harnessFailureNextActions(category, failures) };
  }
  if (facts.lifecycle === "cancelled")
    return { accountRefused, nextActions: cancelledNextActions(facts.reason) };
  if (decisionBlock)
    return {
      accountRefused,
      nextActions: [
        "Review the blocking findings on the run's turn",
        "Accept the risk to apply this exact patch, or discard the change",
      ],
    };
  if (facts.reason === "stuck_no_progress")
    return {
      accountRefused,
      nextActions: [
        "Inspect the stable patch",
        "Inspect the failing gate output",
        "Fix the gate or provide a different repair instruction",
      ],
    };
  const refusalActions =
    facts.lifecycle === "failed" && !isBudgetTerminal(facts.reason) && !budgetSpeaks
      ? (threadRecoveryActions(lastRun) ?? modeRefusalActions(lastRun, lastRun?.declaredFailure))
      : undefined;
  return {
    accountRefused,
    nextActions: capture
      ? captureRefusalNextActions(capture)
      : (refusalActions ?? [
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
    : guidance.accountRefused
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
