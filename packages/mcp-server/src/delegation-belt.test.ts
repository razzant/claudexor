import { describe, it, expect, vi } from "vitest";
import { DELEGATION_ENV } from "@claudexor/util";
import {
  DEFAULT_MAX_SUBRUNS,
  beltClaudexorTools,
  delegationBudgetDraw,
  delegationEnv,
  newBeltLedger,
  readDelegationPolicy,
  type DelegationPolicy,
} from "./delegation-belt.js";
import type { RunnerFn } from "./index.js";

const unlimited: DelegationPolicy = {
  parentRunId: "run-parent",
  repoRoot: "/tmp/project",
  depth: 0,
  maxSubRuns: DEFAULT_MAX_SUBRUNS,
  parentBudget: { kind: "unlimited" },
};

describe("delegation belt policy (D32)", () => {
  it("round-trips captured Standard and directory scope into an isolated child", async () => {
    const policy = {
      ...unlimited,
      processingPreference: "standard" as const,
      workspaceKind: "directory" as const,
      scopePaths: ["input", "large.bin"],
    };
    const restored = readDelegationPolicy(
      delegationEnv({ ...policy, parentRunId: "parent", repoRoot: "/source" }),
    );
    expect(restored).toMatchObject({
      processingPreference: "standard",
      workspaceKind: "directory",
      scopePaths: ["input", "large.bin"],
    });
    let request: Record<string, unknown> | undefined;
    const tool = beltClaudexorTools(async (params) => {
      request = params;
      return { runId: "child", status: "succeeded", spendUsd: 0 };
    }, restored).find((entry) => entry.name === "claudexor_run")!;
    await tool.handler({ prompt: "write output" }, {});
    expect(request).toMatchObject({
      processingPreference: "standard",
      parentRunId: "parent",
      delegatedFromRunId: "parent",
      repoPath: "/source",
      execution: {
        isolation: "envelope",
        workspaceKind: "directory",
        scopePaths: ["input", "large.bin"],
      },
    });
    expect(request?.execution as object).not.toHaveProperty("workspaceRoot");
  });
  it("draws each sub-run budget from the parent headroom, refusing when exhausted", () => {
    // Unlimited parent => unlimited sub-runs.
    expect(delegationBudgetDraw({ kind: "unlimited" }, 0)).toEqual({
      budget: { kind: "unlimited" },
      refusal: null,
    });
    // Finite parent => the REMAINING headroom.
    const first = delegationBudgetDraw({ kind: "finite", maxUsd: 1 }, 0);
    expect(first.refusal).toBeNull();
    expect(first.budget).toEqual({ kind: "finite", maxUsd: 1 });
    const second = delegationBudgetDraw({ kind: "finite", maxUsd: 1 }, 0.6);
    expect(second.budget).toEqual({ kind: "finite", maxUsd: 0.4 });
    // No headroom left => typed refusal, never a silent unlimited run.
    const exhausted = delegationBudgetDraw({ kind: "finite", maxUsd: 1 }, 1);
    expect(exhausted.refusal).toMatch(/no parent budget headroom/);
    expect(exhausted.budget).toEqual({ kind: "finite", maxUsd: 0 });
  });

  it("reads the delegation policy from env and FAILS CLOSED on missing/garbage", () => {
    const env = delegationEnv({
      parentRunId: "run-1",
      repoRoot: "/tmp/project",
      depth: 0,
      maxSubRuns: 3,
      parentBudget: { kind: "finite", maxUsd: 2 },
    });
    const policy = readDelegationPolicy(env);
    expect(policy.parentRunId).toBe("run-1");
    expect(policy.repoRoot).toBe("/tmp/project");
    expect(policy.depth).toBe(0);
    expect(policy.maxSubRuns).toBe(3);
    expect(policy.parentBudget).toEqual({ kind: "finite", maxUsd: 2 });
    // Missing env => fail closed: depth 1 (refuse), finite(0) budget (refuse).
    const empty = readDelegationPolicy({});
    expect(empty.parentRunId).toBeNull();
    expect(empty.repoRoot).toBeNull();
    expect(empty.depth).toBe(1);
    expect(empty.maxSubRuns).toBe(DEFAULT_MAX_SUBRUNS);
    expect(empty.parentBudget).toEqual({ kind: "finite", maxUsd: 0 });
    // Garbage budget => fail closed.
    expect(readDelegationPolicy({ [DELEGATION_ENV.budget]: "not json" }).parentBudget).toEqual({
      kind: "finite",
      maxUsd: 0,
    });
  });
});

