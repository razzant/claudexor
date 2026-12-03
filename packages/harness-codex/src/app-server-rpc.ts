import type { ChildStdin } from "@claudexor/core";
import { asObject, type JsonObject } from "./app-server-protocol.js";
import { parseCodexRpcError } from "./rpc-error.js";

interface PendingRequest {
  resolve(result: JsonObject): void;
  reject(error: Error): void;
  taint: boolean;
  sent?: () => void;
}

/** One app-server stream's client request ids and correlated delivery evidence. */
export class CodexRpcRequests {
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;

  request(
    io: ChildStdin,
    method: string,
    params: JsonObject,
    taint: boolean,
    sent?: () => void,
  ): Promise<JsonObject> {
    const id = this.nextId++;
    const frame = `${JSON.stringify({ id, method, params })}\n`;
    return new Promise<JsonObject>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, taint, sent });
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
    const rpcError = asObject(frame["error"]);
    if (rpcError) {
      request.sent?.();
      request.reject(parseCodexRpcError(rpcError));
      return request.taint;
    }
    const result = asObject(frame["result"]);
    if (result) {
      request.sent?.();
      request.resolve(result);
    } else request.reject(new Error("Codex app-server returned a malformed JSON-RPC result"));
    return false;
  }

  rejectAll(error: Error): void {
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }
}
