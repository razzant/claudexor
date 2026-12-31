import type { CredentialProfile, QuotaSnapshot } from "@claudexor/schema";
import { liveSoftObservationMarks } from "./account-observations-ordering.js";
import { AccountRules, compareAccountOrder, type AccountOrderKey } from "./account-policy.js";
import { staticRotationCandidates, type ProfilePolicy } from "./credential-profile-rotation.js";
import type { PoolSoftEvidence } from "./pre-progress-refusal.js";
import { weeklyResetAt } from "./weekly-reset-order.js";

/** First ordinary rotation target in policy order. Preserve the existing
 * ready set, quota checks, and same-credential-kind fence.
 *
 * Policy order is `rotation_eligible`, else the registry. The owner's opt-in rules
 * (INV-135) compare the same eligible targets by the pool's own key
 * (`compareAccountOrder`), and policy order breaks ties. A `reserve` account follows the
 * ordinary ones. Under an order by date (`weekly_reset_first`, `prioritize_expiring_bonus`)
 * one with a live mark for this model goes last among its equals, then the soonest date goes
 * first. Without the marks every rotation would try an account that keeps refusing again for
 * as long as its date comes first. Paid API keys have no date and keep policy order.
 *
 * A run that named no model goes on after progress with the one its try attested
 * (`continuesOn`). The date and the marks are then read for that model instead of
 * each account's own default. Which targets are eligible is decided as before, for
 * the run's own model. The same two quota checks are then read for the attested
 * model as well: a target they refuse for it stays eligible, but takes no date and
 * waits behind every other target, marked ones included. Admission would refuse
 * the continued try there before it is sent, and after progress that refusal ends
 * the run instead of moving the work on. */
export function nextEligibleProfile(
  registry: readonly CredentialProfile[],
  harnessId: string,
  policy: ProfilePolicy,
  current: Pick<CredentialProfile, "profile_id" | "credential_kind"> | null,
  snapshots: readonly QuotaSnapshot[],
  readyProfileIds: ReadonlySet<string>,
  excluded: ReadonlySet<string> = new Set(),
  model?: string | null,
  softEvidence?: () => PoolSoftEvidence,
  rules: AccountRules = new AccountRules({ registry, harnessId, policy }),
): CredentialProfile | null {
  const now = Date.now();
  const byWeek = rules.weeklyFirst;
  const soft =
    (byWeek || rules.bonusFirst) && current?.credential_kind !== "api_key"
      ? { ...softEvidence?.() }
      : null;
  const orderModel = model ?? soft?.continuesOn ?? model;
  const marks = soft
    ? liveSoftObservationMarks({ ...soft, harnessId, model: orderModel, now })
    : null;
  // Rotating INTO a subject whose own observed windows are still cooling or
  // spent (A4) is not a failover — it burns an attempt to rediscover the
  // limit the registry already holds, stale-but-live evidence included.
  const headroomThreshold = policy.headroom_threshold;
  const refuses = (profile: CredentialProfile, sent: string | null | undefined): boolean => {
    const limits = rules.limits({ snapshots, profile, headroomThreshold, model: sent, now });
    return limits.breach !== null || limits.block !== null;
  };
  const keyOf = (profile: CredentialProfile): AccountOrderKey => {
    const id = profile.profile_id;
    const last = orderModel !== model && refuses(profile, orderModel);
    const week =
      marks && byWeek && !last
        ? weeklyResetAt({
            snapshots: rules.readings(snapshots, id),
            profile,
            headroomThreshold,
            model: orderModel,
            now,
          })
        : null;
    return {
      last,
      reserve: rules.of(id).role === "reserve",
      marked: !last && marks?.isMarked(id) === true,
      deadline: marks && !last ? rules.deadline(id, week, now) : null,
    };
  };
  let next: { profile: CredentialProfile; key: AccountOrderKey } | null = null;
  for (const profile of staticRotationCandidates({
    registry,
    harnessId,
    policy,
    current,
    excluded,
    rules,
  })) {
    if (!readyProfileIds.has(profile.profile_id) || refuses(profile, model)) continue;
    const key = keyOf(profile);
    if (next === null || compareAccountOrder(key, next.key) < 0) next = { profile, key };
  }
  return next?.profile ?? null;
}
