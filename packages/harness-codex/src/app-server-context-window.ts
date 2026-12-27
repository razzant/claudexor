import { spawnProcess } from "@claudexor/core";
import type { HarnessEvent } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import { asObject, type CodexAppServerRunInput, type JsonObject } from "./app-server-protocol.js";
import type { CodexCleanupEvidence } from "./app-server-threads.js";
import { CodexCatalogLaunch } from "./catalog-launch.js";
import {
  contextWindowTokens,
  readCodexCatalogWindows,
  type CodexCatalogWindows,
} from "./catalog-windows.js";
import { readingDeadline } from "./reading-deadline.js";
import { CodexReasoningModeRefusal } from "./reasoning-mode.js";

/** Readable time (reading-deadline.ts) for one app-server answer. */
const RPC_READ_MS = 10_000;
/** Readable time for the whole model list, a separate process with a large answer. */
const CATALOG_READ_MS = 20_000;
/** After this time by the clock a longer window from an earlier list is enough. */
const CATALOG_RECALL_MS = 5_000;
/** All these reads together, by the clock: some callers give a whole start about a minute. */
const DISCOVERY_WALL_MS = 35_000;
const CATALOG_BYTES = 4 * 1024 * 1024;

type DefaultReason = NonNullable<HarnessEvent["native_context_window_default_reason"]>;
type Request = (method: string, params: JsonObject, taint?: boolean) => Promise<JsonObject>;

async function probe(
  request: Request,
  method: string,
  params: JsonObject,
  leftMs: () => number,
): Promise<JsonObject | "late" | null> {
  let disarm: (() => void) | undefined;
  try {
    return await Promise.race([
      request(method, params, false),
      new Promise<"late">((resolve) => {
        const wallMs = Math.min(2 * RPC_READ_MS, leftMs());
        disarm = readingDeadline(RPC_READ_MS, () => resolve("late"), wallMs);
      }),
    ]);
  } catch (error) {
    if (error instanceof CodexReasoningModeRefusal) throw error;
    return null; // Optional discovery must not taint or disclose the normal run.
  } finally {
    disarm?.();
  }
}

/** The sizes this read got. `late` when it was given up on while it could still have
 * succeeded, `failed` when it ended by itself without a usable list. `signal` is the
 * run's Stop, `late` this read's own deadline. */
async function readNativeCatalog(
  input: CodexAppServerRunInput,
  signal: AbortSignal,
  late: AbortSignal,
  unconfirmed: (event: CodexCleanupEvidence) => void,
): Promise<CodexCatalogWindows | "late" | "failed"> {
  // Let Codex own authenticated freshness/identity and native defaults. No browser,
  // model turn, direct HTTP, copied personal configuration, or printed vendor output.
  const lines: string[] = [];
  let bytes = 0;
  let complete = false;
  let failed = false;
  let cleanupUnconfirmed = false;
  const reportCleanup = (evidence: CodexCleanupEvidence) => {
    cleanupUnconfirmed = true;
    unconfirmed(evidence);
  };
  /** An end before the deadline is the child's own, or follows a frame over the limit. */
  const observeExit = (code: number | null, by: NodeJS.Signals | null) => {
    if (!late.aborted && (code !== 0 || by !== null)) failed = true;
  };
  const oversized = new AbortController();
  try {
    for await (const ev of (input.spawn ?? spawnProcess)(
      input.bin,
      [...input.args, "debug", "models"],
      {
        cwd: input.spec.cwd,
        env: input.env,
        inheritEnv: input.spec.env_inheritance,
        // No `timeoutMs`: that clock also runs while this process cannot read.
        abortSignal: AbortSignal.any([signal, late, oversized.signal]),
        // A prompt-free read has nothing to wind down: end its tree at once.
        cancelSignal: "SIGKILL",
        cancelKillDelayMs: 0,
        allowUnconfirmedReadEnd: true,
        stdoutFraming: "lf",
        streamLimits: { stdoutFrameBytes: CATALOG_BYTES, queuedFrames: 1, stderrBytes: 8_192 },
        onExit: observeExit,
        onTerminationUnconfirmed: reportCleanup,
      },
    )) {
      if (ev.type === "termination_unconfirmed") reportCleanup(ev);
      if (ev.type === "stdout" && !oversized.signal.aborted) {
        bytes += Buffer.byteLength(ev.line) + 1;
        if (bytes > CATALOG_BYTES) {
          failed = true;
          oversized.abort();
        } else lines.push(ev.line);
      }
      if (ev.type === "exit") {
        observeExit(ev.code, ev.signal);
        complete = ev.code === 0 && ev.signal === null && ev.drain !== "truncated";
      }
    }
    if (complete && !failed && !cleanupUnconfirmed && !signal.aborted)
      return readCodexCatalogWindows(JSON.parse(lines.join("\n"))) ?? "failed";
  } catch {
    // An older CLI, a failed read, an unrecognized reply, or a list this read cut off.
    if (complete) failed = true;
  }
  return late.aborted && !failed ? "late" : "failed";
}

