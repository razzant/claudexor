import { HarnessProgramIdentity } from "./harness-program.js";
import { EffortResolution } from "./effort.js";
import { HarnessCapabilities } from "./harness.js";
import { AttachmentInputClass } from "./attachment.js";
import { AudioFormat } from "./audio-media.js";
import { z } from "zod/v3";
import { CostEvidence } from "./budget.js";
import { CostKnowledge } from "./auth.js";
import { Id, IsoTimestamp, NonBlankString } from "./primitives.js";
import { TokenUsage } from "./telemetry.js";
import { ControlProblem } from "./problem.js";
import { PromptCacheTtl } from "./prompt-cache.js";
import { ProcessingCapability, ProcessingPreference, ProcessingReceipt } from "./processing.js";

/** Decoded-byte MIME types the image facet accepts as edit references and
 * recognizes in a provider result. Sniffed from magic bytes, never trusted
 * from a declaration alone. */
export const ImageMime = z.enum(["image/png", "image/jpeg", "image/webp"]);
export type ImageMime = z.infer<typeof ImageMime>;

export const ImageGenerationCapability = z
  .object({
    models: z
      .array(NonBlankString)
      .describe(
        "Presence hint from the adapter's recorded client source, never a refusal list: another explicit id is forwarded unchanged.",
      ),
    modelsProvenance: NonBlankString.describe(
      "Where the presence hint comes from (a pinned upstream client constant, not a provider catalog).",
    ),
    inputMimes: z.array(ImageMime),
    maxInputImages: z.number().int().nonnegative().describe("0 means generation only."),
    maxInputImagesProvenance: NonBlankString.describe(
      "What the bound is: the upstream tool's own edit cap, not a proven provider maximum.",
    ),
    supportedOptions: z.array(z.enum(["size", "quality", "background", "n"])),
  })
  .strict()
  .describe(
    "Structural image facet declared by one model source; absent means no image operations.",
  );
export type ImageGenerationCapability = z.infer<typeof ImageGenerationCapability>;

/** An optional user or tool content block on the existing ModelCallRequest wire;
 * `format` names the recording's container (audio-media.ts). */
export const ModelAudioInput = z
  .object({
    type: z.literal("input_audio"),
    input_audio: z.object({ format: AudioFormat, data: z.string().min(1) }).strict(),
  })
  .strict();

/** The two inline PDF spellings supported by the Claude raw transport. */
export const ModelPdfInput = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("file"),
      file: z.object({ filename: z.string(), file_data: z.string().min(1) }).strict(),
    })
    .strict(),
  z
    .object({
      type: z.literal("input_file"),
      filename: z.string().optional(),
      file_data: z.string().min(1),
    })
    .strict(),
]);

export const ModelInputClass = AttachmentInputClass.extend({
  roles: z.array(z.enum(["user", "tool"])).min(1),
}).describe(
  "Inline content a raw model adapter verifies and forwards: decoded bytes per block (max_bytes), blocks of the class in the whole request including history (max_count), and the message roles that may carry them. Transport only, not a model or account entitlement.",
);
export type ModelInputClass = z.infer<typeof ModelInputClass>;

/** The query value that selects the image schema on the existing model-operation POST. */
export const MODEL_OPERATION_IMAGE_KIND = "image" as const;
export const ModelOperationRequestKind = z.literal(MODEL_OPERATION_IMAGE_KIND);
export type ModelOperationRequestKind = z.infer<typeof ModelOperationRequestKind>;

export const ModelPayloadRef = z
  .object({
    resourceId: Id,
    sha256: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    sizeBytes: z.number().int().nonnegative(),
  })
  .strict()
  .describe("Digest-bound model-purpose resource; never an Agent attachment.");
export type ModelPayloadRef = z.infer<typeof ModelPayloadRef>;

