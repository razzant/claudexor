import { observedModelCatalogMatch } from "@claudexor/core";
import type {
  AttemptTelemetryRecord,
  HarnessEvent,
  HarnessModel,
  ObservedModelCatalogMatch,
} from "@claudexor/schema";

export interface ObservedModelTelemetry {
  /** Model identity the harness stream actually reported (route evidence). */
  observedModel: string | null;
  /** Catalog proof of the SAME event that set observedModel; dropped once a later
   * event names another model or another native try begins (beginNativeRetry). */
  observedModelCatalogMatch?: ObservedModelCatalogMatch | null;
  /** One native try's actual handoff; null until it reaches the adapter. */
  lastNativeModel?: AttemptTelemetryRecord["last_native_model"];
}

/** What the engine handed one native try's adapter (see engineModelHandoff). */
export interface ModelHandoff {
  /** The model hint passed to the adapter. */
  submitted: string | null;
  /** The id a model-id effort carrier prepared beside the hint; null when it prepared no other id. */
  native: string | null;
  /** true/false/null: proven different / no override or proven alias / unexplained. */
  modelFallback: boolean | null;
  /** Present only when the engine sent its own override: the model it replaced. */
  fallbackFrom?: string | null;
}

/** Record the adapter boundary, not a prepared spec, native start or vendor acceptance. */
export const modelHandoff =
  (t: ObservedModelTelemetry) =>
  (handoff: ModelHandoff): void => {
    t.lastNativeModel = {
      submitted: handoff.submitted,
      observed: null,
      model_fallback: handoff.modelFallback,
      ...(handoff.fallbackFrom !== undefined ? { fallback_from: handoff.fallbackFrom } : {}),
      ...(handoff.native !== null && handoff.native !== handoff.submitted
        ? { native: handoff.native }
        : {}),
    };
  };

/** First-wins route evidence. The proof is read only from the event that set
 * observedModel, so a later try's proof can never fill an earlier try's label.
 * A later event that names another model leaves that proof unsupported. */
export function observeObservedModel(t: ObservedModelTelemetry, ev: HarnessEvent): void {
  if (!ev.observed_model) return;
  if (t.lastNativeModel && t.lastNativeModel.observed === null) {
    t.lastNativeModel.observed = ev.observed_model;
  }
  if (t.observedModel) {
    if (ev.observed_model !== t.observedModel) t.observedModelCatalogMatch = null;
    return;
  }
  t.observedModel = ev.observed_model;
  const match = ev.observed_model_catalog_match;
  t.observedModelCatalogMatch = match?.label === ev.observed_model ? match : null;
}

/**
 * The gate is the only author of `observed_model_catalog_match`: it
 * resolves each disclosed model string against THIS spawn's catalog, and only
 * on events of the profile that catalog was read for. Whatever it did not
 * compute is stripped, so no stale or adapter-supplied proof travels on.
 */
export async function* stampObservedModelCatalogMatch(
  events: AsyncIterable<HarnessEvent>,
  catalog: readonly HarnessModel[],
  profileId: string | null,
): AsyncIterable<HarnessEvent> {
  for await (const event of events) {
    if (!event.observed_model && event.observed_model_catalog_match === undefined) {
      yield event;
      continue;
    }
    const match =
      event.observed_model && (event.credential_profile_id ?? null) === profileId
        ? observedModelCatalogMatch(event.observed_model, catalog, profileId)
        : null;
    const { observed_model_catalog_match: _stripped, ...rest } = event;
    yield match ? { ...rest, observed_model_catalog_match: match } : rest;
  }
}
