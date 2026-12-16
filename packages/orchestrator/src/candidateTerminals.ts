import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactStore, RunPaths } from "@claudexor/artifact-store";
import type { EventLog } from "@claudexor/event-log";
import { isBudgetTerminal, type BudgetLedger } from "@claudexor/budget";
import { makeOutcomeFacts, type ModeKind, type RunOutcomeFacts } from "@claudexor/schema";
import type { OrchestratorResult } from "./orchestrator.js";
import {
  candidateCaptureRefusals,
  candidateCause,
  declaredFailureSpeaks,
  hasCandidateChanges,
  partitionCandidates,
  unanimousDeclaredFailure,
  type CandidateRun,
} from "./candidateEvidence.js";
import { publishRunDirectoryCandidate } from "./directoryCandidate.js";
import * as secretDiff from "./secretDiff.js";
import { classifyBudgetFailure, budgetFailureRecord, type BudgetDenial } from "./budgetFailure.js";
import {
  cancelledNextActions,
  failTerminally,
  writeFailure,
  type DeclaredFailure,
} from "./runTerminalResults.js";
import { decisionBudgetSummary } from "./decisionBudget.js";
import {
  attemptVendorFailure,
  dominantHarnessFailureCategory,
  failedAttemptsNextActions,
  harnessFailureNextActions,
} from "./harnessFailure.js";
import { cancelReasonFromSignalToken, cancelledResult } from "./runTerminals.js";
import { gatesPassed } from "@claudexor/review";
import { publishUnverifiedGitCandidate } from "./candidateWorkProduct.js";
import {
  persistFailedCandidateOutput,
  persistFailedInPlaceWorkProduct,
} from "./delegationFailure.js";
import {
  resumableOf,
  resumableTerminal,
  type ContinuityTerminalFacts,
} from "./continuity-terminal.js";
import { poolFailure } from "./pool-attempt-evidence.js";
import {
  CAPTURE_REFUSED_REASON,
  captureCauseOf,
  captureInventorySummary,
  captureRefusalNextActions,
  DirectoryStabilityError,
} from "./captureRefusal.js";

interface CandidateTerminalContext {
  ledger: BudgetLedger;
  mode: ModeKind;
  store: ArtifactStore;
  paths: RunPaths;
  log: EventLog;
  runId: string;
  taskId: string;
}

