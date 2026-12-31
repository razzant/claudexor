/**
 * A thread turn's preparation scope through the production runner path
 * (run-deadline/1, #694 r10): a job with a deadline opens it first, hands its
 * marker to the warden before anything launches and settles it on success; an
 * ordinary Windows turn also scopes the Git probe. No successful turn leaves an
 * open `thread-preparation:<job>` row in the daemon's run-scope index.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAccountEvidence,
  type InteractionRegistry,
  type ProjectThreadPort,
  type QuotaRegistry,
  type ResourceStorePort,
  type RunEventBus,
} from "@claudexor/daemon";
import type { DelegationBudgetAuthority } from "@claudexor/orchestrator";
import { afterEach, describe, expect, it, vi, onTestFinished } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
});

vi.mock("./run-orchestrator.js", () => ({
  buildRunOrchestrator: () => ({
    async run(input: Record<string, unknown>) {
      const { Orchestrator } = await import("@claudexor/orchestrator");
      const { createFakeHarness } = await import("@claudexor/harness-fake");
      return await new Orchestrator({
        registry: new Map([["fake-success", createFakeHarness("fake-success")]]),
        reviewers: [],
        runScopes: process.platform === "win32" ? daemonRunScopeIndex() : undefined,
      }).run(input as never);
    },
  }),
}));

const { createDaemonAgentRunner } = await import("./daemon-agent-runner.js");
const { daemonRunScopeIndex } = await import("./run-scope-index.js");

function runner() {
  const threads = {
    // A turn of the request (no thread binding): its Git preflight runs.
    assertKnownIds: () => ({ threadId: undefined, turnId: "turn-1" }),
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
    quotaStore: () => ({ ingest: () => {} }) as unknown as QuotaRegistry,
    accounts: createAccountEvidence(),
    threads,
    commands: { getByRunId: () => undefined, select: () => [] },
    interactions: { register: () => {} } as unknown as InteractionRegistry,
    liveInputs: { register: () => ({ release: () => {} }) } as never,
    resources: () => ({ resolve: () => [] }) as unknown as ResourceStorePort,
    bus: { publish: () => {} } as unknown as RunEventBus,
  });
}

async function inPlaceTurn(jobId: string, holds: boolean) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "claudexor-runner-prep-project-")));
  writeFileSync(join(dir, "task.txt"), "do the thing\n");
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }), 0);
  // The preparation index uses the fresh per-file root from vitest.setup.
  const index = daemonRunScopeIndex();
  const open = vi.spyOn(index, "open");
  const attached: { marker: string; preparations: string[] }[] = [];
  const result = (await runner()(
    {
      prompt: "x",
      mode: "agent",
      scope: { kind: "project", root: dir },
      harnesses: ["fake-success"],
      access: "full",
      turnId: "turn-1",
      execution: { isolation: "live", delegated: true, workspaceRoot: dir },
    },
    {
      jobId,
      signal: new AbortController().signal,
      onRunStart: () => {},
      deadlineScope: {
        attach: async (marker: string) => {
          const preparations = index
            .list()
            .filter((row) => row.run_id === `thread-preparation:${jobId}` && row.state === "open")
            .map((row) => row.marker);
          attached.push({ marker, preparations });
        },
        holds: () => holds,
        terminalCommitted: () => {},
      },
    },
  )) as { lifecycle: string };
  const rows = daemonRunScopeIndex()
    .list()
    .filter((entry) => entry.run_id === `thread-preparation:${jobId}`);
  return { result, attached, rows, opened: open.mock.calls.map(([id]) => id) };
}

describe("a thread turn's preparation scope in the runner", () => {
  it("a job with a deadline opens it first, hands it over, and a successful in-place turn settles it", async () => {
    const { result, attached, rows, opened } = await inPlaceTurn("job-deadline", true);
    expect(result.lifecycle).toBe("succeeded");
    // The preparation's marker first, then the run's own.
    expect(attached).toHaveLength(2);
    expect(opened).toContain("thread-preparation:job-deadline");
    expect(attached[0]!.preparations).toEqual([attached[0]!.marker]);
    expect(attached[1]!.preparations).toEqual([]);
    expect(attached[0]!.marker).not.toBe(attached[1]!.marker);
    expect(rows.filter((row) => row.state === "open")).toEqual([]);
  });

  it("an ordinary in-place turn scopes Git preflight only on Windows", async () => {
    const { result, attached, rows, opened } = await inPlaceTurn("job-plain", false);
    expect(opened.includes("thread-preparation:job-plain")).toBe(process.platform === "win32");
    expect(result.lifecycle).toBe("succeeded");
    expect(attached).toHaveLength(1); // the run's own scope only
    expect(rows).toEqual([]);
  });
});
