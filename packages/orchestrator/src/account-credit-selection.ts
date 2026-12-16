import type { CredentialProfile, CreditAdmission, QuotaRequestKind } from "@claudexor/schema";
import { liveSoftObservationMarks } from "./account-observations-ordering.js";
import type { AccountResolutionContext } from "./account-resolution.js";
import { rankAccountPool } from "./account-pool.js";

export type CreditAccountReader = (
  profile: CredentialProfile,
  model: string | null,
) => CreditAdmission | undefined;

/** Only the spent-window refusal can be lifted; the caller's reader proves
 * the exact consent, payer and fresh coverage of all blocking facts. */
export function creditForSpentAccount(
  reader: CreditAccountReader | undefined,
  profile: CredentialProfile,
  model: string | null,
  threshold: number,
  basis: string | undefined,
  requestKind?: QuotaRequestKind,
): CreditAdmission | undefined {
  if (
    !reader ||
    !profile.enabled ||
    profile.credential_kind !== "config_dir_login" ||
    (requestKind !== undefined && requestKind !== "text") ||
    threshold < 1 ||
    basis !== "provider_window"
  )
    return undefined;
  const admission = reader(profile, model);
  return admission?.harnessId === profile.harness_id && admission.profileId === profile.profile_id
    ? admission
    : undefined;
}

export function hasCreditModelSubstitution(
  ctx: Pick<
    AccountResolutionContext,
    "harnessId" | "model" | "observations" | "substitutions" | "fingerprints"
  >,
  profileId: string,
): boolean {
  return liveSoftObservationMarks({
    ...ctx,
    observations: ctx.observations?.filter((observation) => observation.kind === "substituted"),
    now: Date.now(),
  }).isMarked(profileId);
}

export function selectCreditAccount(
  ctx: Pick<
    AccountResolutionContext,
    | "creditAdmission"
    | "diagnosticGeneration"
    | "model"
    | "boundProfileId"
    | "requestKind"
    | "harnessId"
    | "observations"
    | "substitutions"
    | "fingerprints"
  >,
  args: Parameters<typeof rankAccountPool>[0],
) {
  if (!ctx.creditAdmission || ctx.diagnosticGeneration === "forbidden") return undefined;
  const soft = liveSoftObservationMarks({ ...args, model: ctx.model, now: Date.now() });
  // Keep the binding among eligible peers, after ordinary accounts. A live
  // substitution cannot prove that a paid send keeps the requested model.
  const candidates = rankAccountPool(args).sort((a, b) => {
    const ai = a.profile.profile_id;
    const bi = b.profile.profile_id;
    const penalty = Number(soft.isMarked(ai)) - Number(soft.isMarked(bi));
    if (penalty) return penalty;
    const age = (soft.markedAt(ai) ?? 0) - (soft.markedAt(bi) ?? 0);
    return age || Number(bi === ctx.boundProfileId) - Number(ai === ctx.boundProfileId);
  });
  for (const candidate of candidates) {
    const { profile, verdict } = candidate;
    if (verdict.kind !== "exhausted" || hasCreditModelSubstitution(ctx, profile.profile_id))
      continue;
    const admission = creditForSpentAccount(
      ctx.creditAdmission,
      profile,
      ctx.model,
      args.headroomThreshold,
      verdict.basis,
      ctx.requestKind,
    );
    if (admission) return { candidate, admission };
  }
  return undefined;
}
