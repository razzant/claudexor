import {
  assertSendableNativeModel,
  selectEffortVariant,
  assertFamilyEffortPlaceable,
  selectModelFamilyVariant,
  type HarnessModelSpec,
  type HarnessProcessingSpec,
  type PreparedHarnessProcessing,
} from "@claudexor/core";
import {
  isModelFamilySelector,
  type HarnessModel,
  type HarnessRunSpec,
  type ProcessingCostBasis,
  type ProcessingReceipt,
} from "@claudexor/schema";

export type AgyModelLister = (spec: HarnessModelSpec) => Promise<HarnessModel[]>;

/**
 * ONE prepared result for an Antigravity route. agy has no processing tiers
 * and no effort flag: the level is a token of the model id
 * (`gemini-3.8-flash-high`), so an effort preference selects the listed
 * sibling of the requested model's family — from the pinned account's live
 * `agy models` answer ONLY. No pinned account, or a list that could not be
 * read, means no rewrite: the static hint list (`AGY_KNOWN_MODELS`) is one
 * day's memory of a menu and never authorizes an id this account may not have.
 * `model` == `receipt.submittedNative` == the `--model` argument; `effort` is
 * the receipt of the level choice (`parameter: --model`). Without an effort
 * (or without a model) no vendor process is spawned here. A `family/<key>`
 * selector resolves from the same live list or throws before the task is sent.
 */
export async function prepareAgyProcessing(
  spec: HarnessProcessingSpec,
  listModels: AgyModelLister,
): Promise<PreparedHarnessProcessing> {
  // A family whose effort no account could place refuses before the list read;
  // a blank effort selects nothing, so it reads no list either.
  if (isModelFamilySelector(spec.model)) assertFamilyEffortPlaceable(spec.model, spec.effort);
  const selecting = Boolean(spec.effort?.trim() && spec.model);
  const rows = selecting && spec.credentialProfile ? await listModels(spec) : [];
  const unavailable = spec.credentialProfile
    ? "the pinned account's `agy models` list could not be read"
    : "agy routes only through named accounts and no account is pinned, so there is no account model list";
  const level = isModelFamilySelector(spec.model)
    ? selectModelFamilyVariant(spec.effort, spec.model, rows, unavailable)
    : selectEffortVariant(
        spec.effort,
        spec.model,
        rows.map((model) => model.id),
        unavailable,
      );
  const receipt: ProcessingReceipt = {
    requested: spec.preference ?? null,
    submitted: null,
    submittedNative: level.model,
    observed: "unknown",
    observedNative: [],
    // agy offers no fast/standard service tiers; a preference stays unavailable.
    reason: spec.preference ? "processing_control_unavailable" : null,
    source: "agy_account_model_inventory",
  };
  const costBasis: ProcessingCostBasis = {
    nativeMode: null,
    kind: "unknown",
    source: "agy_cli_has_no_tier_billing_receipt",
  };
  return { model: level.model, receipt, costBasis, effort: level.effort };
}

/**
 * The run reads the final id from the prepared receipt the engine attached;
 * a direct run that only carries an effort prepares itself the same way, so
 * `--model` never bypasses the one preparation.
 */
export async function applyAgyRunProcessing(
  spec: HarnessRunSpec,
  listModels: AgyModelLister,
): Promise<{ spec: HarnessRunSpec; nativeModel: string | null }> {
  const family = isModelFamilySelector(spec.model_hint);
  if (spec.processing || !spec.model_hint || (!spec.effort_hint && !family)) {
    const nativeModel = spec.processing?.submittedNative ?? spec.model_hint ?? null;
    assertSendableNativeModel(nativeModel);
    return { spec, nativeModel };
  }
  const prepared = await prepareAgyProcessing(
    {
      preference: spec.processing_preference,
      model: spec.model_hint,
      effort: spec.effort_hint,
      cwd: spec.cwd,
      env: spec.env,
      credentialProfile: spec.credential_profile,
      authPreference: spec.auth_preference,
      allowPaid: spec.processing_allow_paid,
    },
    listModels,
  );
  assertSendableNativeModel(prepared.model);
  return {
    spec: { ...spec, processing: prepared.receipt, processing_cost_basis: prepared.costBasis },
    nativeModel: prepared.model,
  };
}
