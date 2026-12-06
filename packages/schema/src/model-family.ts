import { z } from "zod/v3";
import { EFFORT_PREFERENCE_ORDER, EffortHint } from "./effort.js";
import { NonBlankString } from "./primitives.js";

/**
 * Model-id effort families (Cursor, Antigravity: the level is a token of a
 * compound id such as `grok-4.7-xhigh`). Two separate meanings share this
 * vocabulary and never blur:
 *
 * - A NATIVE id (`gemini-4-neon-high`, a bare `gpt-5.3-codex`, any unknown
 *   manual id) keeps the legacy advisory path byte for byte: an effort
 *   preference may select a listed sibling, and an id it cannot place is sent
 *   unchanged.
 * - A FAMILY SELECTOR `family/<key>` is a new explicit choice (owner decision
 *   2026-12-03): the model is the family, the effort comes from the run, and
 *   the engine picks the listed member of the RUNNING account. It is never a
 *   vendor id: when no listed member can be chosen the run is refused before
 *   any spawn, and the prefix is never stripped to send `<key>` bare (a bare
 *   Cursor id can select another speed or saved parameters).
 */

export const MODEL_FAMILY_SELECTOR_PREFIX = "family/";

/** True for every string in the selector grammar, a malformed key included:
 * such a string is refused as a selector, never forwarded as a native id.
 * Surrounding whitespace is ignored ONLY in this namespace, so every reader
 * (input validation, resolver, last argv guard) recognizes ` family/x` alike;
 * a manual native id is never trimmed and keeps its exact bytes. */
export function isModelFamilySelector(model: string | null | undefined): model is string {
  return typeof model === "string" && model.trimStart().startsWith(MODEL_FAMILY_SELECTOR_PREFIX);
}

/** The family key a well-formed selector names (surrounding whitespace
 * ignored); null for a native id or a malformed selector (`family/`,
 * `family/a b`), which is refused before any catalog lookup. */
export function modelFamilySelectorKey(model: string | null | undefined): string | null {
  if (!isModelFamilySelector(model)) return null;
  const key = model.trim().slice(MODEL_FAMILY_SELECTOR_PREFIX.length);
  return key.length > 0 && !/\s/.test(key) ? key : null;
}

export interface EffortVariantFamily {
  /** The id with its single level token removed; the id itself when it carries none. */
  key: string;
  /** The level token the id carries; null for a bare id. */
  level: EffortHint | null;
}

/**
 * Family = the id with exactly ONE shared-order level token removed; every
 * other token (`fast`, `thinking`, `codex`, `mini`, `extra`, window markers)
 * stays in the key. `null` = ambiguous (two or more level tokens): never guessed.
 */
export function effortVariantFamily(id: string): EffortVariantFamily | null {
  const tokens = id.split("-");
  const levelAt = tokens.flatMap((token, index) =>
    EFFORT_PREFERENCE_ORDER.includes(token) ? [index] : [],
  );
  if (levelAt.length > 1) return null;
  if (levelAt.length === 0) return { key: id, level: null };
  const index = levelAt[0]!;
  return { key: tokens.filter((_, i) => i !== index).join("-"), level: tokens[index]! };
}

/**
 * One family an account's own live list offers for selection. Published beside
 * the native rows, never as a row: a family proves only that this account
 * lists its members, not that the vendor accepts the selector or the key as an
 * id. Member metadata (label, window, routes) stays on the listed rows.
 */
export const HarnessModelFamily = z
  .object({
    selector: NonBlankString.describe(
      "The value to store as the model: `family/<key>`. The engine resolves it per spawn against the running account's live list and never sends it to the vendor.",
    ),
    label: z
      .string()
      .nullable()
      .describe(
        "Human name shared by every member label once its own level word is removed; null when the labels do not agree or are missing.",
      ),
    effortLevels: z
      .array(EffortHint)
      .min(2)
      .describe(
        "Levels this account lists for the family, weakest to strongest by the shared preference order (which claims no vendor support).",
      ),
    members: z
      .array(
        z
          .object({
            effort: EffortHint,
            id: NonBlankString.describe("The listed native id this level submits."),
          })
          .strict(),
      )
      .min(2)
      .describe("One listed native id per level, in effortLevels order."),
  })
  .strict()
  .describe(
    "An unambiguous effort family of listed native ids with two or more levels on this account; known non-effort metadata (window, routes, modalities) agrees across members.",
  );
export type HarnessModelFamily = z.infer<typeof HarnessModelFamily>;
