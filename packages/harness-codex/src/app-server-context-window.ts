import { join } from "node:path";
import { observeHarnessProgram, spawnProcess } from "@claudexor/core";
import type { HarnessEvent } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import { asObject, type CodexAppServerRunInput, type JsonObject } from "./app-server-protocol.js";
import type { CodexCleanupEvidence } from "./app-server-threads.js";
import {
  contextWindowTokens,
  openCodexCatalogWindows,
  readCodexCatalogWindows,
  type CodexCatalogWindows,
} from "./catalog-windows.js";
import { codexCatalogCacheKey } from "./effort-probe.js";
import { probeEnv } from "./missing-cli.js";
import { codexFileVersion } from "./profile-login-identity.js";
import { CODEX_PROGRAM } from "./program.js";
import { readingDeadline } from "./reading-deadline.js";
import { CodexReasoningModeRefusal } from "./reasoning-mode.js";

/** Readable time (reading-deadline.ts) for one app-server answer. */
const RPC_READ_MS = 10_000;
/** Readable time for the whole model list, a separate process with a large answer. */
const CATALOG_READ_MS = 20_000;
/** After this time by the clock a longer window from an earlier list is enough. */
const CATALOG_RECALL_MS = 5_000;
const CATALOG_BYTES = 4 * 1024 * 1024;

type DefaultReason = NonNullable<HarnessEvent["native_context_window_default_reason"]>;
type Request = (method: string, params: JsonObject, taint?: boolean) => Promise<JsonObject>;

async function probe(
  request: Request,
  method: string,
  params: JsonObject,
): Promise<JsonObject | "late" | null> {
  let disarm: (() => void) | undefined;
  try {
    return await Promise.race([
      request(method, params, false),
      new Promise<"late">((resolve) => {
        disarm = readingDeadline(RPC_READ_MS, () => resolve("late"));
      }),
    ]);
  } catch (error) {
    if (error instanceof CodexReasoningModeRefusal) throw error;
    return null; // Optional discovery must not taint or disclose the normal run.
  } finally {
    disarm?.();
  }
}

/** `signal` is the run's Stop, `late` this read's own deadline. */
async function readNativeCatalog(
  input: CodexAppServerRunInput,
  signal: AbortSignal,
  late: AbortSignal,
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
      // No `timeoutMs`: that clock also runs while this process cannot read.
      abortSignal: AbortSignal.any([signal, late, oversized.signal]),
      // A prompt-free read has nothing to wind down: end its tree at once.
      cancelSignal: "SIGKILL",
      cancelKillDelayMs: 0,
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

/** Whose list this is: the effort cache's identity, the version of the login file and
 * the service addresses in effect. These sizes have no age limit, so a login made
 * outside the daemon must change their key. Null when any part cannot be established:
 * such a list is read as usual, but neither remembered nor replaced by an earlier one. */
async function catalogIdentity(
  { bin, env }: CodexAppServerRunInput,
  addresses: unknown[],
): Promise<string | null> {
  try {
    const login = await codexFileVersion(join(env["CODEX_HOME"]!, "auth.json"));
    const observed = await observeHarnessProgram(CODEX_PROGRAM, env, bin, { probe: false });
    return login && observed.program
      ? JSON.stringify([codexCatalogCacheKey(bin, probeEnv(env), observed.key), login, addresses])
      : null;
  } catch {
    return null;
  }
}

/** `model`'s longer window from the list read now, or from an earlier list once this
 * read is late. Without a longer window there the read goes on up to its own bound. */
async function catalogWindow(
  input: CodexAppServerRunInput,
  addresses: unknown[],
  model: string,
  signal: AbortSignal,
  live: () => boolean,
  unconfirmed: (event: CodexCleanupEvidence) => void,
): Promise<number | DefaultReason> {
  const cache = openCodexCatalogWindows();
  const identity = await catalogIdentity(input, addresses);
  if (!live()) return "not_established"; // Stopped meanwhile: launch nothing.
  const unchanged = async () =>
    identity !== null && (await catalogIdentity(input, addresses)) === identity ? identity : null;
  const earlier = async () => {
    const key = await unchanged();
    return key === null ? undefined : cache.longer(key, model);
  };
  const late = new AbortController();
  const recall = (): void =>
    void earlier().then((window) => {
      if (window !== undefined) late.abort();
    });
  const disarmRecall = readingDeadline(CATALOG_RECALL_MS, recall, CATALOG_RECALL_MS);
  const disarm = readingDeadline(CATALOG_READ_MS, () => late.abort());
  let windows: CodexCatalogWindows | null = null;
  try {
    windows = readCodexCatalogWindows(
      await readNativeCatalog(input, signal, late.signal, unconfirmed),
    );
  } catch {
    // An older CLI, a failed read, an unrecognized reply, or a list this read cut off.
  } finally {
    disarmRecall();
    disarm();
  }
  if (!windows) {
    if (!late.signal.aborted) return "not_established";
    return (await earlier()) ?? "model_list_late";
  }
  // A login that changed during the read leaves unknown whose list this is.
  const key = await unchanged();
  if (key !== null) cache.remember(key, windows);
  const longer = windows.get(model);
  return longer === undefined ? "not_established" : (longer ?? "no_longer_window");
}

/** The longer window to request, or why the native default stays. Use only an
 * unambiguous exact slug from the same native binary/profile/cwd. Once the run is
 * no longer live the caller dispatches nothing, and the answer means nothing. */
export async function codexDefaultContextWindow(
  input: CodexAppServerRunInput,
  request: Request,
  signal: AbortSignal,
  live: () => boolean,
  unconfirmed: (event: CodexCleanupEvidence) => void,
): Promise<number | DefaultReason> {
  const { spec, env } = input;
  if (!input.managedSubscription || !env["CODEX_HOME"] || !live()) return "not_established";
  // Reading the current config tells us nothing about the saved model of a model-less resume.
  if (spec.resume_session_id && !spec.model_hint) return "not_established";
  const settings = await probe(request, "config/read", { cwd: spec.cwd, includeLayers: false });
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
    const result = await probe(request, "thread/read", {
      threadId: spec.resume_session_id,
      includeTurns: false,
    });
    if (result === "late") return "session_late";
    const thread = asObject(result?.["thread"]);
    if (thread?.["id"] !== spec.resume_session_id || thread["modelProvider"] !== "openai")
      return "not_established";
  }
  let model = spec.model_hint ?? config["model"];
  if (model === null && live()) {
    const reply = await probe(request, "model/list", {});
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
  return await catalogWindow(input, addresses, model, signal, live, unconfirmed);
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
