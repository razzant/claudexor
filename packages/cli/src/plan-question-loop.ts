/**
 * CLI plan question loop (D17/D31): when a plan turn ends `needs_answers`, an
 * interactive TTY offers to answer the ENGINE-parsed typed questions inline and
 * submits the answers as an ordinary FOLLOW-UP PLAN TURN (POST /threads/:id/
 * turns) — the same server path every surface uses, the same lane, no separate
 * answer channel. Answers ride the plan turn prompt; the planner reads them and
 * re-derives readiness. Non-TTY/--json is unchanged (readiness + guidance only).
 *
 * The composition core is pure so single/multi/text/skip paths are unit-tested
 * without a live daemon or TTY.
 */
import { createInterface } from "node:readline/promises";
import {
  ControlRunDetail,
  type PaidBudget,
  type PlanQuestion,
  type PromptCacheTtl,
} from "@claudexor/schema";
import { cliCreditApproval } from "./account-credits-client.js";
import { parseChoiceIndexes } from "./choice-input.js";
import { withAcceptedReceipt } from "./cli-error.js";
import { print } from "./cli-io.js";
import { checkedCliOutcome } from "./daemon-outcome.js";
import { enqueueAndAwait, followAcceptedRun } from "./daemon-run.js";
import type { ControlApiAddress } from "./live.js";
import { fetchCliRunDetail } from "./run-detail-fetch.js";
import { terminalRunDetailLines, terminalRunRequiredActionLines } from "./terminal-run-output.js";

/** One question's resolved answer text, or null to SKIP it (blank input). */
export function resolvePlanAnswer(question: PlanQuestion, raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null; // blank = skip this question
  // Free-text questions (and any option-less question) take the line verbatim.
  if (question.kind === "text" || question.options.length === 0) return trimmed;
  // single/multi: numeric picks (1-based) resolve to option labels; anything
  // that is not a clean pick list is honest free text (the planner reads prose).
  const picks = parseChoiceIndexes(trimmed, question.options.length, question.kind === "multi");
  if (!picks) return trimmed;
  const labels = picks.map((index) => question.options[index]?.label ?? "").filter(Boolean);
  return labels.length > 0 ? labels.join(", ") : trimmed;
}

/** Build the follow-up plan-turn prompt from the answered questions. */
export function composePlanAnswerPrompt(answered: { prompt: string; answer: string }[]): string {
  const body = answered.map((a, index) => `${index + 1}. ${a.prompt}\n   → ${a.answer}`).join("\n");
  return (
    `Here are my answers to the plan's open questions:\n\n${body}\n\n` +
    `Please revise the plan with these answers and re-list any questions that remain open.`
  );
}

/** Minimal input surface so the loop is testable without a real readline. */
export interface PlanAnswerIo {
  question(prompt: string): Promise<string>;
}

/**
 * Prompt each open question and compose the follow-up plan-turn prompt. Returns
 * null when the user skips every question (nothing to submit). Pure over `io`.
 */
export async function collectPlanAnswers(
  questions: PlanQuestion[],
  io: PlanAnswerIo,
): Promise<string | null> {
  const answered: { prompt: string; answer: string }[] = [];
  for (const q of questions) {
    print("");
    const kindTag =
      q.kind === "multi" ? "  (choose one or more)" : q.kind === "text" ? "  (free text)" : "";
    print(`? ${q.prompt}${kindTag}`);
    q.options.forEach((o, idx) => print(`   ${idx + 1}) ${o.label}`));
    const hint =
      q.options.length === 0
        ? "free text, or blank to skip"
        : q.kind === "multi"
          ? "numbers separated by commas, free text, or blank to skip"
          : "a number, free text, or blank to skip";
    const raw = await io.question(`   answer (${hint}): `);
    const resolved = resolvePlanAnswer(q, raw);
    if (resolved !== null) answered.push({ prompt: q.prompt, answer: resolved });
  }
  return answered.length > 0 ? composePlanAnswerPrompt(answered) : null;
}

/**
 * TTY wrapper: prompt on the controlling terminal. Returns null on a non-TTY
 * stdin, an empty question set, or when the user skips everything — the caller
 * then keeps today's readiness guidance untouched.
 */
