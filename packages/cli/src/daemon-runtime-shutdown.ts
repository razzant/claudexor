import { describeStopSender, type DaemonStopSender } from "@claudexor/schema";
import { orderedAppender, redactSecrets } from "@claudexor/util";

export interface RuntimeStopParticipant {
  stop(): Promise<void>;
}

interface DaemonStopParticipant {
  stop(sender?: DaemonStopSender): Promise<void>;
}

export interface RuntimeSetupParticipant {
  hasActiveWork(): boolean;
  beginDrain(): void;
  shutdown(): Promise<void>;
}

export interface RuntimeJournalParticipant {
  close(): void | Promise<void>;
}

export interface DaemonRuntimeShutdownOptions {
  daemon: DaemonStopParticipant;
  setup: RuntimeSetupParticipant;
  control: () => RuntimeStopParticipant | null;
  journal: RuntimeJournalParticipant;
  /** Stop the snapshot timer and drain process records under the stop deadline. */
  finalize?: () => Promise<void> | undefined;
  /** Shutdown diagnostics sink (must never throw); silent by default. */
  log?: (message: string) => void;
  /** One diagnostic at the instant a timer fires. Defaults to the normal log. */
  logForcedExit?: (message: string) => void;
  /** Injectable force-exit (tests); defaults to process.exit. */
  forceExit?: (code: number) => void;
  /** Observes a failed participant stop; defaults to process.exitCode = 1. */
  onStopFailure?: (error: unknown) => void;
  /** Graceful-stop deadline before the escalation exit (default 15s). */
  stopDeadlineMs?: number;
  /** Post-stop grace for the event loop to drain before the sweep exit (default 2s). */
  drainGraceMs?: number;
}

/** The cleanup claudexord composes into its daemon participant. Accessors read
 * the current owner at stop time: storage recovery and admission replace both. */
export interface ProductionDaemonStopOptions {
  abort(): void;
  server(): DaemonStopParticipant;
  closeExecutors(): void;
  /** The retention pass and the deletions a start left for after admission. */
  stopRetention(): Promise<unknown>;
  opening(): Promise<void> | null;
}

/** The daemon participant production shutdown installs. `server.stop()` comes
 * first: its synchronous prefix is the daemon's admission fence, so no new command
 * is accepted while an in-flight retention pass drains. Every cleanup is
 * started and held in the same turn, so a failed stop has a handler at once and
 * still fails the shutdown (keeping the journal open) after the others settle. */
export function productionDaemonStop(options: ProductionDaemonStopOptions): DaemonStopParticipant {
  return {
    stop: async (sender) => {
      options.abort();
      const results = await Promise.allSettled(
        [() => options.server().stop(sender), options.closeExecutors, options.stopRetention].map(
          async (step) => step(),
        ),
      );
      await options.opening()?.catch(() => {});
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, "daemon stop cleanup failed");
    },
  };
}

/**
 * THE daemon shutdown state machine (W3.5): every trigger — OS signal,
 * socket-RPC stop, startup failure, test dispose — enters through
 * beginShutdown(reason) and gets the SAME escalation ladder (F2.5 W-C8:
 * hung-stop deadline, then post-stop leaked-handle sweep). It stops ingress
 * and setup work, lets every line still queued on the ordered appender land
 * (each landing's durable sink writes the store), and only then closes the
 * journal they write to. Each exit timer attempts one diagnostic when it fires.
 * Both are unref'd so they allow a clean process to exit naturally. The
 * clean-stop continuation itself clears the hung-stop deadline (the exit-1
 * hazard), a FAILED stop keeps that deadline armed to guarantee termination,
 * and the drain sweep is deliberately uncancellable — the F2.5 finalize() hook
 * let the composition root cancel the sweep and thereby disabled the
 * leaked-handle protection in every production shutdown (F3 final review).
 */
export class DaemonRuntimeShutdown {
  private requestedValue = false;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly completion: Promise<void>;
  private resolveCompletion!: () => void;
  private rejectCompletion!: (error: unknown) => void;

  constructor(private readonly options: DaemonRuntimeShutdownOptions) {
    this.completion = new Promise<void>((resolve, reject) => {
      this.resolveCompletion = resolve;
      this.rejectCompletion = reject;
    });
    void this.completion.catch(() => undefined);
  }

