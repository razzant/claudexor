/**
 * A start lookup reads the bindings an earlier engine wrote for an unchanged request.
 * `RUN_5_1` and `TURN_5_1` are the v5.1.0 schema's own parse of these bodies (generated
 * from the v5.1.0 source; the digest owners have not changed since). A new defaulted
 * request field that would move the digest fails here instead of hiding accepted work.
 */
import { describe, expect, it } from "vitest";
import { ControlThreadTurnRequest } from "@claudexor/schema";
import { commandDigests } from "../../daemon/src/command-store.js";
import { turnIdempotency } from "../../daemon/src/thread-store-support.js";
import { startClaimDigests } from "../../daemon/src/store/start-claims.js";
import { acceptedRunQuery, recordedRunStart } from "./run-start.js";
import { acceptedTurnCommandQuery } from "./thread-recovery.js";
import { threadTurnCreateIdempotency } from "./thread-turn-routes.js";

const RUN_BODY = {
  mode: "agent",
  prompt: "Review the staged candidate",
  scope: { kind: "project", root: " /fixture/project ", context: "auto" },
  execution: { isolation: "live", workspaceRoot: "/fixture/clone", delegated: true },
  access: "full",
  model: "claude-opus-5",
  effort: "high",
};
/** v5.1.0 `RecordedControlRunStartRequest.parse(RUN_BODY)` after its replay projection. */
const RUN_5_1 = {
  prompt: "Review the staged candidate",
  mode: "agent",
  scope: { kind: "project", root: "/fixture/project", context: "auto", ephemeral: false },
  execution: { isolation: "live", delegated: true, workspaceRoot: "/fixture/clone" },
  model: "claude-opus-5",
  effort: "high",
  access: "full",
};
const TURN_BODY = {
  prompt: "Review the candidate in this round",
  mode: "agent",
  access: "readonly",
  reviewerPanel: [{ harness: "claude", model: "claude-opus-5" }],
};
/** v5.1.0 `ControlThreadTurnRequest.parse(TURN_BODY)`. */
const TURN_5_1 = {
  prompt: "Review the candidate in this round",
  mode: "agent",
  access: "readonly",
  reviewerPanel: [{ harness: "claude", model: "claude-opus-5" }],
};

// v5.1.0 command and turn keys, independent of the current digest implementation.
const RUN_BINDING_5_1 = {
  keyDigest: "sha256:b645512955a0519090e0a77a4d7664588e826d9f7c78f84ff6a61e1cd144a33f",
  requestDigest: "sha256:81ae1e8064d393e7bfa069bb51000e6ebef7d74bfdcc0d1d7dcf29b005b19edb",
};
const TURN_BINDING_5_1 = {
  keyDigest: "sha256:c2bc590405c63de7dc705de7f25cebcbacbd7353a48e16e5ee2663b07a5eff8d",
  requestDigest: "sha256:b80d8a869b236e6da82d44357d0ad18f39293f09fe1b67459dd743a07a5d0799",
};

describe("start lookup canonicalization", () => {
  it("reads the command binding 5.1.0 wrote for an unchanged one-shot request", () => {
    const [params, options] = acceptedRunQuery(recordedRunStart(RUN_BODY), "key-1");
    expect(options).toMatchObject({ idempotencyKey: "key-1", clientId: "control-api" });
    expect(params).toEqual(RUN_5_1);
    expect(options.idempotencyRequest).toEqual(RUN_5_1);
    expect(
      commandDigests("partition", {
        params,
        ...options,
        idempotencyParams: options.idempotencyRequest,
      }),
    ).toEqual(RUN_BINDING_5_1);
    // The untrimmed root would address a different request.
    expect(
      commandDigests("partition", {
        params: RUN_BODY,
        idempotencyKey: "key-1",
        clientId: "control-api",
      }).requestDigest,
    ).not.toBe(RUN_BINDING_5_1.requestDigest);
  });

  it("reads the turn and command bindings 5.1.0 wrote for an unchanged turn request", () => {
    const body = ControlThreadTurnRequest.parse(TURN_BODY);
    const lookup = threadTurnCreateIdempotency("th-1", body, "key-2");
    expect(lookup).toEqual({
      key: "key-2",
      client: "control-api",
      request: { threadId: "th-1", body: TURN_5_1 },
    });
    expect(turnIdempotency("global", "th-1", lookup)).toEqual({ ...TURN_BINDING_5_1, turnId: "" });
    const [params, options] = acceptedTurnCommandQuery("th-1", lookup);
    expect(params).toEqual({ threadId: "th-1" });
    const command = (request: unknown) =>
      commandDigests("global", {
        params,
        idempotencyKey: options.idempotencyKey,
        clientId: options.clientId,
        operation: options.operation,
        idempotencyParams: request,
      });
    expect(command(options.idempotencyRequest)).toEqual(TURN_BINDING_5_1);
    expect(command({ threadId: "th-2", body: TURN_5_1 }).requestDigest).not.toBe(
      TURN_BINDING_5_1.requestDigest,
    );
  });

  it("pins the start-claim digests a client persists to the bindings its claimed creates write", () => {
    // razzant/ouroboros#5147: a claim binds exactly what its claimed create records.
    const run = startClaimDigests("partition", "run.create", "key-1", recordedRunStart(RUN_BODY));
    expect(run).toEqual(RUN_BINDING_5_1);
    expect(
      commandDigests("partition", {
        params: RUN_5_1,
        idempotencyKey: "key-1",
        clientId: "control-api",
        idempotencyParams: RUN_5_1,
      }),
    ).toEqual(run);
    const body = ControlThreadTurnRequest.parse(TURN_BODY);
    const { request } = threadTurnCreateIdempotency("th-2", body, "key-2");
    const turn = startClaimDigests("global", "thread.turn.create", "key-2", request);
    const wrote = {
      key: "key-2",
      client: "control-api",
      request: { threadId: "th-2", body: TURN_5_1 },
    };
    expect(turnIdempotency("global", "th-2", wrote)).toMatchObject(turn);
    expect(turn.requestDigest).toBe(
      "sha256:ff4bfe79109fc091feecaa4785c6b403a8b1bd920419b598e178bc3653a1b96c",
    );
  });
});
