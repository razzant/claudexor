import type { EventLog } from "@claudexor/event-log";
import {
  ControlProblem,
  RoutePrimaryDivergedPayload as RoutePrimaryDivergedPayloadSchema,
} from "@claudexor/schema";

import { AskReadinessRefusal } from "./account-admission-refusal.js";
import { poolRefusalRows } from "./credential-cooldown.js";
import { safeErrorMessage } from "./runSupport.js";

/** An Auto Ask can fail a readiness check alongside another account's refusal.
 * Keep its concrete refusal if ranking leaves no alternative. Only a real
 * limit warrants the usual quota disclosure when another harness survives. */
export function askRoutingRefusal(error: unknown, autoAsk = false) {
  if (error instanceof AskReadinessRefusal) return { error, reason: error.fallbackReason };
  if (!autoAsk || !(error instanceof Error) || !("problem" in error)) return;
  const problem = ControlProblem.safeParse(error.problem).data;
  const causes = problem?.context.poolCauses;
  if (problem?.code !== "credential_pool_exhausted" || !Array.isArray(causes)) return;
  // A local store error or a location refusal can exclude a login without proving logout.
  const rows = poolRefusalRows(error);
  if (!causes.includes("auth") && !rows?.some((row) => row.rejected === "not_ready")) return;
  if (causes.includes("quota")) return { error, reason: undefined };
  return { error, reason: "account_readiness_unavailable" as const };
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
  askRefusal?: ReturnType<typeof askRoutingRefusal>,
): void {
  if (!log || !requested || ordered.some((r) => r.adapter.id === requested)) return;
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
        askRefusal?.reason ??
        (browserOmissions.includes(requested)
          ? "capability_incompatible"
          : survivedPool
            ? "quota_exhausted"
            : degraded
              ? "readiness_preferred"
              : "auth_unavailable"),
      detail: askRefusal?.reason
        ? safeErrorMessage(askRefusal.error)
        : survivedPool
          ? `${requested} is on cooldown or over its budget/quota pace`
          : (droppedDetail ??
            (degraded ? `${requested} is degraded${reasons}` : `${requested} is unavailable`)),
    }) as unknown as Record<string, unknown>,
  );
}
