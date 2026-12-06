import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CONTROL_CAPTURE_PROVENANCE_HEADER,
  DeferredMessageMutation,
  DeferredMessageReceipt,
  DeferredMessageDetail,
} from "@claudexor/schema";
import type { DaemonFacadeClient } from "./run-record.js";
import { requiredIdempotencyKey } from "./run-start.js";

export async function handleDeferredMessageRoute(
  ctx: {
    daemon: DaemonFacadeClient;
    readBody(req: IncomingMessage): Promise<unknown>;
    json(res: ServerResponse, status: number, body: unknown): void;
    requestError(res: ServerResponse, error: unknown): void;
  },
  method: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const draftMatch = /^\/runs\/next-message\/([^/]+)$/.exec(path);
  if (!(method === "POST" && path === "/runs/next-message") && !(method === "GET" && draftMatch))
    return false;
  try {
    if (draftMatch) {
      if (!ctx.daemon.deferredMessageRead) throw unavailable();
      const draft = await ctx.daemon.deferredMessageRead(decodeURIComponent(draftMatch[1]!));
      res.setHeader("Vary", CONTROL_CAPTURE_PROVENANCE_HEADER);
      if (!draft) ctx.json(res, 404, { code: "draft_unknown", error: "no such deferred message" });
      else
        ctx.json(
          res,
          200,
          forReader(
            DeferredMessageDetail.parse(draft),
            req.headers[CONTROL_CAPTURE_PROVENANCE_HEADER] === "1",
          ),
        );
    } else {
      if (!ctx.daemon.deferredMessage) throw unavailable();
      const body = (await ctx.readBody(req)) as Record<string, unknown>;
      if (body?.delegatedFromRunId != null || body?.beltContext === true)
        throw Object.assign(new Error("the delegation belt cannot mutate deferred messages"), {
          code: "delegation_forbidden",
          status: 403,
        });
      const request = DeferredMessageMutation.parse(body);
      const result = await ctx.daemon.deferredMessage({
        request,
        idempotencyKey: requiredIdempotencyKey(req),
      });
      ctx.json(res, 200, DeferredMessageReceipt.parse(result));
    }
  } catch (error) {
    ctx.requestError(res, error);
  }
  return true;
}
/** A released (6.6.3) reader parses `capturedStart` strictly, so the two keys it
 * does not know, `strictModel` and `inheritedEfforts`, are opt-in on this read.
 * The stored capture retains both; its request passes strictModel and the effort values. */
function forReader(detail: DeferredMessageDetail, optIn: boolean): DeferredMessageDetail {
  const start = detail.capturedStart;
  if (optIn || !start || (start.strictModel === undefined && start.inheritedEfforts === undefined))
    return detail;
  const { strictModel: _strict, inheritedEfforts: _provenance, ...capturedStart } = start;
  return { ...detail, capturedStart };
}
function unavailable() {
  return Object.assign(new Error("deferred messages are unavailable on this engine"), {
    code: "deferred_messages_unavailable",
    status: 501,
  });
}
