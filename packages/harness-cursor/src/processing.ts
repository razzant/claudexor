import {
  ModelFamilyUnresolvedError,
  abortSignalFromSpec,
  assertModelContextPlaceable,
  assertSendableNativeModel,
  selectEffortVariant,
  selectModelContext,
  assertFamilyEffortPlaceable,
  selectModelFamilyVariant,
  type HarnessAdapter,
  type HarnessModelSpec,
} from "@claudexor/core";
import type { HarnessRunSpec, HarnessEvent } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import type { CursorModelLister, CursorEnvMap } from "./models.js";
import type { CursorEventParser } from "./parse.js";
import {
  isModelContextNativeId,
  isModelContextSelector,
  isModelFamilySelector,
  type HarnessModel,
  type ProcessingCostBasis,
  type ProcessingPreference,
  type ProcessingReceipt,
} from "@claudexor/schema";

/** Only a pair actually listed by this account authorizes a same-effort variant. */
export function cursorProcessingModels(models: HarnessModel[]): HarnessModel[] {
  const ids = new Set(models.map((model) => model.id));
  return models.map((model) => {
    const standard = model.id.endsWith("-fast") ? model.id.slice(0, -5) : model.id;
    const fast = `${standard}-fast`;
    const paired = ids.has(standard) && ids.has(fast);
    if (!paired) return model;
    return {
      ...model,
      processing: {
        modes: ["standard", "fast"],
        nativeModes: [
          { mode: "standard", id: standard },
          { mode: "fast", id: fast },
        ],
        defaultNativeMode: model.id,
        eligible: null,
        source: "cursor_account_model_inventory",
        observedAt: null,
      },
    };
  });
}

/**
 * ONE prepared result for a Cursor route. The effort preference is applied
 * FIRST: it selects the listed level variant of the requested model's family
 * (`-fast`/`thinking` stay in the family key, so the level never switches
 * fast/standard). The existing fast/standard pair and the paid policy then run
 * on that selected id exactly as before. `model`, `receipt.submittedNative`
 * and the `--model` argument are the same value; `effort` is the receipt of the
 * level choice (`parameter: --model`). A `family/<key>` selector picks a LISTED
 * member (never the bare key, which may mean Fast or saved parameters) or
 * throws before the task is sent, and its fast pair may not change a known window.
 * A `context/<context>/<level id>` selector sends the codec's expansion of its
 * own level id, chosen by no list and switched to no pair (an explicit native
 * choice of unknown price), or throws before the task is sent when malformed or
 * contradicted by the effort.
 */
export function prepareCursorProcessing(
  preference: ProcessingPreference | undefined,
  requestedModel: string | null,
  models: HarnessModel[],
  allowPaid = true,
  effort: string | null = null,
) {
  const empty = "the account's `cursor-agent --list-models` answer was empty";
  const family = isModelFamilySelector(requestedModel);
  const context = isModelContextSelector(requestedModel);
  const level = context
    ? selectModelContext(effort, requestedModel!)
    : family
      ? selectModelFamilyVariant(effort, requestedModel, models, empty)
      : selectEffortVariant(
          effort,
          requestedModel,
          models.map((item) => item.id),
          empty,
        );
  const model = level.model;
  const catalog = cursorProcessingModels(models);
  // A context selector sends its expansion exactly: no listed pair replaces it.
  const entry = context ? undefined : catalog.find((item) => item.id === model);
  // An existing explicit native Fast model remains deliberate native intent.
  const nativeFast = model?.endsWith("-fast") && entry;
  const desired = allowPaid && (nativeFast || preference === "fast") ? "fast" : "standard";
  const variant = entry?.processing?.nativeModes.find((item) => item.mode === desired)?.id;
  const selected = preference === undefined && allowPaid ? model : (variant ?? model);
  if (family) assertSameKnownWindow(requestedModel!, model!, selected!, catalog);
  const exactContext = context || isModelContextNativeId(selected);
  const receipt: ProcessingReceipt = {
    requested: preference ?? null,
    submitted: exactContext ? null : nativeFast && allowPaid ? "fast" : variant ? desired : null,
    submittedNative: selected,
    observed: "unknown",
    observedNative: [],
    // A context pair's native argument never proves ordinary included service,
    // regardless of the spelling the caller used or what the flat list offers.
    reason: exactContext
      ? "native_explicit"
      : !allowPaid && (nativeFast || preference === "fast")
        ? variant
          ? "paid_processing_disallowed; ordinary_variant_selected"
          : "paid_processing_unconfirmed; selected_model_preserved"
        : nativeFast
          ? "native_explicit"
          : !variant
            ? "processing_variant_unconfirmed; selected_model_preserved"
            : preference === "economy" || preference === "ultrafast"
              ? `${preference}_not_supported; ordinary_variant_selected`
              : null,
    source: context
      ? "cursor_context_selector"
      : exactContext && selected === requestedModel
        ? "cursor_native_model_id"
        : "cursor_account_model_inventory",
  };
  const costBasis: ProcessingCostBasis = {
    nativeMode: selected,
    kind: "unknown",
    source: "cursor_cli_has_no_tier_billing_receipt",
  };
  return { model: selected, receipt, costBasis, effort: level.effort };
}

/** A family member's fast/standard pair may not silently change a KNOWN window
 * (an unknown one stays unknown and is not a refusal). */
