import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  promises,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { BudgetLedger } from "@claudexor/budget";
import { EventLog, liveRunEventSeq, readRunEvents } from "@claudexor/event-log";
import {
  FINAL_MESSAGES_PATH,
  FinalMessagesHeader,
  makeOutcomeFacts,
  type RunEvent,
  type WorkspaceEnvelope,
} from "@claudexor/schema";
import { orderedAppender } from "@claudexor/util";
import {
  WorkspaceManager,
  envelopeBaseOf,
  readEnvelopeCustody,
  retainedEnvelopeOfRun,
} from "@claudexor/workspace";
import type { CandidateRun } from "./candidateEvidence.js";
import { forRun } from "./continuation-custody.js";
import type { OrchestratorResult } from "./orchestrator.js";
import { guardAnnouncedRun, type AnnouncedRunContext } from "./runTerminals.js";

const realOpen = promises.open;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function fixture(runId: string) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "cx-held-")));
  dirs.push(repo);
  const store = new ArtifactStore(repo);
  const paths = store.createRun(runId);
  const log = new EventLog(paths.eventsPath, runId, "task-held");
  return { store, paths, log };
}

const isTerminal = (type: string) => ["run.completed", "run.failed", "run.blocked"].includes(type);

describe("held terminal, late throw (fix round 4 item 3 / Astra R1)", () => {
  it.each([
    { kind: "an ordinary run keeps its held success", delegate: false, lifecycle: "succeeded" },
    { kind: "a Delegate parent is still cancelled", delegate: true, lifecycle: "cancelled" },
  ])(
    "abort DURING the barrier of a strategy that held its success and then threw: $kind",
    async ({ delegate, lifecycle }) => {
      const runId = delegate ? "run-held-delegate" : "run-held-ordinary";
      const { store, paths, log } = fixture(runId);
      const controller = new AbortController();
      const root = new BudgetLedger({ kind: "finite", maxUsd: 1 });
      const result = await guardAnnouncedRun(
        controller.signal,
        async (announce) => {
          log.emit("run.created", { mode: "agent", prompt: "x" });
          announce({
            log,
            store,
            paths,
            runId,
            taskId: "task-held",
            mode: "agent",
            phase: "race",
            spend: () => root.spend(),
            valuation: () => root.valuation(),
            spendEstimated: () => root.estimated(),
            stopSender: () => (controller.signal.aborted ? { pid: 101 } : undefined),
            // Only a Delegate parent owns a child drain; its cancel stays live.
            ...(delegate
              ? { budgetTerminal: () => root.terminal(), recheckBudgetAfterBarrier: () => true }
              : {}),
          });
          store.writeYaml(join(paths.arbitrationDir, "decision.yaml"), {
            winner: "a01",
            facts: makeOutcomeFacts("succeeded"),
            why_winner: "strategy completed before the late throw",
            budget_summary: { spend_usd: 0, cash_usd: 0, valuation_usd: 0, estimated: false },
          });
          log.deferTerminal();
          store.writeText(join(paths.finalDir, "summary.md"), "done\n");
          log.emit("output.ready", { path: "final/summary.md", kind: "summary" });
          log.emit("run.completed", { lifecycle: "succeeded" });
          throw new Error("late explosion after the held terminal");
        },
        async () => {
          // The host cancels while the settlement barrier runs.
          controller.abort("host_cancelled");
        },
      );
      expect(result.lifecycle).toBe(lifecycle);
      const { events, malformed } = readRunEvents(paths.eventsPath);
      expect(malformed).toBe(0);
      const published = events.filter((event) => isTerminal(event.type));
      expect(published).toMatchObject([
        { type: delegate ? "run.failed" : "run.completed", payload: { lifecycle } },
      ]);
      const terminal = events.at(-1)!;
      expect(terminal.type).toBe(published[0]!.type);
      if (delegate) {
        expect(terminal.payload.detail).toContain(
          "Daemon Stop requested (client-reported: pid=101)",
        );
      } else {
        expect(terminal.payload.detail).toBeUndefined();
        expect(readFileSync(join(paths.finalDir, "summary.md"), "utf8")).toBe("done\n");
      }
    },
  );
});

