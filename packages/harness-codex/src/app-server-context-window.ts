import { spawnProcess } from "@claudexor/core";
import type { HarnessEvent } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import { asObject, type CodexAppServerRunInput, type JsonObject } from "./app-server-protocol.js";

const CONFIG_READ_MS = 1_500;
const CATALOG_READ_MS = 5_000;
const CATALOG_BYTES = 4 * 1024 * 1024;

type Request = (method: string, params: JsonObject, taint?: boolean) => Promise<JsonObject>;

export function contextWindowTokens(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

async function probe(
  request: Request,
  method: string,
  params: JsonObject,
): Promise<JsonObject | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      request(method, params, false),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), CONFIG_READ_MS);
      }),
    ]);
  } catch {
    return null; // Optional discovery must not taint or disclose the normal run.
  } finally {
    clearTimeout(timer);
  }
}

async function readNativeCatalog(
  input: CodexAppServerRunInput,
  signal: AbortSignal,
  unconfirmed: (event: { survivors: number[]; unresolved: JsonObject[] }) => void,
): Promise<unknown> {
  // Let Codex own authenticated freshness/identity and native defaults. No browser,
  // model turn, direct HTTP, copied personal configuration, or printed vendor output.
  const lines: string[] = [];
  let bytes = 0;
  let complete = false;
  const oversized = new AbortController();
  for await (const ev of (input.spawn ?? spawnProcess)(
    input.bin,
    [...input.args, "debug", "models"],
    {
      cwd: input.spec.cwd,
      env: input.env,
      inheritEnv: input.spec.env_inheritance,
      abortSignal: AbortSignal.any([signal, oversized.signal]),
      timeoutMs: CATALOG_READ_MS,
      stdoutFraming: "lf",
      streamLimits: { stdoutFrameBytes: CATALOG_BYTES, queuedFrames: 1, stderrBytes: 8_192 },
    },
  )) {
    if (ev.type === "termination_unconfirmed") unconfirmed(ev);
    if (ev.type === "stdout" && !oversized.signal.aborted) {
      bytes += Buffer.byteLength(ev.line) + 1;
      if (bytes > CATALOG_BYTES) oversized.abort();
      else lines.push(ev.line);
    }
    if (ev.type === "exit")
      complete = ev.code === 0 && ev.signal === null && ev.drain !== "truncated";
  }
  return complete && !signal.aborted && !oversized.signal.aborted
    ? JSON.parse(lines.join("\n"))
    : null;
}

/** Use only an unambiguous exact slug from the same native binary/profile/cwd. */
export async function codexDefaultContextWindow(
  input: CodexAppServerRunInput,
  request: Request,
  signal: AbortSignal,
  live: () => boolean,
  unconfirmed: (event: { survivors: number[]; unresolved: JsonObject[] }) => void,
): Promise<number | null> {
  const { spec, env } = input;
  if (!input.managedSubscription || !env["CODEX_HOME"] || !live()) return null;
  // Reading the current config tells us nothing about the saved model of a model-less resume.
  if (spec.resume_session_id && !spec.model_hint) return null;
  const config = asObject(
    (
      await probe(request, "config/read", {
        cwd: spec.cwd,
        includeLayers: false,
      })
    )?.["config"],
  );
  if (!config || !live() || config["model_context_window"] !== null) return null;
  const provider = config["model_provider"];
  if (provider !== null && provider !== "openai") return null;
  if (config["model_catalog_json"] != null) return null;
  if (spec.resume_session_id) {
    // Confirm the persisted provider without loading turns. Resume may retain it
    // even when supplied a new model, so the effective cwd config alone is not proof.
    const result = await probe(request, "thread/read", {
      threadId: spec.resume_session_id,
      includeTurns: false,
    });
    const thread = asObject(result?.["thread"]);
    if (thread?.["id"] !== spec.resume_session_id || thread["modelProvider"] !== "openai")
      return null;
  }
  let model = spec.model_hint ?? config["model"];
  if (model === null && live()) {
    const reply = await probe(request, "model/list", {});
    const data = reply?.["data"];
    if (reply?.["nextCursor"] !== null || !Array.isArray(data)) return null;
    const rows = data.map(asObject);
    if (rows.some((row) => typeof row?.["isDefault"] !== "boolean")) return null;
    const defaults = rows.filter((row) => row?.["isDefault"] === true);
    if (defaults.length !== 1) return null;
    model = defaults[0]?.["model"];
  }
  if (typeof model !== "string" || !model.trim() || !live()) return null;
  try {
    const rows = asObject(await readNativeCatalog(input, signal, unconfirmed))?.["models"];
    if (!Array.isArray(rows) || !live()) return null;
    const matches = rows.map(asObject).filter((row) => row?.["slug"] === model);
    if (matches.length !== 1) return null;
    const ordinary = contextWindowTokens(matches[0]?.["context_window"]);
    const maximum = contextWindowTokens(matches[0]?.["max_context_window"]);
    return ordinary !== null && maximum !== null && maximum > ordinary ? maximum : null;
  } catch {
    return null; // An older CLI, failed catalog read or unrecognized reply changes nothing.
  }
}

/** State local to one app-server stream. Only explicit native root ownership qualifies. */
export class CodexContextWindow {
  requested: number | null = null;
  private observed: number | null = null;
  private turn: string | null = null;
  private readonly updates = new WeakMap<JsonObject, HarnessEvent["native_context_window"]>();

  start(event: HarnessEvent): HarnessEvent {
    return {
      ...event,
      native_context_window: { requested_tokens: this.requested, observed_tokens: null },
    };
  }

  record(notification: JsonObject, root: string | null, stopped: boolean): void {
    const method = notification["method"];
    if (stopped && method === "turn/started") return;
    if (this.observe(method, asObject(notification["params"]), root))
      this.updates.set(notification, this.receipt());
  }

  status(notification: JsonObject, session_id: string): HarnessEvent | undefined {
    const receipt = this.updates.get(notification);
    return (
      receipt && {
        type: "status",
        session_id,
        ts: nowIso(),
        native_context_window: receipt,
      }
    );
  }

  private observe(method: unknown, params: JsonObject | null, root: string | null): boolean {
    if (!root || params?.["threadId"] !== root) return false;
    if (method === "turn/started") {
      const id = asObject(params["turn"])?.["id"];
      if (typeof id !== "string" || !id || id === this.turn) return false;
      this.turn = id;
      const changed = this.observed !== null;
      this.observed = null;
      return changed;
    }
    if (method !== "thread/tokenUsage/updated" || !this.turn || params["turnId"] !== this.turn)
      return false;
    const value = contextWindowTokens(asObject(params["tokenUsage"])?.["modelContextWindow"]);
    if (value === null || value === this.observed) return false;
    this.observed = value;
    return true;
  }

  receipt(): HarnessEvent["native_context_window"] {
    return {
      requested_tokens: this.requested,
      observed_tokens: this.observed,
    };
  }
}
