import {
  OUTPUT_SCHEMA_DIALECTS,
  RunOutcomeFacts,
  isTerminalLifecycle,
  outcomeExitCode,
  type ControlRunSummary,
} from "@claudexor/schema";
import type { DaemonClient } from "@claudexor/daemon";
import { projectRunFacts } from "./run-facts-projection.js";
import { CliError } from "./cli-problem.js";
import type { DaemonRunOutcome } from "./daemon-run.js";

/** Highest priority first. Only a missing work state can come from a later source. */
function fillWorkState(status: string, ...sources: (RunOutcomeFacts | undefined)[]) {
  const matching = sources.filter((f) => f?.lifecycle === status);
  const first = matching[0];
  const work_state = matching.find((f) => f?.work_state)?.work_state;
  return first && !first.work_state && work_state ? { ...first, work_state } : first;
}

export function projectRunOutcomeFacts(
  detail: Record<string, unknown> | null,
  out?: DaemonRunOutcome,
): RunOutcomeFacts | null {
  const summary = detail?.summary as
    { runId: string; state: string; outcomeFacts?: unknown } | undefined;
  const facts = RunOutcomeFacts.safeParse(summary?.outcomeFacts).data;
  if (!out) return facts ?? null;
  const sameRun = summary?.runId === out.runId && summary.state === out.status;
  return fillWorkState(out.status, sameRun ? facts : undefined, out.outcomeFacts) ?? null;
}

/** Bind the whole schema-checked response before using any part of it.
 * Legacy detail can decide exit across a status conflict, but cannot authorize
 * another turn or supply a banner or Apply hint for the observed terminal. */
export function checkedCliOutcome(detail: Record<string, unknown> | null, out: DaemonRunOutcome) {
  if (!detail) return { detail, facts: out.outcomeFacts ?? null };
  const summary = detail.summary as ControlRunSummary;
  if (summary.runId !== out.runId || (out.jobId && summary.jobId !== out.jobId))
    throw new CliError("operational", "run detail belongs to a different run or job", {
      code: "invalid_service_response",
    });
  const receipt = projectRunFacts(detail, {
    runId: out.runId,
    lifecycle: out.status as RunOutcomeFacts["lifecycle"],
  });
  if (
    (summary.outcomeFacts && summary.outcomeFacts.lifecycle !== summary.state) ||
    (receipt && receipt.outcome.lifecycle !== summary.state)
  )
    throw new CliError("operational", "run detail contains contradictory terminal states", {
      code: "invalid_service_response",
    });
  if (!isTerminalLifecycle(summary.state)) return { detail: null, facts: out.outcomeFacts ?? null };
  if (summary.state !== out.status) {
    const facts = projectRunOutcomeFacts(detail);
    if (outcomeExitCode(facts) !== 0)
      throw new CliError("operational", "run detail disagrees with the observed status", {
        code: "invalid_service_response",
      });
    return { detail: null, facts };
  }
  return { detail, facts: projectRunOutcomeFacts(detail, out) };
}

/** Additive typed fields for a terminal daemon refusal. The daemon remains
 * the source of code/status/retryability; domain catalogs enrich only their
 * own code with stable machine-readable remedies. */
export function daemonOutcomeProblemFields(out: DaemonRunOutcome): Record<string, unknown> {
  if (!out.errorCode) return {};
  return {
    code: out.errorCode,
    ...(out.errorStatus !== undefined ? { errorStatus: out.errorStatus } : {}),
    ...(out.errorRetryable !== undefined ? { retryable: out.errorRetryable } : {}),
    ...(out.errorRequiredActions !== undefined
      ? { requiredActions: out.errorRequiredActions }
      : {}),
    ...(out.errorContext !== undefined ? { context: out.errorContext } : {}),
    ...(out.errorCode === "unsupported_schema_dialect"
      ? {
          supportedDialects: OUTPUT_SCHEMA_DIALECTS.map(({ dialect, uri }) => ({ dialect, uri })),
        }
      : {}),
  };
}

export function mergeDaemonRunOutcome(
  started: DaemonRunOutcome,
  final: Partial<Awaited<ReturnType<DaemonClient["status"]>>> | null,
  streamed?: RunOutcomeFacts,
): DaemonRunOutcome {
  if (
    (isTerminalLifecycle(started.status) &&
      final?.state !== started.status &&
      (final?.id !== started.jobId || !isTerminalLifecycle(final.state ?? ""))) ||
    (final?.id && final.id !== started.jobId) ||
    (final?.runId && started.runId && final.runId !== started.runId)
  )
    final = null;
  const runId = started.runId || final?.runId || "";
  const status = final?.state ?? started.status;
  const result = final?.result as
    { runId?: string; lifecycle?: string; facts?: unknown } | undefined;
  const facts =
    runId && (result?.runId ?? final?.runId) === runId && (result?.lifecycle ?? status) === status
      ? RunOutcomeFacts.safeParse(result?.facts).data
      : undefined;
  return {
    ...started,
    runId,
    status,
    outcomeFacts: fillWorkState(status, facts, started.outcomeFacts, streamed),
    runDir: final?.runDir ?? started.runDir,
    error: final?.error ?? started.error,
    errorCode: final?.errorCode ?? started.errorCode,
    errorStatus: final?.errorStatus ?? started.errorStatus,
    errorRetryable: final?.errorRetryable ?? started.errorRetryable,
    errorRequiredActions: final?.errorRequiredActions ?? started.errorRequiredActions,
    errorContext: final?.errorContext ?? started.errorContext,
  };
}
