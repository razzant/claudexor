import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION, Thread, type CredentialProfile } from "@claudexor/schema";
import { expect, it, vi } from "vitest";
import { createAccountEvidence } from "@claudexor/daemon";
import { createDaemonAgentRunner } from "./daemon-agent-runner.js";

const startHarness = vi.hoisted(() => vi.fn().mockResolvedValue({ lifecycle: "succeeded" }));
vi.mock("@claudexor/workspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@claudexor/workspace")>()),
  probeGitCapability: async () => ({ status: "available" }),
}));
const registry = vi.hoisted(() => ({ rows: [] as CredentialProfile[], unavailable: false }));
vi.mock("@claudexor/config", async (importOriginal) => {
  const original = await importOriginal<typeof import("@claudexor/config")>();
  return {
    ...original,
    loadConfig: (root: string) => {
      if (registry.unavailable) throw new Error("fixture: registry unavailable");
      const config = original.loadConfig(root);
      return { ...config, global: { ...config.global, credential_profiles: registry.rows } };
    },
  };
});
vi.mock("./run-orchestrator.js", () => ({
  buildRunOrchestrator: () => ({ run: startHarness }),
}));

it.each(["agent", "ask", "plan"] as const)(
  "%s retries the recorded delegated root while preserving upstream continuation",
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), "cx-runner-delegated-"));
    const repoRoot = join(root, "author");
    const workspaceRoot = join(root, "caller-copy");
    const runDir = join(root, "prior");
    mkdirSync(repoRoot);
    mkdirSync(runDir);
    const thread = Thread.parse({
      schema_version: SCHEMA_VERSION,
      id: "th-del",
      created_at: "2026-10-08T00:00:00.000Z",
      updated_at: "2026-10-08T00:00:00.000Z",
      repo: { root: repoRoot, base_ref: "HEAD" },
      mode,
      workspace: { mode: "delegated", workspace_root: workspaceRoot },
      credential_profile_id: "account-a",
    });
    const recordSession = vi.fn();
    const rejectSession = vi.fn();
    const accounts = createAccountEvidence();
    const account: CredentialProfile = {
      harness_id: "agy",
      profile_id: "account-a",
      display_name: "Work",
      credential_kind: "config_dir_login",
      isolation_locator: join(root, "fake"),
      secret_ref: null,
      enabled: true,
      created_at: "2026-10-08T00:00:00.000Z",
    };
    registry.rows = [account, { ...account, profile_id: "rotated" }];
    const runner = createDaemonAgentRunner({
      commands: {
        select: () => [],
        getByRunId: (id) =>
          id === "prior"
            ? {
                id: "job-prior",
                createdAt: "2026-10-08T00:00:00.000Z",
                runId: "prior",
                runDir,
                state: "cancelled",
                params: { prompt: "original work", scope: { kind: "project", root: repoRoot } },
              }
            : undefined,
      },
      threads: {
        assertKnownIds: () => ({ threadId: thread.id, turnId: "turn-next" }),
        getThread: () => thread,
        getTurn: () => ({ created_at: "2026-10-08T00:01:00.000Z", attachments: [] }),
        turnsFor: () => [],
        laneCheckpointsForThread: () => [],
        resumeMap: () => ({}),
        recordSession,
        rejectSession,
      } as never,
      delegationBudgetAuthority: {} as never,
      quotaStore: () => ({}) as never,
      accounts,
      interactions: {} as never,
      liveInputs: {} as never,
      resources: () => ({ resolve: () => [] }) as never,
      bus: {} as never,
    });
    const request = {
      mode,
      prompt: "continue the check",
      scope: { kind: "project", root: repoRoot },
      threadId: thread.id,
      turnId: "turn-next",
      continueFrom: "prior",
      harnesses: ["fake-success"],
      execution: {
        isolation: mode === "agent" ? "live" : "envelope",
        delegated: true,
        workspaceRoot,
      },
    };
    const ctx = {
      jobId: "successor",
      signal: new AbortController().signal,
      onRunStart: () => {},
    };
    startHarness.mockClear();
    try {
      await expect(runner(request, ctx)).rejects.toMatchObject({
        code: "delegated_workspace_unavailable",
        status: 409,
        retryable: true,
      });
      expect(startHarness).not.toHaveBeenCalled();

      mkdirSync(workspaceRoot);
      await expect(runner(request, ctx)).resolves.toMatchObject({ lifecycle: "succeeded" });
      expect(startHarness).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          threadId: thread.id,
          repoRoot,
          executionRoot: workspaceRoot,
          delegated: true,
          inPlace: true,
          credentialProfileId: "account-a",
          continuation: expect.objectContaining({
            adopt: null,
            from: expect.objectContaining({ runId: "prior", runDir, workOrder: "original work" }),
          }),
        }),
      );
      // Only a session that gave the final answer is recorded at this turn (INV-137).
      const { onSessionObserved, onSessionAnswered, onSessionRejected } =
        startHarness.mock.calls[0]![0];
      const session = ["agy", "sid", "model", "account-a", "/folder"] as const;
      expect(onSessionObserved(...session)).toBe(true);
      expect(onSessionAnswered(...session)).toBe(true);
      expect(recordSession.mock.calls).toEqual(
        [null, "turn-next"].map((answered) => [
          ...[thread.id, "agy", "sid", "model", "account-a"],
          ...[answered, "/folder"],
        ]),
      );
      onSessionRejected("agy", "account-a", "sid");
      expect(rejectSession).toHaveBeenCalledExactlyOnceWith(thread.id, "agy", "account-a", "sid");
      recordSession.mockClear();
      const lateWinner = () => {
        expect(onSessionObserved(...session)).toBe(false);
        expect(onSessionAnswered(...session)).toBe(false);
        onSessionRejected("agy", "account-a", "sid");
      };
      // The first observation may be deferred until the winner is known.
      registry.unavailable = true;
      try {
        lateWinner();
      } finally {
        registry.unavailable = false;
      }
      registry.rows = [];
      lateWinner();
      registry.rows = [{ ...account, created_at: "2026-10-09T00:00:00.000Z" }];
      lateWinner();
      // Even identical re-registration in the same clock tick ends the old binding.
      accounts.credentials.clearSubject("agy", "account-a");
      registry.rows = [account, { ...account, profile_id: "rotated", enabled: false }];
      lateWinner();
      expect(recordSession).not.toHaveBeenCalled();
      expect(rejectSession).toHaveBeenCalledTimes(1);
      // A sibling's Enabled toggle keeps the same effective binding.
      accounts.credentials.clearSubject("agy", "rotated", true);
      expect(onSessionAnswered("agy", "rotated-sid", null, "rotated")).toBe(true);
      expect(recordSession).toHaveBeenCalledExactlyOnceWith(
        thread.id,
        "agy",
        "rotated-sid",
        null,
        "rotated",
        "turn-next",
        undefined,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
