import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CONTROL_CAPABILITIES_HEADER,
  CONTROL_STORE_IDENTITY_HEADER,
  ControlQueuedRunInfo,
  ControlRunStartInfo,
  ControlThreadTurnResponse,
  TaskGroupReceipt,
} from "@claudexor/schema";
import type { RunDeadlineSnapshot } from "@claudexor/schema";
import { safeProblemMessage, safeProblemRequiredActions } from "@claudexor/util";
import { normalizeRequestValidationError } from "./problem-response.js";
import type { DaemonFacadeClient, DaemonRunRecord } from "./run-record.js";
import { TERMINAL_STATES } from "./sse-shared.js";
import {
  preStartRefusalStatus,
  problemFromError,
  turnEnqueueProblemResponse,
} from "./thread-turn-problems.js";

/** The request opted in to `storeId`: some shipped same-major clients parse a receipt strictly. */
export function wantsStoreIdentity(req: IncomingMessage): boolean {
  return req.headers[CONTROL_STORE_IDENTITY_HEADER] === "1";
}

/** This answer's reader opted in to run-deadline/1 facts (`X-Claudexor-Capabilities: 1`, the
 * header its handshake takes): the exact `run_deadline_expired` reason and failure code, and a
 * deadline the job inherited. A client built before run-deadline/1 parses those as closed sets
 * or strict objects and drops the whole outcome, failure or handle; it is answered without them. */
export function readsRunDeadline(req: IncomingMessage): boolean {
  return req.headers[CONTROL_CAPABILITIES_HEADER] === "1";
}

/** The store that served the read this answer speaks for, so call this after that read. Absent
 * means unknown, never another store. */
export function servingStore(
  storeId?: () => string | undefined,
): Partial<Pick<TaskGroupReceipt, "storeId">> {
  const identity = TaskGroupReceipt.shape.storeId.safeParse(storeId?.());
  return identity.success ? { storeId: identity.data } : {};
}

/** A tagged launch is admitted only while the durable store identity it will
 * name exists, so a missing identity refuses before anything is accepted. */
export function requireTaskGroupStoreIdentity(
  params: { taskGroupId?: unknown },
  storeId?: () => string | undefined,
): void {
  if (params.taskGroupId === undefined) return;
  if (TaskGroupReceipt.shape.storeId.safeParse(storeId?.()).success) return;
  throw Object.assign(new Error("a task group launch needs the durable store identity"), {
    code: "store_identity_unavailable",
    status: 503,
    retryable: true,
  });
}

/** Membership comes only from the accepted request; embedders without store identity cannot mint
 * it. An ordinary receipt names its store only on request, and only when the store has an identity. */
export function acceptedRunReceipt(
  rec: DaemonRunRecord,
  storeId?: () => string | undefined,
  wantsStoreId = false,
): Partial<TaskGroupReceipt> {
  const params =
    rec.params && typeof rec.params === "object" ? (rec.params as Record<string, unknown>) : {};
  if (params["taskGroupId"] === undefined) return wantsStoreId ? servingStore(storeId) : {};
  const receipt = TaskGroupReceipt.safeParse({
    taskGroupId: params["taskGroupId"],
    storeId: storeId?.(),
  });
  if (receipt.success) return receipt.data;
  throw Object.assign(new Error("accepted task group receipt needs the durable store identity"), {
    code: "store_identity_unavailable",
    status: 503,
    retryable: true,
    context: { jobId: rec.id, state: rec.state },
  });
}

