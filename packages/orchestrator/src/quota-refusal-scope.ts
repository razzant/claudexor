import { isFinalAccessRefusal } from "@claudexor/core";
import {
  ControlProblem,
  REOPENING_UNKNOWN_REFUSAL_CODE,
  type HarnessEvent,
  type QuotaRefusal,
  type QuotaRequestKind,
} from "@claudexor/schema";
import type { AccountLimits, AccountRule } from "./account-policy.js";
import { fullWeeklyHold, quotaRefusalResetsAt, type QuotaBlock } from "./credential-cooldown.js";
import {
  effectiveLimitAction,
  limitSubjectRoute,
  type HeadroomBreach,
  type ProfilePolicy,
} from "./credential-profile-rotation.js";
import type { CredentialProfile } from "@claudexor/schema";

/**
 * Why quota admission refused an account. A provider block (spent window with
 * a future reset, or a live cooldown) outranks the owner's reserve whatever the
 * threshold or check order; a breach at 100% is provider-reported spending; a
 * breach below 100% is the owner's saved reserve while the provider still
 * reports quota left. So is an account's weekly reserve that no current reading
 * can check: its usage and window are null, never guessed. Authentication and
 * billing are never quota bases.
 */
export function quotaRefusalBasis(
  breach: HeadroomBreach | null,
  block: QuotaBlock | null,
): QuotaRefusal | null {
  if (block) {
    const same = breach !== null && breach.constraint_id === block.constraint_id;
    return {
      basis: block.kind === "cooldown" ? "provider_cooldown" : "provider_window",
      constraintId: block.constraint_id,
      usedRatio: same ? breach.used_ratio : null,
      threshold: breach?.threshold ?? null,
    };
  }
  if (!breach) return null;
  return {
    basis: (breach.used_ratio ?? 0) >= 1 ? "provider_window" : "owner_reserve",
    constraintId: breach.constraint_id,
    usedRatio: breach.used_ratio,
    threshold: breach.threshold,
  };
}

export { quotaRefusalResetsAt };

/** A full weekly reserve has a zero usage threshold even without a reading. */
export function reserveActions(refusal?: QuotaRefusal, resetsAt?: string | null): string[] {
  if (refusal?.basis !== "owner_reserve") return [];
  if (resetsAt != null)
    return [
      "Your saved quota reserve (headroom_threshold or the account's weekly reserve) holds the account back, not a provider limit; wait for the reset, choose another account, or change the reserve in Settings",
    ];
  // A race also drops window and usage when its candidates disagree.
  if (refusal.threshold !== 0 && refusal.usedRatio === null && refusal.constraintId === null)
    return [
      "Check the saved reserves in Settings. If weekly usage is unknown, check again after a fresh poll",
    ];
  return [
    "Your reserve leaves no quota for new work. Choose another account or change the reserve in Settings",
  ];
}

/** What a person reads about an account its own rules hold back, or null when none does. */
export function heldByRule(
  rule: Pick<AccountRule, "excluded"> & { weeklyKeepPercent?: number },
  breach: HeadroomBreach | null,
): string | null {
  if (rule.weeklyKeepPercent === 100 || breach?.weekly_keep_percent === 100)
    return fullWeeklyHold.held;
  if (rule.excluded === "manual_only") return "manual only; pin it to use it";
  if (rule.excluded === "extra_usage_enabled") return "paid extra usage is on; pin it to use it";
  if (!breach?.weekly_keep_percent) return null;
  return breach.used_ratio === null
    ? `current weekly usage is unknown, so its ${breach.weekly_keep_percent}% weekly reserve cannot be checked`
    : `weekly reserve of ${breach.weekly_keep_percent}% reached${breach.resets_at ? `; resets ${breach.resets_at}` : ""}`;
}

/** What a person reads about the usage that keeps an account from new work: the provider's
 * limit or the saved collective reserve, null when neither does. An account's own weekly
 * reserve is told first, in the words of `heldByRule`. */
