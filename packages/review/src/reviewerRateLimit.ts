import { isFinalAccessRefusal } from "@claudexor/core";
import {
  quotaConstraintAppliesToRequestKind,
  quotaSnapshotAvailability,
  type HarnessEvent,
  type RateLimitSignal,
} from "@claudexor/schema";

/**
 * True when any rate-limit signal observed during this reviewer try is still
 * active at `now` and applies to this try's model (`text` request kind).
 *
 * - An unknown-reopening refusal (`reopening: "unknown"`) stays active.
 * - A dated limit (`resets_at`) stays active only while `resets_at > now`; an
 *   already-elapsed window does not block a subsequent transient retry.
 * - A bare backoff (`resets_at: null`, no `reopening: "unknown"`) is
 *   transport-like and does not suppress transient retry.
 * - Scoped limits use `quotaSnapshotAvailability` when the try's model is
 *   known; when no model was requested or observed, any active text-applicable
 *   refusal emitted by this try applies to it.
 */
export function hasActiveApplicableRateLimit(
  limits: readonly RateLimitSignal[],
  model: string | null,
  now: Date = new Date(),
): boolean {
  if (limits.length === 0) return false;
  const nowMs = now.getTime();
  return limits.some((limit) => {
    const unknown = limit.reopening === "unknown";
    const resetMs = limit.resets_at ? Date.parse(limit.resets_at) : Number.NaN;
    const datedActive = Number.isFinite(resetMs) && resetMs > nowMs;
    if (!unknown && !datedActive) return false;
    if (!quotaConstraintAppliesToRequestKind(limit, "text")) return false;
    if (model === null) return true;
    const probeUntil = unknown ? new Date(nowMs + 60_000).toISOString() : limit.resets_at;
    return (
      quotaSnapshotAvailability(
        {
          constraints: [
            {
              id: limit.constraint_id ?? "cooldown",
              label: "Cooldown",
              ...(limit.applies_to_models !== undefined
                ? { applies_to_models: limit.applies_to_models }
                : {}),
              ...(limit.applies_to_model_prefixes !== undefined
                ? { applies_to_model_prefixes: limit.applies_to_model_prefixes }
                : {}),
              ...(limit.applies_to_request_kinds !== undefined
                ? { applies_to_request_kinds: limit.applies_to_request_kinds }
                : {}),
              used_ratio: null,
              window_seconds: null,
              resets_at: limit.resets_at,
              cooldown_until: probeUntil,
            },
          ],
        },
        { now, model, requestKind: "text" },
      ).state !== "available"
    );
  });
}

/** What one reviewer try's stream says about running it again: a transient
 * signal asks for a retry unless the vendor finally refused the login in that
 * try (#318) or a limit still holds the try's model. */
export function createReviewerRetryGate() {
  const limits: RateLimitSignal[] = [];
  let transient = false;
  let refused = false;
  return {
    observe(
      ev: Pick<HarnessEvent, "rate_limit" | "transient" | "status" | "payload" | "request_refusal">,
    ): void {
      if (ev.rate_limit) limits.push(ev.rate_limit);
      if (ev.transient) transient = true;
      if (isFinalAccessRefusal(ev) || ev.request_refusal !== undefined) refused = true;
    },
    allowsRetry(model: string | null, now?: Date): boolean {
      return transient && !refused && !hasActiveApplicableRateLimit(limits, model, now);
    },
  };
}
