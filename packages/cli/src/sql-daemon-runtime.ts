import {
  DaemonLocalClient,
  DaemonServer,
  RunEventBus,
  type DaemonOptions,
  type RunnerFn,
  type JobRecord,
  type createSqlDaemonServices,
} from "@claudexor/daemon";
import type { AuthReadinessService } from "@claudexor/gateway";
import { waitForRead, type RunScopeEntry } from "@claudexor/core";
import { redactSecrets } from "@claudexor/util";
import {
  isModelOperation,
  type JobAdmission,
  type RuntimeConcurrencyCaps,
  type TurnEnqueueProblem,
} from "@claudexor/schema";
import type { DelegationBudgetAuthority } from "@claudexor/orchestrator";
import { createDaemonAgentRunner } from "./daemon-agent-runner.js";
import { createDelegationDaemonBinding } from "./delegation-daemon-binding.js";
import { createHarnessMaintenance } from "./harness-maintenance-service.js";
import { createModelServices } from "./model-services.js";
import { createDeferredStartPreparation } from "./deferred-start-preparation.js";

import { bindLaterScopeSettlements } from "./run-scope-later-record.js";
import { daemonRunScopeIndex } from "./run-scope-index.js";
import { afterRetention, type RetentionRunner } from "./retention-lifetime.js";
import { readLastRetention, recordLastRetention } from "./retention-last-pass.js";
import { heldPreparationServices } from "./held-preparations.js";
import { sqlActivityRecords, sqlRecordedRoots } from "./sql-daemon-queries.js";
import { daemonPreparationQuiet } from "./thread-preparation-scope.js";

type SqlServices = ReturnType<typeof createSqlDaemonServices>;
type ModelOptions = Pick<
  Parameters<typeof createModelServices>[0],
  "sources" | "registry" | "config" | "migrationGate"
>;
/** Later settlements of finished runs (#613); the daemon's run-scope index by default. */
type LaterScopes = Parameters<typeof bindLaterScopeSettlements>[0] & {
  /** Rows retired once settled (the index; a test double may offer none). */
  onRetired?(listener: (entry: RunScopeEntry) => void): () => void;
};

/** Compose the existing queue and runners with one SQL graph. This factory
 * neither opens storage nor starts a listener; the startup owner admits it
 * only after import and recovery have finished. */
export function createSqlDaemonRuntime(
  graph: SqlServices,
  options: {
    server: Omit<
      DaemonOptions,
      | "commands"
      | "runner"
      | "delegationAuthority"
      | "onCommandTerminal"
      | "onRunTerminal"
      | "onTurnEnqueueFailed"
    >;
    authReadiness: () => Pick<AuthReadinessService, "invalidate">;
    models?: ModelOptions;
    bus?: RunEventBus;
    agent?: typeof createDaemonAgentRunner;
    warn?: (message: string) => void;
    laterScopes?: LaterScopes;
  },
) {
  const bus = options.bus ?? new RunEventBus();
  const { authority, bind } = createDelegationDaemonBinding();
  const client = new DaemonLocalClient(() => server);
  const executors = createSqlDaemonExecutors(graph, {
    ...options,
    client,
    authority,
    bus,
    admission: (id) => server.admission(id),
    daemon: () => server,
    runtimeConcurrencyCaps: options.server.runtimeConcurrencyCaps,
  });
  const server = new DaemonServer({
    ...options.server,
    now: options.server.now ?? graph.store.now,
    storeFacts: options.server.storeFacts ?? (() => graph.store.facts()),
    commands: graph.commands,
    delegationAuthority: authority,
    onCommandTerminal: executors.onCommandTerminal,
    onRunTerminal: executors.onRunTerminal,
    onTurnEnqueueFailed: executors.onTurnEnqueueFailed,
    onMaintenanceError:
      options.server.onMaintenanceError ??
      ((error) =>
        options.warn?.(`Command prune maintenance failed: ${redactSecrets(String(error))}`)),
    runner: executors.runner,
    deferredStart: options.server.deferredStart ?? (() => executors.deferredStart),
  });
  bind(server);
  return {
    server,
    client,
    ...executors,
    bus,
    terminalFilesPending: (id: string) => graph.terminalFiles.pending(id),
    async stop() {
      executors.close();
      await server.stop();
    },
  };
}

/** Storage-dependent executors bind after import; the already listening server
 * keeps its one queue, cancellation owner and in-process client throughout. This
 * is the one composition the daemon entrypoint and the runtime factory share, so
 * what must live and end with a store's graph belongs here, behind `close`. */
