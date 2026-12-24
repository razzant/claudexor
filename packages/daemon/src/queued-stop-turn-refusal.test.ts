/**
 * A Stop that reaches a thread turn still in the queue (INV-093). A thread runs one turn at a time
 * at any concurrency, so a second client's prompt waits as a command and a turn without a run. Its
 * Stop settles both in one commit: the command is cancelled, and the turn keeps why it never
 * started. A turn left blank reads as still starting for ever: Retry refuses it, the thread cannot
 * be retired, and restart recovery repairs interrupted commands only.
 *
 * Real: the SQL owners, the daemon's queue and its in-process client. Synthetic: the runner.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { afterEachClosed } from "../../cli/src/test-support/after-each-closed.js";
import { DaemonLocalClient } from "./daemon-local-client.js";
import { DaemonServer, type DaemonOptions } from "./server.js";
import { sourceSqlFixture } from "./store/test-support/source-sql-fixture.js";
import { deadlineOptions, until } from "./test-support/run-deadline-daemon.js";
import { frozenClock, outcome } from "./test-support/run-deadline-faults.js";

const closes: Array<() => Promise<void>> = [];
const dirs: string[] = [];
afterEachClosed(async () => {
  const owned = dirs.splice(0);
  for (const close of closes.splice(0).reverse()) await close();
  return () => {
    for (const dir of owned) rmSync(dir, { recursive: true, force: true });
  };
});
function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "d-qstop-")));
  dirs.push(dir);
  return dir;
}

/** What a queued turn keeps after a Stop that named no reason. */
const STOPPED = {
  message: "Stopped before the run started.",
  code: "user_cancelled",
  retryable: true,
  required_actions: [],
  context: {},
};
const DIGEST = `sha256:${"d".repeat(64)}`;

/** One daemon generation over `root`. The runner refuses the prompt "refused"; any other turn gets
 * its run, as the product's does, and runs until `finish` or its own Stop. */
