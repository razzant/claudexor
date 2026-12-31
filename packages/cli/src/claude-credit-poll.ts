import { credentialMutationWindowOpen } from "@claudexor/core";
import { creditProfileBinding, readAccountCreditGrants } from "@claudexor/config";
import { claudeCreditIdentity, claudeCreditPrincipal } from "@claudexor/harness-claude";
import {
  isClaudeOrganizationSpendingDenial,
  type ClaudeCreditPoll,
  type CredentialProfile,
} from "@claudexor/schema";
import { objectValue } from "./claude-account-resources.js";
import type { ClaudeOauthCredential } from "./claude-oauth-credential.js";

/** One in-process witness. The access token stays with the existing OAuth
 * reader. Public spending rows are deliberately lossier than this check. */
export function beginClaudeCreditPoll(profile: CredentialProfile) {
  if (credentialMutationWindowOpen("claude", profile.profile_id)) return;
  const identity = claudeCreditIdentity(profile.isolation_locator);
  if (!identity) return;
  return { ...identity, registration: creditProfileBinding(profile) };
}

type Identity = NonNullable<ReturnType<typeof beginClaudeCreditPoll>>;

function denied(value: Record<string, unknown> | null) {
  return (
    value?.disabled_reason != null ||
    value?.ineligible_reason != null ||
    value?.is_allowed === false ||
    value?.allowed === false ||
    value?.is_enabled === false ||
    value?.available === false ||
    value?.eligible === false ||
    value?.status === "rejected" ||
    value?.status === "blocked"
  );
}

function spendingAllowed(extra: Record<string, unknown> | null): boolean {
  if (!extra || extra.is_enabled !== true || denied(extra)) return false;
  const used = extra.used_credits;
  const limit = extra.monthly_limit;
  if (
    typeof used !== "number" ||
    !Number.isFinite(used) ||
    used < 0 ||
    typeof limit !== "number" ||
    !Number.isFinite(limit) ||
    used >= limit
  )
    return false;
  // Amounts and percentages may be rounded independently. Both must
  // show remaining room, without inferring a numerical reconciliation.
  const ratio = extra.utilization;
  return ratio == null || (typeof ratio === "number" && ratio >= 0 && ratio < 100);
}

/** Only an unambiguous, dated reading can attest a started or spent Fable
 * week. Repeated rows must agree before percentages are clamped for display. */
function fableWeek(limits: unknown, at: Date): ClaudeCreditPoll["fableWeek"] {
  if (!Array.isArray(limits)) return null;
  const rows = limits.filter((item) => {
    const name = item?.scope?.model?.display_name;
    return (
      item?.kind === "weekly_scoped" &&
      typeof name === "string" &&
      name.trim().toLowerCase() === "fable"
    );
  });
  const first = rows[0];
  if (
    !first ||
    typeof first.percent !== "number" ||
    !(first.percent > 0 && first.percent <= 100) ||
    typeof first.resets_at !== "string" ||
    !(Date.parse(first.resets_at) > at.getTime()) ||
    rows.some(
      (row) =>
        row.scope.model.display_name !== "Fable" ||
        row.percent !== first.percent ||
        row.resets_at !== first.resets_at,
    )
  )
    return null;
  return first.percent === 100 ? "spent" : "started";
}

export function claudePollEvidence(
  identity: Identity | undefined,
  usage: unknown,
  at: Date,
): ClaudeCreditPoll | undefined {
  if (!identity) return;
  const root = objectValue(usage);
  const extra = objectValue(root?.extra_usage);
  const spend = objectValue(root?.spend);
  const reported = spend?.percent;
  const ordinarySpent = (["five_hour", "seven_day"] as const).filter((id) => {
    const window = objectValue(root?.[id]);
    return (
      window?.utilization === 100 &&
      typeof window.resets_at === "string" &&
      Date.parse(window.resets_at) > at.getTime()
    );
  });
  return {
    ...identity,
    observedAt: at.toISOString(),
    prepaidAt: null,
    spendingAllowed:
      spendingAllowed(extra) &&
      !denied(root) &&
      !denied(spend) &&
      (reported == null || (typeof reported === "number" && reported >= 0 && reported < 100)),
    ordinarySpent,
    fableWeek: fableWeek(root?.limits, at),
    scopedDenial: false,
    organizationBlocked: isClaudeOrganizationSpendingDenial(extra?.disabled_reason),
  };
}

/** No additional poll, timer or retry. Only opted-in payers with spending
 * room need the supplementary read on the existing background pass. */
export function needsClaudePrepaid(profileId: string, proof?: ClaudeCreditPoll) {
  if (!proof?.spendingAllowed || (!proof.ordinarySpent.length && proof.fableWeek !== "spent"))
    return false;
  try {
    return readAccountCreditGrants().some(
      (grant) =>
        grant.harness_id === "claude" &&
        grant.profile_id === profileId &&
        grant.profile_binding === proof.registration &&
        grant.enabled &&
        grant.payer_id === proof.payerId,
    );
  } catch {
    return false;
  }
}

export function observeClaudePrepaid(
  proof: ClaudeCreditPoll,
  organization: { organizationUuid: string; accountUuid: string | null },
  prepaid: unknown,
  at: Date,
) {
  if (
    claudeCreditPrincipal(organization.accountUuid, organization.organizationUuid)?.payerId !==
    proof.payerId
  ) {
    proof.spendingAllowed = false;
    return;
  }
  const answer = objectValue(prepaid);
  // An explicit denial also vetoes a Team allowance with room under its cap.
  if (
    denied(answer) ||
    answer?.has_balance === false ||
    (typeof answer?.amount === "number" && answer.amount <= 0)
  ) {
    proof.organizationBlocked = true;
    return;
  }
  if (typeof answer?.amount === "number" && Number.isFinite(answer.amount) && answer.amount > 0)
    proof.prepaidAt = at.toISOString();
  else if (answer?.amount != null) proof.spendingAllowed = false;
}

export async function unchangedClaudePoll(
  configDir: string,
  proof: ClaudeCreditPoll | undefined,
  credential: ClaudeOauthCredential,
  read: () => Promise<ClaudeOauthCredential | null>,
) {
  if (!proof || claudeCreditIdentity(configDir)?.payerId !== proof.payerId) return;
  // The profile may have changed between the serial token reads and this
  // HTTP pass, or while the vendor answered. Never re-use that token's facts.
  const current = await read().catch(() => null);
  if (
    current?.accessToken === credential.accessToken &&
    current?.subscriptionType === credential.subscriptionType &&
    claudeCreditIdentity(configDir)?.payerId === proof.payerId
  )
    return proof;
}
