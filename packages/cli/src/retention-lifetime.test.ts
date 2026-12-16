import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { ControlGcReceipt } from "@claudexor/schema";
import { afterRetention, serializeRetention } from "./retention-lifetime.js";
it("cancels admitted manual passes, drains the queue, and gives later passes a fresh signal", async () => {
  const seen: boolean[] = [];
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const run = serializeRetention(async (_request, signal) => {
    if (!seen.length) {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    } else if (seen.length === 1) {
      await barrier;
    }
    seen.push(signal.aborted);
    return {} as ControlGcReceipt;
  });
  const first = run({ dry_run: false });
  const queued = run({ dry_run: false });
  await setImmediate();
  const drained = vi.fn();
  const stopping = run.cancel!().then(drained);
  try {
    await setImmediate();
    expect(seen).toEqual([true]);
    expect(drained).not.toHaveBeenCalled();
  } finally {
    release();
  }
  await stopping;
  expect(seen).toEqual([true, true]);
  await Promise.all([first, queued]);
  await run({ dry_run: false });
  expect(seen).toEqual([true, true, false]);
});

it("drains post-processing before allowing storage to close", async () => {
  const seen: AbortSignal[] = [];
  const aborted = vi.fn();
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const run = afterRetention(
    serializeRetention(async () => ({}) as ControlGcReceipt),
    async (_request, _receipt, signal) => {
      seen.push(signal);
      signal.addEventListener("abort", aborted, { once: true });
      await barrier;
    },
  );
  const pending = run({ dry_run: false });
  await setImmediate();
  expect(seen[0]?.aborted).toBe(false);
  const closed = vi.fn();
  const stopping = run.cancel!().then(closed);
  try {
    await setImmediate();
    expect(seen[0]?.aborted).toBe(true);
    expect(aborted).toHaveBeenCalledTimes(1);
    expect(closed).not.toHaveBeenCalled();
  } finally {
    release();
  }
  await stopping;
  await pending;
  expect(closed).toHaveBeenCalledTimes(1);
  await run({ dry_run: false });
  expect(seen[1]?.aborted).toBe(false);
});