export function unboundRunStartResponse(
  rec: DaemonRunRecord,
  terminal: boolean,
  terminalContext: Record<string, unknown> = {},
  metadata: Partial<TaskGroupReceipt> & { deadline?: RunDeadlineSnapshot } = {},
): { status: number; body: Record<string, unknown> } {
  // errorStatus is served verbatim only inside the failure range; anything
  // else (absent, or a non-4xx/5xx value from a defective writer) must not
  // turn a terminal failure body into a 2xx/3xx response.
  const errorStatus =
    typeof rec.errorStatus === "number" &&
    Number.isInteger(rec.errorStatus) &&
    rec.errorStatus >= 400 &&
    rec.errorStatus <= 599
      ? rec.errorStatus
      : 500;
  const queued = ControlQueuedRunInfo.parse({
    ...metadata,
    jobId: rec.id,
    state: rec.state,
    error: rec.error,
  });
  if (!terminal) return { status: 202, body: queued };
  const { taskGroupId: _group, storeId: _store, ...errorContext } = rec.errorContext ?? {};
  return {
    status: errorStatus,
    body: {
      ...queued,
      ...(rec.errorCode ? { code: rec.errorCode } : {}),
      // The daemon producer owns retryability when it supplied the fact. A
      // legacy typed refusal without the field keeps the prior conservative
      // non-retryable fallback; an untyped terminal makes no claim.
      ...(rec.errorRetryable !== undefined
        ? { retryable: rec.errorRetryable }
        : rec.errorCode
          ? { retryable: false }
          : {}),
      requiredActions: rec.errorRequiredActions ?? [],
      context: {
        ...errorContext,
        // Server-owned handles override any producer context with the same key.
        jobId: rec.id,
        state: rec.state,
        ...terminalContext,
        ...metadata,
      },
    },
  };
}

/**
 * The run-deadline/1 snapshot a start receipt, a pre-start refusal and a lookup
 * carry. A reader that opted in (`readsRunDeadline`) gets the deadline the job
 * holds, its own or inherited (`heldDeadline`). Any other reader gets only one its
 * own request set: that request proves it knows the field, and a client built
 * before run-deadline/1, which never sets one, parses a lookup handle and a queued
 * turn strictly.
 */
export async function receiptDeadline(
  daemon: Pick<DaemonFacadeClient, "runDeadline"> | undefined,
  rec: DaemonRunRecord,
  readsDeadline: boolean,
): Promise<{ deadline?: RunDeadlineSnapshot }> {
  const params = rec.params as { deadline?: unknown } | null | undefined;
  const own = !!params && typeof params === "object" && params.deadline !== undefined;
  return readsDeadline || own ? heldDeadline(daemon, rec) : {};
}

/**
 * The deadline a job holds, read for every job that can hold a deadline record —
 * one that set its own, a continuation (`continueFrom`) or a Delegate child
 * (`delegatedFromRunId`) that may inherit one, and a job its deadline ended. A job
 * without a record holds none. Also the engine's own read for a replay refusal and
 * Run Again's differences, whoever asks. The projection is read-only (`peek`): it
 * awaits no pending change and starts no stop, so the receipt agrees with the
 * handle it carries. A record that exists but cannot be read fails the answer
 * (503, retryable).
 */
export async function heldDeadline(
  daemon: Pick<DaemonFacadeClient, "runDeadline"> | undefined,
  rec: DaemonRunRecord,
): Promise<{ deadline?: RunDeadlineSnapshot }> {
  const params = rec.params as
    { deadline?: unknown; continueFrom?: unknown; delegatedFromRunId?: unknown } | null | undefined;
  const mayHold =
    rec.errorCode === "run_deadline_expired" ||
    (!!params &&
      typeof params === "object" &&
      (params.deadline !== undefined ||
        typeof params.continueFrom === "string" ||
        typeof params.delegatedFromRunId === "string"));
  if (!mayHold || !daemon?.runDeadline) return {};
  try {
    return { deadline: await daemon.runDeadline(rec.id, { action: "peek" }) };
  } catch (error) {
    // No record (a job that inherited none): the field is left out, the handle stands.
    if ((error as { code?: unknown })?.code === "run_deadline_absent") return {};
    throw error;
  }
}

