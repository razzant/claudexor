import { describe, expect, it, vi } from "vitest";
import type { DaemonRunRecord } from "./daemon-server.js";
import { resolveThreadRecoveryTurn } from "./thread-recovery.js";

const source: DaemonRunRecord = {
  id: "job-source",
  runId: "run-source",
  state: "succeeded",
  params: { threadId: "th-1", turnId: "tn-source" },
};

const idempotency = {
  key: "same-key",
  client: "control-api",
  request: { retryOf: "run-source" },
};

describe("thread recovery admission", () => {
  it.each([
    ["thread_turn_not_latest", {}, [{ id: "tn-orphan" }, { id: "tn-newer" }]],
    ["thread_turn_already_bound", {}, [{ id: "tn-orphan", run_id: "run-original" }]],
    ["thread_purged", { state: "purged" }, [{ id: "tn-orphan", run_id: null }]],
  ] as const)("refuses recovery before admission with %s", async (code, thread, turns) => {
    const list = vi.fn(async () => []);
    const createThreadTurn = vi.fn();

    await expect(
      resolveThreadRecoveryTurn(
        { list },
        {
          findThreadTurnByIdempotency: async () => ({ id: "tn-orphan" }),
          createThreadTurn,
          threadDetail: async () => ({
            thread,
            sessions: [],
            turns: [...turns],
          }),
        },
        source,
        "th-1",
        "retry",
        {},
        idempotency,
        async () => null,
      ),
    ).rejects.toMatchObject({ code, status: 409, retryable: false });
    expect(list).not.toHaveBeenCalled();
    expect(createThreadTurn).not.toHaveBeenCalled();
  });

  it("returns the accepted recovery handle before reading thread state or checking for idle", async () => {
    const list = vi.fn(async () => {
      throw new Error("idle state must not replace an accepted replay");
    });
    const threadDetail = vi.fn();

    await expect(
      resolveThreadRecoveryTurn(
        { list },
        {
          findThreadTurnByIdempotency: async () => ({ id: "tn-original" }),
          createThreadTurn: vi.fn(),
          threadDetail,
        },
        source,
        "th-1",
        "retry",
        {},
        idempotency,
        async () => ({ id: "job-original" }),
      ),
    ).resolves.toEqual({ id: "tn-original" });
    expect(threadDetail).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });
});
