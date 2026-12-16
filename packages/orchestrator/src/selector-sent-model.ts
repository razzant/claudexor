/**
 * The two seams a selector request takes through account admission
 * (`family-account-admission.ts`): whether only the running account's
 * preparation can state the id it sends, and the native id it is judged by
 * once that preparation submitted it. A `family/<key>` resolves to a listed
 * member; a Cursor `context/` selector to its own exact expansion, fixed by
 * the selector, so only the account can move. The vendor's answer to that
 * expansion is judged here too (`composedSendMismatch`).
 */
import { supportsModelContextSelectors, type HarnessAdapter } from "@claudexor/core";
import {
  isModelContextSelector,
  isModelFamilySelector,
  parseModelContextSelector,
} from "@claudexor/schema";

/** A request whose sent id only the running account's preparation states, so
 * the account admission judges it after that preparation: any `family/<key>`
 * (as before), and a `context/` selector on an adapter that expands it. */
export function accountPreparedSelector(
  adapter: Pick<HarnessAdapter, "modelContexts"> | null | undefined,
  model: string | null | undefined,
): boolean {
  return (
    isModelFamilySelector(model) ||
    (supportsModelContextSelectors(adapter) && isModelContextSelector(model))
  );
}

/** The native id a selector request is judged by once an account's preparation
 * submitted `submitted`: a family selector's listed member, or a context
 * selector's own exact expansion (only an adapter that expands it submits
 * that); null for a native request, an unresolved family or any other id. */
export function selectorSentModel(
  requested: string | null | undefined,
  submitted: string | null | undefined,
): string | null {
  if (!submitted) return null;
  if (isModelFamilySelector(requested)) return isModelFamilySelector(submitted) ? null : submitted;
  return parseModelContextSelector(requested)?.nativeId === submitted ? submitted : null;
}

/**
 * Whether one try's observation differs from the `context/` selector it sent
 * as that selector's own expansion; undefined for any other request, which its
 * reader compares as before. The vendor answers that composed id with a
 * display label ("Gemini 4 Neon 1M Extra High"), and a label proves neither the
 * pair nor its window: only an exact echo matches (false), only a same-event
 * catalog proof naming another listed id than the selector's level differs
 * (true), and everything else stays unknown (null).
 */
export function composedSendMismatch(
  requested: string | null | undefined,
  sent: string | null | undefined,
  observed: string | null | undefined,
  observedCatalogId: string | null = null,
): boolean | null | undefined {
  const selection = parseModelContextSelector(requested);
  if (!selection || !sent || selection.nativeId !== sent) return undefined;
  if (!observed) return null;
  if (observed === sent || observedCatalogId === sent) return false;
  return observedCatalogId !== null && observedCatalogId !== selection.modelId ? true : null;
}
