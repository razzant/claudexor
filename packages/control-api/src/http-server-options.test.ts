import { Agent, request, type Server, type IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonControlApiServer } from "./daemon-server.js";
import { processTiming } from "@claudexor/util";
import type { DaemonFacadeClient } from "./run-record.js";

const unused = async (): Promise<never> => {
  throw new Error("the daemon facade is not used by this test");
};
const daemon: DaemonFacadeClient = {
  enqueue: unused,
  status: unused,
  list: unused,
  cancel: unused,
};

let api: DaemonControlApiServer | null = null;
afterEach(async () => {
  const owned = api;
  api = null;
  await owned?.stop();
});

const handler = () =>
  processTiming.facts().work.find((entry) => entry.kind === "control.handler")?.lifetime ?? {
    count: 0,
    totalMs: 0,
  };

describe("control API HTTP server timeouts", () => {
  it("applies HTTP timeouts and counts synchronous work serving a health check", async () => {
    api = new DaemonControlApiServer({ token: "token", daemon, host: "127.0.0.1", port: 0 });
    const { host, port } = await api.start();
    const server = (api as unknown as { server: Server }).server;
    expect(server).toMatchObject({
      keepAliveTimeout: 65_000,
      headersTimeout: 66_000,
      requestTimeout: 0,
    });
    const before = handler();
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(
        { host, port, path: "/healthz", headers: { host: "127.0.0.1" } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res));
        },
      );
      req.on("error", reject);
      req.end();
    });
    const after = handler();
    expect(response.statusCode).toBe(200);
    expect(response.headers["keep-alive"]).toBe("timeout=65");
    expect(after.count).toBeGreaterThan(before.count);
    expect(after.totalMs).toBeGreaterThan(before.totalMs);
  });

  it("stops without waiting out keep-alive for a response still in flight at stop", async () => {
    let answer!: (value: unknown) => void;
    let called!: () => void;
    const reached = new Promise<void>((resolve) => {
      called = resolve;
    });
    api = new DaemonControlApiServer({
      token: "token",
      daemon: {
        ...daemon,
        health: () => {
          called();
          return new Promise((resolve) => {
            answer = resolve;
          });
        },
      },
      host: "127.0.0.1",
      port: 0,
    });
    const { host, port } = await api.start();
    // A keep-alive client that never closes its socket on its own.
    const agent = new Agent({ keepAlive: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          {
            agent,
            host,
            port,
            path: "/v2/daemon/status",
            headers: {
              host: "127.0.0.1",
              authorization: ["Bearer", "token"].join(" "),
              "x-claudexor-protocol-major": "3",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
          },
        );
        req.on("error", reject);
        req.end();
      });
      await reached;
      const stopped = api.stop().then(() => "stopped");
      api = null;
      // An invalid status response must also finish draining at shutdown.
      answer({ ok: true });
      expect(await response).toBe(500);
      // Without the close-on-finish hook the socket idles for the 65 s
      // keep-alive window; the bound here is a hang detector, not a speed check.
      const hang = new Promise((resolve) => {
        timer = setTimeout(() => resolve("still waiting"), 20_000);
      });
      expect(await Promise.race([stopped, hang])).toBe("stopped");
    } finally {
      clearTimeout(timer);
      agent.destroy();
    }
  }, 30_000);
});
