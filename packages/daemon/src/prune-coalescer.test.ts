import { afterEach, describe, expect, it, vi } from "vitest";
import { TerminalPruneCoalescer } from "./prune-coalescer.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("TerminalPruneCoalescer", () => {
  it("runs product prunes immediately, coalesces model completions, flushes at batch cap, and clears on stop", async () => {
    vi.useFakeTimers();
    let prunes = 0;
    let stopping = false;
    const coalescer = new TerminalPruneCoalescer(
      () => {
        prunes += 1;
      },
      () => stopping,
    );

    const modelParams = {
      kind: "model",
      request: { resourceId: "res-1", sha256: `sha256:${"a".repeat(64)}`, sizeBytes: 4 },
    };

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

    // Stop clears pending timer so nothing fires after shutdown.
    coalescer.onJobSettled(modelParams);
    stopping = true;
    coalescer.clear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(prunes).toBe(3);
  });
});
