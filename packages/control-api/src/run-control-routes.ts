import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ControlRunControlRequest,
  ControlRunControlResponse,
  DeferredMessageStopReport,
  type RunEventType,
} from "@claudexor/schema";
import { errorCode } from "@claudexor/util";
import {
  cancelDelegationFamily,
  joinStopPublishers,
  settledForStop,
  stopDeadline,
} from "./delegation-control.js";
import { currentCommand } from "./command-reads.js";
import { appendRunAuditEvent } from "./run-audit.js";
import type { DaemonFacadeClient, DaemonRunRecord } from "./run-record.js";

export interface RunControlRouteContext {
  daemon: DaemonFacadeClient;
  pollMs?: number;
  terminalFilesPending?: (id: string) => boolean;
  findRun(id: string): Promise<DaemonRunRecord | null>;
  delegatedDescendants(parentRunId: string): Promise<DaemonRunRecord[]>;
  readBody(req: IncomingMessage): Promise<unknown>;
  json(res: ServerResponse, status: number, body: unknown): void;
  requestError(res: ServerResponse, error: unknown): void;
}

export async function handleRunControlRoute(
  ctx: RunControlRouteContext,
  method: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const controlMatch = /^\/runs\/([^/]+)\/control$/.exec(path);
  if (!(method === "POST" && controlMatch)) return false;
  const deadline = stopDeadline();
  let body: ControlRunControlRequest;
  try {
    const raw = await ctx.readBody(req);
    body = ControlRunControlRequest.parse(raw);
  } catch (err) {
    ctx.requestError(res, err);
    return true;
  }
  const rec = await ctx.findRun(decodeURIComponent(controlMatch[1] as string));
  if (!rec) {
    ctx.json(res, 404, { error: "no such run" });
    return true;
  }
  const publishers = new Set<string>();
  const childCheckFailures = new Map<string, string>();
  const pending = (id: string) => {
    try {
      if (!ctx.terminalFilesPending?.(id)) return false;
    } catch (error) {
      if (id === rec.id) throw error;
      // An unreadable publication cannot prove the child stopped. Keep
      // checking its lifecycle and report the failed check even if it ends.
      childCheckFailures.set(id, `child ${id}: ${text(error)}`);
      return false;
    }
    publishers.add(id);
    return true;
  };
  const audit = (type: RunEventType, reason?: string) => {
    if (!publishers.has(rec.id))
      appendRunAuditEvent(rec, type, { control: body.control, reason }, pending);
  };
  audit("control.requested");
  const kind = body.control.kind;
  // Stop holds a next message that is not accepted yet, whatever the run's
  // lifecycle: for an ended run here, for a live run in the daemon cancel right
  // after its ordinary stop. A successor that was already accepted is named,
  // never cancelled. A hold that cannot be saved is reported, never claimed,
  // and never blocks the ordinary stop.
  let followUp: DeferredMessageStopReport | undefined;
  let unsaved: unknown = null;
  const holdNextMessage = async () => {
    try {
      if (ctx.daemon.deferredMessageStop)
        followUp = DeferredMessageStopReport.parse(await ctx.daemon.deferredMessageStop(rec.id));
    } catch (error) {
      unsaved = error || new Error("Stop could not confirm the next message hold.");
    }
  };
  // A terminal run has no process to stop, so claiming "applied" would invent an effect.
  let settled = settledForStop(rec, pending);
  let cascadeError: unknown;
  const cascadeRunIds: string[] = [];
  if (settled !== null) await holdNextMessage();
  else {
    try {
      await cancelDelegationFamily({
        daemon: {
          status: (id) => ctx.daemon.status(id),
          terminalFilesPending: pending,
          fenceDelegationParent: ctx.daemon.fenceDelegationParent?.bind(ctx.daemon),
          // The run's own daemon cancel reports its next message after the
          // ordinary stop, a typed hold failure included: that is this Stop's
          // outcome, not an incomplete cancel.
          cancel: async (id, reasonCode) => {
            try {
              // Fencing, the family snapshot and each earlier cancel can
              // finish a run. Recheck compact state at the signal itself.
              const fresh = await currentCommand(ctx.daemon, id);
              const ended = settledForStop(fresh, pending);
              if (ended !== null) {
                if (id === rec.id) {
                  settled = ended;
                  // Fence the draft before the family waits for children.
                  // Publication can finish even if that wait fails.
                  await holdNextMessage();
                }
                return "settled";
              }
              const result = await ctx.daemon.cancel(id, reasonCode);
              if (id === rec.id) followUp = stopReport(result);
              else cascadeRunIds.push(fresh.runId ?? id);
            } catch (error) {
              if (id !== rec.id || errorCode(error) !== "next_message_hold_failed") throw error;
              unsaved = error;
            }
          },
        },
        parent: rec,
        descendantsAfterFence: () => ctx.delegatedDescendants(rec.runId ?? rec.id),
        pollMs: ctx.pollMs,
        deadline,
        // The typed class rides the abort into the terminal writers; the
        // free-text reason stays audit-only.
        reasonCode: body.control.reason_code,
      });
    } catch (error) {
      cascadeError = error ?? new Error("family cancellation failed");
    }
    // Cancellation visits the snapshot in reverse, even on a partial failure.
    cascadeRunIds.reverse();
  }

  // Hold and signal first. A failed extra read must neither lose known
  // publishers nor replace the outcome of the cancellation.
  let publicationCheckFailed = childCheckFailures.size > 0;
  let publicationJoinReason: "timeout" | "join_failed" | undefined;
  if (ctx.daemon.waitForJob) {
    if (settled === null) {
      try {
        pending(rec.id);
      } catch {
        publicationCheckFailed = true;
      }
    }
    publicationJoinReason = await joinStopPublishers(
      publishers,
      ctx.daemon.waitForJob.bind(ctx.daemon),
      deadline,
    );
  }
  const publicationReason = publicationCheckFailed ? "check_failed" : publicationJoinReason;
  const cascadeFailed = cascadeError !== undefined;
  if (
    cascadeFailed &&
    !publicationReason &&
    errorCode(cascadeError) !== "delegation_cancel_incomplete"
  ) {
    audit(
      "control.rejected",
      unsaved ? `${text(cascadeError)}; ${text(unsaved)}` : text(cascadeError),
    );
    ctx.requestError(res, cascadeError);
    return true;
  }
  if (cascadeFailed || publicationReason) {
    const publicationCode = "terminal_publication_incomplete";
    const reason = [
      ...(cascadeFailed ? [text(cascadeError)] : []),
      ...(publicationReason
        ? [`Stop could not confirm result publication (${publicationReason})`]
        : []),
    ].join("; ");
    const hold = unsaved ? stopHoldProblem(unsaved, reason) : undefined;
    const error = hold?.error ?? reason;
    audit("control.rejected", [error, ...childCheckFailures.values()].join("; "));
    ctx.json(res, 503, {
      code: cascadeFailed ? "delegation_cancel_incomplete" : (hold?.code ?? publicationCode),
      error,
      retryable: false,
      requiredActions: hold?.requiredActions ?? [
        "Check the run and draft state before deciding whether to stop again.",
      ],
      context: {
        ...hold?.context,
        ...(hold ? { holdCode: hold.code } : {}),
        ...(followUp ? { held: followUp.held, deferredMessage: followUp.draft } : {}),
        ...(publicationReason ? { publicationCode, publicationReason } : {}),
        ...(publicationCheckFailed && publicationJoinReason ? { publicationJoinReason } : {}),
        cascadeRunIds,
      },
    });
    return true;
  }
  followUp ??= { held: false, draft: null };
  const count = cascadeRunIds.length;
  const requested =
    settled !== null
      ? `run is ${settled}; ${kind} requested for ${count} delegated descendant(s)`
      : `${kind} requested${count ? ` for parent and ${count} delegated descendant(s)` : ""}`;
  if (settled !== null && !count) {
    if (unsaved) {
      audit("control.rejected", text(unsaved));
      ctx.json(res, 503, stopHoldProblem(unsaved, `run is ${settled}`));
      return true;
    }
    const { deferredMessage, successor } = nextMessage(followUp, kind);
    if (followUp.held) {
      audit("control.applied");
      ctx.json(
        res,
        200,
        ControlRunControlResponse.parse({
          accepted: true,
          status: "applied",
          runId: rec.runId ?? rec.id,
          // True for a waiting draft this Stop held and for a custody hold it took over.
          message: `run is ${settled}; ${kind} now holds its next message`,
          deferredMessage,
        }),
      );
      return true;
    }
    audit("control.rejected", `run is terminal (${settled})${successor ? `; ${successor}` : ""}`);
    ctx.json(
      res,
      409,
      successor
        ? {
            code: "next_message_dispatched",
            error: `run is ${settled}; ${kind} has nothing to stop: ${successor}`,
            requiredActions: [`Stop job ${deferredMessage!.successorJobId} to stop the successor.`],
            deferredMessage,
          }
        : {
            error: `run is ${settled}; ${kind} has nothing to stop`,
            ...(deferredMessage ? { deferredMessage } : {}),
          },
    );
    return true;
  }
  if (unsaved) {
    // The cancel is applied; only the next message's hold is incomplete.
    audit("control.applied", text(unsaved));
    ctx.json(res, 503, stopHoldProblem(unsaved, requested, { cascadeRunIds }));
    return true;
  }
  const { deferredMessage, successor } = nextMessage(followUp, kind);
  audit("control.applied");
  ctx.json(
    res,
    200,
    ControlRunControlResponse.parse({
      accepted: true,
      status: "applied",
      runId: rec.runId ?? rec.id,
      cascadeRunIds,
      message: `${requested}${followUp.held ? "; its next message is now held" : ""}${successor ? `; ${successor}` : ""}`,
      ...(deferredMessage ? { deferredMessage } : {}),
    }),
  );
  return true;
}

