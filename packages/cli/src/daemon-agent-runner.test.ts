import { ArtifactStore } from "@claudexor/artifact-store";
import { ActiveTaskContract, RunFailure } from "@claudexor/schema";
import type { ResourceStorePort } from "@claudexor/daemon";
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  createAccountEvidence,
  type InteractionRegistry,
  type ProjectThreadPort,
  type QuotaRegistry,
  type RunEventBus,
} from "@claudexor/daemon";
import type { DelegationBudgetAuthority } from "@claudexor/orchestrator";
import { describe, expect, it, vi, onTestFinished } from "vitest";
import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";

/**
 * Production-shaped positive capability check (INV-120) for the delegated
 * full-access exemption. The orchestrator-level test pins the GATE; this one
 * pins the PRODUCTION PATH into it, so dropping `delegated: p.execution.delegated`
 * where this runner flattens the wire block turns a test red instead of quietly
 * sending every delegated `full` run back to a 403.
 */
const captured = vi.hoisted(() => ({ input: undefined as Record<string, unknown> | undefined }));

// The runner imports buildRunOrchestrator directly. Substitute a builder whose
// run() records what the runner forwarded and then drives the REAL Orchestrator,
// so the real trust gate in task-contract-builder decides admission.
vi.mock("./run-orchestrator.js", () => ({
  buildRunOrchestrator: () => ({
    async run(input: Record<string, unknown>) {
      captured.input = input;
      const { Orchestrator } = await import("@claudexor/orchestrator");
      const { createFakeHarness } = await import("@claudexor/harness-fake");
      return await new Orchestrator({
        registry: new Map([["fake-success", createFakeHarness("fake-success")]]),
        reviewers: [],
      }).run(input as never);
    },
  }),
}));

const { createDaemonAgentRunner } = await import("./daemon-agent-runner.js");

function runnerFixture(ingest = vi.fn(), publish = vi.fn(), store?: ProjectThreadPort) {
  const threads = {
    assertKnownIds: () => ({ threadId: undefined, turnId: undefined }),
    recordRunEvent: () => {},
    getThread: () => undefined,
    getTurn: () => undefined,
    createTurn: () => ({ id: "turn-1" }),
    bindTurnRun: () => {},
    recordSession: () => {},
    setTurnContinuity: () => {},
  } as unknown as ProjectThreadPort;
  return createDaemonAgentRunner({
    delegationBudgetAuthority: {} as unknown as DelegationBudgetAuthority,
    quotaStore: () => ({ ingest }) as unknown as QuotaRegistry,
    accounts: createAccountEvidence(),
    threads: store ?? threads,
    commands: { getByRunId: () => undefined, select: () => [] },
    interactions: { register: () => {} } as unknown as InteractionRegistry,
    liveInputs: { register: () => ({ release: () => {} }) } as never,
    resources: () => ({ resolve: () => [] }) as unknown as ResourceStorePort,
    bus: { publish } as unknown as RunEventBus,
  });
}

function fresh(prefix: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }), 0);
  return dir;
}

