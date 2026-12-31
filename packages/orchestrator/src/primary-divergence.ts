import type { EventLog } from "@claudexor/event-log";
import {
  ControlProblem,
  type FallbackReason,
  RoutePrimaryDivergedPayload as RoutePrimaryDivergedPayloadSchema,
} from "@claudexor/schema";

import { AskReadinessRefusal } from "./account-admission-refusal.js";
import { fullWeeklyHold, poolCauseRow, poolRefusalRows } from "./credential-cooldown.js";
import { safeErrorMessage } from "./runSupport.js";

/** The primary's pool verdict explains a switch on every harness. A real
 * limit takes precedence even when another account needs sign-in. */
function poolRoutingRefusal(error: unknown) {
  if (!(error instanceof Error) || !("problem" in error)) return;
  const problem = ControlProblem.safeParse(error.problem).data;
  const causes = problem?.context.poolCauses;
  if (problem?.code !== "credential_pool_exhausted" || !Array.isArray(causes)) return;
  const candidates = poolRefusalRows(error) ?? [];
  const rows = candidates.filter(poolCauseRow);
  // A local store failure or a location refusal can exclude an account without
  // proving sign-out, so not_ready also explains why Auto Ask could not run.
  const readiness =
    causes.includes("auth") ||
    rows.some(
      (row) => row.rejected === "not_ready" || row.unusable?.code === "verification_failed",
    );
  const held = problem.context.heldAccounts;
  let reason: FallbackReason | undefined;
  if (causes.includes("quota")) reason = "quota_exhausted";
  else if (readiness || rows.some((row) => row.unusable)) reason = "account_readiness_unavailable";
  else if (Array.isArray(held) && held.length && rows.every((row) => row.held)) {
    // A full reserve contributes no pool cause. Roles and extra usage hold no quota.
    const reserved =
      candidates.some((row) => row.rejected === fullWeeklyHold.rejected) ||
      rows.some((row) => row.headroom?.weekly_keep_percent);
    reason = reserved ? "owner_reserve" : "account_readiness_unavailable";
  }
  return { readiness, reason };
}

/** Only an Ask readiness refusal can replace a generic budget-routing
 * failure when no primary was refused. */
export function isAskRoutingRefusal(error: unknown, autoAsk: boolean): boolean {
  return (
    error instanceof AskReadinessRefusal || (autoAsk && !!poolRoutingRefusal(error)?.readiness)
  );
}

/** Disclose a requested or configured primary lost before dispatch. Browser
 * omissions carry their capability cause; existing pool/quota drops keep
 * their original classification. A degraded primary the Auto pool never
 * admitted was passed over for a doctor-ok route, not missing auth, so its
 * doctor status speaks (#133). No-op when the primary remains ordered. */
export function emitPrimaryDivergence(
  log: EventLog | undefined,
  requested: string | undefined,
  ordered: { adapter: { id: string } }[],
  pool: { adapter: { id: string } }[],
  dropped: string[],
  browserOmissions: string[] = [],
  statuses: ReadonlyMap<string, { status: string; reasons: string[] }> = new Map(),
  primaryError?: unknown,
): void {
  if (!log || !requested || ordered.some((r) => r.adapter.id === requested)) return;
  const refusalReason =
    primaryError instanceof AskReadinessRefusal
      ? primaryError.fallbackReason
      : poolRoutingRefusal(primaryError)?.reason;
  const survivedPool = pool.some((r) => r.adapter.id === requested);
  const droppedDetail = dropped.find(
    (d) => d.startsWith(`${requested} `) || d.startsWith(`${requested}(`),
  );
  const doctor = statuses.get(requested);
  const degraded = !survivedPool && !droppedDetail && doctor?.status === "degraded";
  const reasons = doctor?.reasons.length ? `: ${doctor.reasons.join("; ")}` : "";
  log.emit(
    "route.primary.diverged",
    RoutePrimaryDivergedPayloadSchema.parse({
      requested,
      effective: ordered[0]?.adapter.id ?? null,
      reason:
        refusalReason ??
        (browserOmissions.includes(requested)
          ? "capability_incompatible"
          : survivedPool
            ? "quota_exhausted"
            : degraded
              ? "readiness_preferred"
              : "auth_unavailable"),
      detail: refusalReason
        ? safeErrorMessage(primaryError)
        : survivedPool
          ? `${requested} is on cooldown or over its budget/quota pace`
          : (droppedDetail ??
            (degraded ? `${requested} is degraded${reasons}` : `${requested} is unavailable`)),
    }) as unknown as Record<string, unknown>,
  );
}