export const ModelAccountChoice = z
  .discriminatedUnion("mode", [
    z.object({ mode: z.literal("auto"), preferredProfileId: Id.optional() }).strict(),
    z.object({ mode: z.literal("pin"), profileId: Id }).strict(),
  ])
  .describe(
    "Auto text operations prefer preferredProfileId among unmarked accounts of the same catalog tier (listed before unlisted); a listed alternative, a mark or a recent refusal outranks it. History bound to that account keeps it first over a catalog miss only while it has neither a mark nor a recent refusal. Image operations order accounts by the pool alone. Pin never selects another account.",
  );
export type ModelAccountChoice = z.infer<typeof ModelAccountChoice>;

export const ModelRoute = z
  .object({
    source: Id,
    credentialProfileId: Id,
    accountFingerprint: z.string().nullable(),
    model: z.string().nullable(),
  })
  .strict()
  .describe("Selected route at dispatch; a result records the actually observed model, or null.");
export type ModelRoute = z.infer<typeof ModelRoute>;

export const ModelNativeContinuation = z
  .object({
    route: ModelRoute,
    format: NonBlankString,
    payload: z.unknown(),
  })
  .strict()
  .describe(
    "Opaque provider-native continuation bound to its account and model; its format distinguishes assistant content from live transport state.",
  );
export type ModelNativeContinuation = z.infer<typeof ModelNativeContinuation>;

export const ModelToolCall = z
  .object({
    id: Id,
    type: z.literal("function"),
    function: z.object({ name: NonBlankString, arguments: z.string() }).strict(),
  })
  .strict();
export type ModelToolCall = z.infer<typeof ModelToolCall>;

export const ModelMessage = z
  .object({
    role: z.enum(["system", "developer", "user", "assistant", "tool"]),
    content: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]).nullable(),
    name: z.string().optional(),
    tool_call_id: Id.optional(),
    tool_calls: z.array(ModelToolCall).optional(),
    nativeContinuation: ModelNativeContinuation.optional(),
  })
  .strict()
  .describe(
    "Caller-owned conversation message. Text, content blocks, and tool arguments are not redacted or rewritten. Claude refuses historical nativeContinuation as invalid_continuation. Codex requires matching source, account, profile and valid native state. For a different or undisclosed producing model it sends the turn's canonical content and tool calls instead, refusing if neither is available.",
  );
export type ModelMessage = z.infer<typeof ModelMessage>;

export const ModelTool = z
  .object({
    type: z.literal("function"),
    function: z
      .object({
        name: NonBlankString,
        description: z.string().optional(),
        parameters: z.record(z.string(), z.unknown()),
        strict: z.boolean().optional(),
      })
      .strict(),
  })
  .strict()
  .describe(
    "A caller-executed function; the model transport never executes it or rewrites its JSON schema.",
  );
export type ModelTool = z.infer<typeof ModelTool>;

export const ModelToolChoice = z.union([
  z.enum(["auto", "none", "required"]),
  z
    .object({ type: z.literal("function"), function: z.object({ name: NonBlankString }).strict() })
    .strict(),
]);
export type ModelToolChoice = z.infer<typeof ModelToolChoice>;

