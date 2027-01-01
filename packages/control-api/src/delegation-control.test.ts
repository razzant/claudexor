import { describe, expect, it, vi } from "vitest";
import { handleRunControlRoute } from "./run-control-routes.js";
import { cancelDelegationFamily } from "./delegation-control.js";

const parent = { id: "job-parent", runId: "run-parent", state: "running" };
const child = { id: "job-child", runId: "run-child", state: "running" };

it("holds the draft before joining both publishers and answers only after both finish", async () => {
  const order: string[] = [];
  const releases = new Map<string, () => void>();
  let publishing = false;
  const daemon = {
    enqueue: async () => parent,
    list: async () => [parent],
    status: async () => child,
    fenceDelegationParent: async () => {
      publishing = true;
    },
    cancel: async () => {
      throw new Error("already publishing");
    },
    deferredMessageStop: async () => {
      order.push("hold");
      return { held: false, draft: null };
    },
    waitForJob: (id: string) =>
      new Promise<void>((resolve) => {
        order.push(id);
        releases.set(id, resolve);
      }),
  };
  const stop = handleRunControlRoute(
    {
      daemon,
      terminalFilesPending: () => publishing,
      findRun: async () => parent,
      delegatedDescendants: async () => [child],
      readBody: async () => ({ control: { kind: "cancel" } }),
      json: (_res, status) => order.push(String(status)),
      requestError: (_res, error) => {
        throw error;
      },
    },
    "POST",
    "/runs/run-parent/control",
    {} as never,
    {} as never,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(order[0]).toBe("hold");
  expect(order.slice(1).sort()).toEqual([child.id, parent.id]);
  releases.get(child.id)!();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(order).not.toContain("409");
  releases.get(parent.id)!();
  await stop;
  expect(order.at(-1)).toBe("409");
});

describe("Stop publication budget", () => {
  const draft = {
    draftId: "draft",
    revision: 1,
    state: "held",
    predecessorJobId: parent.id,
    predecessorRunId: parent.runId,
    predecessorResult: "/result",
    hold: { code: "stop_requested" },
    dispatchedRevision: null,
    successorJobId: null,
    successorRunId: null,
  };

  function request(fault: "timeout" | "cascade" | "drain" | "recheck" | "join") {
    const publisher = { ...child, id: "writing", runId: "run-writing" };
    const answer = vi.fn();
    let checkFailed = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const waitForJob = vi.fn(() => {
      if (fault === "join") throw new Error("cannot join");
      return gate;
    });
    const stop = handleRunControlRoute(
      {
        daemon: {
          enqueue: async () => parent,
          list: async () => [parent, child],
          fenceDelegationParent: async () => {},
          cancel: async (id) => {
            if (id !== parent.id) return;
            if (fault === "timeout" || fault === "join")
              return { deferredMessageStop: { held: true, draft } };
            throw Object.assign(new Error("hold lost"), { code: "next_message_hold_failed" });
          },
          status: async () => {
            if (fault === "drain") return child;
            if (fault === "recheck") checkFailed = true;
            if (fault === "recheck" || fault === "cascade") throw new Error("lost child status");
            return { ...child, state: "cancelled" };
          },
          waitForJob,
        },
        terminalFilesPending: (id) => {
          if (checkFailed && id === parent.id) throw new Error("SQL recheck failed");
          return id === publisher.id;
        },
        findRun: async () => parent,
        pollMs: 5000,
        delegatedDescendants: async () => [child, publisher],
        readBody: async () => ({ control: { kind: "cancel" } }),
        json: (_res, status, body) => answer(status, body),
        requestError: (_res, error) => {
          throw error;
        },
      },
      "POST",
      "/runs/run-parent/control",
      {} as never,
      {} as never,
    ).catch((error) => answer("threw", error));
    return { answer, stop, release, waitForJob };
  }

  it.each(["timeout", "cascade"] as const)(
    "keeps the draft and cascade facts on %s within one deadline",
    async (fault) => {
      vi.useFakeTimers({ toFake: ["performance", "Date", "setTimeout", "clearTimeout"] });
      const f = request(fault);
      try {
        // Time spent reading the request leaves only 2.5 seconds for joining.
        vi.advanceTimersByTime(7500);
        await vi.advanceTimersByTimeAsync(2499);
        expect(f.waitForJob).toHaveBeenCalledOnce();
        expect(f.answer).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.answer).toHaveBeenCalledWith(
          503,
          expect.objectContaining({
            code:
              fault === "cascade"
                ? "delegation_cancel_incomplete"
                : "terminal_publication_incomplete",
            retryable: false,
            context: expect.objectContaining({
              publicationReason: "timeout",
              cascadeRunIds: [child.runId],
              ...(fault === "cascade"
                ? { holdCode: "next_message_hold_failed" }
                : { held: true, deferredMessage: draft }),
            }),
          }),
        );
        if (fault === "cascade")
          expect(f.answer.mock.calls[0]![1].error).toContain("lost child status");
      } finally {
        f.release();
        await f.stop;
        vi.useRealTimers();
      }
      expect(f.answer).toHaveBeenCalledOnce();
    },
  );

  it("starts no publisher wait after the child has consumed the remaining budget", async () => {
    vi.useFakeTimers({ toFake: ["performance", "Date", "setTimeout", "clearTimeout"] });
    const f = request("drain");
    try {
      vi.advanceTimersByTime(9000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.answer).toHaveBeenCalledWith(
        503,
        expect.objectContaining({
          code: "delegation_cancel_incomplete",
          error: expect.stringContaining("terminal drain timed out"),
          context: expect.objectContaining({
            cascadeRunIds: [child.runId],
            holdCode: "next_message_hold_failed",
            publicationReason: "timeout",
          }),
        }),
      );
      expect(f.waitForJob).not.toHaveBeenCalled();
    } finally {
      f.release();
      await vi.runAllTimersAsync();
      await f.stop;
      vi.useRealTimers();
    }
  });

  it("still joins an observed child after a failed parent recheck and reports both Stop failures", async () => {
    const f = request("recheck");
    await new Promise<void>((resolve) => setImmediate(resolve));
    f.release();
    await f.stop;
    expect(f.waitForJob).toHaveBeenCalledWith("writing");
    expect(f.answer).toHaveBeenCalledWith(
      503,
      expect.objectContaining({
        code: "delegation_cancel_incomplete",
        error: expect.stringContaining("lost child status"),
        context: expect.objectContaining({
          publicationReason: "check_failed",
          holdCode: "next_message_hold_failed",
          cascadeRunIds: [child.runId],
        }),
      }),
    );
  });

  it("returns a typed incomplete Stop when the join itself fails", async () => {
    const f = request("join");
    await f.stop;
    expect(f.answer).toHaveBeenCalledWith(
      503,
      expect.objectContaining({
        code: "terminal_publication_incomplete",
        context: expect.objectContaining({
          publicationReason: "join_failed",
          held: true,
          deferredMessage: draft,
        }),
      }),
    );
  });
});

