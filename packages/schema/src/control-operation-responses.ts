import { z } from "zod/v3";
import { RunDeadlineSnapshot } from "./run-deadline.js";
import {
  ControlArtifactInfo,
  ControlQueuedRunInfo,
  ControlRunStartInfo,
  ControlRunStartRequest,
  ControlRunSummary,
} from "./control.js";
import { Id, ModeKind } from "./primitives.js";
import { DeliveryReceipt } from "./delivery.js";
import { GitResultRefusal } from "./git-result.js";
import { RunExecution } from "./control-run-execution.js";
import { DeferredMessageProjection } from "./deferred-message.js";
import { TaskGroupReceipt } from "./task-group.js";

export const ControlRunStartResponse = z
  .union([ControlRunStartInfo, ControlQueuedRunInfo])
  .describe("Immediate or queued durable handle returned by POST /runs.");
export type ControlRunStartResponse = z.infer<typeof ControlRunStartResponse>;

export const ControlInteractionAnswerResponse = z
  .object({
    accepted: z.boolean().describe("Whether the answer was accepted."),
    status: z
      .enum(["delivered", "not_found", "already_resolved", "rejected"])
      .describe(
        "Delivered means Claudexor accepted the answer; native delivery is reported separately. Other outcomes: not found, already resolved, rejected.",
      ),
    message: z.string().optional().describe("Human-readable detail."),
  })
  .describe("Response to an interaction answer.");
export type ControlInteractionAnswerResponse = z.infer<typeof ControlInteractionAnswerResponse>;

export const ControlRunControlResponse = z
  .object({
    accepted: z.boolean().describe("Whether the control was accepted."),
    status: z
      .enum(["applied", "queued", "rejected", "unsupported"])
      .default("queued")
      .describe("Outcome: applied immediately, queued, rejected, or unsupported for this run."),
    runId: Id.optional().describe("Run the control was applied to."),
    cascadeRunIds: z
      .array(Id)
      .default([])
      .describe("Active Claudexor Delegate descendants included in this cancellation."),
    message: z.string().optional().describe("Human-readable detail."),
    deferredMessage: DeferredMessageProjection.optional().describe(
      "The run's latest next-message draft after this cancel: a waiting draft is held by the same call; an already accepted successor is named, not cancelled.",
    ),
  })
  .describe("Response to a run control request.");
export type ControlRunControlResponse = z.infer<typeof ControlRunControlResponse>;

export const ControlRunListResponse = z
  .object({
    runs: z.array(ControlRunSummary).default([]),
    /** QA-052 keyset page cursor: opaque `(createdAt,id)` token to fetch the
     * next (older) page. Null when this page is the tail — no further runs match
     * the current filter. Feed it back verbatim as the `cursor` query param. */
    nextCursor: z
      .string()
      .nullable()
      .default(null)
      .describe(
        "Opaque keyset cursor for the next (older) page under the current filter; null on the final page. Pass verbatim as the `cursor` query param.",
      ),
    /** True when at least one further run matches the current filter beyond this
     * page. A consumer keeps paging while this is true, never inferring the tail
     * from a short page. */
    hasMore: z
      .boolean()
      .default(false)
      .describe("True when more matching runs exist beyond this page."),
  })
  .strict()
  .describe(
    "A bounded, newest-first, keyset-paginated page of durable run summaries visible to the daemon (QA-052).",
  );
export type ControlRunListResponse = z.infer<typeof ControlRunListResponse>;

export const ControlArtifactListResponse = z
  .object({ runId: Id, artifacts: z.array(ControlArtifactInfo).default([]) })
  .strict()
  .describe("Run-keyed technical artifact or produced-output listing.");
export type ControlArtifactListResponse = z.infer<typeof ControlArtifactListResponse>;

export const ControlProjectOutputsResponse = z
  .object({ projectId: Id, artifacts: z.array(ControlArtifactInfo).default([]) })
  .strict()
  .describe(
    "Project-keyed durable outputs listing (GET /projects/:id/outputs): the files under the project's artifacts/ directory, server-owned and path-traversal-safe.",
  );
