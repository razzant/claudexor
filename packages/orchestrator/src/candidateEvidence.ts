import { makeOutcomeFacts } from "@claudexor/schema";
import type { GateResult, ReviewFinding, RunOutcomeFacts, TaskContract } from "@claudexor/schema";
import type { CandidateEvidence } from "@claudexor/arbitration";
import { attemptInterruption, INTERRUPTION_DETAIL } from "./attemptFinalize.js";
import type { AttemptInterruption, AttemptOutcomeClass } from "./attemptFinalize.js";
import type { AttemptTelemetry } from "./attemptTelemetry.js";
import type { DeclaredFailure } from "./runTerminalResults.js";
import type { AppliedAttemptFacts } from "./delegatedHome.js";
import type { CaptureRefusal } from "./secretDiff.js";
import { captureRefusedFacts } from "./captureRefusal.js";
import { pickTelemetry, replacedHarness, type TelemetryAttempt } from "./runTelemetryWriter.js";
import { telemetrySummary, toolWarnings } from "./attemptTelemetry.js";
import { directoryHasOutput, type DirectoryCandidate } from "./directoryCandidate.js";
import { gatesPassed } from "@claudexor/review";
import { withVendorCause } from "./harnessFailure.js";
import { stopsThreadReplay } from "./missing-thread-session.js";

import type { ContinuityTerminalFacts } from "./continuity-terminal.js";
import type { CandidateObjectFacts } from "./secretDiff.js";

/** THE one "did this candidate change the tree?" test (#535): an object result
 * answers by its trees, since its patch view may be absent; a legacy patch by
 * its text; a directory result by its manifest. */
export function hasCandidateChanges(run: Pick<CandidateRun, "diff" | "result" | "files">): boolean {
  if (run.files) return run.files.noChanges !== true;
  if (run.result) return run.result.base_tree !== run.result.candidate_tree;
  return run.diff.trim().length > 0;
}

/** A Git candidate whose COMPLETE final capture found no change (#502): its
 * object result's trees agree. A refused or never-taken capture (no result),
 * a refused continuation and a directory result are unknown, never unchanged. */
export function capturedNoGitChange(
  run: Pick<CandidateRun, "result" | "files" | "captureRefusal" | "continuationRefusal">,
): boolean {
  return capturedNoGitChangeValue(run) === true;
}

/** The persisted form of the exact capture fact (#612). `null` means the
 * producer cannot prove a Git capture was complete (directory output, missing
 * result, or a refusal); a boolean is known only for a complete Git capture.
 * Keeping unknown distinct from `false` prevents a failed capture from being
 * mistaken for an unchanged tree by retention. */
export function capturedNoGitChangeValue(
  run: Pick<CandidateRun, "result" | "files" | "captureRefusal" | "continuationRefusal">,
): boolean | null {
  if (run.files || run.captureRefusal || run.continuationRefusal || !run.result) return null;
  return run.result.base_tree === run.result.candidate_tree;
}

/** Whether a live in-place turn takes its post-turn fence: the revert anchor's
 * postimage. A refused capture has no anchor; a roster whose complete captures
 * found no change has no revert target, and every reader of the fence is gated
 * on a candidate change, so neither takes a snapshot (#502). */
export function needsPostTurnFence(runs: readonly CandidateRun[]): boolean {
  if (runs.some((run) => run.captureRefusal)) return false;
  return !(runs.length > 0 && runs.every(capturedNoGitChange));
}

