import { EventEmitter } from "node:events";
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EVENT_REPLAY_BYTES, readEventReplayBatch } from "./event-replay-batch.js";
import { streamRunEvents, type StreamEventsCtx } from "./run-events-stream.js";

const dirs: string[] = [];
const streams: EventEmitter[] = [];
afterEach(() => {
  for (const stream of streams.splice(0)) stream.emit("close");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

class Response extends EventEmitter {
  body = "";
  headersSent = false;
  ended = false;
  writableEnded = false;
  accept = (_chunk: string) => true;
  writeHead() {
    this.headersSent = true;
  }
  write(chunk: string) {
    this.body += chunk;
    return this.accept(chunk);
  }
  end() {
    this.ended = true;
    this.writableEnded = true;
    this.emit("close");
  }
}
function fixture(text: string) {
  const runDir = mkdtempSync(join(tmpdir(), "claudexor-sse-bulk-"));
  dirs.push(runDir);
  const path = join(runDir, "events.jsonl");
  writeFileSync(path, text);
  const res = new Response();
  streams.push(res);
  const req = new EventEmitter();
  const record = { id: "run-x", runId: "run-x", runDir, state: "running" };
  const listeners = new Set<(event: { run_id?: string }) => void>();
  const wake = () => {
    for (const listener of listeners) listener({ run_id: "run-x" });
  };
  const ctx: StreamEventsCtx = {
    findRun: async () => record,
    json() {},
    readBatch: async (input) => readEventReplayBatch(input),
    opts: {
      daemon: { status: async () => record },
      bus: {
        subscribe(fn) {
          listeners.add(fn);
          return () => {
            listeners.delete(fn);
          };
        },
      },
      pollMs: 100_000,
      heartbeatMs: 100_000,
    },
    sseClients: new Set(),
  };
  return { path, req, res, ctx, wake, record };
}

describe("event stream finite bulk handoff", () => {
  it("latches an append and terminal while a finite worker result is in flight", async () => {
    const f = fixture('{"type":"run.started","seq":1}\n');
    let reads = 0;
    f.ctx.readBatch = async (input) => {
      const result = readEventReplayBatch(input);
      if (++reads === 2) {
        appendFileSync(f.path, '{"type":"run.completed","seq":2}\n');
        f.wake(); // The result describes earlier bytes; the bus must not be lost.
        await Promise.resolve();
      }
      return result;
    };
    await streamRunEvents(f.ctx, "run-x", 0, f.req as any, f.res as any);
    expect([...f.res.body.matchAll(/id: (\d+)/g)].map((match) => Number(match[1]))).toEqual([1, 2]);
    expect(f.res.ended).toBe(true);
    expect(reads).toBeGreaterThanOrEqual(3);
  });

  it("does not read another batch or interleave frames while socket backpressure holds", async () => {
    const f = fixture('{"type":"run.started","seq":1}\n{"type":"run.completed","seq":2}\n');
    let reads = 0;
    f.ctx.readBatch = async (input) => {
      reads += 1;
      return readEventReplayBatch(input);
    };
    let signalFirst!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      signalFirst = resolve;
    });
    f.res.accept = (chunk) => {
      if (chunk.startsWith("id: 1\n")) {
        signalFirst();
        return false;
      }
      return true;
    };
    const running = streamRunEvents(f.ctx, "run-x", 0, f.req as any, f.res as any);
    await firstWrite;
    f.wake();
    f.wake();
    expect(reads).toBe(1);
    expect(f.res.body).not.toContain("id: 2\n");
    f.res.emit("drain");
    await running;
    expect(f.res.body.match(/id: 1\n/g)).toHaveLength(1);
    expect(f.res.body.match(/id: 2\n/g)).toHaveLength(1);
    expect(f.res.ended).toBe(true);
  });

  it("honors a replayed terminal even when the client's cursor already acknowledges it", async () => {
    const f = fixture('{"type":"run.started","seq":1}\n{"type":"run.completed","seq":2}\n');
    await streamRunEvents(f.ctx, "run-x", 2, f.req as any, f.res as any);
    expect(f.res.body).not.toContain("id:");
    expect(f.res.body).toContain("event: end\n");
    expect(f.res.ended).toBe(true);
  });

  it("replays a published result even if a restart still owes file repair", async () => {
    const f = fixture('{"type":"run.started","seq":1}\n{"type":"run.completed","seq":2}\n');
    f.record.state = "succeeded";
    f.ctx.opts.terminalFilesPending = () => true;
    await streamRunEvents(f.ctx, "run-x", 0, f.req as any, f.res as any);
    expect(f.res.body.match(/event: run.completed/g)).toHaveLength(1);
    expect(f.res.body).toContain("event: end");
  });

  it.each([0, 1])("replays progress past %i while publication holds the terminal", async (id) => {
    const log =
      '{"type":"run.started","seq":1}\n{"type":"output.ready","seq":2}\n{"type":"run.completed","seq":3}\n';
    const f = fixture(log);
    let pending = true;
    f.ctx.opts.terminalFilesPending = () => pending;
    await streamRunEvents(f.ctx, "run-x", id, f.req as any, f.res as any);
    const ids = () => [...f.res.body.matchAll(/^id: (\d+)/gm)].map((m) => Number(m[1]));
    expect(ids()).toEqual(id ? [2] : [1, 2]);
    expect(f.res.body).not.toContain("event: run.completed\n");
    expect(f.res.ended).toBe(false);
    expect(f.res.body).not.toContain("event: end");
    const ended = new Promise<void>((resolve) => f.res.once("close", resolve));
    // Repair can change byte offsets. Resume from the last delivered sequence.
    const brace = log.indexOf("{");
    writeFileSync(f.path, `${log.slice(0, brace + 1)}    ${log.slice(brace + 1)}`);
    pending = false;
    f.wake();
    await ended;
    expect(f.res.ended).toBe(true);
    expect(ids()).toEqual(id ? [2, 3] : [1, 2, 3]);
    expect(f.res.body.match(/event: run.completed/g)).toHaveLength(1);
    expect(f.res.body.match(/^event: end$/gm)).toHaveLength(1);
  });

  const started = '{"type":"run.started","seq":1}\n';
  const ready = '{"type":"output.ready","seq":2}\n';
  const failed = '{"type":"run.failed","seq":3}\n';

  function replaceLog(path: string, text: string) {
    writeFileSync(path + ".tmp", text);
    renameSync(path + ".tmp", path);
  }

  it("delivers a terminal whose seq replaces a positional ID after log repair", async () => {
    const f = fixture(started + " ".repeat(256) + "\n");
    f.ctx.readBatch = async (input) => {
      const batch = readEventReplayBatch(input);
      if (!input.cursor) replaceLog(f.path, started + '{"type":"run.failed","seq":2}\n');
      return batch;
    };
    await streamRunEvents(f.ctx, "run-x", 0, f.req as never, f.res as never);
    expect(f.res.body.match(/^(?:id|event): .+$/gm)).toEqual([
      "id: 1",
      "event: run.started",
      "id: 2",
      "event: malformed",
      "id: 2",
      "event: run.failed",
      "event: end",
    ]);
  });

  it("resumes after a log replacement between finding the terminal and reading progress", async () => {
    const log = started + ready + failed;
    const f = fixture("  " + log);
    let pending = true;
    f.ctx.opts.terminalFilesPending = () => pending;
    f.ctx.readBatch = async (input) => {
      const batch = readEventReplayBatch(input);
      if (pending) {
        expect(batch).toMatchObject({ frames: [], terminalSeen: true, cursor: { phase: "read" } });
        replaceLog(f.path, log);
        pending = false;
      }
      return batch;
    };
    await streamRunEvents(f.ctx, "run-x", 1, f.req as never, f.res as never);
    expect(f.res.body.match(/^(?:id|event): .+$/gm)).toEqual([
      "id: 2",
      "event: output.ready",
      "id: 3",
      "event: run.failed",
      "event: end",
    ]);
  });

  it.each(["seek", "count"])("discards a %s position on same-size replacement", (phase) => {
    const text =
      phase === "seek"
        ? started + " ".repeat(EVENT_REPLAY_BYTES) + ready + failed
        : started + '{"type":"legacy"}     \n' + failed;
    const f = fixture(" ".repeat(20) + text);
    const input = { path: f.path, lastEventId: 1 };
    const { cursor } = readEventReplayBatch(input);
    expect(cursor?.phase).toBe(phase);
    const log = started + ready + failed;
    replaceLog(f.path, log.padStart(text.length + 20));
    expect(readEventReplayBatch({ ...input, cursor })).toEqual(readEventReplayBatch(input));
  });

  it("resumes after the last sent frame and drops read carry on log replacement", async () => {
    const f = fixture(started + ready.slice(0, 12));
    f.ctx.readBatch = async (input) => {
      const batch = readEventReplayBatch(input);
      if (!input.cursor) {
        expect(batch.cursor).toMatchObject({ phase: "read", carry: { length: 12 } });
        replaceLog(f.path, "  " + started + ready + failed);
      }
      return batch;
    };
    await streamRunEvents(f.ctx, "run-x", 0, f.req as never, f.res as never);
    expect(f.res.body.match(/^(?:id|event): .+$/gm)).toEqual([
      "id: 1",
      "event: run.started",
      "id: 2",
      "event: output.ready",
      "id: 3",
      "event: run.failed",
      "event: end",
    ]);
  });

  it("keeps read carry on append without another seek", () => {
    const f = fixture(started + ready.slice(0, 12));
    const { cursor } = readEventReplayBatch({ path: f.path, lastEventId: 0 });
    appendFileSync(f.path, ready.slice(12));
    const next = readEventReplayBatch({ path: f.path, cursor, lastEventId: 1 });
    expect(next.frames).toMatchObject([{ seq: 2, type: "output.ready" }]);
  });

  it("delivers the canonical terminal appended during the status await before ending (QA-018)", async () => {
    const f = fixture('{"type":"run.started","seq":1}\n{"type":"output.ready","seq":2}\n');
    f.ctx.opts.pollMs = 5;
    let appended = false;
    f.ctx.opts.daemon.status = async () => {
      if (!appended) {
        appended = true;
        appendFileSync(
          f.path,
          '{"type":"budget.cash","seq":3}\n{"type":"run.completed","seq":4,"lifecycle":"succeeded"}\n',
        );
        f.wake();
      }
      return { ...f.record, state: "succeeded" };
    };
    await streamRunEvents(f.ctx, "run-x", 0, f.req as never, f.res as never);
    expect([...f.res.body.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))).toEqual([
      1, 2, 3, 4,
    ]);
    expect([...f.res.body.matchAll(/^event: (.+)$/gm)].map((m) => m[1])).toEqual([
      "run.started",
      "output.ready",
      "budget.cash",
      "run.completed",
      "end",
    ]);
    expect(f.res.body.trimEnd().endsWith("event: end\ndata: {}")).toBe(true);
    expect(f.res.ended).toBe(true);
  });

  it("propagates the first worker failure before sending successful HTTP headers", async () => {
    const f = fixture('{"type":"run.started","seq":1}\n');
    const failure = Object.assign(new Error("bulk unavailable"), {
      code: "bulk_executor_failed",
      status: 503,
    });
    f.ctx.readBatch = async () => {
      throw failure;
    };
    await expect(streamRunEvents(f.ctx, "run-x", 0, f.req as any, f.res as any)).rejects.toBe(
      failure,
    );
    expect(f.res.headersSent).toBe(false);
  });

  it("reports a later worker failure as a typed SSE error and closes without a false end", async () => {
    const f = fixture('{"type":"run.started","seq":1}\n');
    let reads = 0;
    f.ctx.readBatch = async (input) => {
      if (++reads > 1)
        throw Object.assign(new Error("worker gone"), { code: "bulk_executor_failed" });
      return readEventReplayBatch(input);
    };
    await streamRunEvents(f.ctx, "run-x", 0, f.req as any, f.res as any);
    expect(f.res.body).toContain("event: error\n");
    expect(f.res.body).toContain('"code":"bulk_executor_failed"');
    expect(f.res.body).not.toContain("event: end\n");
    expect(f.res.ended).toBe(true);
  });

  it("aborts the outstanding worker request when the client closes", async () => {
    const f = fixture('{"type":"run.started","seq":1}\n');
    let entered!: () => void;
    const queued = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let aborted = false;
    f.ctx.readBatch = async (_input, signal) => {
      entered();
      return new Promise((_resolve, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("aborted"));
          },
          { once: true },
        ),
      );
    };
    const running = streamRunEvents(f.ctx, "run-x", 0, f.req as any, f.res as any);
    await queued;
    f.res.emit("close");
    await expect(running).rejects.toThrow("aborted");
    expect(aborted).toBe(true);
    expect(f.res.headersSent).toBe(false);
  });

  it("keeps queued replay alive when only the completed request body closes", async () => {
    const f = fixture('{"type":"run.completed","seq":1}\n');
    Object.assign(f.req, { complete: true, destroyed: true, socket: { destroyed: false } });
    let entered!: () => void;
    const queued = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal: AbortSignal | undefined;
    f.ctx.readBatch = async (input, receivedSignal) => {
      signal = receivedSignal;
      entered();
      await barrier;
      return readEventReplayBatch(input);
    };
    const running = streamRunEvents(f.ctx, "run-x", 0, f.req as any, f.res as any);
    await queued;
    f.req.emit("close");
    expect(signal?.aborted).toBe(false);
    release();
    await running;
    expect(f.res.body).toContain("event: run.completed\n");
    expect(f.res.ended).toBe(true);
  });

  it("does not write after Stop ends the response before its close event", async () => {
    const f = fixture('{"type":"run.started","seq":1}\n');
    let entered!: () => void;
    const queued = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let fail!: (error: Error) => void;
    let reads = 0;
    f.ctx.readBatch = async (input) => {
      if (++reads === 1) return readEventReplayBatch(input);
      entered();
      return new Promise((_resolve, reject) => {
        fail = reject;
      });
    };
    const running = streamRunEvents(f.ctx, "run-x", 0, f.req as any, f.res as any);
    await queued;
    f.res.writableEnded = true;
    f.res.ended = true;
    f.res.accept = () => {
      throw new Error("write after end");
    };
    fail(Object.assign(new Error("stopping"), { code: "daemon_stopping" }));
    await running;
    expect(f.res.body).not.toContain("event: error\n");
    expect(f.ctx.sseClients.size).toBe(0);
  });
});