async function open(root: string, options: Partial<DaemonOptions> = {}) {
  const sql = await sourceSqlFixture(root);
  const { threads, commands } = sql.graph;
  const ran: string[] = [];
  const gates = new Map<string, () => void>();
  const server = new DaemonServer({
    socketPath: join(root, "unused.sock"),
    token: "token",
    commands,
    onTurnEnqueueFailed: (turnId, problem) => threads.setTurnEnqueueError(turnId, problem),
    runner: async (params, { jobId, signal, onRunStart }) => {
      const { prompt, turnId } = params as { prompt: string; turnId?: string };
      if (prompt === "refused") throw new Error("no harness can run this");
      onRunStart({ runId: `run-${jobId}`, taskId: `task-${jobId}`, runDir: join(root, jobId) });
      if (turnId) threads.bindTurnRun(turnId, `run-${jobId}`);
      ran.push(prompt);
      await new Promise<void>((resolve) => {
        gates.set(prompt, resolve);
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { lifecycle: signal.aborted ? "cancelled" : "succeeded" };
    },
    ...options,
  });
  await server.deadlines.startup();
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= server.stop().then(() => sql.close()));
  closes.push(close);
  const client = new DaemonLocalClient(() => server);
  const count = (from: string) =>
    (sql.store.prepare(`SELECT count(*) AS n FROM ${from}`).get() as { n: number }).n;
  return {
    store: sql.store,
    graph: sql.graph,
    threads,
    server,
    client,
    ran,
    count,
    close,
    turn: (id: string) => threads.getTurn(id)!,
    revision: (threadId: string) =>
      sql.store.prepare("SELECT head_revision FROM thread WHERE id=?").get(threadId),
    holds: async (threadId: string) => (await threads.threadClosure(threadId))!.holds,
    /** A turn as the thread route accepts it: recorded first, then its command. */
    async submit(threadId: string, prompt: string, extra: object = {}) {
      const turnId = threads.createTurn(threadId, prompt).id;
      const params = { mode: "ask", prompt, threadId, turnId, ...extra };
      const { id } = await client.enqueue(params, {
        idempotencyKey: prompt,
        clientId: "control-api",
        operation: "thread.turn.create",
      });
      return { turnId, jobId: id, params };
    },
    /** The Retry route's own command: the recorded parameters under a new key. */
    retry: (params: object, key: string) =>
      client.enqueue(params, {
        idempotencyKey: key,
        clientId: "control-api",
        operation: "thread.turn.retry",
        idempotencyRequest: params,
      }),
    async finish(prompt: string, jobId: string) {
      gates.get(prompt)!();
      await until(
        () => client.status(jobId),
        (record) => record.state === "succeeded",
      );
    },
  };
}
type Engine = Awaited<ReturnType<typeof open>>;

/** A thread whose first turn runs and whose second waits for it. */
async function busyThread(engine: Engine) {
  const threadId = engine.threads.createThread({}).id;
  const first = await engine.submit(threadId, "first");
  await until(
    () => Promise.resolve(engine.ran),
    (ran) => ran.includes("first"),
  );
  const second = await engine.submit(threadId, "second");
  expect(engine.server.admission(second.jobId)?.phase).toBe("queued");
  return { threadId, first, second };
}

/** A turn that waits in a busy thread under a deadline, and the step that takes the clock past it. */
async function turnUnderDeadline() {
  const root = temp();
  const time = frozenClock();
  const engine = await open(root, { runDeadlines: deadlineOptions(root, time) });
  const { threadId } = await busyThread(engine);
  const due = await engine.submit(threadId, "due", { deadline: { at: time.iso(10_000) } });
  const pass = async () => {
    time.advance(11_000);
    await outcome(engine.client.runDeadline(due.jobId, { action: "read" }));
  };
  return { engine, due, pass };
}

describe("a Stop of a queued thread turn", () => {
  it("records its reason on the turn: no blocker for retirement, and the same after a restart", async () => {
    const root = temp();
    const engine = await open(root);
    const { threadId, first, second } = await busyThread(engine);
    expect(
      engine.server.admission(second.jobId)?.blockers,
      "no concurrency limit is set: only the thread holds the second turn back",
    ).toEqual([{ kind: "thread_busy" }]);
    await engine.client.cancel(second.jobId);

    const command = await engine.client.status(second.jobId);
    expect(command.state).toBe("cancelled");
    expect(command.error, "the command's own record is as before").toBeUndefined();
    const stopped = engine.turn(second.turnId);
    expect(stopped.run_id).toBeNull();
    expect(stopped.enqueue_error).toEqual({ ...STOPPED, failed_at: expect.any(String) });

    await engine.finish("first", first.jobId);
    expect(engine.ran, "the stopped turn never reached the runner").toEqual(["first"]);
    expect(engine.turn(first.turnId).enqueue_error).toBeNull();
    expect(await engine.holds(threadId)).toEqual([]);
    await engine.close();

    const reopened = await open(root);
    await reopened.graph.recoverAfterStartup();
    expect(reopened.turn(second.turnId)).toEqual(stopped);
    expect(await reopened.holds(threadId)).toEqual([]);
    expect(reopened.count("command"), "nothing starts the turn again").toBe(2);
    const { digest } = (await reopened.threads.threadClosure(threadId))!;
    reopened.threads.retireThread(
      threadId,
      {
        operationId: "retire-1",
        exportId: DIGEST,
        closureDigest: digest,
        contentDigest: DIGEST,
        laneDigest: DIGEST,
      },
      [],
    );
    expect(reopened.threads.getThread(threadId)?.state).toBe("purged");
  });

  it("keeps the first reason: a repeated Stop writes nothing", async () => {
    const engine = await open(temp());
    const { threadId, second } = await busyThread(engine);
    await engine.client.cancel(second.jobId, "host_cancelled");
    const stopped = engine.turn(second.turnId);
    expect(stopped.enqueue_error).toMatchObject({ ...STOPPED, code: "host_cancelled" });
    const written = () => [engine.count("event"), engine.revision(threadId)];
    const before = written();
    await engine.client.cancel(second.jobId);
    await engine.client.cancel(second.jobId, "owner_task_gone");
    expect(engine.turn(second.turnId)).toEqual(stopped);
    expect(written()).toEqual(before);
  });

  it("runs again only on an explicit Retry", async () => {
    const engine = await open(temp());
    const { first, second } = await busyThread(engine);
    await engine.client.cancel(second.jobId);
    expect(engine.turn(second.turnId).enqueue_error).toMatchObject(STOPPED);
    await engine.finish("first", first.jobId);
    expect(engine.ran).toEqual(["first"]);

    const again = await engine.retry(second.params, "retry");
    await until(
      () => Promise.resolve(engine.ran),
      (ran) => ran.includes("second"),
    );
    expect(engine.turn(second.turnId)).toMatchObject({
      run_id: `run-${again.id}`,
      enqueue_error: null,
    });
    expect(engine.count("command")).toBe(3);
  });

  it("settles a nested Stop's turn too, and both when an observer throws after COMMIT", async () => {
    const nested: { of?: string; stops?: string } = {};
    const engine: Engine = await open(temp(), {
      onCommandTerminal: ({ id }) => {
        if (id === nested.of) engine.server.cancelJob(nested.stops!, "host_cancelled");
      },
    });
    const { threadId, second } = await busyThread(engine);
    const third = await engine.submit(threadId, "third");
    Object.assign(nested, { of: third.jobId, stops: second.jobId });
    await engine.client.cancel(third.jobId);
    expect(engine.turn(third.turnId).enqueue_error).toMatchObject(STOPPED);
    expect(engine.turn(second.turnId).enqueue_error).toMatchObject({
      ...STOPPED,
      code: "host_cancelled",
    });

    const fourth = await engine.submit(threadId, "fourth");
    const { observations } = engine.store;
    const publish = observations.publish.bind(observations);
    observations.publish = () => {
      observations.publish = publish;
      throw new Error("injected failure after COMMIT");
    };
    expect((await outcome(engine.client.cancel(fourth.jobId))).ok).toBe(false);
    expect(await engine.client.status(fourth.jobId)).toMatchObject({ state: "cancelled" });
    expect(engine.turn(fourth.turnId).enqueue_error).toMatchObject(STOPPED);
    expect(engine.server.admission(fourth.jobId)).toBeNull();
  });

  it("writes neither row when the commit fails; the queue's own repeat keeps the reason", async () => {
    const engine = await open(temp());
    const { first, second } = await busyThread(engine);
    // The turn's list notice is the last row of the Stop's transaction.
    engine.store.exec(
      "CREATE TEMP TRIGGER fail_stop BEFORE INSERT ON event WHEN new.type='thread.head.updated' BEGIN SELECT RAISE(ABORT,'injected failure before COMMIT'); END",
    );
    const stop = await outcome(engine.client.cancel(second.jobId, "host_cancelled"));
    expect(stop.ok).toBe(false);
    expect(await engine.client.status(second.jobId)).toMatchObject({ state: "queued" });
    expect(engine.turn(second.turnId).enqueue_error).toBeNull();
    engine.store.exec("DROP TRIGGER fail_stop");

    await engine.finish("first", first.jobId); // the thread is free: the queue offers the turn
    expect(await engine.client.status(second.jobId)).toMatchObject({ state: "cancelled" });
    expect(engine.turn(second.turnId).enqueue_error).toMatchObject({
      ...STOPPED,
      code: "host_cancelled",
    });
    expect(engine.ran).toEqual(["first"]);
  });

  it("is final under a deadline, whose passing changes nothing", async () => {
    const { engine, due, pass } = await turnUnderDeadline();
    await engine.client.cancel(due.jobId);
    const stopped = engine.turn(due.turnId);
    expect(stopped.enqueue_error, "a job that holds a deadline is never replayed").toMatchObject({
      ...STOPPED,
      retryable: false,
    });
    await pass();
    expect(engine.turn(due.turnId)).toEqual(stopped);
    expect((await engine.client.status(due.jobId)).error).toBeUndefined();
  });
});

describe("a Stop of a queued job leaves as it was", () => {
  it("the refusal its turn already has: a Retry stopped in the queue", async () => {
    const engine = await open(temp(), { maxConcurrent: 1 });
    const refused = await engine.submit(engine.threads.createThread({}).id, "refused");
    await until(
      () => engine.client.status(refused.jobId),
      (record) => record.state === "failed",
    );
    const before = engine.turn(refused.turnId);
    expect(before.enqueue_error).toMatchObject({ message: "no harness can run this" });

    await engine.submit(engine.threads.createThread({}).id, "first"); // takes the only slot
    const again = await engine.retry(refused.params, "retry");
    expect(engine.server.admission(again.id)?.phase).toBe("queued");
    await engine.client.cancel(again.id);
    expect(await engine.client.status(again.id)).toMatchObject({ state: "cancelled" });
    expect(engine.turn(refused.turnId)).toEqual(before);
  });

  it("the reason of a deadline that ended it first", async () => {
    const { engine, due, pass } = await turnUnderDeadline();
    await pass();
    await until(
      () => engine.client.status(due.jobId),
      (record) => record.state === "cancelled",
    );
    const expired = engine.turn(due.turnId);
    expect(expired.enqueue_error).toMatchObject({ code: "run_deadline_expired", retryable: false });
    await engine.client.cancel(due.jobId);
    expect(engine.turn(due.turnId)).toEqual(expired);
  });

  it("a turn that has its run, a neighbour in the queue, and a thread it has no turn in", async () => {
    const engine = await open(temp(), { maxConcurrent: 1 });
    const { threadId, first, second } = await busyThread(engine);
    const { id: loose } = await engine.client.enqueue({ mode: "ask", prompt: "loose" });
    const revision = engine.revision(threadId);
    await engine.client.cancel(loose);
    expect(await engine.client.status(loose)).toMatchObject({ state: "cancelled" });
    expect(engine.revision(threadId)).toEqual(revision);
    expect(engine.turn(second.turnId).enqueue_error).toBeNull();

    await engine.client.cancel(first.jobId);
    await until(
      () => engine.client.status(first.jobId),
      (record) => record.state === "cancelled",
    );
    expect(engine.turn(first.turnId)).toMatchObject({
      run_id: `run-${first.jobId}`,
      enqueue_error: null,
    });
  });
});
