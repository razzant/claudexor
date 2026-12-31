import { loadConfig } from "@claudexor/config";
import { inheritContinuationBody, prepareRunStart } from "@claudexor/control-api";
import {
  captureRunDefaults,
  executionRunConfig,
  registryInstanceModel,
  resolveRunInputDefaults,
  type DelegationBudgetAuthority,
} from "@claudexor/orchestrator";
import {
  CapturedRunStart,
  resolveRunAccess,
  resolveRunReviewRequested,
  type RuntimeConcurrencyCaps,
} from "@claudexor/schema";
import type {
  AccountEvidence,
  CommandQueries,
  DeferredStartPreparation,
  QuotaRegistry,
  ResourceStorePort,
} from "@claudexor/daemon";
import { noProjectRepoRoot } from "@claudexor/util";
import { buildRegistry } from "./registry.js";
import { createRunRequirementsPreflight } from "./request-preflight.js";
import { oneShotRunInput } from "./one-shot-run-input.js";
import { buildRunOrchestrator } from "./run-orchestrator.js";
import { continuationForRun } from "./continue-from-run.js";
import type { ModelLoginReadiness } from "./model-login-readiness.js";
import { readContinuationEvidence } from "@claudexor/workspace";

/** Production producer of the immutable capsule, shared with ordinary start
 * normalization and the engine's execution-default and route admission owners. */
export function createDeferredStartPreparation(deps: {
  resources: ResourceStorePort;
  accounts: AccountEvidence;
  commands: CommandQueries;
  authority: DelegationBudgetAuthority;
  quota: () => QuotaRegistry;
  runtimeConcurrencyCaps?: RuntimeConcurrencyCaps;
  loginReadiness?: ModelLoginReadiness;
}): DeferredStartPreparation {
  const registry = buildRegistry();
  const services = {
    validateResources: async (refs: Parameters<ResourceStorePort["resolve"]>[0]) => {
      deps.resources.resolve(refs);
    },
    preflightRunRequirements: createRunRequirementsPreflight(deps.resources, noProjectRepoRoot()),
  };
  return {
    async capture(predecessor, input) {
      const body = inheritContinuationBody(predecessor, {
        ...input.controls,
        prompt: input.prompt,
        attachments: input.attachments,
      });
      // The selector-lane efforts the predecessor supplied: the draft named none of these.
      const sent = input.controls?.efforts ?? {};
      const inheritedEfforts = Object.keys(
        body["efforts"] && typeof body["efforts"] === "object" ? body["efforts"] : {},
      ).filter((harness) => !Object.hasOwn(sent, harness));
      const request = await prepareRunStart(body, services);
      const root = request.scope.kind === "project" ? request.scope.root : noProjectRepoRoot();
      const config = loadConfig(root);
      const resolved = resolveRunInputDefaults(oneShotRunInput(request), {
        config,
        registryIds: registry.keys(),
        instanceModel: registryInstanceModel(registry),
      });
      return CapturedRunStart.parse({
        ...request,
        // The capsule freezes defaults without converting default/Auto intent
        // into explicit caller pins (in particular primaryHarnessExplicit).
        harnesses: request.harnesses,
        primaryHarness: request.primaryHarness,
        model: undefined,
        models: resolved.models,
        // An explicit scalar stays the run-wide level (a reviewer outside the
        // pool takes it, as live); a Settings level is frozen per lane only.
        effort: request.effort,
        efforts: resolved.efforts,
        ...(inheritedEfforts.length > 0 ? { inheritedEfforts } : {}),
        routingGoal: resolved.routingGoal,
        access: resolveRunAccess(request, config.trust.access_default).effective,
        web: resolved.web,
        externalContextPolicy: resolved.externalContextPolicy,
        ...(request.mode === "agent" ? { review: resolveRunReviewRequested(request) } : {}),
        credentialProfileId: request.credentialProfileId ?? null,
        paidBudget: request.paidBudget ?? config.global.budget.paid_budget_per_run,
        timeLimitMode: request.timeLimitMode ?? (request.maxSeconds ? "hard" : "soft"),
        deferredDefaults: captureRunDefaults(config),
      });
    },
    async validate(captured, heldBy) {
      const { deferredDefaults: _snapshot, ...request } = captured;
      // The accepted draft reads its own refs: a released ID it holds still resolves.
      const held = {
        resolve: (refs: Parameters<ResourceStorePort["resolve"]>[0]) =>
          deps.resources.resolve(refs, heldBy),
      };
      const normalized = await prepareRunStart(request, {
        validateResources: async (refs) => {
          held.resolve(refs);
        },
        preflightRunRequirements: createRunRequirementsPreflight(held, noProjectRepoRoot(), {
          config: (root) => executionRunConfig(root, captured.deferredDefaults),
        }),
      });
      const orchestrator = buildRunOrchestrator({
        accounts: deps.accounts,
        p: captured,
        delegationBudgetAuthority: deps.authority,
        quotaStore: deps.quota,
        runtimeConcurrencyCaps: deps.runtimeConcurrencyCaps,
        loginReadiness: deps.loginReadiness,
      });
      // The draft capture already resolved and froze its access profile.
      const input = oneShotRunInput(normalized);
      const continuation = continuationForRun(normalized, deps.commands);
      if (continuation.from) {
        const evidence = readContinuationEvidence(continuation.from.runDir);
        if (!evidence.held && !evidence.resumable && !evidence.hasEvidence)
          throw Object.assign(new Error("the predecessor's continuation evidence is unavailable"), {
            code: "continuation_evidence_unavailable",
            status: 409,
            retryable: false,
          });
      }
      await orchestrator.preflightOneShot({
        ...input,
        attachments: held.resolve(normalized.attachments),
        continuation,
      });
    },
  };
}
