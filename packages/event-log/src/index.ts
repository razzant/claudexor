import type { FinalMessagesOutcome, RunEvent, RunEventType } from "@claudexor/schema";
import { RunEvent as RunEventSchema } from "@claudexor/schema";
import { dirname, resolve } from "node:path";
import { appendLine, measureWork, nowIso, orderedAppender } from "@claudexor/util";
import {
  lastSeqInFile,
  readEventFile,
  terminalEventInFile,
  terminalTypeOf,
  withUnlanded,
} from "./event-file.js";
import { isFinalMessage } from "./final-messages.js";
import { activeEventLogs } from "./live-writers.js";
import {
  assertNoPendingEventWrites,
  eventFileBytes,
  stageTerminal,
  terminalEventForCommit,
  undoTerminalPreparation,
  type PreparedTerminal,
} from "./terminal-preparation.js";
import type {
  EventLogOptions,
  PreparedTerminalEvent,
  TerminalPersistenceHook,
  TerminalRunEventType,
  TerminalStagingHook,
} from "./types.js";
export { RETAINED_OUTPUT_PATH, retainedOutput, writeRetainedOutput } from "./retained-output.js";
export {
  EARLIER_ASSISTANT_OUTPUT_PATH,
  writeEarlierAssistantOutput,
} from "./earlier-assistant-output.js";
export { writeFinalMessages } from "./final-messages.js";
export { eventRowsWith, lastSeqInFile, terminalInTail, terminalTypeOf } from "./event-file.js";
export {
  appendRunEvent,
  appendRunEventLanded,
  emitBestEffort,
  lastRunEventSeq,
  liveRunEventSeq,
  readRunEvents,
} from "./live-writers.js";

export type {
  EventLogOptions,
  PreparedTerminalEvent,
  TerminalPersistenceHook,
  TerminalRunEventType,
  TerminalStagingHook,
} from "./types.js";

type Landing = {
  resolve(event: RunEvent): void;
  reject(error: unknown): void;
  bestEffort?: boolean;
};
type Written = (event: RunEvent) => void;
type TerminalHook<T> = (type: TerminalRunEventType, payload: Record<string, unknown>) => T;
type RefreshFinalMessages = () => FinalMessagesOutcome | undefined;

/**
 * Canonical append-only JSONL stream for one run; answers and summaries are projections.
 * Its monotonic `seq` fences SSE resume and detail snapshots. Reopening or an
 * out-of-band append resumes from the durable file tail.
 */
export class EventLog {
  /** Absolute, as the live-writer registry and the ordered appender key it. */
  readonly path: string;
  private nextSeq: number;
  private deferTerminalEvents = false;
  private deferredTerminal: { type: RunEventType; payload: Record<string, unknown> } | null = null;
  private terminalCommittedFlag = false;
  private terminalCommitInProgress = false;
  private terminalWriterPoisoned = false;
  private publication?: Promise<RunEvent>;
  private terminalPersistence?: TerminalPersistenceHook;
  private terminalStaging?: TerminalStagingHook;
  /** A terminal is being committed through `emitTerminal`; ordinary events may append. */
  private terminalStaged = false;
  private prepareOutput?: TerminalHook<void>;
  private beforeTerminal?: TerminalHook<PreparedTerminalEvent | void>;
  private refreshFinalMessages?: RefreshFinalMessages;
  private eventLoss = false;
  private finalMessagesCurrent = false;
  /** Queued mode: stamped events whose lines have not landed, in seq order (else null). */
  private readonly unlanded: RunEvent[] | null;
  /** Queued mode: the highest seq whose line has landed. */
  private landedSeq: number;
  /** `dispose` was called while lines were in flight; it completes when they land. */
  private disposeWhenLanded = false;

  constructor(
    path: string,
    private readonly runId: string,
    private readonly taskId: string,
    /**
     * Durable in-process authority. Non-terminal events reach it after their
     * per-run append; terminal events reach it first so crash recovery can
     * reconstruct the canonical receipt and per-run tail from the journal.
     */
    private readonly onPersist?: (event: RunEvent) => void,
    /**
     * Thread this run is a turn of, when any. Stamped on every event so the global event
     * multiplex routes live progress to a chat surface without a reverse job lookup.
     */
    private readonly threadId?: string,
    /** Best-effort live observer, invoked only after terminal finalization. */
    private readonly onPublish?: (event: RunEvent) => void,
    options: EventLogOptions = {},
  ) {
    this.path = resolve(path);
    // The live owner is checked before the tail is read: a live queued writer's
    // file may still be missing lines it has stamped.
    const live = activeEventLogs.get(this.path);
    if (live && !live.releaseRecoveredTerminalFence()) {
      throw new Error("an active EventLog already owns this event path");
    }
    this.nextSeq = lastSeqInFile(this.path) + 1;
    this.landedSeq = this.nextSeq - 1;
    this.unlanded = options.queued ? [] : null;
    this.terminalCommittedFlag = terminalEventInFile(this.path);
    if (!this.terminalCommittedFlag) activeEventLogs.set(this.path, this);
  }