export const ModelCallOptions = z
  .object({
    reasoningEffort: NonBlankString.optional(),
    serviceTier: NonBlankString.optional(),
    processingPreference: ProcessingPreference.optional(),
    parallelToolCalls: z.boolean().optional(),
    cacheKey: NonBlankString.optional(),
    cachePrefixMessages: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "How many leading messages (the system and developer ones included) the caller will send again unchanged in its next step. A hint: a source that can puts one prompt-cache breakpoint where they end, and none where its installed client is not proven to forward one or caching is off. Never changes what the model reads.",
      ),
    cacheSystemMessages: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "How many of the leading system and developer messages, counted from the first, form the part of the system prompt that changes least. A hint: a source that supports it sends the leading ones after them as a second part, and each part ends in a prompt-cache breakpoint of its own. The source asks for no wider sharing of either part than of its other cache entries. The prompt stays whole when no leading message follows them, where the installed client is not proven to split, or when caching is off; a count above the number of messages is refused in every case. The model reads the same text with blank lines between the parts.",
      ),
    promptCacheTtl: PromptCacheTtl.optional().describe(
      "Requested lifetime of every prompt-cache entry this step writes; a native override in the daemon's environment that forces another one wins. Omitted with cachePrefixMessages, an inherited native lifetime applies, else 5m; omitted alone, the source's native default stands. In appliedOptions: the one lifetime the usage reported for this step's writes.",
    ),
    maxOutputTokens: z.number().int().positive().optional(),
    temperature: z.number().finite().optional(),
  })
  .strict()
  .describe(
    "Generation options only, not a caller's context/output reserve; reasoningEffort is an adaptive preference. Another explicit option the selected source cannot honor refuses before inference, with two exceptions. cacheKey: Codex submits it as its session and prompt-cache key, while Claude Code accepts it and does not apply it. cachePrefixMessages, cacheSystemMessages and promptCacheTtl: Codex supports none of them and refuses, while Claude Code takes them as hints. A breakpoint is added and the system prompt split only when its installed version is known to support that; an explicit promptCacheTtl is set in its environment on any version, an unknown one included, with no guarantee that it takes effect.",
  );
export type ModelCallOptions = z.infer<typeof ModelCallOptions>;

export const ModelInputRequirements = z
  .object({
    modalities: z
      .array(NonBlankString)
      .min(1)
      .describe(
        "Input kinds the requested model must declare in the selected account's catalog, each compared verbatim with its inputModalities.",
      ),
    accountFingerprint: NonBlankString.optional().describe(
      "Required with a pinned account and absent with Auto: the accountFingerprint the caller discovered for that profile. A different account answering for it fails auth_changed.",
    ),
  })
  .strict()
  .describe(
    "Client-requested proof before generation: a provider_http catalog read for this operation on the account actually selected must list the requested model once and declare every modality. Otherwise input_requirements_unmet with nothing sent; Auto passes over such accounts in its usual order. Absent keeps catalog absence advisory.",
  );
export type ModelInputRequirements = z.infer<typeof ModelInputRequirements>;

const FINGERPRINT_REQUIRED_MODE = "pin";

const ModelCallRequestObject = z
  .object({
    source: Id,
    model: NonBlankString,
    account: ModelAccountChoice,
    inputRequirements: ModelInputRequirements.optional(),
    retryOfOperationId: Id.optional().describe(
      "One host-owned capability retry of a failed auto operation with otherwise identical generation input. No engine re-dispatch; unavailable after daemon restart or four hours.",
    ),
    messages: z.array(ModelMessage).min(1),
    tools: z.array(ModelTool).default([]),
    toolChoice: ModelToolChoice.default("auto"),
    options: ModelCallOptions.default({}),
    nativeContinuation: ModelNativeContinuation.nullable()
      .optional()
      .describe(
        "Caller-owned live transport turn: omit for stateless compatibility, null to start empty. Separate from historical assistant continuations.",
      ),
  })
  .strict()
  .describe(
    "Request for one model generation, or for one Claude Code launch when the opt-in claude source serves it, stored only in a model-purpose payload outside the command journal.",
  );

/** Every parse keeps the cross-field account rule. A refinement wraps the object, so
 * its unchanged `shape` stays readable for TypeScript consumers of the earlier plain
 * object schema (`ModelCallRequest.shape.model`); it validates nothing by itself. */
export const ModelCallRequest = Object.assign(
  ModelCallRequestObject.superRefine((request, ctx) => {
    const fingerprint = request.inputRequirements?.accountFingerprint;
    if (
      request.inputRequirements &&
      (request.account.mode === FINGERPRINT_REQUIRED_MODE) !== (fingerprint !== undefined)
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["inputRequirements", "accountFingerprint"],
        message:
          request.account.mode === FINGERPRINT_REQUIRED_MODE
            ? "Required with a pinned account."
            : "Absent with Auto: the selected account is not known in advance.",
      });
  }),
  { shape: ModelCallRequestObject.shape },
);
export type ModelCallRequest = z.infer<typeof ModelCallRequest>;

