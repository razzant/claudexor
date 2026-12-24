import { PassThrough } from "node:stream";
import { vi } from "vitest";
import { acpBridgeServer } from "../../cli/src/bridge-serve.js";
import * as daemonRun from "../../cli/src/daemon-run.js";
import * as live from "../../cli/src/live.js";

/**
 * The server `claudexor acp serve` builds, with its session runner, cancel and question bridges and
 * run event feed, on two pipes. Only the daemon is scripted: `status` answers for its jobs and
 * `answer` for its Control API. `vi.restoreAllMocks()` takes the script away.
 */
export function serveWithScriptedDaemon(daemon: {
  status(jobId: string): Promise<{ state: string; runId?: string }>;
  answer(request: string, init: RequestInit): Response | Promise<Response>;
}) {
  vi.spyOn(daemonRun, "ensureDaemon").mockResolvedValue({
    client: { status: daemon.status },
    addr: { baseUrl: "http://127.0.0.1:1", token: "fixture" },
  } as never);
  const resultRead = vi.spyOn(daemonRun, "fetchRunDetail").mockResolvedValue(null);
  /** Every Control API request so far, as `METHOD /path`. */
  const requests: string[] = [];
  vi.spyOn(live, "controlApiFetch").mockImplementation(async (_addr, path, init = {}) => {
    // Like fetch, which sends nothing once its signal has aborted.
    init.signal?.throwIfAborted();
    const request = `${init.method ?? "GET"} ${path}`;
    requests.push(request);
    return daemon.answer(request, init);
  });
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();
  const server = acpBridgeServer({ read: clientToAgent, write: agentToClient });
  /** By the server's own books, how many prompts have not ended. */
  const open = () => server["prompts"].size + server["activeRuns"].size;
  return { requests, resultRead, clientToAgent, agentToClient, open, serving: server.serve() };
}
