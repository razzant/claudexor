/**
 * ACP result projection helpers — pure functions, no server state.
 */
import { RequestError } from "@agentclientprotocol/sdk";
import { ControlProblem } from "@claudexor/schema";

const promptProblem = ControlProblem.pick({
  code: true,
  message: true,
  retryable: true,
  fieldErrors: true,
  requiredActions: true,
}).strip();

/** Preserve a validated daemon problem carried by the CLI bridge. An ordinary
 * throw keeps the SDK's existing error treatment rather than guessing a code. */
export function promptRequestError(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof RequestError) return error;
  const parsed = promptProblem.safeParse({ ...error, message: error.message });
  return parsed.success
    ? new RequestError(-32000, parsed.data.message, { claudexor: parsed.data })
    : error;
}

/**
 * One engine-parsed plan question (mirror of schema PlanQuestion — the ACP
 * projection needs only the fields rendered in the editor).
 */
export interface AcpPlanQuestion {
  id: string;
  kind: "single" | "multi" | "text";
  prompt: string;
  options?: Array<{ id: string; label: string }>;
  allow_text?: boolean;
}

/**
 * Render a plan turn's OPEN questions as ACP turn text (D14 design; SDK 1.2.1
 * has no multi-select/free-text typed input). Numbered, options inline, each
 * marked which accept multiple picks or free text. The user answers in an
 * ordinary follow-up plan turn — no ACP-side parsing into typed answers, no
 * separate answer channel. Returns "" when there are no questions to render.
 */
export function renderPlanQuestions(questions: readonly AcpPlanQuestion[]): string {
  if (questions.length === 0) return "";
  const lines: string[] = [
    `This plan has ${questions.length} open question${questions.length === 1 ? "" : "s"}. ` +
      `Answer ${questions.length === 1 ? "it" : "them"} in your next message and I'll revise the plan:`,
    "",
  ];
  questions.forEach((q, index) => {
    const tag =
      q.kind === "multi"
        ? " (choose one or more)"
        : q.kind === "text" || (q.options ?? []).length === 0
          ? " (free text)"
          : " (choose one)";
    lines.push(`${index + 1}. ${q.prompt}${tag}`);
    (q.options ?? []).forEach((option, optionIndex) => {
      lines.push(`   ${String.fromCharCode(97 + optionIndex)}) ${option.label}`);
    });
  });
  return lines.join("\n");
}

/**
 * Reduce a run result to the human-readable text the editor should show. The
 * orchestrator returns an OrchestratorResult whose `summary` is the primary
 * output; prefer it over dumping the whole internal object. Falls back to a
 * compact JSON string only when no summary/text field is present.
 */
export function summarizeResult(result: unknown): string {
  if (typeof result === "string") return result.trim();
  if (result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    for (const key of ["summary", "answer", "text"]) {
      const v = r[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    if (Object.hasOwn(r, "finalMessages")) {
      const { finalMessages: _address, ...primary } = r;
      return JSON.stringify(primary);
    }
    return JSON.stringify(result);
  }
  return result === undefined || result === null ? "" : String(result);
}
