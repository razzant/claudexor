/**
 * Typed native waits (`HarnessEvent.native_wait`) pause only the inactivity
 * window, by exactly the interval they prove: from the start as received until
 * the completion or the declared expiry, whichever comes first. Nothing here
 * really waits: the watchdog runs on fake timers.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessEvent, NativeWait } from "@claudexor/schema";
import {
  countsAsAgentProgress,
  HarnessInactivityTimeoutError,
  withInactivityWatchdog,
} from "./inactivity.js";
import { NativeWaitWindow } from "./native-wait-window.js";

afterEach(() => vi.useRealTimers());

const wait = (
  phase: NativeWait["phase"],
  item_id = "turn-1/sleep-1",
  duration_ms = 100,
): NativeWait => ({ kind: "sleep", item_id, duration_ms, phase });

describe("NativeWaitWindow", () => {
  it("pauses from a start until its declared expiry, clipped to the window", () => {
    const window = new NativeWaitWindow();
    expect(window.observe(wait("started"), 10)).toBe(true);
    expect(window.credit).toBe(100);
    window.reset(50);
    expect(window.credit).toBe(60);
    window.reset(200);
    expect(window.credit).toBe(0);
    expect(window.observe(wait("started"), 201)).toBe(false);
  });

  it("shortens a pause on its completion and never widens or renews it", () => {
    const window = new NativeWaitWindow();
    window.observe(wait("started"), 10);
    expect(window.observe(wait("started", undefined, 5_000), 20)).toBe(false);
    expect(window.credit).toBe(100);
    expect(window.observe(wait("completed"), 40)).toBe(true);
    expect(window.credit).toBe(30);
    expect(window.observe(wait("completed"), 50)).toBe(false);
    expect(window.observe(wait("started"), 60)).toBe(false);
    expect(window.credit).toBe(30);
  });

  it("ignores a completion without its start or after its expiry", () => {
    const window = new NativeWaitWindow();
    expect(window.observe(wait("completed", "turn-1/other"), 5)).toBe(false);
    // The completion came first: a start claimed afterwards adds no pause.
    expect(window.observe(wait("started", "turn-1/other"), 6)).toBe(false);
    expect(window.credit).toBe(0);
    window.observe(wait("started"), 10);
    expect(window.observe(wait("completed"), 110)).toBe(false);
    expect(window.credit).toBe(100);
  });

  it("counts overlapping pauses once", () => {
    const window = new NativeWaitWindow();
    window.observe(wait("started", "a", 100), 10);
    window.observe(wait("started", "b", 200), 50);
    expect(window.credit).toBe(240);
    window.observe(wait("started", "c", 10), 300);
    expect(window.credit).toBe(250);
  });

  it("keeps the shorter overlap when the furthest wait completes early after a reset", () => {
    const window = new NativeWaitWindow();
    window.observe(wait("started", "a", 100), 10);
    window.observe(wait("started", "b", 200), 50);
    window.reset(70);
    expect(window.credit).toBe(180);
    expect(window.observe(wait("completed", "b"), 80)).toBe(true);
    expect(window.credit).toBe(40); // [70, 110), not [70, 80) + [70, 110)
    expect(window.observe(wait("completed", "a"), 95)).toBe(true);
    expect(window.credit).toBe(25);
  });
});

describe("the inactivity watchdog with native waits", () => {
  const event = (
    type: "status" | "message" | "completed",
    native_wait?: NativeWait,
  ): HarnessEvent => ({
    type,
    session_id: "s",
    ts: "2026-12-15T00:00:00.000Z",
    ...(type === "message" ? { text: "working" } : {}),
    ...(native_wait ? { native_wait } : {}),
  });

  /** Yields each event at its time (ms from the start), then stays silent until aborted. */
  async function* source(
    steps: Array<[number, HarnessEvent]>,
    signal: AbortSignal,
  ): AsyncGenerator<HarnessEvent> {
    const pause = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    let clock = 0;
    for (const [at, value] of steps) {
      await pause(at - clock);
      if (signal.aborted) return;
      clock = at;
      yield value;
    }
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }

  /** When (ms from the start) a 100 ms window times out. */
  async function timesOutAt(
    steps: Array<[number, HarnessEvent]>,
    nativeWaits = true,
  ): Promise<number> {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const controller = new AbortController();
    let firedAt = Number.NaN;
    let thrown: unknown;
    const consumed = (async () => {
      try {
        for await (const _value of withInactivityWatchdog(source(steps, controller.signal), {
          timeoutMs: 100,
          countsAsProgress: countsAsAgentProgress,
          ...(nativeWaits ? { nativeWaitOf: (value: HarnessEvent) => value.native_wait } : {}),
          now: () => Date.now(),
          onTimeout: () => {
            firedAt = Date.now() - startedAt;
            controller.abort();
          },
          cleanupDeadlineMs: 10,
        })) {
          // drain
        }
      } catch (error) {
        thrown = error;
      }
    })();
    await vi.runAllTimersAsync();
    await consumed;
    expect(thrown).toBeInstanceOf(HarnessInactivityTimeoutError);
    return firedAt;
  }

  const started = (at: number, duration = 1_000, id?: string): [number, HarnessEvent] => [
    at,
    event("status", wait("started", id, duration)),
  ];
  const completed = (at: number, duration = 1_000, id?: string): [number, HarnessEvent] => [
    at,
    event("status", wait("completed", id, duration)),
  ];

  it("keeps the window unchanged without a wait", async () => {
    expect(await timesOutAt([[50, event("status")]])).toBe(100);
  });

  it("extends the window by a wait that ran to its completion", async () => {
    expect(await timesOutAt([started(50), completed(1_050)])).toBe(1_100);
  });

  it("extends it only until an early completion", async () => {
    expect(await timesOutAt([started(50), completed(300)])).toBe(350);
  });

  it("ends the pause at the declared expiry when no completion arrives", async () => {
    expect(await timesOutAt([started(50, 200)])).toBe(300);
  });

  it("accepts another proven wait after a gap, spending the gap from the old window", async () => {
    expect(await timesOutAt([started(50, 200), started(270, 80, "next")])).toBe(380);
  });

  it.each([
    [100, false],
    [110, false],
    [310, true],
  ] as const)(
    "drains once if a wait starts at %d before the overdue timer runs (prior wait: %s)",
    async (at, hasPriorWait) => {
      vi.useFakeTimers();
      let now = 0;
      const onTimeout = vi.fn();
      const prior = started(50, 200, "prior")[1];
      const late = started(at)[1];
      const terminal = event("completed");
      async function* delayed(): AsyncGenerator<HarnessEvent> {
        if (hasPriorWait) {
          now = 50;
          yield prior;
        }
        now = at; // Elapsed monotonic time, without dispatching any timer callbacks.
        yield late;
        yield terminal;
      }
      const watched = withInactivityWatchdog(delayed(), {
        timeoutMs: 100,
        countsAsProgress: countsAsAgentProgress,
        nativeWaitOf: (value) => value.native_wait,
        now: () => now,
        onTimeout,
        cleanupDeadlineMs: 500,
      })[Symbol.asyncIterator]();

      if (hasPriorWait) expect(await watched.next()).toEqual({ done: false, value: prior });
      expect(await watched.next()).toEqual({ done: false, value: late });
      expect(onTimeout).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(300); // Any leftover inactivity timer is due now.
      expect(await watched.next()).toEqual({ done: false, value: terminal });
      await expect(watched.next()).rejects.toBeInstanceOf(HarnessInactivityTimeoutError);
      expect(onTimeout).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["suspended", "version changed", "stop"])(
    "preserves %s when a wait arrives after the nominal deadline",
    async (cause) => {
      vi.useFakeTimers();
      let now = 0;
      let suspended = false;
      let version = 0;
      const stop = new AbortController();
      const entered = started(110)[1];
      const terminal = event("completed");
      const onTimeout = vi.fn();
      async function* delayed(): AsyncGenerator<HarnessEvent> {
        now = 110;
        if (cause === "suspended") suspended = true;
        if (cause === "version changed") version += 2;
        if (cause === "stop") stop.abort();
        yield entered;
        yield terminal;
      }
      const seen: HarnessEvent[] = [];
      for await (const value of withInactivityWatchdog(delayed(), {
        timeoutMs: 100,
        countsAsProgress: countsAsAgentProgress,
        nativeWaitOf: (value) => value.native_wait,
        isSuspended: () => suspended,
        suspensionVersion: () => version,
        stopSignal: stop.signal,
        now: () => now,
        onTimeout,
        cleanupDeadlineMs: 10,
      })) {
        seen.push(value);
      }
      expect(seen).toEqual([entered, terminal]);
      expect(onTimeout).not.toHaveBeenCalled();
    },
  );

  it("ignores a repeated start, a foreign completion and a late completion", async () => {
    const steps = [
      started(50, 200),
      started(150, 200),
      completed(160, 200, "turn-1/sleep-2"),
      completed(280, 200),
    ];
    expect(await timesOutAt(steps)).toBe(300);
  });

  it("restarts after progress and credits only the rest of a running wait", async () => {
    expect(await timesOutAt([started(50), [600, event("message")]])).toBe(1_150);
  });

  it("exempts nothing for a caller that reads no native waits", async () => {
    expect(await timesOutAt([started(50), completed(1_050)], false)).toBe(100);
  });
});