/** Draft-07 projection of the refinement, which Zod's JSON generator omits. */
export const ModelCallRequestFingerprintCondition = {
  if: {
    required: ["inputRequirements"],
    properties: {
      account: { type: "object", properties: { mode: { const: FINGERPRINT_REQUIRED_MODE } } },
    },
  },
  then: { properties: { inputRequirements: { type: "object", required: ["accountFingerprint"] } } },
  else: {
    properties: {
      inputRequirements: { type: "object", not: { required: ["accountFingerprint"] } },
    },
  },
} as const;

export const ModelUsage = TokenUsage.extend({
  cache_write_tokens: z.number().int().nonnegative().nullable().default(null),
  reasoning_tokens: z.number().int().nonnegative().nullable().default(null),
}).describe(
  "Provider-reported counters for one operation. Claude Code's top-level usage may span several requests and omit auxiliary work listed only in modelUsage. Missing counters remain null.",
);
export type ModelUsage = z.infer<typeof ModelUsage>;

export const ModelCostEvidence = CostEvidence.extend({
  cashUsd: z.number().nonnegative().nullable().default(null),
  valuationUsd: z.number().nonnegative().nullable().default(null),
  valuationKnowledge: CostKnowledge.default("unknown"),
}).describe(
  "Incremental cash and token valuation are independent; subscription credentials alone never invent a cash receipt.",
);
export type ModelCostEvidence = z.infer<typeof ModelCostEvidence>;

export const ModelFailureEvidence = z
  .object({
    bodyBase64: z.string(),
    receivedBytes: z.number().int().nonnegative(),
    bodyComplete: z.boolean().describe("True only when the response reader observed EOF."),
    stage: NonBlankString,
    errors: z
      .array(
        z
          .object({
            name: z.string().nullable(),
            message: z.string(),
            stack: z.string().nullable(),
            code: z.union([z.string(), z.number()]).nullable(),
          })
          .strict(),
      )
      .describe(
        "Original exception followed by causes and AggregateError members in depth-first order; empty when none was thrown.",
      ),
    causeCycle: z.boolean(),
  })
  .strict()
  .describe(
    "Private failed-response evidence: every byte returned to the reader, never an unreceived suffix. Retained only inside the model result resource when requested.",
  );
export type ModelFailureEvidence = z.infer<typeof ModelFailureEvidence>;

export const ModelRoutingEvidence = z
  .object({
    selectionReason: z.enum([
      "listed",
      "unlisted_fallback",
      "marked_fallback",
      "preferred",
      "pinned",
      "probe",
    ]),
    retryOfOperationId: Id.optional(),
    differentialOutcome: z
      .enum(["provisional", "confirmed", "equivalent_refusal", "inconclusive"])
      .optional(),
    poolEvents: z.array(
      z.object({ type: z.string(), payload: z.record(z.string(), z.unknown()) }).strict(),
    ),
  })
  .strict();
export type ModelRoutingEvidence = z.infer<typeof ModelRoutingEvidence>;

