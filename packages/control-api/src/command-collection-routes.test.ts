import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandListQuery } from "@claudexor/schema";
import { publicCommandList } from "../../daemon/src/store/test-support/fixtures/legacy/daemon/command-list-projection.js";
import { publicJobRecord, type JobRecord } from "../../daemon/src/job-record.js";
import { DaemonControlApiServer, type DaemonControlApiOptions } from "./daemon-server.js";
import { chainIdleRunMutation } from "./thread-mutation.js";
import { resolveThreadRecoveryTurn } from "./thread-recovery.js";
import { readCommandIds, readThreadHeads } from "./command-reads.js";
import type { DaemonFacadeClient } from "./run-record.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })), 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)
const at = "2026-10-08T12:00:00.000Z";
function record(id: string, params: Record<string, unknown> = {}): JobRecord {
  return {
    id: `job-${id}`,
    runId: `run-${id}`,
    state: "succeeded",
    createdAt: at,
    params: { mode: "ask", prompt: "ordinary request", ...params },
  };
}
function fixture(poison = true) {
  const root = mkdtempSync(join(tmpdir(), "cx-collection-"));
  roots.push(root);
  const noise = Array.from({ length: 1600 }, (_, i) => ({
    ...record(`noise-${i}`, {
      prompt: "retained work ".repeat(1000),
      arbitrary: {
        get body() {
          if (poison) throw new Error("unrelated params traversed");
          return "opaque";
        },
      },
    }),
    createdAt: "2025-01-01T00:00:00.000Z",
  }));
  const source = record("source", {
    threadId: "thread",
    turnId: "turn",
    mode: "agent",
    scope: { kind: "project", root },
    tests: [],
  });
  source.runDir = join(root, "run");
  mkdirSync(join(source.runDir, "final"), { recursive: true });
  writeFileSync(join(source.runDir, "final", "patch.diff"), "");
  const child = record("child", { delegatedFromRunId: "run-source" });
  const predecessor = record("predecessor", { scope: { kind: "none" } });
  const rows = [source, child, predecessor, ...noise];
  const queries: CommandListQuery[] = [];
  const enqueued: unknown[] = [];
  const daemon: DaemonFacadeClient = {
    list: async (query) => {
      queries.push(query);
      return publicCommandList(rows, query);
    },
    status: async (id) => rows.find((r) => r.id === id)!,
    enqueue: async (params) => {
      enqueued.push(params);
      const next = {
        ...record("next", params as Record<string, unknown>),
        runDir: root,
        taskId: "task-next",
        state: "running" as const,
      };
      rows.push(next);
      return { id: next.id, state: next.state };
    },
    findAccepted: async () => null,
    fenceDelegationParent: async () => ({}),
    cancel: async (id) => {
      const r = rows.find((r) => r.id === id);
      if (r) r.state = "cancelled";
      return {};
    },
  };
  const thread = {
    id: "thread",
    mode: "agent",
    repo: { root },
    run_ids: ["run-source"],
    head_run_id: "run-source",
    created_at: at,
    updated_at: at,
  };
  const turns: Record<string, unknown>[] = [
    { id: "turn", thread_id: "thread", run_id: "run-source", created_at: at },
  ];
  const services: DaemonControlApiOptions["services"] = {
    listThreads: async () => ({ threads: [thread] }),
    threadDetail: async () => ({ thread, turns, sessions: [] }),
    createThreadTurn: async () => ({ id: "new-turn" }),
    purgeThread: async () => ({ ...thread, state: "purged" }),
    beginDelivery: async () => ({ id: "delivery-fixture", state: "running", reused: false }),
    completeDelivery: async () => {},
    failDelivery: async () => {},
  };
  return { rows, source, child, predecessor, queries, daemon, services, enqueued, turns };
}
async function withApi(
  f: ReturnType<typeof fixture>,
  run: (request: (path: string, body?: unknown) => Promise<Response>) => Promise<void>,
  terminalFilesPending?: (id: string) => boolean,
) {
  const token = randomUUID();
  const server = new DaemonControlApiServer({
    token,
    daemon: f.daemon,
    services: f.services,
    terminalFilesPending,
    pollMs: 5,
  });
  const { host, port } = await server.start();
  try {
    await run((path, body) =>
      fetch(`http://${host}:${port}/v2${path}`, {
        method: body === undefined ? "GET" : "POST",
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: {
          authorization: ["Bearer", token].join(" "),
          "X-Claudexor-Protocol-Major": "3",
          "Idempotency-Key": randomUUID(),
          "content-type": "application/json",
        },
      }),
    );
  } finally {
    await server.stop();
  }
}