export async function cancelledCandidatesResult(
  input: CandidateTerminalContext & {
    runs: CandidateRun[];
    /** Every attempt whose earlier failed tries the cancellation keeps (default: `runs`). */
    attempts?: readonly ContinuityTerminalFacts[];
    signal?: AbortSignal;
    writeTelemetry(): void;
    git?: {
      live: boolean;
      execRoot: string;
      projectRoot: string;
      preTurnSha: string | null;
      postTurnSha: string | null;
    };
  },
): Promise<OrchestratorResult> {
  const { store, paths, log, runId, taskId, mode, ledger, runs, signal, writeTelemetry } = input;
  const candidate = runs.find((run) => run.files);
  if (candidate?.files) {
    const noChanges = candidate.continuationRefusal ? null : candidate.files.noChanges;
    const facts = makeOutcomeFacts("cancelled", { noChanges });
    await publishRunDirectoryCandidate(candidate, { store, paths, taskId, facts, log });
  }
  // A cancellation has no failure of its own; a capture that could not be kept (a
  // refused publication of complete files, or an attempt whose workspace or capture
  // never completed) keeps its typed cause on that surface, under the cancellation's
  // category, even when another attempt's files were kept. A Git run records its
  // refusal below.
  const refused =
    (candidate?.captureRefusal ? candidate : undefined) ??
    (input.git ? undefined : runs.find((run) => run.captureRefusal));
  const refusal = refused?.captureRefusal;
  const failure = refusal && { phase: "workspace", detail: refusal.detail };
  if (refused && refusal)
    writeFailure(store, paths, {
      phase: "workspace",
      category: "cancelled",
      safeMessage: `The run was cancelled. ${refusal.detail}`,
      attemptId: refused.attemptId,
      harnessId: refused.harnessId,
      captureFailure: refusal.failure,
      nextActions: captureRefusalNextActions(refusal),
    });
  if (runs.length === 1 && input.git) {
    const run = runs[0]!;
    const output = { ...input.git, run, store, paths, log, taskId, mode, kind: "patch" as const };
    if (run.captureRefusal) {
      // An incomplete capture publishes no patch; live effects keep the shared
      // capture-refused receipt (adopted, review-blocked, not revertable) with
      // the cancellation's own facts, so the public result never reads as
      // not_applied while the tree already changed. An isolated source stays
      // in retained custody and is not adopted.
      await persistFailedCandidateOutput({
        ...output,
        facts: makeOutcomeFacts("cancelled", {
          reason: cancelReasonFromSignalToken(signal?.reason),
          noChanges: null,
        }),
      });
    } else {
      await publishUnverifiedGitCandidate({
        ...output,
        facts: makeOutcomeFacts("cancelled", { noChanges: !hasCandidateChanges(run) }),
      });
    }
  } else if (runs.some((run) => hasCandidateChanges(run) && !run.captureRefusal)) {
    const patches = runs.filter((run) => hasCandidateChanges(run) && !run.captureRefusal);
    await store.writeTextAsync(
      join(paths.finalDir, "retained-changes.md"),
      "# Unverified candidate changes\n\nNo candidate was selected or applied.\n\n" +
        patches
          .map((run) =>
            run.patchViewUnavailable
              ? `- ${run.attemptId} · ${run.harnessId}: ${run.patchViewUnavailable.reason === "render_failed" ? "its patch view could not be rendered" : "too large to render as one patch"}; its exact result is recorded in ../attempts/${run.attemptId}/attempt.yaml`
              : `- [${run.attemptId} · ${run.harnessId}](../attempts/${run.attemptId}/patch.diff)`,
          )
          .join("\n"),
    );
    log.emit("output.ready", {
      kind: "report",
      path: "final/retained-changes.md",
      state: "diagnostic",
    });
  }
  return cancelledResult(
    log,
    runId,
    taskId,
    mode,
    paths.root,
    runs.map((run) => ({
      attemptId: run.attemptId,
      harnessId: run.harnessId,
      status: gatesPassed(run.gates) && !run.errored ? "green" : "red",
    })),
    writeTelemetry,
    ledger.spend(),
    signal,
    store,
    undefined,
    resumableOf(runs, "cancelled"),
    input.attempts ?? runs,
    undefined,
    failure,
  );
}

/**
 * The arbitration failure record of an ERRORED winner (a candidate that changed
 * files, then its harness failed) speaks for that winner's own facts, as the
 * no-working-candidate terminal does: its vendor evidence (#414) and, when its
 * try ended on a typed refusal (a pinned limit, a spent pool, a request
 * refusal), that refusal's code, reset and basis with the matching remedy
 * (#558). Without a typed refusal, arbitration's own classification stands.
 */
export function erroredWinnerFailure(
  winner: CandidateRun | undefined,
  keptSources: readonly string[],
  facts?: RunOutcomeFacts,
): Partial<Parameters<typeof writeFailure>[2]> {
  const unpublished = unpublishedResult(winner);
  const captureFailure = unpublished?.failure;
  if (!winner?.errored) {
    if (!unpublished) return {};
    // A refused publication leads only where it alone failed the run; a budget
    // or other terminal keeps its own record beside the capture facts.
    if (facts?.reason !== CAPTURE_REFUSED_REASON) return { captureFailure };
    return {
      phase: "workspace",
      category: "project",
      captureFailure,
      nextActions: [...captureRefusalNextActions(unpublished), ...keptSources],
    };
  }
  const declared = winner.declaredFailure;
  if (!declaredFailureSpeaks(declared))
    return { captureFailure, vendorFailure: attemptVendorFailure([winner], winner.attemptId) };
  const category = dominantHarnessFailureCategory(winner.telemetry.transientFailures);
  return {
    ...declared,
    captureFailure,
    category: declared.category ?? "harness_error",
    vendorFailure: attemptVendorFailure([winner], winner.attemptId),
    nextActions: [
      ...harnessFailureNextActions(category, winner.telemetry.transientFailures),
      "Inspect candidate artifacts",
      ...keptSources,
    ],
  };
}

/**
 * The race terminal's statement before its account attempts: arbitration's
 * ranking line, led by an ERRORED winner's own cause (#621), the first line
 * route health groups by and the retained-output notice follows. Only the
 * winner speaks, never a loser; a review or check block keeps its statement,
 * and the phase and category stay arbitration's typed axis.
 */