export function usageRefusalText(
  breach: HeadroomBreach | null,
  block: QuotaBlock | null,
): string | null {
  if (block?.reopening) return "the vendor refused further usage, with no reopening time named";
  const refusal = quotaRefusalBasis(breach, block);
  if (!refusal) return null;
  const resetsAt = quotaRefusalResetsAt(breach, block);
  const cause =
    refusal.basis === "owner_reserve" ? "saved quota reserve reached" : "quota window exhausted";
  return `${cause}${resetsAt ? ` (resets ${resetsAt})` : ""}`;
}

/**
 * A pinned account the vendor refused with no reopening time (#558). Nothing
 * malfunctioned and the account cannot serve, but no timer is known to heal it
 * (the same vendor code covers a workspace out of credits), so it never wears
 * `subscription_window_exhausted`, which every reader takes for "waiting cures
 * it". `declaredFailure` leaves the run record's code null; the category, the
 * null reset, the basis and the vendor's own evidence state the facts.
 */
function pinnedUsageRefusal(message: string, quotaRefusal: QuotaRefusal | null): QuotaRefusalError {
  return Object.assign(new Error(message), {
    code: REOPENING_UNKNOWN_REFUSAL_CODE,
    category: "harness_unavailable",
    resetsAt: null,
    quotaRefusal,
  });
}

type StoppedLimitEvidence = {
  resetsAt: string | null;
  constraintId?: string | null;
  reopening?: "unknown" | null;
} | null;

function stoppedTypedLimit(
  profileId: string,
  harnessId: string,
  limit: StoppedLimitEvidence,
  stopDetail: { unknown: string; dated: string },
  afterProgress = false,
): QuotaRefusalError {
  const after = afterProgress ? " after progress" : "";
  const quotaRefusal: QuotaRefusal = {
    basis: "provider_cooldown",
    constraintId: limit?.constraintId ?? null,
    usedRatio: null,
    threshold: null,
  };
  if (limit?.reopening === "unknown") {
    return pinnedUsageRefusal(
      `credential profile "${profileId}" (${harnessId}) was refused further usage by the vendor` +
        `${after}, with no reopening time named${stopDetail.unknown}`,
      quotaRefusal,
    );
  }
  const resetsAt = limit?.resetsAt ?? null;
  return Object.assign(
    new Error(
      `credential profile "${profileId}" (${harnessId}) hit a typed vendor limit` +
        `${after}${stopDetail.dated}${resetsAt ? `; resets ${resetsAt}` : ""}`,
    ),
    {
      code: "subscription_window_exhausted",
      category: "harness_unavailable",
      resetsAt,
      quotaRefusal,
    },
  );
}

/** A typed provider limit observed on a pinned subject's own try (Agent, Ask or
 * Plan): a pin never rotates, so the try's own limit is the typed terminal,
 * with the window the vendor named when it named one. */
export function pinnedTypedLimit(
  profileId: string,
  harnessId: string,
  limit: StoppedLimitEvidence,
  afterProgress = false,
): QuotaRefusalError {
  return stoppedTypedLimit(
    profileId,
    harnessId,
    limit,
    { unknown: "; a pinned account never rotates", dated: " and a pinned account never rotates" },
    afterProgress,
  );
}

/** A typed provider limit stopped by `limit_action: fail | ask` (before or
 * after progress): no rotation and no futile same-profile replay, with the
 * vendor's reset instant preserved machine-readably on both failure and
 * resumable records. */
export function policyStoppedTypedLimit(
  profileId: string,
  harnessId: string,
  limit: StoppedLimitEvidence,
  limitAction: "fail" | "ask",
  afterProgress = false,
): QuotaRefusalError {
  const note = ` (stopped by limit_action=${limitAction})`;
  return stoppedTypedLimit(
    profileId,
    harnessId,
    limit,
    { unknown: note, dated: note },
    afterProgress,
  );
}

/** A later event that retires a pending typed limit as the explanation of a
 * try's end: the vendor's final refusal of the login, which may name no HTTP
 * status, a typed `request_refusal`, or the adapter's typed native API failure
 * (`api_error_status`) with a status other than 429 (billing, invalid request,
 * server error). A login notice, a 429, an untyped error, limit prose and a
 * crash keep the limit; a limit observed afterwards re-arms it. */
