import type {
  ConformanceReport,
  HarnessEvent,
  HarnessManifest,
  HarnessRunSpec,
  ModelRoutingVariant,
  ProviderFamily,
  RawGitPatchEnvelope,
  RefusedModelVariant,
} from "@claudexor/schema";
import {
  ConformanceReport as ConformanceReportSchema,
  HarnessManifest as HarnessManifestSchema,
  RawGitPatchEnvelope as RawGitPatchEnvelopeSchema,
} from "@claudexor/schema";
import type { DoctorSpec, HarnessAdapter } from "@claudexor/core";
import {
  HarnessUnavailableError,
  abortSignalFromSpec,
  catalogRowFor,
  chosenModel,
  dispatchModelCatalog,
  missingRouteModel,
  parseUnifiedDiff,
} from "@claudexor/core";
import { CLAUDEXOR_VERSION, measureWork, nowIso, sha256 } from "@claudexor/util";
import { instanceApiKey, readCatalogWithKey, readRawApiCatalog, requestKeyFor } from "./catalog.js";
export {
  KEY_ALLOWANCE_SOURCE,
  instanceKeyCredentials,
  parseKeyAllowance,
  readKeyAllowance,
  type KeyCredential,
} from "./key-allowance.js";
import { parseChatCompletion } from "./parse.js";
import { nativeMediaPost } from "./media-post.js";
import {
  estimateMessageTokens,
  finalWindowRefusal,
  attachmentDisclosures,
  attachmentsNeedCatalog,
  carriesNativeMedia,
  patchIntent,
  rawApiAttachmentInputs,
  rawApiMessages,
  rawApiRequestCapacity,
  rawApiRequestExtras,
  rawContextDisclosure,
  unsupportedRawApiAttachment,
  type RawApiMediaWire,
} from "./request.js";
import { answeredFailure, httpFailure, thrownFailure, type PostStage } from "./post-failure.js";
export type { RawApiMediaWire } from "./request.js";

/** A stalled remote endpoint must not hang a run forever: from the POST to the
 * whole answer, uploads with native media included. */
const RAW_API_TIMEOUT_MS = 180_000;
const OPENAI_BASE_URL = "https://api.openai.com/v1";
// A remote endpoint reads no files, so no change review (INV-042): `plan`/`spec`
// stay for work that claims no project; run admission refuses a project (#137).
const RAW_API_ENABLED_INTENTS = ["implement", "plan", "spec", "synthesize", "explain"] as const;
const RAW_API_DISABLED_INTENTS = [
  "create_from_scratch",
  "repair",
  "review",
  "verify",
  "audit",
] as const;
const ALL_RAW_API_INTENTS = [...RAW_API_ENABLED_INTENTS, ...RAW_API_DISABLED_INTENTS] as const;

function buildPatchEnvelope(
  text: string,
  context: NonNullable<HarnessRunSpec["raw_context_packet"]>,
): RawGitPatchEnvelope {
  const proposal = JSON.parse(text) as unknown;
  if (
    !proposal ||
    typeof proposal !== "object" ||
    typeof (proposal as Record<string, unknown>)["patch"] !== "string"
  ) {
    throw new Error("patch proposal must contain one string patch field");
  }
  const patch = (proposal as { patch: string }).patch;
  const parsed = parseUnifiedDiff(patch);
  if (parsed.files.length === 0) throw new Error("patch proposal has no complete file record");
  const baseOids = new Map(context.readable_files.map((file) => [file.path, file.blob_oid]));
  const evidence = new Map<string, string | null>();
  for (const file of parsed.files) {
    if (file.oldPath) evidence.set(file.oldPath, baseOids.get(file.oldPath) ?? null);
    if (file.newPath && file.newPath !== file.oldPath) evidence.set(file.newPath, null);
  }
  return RawGitPatchEnvelopeSchema.parse({
    schema_version: 1,
    context_packet_hash: context.packet_hash,
    base_tree_sha: context.base_tree_sha,
    patch,
    patch_hash: sha256(patch),
    touched_paths: [...evidence].map(([path, expected_blob_oid]) => ({
      path,
      expected_blob_oid,
    })),
  });
}

