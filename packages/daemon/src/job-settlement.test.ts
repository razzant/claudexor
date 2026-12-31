import { describe, expect, it } from "vitest";
import type { JobRecord } from "./job-record.js";
import { settleJobError } from "./job-settlement.js";

const runningRecord: JobRecord = {
  id: "job-1",
  state: "running",
  params: {},
  createdAt: "2026-07-26T12:00:00.000Z",
};

const update = (record: JobRecord, patch: Partial<JobRecord>): JobRecord => ({
  ...record,
  ...patch,
});

describe("settleJobError", () => {
  it("preserves typed metadata on an ordinary runner failure", async () => {
    const secret = `sk-${"a".repeat(32)}`;
    const settled = await settleJobError({
      thrown: Object.assign(new Error("preflight refused"), {
        code: "trust_required",
        status: 409,
        retryable: false,
        requiredActions: [`replace ${secret}`, "retry"],
        context: { turnId: "tn-1", detail: secret },
      }),
      record: runningRecord,
      aborted: false,
      commands: {},
      update,
    });

    expect(settled).toMatchObject({
      state: "failed",
      error: "preflight refused",
      errorCode: "trust_required",
      errorStatus: 409,
      errorRetryable: false,
      errorRequiredActions: [expect.stringContaining("[redacted]"), "retry"],
      errorContext: { turnId: "tn-1", detail: expect.stringContaining("[redacted]") },
    });
    expect(JSON.stringify(settled)).not.toContain(secret);
  });

  it.each(["missing", "failed"])(
    "keeps immediate terminal recovery provisional and redacts both errors (%s)",
    async (failure) => {
      const secret = `sk-${"a".repeat(32)}`;
      const diagnostic = `sk-${"b".repeat(32)}`;
      const settled = await settleJobError({
        thrown: Object.assign(new Error(`local finalization failed ${secret}`), {
          code: "terminal_recovery_required",
          status: 503,
          retryable: false,
        }),
        record: runningRecord,
        aborted: true,
        commands:
          failure === "missing"
            ? {}
            : {
                findById: () => {
                  throw new Error(`read failed ${diagnostic}`);
                },
              },
        update,
      });

      expect(settled).toMatchObject({
        state: "interrupted",
        errorCode: "terminal_recovery_required",
        errorStatus: 503,
        errorRetryable: false,
      });
      expect(settled.error).toContain("local finalization failed [redacted]");
      expect(settled.error).toContain(
        failure === "missing"
          ? "immediate terminal recovery failed: durable terminal event was not found"
          : "immediate terminal recovery failed: read failed [redacted]",
      );
      expect(settled.error).not.toContain(secret);
      expect(settled.error).not.toContain(diagnostic);
    },
  );

  it("attests manual replay only for an accepted turn that failed before run binding", async () => {
    const settle = (record: JobRecord, thrown: Error, aborted = false) =>
      settleJobError({ thrown, record, aborted, commands: {}, update });
    const turn = { ...runningRecord, params: { turnId: "tn-1" } };
    const refusal = Object.assign(new Error("workspace file unavailable"), {
      code: "mandatory_context_unavailable",
      status: 409,
      retryable: false,
      turnRetryable: true,
    });
    expect(await settle(turn, refusal)).toMatchObject({
      errorRetryable: false,
      errorContext: { turnRetryable: true },
    });
    expect((await settle(runningRecord, refusal)).errorContext).toEqual({});
    expect((await settle({ ...turn, runId: "run-1" }, refusal)).errorContext).toEqual({});
    expect((await settle(turn, refusal, true)).errorContext).toEqual({});
    const frozen = Object.assign(new Error("plan is not ready"), {
      code: "plan_not_ready",
      retryable: false,
      context: { turnRetryable: true }, // opaque diagnostics cannot grant replay
    });
    const frozenJob = await settle(turn, frozen);
    expect(frozenJob.errorRetryable).toBe(false);
    expect(frozenJob.errorContext).toEqual({});
  });
});