export function endsPendingLimit(ev: HarnessEvent): boolean {
  if (ev.rate_limit) return false;
  if (isFinalAccessRefusal(ev)) return true;
  if (ev.type !== "error") return false;
  if (ev.request_refusal) return true;
  const status = ev.payload?.["api_error_status"];
  return Number.isInteger(status) && status !== 429;
}

const percent = (ratio: number) => `${Math.round(ratio * 100)}%`;

/** A quota refusal carrying its typed basis (null only when none applies). */
export type QuotaRefusalError = Error & {
  quotaRefusal: QuotaRefusal | null;
  resetsAt: string | null;
};

/** D-U6: a strict pin refuses a fresh spent window with its reset if known.
 * Unknown or stale usage alone cannot refuse (D3). A live block still can
 * because its deadline is absolute (A4). Of the per-account rules only a
 * weekly reserve binds a pin, even when the week cannot be read. */
export function pinnedQuotaRefusal(
  profileId: string,
  harnessId: string,
  rule: AccountRule,
  { breach, block }: AccountLimits,
): QuotaRefusalError | null {
  // A provider block outranks the owner's reserve whatever the threshold
  // (#318): a spent window is never relabelled as a discretionary reserve.
  if ((breach || block) && rule.weeklyKeepPercent === 100)
    return fullWeeklyReserveRefusal(profileId, harnessId, breach, block);
  if (block) return pinnedWindowBlocked(profileId, harnessId, block, breach);
  return breach ? subscriptionWindowExhausted(profileId, harnessId, breach) : null;
}

/** Preserve the admission basis and the hold separately for later catalog and family folds. */
export function fullWeeklyReserveRefusal(
  profileId: string,
  harnessId: string,
  breach: HeadroomBreach | null,
  block: QuotaBlock | null,
): QuotaRefusalError {
  return Object.assign(
    new Error(
      `credential profile "${profileId}" (${harnessId}): ${fullWeeklyHold.held}, even when pinned`,
    ),
    {
      code:
        block?.reopening === "unknown"
          ? REOPENING_UNKNOWN_REFUSAL_CODE
          : "subscription_window_exhausted",
      category: "harness_unavailable",
      resetsAt: null,
      accountHold: fullWeeklyHold,
      quotaRefusal: quotaRefusalBasis(breach, block),
    },
  );
}

/** A pin never rotates. Typed code, reset and basis reach final/failure.yaml;
 * consumers do not recover scope, reset times or the basis from this message. */
export function subscriptionWindowExhausted(
  profileId: string,
  harnessId: string,
  breach: HeadroomBreach,
): QuotaRefusalError {
  const refusal = quotaRefusalBasis(breach, null)!;
  const { constraint_id: window, used_ratio: used, weekly_keep_percent: keep } = breach;
  const evidence =
    used === null
      ? `keeps ${keep}% of its week in reserve, and no current reading shows how much is left`
      : refusal.basis !== "owner_reserve"
        ? `is over a provider-reported spent window (${window} at ${percent(used)})`
        : keep === undefined
          ? `has reached its saved quota reserve (${window} at ${percent(used)} used, headroom_threshold ${percent(breach.threshold)}); the provider still reports quota left`
          : `has reached its saved weekly reserve of ${keep}% (${window} at ${percent(used)} used); the provider still reports quota left`;
  return Object.assign(
    new Error(
      `credential profile "${profileId}" (${harnessId}) ${evidence}; a pinned account never rotates` +
        `${breach.resets_at ? `; resets ${breach.resets_at}` : ""}`,
    ),
    {
      code: "subscription_window_exhausted",
      // Not `internal`: nothing malfunctioned. The account cannot serve this
      // run until its window reopens, which is what harness_unavailable means.
      category: "harness_unavailable",
      resetsAt: breach.resets_at,
      quotaRefusal: refusal,
    },
  );
}

/** The strict pin's refusal for an OBSERVED live block (A4): same typed code
 * and category as the headroom form — a consumer asks "when can I come back" —
 * with the provider basis machine-readable and the block's evidence in prose. */