export interface RawApiConfig {
  id?: string;
  providerFamily?: ProviderFamily;
  /**
   * Declared unit for this endpoint's provider-reported `usage.cost`;
   * absent leaves the extension untrusted.
   */
  providerUsageCostUnit?: "usd";
  baseUrl?: string;
  keyEnv?: string;
  /** The operator's model for this instance when a run and Settings name none. */
  defaultModel?: string;
  /** The variable that can make that choice: each instance reads only its own, the
   * default instance `CLAUDEXOR_RAWAPI_MODEL`. Nothing is chosen on its behalf (#395). */
  modelEnv?: string;
  /** Request-time routing suffixes this provider accepts on a listed id (#145);
   * declared by the registry instance, surfaced as `model_routing_variants`. */
  routingVariants?: readonly ModelRoutingVariant[];
  /** Suffixes this instance refuses on any id (#393): `model_refused_variants`. */
  refusedVariants?: readonly RefusedModelVariant[];
  /** Native video, audio and PDF input on this endpoint's own wire dialect.
   * Absent: images and the text types (`text/plain`, `text/markdown`,
   * `application/json`, read as UTF-8) only, the generic OpenAI-compatible
   * contract; any other file is refused before sending, never decoded as text. */
  mediaWire?: RawApiMediaWire;
}

/**
 * A raw-API harness backed by an OpenAI-compatible chat-completions endpoint.
 * Implementing calls receive a bounded context packet and return a typed Git
 * patch envelope; the orchestrator validates/materializes it in isolation.
 */