  /** Out-of-band writers can stamp from the file tail only after the last
   * queued line lands and terminal publication or recovery releases the path. */
  dispose(): void {
    if (this.terminalWriterPoisoned && !this.terminalCommittedFlag) return;
    if (this.terminalStaged || this.terminalCommitInProgress || this.unlanded?.length) {
      this.disposeWhenLanded = true;
      return;
    }
    if (activeEventLogs.get(this.path) === this) activeEventLogs.delete(this.path);
  }

  /** Hold the terminal until the Delegate drain's last budget.cash lands.
   * Only emitTerminal commits the held event. */
  deferTerminal(): void {
    this.deferTerminalEvents = true;
  }

  clearDeferredTerminal(): void {
    this.deferredTerminal = null;
  }

  /** The terminal held by `deferTerminal()` and not yet flushed, if any (a copy). */
  deferredTerminalPending(): { type: RunEventType; payload: Record<string, unknown> } | null {
    return this.deferredTerminal ? { ...this.deferredTerminal } : null;
  }

  /**
   * Register the engine's once-only terminal preparation hook: it builds the canonical receipt
   * in memory before the durable authority accepts the terminal; commit follows, before file-tail/live observers.
   */
  setBeforeTerminal(
    hook: TerminalHook<PreparedTerminalEvent | void>,
    prepareOutput?: TerminalHook<void>,
    refreshFinalMessages?: RefreshFinalMessages,
  ): void {
    this.beforeTerminal = hook;
    this.prepareOutput = prepareOutput;
    this.refreshFinalMessages = refreshFinalMessages;
  }

  /** Whether this writer has durably committed its exactly-once terminal. */
  terminalCommitted(): boolean {
    return this.terminalCommittedFlag;
  }

  /** @internal Late message receipts wait for the committed file tail. */
  terminalPublication(): Promise<RunEvent> | undefined {
    return this.publication;
  }

  /** A log with a persistence hook commits only through emitTerminal. */
  setTerminalPersistence(hook: TerminalPersistenceHook): void {
    this.terminalPersistence = hook;
  }

  /** Stage a terminal's durable bytes off the request thread before its commit
   * (`emitTerminal`, `commitDeferredTerminal`). */
  setTerminalStaging(hook: TerminalStagingHook): void {
    this.terminalStaging = hook;
  }

  /** Highest seq whose line this writer has appended (queued mode: landed):
   * its in-memory counter, no file read. */
  lastSeq(): number {
    return this.unlanded ? this.landedSeq : this.nextSeq - 1;
  }

  /** Append a typed run event. Validates against the schema before writing. */
  emit(type: RunEventType, payload: Record<string, unknown> = {}, publish = true): RunEvent {
    return this.emitEvent(type, payload, publish);
  }

  /** Await the line and its `onPersist`. Only this caller hears a landing failure.
   * `written` signals file replay is possible even if the sink then fails.
   * To also await close, register a `settled` barrier in the same turn. */
  emitLanded(
    type: Exclude<RunEventType, TerminalRunEventType>,
    payload: Record<string, unknown> = {},
    publish = true,
    written?: Written,
  ): Promise<RunEvent> {
    return new Promise((resolve, reject) => {
      if (this.unlanded) this.emitEvent(type, payload, publish, { resolve, reject }, written);
      else resolve(this.emitEvent(type, payload, publish, undefined, written));
    });
  }

  /** @internal An aside leaves held failures for the run. Only unawaited
   * diagnostics and audits also opt out of held close errors (#704). */
  emitAside(
    type: Exclude<RunEventType, TerminalRunEventType>,
    payload: Record<string, unknown>,
    landing: Landing,
  ): RunEvent {
    const event = this.emitEvent(type, payload, true, { ...landing, aside: true });
    if (!this.unlanded) landing.resolve(event);
    return event;
  }

