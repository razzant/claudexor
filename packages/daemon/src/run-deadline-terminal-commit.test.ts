/**
 * run-deadline/1 and the SQL store: a terminal's deadline facts (its time, a
 * claim, the deadline it ends under) are taken at the SQL commit itself —
 * before the mutation publishes its owners and observers and runs its
 * post-commit callbacks — for a run's terminal (`persistTerminal`) and for a
 * terminal an update commits (a Stop of a queued job).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { sqlDaemon, terminalEvent, until } from "./test-support/run-deadline-daemon.js";
import { frozenClock, removeTemps, temp, type Clock } from "./test-support/run-deadline-faults.js";

afterAll(removeTemps, 0);

interface Observed {
  observations: { publish(changed?: ReadonlySet<string>): void };
}

/**
 * Once armed, the next mutation's publication to the store's observers takes
 * 1.5 s of the clock (slow observers). Patched on the store instance the
 * daemon's SQL owners write through.
 */
function slowPublication(time: Clock) {
  let armed = false;
  let fired = false;
  return {
    install(store: Observed) {
      const publish = store.observations.publish.bind(store.observations);
      store.observations.publish = (changed) => {
        if (armed) {
          armed = false;
          fired = true;
          time.advance(1_500);
        }
        publish(changed);
      };
    },
    arm: () => void (armed = true),
    fired: () => fired,
  };
}

const finished = (state: string) => state !== "queued" && state !== "running";

describe("run-deadline/1: a terminal's facts are taken at its SQL commit", () => {
  it("a run's terminal committed before its deadline closes it, however late its publication ends", async () => {
    const time = frozenClock();
    const slow = slowPublication(time);
    const deadlineAt = time.iso(2_000);
    const runDir = temp();
    mkdirSync(join(runDir, "final"));
    let persisted: unknown;
    const d = await sqlDaemon(time, (sql) => async (_params, ctx) => {
      slow.install(sql.store as unknown as Observed);
      const runId = `run-${ctx.jobId}`;
      ctx.onRunStart({ runId, taskId: `task-${ctx.jobId}`, runDir });
      time.advance(1_000);
      slow.arm(); // the terminal's own mutation publishes slowly
      const saved = sql.graph.commands
        .findById(ctx.jobId)!
        .persistTerminal(ctx.jobId, terminalEvent(runId, ctx.jobId), null, () =>
          ctx.deadlineScope?.terminalCommitted(),
        );
      persisted = saved;
      if (saved.state === "pending") throw saved.error;
      await saved.completion;
      return { lifecycle: "succeeded" };
    });
    try {
      const job = await d.client.enqueue(
        { label: "terminal", deadline: { at: deadlineAt } },
        { idempotencyKey: "t", clientId: "t" },
      );
      const result = await until(
        () => d.client.status(job.id),
        (r) => finished(r.state),
      );
      expect(result.state).toBe("succeeded");
      expect(persisted).toMatchObject({ state: "publishing" });
      expect(slow.fired(), "the terminal's publication was slow").toBe(true);
      expect(await d.client.runDeadline(job.id, { action: "read" })).toMatchObject({
        state: "closed",
        at: deadlineAt,
      });
    } finally {
      await d.close();
    }
  });

  it("a Stop of a queued job before its deadline closes it, however late the update's publication ends", async () => {
    const time = frozenClock();
    const slow = slowPublication(time);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const d = await sqlDaemon(time, () => async (params) => {
      if ((params as { label: string }).label === "blocker") await blocked;
      return { lifecycle: "succeeded" };
    });
    slow.install(d.sql.store as unknown as Observed);
    try {
      const blocker = await d.client.enqueue(
        { label: "blocker" },
        { idempotencyKey: "b", clientId: "t" },
      );
      await until(
        () => d.client.status(blocker.id),
        (r) => r.state === "running",
      );
      const deadlineAt = time.iso(2_000);
      const job = await d.client.enqueue(
        { label: "queued", deadline: { at: deadlineAt } },
        { idempotencyKey: "q", clientId: "t" },
      );
      time.advance(1_000);
      slow.arm(); // the Stop's update publishes slowly
      await d.client.cancel(job.id);
      expect(slow.fired(), "the Stop's publication was slow").toBe(true);
      expect(await d.client.status(job.id)).toMatchObject({ state: "cancelled" });
      expect(await d.client.runDeadline(job.id, { action: "read" })).toMatchObject({
        state: "closed",
        at: deadlineAt,
      });
    } finally {
      release();
      await d.close();
    }
  });
});
