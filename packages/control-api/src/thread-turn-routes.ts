/** Thread-turn creation and refused-turn retry over the existing journal authority. */
import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { ControlRunStartRequest, RunExecution, strictModelViolation } from "@claudexor/schema";
import type { ResourceAttachmentRef, TurnEnqueueProblem } from "@claudexor/schema";
import type { DaemonFacadeClient } from "./daemon-server.js";
import { delegatedThreadExecution } from "./thread-delegated-execution.js";
import {
  errCode,
  errStatus,
  problemFromError,
  RESOURCE_RELEASED,
  turnEnqueueProblemResponse,
} from "./thread-turn-problems.js";
import type { RunStartNormalizationOptions } from "./run-start.js";
import {
  deadlineReplayRefusal,
  deadlineReservationRefused,
  namedCreateRefusalActions,
  namedCreateRefusalMessage,
  needsNamedCreateRefusalAdvice,
  OBSERVE_PLAIN_START,
  respondToTurnJob,
  respondToTurnObservationFailure,
  StartObservationProblem,
  startBindingRefusal,
  startWriteRefusal,
  withNamedStart,
  withReceiptStore,
  type StartReceiptReader,
} from "./run-start-receipt.js";
import {
  assertLatestThreadTurn,
  assertThreadAdmitsWork,
  inspectThreadTurnCreateReplay,
} from "./thread-recovery.js";
import { chainThreadMutation } from "./thread-mutation.js";
import { assertActiveThreadAccessOverride } from "./thread-access-migration.js";
import {
  assertPlanAnswerQuestionsArtifact,
  assertPlanAnswerSubmission,
} from "./thread-plan-answer.js";

/** `heldBy`: the accepted turn reading its own refs (a released ID it holds still resolves). */
type TurnRequirementsPreflight = (
  request: ControlRunStartRequest,
  heldBy?: { owner: "turn"; id: string },
) => Promise<void>;

export interface ThreadTurnRouteCtx extends StartReceiptReader {
  json(res: ServerResponse, status: number, body: unknown): void;
  storeId?: () => string | undefined;
  /** The request opted in to `storeId`; the strict queued receipt must not surprise older clients. */
  wantsStoreId?: boolean;
  /** The request sent `X-Claudexor-Capabilities: 1`: receipts carry an inherited deadline too. */
  readsRunDeadline?: boolean;
  readRunArtifactText(runId: string, relPath: string): Promise<string | null>;
  resolveRunArtifactPath(runId: string, relPath: string): Promise<string | null>;
  /** The server's single run-start normalizer (scope/prompt/policy validation). */
  normalizeStart(
    parsed: ControlRunStartRequest,
    options?: RunStartNormalizationOptions,
  ): ControlRunStartRequest;
  preflightRunRequirements?: TurnRequirementsPreflight;
  /** Non-durable request checks for a thread turn; Git runs inside its daemon job. */
  preflightThreadRunRequirements?: TurnRequirementsPreflight;
  /** True for terminal job states (the server's TERMINAL_STATES set). */
  isTerminalState(state: string): boolean;
  daemon: DaemonFacadeClient;
  threadDetail(id: string): Promise<{ thread: unknown; sessions: unknown[]; turns: unknown[] }>;
  createThreadTurn(
    id: string,
    prompt: string,
    opts: {
      parentRunId?: string | null;
      answersPlanRunId?: string | null;
      planRunId?: string | null;
      planHash?: string | null;
      planOverridden?: boolean;
      attachments?: ResourceAttachmentRef[];
      idempotency?: { key: string; client: string; request: unknown; startClaim?: string };
    },
  ): Promise<unknown>;
  findThreadTurnByIdempotency?: (
    id: string,
    idempotency: { key: string; client: string; request: unknown; startClaim?: string },
  ) => Promise<{ id: string } | null>;
  setTurnEnqueueError?: (
    turnId: string,
    problem: TurnEnqueueProblem,
    firstCreateOnly?: boolean,
  ) => void;
  startClaim?: string;
  threadTurnChains: Map<string, Promise<void>>;
}

