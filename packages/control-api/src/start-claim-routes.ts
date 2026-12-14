/**
 * Start claims over HTTP (razzant/ouroboros#5147). A client that may lose the answer to a
 * run or thread-turn create first issues a claim for that exact request, creates through
 * the claim, and, if the answer is lost, settles the claim: the answer is the start the
 * claim was accepted for, or a durable refusal after which no create carrying the claim is
 * ever accepted. The claimed creates live only under /v2/start-claims, so an engine without
 * claims answers 404 there instead of accepting a claimed request as a plain one.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ControlStartClaim,
  ControlStartClaimSettleRequest,
  ControlStartClaimSettlement,
  ControlThreadTurnRequest,
  type ControlStartClaimOperation,
} from "@claudexor/schema";
import type { OperationDraft } from "./operation-draft.js";
import { RUN_DEADLINE_FACTS_HEADER, STORE_IDENTITY_HEADER } from "./operation-parameters.js";
import { readContinuationBody } from "./run-continuation-start.js";
import type { DaemonFacadeClient, DaemonRunRecord } from "./run-record.js";
import {
  acceptedLookupFailure,
  acceptedRunQuery,
  handleRunCreate,
  recordedRunStart,
  requiredIdempotencyKey,
  type RunCreateRouteContext,
} from "./run-start.js";
import {
  readsRunDeadline,
  StartObservationProblem,
  startBindingRefusal,
  startWriteRefusal,
  withNamedStart,
  withReceiptStore,
} from "./run-start-receipt.js";
import { acceptedHandle, storeOf, withDeadline } from "./run-start-routes.js";
import {
  handleThreadTurnCreate,
  threadTurnCreateIdempotency,
  type ThreadTurnRouteCtx,
} from "./thread-turn-routes.js";

const claimed = { idempotency: "key_required", mutability: "mutating" } as const;

/** Issue and claimed create take exactly the body and Idempotency-Key of their plain create. */
export const START_CLAIM_OPERATION_DRAFTS: OperationDraft[] = [
  {
    method: "POST",
    path: "/v2/start-claims/runs",
    ...claimed,
    applicability: "run",
    requestSchema: "ControlRunStartRequest",
    responseSchema: "ControlStartClaim",
    responseKind: "json",
    summary:
      "Issue, before starting, a claim for a POST /v2/runs with this exact body and Idempotency-Key; repeating it answers the same claim.",
  },
  {
    method: "POST",
    path: "/v2/start-claims/threads/:id/turns",
    ...claimed,
    applicability: "thread",
    requestSchema: "ControlThreadTurnRequest",
    responseSchema: "ControlStartClaim",
    responseKind: "json",
    summary:
      "Issue, before starting, a claim for a turn create on this thread with this exact body and Idempotency-Key; repeating it answers the same claim.",
  },
  {
    method: "POST",
    path: "/v2/start-claims/:id/runs",
    ...claimed,
    applicability: "run",
    requestSchema: "ControlRunStartRequest",
    responseSchema: "ControlRunStartResponse",
    responseKind: "json",
    completion: "durable_handle",
    parameters: [STORE_IDENTITY_HEADER, RUN_DEADLINE_FACTS_HEADER],
    summary:
      "Start a run as POST /v2/runs does, through the claim issued for this exact body and Idempotency-Key; the acceptance consumes the claim, and a settled claim refuses it.",
  },
  {
    method: "POST",
    path: "/v2/start-claims/:id/threads/:id/turns",
    ...claimed,
    applicability: "thread",
    requestSchema: "ControlThreadTurnRequest",
    responseSchema: "ControlThreadTurnResponse",
    responseKind: "json",
    completion: "durable_handle",
    parameters: [STORE_IDENTITY_HEADER, RUN_DEADLINE_FACTS_HEADER],
    summary:
      "Create a thread turn as POST /v2/threads/:id/turns does, through the claim issued for this exact body and Idempotency-Key; recording the turn consumes the claim, and a settled claim refuses it.",
  },
  {
    method: "POST",
    path: "/v2/start-claims/:id/settle",
    ...claimed,
    applicability: "global",
    requestSchema: "ControlStartClaimSettleRequest",
    responseSchema: "ControlStartClaimSettlement",
    responseKind: "json",
    parameters: [RUN_DEADLINE_FACTS_HEADER],
    summary:
      "Settle a claim against its recorded tuple and Idempotency-Key: the start it was accepted for, or a refusal sealed so that no create carrying the claim is ever accepted. Repeating it answers the same decision.",
  },
];

