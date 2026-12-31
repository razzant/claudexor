import { loadConfigCached } from "@claudexor/config";
import { ModelOperations, ModelCapabilityLedger } from "@claudexor/daemon";
import { createClaudeModelAdapter } from "@claudexor/harness-claude";
import { createCodexModelAdapter } from "@claudexor/harness-codex";
import { loginGenerationChanged, type AccountPoolCause } from "@claudexor/orchestrator";
import {
  ControlModelCatalogResponse,
  ControlModelAccountCatalogResponse,
  type CreditApproval,
  type ImageCallRequest,
  type ModelAccountChoice,
  type ModelInputRequirements,
  type ModelRoute,
  type ModelRoutingEvidence,
} from "@claudexor/schema";
import {
  noProjectRepoRoot,
  redactSecrets,
  measureModelPreparation,
  measureModelPreparationSync,
} from "@claudexor/util";
import { accountsMigrationGate } from "./accounts-unified-migration.js";
import { buildRegistry } from "./registry.js";
import { afterRetention, type RetentionRunner } from "./retention-lifetime.js";
import { catalogProfiles, enumerateAccountCatalogs } from "./account-catalog.js";
import {
  bindModelAccountEvidence,
  bindModelCreditDepletion,
  withImageAccountEvidence,
} from "./model-account-evidence.js";
import { modelOperationControlServices } from "./model-operation-control.js";
import {
  capableAlternative,
  selectModelCatalog,
  type ModelCatalogSelection,
} from "./model-catalog-selection.js";
import {
  contentRefusalOutcome,
  historyBoundTo,
  modelCapabilityOutcome,
  withModelMismatch,
} from "./model-capability-outcome.js";
import { createModelAccountAdmission } from "./model-account-admission.js";
import { modelCreditFor, modelCreditGate } from "./model-credit-admission.js";
import { ModelLoginReadiness } from "./model-login-readiness.js";
import { creditApprovalForClient } from "./credit-admission.js";
import { modelCredentialRead } from "./model-credential-read.js";
import { catalogChanged, modelError } from "./model-service-refusals.js";
import {
  otherCleanAccountsAvailable,
  recordModelAttemptEvidence,
  seedProfileFingerprints,
} from "./model-clean-sibling.js";
import type { Dependencies, ModelSource } from "./model-service-dependencies.js";

const SOURCE_ON = new Set(["on", "1", "true", "yes"]);

/** The raw model transports a host offers when the caller names none: Codex,
 * and Claude Code only when the operator turned it on with
 * `CLAUDEXOR_CLAUDE_MODEL_SOURCE=on`. That source launches the user's own
 * Claude Code once per model step, and the CLI may repeat its request inside
 * that launch. It submits no processing preference. */
export function defaultModelSources(env: NodeJS.ProcessEnv = process.env): ModelSource[] {
  const sources: ModelSource[] = [
    { adapter: createCodexModelAdapter(), label: "Codex", credentialHarness: "codex" },
  ];
  if (SOURCE_ON.has(env["CLAUDEXOR_CLAUDE_MODEL_SOURCE"]?.trim().toLowerCase() ?? ""))
    sources.push({
      adapter: createClaudeModelAdapter(),
      label: "Claude",
      credentialHarness: "claude",
      processingPreferences: [],
    });
  return sources;
}

/** Model transport composition shares account, quota, command, and retention owners
 * with Agents. It never starts an Agent Run or creates another routing ledger. */
