import { credentialMutationWindowOpen } from "@claudexor/core";
import { loadConfigCached } from "@claudexor/config";
import { codexCreditAdmission, type QuotaRegistry } from "@claudexor/daemon";
import { noProjectRepoRoot } from "@claudexor/util";
import {
  withQuotaAvailability,
  type AccountResourceSnapshot,
  type ControlQuotaResponse,
  type CredentialProfile,
} from "@claudexor/schema";

export function admissionSnapshots(
  registry: QuotaRegistry,
  configured?: () => readonly CredentialProfile[],
  snapshots = registry.readAdmission().snapshots,
  resources?: readonly AccountResourceSnapshot[],
) {
  if (
    !snapshots.some(
      (s) => s.subject.harness === "codex" && s.constraints.some((c) => c.used_ratio === 1),
    )
  )
    return snapshots;
  const profiles = (
    configured?.() ?? loadConfigCached(noProjectRepoRoot()).global.credential_profiles
  ).filter((p) => p.allow_credit_spending && !credentialMutationWindowOpen("codex", p.profile_id));
  if (!profiles.length) return snapshots;
  return codexCreditAdmission(snapshots, resources ?? registry.readResources(), profiles);
}

/** Show the effective decision alongside the actual included usage, even at 100%. */
export function creditAwareAvailability(
  registry: QuotaRegistry,
  response: ControlQuotaResponse,
  resources: readonly AccountResourceSnapshot[],
  scope: Parameters<typeof withQuotaAvailability>[1],
) {
  // Aggregate display freshness can age on an unrelated sibling reset.
  // Recover the poll's original observation freshness only for the same read.
  const input = response.snapshots.map((row) => {
    if (
      row.source !== "codex_app_server" ||
      row.freshness !== "stale" ||
      !resources.some(
        (r) =>
          r.target.harness === "codex" &&
          r.target.profile_id === row.subject.subject_id &&
          r.balances.freshness === "fresh" &&
          r.balances.observed_at === row.observed_at,
      )
    )
      return row;
    const poll = registry
      .readAdmission()
      .snapshots.find(
        (s) =>
          s.source === row.source &&
          s.subject.subject_id === row.subject.subject_id &&
          s.observed_at === row.observed_at,
      );
    return poll ? { ...row, freshness: poll.freshness } : row;
  });
  const snapshots = admissionSnapshots(registry, undefined, input, resources);
  const decorated = withQuotaAvailability({ ...response, snapshots }, scope);
  return {
    ...decorated,
    snapshots: decorated.snapshots.map((row, i) => ({
      ...row,
      constraints: response.snapshots[i]!.constraints,
      freshness: response.snapshots[i]!.freshness,
    })),
  };
}