export function pinnedWindowBlocked(
  profileId: string,
  harnessId: string,
  block: QuotaBlock,
  breach: HeadroomBreach | null = null,
): QuotaRefusalError {
  if (block.reopening === "unknown")
    return pinnedUsageRefusal(
      `credential profile "${profileId}" (${harnessId}) was refused further usage by the vendor, ` +
        `with no reopening time named (${block.constraint_id ?? "cooldown"}; a pinned account never rotates` +
        `${block.recheck_at ? `; not retried before ${block.recheck_at}` : ""})`,
      quotaRefusalBasis(breach, block),
    );
  return Object.assign(
    new Error(
      `credential profile "${profileId}" (${harnessId}) is ${
        block.kind === "exhausted"
          ? "over an observed vendor window"
          : "in a vendor rate-limit cooldown"
      } (${block.constraint_id ?? "cooldown"}; a pinned account never rotates${
        block.resets_at ? `; resets ${block.resets_at}` : ""
      })`,
    ),
    {
      code: "subscription_window_exhausted",
      category: "harness_unavailable",
      resetsAt: block.resets_at,
      quotaRefusal: quotaRefusalBasis(breach, block),
    },
  );
}

/** Attach already-known request scope at the refusal producer. The context is
 * not recovered from its human message or generalized to the whole harness. */
export function quotaRefusalWithScope(
  error: Error,
  scope: {
    harness: string;
    profileId: string | null;
    model?: string | null;
    requestKind?: QuotaRequestKind;
    constraintId?: string | null;
  },
): Error {
  const typed = error as Error & {
    code?: string;
    resetsAt?: string | null;
    problem?: ControlProblem;
    accountHold?: typeof fullWeeklyHold;
    quotaRefusal?: QuotaRefusal | null;
  };
  typed.problem = ControlProblem.parse({
    code: typed.code ?? "subscription_window_exhausted",
    message: error.message,
    retryable: false,
    context: {
      ...typed.problem?.context,
      resetsAt: typed.resetsAt ?? null,
      subject: { harness: scope.harness, profile_id: scope.profileId },
      model: scope.model ?? null,
      requestKind: scope.requestKind ?? "text",
      ...(scope.constraintId ? { constraint_id: scope.constraintId } : {}),
      ...(typed.quotaRefusal ? { refusal_basis: typed.quotaRefusal.basis } : {}),
      ...(typed.accountHold && scope.profileId
        ? {
            heldAccounts: [
              { credentialProfileId: scope.profileId, reason: typed.accountHold.held },
            ],
          }
        : {}),
    },
  });
  return typed;
}

/** Build a scoped typed limit terminal when a strict pin or (`policyTerminal`)
 * `limit_action: fail | ask` stops the try; `error: null` is a stop with no
 * typed terminal (the harness keeps its plain break); null when `rotate` applies. */
export function nonRotatingTypedLimitError(args: {
  harness: string;
  profile: Pick<CredentialProfile, "profile_id" | "credential_kind"> | null;
  defaultRouteWasVendorNative?: boolean;
  policy: Pick<ProfilePolicy, "limit_action">;
  pinned?: boolean;
  policyTerminal: boolean;
  model?: string | null;
  limit: {
    resetsAt: string | null;
    constraintId?: string | null;
    reopening?: "unknown" | null;
  } | null;
  afterProgress: boolean;
}): { cause: "pinned_limit" | "vendor_limit"; error: Error | null } | null {
  const reason = args.pinned
    ? ("pinned" as const)
    : effectiveLimitAction(
        args.policy,
        limitSubjectRoute(args.profile, args.defaultRouteWasVendorNative ? "local_session" : null),
      );
  if (reason === "rotate") return null;
  if (reason !== "pinned" && !args.policyTerminal) return { cause: "vendor_limit", error: null };
  const profileId = args.profile?.profile_id ?? null;
  const error =
    reason === "pinned"
      ? pinnedTypedLimit(profileId ?? "default", args.harness, args.limit, args.afterProgress)
      : policyStoppedTypedLimit(
          profileId ?? "default",
          args.harness,
          args.limit,
          reason,
          args.afterProgress,
        );
  return {
    cause: reason === "pinned" ? "pinned_limit" : "vendor_limit",
    error: quotaRefusalWithScope(error, {
      harness: args.harness,
      profileId,
      model: args.model,
      requestKind: "text",
      constraintId: args.limit?.constraintId,
    }),
  };
}
