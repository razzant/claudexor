import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  PlanQuestionsArtifact,
  derivePlanReadiness,
  type ActiveTaskContract,
  type CouncilProjection,
} from "@claudexor/schema";
import { newId } from "@claudexor/util";
import type { ArtifactStore, RunPaths } from "@claudexor/artifact-store";
import type { EventLog } from "@claudexor/event-log";
import type { BudgetLedger } from "@claudexor/budget";
import type { TelemetryAttempt } from "./runTelemetryWriter.js";
import { cancelledResult } from "./runTerminalResults.js";
import type { OrchestratorResult, RunInput } from "./orchestrator.js";
import type { plannerAttemptSummary } from "./plannerAttempt.js";
import type { PlanRunDeps } from "./planRun.js";
import { extractPlanQuestions } from "./planQuestions.js";
import { emitPlanTerminal, resolvePlanTerminalFacts } from "./planTerminal.js";
import { councilDegradationNote } from "./council.js";

type PlanAttemptSummary = ReturnType<typeof plannerAttemptSummary>;

/** Put the whole plan in its place in one step. A write that fails, or an engine that dies in it,
 * leaves no plan there: a part of one would be handed on, answered and implemented as the plan. */
function publishPlan(store: ArtifactStore, path: string, text: string): void {
  const partial = `${path}.${newId("part")}`;
  try {
    store.writeText(partial, text);
    renameSync(partial, path);
  } finally {
    rmSync(partial, { force: true });
  }
}

/** Write final plan artifacts (plan.md, questions.json, work_product, summary,
 * telemetry) and the terminal event, then return the result. ONE owner for both
 * the solo and council success tails so the artifacts are shape-identical. */
