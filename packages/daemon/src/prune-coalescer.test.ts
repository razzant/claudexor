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
    let suppressed = false;
    const coalescer = new TerminalPruneCoalescer(
      () => {
        prunes += 1;
      },
      () => suppressed,
    );

    for (let i = 0; i < 10; i++) coalescer.onJobSettled(modelParams);
    expect(prunes).toBe(0);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(prunes).toBe(1);

    // Non-model (product) completion flushes immediately and cancels any pending model timer.
    coalescer.onJobSettled(modelParams);
    coalescer.onJobSettled({ mode: "ask", prompt: "hi" });
    expect(prunes).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(prunes).toBe(2);

    // 100 model completions flush immediately without waiting for the timer.
    for (let i = 0; i < 100; i++) coalescer.onJobSettled(modelParams);
    expect(prunes).toBe(3);

    // Suppressed (stopping or recovery_only) skips timer execution, and clear() cancels on shutdown.
    coalescer.onJobSettled(modelParams);
    suppressed = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(prunes).toBe(3);

    suppressed = false;
    coalescer.onJobSettled(modelParams);
    coalescer.clear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(prunes).toBe(3);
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
        () => false,
        (err) => errors.push(err),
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