it("reads the current run after a slow Stop body outlives publication", async () => {
  let current = parent;
  let publishing = true;
  let status: number | undefined;
  const signals: string[] = [];
  await handleRunControlRoute(
    {
      daemon: {
        enqueue: async () => parent,
        list: async () => [current],
        cancel: async (id) => {
          signals.push(id);
        },
        status: async () => current,
        fenceDelegationParent: async () => {
          signals.push("fence");
        },
      },
      findRun: async () => current,
      terminalFilesPending: () => publishing,
      readBody: async () => {
        current = { ...parent, state: "succeeded" };
        publishing = false;
        return { control: { kind: "cancel" } };
      },
      delegatedDescendants: async () => [],
      json: (_res, code) => {
        status = code;
      },
      requestError: (_res, error) => {
        throw error;
      },
    },
    "POST",
    "/runs/run-parent/control",
    {} as never,
    {} as never,
  );
  expect(status).toBe(409);
  expect(signals).toEqual([]);
});

describe("cancelDelegationFamily", () => {
  it("sends every cancel but starts no more polls after the first child uses ten seconds", async () => {
    const children = ["a", "b", "c"].map((id) => ({ id, state: "running" }));
    const cancelled: string[] = [];
    const polled: string[] = [];
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      await expect(
        cancelDelegationFamily({
          parent,
          descendantsAfterFence: async () => children,
          daemon: {
            async fenceDelegationParent() {},
            async cancel(id) {
              cancelled.push(id);
            },
            async status(id) {
              polled.push(id);
              if (polled.length === 1) vi.advanceTimersByTime(10_000);
              return { id, state: "running" };
            },
          },
        }),
      ).rejects.toMatchObject({
        code: "delegation_cancel_incomplete",
        status: 503,
        message: expect.stringContaining("terminal drain timed out"),
      });
      expect(cancelled).toEqual(["c", "b", "a", parent.id]);
      expect(polled).toEqual(["c"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["snapshot", "drain"])(
    "does not wait on a child publishing its files at %s",
    async (phase) => {
      const cancelled: string[] = [];
      let publishing = phase === "snapshot";
      const daemon = {
        async fenceDelegationParent() {},
        terminalFilesPending: (id: string) => id === child.id && publishing,
        async cancel(id: string) {
          cancelled.push(id);
        },
        status: vi.fn(async () => {
          publishing = true;
          return child;
        }),
      };
      const result = await cancelDelegationFamily({
        daemon,
        parent,
        descendantsAfterFence: async () => [child],
        timeoutMs: phase === "snapshot" ? 0 : undefined,
      });
      expect(daemon.status).toHaveBeenCalledTimes(phase === "snapshot" ? 0 : 1);
      expect(cancelled).toEqual(phase === "snapshot" ? [parent.id] : [child.id, parent.id]);
      expect(result.descendants).toEqual(phase === "snapshot" ? [] : [child]);
    },
  );

  it("fences before the child snapshot, cancels descendants, then drains them", async () => {
    const order: string[] = [];
    let polls = 0;
    const result = await cancelDelegationFamily({
      daemon: {
        async fenceDelegationParent() {
          order.push("fence");
        },
        async cancel(id) {
          order.push(`cancel:${id}`);
        },
        async status(id) {
          order.push(`status:${id}`);
          return { ...child, state: ++polls === 1 ? "running" : "cancelled" };
        },
      },
      parent,
      pollMs: 1,
      descendantsAfterFence: async () => {
        order.push("snapshot");
        return [child];
      },
    });
    expect(result.descendants).toEqual([expect.objectContaining({ id: "job-child" })]);
    expect(order).toEqual([
      "fence",
      "snapshot",
      "cancel:job-child",
      "cancel:job-parent",
      "status:job-child",
      "status:job-child",
    ]);
  });

  it("cancels the parent before snapshot when the dedicated fence is unavailable", async () => {
    const order: string[] = [];
    const result = await cancelDelegationFamily({
      daemon: {
        async cancel(id) {
          order.push(`cancel:${id}`);
        },
        async status() {
          return { ...child, state: "cancelled" };
        },
      },
      parent,
      descendantsAfterFence: async () => {
        order.push("snapshot");
        return [];
      },
    });
    expect(result.descendants).toEqual([]);
    expect(order).toEqual(["cancel:job-parent", "snapshot"]);
  });

  it("still signals the parent and reports a typed incomplete result when snapshot or child cancel fails", async () => {
    const cancelled: string[] = [];
    await expect(
      cancelDelegationFamily({
        daemon: {
          async fenceDelegationParent() {},
          async cancel(id) {
            cancelled.push(id);
            if (id === child.id) throw new Error("child abort failed");
          },
          async status() {
            return { ...child, state: "cancelled" };
          },
        },
        parent,
        descendantsAfterFence: async () => [child],
      }),
    ).rejects.toMatchObject({ code: "delegation_cancel_incomplete", status: 503 });
    expect(cancelled).toEqual(["job-child", "job-parent"]);

    cancelled.length = 0;
    await expect(
      cancelDelegationFamily({
        daemon: {
          async fenceDelegationParent() {},
          async cancel(id) {
            cancelled.push(id);
          },
          async status() {
            throw new Error("unreachable");
          },
        },
        parent,
        descendantsAfterFence: async () => {
          throw new Error("list failed");
        },
      }),
    ).rejects.toMatchObject({ code: "delegation_cancel_incomplete", status: 503 });
    expect(cancelled).toEqual(["job-parent"]);
  });
});

describe("cancel reason forwarding (X-5)", () => {
  it("forwards a supplied reason to the whole family and preserves an omitted reason", async () => {
    const cancelled: Array<[string, string | undefined]> = [];
    const daemon = {
      status: async (id: string) => ({ id, state: "cancelled" }),
      cancel: async (id: string, reasonCode?: string) => {
        cancelled.push([id, reasonCode]);
      },
      fenceDelegationParent: async () => {},
    };
    await cancelDelegationFamily({
      daemon,
      parent: { id: "p1", state: "running" },
      descendantsAfterFence: async () => [{ id: "c1", state: "running" }],
      pollMs: 1,
      reasonCode: "owner_task_gone",
    });
    await cancelDelegationFamily({
      daemon,
      parent: { id: "p2", state: "running" },
      descendantsAfterFence: async () => [],
      pollMs: 1,
    });
    expect(cancelled).toEqual([
      ["c1", "owner_task_gone"],
      ["p1", "owner_task_gone"],
      ["p2", undefined],
    ]);
  });
});