/** `model`'s longer window from the list read now, or from an earlier list once this
 * read is late. Without a longer window there the read goes on up to its own bound. */
async function catalogWindow(
  input: CodexAppServerRunInput,
  launch: CodexCatalogLaunch,
  addresses: unknown[],
  model: string,
  signal: AbortSignal,
  leftMs: () => number,
  unconfirmed: (event: CodexCleanupEvidence) => void,
): Promise<number | DefaultReason> {
  const done = new AbortController(); // Nothing here outlives this call or a Stop.
  const released = AbortSignal.any([signal, done.signal]);
  // Compared once as the list starts, so a login that is back later is not missed.
  const before = launch.key(addresses, released);
  const key = async () => (await before) && (await launch.key(addresses, released));
  const earlier = async () => {
    const same = await key();
    return same === null ? undefined : launch.longer(same, model);
  };
  const late = new AbortController();
  const recall = (): void =>
    void earlier().then((window) => {
      if (window !== undefined) late.abort();
    });
  const disarmRecall = readingDeadline(CATALOG_RECALL_MS, recall, CATALOG_RECALL_MS);
  const wallMs = Math.min(2 * CATALOG_READ_MS, leftMs());
  const disarm = readingDeadline(CATALOG_READ_MS, () => late.abort(), wallMs);
  try {
    // With the common bound spent, a list process would only be started to be killed.
    const windows =
      leftMs() > 0 ? await readNativeCatalog(input, signal, late.signal, unconfirmed) : "late";
    disarmRecall();
    disarm();
    if (windows === "failed") return "not_established";
    if (windows === "late") return (await earlier()) ?? "model_list_late";
    const same = await key();
    if (same !== null) launch.remember(same, windows);
    const longer = windows.get(model);
    return longer === undefined ? "not_established" : (longer ?? "no_longer_window");
  } finally {
    disarmRecall();
    disarm();
    done.abort();
  }
}

/** The longer window to request, or why the native default stays. Use only an
 * unambiguous exact slug from the same native binary/profile/cwd. Once the run is
 * no longer live the caller dispatches nothing, and the answer means nothing. */
