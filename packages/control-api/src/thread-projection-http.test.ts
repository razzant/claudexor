import { request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  CONTROL_CAPABILITIES_HEADER,
  CONTROL_CONTINUITY_DEGRADED_HEADER,
  CONTROL_FAILURE_CODES_HEADER,
  CONTROL_ROUTE_RECEIPT_HEADER,
  CONTROL_THREAD_ATTACHMENTS_HEADER,
  ControlThreadDetail,
} from "@claudexor/schema";
import { expect, it, vi } from "vitest";
import { BulkExecutor } from "./bulk-executor.js";
import { projectBulkJob } from "./bulk-worker.js";
import { DaemonControlApiServer } from "./daemon-server.js";
import type { DaemonRunRecord } from "./run-record.js";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Observe server-side close and handler completion; no elapsed-time assertion.
type Probe = {
  server: Server;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  runNeedsAttention(record: DaemonRunRecord): boolean;
};

it("GET detail retains the released shape and opts into metadata on a runless turn", async () => {
  const createdAt = "2026-12-20T12:00:00Z";
  const file = { kind: "file", mime: "audio/wav", name: "clip.wav", size_bytes: 44, path: "/blob" };
  const server = new DaemonControlApiServer({
    token: "detail-test",
    daemon: {
      list: async () => [],
      status: async () => ({ id: "unused", state: "queued" }),
      enqueue: async () => ({ id: "unused", state: "queued" }),
      cancel: async () => ({}),
    },
    services: {
      threadDetail: async () => ({
        thread: { id: "thread", created_at: createdAt, updated_at: createdAt },
        sessions: [],
        turns: [{ id: "turn", thread_id: "thread", created_at: createdAt, attachments: [file] }],
      }),
    },
  });
  try {
    const { host, port } = await server.start();
    const handshake = await fetch(`http://${host}:${port}/v2/handshake`, {
      method: "POST",
      headers: { authorization: "Bearer detail-test", "content-type": "application/json" },
      body: JSON.stringify({ client: "fixture", protocolMajor: 3 }),
    });
    expect(handshake.status).toBe(200);
    expect(handshake.headers.get("x-claudexor-failure-codes")).toBe("4");
    await handshake.json();
    for (const value of ["0", "1"]) {
      const response = await fetch(`http://${host}:${port}/v2/threads/thread`, {
        headers: {
          authorization: "Bearer detail-test",
          "X-Claudexor-Protocol-Major": "3",
          [CONTROL_THREAD_ATTACHMENTS_HEADER]: value,
        },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("vary")).toContain(CONTROL_THREAD_ATTACHMENTS_HEADER);
      const valueOnWire = (await response.json()) as { turns: unknown[] };
      const turn = ControlThreadDetail.parse(valueOnWire).turns[0];
      expect(turn?.run).toBeNull();
      if (value === "1") {
        expect(turn?.attachments).toEqual([
          { kind: "file", mime: "audio/wav", name: "clip.wav", sizeBytes: 44 },
        ]);
      } else expect(valueOnWire.turns[0]).not.toHaveProperty("attachments");
    }
  } finally {
    await server.stop();
  }
});

it.each(["connected", "list", "summary"] as const)(
  "thread detail stops scheduling on close and completes connected cards (%s)",
  async (stage) => {
    const disconnect = stage !== "connected";
    const runs: DaemonRunRecord[] = Array.from({ length: 3 }, (_, i) => ({
      id: `job-${i}`,
      runId: `run-${i}`,
      state: "succeeded",
      params: { mode: "ask" },
    }));
    const timestamp = "2026-10-28T00:00:00Z";
    const entered = latch(),
      release = latch(),
      closed = latch(),
      done = latch();
    const summaries: string[] = [];
    const execute = vi.spyOn(BulkExecutor.prototype, "execute").mockImplementation(async (job) => {
      if (job.kind === "summary") {
        summaries.push(job.input.record.id);
        if (stage !== "list" && summaries.length === 1) {
          entered.resolve();
          await release.promise;
        }
      }
      return (await projectBulkJob(job, async () => null)) as never;
    });
    const server = new DaemonControlApiServer({
      token: "turn-cards",
      daemon: {
        list: async () => {
          if (stage === "list") {
            entered.resolve();
            await release.promise;
          }
          return runs;
        },
        status: async () => runs[0]!,
        enqueue: async () => ({ id: "unused", state: "queued" }),
        cancel: async () => ({}),
      },
      services: {
        threadDetail: async () => ({
          thread: {
            id: "thread",
            head_run_id: "run-2",
            mode: "ask",
            created_at: timestamp,
            updated_at: timestamp,
          },
          sessions: [],
          turns: runs.map((run, i) => ({
            id: `turn-${i}`,
            thread_id: "thread",
            run_id: run.runId,
            created_at: timestamp,
          })),
        }),
      },
    });
    const probe = server as unknown as Probe;
    const handle = probe.handle.bind(server);
    const handler = vi.spyOn(probe, "handle").mockImplementation(async (req, res) => {
      try {
        await handle(req, res);
      } finally {
        done.resolve();
      }
    });
    const attention = vi.spyOn(probe, "runNeedsAttention");
    let client: ReturnType<typeof request> | undefined;
    try {
      const { host, port } = await server.start();
      probe.server.once("request", (_req, res) => res.once("close", closed.resolve));
      const response = new Promise<{ status: number; body: string } | null>((resolve, reject) => {
        client = request(
          `http://${host}:${port}/v2/threads/thread`,
          {
            headers: { authorization: "Bearer turn-cards", "X-Claudexor-Protocol-Major": "3" },
          },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              body += chunk;
            });
            res.on("end", () => resolve({ status: res.statusCode!, body }));
          },
        );
        client.on("error", (error) => (disconnect ? resolve(null) : reject(error)));
        client.end();
      });
      await entered.promise;
      if (disconnect) {
        client!.destroy();
        await closed.promise;
      }
      release.resolve();
      await done.promise;
      if (disconnect) {
        expect(summaries).toEqual(stage === "list" ? [] : ["job-0"]);
        expect(attention).not.toHaveBeenCalled();
        expect(await response).toBeNull();
      } else {
        const received = (await response)!;
        expect(received.status).toBe(200);
        const detail = ControlThreadDetail.parse(JSON.parse(received.body));
        expect(detail.turns.map((turn) => [turn.runId, turn.run?.state])).toEqual(
          runs.map((r) => [r.runId, "succeeded"]),
        );
        expect(summaries).toEqual(runs.map((r) => r.id));
        expect(detail.thread.needsHuman).toBe(false);
        expect(attention).toHaveBeenCalledOnce();
      }
    } finally {
      release.resolve();
      client?.destroy();
      await server.stop();
      handler.mockRestore();
      attention.mockRestore();
      execute.mockRestore();
    }
  },
);

