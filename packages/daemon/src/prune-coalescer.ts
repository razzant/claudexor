import { isModelOperation } from "@claudexor/schema";

const MODEL_PRUNE_DEBOUNCE_MS = 2_000;
const MODEL_PRUNE_MAX_PENDING = 100;

export interface TerminalPruneCoalescerOptions {
  isRecoveryOnly?: () => boolean;
  isStopping?: () => boolean;
  hasMoreBacklog?: () => boolean;
  onError?: (error: unknown) => void;
}

/** Coalesce high-frequency model terminal prunes while keeping product prunes immediate
 * and self-pacing remaining backlog slices on a 2-second `.unref()` timer. */
export class TerminalPruneCoalescer {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending = 0;
  private readonly isRecoveryOnly: () => boolean;
  private readonly isStopping: () => boolean;
  private readonly hasMoreBacklog?: () => boolean;
  private readonly onError?: (error: unknown) => void;

  constructor(
    private readonly runPrune: () => void,
    options: TerminalPruneCoalescerOptions = {},
  ) {
    this.isRecoveryOnly = options.isRecoveryOnly ?? (() => false);
    this.isStopping = options.isStopping ?? (() => false);
    this.hasMoreBacklog = options.hasMoreBacklog;
    this.onError = options.onError;
  }

  onJobSettled(params: unknown): void {
    if (this.isRecoveryOnly()) {
      this.clear();
      return;
    }
    if (!isModelOperation(params)) {
      this.clear();
      this.runPrune();
      this.scheduleBacklog();
      return;
    }
    this.pending += 1;
    if (this.pending >= MODEL_PRUNE_MAX_PENDING) {
      this.clear();
      this.runPrune();
      this.scheduleBacklog();
      return;
    }
    this.armTimer();
  }

  /** Re-arm the 2-second `.unref()` timer when a bounded prune slice leaves more backlog. */
  scheduleBacklog(): void {
    if (!this.hasMoreBacklog?.()) return;
    this.armTimer();
  }

  private armTimer(): void {
    if (this.isRecoveryOnly() || this.isStopping() || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pending = 0;
      if (this.isRecoveryOnly() || this.isStopping()) return;
      try {
        this.runPrune();
      } catch (error) {
        this.onError?.(error);
        return;
      }
      this.scheduleBacklog();
    }, MODEL_PRUNE_DEBOUNCE_MS);
    this.timer.unref?.();
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = 0;
  }
}
