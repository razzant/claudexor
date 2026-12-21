import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccountEvidence } from "@claudexor/daemon";
import { ControlProjectRemoveReceipt, type Thread } from "@claudexor/schema";
import { controlServices } from "./control-services.js";

const receipt = {
  projectId: "prj-1",
  root: "/repo/a",
  registryRemoved: true as const,
  journalPartitionArchived: true,
  archivedPartitionPath: "partition:project:prj-1@e",
  artifactsRetained: true as const,
  activeRunCheck: "snapshot" as const,
};
const purge = { trashedThreads: "purge" } as const;

function servicesWith(
  jobs: ReturnType<Parameters<typeof controlServices>[10]>,
  trash: string[] = [],
  complete: (id: string) => Promise<void> = async () => undefined,
) {
  const snapshot = vi.fn(() => jobs);
  const threads = {
    removeProject: vi.fn(() => ({ ...receipt })),
    removeProjectWithTrashedThreads: vi.fn(() => ({
      receipt: { ...receipt },
      purged: trash.map((id) => ({ id, state: "trashed" }) as Thread),
    })),
  };
  const cleanup = vi.fn(complete);
  const { removeProject } = controlServices(
    undefined as never,
    undefined as never,
    undefined as never,
    threads as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    undefined as never,
    createAccountEvidence(),
    snapshot,
    undefined,
    { complete: cleanup },
  );
  return { removeProject, snapshot, threads, cleanup };
}

describe("removeProject active-run fence: typed scope, no fail-open (Ф2 finding 7)", () => {
  let configDir: string;
  let prev: string | undefined;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "clawdexor-remove-fence-"));
    prev = process.env["CLAUDEXOR_CONFIG_DIR"];
    process.env["CLAUDEXOR_CONFIG_DIR"] = configDir;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env["CLAUDEXOR_CONFIG_DIR"];
    else process.env["CLAUDEXOR_CONFIG_DIR"] = prev;
    rmSync(configDir, { recursive: true, force: true });
  }, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

  it.each(["/repo/a", "/x"])(
    "collects the live project root %s and ignores terminal / no-project runs",
    async (root) => {
      const { removeProject, threads, cleanup } = servicesWith(
        [
          // Live project run → its root is fenced.
          { runId: "r1", state: "running", params: { scope: { kind: "project", root } } },
          // Terminal run → skipped even though it names a project.
          {
            runId: "r2",
            state: "succeeded",
            params: { scope: { kind: "project", root: "/repo/b" } },
          },
          // Live no-project (pure ask) run → holds no project, safely ignored.
          { runId: "r3", state: "running", params: { scope: { kind: "none" } } },
          // A non-run job (no runId) with no scope → ignored.
          { state: "running", params: {} },
        ],
        ["th-a"],
      );
      const result = await removeProject("prj-1");
      expect(threads.removeProject).toHaveBeenCalledExactlyOnceWith("prj-1", new Set([root]));
      expect(threads.removeProjectWithTrashedThreads).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      expect(result).toEqual(receipt);
      expect(ControlProjectRemoveReceipt.parse(result)).not.toHaveProperty("purgedThreads");
    },
  );

  it.each([
    ["running", undefined],
    ["queued", purge],
  ] as const)(
    "fails closed before any store call for unresolved %s activity",
    async (state, options) => {
      const { removeProject, threads } = servicesWith(
        [{ runId: "r9", state, params: { scope: { kind: "project" } } }],
        ["th-a"],
      );
      await expect(removeProject("prj-1", options)).rejects.toMatchObject({
        code: "active_run_scope_unresolved",
        status: 409,
        message: expect.stringMatching(/scope of active run r9/),
      });
      expect(threads.removeProject).not.toHaveBeenCalled();
      expect(threads.removeProjectWithTrashedThreads).not.toHaveBeenCalled();
    },
  );

  it("consumes the activity snapshot and mutates before another enqueue can interleave", async () => {
    const active = {
      runId: "r1",
      state: "queued",
      params: { scope: { kind: "project", root: "/repo/live" } },
    };
    for (const jobs of [[], [active]]) {
      for (const options of [undefined, purge]) {
        const { removeProject, snapshot, threads } = servicesWith(jobs);
        let nextTurn = false;
        queueMicrotask(() => {
          nextTurn = true;
        });
        const pending = removeProject("prj-1", options);
        const method = options ? threads.removeProjectWithTrashedThreads : threads.removeProject;
        const other = options ? threads.removeProject : threads.removeProjectWithTrashedThreads;
        expect(snapshot).toHaveBeenCalledTimes(1);
        expect(method).toHaveBeenCalledExactlyOnceWith(
          "prj-1",
          new Set(jobs.length ? ["/repo/live"] : []),
        );
        expect(snapshot).toHaveBeenCalledBefore(method);
        expect(other).not.toHaveBeenCalled();
        expect(nextTurn).toBe(false);
        expect(await pending).toEqual(options ? { ...receipt, purgedThreads: [] } : receipt);
        expect(nextTurn).toBe(true);
      }
    }
  });

  it("purges through the opt-in, cleans up one thread at a time and reports pending cleanup", async () => {
    const order: string[] = [];
    const { removeProject, threads } = servicesWith([], ["th-a", "th-b", "th-c"], async (id) => {
      order.push(`start:${id}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(`end:${id}`);
      if (id === "th-b") throw new Error("EACCES: permission denied, rmdir '/runtime/lanes/th-b'");
    });
    const result = ControlProjectRemoveReceipt.parse(await removeProject("prj-1", purge));
    expect(threads.removeProjectWithTrashedThreads).toHaveBeenCalledExactlyOnceWith(
      "prj-1",
      new Set(),
    );
    expect(threads.removeProject).not.toHaveBeenCalled();
    expect(order).toEqual([
      "start:th-a",
      "end:th-a",
      "start:th-b",
      "end:th-b",
      "start:th-c",
      "end:th-c",
    ]);
    expect(result).toEqual({
      ...receipt,
      purgedThreads: [
        { threadId: "th-a", cleanup: "completed", cleanupError: null },
        {
          threadId: "th-b",
          cleanup: "pending",
          cleanupError: "EACCES: permission denied, rmdir '/runtime/lanes/th-b'",
        },
        { threadId: "th-c", cleanup: "completed", cleanupError: null },
      ],
    });
  });
});