export function createRawApiAdapter(config: RawApiConfig = {}): HarnessAdapter {
  const id = config.id ?? "raw-api";
  const providerFamily = config.providerFamily ?? "openai";
  const providerUsageCostUnit = config.providerUsageCostUnit;
  const baseUrl = config.baseUrl ?? process.env.CLAUDEXOR_RAWAPI_BASE_URL ?? OPENAI_BASE_URL;
  const keyEnv =
    config.keyEnv ?? (process.env.CLAUDEXOR_RAWAPI_KEY ? "CLAUDEXOR_RAWAPI_KEY" : "OPENAI_API_KEY");
  const modelEnv = config.modelEnv ?? (id === "raw-api" ? "CLAUDEXOR_RAWAPI_MODEL" : undefined);
  const configuredModel = chosenModel(config.defaultModel);
  const envModel = modelEnv ? chosenModel(process.env[modelEnv]) : null;
  const instanceChoice = configuredModel
    ? { model: configuredModel, source: "the instance configuration" }
    : envModel && modelEnv
      ? { model: envModel, source: modelEnv }
      : null;
  const requestModel = (spec: HarnessRunSpec) =>
    chosenModel(spec.model_hint) ?? instanceChoice?.model ?? null;
  const routingVariants = config.routingVariants ?? [];
  const refusedVariants = config.refusedVariants ?? [];
  // A compatible URL or a provider-family label says nothing about its media
  // request shape. Enable the OpenAI wire only at its official endpoint.
  const mediaWire =
    config.mediaWire ?? (baseUrl.replace(/\/$/, "") === OPENAI_BASE_URL ? "openai" : undefined);
  const instance = { id, baseUrl, keyEnv };
  const apiKey = (env?: Record<string, string | null | undefined>) => instanceApiKey(instance, env);

  const adapter: HarnessAdapter = {
    id,
    modelRequirement: { instanceChoice, ...(modelEnv ? { env: modelEnv } : {}) },

    async discover(): Promise<HarnessManifest> {
      if (!apiKey()) {
        // QA-058: outward identity is the configured instance id (e.g.
        // "openrouter"), never the implementation-class name "raw-api" — which
        // is a DIFFERENT registered harness with its own key/secret slot.
        throw new HarnessUnavailableError(`${id} unavailable: set ${keyEnv}`);
      }
      return HarnessManifestSchema.parse({
        id,
        display_name: `Raw API (${providerFamily})`,
        kind: "remote_api",
        // A remote HTTP API has no CLI binary version; the endpoint contract
        // is the closest honest "version" (UIs render this field verbatim —
        // a model id here would read as a bogus harness version).
        version: `${providerFamily} chat-completions API`,
        adapter_version: CLAUDEXOR_VERSION,
        provider_family: providerFamily,
        capabilities: {
          plan: true,
          implement: true,
          implementation_transport: "git_patch_envelope",
          create_from_scratch: false,
          review: false,
          verify: false,
          synthesize: true,
          read_files: false,
          browser_tool: false,
          web_policy: "none",
          // D-16: the git-patch-envelope route carries no schema-constrained
          // final answer -> WorkReport unsupported (work_state stays unverified).
          work_report_transport: "unsupported",
          // The chat-completions request sends no `reasoning_effort` field
          // (body is {model, messages}, plus the media wire's PDF engine request)
          // -> effort is not a tunable surface.
          effort_levels: [],
          ...(routingVariants.length > 0 ? { model_routing_variants: [...routingVariants] } : {}),
          ...(refusedVariants.length > 0 ? { model_refused_variants: [...refusedVariants] } : {}),
        },
        capability_profile: {
          auth: {
            supported_sources: ["api_key_env"],
            preferred_source: "api_key_env",
            credential_transports: [
              { source: "api_key_env", kind: "http_header", relocatable_by: ["ENV"] },
            ],
          },
          access_control: {
            readonly_mechanism: "none",
            write_mechanism: "none",
            auxiliary_writable_roots: false,
          },
          isolation: { supported_containment: ["env_or_file_injection"] },
          attachment_inputs: rawApiAttachmentInputs(mediaWire),
        },
        auth_modes: ["api_key"],
        access_profiles_supported: ["readonly"],
      });
    },

    async doctor(spec: DoctorSpec): Promise<ConformanceReport> {
      const requestedSource = spec.authSource;
      if (requestedSource !== undefined && requestedSource !== "api_key_env") {
        return ConformanceReportSchema.parse({
          harness_id: id,
          status: "unavailable",
          checks: [
            {
              id: "auth_source",
              status: "fail",
              detail: `${id} does not support ${requestedSource}`,
            },
          ],
          enabled_intents: [],
          disabled_intents: ALL_RAW_API_INTENTS,
          reasons: [`${id} does not support auth source ${requestedSource}`],
          auth_sources: [
            {
              source: requestedSource,
              availability: "unavailable",
              verification: "not_run",
              detail: `${id} does not support ${requestedSource}`,
            },
          ],
        });
      }

      const keyAvailable = apiKey({ ...process.env, ...spec.env }) !== undefined;
      const readiness = {
        source: "api_key_env" as const,
        availability: keyAvailable ? ("available" as const) : ("unavailable" as const),
        verification: "not_run" as const,
        detail: keyAvailable
          ? "credential source is present; verification requires an isolated capability smoke"
          : `${keyEnv} is not configured`,
      };
      if (!keyAvailable) {
        return ConformanceReportSchema.parse({
          harness_id: id,
          status: "unavailable",
          checks: [{ id: "api_key", status: "fail", detail: `${keyEnv} not set` }],
          enabled_intents: [],
          disabled_intents: ALL_RAW_API_INTENTS,
          reasons: [`set ${keyEnv} to enable the ${id} harness`],
          auth_sources: [readiness],
        });
      }
      // A key STRING is source availability, not proven readiness: no isolated
      // smoke runs here (doctor must not spend paid API calls), so the honest
      // status is degraded-with-reason rather than ok-by-key-presence.
      return ConformanceReportSchema.parse({
        harness_id: id,
        status: "degraded",
        checks: [
          {
            id: "api_key",
            status: "pass",
            detail: "key available (unproven without isolated smoke)",
          },
          { id: "isolated_smoke", status: "skip", detail: "doctor does not spend paid API calls" },
          instanceChoice
            ? {
                id: "instance_model",
                status: "pass",
                detail: `model ${instanceChoice.model} from ${instanceChoice.source}`,
              }
            : {
                id: "instance_model",
                status: "skip",
                detail: `no instance model: a run or harness.${id}.default_model must name one`,
              },
        ],
        enabled_intents: RAW_API_ENABLED_INTENTS,
        disabled_intents: RAW_API_DISABLED_INTENTS,
        reasons: ["key present but route unproven (no isolated smoke)"],
        auth_sources: [readiness],
      });
    },

    // The typed catalog read (#393): the credential identity run() would use,
    // and a failed or partial read is never an (apparently complete) list.
    modelCatalog: (spec) => readRawApiCatalog(instance, spec),
    // Fail-soft display projection of the same read; consumers that decide
    // anything read `modelCatalog` through core's `readModelCatalog`.
    async models(spec) {
      const read = await readRawApiCatalog(instance, spec);
      return read.status === "listed" ? read.models : [];
    },

    rawRequestCapacity: (spec, catalog) => {
      const model = requestModel(spec);
      return model ? rawApiRequestCapacity(spec, model, routingVariants, catalog) : null;
    },

    async *run(spec: HarnessRunSpec): AsyncIterable<HarnessEvent> {
      // INV-135 strict profile routing: one resolution with the catalog read
      // (catalog.ts); other kinds, fenced refs and missing secrets refuse typed.
      // The key this spawn's dispatch read checked is the one sent.
      const profile = spec.credential_profile;
      const credential = requestKeyFor(instance, profile, spec.env, dispatchModelCatalog(spec));
      const stamp = () => ({ session_id: spec.session_id, ts: nowIso() });
      if ("refusal" in credential) {
        yield { type: "error", ...stamp(), error: credential.refusal };
        yield { type: "completed", ...stamp() };
        return;
      }
      const { key } = credential;
      const unsupported = unsupportedRawApiAttachment(spec, mediaWire, id);
      if (unsupported) {
        // Before any request: a class this wire cannot carry is never decoded,
        // described or replaced, and no other route or payer stands in.
        yield {
          type: "error",
          ...stamp(),
          error: unsupported,
          request_refusal: {
            kind: "native_attachment_unavailable",
            source: "raw_api",
            reason: "invalid_input",
          },
        };
        yield { type: "completed", ...stamp() };
        return;
      }
      const model = requestModel(spec);
      // The engine refuses a missing model first; a direct dispatch stops here too.
      if (!model) {
        yield {
          type: "error",
          session_id: spec.session_id,
          ts: nowIso(),
          error: missingRouteModel(adapter, null) ?? `${id} needs a model`,
        };
        yield { type: "completed", ...stamp() };
        return;
      }
      // The model is only REQUESTED here; the observed model comes from the response.
      yield {
        type: "started",
        session_id: spec.session_id,
        ts: nowIso(),
        credential_route: "managed_api_key",
        credential_source: "api_key_env",
        ...(profile ? { credential_profile_id: profile.profile_id } : {}),
        payload: { requested_model: model },
      };
      const packet = spec.raw_context_packet;
      if (patchIntent(spec) && !packet) {
        // Nothing can come back as a patch without its packet: not worth a request.
        yield {
          type: "error",
          session_id: spec.session_id,
          ts: nowIso(),
          error: `${id} ${spec.intent} requires a RawContextPacket`,
          refusal_code: "raw_patch_missing_evidence",
        };
        yield { type: "completed", ...stamp() };
        return;
      }
      // How far the POST got: a media request that began may have been billed (post-failure.ts).
      let posted: PostStage = "no";
      const media = carriesNativeMedia(spec, mediaWire);
      const specSignal = abortSignalFromSpec(spec);
      let timeoutSignal: AbortSignal | undefined;
      try {
        const messages = rawApiMessages(spec, mediaWire);
        const budget = packet?.budget;
        if (budget && patchIntent(spec)) {
          // #147 backstop: the packet was sized for this request; a request that
          // grew past that KNOWN window afterwards is refused before sending.
          const estimated = estimateMessageTokens(messages);
          const refusal = finalWindowRefusal(budget, model, estimated);
          if (refusal) {
            yield {
              type: "error",
              session_id: spec.session_id,
              ts: nowIso(),
              error: refusal,
              refusal_code: "raw_context_exceeds_window",
            };
            yield { type: "completed", ...stamp() };
            return;
          }
          const text = rawContextDisclosure(budget, model, estimated);
          // The same facts typed, so no consumer reads them from the sentence.
          const raw_context = { model, estimated_request_tokens: estimated, budget };
          yield { type: "status", session_id: spec.session_id, ts: nowIso(), text, raw_context };
        }
        if (attachmentsNeedCatalog(spec, mediaWire)) {
          // The dispatch gate's read of this key's catalog when it made one,
          // else one read with the key this request sends.
          const read = dispatchModelCatalog(spec) ?? (await readCatalogWithKey(instance, key));
          const row =
            read.status === "listed" ? catalogRowFor(model, read.models, routingVariants) : null;
          for (const status of attachmentDisclosures(spec, model, row, mediaWire))
            yield { type: "status", session_id: spec.session_id, ts: nowIso(), ...status };
        }
        posted = "serializing";
        const body = JSON.stringify({ model, messages, ...rawApiRequestExtras(spec, mediaWire) });
        const post = media ? nativeMediaPost(body) : { body, headers: undefined };
        timeoutSignal = AbortSignal.timeout(RAW_API_TIMEOUT_MS);
        const signal = specSignal ? AbortSignal.any([specSignal, timeoutSignal]) : timeoutSignal;
        if (media && signal.aborted) {
          yield {
            type: "status",
            session_id: spec.session_id,
            ts: nowIso(),
            text: "Native media upload cancelled before dispatch; no POST was sent.",
          };
          yield { type: "completed", ...stamp() };
          return;
        }
        posted = "sent";
        const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
          ...post,
          method: "POST",
          headers: {
            ...post.headers,
            "content-type": "application/json",
            authorization: `Bearer ${key}`,
          },
          signal,
        });
        posted = "answered";
        if (!res.ok) {
          const failure = await httpFailure(id, res, media, key);
          yield { type: "error", session_id: spec.session_id, ts: nowIso(), ...failure };
          yield { type: "completed", ...stamp() };
          return;
        }
        const json = await res.json();
        const parsed = measureWork("run.stream", () => parseChatCompletion(json), id);
        const { provider_cost: providerCost, ...tokenUsage } = parsed.usage;
        const usage = {
          ...tokenUsage,
          ...(providerUsageCostUnit === "usd" && providerCost !== undefined
            ? {
                cost_usd: providerCost,
                ...(spec.processing
                  ? {
                      cost_basis: {
                        kind: "cash" as const,
                        source: "raw_api_declared_provider_usage_usd",
                      },
                    }
                  : {}),
              }
            : {}),
        };
        const failed = answeredFailure(id, spec.session_id, nowIso(), parsed, media);
        if (failed) yield failed;
        else if (parsed.refusal !== null) {
          const reason = parsed.refusal.replaceAll(key, "[REDACTED]");
          // A refusal is the provider's answer: its words are the final message.
          yield {
            type: "message",
            session_id: spec.session_id,
            ts: nowIso(),
            text: reason,
            final: true,
          };
          // It is not a patch and never enters the patch parser as malformed proposal
          // JSON. Typed, it ends the attempt: no later round, retry or account repeats
          // the request or its upload, and the usage below is still read.
          if (patchIntent(spec))
            yield {
              type: "error",
              session_id: spec.session_id,
              ts: nowIso(),
              error: `${id}: the provider refused this ${spec.intent} request instead of answering it`,
              request_refusal: {
                kind: "provider_refused",
                source: "raw_api_answer",
                cause:
                  parsed.finish_reason === "content_filter" ? "content_filter" : "explicit_refusal",
              },
            };
        } else if (packet && patchIntent(spec)) {
          let patchEnvelope: RawGitPatchEnvelope | null = null;
          try {
            patchEnvelope = buildPatchEnvelope(parsed.text, packet);
          } catch {
            // A provider stop at its output limit is the typed truncation cause.
            const cut = parsed.finish_reason === "length";
            yield {
              type: "error",
              session_id: spec.session_id,
              ts: nowIso(),
              error: `${id} ${spec.intent} response was not a complete Git patch proposal JSON object${cut ? " (the provider stopped at its output limit: finish_reason length)" : ""}`,
              refusal_code: "raw_patch_truncated",
              ...(cut ? { payload: { finish_reason: "length" } } : {}),
            };
          }
          if (patchEnvelope) {
            // INV-146: secret-like content in the proposal is not a refusal;
            // the engine keeps and saves the exact bytes.
            yield {
              type: "patch_produced",
              session_id: spec.session_id,
              ts: nowIso(),
              patch_envelope: patchEnvelope,
            };
          }
        } else if (parsed.text) {
          yield { type: "message", session_id: spec.session_id, ts: nowIso(), text: parsed.text };
          // An answer cut at the provider's output limit stays an answer (#144)
          // and says so, typed in the payload, instead of reading as complete.
          if (parsed.finish_reason === "length")
            yield {
              type: "status",
              session_id: spec.session_id,
              ts: nowIso(),
              text: "the provider stopped this answer at its output limit (finish_reason length); it may be incomplete",
              payload: { finish_reason: "length" },
            };
        }
        yield {
          type: "usage",
          session_id: spec.session_id,
          ts: nowIso(),
          usage,
          observed_model: parsed.model ?? undefined,
        };
        yield {
          type: "completed",
          session_id: spec.session_id,
          ts: nowIso(),
          observed_model: parsed.model ?? undefined,
        };
      } catch (err) {
        yield {
          type: "error",
          session_id: spec.session_id,
          ts: nowIso(),
          ...thrownFailure(id, err, posted, media, {
            timedOut: timeoutSignal?.aborted === true,
            byCaller: specSignal?.aborted === true,
          }),
        };
        yield { type: "completed", ...stamp() };
      }
    },
  };
  const run = adapter.run;
  adapter.run = async function* (spec) {
    if (!spec.processing && spec.processing_preference)
      spec = {
        ...spec,
        processing: {
          requested: spec.processing_preference,
          submitted: null,
          submittedNative: null,
          observed: "unknown",
          observedNative: [],
          reason: "processing_control_unavailable; compatible_endpoint_preserved",
          source: id,
        },
        processing_cost_basis: { nativeMode: null, kind: "unknown", source: id },
      };
    // Preserve compatible endpoints without guessing flags from the provider-family label.
    for await (const event of run(spec)) {
      if (spec.processing) {
        event.processing = spec.processing;
        event.processing_cost_basis = spec.processing_cost_basis;
      }
      yield event;
    }
  };
  return adapter;
}
