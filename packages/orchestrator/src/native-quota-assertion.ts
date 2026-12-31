import {
  abortSignalFromSpec,
  confirmedNativeModel,
  type ProcessingAdmission,
} from "@claudexor/core";
import {
  isModelFamilySelector,
  type CredentialProfile,
  type HarnessRunSpec,
} from "@claudexor/schema";
import type { LimitedAccount } from "./account-policy.js";
import type { FamilyMemberBlock, FamilyMemberBlockOptions } from "./family-account-admission.js";

type QuotaCheck = (
  profile: CredentialProfile | null,
  member: string | null,
  options?: FamilyMemberBlockOptions,
) => Error | null;

/** Bind the same quota decision for the native writer, which has no await
 * between checking known evidence and sending. It neither grants credits nor
 * repeats the separate async processing/budget owner. */
export function armNativeQuotaAssertion(
  spec: HarnessRunSpec,
  member: string | null,
  check: QuotaCheck,
  options?: FamilyMemberBlockOptions,
): (actual: HarnessRunSpec) => void {
  // The first physical write may follow an asynchronous admission. Neither a
  // successful preflight nor an earlier refused write counts as that send.
  let sent = false;
  let admitted = false;
  const assertQuota = (actual: HarnessRunSpec, native?: { model: string | null }): void => {
    const confirmed = native?.model?.trim() || implicitModelFact(actual);
    const judged = member ?? (options?.fromFamilySelector ? null : confirmed);
    const refused = check(actual.credential_profile ?? spec.credential_profile ?? null, judged, {
      ...options,
      continuing: sent || (!native && admitted) || options?.continuing,
      authPreference: actual.auth_preference ?? spec.auth_preference ?? null,
      ...(native ? { nativeSend: true as const } : {}),
    });
    if (refused) throw refused;
    if (native) sent = true;
    else admitted = true;
  };
  spec.extra["assertNativeSendQuota"] = (
    actual: HarnessRunSpec,
    model: string | null = null,
    firstOnly = false,
  ) => {
    // A CLI continuation already has its own processing and binding checks.
    // An RPC handback still checks the provider window at every write.
    if (firstOnly && (sent || options?.continuing)) return;
    abortSignalFromSpec(actual)?.throwIfAborted();
    assertQuota(actual, { model });
  };
  return assertQuota;
}

/** Keep rechecking before processing admission, including adapters that
 * do not expose a synchronous physical-send boundary. */
function bindFamilyMemberAdmission(
  spec: HarnessRunSpec,
  member: string | null,
  check: QuotaCheck,
  options?: FamilyMemberBlockOptions,
): HarnessRunSpec {
  const bound = { ...spec, extra: { ...spec.extra } };
  const assertQuota = armNativeQuotaAssertion(bound, member, check, options);
  const prior = spec.extra["processingAdmission"];
  bound.extra["processingAdmission"] = async (actual: HarnessRunSpec) => {
    if (abortSignalFromSpec(actual)?.aborted) return;
    assertQuota(actual);
    if (typeof prior === "function") await (prior as ProcessingAdmission)(actual);
  };
  return bound;
}

/** The model an in-call continuation's confirmed conversation reported
 * (`confirmedNativeModel`), when it is a plain id: it only replaces an unknown
 * (implicit) model in the quota judgement, never a resolved one, and never
 * chooses the route. A window of another model group or profile still does
 * not apply to it. */
export function implicitModelFact(actual: HarnessRunSpec): string | null {
  const model = confirmedNativeModel(actual);
  return model && !isModelFamilySelector(model) ? model : null;
}

/** Some adapters have no synchronous native callback. At the final engine
 * handoff the account can have changed its rules since the last await. */
export function assertPendingAssignment(
  spec: HarnessRunSpec,
  nativeModel: string | null,
  check?: FamilyMemberBlock,
  limitedProfiles?: ReadonlySet<LimitedAccount>,
): void {
  if (!check || !spec.credential_profile) return;
  const member = nativeModel?.trim() || spec.model_hint?.trim() || null;
  if (isModelFamilySelector(member)) return;
  const refusal = check(spec.credential_profile, member, {
    accountPolicyOnly: true,
    fromFamilySelector: isModelFamilySelector(spec.model_hint),
    limitedProfiles,
    authPreference: spec.auth_preference,
  });
  if (refusal) throw refusal;
}

/** Check the resolved `(profile, model)` quota at dispatch and bind the same check for
 * every in-call continuation process `spec` may start (family selectors and explicit ids). */
export function admitFamilyMember(
  spec: HarnessRunSpec,
  nativeModel: string | null,
  check: FamilyMemberBlock | undefined,
  limitedProfiles?: ReadonlySet<LimitedAccount>,
): HarnessRunSpec {
  if (!check) return spec;
  const fromFamilySelector = isModelFamilySelector(spec.model_hint);
  const member = fromFamilySelector
    ? nativeModel && !isModelFamilySelector(nativeModel)
      ? nativeModel
      : null
    : nativeModel?.trim() || spec.model_hint?.trim() || null;
  if (fromFamilySelector && !member) return spec;
  const refused = check(spec.credential_profile ?? null, member, {
    fromFamilySelector,
    limitedProfiles,
    authPreference: spec.auth_preference ?? null,
  });
  if (refused) throw refused;
  return bindFamilyMemberAdmission(spec, member, check, { fromFamilySelector, limitedProfiles });
}
