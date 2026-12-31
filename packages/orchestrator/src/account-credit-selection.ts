import type { CredentialProfile, CreditAdmission, QuotaRequestKind } from "@claudexor/schema";
import { liveSoftObservationMarks } from "./account-observations-ordering.js";
import { AccountRules, selectLogin } from "./account-policy.js";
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
    | "creditPool"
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
  outsideBinding?: CredentialProfile,
) {
  if (!ctx.creditAdmission || ctx.diagnosticGeneration === "forbidden") return undefined;
  const soft = liveSoftObservationMarks({ ...args, model: ctx.model, now: Date.now() });
  const rules = args.rules ?? new AccountRules(args);
  const reserve = (id: string) => Number(rules.of(id).role === "reserve");
  const ranked = rankAccountPool(args);
  // Money is no way around the owner's reserve: while one holds an account back, the
  // included allowance is not spent, exactly as under the collective threshold.
  if (
    ranked.some(
      ({ verdict }) => verdict.kind === "exhausted" && verdict.basis === "owner_reserve",
    ) ||
    (outsideBinding &&
      rules.creditHold(
        outsideBinding,
        () => args.snapshots,
        ctx.model,
        [outsideBinding],
        outsideBinding.profile_id,
      ))
  )
    return undefined;
  // Keep the binding among eligible peers, after ordinary accounts. A live
  // substitution cannot prove that a paid send keeps the requested model.
  const candidates = ranked.sort((a, b) => {
    const ai = a.profile.profile_id;
    const bi = b.profile.profile_id;
    const penalty =
      reserve(ai) - reserve(bi) || Number(soft.isMarked(ai)) - Number(soft.isMarked(bi));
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
      // Ask about the same pool at selection as at dispatch, including on a paid hop.
      selectLogin(profile, undefined, { binding: outsideBinding ?? ctx.creditPool?.binding }),
      ctx.model,
      rules.creditThreshold(profile.profile_id, args.headroomThreshold),
      verdict.basis,
      ctx.requestKind,
    );
    if (admission) {
      const pool = ranked.map((row) => row.profile);
      if (outsideBinding) pool.push(outsideBinding);
      return { candidate, admission, pool };
    }
  }
  return undefined;
}
