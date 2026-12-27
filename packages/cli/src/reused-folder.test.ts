/** Where the runs of an older engine worked, whose index rows recorded no folder (#888). */
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ArtifactStore } from "@claudexor/artifact-store";
import { ControlRunStartRequest, SCHEMA_VERSION, TaskContract, Thread } from "@claudexor/schema";
import {
  oneShotRuntimeDir,
  projectRuntimeDir,
  safeProblemContext,
  safeProblemMessage,
} from "@claudexor/util";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { reusedFolder } from "./reused-folder.js";
import type { PlaceUnrecorded } from "./run-scope-recheck.js";
import { leftIn } from "./test-support/scope-recheck-fakes.js";

const root = mkdtempSync(join(tmpdir(), "claudexor-placed-"));
afterAll(() => rmSync(root, { recursive: true, force: true }), 0);
afterEach(() => void vi.unstubAllEnvs());

const PROJECT = "/work/project";
const scope = { kind: "project", root: PROJECT };
const live = { isolation: "live" };
const date = "2026-10-12T14:00:00.000Z";

type Start = Parameters<typeof reusedFolder>[0];
type Recorded = { params: object; taskId?: string; runDir?: string };

/** What a start in the project is told about runs whose rows name no folder. */
async function placeFor(over: Partial<Start>, records: Record<string, Recorded> = {}) {
  let place: PlaceUnrecorded | undefined;
  const select = vi.fn(({ ids = [] }: { ids?: readonly string[] }) =>
    Object.entries(records)
      .filter(([runId]) => ids.includes(runId))
      .map(([runId, record]) => ({ id: `job-${runId}`, runId, ...record })),
  );
  const isolated = Thread.parse({
    schema_version: SCHEMA_VERSION,
    id: "isolated",
    created_at: date,
    updated_at: date,
    repo: { root: PROJECT, base_ref: "HEAD" },
    workspace: { mode: "isolated", worktree_path: "/trees/isolated" },
  });
  const getThread = vi.fn((id: string) => (id === isolated.id ? isolated : undefined));
  const start = reusedFolder({
    request: ControlRunStartRequest.parse({ prompt: "go on", scope, execution: live }),
    continuation: {},
    accessDefault: "workspace_write",
    protectedPaths: [],
    threads: { getThread },
    commands: { select: select as never },
    index: {
      checksFolders: true,
      recheckFolder: async (_folder, _signal, asked) => {
        place = asked;
        return [];
      },
      recordFolder: async () => {},
    },
    signal: new AbortController().signal,
    deadlineHeld: false,
    ...over,
  });
  await start!.recheck();
  /** The folders told about each run, and "unread" with where it may have worked besides while its
   * files cannot be read. */
  const placed = async (runIds: string[], going = () => true, reads = going) => {
    const told = new Map<string, readonly string[]>();
    for (const [runId, { folders, mayHaveRead = [], more }] of place!(runIds, going)) {
      const added = more ? await more(reads).catch(() => ["unread"].concat(mayHaveRead)) : [];
      if (added) told.set(runId, [...folders, ...added]);
    }
    return told;
  };
  return { placed, select, getThread };
}

it("is told by the requests recorded for them (#888)", async () => {
  const { runDir } = leftIn(join(root, "requests"), PROJECT);
  const asked = (runId: string, params: object) => ({ params, taskId: "t", runDir: runDir(runId) });
  const { placed } = await placeFor(
    {},
    {
      "run-live": asked("run-live", { mode: "agent", scope, execution: live, prompt: "not asked" }),
      "run-question": asked("run-question", { mode: "ask", scope }),
      "run-thread": { params: { mode: "agent", scope, execution: live, threadId: "isolated" } },
      "run-own-copy": asked("run-own-copy", { mode: "agent", scope, access: "workspace_write" }),
      "run-no-project": asked("run-no-project", { mode: "agent", continueFrom: "run-question" }),
      "run-purged-thread": {
        params: { mode: "agent", scope, execution: live, threadId: "purged" },
      },
      "run-unreadable": { params: { mode: "no such mode" } },
      "run-reader-or-not": asked("run-reader-or-not", { mode: "agent", scope }),
      "run-without-files": { params: { mode: "agent", scope } },
    },
  );
  expect(
    await placed([
      "run-live",
      "run-question",
      "run-thread",
      "run-own-copy",
      "run-no-project",
      "thread-preparation:job-1",
      // Nothing is guessed about these.
      "run-purged-thread",
      "run-unreadable",
      "run-reader-or-not",
      "run-without-files",
      "run-unknown",
    ]),
  ).toEqual(
    new Map([
      ["run-live", [PROJECT]],
      ["run-question", [PROJECT]],
      ["run-thread", ["/trees/isolated"]],
      ["run-own-copy", []],
      ["run-no-project", []],
      ["thread-preparation:job-1", []],
    ]),
  );
});