export type ControlProjectOutputsResponse = z.infer<typeof ControlProjectOutputsResponse>;

export const ControlApplyCheckResponse = z
  .object({
    ok: z.boolean(),
    code: z.number().int().nullable(),
    stderr: z.string(),
    /** #26: TRUE when `ok` is a typed already-applied no-op (the run is
     * delivered and the tree is this patch's exact postimage) rather than a
     * fresh clean forward check. Lets a dry-run consumer distinguish "would
     * apply cleanly" from "already applied; nothing would change". Defaults
     * false. */
    alreadyApplied: z
      .boolean()
      .default(false)
      .describe("True when the clean check is an already-applied idempotent no-op."),
    /** #535: the delivery owner's typed reason, as a delivery of this result would refuse. */
    refusal: GitResultRefusal.optional().describe(
      "Typed reason an object result's dry run refused (code, message, bounded paths), or space_insufficient when a directory result's verification copy ran out of room; absent otherwise.",
    ),
  })
  .strict()
  .describe("Mechanical git apply --check result.");
export type ControlApplyCheckResponse = z.infer<typeof ControlApplyCheckResponse>;

export const ControlDeliveryResponse = DeliveryReceipt.describe(
  "Result of a manual run delivery attempt.",
);
export type ControlDeliveryResponse = z.infer<typeof ControlDeliveryResponse>;

export const ControlThreadTurnRequest = ControlRunStartRequest.omit({
  taskGroupId: true,
  scope: true,
  execution: true,
  threadId: true,
  turnId: true,
  parentRunId: true,
  delegatedFromRunId: true,
  retryOf: true,
  planRef: true,
  continueFrom: true,
  continueCarrier: true,
  // The exact reasoning mode is a POST /v2/runs control only; a turn refuses it.
  reasoningMode: true,
})
  .extend({
    mode: ModeKind.optional().describe(
      "Turn mode override; omission inherits the thread's default mode.",
    ),
    execution: RunExecution.pick({
      workspaceKind: true,
      scopePaths: true,
      isolation: true,
      auxiliaryWritableRoots: true,
    })
      .partial()
      .strict()
      .optional()
      .describe(
        "Directory geometry and this turn's own auxiliary writable directories; project identity and execution root remain thread-owned, and an omitted list grants nothing.",
      ),
    /** Source plan whose open questions this follow-up answers. The thread
     * route validates ownership/current-head/duplicate submission. */
    answersPlanRunId: Id.optional().describe(
      "Plan run whose open questions this follow-up turn answers.",
    ),
    /** Implement-plan only: explicitly proceed although the plan still has
     * open questions (D17). Recorded on the turn for provenance. */
    overridePlanReadiness: z
      .boolean()
      .optional()
      .describe("Implement a not-ready plan anyway; recorded on the turn."),
  })
  .describe("Client-settable thread-turn request; scope, execution and lineage are server-owned.");
export type ControlThreadTurnRequest = z.infer<typeof ControlThreadTurnRequest>;

export const ControlThreadTurnResponse = z
  .union([
    ControlRunStartInfo.omit({ taskGroupId: true }).extend({
      threadId: Id,
      turnId: Id,
    }),
    z
      .object({
        storeId: TaskGroupReceipt.shape.storeId.optional(),
        jobId: Id,
        threadId: Id,
        turnId: Id,
        state: z.string().min(1),
        deadline: RunDeadlineSnapshot.optional().describe(
          "The run-deadline/1 deadline the turn's job holds, read without any transition from its durable record: one the turn set, or, for a reader that sends X-Claudexor-Capabilities: 1, one it inherited.",
        ),
      })
      .strict(),
  ])
  .describe("Durable handle returned by thread turn create or Exact Retry.");
export type ControlThreadTurnResponse = z.infer<typeof ControlThreadTurnResponse>;