it("thread detail tells only a client that opted in that a turn ran without earlier messages", async () => {
  const at = "2026-10-28T00:00:00Z";
  const unexpected = async () => {
    throw new Error("unexpected daemon call");
  };
  const server = new DaemonControlApiServer({
    token: "turn-cards",
    daemon: { list: async () => [], status: unexpected, enqueue: unexpected, cancel: unexpected },
    services: {
      threadDetail: async () => ({
        thread: { id: "thread", mode: "ask", created_at: at, updated_at: at },
        sessions: [],
        turns: [
          {
            id: "turn",
            thread_id: "thread",
            run_id: null,
            continuity: {
              kind: "fresh",
              packet_turns: 0,
              summarized: false,
              lane_switched_from: { harness_id: "claude", profile_id: "work" },
              degraded: true,
            },
            created_at: at,
          },
        ],
      }),
    },
  });
  try {
    const { host, port } = await server.start();
    const read = async (headers: Record<string, string>) => {
      const response = await fetch(`http://${host}:${port}/v2/threads/thread`, {
        headers: {
          authorization: "Bearer turn-cards",
          "X-Claudexor-Protocol-Major": "3",
          ...headers,
        },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("vary")).toBe(
        "x-claudexor-capabilities, x-claudexor-continuity-degraded, x-claudexor-thread-attachments",
      );
      return ControlThreadDetail.parse(await response.json()).turns.map((t) => t.continuity);
    };
    const laneSwitchedFrom = { harness: "claude", profileId: "work" };
    const released = { kind: "fresh", packetTurns: 0, summarized: false, laneSwitchedFrom };
    // Released strict clients send these already; their thread schema forbids the new key.
    const deadlineOnly = { [CONTROL_CAPABILITIES_HEADER]: "1" };
    const everyEarlierHeader = {
      ...deadlineOnly,
      [CONTROL_ROUTE_RECEIPT_HEADER]: "1",
      [CONTROL_FAILURE_CODES_HEADER]: "2",
    };
    for (const headers of [
      {},
      { [CONTROL_CONTINUITY_DEGRADED_HEADER]: "0" },
      deadlineOnly,
      everyEarlierHeader,
    ] as Record<string, string>[])
      expect(await read(headers)).toEqual([released]);
    expect(await read({ [CONTROL_CONTINUITY_DEGRADED_HEADER]: "1" })).toEqual([
      { ...released, degraded: true },
    ]);
  } finally {
    await server.stop();
  }
});
