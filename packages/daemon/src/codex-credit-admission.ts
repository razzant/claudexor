import {
  quotaSnapshotAvailability,
  quotaWindowFreshness,
  type AccountResourceSnapshot,
  type QuotaConstraint,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { hashJson } from "@claudexor/util";

export function codexCreditPayerId(fingerprint: string): string {
  return hashJson(["claudexor/codex-credit-payer/v1", fingerprint]);
}

function ordinaryTextWindow(window: QuotaConstraint) {
  return (
    window.used_ratio === 1 &&
    window.cooldown_until === null &&
    !window.applies_to_models?.length &&
    !window.applies_to_model_prefixes?.length &&
    window.applies_to_request_kinds?.length === 1 &&
    window.applies_to_request_kinds[0] === "text"
  );
}

const ordinaryCodexWindowIds = [
  "codex:primary",
  "codex:secondary",
  "default:primary",
  "default:secondary",
];

/** Only these explicit, ordinary text windows support native credits. */
export function isCodexCreditWindow(window: QuotaConstraint) {
  return ordinaryTextWindow(window) && ordinaryCodexWindowIds.includes(window.id);
}

function spendingBlocked(poll: QuotaSnapshot, account: AccountResourceSnapshot): boolean {
  return (
    account.diagnostics.observed_at === poll.observed_at &&
    account.diagnostics.value?.some(
      // The legacy response sometimes used a bare code for a null or false field.
      ({ code }) =>
        ![
          "spend_control_not_asserted",
          "ordinaryUsageAllowed",
          "rateLimitReachedType",
          "rate_limit_reached",
        ].includes(code),
    ) === true
  );
}

function coveredWindows(poll: QuotaSnapshot, account: AccountResourceSnapshot, now: number) {
  const { balances } = account;
  if (
    balances.source !== "codex_app_server" ||
    balances.freshness !== "fresh" ||
    balances.observed_at !== poll.observed_at ||
    balances.last_error !== null
  )
    return [];
  return poll.constraints.filter((window) => {
    if (!isCodexCreditWindow(window) || quotaWindowFreshness(poll, window, now) !== "fresh")
      return false;
    const bucket = window.id.split(":")[0]!;
    // Historical single-bucket responses call the window "default" but
    // have always published the resource as codex:credits.
    const key =
      bucket === "default" &&
      !poll.constraints.some((c) => c.id.startsWith("codex:")) &&
      !balances.value?.some((row) => row.id === "default:credits")
        ? "codex"
        : bucket;
    return balances.value?.some(
      (row) =>
        row.id === key + ":credits" &&
        row.unit === "credits" &&
        row.has_balance === true &&
        row.amount !== null &&
        /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(row.amount) &&
        Number.isFinite(Number(row.amount)) &&
        Number(row.amount) > 0,
    );
  });
}

/** A payer-bound poll and its balance can cover matching ordinary spent
 * windows, but never erase a snapshot or clear an independent blocker. */
export function codexCreditCoverageProblem(
  snapshots: readonly QuotaSnapshot[],
  resources: AccountResourceSnapshot | undefined,
  payer: { observedAt: string; ordinaryUsageAllowed: boolean },
  model: string | null,
  now: number,
): string | null {
  const poll = snapshots.find(
    (s) => s.source === "codex_app_server" && s.observed_at === payer.observedAt,
  );
  if (!poll || !resources) return "paired_poll_unavailable";
  if (spendingBlocked(poll, resources)) return "provider_spending_blocked";
  const windows = coveredWindows(poll, resources, now);
  if (!windows.length) {
    const reported = poll.constraints.filter(
      (window) =>
        ordinaryCodexWindowIds.includes(window.id) &&
        quotaWindowFreshness(poll, window, now) === "fresh",
    );
    if (
      payer.ordinaryUsageAllowed === true &&
      reported.length &&
      reported.every((window) => window.used_ratio !== null && window.used_ratio < 1)
    )
      return "included_usage_remaining";
    return "credits_unavailable";
  }
  if (payer.ordinaryUsageAllowed !== false) return "credits_unavailable";
  const blocked = snapshots.some((snapshot) => {
    const { source } = snapshot;
    const independent = snapshot.constraints.filter(
      (c) =>
        !ordinaryTextWindow(c) ||
        !["codex_app_server", "codex_app_server_event", "codex_rollout"].includes(source) ||
        !windows.some(
          (w) =>
            (source === "codex_rollout" ? w.id.split(":")[1] === c.id : w.id === c.id) &&
            w.window_seconds === c.window_seconds,
        ),
    );
    return (
      quotaSnapshotAvailability(
        { source, constraints: independent },
        {
          model,
          now: new Date(now),
          requestKind: "text",
        },
      ).state !== "available"
    );
  });
  return blocked ? "quota_blocked" : null;
}
