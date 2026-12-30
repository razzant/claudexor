import { processTiming, recordWorkSection } from "@claudexor/util";
import { FILE_APPROVAL, type CodexApprovals } from "./app-server-approvals.js";
import { asObject, codexAppServerEvents, type JsonObject } from "./app-server-protocol.js";
import type { CodexRpcRequests } from "./app-server-rpc.js";
import type { CodexParseState } from "./parse.js";

// Match the log's 1 ms work floor. Describe only slow samples, using fixed
// labels for high-volume or expensive operations. Never retain a wire value.
const DETAIL_MS = 1;
const METHODS = [
  "thread/start",
  "thread/resume",
  "thread/read",
  "turn/start",
  "turn/completed",
  "account/rateLimits/updated",
  "item/started",
  "item/completed",
  "item/agentMessage/delta",
  "item/commandExecution/outputDelta",
  "item/commandExecution/requestApproval",
  FILE_APPROVAL,
];
const ITEMS = ["fileChange", "commandExecution", "agentMessage", "reasoning", "mcpToolCall"];
const label = (known: string[], value: unknown) => known.find((name) => name === value) ?? "other";

function describe(frame: JsonObject | null, replyMethod?: string) {
  const item = asObject(asObject(frame?.["params"])?.["item"]);
  const type = item?.["type"];
  const changes = item?.["changes"];
  return {
    method: label(METHODS, frame?.["method"] ?? replyMethod),
    itemType: type == null ? null : label(ITEMS, type),
    fileChanges: type === "fileChange" && Array.isArray(changes) ? changes.length : null,
  };
}

/** One synchronous arrival, including early returns and throws. Only clock
 * readings on the fast path. A marker starts its phase, even if it fails. */
export function codexFrameReader(handlers: {
  autoReview(): { observe(frame: JsonObject): void } | null;
  approvals: Pick<CodexApprovals, "observe">;
  rpc: Pick<CodexRpcRequests, "receive" | "pendingMethod">;
  reportError(): void;
  quota: { observe(frame: JsonObject): number | null };
  observeOwnNotification(frame: JsonObject): void;
  steer(frame: JsonObject): void;
  enqueue(frame: JsonObject): void;
}) {
  return function receive(line: string): void {
    let frame: JsonObject | null = null;
    let replyMethod: string | undefined;
    let checks: { checkedFilePaths: number } | undefined;
    let quotaWindows: number | null = null;
    let reviewAt: number | undefined;
    let approvalsAt: number | undefined;
    let rpcAt: number | undefined;
    let quotaAt: number | undefined;
    let notifyAt: number | undefined;
    const start = performance.now();
    try {
      frame = asObject(JSON.parse(line));
      if (!frame) throw new Error("Codex app-server sent a non-object JSON-RPC frame");
      const review = handlers.autoReview();
      if (review) {
        reviewAt = performance.now();
        review.observe(frame);
      }
      approvalsAt = performance.now();
      const id = frame["id"];
      if (frame["method"] === FILE_APPROVAL && (typeof id === "number" || typeof id === "string"))
        checks = { checkedFilePaths: 0 };
      if (handlers.approvals.observe(frame, checks)) return;
      if (typeof id === "number") {
        rpcAt = performance.now();
        replyMethod = handlers.rpc.pendingMethod(id);
        if (handlers.rpc.receive(id, frame)) handlers.reportError();
        return;
      }
      if (typeof frame["method"] === "string") {
        quotaAt = performance.now();
        quotaWindows = handlers.quota.observe(frame);
        notifyAt = performance.now();
        handlers.observeOwnNotification(frame);
        handlers.steer(frame);
        handlers.enqueue(frame);
      }
    } finally {
      const end = performance.now();
      if (end - start >= DETAIL_MS)
        processTiming.recordCodexMessage(end - start, () => {
          const phasesMs: Record<string, number> = {
            parse: (reviewAt ?? approvalsAt ?? end) - start,
          };
          if (reviewAt !== undefined) phasesMs.autoReview = (approvalsAt ?? end) - reviewAt;
          if (approvalsAt !== undefined)
            phasesMs.approvals = (rpcAt ?? quotaAt ?? end) - approvalsAt;
          if (rpcAt !== undefined) phasesMs.rpc = end - rpcAt;
          if (quotaAt !== undefined) phasesMs.quota = (notifyAt ?? end) - quotaAt;
          if (notifyAt !== undefined) phasesMs.notification = end - notifyAt;
          return {
            ...describe(frame, replyMethod),
            bytes: Buffer.byteLength(line),
            checkedFilePaths: checks?.checkedFilePaths ?? null,
            quotaWindows,
            phasesMs,
          };
        });
    }
  };
}

/** Time the shared root and subagent event conversion, never the wait in
 * the queue, yielding to consumers, or their own processing. */
export function mapQueuedCodexEvents(
  frame: JsonObject,
  sessionId: string,
  state: CodexParseState,
  acceptsAnswer = true,
) {
  const start = performance.now();
  try {
    return codexAppServerEvents(frame, sessionId, state, acceptsAnswer);
  } finally {
    const durationMs = performance.now() - start;
    recordWorkSection("run.stream", durationMs, "codex");
    if (durationMs >= DETAIL_MS)
      processTiming.recordCodexMapping(durationMs, () => describe(frame));
  }
}