export const ModelCallResult = z
  .object({
    routing: ModelRoutingEvidence.optional(),
    outcome: z.enum(["completed", "incomplete", "failed", "unknown"]),
    message: ModelMessage.nullable(),
    route: ModelRoute,
    modelMismatch: z
      .object({ requested: z.string(), observed: z.string() })
      .strict()
      .nullable()
      .optional()
      .describe(
        "Requested-vs-observed model mismatch on a completed or incomplete terminal response; null or absent when they match or either side is unknown. The outcome is unchanged.",
      ),
    modelLimits: z
      .object({
        model: NonBlankString.describe("The model row these numbers stand on, as reported."),
        contextWindow: z.number().int().positive().nullable(),
        maxOutputTokens: z.number().int().positive().nullable(),
        firstInputTokens: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Input tokens, cache reads and writes included, that the provider counted for the first response of this launch: the size of the prompt this request became. usage.input_tokens is the launch total and may add internal corrections. Neither a billing total nor a count of requests. Absent unless the stream proves that nothing came before that response and its responses add up to that total.",
          ),
      })
      .strict()
      .optional()
      .describe(
        "Only in a result whose operation was created with includeModelLimits=true. Context window and output limit in tokens that Claude Code states for the answering model in this result; the installed CLI's own number for that login, not a provider measurement. Absent when the result names none, as every request refused before generating, and for sources that report none.",
      ),
    usage: ModelUsage,
    cost: ModelCostEvidence,
    appliedOptions: ModelCallOptions,
    effortResolution: EffortResolution.optional().describe(
      "Prepared and observed effort evidence; model operations retain it only when creation requests captureEffortEvidence=true. Legacy results omit it before immutable publication.",
    ),
    processing: ProcessingReceipt.optional(),
    problem: ControlProblem.nullable(),
    failureEvidence: ModelFailureEvidence.optional(),
    nativeContinuation: ModelNativeContinuation.nullable()
      .optional()
      .describe(
        "Live transport continuation, present only when the request opted in; preserve independently of response body success.",
      ),
  })
  .strict()
  .describe(
    "One provider outcome; completed means a terminal response, never an EOF or a partial tool argument.",
  );
export type ModelCallResult = z.infer<typeof ModelCallResult>;

export const ModelCatalogEntry = z
  .object({
    id: NonBlankString,
    label: z.string().nullable(),
    isDefault: z.boolean(),
    contextWindow: z.number().int().positive().nullable(),
    maxContextWindow: z.number().int().positive().nullable(),
    maxOutputTokens: z.number().int().positive().nullable(),
    limitsObservation: z
      .object({ model: NonBlankString, observedAt: IsoTimestamp })
      .strict()
      .optional()
      .describe(
        "Present when contextWindow and maxOutputTokens are not from this catalog read but repeat the modelLimits of this login's last result for the same exact model, stated for `model` at observedAt. Only with includeModelLimits=true on the catalog read; without it those numbers are null and this key is absent.",
      ),
    inputModalities: z
      .array(z.string())
      .describe(
        "Input kinds the provider declared, verbatim and open-vocabulary. A missing, empty or partly invalid list is unknown, not none. Used for admission only when the caller explicitly requires proof with inputRequirements. It does not prove the model understood content.",
      ),
    reasoningEfforts: z.array(z.string()),
    reasoningEffortPreferenceOrder: z
      .array(NonBlankString)
      .optional()
      .describe(
        "Internal vendor order for preference adaptation when it includes choices the raw transport cannot submit. Not accepted values; projected out of both public catalog views.",
      ),
    reasoningEffortsVerified: z
      .boolean()
      .optional()
      .describe(
        "Whether the provider supplied a fully parsed effort array, including a known empty array. Missing on historical catalogs means unverified.",
      ),
    defaultReasoningEffort: z.string().nullable(),
    supportedOptions: z.array(z.string()),
    processing: ProcessingCapability.optional(),
  })
  .strict()
  .describe(
    "Model metadata from the selected raw transport; CLI compaction and usable-window policies are not capacity.",
  );
export type ModelCatalogEntry = z.infer<typeof ModelCatalogEntry>;

export const ControlModelSourcesResponse = z
  .object({
    sources: z.array(
      z
        .object({
          id: Id,
          label: NonBlankString,
          credentialHarness: Id,
        })
        .strict(),
    ),
  })
  .strict()
  .describe("Available raw model transports, distinct from agent harness inventory.");
export type ControlModelSourcesResponse = z.infer<typeof ControlModelSourcesResponse>;

export const ControlModelSourcesAccountsResponse = z
  .object({
    sources: z.array(
      ControlModelSourcesResponse.shape.sources.element.extend({
        processingPreferences: z.array(ProcessingPreference),
        accountCatalog: z.literal(true),
        inputClasses: z
          .array(ModelInputClass)
          .optional()
          .describe(
            "Only with includeInputClasses=true, on every source: the inline input classes its raw model adapter declares, empty when it declares none.",
          ),
        imageGeneration: ImageGenerationCapability.optional().describe(
          "Add-only: present when this source declares image generation/edit operations.",
        ),
      }),
    ),
  })
  .strict();