export function finalizePlanRun(
  deps: PlanRunDeps,
  args: {
    input: RunInput;
    contract: ActiveTaskContract;
    taskId: string;
    runId: string;
    store: ArtifactStore;
    paths: RunPaths;
    log: EventLog;
    ledger: BudgetLedger;
    plans: { id: string; text: string }[];
    planAttempts: PlanAttemptSummary[];
    attemptTelemetries: TelemetryAttempt[];
    winnerAttemptId?: string | null;
    council: CouncilProjection | null;
    councilUnverifiedInputs?: number;
  },
): OrchestratorResult {
  const {
    input,
    contract,
    taskId,
    runId,
    store,
    paths,
    log,
    ledger,
    plans,
    planAttempts,
    council,
  } = args;
  if (input.signal?.aborted) return cancelPlanRun(deps, args);
  const failedPlanners = planAttempts.filter((p) => p.status !== "success");
  const winner = plans[0];
  const winnerHarness = winner?.id ?? "(none)";
  const winnerAttemptId =
    args.winnerAttemptId ?? planAttempts.find((p) => p.status === "success")?.attemptId ?? null;
  const terminal = resolvePlanTerminalFacts(
    args.attemptTelemetries,
    winnerAttemptId,
    ledger.terminal(),
  );
  const { planFacts, budgetFailure, lifecycleLine, summarySuffix } = terminal;
  // Implement and answer bind to the canonical paths, not to run lifecycle.
  // A budget failure keeps the text but publishes neither of those inputs.
  const planPath = budgetFailure ? "final/diagnostic-plan.md" : "final/plan.md";
  const planDoc = winner?.text ?? "(no output)";
  publishPlan(store, join(paths.root, planPath), planDoc + "\n");
  // Engine-parsed open questions (final/questions.json): the ONE artifact plan
  // readiness derives from. For council this runs on the MERGE output only.
  const questions = budgetFailure ? null : extractPlanQuestions(planDoc);
  if (council) store.writeYaml(join(paths.root, "council", "membership.yaml"), council);
  if (questions) {
    store.writeJson(join(paths.finalDir, "questions.json"), questions);
    // result_kind=plan tells surfaces this is a plan only: no files changed.
    store.writeYaml(join(paths.finalDir, "work_product.yaml"), {
      id: newId("wp"),
      kind: "report",
      source_task_id: taskId,
      producer_attempt_id: winnerAttemptId,
      meta: {
        mode: "plan",
        result_kind: "plan",
        planners: council?.members.length ?? plans.length,
        diffstat: { files: 0, additions: 0, deletions: 0 },
        blockers: 0,
        adopted: null,
      },
    });
  }
  const readiness = questions ? derivePlanReadiness(PlanQuestionsArtifact.parse(questions)) : null;
  const councilNote = council ? councilDegradationNote(council) : "";
  const councilInputs = `${council?.drafted ?? 0} contract-accepted draft(s), ${args.councilUnverifiedInputs ?? 0} unverified draft(s)`;
  store.writeText(
    join(paths.finalDir, "summary.md"),
    [
      `# Run ${runId} (plan)`,
      "",
      lifecycleLine,
      council
        ? `- Council: merged by ${council.mergedBy ?? "(none)"}; inputs: ${councilInputs}; ${council.requested} member(s) requested`
        : `- Planner: ${winnerHarness}`,
      `- ${budgetFailure ? "Diagnostic plan" : "Plan"}: ${planPath}`,
      ...(readiness
        ? [
            `- Open questions: ${readiness.questionCount}${questions?.parse === "none_found" ? " (no tagged block — unverified)" : ""}`,
          ]
        : []),
      `- Goal: ${input.prompt.slice(0, 400)}`,
      ...(councilNote ? [`- Council note: ${councilNote}`] : []),
      ...(failedPlanners.length > 0 && !council
        ? [
            `- Fallback omissions: ${failedPlanners.map((p) => `${p.harnessId} ${p.status}`).join(", ")}`,
          ]
        : []),
      "",
    ].join("\n"),
  );
  deps.writeRunTelemetry(
    store,
    paths,
    contract,
    runId,
    taskId,
    "plan",
    args.attemptTelemetries,
    winnerAttemptId,
  );
  if (questions && readiness) {
    log.emit("output.ready", { kind: "plan", path: planPath });
    log.emit("plan.questions", {
      parse: questions.parse,
      question_count: readiness.questionCount,
      readiness: readiness.state,
    });
  } else {
    log.emit("output.ready", { kind: "plan", path: planPath, state: "diagnostic" });
  }
  emitPlanTerminal(store, paths, log, terminal);
  return {
    spendUsd: ledger.spend(),
    runId,
    taskId,
    mode: "plan",
    lifecycle: planFacts.lifecycle,
    facts: planFacts,
    winner: null,
    runDir: paths.root,
    summary: readiness
      ? `${council ? `Council plan (merged by ${winnerHarness}; ${councilInputs})` : `Plan by ${winnerHarness}`}; ${readiness.questionCount} open question(s)${questions?.parse === "none_found" ? " (untagged plan — unverified)" : ""}${summarySuffix}.`
      : `${budgetFailure?.safeMessage}. Diagnostic plan: ${planPath}.`,
    candidates: planAttempts.map((p) => ({
      attemptId: p.attemptId,
      harnessId: p.harnessId,
      status: p.status,
    })),
  };
}

/** All Plan Stop paths project the same settled attempt evidence as Ask. */
export function cancelPlanRun(
  deps: PlanRunDeps,
  args: Pick<
    Parameters<typeof finalizePlanRun>[1],
    | "input"
    | "contract"
    | "taskId"
    | "runId"
    | "store"
    | "paths"
    | "log"
    | "ledger"
    | "planAttempts"
    | "attemptTelemetries"
  >,
): OrchestratorResult {
  const {
    input,
    contract,
    taskId,
    runId,
    store,
    paths,
    log,
    ledger,
    planAttempts,
    attemptTelemetries,
  } = args;
  return cancelledResult(
    log,
    runId,
    taskId,
    "plan",
    paths.root,
    planAttempts.map(({ attemptId, harnessId, status }) => ({ attemptId, harnessId, status })),
    () =>
      deps.writeRunTelemetry(
        store,
        paths,
        contract,
        runId,
        taskId,
        "plan",
        attemptTelemetries,
        null,
      ),
    ledger.spend(),
    input.signal,
    store,
    undefined,
    undefined,
    attemptTelemetries,
  );
}