function assertSameKnownWindow(
  selector: string,
  member: string,
  selected: string,
  catalog: HarnessModel[],
): void {
  if (selected === member) return;
  const window = (id: string) => catalog.find((item) => item.id === id)?.context_window ?? null;
  const [from, to] = [window(member), window(selected)];
  if (from !== null && to !== null && from !== to)
    throw new ModelFamilyUnresolvedError(
      `model family selector "${selector}" was refused before the task was sent: its member "${member}" ` +
        `(context window ${from}) would run as the processing variant "${selected}" (context window ${to})`,
    );
}

/** Prepares the run's processing and adds its `--model` to `args`; a Stop during
 * the catalog read instead returns the run's cancelled terminal (`cancelled`). */
export async function applyCursorRunProcessing(
  spec: HarnessRunSpec,
  listModels: CursorModelLister,
  env: CursorEnvMap,
  args: string[],
) {
  let processing = spec.processing;
  let nativeModel = processing?.submittedNative ?? spec.model_hint;
  const context = isModelContextSelector(spec.model_hint);
  const unadornedNativeContext =
    !spec.processing_preference && !spec.effort_hint && isModelContextNativeId(spec.model_hint);
  if (
    !processing &&
    (spec.processing_preference ||
      spec.effort_hint ||
      spec.model_hint?.endsWith("-fast") ||
      isModelFamilySelector(spec.model_hint) ||
      unadornedNativeContext ||
      context)
  ) {
    if (isModelFamilySelector(spec.model_hint))
      assertFamilyEffortPlaceable(spec.model_hint, spec.effort_hint);
    const signal = abortSignalFromSpec(spec);
    // Keep bare native sends on the same no-list path while recording their price evidence.
    const models = context || unadornedNativeContext ? [] : await listModels(env, spec.cwd, signal);
    // A read ended by Stop is unknown, never a catalog to choose from: the run
    // ends as the run loop ends a cancelled run (no model-selection fault, no spawn).
    if (signal?.aborted) {
      const ts = nowIso();
      const event: HarnessEvent = {
        type: "completed",
        session_id: spec.session_id,
        ts,
        aborted: true,
      };
      return { cancelled: [event] };
    }
    const prepared = prepareCursorProcessing(
      spec.processing_preference,
      spec.model_hint ?? null,
      models,
      spec.processing_allow_paid,
      spec.effort_hint,
    );
    processing = spec.processing_preference
      ? prepared.receipt
      : { ...prepared.receipt, requested: null };
    nativeModel = prepared.model;
    spec = {
      ...spec,
      processing,
      processing_cost_basis: prepared.costBasis,
    };
  }
  // Prepared here or carried in (reviewer, durable route), a selector sends only
  // its own expansion; anything else is refused before the spawn.
  if (context) assertModelContextPlaceable(spec.model_hint!, spec.effort_hint, nativeModel ?? null);
  assertSendableNativeModel(nativeModel, true);
  if (nativeModel) args.push("--model", nativeModel);
  return {
    spec,
    nativeModel,
    limitScopeModel: cursorLimitScopeModel(spec.model_hint, nativeModel),
  };
}
/**
 * The model a vendor limit observed on this run is scoped to. A `family/<key>`
 * or `context/…` selector is engine vocabulary: its limit names the id the
 * vendor actually received (never the selector), so admission of a later
 * request that sends that id sees it, and a sibling level, the other speed or
 * the same level without that context does not. A native id keeps its
 * requested-id scope, which its own admission is asked with (unchanged legacy
 * matching).
 */
export function cursorLimitScopeModel(
  requested: string | null,
  submittedNative: string | null,
): string | null {
  return isModelFamilySelector(requested) || isModelContextSelector(requested)
    ? submittedNative
    : requested;
}

export function cursorProcessingParser(
  parser: CursorEventParser,
  spec: HarnessRunSpec,
): CursorEventParser {
  return (obj, sessionId): HarnessEvent[] | null => {
    const events = parser(obj, sessionId);
    if (spec.processing && events)
      for (const event of events) {
        event.processing = spec.processing;
        event.processing_cost_basis = spec.processing_cost_basis;
      }
    return events;
  };
}

export function cursorProcessingMethods(reads: {
  models: (spec?: HarnessModelSpec) => Promise<HarnessModel[]>;
  contexts: NonNullable<HarnessAdapter["modelContexts"]>;
}): Pick<HarnessAdapter, "models" | "prepareProcessing" | "modelContexts"> {
  const modelsFor = reads.models;
  return {
    models: async (spec) => cursorProcessingModels(await modelsFor(spec)),
    prepareProcessing: async (spec) => {
      // An effort no account could place refuses a selector before the catalog read.
      if (isModelFamilySelector(spec.model)) assertFamilyEffortPlaceable(spec.model, spec.effort);
      // Context already names the complete request. Its preparation needs no
      // inventory; the ordinary dispatch-time model and account checks remain.
      if (isModelContextSelector(spec.model))
        return prepareCursorProcessing(
          spec.preference,
          spec.model,
          [],
          spec.allowPaid,
          spec.effort,
        );
      const models = await modelsFor(spec);
      return {
        ...prepareCursorProcessing(
          spec.preference,
          spec.model,
          models,
          spec.allowPaid,
          spec.effort,
        ),
        // init.model carries the display label of a row in this same read.
        catalog: models,
      };
    },
    // Read only when the account view opts in; a selector's run never reads it.
    modelContexts: reads.contexts,
  };
}