export async function codexDefaultContextWindow(
  input: CodexAppServerRunInput,
  launch: CodexCatalogLaunch | undefined,
  request: Request,
  signal: AbortSignal,
  live: () => boolean,
  unconfirmed: (event: CodexCleanupEvidence) => void,
): Promise<number | DefaultReason> {
  const { spec } = input;
  if (!launch || !live()) return "not_established";
  // Reading the current config tells us nothing about the saved model of a model-less resume.
  if (spec.resume_session_id && !spec.model_hint) return "not_established";
  const endsAt = performance.now() + DISCOVERY_WALL_MS;
  const leftMs = () => Math.max(0, endsAt - performance.now());
  const settings = await probe(
    request,
    "config/read",
    { cwd: spec.cwd, includeLayers: false },
    leftMs,
  );
  if (settings === "late") return "settings_late";
  const config = asObject(settings?.["config"]);
  if (!config || !live()) return "not_established";
  if (contextWindowTokens(config["model_context_window"]) !== null) return "explicit_window";
  if (config["model_context_window"] !== null) return "not_established";
  // Legacy config/read reports the selected profile separately from the top-level
  // model and provider. Leave the merge to Codex rather than guessing its result.
  if (config["profile"] != null) return "not_established";
  const provider = config["model_provider"];
  if (provider !== null && provider !== "openai") return "not_established";
  // The built-in provider ID survives an explicit catalog URL override.
  const openaiProvider = asObject(asObject(config["model_providers"])?.["openai"]);
  if (config["model_catalog_json"] != null || openaiProvider?.["model_catalog_url"] != null)
    return "not_established";
  if (spec.resume_session_id) {
    // Confirm the persisted provider without loading turns. Resume may retain it
    // even when supplied a new model, so the effective cwd config alone is not proof.
    const result = await probe(
      request,
      "thread/read",
      { threadId: spec.resume_session_id, includeTurns: false },
      leftMs,
    );
    if (result === "late") return "session_late";
    const thread = asObject(result?.["thread"]);
    if (thread?.["id"] !== spec.resume_session_id || thread["modelProvider"] !== "openai")
      return "not_established";
  }
  let model = spec.model_hint ?? config["model"];
  if (model === null && live()) {
    const reply = await probe(request, "model/list", {}, leftMs);
    if (reply === "late") return "default_model_late";
    const data = reply?.["data"];
    if (reply?.["nextCursor"] !== null || !Array.isArray(data)) return "not_established";
    const rows = data.map(asObject);
    if (rows.some((row) => typeof row?.["isDefault"] !== "boolean")) return "not_established";
    const defaults = rows.filter((row) => row?.["isDefault"] === true);
    if (defaults.length !== 1) return "not_established";
    model = defaults[0]?.["model"];
  }
  if (typeof model !== "string" || !model.trim() || !live()) return "not_established";
  // Another address can serve another list to the same login.
  const addresses = [
    config["chatgpt_base_url"],
    config["openai_base_url"],
    openaiProvider?.["base_url"],
  ];
  return await catalogWindow(input, launch, addresses, model, signal, leftMs, unconfirmed);
}

type Receipt = Pick<HarnessEvent, "native_context_window" | "native_context_window_default_reason">;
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
  /** Why no longer window is requested; unset before that choice and when one is. */
  defaultReason?: DefaultReason;
  private observed: number | null = null;
  /** Latest root turn started, in arrival order and in applied order. */
  private latestArrived: string | null = null;
  private latest: string | null = null;
  /** Null until the anchor is bound; then this run's own root turns. */
  private owned: Set<string> | null = null;
  private ownsLater = false;
  private pending: RootFrame[] = [];
  // The arrival reader can advance past several turns before the stream drains.
  private readonly updates = new WeakMap<JsonObject, Receipt>();
  /** Only a managed login has a catalog to ask. */
  readonly catalog?: CodexCatalogLaunch;

  /** Construct right before the app-server is launched. */
  constructor(input: CodexAppServerRunInput) {
    if (input.managedSubscription && input.env["CODEX_HOME"])
      this.catalog = new CodexCatalogLaunch(input, input.env["CODEX_HOME"]);
  }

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
    return { ...event, ...this.receipt(null) };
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
        ...receipt,
      }
    );
  }

  /** Both fields together: a later receipt replaces an earlier one whole. */
  receipt(observed_tokens = this.observed): Receipt {
    return {
      native_context_window: { requested_tokens: this.requested, observed_tokens },
      ...(this.defaultReason ? { native_context_window_default_reason: this.defaultReason } : {}),
    };
  }
}
