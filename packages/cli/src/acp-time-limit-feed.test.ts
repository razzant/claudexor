import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpTimeLimitFeed } from "./acp-time-limit-feed.js";

const addr = { baseUrl: "http://localhost:1", token: "fixture" };
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("ACP live time-limit feed", () => {
  it("discloses incomplete terminal replay when the drain bound expires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream())));
    const events: unknown[] = [];
    const feed = new AcpTimeLimitFeed(addr, (event) => events.push(event));
    feed.start("run-slow");
    await new Promise<void>((resolve) => setImmediate(resolve));
    let done = false;
    const closing = feed.close(true).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(done).toBe(false);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toHaveLength(1);
    await closing;
    expect(events).toEqual([
      {
        type: "surface.warning",
        payload: { message: expect.stringContaining("updates unavailable") },
      },
    ]);
  });

  // X1: `acp serve` has no other source of tool activity. The rows are the ones
  // the real Cursor parser and journal projection store for the #546 fixture.
  it("forwards the run's tool activity in order beside timer events, and nothing else", async () => {
    const stored = (
      JSON.parse(
        readFileSync(
          new URL(
            "../../../apps/macos/ClaudexorApp/Tests/ClaudexorAppTests/Fixtures/cursor-background-completion-transcript.json",
            import.meta.url,
          ),
          "utf8",
        ),
      ) as { rows: Array<{ seq: number; payload: Record<string, any> }> }
    ).rows;
    const timer = {
      type: "control.applied",
      payload: { control: { kind: "time_limit", action: "reached" }, timeLimit: { mode: "soft" } },
    };
    const frames = stored.map(
      (row) => `id: ${row.seq}\nevent: harness.event\ndata: ${JSON.stringify(row)}\n\n`,
    );
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            `: connected\n\n${frames.join("")}event: harness.event\ndata: not-json\n\nevent: control.applied\ndata: ${JSON.stringify(timer)}\n\nevent: end\ndata: {}\n\n`,
          ),
        ),
    );
    const emit = vi.fn(),
      feed = new AcpTimeLimitFeed(addr, emit);
    feed.start("run-1");
    feed.start("run-1");
    await feed.close(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    const forwarded = emit.mock.calls.map(([event]) => event);
    expect(forwarded.map((event) => event.seq ?? event.type)).toEqual([
      3,
      4,
      5,
      6,
      8,
      9,
      timer.type,
    ]);
    expect(forwarded.slice(0, -1)).toEqual(
      stored.filter((row) => [3, 4, 5, 6, 8, 9].includes(row.seq)),
    );
    expect(forwarded.at(-1)).toEqual(timer);
  });

  const observed = (unconfirmed_read_count: number) => ({
    type: "harness.event",
    payload: {
      harness_id: "agy",
      type: "status",
      text: "Warning: /engine/private/input.mp4",
      payload: {
        code: "agy_attachment_read_observation",
        unconfirmed_read_count,
        attachments: [{ path: "/engine/private/input.mp4" }],
      },
    },
  });
  const unread = (count: number) => ({
    type: "surface.warning",
    payload: {
      message: `WARNING: no read output observed for ${count} attachment(s); the answer may omit them.\n\n`,
    },
  });
  const unavailable = {
    type: "surface.warning",
    payload: { message: expect.stringMatching(/updates unavailable.*\n\n$/s) },
  };

  // The run's own count is the highest one its attempts reported, so it repeats what a whole
  // stream has already shown and fills in for a stream that broke first.
  it.each<[string, number[], boolean, number | undefined, unknown[]]>([
    ["one attempt", [0, 2], true, 2, [unread(2)]],
    ["two attempts alike", [2, 2], true, 2, [unread(2)]],
    ["a later attempt with more", [1, 2], true, 2, [unread(1), unread(2)]],
    ["a later attempt with fewer", [2, 1], true, 2, [unread(2)]],
    ["every file read", [0], true, undefined, []],
    ["a stream that broke before the warning", [], false, 2, [unavailable, unread(2)]],
    ["a stream that broke after the warning", [2], false, 2, [unread(2), unavailable]],
    ["a broken stream and no known count", [], false, undefined, [unavailable]],
  ])(
    "warns once about files without observed read output: %s",
    async (_case, counts, whole, final, expected) => {
      const frames = counts.map(
        (count) => `event: harness.event\ndata: ${JSON.stringify(observed(count))}\n\n`,
      );
      const body = `${frames.join("")}${whole ? "event: end\ndata: {}\n\n" : ""}`;
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
      const emit = vi.fn(),
        feed = new AcpTimeLimitFeed(addr, emit);
      feed.start("run-1");
      await feed.close(true, final);
      expect(emit.mock.calls.map(([event]) => event)).toEqual(expected);
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("warns about unread files when the stream's end comes too late to carry it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream())));
    const emit = vi.fn(),
      feed = new AcpTimeLimitFeed(addr, emit);
    feed.start("run-1");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const closing = feed.close(true, 2);
    await vi.advanceTimersByTimeAsync(2_000);
    await closing;
    expect(emit.mock.calls.map(([event]) => event)).toEqual([unavailable, unread(2)]);
  });

  it("releases a quiet stream on owner teardown without a warning", async () => {
    let cancelled = false;
    const stream = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(stream)));
    const emit = vi.fn(),
      feed = new AcpTimeLimitFeed(addr, emit);
    feed.start("run-1");
    await new Promise<void>((resolve) => setImmediate(resolve));
    await feed.close(false);
    expect(cancelled).toBe(true);
    expect(emit).not.toHaveBeenCalled();
  });

  const end = "event: end\ndata: {}\n\n";
  const timer = {
    type: "control.applied",
    payload: { control: { kind: "time_limit", action: "reached" } },
  };
  // The parser adds one newline to the data field.
  const frame = (size: number) =>
    `event: control.applied\ndata: ${JSON.stringify(timer).padEnd(size - 1)}\n\n${end}`;
  it.each([
    ["HTTP error", new Response(end, { status: 503 })],
    ["invalid timer", new Response("event: control.applied\ndata: not-json\n\n" + end)],
    ["oversize timer", new Response(frame(32001))],
    ["early EOF", new Response("")],
  ] as const)(
    "discloses a failed event stream without stopping the worker (%s)",
    async (label, response) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      const emit = vi.fn(),
        feed = new AcpTimeLimitFeed(addr, emit);
      feed.start("run-1");
      await feed.close(true);
      expect(emit).toHaveBeenCalledExactlyOnceWith({
        type: "surface.warning",
        payload: { message: expect.stringContaining("updates unavailable") },
      });
      if (label === "oversize timer") {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(frame(32000))));
        const accepted = vi.fn();
        const withinLimit = new AcpTimeLimitFeed(addr, accepted);
        withinLimit.start("run-1");
        await withinLimit.close(true);
        expect(accepted).toHaveBeenCalledExactlyOnceWith(timer);
      }
    },
  );
});