/** A queued run log on a real store, as `createRunEventLog` makes it; `refuse`
 * lets the durable sink refuse a line at landing. */
function queuedFixture(runId: string, refuse: (event: RunEvent) => boolean = () => false) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "cx-net-")));
  dirs.push(repo);
  const store = new ArtifactStore(repo);
  const paths = store.createRun(runId);
  // What the durable sink accepted, in order.
  const sink: string[] = [];
  const refused: string[] = [];
  const log = new EventLog(
    paths.eventsPath,
    runId,
    "task-net",
    (event) => {
      if (refuse(event)) {
        refused.push(event.type);
        throw new Error(`journal refused ${event.type}`);
      }
      sink.push(event.type);
    },
    undefined,
    undefined,
    { queued: true },
  );
  const root = new BudgetLedger({ kind: "finite", maxUsd: 1 });
  const context: AnnouncedRunContext = {
    log,
    store,
    paths,
    runId,
    taskId: "task-net",
    mode: "agent",
    phase: "race",
    spend: () => root.spend(),
    valuation: () => root.valuation(),
    spendEstimated: () => root.estimated(),
  };
  const events = () => readRunEvents(paths.eventsPath).events;
  return {
    store,
    paths,
    log,
    context,
    sink,
    events,
    refused,
    terminals: () => events().filter((event) => isTerminal(event.type)),
    sinkTerminals: () => sink.filter(isTerminal),
    summary: () => readFileSync(join(paths.finalDir, "summary.md"), "utf8"),
    /** The run starts as `beginAnnouncedRun` starts it, deferring its terminal
     * as every orchestrated run's scope custody does. */
    start: async (announce: (a: AnnouncedRunContext) => void) => {
      await log.emitLanded("run.created", { mode: "agent", prompt: "x" });
      announce(context);
      log.deferTerminal();
    },
  };
}

function expectFinalDocument(
  f: ReturnType<typeof queuedFixture>,
  state: "complete" | "partial",
  finals: readonly RunEvent[],
): void {
  const bytes = readFileSync(join(f.paths.root, FINAL_MESSAGES_PATH));
  const [first, ...records] = bytes.toString("utf8").split("\n");
  const header = FinalMessagesHeader.parse(JSON.parse(first!));
  expect(header).toMatchObject({ runId: f.context.runId, state, count: finals.length });
  expect(records).toEqual([...finals.map((event) => JSON.stringify(event)), ""]);
  expect(f.terminals()[0]?.payload["final_messages"]).toEqual({
    path: FINAL_MESSAGES_PATH,
    state,
    count: finals.length,
    throughEventSeq: header.throughEventSeq,
    bytes: bytes.length,
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
  });
}

/** A repository with one committed file, `a.txt`. */
function gitRepo(): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "cx-net-repo-")));
  dirs.push(repo);
  writeFileSync(join(repo, "a.txt"), "initial\n");
  const as = ["-c", "user.email=t@t", "-c", "user.name=t"];
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    [...as, "commit", "-q", "-m", "init"],
  ])
    execFileSync("git", ["-C", repo, ...args]);
  return repo;
}

/** The next `times` opens of `path` fail with a transient EIO. */
function failNextOpen(path: string, times = 1): () => number {
  let failed = 0;
  vi.spyOn(promises, "open").mockImplementation((async (
    ...args: Parameters<typeof promises.open>
  ) => {
    if (String(args[0]) === path && failed < times) {
      failed += 1;
      throw Object.assign(new Error("EIO: transient"), { code: "EIO" });
    }
    return realOpen(...args);
  }) as typeof promises.open);
  return () => failed;
}

