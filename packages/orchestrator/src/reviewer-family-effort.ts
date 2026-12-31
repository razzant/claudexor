import {
  ModelFamilyUnresolvedError,
  ModelSelectionRequiredError,
  familySelectorRefusal,
  modelContextRefusal,
  supportsModelContextSelectors,
  supportsModelFamilySelectors,
  type HarnessAdapter,
} from "@claudexor/core";
import { isModelContextSelector, isModelFamilySelector, type EffortHint } from "@claudexor/schema";
import { fullWeeklyHold, poolRefusalRows } from "./credential-cooldown.js";

/**
 * A `family/<key>` reviewer's level: its own effort first, then the run's
 * (`runEffortFor`), then the harness setting. A selector its grammar refuses
 * (`family/`, `family/a b`) or an unplaceable level is a `refusal`; null = placeable on
 * some account (the reviewer's own dispatch still resolves it on the account
 * that runs). A `context/` selector on an adapter that expands it carries its
 * own level: a malformed one, or the reviewer's own effort naming another
 * level, is a `refusal` too, before any account, doctor or catalog read. A
 * native id (or a harness without selectors) returns its own effort unchanged.
 */
export function reviewerFamilyEffort(
  deps: {
    runEffortFor?: (harnessId: string) => string | null | undefined;
    harnessSettings: Record<string, { effort?: string | null } | undefined>;
  },
  adapter: HarnessAdapter,
  harnessId: string,
  requestedModel: string | null,
  own: EffortHint | null,
): { family: boolean; effort: EffortHint | null; refusal: string | null } {
  if (supportsModelContextSelectors(adapter) && isModelContextSelector(requestedModel))
    return { family: false, effort: own, refusal: modelContextRefusal(requestedModel, own) };
  if (!supportsModelFamilySelectors(adapter) || !isModelFamilySelector(requestedModel))
    return { family: false, effort: own, refusal: null };
  const effort =
    own ?? deps.runEffortFor?.(harnessId) ?? deps.harnessSettings[harnessId]?.effort ?? null;
  // The selector's own grammar first, then its level: both are refused before
  // any account, doctor or catalog read (the same owner as the spawn gate).
  return { family: true, effort, refusal: familySelectorRefusal(requestedModel, effort) };
}

/** A reviewer `refusal` from `reviewerFamilyEffort`, typed by its selector: a
 * family's own class, else a plain selection refusal (`model_selection_required`). */
export function reviewerSelectorRefusal(
  harnessId: string,
  requestedModel: string | null,
  family: boolean,
  why: string,
): ModelSelectionRequiredError {
  return family
    ? reviewerFamilyRefusal(harnessId, requestedModel, null, why)
    : new ModelSelectionRequiredError(
        `reviewer harness '${harnessId}' refused requested model '${requestedModel}': ${why}`,
      );
}

/** The typed selection refusal of a family reviewer on the account whose own
 * read decided it (never a list of ids or a `claudexor models` hint). */
export function reviewerFamilyRefusal(
  harnessId: string,
  requestedModel: string | null,
  profile: { profile_id: string } | null,
  why: string | null,
): ModelFamilyUnresolvedError {
  const on = profile ? ` on account '${profile.profile_id}'` : "";
  return new ModelFamilyUnresolvedError(
    `reviewer harness '${harnessId}' refused requested model '${requestedModel}'${on}: ${why}`,
  );
}

/**
 * Return the last catalog refusal only when catalog absence explains the
 * whole choice. A full weekly reserve keeps an account out of discovery
 * without adding a quota or sign-in cause to the pool verdict.
 */
export function catalogExhaustion(
  error: unknown,
  harnessId: string,
  requestedModel: string | null,
  excluded: ReadonlyMap<string, string | null>,
): unknown {
  const pool = error as { code?: unknown; problem?: { context?: { poolCauses?: unknown[] } } };
  const last = [...excluded].at(-1);
  if (!last || pool?.code !== "credential_pool_exhausted") return error;
  if (pool.problem?.context?.poolCauses?.length !== 0) return error;
  if (poolRefusalRows(error)?.some((row) => row.rejected === fullWeeklyHold.rejected)) return error;
  return reviewerFamilyRefusal(harnessId, requestedModel, { profile_id: last[0] }, last[1]);
}