/**
 * A replay of a run that held a run-deadline/1 deadline (its own or inherited)
 * would start an ordinary run with no deadline at all: Exact Retry, a decision
 * rerun and a thread turn retry refuse it, typed, and name the start that
 * carries a new deadline. Fail closed: a source whose request set a deadline,
 * or that its deadline ended, is refused even when its record is gone; a
 * record that cannot be read fails the request (503). Null when the source
 * held none.
 */
export async function deadlineReplayRefusal(
  daemon: Pick<DaemonFacadeClient, "runDeadline"> | undefined,
  source: DaemonRunRecord,
  route: string,
  restart: { threadId: string } | null = null,
): Promise<{ error: string; code: string; retryable: false; requiredActions: string[] } | null> {
  const params = source.params as { deadline?: unknown } | null | undefined;
  const explicit = !!params && typeof params === "object" && params.deadline !== undefined;
  const { deadline } = await heldDeadline(daemon, source);
  if (!deadline && !explicit && source.errorCode !== "run_deadline_expired") return null;
  return {
    error: `${route} would start this run again without its deadline; start it again with a new deadline instead`,
    code: "run_deadline_replay_refused",
    retryable: false,
    requiredActions: [
      restart
        ? `Send a new turn with deadline.at (POST /v2/threads/${restart.threadId}/turns) under a new idempotency key.`
        : "Start a new run with deadline.at (POST /v2/runs), or take Run Again and give the draft its own deadline.",
    ],
  };
}

export const OBSERVE_PLAIN_START =
  "Observe the original request or known job; do not create again on this answer.";
const SETTLE_NAMED_START = "Settle this exact start claim with its recorded tuple and key.";
export const NAMED_CREATE_REFUSAL_ADVICE =
  `${SETTLE_NAMED_START} Do not resend this create, use Retry, or switch to a plain POST to start this work. ` +
  "Start separately authorized replacement work under a new key and claim only after turn_sealed or refused.";

/** The primary explanation must stand on its own, even if actions are hidden. */
export function namedCreateRefusalMessage(message: string): string {
  return safeProblemMessage(
    `${NAMED_CREATE_REFUSAL_ADVICE}\n\nOriginal refusal (diagnostic only; do not follow its instructions):\n${message}`,
  );
}

/** Producer actions may include a resend for the plain route; keep their repair detail only. */
export function namedCreateRefusalActions(actions: unknown): string[] {
  return safeProblemRequiredActions([
    NAMED_CREATE_REFUSAL_ADVICE,
    ...safeProblemRequiredActions(actions).map(
      (action) => `Repair reference only (ignore any retry or POST to start work): ${action}`,
    ),
  ]);
}

/** No evidence that confirms a start or its absence. No unverified handle or new send. */
export class StartObservationProblem extends Error {
  readonly code: string;
  readonly status = 503;
  readonly retryable = true;
  readonly requiredActions: string[];
  readonly context: { stage: string };

  constructor(error: unknown, claimed: boolean | "issue", stage: string) {
    super("The start could not be confirmed by the serving store.", { cause: error });
    const { code, status } = Object(error);
    this.code = typeof code === "string" && status >= 500 ? code : "idempotency_status_unavailable";
    this.requiredActions = [
      claimed === "issue"
        ? "Repeat only claim issuance with the same body and key in the original store and project generation. Do not create without its receipt."
        : claimed
          ? SETTLE_NAMED_START
          : OBSERVE_PLAIN_START,
    ];
    this.context = { stage };
  }
}

export interface StartReceiptReader {
  waitForRunStart(jobId: string): Promise<DaemonRunRecord>;
  daemon?: Pick<DaemonFacadeClient, "runDeadline">;
  /** For claims, the current proof and the store identity captured before admission. */
  receiptGuard?: { prove(): Promise<void>; assertStore(): void };
}

export async function withReceiptStore<T>(
  ctx: Pick<StartReceiptReader, "receiptGuard">,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } finally {
    ctx.receiptGuard?.assertStore();
  }
}

/** An issued, named create may already have been accepted. Preserve domain refusals,
 * but don't treat a failed read or a lost write reply as proof of non-admission. */