export interface CandidateRun extends ContinuityTerminalFacts, CandidateObjectFacts {
  attemptId: string;
  harnessId: string;
  label: string;
  /** The rendered patch view ("" when absent); `result` is canonical when present. */
  diff: string;
  files?: DirectoryCandidate;
  answerText?: string;
  reviewCwd?: string;
  baseSha?: string;
  producedFiles?: string[];
  gates: GateResult[];
  cost: number;
  errored: boolean;
  costEstimated: boolean;
  errors: string[];
  telemetry: AttemptTelemetry;
  infraPhase?: "workspace" | "harness";
  /** The candidate's changes could not be captured at all. Secret-like content
   * is never a refusal; this is the honest name of a failed capture. */
  captureRefusal?: CaptureRefusal;
  /** The one-shot continuation (its own attempt id) reran in this candidate's
   * copy and its final capture refused: the copy is kept with this receipt,
   * while this exhausted attempt still leads, since nothing superseded it. */
  continuationRefusal?: { attemptId: string; refusal: CaptureRefusal };
  /** Where the exact bytes of an isolated candidate still are when its capture
   * was incomplete (the envelope is kept, not deleted). */
  exactBytesRetainedAt?: string;
  /** Untracked nested repositories the capture left out of `diff` (exact
   * paths); the attempt record and the final work product disclose them. */
  excludedNestedRepositories?: string[];
  /** D-16 r7: the finalizer's outcome class for THIS attempt. An `interrupted`
   * candidate (terminal context exhaustion with NO completed WorkReport) is
   * never reviewed/arbitrated/adopted as clean — it terminalizes the run
   * `interrupted` unless a CLEAN continuation superseded it upstream. */
  outcomeClass?: AttemptOutcomeClass;
  /** The TYPED refusal this attempt died on (a spent subscription window and
   * when it reopens), when it declared one. The per-slot catch otherwise
   * reduces the error to a message string, and the run terminal would have to
   * read prose to recover what the thrower already knew. */
  declaredFailure?: DeclaredFailure;
  /** What this attempt's harness process actually ran under (HOME, access,
   * credential profile, and historical/deliberate outer-boundary evidence).
   * Present on success and per-slot failure so a delegated caller reads the
   * applied fact instead of inferring it from the request. */
  applied?: AppliedAttemptFacts;
  /** Set only by the per-slot catch that saw this run's own attempt fail
   * before its HOME was decided, so no child started (#648); never read back
   * from a record. */
  homeUndecided?: true;
}

/** Does a declared failure state a typed cause a terminal may speak with: a
 * code, a config error, or a provider refusal with no code of its own (#558)? */
export function declaredFailureSpeaks(
  declared: DeclaredFailure | null | undefined,
): declared is DeclaredFailure {
  return Boolean(
    declared?.code ||
    declared?.category === "config_error" ||
    declared?.quotaRefusal ||
    (declared?.category === "harness_unavailable" &&
      (declared.credentialReadiness || declared.nextActions)),
  );
}

/**
 * The one typed refusal a run may speak with when NO candidate produced work.
 *
 * UNANIMITY is the whole rule. Promoting one slot's refusal to speak for a run
 * whose other slots died of something else would tell the caller to wait out a
 * quota window for a failure no timer fixes — so mixed causes keep the honest
 * mixed-cause harness terminal instead. When the causes DO agree, the run
 * carries the LATEST reset: waiting for the earliest would leave every other
 * exhausted window still exhausted. An unknown reset anywhere makes the run's
 * reset unknown — a partial answer here is worse than none.
 */
export function unanimousDeclaredFailure(
  runs: readonly Pick<CandidateRun, "declaredFailure">[],
): DeclaredFailure | null {
  const first = runs[0]?.declaredFailure;
  if (!declaredFailureSpeaks(first)) return null;
  const declared = runs.map((run) => run.declaredFailure);
  const agrees = declared.every((d) => d?.code === first.code && d?.category === first.category);
  if (!agrees) return null;
  // One quota basis speaks for the run only when every candidate shares it. Its
  // window, usage and threshold survive only where every candidate agrees, so
  // one candidate's window is never paired with another candidate's reset.
  const { quotaRefusal, ...rest } = first;
  const refusals = declared.map((d) => d?.quotaRefusal);
  const common = <K extends "constraintId" | "usedRatio" | "threshold">(key: K) =>
    refusals.every((r) => r?.[key] === quotaRefusal?.[key]) ? (quotaRefusal?.[key] ?? null) : null;
  const shared =
    quotaRefusal && refusals.every((r) => r?.basis === quotaRefusal.basis)
      ? {
          basis: quotaRefusal.basis,
          constraintId: common("constraintId"),
          usedRatio: common("usedRatio"),
          threshold: common("threshold"),
        }
      : null;
  const resets = declared.map((d) => d?.resetsAt ?? null);
  const known = resets.filter((at): at is string => at !== null);
  const resetsAt =
    known.length > 0 && known.length === resets.length
      ? known.reduce((latest, at) => (Date.parse(at) > Date.parse(latest) ? at : latest))
      : null;
  return { ...rest, ...(shared ? { quotaRefusal: shared } : {}), resetsAt };
}

/** A pre-work corpse (harness error, no diff) AND an `interrupted` partial
 * (D-16 r7: terminal context exhaustion with NO completed WorkReport) are both
 * excluded from review: an interrupted candidate carries untrustworthy
 * half-finished work, so — like the empty-diff corpse — it must never be
 * reviewed/arbitrated/adopted as clean. THE single owner of "may this candidate
 * be reviewed/arbitrated/adopted?", shared by the race, convergence, and
 * synthesis lanes (D-16 r8) so no sibling path re-derives the veto. */
