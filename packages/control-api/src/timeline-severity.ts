import {
  commandOutcomeUnconfirmed,
  FallbackReason,
  isPreviousRunUnconfirmed,
  isProcessScopeDescendantsStopped,
} from "@claudexor/schema";

const WARNING_EVENT_TYPES = new Set([
  "route.fallback.started",
  "route.fallback.auth_switched",
  "route.fallback.exhausted",
  "route.primary.diverged",
  "route.pool.degraded",
  "route.profile.headroom_exceeded",
  "route.profile.rotation_exhausted",
  "delegation.belt.degraded",
  "policy.web.upgraded",
  "interaction.answer_discarded",
  "run.blocked",
  // The outcome stands; kept work or a stale tree needs the operator's attention.
  "workspace.settlement_failed",
]);
const ERROR_EVENT_TYPES = new Set(["run.failed", "reviewer.failed", "reviewer.timed_out"]);

/** A timeline row's severity, from typed event kinds and typed tool facts only
 * (no prose parsing). */
export function timelineSeverity(
  type: string,
  payload: Record<string, unknown>,
  tool: Record<string, unknown>,
): "info" | "warning" | "error" {
  if (payload["error"] || tool["status"] === "error" || ERROR_EVENT_TYPES.has(type)) return "error";
  // #450: a command still running in a background shell, timed out or in an
  // unknown state is not a finished success (typed fact, never row text).
  if (commandOutcomeUnconfirmed(tool["command_outcome"])) return "warning";
  const reason = FallbackReason.safeParse(payload["reason"]);
  if (
    type === "route.fallback.auth_switched" &&
    reason.success &&
    reason.data === "readiness_preferred"
  )
    return "info";
  if (type === "control.applied") {
    const control = payload["control"] as Record<string, unknown> | null | undefined;
    const timeLimit = payload["timeLimit"] as Record<string, unknown> | null | undefined;
    if (
      control?.["kind"] === "time_limit" &&
      control["action"] === "reached" &&
      timeLimit?.["mode"] === "soft"
    )
      return "warning";
  }
  // #888 / Windows run Jobs: warn when an earlier run may still touch this folder
  // or when remaining descendants had to be force-stopped after root exit.
  if (
    type === "harness.event" &&
    (isPreviousRunUnconfirmed(payload) || isProcessScopeDescendantsStopped(payload))
  )
    return "warning";
  if (WARNING_EVENT_TYPES.has(type)) return "warning";
  return "info";
}