export function createModelServices(deps: Dependencies) {
  const sources = deps.sources ?? defaultModelSources();
  const registry = deps.registry ?? buildRegistry({ includeFakes: false });
  const config = deps.config ?? (() => loadConfigCached(noProjectRepoRoot()).global);
  const { unusable, observations } = deps;
  const capabilities = deps.capabilities ?? new ModelCapabilityLedger(unusable.credentials);
  const lifetime = new AbortController();
  const readiness = new ModelLoginReadiness(capabilities.credentials);
  const { admitAccount, recheck, pickAccount, admissionEvidence } = createModelAccountAdmission({
    deps,
    capabilities,
    config,
    registry,
    readiness,
  });
  /** The picked account's live facts for the caller's selector and, when the
   * selected read resolved it, for that exact model too: a `default` that is
   * Opus meets a weekly Opus window. An unresolved selector names no model;
   * requests, routes and marks keep the caller's selector. */
  const judgeModel = async (
    source: ModelSource,
    admitted: Parameters<typeof recheck>[0],
    model: string | null,
    catalogRead: object | undefined,
    profileId: string,
    credit: Parameters<typeof recheck>[4],
  ) => {
    const asked = await recheck(admitted, model, "text", profileId, credit);
    const exact =
      model !== null && catalogRead ? source.adapter.resolvedModel?.(catalogRead, model) : null;
    if (asked.refusal || !exact || exact === model) return asked;
    const resolved = await recheck(admitted, exact, "text", profileId, credit);
    return resolved.refusal ? resolved : asked;
  };
  const readSignal = (signal?: AbortSignal) =>
    signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  const getSource = (id: string): ModelSource => {
    const source = sources.find((entry) => entry.adapter.id === id);
    if (!source) throw modelError("model_source_unavailable", "No such model source", 404);
    const migration = (deps.migrationGate ?? accountsMigrationGate)(source.credentialHarness);
    if (migration) throw modelError("accounts_migration_incomplete", migration.reason, 503);
    return source;
  };

  const resolve = async (
    source: ModelSource,
    account: ModelAccountChoice,
    model: string | null,
    signal: AbortSignal,
    options: {
      reuseCatalog?: boolean;
      inputRequirements?: ModelInputRequirements;
      excluded?: Set<string>;
      excludedFingerprint?: string | null;
      requireBoundFallbackOnOutage?: boolean;
      reserve?: Parameters<typeof selectModelCatalog>[0]["reserve"];
      correlatedRetry?: boolean;
      unmarkedOnly?: boolean;
      seen?: Array<ModelCatalogSelection["binding"]>;
      poolEvents?: ModelRoutingEvidence["poolEvents"];
      boundHistory?: (profileId: string, fingerprint: string | null) => boolean;
      /** Per-request credit consent; absent keeps every ordinary refusal. */
      creditApproval?: CreditApproval;
    } = {},
  ) => {
    signal = readSignal(signal);
    return measureModelPreparation("selection", async () => {
      const admitted = await measureModelPreparation("admission", () =>
        admitAccount(source, account, model, signal),
      );
      const creditFor = modelCreditFor(
        options.creditApproval,
        deps.quota,
        config,
        account.mode === "pin" ? account : null,
      );
      if (account.mode === "auto")
        seedProfileFingerprints(observations, admitted.profiles, source.credentialHarness);
      const admissionCauses = new Set<AccountPoolCause>();
      const selection = await selectModelCatalog({
        adapter: source.adapter,
        harnessId: source.credentialHarness,
        account,
        model,
        signal,
        capabilities,
        unusable,
        quota: deps.quota,
        warn: deps.warn,
        observations: () => observations.live(),
        fingerprints: () => observations.fingerprintsFor(source.credentialHarness),
        onFingerprint: (profileId, fp, generation) =>
          observations.noteFingerprint(source.credentialHarness, profileId, fp, generation),
        allowCredits: creditFor !== undefined,
        recheck: (profile, useCredits, catalogRead) =>
          judgeModel(
            source,
            admitted,
            model,
            catalogRead,
            profile.profile_id,
            useCredits ? creditFor : undefined,
          ),
        ...options,
        admissionCauses,
        pick: (excluded, catalogRefusals, useCredits) =>
          pickAccount({
            account,
            model,
            admitted,
            excluded,
            catalogRefusals,
            requestKind: "text",
            poolEvents: options.poolEvents,
            admissionCauses,
            creditAdmission: useCredits ? creditFor : undefined,
          }),
      });
      return { ...selection, admitted, creditFor };
    });
  };

  /** Images share readiness, quota and credential generations, with explicit
   * request-kind scope and no text catalog membership requirement. */
  const resolveImage = async (request: ImageCallRequest, signal: AbortSignal) => {
    signal = readSignal(signal);
    const source = getSource(request.source);
    const image = source.adapter.image;
    if (!image)
      throw modelError(
        "model_source_unavailable",
        "This model source declares no image operations",
        404,
      );
    const admitted = await admitAccount(source, request.account, request.model, signal);
    const { profile } = await pickAccount({
      account: request.account,
      model: request.model,
      admitted,
      excluded: new Set(),
      catalogRefusals: new Map(),
      requestKind: "image",
    });
    const epoch = () =>
      unusable.credentials.bindingGeneration(admitted.harnessId, profile.profile_id);
    let selected = epoch();
    return {
      profile,
      async checkDispatch(route: ModelRoute) {
        const { refusal } = await recheck(admitted, request.model, "image", profile.profile_id);
        if (refusal) throw refusal;
        const current = epoch();
        if (!Number.isFinite(selected) && Number.isFinite(current)) selected = current;
        if (
          route.source !== request.source ||
          route.credentialProfileId !== profile.profile_id ||
          loginGenerationChanged(selected, current)
        )
          throw modelError("auth_changed", "The selected image account changed before dispatch.");
      },
      adapter: {
        ...source.adapter,
        image: withImageAccountEvidence(image, {
          sourceId: source.adapter.id,
          harnessId: source.credentialHarness,
          profileId: profile.profile_id,
          unusable,
          quota: deps.quota,
          warn: deps.warn,
        }),
      },
    };
  };

  const operations = new ModelOperations({
    commands: deps.commands,
    resourceQueries: deps.resourceQueries,
    resources: deps.resources,
    warn: deps.warn,
    enqueue: ({ request, ...options }) => deps.client.enqueue(request, options),
    cancel: (id, reason) => deps.client.cancel(id, reason),
    resolveImage,
    resolve: async (request, signal, operationId, creditApproval) => {
      const source = getSource(request.source);
      const retry = capabilities.claimRetry(request, operationId);
      const poolEvents: ModelRoutingEvidence["poolEvents"] = [];
      const bindingOf = (row: Pick<ModelCatalogSelection, "binding" | "catalog">) =>
        row.binding ?? capabilities.bind(source.credentialHarness, row.catalog, request.model);
      let reserved: ReturnType<typeof bindingOf> | undefined;
      const selected = await resolve(source, request.account, request.model, signal, {
        reuseCatalog: true,
        inputRequirements: request.inputRequirements,
        excluded: retry ? new Set([retry.binding.profileId]) : undefined,
        excludedFingerprint: retry?.binding.fingerprint,
        requireBoundFallbackOnOutage: true,
        correlatedRetry: retry !== null,
        poolEvents,
        boundHistory: (profileId, fingerprint) =>
          historyBoundTo(request, { profileId, fingerprint }),
        ...(creditApproval ? { creditApproval } : {}),
        ...(request.account.mode === "auto"
          ? {
              reserve: (row: ModelCatalogSelection) => {
                const binding = bindingOf(row);
                if (
                  !measureModelPreparationSync("reserve", () =>
                    capabilities.reserve(binding, operationId),
                  )
                )
                  return false;
                reserved = binding;
                return true;
              },
            }
          : {}),
      });
      const binding = reserved ?? bindingOf(selected);
      try {
        signal.throwIfAborted();
        if (capabilities.changed(binding)) throw catalogChanged();
      } catch (error) {
        if (reserved) capabilities.release(reserved, operationId, false);
        throw error;
      }
      const { profile, catalog, catalogRead, catalogOutage, admitted, creditAdmission, creditFor } =
        selected;
      let contentRefused = false;
      const release = () => capabilities.release(binding, operationId, !contentRefused);
      signal.addEventListener("abort", release, { once: true });
      const routing: ModelRoutingEvidence = {
        selectionReason: selected.reason,
        poolEvents,
        ...(request.retryOfOperationId ? { retryOfOperationId: request.retryOfOperationId } : {}),
      };
      return {
        profile,
        creditGate: modelCreditGate({
          catalog,
          credentialChanged: () => capabilities.changed(binding),
          judge: () =>
            judgeModel(
              source,
              admitted,
              request.model,
              catalogRead,
              profile.profile_id,
              // This send cannot turn into a paid selection during preparation.
              creditAdmission ? creditFor : undefined,
            ),
        }),
        adapter: {
          ...source.adapter,
          invoke: async (input, context) => {
            const obsBinding = observations.bind(source.credentialHarness, profile.profile_id);
            const evidence = bindModelAccountEvidence({
              harnessId: source.credentialHarness,
              profileId: profile.profile_id,
              model: input.model,
              unusable,
              quota: deps.quota,
            });
            let dispatched = false;
            let creditDepletion: ReturnType<typeof bindModelCreditDepletion>;
            // Once invoke starts, its finally block owns releasing the probe
            // after refusal settlement so abort cannot defer a content refusal.
            signal.removeEventListener("abort", release);
            try {
              const served = await source.adapter.invoke(input, {
                ...context,
                signal: readSignal(context.signal),
                catalog,
                ...(catalogRead ? { catalogRead } : {}),
                onContentRefusal: () => {
                  contentRefused = true;
                  context.onContentRefusal?.();
                },
                onCreditDepletion: (at) => creditDepletion?.(at),
                onRateLimits: (events) => {
                  try {
                    evidence.rateLimits(events);
                  } catch (error) {
                    deps.warn?.(
                      `Model quota evidence was not recorded: ${redactSecrets(String(error))}`,
                    );
                  }
                },
                onDispatch: async (route) => {
                  const bound = bindModelCreditDepletion(profile, route, deps);
                  await context.onDispatch(route);
                  creditDepletion = bound;
                  dispatched = true;
                },
              });
              const stated = source.adapter.statesModelMismatch === true;
              const result = withModelMismatch(served, input.model, stated);
              const refusal = dispatched && contentRefusalOutcome(result, contentRefused, routing);
              if (refusal) {
                contentRefused = true;
                return refusal;
              }
              recordModelAttemptEvidence({
                harnessId: source.credentialHarness,
                sourceId: source.adapter.id,
                profileId: profile.profile_id,
                dispatched,
                result,
                observations,
                obsBinding,
                statedModelMismatch: stated && capabilities.current(binding),
                evidence,
                warn: deps.warn,
              });
              try {
                return await modelCapabilityOutcome({
                  request: input,
                  result,
                  operationId,
                  binding,
                  retry,
                  ledger: capabilities,
                  observations,
                  observationBinding: obsBinding,
                  routing,
                  dispatched,
                  statedModelMismatch: stated,
                  otherCleanAccounts: () =>
                    otherCleanAccountsAvailable({
                      harnessId: source.credentialHarness,
                      model: input.model,
                      currentProfileId: profile.profile_id,
                      currentFingerprint: binding.fingerprint,
                      catalogOutage,
                      config,
                      probe: admitted.probe,
                      readQuota: admissionEvidence,
                      readUnusable: () => unusable.live(),
                      capabilities,
                      observations,
                      signal: readSignal(context.signal),
                    }),
                  hasAlternative: async () => {
                    // A fallback may reach generation using its already-read catalog.
                    // A later refusal cannot justify another sweep of the failed endpoint.
                    if (catalogOutage) return { clean: false, capable: false };
                    const seen: Array<ModelCatalogSelection["binding"]> = [];
                    try {
                      await resolve(source, { mode: "auto" }, input.model, signal, {
                        reuseCatalog: true,
                        // A clean alternative must also prove the input this request requires.
                        inputRequirements: input.inputRequirements && {
                          modalities: input.inputRequirements.modalities,
                        },
                        excluded: new Set([profile.profile_id]),
                        excludedFingerprint: binding.fingerprint,
                        unmarkedOnly: true,
                        seen,
                      });
                      return { clean: true, capable: true };
                    } catch {
                      return { clean: false, capable: capableAlternative(capabilities, seen) };
                    }
                  },
                });
              } catch (error) {
                if (!context.signal.aborted)
                  deps.warn?.(
                    `Model capability evidence was not recorded: ${redactSecrets(String(error))}`,
                  );
                return { ...result, routing };
              }
            } finally {
              signal.removeEventListener("abort", release);
              release();
              try {
                evidence.finish();
              } catch (error) {
                deps.warn?.(
                  `Model account evidence finalization failed: ${redactSecrets(String(error))}`,
                );
              }
            }
          },
        },
      };
    },
  });
  return {
    operations,
    loginReadiness: readiness,
    routes: {
      modelSources: async (view?: "accounts") => ({
        sources: sources.map(({ adapter, label, credentialHarness, processingPreferences }) => ({
          id: adapter.id,
          label,
          credentialHarness,
          ...(view === "accounts"
            ? {
                processingPreferences: processingPreferences ?? [
                  "standard",
                  "fast",
                  "ultrafast",
                  "economy",
                ],
                accountCatalog: true,
                // Every source; an empty list declares none. The route returns it only on request.
                inputClasses: [...(adapter.inputClasses ?? [])],
                // Structural declaration from the adapter; absent means no image operations.
                ...(adapter.image ? { imageGeneration: adapter.image.capability } : {}),
              }
            : {}),
        })),
      }),
      modelCatalog: async (
        sourceId: string,
        credentialProfileId?: string,
        requestedModel?: string,
        includeAdmission = false,
        signal?: AbortSignal,
        creditClient?: string,
      ) => {
        if (includeAdmission && !requestedModel)
          throw modelError("invalid_request", "Admission observation requires requestedModel", 400);
        if (creditClient !== undefined && !requestedModel)
          throw modelError("invalid_request", "creditClient requires requestedModel", 400);
        const source = getSource(sourceId);
        // Read-only discovery: the client's enabled consents let the same
        // selection name an account whose subscriptions are spent. It admits a
        // catalog read, never a generation.
        const approval = creditClient
          ? creditApprovalForClient(deps.quota(), creditClient, config())
          : undefined;
        const { catalog } = await resolve(
          source,
          credentialProfileId ? { mode: "pin", profileId: credentialProfileId } : { mode: "auto" },
          requestedModel ?? null,
          readSignal(signal),
          { creditApproval: approval },
        );
        return {
          ...catalog,
          ...(includeAdmission
            ? {
                admission: {
                  requestedModel: requestedModel!,
                  inventoryAbsence: source.adapter.inventoryAbsence ?? "authoritative",
                },
              }
            : {}),
          models: catalog.models.map(({ processing: _processing, ...model }) => model),
        };
      },
      modelAccountCatalog: async (
        sourceId: string,
        credentialProfileId?: string,
        signal?: AbortSignal,
      ) => {
        const source = getSource(sourceId);
        const context = { config: config(), quota: admissionEvidence(), unusable: unusable.live() };
        const adapter = registry.get(source.credentialHarness);
        const accounts = await enumerateAccountCatalogs({
          observationKey: `model-source:${sourceId}`,
          signal: readSignal(signal),
          context,
          adapter: adapter?.probeCredentialProfile
            ? {
                ...adapter,
                probeCredentialProfile: (profile, signal) =>
                  readiness.probe(profile, adapter, signal ?? lifetime.signal, { reuse: false }),
              }
            : adapter,
          profiles: catalogProfiles(context, source.credentialHarness, credentialProfileId, true),
          read: async (profile, canReadCatalog, physicalSignal) => {
            physicalSignal.throwIfAborted();
            if (!canReadCatalog) return null;
            const { value, generation } = await modelCredentialRead(
              capabilities.credentials,
              source.credentialHarness,
              profile,
              physicalSignal,
              (signal, credentialGeneration) =>
                source.adapter.catalog({ profile, signal, credentialGeneration }),
            );
            const catalog = ControlModelCatalogResponse.parse(value);
            if (catalog.source !== sourceId || catalog.credentialProfileId !== profile.profile_id)
              throw modelError(
                "model_catalog_identity_mismatch",
                "The model catalog does not identify the requested account",
              );
            if (capabilities.observeCatalog(source.credentialHarness, catalog, generation))
              observations.noteFingerprint(
                source.credentialHarness,
                profile.profile_id,
                catalog.accountFingerprint,
                generation,
              );
            return catalog;
          },
        });
        return ControlModelAccountCatalogResponse.parse({
          source: sourceId,
          accounts,
          partial: accounts.some((entry) => entry.catalog === null),
        });
      },
      ...modelOperationControlServices(operations, deps.admission),
    },
    withRetention: (run: RetentionRunner): RetentionRunner =>
      afterRetention(run, (request, receipt) => {
        const modelPayloads = operations.reconcileResources(request.dry_run);
        receipt.errors.push(...modelPayloads.errors);
        if (request.model_payload_report) receipt.model_payloads = modelPayloads;
      }),
    close: () => {
      lifetime.abort("host_cancelled");
      for (const { adapter } of sources) adapter.close?.();
      readiness.close();
      operations.close();
    },
  };
}
