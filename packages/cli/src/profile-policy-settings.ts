import {
  accountPolicyTargetProblem,
  profilePolicySupport,
  type ControlHarnessSettingsPatch,
  type ControlSettingsSnapshot,
  type ControlSettingsUpdateRequest,
  type GlobalConfig,
} from "@claudexor/schema";

type Policy = GlobalConfig["harnesses"][string]["profile_policy"];

/** An empty allowlist opens the automatic pool to all enabled subscriptions.
 * Paid rows require an explicit route. Catch the transition
 * before cleanup starts and again in the locked registry mutation. */
export function assertRemovalKeepsPool(config: GlobalConfig, harness: string, profileId: string) {
  const policy = config.harnesses[harness]?.profile_policy;
  const allowed = policy?.rotation_eligible;
  if (!allowed?.length || allowed.some((id) => id !== profileId)) return;
  const widens = config.credential_profiles.some(
    (row) =>
      row.harness_id === harness &&
      row.profile_id !== profileId &&
      row.enabled &&
      row.credential_kind !== "api_key" &&
      policy.accounts?.[row.profile_id]?.role !== "manual",
  );
  if (widens)
    throw Object.assign(
      new Error(
        `Removing '${harness}/${profileId}' would open automatic routing to other enabled accounts. Update harnesses.${harness}.profile_policy.rotation_eligible or disable those accounts first.`,
      ),
      { status: 409, code: "config_error" },
    );
}

/** Account deletion and migration rollback invalidate both references in the
 * same locked write. Clearing a setting alone leaves rotation untouched. */
export function withoutProfile(policy: Policy, profileId: string): Policy {
  return {
    ...withoutRule(policy, profileId),
    rotation_eligible: policy.rotation_eligible.filter((id) => id !== profileId),
  };
}

function withoutRule(policy: Policy, profileId: string): Policy {
  if (!policy.accounts || !Object.hasOwn(policy.accounts, profileId)) return policy;
  const { accounts, ...rest } = policy;
  const remaining = { ...accounts };
  delete remaining[profileId];
  return Object.keys(remaining).length ? { ...rest, accounts: remaining } : rest;
}

/** Omit defaults so returning to them restores the older config format.
 * Merge the fields supplied for one account against the current row under
 * the config lock so a concurrent edit to the other field survives. */
export function patchedProfilePolicy(base: Policy, patch: ControlHarnessSettingsPatch): Policy {
  const next = { ...base, limit_action: patch.profileLimitAction ?? base.limit_action };
  if (patch.profileOrder === "default") delete next.order;
  else if (patch.profileOrder) next.order = patch.profileOrder;
  if (patch.prioritizeExpiringBonus) next.prioritize_expiring_bonus = true;
  else if (patch.prioritizeExpiringBonus === false) delete next.prioritize_expiring_bonus;
  if (patch.skipExtraUsage) next.skip_extra_usage = true;
  else if (patch.skipExtraUsage === false) delete next.skip_extra_usage;
  if (!patch.accountPolicy) return next;
  const { profileId } = patch.accountPolicy;
  const current = base.accounts?.[profileId];
  const role = patch.accountPolicy.role ?? current?.role ?? "auto";
  const weeklyKeepPercent =
    patch.accountPolicy.weeklyKeepPercent ?? current?.weekly_keep_percent ?? 0;
  if (role === "auto" && !weeklyKeepPercent) return withoutRule(next, profileId);
  next.accounts = {
    ...next.accounts,
    [profileId]: {
      ...(role === "auto" ? {} : { role }),
      ...(weeklyKeepPercent ? { weekly_keep_percent: weeklyKeepPercent } : {}),
    },
  };
  return next;
}

export function policySnapshot(
  id: string,
  policy: Policy,
  support: ReturnType<typeof profilePolicySupport>,
): Pick<
  ControlSettingsSnapshot["harnesses"][string],
  "accountPolicies" | "prioritizeExpiringBonus" | "skipExtraUsage"
> {
  if (!Object.hasOwn(support, id)) return {};
  const controls = support[id]!;
  return {
    accountPolicies: Object.fromEntries(
      Object.entries(policy.accounts ?? {}).map(([profile, rule]) => [
        profile,
        {
          ...(rule.role && { role: rule.role }),
          ...(rule.weekly_keep_percent && { weeklyKeepPercent: rule.weekly_keep_percent }),
        },
      ]),
    ),
    ...(controls.includes("prioritizeExpiringBonus") && {
      prioritizeExpiringBonus: policy.prioritize_expiring_bonus ?? false,
    }),
    ...(controls.includes("skipExtraUsage") && {
      skipExtraUsage: policy.skip_extra_usage ?? false,
    }),
  };
}

/** Even a clear must refer to a supported control and a registered account.
 * Check against the registry again under the write lock in case a row left. */
export function accountPolicyPatchProblem(
  patches: ControlSettingsUpdateRequest["harnesses"],
  registry: GlobalConfig["credential_profiles"],
  previous?: GlobalConfig["credential_profiles"],
): string | undefined {
  const support = profilePolicySupport();
  for (const [id, patch] of Object.entries(patches ?? {})) {
    const controls = Object.hasOwn(support, id) ? support[id] : undefined;
    if (patch.skipExtraUsage !== undefined && !controls?.includes("skipExtraUsage"))
      return `harness '${id}' does not support skipExtraUsage`;
    if (
      patch.prioritizeExpiringBonus !== undefined &&
      !controls?.includes("prioritizeExpiringBonus")
    )
      return `harness '${id}' does not support prioritizeExpiringBonus`;
    if (!patch.accountPolicy) continue;
    if (!controls?.includes("role")) return `harness '${id}' does not support accountPolicy`;
    const { profileId, weeklyKeepPercent, expectedRegistration } = patch.accountPolicy;
    if (weeklyKeepPercent && !controls.includes("weeklyKeepPercent"))
      return `harness '${id}' reports no weekly usage for weeklyKeepPercent`;
    const problem = accountPolicyTargetProblem(registry, id, profileId, weeklyKeepPercent);
    if (problem) return problem;
    // Editors can hold an old row before the request even starts. Compare
    // again under the lock. Direct id-based edits still fence async validation.
    if (expectedRegistration || previous) {
      const matches = (row: GlobalConfig["credential_profiles"][number]) =>
        row.harness_id === id && row.profile_id === profileId;
      const before = expectedRegistration ?? previous?.find(matches);
      const now = registry.find(matches)!;
      if (
        !before ||
        (before.created_at ?? null) !== now.created_at ||
        before.credential_kind !== now.credential_kind ||
        (before.isolation_locator ?? null) !== now.isolation_locator ||
        (before.secret_ref ?? null) !== now.secret_ref
      )
        return `Account '${id}/${profileId}' changed during the update. Refresh Accounts and try again.`;
    }
  }
}
