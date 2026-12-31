import {
  attachmentReadFact,
  isTerminalLifecycle,
  acceptedReceiptMetadata,
  PROCESS_SCOPE_DESCENDANTS_STOPPED_TEXT,
  PROCESS_SCOPE_DESCENDANTS_STOPPED_TITLE,
  WINDOWS_JOB_DESCENDANTS_STOPPED_REASON,
  taskGroupReceiptMetadata,
  type ModeKind,
  type RunOutcomeFacts,
  type RunProcessScopeOutcome,
} from "@claudexor/schema";
import { daemonOutcomeProblemFields } from "./daemon-outcome.js";
import type { DaemonRunOutcome } from "./daemon-run.js";
import {
  projectDelegation,
  terminalDelegationLines,
  terminalDetailFields,
} from "./delegation-output.js";
import { projectTerminalDetailFields } from "./run-facts-projection.js";
import { creditAdmissionLines, creditAttempts } from "./account-credits-output.js";
import {
  projectOutcomeBanner,
  projectRunFailure,
  projectRunRoute,
  projectRunRouteControls,
} from "./run-detail-projections.js";

type TerminalRunOutputOptions = {
  frame?: "run.terminal";
  summary?: string | undefined;
  /** The conversation this run is a turn of, so `ask --thread <id>` can continue it. */
  threadId?: string | undefined;
};

/** Human terminal projection of the daemon-owned typed remedies. */
export function terminalRunRequiredActionLines(out: DaemonRunOutcome): string[] {
  return [
    ...(!out.runDir && out.jobId ? [`  job: ${out.jobId}`] : []),
    ...(out.errorRequiredActions ?? []).map((action) => `  next: ${action}`),
  ];
}

/** The ordinary run's server-owned headline, route and delegation lines. */
export function terminalRunDetailLines(detail: Record<string, unknown> | null): string[] {
  const banner = projectOutcomeBanner(detail);
  const failure = projectRunFailure(detail);
  return [
    ...(banner ? [`  ${banner}`] : []),
    ...(failure?.category === "cancelled" && failure.code === "delivery_unknown"
      ? failure.nextActions.map((action) => `  next: ${action}`)
      : []),
    ...terminalRunRouteLines(detail),
    ...terminalProcessScopeWarningLines(detail),
    ...terminalDelegationLines(projectDelegation(detail)),
    ...creditAdmissionLines(creditAttempts(detail)),
  ];
}

/** Text inspect reads the receipt even when the status event fell outside the timeline. */
export function inspectProcessScopeWarnings(
  scope: Pick<RunProcessScopeOutcome, "completeness_reason" | "incomplete">,
): string[] {
  const reasons = scope.completeness_reason?.split("\n") ?? [];
  const lines: string[] = [];
  if (reasons.at(-1) === WINDOWS_JOB_DESCENDANTS_STOPPED_REASON) {
    reasons.pop();
    lines.push(`warning: ${PROCESS_SCOPE_DESCENDANTS_STOPPED_TEXT}`);
  }
  if (scope.incomplete)
    lines.push(`warning: process scope incomplete (${reasons.join("\n") || "unknown"})`);
  return lines;
}

function terminalProcessScopeWarningLines(detail: Record<string, unknown> | null): string[] {
  const timeline = detail?.["timeline"];
  if (!Array.isArray(timeline)) return [];
  const hit = timeline.find((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const row = entry as Record<string, unknown>;
    return (
      row["type"] === "harness.event" &&
      row["harnessId"] === null &&
      row["attemptId"] === null &&
      (row["textKind"] ?? null) === null &&
      (row["toolName"] ?? null) === null &&
      row["severity"] === "warning" &&
      row["title"] === PROCESS_SCOPE_DESCENDANTS_STOPPED_TITLE
    );
  }) as Record<string, unknown> | undefined;
  if (!hit) return [];
  const text =
    typeof hit["detail"] === "string" && hit["detail"].trim()
      ? hit["detail"].trim()
      : PROCESS_SCOPE_DESCENDANTS_STOPPED_TEXT;
  return [`  warning: ${text}`];
}

