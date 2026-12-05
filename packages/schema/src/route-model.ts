import { z } from "zod/v3";

/** Separate from the deadline opt-in used by already released clients. */
export const CONTROL_ROUTE_RECEIPT_HEADER = "x-claudexor-route-receipt";

/** The engine-to-adapter handoff and stream observation belong to one native try. */
export const AttemptNativeModel = z.object({
  submitted: z.string().nullable(),
  observed: z.string().nullable(),
  model_fallback: z
    .boolean()
    .nullable()
    .optional()
    .describe(
      "Engine substitution on this handoff: true when the engine's own override sent a model the live catalog proves different, false when it sent none or a proven alias of the replaced model, null when the catalog explains neither spelling. Absence identifies older receipts without confirmed handoff.",
    ),
  fallback_from: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Model the engine's own override replaced on this handoff (null = the harness default); absent when the engine sent no override.",
    ),
  native: z
    .string()
    .optional()
    .describe(
      "Model id a model-id effort carrier prepared for this handoff in place of the hint (`submitted`); absent when it prepared no other id. The adapter may still refuse before launch, so it does not prove what the vendor received.",
    ),
});
export type AttemptNativeModel = z.infer<typeof AttemptNativeModel>;

/**
 * Run-level route evidence projected from telemetry (observed model per
 * attempt). `verified` is true only when an observed model was actually
 * reported by the harness stream — never inferred from the request.
 */
export const ControlRouteInfo = z
  .object({
    requestedHarness: z
      .string()
      .nullable()
      .optional()
      .describe("Harness explicitly named as primary or as the sole member of the request pool."),
    requestedModel: z
      .string()
      .nullable()
      .default(null)
      .describe(
        "Requested model for the named primary, or the deciding lane’s entry in a per-harness request map when there is no primary.",
      ),
    adapterHandoff: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        "Whether the deciding try reached the adapter; null when unrecorded. Not proof of vendor acceptance.",
      ),
    submittedModel: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Model hint passed to the adapter on the deciding physical try, or null when unavailable or unspecified.",
      ),
    submittedNativeModel: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Model id a model-id effort carrier prepared for the deciding handoff in place of `submittedModel`; null when none was prepared or recorded. The adapter may still refuse before launch, so only `observedModel` is evidence from the vendor stream.",
      ),
    harnessFallback: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        "Whether the deciding handoff followed a recorded harness change. A concurrent participant winning a race is not a change. Null without bound evidence.",
      ),
    fallbackFromHarness: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Immediately preceding harness that the deciding handoff replaced; null otherwise.",
      ),
    modelFallback: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        "Whether the engine's own override changed the model on the deciding adapter handoff: true when the live catalog proves a different model, false for no override or a proven alias, null when unrecorded or when the catalog explains neither spelling. Independent of the vendor-reported model.",
      ),
    fallbackFromModel: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Model the engine's override replaced on the deciding handoff, recorded whenever it sent one (proven or not); null for no override, a replaced harness default or an unrecorded handoff.",
      ),
    soleHarness: z
      .string()
      .nullable()
      .optional()
      .describe(
        "When the run left no deciding try, the one harness every recorded try used: a lineage fact, never a claim about the model that answered. Null otherwise.",
      ),
    observedModel: z
      .string()
      .nullable()
      .default(null)
      .describe("Model the harness stream actually reported."),
    harnessId: z
      .string()
      .nullable()
      .default(null)
      .describe(
        "Harness selected for the deciding attempt; adapterHandoff reports whether it was reached.",
      ),
    verified: z
      .boolean()
      .default(false)
      .describe(
        "True only when an observed model was actually reported by the harness stream — never inferred from the request.",
      ),
  })
  .describe("Run-level route evidence projected from telemetry (requested vs observed model).");
export type ControlRouteInfo = z.infer<typeof ControlRouteInfo>;

/** Older daemons could use the first observed attempt as the run route. Its
 * stream label is real but cannot identify the deciding try. Keep the request. */
export function readDecidingRoute(value: unknown): ControlRouteInfo | null {
  const route = ControlRouteInfo.safeParse(value).data;
  if (!route) return null;
  return route.adapterHandoff === undefined
    ? {
        requestedModel: route.requestedModel,
        harnessId: null,
        observedModel: null,
        verified: false,
      }
    : route;
}
