import {
  EFFORT_PREFERENCE_ORDER,
  MODEL_FAMILY_SELECTOR_PREFIX,
  effortVariantFamily,
  isModelContextSelector,
  isModelFamilySelector,
  modelFamilySelectorKey,
  type EffortHint,
  type HarnessModel,
  type HarnessModelFamily,
} from "@claudexor/schema";
import { effortReceipt, resolveEffort } from "./effort.js";
import type { EffortVariantSelection } from "./effort-variants.js";
import { ModelFamilyUnresolvedError, ModelSelectionRequiredError } from "./errors.js";

/**
 * `family/<key>` selectors on a model-id effort carrier (Cursor, Antigravity),
 * owner decision 2026-12-03. The ONE owner of family discovery for both the
 * published account inventory (`listModelFamilies`) and the spawn
 * (`selectModelFamilyVariant`), so a picker can offer only what a spawn can
 * choose. Members are the account's LIVE rows carrying exactly one
 * shared-order level token under the key (hint rows and bare ids never join: a
 * bare Cursor id may mean another speed). The legacy native-id path
 * (`selectEffortVariant`) is untouched and never refuses; this one refuses
 * before the task is sent whenever no member can be chosen honestly.
 */

/** Whether this adapter resolves `family/<key>` selectors: its effort rides the model id. */
export function supportsModelFamilySelectors(
  adapter: { readonly effortParameter?: string } | null | undefined,
): boolean {
  return adapter?.effortParameter === "--model";
}

interface IndexedFamily {
  members: Map<EffortHint, HarnessModel>;
  /** Why no member may be chosen (colliding ids, conflicting known metadata), or null. */
  conflict: string | null;
}

/** Known non-effort row metadata that must agree across members. Null = unknown,
 * which is never read as a conflict nor as equality. */
const KNOWN_AXES: readonly { name: string; value: (row: HarnessModel) => string | null }[] = [
  { name: "context window", value: (row) => (row.context_window ?? null)?.toString() ?? null },
  {
    name: "credential routes",
    value: (row) => (row.routes ? [...row.routes].sort().join(",") : null),
  },
  {
    name: "input modalities",
    value: (row) => (row.input_modalities ? [...row.input_modalities].sort().join(",") : null),
  },
];

function metadataConflict(members: Map<EffortHint, HarnessModel>): string | null {
  for (const axis of KNOWN_AXES) {
    // Structured (id, value) pairs: an id may itself contain "=".
    const known = [...members.values()].flatMap((row): [string, string][] => {
      const value = axis.value(row);
      return value === null ? [] : [[row.id, value]];
    });
    if (new Set(known.map(([, value]) => value)).size > 1)
      return `its members disagree on the known ${axis.name} (${known.map(([id, value]) => `${id}=${value}`).join("; ")})`;
  }
  return null;
}

function indexFamilies(rows: readonly HarnessModel[]): Map<string, IndexedFamily> {
  const families = new Map<string, IndexedFamily>();
  for (const row of rows) {
    if (row.origin === "hint") continue;
    const family = effortVariantFamily(row.id);
    if (!family || family.level === null) continue;
    const entry = families.get(family.key) ?? { members: new Map(), conflict: null };
    const existing = entry.members.get(family.level);
    if (!existing) entry.members.set(family.level, row);
    else if (existing.id !== row.id)
      entry.conflict ??= `the listed ids "${existing.id}" and "${row.id}" both carry level "${family.level}"`;
    families.set(family.key, entry);
  }
  for (const entry of families.values()) entry.conflict ??= metadataConflict(entry.members);
  return families;
}

const rank = (level: string): number => EFFORT_PREFERENCE_ORDER.indexOf(level);
const levelsOf = (family: IndexedFamily): EffortHint[] =>
  [...family.members.keys()].sort((a, b) => rank(a) - rank(b));

/** The member labels with their own level word removed, when they all agree. */
function familyLabel(family: IndexedFamily): string | null {
  const names = new Set<string>();
  for (const [level, row] of family.members) {
    if (!row.label?.trim()) return null;
    names.add(row.label.replace(new RegExp(`\\s*\\(?\\b${level}\\b\\)?`, "i"), "").trim());
  }
  const [name] = names;
  return names.size === 1 && name ? name : null;
}

/** The families a picker may offer for this account: unambiguous, metadata-consistent, two or more levels. */
export function listModelFamilies(rows: readonly HarnessModel[]): HarnessModelFamily[] {
  return [...indexFamilies(rows)]
    .filter(([, family]) => family.conflict === null && family.members.size >= 2)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, family]) => {
      const levels = levelsOf(family);
      return {
        selector: `${MODEL_FAMILY_SELECTOR_PREFIX}${key}`,
        label: familyLabel(family),
        effortLevels: levels,
        members: levels.map((effort) => ({ effort, id: family.members.get(effort)!.id })),
      };
    });
}

