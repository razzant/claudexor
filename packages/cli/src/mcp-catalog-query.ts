import { connectDaemonIfRunning, ensureDaemon } from "./daemon-run.js";
import { controlApiFetch } from "./live.js";
import { daemonUnavailableError } from "./mcp-daemon-unavailable.js";
import { controlProblemError } from "./cli-error.js";
import { readRoutingEvidence } from "./account-routing-read.js";

export async function catalogQuery(
  mode: "__status" | "__capabilities" | "__accounts",
  requireExistingDaemon = false,
  options: { fresh?: boolean; beltContext?: boolean; signal?: AbortSignal } = {},
): Promise<Record<string, unknown>> {
  const { signal } = options;
  const connection = requireExistingDaemon
    ? await connectDaemonIfRunning(undefined, { signal })
    : await ensureDaemon(undefined, signal);
  signal?.throwIfAborted();
  if (!connection)
    throw daemonUnavailableError(options.beltContext === true, "catalog unavailable");
  const get = async (path: string) => {
    signal?.throwIfAborted();
    const response = await controlApiFetch(connection.addr, path, { signal });
    const { status } = response;
    const body = await response.json().catch((error) => {
      signal?.throwIfAborted();
      if (response.ok) throw error;
      return {};
    });
    signal?.throwIfAborted();
    if (!response.ok) {
      const problem = controlProblemError(
        status,
        body,
        `control API ${path} failed (HTTP ${status})`,
      );
      throw Object.assign(problem, { status });
    }
    return body as Record<string, unknown>;
  };
  if (mode === "__accounts") {
    const body = await get(
      options.fresh === true ? "/credential-profiles?snapshot=true" : "/credential-profiles",
    );
    const routing = await readRoutingEvidence(get);
    signal?.throwIfAborted();
    return { ...body, ...routing };
  }
  const body = await get(mode === "__status" ? "/harnesses" : "/agent-capabilities");
  if (mode !== "__status") return body;
  const harnesses = Array.isArray(body["harnesses"])
    ? (body["harnesses"] as Record<string, unknown>[])
    : [];
  return {
    ...body,
    available: harnesses.filter((item) => item["status"] === "ok").map((item) => item["id"]),
  };
}