/** The durable key of a turn create. Its read-only lookup derives the same turn and command
 * bindings from it, so the two can never disagree about one request. */
export function threadTurnCreateIdempotency(
  threadId: string,
  body: import("@claudexor/schema").ControlThreadTurnRequest,
  key: string,
) {
  return { key, client: "control-api", request: { threadId, body } };
}

/** The recorded params of a refused turn without its per-request credit
 * approval; every other recorded field is replayed verbatim. */
function withoutCreditApproval(params: unknown): unknown {
  if (!params || typeof params !== "object" || Array.isArray(params)) return params;
  const { creditApproval: _creditApproval, ...rest } = params as Record<string, unknown>;
  return rest;
}

/**
 * POST /threads/:id/turns — create the turn record FIRST (single-writer), then
 * enqueue its run. Per-thread serialization: concurrent turns on one thread
 * would race the head_run_id lineage (check-then-act across awaits).
 */
export function handleThreadTurnCreate(
  ctx: ThreadTurnRouteCtx,
  res: ServerResponse,
  threadId: string,
  body: import("@claudexor/schema").ControlThreadTurnRequest,
  idempotencyKey: string,
): Promise<void> {
  return chainThreadMutation(ctx.threadTurnChains, threadId, async () => {
    // Before command admission, retain the refusal on the already recorded turn.
    let createdTurnId: string | null = null;
    // Project settlement and repair for this HTTP response only; the stored problem stands.
    const withSettleAdvice = (problem: TurnEnqueueProblem, error: unknown): TurnEnqueueProblem =>
      ctx.startClaim && needsNamedCreateRefusalAdvice(error)
        ? {
            ...problem,
            message: namedCreateRefusalMessage(problem.message),
            required_actions: namedCreateRefusalActions(problem.required_actions),
          }
        : problem;
    try {
      const idempotency = {
        ...threadTurnCreateIdempotency(threadId, body, idempotencyKey),
        ...(ctx.startClaim === undefined ? {} : { startClaim: ctx.startClaim }),
      };
      const replay = await withNamedStart(
        ctx,
        "lookup_turn",
        () => inspectThreadTurnCreateReplay(ctx.daemon, ctx, threadId, idempotency),
        (error) =>
          startBindingRefusal(error) ||
          ["thread_turn_not_latest", "thread_turn_already_bound"].includes(errCode(error) ?? ""),
      );
      const detail = replay.detail;
      if (replay.accepted && replay.existingId) {
        return respondToTurnJob(ctx, res, replay.accepted.id, threadId, replay.existingId);
      }
      assertThreadAdmitsWork(threadId, detail.thread);
      const thread = detail.thread as {
        repo: { root: string } | null;
        mode: string;
        auth_preference: string;
        access?: string | null;
        head_run_id: string | null;
        primary_harness: string | null;
        eligible_harnesses?: string[];
        run_ids?: string[];
        workspace?: { mode?: string; workspace_root?: string | null };
      };
      assertActiveThreadAccessOverride(thread.access, body["access"]);
      const turns = detail.turns as Array<Record<string, unknown>>;
      let prompt = String(body["prompt"] ?? "");
      let mode = typeof body["mode"] === "string" ? (body["mode"] as string) : thread.mode;
      const answersPlanRunId =
        typeof body["answersPlanRunId"] === "string" ? (body["answersPlanRunId"] as string) : null;
      const planRunId =
        typeof body["planRunId"] === "string" ? (body["planRunId"] as string) : null;
      assertPlanAnswerSubmission({
        sourcePlanRunId: answersPlanRunId,
        implementPlanRunId: planRunId,
        mode,
        headRunId: thread.head_run_id,
        threadRunIds: thread.run_ids ?? [],
        turns,
        replayTurnId: replay.existingId,
      });
      // A named read must observe the run; missing/invalid files on a visible
      // run still go through the ordinary plan guards.
      const readPlan = <T>(read: () => Promise<T>) =>
        withNamedStart(ctx, "read_plan", read, () => false);
      if (answersPlanRunId) {
        assertPlanAnswerQuestionsArtifact(
          await readPlan(() => ctx.readRunArtifactText(answersPlanRunId, "final/questions.json")),
        );
      }
      // Freeze the plan hash on the turn. A server-owned reference delivers it without re-embedding.
      let planRef: { runId: string; sha256: string; path: string } | null = null;
      let planHash: string | null = null;
      let planOverridden = false;
      if (planRunId) {
        if (!(thread.run_ids ?? []).includes(planRunId)) {
          throw Object.assign(new Error(`planRunId ${planRunId} is not a turn of this thread`), {
            status: 400,
          });
        }
        const planText = await readPlan(() => ctx.readRunArtifactText(planRunId, "final/plan.md"));
        if (!planText || !planText.trim()) {
          // Never substitute a bare agent prompt for an unreadable plan.
          throw Object.assign(
            new Error(`plan run ${planRunId} has no readable final/plan.md to implement`),
            { status: 400 },
          );
        }
        // The runner owns readiness: `plan_not_ready` must live on the recorded turn (INV-093).
        planOverridden = body["overridePlanReadiness"] === true;
        const digest = createHash("sha256").update(planText, "utf8").digest("hex");
        planHash = digest;
        const planPath = await readPlan(() =>
          ctx.resolveRunArtifactPath(planRunId, "final/plan.md"),
        );
        if (!planPath) {
          throw Object.assign(
            new Error(`plan run ${planRunId} artifact path could not be resolved`),
            { status: 400 },
          );
        }
        planRef = { runId: planRunId, sha256: digest, path: planPath };
        const extra = prompt.trim();
        prompt =
          `Implement the approved plan of this thread (delivered as a plan file in your run context; the engine appends its exact path). Re-read it as needed; deviate only where the code contradicts it, and say so.` +
          (extra && extra !== "Implement this plan."
            ? `\n\n## Additional instruction\n${extra}`
            : "");
        mode = "agent";
      }
      // The runner resolves the live execution tree from thread.workspace.
      const isolation =
        body.execution?.workspaceKind === "directory"
          ? (body.execution.isolation ?? (mode === "agent" ? "live" : "envelope"))
          : mode === "agent"
            ? "live"
            : "envelope";
      // Keep the caller's execution address immutable for Retry, Run Again, continuation, /produced and revert.
      const delegatedExecution = delegatedThreadExecution(thread.workspace, mode, body.execution);
      // Pool and primary: turn, then sticky thread value, then engine defaults. The engine orders the pool.
      const turnPool = Array.isArray(body["harnesses"])
        ? (body["harnesses"] as string[])
        : thread.eligible_harnesses && thread.eligible_harnesses.length > 0
          ? thread.eligible_harnesses
          : undefined;
      // Don't inherit a primary the user removed from this pool.
      const inheritPrimary =
        body["primaryHarness"] === undefined &&
        thread.primary_harness &&
        (!turnPool || turnPool.includes(thread.primary_harness))
          ? thread.primary_harness
          : undefined;
      // `overridePlanReadiness` belongs only to ControlThreadTurnRequest. Its
      // effect is recorded on the turn and honored by the run-start readiness
      // gate; strip it before strict run-start parsing or "Implement anyway" fails.
      const {
        overridePlanReadiness: _overrideConsumed,
        answersPlanRunId: _answersPlanRunIdConsumed,
        ...runStartBody
      } = body;
      // A strict turn names its own harness and model in the SUBMITTED body, as POST
      // /v2/runs requires: checked before sticky defaults could fill them in.
      const submittedStrictViolation = strictModelViolation(
        runStartBody as Parameters<typeof strictModelViolation>[0],
      );
      if (submittedStrictViolation)
        throw Object.assign(new Error(submittedStrictViolation), { status: 400 });
      const params = ctx.normalizeStart(
        ControlRunStartRequest.parse({
          ...runStartBody,
          prompt,
          scope: thread.repo ? { kind: "project", root: thread.repo.root } : { kind: "none" },
          mode,
          execution: {
            ...RunExecution.parse(runStartBody.execution ?? {}),
            isolation,
            ...delegatedExecution,
          },
          threadId,
          parentRunId: thread.head_run_id ?? undefined,
          planRunId: planRunId ?? undefined,
          authPreference:
            typeof body["authPreference"] === "string"
              ? body["authPreference"]
              : (thread.auth_preference as "auto"),
          // Sticky write scope (D26): per-turn body > thread sticky > omit
          // (the engine then falls back to the repo trust access_default and
          // clamps read-only modes to readonly regardless).
          ...(body["access"] === undefined && thread.access ? { access: thread.access } : {}),
          ...(inheritPrimary ? { primaryHarness: inheritPrimary } : {}),
          ...(planRef ? { planRef } : {}),
          ...(body["harnesses"] === undefined &&
          thread.eligible_harnesses &&
          thread.eligible_harnesses.length > 0
            ? { harnesses: thread.eligible_harnesses }
            : {}),
        }),
        // The bound root's existence is revalidated inside the durable job.
        { deferExecutionWorkspaceAvailability: true },
      );
      // The turn is recorded before enqueue, and the runner binds the run (#18).
      const turn = (await withNamedStart(
        ctx,
        "record_turn",
        () =>
          ctx.createThreadTurn(threadId, prompt, {
            parentRunId: thread.head_run_id ?? null,
            answersPlanRunId,
            planHash,
            planOverridden,
            planRunId,
            attachments: params.attachments,
            idempotency,
          }),
        startWriteRefusal,
      )) as { id: string };
      if (ctx.receiptGuard) {
        try {
          await withReceiptStore(ctx, ctx.receiptGuard.prove);
        } catch (error) {
          return respondToTurnObservationFailure(ctx, res, error, "recorded_turn");
        }
      }
      createdTurnId = turn.id;
      // Preflight follows recording so refusals are inline and refs stay held (#249).
      await (ctx.preflightThreadRunRequirements ?? ctx.preflightRunRequirements)?.(params, {
        owner: "turn",
        id: turn.id,
      });
      // The turn stores resolved immutable resources; enqueue carries no duplicate refs.
      const { attachments: _att, ...enqueueParams } = params;
      let job: { id: string };
      try {
        job = await withNamedStart(
          ctx,
          "enqueue_turn",
          () =>
            ctx.daemon.enqueue(
              { ...enqueueParams, turnId: turn.id },
              {
                idempotencyKey,
                clientId: "control-api",
                operation: "thread.turn.create",
                idempotencyRequest: idempotency.request,
                ...(ctx.startClaim === undefined ? {} : { startClaim: ctx.startClaim }),
              },
            ),
          (error) => deadlineReservationRefused(error) || startWriteRefusal(error),
        );
      } catch (err) {
        if (err instanceof StartObservationProblem || deadlineReservationRefused(err)) throw err;
        const problem = problemFromError(err, Object(err).retryable === true);
        if (problem.code === "run_deadline_record_unavailable") {
          // The plain path can also lose its RPC answer. Without the proof,
          // neither publish a refusal on the turn nor advise another create.
          return ctx.json(
            res,
            errStatus(err, 500),
            turnEnqueueProblemResponse(
              { ...problem, required_actions: [OBSERVE_PLAIN_START] },
              { threadId },
            ),
          );
        }
        try {
          ctx.setTurnEnqueueError?.(turn.id, problem, true);
        } catch {
          /* recording the refusal must not mask the original error */
        }
        return ctx.json(
          res,
          errStatus(err, 500),
          turnEnqueueProblemResponse(withSettleAdvice(problem, err), { threadId, turnId: turn.id }),
        );
      }
      return respondToTurnJob(ctx, res, job.id, threadId, turn.id);
    } catch (err) {
      if (err instanceof StartObservationProblem)
        return respondToTurnObservationFailure(ctx, res, err, "create_turn");
      try {
        ctx.receiptGuard?.assertStore();
      } catch (error) {
        return respondToTurnObservationFailure(ctx, res, error, "create_turn");
      }
      // There are no command params for Retry after a preflight or proven
      // reservation refusal. The original HTTP request itself may be retryable.
      const requestRetryable = Object(err).retryable === true;
      const problem = problemFromError(err, createdTurnId ? false : requestRetryable);
      if (deadlineReservationRefused(err)) {
        delete problem.context.deadlineReservationRefused;
        problem.required_actions = [
          ctx.startClaim
            ? "Restore deadline storage."
            : "Restore deadline storage before sending a new message.",
        ];
      }
      if (createdTurnId) {
        try {
          ctx.setTurnEnqueueError?.(createdTurnId, problem, true);
        } catch {
          /* recording the refusal must not mask the original error */
        }
      }
      return ctx.json(
        res,
        errStatus(err),
        turnEnqueueProblemResponse(
          withSettleAdvice(problem, err),
          {
            threadId,
            ...(createdTurnId ? { turnId: createdTurnId } : {}),
          },
          requestRetryable,
        ),
      );
    }
  });
}