export type ControlModelSourcesAccountsResponse = z.infer<
  typeof ControlModelSourcesAccountsResponse
>;
export const ControlModelSourcesQueryResponse = z.union([
  ControlModelSourcesResponse,
  ControlModelSourcesAccountsResponse,
]);
export type ControlModelSourcesQueryResponse = z.infer<typeof ControlModelSourcesQueryResponse>;

export const ControlModelCatalogResponse = z
  .object({
    sourceProgram: HarnessProgramIdentity.nullable().default(null),
    source: Id,
    credentialProfileId: Id,
    accountFingerprint: z.string().nullable(),
    capabilityFingerprint: z
      .string()
      .optional()
      .describe(
        "Opaque capability identity including plan when available; an invalidation token, never cached admission.",
      ),
    observedAt: IsoTimestamp.describe(
      "Original catalog observation time; cached reuse never advances it.",
    ),
    provenance: NonBlankString.describe(
      "provider_http means the catalog body was read and validated from a successful upstream HTTP response at observedAt. Other values do not certify provider contact.",
    ),
    /** The backend may vary discovery by this declared client version;
     * absence is not proof of a minimum-version or entitlement refusal.
     * Null when the source declares none (a CLI-served source such as
     * Claude Code) and for catalogs handed over by an older engine. */
    clientVersion: NonBlankString.nullable()
      .default(null)
      .describe(
        "Client version the transport declared when it read this catalog; server discovery may vary with it. Null is valid when the source declares none, as for a CLI-served source such as Claude Code, and for catalogs from an older engine.",
      ),
    clientVersionSource: z
      .enum(["verified_transport", "installed_cli"])
      .nullable()
      .default(null)
      .describe(
        "Where the declared client version came from: verified_transport (the version this Claudexor release verified its HTTP transport against) or installed_cli (a newer installed Codex CLI raised it). Null when no version was declared.",
      ),
    admission: z
      .object({
        requestedModel: NonBlankString,
        inventoryAbsence: HarnessCapabilities.shape.model_inventory_absence.unwrap(),
      })
      .strict()
      .optional()
      .describe(
        "Negotiated selected-account admission for this exact model, after auth and model-scoped quota checks. A valid catalog miss may be advisory; no generation or entitlement is proved.",
      ),
    models: z.array(ModelCatalogEntry),
  })
  .strict()
  .describe(
    "Exact-profile model discovery, not a global CLI alias list or an inference entitlement guarantee.",
  );
export type ControlModelCatalogResponse = z.infer<typeof ControlModelCatalogResponse>;

export const AccountCatalogAvailability = z
  .object({
    credentialProfileId: Id,
    availability: z.enum(["available", "unavailable", "unknown"]),
    problem: ControlProblem.nullable(),
  })
  .strict()
  .describe(
    "Current account evidence for display; this does not certify fresh execution admission.",
  );
export type AccountCatalogAvailability = z.infer<typeof AccountCatalogAvailability>;

export const ControlModelAccountCatalogResponse = z
  .object({
    source: Id,
    accounts: z.array(
      AccountCatalogAvailability.extend({ catalog: ControlModelCatalogResponse.nullable() }),
    ),
    partial: z.boolean(),
  })
  .strict()
  .describe(
    "All enabled managed model accounts, or one strict pin, retaining independent catalogs and failures. A missing catalog makes partial true.",
  );
export type ControlModelAccountCatalogResponse = z.infer<typeof ControlModelAccountCatalogResponse>;
export const ControlModelCatalogQueryResponse = z.union([
  ControlModelCatalogResponse,
  ControlModelAccountCatalogResponse,
]);
export type ControlModelCatalogQueryResponse = z.infer<typeof ControlModelCatalogQueryResponse>;