export function isWorkingCandidate(run: CandidateRun): boolean {
  return (
    !run.captureRefusal &&
    run.outcomeClass !== "interrupted" &&
    (!run.errored || (!run.files && hasCandidateChanges(run)) || directoryHasOutput(run.files))
  );
}

/** Every capture refusal the candidates' attempts left, in attempt order: a
 * candidate's own, then its one-shot continuation's. */
export function candidateCaptureRefusals(runs: readonly CandidateRun[]): CaptureRefusal[] {
  return runs.flatMap((run) => [
    ...(run.captureRefusal ? [run.captureRefusal] : []),
    ...(run.continuationRefusal ? [run.continuationRefusal.refusal] : []),
  ]);
}

/** A missing session alone does not prove that recovery decided the terminal. */
export function threadRecoveryActions(
  attempt: Pick<CandidateRun, "telemetry" | "declaredFailure"> | null | undefined,
): string[] | undefined {
  if (
    attempt &&
    stopsThreadReplay(attempt.telemetry, "repair") &&
    attempt.declaredFailure?.category === "harness_error"
  )
    return attempt.declaredFailure.nextActions;
}

/** A candidate attempt's `harness.completed` payload (the first attempt and its
 * one-shot continuation alike). A race also reports refused captures here.
 * QA-027: never claim `success` over an attempt the operator/deadline cut
 * short. An abort makes the run non-successful; the top-level status axis must
 * say `cancelled` (the nested outcome axis already rides in telemetrySummary),
 * not launder a torn-off stream as clean. */
export function candidateCompletion(
  run: CandidateRun,
  signal: AbortSignal | undefined,
  strategy: "race" | "convergence" = "race",
): Record<string, unknown> {
  const error =
    strategy === "race" && run.captureRefusal
      ? run.captureRefusal.detail
      : threadRecoveryActions(run)
        ? run.errors[0]
        : undefined;
  return {
    harness_id: run.harnessId,
    attempt_id: run.attemptId,
    status: signal?.aborted ? "cancelled" : run.errored ? "failed" : "success",
    cost_usd: run.cost,
    ...telemetrySummary(run.telemetry),
    ...(error !== undefined ? { error } : {}),
  };
}

/**
 * Split the produced candidates into the set the reviewer panel / arbiter may
 * see, plus the terminal to fall back on when that set is EMPTY. When nothing
 * survives BECAUSE a candidate was interrupted (context exhaustion, no clean
 * continuation), the run terminalizes lifecycle `interrupted` /
 * `context_capacity_exhausted` — parity with the read-only terminal and the
 * D-16 finalizer (INV-116: lifecycle/outcome orthogonal); otherwise it is a
 * harness failure. `why` is honest per candidate: an interrupted attempt ran
 * out of context AFTER partial work, never "failed before producing work".
 *
 * `noChanges` is DIFF-AWARE (D-16 r8): an interrupted candidate that produced a
 * REAL partial diff (or answer) is not "no changes" — the fallback facts must
 * tell the truth about the retained partial work, never a blanket noChanges:true
 * that contradicts an on-disk partial patch. It is no_changes only when EVERY
 * candidate produced neither a diff nor an answer.
 */
export function partitionCandidates(runs: CandidateRun[]): {
  working: CandidateRun[];
  facts: RunOutcomeFacts;
  why: string;
} {
  const working = runs.filter(isWorkingCandidate);
  const noChanges = runs.some(
    (r) => r.captureRefusal || r.continuationRefusal || r.files?.noChanges === null,
  )
    ? null
    : runs.every((r) => !hasCandidateChanges(r) && !r.answerText);
  const interrupted = runs.find((r) => r.outcomeClass === "interrupted");
  const facts = interrupted
    ? makeOutcomeFacts("interrupted", { reason: interruptionOf(interrupted), noChanges })
    : runs.length > 0 && runs.every((r) => r.captureRefusal)
      ? captureRefusedFacts()
      : makeOutcomeFacts("failed", { reason: "harness_failed", noChanges });
  return { working, facts, why: runs.map(candidateCause).join("; ") };
}

/** One candidate's own cause: its last try's error with the vendor's own
 * failure for that try (#633), or its interruption, then any refused
 * continuation. */
export function candidateCause(run: CandidateRun): string {
  const reason =
    run.outcomeClass === "interrupted"
      ? INTERRUPTION_DETAIL[interruptionOf(run)]
      : withVendorCause(
          run.errors[0] ?? "failed before producing work",
          run.telemetry.vendorFailure,
        );
  const continued = run.continuationRefusal
    ? `; its continuation ${run.continuationRefusal.attemptId}: ${run.continuationRefusal.refusal.detail}`
    : "";
  return `${run.attemptId}/${run.harnessId}: ${reason}${continued}`;
}

