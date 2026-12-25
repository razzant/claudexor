/**
 * Control-plane wire shapes of one raw model operation: dispatch and custody
 * facts, the stored operation params, the preparation timing receipt, and the
 * create/ack/control/detail DTOs. Split from model-operation.ts, which keeps
 * the request, message, result and catalog shapes; every name here stays
 * exported from the package root.
 */
import { z } from "zod/v3";
import {
  ModelPayloadRef,
  ModelRoute,
  ModelUsage,
  ModelCostEvidence,
  ModelRoutingEvidence,
  ModelOperationRequestKind,
} from "./model-operation.js";
import { RunLifecycle } from "./status-projection.js";
import { ControlProblem } from "./problem.js";
import { Id, IsoTimestamp, NonBlankString } from "./primitives.js";
import { CANCEL_REASON_CODES } from "./cancel-reason.js";
import { JobAdmission } from "./runtime-concurrency.js";
import { CreditAdmission, CreditApproval } from "./account-credits.js";

export const ModelDispatch = z
  .object({
    state: z.enum(["not_started", "started", "response_received", "unknown"]),
    startedAt: IsoTimestamp.nullable(),
    route: ModelRoute.nullable(),
    creditAdmission: CreditAdmission.optional().describe(
      "Credit admission of this operation, present only when the paid credit mode was actually selected; an admission is not a send or a charge.",
    ),
  })
  .strict()
  .describe(
    "Started means the physical send may have begun, not proof the upstream accepted it. A terminal not_started may refine that attempted send only with typed proof no complete inference request was delivered; startedAt and route retain the attempt.",
  );
export type ModelDispatch = z.infer<typeof ModelDispatch>;

export const ModelResponseCustody = z
  .discriminatedUnion("state", [
    z.object({ state: z.literal("absent") }).strict(),
    z
      .object({
        state: z.literal("ready"),
        ref: ModelPayloadRef,
        readyAt: IsoTimestamp,
        expiresAt: IsoTimestamp,
      })
      .strict(),
    z
      .object({ state: z.literal("acknowledged"), ref: ModelPayloadRef, releasedAt: IsoTimestamp })
      .strict(),
    z
      .object({ state: z.literal("expired"), ref: ModelPayloadRef, releasedAt: IsoTimestamp })
      .strict(),
  ])
  .describe(
    "Result GET does not acknowledge delivery. Acknowledged/expired bytes never cause another generation.",
  );
export type ModelResponseCustody = z.infer<typeof ModelResponseCustody>;

export const ModelOperationParams = z
  .object({
    kind: z.literal("model"),
    request: ModelPayloadRef,
    requestKind: ModelOperationRequestKind.optional().describe(
      "Omitted preserves the text ModelCallRequest; image selects ImageCallRequest. Part of idempotency identity.",
    ),
    captureFailureEvidence: z.literal(true).optional(),
    captureEffortEvidence: z.literal(true).optional(),
    captureRoutingEvidence: z.literal(true).optional(),
    typedRefusals: z
      .literal(true)
      .optional()
      .describe(
        "Return the provider content-refusal code and preserve assistant refusal parts in text operations. Bound to idempotency, independent of failure evidence.",
      ),
    includeModelLimits: z
      .literal(true)
      .optional()
      .describe(
        "Keep ModelCallResult.modelLimits in the published result of a text operation; omitted removes it, so an earlier strict client never receives the key. Bound to idempotency.",
      ),
    requestedModel: NonBlankString.optional().describe(
      "The requested model as declared at enqueue: create stores the model its request bytes parsed, while a raw enqueue caller's value is unverified. Not idempotency identity; execution names the model of the bytes it parses instead.",
    ),
    /** Stored beside the request ref, never inside the uploaded request bytes
     * or sent to the provider. Part of idempotency identity. */
    creditApproval: CreditApproval.optional().describe(
      "Credit approval stored with the operation, outside the uploaded request payload; omitted means no paid continuation.",
    ),
  })
  .strict();
export type ModelOperationParams = z.infer<typeof ModelOperationParams>;

/** Command-kind discrimination only; execution validates the complete params.
 * History scans need the kind, not a new Zod parse of every retained receipt. */
export function isModelOperation(params: unknown): boolean {
  return (
    typeof params === "object" && params !== null && "kind" in params && params.kind === "model"
  );
}

