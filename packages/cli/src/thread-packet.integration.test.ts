/**
 * A thread's turns through the real daemon (#839): an HTTP request or a direct socket job,
 * SQL thread rows, the production runner and a real Orchestrator. The offline CLI resumes a
 * conversation only in the folder it was created in. No vendor, credential or operator root.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { HarnessAdapter } from "@claudexor/core";
import { RunEventBus } from "@claudexor/daemon";
import type { HarnessRunSpec } from "@claudexor/schema";
import { createDaemonAgentRunner } from "./daemon-agent-runner.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";
import { startLookupEngine, type StartLookupEngine } from "./test-support/start-lookup-engine.js";

/** What each process was started with, in order. */
const started = vi.hoisted(() => [] as HarnessRunSpec[]);
vi.mock("./run-orchestrator.js", () => ({
  buildRunOrchestrator: () => ({
    async run(input: unknown) {
      const { Orchestrator } = await import("@claudexor/orchestrator");
      const { createFakeHarness } = await import("@claudexor/harness-fake");
      const fake = createFakeHarness("fake-session");
      const run = (spec: HarnessRunSpec) => {
        started.push(spec);
        return fake.run(spec);
      };
      const bound: HarnessAdapter = { ...fake, resumeKeepsCreationCwd: true, run };
      const engine = new Orchestrator({ registry: new Map([[fake.id, bound]]), reviewers: [] });
      return engine.run(input as never);
    },
  }),
}));

const ANSWER = "Answered by the fake session harness.";
const roots: string[] = [];
const closes: Array<() => Promise<void>> = [];
afterEachClosed(async () => {
  const owned = roots.splice(0);
  for (const close of closes.splice(0)) await close();
  return () => {
    for (const root of owned) rmSync(root, { recursive: true, force: true });
  };
});

it.each(["HTTP", "the daemon socket"] as const)(
  "a thread resumes its conversation, and after a relink starts a new one from its record (%s)",
  async (via) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-thread-packet-")));
    roots.push(root);
    const [before, now] = [join(root, "before"), join(root, "now")];
    for (const dir of [before, now]) mkdirSync(dir);
    const engine: StartLookupEngine = await startLookupEngine({
      root,
      runner: (params, ctx) => runner(params, ctx),
    });
    closes.push(() => engine.close());
    const { graph } = engine.sql;
    // As `sql-daemon-runtime.ts` composes it.
    const runner = createDaemonAgentRunner({
      delegationBudgetAuthority: {} as never,
      quotaStore: () => graph.quota,
      accounts: graph.accounts,
      threads: graph.threads,
      commands: graph.commands.queries,
      interactions: graph.interactions,
      liveInputs: graph.liveInputs,
      resources: () => graph.resources,
      bus: new RunEventBus(),
      terminalPersistence: (jobId, onCommitted) => (event, telemetry) =>
        graph.threads.persistTerminal(jobId, event, telemetry, onCommitted),
    });
    const { id: threadId } = graph.threads.createThread({ mode: "ask", repoRoot: before });
    const send = async (prompt: string): Promise<string> => {
      const turn = { prompt, harnesses: ["fake-session"] };
      if (via === "HTTP") {
        const answer = await engine.post(`/threads/${threadId}/turns`, turn, prompt);
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        return answer.body["jobId"];
      }
      // No turnId: the run creates its turn when it starts.
      const scope = { kind: "project", root: graph.threads.getThread(threadId)!.repo!.root };
      return (await engine.client.enqueue({ ...turn, mode: "ask", scope, threadId })).id;
    };
    const ask = async (prompt: string): Promise<HarnessRunSpec> => {
      const jobId = await send(prompt);
      await vi.waitFor(
        async () => expect((await engine.client.status(jobId)).state).toBe("succeeded"),
        { timeout: 60_000, interval: 20 },
      );
      return started.at(-1)!;
    };

    expect((await ask("question-1")).resume_session_id).toBeNull();
    const { resume_session_id: held } = await ask("question-2");
    expect(held).toMatch(/^fake-native-/);

    graph.projects.relink(graph.projects.findByRoot(before)!.id, now);
    const moved = await ask("question-3");
    expect(moved).toMatchObject({ cwd: now, resume_session_id: null });
    const record = /this thread is at: (.+) — read it/.exec(moved.prompt)?.[1];
    expect(record, moved.prompt).toBeDefined();
    const told = readFileSync(record!, "utf8");
    expect(told).toContain("question-1");
    expect(told).toContain("question-2");
    expect(told.split(ANSWER)).toHaveLength(3); // each question with its answer

    const { resume_session_id: next } = await ask("question-4");
    expect(next).toMatch(/^fake-native-/);
    expect(next).not.toBe(held);

    const turns = graph.threads.turnsFor(threadId);
    expect(turns.map((turn) => [turn.prompt, turn.continuity?.kind])).toEqual([
      ["question-1", "fresh"],
      ["question-2", "native_resume"],
      ["question-3", "packet"],
      ["question-4", "native_resume"],
    ]);
    expect(graph.threads.laneCheckpointsForThread(threadId)).toMatchObject([
      { harness_id: "fake-session", turn_id: turns.at(-1)!.id },
    ]);
  },
);
