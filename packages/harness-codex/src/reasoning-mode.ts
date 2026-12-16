/**
 * The exact native reasoning mode on Codex (`spec.reasoning_mode`): the route's
 * whole effort choice, never ranked, clamped or dropped. The run gate checks
 * only the mode's own parameters and transport; the serving app-server alone
 * proves it. Before a thread is started or resumed it must run on the resolved
 * subscription route, and its own complete `model/list` must hold exactly one
 * entry whose served `model` slug is the requested model, with the mode on its
 * ladder (an `id` names a preset, not what is served). Its thread reply must
 * then echo both before `turn/start` sends the task, and only the started turn
 * publishes the exact receipt. A Codex given an unlisted model still echoes the
 * mode while its provider request lacks the mode's own instructions, so neither
 * the echo nor the rollout's `turn_context.effort` admits it; the latter is the
 * run's observation only. Every refusal is the typed
 * `codex_reasoning_mode_unconfirmed` with a `rejected` receipt that submitted
 * nothing; a method the app-server lacks before `turn/start` keeps its own code
 * beside that receipt, and a request the process could not answer, or a Stop,
 * keeps its own report.
 */
import type {
  EffortResolution,
  HarnessEvent,
  HarnessRunSpec,
  ReasoningMode,
} from "@claudexor/schema";
import { nowIso, redactSecrets } from "@claudexor/util";
import {
  asObject,
  CodexMalformedReply,
  CodexRpcError,
  CodexServerRequestRefusal,
  errorText,
  type CodexAppServerRunInput,
  type JsonObject,
} from "./app-server-protocol.js";

/** Typed refusal code of a mode this run could not place; no task was sent. */
export const CODEX_REASONING_MODE_REFUSAL = "codex_reasoning_mode_unconfirmed";
const MODEL_LIST_PAGES = 50;
const PARAMETER = "model_reasoning_effort";
/** The served code of a method the serving app-server lacks (codexAppServerReply). */
const CAPABILITY_UNSUPPORTED = "codex_capability_unsupported";

/** Vendor text inside a refusal, masked and bounded like other codex RPC diagnostics. */
const vendorText = (text: string, max: number): string => redactSecrets(text).slice(0, max);

/** The exact receipt; `observed` only ever comes from the run's own root turn record. */
export function codexReasoningModeReceipt(
  mode: ReasoningMode,
  observed: string | null = null,
): EffortResolution {
  return {
    requested: mode,
    submitted: mode,
    resolution: "exact",
    source: "live_probe",
    parameter: PARAMETER,
    observed,
    observedSource: observed === null ? null : "codex.turn_context.effort",
  };
}

/** The receipt of a mode this run cannot place: nothing is submitted. `source` names
 * who decided: the adapter (parameters, route, transport) or the serving app-server. */
export function codexReasoningModeRejected(
  mode: ReasoningMode,
  reason: string,
  source: EffortResolution["source"] = "live_probe",
): EffortResolution {
  return {
    requested: mode,
    submitted: null,
    resolution: "rejected",
    source,
    parameter: PARAMETER,
    observed: null,
    observedSource: null,
    reason,
  };
}

/** A refusal before `turn/start` (no task was sent), carrying its `rejected` receipt;
 * its text is masked as the run's error is, and `code` may keep a served code. */
export class CodexReasoningModeRefusal extends CodexServerRequestRefusal {
  readonly receipt: EffortResolution;
  constructor(
    mode: ReasoningMode,
    detail: string,
    source: EffortResolution["source"] = "live_probe",
    code: string = CODEX_REASONING_MODE_REFUSAL,
  ) {
    super(code, `${redactSecrets(detail)}; no task was sent`);
    this.receipt = codexReasoningModeRejected(mode, this.message, source);
  }
}

/**
 * A request's failure before `turn/start`. For an exact run, a method the
 * serving app-server lacks refuses the mode as well: its own code and
 * diagnostic stay beside the `rejected` receipt. Any other failure, a process
 * failure or a Stop included, keeps its own report.
 */
export function codexPreTurnFailure(
  spec: Pick<HarnessRunSpec, "reasoning_mode">,
  error: unknown,
): unknown {
  const mode = spec.reasoning_mode;
  return mode &&
    error instanceof CodexServerRequestRefusal &&
    !(error instanceof CodexReasoningModeRefusal) &&
    error.code === CAPABILITY_UNSUPPORTED
    ? new CodexReasoningModeRefusal(mode, error.message, "live_probe", error.code)
    : error;
}

/**
 * The run gate, before any process: the mode's own parameters and transport.
 * Null without a mode; otherwise the receipt the run prepares, never published
 * here (only the serving app-server proves the mode), or its refusal.
 */
export function codexReasoningModeGate(
  spec: Pick<HarnessRunSpec, "model_hint" | "effort_hint" | "reasoning_mode">,
  appServer: boolean,
): EffortResolution | null {
  const mode = spec.reasoning_mode;
  if (!mode) return null;
  const reason = spec.effort_hint
    ? `reasoning mode ${mode} is exact and cannot be combined with effort ${spec.effort_hint}`
    : !spec.model_hint
      ? `reasoning mode ${mode} needs an explicit model`
      : !appServer
        ? `the codex exec transport cannot prove reasoning mode ${mode} before the task is sent`
        : null;
  return reason === null
    ? codexReasoningModeReceipt(mode)
    : codexReasoningModeRejected(mode, `${reason}; no task was sent`, "adapter");
}

