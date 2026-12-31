import { safeProblemMessage } from "@claudexor/util";
import {
  isRunResultPublished,
  needsTerminalRecovery,
  RunEvent,
  type RunTelemetry,
  type TurnEnqueueProblem,
} from "@claudexor/schema";
import {
  commandDigests,
  validateCommandKey,
  type AcceptCommand,
  type FindCommand,
} from "../command-store.js";
import { journaledRunEventCopy } from "../journaled-run-events.js";
import type { JobRecord } from "../job-record.js";
import type { AcceptHooks, CommandStorePort } from "../store-contracts.js";
import {
  recoveredTerminalFacts,
  terminalCommandResult,
  terminalRecord,
  terminalResultMatches,
} from "../terminal-authority.js";
import { acceptedCopy } from "./accepted-copies.js";
import type { BlobFiles } from "./blob-files.js";
import {
  applyCommandInTx,
  clearPublishedRecoveryError,
  commandMetadata,
  commandRow,
  commandSummary,
  hydrateCommand,
  prepareCommandRow,
  type CommandRow,
} from "./command-rows.js";
import { SqlCommandPruner } from "./command-prune.js";
import { collectReleasedBodies, eventBody, SqlEventLedger } from "./event-store.js";
import { bindIdempotencyInTx, lookupIdempotency } from "./idempotency.js";
import { admitStartClaimInTx, matchStartClaim } from "./start-claims.js";
import {
  MutationPostCommitError,
  requireTransaction,
  runMutation,
  type MutationContext,
} from "./mutation.js";
import type { Obligations } from "./obligations.js";
import type { PartitionGeneration } from "./partitions.js";
import type { EngineStore } from "./store.js";
import type { SqlTerminalFiles } from "./terminal-files.js";
import { applyTerminalInTx, storedTerminal } from "./run-events.js";
import { markTurnDispatchedInTx, recordTurnRefusalInTx } from "./thread-rows.js";
import {
  claimResourceUsesInTx,
  referencedResourceIds,
  turnDispatchUses,
  type ResourceUseHolder,
} from "./resource-uses.js";

/** A purged thread is terminal: no new work of it is accepted. Its accepted
 * commands still answer their replay, which every caller looks up first, and a
 * `delivery` command (apply, discard, revert or a message receipt of a run's
 * retained result) is not new work, so it stays as available as before purge. */
function assertThreadAdmits(tx: MutationContext, row: CommandRow): void {
  if (row.kind === "delivery" || row.thread_id === null) return;
  const thread = tx.prepare("SELECT state FROM thread WHERE id=?").get(row.thread_id) as
    { state: string } | undefined;
  if (thread?.state === "purged")
    throw Object.assign(new Error(`thread ${row.thread_id} was purged; it admits no new work`), {
      code: "thread_purged",
      status: 409,
      retryable: false,
    });
}

/** Partition-scoped SQL command writes. Collection reads live in the separate
 * addressed query owner, not an enumerable in-memory command cache. */
export class SqlCommandStore implements CommandStorePort {
  private readonly events: SqlEventLedger;
  constructor(
    private readonly store: EngineStore,
    private readonly blobs: BlobFiles,
    readonly generation: Pick<PartitionGeneration, "pid" | "name" | "epoch">,
    private readonly options: {
      isLive: () => boolean;
      obligations: Obligations;
      terminalFiles: SqlTerminalFiles;
      pruner: SqlCommandPruner;
    },
  ) {
    this.events = new SqlEventLedger(store, blobs, generation);
  }

  accept(input: AcceptCommand, hooks?: AcceptHooks): { record: JobRecord; reused: boolean } {
    const prior = this.find(input);
    if (prior) return { record: prior, reused: true };
    const prepared = this.prepareAcceptance(input);
    return runMutation(this.store, (tx) => this.acceptInTx(tx, prepared, undefined, hooks?.admit));
  }

  /** All body preparation precedes the synchronous acceptance transaction. */
  prepareAcceptance(input: AcceptCommand) {
    const digests = commandDigests(this.generation.name, input);
    const record = this.acceptanceRecord(input);
    const prepared = this.prepare(
      record,
      undefined,
      input.operation ?? "run.create",
      input.clientId,
    );
    const event = this.events.prepare(
      "command.accepted",
      acceptedCopy(record, digests, prepared.params!),
    );
    return { input: structuredClone(input), digests, record, prepared, event };
  }

