import { isModelOperation } from "@claudexor/schema";

const MODEL_PRUNE_DEBOUNCE_MS = 2_000;
const MODEL_PRUNE_MAX_PENDING = 100;

/** Coalesce high-frequency model terminal prunes while keeping product prunes immediate. */
export class TerminalPruneCoalescer {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending = 0;

  constructor(
    private readonly runPrune: () => void,
    private readonly stopping: () => boolean,
  ) {}

  onJobSettled(params: unknown): void {
    if (this.stopping()) return;
    if (!isModelOperation(params)) {
      this.clear();
      this.runPrune();
      return;
    }
    this.pending += 1;
    if (this.pending >= MODEL_PRUNE_MAX_PENDING) {
      this.clear();
      this.runPrune();
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pending = 0;
      if (!this.stopping()) this.runPrune();
    }, MODEL_PRUNE_DEBOUNCE_MS);
    this.timer.unref?.();
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = 0;
  }
}
