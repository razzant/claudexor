import { rpcProblem, storageOnlyFailure } from "./rpc-problem.js";
import { RunTimeLimits } from "./run-time-limits.js";
import type { RunTimeLimit } from "./run-time-limit.js";
import * as rd from "./run-deadline-scheduler.js";
import { outsideRunScope } from "@claudexor/core";
import { type Server, type Socket, createServer } from "node:net";
import { TerminalPruneCoalescer } from "./prune-coalescer.js";
import {
  type TurnEnqueueProblem as TurnEnqueueProblemValue,
  delegatedParentOf,
  normalizeCancelReasonCode,
  isTerminalLifecycle,
  type CancelReasonCode,
  type DaemonStopSender,
  type DeferredMessageStopReport,
  type RuntimeConcurrencyCaps,
  type ConcurrencyLimit,
  type JobAdmission,
} from "@claudexor/schema";
import { daemonHealth, daemonConcurrencyCaps, probe, type HealthOptions } from "./daemon-health.js";
import { RpcFollowers } from "./rpc-followers.js";
import { nowIso, pathExists } from "@claudexor/util";
import { DeferredMessages, type DeferredStartPreparation } from "./deferred-messages.js";
import { enqueueStaged } from "./enqueue-command.js";
import { commandStoreForId, type CommandBackend } from "./command-authority.js";
import { publicAcceptedCommand } from "./command-rpc.js";
import { parseCommandListQuery } from "./command-list-select.js";
import { clearStaleUnixSocketPath, listenOnDaemonEndpoint } from "./daemon-listen.js";
import { type DelegationAdmissionAuthority } from "./delegation-admission.js";
import { jobStateFromResult, publicJobRecord, threadIdOf, type JobRecord } from "./job-record.js";
import { reportPreRunRefusal, settleJobError, settledJobPatch } from "./job-settlement.js";
import {
  admissionActivity,
  admissionJob,
  holdingJobs,
  nextAdmission,
  queuedAdmission,
  type AdmissionJob,
} from "./job-admission.js";
import { DeadlineHolds } from "./deadline-holds.js";
import {
  daemonTokenMatches,
  recoveryOnlyRefusal,
  servingModeOf,
  type DaemonServingModeSnapshot,
} from "./serving-admission.js";
import { socketAlive } from "./socket-probe.js";
import { isWindowsPipePath } from "./token.js";
import {
  JobAbortController,
  dispatchShutdownRpc,
  type RuntimeReplacementAuthority,
} from "./daemon-shutdown-rpc.js";
export { jobStateFromResult, socketAlive, type JobRecord };

export interface RunContext {
  jobId: string;
  signal: AbortSignal;
  stopSender?: () => DaemonStopSender | undefined;
  registerTimeLimit?: (timer: RunTimeLimit) => void;
  deadlineScope?: rd.DeadlineScope;
  onRunStart: (info: { runId: string; taskId: string; runDir: string }) => void;
}

export type RunnerFn = (params: unknown, ctx: RunContext) => Promise<unknown>;

export interface DaemonOptions extends RuntimeReplacementAuthority, HealthOptions {
  socketPath: string;
  token: string;
  runner: RunnerFn;
  maxConcurrent?: ConcurrencyLimit;
  /** Startup-frozen admission and strategy caps; omission has no finite admission ceiling. */
  runtimeConcurrencyCaps?: RuntimeConcurrencyCaps;
  commands: CommandBackend;
  deferredStart?: () => DeferredStartPreparation | undefined;
  delegationAuthority?: DelegationAdmissionAuthority;
  maxHistory?: number;
  idempotencyRetentionMs?: number;
  now?: () => Date;
  /** Drop pending interactions on any terminal state so dead runs never advertise waiting_on_user. */
  onRunTerminal?: (runId: string, threadId?: string) => void;
  /** Best-effort observer after a durable terminal; it must not throw. */
  onCommandTerminal?: (record: JobRecord) => void;
  /** Called when a job carrying `params.turnId` fails before binding a run, to persist one sanitized
   * typed problem with its recovery fields. A queued Stop's is written in the Stop's own commit. */
  onTurnEnqueueFailed?: (turnId: string, problem: TurnEnqueueProblemValue) => void;
  /** Best-effort observer for background coalesced command-prune errors. */
  onMaintenanceError?: (error: unknown) => void;
  onShutdownRequested?: (sender: DaemonStopSender) => Promise<void>;
  onRuntimeReplacementRequested?: () => Promise<void>;
  runDeadlines?: rd.RunDeadlineOptions;
  /** Issue #165 D5 admission snapshot; absent embedders always serve normal. */
  servingMode?: DaemonServingModeSnapshot;
  /** Test-only barriers around command authority acquisition. */
  startupBarrier?: (
    barrier: "before_registry_load" | "after_registry_load",
  ) => void | Promise<void>;
}

