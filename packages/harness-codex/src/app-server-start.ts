import type { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { CLAUDEXOR_VERSION, nowIso } from "@claudexor/util";
import { codexAppServerInput } from "./attachments.js";
import { admitCodexAudioModel, assertCodexAudioVersion } from "./app-server-audio.js";
import { codexOriginalImageDetailAvailable } from "./capability-profile.js";
import { asObject, type JsonObject, type CodexAppServerRunInput } from "./app-server-protocol.js";
import { codexAppServerThreadRequest, codexTurnParams } from "./app-server-session.js";
import { codexDefaultContextWindow, type CodexContextWindow } from "./app-server-context-window.js";
import { notificationArrival } from "./app-server-mcp-startup.js";
import { ownsNotification } from "./app-server-threads.js";
import { codexAppServerVersion } from "./missing-capability.js";
import {
  CodexReasoningModeRefusal,
  admitCodexReasoningMode,
  codexPreTurnFailure,
  codexReasoningModeReceipt,
  confirmCodexReasoningMode,
} from "./reasoning-mode.js";

/** Start under the run's policy and bind the receipt to the root turn, not a child.
 * Without a reply naming the turn (a non-empty id), the first root `turn/started`
 * stands in. An unnamed exact fresh start only considers the starts the tracker
 * admitted since dispatch; a refused repeat of an earlier start is none.
 * A resumed fallback does not prove ownership. An exact run's receipt means
 * that its thread echoed the mode. */
export async function startCodexTurn(input: {
  spec: HarnessRunSpec;
  threadId: string;
  /** The run's auxiliary-root turn policy; undefined keeps the thread's own sandbox. */
  sandboxPolicy?: JsonObject;
  requiredMcpServers: string[];
  preTurnReadError?: Error;
  /** Read the queue boundary set immediately before the physical first send. */
  firstSendBoundary?(): number;
  /** Whether the tracker admitted a root start; only the windowed fallback consults it. */
  admittedStart?(notification: JsonObject): boolean;
  /** The serving app-server's answer to codexOriginalImageDetailAvailable. */
  originalImageDetail?: boolean;
  request(method: string, params: JsonObject): Promise<JsonObject>;
  nextNotification: ReturnType<typeof codexNotificationReaders>["nextNotification"];
}): Promise<{ event: HarnessEvent; proven: boolean }> {
  const { spec, threadId, request, nextNotification } = input;
  // A known missing required method before this first write still refuses the mode.
  // A timeout is not a refusal, and a reply after dispatch cannot prove no task was sent.
  const refusal = codexPreTurnFailure(spec, input.preTurnReadError);
  if (refusal instanceof CodexReasoningModeRefusal) throw refusal;
  const turnResult = await request("turn/start", {
    threadId,
    ...codexTurnParams(spec, input.sandboxPolicy),
    input: codexAppServerInput(spec, { originalImageDetail: input.originalImageDetail }),
    ...(spec.output_schema != null ? { outputSchema: spec.output_schema } : {}),
  });
  const named = asObject(turnResult["turn"])?.["id"];
  const requestedTurnId = typeof named === "string" && named ? named : null;
  const mode = spec.reasoning_mode;
  const from =
    mode && !spec.resume_session_id && requestedTurnId === null
      ? input.firstSendBoundary?.()
      : undefined;
  const started = await nextNotification(
    "turn/started",
    (params) =>
      ownsNotification(params, threadId) &&
      (requestedTurnId === null || asObject(params?.["turn"])?.["id"] === requestedTurnId),
    // Preserve arrival order so an earlier completion sees the new start queued.
    false,
    from,
    from === undefined ? undefined : input.admittedStart,
  );
  const turnId = requestedTurnId ?? asObject(asObject(started["params"])?.["turn"])?.["id"];
  if (typeof turnId !== "string") throw new Error("Codex app-server omitted active turn id");
  const proven = !!turnId && (requestedTurnId !== null || !spec.resume_session_id);
  const event: HarnessEvent = {
    type: "started",
    session_id: spec.session_id,
    ts: nowIso(),
    ...(mode ? { effort_resolution: codexReasoningModeReceipt(mode) } : {}),
    payload: {
      native_session_id: threadId,
      // The fallback preserves startup; on exact resume it does not prove ownership.
      native_turn_id: mode && !proven ? null : turnId,
      ...(input.requiredMcpServers.length
        ? {
            mcp_servers: input.requiredMcpServers.map((name) => ({ name, status: "connected" })),
          }
        : {}),
    },
  };
  return { event, proven };
}

/** Initialize the server and record its own version before starting or resuming a thread;
 * an exact reasoning mode is proven on this very server before and after the thread request,
 * and a method that server lacks meanwhile refuses the mode too (codexPreTurnFailure). */
export async function startCodexThread(
  input: CodexAppServerRunInput,
  send: (method: string, params: JsonObject, taint?: boolean) => Promise<JsonObject>,
  notify: (method: string, params: JsonObject | null) => Promise<void>,
  observeVersion: (version: unknown) => void,
  signal: AbortSignal,
  live: () => boolean,
  unconfirmed: Parameters<typeof codexDefaultContextWindow>[5],
  receipt: Pick<CodexContextWindow, "defaultReason" | "catalog">,
): Promise<{ threadResult: JsonObject; threadId: string; originalImageDetail: boolean }> {
  const request: typeof send = (method, params, taint) =>
    send(method, params, taint).catch((error: unknown) => {
      throw codexPreTurnFailure(input.spec, error);
    });
  const initialized = await request("initialize", {
    clientInfo: { name: "claudexor", version: CLAUDEXOR_VERSION },
    capabilities: { experimentalApi: true },
  });
  // The leading server-built token is authoritative; the parenthesized client version is ours.
  const version = codexAppServerVersion(initialized["userAgent"]);
  observeVersion(version);
  assertCodexAudioVersion(input.spec, version);
  await notify("initialized", null);
  await receipt.catalog?.initialized(version);
  const [method, params] = codexAppServerThreadRequest(input.spec, input.effort);
  const config = asObject(params["config"]);
  const exactEntry = await admitCodexReasoningMode(input, request);
  const choice = await codexDefaultContextWindow(
    input,
    receipt.catalog,
    request,
    signal,
    live,
    unconfirmed,
  );
  if (!live()) throw new Error("Codex did not dispatch the thread");
  if (typeof choice === "string") receipt.defaultReason = choice;
  else if (config) config["model_context_window"] = choice;
  // An exact run's thread answer is proven before anything else reads it.
  const threadResult = await confirmCodexReasoningMode(input.spec, method, request(method, params));
  const threadId = asObject(threadResult["thread"])?.["id"];
  if (typeof threadId !== "string") throw new Error("Codex app-server omitted thread id");
  if (!input.spec.resume_session_id || input.spec.resume_session_id === threadId)
    await admitCodexAudioModel(input.spec, threadResult, request, exactEntry);
  return {
    threadResult,
    threadId,
    originalImageDetail: codexOriginalImageDetailAvailable(version),
  };
}

/** Read the same arrival queue for startup matches and the subsequent ordered stream. */
export function codexNotificationReaders(
  notifications: JsonObject[],
  waiter: { wake?: () => void },
  assertLive: () => void,
) {
  const nextNotification = async (
    method: string,
    accept: (params: JsonObject | null) => boolean = () => true,
    consume = true,
    /** Frames queued before this index are invisible to this reader. */
    from = 0,
    /** Frames it must not take even inside its window. */
    admitted?: (frame: JsonObject) => boolean,
  ): Promise<JsonObject> => {
    for (;;) {
      const index = notifications.findIndex(
        (item, index) =>
          index >= from &&
          item["method"] === method &&
          accept(asObject(item["params"])) &&
          (admitted === undefined || admitted(item)),
      );
      if (index >= 0) return consume ? notifications.splice(index, 1)[0]! : notifications[index]!;
      assertLive();
      await notificationArrival(waiter);
    }
  };
  const takeNotification = async (timeoutMs?: number): Promise<JsonObject | null> => {
    for (;;) {
      const next = notifications.shift();
      if (next) return next;
      assertLive();
      if (!(await notificationArrival(waiter, timeoutMs))) return null;
    }
  };
  return { nextNotification, takeNotification };
}