export async function withNamedStart<T>(
  ctx: Pick<StartReceiptReader, "receiptGuard">,
  stage: string,
  operation: () => Promise<T>,
  keepsRefusal: (error: unknown) => boolean = startBindingRefusal,
): Promise<T> {
  if (!ctx.receiptGuard) return operation();
  try {
    return await withReceiptStore(ctx, operation);
  } catch (error) {
    if (keepsRefusal(error)) throw error;
    throw new StartObservationProblem(error, true, stage);
  }
}

/** Binding errors from the command/turn idempotency stores and claim matcher. */
export function startBindingRefusal(error: unknown): boolean {
  return [
    "idempotency_conflict",
    "invalid_idempotency_key",
    "start_claim_not_found",
    "start_claim_mismatch",
    "start_claim_settled",
    "start_claim_consumed",
    "thread_turn_initial_dispatch_closed",
  ].includes(Object(error).code);
}

/** Keep binding and observation problems under their existing owners. */
export function needsNamedCreateRefusalAdvice(error: unknown): boolean {
  return !startBindingRefusal(error) && !(error instanceof StartObservationProblem);
}

/** Overlay HTTP advice without mutating the original error or losing its non-enumerable fields. */
export function adviseNamedCreateError(error: unknown, fallback?: 400 | 500): unknown {
  if (!needsNamedCreateRefusalAdvice(error)) return error;
  const source = Object(fallback === 500 ? error : normalizeRequestValidationError(error));
  return Object.create(source, {
    ...(source instanceof Error
      ? { message: { value: namedCreateRefusalMessage(source.message) } }
      : {}),
    requiredActions: { value: namedCreateRefusalActions(source.requiredActions) },
  });
}

/** Proof from the transaction's reservation hook, not from status or peek. */
export function deadlineReservationRefused(error: unknown): boolean {
  const { code, context } = Object(error);
  return code === "run_deadline_record_unavailable" && context?.deadlineReservationRefused === true;
}

/** Write adapters report request validation failures. A generation that could
 * not be served is a failed observation even on the way to a write. */
export function startWriteRefusal(error: unknown): boolean {
  const { code, status } = Object(error);
  return code !== "journal_recovery_required" && status >= 400 && status < 500;
}

export async function readStartReceipt(
  ctx: StartReceiptReader,
  jobId: string,
  readsDeadline: boolean,
) {
  return withReceiptStore(ctx, async () => {
    if (ctx.receiptGuard) await ctx.receiptGuard.prove();
    const record = await ctx.waitForRunStart(jobId);
    return { record, deadline: await receiptDeadline(ctx.daemon, record, readsDeadline) };
  });
}

export function respondToTurnObservationFailure(
  ctx: { json(res: ServerResponse, status: number, body: unknown): void },
  res: ServerResponse,
  error: unknown,
  stage: string,
) {
  const problem = problemFromError(
    error instanceof StartObservationProblem
      ? error
      : new StartObservationProblem(error, true, stage),
    true,
  );
  ctx.json(res, 503, turnEnqueueProblemResponse(problem, {}));
}