/** Daemon scheduling uses run lifecycle (D8); outcome quality stays on RunFacts.
 * The injected Orchestrator owns work within a job. */
export class DaemonServer {
  private server?: Server;
  private readonly followers = new RpcFollowers();
  private readonly queue: AdmissionJob[] = [];
  private readonly activeJobs = new Map<string, AdmissionJob>();
  private readonly cancelled = new Map<string, CancelReasonCode | undefined>();
  private readonly holds: DeadlineHolds;
  private readonly controllers = new Map<string, JobAbortController>();
  private readonly timeLimits = new RunTimeLimits();
  readonly deadlines: rd.SchedulerDeadlines;
  private readonly activeTasks = new Map<string, Promise<void>>();
  private readonly taskFailures: unknown[] = [];
  private readonly commands: CommandBackend;
  private readonly pruneCoalescer = new TerminalPruneCoalescer(() => this.pruneHistory(), {
    isRecoveryOnly: () => servingModeOf(this.opts.servingMode) !== "normal",
    isStopping: () => this.stopping,
    hasMoreBacklog: () => this.commands.hasMoreBacklog?.() === true,
    onError: (error) => this.opts.onMaintenanceError?.(error),
  });
  readonly deferred: DeferredMessages;
  private readonly startedAt = Date.now();
  private stopping = false;
  private startPromise?: Promise<void>;
  private stopPromise?: Promise<void>;
  private resolveShutdown!: () => void;
  private readonly shutdownPromise = new Promise<void>((resolve) => {
    this.resolveShutdown = resolve;
  });

  constructor(private readonly opts: DaemonOptions) {
    this.concurrency = daemonConcurrencyCaps(opts);
    // A job a deadline held or ended leaves its place: the queue is offered again.
    const redrain = () => void (this.stopping || this.drain());
    this.holds = new DeadlineHolds({
      cancel: (id, patch) => void this.cancelJob(id, undefined, patch),
      queued: (id) => this.queue.some((job) => job.id === id),
      redrain,
    });
    this.deadlines = new rd.SchedulerDeadlines(opts.runDeadlines, opts, {
      cancel: (id, patch, cancelled) => this.holds.cancelExpired(id, patch, cancelled),
      abort: (id) => this.controllers.get(id)?.abort(rd.RUN_DEADLINE_EXPIRED),
      resume: (id) => (this.holds.release(id), redrain()),
    });
    this.commands = opts.commands;
    this.deferred = new DeferredMessages({
      commands: this.commands,
      preparation: () => this.opts.deferredStart?.(),
      active: (id) => this.activeJobs.has(id),
      stopped: (id) => this.cancelled.has(id),
      publish: (record) => this.publishQueued(this.deadlines.admitRecord(record)),
      successorDeadline: this.deadlines,
    });
  }

  async start(): Promise<void> {
    if (this.stopping) {
      throw Object.assign(new Error("daemon is stopping and cannot be started"), {
        code: "daemon_stopping",
        status: 503,
      });
    }
    this.startPromise ??= this.startOnce();
    await this.startPromise;
    if (this.stopping) {
      await this.stop();
      throw Object.assign(new Error("daemon startup was cancelled by shutdown"), {
        code: "daemon_stopping",
        status: 503,
      });
    }
  }