interface ClaimRequest {
  operation: ControlStartClaimOperation;
  threadId: string | null;
  key: string;
  /** Exactly what the claimed create binds under the key: the recorded run request, or the
   * turn create's `{ threadId, body }`. */
  request: unknown;
  submittedRequest?: unknown;
}
interface ClaimRecord {
  claimId: string;
  operation: ControlStartClaimOperation;
  threadId: string | null;
  requestDigest: string;
  state: "open" | "consumed" | "settled";
  issuedAt: string;
}
interface ClaimDecision extends ClaimRecord {
  target: { kind: "command" | "turn"; id: string } | null;
  decidedAt: string | null;
  commandId: string | null;
  availability: "available" | "unretained" | "generation_unavailable" | "first_dispatch_unknown";
  sealedAt: string | null;
}

/** The engine store's claim authority (the SQL store's command router). */
export interface StartClaimRouteServices {
  issueStartClaim(input: ClaimRequest): Promise<ClaimRecord>;
  /** The claim, when it binds exactly this request and is not sealed; a typed refusal else. */
  matchStartClaim(claimId: string, input: ClaimRequest): Promise<ClaimRecord>;
  settleStartClaim(input: {
    claimId: string;
    operation: ControlStartClaimOperation;
    threadId: string | null;
    key: string;
    requestDigest: string;
    observeOnly?: true;
  }): Promise<ClaimDecision>;
  /** A flusher barrier covering every commit made before the call (INV-143). */
  startClaimsDurable(): Promise<void>;
}

interface StartClaimRouteContext {
  daemon: DaemonFacadeClient;
  services?: Partial<StartClaimRouteServices> &
    Pick<RunCreateRouteContext, "validateResources" | "preflightRunRequirements"> & {
      threadDetail?: (
        id: string,
      ) => Promise<{ thread: unknown; sessions: unknown[]; turns: unknown[] }>;
      createThreadTurn?: unknown;
    };
  storeId?: () => string | undefined;
  waitForRunStart(jobId: string): Promise<DaemonRunRecord>;
  readBody(req: IncomingMessage): Promise<unknown>;
  json(res: ServerResponse, status: number, body: unknown): void;
  requestError(res: ServerResponse, error: unknown, fallback?: 400 | 500): void;
  /** This request's thread-turn route context. */
  turnCtx?: (req: IncomingMessage) => ThreadTurnRouteCtx;
}

const failure = (code: string, status: number, message: string, retryable = false) =>
  Object.assign(new Error(message), { code, status, retryable });

async function recordedClaimedRunStart(
  daemon: Pick<DaemonFacadeClient, "list">,
  raw: unknown,
  named: boolean,
) {
  const read = await readContinuationBody(daemon, raw);
  if (read.unrecovered)
    throw Object.assign(
      failure(
        "continuation_predecessor_not_retained",
        410,
        "the continuation predecessor is not available in the serving store's run view",
      ),
      {
        requiredActions: [
          named
            ? "Settle this exact start claim to observe whether the continuation was accepted."
            : "Check the predecessor's original receipt; settle its claim if you have its recorded claim tuple and key.",
        ],
      },
    );
  if (read.unbound)
    throw failure(
      "continuation_predecessor_unbound",
      409,
      read.unbound === "pending"
        ? "the continuation predecessor has no bound run yet; observe it before issuing a claim"
        : "the continuation predecessor ended without a run and cannot be continued",
      read.unbound === "pending",
    );
  return recordedRunStart(read.body);
}

