import type { ChildStdin } from "@claudexor/core";
import {
  asObject,
  type codexAppServerReply,
  type CodexAppServerRunInput,
  type JsonObject,
} from "./app-server-protocol.js";
import { CODEX_INVALID_REQUEST } from "./missing-capability.js";
import { missingCodexRollout } from "./missing-rollout.js";

interface PendingRequest {
  resolve(result: JsonObject): void;
  reject(error: Error): void;
  method: string;
  taint: boolean;
  sent?: () => void;
  onErrorReply?: (error: Error) => void;
}

/** Invalid request/params alone does not identify a missing chat. Keep any
 * more specific cause (including auth, policy and input errors) intact. */
function bareRequestRefusal(frame: JsonObject, method: string): boolean {
  const error = asObject(frame["error"]);
  return (
    (method === "config/read"
      ? error?.["code"] === -32601
      : error?.["code"] === CODEX_INVALID_REQUEST || error?.["code"] === -32602) &&
    typeof error?.["message"] === "string" &&
    error["data"] == null &&
    (!("jsonrpc" in frame) || frame["jsonrpc"] === "2.0") &&
    Object.keys(error).every((key) => ["code", "message", "data"].includes(key)) &&
    Object.keys(frame).every((key) => ["id", "jsonrpc", "error"].includes(key))
  );
}

/** One app-server stream's client request ids and correlated delivery evidence. */
export class CodexRpcRequests {
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  /** The optional resume probe may time out before its correlated reply arrives. */
  optionalThreadReadError?: Error;
  private refusedResume = false;
  private resumeConflict = false;

  get resumeRefused(): boolean {
    return this.refusedResume && !this.resumeConflict;
  }

  constructor(
    private readonly decodeReply: (
      frame: JsonObject,
      method: string,
      taint: boolean,
    ) => ReturnType<typeof codexAppServerReply>,
  ) {}

  request(
    io: ChildStdin,
    method: string,
    params: JsonObject,
    taint: boolean,
    sent?: () => void,
    onErrorReply?: (error: Error) => void,
  ): Promise<JsonObject> {
    const id = this.nextId++;
    const frame = `${JSON.stringify({ id, method, params })}\n`;
    return new Promise<JsonObject>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method, taint, sent, onErrorReply });
      if (sent && io.send) {
        void io.send(frame).then((receipt) => {
          if (receipt.outcome === "written") sent();
          else if (this.pending.delete(id))
            reject(new Error(`Codex thread request could not be written (${receipt.reason})`));
        });
      } else io.write(frame); // A legacy writer cannot prove delivery without a reply.
    });
  }

  pendingMethod(id: number): string | undefined {
    return this.pending.get(id)?.method;
  }

  /** The caller has already separated incoming server requests from replies. */
  receive(id: number, frame: JsonObject): boolean {
    const request = this.pending.get(id);
    if (!request) {
      this.resumeConflict = true; // Unknown or duplicate reply.
      return false;
    }
    this.pending.delete(id);
    const reply = this.decodeReply(frame, request.method, request.taint);
    // Capture the actual correlated reply before exact reasoning can wrap it.
    if (request.method === "thread/resume" && reply.kind === "rpc_error")
      this.refusedResume = bareRequestRefusal(frame, request.method);
    // Window discovery can answer even after the resume. A positive read or
    // an ambiguous reply conflicts with absence. A failed read alone proves nothing.
    if (request.method === "thread/read" && !request.taint) {
      if (reply.kind === "rpc_error") this.optionalThreadReadError = reply.error;
      this.resumeConflict ||=
        reply.kind !== "rpc_error" || !bareRequestRefusal(frame, request.method);
    } else if (!request.taint && reply.kind !== "result") {
      // A missing optional config method says nothing about the saved thread.
      this.resumeConflict ||=
        request.method !== "config/read" || !bareRequestRefusal(frame, request.method);
    }
    if (reply.kind !== "malformed") request.sent?.();
    if (reply.kind === "result") request.resolve(reply.result);
    else {
      // Bulk shutdown can reject with a typed RPC error from a different request.
      if (reply.kind === "rpc_error") request.onErrorReply?.(reply.error);
      request.reject(reply.error);
    }
    return reply.kind === "rpc_error" && request.taint;
  }

  rejectAll(error: Error): void {
    if (this.pending.size) this.resumeConflict = true;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }

  /** Called after drain. A conflicting notification or model work rules out
   * treating this as a missing local record, even after an explicit refusal. */
  async missingResume(
    { managedSubscription, spec, env }: CodexAppServerRunInput,
    notifications: readonly JsonObject[],
    stopped: () => boolean,
  ): Promise<boolean> {
    const home = env["CODEX_HOME"];
    const id = spec.resume_session_id;
    if (!this.resumeRefused || !managedSubscription || !home || !id) return false;
    if (spec.evidence_policy === "stream_only" || stopped()) return false;
    if (
      notifications.some((frame) => {
        const method = frame["method"];
        return (
          method === "error" ||
          method === "claudexor/interaction" ||
          (typeof method === "string" &&
            (method.startsWith("thread/") ||
              method.startsWith("item/") ||
              method.startsWith("turn/"))) ||
          typeof asObject(frame["params"])?.["turnId"] === "string"
        );
      })
    )
      return false;
    return missingCodexRollout(home, id, stopped);
  }
}