  private emitEvent(
    type: RunEventType,
    payload: Record<string, unknown>,
    publish: boolean,
    landing?: Landing & { aside?: boolean },
    written?: Written,
  ): RunEvent {
    return measureWork("journal.append", () => {
      this.assertEmittable();
      const terminalType = terminalTypeOf(type);
      if (terminalType && this.terminalStaged) {
        throw new Error("run terminal event commit is already in progress");
      }
      // Report any unobserved queued failure once to this run’s producer.
      if (this.unlanded && !landing?.aside) {
        try {
          orderedAppender.throwHeld(this.path);
        } catch (error) {
          if (!terminalType) this.recordEventLoss();
          throw error;
        }
      }
      if (this.deferTerminalEvents && terminalType) {
        if (this.deferredTerminal) throw new Error("run terminal event was emitted more than once");
        this.deferredTerminal = { type, payload };
        return this.stamp(type, payload);
      }
      if (terminalType) return this.commitNow(terminalType, payload, publish);
      const event = this.stamp(type, payload);
      if (this.unlanded) {
        try {
          orderedAppender.append(this.path, `${JSON.stringify(event)}\n`, {
            landed: () =>
              measureWork("journal.append", () => this.persistEvent(event, publish, written)),
            lost: () => this.lost(),
            aside: landing?.aside === true,
            bestEffort: landing?.bestEffort,
            waiter: landing && { resolve: () => landing.resolve(event), reject: landing.reject },
          });
        } catch (error) {
          this.recordEventLoss();
          throw error;
        }
        this.nextSeq += 1;
        this.unlanded.push(event);
        return event;
      }
      this.persistEvent(event, publish, written);
      return event;
    });
  }

  /** The file and its durable sink establish a landing; live observers are best effort. */
  private persistEvent(event: RunEvent, publish: boolean, written?: Written): void {
    try {
      if (this.unlanded) {
        this.unlanded.shift();
        this.landedSeq = event.seq ?? this.landedSeq;
      } else {
        appendLine(this.path, JSON.stringify(event));
        this.nextSeq += 1;
      }
      written?.(event);
      if (this.finalMessagesCurrent && isFinalMessage(event)) this.finalMessagesCurrent = false;
      this.onPersist?.(event);
      this.publish(event, publish);
    } catch (error) {
      this.recordEventLoss();
      throw error;
    } finally {
      this.releaseWhenLanded();
    }
  }

  private publish(event: RunEvent, publish: boolean): void {
    try {
      if (publish) this.onPublish?.(event);
    } catch {
      /* durable replay remains authoritative */
    }
  }

  private recordEventLoss(): void {
    this.eventLoss = true;
    this.finalMessagesCurrent = false;
  }

  /** A queued line did not reach the file whole (its write failed; later ones fail too); the
   * counter continues after the last landed line, so no seq is reused. */
  private lost(): void {
    this.recordEventLoss();
    this.unlanded!.shift();
    if (this.unlanded!.length === 0) this.nextSeq = this.landedSeq + 1;
    this.releaseWhenLanded();
  }

  private releaseWhenLanded(): void {
    if (!this.disposeWhenLanded || this.unlanded!.length > 0) return;
    this.disposeWhenLanded = false;
    this.dispose();
  }

  /** Drain queued writes before preparation and again after staging. Ordinary
   * events during staging take earlier seqs without changing the verdict.
   * Without staging or a queue, commit before yielding. After commit hold the
   * writer until the sink finishes publishing the receipt and terminal. */
  async emitTerminal(
    type: TerminalRunEventType,
    payload: Record<string, unknown> = {},
    publish = true,
  ): Promise<RunEvent> {
    const stage = this.terminalStaging;
    const queued = this.unlanded;
    this.assertEmittable();
    if (this.terminalStaged) throw new Error("run terminal event commit is already in progress");
    if (!stage && !queued && !this.terminalPersistence)
      return this.commitNow(type, payload, publish);
    // Raised before the first await, so no callback during it commits a terminal.
    this.terminalStaged = true;
    try {
      // Each wait ends in the synchronous step it guards, so a line emitted while
      // a barrier settled is awaited too, never landing after the terminal
      // (#704). Only this log's queue is rechecked: a side journal appended after
      // the last barrier may still be in flight at the commit (no reader needs it).
      if (queued)
        do await this.runSettled();
        while (queued.length > 0);
      this.finalMessagesCurrent = true;
      this.prepareOutput?.(type, payload);
      if (queued)
        do await this.runSettled();
        while (queued.length > 0);
      const terminal = this.prepareTerminal(type, payload);
      this.terminalCommitInProgress = false;
      if (stage) await stageTerminal(stage, terminal);
      let revised: FinalMessagesOutcome | undefined;
      try {
        if (queued)
          do await this.runSettled();
          while (queued.length > 0);
        // A final can also land while a refresh's diagnostic drains. Refresh
        // the document until its pointer is current, keeping the staged verdict.
        while (!this.finalMessagesCurrent) {
          this.finalMessagesCurrent = true;
          revised = this.refreshFinalMessages?.();
          while (queued?.length) await this.runSettled();
          if (!revised || revised.state === "unavailable") break;
        }
      } catch (error) {
        this.rollbackTerminal(eventFileBytes(this.path), terminal.prepared, error);
      }
      this.terminalStaged = false;
      const event = this.commitTerminal(terminal, publish, revised);
      return this.publication ?? event;
    } finally {
      this.terminalStaged = false;
      if (this.disposeWhenLanded) this.dispose();
    }
  }

