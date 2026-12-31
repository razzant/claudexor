/**
 * A copy that a later run may continue in is told to the run's process scope before an
 * agent starts in it (#888): after a crash, that is how the next daemon knows whose
 * processes to look for before it hands the copy on. Nothing real is launched here.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintRunScopeMarker } from "@claudexor/core";
import { createFakeHarness } from "@claudexor/harness-fake";
import { makeOutcomeFacts, WorkspaceEnvelope } from "@claudexor/schema";
import {
  envelopeBaseOf,
  liveEnvelopeCustody,
  readEnvelopeCustody,
  retainForContinuation,
  WorkspaceManager,
  writeEnvelopeCustody,
  type CreateEnvelopeOptions,
} from "@claudexor/workspace";
import { afterAll, describe, expect, it, vi } from "vitest";
import { forRun } from "./continuation-custody.js";
import { Orchestrator, type RunInput } from "./orchestrator.js";

vi.mock("node:child_process", async (original) => {
  const launch = () => {
    throw new Error("no process is launched in this test");
  };
  const none = { spawn: launch, spawnSync: launch, execFile: launch, execFileSync: launch };
  return { ...(await original<typeof import("node:child_process")>()), ...none };
});

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)
function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-custody-folder-")));
  dirs.push(dir);
  return dir;
}

const slot = { taskId: "task-1", attemptId: "a01", baseRef: "HEAD" };

type Shape = { retain?: boolean; keepable?: boolean; adopts?: boolean; inPlace?: boolean };

/** The copy of one run, `record`ed where the run's process scope keeps such things. */
function copyOf(shape: Shape, record: (folder: string) => Promise<void>, signal?: AbortSignal) {
  const { retain = true, keepable = true, adopts = false, inPlace = false } = shape;
  const [base, runDir] = [temp(), temp()];
  mkdirSync(join(base, "tree"));
  const env = WorkspaceEnvelope.parse({
    id: "env-1",
    task_id: slot.taskId,
    attempt_id: slot.attemptId,
    repo_root: "/work/project",
    base_ref: slot.baseRef,
    worktree_path: join(base, "tree"),
    branch_name: null,
    home_dir: join(base, "home"),
    created_at: "2026-10-12T14:00:00.000Z",
  });
  const before = { runId: "run-0", runDir: temp() };
  const adopt = adopts ? retainForContinuation(env, before, "host_restart") : null;
  const steps: string[] = [];
  // The manager without its Git: it writes the custody record it is asked for.
  const create = async ({ custody }: CreateEnvelopeOptions) => {
    steps.push("made");
    if (custody) writeEnvelopeCustody(base, liveEnvelopeCustody(env, custody));
    return env;
  };
  const paths = { root: runDir, attemptsDir: join(runDir, "attempts") };
  const input = { continuation: { retain, adopt }, signal };
  const kept = forRun(input, keepable, "run-1", paths, undefined, record);
  const wsm = { create } as unknown as WorkspaceManager;
  const hand = () => kept.envelope(wsm, { ...slot, inPlace, signal });
  return { base, env, steps, hand, finish: kept.finish };
}

/** What happens to the copy of one run, in order. */
async function stepsOf(shape: Shape) {
  const { env, steps, hand } = copyOf(shape, async (folder) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    steps.push(folder === env.worktree_path ? "recorded" : folder);
  });
  const got = await hand();
  steps.push(got === env ? "handed over" : got.worktree_path);
  return steps;
}

