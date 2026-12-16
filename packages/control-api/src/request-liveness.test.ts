import { once } from "node:events";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import { DaemonControlApiServer } from "./daemon-server.js";
import type { DaemonFacadeClient } from "./run-record.js";
import { requestGone } from "./request-liveness.js";
import { serveRunDetail } from "./run-detail-route.js";
import { summarizeRunPage } from "./run-list.js";

it("distinguishes a normally consumed body from a lost connection", () => {
  const socket = { destroyed: false };
  const req = {
    complete: true,
    destroyed: true,
    aborted: false,
    socket,
  } as IncomingMessage;
  const res = { destroyed: false } as ServerResponse;
  expect(requestGone(req, res)).toBe(false);
  req.complete = false;
  expect(requestGone(req, res)).toBe(true);
  req.complete = true;
  req.aborted = true;
  expect(requestGone(req, res)).toBe(true);
  req.aborted = false;
  socket.destroyed = true;
  expect(requestGone(req, res)).toBe(true);
});

it("does no request handling when already disconnected at entry", async () => {
  const list = vi.fn();
  const api = new DaemonControlApiServer({
    token: "fixture",
    daemon: { list } as unknown as DaemonFacadeClient,
  });
  const req = {
    aborted: true,
    get url() {
      throw new Error("parsed an abandoned URL");
    },
  } as unknown as IncomingMessage;
  const handle = api as unknown as {
    handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  };
  await handle.handle(req, { destroyed: true } as ServerResponse);
  expect(list).not.toHaveBeenCalled();
});

it.each(["lookup", "children"] as const)(
  "skips heavy detail after a real disconnect during %s, but projects a live request",
  async (phase) => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let closed!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const project = vi.fn(async () => JSON.stringify({ projected: true }));
    const cursor = vi.fn(async () => 0);
    let held = true;
    const block = async (at: string): Promise<void> => {
      if (held && phase === at) {
        entered();
        await gate;
      }
    };
    const pending: Promise<void>[] = [];
    const server = createServer((req, res) => {
      res.once("close", closed);
      pending.push(
        serveRunDetail(
          {
            findRun: async () => {
              await block("lookup");
              return { id: "job", state: "running" };
            },
            children: async () => {
              await block("children");
              return [];
            },
            project,
            cursor,
            serialized: (response, body) => response.end(body),
            json: (response, status, body) => {
              response.writeHead(status, { "content-type": "application/json" });
              response.end(JSON.stringify(body));
            },
          },
          "job",
          req,
          res,
        ),
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as { port: number };
    const url = `http://127.0.0.1:${address.port}/v2/runs/job`;
    const client = request(url);
    client.on("error", () => {});
    client.end();
    try {
      await waiting;
      client.destroy();
      await disconnected;
      release();
      await Promise.all(pending);
      expect(project).not.toHaveBeenCalled();
      expect(cursor).toHaveBeenCalledTimes(phase === "lookup" ? 0 : 1);
      held = false;
      const live = await fetch(url);
      expect(live.status).toBe(200);
      expect(await live.json()).toEqual({ projected: true });
      expect(project).toHaveBeenCalledOnce();
      expect(cursor).toHaveBeenCalledTimes(phase === "lookup" ? 1 : 2);
    } finally {
      release();
      client.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

it("ends only the disconnected context reader, then answers a live reader on daemon Stop", async () => {
  const cleanup = new AbortController();
  const service = vi.fn(async (input: { signal?: AbortSignal }) => {
    const signal = AbortSignal.any([cleanup.signal, ...(input.signal ? [input.signal] : [])]);
    signal.throwIfAborted();
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    signal.throwIfAborted();
  });
  const api = new DaemonControlApiServer({
    token: "fixture",
    daemon: {} as DaemonFacadeClient,
    services: { harnessModels: service },
  });
  const { host, port } = await api.start();
  const controller = new AbortController();
  const url = `http://${host}:${port}/v2/harnesses/cursor/models?view=accounts&includeModelContexts=true`;
  const read = (signal?: AbortSignal) =>
    fetch(url, {
      ...(signal ? { signal } : {}),
      headers: { authorization: "Bearer fixture", "X-Claudexor-Protocol-Major": "3" },
    });
  const disconnected = read(controller.signal).catch((error: unknown) => error);
  let live: Promise<Response> | undefined;
  try {
    await vi.waitFor(() => expect(service).toHaveBeenCalledOnce());
    live = read(AbortSignal.timeout(10_000));
    void live.catch(() => {});
    await vi.waitFor(() => expect(service).toHaveBeenCalledTimes(2));
    const [first, second] = service.mock.calls.map(([input]) => input.signal);
    expect(first?.aborted).toBe(false);
    expect(second?.aborted).toBe(false);
    controller.abort();
    await vi.waitFor(() => expect(first?.aborted).toBe(true));
    expect(second?.aborted).toBe(false);

    const stopped = api.stop();
    expect(second?.aborted).toBe(true);
    const response = await live;
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: "daemon_stopping",
      retryable: true,
      requiredActions: ["reconnect"],
    });
    await stopped;
  } finally {
    controller.abort();
    cleanup.abort();
    await Promise.allSettled([disconnected, live]);
    await api.stop();
  }
});

it("stops a yielding run page before projecting another row after disconnect", async () => {
  let active = true;
  const project = vi.fn((record) => {
    setImmediate(() => {
      active = false;
    });
    return record.id;
  });
  expect(
    await summarizeRunPage(
      [
        { id: "one", state: "running" },
        { id: "two", state: "running" },
      ],
      project,
      () => active,
    ),
  ).toEqual(["one"]);
  expect(project).toHaveBeenCalledOnce();
});