export function createSqlDaemonExecutors(
  graph: SqlServices,
  options: {
    client: DaemonLocalClient;
    authority: DelegationBudgetAuthority;
    admission: (id: string) => JobAdmission | null;
    /** The serving queue owns deferred settlement and history/cancellation cleanup. */
    daemon: () => Pick<DaemonServer, "deferred" | "pruneHistory" | "deadlines">;
    authReadiness: () => Pick<AuthReadinessService, "invalidate">;
    bus: RunEventBus;
    runtimeConcurrencyCaps?: RuntimeConcurrencyCaps;
    models?: ModelOptions;
    agent?: typeof createDaemonAgentRunner;
    warn?: (message: string) => void;
    laterScopes?: LaterScopes;
  },
) {
  const models = createModelServices({
    ...options.models,
    unusable: graph.accounts.unusable,
    observations: graph.accounts.observations,
    capabilities: graph.accounts.capabilities,
    lastService: graph.accounts.services,
    commands: graph.commands,
    resourceQueries: graph.commands.queries,
    resources: () => graph.resources,
    quota: () => graph.quota,
    client: options.client,
    admission: options.admission,
    warn: options.warn,
  });
  const harnessMaintenance = createHarnessMaintenance({
    commands: graph.commands,
    maintenanceQueries: graph.commands.queries,
    bus: options.bus,
    client: options.client,
    readiness: options.authReadiness,
  });
  const agent = (options.agent ?? createDaemonAgentRunner)({
    delegationBudgetAuthority: options.authority,
    quotaStore: () => graph.quota,
    accounts: graph.accounts,
    threads: graph.threads,
    commands: graph.commands.queries,
    interactions: graph.interactions,
    liveInputs: graph.liveInputs,
    resources: () => graph.resources,
    bus: options.bus,
    runtimeConcurrencyCaps: options.runtimeConcurrencyCaps,
    loginReadiness: models.loginReadiness,
    terminalPersistence: (jobId, onCommitted) => (event, telemetry) =>
      graph.threads.persistTerminal(jobId, event, telemetry, onCommitted),
    terminalStaging: (jobId) => (event, telemetry) =>
      graph.threads.stageTerminal(jobId, event, telemetry),
  });
  const scopes: LaterScopes = options.laterScopes ?? daemonRunScopeIndex();
  const unbindLaterScopes = bindLaterScopeSettlements(scopes, {
    run: (runId) => graph.commands.queries.getByRunId(runId),
    settled: (jobId) => options.daemon().deferred.processScopeSettled(jobId),
  });
  // run-deadline/1: a settled row leaves the index; its recorded groups stay in
  // the run's deadline record, so its warden can prove them gone and leave.
  const unbindRetired = scopes.onRetired?.((row) =>
    options.daemon().deadlines.keepRetiredScope(row),
  );
  return {
    /** Ends what reads this graph, before its store closes. Repeating it changes nothing. */
    close() {
      unbindLaterScopes();
      unbindRetired?.();
      models.close();
      harnessMaintenance.close();
    },
    deferredStart: createDeferredStartPreparation({
      resources: graph.resources,
      accounts: graph.accounts,
      commands: graph.commands.queries,
      authority: options.authority,
      quota: () => graph.quota,
      runtimeConcurrencyCaps: options.runtimeConcurrencyCaps,
      loginReadiness: models.loginReadiness,
    }),
    models,
    // Keep the bounded-pass signal through model cleanup and upload pruning.
    retention: (runner: RetentionRunner): RetentionRunner => {
      const wrapped = models.withRetention(runner);
      return recordLastRetention(
        afterRetention(wrapped, async (request, receipt, signal) => {
          if (request.dry_run) return;
          options.daemon().pruneHistory();
          const scan = await graph.resources.pruneUploadBindings(signal);
          if (scan.interrupted) {
            // The pass did not finish its cleanup: it must not read as completed.
            receipt.truncated = true;
            receipt.errors.push(
              "upload-binding cleanup cancelled; expired bindings wait for the next scan",
            );
          }
        }),
        graph.store,
      );
    },
    controlRoutes: {
      ...models.routes,
      // The crash sweep's reach, read only on an explicit request (#694 r17).
      ...heldPreparationServices({
        roots: () => sqlRecordedRoots(graph.store),
        jobs: () => sqlActivityRecords(graph.store),
        quiet: daemonPreparationQuiet(daemonRunScopeIndex()),
      }),
      lastRetention: async () => {
        let diagnostic: string | undefined;
        const last = readLastRetention(graph.store, (message) => {
          diagnostic = message;
        });
        return { last, ...(diagnostic ? { diagnostic } : {}) };
      },
    },
    harnessMaintenance,
    onCommandTerminal: (record: JobRecord) => models.operations.onCommandTerminal(record),
    onRunTerminal: (runId: string, threadId?: string) => {
      graph.interactions.dropForRun(runId);
      graph.liveInputs.dropForRun(runId);
      if (threadId) graph.threads.pingThreadHead(threadId);
    },
    onTurnEnqueueFailed: (turnId: string, problem: TurnEnqueueProblem) =>
      graph.threads.setTurnEnqueueError(turnId, problem),
    // A start claim's accepted work begins only after a barrier proves that acceptance
    // durable (razzant/ouroboros#5147, INV-143); a failed barrier ends the job before its work.
    // A Stop during the barrier ends it before work; the normal refused-turn recorder keeps
    // the typed reason on an unbound turn. The daemon still owns deadline expiry.
    runner: (async (params, ctx) => {
      const work = (): Promise<unknown> =>
        isModelOperation(params)
          ? models.operations.execute(params, ctx)
          : harnessMaintenance.owns(params)
            ? harnessMaintenance.execute(params, ctx)
            : agent(params, ctx);
      const proof = graph.threads.proveClaimedStart(ctx.jobId);
      if (!proof) return work();
      try {
        await waitForRead(proof, ctx.signal);
      } catch (error) {
        // An accepted command remains observable; a deadline-bearing turn cannot be retried.
        if (!ctx.signal.aborted && ctx.deadlineScope?.holds())
          throw Object.assign(error as Error, { turnRetryable: false });
        throw error;
      } finally {
        if (ctx.signal.aborted)
          throw Object.assign(new Error("Stopped before the run started."), {
            code: typeof ctx.signal.reason === "string" ? ctx.signal.reason : "user_cancelled",
            status: 409,
            // A deadline-bearing job cannot be replayed, even if Stop beat its deadline.
            retryable: !ctx.deadlineScope?.holds(),
          });
      }
      return work();
    }) satisfies RunnerFn,
  };
}