/** Every claim answer names the store it holds the claim in; one that changed is no answer. */
function sameStore(ctx: StartClaimRouteContext, before: string): void {
  if (storeOf(ctx.storeId) !== before)
    throw failure(
      "store_identity_unavailable",
      503,
      "the durable store changed during this request; its answer does not confirm this start",
      true,
    );
}

function authority(ctx: StartClaimRouteContext): StartClaimRouteServices {
  const services = ctx.services;
  if (
    !services?.issueStartClaim ||
    !services.matchStartClaim ||
    !services.settleStartClaim ||
    !services.startClaimsDurable
  )
    throw failure("start_claims_unavailable", 501, "this engine store keeps no start claims");
  return services as StartClaimRouteServices;
}

const receiptGuard = (
  ctx: StartClaimRouteContext,
  before: string,
  claims: StartClaimRouteServices,
) => ({ prove: () => claims.startClaimsDurable(), assertStore: () => sameStore(ctx, before) });

/** The claim body of an issue: the request exactly as its claimed create will record it. */
async function claimRequest(
  ctx: StartClaimRouteContext,
  req: IncomingMessage,
  key: string,
  threadId: string | null,
): Promise<ClaimRequest> {
  const raw = await ctx.readBody(req);
  if (threadId === null) {
    recordedRunStart(raw);
    const request = await recordedClaimedRunStart(
      {
        list: async (query) => {
          try {
            return await ctx.daemon.list(query);
          } catch (error) {
            throw acceptedLookupFailure(error, "continuation_predecessor", {}, "issue");
          }
        },
      },
      raw,
      false,
    );
    return { operation: "run.create", threadId, key, request, submittedRequest: raw };
  }
  const body = ControlThreadTurnRequest.parse(raw ?? {});
  const { request } = threadTurnCreateIdempotency(threadId, body, key);
  return { operation: "thread.turn.create", threadId, key, request };
}

async function serveIssue(
  ctx: StartClaimRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  threadId: string | null,
): Promise<void> {
  let claims: StartClaimRouteServices;
  let input: ClaimRequest;
  let before: string;
  try {
    claims = authority(ctx);
    const key = requiredIdempotencyKey(req);
    before = storeOf(ctx.storeId);
    input = await withReceiptStore({ receiptGuard: receiptGuard(ctx, before, claims) }, () =>
      claimRequest(ctx, req, key, threadId),
    );
  } catch (error) {
    return ctx.requestError(res, error);
  }
  try {
    const claim = await withReceiptStore(
      { receiptGuard: receiptGuard(ctx, before, claims) },
      async () => {
        const issued = await claims.issueStartClaim(input);
        try {
          await claims.startClaimsDurable();
        } catch (error) {
          throw new StartObservationProblem(error, "issue", "prove_issue");
        }
        return issued;
      },
    );
    ctx.json(
      res,
      200,
      ControlStartClaim.parse({
        claimId: claim.claimId,
        storeId: before,
        operation: claim.operation,
        threadId: claim.threadId,
        requestDigest: claim.requestDigest,
        state: claim.state,
        issuedAt: claim.issuedAt,
      }),
    );
  } catch (error) {
    ctx.requestError(
      res,
      error instanceof StartObservationProblem || startWriteRefusal(error)
        ? error
        : new StartObservationProblem(error, "issue", "issue_claim"),
      500,
    );
  }
}