it("is told by the copies its run made, holds or handed on, for any start (#888)", async () => {
  const [mine, other] = ["mine", "other"].map((name) => leftIn(join(root, name), PROJECT));
  const agent = { mode: "agent", scope, access: "workspace_write" };
  // One copy, made for the first run and handed on twice.
  const kept = mine!.copy("task-first", "run-first", "run-second", "run-last");
  mine!.session("run-second", kept);
  // Live work whose checks ran in a copy, and one that was never handed on.
  const checks = mine!.copy("task-live", "run-live");
  const single = mine!.copy("task-single", "run-single");
  // Another project went on from the chain: its session record still names that chain's copy.
  other!.session("run-elsewhere", kept);
  const record = (runId: string, params: object, left = mine!): [string, Recorded] => [
    runId,
    { params, taskId: runId.replace("run", "task"), runDir: left.runDir(runId) },
  ];
  const records = Object.fromEntries([
    record("run-first", agent),
    record("run-second", { ...agent, continueFrom: "run-first" }),
    record("run-last", { ...agent, continueFrom: "run-second" }),
    record("run-live", { ...agent, execution: live, continueFrom: "run-first" }),
    record("run-single", agent),
    record("run-elsewhere", { ...agent, continueFrom: "run-first" }, other),
    record("run-untold", { ...agent, continueFrom: "run-first" }),
  ]);
  const told = new Map([
    ["run-first", [kept]],
    ["run-second", [kept]],
    ["run-last", [kept]],
    ["run-live", [PROJECT, checks]],
    ["run-single", [single]],
  ]);
  const { placed } = await placeFor({}, records);
  // The last two went on in a copy that no record of theirs names: they stay unknown.
  expect(await placed(Object.keys(records))).toEqual(told);

  // What cannot be read now takes nothing from what the request told, or from the others.
  const custody = join(dirname(checks), "continuation-custody.json");
  renameSync(custody, `${custody}.away`);
  writeFileSync(custody, "{");
  expect(await placed(Object.keys(records))).toEqual(
    new Map(told).set("run-live", [PROJECT, "unread"]),
  );
  renameSync(`${custody}.away`, custody);
  expect(await placed(Object.keys(records))).toEqual(told);
});

it("is told by its session of a copy the run took over and handed on (#888)", async () => {
  // The copy is in the project's own runtime, the work that went on in it in the one-shot one.
  vi.stubEnv("CLAUDEXOR_CONFIG_DIR", join(root, "config"));
  const kept = leftIn(projectRuntimeDir(PROJECT), PROJECT).copy("task-first", "run-first");
  const oneShot = leftIn(oneShotRuntimeDir(), PROJECT);
  const record = (runId: string, params: object, got?: string): [string, Recorded] => {
    oneShot.session(runId, kept);
    const runDir = oneShot.runDir(runId);
    if (got)
      new ArtifactStore(runDir).writeYaml(
        join(runDir, "context", "task.yaml"),
        TaskContract.parse({
          schema_version: SCHEMA_VERSION,
          task_id: runId.replace("run", "task"),
          created_at: date,
          repo: { root: PROJECT, base_ref: "HEAD" },
          mode: { kind: "agent" },
          user_intent: { raw: "Explain:\naccess:\n  effective_profile: full\n" },
          access: { requested_profile: "workspace_write", effective_profile: got },
        }),
      );
    return [
      runId,
      { params: { mode: "agent", scope, continueFrom: "run-first", ...params }, runDir },
    ];
  };
  const { placed } = await placeFor(
    {},
    Object.fromEntries([
      record("run-wrote", { access: "workspace_write" }),
      record("run-wrote-by-default", {}, "workspace_write"),
      record("run-read-by-default", {}, "readonly"),
      // Nothing is guessed about these two.
      record("run-default-unknown", {}),
      record("run-of-another", {
        access: "workspace_write",
        scope: { ...scope, root: "/work/other" },
      }),
    ]),
  );
  expect(
    await placed([
      "run-wrote",
      "run-wrote-by-default",
      "run-read-by-default",
      "run-default-unknown",
      "run-of-another",
    ]),
  ).toEqual(
    new Map([
      ["run-wrote", [kept]],
      ["run-wrote-by-default", [kept]],
      ["run-read-by-default", [PROJECT]],
    ]),
  );
  // Each read asks first whether there is still time, and none is tried after a "no".
  let asked = 0;
  expect(await placed(["run-wrote"], () => ++asked < 4)).toEqual(
    new Map([["run-wrote", ["unread"]]]),
  );
  expect(asked).toBe(4);
});