  /** Compose acceptance with its owner's other row reducers; never starts a
   * transaction or publishes a queue entry. Replay remains first. `resourcesFrom`:
   * the accepted owner whose managed resources this command inherits (a draft); a
   * thread turn's first dispatch inherits the turn's own (`turnDispatchUses`). Only
   * product work references resources: a delivery of a run's retained result (whose
   * params are that run's) and model or maintenance commands take no hold. */
  acceptInTx(
    tx: MutationContext,
    acceptance: ReturnType<SqlCommandStore["prepareAcceptance"]>,
    resourcesFrom?: ResourceUseHolder,
    admit?: () => void,
  ) {
    requireTransaction(tx);
    const { input, digests, record, prepared, event } = acceptance;
    const prior = this.find(input);
    if (prior) return { record: prior, reused: true };
    assertThreadAdmits(tx, prepared.row);
    const operation = input.operation ?? "run.create";
    const { turn_id: turnId, thread_id: threadId, kind } = prepared.row;
    if (
      (operation === "thread.turn.create" && (!turnId || !threadId || kind !== "product")) ||
      (input.startClaim !== undefined &&
        operation === "run.create" &&
        (turnId || threadId || kind !== "product"))
    )
      throw Object.assign(new Error("the start operation does not match its target"), {
        status: 400,
      });
    // The start claim of this exact request (razzant/ouroboros#5147) is consumed here or refuses.
    const plainDispatchRefusal =
      (operation === "run.create" || operation === "thread.turn.create") &&
      admitStartClaimInTx(tx, {
        pid: this.generation.pid,
        operation,
        ...digests,
        ...(input.startClaim === undefined ? {} : { claimId: input.startClaim }),
        target:
          operation === "thread.turn.create" && turnId
            ? { kind: "turn", id: turnId }
            : { kind: "command", id: record.id },
        ...(operation === "thread.turn.create" && turnId && threadId
          ? { firstTurnJob: { id: record.id, threadId } }
          : {}),
        now: record.createdAt,
      });
    if (prepared.row.kind === "product") {
      const refs = (record.params as { attachments?: unknown } | null)?.attachments;
      const turn = turnDispatchUses(tx, prepared.row.turn_id);
      claimResourceUsesInTx(
        tx,
        { owner: "command", id: record.id },
        [...new Set([...referencedResourceIds(refs), ...turn.ids])],
        resourcesFrom ?? turn.from,
      );
      if (plainDispatchRefusal) throw plainDispatchRefusal;
      if (turnId)
        markTurnDispatchedInTx(
          tx,
          this.blobs,
          this.generation,
          turnId,
          record.createdAt,
          operation === "thread.turn.create" && turn.stalePreJobRefusal === true,
        );
    }
    // The last check before the rows: a refusal rolls the whole acceptance back.
    admit?.();
    applyCommandInTx(tx, prepared, "accept");
    bindIdempotencyInTx(tx, {
      owner: "command",
      pid: this.generation.pid,
      ...digests,
      operation: input.operation ?? "run.create",
      targetId: record.id,
      createdAt: record.createdAt,
    });
    this.events.appendInTx(tx, event);
    tx.changes.blobChanged(prepared.row.params_sha, prepared.row.result_sha);
    return { record, reused: false };
  }

  private acceptanceRecord(input: AcceptCommand): JobRecord {
    return {
      id: input.id,
      state: "queued",
      params: structuredClone(input.params),
      createdAt: this.store.now().toISOString(),
    };
  }

  /**
   * Off the request thread, before the synchronous `accept`: write the large
   * bodies it will own (`BlobFiles.stageBody`), so its same-tick preparation
   * finds them. Best effort; replay, admission and the write stay with `accept`.
   */
  stageAcceptance(input: AcceptCommand): Promise<void> {
    return this.stageBodies(() => this.rowBodies(this.acceptanceRecord(input)));
  }

  /** The `update` twin of `stageAcceptance`, for bodies known before the update. */
  async stageUpdate(id: string, patch: Partial<JobRecord>): Promise<void> {
    await this.stageBodies(() => {
      const row = commandRow(this.store, id, this.generation.pid);
      if (!row) return [];
      const next = this.nextRecord(row, patch);
      const { params: _params, ...record } = next;
      return [...this.rowBodies(next, row), eventBody({ record })];
    });
  }