async function serveClaimedRun(
  ctx: StartClaimRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  claimId: string,
): Promise<void> {
  let claims: StartClaimRouteServices;
  let before: string;
  try {
    claims = authority(ctx);
    before = storeOf(ctx.storeId);
  } catch (error) {
    return ctx.requestError(res, error);
  }
  const guard = { receiptGuard: receiptGuard(ctx, before, claims) };
  await handleRunCreate(
    {
      ...ctx,
      ...guard,
      validateResources: ctx.services?.validateResources,
      preflightRunRequirements: ctx.services?.preflightRunRequirements,
      startClaim: {
        id: claimId,
        read: async (raw, key) => {
          recordedRunStart(raw);
          const binding = { operation: "run.create", threadId: null, key } as const;
          await withNamedStart(guard, "claim_resolution", () =>
            claims.matchStartClaim(claimId, {
              ...binding,
              request: undefined,
              submittedRequest: raw,
            }),
          );
          const request = await recordedClaimedRunStart(
            {
              list: (query) =>
                withNamedStart(
                  guard,
                  "claim_resolution",
                  () => ctx.daemon.list(query),
                  () => false,
                ),
            },
            raw,
            true,
          );
          await withNamedStart(guard, "claim_resolution", () =>
            claims.matchStartClaim(claimId, { ...binding, request }),
          );
          return request;
        },
        find: (recorded, key) => {
          if (!ctx.daemon.findAccepted) throw new Error("the daemon offers no claimed replay read");
          return ctx.daemon.findAccepted(recorded, {
            ...acceptedRunQuery(recorded, key)[1],
            startClaim: claimId,
          });
        },
      },
    },
    req,
    res,
  );
}

async function serveClaimedTurn(
  ctx: StartClaimRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  claimId: string,
  threadId: string,
): Promise<void> {
  let claims: StartClaimRouteServices;
  let body: ControlThreadTurnRequest;
  let key: string;
  let before: string;
  try {
    claims = authority(ctx);
    if (!ctx.turnCtx || !ctx.services?.threadDetail || !ctx.services.createThreadTurn)
      throw failure("threads_unavailable", 501, "threads are not supported by this engine build");
    key = requiredIdempotencyKey(req);
    before = storeOf(ctx.storeId);
    body = ControlThreadTurnRequest.parse((await ctx.readBody(req)) ?? {});
  } catch (error) {
    return ctx.requestError(res, error);
  }
  const guard = { receiptGuard: receiptGuard(ctx, before, claims) };
  try {
    const { request } = threadTurnCreateIdempotency(threadId, body, key);
    await withNamedStart(
      guard,
      "claim_resolution",
      () =>
        claims.matchStartClaim(claimId, {
          operation: "thread.turn.create",
          threadId,
          key,
          request,
        }),
      (error) => startBindingRefusal(error) || Object(error).code === "thread_not_found",
    );
  } catch (error) {
    return ctx.requestError(res, error, 500);
  }
  const turns = ctx.turnCtx(req);
  return handleThreadTurnCreate(
    {
      ...turns,
      startClaim: claimId,
      ...guard,
    },
    res,
    threadId,
    body,
    key,
  );
}

type Shared = "claimId" | "storeId" | "operation" | "threadId" | "requestDigest" | "decidedAt";
/** One settlement variant, without the fields every variant shares. */
type Decided<S = ControlStartClaimSettlement> = S extends unknown ? Omit<S, Shared> : never;

async function acceptedJob(
  ctx: StartClaimRouteContext,
  jobId: string,
  turn: { threadId: string; turnId: string } | Record<string, never>,
  readsDeadline: boolean,
): Promise<Decided> {
  const record = await ctx.daemon.status(jobId);
  return {
    status: "accepted",
    handle: await withDeadline(ctx, record, acceptedHandle(record, turn), readsDeadline),
  };
}

/** The decision as the store retains it now. A read that fails is no answer: retention may
 * have removed the record meanwhile, so the same settle answers again. */