it("does not depend on what the access default became since (#888)", async () => {
  // These runs left their access out and wrote; the project reads by default now.
  const left = leftIn(join(root, "defaults"), PROJECT);
  const kept = left.copy("task-wrote", "run-wrote");
  const record = (runId: string, params: object): Recorded => ({
    params: { mode: "agent", scope, ...params },
    runDir: left.runDir(runId),
  });
  const { placed } = await placeFor(
    { accessDefault: "readonly" },
    {
      "run-wrote": record("run-wrote", {}),
      "run-live": record("run-live", { execution: live }),
      "run-reader": record("run-reader", { access: "readonly" }),
      "run-asked-to-write": record("run-asked-to-write", { access: "workspace_write" }),
    },
  );
  const runs = ["run-wrote", "run-live", "run-reader", "run-asked-to-write"];
  expect(await placed(runs)).toEqual(
    new Map([
      ["run-wrote", [kept]],
      ["run-live", [PROJECT]],
      ["run-reader", [PROJECT]],
      ["run-asked-to-write", []],
    ]),
  );
  // Until its files tell its access, the first may as well have read the project.
  const unread = () => false;
  expect(await placed(runs, undefined, unread)).toEqual(
    new Map([
      ["run-wrote", ["unread", PROJECT]],
      ["run-live", [PROJECT, "unread"]],
      ["run-reader", [PROJECT]],
      ["run-asked-to-write", ["unread"]],
    ]),
  );
});

it("is asked by run id, once for each thread, and only while there is time (#888)", async () => {
  const turn = { params: { mode: "agent", scope, execution: live, threadId: "isolated" } };
  const { placed, select, getThread } = await placeFor({}, { "run-1": turn, "run-2": turn });
  expect((await placed(["run-1", "run-2"])).size).toBe(2);
  expect(getThread).toHaveBeenCalledTimes(1);

  const runs = Array.from({ length: 1001 }, (_, n) => `run-x${n}`);
  const asked = () =>
    select.mock.calls.splice(0).map(([{ ids }]) => (ids as readonly string[]).length);
  asked();
  expect((await placed(runs)).size).toBe(0);
  expect(asked()).toEqual([1000, 1]);
  const answers = [true, false];
  await placed(runs, () => answers.shift()!);
  expect(asked()).toEqual([1000]);
});

it("refuses with the first process before the folder, and counts those it leaves out (#888)", async () => {
  const deep = `/work/${"deep/".repeat(600)}project`;
  const found = [
    { runId: "run-a", pids: [301] },
    { runId: "run-b", pids: Array.from({ length: 40 }, (_, n) => 400 + n) },
  ];
  const refused = placeFor({
    request: ControlRunStartRequest.parse({
      prompt: "go on",
      scope: { ...scope, root: deep },
      execution: live,
    }),
    index: {
      checksFolders: true,
      recheckFolder: async () => found,
      recordFolder: async () => {},
    },
  });
  const error = await refused.catch((refusal: Error & { context: unknown }) => refusal);
  // As a turn keeps it and the API answers with it.
  expect(safeProblemMessage(error)).toMatch(
    /process 301 of run run-a, process 400 of run run-b, .*process 408 of run run-b and 31 more\b.*\/work\/deep/,
  );
  const context = safeProblemContext("context" in error ? error.context : null);
  expect(context).toMatchObject({ omitted: 31, folder: expect.stringContaining("/work/deep") });
  expect(context["processes"]).toHaveLength(10);
  expect(context["processes"]).toMatchObject([
    { pid: 301, runId: "run-a" },
    { pid: 400, runId: "run-b" },
    ...Array.from({ length: 8 }, () => ({ runId: "run-b" })),
  ]);
});
