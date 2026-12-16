import { HarnessProgramIdentity } from "./harness-program.js";
import { z } from "zod/v3";
import { Id, IsoTimestamp, NonBlankString } from "./primitives.js";
import { HarnessModel, ModelRoutingVariants } from "./harness-model.js";
import { HarnessModelFamily } from "./model-family.js";
import { HarnessModelContext } from "./model-context.js";
import { AccountCatalogAvailability } from "./model-operation.js";
import { ControlProblem } from "./problem.js";

/**
 * Models enumerable for one harness. `source` is honest about provenance:
 * "api" when the adapter implemented a real enumeration (raw-api / OpenAI
 * `GET /v1/models`), "manifest" when the list is the manifest's known-good
 * hint set, "none" when the harness has no model truth source at all (the
 * list is then empty and explicit models are refused under strict model-truth validation).
 */
export const ControlHarnessModelsResponse = z
  .object({
    harnessId: z.string().describe("Harness the models belong to."),
    sourceProgram: HarnessProgramIdentity.nullable().default(null),
    models: z
      .array(HarnessModel)
      .default([])
      .describe("Enumerable models; empty when the harness has no model truth source."),
    source: z
      .enum(["api", "manifest", "none"])
      .describe(
        "Provenance of the list: api (a live vendor enumeration), manifest (the manifest's known-good hint set), or none (no model truth source; explicit models are refused).",
      ),
    /** Freshness note for manifest-sourced lists: the vendor CLI version the
     * known-model hints were last verified against (null for api/none). */
    verifiedAgainst: z
      .string()
      .nullable()
      .default(null)
      .describe(
        "Vendor CLI version the manifest hints were last verified against; null for api/none sources.",
      ),
    problem: ControlProblem.optional().describe(
      "Present only when the live catalog read failed (code model_catalog_unavailable; context.cause names no_credential, auth_rejected, http_status, network, timeout, malformed or incomplete): models is then empty and is NOT an empty catalog.",
    ),
    routingVariants: ModelRoutingVariants.optional().describe(
      "The harness's declared request-time routing suffixes, so a surface finds the listed row of a variant id (#146); omitted when none are declared.",
    ),
  })
  .describe("Models enumerable for one harness, with honest provenance.");
export type ControlHarnessModelsResponse = z.infer<typeof ControlHarnessModelsResponse>;

// An account row reports a failed read on its availability row, never inside a catalog.
export const ControlHarnessAccountCatalog = ControlHarnessModelsResponse.omit({
  problem: true,
  routingVariants: true,
})
  .extend({
    credentialProfileId: Id,
    observedAt: IsoTimestamp.nullable().describe(
      "Original account catalog observation, or null for manifest hints whose observation time is unknown.",
    ),
    provenance: NonBlankString,
    modelFamilies: z
      .array(HarnessModelFamily)
      .optional()
      .describe(
        "Effort families this account's LIVE list offers, published only when the request opts in with `includeModelFamilies=true` (view=accounts), and only by a harness whose effort rides the model id (Cursor, Antigravity) and supports `family/<key>` selectors; omitted otherwise, by other harnesses, by manifest-hint rows and by engines that predate selectors. Present (even empty) = the engine resolves `family/<key>` for this account.",
      ),
    modelContexts: z
      .array(HarnessModelContext)
      .optional()
      .describe(
        "Context-window requests (`context/<context>/<level id>`) this account's live list and its vendor's parameter definitions allow, published only when the request opts in with `includeModelContexts=true` (view=accounts) and only by a harness that expands such selectors (Cursor). Omitted = not read (another harness, a hint-only or failed read, a vendor answer that proves nothing); present and empty = read, nothing offered. Never rows of `models` and never families.",
      ),
  })
  .strict();
export type ControlHarnessAccountCatalog = z.infer<typeof ControlHarnessAccountCatalog>;
export const ControlHarnessAccountModelsResponse = z
  .object({
    harnessId: Id,
    accounts: z.array(
      AccountCatalogAvailability.extend({ catalog: ControlHarnessAccountCatalog.nullable() }),
    ),
    partial: z.boolean(),
  })
  .strict();
export type ControlHarnessAccountModelsResponse = z.infer<
  typeof ControlHarnessAccountModelsResponse
>;
export const ControlHarnessModelsQueryResponse = z.union([
  ControlHarnessModelsResponse.strict(),
  ControlHarnessAccountModelsResponse,
]);
export type ControlHarnessModelsQueryResponse = z.infer<typeof ControlHarnessModelsQueryResponse>;