async function decided(
  ctx: StartClaimRouteContext,
  decision: ClaimDecision,
  readsDeadline: boolean,
): Promise<Decided> {
  if (decision.state === "settled") return { status: "refused" };
  const target = decision.target;
  if (decision.state !== "consumed" || !target)
    throw failure("invalid_service_response", 500, "an undecided start claim after settle");
  if (decision.sealedAt && target.kind === "turn")
    return { status: "turn_sealed", turnId: target.id, sealedAt: decision.sealedAt };
  const jobId = decision.commandId;
  const acceptedAs = jobId
    ? { kind: "job" as const, id: jobId }
    : { kind: "turn" as const, id: target.id };
  const turn = target.kind === "turn" && jobId ? { turnId: target.id } : {};
  if (decision.availability === "unretained")
    return { status: "accepted_unretained", acceptedAs, ...turn };
  if (decision.availability !== "available")
    return { status: "accepted_unavailable", reason: decision.availability, acceptedAs, ...turn };
  if (!jobId) throw failure("invalid_service_response", 500, "no job for the recorded acceptance");
  try {
    return await acceptedJob(
      ctx,
      jobId,
      target.kind === "turn" ? { threadId: decision.threadId!, turnId: target.id } : {},
      readsDeadline,
    );
  } catch (error) {
    throw new StartObservationProblem(error, true, "settle");
  }
}

async function serveSettle(
  ctx: StartClaimRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  claimId: string,
): Promise<void> {
  let claims: StartClaimRouteServices;
  let input: Parameters<StartClaimRouteServices["settleStartClaim"]>[0];
  let before: string;
  try {
    claims = authority(ctx);
    const key = requiredIdempotencyKey(req);
    const body = ControlStartClaimSettleRequest.parse((await ctx.readBody(req)) ?? {});
    before = storeOf(ctx.storeId);
    if (body.storeId !== before)
      throw Object.assign(
        failure(
          "start_claim_mismatch",
          409,
          `start claim ${claimId} is not held by the store answering`,
        ),
        { context: { field: "storeId" } },
      );
    const { storeId: _store, ...tuple } = body;
    input = { claimId, key, ...tuple };
  } catch (error) {
    return ctx.requestError(res, error);
  }
  try {
    const { decision, answer } = await withReceiptStore(
      { receiptGuard: receiptGuard(ctx, before, claims) },
      async () => {
        const decision = await claims.settleStartClaim(input);
        // The barrier covers the decision whether this settle made it or not.
        await claims.startClaimsDurable();
        return { decision, answer: await decided(ctx, decision, readsRunDeadline(req)) };
      },
    );
    const parsed = ControlStartClaimSettlement.safeParse({
      ...answer,
      claimId: decision.claimId,
      storeId: before,
      operation: decision.operation,
      threadId: decision.threadId,
      requestDigest: decision.requestDigest,
      decidedAt: decision.decidedAt,
    });
    if (!parsed.success)
      throw failure("invalid_service_response", 500, "malformed start claim decision");
    ctx.json(res, 200, parsed.data);
  } catch (error) {
    ctx.requestError(res, error, 500);
  }
}

export async function handleStartClaimRoute(
  ctx: StartClaimRouteContext,
  method: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (method === "POST" && path === "/start-claims/runs") {
    await serveIssue(ctx, req, res, null);
    return true;
  }
  const issueTurnMatch = /^\/start-claims\/threads\/([^/]+)\/turns$/.exec(path);
  if (method === "POST" && issueTurnMatch) {
    await serveIssue(ctx, req, res, decodeURIComponent(issueTurnMatch[1]!));
    return true;
  }
  const claimedRunMatch = /^\/start-claims\/([^/]+)\/runs$/.exec(path);
  if (method === "POST" && claimedRunMatch) {
    await serveClaimedRun(ctx, req, res, decodeURIComponent(claimedRunMatch[1]!));
    return true;
  }
  const claimedTurnMatch = /^\/start-claims\/([^/]+)\/threads\/([^/]+)\/turns$/.exec(path);
  if (method === "POST" && claimedTurnMatch) {
    const [, claimId, threadId] = claimedTurnMatch;
    await serveClaimedTurn(
      ctx,
      req,
      res,
      decodeURIComponent(claimId!),
      decodeURIComponent(threadId!),
    );
    return true;
  }
  const settleMatch = /^\/start-claims\/([^/]+)\/settle$/.exec(path);
  if (method === "POST" && settleMatch) {
    await serveSettle(ctx, req, res, decodeURIComponent(settleMatch[1]!));
    return true;
  }
  return false;
}