  private async startOnce(): Promise<void> {
    // Named pipes exist iff live; only Unix socket files need stale-path cleanup.
    const pipeEndpoint = isWindowsPipePath(this.opts.socketPath);
    if (
      (pipeEndpoint || pathExists(this.opts.socketPath)) &&
      (await socketAlive(this.opts.socketPath))
    ) {
      throw new Error(
        `a claudexor daemon is already listening on ${this.opts.socketPath}; stop it first`,
      );
    }
    await this.opts.startupBarrier?.("before_registry_load");
    if (this.stopping) throw this.stoppingError("daemon startup was cancelled before listen");
    // The recovery plane can listen before SQL opens; prune only after admission.
    if (servingModeOf(this.opts.servingMode) === "normal") this.pruneHistory();
    await this.opts.startupBarrier?.("after_registry_load");
    if (this.stopping) throw this.stoppingError("daemon startup was cancelled after registry load");
    if (!pipeEndpoint) clearStaleUnixSocketPath(this.opts.socketPath);
    if (this.stopping) throw this.stoppingError("daemon startup was cancelled before listen");
    this.server = createServer((sock) => this.onConnection(sock));
    await listenOnDaemonEndpoint(this.server, this.opts.socketPath, pipeEndpoint);
  }

  stop(sender?: DaemonStopSender): Promise<void> {
    this.stopping = true;
    this.stopPromise ??= this.stopOnce(false, sender);
    return this.stopPromise;
  }

  /** Physical store recovery may settle storage-only terminal failures once
   * every runner has exited; process/runner failures still refuse replacement. */
  stopForStoreRecovery(): Promise<void> {
    this.stopping = true;
    this.stopPromise ??= this.stopOnce(true);
    return this.stopPromise;
  }

  private async stopOnce(recoverStore = false, sender?: DaemonStopSender): Promise<void> {
    const unsaved = this.deferred.shutdown(() => {
      for (const controller of this.controllers.values()) controller.shutdown(sender);
    });

    const tasks = this.activeTasks.values();
    const settled = await Promise.allSettled([...tasks, this.deferred.drained()]);
    const rejected = settled.filter(
      (entry): entry is PromiseRejectedResult => entry.status === "rejected",
    );
    const failures = [...rejected.map((entry) => entry.reason), ...this.taskFailures, ...unsaved];
    if (
      this.activeJobs.size !== 0 ||
      failures.some((error) => !recoverStore || !storageOnlyFailure(error))
    ) {
      const first =
        rejected[0]?.reason ??
        this.taskFailures[0] ??
        unsaved[0] ??
        new Error(`daemon still owns ${this.activeJobs.size} active runner(s)`);
      throw Object.assign(
        new Error(
          `daemon shutdown drain failed: ${first instanceof Error ? first.message : String(first)}`,
        ),
        {
          code: "daemon_shutdown_unconfirmed",
          status: 503,
          cause: first,
        },
      );
    }
    // A signal may have fenced shutdown while listen() was still resolving.
    // Wait for that raw startup attempt, then close whatever listener exists;
    // start() observes `stopping` and refuses to advertise readiness.
    if (this.startPromise) {
      try {
        await this.startPromise;
      } catch {
        /* a failed startup has no usable listener to preserve */
      }
    }
    const serverClosed = new Promise<void>((resolve, reject) => {
      if (!this.server) return resolve();
      try {
        this.server.close((error) => (error ? reject(error) : resolve()));
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ERR_SERVER_NOT_RUNNING") resolve();
        else reject(error);
      }
    });

    this.pruneCoalescer.clear();
    this.holds.dispose();
    await this.deadlines.dispose();
    // Existing local RPC sockets can otherwise keep server.close() pending
    // forever. They are destroyed only after every accepted command settled.
    this.followers.destroyAll();
    await serverClosed;
    this.resolveShutdown();
  }

  /** Resolves when the daemon is shut down via RPC. */
  waitForShutdown(): Promise<void> {
    return this.shutdownPromise;
  }

  private onConnection(sock: Socket): void {
    this.followers.attach(sock, (line) => void this.handle(line, sock));
  }

  private send(sock: Socket, obj: unknown): void {
    this.followers.send(sock, obj);
  }

