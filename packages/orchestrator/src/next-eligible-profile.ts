import type { CredentialProfile, QuotaSnapshot } from "@claudexor/schema";
import { profileQuotaBlock } from "./credential-cooldown.js";
import {
  profileHeadroomBreach,
  staticRotationCandidates,
  limitSubjectRoute,
  type ProfilePolicy,
} from "./credential-profile-rotation.js";

/** First ordinary rotation target in policy order. Preserve the existing
 * ready set, quota checks, and same-credential-kind fence. */
export function nextEligibleProfile(
  registry: readonly CredentialProfile[],
  harnessId: string,
  policy: ProfilePolicy,
  current: Pick<CredentialProfile, "profile_id" | "credential_kind"> | null,
  snapshots: readonly QuotaSnapshot[],
  readyProfileIds: ReadonlySet<string>,
  excluded: ReadonlySet<string> = new Set(),
  model?: string | null,
): CredentialProfile | null {
  for (const candidate of staticRotationCandidates({
    registry,
    harnessId,
    policy,
    current,
    excluded,
  })) {
    if (!readyProfileIds.has(candidate.profile_id)) continue;
    if (
      profileHeadroomBreach(
        snapshots,
        harnessId,
        candidate.profile_id,
        policy.headroom_threshold,
        model,
      )
    )
      continue;
    // Rotating INTO a subject whose own observed windows are still cooling or
    // spent (A4) is not a failover — it burns an attempt to rediscover the
    // limit the registry already holds, stale-but-live evidence included.
    if (
      profileQuotaBlock(
        snapshots,
        harnessId,
        candidate.profile_id,
        limitSubjectRoute(candidate),
        model,
      )
    )
      continue;
    return candidate;
  }
  return null;
}
