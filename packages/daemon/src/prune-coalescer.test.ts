import { afterEach, describe, expect, it, vi } from "vitest";
import { TerminalPruneCoalescer } from "./prune-coalescer.js";

afterEach(() => {
  vi.useRealTimers();
});

const modelParams = {
  kind: "model",
  request: { resourceId: "res-1", sha256: `sha256:${"a".repeat(64)}`, sizeBytes: 4 },
};

describe("TerminalPruneCoalescer", () => {
  it("runs product prunes immediately, coalesces model completions, flushes at batch cap, and clears on stop", async () => {
    vi.useFakeTimers();
    let prunes = 0;
    let stopping = false;
    const coalescer = new TerminalPruneCoalescer(
      () => {
        prunes += 1;
      },
      { isStopping: () => stopping },
    );

    for (let i = 0; i < 10; i++) coalescer.onJobSettled(modelParams);
    expect(prunes).toBe(0);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(prunes).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(prunes).toBe(1);

    // Non-model (product) completion flushes immediately and cancels any pending model timer.
    coalescer.onJobSettled(modelParams);
    coalescer.onJobSettled({ mode: "ask", prompt: "hi" });
    expect(prunes).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(prunes).toBe(2);

    // 100 model completions flush immediately without waiting for the timer.
    for (let i = 0; i < 99; i++) coalescer.onJobSettled(modelParams);
    expect(prunes).toBe(2);
    coalescer.onJobSettled(modelParams);
    expect(prunes).toBe(3);

    // Stopping skips timer execution, and clear() cancels on shutdown.
    coalescer.onJobSettled(modelParams);
    stopping = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(prunes).toBe(3);

    stopping = false;
    coalescer.onJobSettled(modelParams);
    coalescer.clear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(prunes).toBe(3);
  });

  it("separates isRecoveryOnly from isStopping across product, 100-cap model, and timer paths, and self-paces backlog", async () => {
    vi.useFakeTimers();
    let prunes = 0;
    let recoveryOnly = false;
    let stopping = false;
    let backlogSlices = 0;
    const coalescer = new TerminalPruneCoalescer(
      () => {
        prunes += 1;
        if (backlogSlices > 0) backlogSlices -= 1;
      },
      {
        isRecoveryOnly: () => recoveryOnly,
        isStopping: () => stopping,
        hasMoreBacklog: () => backlogSlices > 0,
      },
    );

    // 1. (stopping=true, recoveryOnly=false): product & 100-cap model still flush synchronously inside runJob (#603),
    //    while 2s background timers and backlog re-arming stay suppressed!
    stopping = true;
    recoveryOnly = false;
    backlogSlices = 3;
    coalescer.onJobSettled({ mode: "ask", prompt: "shutdown-drain" });
    expect(prunes).toBe(1);
    expect(backlogSlices).toBe(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(prunes).toBe(1); // No background timer fired while stopping!

    for (let i = 0; i < 99; i++) coalescer.onJobSettled(modelParams);
    expect(prunes).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(prunes).toBe(1);
    coalescer.onJobSettled(modelParams); // 100th model completion
    expect(prunes).toBe(2);

    // 2. (stopping=false, recoveryOnly=true): ALL prunes (product, 100th model, pending timer, scheduleBacklog) are suppressed!
    stopping = false;
    recoveryOnly = false;
    coalescer.onJobSettled(modelParams); // arm a 2s timer before entering recovery_only
    recoveryOnly = true;
    // Let the pending timer fire before any further completion could clear it.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(prunes).toBe(2);
    coalescer.onJobSettled({ mode: "ask", prompt: "after-recovery-fence" });
    for (let i = 0; i < 100; i++) coalescer.onJobSettled(modelParams);
    coalescer.scheduleBacklog();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(prunes).toBe(2); // Zero prunes after recovery_only!

    // 3. Normal idle self-pacing: scheduleBacklog() drains remaining slices every 2s until backlogSlices === 0, then stops!
    recoveryOnly = false;
    backlogSlices = 3;
    coalescer.scheduleBacklog();
    for (let tick = 1; tick <= 3; tick++) {
      await vi.advanceTimersByTimeAsync(1_999);
      expect(prunes).toBe(1 + tick);
      await vi.advanceTimersByTimeAsync(1);
      expect(prunes).toBe(2 + tick);
    }
    expect(backlogSlices).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(prunes).toBe(5); // Completely idle once backlog is drained!
  });

  it("catches synchronous ERR_SQLITE_ERROR throws on the delayed timer without uncaughtException and continues coalescing", async () => {
    vi.useFakeTimers();
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);
    try {
      const errors: unknown[] = [];
      let failNext = true;
      let okPrunes = 0;
      const coalescer = new TerminalPruneCoalescer(
        () => {
          if (failNext) {
            failNext = false;
            throw Object.assign(new Error("attempt to write a readonly database"), {
              code: "ERR_SQLITE_ERROR",
            });
          }
          okPrunes += 1;
        },
        {
          isStopping: () => false,
          onError: (err) => errors.push(err),
        },
      );

      coalescer.onJobSettled(modelParams);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(uncaught).toEqual([]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ code: "ERR_SQLITE_ERROR" });

      // Subsequent healthy completions still coalesce and run cleanly, then clear() stops cleanly.
      coalescer.onJobSettled(modelParams);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(okPrunes).toBe(1);
      coalescer.clear();
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });
});