/** The typed limit an interrupted candidate stopped on (#299); context when unrecorded. */
export function interruptionOf(run: Pick<CandidateRun, "telemetry">): AttemptInterruption {
  return attemptInterruption(run.telemetry) ?? "context_capacity_exhausted";
}

/** Agent candidate roster. A concurrent slot is not a substitute. */
export function candidateRoster(runs: CandidateRun[], singlePrimary?: string): TelemetryAttempt[] {
  return runs.map((r) => ({
    attemptId: r.attemptId,
    harnessId: r.harnessId,
    ...pickTelemetry(r),
    harnessFallbackFrom: replacedHarness(singlePrimary, r.harnessId),
  }));
}

/** Candidate status projection shared by normal and cancelled race results. */
export function candidateStatuses(runs: readonly CandidateRun[]) {
  return runs.map((run) => ({
    attemptId: run.attemptId,
    harnessId: run.harnessId,
    status: gatesPassed(run.gates) && !run.errored ? "green" : "red",
  }));
}

export function toCandidateEvidence(
  run: CandidateRun,
  contract: TaskContract,
  findings: ReviewFinding[],
  finalReviewClean: boolean,
  reviewVerified = false,
): CandidateEvidence {
  // Success criteria were a spec-only producer (retired with the spec
  // machinery); the acceptance axis is now always empty.
  const acceptanceCovered: string[] = [];
  // A harness error is an explicit failed required gate — never vacuous 0/0.
  const gates = run.errored
    ? [
        ...run.gates,
        {
          id: "harness",
          command: "harness",
          exit_code: 1,
          status: "failed" as const,
          duration_ms: 0,
          required: true,
          stdout_tail: null,
          stderr_tail: null,
          output_truncated: false,
        },
      ]
    : run.gates;
  return {
    attemptId: run.attemptId,
    label: run.label,
    gates,
    acceptanceCovered,
    acceptanceTotal: 0,
    findings,
    // Test counts come from the CONFIGURED gates only (pre-augmentation): the
    // synthetic harness pseudo-gate above is lifecycle evidence, and counting
    // it here made a zero-configured-gate errored run report testsTotal=1 →
    // "tests=0% / gates 0/1" instead of an honest "n/a / not_configured".
    testsPassed: run.gates.filter((gate) => gate.status === "passed").length,
    testsTotal: run.gates.length,
    finalReviewClean,
    reviewVerified,
    toolWarningsCount:
      run.telemetry.outcome?.toolWarningsCount ?? toolWarnings(run.telemetry).length,
    // An unrendered object result is sized by its inventory, never by an empty view.
    diffSize: run.files
      ? run.files.changedPaths.length
      : run.patchViewUnavailable
        ? (run.inventory?.changedFiles ?? 1)
        : run.diff.split("\n").length,
    diffBytes: run.files
      ? run.files.manifest.entries
          .filter((entry) => run.files!.changedPaths.includes(entry.path))
          .reduce(
            (sum, entry) =>
              sum + (entry.after?.kind === "file" ? Math.max(1, entry.after.sizeBytes) : 1),
            0,
          )
      : (run.patchViewUnavailable?.estimatedBytes ?? Buffer.byteLength(run.diff, "utf8")),
    costUsd: run.cost,
    ...(run.telemetry.outcome?.workState ? { workState: run.telemetry.outcome.workState } : {}),
  };
}

/** Convergence-loop terminal facts, ONE precedence owner (D-16 r8):
 * converged > interrupted (context exhausted or the max-turns cap, never arbitrated) >
 * stuck_no_progress > operator cancel > budget_exhausted > unavailable route > not_converged. */
export function convergenceOutcomeFacts(
  state: {
    converged: boolean;
    interrupted: AttemptInterruption | null;
    stuckNoProgress: boolean;
    aborted: boolean;
    exhausted: boolean;
    routeUnavailable?: boolean;
  },
  cancelFacts: () => RunOutcomeFacts,
): RunOutcomeFacts {
  if (state.converged) return makeOutcomeFacts("succeeded");
  if (state.interrupted) return makeOutcomeFacts("interrupted", { reason: state.interrupted });
  if (state.stuckNoProgress) return makeOutcomeFacts("failed", { reason: "stuck_no_progress" });
  if (state.aborted) return cancelFacts();
  if (state.exhausted) return makeOutcomeFacts("failed", { reason: "budget_exhausted" });
  if (state.routeUnavailable) return makeOutcomeFacts("failed", { reason: "harness_failed" });
  return makeOutcomeFacts("failed", { reason: "not_converged" });
}