describe("createDaemonAgentRunner", () => {
  it.each([true, false])(
    "a failed thread binding ends the announced run before any answer (reserved=%s)",
    async (reserved) => {
      const db = await sqlFixture(fresh("cx-thread-bind-"));
      try {
        const { threads } = db.graph;
        const { id: threadId } = threads.createThread({ mode: "ask" });
        const prompt = "first question";
        const turnId = reserved ? threads.createTurn(threadId, prompt).id : undefined;
        // Use the fixture runner's file terminal and the real SQL thread rows.
        vi.spyOn(threads, "recordRunEvent").mockImplementation((_params, event) => event);
        vi.spyOn(threads, "bindTurnRun").mockImplementationOnce(() => {
          throw new Error("fixture: turn write failed");
        });
        const publish = vi.fn();
        const run = runnerFixture(vi.fn(), publish, threads);
        const send = () =>
          run(
            {
              mode: "ask",
              scope: { kind: "none" },
              prompt,
              threadId,
              turnId,
              harnesses: ["fake-success"],
            },
            { jobId: "job", signal: new AbortController().signal, onRunStart: () => {} },
          );
        await expect(send()).resolves.toMatchObject({ lifecycle: "failed" });
        const types = publish.mock.calls.map(([event]) => event.type);
        expect(types).toContain("run.created");
        expect(types).toContain("run.failed");
        expect(types).not.toContain("harness.started");
        expect(threads.turnsFor(threadId)).toMatchObject([
          { run_id: null, enqueue_error: { code: "thread_binding_failed", retryable: reserved } },
        ]);
        const result = (await send()) as { lifecycle: string; runId: string };
        expect(result.lifecycle).toBe("succeeded");
        expect(threads.getThread(threadId)?.run_ids).toEqual([result.runId]);
        expect(threads.turnsFor(threadId).at(-1)).toMatchObject({
          run_id: result.runId,
          enqueue_error: null,
        });
      } finally {
        await db.close();
      }
    },
  );

  it("forwards execution.delegated so a full run with no trust record is admitted", async () => {
    const dir = fresh("claudexor-runner-delegated-");
    writeFileSync(join(dir, "task.txt"), "do the thing\n");
    // A scoped config dir with NO trust file: admission must come from the
    // delegated marker travelling this path, never from an inherited allow.
    const configDir = fresh("claudexor-runner-notrust-");
    process.env.CLAUDEXOR_CONFIG_DIR = configDir;
    try {
      const ingest = vi.fn();
      const publish = vi.fn();
      const res = (await runnerFixture(ingest, publish)(
        {
          prompt: "x",
          mode: "agent",
          scope: { kind: "project", root: dir },
          harnesses: ["fake-success"],
          access: "full",
          execution: { isolation: "live", delegated: true, workspaceRoot: dir },
        },
        { jobId: "job-1", signal: new AbortController().signal, onRunStart: () => {} },
      )) as { lifecycle: string; runDir: string };

      // The wire marker survived the flattening into the engine input.
      expect(captured.input?.["delegated"]).toBe(true);
      expect(captured.input?.["access"]).toBe("full");
      // And the real gate admitted it, recording the profile honestly.
      expect(res.lifecycle).toBe("succeeded");
      const task = ActiveTaskContract.parse(
        new ArtifactStore(res.runDir).readYaml(join(res.runDir, "context", "task.yaml")),
      );
      expect(task.access.effective_profile).toBe("full");
      // Presentation events are still published, but cannot write a second
      // quota observation after the bound native intake has already run.
      const event = {
        type: "harness.event",
        payload: {
          harness_id: "claude",
          type: "status",
          ts: new Date().toISOString(),
          session_id: "test",
          credential_route: "vendor_native",
          quota: {
            source: "claude_rate_limit_event",
            plan_label: null,
            subject_id: null,
            constraints: [
              {
                id: "five_hour",
                label: "5h",
                used_ratio: 0.2,
                window_seconds: 18000,
                resets_at: null,
                cooldown_until: null,
              },
            ],
          },
        },
      };
      (captured.input?.onEvent as (event: unknown) => void)(event);
      expect(publish).toHaveBeenLastCalledWith(event);
      expect(ingest).not.toHaveBeenCalled();
    } finally {
      delete process.env.CLAUDEXOR_CONFIG_DIR;
    }
  });

  it("forwards the caller's auxiliary roots; the engine canonicalizes, records and gates them", async () => {
    const dir = fresh("claudexor-runner-aux-");
    const cache = fresh("claudexor-runner-aux-cache-");
    const spelled = `${cache}${sep}.`;
    expect(spelled).not.toBe(cache);
    writeFileSync(join(dir, "task.txt"), "bootstrap\n");
    const res = (await runnerFixture()(
      {
        prompt: "x",
        mode: "agent",
        scope: { kind: "project", root: dir },
        harnesses: ["fake-success"],
        access: "workspace_write",
        execution: {
          isolation: "live",
          delegated: true,
          workspaceRoot: dir,
          auxiliaryWritableRoots: [spelled],
        },
      },
      { jobId: "job-aux", signal: new AbortController().signal, onRunStart: () => {} },
    )) as { lifecycle: string; runDir: string };
    // Caller spelling crosses the daemon boundary; the contract holds the canonical grant.
    expect(captured.input?.["auxiliaryWritableRoots"]).toEqual([spelled]);
    const store = new ArtifactStore(res.runDir);
    const task = ActiveTaskContract.parse(store.readYaml(join(res.runDir, "context", "task.yaml")));
    expect(task.access.auxiliary_writable_roots).toEqual([cache]);
    // fake-success declares no native mechanism: the explicit lane refuses before spawning.
    expect(res.lifecycle).toBe("failed");
    const failure = RunFailure.parse(store.readYaml(join(res.runDir, "final", "failure.yaml")));
    expect(failure.code).toBe("auxiliary_writable_roots_unsupported");
  });
});
