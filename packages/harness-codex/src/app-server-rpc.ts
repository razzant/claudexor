import type { ChildStdin } from "@claudexor/core";
import type { codexAppServerReply, JsonObject } from "./app-server-protocol.js";

interface PendingRequest {
  resolve(result: JsonObject): void;
  reject(error: Error): void;
  method: string;
  taint: boolean;
  sent?: () => void;
  onErrorReply?: (error: Error) => void;
}

/** One app-server stream's client request ids and correlated delivery evidence. */
export class CodexRpcRequests {
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  /** The optional resume probe may time out before its correlated reply arrives. */
  optionalThreadReadError?: Error;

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

  /** The caller has already separated incoming server requests from replies. */
  receive(id: number, frame: JsonObject): boolean {
    const request = this.pending.get(id);
    if (!request) return false;
    this.pending.delete(id);
    const reply = this.decodeReply(frame, request.method, request.taint);
    if (request.method === "thread/read" && !request.taint && reply.kind === "rpc_error")
      this.optionalThreadReadError = reply.error;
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
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }
}