  /** Commit the terminal held by `deferTerminal()` through `emitTerminal`, so
   * its bytes are staged first when a staging hook is set. The hold stays, and
   * so does the terminal until it commits: a commit that throws leaves it
   * pending for the flush that follows (#704). */
  async commitDeferredTerminal(): Promise<RunEvent | null> {
    const pending = this.deferredTerminal;
    return pending
      ? this.emitTerminal(pending.type as TerminalRunEventType, pending.payload)
      : null;
  }

  /** The barrier of every ordered append under the run directory made before
   * this call. Rejects with a failure nobody awaited. */
  private runSettled(): Promise<void> {
    return orderedAppender.settledUnder(dirname(this.path));
  }

  /** Only an idle writer without an external terminal sink may commit inline. */
  private commitNow(
    terminalType: TerminalRunEventType,
    payload: Record<string, unknown>,
    publish: boolean,
  ): RunEvent {
    if (this.terminalPersistence)
      throw new Error("a terminal persistence hook requires emitTerminal");
    assertNoPendingEventWrites(this.unlanded);
    // Derived output may announce its file before the terminal seq is frozen.
    this.finalMessagesCurrent = true;
    this.prepareOutput?.(terminalType, payload);
    const revised = this.finalMessagesCurrent ? undefined : this.refreshFinalMessages?.();
    assertNoPendingEventWrites(this.unlanded);
    return this.commitTerminal(this.prepareTerminal(terminalType, payload), publish, revised);
  }

  private assertEmittable(): void {
    if (this.terminalCommittedFlag) throw new Error("run terminal event is already committed");
    if (this.terminalWriterPoisoned) {
      throw new Error("run terminal writer is poisoned after an incomplete rollback");
    }
    if (this.terminalCommitInProgress) {
      throw new Error("run terminal event commit is already in progress");
    }
    // Released by `dispose` with no terminal: the file tail stamps the run's seqs now (#704).
    if (activeEventLogs.get(this.path) !== this) throw new Error("run event writer was released");
  }

  private stamp(type: RunEventType, payload: Record<string, unknown>): RunEvent {
    return RunEventSchema.parse({
      seq: this.nextSeq,
      ts: nowIso(),
      run_id: this.runId,
      task_id: this.taskId,
      ...(this.threadId ? { thread_id: this.threadId } : {}),
      type,
      payload: payload,
    });
  }

  /** Freeze a terminal: its event and receipt. The fence stays up until the
   * commit; a failed preparation rolls back and rethrows. */
  private prepareTerminal(
    terminalType: TerminalRunEventType,
    payload: Record<string, unknown>,
  ): PreparedTerminal {
    let prepared: PreparedTerminalEvent | void = undefined;
    let event = this.stamp(terminalType, payload);
    // Snapshot before terminal preparation: the hook may materialize sibling
    // artifacts, but the event file rollback boundary is the pre-hook state.
    const previousBytes = eventFileBytes(this.path);
    // Fence re-entrant emits during preparation and again at commit.
    this.terminalCommitInProgress = true;
    // Keep the hook until commit so a rollback can retry the entire preparation.
    try {
      prepared = this.beforeTerminal?.(terminalType, event.payload);
      // Terminal preparation may canonicalize facts after consulting immutable
      // artifacts. Commit the corresponding event type and payload as one
      // validated unit so the receipt, durable event, and live publication
      // cannot disagree.
      event = RunEventSchema.parse(
        prepared ? { ...event, type: prepared.type, payload: prepared.payload } : event,
      );
    } catch (error) {
      this.rollbackTerminal(previousBytes, prepared, error);
    }
    return { event, prepared, previousBytes };
  }

