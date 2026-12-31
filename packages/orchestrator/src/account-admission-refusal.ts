import { HarnessUnavailableError } from "@claudexor/core";
import type { CredentialProfileStatus, FallbackReason, RunFailure } from "@claudexor/schema";
import type { AccountResolutionContext } from "./account-resolution.js";
import { applicableCredentialUnusable } from "./account-evidence.js";
import { AccountRules, heldByRule } from "./account-policy.js";
import {
  fullWeeklyHold,
  signInEvidence,
  type PoolExhaustionCandidate,
} from "./credential-cooldown.js";
import {
  poolCredentialMarks,
  refusalOutdatesRevocation,
  vendorCredentialObservation,
} from "./credential-profiles.js";

/** A decision made before dispatch, not a failed adapter process. */
export class AskReadinessRefusal extends HarnessUnavailableError {
  readonly category = "harness_unavailable" as const;
  readonly resetsAt: string | null;
  readonly code?: RunFailure["code"];
  readonly credentialReadiness?: RunFailure["credentialReadiness"];
  readonly quotaRefusal?: RunFailure["quotaRefusal"];
  readonly nextActions: string[];

  /** Classify the actual handoff refusal without inventing a provider limit. */
  get fallbackReason(): FallbackReason {
    switch (this.quotaRefusal?.basis) {
      case "provider_window":
        return "quota_exhausted";
      case "provider_cooldown":
        return "rate_limited";
      case "owner_reserve":
        return "owner_reserve";
      default:
        return "account_readiness_unavailable";
    }
  }

  constructor(
    message: string,
    facts: {
      nextActions: string[];
      resetsAt?: string | null;
      code?: RunFailure["code"];
      credentialReadiness?: RunFailure["credentialReadiness"];
      quotaRefusal?: RunFailure["quotaRefusal"];
    },
  ) {
    super(message);
    this.resetsAt = facts.resetsAt ?? null;
    this.code = facts.code;
    this.credentialReadiness = facts.credentialReadiness;
    this.quotaRefusal = facts.quotaRefusal;
    this.nextActions = facts.nextActions;
  }
}

/** Unknown readiness says nothing about the pool's quota or time to reset. */
export function unknownAskReadiness(harness: string, rows?: string): AskReadinessRefusal {
  return new AskReadinessRefusal(
    `${harness} sign-in readiness is unknown${rows ? ` (${rows})` : ""}. No Ask was sent on the unverified account.`,
    {
      credentialReadiness: { state: "unknown", retryable: true },
      nextActions: ["Retry when the local sign-in check can respond."],
    },
  );
}

export function refuseUnavailableAskRows(
  harness: string,
  observed: ReadonlyMap<string, CredentialProfileStatus>,
  select: (ids: ReadonlySet<string>) => { outcome: string },
): void {
  const unresolved = [...observed].filter(
    ([, status]) => status.availability === "unknown" && status.verification === "not_run",
  );
  const describe = () =>
    [...observed]
      .map(
        ([id, status]) =>
          `${id}: ${status.detail ?? `${status.availability}/${status.verification}`}`,
      )
      .join("; ");
  if (unresolved.length && select(new Set(unresolved.map(([id]) => id))).outcome === "selected")
    throw unknownAskReadiness(harness, describe());
  const rejected = [...observed].filter(
    ([, status]) => status.availability === "unavailable" || status.verification === "failed",
  );
  // #785: keep each diagnosis when every check refused. A ready but spent
  // sibling needs the pool verdict so its reset survives alongside the refusal.
  if (rejected.length && rejected.length === observed.size)
    throw new AskReadinessRefusal(`${harness} has no ready account (${describe()})`, {
      nextActions: ["Check the named accounts and their reported reasons in Accounts, then retry."],
    });
}

/**
 * Per-candidate rejection evidence of one exhausted POOL decision, in the
 * shape the typed `credential_pool_exhausted` terminal consumes: every
 * subscription-kind row of the harness with its own quota evidence (fresh
 * breach / observed live block / live dead-credential verdict), so the
 * terminal's earliest-reset fold and its message never disagree with the
 * ranking that refused the pool.
 */
export function poolExhaustionCandidates(
  ctx: AccountResolutionContext,
  ready: ReadonlySet<string>,
  statuses?: ReadonlyMap<string, CredentialProfileStatus>,
) {
  const { harnessId, registry, policy, snapshots, model, requestKind } = ctx;
  const rules = new AccountRules({ ...ctx, facts: ctx.quota.accountFacts });
  const headroomThreshold = policy.headroom_threshold;
  return registry
    .filter((row) => row.harness_id === harnessId && row.credential_kind !== "api_key")
    .map((row): PoolExhaustionCandidate => {
      const rule = rules.of(row.profile_id);
      const outsidePolicy = !rules.eligibleForAuto(row.profile_id, ctx.boundProfileId);
      const incompatible = ctx.excludedProfileIds?.has(row.profile_id);
      if (!incompatible && !outsidePolicy && !rule.excluded && rule.weeklyKeepPercent === 100)
        return { profile_id: row.profile_id, ...fullWeeklyHold };
      const { breach: rawBreach, block: observed } = rules.limits({
        snapshots,
        profile: row,
        headroomThreshold,
        model,
        requestKind,
      });
      // An active provider block outranks a personal weekly reserve (quotaRefusalBasis).
      // A collective headroom breach still speaks for a dated block, while never hiding
      // a refusal with no reopening time (#558) from the terminal's fold.
      const breach = observed && rawBreach?.weekly_keep_percent ? null : rawBreach;
      const block = breach && !observed?.reopening ? null : observed;
      const vendor = vendorCredentialObservation(ctx.quota, harnessId, row.profile_id);
      const status = statuses?.get(row.profile_id);
      const dead =
        applicableCredentialUnusable(
          { harness_id: harnessId, profile_id: row.profile_id },
          {
            unusable: poolCredentialMarks(ctx.unusable, status),
            quota: ctx.quota,
            model,
            route: row.credential_kind === "api_key" ? "managed_api_key" : "vendor_native",
          },
        ) ??
        (vendor?.outcome === "revoked" && !(status && refusalOutdatesRevocation(status, vendor))
          ? { code: "auth_revoked" }
          : null);
      // Label precedence mirrors PR-A's rotationExhaustionCandidates: a
      // not-ready row is not a POOL MEMBER, so its windows never join the
      // earliest-reset fold (an unready row's reset promises no reopen). A row
      // outside a non-empty rotation list is never probed, so it is labelled as
      // such, not as unready; the thread's bound row keeps its own verdict.
      const rejected = incompatible
        ? "model_incompatible"
        : !row.enabled
          ? "disabled"
          : outsidePolicy
            ? "not_in_rotation_policy"
            : (rule.excluded ??
              (dead
                ? "credential_unusable"
                : !ready.has(row.profile_id)
                  ? "not_ready"
                  : breach
                    ? breach.used_ratio === null
                      ? "weekly_usage_unknown"
                      : "headroom_exceeded"
                    : block
                      ? "cooldown"
                      : "not_selected"));
      return {
        profile_id: row.profile_id,
        credential_kind: row.credential_kind,
        rejected,
        ...(rejected === "not_ready" && row.credential_kind === "config_dir_login"
          ? signInEvidence(status)
          : {}),
        held: heldByRule(rule, breach),
        headroom: breach,
        cooldown: block,
        unusable: dead ? { code: dead.code } : null,
      };
    });
}