/** The gate's refusal on the timeline: the typed code beside its `rejected` receipt. */
export function codexReasoningModeRefusalEvent(
  sessionId: string,
  receipt: EffortResolution,
  code = CODEX_REASONING_MODE_REFUSAL,
): HarnessEvent {
  return {
    type: "status",
    session_id: sessionId,
    ts: nowIso(),
    text: `[effort] ${receipt.reason}`,
    effort_resolution: receipt,
    payload: { code },
  };
}

/** An explicit JSON-RPC refusal or an unusable reply is the mode's refusal; any
 * other failure passes on (a missing method: codexPreTurnFailure). */
async function served(
  mode: ReasoningMode,
  detail: string,
  answer: Promise<JsonObject>,
): Promise<JsonObject> {
  try {
    return await answer;
  } catch (error) {
    if (error instanceof CodexRpcError || error instanceof CodexMalformedReply)
      throw new CodexReasoningModeRefusal(mode, `${detail} (${vendorText(errorText(error), 350)})`);
    throw error;
  }
}

/**
 * Before any thread is started or resumed: the run resolved the native
 * subscription route (not merely preferred it), submits the mode itself, and
 * the serving app-server's complete `model/list` holds exactly one well-formed
 * entry serving the model, whose ladder lists the mode. Discovery elsewhere
 * keeps its own tolerant reading.
 */
export async function admitCodexReasoningMode(
  input: Pick<CodexAppServerRunInput, "spec" | "managedSubscription" | "effort">,
  request: (method: string, params: JsonObject) => Promise<JsonObject>,
): Promise<void> {
  const mode = input.spec.reasoning_mode;
  if (!mode) return;
  const model = input.spec.model_hint;
  const refuse = (detail: string, source?: EffortResolution["source"]) =>
    new CodexReasoningModeRefusal(mode, detail, source);
  if (!input.managedSubscription)
    throw refuse(
      `reasoning mode ${mode} is proven only on the native subscription route`,
      "adapter",
    );
  if (!model || input.effort !== mode)
    throw refuse(
      `reasoning mode ${mode} must be submitted itself, on an explicit model`,
      "adapter",
    );
  const matches: unknown[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; ; page += 1) {
    if (page === MODEL_LIST_PAGES)
      throw refuse(`the serving codex model/list did not end within ${MODEL_LIST_PAGES} pages`);
    const result = await served(
      mode,
      "the serving codex app-server refused to list its models",
      request("model/list", cursor === null ? {} : { cursor }),
    );
    const data = result["data"];
    const next = result["nextCursor"];
    if (!Array.isArray(data) || (next !== null && (typeof next !== "string" || !next)))
      throw refuse("the serving codex app-server returned a malformed model/list page");
    for (const entry of data) if (asObject(entry)?.["model"] === model) matches.push(entry);
    if (next === null) break;
    if (cursors.has(next)) throw refuse("the serving codex model/list repeated a page cursor");
    cursors.add(next);
    cursor = next;
  }
  if (matches.length !== 1)
    throw refuse(
      matches.length === 0
        ? `the serving codex app-server does not serve model ${model}`
        : `the serving codex app-server lists ${matches.length} entries serving model ${model}`,
    );
  const entry = asObject(matches[0]);
  const ladder = entry?.["supportedReasoningEfforts"];
  const levels = Array.isArray(ladder)
    ? ladder.map((option) => asObject(option)?.["reasoningEffort"])
    : null;
  if (
    typeof entry?.["id"] !== "string" ||
    !levels ||
    levels.some((level) => typeof level !== "string" || !level)
  )
    throw refuse(`the serving codex app-server listed model ${model} without a readable ladder`);
  if (!levels.includes(mode))
    throw refuse(`the serving codex app-server does not list ${mode} for model ${model}`);
}

/**
 * The thread request's answer, before `turn/start`: for an exact run, its
 * explicit refusal or a reply without a thread id refuses the mode, and the
 * reply must echo the exact model and mode. Without a mode it is returned as is.
 */
export async function confirmCodexReasoningMode(
  spec: Pick<HarnessRunSpec, "model_hint" | "reasoning_mode">,
  method: string,
  answer: Promise<JsonObject>,
): Promise<JsonObject> {
  const mode = spec.reasoning_mode;
  if (!mode) return answer;
  const reply = await served(mode, `the codex app-server refused ${method}`, answer);
  const threadId = asObject(reply["thread"])?.["id"];
  if (typeof threadId !== "string" || !threadId)
    throw new CodexReasoningModeRefusal(
      mode,
      `the codex app-server answered ${method} without a thread id`,
    );
  const model = reply["model"];
  const effort = reply["reasoningEffort"];
  if (model !== spec.model_hint || effort !== mode)
    throw new CodexReasoningModeRefusal(
      mode,
      `the codex thread echoed model ${vendorText(JSON.stringify(model ?? null), 100)} at ` +
        `${vendorText(JSON.stringify(effort ?? null), 100)}, not ${spec.model_hint} at ${mode}`,
    );
  return reply;
}
