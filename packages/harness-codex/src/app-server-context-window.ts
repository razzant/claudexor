import { spawnProcess } from "@claudexor/core";
import type { HarnessEvent } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import { asObject, type CodexAppServerRunInput, type JsonObject } from "./app-server-protocol.js";
import type { CodexCleanupEvidence } from "./app-server-threads.js";
import { CodexReasoningModeRefusal } from "./reasoning-mode.js";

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
  } catch (error) {
    if (error instanceof CodexReasoningModeRefusal) throw error;
    return null; // Optional discovery must not taint or disclose the normal run.
  } finally {
    clearTimeout(timer);
  }
}

async function readNativeCatalog(
  input: CodexAppServerRunInput,
  signal: AbortSignal,
  unconfirmed: (event: CodexCleanupEvidence) => void,
): Promise<unknown> {
  // Let Codex own authenticated freshness/identity and native defaults. No browser,
  // model turn, direct HTTP, copied personal configuration, or printed vendor output.
  const lines: string[] = [];
  let bytes = 0;
  let complete = false;
  let cleanupUnconfirmed = false;
  const reportCleanup = (evidence: CodexCleanupEvidence) => {
    cleanupUnconfirmed = true;
    unconfirmed(evidence);
  };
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
      allowUnconfirmedReadEnd: true,
      stdoutFraming: "lf",
      streamLimits: { stdoutFrameBytes: CATALOG_BYTES, queuedFrames: 1, stderrBytes: 8_192 },
      onTerminationUnconfirmed: reportCleanup,
    },
  )) {
    if (ev.type === "termination_unconfirmed") reportCleanup(ev);
    if (ev.type === "stdout" && !oversized.signal.aborted) {
      bytes += Buffer.byteLength(ev.line) + 1;
      if (bytes > CATALOG_BYTES) oversized.abort();
      else lines.push(ev.line);
    }
    if (ev.type === "exit")
      complete = ev.code === 0 && ev.signal === null && ev.drain !== "truncated";
  }
  return complete && !cleanupUnconfirmed && !signal.aborted && !oversized.signal.aborted
    ? JSON.parse(lines.join("\n"))
    : null;
}

/** Use only an unambiguous exact slug from the same native binary/profile/cwd. */
export async function codexDefaultContextWindow(
  input: CodexAppServerRunInput,
  request: Request,
  signal: AbortSignal,
  live: () => boolean,
  unconfirmed: (event: CodexCleanupEvidence) => void,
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
  // Legacy config/read reports the selected profile separately from the top-level
  // model and provider. Leave the merge to Codex rather than guessing its result.
  if (config["profile"] != null) return null;
  const provider = config["model_provider"];
  if (provider !== null && provider !== "openai") return null;
  // The built-in provider ID survives an explicit catalog URL override.
  const openaiProvider = asObject(asObject(config["model_providers"])?.["openai"]);
  if (config["model_catalog_json"] != null || openaiProvider?.["model_catalog_url"] != null)
    return null;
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

type RootFrame = { notification: JsonObject; turn: string | null; value?: number };

/**
 * Window evidence for this run's own root turns: the turn `turn/start`
 * confirmed (the anchor) and every root turn that started after it, the same
 * ownership the compaction observer uses. Root frames arrive before the start
 * reply can name the anchor (a resumed thread's in-flight turn, or this run's
 * own early frames), so they are held in arrival order and classified once
 * the anchor is bound; a refused start binds nothing and observes nothing.
 */
export class CodexContextWindow {
  requested: number | null = null;
  private observed: number | null = null;
  /** Latest root turn started, in arrival order and in applied order. */
  private latestArrived: string | null = null;
  private latest: string | null = null;
  /** Null until the anchor is bound; then this run's own root turns. */
  private owned: Set<string> | null = null;
  private ownsLater = false;
  private pending: RootFrame[] = [];
  // The arrival reader can advance past several turns before the stream drains.
  private readonly updates = new WeakMap<
    JsonObject,
    NonNullable<HarnessEvent["native_context_window"]>
  >();

  requestSentHandler(params: JsonObject): (() => void) | undefined {
    const window = contextWindowTokens(asObject(params["config"])?.["model_context_window"]);
    if (window === null) return undefined;
    return () => {
      this.requested = window;
    };
  }

  /** Binds the confirmed turn (`native_turn_id` of the started event) and returns its receipt.
   * An unproven anchor owns no turn: the observation stays unknown for the run. */
  start(event: HarnessEvent, confirmed = true): HarnessEvent {
    const anchor = confirmed ? event.payload?.["native_turn_id"] : undefined;
    const frames = this.pending;
    const anchorAt = frames.findIndex(
      (frame) => frame.value === undefined && frame.turn === anchor,
    );
    this.owned = new Set(typeof anchor === "string" && anchor ? [anchor] : []);
    this.ownsLater = anchorAt >= 0;
    for (const [index, frame] of frames.entries())
      if (anchorAt >= 0 && index > anchorAt && frame.value === undefined && frame.turn !== null)
        this.owned.add(frame.turn);
    this.pending = [];
    for (const frame of frames) this.apply(frame);
    return {
      ...event,
      native_context_window: { requested_tokens: this.requested, observed_tokens: null },
    };
  }

  /** A root `turn/started`, on arrival. */
  turnStarted(notification: JsonObject, turn: string | null): void {
    if (this.owned && this.ownsLater && turn !== null) this.owned.add(turn);
    this.accept({ notification, turn });
  }

  /** A root `thread/tokenUsage/updated`, on arrival; only the latest started turn's own number counts. */
  recordUsage(notification: JsonObject, params: JsonObject | null, root: string | null): void {
    const turn = params?.["turnId"];
    const value = contextWindowTokens(asObject(params?.["tokenUsage"])?.["modelContextWindow"]);
    if (!root || params?.["threadId"] !== root || typeof turn !== "string" || !turn) return;
    // Whether this was the current turn is a fact of arrival order, not of drain order.
    if (value === null || turn !== this.latestArrived) return;
    this.accept({ notification, turn, value });
  }

  private accept(frame: RootFrame): void {
    if (frame.value === undefined) this.latestArrived = frame.turn;
    if (this.owned) this.apply(frame);
    else this.pending.push(frame);
  }

  private apply(frame: RootFrame): void {
    if (frame.value === undefined) {
      if (frame.turn === this.latest) return;
      this.latest = frame.turn;
      if (this.observed === null) return;
      this.observed = null;
    } else {
      if (frame.turn === null || !this.owned?.has(frame.turn)) return;
      if (frame.value === this.observed) return;
      this.observed = frame.value;
    }
    this.updates.set(frame.notification, this.receipt());
  }

  status(notification: JsonObject, session_id: string): HarnessEvent | undefined {
    const receipt = this.updates.get(notification);
    return (
      receipt && {
        type: "status",
        session_id,
        ts: nowIso(),
        payload: { buffered: true },
        native_context_window: receipt,
      }
    );
  }

  receipt(): NonNullable<HarnessEvent["native_context_window"]> {
    return {
      requested_tokens: this.requested,
      observed_tokens: this.observed,
    };
  }
}
