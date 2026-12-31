import { setImmediate as nextTurn } from "node:timers/promises";
import { createAccountEvidence } from "../account-evidence.js";
import { InteractionRegistry } from "../interactions.js";
import { LiveInputRegistry } from "../live-input.js";
import { QuotaRegistry } from "../quota-registry.js";
import type { QuotaPacerStateStore } from "../quota-poll-pacer.js";
import type { QuotaRefresher, QuotaVendorRefresher } from "../quota-poll-lanes.js";
import type { CodexCreditBindingsOptions } from "../codex-credit-bindings.js";
import type { QuotaSubjectUniverse } from "../quota-registry.js";
import { dropRepeatedRequests } from "./accepted-copies.js";
import { BlobFiles } from "./blob-files.js";
import { SqlCommandPruner } from "./command-prune.js";
import type { SqlEventLedger } from "./event-store.js";
import { readJournalEventPage, type JournalEventPageRequest } from "./cursors.js";
import { isServedPid } from "./generations.js";
import { SqlInteractionStore } from "./interactions.js";
import { MaintenanceController, type MaintenanceControllerOptions } from "./maintenance.js";
import { Obligations } from "./obligations.js";
import { partitionById } from "./partitions.js";
import { SqlProjectStore } from "./projects.js";
import { SqlPurgeFiles, partitionFilesHandler, type PurgeFilesEffect } from "./purge-files.js";
import { SqlResourceStore } from "./resources.js";
import { SqlCommandRouter } from "./sql-command-router.js";
import type { EngineStore } from "./store.js";
import { SqlTerminalFiles } from "./terminal-files.js";

export interface SqlDaemonServicesOptions {
  purgeFiles: PurgeFilesEffect;
  log?: (line: string) => void;
  refreshers?: readonly (QuotaRefresher | QuotaVendorRefresher)[];
  subjects?: QuotaSubjectUniverse;
  pacerStore?: QuotaPacerStateStore;
  codexCreditBindings?: Pick<
    CodexCreditBindingsOptions,
    "onBinding" | "currentPayer" | "onClaudeBinding"
  >;
  maintenance?: Omit<MaintenanceControllerOptions, "blobs">;
}

/** Builds one storage graph over an opened store. Global projections validate
 * lazily, so a recovery-required registry cannot hide the recovery owners.
 * Startup owns admission; this factory discovers no roots or second backend. */