export function raceStatement(
  winner: CandidateRun | undefined,
  decisionBlock: boolean,
  whyWinner: string,
): string {
  if (decisionBlock) return whyWinner;
  const cause = winner?.errored ? candidateCause(winner) : undefined;
  return [cause, unpublishedResult(winner)?.detail, whyWinner].filter(Boolean).join("\n");
}

/** A captured directory result that could not be published: it alone leaves a
 * candidate holding both its files and a capture refusal. */
function unpublishedResult(run: CandidateRun | null | undefined) {
  return run?.files ? run.captureRefusal : undefined;
}

/**
 * The convergence terminal's lead, the same rule for its last attempt: a loop
 * that ended not converged on an ERRORED last attempt names that attempt's own
 * cause (#633), never an earlier attempt's. A budget mapping, a review or check
 * block, a stall, an interruption and a cancellation keep their own statements,
 * and the loop's phase and category stay as they were. A refused publication of
 * the attempt's files is always stated, after that cause. Null otherwise.
 */
export function convergenceCause(
  lastRun: CandidateRun | null | undefined,
  facts: RunOutcomeFacts,
  budgetSpeaks: boolean,
): string | null {
  const block = facts.review === "blocked" || facts.checks === "failed";
  const executor =
    lastRun?.errored && facts.reason === "not_converged" && !budgetSpeaks && !block
      ? candidateCause(lastRun)
      : null;
  // The attempt's own cause leads; a refused publication of its files follows it.
  const lines = [executor, unpublishedResult(lastRun)?.detail].filter(Boolean);
  return lines.length > 0 ? lines.join("\n") : null;
}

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
function modeRefusalActions(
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
export function convergenceFailureGuidance(
  lastRun: CandidateRun | null | undefined,
  facts: RunOutcomeFacts,
  decisionBlock: boolean,
  budgetSpeaks: boolean,
): { billing: boolean; nextActions: string[] } {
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

/** A review/arbitration failure still owns the completed candidates' continuity
 * and names every failed try of the run's attempts (default: those candidates). */
export function failAfterCandidates(
  input: CandidateTerminalContext & {
    runs: CandidateRun[];
    attempts?: readonly ContinuityTerminalFacts[];
  },
  phase: "review" | "arbitration",
  error: unknown,
): OrchestratorResult {
  const { log, store, paths, runId, taskId, mode, ledger, runs } = input;
  const refusals = candidateCaptureRefusals(runs);
  // A result that could not be verified leads with its capture refusal; a review
  // copy that could not fit stays a review failure carrying that typed cause.
  const unverified = error instanceof DirectoryStabilityError ? error : undefined;
  const at = unverified ? (unverified.refusal.phase ?? "workspace") : phase;
  return failTerminally(log, store, paths, runId, taskId, mode, at, error, ledger.spend(), {
    continuity: runs,
    attempts: input.attempts,
    captureFailure: captureCauseOf(error) ?? refusals[0]?.failure,
    followUps: refusals.flatMap(secretDiff.captureInspectionActions),
    // The review's or arbitration's own error leads; a refused publication of a
    // candidate's files is the second statement.
    statements: runs.flatMap((run) => unpublishedResult(run)?.detail ?? []),
    ...(unverified && { category: "project" as const, reason: CAPTURE_REFUSED_REASON }),
  });
}

/** No candidate reached execution: preserve the original typed budget/executor terminal. */
export function emptyCandidateResult(
  input: CandidateTerminalContext & {
    budgetStopped: boolean;
    budgetDenial: BudgetDenial | null;
  },
): OrchestratorResult {
  const { ledger, budgetStopped, budgetDenial, mode, store, paths, log, runId, taskId } = input;
  const budgetReason = ledger.terminal();
  // QA-050: when the zero-candidate cause is a budget refusal, the shared
  // classifier owns the typed code, the refused route/slot, and actionable
  // budget remediation (previously an empty nextActions array).
  const agentBudgetMapping =
    budgetStopped || budgetReason
      ? classifyBudgetFailure({ denial: budgetDenial, terminal: budgetReason })
      : null;
  const facts = makeOutcomeFacts("failed", {
    reason: agentBudgetMapping?.reason ?? (budgetStopped ? "budget_exhausted" : "harness_failed"),
    noChanges: true,
  });
  const why = agentBudgetMapping?.safeMessage ?? "no candidates produced";
  store.writeYaml(join(paths.arbitrationDir, "decision.yaml"), {
    winner: null,
    facts,
    why_winner: why,
    evidence_facts: ["no candidates were produced"],
    apply_recommendation: "continue",
    budget_summary: decisionBudgetSummary(ledger),
  });
  store.writeText(
    join(paths.finalDir, "summary.md"),
    `# Run ${runId} (${mode})\n\n- Lifecycle: ${facts.lifecycle}${facts.reason ? ` (${facts.reason})` : ""}\n- Phase: ${agentBudgetMapping ? "budget" : "executor"}\n\n${why}\n`,
  );
  if (agentBudgetMapping) {
    writeFailure(store, paths, budgetFailureRecord(agentBudgetMapping, { runDir: paths.root }));
  } else {
    writeFailure(store, paths, {
      phase: "executor",
      category: "internal",
      safeMessage: why,
      runDir: paths.root,
      nextActions: ["Open diagnostics", "Retry the run"],
    });
  }
  log.emit("output.ready", { kind: "summary", path: "final/summary.md", state: "diagnostic" });
  log.emit("run.failed", {
    lifecycle: facts.lifecycle,
    facts,
    reason: facts.reason,
    phase: agentBudgetMapping ? "budget" : "executor",
    ...(agentBudgetMapping?.harnessId ? { harness_id: agentBudgetMapping.harnessId } : {}),
    error: why,
    failure_ref: "final/failure.yaml",
  });
  return {
    runId,
    taskId,
    mode,
    lifecycle: facts.lifecycle,
    facts,
    winner: null,
    runDir: paths.root,
    summary: why,
    candidates: [],
    spendUsd: ledger.spend(),
  };
}

/** The same no-working-candidate terminal, including retained partial file evidence. */
export async function failedCandidatesResult(
  input: CandidateTerminalContext & {
    runs: CandidateRun[];
    /** Every attempt whose failed tries the terminal names (default: `runs`). */
    attempts?: CandidateRun[];
    budgetDenial?: BudgetDenial | null;
    writeTelemetry(): void;
    /** The race's dominant uncaptured candidate: its live effects keep the
     * shared capture-refused receipt, with this terminal's own facts. */
    liveCapture?: Omit<Parameters<typeof persistFailedInPlaceWorkProduct>[0], "facts">;
  },
): Promise<OrchestratorResult> {
  const { store, paths, log, runId, taskId, mode, ledger, runs, writeTelemetry } = input;
  const first = runs[0] as CandidateRun;
  // The first candidate's own capture refusal (when it has one) still leads the
  // record below; a refused publication of its files does not replace its cause.
  const own = first.captureRefusal;
  // A lease denial, or a budget terminal the ledger settled on a candidate
  // whose capture then failed (stream hard cap, exact overshoot, unverifiable
  // cash), owns the terminal: the shared classifier leads and the capture
  // facts and inspection actions follow (parity with convergence).
  const budgetTerminal = ledger.terminal();
  const budget =
    input.budgetDenial || (budgetTerminal && runs.some((run) => run.captureRefusal))
      ? classifyBudgetFailure({ denial: input.budgetDenial ?? null, terminal: budgetTerminal })
      : null;
  const phase =
    budget?.phase ?? (own ? (own.phase ?? "workspace") : (first.infraPhase ?? "harness"));
  const partition = partitionCandidates(runs);
  const facts = budget ? { ...partition.facts, reason: budget.reason } : partition.facts;
  const { message: rootCause, poolAttempts } = poolFailure(
    budget?.safeMessage ?? partition.why,
    input.attempts ?? runs,
  );
  const captured = runs.find((run) => run.files);
  if (captured) await publishRunDirectoryCandidate(captured, { store, paths, taskId, facts, log });
  const unpublished = unpublishedResult(captured);
  const statement = unpublished ? `${rootCause}\n${unpublished.detail}` : rootCause;
  // Every kept source is named, in attempt order.
  const refusals = candidateCaptureRefusals(runs);
  if (input.liveCapture) await persistFailedInPlaceWorkProduct({ ...input.liveCapture, facts });
  await store.writeYamlAsync(join(paths.arbitrationDir, "decision.yaml"), {
    winner: null,
    facts,
    why_winner: statement,
    evidence_facts: runs.flatMap((r) => [
      `${r.attemptId} ${r.captureRefusal && !r.files ? "capture incomplete" : "delivered no accepted result"}: ${r.errors[0] ?? "unknown"}`,
      ...(r.continuationRefusal
        ? [
            `${r.continuationRefusal.attemptId} capture incomplete: ${r.continuationRefusal.refusal.detail}`,
          ]
        : []),
    ]),
    apply_recommendation: "continue",
    budget_summary: decisionBudgetSummary(ledger),
  });
  writeTelemetry();
  await store.writeTextAsync(
    join(paths.finalDir, "summary.md"),
    `# Run ${runId} (${mode})\n\n- Lifecycle: ${facts.lifecycle}${facts.reason ? ` (${facts.reason})` : ""}\n- Phase: ${phase}\n\n${statement}\n${captureInventorySummary(refusals[0]?.failure)}`,
  );
  const existingEventRefs = runs
    .map((r) => `attempts/${r.attemptId}/events.jsonl`)
    .filter((rel) => existsSync(join(paths.root, rel)));
  if (!existingEventRefs.length && existsSync(paths.eventsPath))
    existingEventRefs.push("events.jsonl");
  // A run speaks with a candidate's TYPED refusal only when EVERY candidate
  // died of the same one (candidateEvidence owns that rule); mixed causes
  // keep the honest harness terminal.
  const unanimous = unanimousDeclaredFailure(runs);
  // A lone candidate is the failure's author. Several failed candidates name no
  // single one: the first stays the diagnostic link (rawDetailRef), never the
  // attributed attempt, and only a lane they all shared is named.
  const sole = runs.length === 1 ? first : undefined;
  const modeActions =
    !budget &&
    facts.lifecycle === "failed" &&
    !isBudgetTerminal(facts.reason) &&
    refusals.length === 0
      ? modeRefusalActions(first, unanimous)
      : undefined;
  writeFailure(store, paths, {
    phase,
    category: unanimous?.category ?? (phase === "workspace" ? "project" : "harness_error"),
    code: unanimous?.code ?? null,
    harnessId: runs.every((r) => r.harnessId === first.harnessId) ? first.harnessId : null,
    attemptId: sole?.attemptId ?? null,
    rawDetailRef: `attempts/${first.attemptId}/attempt.yaml`,
    eventRefs: existingEventRefs,
    runDir: paths.root,
    resetsAt: unanimous?.resetsAt ?? null,
    requestRefusal: unanimous?.requestRefusal,
    quotaRefusal: unanimous?.quotaRefusal,
    rawContextShortfall: unanimous?.rawContextShortfall,
    captureFailure: refusals[0]?.failure,
    // Only the attributed candidate speaks; each candidate's own evidence stays in poolAttempts.
    vendorFailure: budget || !sole ? null : attemptVendorFailure([sole], sole.attemptId),
    nextActions: [
      ...(own
        ? secretDiff.captureRefusalNextActions(own)
        : phase === "workspace"
          ? ["Check the project folder", "Open diagnostics", "Retry the run"]
          : (modeActions ?? failedAttemptsNextActions(runs, runs))),
      ...refusals.flatMap(secretDiff.captureRefusalNextActions),
    ],
    ...(budget
      ? budgetFailureRecord(budget, {
          eventRefs: existingEventRefs,
          runDir: paths.root,
          followUps: refusals.flatMap(secretDiff.captureInspectionActions),
        })
      : {}),
    // After the budget record: every terminal speaks the same message and list.
    safeMessage: statement,
    poolAttempts,
  });
  log.emit("output.ready", { kind: "summary", path: "final/summary.md", state: "diagnostic" });
  log.emit("run.failed", {
    lifecycle: facts.lifecycle,
    facts,
    reason: facts.reason,
    phase,
    error: statement,
    pool_attempts: poolAttempts,
    failure_ref: "final/failure.yaml",
    ...resumableTerminal(store, paths, runs, true),
  });
  return {
    runId,
    taskId,
    mode,
    lifecycle: facts.lifecycle,
    facts,
    winner: null,
    runDir: paths.root,
    summary: statement,
    candidates: runs.map((r) => ({
      attemptId: r.attemptId,
      harnessId: r.harnessId,
      status: "red",
    })),
    spendUsd: ledger.spend(),
  };
}
