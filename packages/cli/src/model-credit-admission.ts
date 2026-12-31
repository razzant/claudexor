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
import { creditForProfile } from "./credit-admission.js";
import { modelError } from "./model-service-refusals.js";

/** Current consent and paired quota/balance evidence, scoped to this request.
 * Only an explicit pin may use a manual profile. Auto, even with a
 * preferred account, still goes through the shared resolver's credit tier. */
export function modelCreditFor(
  approval: CreditApproval | undefined,
  registry: () => QuotaRegistry,
  config: () => GlobalConfig,
  pin: Extract<ModelAccountChoice, { mode: "pin" }> | null,
): Parameters<typeof resolveAccountForRun>[0]["creditAdmission"] {
  return approval
    ? (profile, model) =>
        creditForProfile(registry(), approval, profile, model, config(), pin?.profileId)
    : undefined;
}

/** Compare the opaque payer grant to the transport's own account identity. */
export function modelCreditMatchesRoute(
  admission: CreditAdmission,
  route: Pick<ModelRoute, "credentialProfileId" | "accountFingerprint">,
): boolean {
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
  judge: () => Promise<ModelAccountJudgement>;
}) {
  return async (route: ModelRoute) => {
    const { refusal, creditAdmission } = await args.judge();
    const { catalog } = args;
    if (
      route.source !== catalog.source ||
      route.credentialProfileId !== catalog.credentialProfileId ||
      (catalog.accountFingerprint && route.accountFingerprint !== catalog.accountFingerprint) ||
      args.credentialChanged() ||
      (creditAdmission && !modelCreditMatchesRoute(creditAdmission, route))
    ) {
      throw modelError(
        "auth_changed",
        "The selected account changed after catalog discovery; create a new model operation.",
      );
    }
    if (refusal) throw refusal;
    return creditAdmission;
  };
}
