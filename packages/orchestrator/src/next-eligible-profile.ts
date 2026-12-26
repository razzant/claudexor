import type { CredentialProfile, QuotaSnapshot } from "@claudexor/schema";
import { liveSoftObservationMarks } from "./account-observations-ordering.js";
import { profileQuotaBlock } from "./credential-cooldown.js";
import {
  profileHeadroomBreach,
  staticRotationCandidates,
  limitSubjectRoute,
  type ProfilePolicy,
} from "./credential-profile-rotation.js";
import type { PoolSoftEvidence } from "./pre-progress-refusal.js";
import { compareWeeklyResets, ordersByWeeklyReset, weeklyResetAt } from "./weekly-reset-order.js";

/** First ordinary rotation target in policy order. Preserve the existing
 * ready set, quota checks, and same-credential-kind fence.
 *
 * Policy order is `rotation_eligible`, else the registry. The opt-in
 * `weekly_reset_first` (INV-135) compares the same eligible targets: one with a
 * live mark for this model goes last, then the soonest weekly reset goes first,
 * and policy order breaks ties. Without the marks every rotation would try an
 * account that keeps refusing again for as long as its week ends first. Paid API
 * keys have no week and keep policy order.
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
): CredentialProfile | null {
  const now = Date.now();
  const soft =
    ordersByWeeklyReset(policy.order, harnessId) && current?.credential_kind !== "api_key"
      ? { ...softEvidence?.() }
      : null;
  const orderModel = model ?? soft?.continuesOn ?? model;
  const marks = soft
    ? liveSoftObservationMarks({ ...soft, harnessId, model: orderModel, now })
    : null;
  /** Whether the registry holds a limit against sending `sent` on this account now. */
  const refuses = (candidate: CredentialProfile, sent: string | null | undefined): boolean =>
    profileHeadroomBreach(
      snapshots,
      harnessId,
      candidate.profile_id,
      policy.headroom_threshold,
      sent,
      undefined,
      now,
    ) !== null ||
    // Rotating INTO a subject whose own observed windows are still cooling or
    // spent (A4) is not a failover — it burns an attempt to rediscover the
    // limit the registry already holds, stale-but-live evidence included.
    profileQuotaBlock(
      snapshots,
      harnessId,
      candidate.profile_id,
      limitSubjectRoute(candidate),
      sent,
      new Date(now),
    ) !== null;
  /** `held`: 0 free, 1 marked, 2 refused for the model the work goes on with. */
  let next: { profile: CredentialProfile; held: number; weeklyReset: number | null } | null = null;
  for (const candidate of staticRotationCandidates({
    registry,
    harnessId,
    policy,
    current,
    excluded,
  })) {
    if (!readyProfileIds.has(candidate.profile_id)) continue;
    if (refuses(candidate, model)) continue;
    if (!marks) return candidate;
    const refused = orderModel !== model && refuses(candidate, orderModel);
    const held = refused ? 2 : Number(marks.isMarked(candidate.profile_id));
    const weeklyReset = refused
      ? null
      : weeklyResetAt({
          snapshots,
          profile: candidate,
          headroomThreshold: policy.headroom_threshold,
          model: orderModel,
          now,
        });
    if (
      next === null ||
      (held - next.held || compareWeeklyResets(weeklyReset, next.weeklyReset)) < 0
    )
      next = { profile: candidate, held, weeklyReset };
  }
  return next?.profile ?? null;
}