const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The same report `deferredMessageStop` returns, carried by the daemon cancel. */
function stopReport(result: unknown): DeferredMessageStopReport {
  const report = (result as { deferredMessageStop?: unknown } | null)?.deferredMessageStop;
  return DeferredMessageStopReport.safeParse(report).data ?? { held: false, draft: null };
}

function nextMessage(report: DeferredMessageStopReport, kind: string) {
  const deferredMessage =
    report.draft && report.draft.state !== "cleared" ? report.draft : undefined;
  const successor =
    deferredMessage?.state === "dispatched"
      ? `its next message was already accepted as job ${deferredMessage.successorJobId}${deferredMessage.successorRunId ? ` (run ${deferredMessage.successorRunId})` : ""}, which this ${kind} does not stop`
      : null;
  return { deferredMessage, successor };
}

/** The daemon's typed hold failure, with what this control did before it. */
function stopHoldProblem(error: unknown, done: string, context: Record<string, unknown> = {}) {
  const problem = (error && typeof error === "object" ? error : {}) as Record<string, unknown>;
  return {
    code: typeof problem.code === "string" ? problem.code : "next_message_hold_failed",
    error: `${done}; ${text(error)}`,
    retryable: problem.retryable === true,
    requiredActions: problem.requiredActions,
    context: { ...(problem.context as Record<string, unknown> | undefined), ...context },
  };
}
