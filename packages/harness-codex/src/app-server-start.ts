import type { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { CLAUDEXOR_VERSION, nowIso } from "@claudexor/util";
import { codexAppServerInput } from "./attachments.js";
import { asObject, type JsonObject, type CodexAppServerRunInput } from "./app-server-protocol.js";
import { codexAppServerThreadRequest, codexTurnParams } from "./app-server-session.js";
import { codexDefaultContextWindow } from "./app-server-context-window.js";
import { notificationArrival } from "./app-server-mcp-startup.js";
import { ownsNotification } from "./app-server-threads.js";
import { codexAppServerVersion } from "./missing-capability.js";

/** Start under the run's policy and bind the receipt to the root turn, not a child.
 * `replyNamedTurn`: the successful reply itself named the started turn; otherwise
 * the first root `turn/started` stands in (a fresh thread has no other). */
export async function startCodexTurn(input: {
  spec: HarnessRunSpec;
  threadId: string;
  /** The run's auxiliary-root turn policy; undefined keeps the thread's own sandbox. */
  sandboxPolicy?: JsonObject;
  requiredMcpServers: string[];
  request(method: string, params: JsonObject): Promise<JsonObject>;
  nextNotification(
    method: string,
    accept: (params: JsonObject | null) => boolean,
    consume: boolean,
  ): Promise<JsonObject>;
}): Promise<{ event: HarnessEvent; replyNamedTurn: boolean }> {
  const { spec, threadId, request, nextNotification } = input;
  const turnResult = await request("turn/start", {
    threadId,
    ...codexTurnParams(spec, input.sandboxPolicy),
    input: codexAppServerInput(spec),
    ...(spec.output_schema != null ? { outputSchema: spec.output_schema } : {}),
  });
  const requestedTurnId = asObject(turnResult["turn"])?.["id"];
  const started = await nextNotification(
    "turn/started",
    (params) =>
      ownsNotification(params, threadId) &&
      (typeof requestedTurnId !== "string" ||
        asObject(params?.["turn"])?.["id"] === requestedTurnId),
    // Preserve arrival order so an earlier completion sees the new start queued.
    false,
  );
  const turnId =
    typeof requestedTurnId === "string"
      ? requestedTurnId
      : asObject(asObject(started["params"])?.["turn"])?.["id"];
  if (typeof turnId !== "string") throw new Error("Codex app-server omitted active turn id");
  const event: HarnessEvent = {
    type: "started",
    session_id: spec.session_id,
    ts: nowIso(),
    payload: {
      native_session_id: threadId,
      native_turn_id: turnId,
      ...(input.requiredMcpServers.length
        ? {
            mcp_servers: input.requiredMcpServers.map((name) => ({ name, status: "connected" })),
          }
        : {}),
    },
  };
  return { event, replyNamedTurn: typeof requestedTurnId === "string" };
}

/** Initialize the server and record its own version before starting or resuming a thread. */
export async function startCodexThread(
  input: CodexAppServerRunInput,
  request: (method: string, params: JsonObject, taint?: boolean) => Promise<JsonObject>,
  notify: (method: string, params: JsonObject | null) => Promise<void>,
  observeVersion: (version: unknown) => void,
  signal: AbortSignal,
  live: () => boolean,
  unconfirmed: Parameters<typeof codexDefaultContextWindow>[4],
): Promise<{ threadResult: JsonObject; threadId: string }> {
  const initialized = await request("initialize", {
    clientInfo: { name: "claudexor", version: CLAUDEXOR_VERSION },
    capabilities: { experimentalApi: true },
  });
  // The leading server-built token is authoritative; the parenthesized client version is ours.
  const userAgent = initialized["userAgent"];
  observeVersion(codexAppServerVersion(userAgent));
  await notify("initialized", null);
  const [method, params] = codexAppServerThreadRequest(input.spec, input.effort);
  const config = asObject(params["config"]);
  const window = await codexDefaultContextWindow(input, request, signal, live, unconfirmed);
  if (!live()) throw new Error("Codex did not dispatch the thread");
  if (window !== null && config) config["model_context_window"] = window;
  const threadResult = await request(method, params);
  const threadId = asObject(threadResult["thread"])?.["id"];
  if (typeof threadId !== "string") throw new Error("Codex app-server omitted thread id");
  return { threadResult, threadId };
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
  ): Promise<JsonObject> => {
    for (;;) {
      const index = notifications.findIndex(
        (item) => item["method"] === method && accept(asObject(item["params"])),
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