/** Disclose engine substitutions and declared access limits in the ordinary CLI result. */
export function terminalRunRouteLines(detail: Record<string, unknown> | null): string[] {
  const lines: string[] = [];
  const route = projectRunRoute(detail);
  // An engine override the live catalog could not prove a different model is
  // still disclosed with the id it sent (modelFallback null on a reached adapter).
  const unprovenOverride =
    route !== null && route.modelFallback === null && route.adapterHandoff === true;
  if (
    route &&
    (route.harnessFallback === true || route.modelFallback === true || unprovenOverride)
  ) {
    const requested = `${route.requestedHarness ?? "auto"}/${route.requestedModel ?? "default"}`;
    const replacedHarness = route.fallbackFromHarness
      ? `; replaced harness ${route.fallbackFromHarness}`
      : "";
    const replacedModel = route.fallbackFromModel
      ? `; model before override ${route.fallbackFromModel}`
      : "";
    const submitted = `${route.harnessId ?? "unknown"}/${route.submittedModel ?? "default"}`;
    const modelLabel =
      route.modelFallback === true
        ? "fallback model"
        : unprovenOverride
          ? "engine model override (same model not proven)"
          : null;
    const label = [route.harnessFallback === true ? "fallback harness" : null, modelLabel]
      .filter(Boolean)
      .join("; ");
    lines.push(
      `  ${label}: requested ${requested}${replacedHarness}${replacedModel}; adapter ${submitted}${route.submittedNativeModel ? ` (prepared ${route.submittedNativeModel})` : ""}; reported ${route.observedModel ?? "unknown"}`,
    );
  }
  for (const route of projectRunRouteControls(detail) ?? []) {
    if (route.access !== "readonly" || route.accessMechanism === "fs_sandbox") continue;
    const boundary =
      route.accessMechanism === "native_settings"
        ? "OS file boundary unknown (native settings)"
        : "no OS file boundary declared";
    const start = route.nativeSessionStarted ? "" : " (prepared; no native start reported)";
    lines.push(`  access: ${route.harnessId} readonly — ${boundary}${start}`);
  }
  return [...new Set(lines)];
}

/** One owner for the identical terminal envelope emitted by JSON and NDJSON runs. */
export function projectTerminalRunOutput(
  out: DaemonRunOutcome,
  mode: ModeKind,
  detail: Record<string, unknown> | null,
  options: TerminalRunOutputOptions = {},
): Record<string, unknown> {
  const route = projectRunRoute(detail);
  const routeControls = projectRunRouteControls(detail);
  const creditAdmissions = creditAttempts(detail);
  return {
    ...(out.runId ? {} : taskGroupReceiptMetadata(out.errorContext)),
    ...acceptedReceiptMetadata(out),
    ...(options.frame ? { frame: options.frame } : {}),
    runId: out.runId,
    runDir: out.runDir,
    status: out.status,
    ...(out.outcomeFacts && { outcomeFacts: out.outcomeFacts }),
    ...(out.streamIncomplete && { streamIncomplete: true }),
    jobId: out.jobId,
    mode,
    ...(options.threadId ? { threadId: options.threadId } : {}),
    ...(out.error ? { error: out.error } : {}),
    ...daemonOutcomeProblemFields(out),
    ...(options.summary ? { summary: options.summary } : {}),
    ...attachmentReadFact(detail),
    ...(route ? { route } : {}),
    ...(routeControls ? { routeControls } : {}),
    ...terminalDetailFields(detail),
    ...(creditAdmissions.length ? { creditAdmissions, creditDebit: "unobserved" } : {}),
    // Unified identity binding (S2): like the control-api projection, the CLI
    // asserts the receipt's lifecycle against the settled daemon job state —
    // the daemon job state IS the run lifecycle (D8) once terminal.
    ...projectTerminalDetailFields(detail, {
      ...(out.runId ? { runId: out.runId } : {}),
      ...(isTerminalLifecycle(out.status)
        ? { lifecycle: out.status as RunOutcomeFacts["lifecycle"] }
        : {}),
    }),
  };
}