// A stubbed fetch leaves the body it returned alone. A real one errors it, both when close() aborts
// the request and when the connection is lost.
describe("ACP live time-limit feed over a real connection", () => {
  const WAIT = { timeout: 10_000, interval: 10 };
  const row = {
    type: "harness.event",
    payload: { type: "tool_call", tool: { name: "shell", use_id: "call-1" } },
  };
  const frame = `event: harness.event\ndata: ${JSON.stringify(row)}\n\n`;
  const warning = {
    type: "surface.warning",
    payload: { message: expect.stringContaining("updates unavailable") },
  };

  /** What the feed emits for a run that sends one event, goes quiet and then meets `ending`. */
  async function watchQuietRun(
    ending: (feed: AcpTimeLimitFeed, response: ServerResponse, events: unknown[]) => Promise<void>,
  ): Promise<unknown[]> {
    const events: unknown[] = [];
    const uncaught = vi.fn();
    const server = createServer().listen(0, "127.0.0.1");
    process.on("uncaughtException", uncaught);
    try {
      await once(server, "listening");
      const requested = once(server, "request") as Promise<[unknown, ServerResponse]>;
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const feed = new AcpTimeLimitFeed({ ...addr, baseUrl }, (event) => events.push(event));
      feed.start("run-1");
      const [, response] = await requested;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(frame);
      // The poll sees the event in a later turn of the loop. The stream is waiting for more data by
      // then, and only a waiting stream is errored by an abort.
      await vi.waitFor(() => expect(events).toEqual([row]), WAIT);
      const released = once(response, "close");
      await ending(feed, response, events);
      await released;
      // The stream emits its error only after close() has returned.
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      process.off("uncaughtException", uncaught);
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    expect(uncaught).not.toHaveBeenCalled();
    return events;
  }

  it("lets go of a run that goes on, without a warning", async () => {
    expect(await watchQuietRun((feed) => feed.close(false))).toEqual([row]);
  });

  it("warns once when the drain bound expires", async () => {
    const events = await watchQuietRun(async (feed) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const closing = feed.close(true);
      await vi.advanceTimersByTimeAsync(2_000);
      await closing;
    });
    expect(events).toEqual([row, warning]);
  });

  it("drains the last event of a run that ends, without a warning", async () => {
    const events = await watchQuietRun(async (feed, response) => {
      const closing = feed.close(true);
      response.end(`${frame}event: end\ndata: {}\n\n`);
      await closing;
    });
    expect(events).toEqual([row, row]);
  });

  it("warns once when the connection is lost", async () => {
    const events = await watchQuietRun(async (feed, response, seen) => {
      response.destroy();
      await vi.waitFor(() => expect(seen).toEqual([row, warning]), WAIT);
      await feed.close(false);
    });
    expect(events).toEqual([row, warning]);
  });
});