describe("a landing failure meets the failure net (#704)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("control: a strategy that throws with nothing lost gets its output and exactly one run.failed", async () => {
    const f = queuedFixture("run-net-control");
    const result = await guardAnnouncedRun(undefined, async (announce) => {
      await f.start(announce);
      f.log.emit("harness.event", { text: "last line" });
      throw new Error("strategy failed for its own reason");
    });
    expect(result.lifecycle).toBe("failed");
    expect(
      f
        .events()
        .map((event) => event.type)
        .slice(-2),
    ).toEqual(["output.ready", "run.failed"]);
    expect(f.terminals()).toHaveLength(1);
    expect(f.sinkTerminals()).toEqual(["run.failed"]);
    expect(f.summary()).toContain("strategy failed for its own reason");
    expect(f.summary()).not.toContain("did not reach the journal");
    expect(liveRunEventSeq(f.paths.eventsPath)).toBeNull();
  });

  it.each([
    { kind: "fails", aborted: false, lifecycle: "failed" },
    { kind: "is cancelled", aborted: true, lifecycle: "cancelled" },
  ])(
    "states a line lost before a run that $kind, in its one terminal (held on events.jsonl)",
    async ({ aborted, lifecycle }) => {
      const f = queuedFixture(
        `run-net-held-${lifecycle}`,
        (event) => event.payload["text"] === "lost",
      );
      const controller = new AbortController();
      const finals: RunEvent[] = [];
      const result = await guardAnnouncedRun(controller.signal, async (announce) => {
        await f.start(announce);
        for (const text of ["Review of the note.", "Done."]) {
          finals.push(
            await f.log.emitLanded("harness.event", { type: "message", final: true, text }),
          );
        }
        f.log.emit("harness.event", { text: "lost" });
        // Its landing failed and nobody awaited it: the run's journal holds it.
        await orderedAppender.drained(f.paths.eventsPath);
        if (aborted) controller.abort("host_cancelled");
        throw new Error("strategy failed for its own reason");
      });
      expect(result.lifecycle).toBe(lifecycle);
      expect(f.terminals()).toHaveLength(1);
      expect(f.terminals()[0]?.payload["lifecycle"]).toBe(lifecycle);
      expect(f.sinkTerminals()).toEqual(["run.failed"]);
      expect(f.log.readAll().malformed).toBe(0);
      expectFinalDocument(f, "partial", finals);
      const statement = "Run events did not reach the journal: journal refused harness.event";
      expect(f.summary()).toContain(statement);
      expect(result.summary).toContain(statement);
      if (!aborted) {
        expect(String(f.terminals()[0]?.payload["error"])).toContain(statement);
        expect(f.summary()).toContain("strategy failed for its own reason");
      }
      expect(liveRunEventSeq(f.paths.eventsPath)).toBeNull();
    },
  );

  it("consumes a failure held on a side journal under the run directory, and states it", async () => {
    const f = queuedFixture("run-net-side");
    const journal = join(f.paths.attemptsDir, "a01", "events.jsonl");
    const failed = failNextOpen(journal);
    const result = await guardAnnouncedRun(undefined, async (announce) => {
      await f.start(announce);
      orderedAppender.append(journal, "{}\n");
      await orderedAppender.drained(journal);
      throw new Error("strategy failed for its own reason");
    });
    expect(failed()).toBe(1);
    expect(result.lifecycle).toBe("failed");
    expect(f.terminals()).toHaveLength(1);
    expect(f.sinkTerminals()).toEqual(["run.failed"]);
    expect(String(f.terminals()[0]?.payload["error"])).toContain(
      "Run events did not reach the journal: EIO: transient",
    );
    expectFinalDocument(f, "complete", []);
    expect(liveRunEventSeq(f.paths.eventsPath)).toBeNull();
  });

  it.each(["final", "loss"])(
    "publishes the document after a late %s during terminal staging",
    async (change) => {
      const f = queuedFixture(`run-net-staged-${change}`, (e) => e.type === "control.requested");
      const finals: RunEvent[] = [];
      const recordFinal = async (text: string) => {
        const event = await f.log.emitLanded("harness.event", {
          type: "message",
          final: true,
          text,
        });
        finals.push(event);
      };
      let staged: unknown;
      let deliveryFailure: unknown;
      f.log.setTerminalStaging(async (event) => {
        staged = event.payload["final_messages"];
        if (change === "final") return recordFinal("Done.");
        try {
          await f.log.emitLanded("control.requested", { kind: "status" });
        } catch (error) {
          deliveryFailure = error;
        }
      });
      const result = await guardAnnouncedRun(undefined, async (announce) => {
        await f.start(announce);
        await recordFinal("A note.");
        throw new Error("report interrupted");
      });
      expect(result.lifecycle).toBe("failed");
      expect(staged).toMatchObject({ state: "complete", count: 1 });
      if (change === "loss") expect(String(deliveryFailure)).toContain("journal refused");
      else expect(finals).toHaveLength(2);
      expectFinalDocument(f, change === "loss" ? "partial" : "complete", finals);
    },
  );

  it("commits the failure after its own output announcement is refused", async () => {
    let refusals = 1;
    const f = queuedFixture(
      "run-net-flush",
      (event) => event.type === "output.ready" && refusals-- > 0,
    );
    const result = await guardAnnouncedRun(undefined, async (announce) => {
      await f.start(announce);
      throw new Error("strategy failed for its own reason");
    });
    // The net's own output was in flight during its flush, and its landing failed.
    expect(refusals).toBe(0);
    expect(result.lifecycle).toBe("failed");
    expect(f.terminals()).toHaveLength(1);
    expect(f.sinkTerminals()).toEqual(["run.failed"]);
    expect(liveRunEventSeq(f.paths.eventsPath)).toBeNull();
  });

  it("fails the run through the net when the commit of a held verdict meets a landing failure", async () => {
    const f = queuedFixture("run-net-verdict");
    const journal = join(f.paths.attemptsDir, "a01", "events.jsonl");
    const result = await guardAnnouncedRun(undefined, async (announce) => {
      await f.start(announce);
      f.store.writeText(join(f.paths.finalDir, "summary.md"), "done\n");
      f.log.emit("output.ready", { path: "final/summary.md", kind: "summary" });
      f.log.emit("run.completed", { lifecycle: "succeeded" });
      failNextOpen(journal);
      orderedAppender.append(journal, "{}\n");
      await orderedAppender.drained(journal);
      throw new Error("late explosion after the held terminal");
    });
    expect(result.lifecycle).toBe("failed");
    expect(f.terminals().map((event) => event.type)).toEqual(["run.failed"]);
    expect(f.sinkTerminals()).toEqual(["run.failed"]);
    expect(String(f.terminals()[0]?.payload["error"])).toContain("EIO: transient");
    expect(liveRunEventSeq(f.paths.eventsPath)).toBeNull();
  });

  it("fails a returned run whose own terminal barrier finds its lost line, instead of republishing its verdict", async () => {
    const f = queuedFixture("run-net-returned", (event) => event.payload["text"] === "lost");
    const result = await guardAnnouncedRun(undefined, async (announce) => {
      await f.start(announce);
      f.store.writeText(join(f.paths.finalDir, "summary.md"), "done\n");
      f.log.emit("output.ready", { path: "final/summary.md", kind: "summary" });
      f.log.emit("run.completed", { lifecycle: "succeeded" });
      // A line after the held verdict whose landing the sink refuses.
      f.log.emit("harness.event", { text: "lost" });
      return {
        lifecycle: "succeeded",
        facts: makeOutcomeFacts("succeeded"),
        summary: "done",
        candidates: [],
      } as unknown as OrchestratorResult;
    });
    expect(result.lifecycle).toBe("failed");
    expect(f.terminals().map((event) => event.type)).toEqual(["run.failed"]);
    expect(f.sinkTerminals()).toEqual(["run.failed"]);
    expect(String(f.terminals()[0]?.payload["error"])).toContain("journal refused harness.event");
  });

  it.each([
    { aborted: false, lost: true },
    { aborted: false, lost: false },
    { aborted: true, lost: true },
    { aborted: true, lost: false },
  ])(
    "names every line a returned run had lost in its one terminal, cancelled at its end or not (cancelled: $aborted, lost: $lost)",
    async ({ aborted, lost }) => {
      // The run's first output line and a progress line are refused at landing.
      let outputs = 0;
      const f = queuedFixture(
        `run-net-returned-${aborted}-${lost}`,
        (event) =>
          lost &&
          (event.payload["text"] === "lost" || (event.type === "output.ready" && outputs++ === 0)),
      );
      const controller = new AbortController();
      const result = await guardAnnouncedRun(controller.signal, async (announce) => {
        await f.start(announce);
        f.store.writeText(join(f.paths.finalDir, "summary.md"), "done\n");
        f.log.emit("harness.event", { text: "lost" });
        f.log.emit("output.ready", { path: "final/summary.md", kind: "summary" });
        f.log.emit("run.completed", { lifecycle: "succeeded" });
        if (aborted) controller.abort("host_cancelled");
        return {
          lifecycle: "succeeded",
          facts: makeOutcomeFacts("succeeded"),
          summary: "done",
          candidates: [],
        } as unknown as OrchestratorResult;
      });
      const lifecycle = aborted ? "cancelled" : lost ? "failed" : "succeeded";
      const type = lifecycle === "succeeded" ? "run.completed" : "run.failed";
      expect(result.lifecycle).toBe(lifecycle);
      const terminals = f.terminals();
      expect(terminals).toMatchObject([{ type, payload: { lifecycle } }]);
      expect(f.sinkTerminals()).toEqual([type]);
      expect(f.refused).toEqual(lost ? ["harness.event", "output.ready"] : []);
      const named = "Run events did not reach the journal:";
      if (lost) {
        const texts = [f.summary(), result.summary];
        if (!aborted) texts.push(String(terminals[0]!.payload["error"]));
        for (const text of texts) {
          expect(text).toContain(named);
          expect(text).toContain("journal refused harness.event");
          expect(text).toContain("journal refused output.ready");
        }
      } else {
        expect(f.summary()).not.toContain(named);
        expect(result.summary).not.toContain(named);
      }
      expect(liveRunEventSeq(f.paths.eventsPath)).toBeNull();
    },
  );

  it.each([true, false])(
    "sends a throw from the fallback of a run that returned without a terminal into the net (its output lost: %s)",
    async (lost) => {
      let refusals = lost ? 1 : 0;
      const f = queuedFixture(
        `run-net-fallback-${lost}`,
        (event) => event.type === "output.ready" && refusals-- > 0,
      );
      const result = await guardAnnouncedRun(undefined, async (announce) => {
        await f.start(announce);
        return {
          lifecycle: "succeeded",
          facts: makeOutcomeFacts("succeeded"),
          summary: "done",
          candidates: [],
        } as unknown as OrchestratorResult;
      });
      expect(f.terminals()).toHaveLength(1);
      expect(liveRunEventSeq(f.paths.eventsPath)).toBeNull();
      if (lost) {
        // Direction 1: the fallback's commit failed; the net's terminal states it.
        expect(result.lifecycle).toBe("failed");
        expect(f.sinkTerminals()).toEqual(["run.failed"]);
        expect(String(f.terminals()[0]?.payload["error"])).toContain(
          "journal refused output.ready",
        );
      } else {
        // Direction 2: the fallback commits the returned verdict after its output.
        expect(result.lifecycle).toBe("succeeded");
        expect(f.sinkTerminals()).toEqual(["run.completed"]);
        expect(f.events().map((event) => event.type)).toEqual([
          "run.created",
          "output.ready",
          "run.completed",
        ]);
      }
    },
  );

  it("settles envelope custody through the net's flush after a line was lost", async () => {
    const repo = gitRepo();
    let base = "";
    let beforeFlush = false;
    const present: boolean[] = [];
    const f = queuedFixture("run-net-custody", (event) => {
      if (event.type === "run.failed") present.push(existsSync(base));
      return event.payload["text"] === "lost";
    });
    const kept = forRun({ continuation: { retain: true } }, true, f.context.runId, f.paths, f.log);
    const wsm = new WorkspaceManager(repo);
    const result = await guardAnnouncedRun(undefined, async (announce) => {
      await f.start(announce);
      const env = await kept.envelope(wsm, {
        taskId: "task-net",
        attemptId: "a01",
        baseRef: "HEAD",
      });
      base = envelopeBaseOf(env);
      await kept.settle(wsm, env, [undefined]);
      beforeFlush = existsSync(base);
      f.log.emit("harness.event", { text: "lost" });
      await orderedAppender.drained(f.paths.eventsPath);
      throw new Error("strategy failed for its own reason");
    });
    expect(result.lifecycle).toBe("failed");
    expect(f.terminals()).toHaveLength(1);
    // Direction 1: the custody the run held settled before its terminal (the
    // unchanged envelope was disposed).
    expect(base).not.toBe("");
    expect(beforeFlush).toBe(true);
    expect(f.refused).toEqual(["harness.event"]);
    expect(present).toEqual([false]);
    expect(existsSync(base)).toBe(false);
    // Direction 2: the terminal states the lost line.
    expect(f.summary()).toContain("journal refused harness.event");
  });

  it("releases the live writer of a run whose net cannot commit, and keeps a poisoned one as its fence", async () => {
    // Direction 1: every commit is refused; the run rejects without a terminal,
    // and its writer does not stay registered.
    const f = queuedFixture("run-net-uncommitted");
    f.log.setTerminalPersistence(() => {
      throw new Error("terminal store unavailable");
    });
    await expect(
      guardAnnouncedRun(undefined, async (announce) => {
        await f.start(announce);
        throw new Error("strategy failed for its own reason");
      }),
    ).rejects.toThrow(/terminal store unavailable/);
    expect(f.log.terminalCommitted()).toBe(false);
    expect(liveRunEventSeq(f.paths.eventsPath)).toBeNull();
    expect(() =>
      new EventLog(f.paths.eventsPath, "run-net-uncommitted", "task-net").dispose(),
    ).not.toThrow();
    // Direction 2: a terminal that needs recovery keeps its writer as the fence.
    const g = queuedFixture("run-net-poisoned");
    g.log.setTerminalPersistence(() => ({
      state: "pending",
      error: new Error("tail repair owed"),
    }));
    await expect(
      guardAnnouncedRun(undefined, async (announce) => {
        await g.start(announce);
        throw new Error("strategy failed for its own reason");
      }),
    ).rejects.toMatchObject({ code: "terminal_recovery_required" });
    expect(liveRunEventSeq(g.paths.eventsPath)).not.toBeNull();
  });
});