const PreparationSamples = z
  .object({
    count: z.number().int().nonnegative(),
    totalMs: z.number().finite().nonnegative(),
    maxMs: z.number().finite().nonnegative(),
  })
  .strict();
export const ModelPreparationTiming = z
  .object({
    totalMs: z.number().finite().nonnegative(),
    steps: z
      .object({
        payloadRead: PreparationSamples.optional(),
        payloadParse: PreparationSamples.optional(),
        admission: PreparationSamples.optional(),
        loginProbe: PreparationSamples.optional(),
        loginReady: PreparationSamples.optional(),
        catalogRead: PreparationSamples.optional(),
        catalogTransport: PreparationSamples.optional(),
        selection: PreparationSamples.optional(),
        reserve: PreparationSamples.optional(),
        adapterAuth: PreparationSamples.optional(),
        adapterBody: PreparationSamples.optional(),
      })
      .strict(),
    process: z
      .object({
        eventLoopActiveMs: z.number().finite().nonnegative(),
        eventLoopIdleMs: z.number().finite().nonnegative(),
        childLaunches: z.number().int().nonnegative(),
        childLaunchMs: z.number().finite().nonnegative(),
      })
      .strict(),
  })
  .strict()
  .describe(
    "Preparation timings in milliseconds, frozen at dispatch or pre-dispatch failure. totalMs is elapsed time; each step's totalMs is the summed waits of this operation, so concurrent waits can sum above elapsed time and a wait that joined a shared read counts only its remaining part. Steps overlap. loginProbe counts physical login probes this operation launched or joined directly. For a probe inside a shared Claude catalog read, only the initiating operation records loginProbe; another operation's wait appears in catalogRead. loginReady counts reused readiness. Process deltas include concurrent operations, not attributed CPU cost.",
  );
export type ModelPreparationTiming = z.infer<typeof ModelPreparationTiming>;

export const ModelOperationReceipt = z
  .object({
    lifecycle: RunLifecycle.exclude(["queued", "running"]),
    dispatch: ModelDispatch,
    routing: ModelRoutingEvidence.optional(),
    preparation: ModelPreparationTiming.optional(),
    response: ModelResponseCustody,
    usage: ModelUsage,
    cost: ModelCostEvidence.nullable(),
    problem: ControlProblem.nullable(),
  })
  .strict()
  .describe(
    "Compact command-owned terminal receipt; request/response bodies never ride journal updates.",
  );
export type ModelOperationReceipt = z.infer<typeof ModelOperationReceipt>;

export const ControlModelOperationCreateRequest = z
  .object({
    request: ModelPayloadRef,
    /** Beside the request ref, never inside the uploaded request bytes. */
    creditApproval: CreditApproval.optional().describe(
      "Credit approval for this new text model operation, beside the request ref; omitted means no paid continuation.",
    ),
  })
  .strict();
export type ControlModelOperationCreateRequest = z.infer<typeof ControlModelOperationCreateRequest>;
export const ControlModelOperationAckRequest = z
  .object({ sha256: z.string().regex(/^sha256:[a-f0-9]{64}$/) })
  .strict();
export type ControlModelOperationAckRequest = z.infer<typeof ControlModelOperationAckRequest>;
export const ControlModelOperationControlRequest = z
  .object({
    action: z.literal("cancel"),
    reasonCode: z.enum(CANCEL_REASON_CODES).optional(),
  })
  .strict();
export type ControlModelOperationControlRequest = z.infer<
  typeof ControlModelOperationControlRequest
>;
export const ControlModelOperationDetail = z
  .object({
    id: Id,
    state: RunLifecycle,
    admission: JobAdmission.nullable()
      .optional()
      .describe(
        "Current scheduler observation for this operation; absent on engines without admission disclosure.",
      ),
    createdAt: IsoTimestamp,
    startedAt: IsoTimestamp.nullable(),
    finishedAt: IsoTimestamp.nullable(),
    dispatch: ModelDispatch,
    routing: ModelRoutingEvidence.optional(),
    preparation: ModelPreparationTiming.optional(),
    response: ModelResponseCustody,
    usage: ModelUsage,
    cost: ModelCostEvidence.nullable(),
    problem: ControlProblem.nullable(),
  })
  .strict();
export type ControlModelOperationDetail = z.infer<typeof ControlModelOperationDetail>;