  private async stageBodies(bodies: () => Uint8Array[]): Promise<void> {
    let staged: Uint8Array[];
    try {
      staged = bodies();
    } catch {
      return; // the synchronous mutation decides and reports
    }
    await Promise.all(staged.map((bytes) => this.blobs.stageBody(bytes)));
  }

  /** The bodies a row write of `record` prepares, collected instead of written. */
  private rowBodies(record: JobRecord, previous?: CommandRow): Uint8Array[] {
    const bodies: Uint8Array[] = [];
    prepareCommandRow(
      record,
      { pid: this.generation.pid, live: true, operation: "stage", clientId: null, previous },
      (bytes) => {
        bodies.push(bytes);
        return { sha256: "", size: bytes.byteLength, inline: null, file: null, generation: null };
      },
    );
    return bodies;
  }

  find(input: FindCommand): JobRecord | null {
    validateCommandKey(input.idempotencyKey);
    const { keyDigest, requestDigest } = commandDigests(this.generation.name, input);
    const operation = input.operation ?? "run.create";
    const claim = input.startClaim;
    const check = (target?: string | null) => {
      if (claim === undefined) return;
      if (operation !== "run.create" && operation !== "thread.turn.create")
        throw Object.assign(new Error("start claim cannot be used for this operation"), {
          status: 400,
        });
      matchStartClaim(
        this.store,
        claim,
        { pid: this.generation.pid, operation, keyDigest, requestDigest },
        typeof target === "string" ? { kind: "command", id: target } : target,
      );
    };
    check();
    const binding = lookupIdempotency(
      this.store,
      { owner: "command", pid: this.generation.pid, keyDigest },
      requestDigest,
    );
    check(binding?.targetId ?? null);
    if (!binding) return null;
    const record = this.get(binding.targetId);
    if (!record)
      throw new Error(`idempotency record points to missing command ${binding.targetId}`);
    return record;
  }

  get(id: string): JobRecord | undefined {
    const row = commandRow(this.store, id, this.generation.pid);
    return row ? hydrateCommand(row, this.blobs) : undefined;
  }

  flushed(): Promise<void> {
    return this.store.flushed();
  }

  update(
    id: string,
    patch: Partial<JobRecord>,
    onCommitted?: (record: JobRecord) => void,
    refusal?: TurnEnqueueProblem,
  ): JobRecord {
    const row = commandRow(this.store, id, this.generation.pid);
    if (!row) throw new Error(`no such job: ${id}`);
    return this.writeUpdate(row, this.nextRecord(row, patch), undefined, onCommitted, refusal);
  }

  /** The record an update writes: the patch over the row, with a durable
   * terminal's RunFacts outcome winning over the patch. */
  private nextRecord(row: CommandRow, patch: Partial<JobRecord>): JobRecord {
    const terminal = row.run_id
      ? storedTerminal(this.store, row.run_id, this.generation.pid)
      : undefined;
    // Even the runner's final detail update can arrive after the request file failed.
    const current = hydrateCommand(row, this.blobs, terminal ? "result" : "all");
    let next: JobRecord = {
      ...current,
      ...structuredClone(patch),
      id: current.id,
      params: current.params,
    };
    if (terminal && Object.hasOwn(terminal.payload, "run_facts")) {
      const { facts } = recoveredTerminalFacts(current, terminal);
      // A Stop cannot publish a private verdict or withdraw a public one.
      if (isRunResultPublished(current)) {
        if (patch.errorCode === "terminal_recovery_required") return current;
      } else if (this.options.terminalFiles.pending(current.runId!)) {
        if (patch.errorCode !== "terminal_recovery_required") return current;
        const lifecycle = facts.outcome.lifecycle;
        const reason = patch.errorContext?.reason ?? current.errorContext?.reason ?? patch.error;
        return {
          ...current,
          state: "interrupted",
          finishedAt: terminal.ts,
          result: undefined,
          errorCode: patch.errorCode,
          errorStatus: 503,
          errorRetryable: false,
          error: `terminal_recovery_required: run ${current.runId} recorded ${lifecycle}. Restore storage and restart. ${reason ?? ""}`,
          errorContext: {
            reason,
            runId: current.runId,
            lifecycle,
            terminalReason: facts.outcome.reason,
          },
        };
      }
      const extra =
        next.result && typeof next.result === "object" && !Array.isArray(next.result)
          ? next.result
          : {};
      next = {
        ...next,
        state: facts.outcome.lifecycle,
        finishedAt: terminal.ts,
        result: { ...extra, ...terminalCommandResult(current, facts) },
      };
    }
    return next;
  }

