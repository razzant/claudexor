import { observedModelCatalogMatch } from "@claudexor/core";
import type { EffortResolution, HarnessModel, HarnessRunSpec } from "@claudexor/schema";
import type { ModelHandoff } from "./observed-model-telemetry.js";

/** Only live catalog identities establish whether different spellings differ. */
export function catalogModelsDiffer(
  first: string,
  second: string,
  rows: readonly HarnessModel[],
  profileId: string | null,
): boolean | null {
  if (first === second) return false;
  const liveIdentity = (name: string) => {
    const id = observedModelCatalogMatch(name, rows, profileId)?.id ?? name;
    const row = rows.find((item) => item.origin !== "hint" && item.id === id);
    return row ? row.resolved_model || row.id : undefined;
  };
  const a = liveIdentity(first);
  const b = liveIdentity(second);
  return a !== undefined && b !== undefined ? a !== b : null;
}

/**
 * What the engine hands ONE native try's adapter, decided from that spawn's own
 * catalog read. Only the engine's own override (`fallbackFrom`, a budget
 * downgrade or a configured fallback model) can be a model fallback; vendor
 * labels never are.
 *
 * Two spellings are the same model only when live rows resolve both to one id,
 * and different models only when live rows resolve both to different ids. A
 * spelling no live row explains (no catalog, a hint-only row, an unread list)
 * proves neither, so the fallback stays null instead of being declared from
 * the strings alone; the replaced id is still recorded, and the id sent stays
 * the try's `submitted`. A model-id effort carrier (`--model`, e.g. Cursor or
 * Antigravity) prepares `processing.submittedNative` in place of the hint: that
 * id is recorded beside the hint. The adapter may still refuse before it
 * launches its CLI, so neither id proves what a vendor received.
 */
export function engineModelHandoff(
  fallbackFrom: string | null | undefined,
  sent: Pick<HarnessRunSpec, "model_hint" | "processing" | "credential_profile">,
  rows: readonly HarnessModel[],
  effort: Pick<EffortResolution, "parameter"> | undefined,
): ModelHandoff {
  const submitted = sent.model_hint ?? null;
  const carried =
    effort?.parameter === "--model" ? (sent.processing?.submittedNative ?? null) : null;
  const native = carried !== null && carried !== submitted ? carried : null;
  if (fallbackFrom === undefined || submitted === null || fallbackFrom === submitted)
    return { submitted, native, modelFallback: false };
  return {
    submitted,
    native,
    modelFallback:
      fallbackFrom === null
        ? null
        : catalogModelsDiffer(
            fallbackFrom,
            submitted,
            rows,
            sent.credential_profile?.profile_id ?? null,
          ),
    fallbackFrom,
  };
}