  private async handle(line: string, sock: Socket): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    const { id, method, params, token } = msg;
    if (!daemonTokenMatches(typeof token === "string" ? token : "", this.opts.token)) {
      this.send(sock, { id, error: { message: "unauthorized" } });
      return;
    }
    try {
      this.send(sock, { id, result: await this.dispatch(method, params) });
    } catch (err) {
      this.send(sock, { id, error: rpcProblem(err) });
    }
  }

  /** The one RPC dispatcher: the token-checked socket handler and the daemon's
   * in-process `DaemonLocalClient` both enter here with JSON wire values. */
  async dispatch(method: string, params: any): Promise<unknown> {
    const shutdown = dispatchShutdownRpc(
      method,
      params,
      this.queue.length + this.activeJobs.size + this.activeTasks.size,
      () => this.commands.queries.active(),
      this.opts.onShutdownRequested ?? ((sender) => this.stop(sender)),
      this.opts.onRuntimeReplacementRequested,
      this.opts.runtimeIdentity,
      this.opts.runtimeLeaseOwner,
    );
    if (shutdown) return shutdown;
    const servingMode = servingModeOf(this.opts.servingMode);
    if (method === "claudexor.health") {
      if (params?.probe === 1) return probe(this.opts, servingMode, this.stopping);
      const health = daemonHealth(
        this.startedAt,
        this.queue.length,
        this.activeJobs.size,
        servingMode === "normal" ? this.commands.queries.count() : 0,
        this.stopping,
        servingMode,
        this.concurrency,
        admissionActivity(this.activeJobs.values(), this.queue),
        this.opts.runtimeConcurrencyCaps !== undefined,
      );
      return this.opts.storeFacts ? { ...health, store: this.opts.storeFacts() } : health;
    }
    // Issue #165 D5: with product admission closed, every product RPC gets
    // one typed refusal; health above and the shutdown RPCs stay reachable.
    if (servingMode !== "normal") throw recoveryOnlyRefusal(method);
    switch (method) {
      case "claudexor.enqueue":
        return enqueueStaged(params, {
          commands: this.commands,
          stopping: () => this.stopping,
          delegation: this.opts.delegationAuthority,
          reservation: this.deadlines,
          publish: (record) => this.publishQueued(this.deadlines.admitRecord(record)),
        });
      case "claudexor.deferredMessage":
        return this.deferred.mutate(params);
      case "claudexor.deferredMessageRead":
        return this.deferred.read(String(params?.draftId), params);
      case "claudexor.deferredMessageProjection":
        return this.deferred.projection(String(params?.predecessorId), params);
      case "claudexor.deferredMessageStop":
        return this.deferred.stop(String(params?.predecessorId), params);
      case "claudexor.status": {
        const rec = this.getRecord(String(params?.id));
        if (!rec) throw new Error(`no such job: ${params?.id}`);
        return publicJobRecord(rec);
      }
      case "claudexor.findAccepted": {
        return publicAcceptedCommand(this.commands, params);
      }
      case "claudexor.list":
        return this.commands.queries.publicList(parseCommandListQuery(params?.query));
      case "claudexor.cancel": {
        return this.cancelJob(String(params?.id), normalizeCancelReasonCode(params?.reason_code));
      }
      case "claudexor.runTimeLimit":
        return this.timeLimits.dispatch(params, (id) => this.getRecord(id));
      case "claudexor.runDeadline":
        return this.deadlines.rpc(params);
      case "claudexor.delegationFence": {
        const runId = String(params?.runId ?? "");
        const rec = this.commands.queries.getByRunId(runId);
        if (!rec || rec.state !== "running") {
          throw Object.assign(new Error(`no running Delegate parent run ${runId}`), {
            code: "delegation_parent_invalid",
            status: 409,
          });
        }
        if (!this.opts.delegationAuthority) {
          throw Object.assign(new Error(`no Delegate authority available for parent ${runId}`), {
            code: "delegation_budget_parent_unavailable",
            status: 409,
          });
        }
        this.opts.delegationAuthority.beginParentClose(runId);
        return { runId, fenced: true };
      }
      default:
        throw new Error(`unknown method: ${method}`);
    }
  }

  private readonly concurrency: RuntimeConcurrencyCaps;

  /** Addressed scheduler state. Aggregate health cannot identify an active job. */
  admission(id: string): JobAdmission | null {
    const running = this.activeJobs.get(id);
    if (running) return { class: running.class, phase: "active", blockers: [] };
    const queued = this.queue.find((job) => job.id === id);
    // Held jobs count as about to run, as in `nextAdmission` (the one asked about excepted).
    const ahead = [...this.activeJobs.values(), ...holdingJobs(this.queue, this.holds.held, id)];
    return queued ? queuedAdmission(queued, ahead, this.concurrency, this.stopping) : null;
  }

  /** Join settlement only. taskFailures owns errors, including a failed draft hold. */
  async waitForJob(id: string): Promise<void> {
    await this.activeTasks.get(id)?.catch(() => {});
  }

  /** Daemon-owned cancel for RPC and the Delegate drain barrier. Safe to repeat: a durable terminal
   * owes the queued cleanup (the next job's admission last) even if a notice after COMMIT threw. */
  cancelJob(
    jid: string,
    reasonCode?: CancelReasonCode,
    terminal?: Partial<JobRecord>,
  ): { id: string; cancelled: true; deferredMessageStop: DeferredMessageStopReport } {
    const rec = this.getRecord(jid);
    if (!rec) throw new Error(`no such job: ${jid}`);
    this.cancelled.set(jid, this.cancelled.get(jid) ?? reasonCode); // the first named reason stays
    const index = this.queue.findIndex((job) => job.id === jid);
    if (rec.state === "queued" || (index !== -1 && isTerminalLifecycle(rec.state))) {
      try {
        if (rec.state === "queued")
          this.updateRecord(rec, { state: "cancelled", finishedAt: nowIso(), ...terminal });
      } finally {
        const durable = isTerminalLifecycle(this.getRecord(jid)?.state ?? "queued");
        const at = durable ? this.queue.findIndex((job) => job.id === jid) : -1;
        if (at !== -1) this.queue.splice(at, 1);
        const delegatedFrom = durable ? delegatedParentOf(rec.params) : null;
        if (delegatedFrom) this.opts.delegationAuthority?.cancelAcceptedChild(delegatedFrom, jid);
        if (durable && this.holds.release(jid)) void (this.stopping || this.drain());
      }
    }
    if (rec.runId) this.opts.delegationAuthority?.beginParentClose(rec.runId);
    // The validated reason reaches the terminal through the first abort.
    this.controllers.get(jid)?.abort(reasonCode || undefined);
    // The ordinary stop above never waits on this write. If the hold cannot be saved,
    // its typed failure follows the stop and the fences keep the next message unsent.
    return { id: jid, cancelled: true, deferredMessageStop: this.deferred.stop(rec.id) };
  }

  private stoppingError(message: string): Error & { code: string; status: number } {
    return Object.assign(new Error(message), { code: "daemon_stopping", status: 503 });
  }

  private publishQueued(record: JobRecord): void {
    if (
      record.state !== "queued" ||
      this.activeJobs.has(record.id) ||
      this.queue.some((job) => job.id === record.id)
    )
      return;
    this.queue.push(admissionJob(record));
    if (!this.stopping) void this.drain();
  }

  /** Age/cap and params-byte command retention: at normal admission and coalesced on terminals. */
  pruneHistory(): void {
    this.pruneCoalescer.clear();
    const removed = this.commands.pruneHistory(
      this.opts.maxHistory ?? 500,
      this.opts.idempotencyRetentionMs ?? 30 * 24 * 60 * 60 * 1_000,
      (this.opts.now ?? (() => new Date()))().getTime(),
    );
    for (const id of removed) this.cancelled.delete(id);
    this.deadlines.forgetAll(removed);
    this.pruneCoalescer.scheduleBacklog();
  }
  scheduleBacklogPrune(): void {
    this.pruneCoalescer.scheduleBacklog();
  }

  private getRecord(id: string): JobRecord | undefined {
    return commandStoreForId(this.commands, id)?.get(id);
  }

  private updateRecord(record: JobRecord, patch: Partial<JobRecord>): JobRecord {
    const store = commandStoreForId(this.commands, record.id);
    if (!store) throw new Error(`command authority lost job ${record.id}`);
    const refusal = this.deadlines.queuedStop(record, patch, this.cancelled.get(record.id));
    const next = store.update(record.id, patch, this.deadlines.closeAtCommit(record.id), refusal);
    if (isTerminalLifecycle(next.state)) this.deadlines.close(record.id);
    if (isTerminalLifecycle(next.state) && !isTerminalLifecycle(record.state))
      this.opts.onCommandTerminal?.(next);
    return next;
  }

  /** Admit eligible jobs with one runner per thread and the existing single
   * Delegate overflow. Completion retries admission without head-of-line blocking. */
  private drain(): void {
    if (this.stopping || servingModeOf(this.opts.servingMode) !== "normal") return;
    while (this.queue.length > 0) {
      // Keep child precedence and admit another class past a blocked job.
      const active = this.activeJobs.values();
      const job = nextAdmission(this.queue, this.holds.held, active, this.concurrency);
      if (!job) break;
      const id = job.id,
        rec = this.getRecord(id);
      if (rec && !this.cancelled.has(id) && this.deadlines.mustNotStart(id)) {
        this.holds.hold(id);
        continue;
      }
      if (this.cancelled.has(id) && rec) {
        this.holds.cancelExpired(id, { state: "cancelled", finishedAt: nowIso() }, () => {});
        continue;
      }
      this.queue.splice(this.queue.indexOf(job), 1);
      if (!rec) continue;
      this.activeJobs.set(id, job);
      const task = outsideRunScope(() => this.runJob(id, rec)); // never an enqueuer's scope
      this.activeTasks.set(id, task);
      void task.then(
        () => this.activeTasks.delete(id),
        (error) => {
          this.activeTasks.delete(id);
          this.taskFailures.push(error);
        },
      );
    }
  }

  private async runJob(id: string, rec: JobRecord): Promise<void> {
    const controller = new JobAbortController();
    this.controllers.set(id, controller);
    rec = this.updateRecord(rec, { state: "running", startedAt: nowIso() });
    try {
      const result = await this.opts.runner(rec.params, {
        jobId: id,
        signal: controller.signal,
        stopSender: () => controller.stopSender,
        registerTimeLimit: (timer) =>
          this.timeLimits.register(id, timer, () => !controller.signal.aborted),
        deadlineScope: this.deadlines.scope(id),
        onRunStart: (info) => {
          rec = this.updateRecord(rec, info);
        },
      });
      const patch = {
        ...settledJobPatch(jobStateFromResult(result, controller.signal.aborted), result),
        ...this.deadlines.unboundExpiry(controller.signal, rec),
      };
      // The verdict is fixed above; only the result's large bodies are written off the loop.
      await commandStoreForId(this.commands, id)?.stageUpdate?.(id, patch);
      rec = this.updateRecord(rec, patch);
    } catch (thrown) {
      rec = await settleJobError({
        thrown: this.deadlines.unboundExpiryError(controller.signal, rec) ?? thrown,
        record: rec,
        aborted: controller.signal.aborted,
        commands: this.commands,
        update: (record, patch) => this.updateRecord(record, patch),
      });
    } finally {
      this.timeLimits.close(id);
      this.controllers.delete(id);
      this.activeJobs.delete(id);
      // Clear pending child admission if the job failed before orchestrator attachment.
      const delegatedFrom = delegatedParentOf(rec.params);
      if (delegatedFrom) this.opts.delegationAuthority?.cancelAcceptedChild(delegatedFrom, id);
      if (rec.runId) {
        try {
          this.opts.onRunTerminal?.(rec.runId, threadIdOf(rec));
        } catch {
          /* observer failure must not corrupt terminal bookkeeping */
        }
      } else reportPreRunRefusal(rec, this.opts.onTurnEnqueueFailed);
      try {
        this.pruneCoalescer.onJobSettled(rec.params);
        if (!this.stopping) this.drain();
      } finally {
        await this.deferred.settled(id);
      }
    }
  }
}