  prune(ids: readonly string[]): void {
    this.options.pruner.prune(ids, this.generation.pid);
  }

  prunedScopeRoots(): string[] {
    return (
      this.store.prepare("SELECT root FROM pruned_root ORDER BY root").all() as Array<{
        root: string;
      }>
    ).map((row) => row.root);
  }

  /** Only SQL bodies need staging. Neither the request body nor its preview
   * belongs to the command.updated event. */
  stageTerminal(id: string, raw: RunEvent, _telemetry: RunTelemetry | null): Promise<void> {
    return this.stageBodies(() => {
      const row = commandRow(this.store, id, this.generation.pid);
      if (!row) return [];
      const event = RunEvent.parse(raw);
      const next = terminalRecord(commandMetadata(row), event);
      const { params: _params, ...record } = next;
      return [
        ...this.rowBodies(next, row),
        eventBody({ record }),
        eventBody(journaledRunEventCopy(event)),
      ];
    });
  }

  /** Freeze the decision synchronously, closing the deadline at COMMIT.
   * The command and both public stream copies stay behind the file barrier. */
  persistTerminal(
    id: string,
    raw: RunEvent,
    _telemetry: RunTelemetry | null,
    onCommitted?: () => void,
  ): { state: "publishing"; completion: Promise<void> } | { state: "pending"; error: unknown } {
    const event = RunEvent.parse(raw);
    const row = commandRow(this.store, id, this.generation.pid);
    if (!row) throw new Error(`no such job: ${id}`);
    const current = commandSummary(row);
    recoveredTerminalFacts(current, event);
    if (isRunResultPublished(current)) throw new Error("run terminal already committed");
    try {
      runMutation(
        this.store,
        (tx) => {
          applyTerminalInTx(tx, this.generation.pid, event);
          this.options.obligations.create("terminal_files", event.run_id, this.generation.pid, {});
        },
        onCommitted,
      );
    } catch (error) {
      if (error instanceof MutationPostCommitError) return { state: "pending", error };
      throw error;
    }
    return { state: "publishing", completion: this.publishTerminal(id, event.run_id) };
  }

  private async publishTerminal(id: string, runId: string): Promise<void> {
    const files = this.options.terminalFiles;
    const finish = (generation: number, event: RunEvent) => {
      // Re-read after the await. Prepare bodies and commit without yielding.
      const row = commandRow(this.store, id, this.generation.pid)!;
      const current = commandMetadata(row);
      if (isRunResultPublished(current)) {
        // An older engine could restore the command without its stream copy.
        const run = this.missingTerminalCopy(event);
        runMutation(this.store, (tx) => {
          if (run) this.events.appendInTx(tx, run);
          this.options.obligations.materializeInTx(tx, "terminal_files", runId, generation);
        });
        return;
      }
      this.writeUpdate(row, terminalRecord(current, event), { event, generation });
    };
    for (let attempt = 1; ; attempt++) {
      try {
        return await files.materialize(runId, finish);
      } catch (error) {
        // A cleanup error after readiness cannot justify another event.
        if (!files.pending(runId)) return;
        if (attempt === 3) throw error;
      }
    }
  }

