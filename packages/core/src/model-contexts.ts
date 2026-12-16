import {
  isModelContextSelector,
  isModelFamilySelector,
  modelFamilySelectorKey,
  parseModelContextSelector,
} from "@claudexor/schema";
import type { HarnessAdapter } from "./adapter.js";
import type { EffortVariantSelection } from "./effort-variants.js";
import { ModelSelectionRequiredError } from "./errors.js";
import type { ModelListDetail } from "./model.js";
import { supportsModelFamilySelectors } from "./model-families.js";

/**
 * `context/<context>/<level id>` selectors (schema `model-context.ts`). The
 * adapter that can expand them declares it by publishing their offers
 * (`modelContexts`); everywhere else such a string stays a manual native id.
 * The expansion is the schema codec alone: no list or vendor read chooses it,
 * the effort never re-ranks it, and a contradicting effort is refused.
 */
export function supportsModelContextSelectors(
  adapter: Pick<HarnessAdapter, "modelContexts"> | null | undefined,
): boolean {
  return typeof adapter?.modelContexts === "function";
}

/** The selector vocabulary an adapter resolves, for every `validateModel` caller. */
export function modelSelectorDetail(
  adapter:
    (Pick<HarnessAdapter, "modelContexts"> & { effortParameter?: string }) | null | undefined,
): Required<Pick<ModelListDetail, "familySelectors" | "contextSelectors">> {
  return {
    familySelectors: supportsModelFamilySelectors(adapter),
    contextSelectors: supportsModelContextSelectors(adapter),
  };
}

/** True when `model` is a selector `adapter` resolves whose own grammar
 * already refuses it (`family/`, `context/1m/a b`): it is judged on no list,
 * so no catalog or vendor read runs for it. */
export function selectorGrammarRefused(
  adapter:
    (Pick<HarnessAdapter, "modelContexts"> & { effortParameter?: string }) | null | undefined,
  model: string,
): boolean {
  if (supportsModelFamilySelectors(adapter) && isModelFamilySelector(model))
    return modelFamilySelectorKey(model) === null;
  return (
    supportsModelContextSelectors(adapter) &&
    isModelContextSelector(model) &&
    parseModelContextSelector(model) === null
  );
}

/**
 * Why `selector` cannot be sent at `preference` on any account, or null. A
 * given `submitted` id (a prepared or carried receipt) must be the selector's
 * own expansion: a listed pair or a stale carrier never replaces it.
 */
export function modelContextRefusal(
  selector: string,
  preference: string | null | undefined,
  submitted?: string | null,
): string | null {
  const parsed = parseModelContextSelector(selector);
  if (!parsed)
    return "the grammar is `context/<context>/<level id>`: a lowercase context value, then one id whose last `-` token is its only shared-order level, without whitespace, `[`, `]`, `=` or `,`";
  const requested = preference?.trim();
  if (requested && requested !== parsed.effort)
    return `effort "${requested}" contradicts the level "${parsed.effort}" the selector names, which is never changed silently`;
  return submitted !== undefined && submitted !== parsed.nativeId
    ? `it was prepared to send "${submitted ?? "no model"}" instead of its own expansion "${parsed.nativeId}"`
    : null;
}

/** Refuse, before any catalog read or spawn, a selector no account could send
 * (and, given `submitted`, a preparation that would not send its expansion). */
export function assertModelContextPlaceable(
  selector: string,
  preference: string | null | undefined,
  submitted?: string | null,
): void {
  const why = modelContextRefusal(selector, preference, submitted);
  if (why)
    throw new ModelSelectionRequiredError(
      `model context selector "${selector.trim()}" was refused before the task was sent: ${why}; ` +
        "a selector is never sent to the vendor",
    );
}

/**
 * The vendor id a context selector sends and the receipt of its level: the
 * level is the selector's own (`exact` when the run requested the same word
 * or none), never a sibling chosen from a list.
 */
export function selectModelContext(
  preference: string | null | undefined,
  selector: string,
): EffortVariantSelection {
  assertModelContextPlaceable(selector, preference);
  const parsed = parseModelContextSelector(selector)!;
  return {
    model: parsed.nativeId,
    effort: {
      requested: preference?.trim() || null,
      submitted: parsed.effort,
      resolution: "exact",
      source: "adapter",
      parameter: "--model",
      observed: null,
      observedSource: null,
      reason:
        `context selector "${parsed.selector}" sends its own level "${parsed.effort}" as ` +
        `"${parsed.nativeId}"; the vendor has not confirmed this pair`,
    },
  };
}
