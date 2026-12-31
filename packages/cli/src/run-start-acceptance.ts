import { acceptedReceiptMetadata, ControlProblem, isTerminalLifecycle } from "@claudexor/schema";
import { CliError, controlProblemError, withAcceptedReceipt } from "./cli-error.js";
import type { DaemonRunOutcome } from "./daemon-run.js";

/** Only a lost observation calls for follow. Keep ordinary refusals intact. */
export function runStartError(status: number, body: unknown, action = "run enqueue") {
  const problem = controlProblemError(status, body, `${action} failed (HTTP ${status})`);
  const { jobId, state } = problem.context ?? {};
  if (typeof jobId !== "string" || !jobId || state != null) return problem;
  if (problem.code === "run_observation_lost") return withAcceptedReceipt(problem, { jobId });
  if (status !== 500 || problem.code !== "http_500") return problem;
  const hint = `Start unconfirmed. Check \`claudexor follow ${jobId}\`. Do not start it again.`;
  return new CliError(problem.category, `${hint} ${problem.message}`, {
    ...problem,
    retryable: false,
    requiredActions: [hint, ...(problem.requiredActions ?? [])],
  });
}

/** CLI text and REPL lack the separate job context and action fields. */
export function humanJobFailure(error: unknown) {
  if (!(error instanceof CliError)) return error;
  const { jobId, state } = error.context ?? {};
  if (typeof jobId !== "string" || !jobId) return error;
  if (typeof state !== "string" || !isTerminalLifecycle(state)) return error;
  const text = [`job ${jobId}:`, error.message, ...(error.requiredActions ?? [])].join(" ");
  return new CliError(error.category, text, error);
}

/** Only the daemon's terminal state confirms failure before binding. */
export function acceptedPreRunFailure(status: number, body: unknown): DaemonRunOutcome | null {
  const problem = ControlProblem.safeParse(body);
  if (!problem.success) return null;
  const { jobId, state } = problem.data.context;
  if (typeof jobId !== "string" || !jobId || typeof state !== "string") return null;
  if (!isTerminalLifecycle(state)) return null;
  return {
    ...acceptedReceiptMetadata(problem.data.context),
    jobId,
    runId: "",
    runDir: "",
    status: state,
    error: problem.data.message,
    errorCode: problem.data.code,
    errorStatus: status,
    errorRetryable: problem.data.retryable,
    errorRequiredActions: problem.data.requiredActions,
    errorContext: problem.data.context,
  };
}

/**
 * What a Stop makes of an accepted start whose run does not exist yet: its turn keeps the typed
 * reason (INV-093). A job that holds a deadline cannot be replayed, even if Stop beat its deadline.
 */
export function stoppedBeforeRun(signal: AbortSignal, deadlineHeld: boolean): Error {
  return Object.assign(new Error("Stopped before the run started."), {
    code: typeof signal.reason === "string" ? signal.reason : "user_cancelled",
    status: 409,
    retryable: !deadlineHeld,
  });
}