describe("[INV-142:addressed-reads] collection routes with 1600 unrelated records", () => {
  it("pages, lists threads and hydrates turns including their Delegate children", async () => {
    const f = fixture();
    await withApi(f, async (request) => {
      for (const path of ["/runs?limit=2", "/threads", "/threads/thread"]) {
        const response = await request(path);
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          turns: Array<{ run: { delegatedChildRunIds: string[] } }>;
        };
        if (path === "/threads/thread")
          expect(body.turns[0].run.delegatedChildRunIds).toEqual(["run-child"]);
      }
    });
    expect(f.queries).toEqual([
      { page: { limit: 2, cursor: null, state: null } },
      { ids: ["run-source"] },
      { threadId: "thread" },
    ]);
  });

  it("continues a terminal run and cancels the complete descendant graph", async () => {
    const f = fixture();
    f.source.state = f.child.state = "running";
    const grandchild = record("grandchild", { delegatedFromRunId: "run-child" });
    grandchild.state = "running";
    f.rows.push(grandchild);
    await withApi(f, async (request) => {
      expect(
        (await request("/runs", { continueFrom: "run-predecessor", prompt: "continue" })).status,
      ).toBe(200);
      expect(
        (await request("/runs/run-source/control", { control: { kind: "cancel" } })).status,
      ).toBe(200);
    });
    expect([f.source.state, f.child.state, grandchild.state]).toEqual([
      "cancelled",
      "cancelled",
      "cancelled",
    ]);
    expect(f.queries).toContainEqual({ continuationChainOf: "run-predecessor" });
    expect(f.queries).toContainEqual({ delegatedDescendantsOf: "run-source" });
    expect(f.enqueued).toMatchObject([{ continueFrom: "run-predecessor", prompt: "continue" }]);
  });

  it.each([
    "taken",
    "discard",
    "accept_clean_patch",
    "revert_run",
    "accept_risk",
    "override_needs_human",
    "rerun_with_feedback",
  ])("blocks %s before a recovery result is published", async (action) => {
    const f = fixture();
    f.source.state = "interrupted";
    f.source.errorCode = "terminal_recovery_required";
    f.source.error = "ENOSPC";
    writeFileSync(
      join(f.source.runDir!, "final/work_product.yaml"),
      "id: wp-1\nkind: patch\nsource_task_id: task-1\nmeta:\n  result_kind: patch\n  apply_state: not_applied\n",
    );
    await withApi(f, async (request) => {
      const response = await request("/runs/run-source/decision", {
        action,
        ...(action === "taken" ? { reason: "captured_result" } : {}),
      });
      expect(await response.json()).toMatchObject({ code: f.source.errorCode });
      expect(response.status).toBe(409);
    });
    expect(existsSync(join(f.source.runDir!, "final/delivery_state.yaml"))).toBe(false);
  });

  it("rechecks publication before the Stop audit after a family fence", async () => {
    const f = fixture();
    f.source.state = "running";
    let pending = false;
    f.daemon.fenceDelegationParent = async () => {
      pending = true;
    };
    await withApi(
      f,
      async (request) => {
        const response = await request("/runs/run-source/control", { control: { kind: "cancel" } });
        expect(response.status).toBe(409);
      },
      (id) => pending && id === f.source.id,
    );
    const lines = readFileSync(join(f.source.runDir!, "events.jsonl"), "utf8").trim().split("\n");
    expect(lines.map((line) => JSON.parse(line).type)).toEqual(["control.requested"]);
  });

  it.each(["confirmed", "unconfirmed"])(
    "still cancels the fenced family when a child publication check throws (drain %s)",
    async (drain) => {
      const f = fixture();
      f.source.state = f.child.state = "running";
      const grandchild = record("grandchild", { delegatedFromRunId: f.child.runId });
      grandchild.state = "running";
      f.rows.push(grandchild);
      const order: string[] = [];
      f.daemon.fenceDelegationParent = async () => {
        order.push("fence");
      };
      const cancel = f.daemon.cancel;
      f.daemon.cancel = async (id) => {
        order.push(id);
        return cancel(id);
      };
      if (drain === "unconfirmed")
        f.daemon.status = async () => {
          throw new Error("child status unavailable");
        };
      await withApi(
        f,
        async (request) => {
          const response = await request("/runs/run-source/control", {
            control: { kind: "cancel" },
          });
          expect.soft(order).toEqual(["fence", grandchild.id, f.child.id, f.source.id]);
          expect.soft(response.status).toBe(503);
          expect(await response.json()).toMatchObject({
            code:
              drain === "confirmed"
                ? "terminal_publication_incomplete"
                : "delegation_cancel_incomplete",
            retryable: false,
            context: {
              publicationReason: "check_failed",
              publicationCode: "terminal_publication_incomplete",
              cascadeRunIds: [f.child.runId, grandchild.runId],
            },
          });
        },
        (id) => {
          if (id === f.child.id) throw new Error("child publication check unavailable");
          return false;
        },
      );
    },
  );

  it("reports a child publication check failure and a parent publication timeout together", async () => {
    const f = fixture();
    f.source.state = f.child.state = "running";
    f.daemon.waitForJob = vi.fn(async () => {
      vi.advanceTimersByTime(10_001);
    });
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      await withApi(
        f,
        async (request) => {
          const response = await request("/runs/run-source/control", {
            control: { kind: "cancel" },
          });
          expect(f.daemon.waitForJob).toHaveBeenCalledWith(f.source.id);
          expect(response.status).toBe(503);
          expect(await response.json()).toMatchObject({
            code: "terminal_publication_incomplete",
            retryable: false,
            context: {
              publicationReason: "check_failed",
              publicationJoinReason: "timeout",
              cascadeRunIds: [f.child.runId],
            },
          });
        },
        (id) => {
          if (id === f.child.id) throw new Error("child publication check unavailable");
          return id === f.source.id && f.child.state === "cancelled";
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, 10_000])(
    "keeps a child's confirmed finish before signalling even when parent cancellation takes %i ms",
    async (elapsed) => {
      const f = fixture();
      f.source.state = f.child.state = "running";
      const list = f.daemon.list;
      f.daemon.list = async (query) => {
        const snapshot = await list(query);
        if ("delegatedDescendantsOf" in query) f.child.state = "succeeded";
        return snapshot;
      };
      f.daemon.status = vi.fn(f.daemon.status);
      const cancelled: string[] = [];
      f.daemon.cancel = async (id) => {
        cancelled.push(id);
        if (id === f.source.id) vi.advanceTimersByTime(elapsed);
      };
      vi.useFakeTimers({ toFake: ["performance"] });
      try {
        await withApi(f, async (request) => {
          const response = await request("/runs/run-source/control", {
            control: { kind: "cancel" },
          });
          expect(cancelled).toEqual([f.source.id]);
          expect(f.queries.filter((q) => "ids" in q && q.ids.includes(f.child.id))).toHaveLength(1);
          expect(f.daemon.status).not.toHaveBeenCalled();
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({ accepted: true, cascadeRunIds: [] });
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["status", "publication check"])(
    "audits both Stop failures when the hold and child %s fail",
    async (failure) => {
      const f = fixture();
      f.source.state = f.child.state = "running";
      // Without a fence the parent is signalled before the child snapshot.
      delete f.daemon.fenceDelegationParent;
      f.daemon.cancel = async (id) => {
        if (id === f.source.id)
          throw Object.assign(new Error("cannot save hold"), { code: "next_message_hold_failed" });
      };
      f.daemon.status = async () => {
        throw new Error("child status unavailable");
      };
      await withApi(
        f,
        async (request) => {
          const response = await request("/runs/run-source/control", {
            control: { kind: "cancel" },
          });
          expect(response.ok).toBe(false);
          if (failure === "status") {
            expect(response.status).toBe(503);
            expect(await response.json()).toMatchObject({
              code: "delegation_cancel_incomplete",
              retryable: false,
              context: { holdCode: "next_message_hold_failed" },
            });
          }
        },
        (id) => {
          if (failure === "publication check" && id === f.child.id)
            throw new Error("child publication check unavailable");
          return false;
        },
      );
      const events = readFileSync(join(f.source.runDir!, "events.jsonl"), "utf8")
        .trim()
        .split("\n");
      const rejected = JSON.parse(events.at(-1)!);
      expect(rejected.type).toBe("control.rejected");
      expect(rejected.payload.reason).toContain(`child ${failure} unavailable`);
      expect(rejected.payload.reason).toContain("cannot save hold");
    },
  );

  it("rechecks Stop after the family snapshot", async () => {
    const f = fixture();
    f.source.state = "running";
    f.daemon.fenceDelegationParent = async () => {
      f.source.state = "succeeded";
    };
    await withApi(f, async (request) => {
      const response = await request("/runs/run-source/control", { control: { kind: "cancel" } });
      expect(response.status).toBe(409);
      expect(f.source.state).toBe("succeeded");
    });
  });

  it.each(["none", "held", "dispatched", "unsaved"])(
    "reports only sent child cancels when the parent finishes during Stop (draft %s)",
    async (draft) => {
      const f = fixture();
      f.source.state = f.child.state = "running";
      f.rows.push({ ...record("second", { delegatedFromRunId: "run-source" }), state: "running" });
      const sent: string[] = [];
      f.daemon.cancel = async (id) => {
        const row = f.rows.find((r) => r.id === id)!;
        sent.push(row.runId!);
        row.state = "cancelled";
      };
      f.daemon.deferredMessageStop = async () => {
        if (draft === "unsaved")
          throw Object.assign(new Error("could not save hold"), {
            code: "next_message_hold_failed",
          });
        if (draft === "none") return { held: false, draft: null };
        const held = draft === "held";
        return {
          held,
          draft: {
            draftId: "draft",
            revision: 1,
            state: held ? "held" : "dispatched",
            predecessorJobId: f.source.id,
            predecessorRunId: "run-source",
            predecessorResult: "/runs/run-source",
            hold: held ? { code: "stop_requested" } : null,
            dispatchedRevision: held ? null : 1,
            successorJobId: held ? null : "job-next",
            successorRunId: null,
          },
        };
      };
      await withApi(
        f,
        async (request) => {
          const response = await request("/runs/run-source/control", {
            control: { kind: "cancel" },
          });
          expect(sent).toHaveLength(1);
          expect(sent[0]).not.toBe("run-source");
          const body = await response.json();
          if (draft === "unsaved") {
            expect(response.status).toBe(503);
            expect(body).toMatchObject({
              code: "next_message_hold_failed",
              message: expect.stringContaining("publishing its result"),
              context: { cascadeRunIds: sent },
            });
            return;
          }
          expect(response.status).toBe(200);
          expect(body).toMatchObject({
            accepted: true,
            status: "applied",
            cascadeRunIds: sent,
            message: expect.stringContaining("publishing its result"),
          });
          if (draft !== "none") expect(body).toMatchObject({ deferredMessage: { state: draft } });
        },
        // After the first child is signalled both the sibling and parent start publishing.
        () => sent.length > 0,
      );
    },
  );

  it("validates the apply body before refusing unpublished results", async () => {
    const f = fixture();
    f.source.state = "running";
    await withApi(f, async (request) => {
      for (const path of ["/runs/run-source/apply", "/runs/run-source/apply/check"]) {
        const response = await request(path, { paths: false });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: "invalid_request" });
      }
    });
  });

  it("addresses an empty thread apply and purges only an idle thread", async () => {
    const f = fixture();
    const applies: unknown[] = [];
    f.services.applyThread = async (id, options) => {
      applies.push({ id, options });
      return { status: "empty", applied: false };
    };
    await withApi(f, async (request) => {
      f.source.state = "running";
      expect((await request("/threads/thread/purge", {})).status).toBe(409);
      for (const path of ["/runs/run-source/apply", "/threads/thread/apply"]) {
        expect((await request(path, {})).status).toBe(409);
      }
      f.source.state = "interrupted";
      f.source.errorCode = "terminal_recovery_required";
      f.source.error = "Publication failed";
      f.source.errorContext = { runId: "run-source", lifecycle: "succeeded" };
      const detail = await request("/runs/run-source");
      expect(detail.status).toBe(503);
      expect(await detail.json()).toMatchObject({
        code: f.source.errorCode,
        context: f.source.errorContext,
      });
      for (const path of [
        "/runs/run-source/apply",
        "/threads/thread/apply",
        "/runs/run-source/retry",
      ]) {
        const response = await request(path, {});
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code: f.source.errorCode });
      }
      delete f.source.errorCode;
      delete f.source.error;
      delete f.source.errorContext;
      expect(applies).toEqual([]);
      f.source.state = "succeeded";
      const result = await request("/threads/thread/apply", { mode: "apply" });
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({ status: "empty", applied: false });
      expect((await request("/threads/thread/purge", {})).status).toBe(200);
    });
    expect(applies).toMatchObject([{ id: "thread", options: { mode: "apply" } }]);
    expect(f.queries).toContainEqual({ threadId: "thread", activeOnly: true });
    expect(f.queries).toContainEqual({ activeOnly: true });
    expect(f.queries).toContainEqual({ ids: ["run-source"] });
  });

  it("retries a refused turn with its complete prompt and instructions", async () => {
    const f = fixture();
    const params = {
      mode: "ask",
      prompt: "full retry text ".repeat(1000),
      instructions: "full instructions ".repeat(1000),
      threadId: "thread",
      turnId: "turn",
    };
    f.source.params = params;
    f.source.runId = undefined;
    f.source.state = "failed";
    f.turns[0]!.run_id = null;
    f.turns[0]!.enqueue_error = { message: "temporary", retryable: true, failed_at: at };
    await withApi(f, async (request) =>
      expect((await request("/threads/thread/turns/turn/retry", {})).status).toBe(200),
    );
    expect(f.enqueued).toEqual([params]);
    expect(f.queries).toContainEqual({ turnId: "turn" });
  });

  it("fences run mutations and recovery on addressed active thread jobs", async () => {
    const f = fixture();
    for (const recovery of [false, true]) {
      const work = () =>
        recovery
          ? resolveThreadRecoveryTurn(
              f.daemon,
              {
                createThreadTurn: async () => ({ id: "new-turn" }),
                findThreadTurnByIdempotency: async () => null,
              },
              f.source,
              "thread",
              "recover",
              {},
              { key: "recovery", client: "test", request: {} },
            )
          : chainIdleRunMutation(new Map(), f.daemon, f.source, async () => ({ id: "mutated" }));
      f.source.state = "running";
      await expect(work()).rejects.toMatchObject({ code: "thread_busy" });
      f.source.state = "succeeded";
      await expect(work()).resolves.toHaveProperty("id");
    }
    expect(f.queries).toEqual(Array(4).fill({ threadId: "thread", activeOnly: true }));
  });

  it("keeps HTTP run-list bytes equal to the legacy full public-record fixture", async () => {
    const f = fixture(false);
    f.source.params = {
      ...(f.source.params as object),
      prompt: "preview ".repeat(100),
      routingGoal: "quality",
      access: "workspace_write",
      harnesses: ["fake-success"],
      primaryHarness: "fake-success",
      model: "fixture-model",
      n: 2,
      review: true,
      reviewerPanel: [{ harness: "fake-success" }],
      paidBudget: { kind: "unlimited" },
      protectedPathApprovals: [],
      untilClean: true,
    };
    let legacy = "";
    const addressed = f.daemon.list;
    f.daemon.list = async () => f.rows.map(publicJobRecord);
    await withApi(f, async (request) => {
      legacy = await (await request("/runs?limit=3")).text();
    });
    f.daemon.list = addressed;
    await withApi(f, async (request) =>
      expect(await (await request("/runs?limit=3")).text()).toBe(legacy),
    );
    expect(JSON.parse(legacy).runs).toHaveLength(3);
  });

  it("batches ids without imposing a lifetime cap and skips an empty collection", async () => {
    const f = fixture();
    expect(await readCommandIds(f.daemon, [])).toEqual([]);
    expect(await readThreadHeads(f.daemon, [])).toEqual([]);
    expect(f.queries).toHaveLength(0);
    const ids = Array.from({ length: 2001 }, (_, i) => `thread-${i}`);
    ids[999] = "run-source";
    ids[1000] = "run-child";
    ids[2000] = "run-predecessor";
    const threads = ids.map((head_run_id) => ({ head_run_id }));
    const expected = ["run-source", "run-child", "run-predecessor"];
    const batches = [
      { ids: ids.slice(0, 1000) },
      { ids: ids.slice(1000, 2000) },
      { ids: ids.slice(2000) },
    ];
    expect((await readThreadHeads(f.daemon, threads)).map((r) => r.runId)).toEqual(expected);
    expect((await readCommandIds(f.daemon, ids)).map((r) => r.runId)).toEqual(expected);
    expect(f.queries).toEqual([...batches, ...batches]);
  });
});