/**
 * POST /threads/:id/turns/:turnId/retry — re-enqueue a REFUSED turn (same
 * prompt/options/attachment refs: the command journal is the SSOT of enqueue
 * params, replayed verbatim). No duplicate bubble: the run binds to the SAME
 * turn, which also clears enqueue_error.
 */
export function handleThreadTurnRetry(
  ctx: ThreadTurnRouteCtx,
  res: ServerResponse,
  threadId: string,
  turnId: string,
  idempotencyKey: string,
): Promise<void> {
  // Same per-thread serialization as turn creation: a retry racing a new
  // turn would otherwise interleave lineage bookkeeping.
  return chainThreadMutation(ctx.threadTurnChains, threadId, async () => {
    try {
      const detail = await ctx.threadDetail(threadId);
      const turns = detail.turns as Array<Record<string, unknown>>;
      const turn = turns.find((t) => t["id"] === turnId);
      if (!turn)
        throw Object.assign(new Error(`no such turn on this thread: ${turnId}`), { status: 404 });
      const recorded = turn["enqueue_error"] as
        { retryable?: unknown; code?: unknown } | null | undefined;
      const jobs = (await ctx.daemon.list({ turnId }))
        .filter((record) => {
          const params = record.params as { turnId?: unknown } | null | undefined;
          return Boolean(params && typeof params === "object" && params.turnId === turnId);
        })
        .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
      const last = jobs[jobs.length - 1];
      // A retained deadline forbids replay, even for a pre-run refusal.
      const deadlineRefusal =
        last && (await deadlineReplayRefusal(ctx.daemon, last, "A turn retry", { threadId }));
      if (deadlineRefusal) {
        const { error: message, ...typed } = deadlineRefusal;
        throw Object.assign(new Error(message), { status: 409, ...typed });
      }
      // A released resource's refusal is the exception: its job exists, so a repeat
      // still resolves an accepted key and otherwise asks the owner that refused it.
      // So is a queued run-deadline/1 expiry whose job is gone (refused below).
      if (
        !turn["run_id"] &&
        recorded?.retryable === false &&
        recorded.code !== RESOURCE_RELEASED &&
        recorded.code !== "run_deadline_expired"
      ) {
        // The stored refusal requires a new message. A purged thread admits none.
        assertThreadAdmitsWork(threadId, detail.thread);
        throw Object.assign(
          new Error(
            `turn ${turnId} has no recorded enqueue attempt to replay; send a new message instead`,
          ),
          { status: 409 },
        );
      }
      const replayParams = last?.params;
      // A turn retry re-enqueues the refused turn as a NEW command and takes no
      // caller body: the journal's per-request credit approval is never
      // inherited (#842). The same stripped params bind the replay read and the
      // new command, so one key still names one request.
      const retryParams = withoutCreditApproval(replayParams);
      if (last && ctx.daemon.findAccepted) {
        const prior = await ctx.daemon.findAccepted(retryParams, {
          idempotencyKey,
          clientId: "control-api",
          operation: "thread.turn.retry",
        });
        if (prior) return respondToTurnJob(ctx, res, prior.id, threadId, turnId);
      }
      assertThreadAdmitsWork(threadId, detail.thread);
      if (turn["run_id"]) {
        throw Object.assign(
          new Error(`turn ${turnId} already has a run; retry only repairs refused turns`),
          { status: 409 },
        );
      }
      if (!recorded) {
        throw Object.assign(
          new Error(
            `turn ${turnId} has no recorded refusal; its job may still be queued or starting`,
          ),
          { status: 409 },
        );
      }
      // Only the tail can be replayed: bindTurnRun advances the head.
      assertLatestThreadTurn(turns, turnId);
      if (!last) {
        // The refusal happened before any job existed (enqueue itself threw):
        // there are no recorded params to replay faithfully — honest refusal.
        throw Object.assign(
          new Error(
            `turn ${turnId} has no recorded enqueue attempt to replay; send a new message instead`,
          ),
          { status: 409 },
        );
      }
      if (last.state === "queued" || last.state === "running") {
        throw Object.assign(new Error(`turn ${turnId} already has an active job (${last.state})`), {
          status: 409,
        });
      }
      // REPLAY-ENQUEUE phase. Deliberately NO eager clear of the old refusal:
      // the daemon hook (a fast-failing replay) can write a FRESH refusal at
      // ANY point after enqueue, and no timestamp compare can fully close
      // that race (same-millisecond writes). The stale refusal stays visible
      // for the queued window; truth converges on the next transition —
      // bindTurnRun clears it when the run starts, the hook replaces it when
      // the replay fails. Honest, ordering-independent, no lost refusals.
      let job: { id: string };
      try {
        job = await ctx.daemon.enqueue(retryParams, {
          idempotencyKey,
          clientId: "control-api",
          operation: "thread.turn.retry",
          idempotencyRequest: retryParams,
        });
      } catch (err) {
        // A failed replay ENQUEUE is a fresh refusal — but the ORIGINAL job
        // params remain in the registry, so the turn STAYS replayable, unless a
        // resource they name was released, which no replay can ever pass (#249).
        // Untyped throws are infra failures — 500 (matching POST /runs).
        const { turnRetryable, retryable } = Object(err);
        const problem = problemFromError(
          err,
          errCode(err) !== RESOURCE_RELEASED && turnRetryable !== false,
        );
        const requestRetryable =
          typeof turnRetryable === "boolean" && typeof retryable === "boolean"
            ? retryable
            : problem.retryable;
        try {
          ctx.setTurnEnqueueError?.(turnId, problem);
        } catch {
          /* recording the refusal must not mask the original error */
        }
        return ctx.json(
          res,
          errStatus(err, 500),
          turnEnqueueProblemResponse(problem, { threadId, turnId }, requestRetryable),
        );
      }
      return respondToTurnJob(ctx, res, job.id, threadId, turnId);
    } catch (err) {
      // Guard refusals only (404/409): never overwrite the original recorded
      // refusal with bookkeeping noise. The same typed problem as turn creation.
      return ctx.json(
        res,
        errStatus(err),
        turnEnqueueProblemResponse(problemFromError(err, Object(err).retryable === true), {
          threadId,
          turnId,
        }),
      );
    }
  });
}
