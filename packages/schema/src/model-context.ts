import { z } from "zod/v3";
import { EffortHint } from "./effort.js";
import { effortVariantFamily } from "./model-family.js";
import { NonBlankString } from "./primitives.js";

/**
 * Context selectors `context/<context>/<level id>` (owner request 2026-12-15):
 * one explicit choice of a context window for a listed level id on a harness
 * whose vendor composes its model parameters into ONE id (Cursor:
 * `gemini-4-neon[context=1m,reasoning_effort=xhigh]`). Like `family/<key>` it
 * is engine vocabulary, never a vendor id and never reduced to a bare one: an
 * adapter that declares context selectors expands it with this codec alone (no
 * list or vendor read at the start of a run) and sends the expansion byte for
 * byte; a malformed one is refused before anything is sent. The level is the
 * id's own: an effort that names another level is refused, never applied.
 * On every other harness the string is an ordinary manual id (INV-104).
 */

export const MODEL_CONTEXT_SELECTOR_PREFIX = "context/";

/** True for every string in the selector namespace, a malformed one included;
 * surrounding whitespace is ignored only here, as for `family/`. */
export function isModelContextSelector(model: string | null | undefined): model is string {
  return typeof model === "string" && model.trimStart().startsWith(MODEL_CONTEXT_SELECTOR_PREFIX);
}

/** A vendor context value as the codec writes it (`300k`, `1m`). */
const CONTEXT_VALUE = /^[a-z0-9][a-z0-9._-]*$/;
/** Characters that would change the structure of the composed vendor id. */
const COMPOSITION_CHARS = /[\s[\]=,]/;
const NATIVE_CONTEXT_PARAMETER = "[context=";
const NATIVE_EFFORT_PARAMETER = ",reasoning_effort=";

export interface ModelContextSelection {
  /** The selector as stored, surrounding whitespace removed. */
  selector: string;
  context: string;
  /** The listed level id it names: `<key>-<effort>`. */
  modelId: string;
  /** The id without its level token, as the vendor's parameter list names the model. */
  key: string;
  effort: EffortHint;
  /** The exact vendor id a run sends (`modelContextNativeId`). */
  nativeId: string;
}

/** The one spelling of a composed vendor id: `<key>[context=<c>,reasoning_effort=<e>]`. */
export function modelContextNativeId(key: string, context: string, effort: string): string {
  return `${key}${NATIVE_CONTEXT_PARAMETER}${context}${NATIVE_EFFORT_PARAMETER}${effort}]`;
}

/**
 * The parts of a well-formed selector; null for anything else (a native id, a
 * malformed selector). Well formed: a lowercase context value, then ONE id
 * whose LAST `-` token is its single shared-order level and that carries no
 * character of the composed syntax, so the expansion is unambiguous.
 */
export function parseModelContextSelector(
  model: string | null | undefined,
): ModelContextSelection | null {
  if (!isModelContextSelector(model)) return null;
  const selector = model.trim();
  const rest = selector.slice(MODEL_CONTEXT_SELECTOR_PREFIX.length);
  const slash = rest.indexOf("/");
  const context = rest.slice(0, slash);
  const modelId = rest.slice(slash + 1);
  if (slash < 0 || !CONTEXT_VALUE.test(context) || COMPOSITION_CHARS.test(modelId)) return null;
  const family = effortVariantFamily(modelId);
  if (!family?.level || !family.key || modelId !== `${family.key}-${family.level}`) return null;
  return {
    selector,
    context,
    modelId,
    key: family.key,
    effort: family.level,
    nativeId: modelContextNativeId(family.key, context, family.level),
  };
}

/** For evidence about the exact native bytes, not selection or validation of
 * manual model ids. Recognize only the image of the selector codec. */
export function isModelContextNativeId(model: string | null | undefined): boolean {
  if (!model?.endsWith("]")) return false;
  const [key, parameters] = model.slice(0, -1).split(NATIVE_CONTEXT_PARAMETER, 2);
  const [context, effort] = parameters?.split(NATIVE_EFFORT_PARAMETER, 2) ?? [];
  if (!key || context === undefined || effort === undefined) return false;
  const selector = `${MODEL_CONTEXT_SELECTOR_PREFIX}${context}/${key}-${effort}`;
  return parseModelContextSelector(selector)?.nativeId === model;
}

/** Harnesses whose adapter expands context selectors (harness-cursor
 * `modelContexts`), for readers that hold no adapter: the quota projection, a
 * Continue or Exact Retry body. Where an adapter is at hand, its own
 * declaration decides (core `supportsModelContextSelectors`). */
const CONTEXT_SELECTOR_HARNESSES: ReadonlySet<string> = new Set(["cursor"]);

/** A string in the selector namespace, a malformed one included, on a harness
 * that expands it (a malformed one is then refused, never sent); on every other
 * harness the same string is an ordinary manual id. */
export function isModelContextSelectorForHarness(
  harnessId: string,
  model: string | null | undefined,
): model is string {
  return CONTEXT_SELECTOR_HARNESSES.has(harnessId) && isModelContextSelector(model);
}

/** `parseModelContextSelector` on a harness that expands selectors; null on
 * every other harness, and for a malformed selector anywhere. */
export function parseModelContextSelectorForHarness(
  harnessId: string,
  model: string | null | undefined,
): ModelContextSelection | null {
  return isModelContextSelectorForHarness(harnessId, model)
    ? parseModelContextSelector(model)
    : null;
}

/**
 * One context-window REQUEST an account's own catalog lets a picker offer.
 * Published beside the native rows, never as a row and never as a family: it
 * proves only that this account lists `modelId` and that its vendor declares a
 * context parameter with this value for the model, not that the vendor
 * accepts the composed id or what it costs.
 */
export const HarnessModelContext = z
  .object({
    selector: NonBlankString.describe(
      "The value to store as the model: `context/<context>/<modelId>`. The engine expands it per spawn to `nativeId` without a list read; the selector itself is never sent.",
    ),
    modelId: NonBlankString.describe(
      "The listed level id this offer applies to (its model key, then its single level token).",
    ),
    nativeId: NonBlankString.describe(
      "The exact vendor id a run of this selector sends: `<key>[context=<context>,reasoning_effort=<effort>]`.",
    ),
    context: NonBlankString.describe("The vendor's own value of its context parameter."),
    label: NonBlankString.describe(
      "The vendor's display name for that value; the value itself when the vendor names none.",
    ),
    effort: EffortHint.describe(
      "The level the selector carries; a run requesting another effort is refused before anything is sent.",
    ),
  })
  .strict()
  .describe(
    "A context-window request composed from this account's flat list and its vendor's parameter definitions; not a vendor-confirmed pair.",
  );
export type HarnessModelContext = z.infer<typeof HarnessModelContext>;