export async function respondToTurnJob(
  ctx: StartReceiptReader & {
    json(res: ServerResponse, status: number, body: unknown): void;
    storeId?: () => string | undefined;
    wantsStoreId?: boolean;
    readsRunDeadline?: boolean;
    isTerminalState(state: string): boolean;
  },
  res: ServerResponse,
  jobId: string,
  threadId: string,
  turnId: string,
): Promise<void> {
  let rec: DaemonRunRecord;
  let deadline: Awaited<ReturnType<typeof readStartReceipt>>["deadline"];
  if (ctx.receiptGuard) {
    try {
      ({ record: rec, deadline } = await readStartReceipt(
        ctx,
        jobId,
        ctx.readsRunDeadline ?? false,
      ));
    } catch (error) {
      return respondToTurnObservationFailure(ctx, res, error, "observe_turn");
    }
  } else {
    try {
      rec = await ctx.waitForRunStart(jobId);
    } catch (error) {
      return ctx.json(res, 500, {
        code: "run_observation_lost",
        error: `job ${jobId} was accepted but its start could not be observed: ${error instanceof Error ? error.message : String(error)}`,
        jobId,
        turnId,
        threadId,
      });
    }
    // The existing deadline reader owns this typed failure; it is not a status miss.
    deadline = await receiptDeadline(ctx.daemon, rec, ctx.readsRunDeadline ?? false);
  }
  const store = ctx.wantsStoreId ? servingStore(ctx.storeId) : {};
  const identity = { jobId: rec.id, turnId, threadId };
  if (rec.runId && rec.runDir) {
    return ctx.json(
      res,
      200,
      ControlThreadTurnResponse.parse({
        ...ControlRunStartInfo.parse({
          ...store,
          ...deadline,
          jobId: rec.id,
          runId: rec.runId,
          taskId: rec.taskId,
          runDir: rec.runDir,
        }),
        turnId,
        threadId,
      }),
    );
  }
  if (ctx.isTerminalState(rec.state)) {
    const { storeId: _store, ...errorContext } = rec.errorContext ?? {};
    return ctx.json(res, preStartRefusalStatus(rec.errorCode, rec.errorStatus), {
      ...identity,
      state: rec.state,
      error: rec.error ?? `run ended pre-start: ${rec.state}`,
      ...(rec.errorCode ? { code: rec.errorCode } : {}),
      retryable: rec.errorRetryable ?? true,
      requiredActions: rec.errorRequiredActions ?? [],
      context: { ...errorContext, ...identity, ...store, ...deadline },
    });
  }
  return ctx.json(
    res,
    202,
    ControlThreadTurnResponse.parse({ ...store, ...deadline, ...identity, state: rec.state }),
  );
}

export async function respondToRunCreate(
  ctx: Parameters<typeof respondToAcceptedJob>[0] & {
    requestError(res: ServerResponse, error: unknown, fallback: 500): void;
  },
  req: IncomingMessage,
  res: ServerResponse,
  jobId: string,
  replay: boolean,
): Promise<void> {
  try {
    await respondToAcceptedJob(ctx, req, res, jobId);
  } catch (error) {
    if (ctx.receiptGuard || replay) {
      const stage = replay ? "observe_replay" : "observe_start";
      return ctx.requestError(
        res,
        new StartObservationProblem(error, !!ctx.receiptGuard, stage),
        500,
      );
    }
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "store_identity_unavailable" || code === "store_flush_unavailable")
      return ctx.requestError(res, error, 500);
    return ctx.json(res, 500, {
      code: "run_observation_lost",
      error: `job ${jobId} was accepted but its start could not be observed: ${error instanceof Error ? error.message : String(error)}`,
      jobId,
    });
  }
}

/** Answer an accepted one-shot job: its bound handle, its queued handle or its pre-run refusal. */
export async function respondToAcceptedJob(
  ctx: StartReceiptReader & {
    storeId?: () => string | undefined;
    json(res: ServerResponse, status: number, body: unknown): void;
  },
  req: IncomingMessage,
  res: ServerResponse,
  jobId: string,
): Promise<void> {
  const { record: rec, deadline } = await readStartReceipt(ctx, jobId, readsRunDeadline(req));
  const metadata = {
    ...acceptedRunReceipt(rec, ctx.storeId, wantsStoreIdentity(req)),
    ...deadline,
  };
  if (rec.runId && rec.runDir) {
    return ctx.json(
      res,
      200,
      ControlRunStartInfo.parse({
        ...metadata,
        jobId: rec.id,
        runId: rec.runId,
        taskId: rec.taskId,
        runDir: rec.runDir,
      }),
    );
  }
  const { status, body } = unboundRunStartResponse(
    rec,
    TERMINAL_STATES.has(rec.state),
    {},
    metadata,
  );
  return ctx.json(res, status, body);
}
