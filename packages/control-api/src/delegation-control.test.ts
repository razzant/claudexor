import { describe, expect, it } from "vitest";
import { cancelDelegationFamily } from "./delegation-control.js";

const parent = { id: "job-parent", runId: "run-parent", state: "running" };
const child = { id: "job-child", runId: "run-child", state: "running" };

describe("cancelDelegationFamily", () => {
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
