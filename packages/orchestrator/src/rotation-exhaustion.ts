import type {
  CredentialProfile,
  CredentialProfileStatus,
  CredentialUnusableObservation,
  QuotaSnapshot,
} from "@claudexor/schema";
import { poolCredentialUnusable } from "./account-evidence.js";
import { AccountRules, heldByRule, type LimitedAccount } from "./account-policy.js";
import {
  fullWeeklyHold,
  poolMemberLimit,
  signInEvidence,
  type PoolExhaustionCandidate,
} from "./credential-cooldown.js";
import type { EmitFn, ProfilePolicy } from "./credential-profile-rotation.js";
import { poolCredentialMarks } from "./credential-profiles.js";

interface RotationExhaustion {
  current: Pick<CredentialProfile, "profile_id" | "credential_kind"> | null;
  harnessId: string;
  policy: ProfilePolicy;
  registry: readonly CredentialProfile[];
  snapshots: readonly QuotaSnapshot[];
  readyProfileIds: ReadonlySet<string>;
  observed?: ReadonlyMap<string, CredentialProfileStatus>;
  excluded?: ReadonlySet<string>;
  refusedLogins?: ReadonlySet<string>;
  subjectLimit?: PoolExhaustionCandidate["cooldown"];
  subjectUnusable?: CredentialUnusableObservation | null;
  /** Accounts a typed limit stopped in this attempt. */
  limited?: ReadonlySet<LimitedAccount>;
  unusable?: readonly CredentialUnusableObservation[];
  model?: string | null;
  reason:
    "profile_headroom_preflight" | "vendor_limit_rejected" | "structural_pre_progress_failure";
  /** Absent = the policy's saved rules, with no provider facts. */
  rules?: AccountRules;
}

/** The per-candidate rejection evidence of one exhausted rotation decision:
 * why each registered identity of the harness could not take over, with its
 * own quota evidence (headroom breach / observed block) when it has any. ONE
 * builder feeds both the `route.profile.rotation_exhausted` event and the
 * typed pool-exhausted terminal, so they can never disagree. */
export function rotationExhaustionCandidates(args: RotationExhaustion) {
  const excluded = args.excluded ?? new Set<string>();
  const rules = args.rules ?? new AccountRules(args);
  const spent = rules.sharersOf(args.limited ?? []);
  return args.registry
    .filter((profile) => {
      if (profile.harness_id !== args.harnessId || !profile.enabled) return false;
      // Keep the attempt's own history. Untried logins must still be registered
      // and enabled in the rules snapshot used for this rotation.
      return (
        profile.profile_id === args.current?.profile_id ||
        excluded.has(profile.profile_id) ||
        profile.credential_kind !== "config_dir_login" ||
        rules.current(profile)
      );
    })
    .map((profile) => {
      const rule = rules.of(profile.profile_id);
      const current = profile.profile_id === args.current?.profile_id;
      const outsidePolicy =
        !current &&
        !excluded.has(profile.profile_id) &&
        ((args.policy.rotation_eligible.length > 0 &&
          !args.policy.rotation_eligible.includes(profile.profile_id)) ||
          !rules.eligibleForAuto(profile.profile_id));
      const wrongKind = args.current
        ? profile.credential_kind !== args.current.credential_kind
        : profile.credential_kind === "api_key";
      if (rule.weeklyKeepPercent === 100 && (current || (!outsidePolicy && !wrongKind)))
        return {
          profile_id: profile.profile_id,
          credential_kind: profile.credential_kind,
          ...fullWeeklyHold,
          // The current row's hold must also suppress the triggering stream's reset.
          rejected: current ? fullWeeklyHold.rejected : (rule.excluded ?? fullWeeklyHold.rejected),
          resets_at: null,
        };
      // Observed-limit evidence (A4): a candidate skipped because its own
      // windows are cooling/spent says so machine-readably, with the earliest
      // known release instant, instead of hiding behind "not_selected".
      const { breach: rawBreach, block } = rules.limits({
        snapshots: args.snapshots,
        profile,
        headroomThreshold: args.policy.headroom_threshold,
        model: args.model,
      });
      // Active provider block outranks a personal weekly reserve (quotaRefusalBasis).
      const breach = block && rawBreach?.weekly_keep_percent ? null : rawBreach;
      // A7: a candidate refused because ITS CREDENTIAL was observed dead says
      // so typed, instead of hiding behind "not_ready" — a dead credential is
      // not a readiness hiccup, and its quota evidence never carries a
      // reopen promise.
      const dead =
        (current && args.subjectUnusable) ||
        poolCredentialUnusable(
          { harness_id: args.harnessId, profile_id: profile.profile_id },
          {
            unusable: poolCredentialMarks(args.unusable, args.observed?.get(profile.profile_id)),
            quota: { snapshots: args.snapshots, absences: [] },
            model: args.model,
            route: profile.credential_kind === "api_key" ? "managed_api_key" : "vendor_native",
          },
        );
      // An inherited refusal skips the probe. Only a live mark can still
      // diagnose the login, and only this attempt's tries count as tried.
      const unavailable = dead
        ? "credential_unusable"
        : args.refusedLogins?.has(profile.profile_id)
          ? "previously_refused"
          : !args.readyProfileIds.has(profile.profile_id)
            ? "not_ready"
            : null;
      const rejected = current
        ? "current"
        : outsidePolicy
          ? "not_in_rotation_policy"
          : excluded.has(profile.profile_id)
            ? "already_tried"
            : wrongKind
              ? "credential_kind_mismatch"
              : (rule.excluded ??
                unavailable ??
                (breach
                  ? breach.used_ratio === null
                    ? "weekly_usage_unknown"
                    : "headroom_exceeded"
                  : block
                    ? "cooldown"
                    : spent.includes(profile.profile_id)
                      ? "shared_limit"
                      : "not_selected"));
      const row = {
        profile_id: profile.profile_id,
        credential_kind: profile.credential_kind,
        rejected,
        ...(rejected === "not_ready" && profile.credential_kind === "config_dir_login"
          ? signInEvidence(args.observed?.get(profile.profile_id))
          : {}),
        held: heldByRule(rule, breach),
        headroom: breach,
        cooldown: block,
        unusable: dead ? { code: dead.code, source: dead.source } : null,
      };
      const limit = poolMemberLimit(row, current ? args.subjectLimit : null);
      // Keep the current refusal on the event too. Another window's usage
      // and release would give this account a conflicting date.
      if (current && limit?.block?.reopening === "unknown")
        return { ...row, headroom: null, cooldown: limit.block, resets_at: limit.resets_at };
      return { ...row, resets_at: limit?.resets_at ?? null };
    });
}

export function emitRotationExhausted(
  args: RotationExhaustion & { attemptId?: string; emit: EmitFn },
): PoolExhaustionCandidate[] {
  const candidates = rotationExhaustionCandidates(args);
  args.emit("route.profile.rotation_exhausted", {
    harness_id: args.harnessId,
    attempt_id: args.attemptId,
    from_profile_id: args.current?.profile_id ?? null,
    reason: args.reason,
    threshold: args.policy.headroom_threshold,
    candidates,
  });
  // The same rows feed the typed pool-exhausted terminal (A5): the event and
  // the failure must never disagree about why each candidate was rejected.
  return candidates;
}