  /** Atomic continuation of daemon-owned runtime-replacement admission.
   * DaemonServer has already checked its queue/runners in the same event-loop
   * turn. This synchronous prefix checks setup authority and, only when idle,
   * enters beginShutdown; beginShutdown fences setup/control/daemon admission
   * before its first await. A refusal leaves every ingress untouched. */
  beginRuntimeReplacement(reason = "runtime replacement stop"): Promise<void> {
    if (this.requestedValue) return this.completion;
    let active: boolean;
    try {
      active = this.options.setup.hasActiveWork();
    } catch (cause) {
      throw Object.assign(new Error("runtime replacement could not prove setup activity state"), {
        code: "runtime_activity_unknown",
        status: 503,
        retryable: true,
        cause,
      });
    }
    if (active) {
      throw Object.assign(new Error("runtime replacement is deferred while setup work is active"), {
        code: "runtime_replacement_busy",
        status: 409,
        retryable: true,
      });
    }
    return this.beginShutdown(reason);
  }

  beginShutdown(reason: string, sender?: DaemonStopSender): Promise<void> {
    const source = () => (sender ? ` (${describeStopSender(sender)})` : "");
    if (this.requestedValue) {
      queueMicrotask(() =>
        this.log(`shutdown already in progress (${reason} coalesced)${source()}`),
      );
      return this.completion;
    }
    this.requestedValue = true;
    const stopDeadlineMs = this.options.stopDeadlineMs ?? 15_000;
    const drainGraceMs = this.options.drainGraceMs ?? 2_000;
    this.deadlineTimer = this.armExitTimer(
      stopDeadlineMs,
      `graceful stop exceeded ${stopDeadlineMs}ms; forcing exit`,
      1,
    );

    const failures: unknown[] = [];
    const operations: Promise<void>[] = [];
    const start = (operation: () => Promise<void>): void => {
      try {
        operations.push(Promise.resolve(operation()));
      } catch (error) {
        failures.push(error);
      }
    };

    try {
      this.options.setup.beginDrain();
    } catch (error) {
      failures.push(error);
    }
    try {
      const control = this.options.control();
      if (control) start(() => control.stop());
    } catch (error) {
      failures.push(error);
    }
    start(() => this.options.daemon.stop(sender));
    start(() => this.options.setup.shutdown());
    this.log(
      `shutdown requested (${reason})${source()}; force-exit deadline ${stopDeadlineMs}ms, ` +
        `leaked-handle grace after a clean stop ${drainGraceMs}ms`,
    );

    void Promise.allSettled(operations).then(async (results) => {
      for (const result of results) {
        if (result.status === "rejected") failures.push(result.reason);
      }
      if (failures.length > 0) {
        this.settleFailure(new AggregateError(failures, "daemon runtime shutdown failed"));
        return;
      }
      // Work has stopped. A failed landing nobody awaited is disclosed here; it
      // never keeps the journal open.
      try {
        await orderedAppender.settledAll();
      } catch (error) {
        this.log(
          `queued appends failed before the journal closed: ${redactSecrets(String(error))}`,
        );
      }
      try {
        await this.options.journal.close();
        await this.options.finalize?.();
      } catch (error) {
        this.settleFailure(error);
        return;
      }
      // Clean stop: the hung-stop deadline (exit 1) is no longer needed —
      // this continuation is its one owner. The leaked-handle drain sweep is
      // then armed UNCONDITIONALLY and nothing can disarm it: unref'd, it
      // cannot force-exit a process whose loop drains naturally — it fires
      // ONLY when something keeps the loop alive past the grace, which is
      // exactly the leak it exists to catch. (The F2.5 finalize() hook let
      // main()'s tail cancel it, which removed the sweep from every
      // production shutdown — the tail always runs right after this
      // continuation.) Exit code is read at FIRE time so a late failure
      // still exits nonzero.
      if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
      this.armExitTimer(
        drainGraceMs,
        `event loop still alive ${drainGraceMs}ms after a clean stop (leaked handle); forcing exit`,
      );
      this.resolveCompletion();
    });
    return this.completion;
  }

  wait(): Promise<void> {
    return this.completion;
  }

  requested(): boolean {
    return this.requestedValue;
  }

  private settleFailure(error: unknown): void {
    if (this.options.onStopFailure) {
      try {
        this.options.onStopFailure(error);
      } catch {
        /* the observer must not mask the shutdown failure */
      }
    } else {
      process.exitCode = 1;
    }
    this.log(`shutdown FAILED: ${error instanceof Error ? error.message : String(error)}`);
    // Failure: the deadline timer stays armed to guarantee termination.
    this.rejectCompletion(error);
  }

  private armExitTimer(ms: number, reason: string, code?: number): ReturnType<typeof setTimeout> {
    const forceExit = this.options.forceExit ?? ((exitCode: number) => process.exit(exitCode));
    const t = setTimeout(() => {
      this.log(reason, this.options.logForcedExit);
      forceExit(code ?? Number(process.exitCode ?? 0));
    }, ms);
    t.unref?.();
    return t;
  }

  private log(message: string, sink = this.options.log): void {
    try {
      sink?.(message);
    } catch {
      /* shutdown safety must not depend on diagnostic I/O */
    }
  }
}
