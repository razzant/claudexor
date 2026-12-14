import { z } from "zod/v3";
import { ControlHandshakeResponse } from "./operation.js";
import { Id, IsoTimestamp } from "./primitives.js";
import { ControlStartLookupHandle } from "./start-lookup.js";

/**
 * Start claims (razzant/ouroboros#5147): a client that may lose the answer to a start
 * first takes a claim for that exact request, starts through the claim, and can later
 * settle it. Settle answers either the start the claim was accepted for or a durable
 * refusal after which no start carrying the claim is ever accepted.
 */

const ClaimStoreId = ControlHandshakeResponse.shape.storeId
  .unwrap()
  .describe(
    "Identity of the durable engine store that holds the claim, stable across restarts. A claim exists only in this store.",
  );

export const ControlStartClaimOperation = z
  .enum(["run.create", "thread.turn.create"])
  .describe(
    "The start a claim is for: a one-shot run (POST /v2/runs) or a thread turn (POST /v2/threads/:id/turns).",
  );
export type ControlStartClaimOperation = z.infer<typeof ControlStartClaimOperation>;

const ClaimId = Id.describe("The claim: an opaque id this store issued.");
const ClaimThreadId = Id.nullable().describe("The thread of a turn claim; null for a run claim.");
const RequestDigest = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/)
  .describe(
    "The engine's digest of the request the claim binds, the same value its create binds under the Idempotency-Key. Opaque: compare it, never recompute it.",
  );

export const ControlStartClaim = z
  .object({
    claimId: ClaimId,
    storeId: ClaimStoreId,
    operation: ControlStartClaimOperation,
    threadId: ClaimThreadId,
    requestDigest: RequestDigest,
    state: z
      .enum(["open", "consumed", "settled"])
      .describe(
        "open: no start carrying the claim is accepted yet. consumed: a start of this request is accepted. settled: the claim is refused. Settle reads the decision of a consumed or settled claim.",
      ),
    issuedAt: IsoTimestamp.describe("When the store issued the claim."),
  })
  .strict()
  .describe(
    "A claim for one exact start request under its Idempotency-Key. Repeating the issue with the same key and request returns the same claim.",
  );
export type ControlStartClaim = z.infer<typeof ControlStartClaim>;

/** The recorded tuple a settle names; no request body is sent again. */
export const ControlStartClaimSettleRequest = z
  .object({
    storeId: ClaimStoreId,
    operation: ControlStartClaimOperation,
    threadId: ClaimThreadId,
    requestDigest: RequestDigest,
    observeOnly: z
      .literal(true)
      .optional()
      .describe("Read an existing decision without making one."),
  })
  .strict()
  .describe(
    "What the caller recorded for the claim. Settle checks it, and the Idempotency-Key, against the claim before deciding anything.",
  );
export type ControlStartClaimSettleRequest = z.infer<typeof ControlStartClaimSettleRequest>;

const settlementFields = {
  claimId: ClaimId,
  storeId: ClaimStoreId,
  operation: ControlStartClaimOperation,
  threadId: ClaimThreadId,
  requestDigest: RequestDigest,
  decidedAt: IsoTimestamp.describe(
    "When the claim's decision was recorded: the acceptance for a positive answer, the settle for a refusal.",
  ),
};

const acceptedAs = z.object({ kind: z.enum(["job", "turn"]), id: Id }).strict();

export const ControlStartClaimSettlement = z
  .discriminatedUnion("status", [
    z
      .object({
        status: z.literal("accepted"),
        ...settlementFields,
        handle: ControlStartLookupHandle,
      })
      .strict()
      .describe("The claim's start was accepted; this is its retained job."),
    z
      .object({
        status: z.literal("turn_sealed"),
        ...settlementFields,
        turnId: Id.describe("The turn the claimed request recorded."),
        sealedAt: IsoTimestamp.describe(
          "When the store precluded the original command's admission.",
        ),
      })
      .strict()
      .describe(
        "The turn was accepted, but the original command was not and never will be. Does not decide distinct explicit retries.",
      ),
    z
      .object({
        status: z.literal("accepted_unretained"),
        ...settlementFields,
        acceptedAs,
        turnId: Id.optional(),
      })
      .strict()
      .describe(
        "The claim's start was accepted and retention has removed that record since. A positive answer, never a refusal.",
      ),
    z
      .object({
        status: z.literal("accepted_unavailable"),
        ...settlementFields,
        acceptedAs,
        turnId: Id.optional(),
        reason: z.enum(["generation_unavailable", "first_dispatch_unknown"]),
      })
      .strict()
      .describe(
        "Accepted, but this generation is not served or the original job cannot be established from retained history.",
      ),
    z
      .object({
        status: z.literal("refused"),
        ...settlementFields,
      })
      .strict()
      .describe(
        "Final: this store never accepted a start carrying the claim and never will. Sent only after the decision is durable against power loss.",
      ),
  ])
  .describe(
    "The recorded decision of a start claim, sent after its power-loss barrier. Record availability may change; the decision does not.",
  );
export type ControlStartClaimSettlement = z.infer<typeof ControlStartClaimSettlement>;