describe("delegation belt tool surface (D32)", () => {
  it("exposes EXACTLY the six scoped tools — no apply/decision/thread/settings", () => {
    const runner = vi.fn();
    const names = beltClaudexorTools(runner, unlimited)
      .map((t) => t.name)
      .sort();
    expect(runner).not.toHaveBeenCalled();
    expect(names).toEqual([
      "claudexor_ask",
      "claudexor_best_of",
      "claudexor_plan",
      "claudexor_run",
      "claudexor_run_result",
      "claudexor_run_status",
    ]);
  });

  it("a run tool starts an isolated sub-run with a forced-envelope, non-delegating, budget-bounded call", async () => {
    const calls: Record<string, unknown>[] = [];
    const runner: RunnerFn = async (params) => {
      calls.push(params as Record<string, unknown>);
      return { runId: "sub-1", status: "succeeded", summary: "done", spendUsd: 0.2 };
    };
    const ledger = newBeltLedger();
    const tools = beltClaudexorTools(
      runner,
      {
        parentRunId: "run-parent",
        repoRoot: "/tmp/project",
        depth: 0,
        maxSubRuns: 8,
        parentBudget: { kind: "finite", maxUsd: 1 },
      },
      ledger,
    );
    const run = tools.find((t) => t.name === "claudexor_run")!;
    const out = await run.handler({ prompt: "fix the bug" }, {});
    expect(String(typeof out === "string" ? out : out.text)).toContain("runId: sub-1");
    expect(calls).toHaveLength(1);
    // Forced: agent mode, no delegation re-entry, bounded budget = full headroom.
    expect(calls[0]).toMatchObject({
      mode: "agent",
      delegate: false,
      parentRunId: "run-parent",
      repoPath: "/tmp/project",
      delegatedFromRunId: "run-parent",
      prompt: "fix the bug",
      execution: { isolation: "envelope" },
      paidBudget: { kind: "finite", maxUsd: 1 },
    });
    // The belt committed the sub-run's real spend against the headroom.
    expect(ledger.started).toBe(1);
    expect(ledger.committedUsd).toBeCloseTo(0.2, 5);
  });

  it("reserves the drawn headroom BEFORE awaiting the run so a concurrent draw cannot over-commit", async () => {
    // A slow sub-run that stays in flight until we release it.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const runner: RunnerFn = async () => {
      started += 1;
      if (started === 1) await gate;
      return { runId: `sub-${started}`, status: "succeeded", spendUsd: 0.3 };
    };
    const ledger = newBeltLedger();
    const tools = beltClaudexorTools(
      runner,
      {
        parentRunId: "run-parent",
        repoRoot: "/tmp/project",
        depth: 0,
        maxSubRuns: 8,
        parentBudget: { kind: "finite", maxUsd: 1 },
      },
      ledger,
    );
    const run = tools.find((t) => t.name === "claudexor_run")!;
    // First sub-run starts and reserves the FULL $1 headroom before its await.
    const first = run.handler({ prompt: "a" }, {});
    expect(ledger.committedUsd).toBeCloseTo(1, 5); // reservation is visible immediately
    // A concurrent draw sees the reservation and is refused (no over-draw).
    await expect(run.handler({ prompt: "b" }, {})).rejects.toMatchObject({
      code: "delegation_policy_denied",
      message: expect.stringMatching(/no parent budget headroom/),
    });
    expect(started).toBe(1); // the second never reached the runner
    // Complete the first: the reservation reconciles DOWN to the real spend.
    release();
    await first;
    expect(ledger.committedUsd).toBeCloseTo(0.3, 5);
    // Now that headroom is freed, a fresh draw is granted again.
    const third = await run.handler({ prompt: "c" }, {});
    expect(String(typeof third === "string" ? third : third.text)).toContain("runId:");
  });

  it("releases the reservation when a sub-run throws (headroom is not stranded)", async () => {
    const ledger = newBeltLedger();
    let calls = 0;
    const runner: RunnerFn = async () => {
      calls += 1;
      if (calls === 1) throw new Error("sub-run blew up");
      return { runId: "sub-retry", status: "succeeded", spendUsd: 0 };
    };
    const tools = beltClaudexorTools(
      runner,
      {
        parentRunId: "run-parent",
        repoRoot: "/tmp/project",
        depth: 0,
        maxSubRuns: 1,
        parentBudget: { kind: "finite", maxUsd: 1 },
      },
      ledger,
    );
    const run = tools.find((t) => t.name === "claudexor_run")!;
    await expect(run.handler({ prompt: "a" }, {})).rejects.toThrow("blew up");
    // Neither headroom nor the started-child slot is stranded by a runner that
    // throws before it returns a child terminal.
    expect(ledger.committedUsd).toBeCloseTo(0, 5);
    expect(ledger.started).toBe(0);
    await expect(run.handler({ prompt: "retry" }, {})).resolves.toBeDefined();
    expect(ledger.started).toBe(1);
  });

  it("keeps the slot and commits the reservation when the runner throws AFTER a terminal", async () => {
    // The child reached a durable terminal, then a post-terminal projection
    // (e.g. a typed 500 on the detail read) made the runner throw with the
    // delegationChildTerminal evidence attached. The child really ran: its
    // count slot stays consumed and, with the settled spend unknowable, the
    // full reservation stays committed fail-closed — no over-cap slot, no
    // invisible spend.
    const ledger = newBeltLedger();
    const tools = beltClaudexorTools(
      async () => {
        throw Object.assign(new Error("run detail failed (HTTP 500)"), {
          delegationChildTerminal: { runId: "sub-1", status: "succeeded" },
        });
      },
      { ...unlimited, maxSubRuns: 1, parentBudget: { kind: "finite", maxUsd: 1 } },
      ledger,
    );
    const run = tools.find((tool) => tool.name === "claudexor_run")!;
    await expect(run.handler({ prompt: "x" }, {})).rejects.toThrow(/HTTP 500/);
    expect(ledger.started).toBe(1);
    expect(ledger.committedUsd).toBeCloseTo(1, 5);
    // Slot cap and headroom both reflect the consumed child: the next draw is refused.
    await expect(run.handler({ prompt: "y" }, {})).rejects.toMatchObject({
      code: "delegation_policy_denied",
    });
  });

  it("commits the reservation fail-closed when a terminal result carries no settled spend", async () => {
    // The post-terminal detail read degraded (detailProblem on the result), so
    // spendUsd is null: the belt must not read that as "spent $0" and widen the
    // next draw's headroom — the full reservation stays committed.
    const ledger = newBeltLedger();
    const tools = beltClaudexorTools(
      async () => ({
        runId: "sub-degraded",
        status: "succeeded",
        summary: "done",
        spendUsd: null,
        detailProblem: { code: "run_facts_invalid", message: "receipt invalid", retryable: false },
      }),
      { ...unlimited, parentBudget: { kind: "finite", maxUsd: 1 } },
      ledger,
    );
    const run = tools.find((tool) => tool.name === "claudexor_run")!;
    await expect(run.handler({ prompt: "x" }, {})).resolves.toBeDefined();
    expect(ledger.started).toBe(1);
    expect(ledger.committedUsd).toBeCloseTo(1, 5);
  });

  it.each([
    { controllableSpendUsd: 0, committed: 0 },
    { controllableSpendUsd: 0.25, committed: 0.25 },
    { controllableSpendUsd: null, committed: 1 },
  ])(
    "commits cap-governed spend $controllableSpendUsd when the child's total cash is unknown",
    async ({ controllableSpendUsd, committed }) => {
      // An included subscription without a debit receipt: total unknown, cap part known.
      const ledger = newBeltLedger();
      const tools = beltClaudexorTools(
        async () => ({
          runId: "sub-allowance",
          status: "succeeded",
          summary: "done",
          spendUsd: null,
          controllableSpendUsd,
        }),
        { ...unlimited, parentBudget: { kind: "finite", maxUsd: 1 } },
        ledger,
      );
      const run = tools.find((tool) => tool.name === "claudexor_run")!;
      await expect(run.handler({ prompt: "x" }, {})).resolves.toBeDefined();
      expect(ledger.committedUsd).toBeCloseTo(committed, 5);
      if (committed < 1) await expect(run.handler({ prompt: "y" }, {})).resolves.toBeDefined();
    },
  );

  it.each(["failed", "cancelled", "interrupted"] as const)(
    "reports a %s child as a typed belt failure after reconciling its spend",
    async (status) => {
      const ledger = newBeltLedger();
      const tools = beltClaudexorTools(
        async () => ({
          runId: `sub-${status}`,
          status,
          summary: `child ${status}`,
          spendUsd: 0.25,
        }),
        { ...unlimited, parentBudget: { kind: "finite", maxUsd: 1 } },
        ledger,
      );
      const run = tools.find((tool) => tool.name === "claudexor_run")!;
      await expect(run.handler({ prompt: "x" }, {})).rejects.toMatchObject({
        code: "delegation_child_terminal",
        message: expect.stringMatching(new RegExp(`sub-${status}.*${status}`)),
      });
      expect(ledger).toEqual({ started: 1, committedUsd: 0.25 });
    },
  );

  it.each([
    { limit: 2, started: 0, available: 2, cap: "2/2" },
    { limit: DEFAULT_MAX_SUBRUNS, started: 0, available: 8, cap: "8/8" },
    { limit: 8, started: 7, available: 1, cap: "8/8" },
    { limit: 8, started: 8, available: 0, cap: "8/8" },
    { limit: 8, started: 9, available: 0, cap: "9/8" },
  ])(
    "enforces the sub-run cap from $started of $limit used slots",
    async ({ limit, started, available, cap }) => {
      const runner = vi.fn<RunnerFn>(async () => ({
        runId: "sub-1",
        status: "succeeded",
        spendUsd: 0,
      }));
      const tools = beltClaudexorTools(
        runner,
        { ...unlimited, maxSubRuns: limit },
        { started, committedUsd: 0 },
      );
      const run = tools.find((t) => t.name === "claudexor_run")!;
      for (let i = 0; i < available; i++) {
        await run.handler({ prompt: `task ${i}` }, {});
        expect(runner.mock.calls[i]![0].paidBudget).toEqual({ kind: "unlimited" });
      }
      const blocked = run.handler({ prompt: "one too many" }, {});
      await expect(blocked).rejects.toMatchObject({
        code: "delegation_policy_denied",
        message: expect.stringContaining(`cap reached (${cap})`),
      });
      await expect(blocked).rejects.toThrow(/start a new parent run/);
      await expect(blocked).rejects.not.toThrow(/budget|raise/i);
      expect(runner).toHaveBeenCalledTimes(available);
    },
  );

  it.each([0, 1, 2])("allows Delegate Ask only at depth zero (depth %i)", async (depth) => {
    const runner = vi.fn(async () => ({ runId: "sub-1", status: "succeeded", spendUsd: 0 }));
    const ask = beltClaudexorTools(runner, { ...unlimited, depth }).find(
      (t) => t.name === "claudexor_ask",
    )!;
    const pending = ask.handler({ prompt: "q" }, {});
    if (depth === 0) {
      await pending;
      expect(runner).toHaveBeenCalledOnce();
      return;
    }
    await expect(pending).rejects.toMatchObject({
      code: "delegation_policy_denied",
      message: expect.stringMatching(/limited to depth 1.*may not itself delegate/),
    });
    expect(runner).not.toHaveBeenCalled();
  });

  it("refuses before enqueue when the engine did not bind an original project root", async () => {
    let runs = 0;
    const tools = beltClaudexorTools(
      async () => {
        runs += 1;
        return {};
      },
      { ...unlimited, repoRoot: null },
    );
    await expect(
      tools
        .find((tool) => tool.name === "claudexor_run")!
        .handler({ prompt: "must not enqueue" }, {}),
    ).rejects.toMatchObject({
      code: "delegation_policy_denied",
      message: expect.stringMatching(/project root/i),
    });
    expect(runs).toBe(0);
  });

  it("read tools pass through to the daemon recovery projections without policy gating", async () => {
    const failure = {
      phase: "execute",
      category: "auth",
      code: null,
      harnessId: "claude",
      attemptId: "a01",
      safeMessage: "Authentication expired",
      rawDetailRef: null,
      logRefs: [],
      eventRefs: [],
      runDir: "/tmp/sub-failed",
      nextActions: ["Log in again"],
    };
    const runner = vi.fn<RunnerFn>(async ({ runId }) =>
      runId === "sub-failed"
        ? { runId, status: "failed", summary: "delegated child failed", failure }
        : { runId, status: "running", summary: "in progress" },
    );
    const tools = beltClaudexorTools(runner, {
      parentRunId: "run-parent",
      repoRoot: "/tmp/project",
      depth: 1,
      maxSubRuns: 0,
      parentBudget: { kind: "finite", maxUsd: 0 },
    });
    const result = tools.find((t) => t.name === "claudexor_run_result")!;
    await tools.find((t) => t.name === "claudexor_run_status")!.handler({ runId: "sub-1" }, {});
    await result.handler({ runId: "sub-1" }, {});
    const failed = await result.handler({ runId: "sub-failed" }, {});
    expect(runner.mock.calls.map(([p]) => [p.mode, p.runId, p.delegatedFromRunId])).toEqual([
      ["__run_status", "sub-1", "run-parent"],
      ["__run_result", "sub-1", "run-parent"],
      ["__run_result", "sub-failed", "run-parent"],
    ]);
    expect(failed).toMatchObject({ text: expect.stringContaining("delegated child failed") });
    expect(typeof failed === "string" ? null : failed.structured?.["failure"]).toEqual(failure);
  });

  it("refuses unscoped status/result reads when the belt has no parent id", async () => {
    let calls = 0;
    const tools = beltClaudexorTools(
      async () => {
        calls += 1;
        return {};
      },
      {
        parentRunId: null,
        repoRoot: null,
        depth: 1,
        maxSubRuns: 8,
        parentBudget: { kind: "finite", maxUsd: 0 },
      },
    );
    for (const name of ["claudexor_run_status", "claudexor_run_result"]) {
      const out = await tools.find((tool) => tool.name === name)!.handler({ runId: "sub-1" }, {});
      expect(String(typeof out === "string" ? out : out.text)).toMatch(/missing.*unscoped read/);
    }
    expect(calls).toBe(0);
  });
});