/** Whether a successfully read live list offers at least one choosable member. */
export function modelFamilyListed(selector: string, rows: readonly HarnessModel[]): boolean {
  const key = modelFamilySelectorKey(selector);
  const family = key === null ? undefined : indexFamilies(rows).get(key);
  return family !== undefined && family.conflict === null;
}

const SHARED_ORDER_TEXT = EFFORT_PREFERENCE_ORDER.join(" < ");

/**
 * Why `preference` can give a `family/<key>` selector no level on ANY account
 * (no effort, a blank one, a word outside the shared order), or null when it
 * can. Account-independent, so a caller refuses before reading any catalog
 * and before any candidate work; a placeable word still resolves per account.
 */
export function familyEffortRefusal(preference: string | null | undefined): string | null {
  const requested = preference?.trim();
  if (!requested)
    return "no effort was requested, and a family selector takes its level from the run's effort";
  if (!(EFFORT_PREFERENCE_ORDER as readonly string[]).includes(requested))
    return `effort "${requested}" is outside the shared preference order (${SHARED_ORDER_TEXT}), so no family level can be chosen for it`;
  return null;
}

function familyRefusal(
  selector: string,
  why: string,
  accountScoped = false,
): ModelFamilyUnresolvedError {
  return new ModelFamilyUnresolvedError(
    `model family selector "${selector}" was refused before the task was sent: ${why}; ` +
      "a selector is never sent to the vendor or reduced to a bare id",
    accountScoped,
  );
}

/** Why no account could place `selector` at `preference`, judged before any
 * account or catalog read (its grammar, then its effort); null when placeable. */
export function familySelectorRefusal(
  selector: string,
  preference: string | null | undefined,
): string | null {
  return modelFamilySelectorKey(selector) === null
    ? "it names no family key"
    : familyEffortRefusal(preference);
}

/** Refuse a selector whose grammar or effort no account could place, before any catalog read. */
export function assertFamilyEffortPlaceable(
  selector: string,
  preference: string | null | undefined,
): void {
  const why = familySelectorRefusal(selector, preference);
  if (why) throw familyRefusal(selector, why);
}

/**
 * The listed member of `selector`'s family that `preference` places on the
 * shared preference order for the RUNNING account: the requested level when
 * listed, else the strongest listed level below it, else the weakest listed
 * (the same placement native ids get). A family that has kept only one level
 * still resolves to it, disclosed. Throws `ModelFamilyUnresolvedError` (before
 * any spawn) for: no effort, an unread or empty list, no member, colliding ids,
 * conflicting known metadata, or an effort the order cannot place.
 */
export function selectModelFamilyVariant(
  preference: string | null | undefined,
  selector: string,
  rows: readonly HarnessModel[],
  unavailable?: string,
): EffortVariantSelection {
  /** `account`: this account's read list lacks the family or holds it ambiguously. */
  function refuse(why: string, account = false): never {
    throw familyRefusal(selector, why, account);
  }
  const key = modelFamilySelectorKey(selector) ?? refuse("it names no family key");
  const unplaceable = familyEffortRefusal(preference);
  if (unplaceable) refuse(unplaceable);
  const requested = preference!.trim();
  const live = rows.filter((row) => row.origin !== "hint");
  if (live.length === 0) refuse(unavailable ?? "the account listed no models");
  const family =
    indexFamilies(live).get(key) ??
    refuse(`the running account lists no level variant of family "${key}"`, true);
  if (family.conflict)
    refuse(`family "${key}" is ambiguous on this account: ${family.conflict}`, true);
  const levels = levelsOf(family);
  const check = resolveEffort(requested, levels, { vendor: [], shared: EFFORT_PREFERENCE_ORDER });
  if (check.status !== "ok" || check.effort === null)
    refuse(
      `effort "${requested}" cannot be placed on family "${key}" (listed levels: ${levels.join(", ")})`,
    );
  const selected = family.members.get(check.effort)!.id;
  const receipt = effortReceipt(check, requested, "account_catalog", "--model");
  return {
    model: selected,
    effort: {
      ...receipt,
      reason:
        `family selector "${selector}" with effort "${requested}" selected the listed variant "${selected}" ` +
        `(listed levels: ${levels.join(", ")}; ranked by the shared preference order ${SHARED_ORDER_TEXT}, ` +
        "which claims no vendor support)",
    },
  };
}

/** Last guard before a carrier builds its `--model` argument; `contextSelectors`:
 * the carrier expands `context/` selectors, so one left unexpanded is refused too. */
export function assertSendableNativeModel(
  model: string | null | undefined,
  contextSelectors = false,
): void {
  if (isModelFamilySelector(model))
    throw new ModelFamilyUnresolvedError(
      `model family selector "${model}" reached the vendor command without a resolved listed member; nothing was spawned`,
    );
  if (contextSelectors && isModelContextSelector(model))
    throw new ModelSelectionRequiredError(
      `model context selector "${model}" reached the vendor command without its expansion; nothing was spawned`,
    );
}
