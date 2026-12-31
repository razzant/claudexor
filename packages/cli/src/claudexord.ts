#!/usr/bin/env node
import "./host-libuv-pool-boot.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  DaemonLocalClient,
  DaemonServer,
  RunEventBus,
  quotaPacerFileStore,
  daemonDir,
  defaultSocketPath,
  acquireRootAuthority,
  ensureToken,
  ensureDaemonRuntimeRoot,
  logPath,
  socketAlive,
  loadEngineRuntime,
  recordAdmissionMemory,
  processMemoryFields,
  recoveryOnlyRefusal,
  type createSqlDaemonServices,
} from "@claudexor/daemon";
import { DaemonControlApiServer, type DaemonControlApiOptions } from "@claudexor/control-api";
import { createDaemonQuotaPoller, openStartupDiagnostics } from "./daemon-admission-runtime.js";
import { armDaemonLifecycle, daemonRunScopeIndex, runStartupCrashGc } from "./daemon-lifecycle.js";
import { runDeadlineOptions } from "./run-deadline-paths.js";
import {
  bindRecoveryTransport,
  DaemonStartupAdmission,
  proveRecoveryTransport,
  quarantineGhostProjectsAtStartup,
} from "./daemon-startup.js";
import { engineBuildIdentity, noProjectRepoRoot, redactSecrets } from "@claudexor/util";
import { loadRuntimeConcurrencyCaps, sweepRetiredConfigKeysAtStartup } from "@claudexor/config";
import { scheduleStartupRetention } from "./retention-service.js";
import { controlServices } from "./control-services.js";
import { recoveryControlServices } from "./recovery-control-services.js";
import { AuthReadinessService } from "@claudexor/gateway";
import { bindCredentialMutationWindow } from "@claudexor/core";
import { buildGateway } from "./registry.js";
import { createSetupJobManager } from "./setup-jobs.js";
import { setupLoginObserver } from "./credential-status-invalidation.js";
import { SetupLifecycleBinding } from "./setup-lifecycle-binding.js";
import { SqlSetupLifecycleSlot } from "./sql-setup-lifecycle.js";
import { DaemonRuntimeShutdown, productionDaemonStop } from "./daemon-runtime-shutdown.js";
import { quotaRefreshers } from "./quota-refreshers.js";
import { codexCreditBindings } from "./credit-admission.js";
import {
  dispatchClaudexordEntry,
  runIfDirectEntry,
  runProbeIfRequested,
} from "./claudexord-entry.js";
import { createDelegationDaemonBinding } from "./delegation-daemon-binding.js";
import { quotaSubjectUniverseFromConfig } from "./quota-subject-universe.js";
import { runStartupAccountsMigration } from "./accounts-unified-migration.js";
import { runStopIfRequested } from "./runtime-replacement-stop.js";
import { createSqlDaemonExecutors } from "./sql-daemon-runtime.js";
import { SqlDaemonStorage } from "./sql-daemon-storage.js";
import * as sqlReads from "./sql-daemon-queries.js";
import { startupPurgeEffect } from "./thread-purge.js";
import { laneCredentialStores } from "./thread-export-services.js";
import { accountResetServices } from "./account-reset-services.js";
type Graph = ReturnType<typeof createSqlDaemonServices>;
export async function main(): Promise<void> {
  if (runProbeIfRequested(process.argv.slice(2))) return;
  if (await runStopIfRequested(process.argv.slice(2))) return;
  // Refuse unsupported Node/SQLite before touching the root or lease.
  await loadEngineRuntime();
  const identity = engineBuildIdentity();
  ensureDaemonRuntimeRoot();
  const socketPath = defaultSocketPath();
  const authority = acquireRootAuthority({ socketPath, version: identity.version });
  const diagnostics = openStartupDiagnostics(identity);
  const log = (message: string) => diagnostics.log("sql_runtime", message);
  const admission = new DaemonStartupAdmission();
  const abort = new AbortController();
  let cleanupSucceeded = true;
  let stopRetention: () => Promise<void> = async () => {};
  let removingOrphans = Promise.resolve(); // the last life's leftovers, deleted after admission
  let shutdown: DaemonRuntimeShutdown | null = null;
  let lifecycle: ReturnType<typeof armDaemonLifecycle> | null = null;
  let control: DaemonControlApiServer | null = null;
  let opening: Promise<void> | null = null;
  let storage: SqlDaemonStorage;
  let setup: ReturnType<typeof setupFor> | null = null;
  let executors: ReturnType<typeof createSqlDaemonExecutors> | null = null;
  let server: DaemonServer;
  let listening = false;
  let admissionFlight: Promise<void> | null = null;
  let dutiesFor: Graph | null = null;
  const graph = () => storage.graph();
  const quotaPoller = createDaemonQuotaPoller(() => {
    if (admission.snapshot() !== "normal") return;
    void Promise.resolve()
      .then(() => graph().quota.pollStale())
      .catch((error) => log(`quota poll: ${String(error)}`));
  });
  let readiness: AuthReadinessService;
  function setupFor(value: Graph) {
    return new SetupLifecycleBinding(new SqlSetupLifecycleSlot(daemonDir(), value), (store) =>
      createSetupJobManager({
        rootDir: daemonDir(),
        store,
        onCredentialStateMayHaveChanged: setupLoginObserver(value, readiness, log),
      }),
    );
  }
  try {
    readiness = new AuthReadinessService(buildGateway({ includeFakes: false }), {
      cwd: noProjectRepoRoot(),
    });
    const token = ensureToken();
    const caps = loadRuntimeConcurrencyCaps(noProjectRepoRoot());
    if (await socketAlive(socketPath))
      throw new Error(`a claudexor daemon is already listening on ${socketPath}; stop it first`);
    const bus = new RunEventBus();
    const delegation = createDelegationDaemonBinding();
    const selfClient = new DaemonLocalClient(() => server);
    const services: NonNullable<DaemonControlApiOptions["services"]> = {};
    const makeServer = () => {
      const next = new DaemonServer({
        socketPath,
        token,
        commands: sqlReads.deferredCommands(() => graph().commands),
        deferredStart: () => executors?.deferredStart,
        runtimeConcurrencyCaps: caps,
        runDeadlines: runDeadlineOptions(daemonDir()),
        servingMode: admission.snapshot,
        controlEndpoint: () =>
          address ? `http://${address.host}:${address.port}` : control ? "pending" : null,
        storeFacts: () => storage!.facts(),
        delegationAuthority: delegation.authority,
        runtimeIdentity: { version: identity.version, buildSha: identity.sha },
        runtimeLeaseOwner: authority.lease.owner,
        onCommandTerminal: (record) => executors?.onCommandTerminal(record),
        onRunTerminal: (runId, threadId) => executors?.onRunTerminal(runId, threadId),
        onTurnEnqueueFailed: (turnId, problem) => executors?.onTurnEnqueueFailed(turnId, problem),
        onMaintenanceError: (error) => log(`command prune: ${redactSecrets(String(error))}`),
        onShutdownRequested: (sender) => shutdown!.beginShutdown("socket-rpc stop", sender),
        onRuntimeReplacementRequested: () => shutdown!.beginRuntimeReplacement(),
        runner: (params, ctx) => {
          if (!executors) throw recoveryOnlyRefusal("runner");
          return executors.runner(params, ctx);
        },
      });
      delegation.bind(next);
      return next;
    };
    server = makeServer();
    const partition = (name: string) => storage!.partition(name);
    const recovery = recoveryControlServices({
      partition,
      setup: () => setup,
      onValidated: (name, result) => {
        if (result.status === "recovery_required" && name === "global")
          admission.enterRecoveryOnly();
      },
      afterQuarantine: async () => {
        try {
          await completeAdmission();
        } catch (error) {
          admission.enterRecoveryOnly();
          log(`recovery completed; reopening failed: ${String(error)}`);
        }
      },
    });
    const attach = (value: Graph) => {
      if (!listening) server = makeServer();
      setup = setupFor(value);
      executors?.close(); // A failed open never reached beforeClose, which ends them.
      executors = createSqlDaemonExecutors(value, {
        client: selfClient,
        authority: delegation.authority,
        admission: (id) => server.admission(id),
        daemon: () => server,
        authReadiness: () => readiness,
        bus,
        runtimeConcurrencyCaps: caps,
        warn: log,
      });
      const threads = Object.assign(value.threads, { journal: partition });
      const product = controlServices(
        value.interactions,
        value.liveInputs,
        () => value.projects,
        threads,
        setup,
        partition("global"),
        readiness,
        () => value.resources,
        () => value.quota,
        { ...value.accounts, loginReadiness: executors.models.loginReadiness },
        () => sqlReads.sqlActivityRecords(value.store),
        caps,
        value.purgeFiles,
      );
      product.runRetention = executors.retention(product.runRetention);
      executors.harnessMaintenance.bind(product);
      Object.assign(
        services,
        product,
        executors.controlRoutes,
        accountResetServices(
          { current: () => value.commands.current() },
          { current: () => value.quota },
        ),
        recovery,
      );
    };
    storage = new SqlDaemonStorage({
      rootDir: daemonDir(),
      advanceFloor: () => authority.advanceFloor(),
      graph: {
        purgeFiles: startupPurgeEffect(noProjectRepoRoot(), laneCredentialStores, abort.signal),
        log,
        refreshers: quotaRefreshers(
          diagnostics.logQuotaObservation,
          () => executors?.models.loginReadiness,
        ),
        subjects: quotaSubjectUniverseFromConfig,
        pacerStore: quotaPacerFileStore(daemonDir()),
        codexCreditBindings,
      },
      log,
      onOpen: attach,
      onCorrupt: (error) => {
        admission.enterRecoveryOnly();
        quotaPoller.stop();
        log(`engine store recovery required: ${error.message}`);
        void ensureRecoveryControl().catch((problem) =>
          log(`recovery transport unavailable: ${String(problem)}`),
        );
      },
      beforeClose: async () => {
        admission.enterRecoveryOnly();
        quotaPoller.stop();
        await stopRetention();
        setup?.beginDrain();
        executors?.close();
        await Promise.all([server.stopForStoreRecovery(), setup?.shutdown()]);
        listening = false;
        setup = executors = dutiesFor = null;
      },
    });
    Object.assign(services, recovery);
    bindCredentialMutationWindow((...args) => {
      if (!setup) throw recoveryOnlyRefusal("setup");
      return setup.current().credentialMutationOpen(...args);
    });
    let address: { host: string; port: number } | null = null;
    let controlStarting: Promise<void> | undefined;
    const makeControl = () =>
      new DaemonControlApiServer({
        token,
        daemon: selfClient,
        port: Number(process.env.CLAUDEXOR_CONTROL_PORT ?? 0),
        servingMode: admission.snapshot,
        storeId: () => storage.storeId(),
        capabilities: () => server.deadlines.capabilities(),
        bus,
        services,
        ...sqlReads.sqlControlReadSources(graph, () => storage.storeId()),
      });
    const bindTransport = async () => {
      address = await bindRecoveryTransport({
        server,
        control,
        requested: () => shutdown!.requested(),
        daemonDir: daemonDir(),
        logPath: logPath(),
        socketPath,
      });
    };
    async function ensureRecoveryControl(): Promise<void> {
      if (shutdown?.requested()) return;
      if (control) return controlStarting;
      control = makeControl();
      log("recovery-required SQL state overrides CLAUDEXOR_NO_CONTROL_API=1 for recovery access");
      controlStarting = bindTransport();
      return controlStarting;
    }
    const importing =
      !existsSync(join(daemonDir(), "engine.sqlite")) && existsSync(join(daemonDir(), "journal"));
    if (process.env.CLAUDEXOR_NO_CONTROL_API !== "1" || importing) control = makeControl();
    shutdown = new DaemonRuntimeShutdown({
      daemon: productionDaemonStop({
        abort: () => abort.abort(),
        server: () => server,
        closeExecutors: () => executors?.close(),
        stopRetention: () => Promise.all([stopRetention(), removingOrphans]),
        opening: () => opening,
      }),
      setup: {
        hasActiveWork: () => {
          if (!setup) throw recoveryOnlyRefusal("setup activity");
          return setup.hasActiveWork();
        },
        beginDrain: () => setup?.beginDrain(),
        shutdown: async () => {
          await setup?.shutdown();
        },
      },
      control: () => control,
      journal: {
        close: async () => {
          quotaPoller.stop();
          await storage?.close();
        },
      },
      log: (message) => diagnostics.log("shutdown", message),
      logForcedExit: diagnostics.logForcedExit,
    });
    const startup = { daemonDir: daemonDir(), diagnostics: diagnostics.port };
    const runScopes = daemonRunScopeIndex();
    lifecycle = armDaemonLifecycle({
      ...startup,
      beginShutdown: (reason) => shutdown!.beginShutdown(reason),
      scopeCapture: runScopes,
    });
    await bindTransport();
    listening = !shutdown.requested();
    async function completeAdmission(): Promise<void> {
      if (admissionFlight) return admissionFlight;
      if (shutdown!.requested() || admission.snapshot() === "normal") return;
      const value = graph();
      const blocked = storage!.blockedPartitions();
      if (blocked.length) {
        admission.enterRecoveryOnly();
        log(`recovery required: ${blocked.join(", ")}`);
        await ensureRecoveryControl();
        return;
      }
      const work = async () => {
        if (!listening) {
          await server.start();
          listening = true;
          await proveRecoveryTransport({ socketPath, identity, token, control: address });
        }
        let removeOrphans = async (_signal: AbortSignal) => {};
        if (dutiesFor !== value) {
          // A pending Job can also hold a purge replayed before crash GC.
          await runScopes.recoverJobTickets();
          await value.recoverAfterStartup();
          removeOrphans = await runStartupCrashGc({ ...startup, runScopes });
          await server.deadlines.startup();
          if (shutdown!.requested()) return;
          for (const sweep of sweepRetiredConfigKeysAtStartup())
            log(`swept retired config keys from ${sweep.path}: ${sweep.removed.join(", ")}`);
          runStartupAccountsMigration(value.threads, value.quota, (msg) => log(redactSecrets(msg)));
          server.pruneHistory();
          await setup!.start();
          quarantineGhostProjectsAtStartup(value.threads, log);
          if (shutdown!.requested()) return;
          dutiesFor = value;
        }
        admission.openNormal();
        removingOrphans = removingOrphans.then(() => removeOrphans(abort.signal));
        server.scheduleBacklogPrune();
        recordAdmissionMemory();
        quotaPoller.arm();
        lifecycle!.beginPidSnapshots();
        await stopRetention();
        stopRetention = scheduleStartupRetention(services.runRetention!, {
          logPath: logPath(),
          shuttingDown: () => shutdown!.requested() || admission.snapshot() !== "normal",
        });
        void value.maintenance
          .integrityCheck()
          .then(async (result) => {
            if (result.ok && admission.snapshot() === "normal")
              await value.reclaimAfterStartup(abort.signal);
          })
          .catch((error) => log(`store maintenance: ${String(error)}`));
        log(`startup admission: normal product admission open (${processMemoryFields()})`);
      };
      admissionFlight = work();
      try {
        await admissionFlight;
      } finally {
        admissionFlight = null;
      }
    }
    const proof = { socketPath, identity, token, control: address, signal: abort.signal };
    if (!shutdown.requested() && (await proveRecoveryTransport(proof)) === "proved") {
      opening = storage.open(abort.signal).then(completeAdmission);
      try {
        await opening;
      } catch (error) {
        admission.enterRecoveryOnly();
        log(`SQL startup remains recovery-only: ${redactSecrets(String(error))}`);
        diagnostics.recordFailure("SQL startup remains recovery-only", error);
        if (!shutdown.requested()) await ensureRecoveryControl();
      }
    }
    await shutdown.wait();
    await lifecycle.finalize();
    diagnostics.recordStage("shutdown_complete", "claudexord shut down");
  } catch (error) {
    log(`daemon lifecycle FAILED: ${redactSecrets(String(error))}`);
    diagnostics.recordFailure("daemon lifecycle FAILED", error);
    if (shutdown) {
      try {
        await shutdown.beginShutdown("startup failure");
        await lifecycle?.finalize();
        diagnostics.recordStage("shutdown", "daemon cleanup completed after lifecycle failure");
      } catch (cause) {
        cleanupSucceeded = false;
        diagnostics.port.record({ stage: "shutdown", message: "cleanup failed", error: cause });
        throw new AggregateError(
          [error, cause],
          "claudexord failed and could not complete shutdown",
        );
      }
    }
    throw error;
  } finally {
    quotaPoller.stop();
    diagnostics.close(shutdown?.requested());
    if (cleanupSucceeded) authority.release();
  }
}

export const runClaudexordEntry = () => void dispatchClaudexordEntry(main);
runIfDirectEntry(import.meta.url, runClaudexordEntry);