export function createSqlDaemonServices(store: EngineStore, options: SqlDaemonServicesOptions) {
  const blobs = new BlobFiles(store);
  let resources: SqlResourceStore;
  const obligations = new Obligations(store, {
    log: options.log,
    onCleared: (rows) => resources.onObligationsCleared(rows),
  });
  const terminalFiles = new SqlTerminalFiles(store, obligations);
  const pruner = new SqlCommandPruner(store, blobs, { log: options.log });
  const projects = new SqlProjectStore(store, blobs, obligations);
  // One maintenance worker per store; its read-only snapshot also answers closure observations.
  const maintenance = new MaintenanceController(store, {
    ...options.maintenance,
    log: options.log,
    blobs,
  });
  const threads = new SqlCommandRouter(
    projects,
    {
      obligations,
      terminalFiles,
      pruner,
      validateRefs: (refs, heldBy) => {
        resources.resolve(refs, heldBy);
      },
    },
    maintenance,
  );
  terminalFiles.registerRecovery((pid) => threads.commandStore(partitionById(store, pid)!));
  let globalEvents: SqlEventLedger | null = null;
  resources = new SqlResourceStore(store, blobs, obligations, options.log);
  const purgeFiles = new SqlPurgeFiles(store, obligations);
  obligations.registerHandler("purge_fs", purgeFiles.handler(options.purgeFiles));
  obligations.registerHandler("archive_fs", partitionFilesHandler(store));
  obligations.registerHandler("quarantine_fs", partitionFilesHandler(store));
  // Store-scoped like the facts it owns: global recovery keeps both.
  const accounts = createAccountEvidence(store, (line) => options.log?.(line));
  const quotaFor = (events: SqlEventLedger) =>
    new QuotaRegistry(events, options.refreshers, store.now, options.subjects, options.pacerStore, {
      ...options.codexCreditBindings,
      log: options.log,
      unusable: accounts.unusable,
    });
  let quota: QuotaRegistry | null = null;
  const rebindGlobal = () => {
    const generation = projects.global();
    if (generation.pid === globalEvents?.generation.pid && quota) return;
    const nextEvents = threads.ledger(generation);
    const nextQuota = quotaFor(nextEvents);
    globalEvents = nextEvents;
    quota = nextQuota;
  };
  const interactions = new InteractionRegistry({
    forRequest: (params) => threads.interactionsForRequest(params),
    forRun: (runId) => threads.interactionsForRun(runId),
  });
  const liveInputs = new LiveInputRegistry({
    pendingForRun: (runId) => interactions.pendingForRun(runId),
  });
  return {
    store,
    blobs,
    obligations,
    terminalFiles,
    pruner,
    projects,
    threads,
    commands: threads,
    get globalEvents() {
      rebindGlobal();
      return globalEvents!;
    },
    resources,
    purgeFiles,
    maintenance,
    get quota() {
      rebindGlobal();
      return quota!;
    },
    interactions,
    liveInputs,
    accounts,
    /** Called by the existing global recovery replacement owner after it
     * drains setup and changes the registry generation. Publish both owners
     * together only after the new quota projection validates. */
    rebindGlobal,
    journalEvents: (partition: string, request?: JournalEventPageRequest) =>
      readJournalEventPage(store, partition, request, blobs),
    async recoverAfterStartup() {
      terminalFiles.recoverMissingObligations();
      const effects = await obligations.completeOpen();
      // Only generations with unfinished work need recovery. No reconstruction
      // of every project's historical command store on restart.
      const rows = store
        .prepare(
          `SELECT DISTINCT pid FROM command WHERE live=1 AND state IN ('queued','running')
        UNION SELECT DISTINCT pid FROM interaction WHERE state='pending'`,
        )
        .all() as Array<{ pid: number }>;
      for (const { pid } of rows) {
        if (!isServedPid(store, pid)) continue;
        const generation = partitionById(store, pid)!;
        await threads.commandStore(generation).recoverAfterStartup();
        new SqlInteractionStore(store, threads.ledger(generation)).recoverAfterStartup();
      }
      threads.recoverRunlessTurns();
      const drafts = store
        .prepare(
          "SELECT DISTINCT pid FROM deferred_message WHERE state IN ('waiting','held') AND state='waiting'",
        )
        .all() as Array<{ pid: number }>;
      for (const { pid } of drafts)
        if (isServedPid(store, pid))
          threads.deferredStore(partitionById(store, pid)!).recoverAfterStartup();
      rebindGlobal();
      quota!.recoverAfterStartup();
      return effects;
    },
    /** Once a start has proved the store's integrity: crash residue, then the whole requests
     * that earlier engines also kept in the stream copies of their acceptances. */
    async reclaimAfterStartup(signal: AbortSignal) {
      await maintenance.sweepOrphans();
      const { dropped, freedBytes, kept } = await dropRepeatedRequests(
        store,
        blobs,
        maintenance.repeatedRequests,
        signal,
      );
      if (dropped || kept)
        options.log?.(
          `store maintenance: ${dropped} accepted requests now stored once (${freedBytes} bytes freed); ${kept} kept whole, unreadable or not what their command holds`,
        );
    },
    /** Caller closes transports/runners first, then this graph, then its store. */
    async close() {
      accounts.retire();
      await maintenance.stop();
      try {
        await store.drainPublications();
        await store.flushed();
        // That proof clears its obligations one turn later, and they hand files to the drain.
        await nextTurn();
      } finally {
        try {
          await resources.drainCleanup();
        } finally {
          obligations.close();
        }
      }
    },
  };
}
