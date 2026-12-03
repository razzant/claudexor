import { spawnProcess } from "@claudexor/core";
import type { HarnessEvent } from "@claudexor/schema";
import { asObject, type CodexAppServerRunInput, type JsonObject } from "./app-server-protocol.js";

const CONFIG_READ_MS = 1_500;
const CATALOG_READ_MS = 5_000;
const CATALOG_BYTES = 4 * 1024 * 1024;

type Request = (method: string, params: JsonObject, taint?: boolean) => Promise<JsonObject>;

function tokens(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

async function readEffectiveConfig(request: Request, cwd: string): Promise<JsonObject | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      request("config/read", { cwd, includeLayers: false }, false),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), CONFIG_READ_MS);
      }),
    ]);
    return asObject(result?.["config"]);
  } catch {
    return null; // Optional discovery must not taint or disclose the normal run.
  } finally {
    clearTimeout(timer);
  }
}

async function readNativeCatalog(
  input: CodexAppServerRunInput,
  signal: AbortSignal,
): Promise<unknown> {
  // Let Codex own authenticated freshness/identity and native defaults. No browser,
  // model turn, direct HTTP, copied personal configuration, or printed vendor output.
  const lines: string[] = [];
  let bytes = 0;
  let complete = false;
  for await (const ev of (input.spawn ?? spawnProcess)(
    input.bin,
    [...input.args, "debug", "models"],
    {
      cwd: input.spec.cwd,
      env: input.env,
      inheritEnv: input.spec.env_inheritance,
      abortSignal: signal,
      timeoutMs: CATALOG_READ_MS,
      stdoutFraming: "lf",
      streamLimits: { stdoutFrameBytes: CATALOG_BYTES, queuedFrames: 1, stderrBytes: 8_192 },
    },
  )) {
    if (ev.type === "termination_unconfirmed") return null;
    if (ev.type === "stdout") {
      bytes += Buffer.byteLength(ev.line) + 1;
      if (bytes > CATALOG_BYTES) return null;
      lines.push(ev.line);
    }
    if (ev.type === "exit")
      complete = ev.code === 0 && ev.signal === null && ev.drain !== "truncated";
  }
  return complete && !signal.aborted ? JSON.parse(lines.join("\n")) : null;
}

/** Use only an unambiguous exact slug from the same native binary/profile/cwd. */
export async function codexDefaultContextWindow(
  input: CodexAppServerRunInput,
  request: Request,
  signal: AbortSignal,
  live: () => boolean,
): Promise<number | null> {
  const { spec, env } = input;
  if (
    spec.credential_profile?.credential_kind !== "config_dir_login" ||
    !env["CODEX_HOME"] ||
    !live()
  )
    return null;
  // Reading the current config tells us nothing about the saved model of a model-less resume.
  if (spec.resume_session_id && !spec.model_hint) return null;
  const config = await readEffectiveConfig(request, spec.cwd);
  if (!config || !live() || config["model_context_window"] !== null) return null;
  const provider = config["model_provider"];
  if (provider !== null && provider !== "openai") return null;
  if (config["model_catalog_json"] != null) return null;
  const model = spec.model_hint ?? config["model"];
  if (typeof model !== "string" || !model.trim()) return null;
  try {
    const rows = asObject(await readNativeCatalog(input, signal))?.["models"];
    if (!Array.isArray(rows) || !live()) return null;
    const matches = rows.map(asObject).filter((row) => row?.["slug"] === model);
    if (matches.length !== 1) return null;
    const ordinary = tokens(matches[0]?.["context_window"]);
    const maximum = tokens(matches[0]?.["max_context_window"]);
    return ordinary !== null && maximum !== null && maximum > ordinary ? maximum : null;
  } catch {
    return null; // An older CLI, failed catalog read or unrecognized reply changes nothing.
  }
}

/** One receipt per physical app-server run. Thread/turn IDs come from real RPCs. */
export class CodexContextWindow {
  private requested: number | null = null;
  private observed: number | null = null;
  private turn: string | null = null;

  sent(method: string, params: JsonObject): void {
    if (method === "thread/start" || method === "thread/resume")
      this.requested = tokens(asObject(params["config"])?.["model_context_window"]);
    if (method === "turn/start") {
      this.turn = null;
      this.observed = null;
    }
  }

  acceptedTurn(id: unknown): void {
    this.turn = typeof id === "string" && id ? id : null;
  }

  observe(method: unknown, params: JsonObject | null, root: string | null): void {
    if (
      method !== "thread/tokenUsage/updated" ||
      !root ||
      params?.["threadId"] !== root ||
      !this.turn ||
      params["turnId"] !== this.turn
    )
      return;
    const value = tokens(asObject(params["tokenUsage"])?.["modelContextWindow"]);
    if (value !== null) this.observed = value;
  }

  receipt(terminalTurn: unknown): HarnessEvent["native_context_window"] {
    return {
      requested_tokens: this.requested,
      observed_tokens: this.turn && this.turn === terminalTurn ? this.observed : null,
    };
  }
}