  private commitTerminal(
    terminal: PreparedTerminal,
    publish: boolean,
    revised: FinalMessagesOutcome | undefined,
  ): RunEvent {
    const { prepared } = terminal;
    // Ordinary events appended while staging awaited precede the terminal.
    const moved = terminal.event.seq !== this.nextSeq;
    const event = terminalEventForCommit(terminal.event, this.nextSeq, revised);
    const previousBytes = moved ? eventFileBytes(this.path) : terminal.previousBytes;
    this.terminalCommitInProgress = true;
    if (this.terminalPersistence) {
      let persisted: ReturnType<TerminalPersistenceHook>;
      try {
        persisted = this.terminalPersistence(event, prepared?.telemetry ?? null);
      } catch (error) {
        this.rollbackTerminal(previousBytes, prepared, error);
      }
      if (persisted.state === "pending") this.poisonAfterDurableCommit(persisted.error);
      if (persisted.state === "publishing") {
        this.publication = persisted.completion.then(
          () => this.finishTerminal(event, publish),
          (error) => this.poisonAfterDurableCommit(error),
        );
        return event;
      }
    } else {
      let durableAuthorityCommitted = false;
      try {
        this.onPersist?.(event);
        durableAuthorityCommitted = this.onPersist !== undefined;
      } catch (error) {
        this.rollbackTerminal(previousBytes, prepared, error);
      }
      try {
        prepared?.commit?.();
        appendLine(this.path, JSON.stringify(event));
      } catch (error) {
        if (durableAuthorityCommitted) this.poisonAfterDurableCommit(error);
        this.rollbackTerminal(previousBytes, prepared, error);
      }
    }
    return this.finishTerminal(event, publish);
  }

  private finishTerminal(event: RunEvent, publish: boolean): RunEvent {
    this.publication = undefined;
    this.nextSeq += 1;
    this.landedSeq = event.seq ?? this.landedSeq;
    // Only now may observers see the terminal.
    this.terminalCommittedFlag = true;
    this.deferredTerminal = null;
    this.terminalCommitInProgress = false;
    this.beforeTerminal = undefined;
    this.dispose();
    this.publish(event, publish);
    return event;
  }

  private poisonAfterDurableCommit(originalError: unknown): never {
    this.terminalWriterPoisoned = true;
    this.terminalCommitInProgress = false;
    this.beforeTerminal = undefined;
    this.publication = undefined;
    // Legacy onPersist repairs inline. SQL signals recovery explicitly below.
    if (!this.terminalPersistence)
      setImmediate(() => this.releaseRecoveredTerminalFence()).unref?.();
    throw Object.assign(
      new AggregateError(
        [originalError],
        "durable terminal authority committed but local finalization failed; restart required",
      ),
      {
        code: "terminal_recovery_required",
        releaseRecoveredWriter: () => this.releaseWriter(),
        status: 503,
        retryable: false,
      },
    );
  }

  /** @internal Release a poisoned live owner once journal recovery repairs its tail. */
  releaseRecoveredTerminalFence(): boolean {
    // Only the SQL publisher knows that its second commit succeeded.
    if (this.terminalPersistence || !this.terminalWriterPoisoned || !terminalEventInFile(this.path))
      return false;
    this.releaseWriter();
    return true;
  }

  private releaseWriter(): void {
    this.terminalCommittedFlag = true;
    this.dispose();
  }

  /** After a drain only landed bytes can lie past the rollback boundary. */
  private rollbackTerminal(
    previousBytes: number | null,
    prepared: PreparedTerminalEvent | void,
    originalError: unknown,
  ): never {
    const rollbackErrors = undoTerminalPreparation(this.path, previousBytes, prepared);
    if (rollbackErrors.length > 0) {
      // A partial rollback means neither retry nor an out-of-band append can
      // safely infer the terminal boundary. Keep this live writer registered
      // as an explicit poison fence until the owning process fails closed.
      this.terminalWriterPoisoned = true;
      this.terminalCommitInProgress = false;
      throw new AggregateError(
        [originalError, ...rollbackErrors],
        "terminal event commit failed and rollback was incomplete",
      );
    }
    this.terminalCommitInProgress = false;
    if (this.disposeWhenLanded) this.dispose();
    throw originalError;
  }

  /** Read and parse all events (skipping malformed lines, which are surfaced
   * separately), followed by those stamped and not yet landed. A failed
   * landing on this writer is evidence even when every surviving line parses. */
  readAll(): { events: RunEvent[]; malformed: number; eventLoss?: boolean } {
    const read = withUnlanded(readEventFile(this.path), this.unlanded ?? []);
    return this.eventLoss ? { ...read, eventLoss: true } : read;
  }
}