  async recoverDurableTerminal(id: string, caller?: "runner"): Promise<JobRecord | null> {
    const row = commandRow(this.store, id, this.generation.pid);
    if (!row?.run_id) return null;
    const current = hydrateCommand(row, this.blobs, "result");
    if (!current.runId) return null;
    const terminal = storedTerminal(this.store, current.runId, this.generation.pid);
    if (!terminal) return null;
    if (!Object.hasOwn(terminal.payload, "run_facts")) {
      if (current.state !== "queued" && current.state !== "running") return current;
      return this.update(id, {
        state: "interrupted",
        error: "daemon restarted after a legacy terminal event without recoverable RunFacts",
        errorCode: "legacy_terminal_recovery_unavailable",
        errorStatus: 503,
        errorRetryable: false,
        finishedAt: this.store.now().toISOString(),
      });
    }
    const { facts } = recoveredTerminalFacts(current, terminal);
    const published = isRunResultPublished(current);
    const matches =
      current.state === facts.outcome.lifecycle &&
      terminalResultMatches(current.result, terminalCommandResult(current, facts));
    if (published && !matches)
      throw new Error("terminal command result conflicts with durable terminal authority");
    const restored = needsTerminalRecovery(current) && matches;
    if (restored) clearPublishedRecoveryError(this.store, row);
    const unfinished = !published && !restored;
    const obligation = this.options.obligations.get("terminal_files", current.runId);
    if (unfinished && obligation?.state === "materialized")
      return this.writeUpdate(row, terminalRecord(current, terminal), {
        event: terminal,
        generation: obligation.materializedGeneration!,
      });
    if (unfinished && !obligation)
      runMutation(this.store, () =>
        this.options.obligations.create("terminal_files", terminal.run_id, this.generation.pid, {}),
      );
    if (unfinished || obligation?.state === "pending") {
      try {
        await this.publishTerminal(id, terminal.run_id);
      } catch (error) {
        // Replaying a lost flusher proof can fail after readers already
        // collected the full runner result. Report that debt separately.
        if (unfinished) {
          const reason = safeProblemMessage((error as NodeJS.ErrnoException)?.code ?? error);
          const interrupted = this.update(id, {
            errorCode: "terminal_recovery_required",
            error: reason,
            errorContext: { reason },
          });
          // Startup reports the failed effect. The runner already has its settlement.
          if (caller === "runner") return interrupted;
        }
        throw error;
      }
    }
    return hydrateCommand(commandRow(this.store, id, this.generation.pid)!, this.blobs, "result");
  }

  async recoverAfterStartup(): Promise<void> {
    const rows = this.store
      .prepare("SELECT id FROM command WHERE pid=? AND live=1 AND state IN ('queued','running')")
      .all(this.generation.pid) as Array<{ id: string }>;
    for (const { id } of rows) {
      try {
        if (await this.recoverDurableTerminal(id)) continue;
      } catch (error) {
        const row = commandRow(this.store, id, this.generation.pid);
        if (row && needsTerminalRecovery(commandSummary(row))) continue;
        throw error;
      }
      this.update(id, {
        state: "interrupted",
        error: "daemon restarted before command completion was durably observed",
        finishedAt: this.store.now().toISOString(),
      });
    }
  }

  private prepare(
    record: JobRecord,
    previous?: CommandRow,
    operation = "legacy",
    clientId: string | null = null,
  ) {
    return prepareCommandRow(
      record,
      {
        pid: this.generation.pid,
        live: previous ? previous.live === 1 && this.options.isLive() : this.options.isLive(),
        operation,
        clientId,
        previous,
      },
      (bytes) => this.blobs.prepareBody(bytes),
    );
  }

  private missingTerminalCopy(event: RunEvent) {
    return this.store
      .prepare("SELECT 1 FROM event WHERE pid=? AND group_key=? LIMIT 1")
      .get(this.generation.pid, `r:${event.run_id}:t`)
      ? null
      : this.events.prepare("run.event", journaledRunEventCopy(event));
  }

  private writeUpdate(
    row: CommandRow,
    next: JobRecord,
    terminal?: { event: RunEvent; generation: number },
    onCommitted?: (record: JobRecord) => void,
    refusal?: TurnEnqueueProblem,
  ): JobRecord {
    const prepared = this.prepare(next, row);
    const { params: _params, ...record } = next;
    const event = this.events.prepare("command.updated", { record });
    const run = terminal && this.missingTerminalCopy(terminal.event);
    const committed = onCommitted && (() => onCommitted(next));
    runMutation(
      this.store,
      (tx) => {
        applyCommandInTx(tx, prepared, "update");
        this.events.appendInTx(tx, event);
        if (terminal) {
          if (run) this.events.appendInTx(tx, run);
          this.options.obligations.materializeInTx(
            tx,
            "terminal_files",
            terminal.event.run_id,
            terminal.generation,
          );
        }
        if (refusal && row.turn_id)
          recordTurnRefusalInTx(
            tx,
            this.blobs,
            this.generation,
            row.turn_id,
            refusal,
            "queued_stop",
          );
        tx.changes.blobChanged(
          row.params_sha,
          row.result_sha,
          prepared.row.params_sha,
          prepared.row.result_sha,
        );
      },
      committed,
    );
    if (row.result_sha && row.result_sha !== prepared.row.result_sha)
      collectReleasedBodies(this.store, this.blobs, [row.result_sha]);
    return next;
  }
}