/** A candidate that edited its envelope and stopped: in `state`, or failed. */
function stoppedCandidate(
  env: WorkspaceEnvelope,
  state?: "needs_input" | "incomplete",
): CandidateRun {
  return {
    attemptId: env.attempt_id,
    harnessId: "fake",
    label: "Candidate A",
    diff: "diff --git a/a.txt b/a.txt\n",
    reviewCwd: env.worktree_path,
    gates: [],
    cost: 0,
    errored: state === undefined,
    costEstimated: false,
    errors: [],
    telemetry: (state ? { outcome: { workState: { state } } } : {}) as CandidateRun["telemetry"],
  };
}

/** The verdict of a run that stopped with its work unfinished. */
const stoppedFacts = {
  needs_input: makeOutcomeFacts("succeeded", {
    reason: "input_required",
    work_state: {
      state: "needs_input",
      source: "validated",
      required_inputs: [{ kind: "decision", locator: null, description: "choose" }],
    },
  }),
  incomplete: makeOutcomeFacts("succeeded", {
    reason: "work_incomplete",
    work_state: { state: "incomplete", source: "constrained" },
  }),
};

/** A queued run whose daemon custody keeps its envelope (`forRun` wired). */
function keptRun(runId: string, refuse?: (event: RunEvent) => boolean) {
  const f = queuedFixture(runId, refuse);
  const kept = forRun({ continuation: { retain: true } }, true, runId, f.paths, f.log);
  const wsm = new WorkspaceManager(gitRepo());
  let env: WorkspaceEnvelope | undefined;
  return {
    ...f,
    /** The envelope, created under `live` custody, with its file edited. */
    edit: async () => {
      env = await kept.envelope(wsm, { taskId: "task-net", attemptId: "a01", baseRef: "HEAD" });
      writeFileSync(join(env.worktree_path, "a.txt"), "edited\n");
      return env;
    },
    settle: (run: CandidateRun) => kept.settle(wsm, env!, [run]),
    custody: () => readEnvelopeCustody(envelopeBaseOf(env!)),
    pointer: () => retainedEnvelopeOfRun(f.paths.root, runId),
    types: () => f.events().map((event) => event.type),
    /** The verdict a stopped strategy returns, its terminal held. */
    stopped: (facts: ReturnType<typeof makeOutcomeFacts>) => {
      f.store.writeText(join(f.paths.finalDir, "summary.md"), "stopped\n");
      f.log.emit("output.ready", { path: "final/summary.md", kind: "summary" });
      f.log.emit("run.blocked", { lifecycle: "succeeded", facts });
      return {
        runId,
        taskId: "task-net",
        mode: "agent",
        lifecycle: "succeeded",
        facts,
        winner: null,
        runDir: f.paths.root,
        summary: "stopped",
        candidates: [],
      } as unknown as OrchestratorResult;
    },
  };
}

