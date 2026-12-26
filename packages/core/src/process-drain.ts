/**
 * The bounded post-exit output drain (#449 item 2). The direct child may exit
 * while a descendant keeps our stdout/stderr pipe open, so `close` — which
 * finishes capture — would never fire and the run would hang on its terminal
 * barrier. After exit, the OS pipe is read until it is QUIET for `exitDrainMs`
 * (raw bytes, so a frame the consumer has not accepted yet still counts as
 * progress, and time the bounded reader spends blocked on consumer capacity
 * is never idle) or an ABSOLUTE post-exit bound passes that a chatty
 * descendant cannot renew. Then the reader is told to STOP (not to discard)
 * and our side of the pipes is ended — frames already read are kept — and the
 * exit event says `drain: "truncated"`. The run-end reap ends the leftover.
 * Quiet is counted in checks, not on the clock: a check that finds no new output
 * adds one step of at most 500 ms, however long the event loop stood still before
 * it. Node runs expired timers before it reads the pipes, so each check waits for
 * the read phase first: output that arrived meanwhile is progress, not silence. The
 * absolute bound stays on the clock.
 */
import type { ChildProcess } from "node:child_process";

export interface PostExitDrainOptions {
  exitDrainMs: number;
  exitDrainMaxMs: number;
  /** The bounded line reader is waiting for consumer capacity (never idle). */
  readerBlocked: () => boolean;
  /** Tell the line reader to stop reading without discarding what it read. */
  stopReader: () => void;
}

export interface PostExitDrain {
  /** Arm on the direct child's `exit` (idempotent). */
  arm(): void;
  /** Disarm on `close`/`error`/consumer break. */
  clear(): void;
  /** The bound forced the closure (reported as `drain: "truncated"`). */
  readonly truncated: boolean;
}

export function postExitDrain(child: ChildProcess, options: PostExitDrainOptions): PostExitDrain {
  const { exitDrainMs, exitDrainMaxMs } = options;
  const rawBytesRead = (): number =>
    ((child.stdout as unknown as { bytesRead?: number } | null)?.bytesRead ?? 0) +
    ((child.stderr as unknown as { bytesRead?: number } | null)?.bytesRead ?? 0);
  let drainTruncated = false;
  let drainTimer: NodeJS.Timeout | undefined;
  let polled: NodeJS.Immediate | undefined;
  const clear = (): void => {
    if (drainTimer) clearTimeout(drainTimer);
    drainTimer = undefined;
    clearImmediate(polled);
  };
  const arm = (): void => {
    if (exitDrainMs <= 0 || drainTimer) return;
    const stepMs = Math.max(50, Math.min(exitDrainMs, 500));
    const exitedAt = Date.now();
    let progressBytes = rawBytesRead();
    let quietMs = 0;
    const check = (): void => {
      const read = rawBytesRead();
      // Blocked on consumer capacity: the reader is not idle, it is waiting
      // for the consumer; the absolute bound still applies.
      quietMs = read !== progressBytes || options.readerBlocked() ? 0 : quietMs + stepMs;
      progressBytes = read;
      const overdue = Date.now() - exitedAt >= exitDrainMaxMs;
      if (quietMs < exitDrainMs && !overdue) {
        schedule();
        return;
      }
      drainTruncated = true;
      clear();
      // Tell the line reader to STOP reading (not to discard): every frame
      // it already assembled — including one waiting for consumer capacity —
      // and its stderr tail are still delivered, and the premature-close
      // rejection that follows is the expected end of input. Then end our
      // side of the pipes so `close` fires. The leftover keeps its own fd.
      options.stopReader();
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const schedule = (): void => {
      drainTimer = setTimeout(() => {
        // Timers run before the poll phase and immediates right after it.
        polled = setImmediate(check);
      }, stepMs);
      drainTimer.unref?.();
    };
    schedule();
  };
  return {
    arm,
    clear,
    get truncated() {
      return drainTruncated;
    },
  };
}