describe("the copy a later run may continue in (#888)", () => {
  it("is recorded before an agent gets it, made for the run or taken over from another", async () => {
    expect(await stepsOf({})).toEqual(["made", "recorded", "handed over"]);
    expect(await stepsOf({ adopts: true })).toEqual(["recorded", "handed over"]);
  });

  it.each([
    ["the run keeps no copy", { retain: false }],
    ["several candidates race", { keepable: false }],
    ["the run works in place", { inPlace: true }],
  ])("is not recorded when %s", async (_why, over) => {
    expect(await stepsOf(over)).toEqual(["made", "handed over"]);
  });

  it("does not hold up a stop, and stays for the next run if it was taken over", async () => {
    const stop = new AbortController();
    const never = () => {
      stop.abort("user_cancelled");
      return new Promise<void>(() => {});
    };
    const { base, hand, finish } = copyOf({ adopts: true }, never, stop.signal);
    await expect(hand()).rejects.toThrow("preparation stopped: user_cancelled");
    await finish(makeOutcomeFacts("cancelled"));
    expect(readEnvelopeCustody(base)).toMatchObject({ state: "retained", holder_run_id: "run-1" });
  });

  it("keeps the adopted copy when recording its folder fails before handoff", async () => {
    const { base, hand, finish } = copyOf({ adopts: true }, async () => {
      throw new Error("placement failed");
    });
    await expect(hand()).rejects.toThrow("placement failed");
    await finish(makeOutcomeFacts("failed"));
    expect(readEnvelopeCustody(base)).toMatchObject({ state: "retained", holder_run_id: "run-1" });
  });

  it.skipIf(process.platform === "win32")(
    "reaches the run's own scope through the engine before its agent starts",
    async () => {
      const marker = mintRunScopeMarker();
      const steps: string[] = [];
      let [runId, folder] = ["", ""];
      // The copy of a plain folder needs no Git; the record that makes one keepable is added.
      const { create } = WorkspaceManager.prototype;
      vi.spyOn(WorkspaceManager.prototype, "create").mockImplementation(async function (
        this: WorkspaceManager,
        opts,
      ) {
        const env = await create.call(this, opts);
        folder = env.worktree_path;
        const holder = { runId, runDir: temp() };
        writeEnvelopeCustody(envelopeBaseOf(env), liveEnvelopeCustody(env, holder));
        return env;
      });
      const fake = createFakeHarness("fake-success");
      const agent: typeof fake = {
        ...fake,
        async *run(spec) {
          steps.push(`agent in ${spec.cwd}`);
          yield* fake.run(spec);
        },
      };
      await new Orchestrator({
        registry: new Map([[agent.id, agent]]),
        runScopes: {
          open: async (id) => {
            runId = id;
            return { marker };
          },
          settle: () => Promise.reject(new Error("nothing was started")),
          recordFolder: async (of, where) => {
            steps.push(`${of} works in ${where}`);
          },
        },
      }).run({
        repoRoot: temp(),
        prompt: "x",
        harnesses: [agent.id],
        workspaceKind: "directory",
        continuation: { retain: true },
        review: false,
      });
      expect(steps).toEqual([`${marker} works in ${folder}`, `agent in ${folder}`]);
    },
  );
});

describe("a start that is told the access its run gets (#888)", () => {
  const strategies: Array<[string, Partial<RunInput>, string]> = [
    ["one agent", { mode: "agent" }, "workspace_write"],
    ["an agent in rounds", { mode: "agent", attempts: 2 }, "workspace_write"],
    ["a question", { mode: "ask" }, "readonly"],
    ["a plan", { mode: "plan" }, "readonly"],
  ];
  it.each(strategies)(
    "can still refuse %s before anything of it exists",
    async (_, how, access) => {
      const refusal = new Error("another folder had to be checked");
      const told: string[] = [];
      const onRunStart = vi.fn();
      const fake = createFakeHarness("fake-success");
      const agent = { ...fake, run: vi.fn(fake.run) };
      const settle = vi.fn(() => Promise.reject(new Error("nothing was started")));
      const start = new Orchestrator({
        registry: new Map([[agent.id, agent]]),
        runScopes: { open: async () => ({ marker: mintRunScopeMarker() }), settle },
      }).run({
        repoRoot: temp(),
        prompt: "x",
        harnesses: [agent.id],
        workspaceKind: "directory",
        review: false,
        onRunStart,
        onAccessResolved: (effective) => {
          told.push(effective);
          throw refusal;
        },
        ...how,
      });
      await expect(start).rejects.toBe(refusal);
      expect(told).toEqual([access]);
      expect(settle).toHaveBeenCalledTimes(1);
      expect(onRunStart).not.toHaveBeenCalled();
      expect(agent.run).not.toHaveBeenCalled();
    },
  );
});