describe("a landing failure while custody keeps an edited envelope (#704 r2)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { state: "needs_input", lost: true },
    { state: "needs_input", lost: false },
    { state: "incomplete", lost: true },
    { state: "incomplete", lost: false },
  ] as const)(
    "a returned $state run whose output fails at landing fails through the net (lost: $lost)",
    async ({ state, lost }) => {
      const r = keptRun(`run-kept-${state}-${lost}`);
      const result = await guardAnnouncedRun(undefined, async (announce) => {
        await r.start(announce);
        await r.settle(stoppedCandidate(await r.edit(), state));
        if (lost) failNextOpen(r.paths.eventsPath);
        return r.stopped(stoppedFacts[state]);
      });
      // Both: the edited work is kept once, and no settlement is reported failed.
      const cause = state === "needs_input" ? "input_required" : null;
      expect(r.custody()).toMatchObject({ state: "retained", cause });
      expect(r.pointer()).not.toBeNull();
      expect(r.types().filter((type) => type.startsWith("workspace."))).toEqual([
        "workspace.retained",
      ]);
      expect(r.terminals()).toHaveLength(1);
      if (lost) {
        // Direction 1: the run fails, and its one terminal states the loss.
        expect(result.lifecycle).toBe("failed");
        expect(r.sinkTerminals()).toEqual(["run.failed"]);
        expect(String(r.terminals()[0]?.payload["error"])).toContain("EIO: transient");
        expect(r.summary()).toContain("EIO: transient");
      } else {
        // Direction 2: the strategy's verdict stands, after its output.
        expect(result.lifecycle).toBe("succeeded");
        expect(r.sinkTerminals()).toEqual(["run.blocked"]);
        expect(r.types()).toEqual([
          "run.created",
          "output.ready",
          "workspace.retained",
          "run.blocked",
        ]);
      }
      expect(liveRunEventSeq(r.paths.eventsPath)).toBeNull();
    },
  );

  it.each([true, false])(
    "a run that held its verdict over edited work and then threw, its output lost: %s",
    async (lost) => {
      const r = keptRun(`run-kept-held-${lost}`);
      const result = await guardAnnouncedRun(undefined, async (announce) => {
        await r.start(announce);
        await r.settle(stoppedCandidate(await r.edit(), "needs_input"));
        if (lost) failNextOpen(r.paths.eventsPath);
        r.stopped(stoppedFacts.needs_input);
        throw new Error("late explosion after the held verdict");
      });
      expect(r.custody()).toMatchObject({ state: "retained", cause: "input_required" });
      expect(r.types().filter((type) => type.startsWith("workspace."))).toEqual([
        "workspace.retained",
      ]);
      expect(r.terminals()).toHaveLength(1);
      if (lost) {
        // Direction 1: the held verdict is replaced by the net, which states the loss.
        expect(result.lifecycle).toBe("failed");
        expect(r.sinkTerminals()).toEqual(["run.failed"]);
        expect(String(r.terminals()[0]?.payload["error"])).toContain("EIO: transient");
      } else {
        // Direction 2: the held verdict stands.
        expect(result.lifecycle).toBe("succeeded");
        expect(r.sinkTerminals()).toEqual(["run.blocked"]);
      }
      expect(liveRunEventSeq(r.paths.eventsPath)).toBeNull();
    },
  );

  it.each([
    { faults: 0, via: "open" },
    { faults: 1, via: "open" },
    { faults: 2, via: "open" },
    { faults: 2, via: "sink" },
  ] as const)(
    "a run that throws after editing kept work resolves with the net's one terminal ($faults of the net's own lines lost, $via)",
    async ({ faults, via }) => {
      // In order: the net's own output.ready, then custody's workspace.retained.
      const netLines = ["output.ready", "workspace.retained"].slice(0, faults);
      const r = keptRun(
        `run-kept-net-${faults}-${via}`,
        (event) => via === "sink" && netLines.includes(event.type),
      );
      let failed = () => 0;
      const result = await guardAnnouncedRun(undefined, async (announce) => {
        await r.start(announce);
        await r.settle(stoppedCandidate(await r.edit()));
        // The net's own lines are the next ones to open the journal.
        if (via === "open" && faults > 0) failed = failNextOpen(r.paths.eventsPath, faults);
        throw new Error("strategy failed after partial edits");
      });
      // Every direction: the guard resolves with the net's committed terminal,
      // and the edited work is kept under it.
      expect(result.lifecycle).toBe("failed");
      expect(r.sinkTerminals()).toEqual(["run.failed"]);
      expect(r.summary()).toContain("strategy failed after partial edits");
      expect(r.custody()).toMatchObject({ state: "retained", cause: null });
      const pointer = r.pointer();
      expect(pointer).toMatchObject({
        state: "retained",
        holder_run_id: r.context.runId,
        cause: null,
      });
      expect(readFileSync(join(pointer!.envelope.worktree_path, "a.txt"), "utf8")).toBe("edited\n");
      expect(liveRunEventSeq(r.paths.eventsPath)).toBeNull();
      // A line the net appends after its own barrier is not named in its terminal
      // (docs/ARCHITECTURE.md, the failure net).
      expect(r.summary()).not.toContain("did not reach the journal");
      const journal = ["run.created", "output.ready", "workspace.retained", "run.failed"];
      const accepted = journal.filter((type) => !netLines.includes(type));
      expect(failed()).toBe(via === "open" ? faults : 0);
      expect(r.refused).toEqual(via === "sink" ? netLines : []);
      expect(r.sink).toEqual(accepted);
      expect(r.types()).toEqual(via === "sink" ? journal : accepted);
    },
  );
});
