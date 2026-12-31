import { codexCreditPayerId, type QuotaRegistry } from "@claudexor/daemon";
import type { resolveAccountForRun } from "@claudexor/orchestrator";
import type {
  ControlModelCatalogResponse,
  CreditAdmission,
  CreditApproval,
  GlobalConfig,
  ModelAccountChoice,
  ModelRoute,
} from "@claudexor/schema";
import type { ModelAccountJudgement } from "./model-account-admission.js";
import type { Dependencies } from "./model-service-dependencies.js";
import { creditForProfile, currentClaudeCreditPayer } from "./credit-admission.js";
import { catalogChanged, modelError } from "./model-service-refusals.js";

/** Current consent and paired quota/balance evidence, scoped to this request.
 * Only an explicit pin may use a manual profile. Auto, even with a
 * preferred account, still goes through the shared resolver's credit tier. */
export function modelCreditFor(
  approval: CreditApproval | undefined,
  registry: () => QuotaRegistry,
  config: () => GlobalConfig,
  pin: Extract<ModelAccountChoice, { mode: "pin" }> | null,
  claude?: Pick<Dependencies, "unusable" | "observations">,
  requestedModel?: string | null,
): Parameters<typeof resolveAccountForRun>[0]["creditAdmission"] {
  if (!approval) return;
  // Before any wait, including the pin's login check. A new poll under
  // the same payer cannot move a pending selection into a new login.
  const initial = claude && config();
  const unchanged = claude?.unusable.credentials.bindingFence("claude");
  return (profile, model) => {
    if (unchanged && !unchanged(profile.profile_id)) return;
    return creditForProfile(
      registry(),
      approval,
      profile,
      model,
      initial ?? config(),
      pin?.profileId,
      requestedModel,
      claude?.observations,
    );
  };
}

/** An approved Claude request uses its picker even when the resolved model
 * fits included usage. Two unknown payers agree only for included usage. */
export function modelCreditMatchesRoute(
  admission: CreditAdmission | undefined,
  route: Pick<ModelRoute, "source" | "credentialProfileId" | "accountFingerprint">,
  pickerPayer: string | null | undefined,
  confirmedPayer?: string,
): boolean {
  if (
    pickerPayer !== undefined &&
    pickerPayer !== (confirmedPayer ?? currentClaudeCreditPayer(route.credentialProfileId))
  )
    return false;
  if (!admission) return true;
  if (admission.harnessId === "claude")
    return (
      route.source === "claude" &&
      admission.profileId === route.credentialProfileId &&
      admission.payerId === pickerPayer
    );
  return Boolean(
    route.accountFingerprint &&
    admission.profileId === route.credentialProfileId &&
    admission.payerId === codexCreditPayerId(route.accountFingerprint),
  );
}

/** Last gate inside onDispatch: check the route the adapter actually prepared,
 * then bind the fresh decision to that route after the account check yields. */
export function modelCreditGate(args: {
  catalog: Pick<
    ControlModelCatalogResponse,
    "source" | "credentialProfileId" | "accountFingerprint"
  >;
  credentialChanged: () => boolean;
  pickerPayer: string | null | undefined;
  planned?: CreditAdmission;
  recheckFunding: () => CreditAdmission | undefined;
  requestedModel: string;
  judge: () => Promise<ModelAccountJudgement>;
}) {
  return async (route: ModelRoute) => {
    const { refusal, creditAdmission } = await args.judge();
    const { catalog } = args;
    if (
      route.source !== catalog.source ||
      route.credentialProfileId !== catalog.credentialProfileId ||
      (catalog.accountFingerprint && route.accountFingerprint !== catalog.accountFingerprint) ||
      args.credentialChanged()
    )
      throw catalogChanged();
    if (refusal) throw refusal;
    // A successful synchronous funding recheck already read the current payer.
    const confirmedPayer =
      args.planned?.harnessId === "claude" && creditAdmission
        ? args.recheckFunding()?.payerId
        : undefined;
    if (!modelCreditMatchesRoute(creditAdmission, route, args.pickerPayer, confirmedPayer))
      throw catalogChanged();
    if (
      args.planned?.harnessId === "claude" &&
      (creditAdmission?.payerId !== args.planned.payerId ||
        route.model !== args.requestedModel ||
        confirmedPayer !== args.planned.payerId)
    )
      throw modelError(
        "model_credit_admission_changed",
        "The selected Claude model or its funding changed before launch.",
      );
    return creditAdmission;
  };
}