export async function promptPlanAnswersOnTty(questions: PlanQuestion[]): Promise<string | null> {
  if (!process.stdin.isTTY || questions.length === 0) return null;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await collectPlanAnswers(questions, { question: (prompt) => rl.question(prompt) });
  } catch {
    // Ctrl-C / closed input: leave the plan as-is, print no answers.
    return null;
  } finally {
    rl.close();
  }
}

/** Print the server-derived plan readiness (D17) — one derivation owner. */
export function printPlanReadiness(
  readiness: { state: string; questionCount: number } | null,
): void {
  if (readiness?.state === "needs_answers") {
    print(
      `  plan needs answers: ${readiness.questionCount} open question(s) — answer in a follow-up plan turn, then implement`,
    );
  } else if (readiness?.state === "unverified") {
    print(`  plan questions unverified: the planner emitted no tagged Open Questions block`);
  } else if (readiness?.state === "ready") {
    print(`  plan ready: no open questions`);
  }
}

const planFields = ControlRunDetail.pick({ planReadiness: true, planQuestions: true });

/**
 * Plan question loop (D17/D31): print the plan's derived readiness, then — on
 * an interactive TTY plan turn that belongs to a THREAD (a lane to continue) —
 * offer to answer the typed questions inline and submit them as a FOLLOW-UP
 * PLAN TURN through the same POST /threads/:id/turns path. Return the last
 * follow-up and its detail so the CLI can project it without a second read.
 */
export async function runPlanQuestionLoop(opts: {
  client: Parameters<typeof enqueueAndAwait>[0];
  addr: ControlApiAddress;
  threadId: string | undefined;
  runId: string;
  detail: Record<string, unknown> | null;
  /** The command's prompt-cache lifetime; a thread turn does not inherit it. */
  promptCacheTtl?: PromptCacheTtl;
  paidBudget?: PaidBudget;
}) {
  const { client, addr, threadId } = opts;
  let last;
  let currentRunId = opts.runId;
  let detail = opts.detail;
  for (let round = 0; detail; round += 1) {
    const { planReadiness, planQuestions } = planFields.parse(detail);
    printPlanReadiness(planReadiness);
    if (!threadId || !process.stdin.isTTY) break;
    if (round >= 5 || planReadiness?.state !== "needs_answers") break;
    const answerPrompt = await promptPlanAnswersOnTty(planQuestions);
    if (!answerPrompt) break; // skipped every question — leave the plan as-is
    print("");
    print("  submitting answers as a follow-up plan turn...");
    const creditApproval = await cliCreditApproval(addr, opts.paidBudget);
    const next = await enqueueAndAwait(
      client,
      addr,
      {
        prompt: answerPrompt,
        mode: "plan",
        answersPlanRunId: currentRunId,
        threadId,
        scope: { kind: "project", root: process.cwd() },
        execution: { isolation: "envelope" },
        ...(opts.promptCacheTtl ? { promptCacheTtl: opts.promptCacheTtl } : {}),
        ...(opts.paidBudget ? { paidBudget: opts.paidBudget } : {}),
        ...(creditApproval ? { creditApproval } : {}),
      },
      { waitForTerminal: false },
    );
    if (!next.runId || !next.runDir) {
      print(
        `  follow-up turn did not start: ${next.status}${next.error ? ` — ${next.error}` : ""}`,
      );
      for (const line of terminalRunRequiredActionLines(next)) print(line);
      return { out: next, detail: null, facts: next.outcomeFacts ?? null };
    }
    const nextOutcome = await followAcceptedRun(client, addr, next, false);
    const nextStatus = nextOutcome.status;
    print("");
    print(`run ${next.runId} [${nextStatus}]`);
    try {
      last = {
        out: nextOutcome,
        ...checkedCliOutcome(
          await fetchCliRunDetail(addr, next.runId, !!creditApproval),
          nextOutcome,
        ),
      };
      detail = last.detail;
    } catch (error) {
      throw withAcceptedReceipt(error, nextOutcome);
    }
    for (const line of terminalRunDetailLines(detail)) print(line);
    print(`  artifacts: ${nextOutcome.runDir}`);
    if (nextOutcome.error) print(`  error: ${nextOutcome.error}`);
    for (const line of terminalRunRequiredActionLines(nextOutcome)) print(line);
    if (nextStatus !== "succeeded") break;
    currentRunId = next.runId;
  }
  return last;
}
