/**
 * Every way a start gets a folder where an earlier run may have worked, through the runner
 * the daemon calls (#888): a thread's message, separate work in the same folder, a kept copy.
 * The engine behind the runner is a stub and the processes are fakes: nothing on this
 * machine is listed, read or signalled.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, trustConfigPath } from "@claudexor/config";
import { createAccountEvidence, type JobRecord } from "@claudexor/daemon";
import { resolveRunAccess, SCHEMA_VERSION, Thread } from "@claudexor/schema";
import { projectRuntimeDir } from "@claudexor/util";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertPlanAnswerSubmission } from "../../control-api/src/thread-plan-answer.js";
import { reportPreRunRefusal, settleJobError } from "../../daemon/src/job-settlement.js";
import { armDaemonLifecycle } from "./daemon-lifecycle.js";
import { DaemonRuntimeShutdown } from "./daemon-runtime-shutdown.js";
import { createDaemonAgentRunner } from "./daemon-agent-runner.js";
import type { RunScopeEntry } from "./run-scope-index-rows.js";
import type { DaemonRunScopeIndex } from "./run-scope-index.js";
import { known, leftIn, machine, outcome, row } from "./test-support/scope-recheck-fakes.js";
import { WindowsJobScopeBridge } from "./windows-job-reuse.js";

const stubs = vi.hoisted(() => ({
  engine: vi.fn(),
  ensureThreadWorktree: vi.fn(),
  /** Told each tree that is prepared: the first thing the start changes. */
  prepares: vi.fn(),
  index: undefined as unknown as DaemonRunScopeIndex,
  beforeWrite: vi.fn<(text: string) => Promise<void>>(),
  renamed: vi.fn<() => void>(),
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async writeFile(...args: Parameters<typeof fs.writeFile>) {
      if (String(args[0]).endsWith("run-scopes.json.tmp")) await stubs.beforeWrite(String(args[1]));
      return fs.writeFile(...args);
    },
    async rename(...args: Parameters<typeof fs.rename>) {
      await fs.rename(...args);
      if (String(args[1]).endsWith("run-scopes.json")) stubs.renamed();
    },
  };
});
vi.mock("./run-orchestrator.js", () => ({ buildRunOrchestrator: () => ({ run: stubs.engine }) }));
vi.mock("./request-preflight.js", () => ({ preflightRunGitRequirement: async () => {} }));
vi.mock("./run-scope-index.js", async (original) => ({
  ...(await original<typeof import("./run-scope-index.js")>()),
  daemonRunScopeIndex: () => stubs.index,
}));
vi.mock("@claudexor/workspace", async (original) => ({
  ...(await original<typeof import("@claudexor/workspace")>()),
  ensureThreadWorktree: stubs.ensureThreadWorktree,
}));
const { DaemonRunScopeIndex: Index } =
  await vi.importActual<typeof import("./run-scope-index.js")>("./run-scope-index.js");

type Machine = ReturnType<typeof machine>;
type Commands = Parameters<typeof createDaemonAgentRunner>[0]["commands"];
type Command = NonNullable<ReturnType<Commands["getByRunId"]>>;
type BeforeUse = (tree: string) => Promise<void>;

const root = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-reused-")));
const indexes: DaemonRunScopeIndex[] = [];
afterAll(() => rmSync(root, { recursive: true, force: true }), 0);
let nth = 0;
/** The address of the tree a writing turn of an isolated thread gets, by where the project's
 * path leads now. */
const treeOf = (project: string, threadId: string) =>
  join(projectRuntimeDir(project), "threads", threadId, "tree");

/** One project with one thread, and the daemon asked to start work in it. */
function daemonOf() {
  const at = join(root, String((nth += 1)));
  const folder = (name: string) => {
    mkdirSync(join(at, name), { recursive: true });
    return join(at, name);
  };
  const project = folder("project");
  const file = join(at, "run-scopes.json");
  const thread = Thread.parse({
    schema_version: SCHEMA_VERSION,
    id: "thread-1",
    created_at: "2026-10-12T13:00:00.000Z",
    updated_at: "2026-10-12T13:00:00.000Z",
    repo: { root: project, base_ref: "HEAD" },
    credential_profile_id: "account-a",
  });
  const commands: Command[] = [];
  const run = createDaemonAgentRunner({
    threads: {
      assertKnownIds: (threadId?: string, turnId?: string) => ({ threadId, turnId }),
      getThread: (id: string) => (id === thread.id ? thread : undefined),
      getTurn: () => ({ created_at: "2026-10-12T14:30:00.000Z", attachments: [] }),
      setThreadWorktree: (_id: string, path: string) =>
        Object.assign(thread.workspace, { mode: "isolated", worktree_path: path }),
      turnsFor: () => [],
      laneCheckpointsForThread: () => [],
      resumeMap: () => ({}),
    } as never,
    commands: {
      getByRunId: (id) => commands.find((command) => command.runId === id),
      select: (query) =>
        commands.filter(({ runId }) => runId && "ids" in query && query.ids.includes(runId)),
    } satisfies Commands,
    delegationBudgetAuthority: {} as never,
    quotaStore: () => ({}) as never,
    accounts: createAccountEvidence(),
    interactions: {} as never,
    liveInputs: {} as never,
    resources: () => ({ resolve: () => [] }) as never,
    bus: {} as never,
  });
  return {
    folder,
    project,
    thread,
    tree: treeOf(project, thread.id),
    /** An earlier daemon life left these rows; the next one starts on this machine. */
    restart(
      entries: RunScopeEntry[],
      pc: Pick<Machine, "table" | "census" | "reap"> = machine(),
      windowsJobs?: string,
    ) {
      writeFileSync(file, JSON.stringify({ schema_version: 1, entries }));
      stubs.index = new Index({
        path: file,
        windowsJobs,
        owner: async () => known(process.pid, "me"),
        identity: { read: async (pid) => ({ status: "missing", pid, platform: "linux" }) },
        table: pc.table,
        // Its own look would list the processes of the machine the test runs on.
        reap: (opts) => pc.reap({ ...opts, census: pc.census }),
        roots: () => [],
      });
      indexes.push(stubs.index);
    },
    rows: () => (JSON.parse(readFileSync(file, "utf8")) as { entries: RunScopeEntry[] }).entries,
    recorded(runId: string, params: object, over: Partial<Command> = {}) {
      const createdAt = "2026-10-12T14:00:00.000Z";
      commands.push({
        id: `job-${runId}`,
        createdAt,
        runId,
        state: "interrupted",
        params,
        ...over,
      });
    },
    start: (request: object, signal = new AbortController().signal, holdsDeadline = false) =>
      run(
        {
          prompt: "go on",
          scope: { kind: "project", root: project },
          harnesses: ["fake-success"],
          ...request,
        },
        {
          jobId: "job-next",
          onRunStart: () => {},
          signal,
          deadlineScope: {
            attach: async () => {},
            holds: () => holdsDeadline,
            terminalCommitted: () => {},
          },
        },
      ),
  };
}
type Daemon = ReturnType<typeof daemonOf>;

/** A copy made for the first of these runs and handed on to the last, which stopped in it and
 * holds it now, and all of them in the daemon's records. */
function keptCopy(at: Daemon, ...chain: string[]): string {
  const left = leftIn(at.folder("runtime"), at.project);
  const scope = { kind: "project", root: at.project };
  const task = (runId: string) => runId.replace("run", "task");
  for (const [n, runId] of chain.entries())
    at.recorded(
      runId,
      { prompt: "build it", scope, ...(n > 0 ? { continueFrom: chain[n - 1] } : {}) },
      { taskId: task(runId), runDir: left.runDir(runId) },
    );
  return left.copy(task(chain[0]!), ...chain);
}

const message = { threadId: "thread-1", turnId: "turn-next" };
const live = { isolation: "live" };
const inTree = (at: Daemon, name: string, workspace: (path: string) => object) => {
  const path = at.folder(name);
  Object.assign(at.thread.workspace, workspace(path));
  return path;
};
const isolated = (path: string) => ({ mode: "isolated", worktree_path: path });

/** Each way in: what is asked, the folder an agent then gets, and what the run records. */
type Route = (at: Daemon) => { request: object; gets: string; records?: string[] };
const routes: Record<string, Route> = {
  "a message of an in-place thread": ({ project }) => ({
    request: { ...message, execution: live },
    gets: project,
    records: [project],
  }),
  // The record of a thread may name an older tree: the project's path led elsewhere then.
  ...Object.fromEntries(
    ["its tree", "an older tree"].map((names): [string, Route] => [
      `a message of an isolated thread whose record names ${names}`,
      (at) => {
        const recorded = names === "its tree" ? at.tree : at.folder("older-tree");
        Object.assign(at.thread.workspace, isolated(recorded));
        return { request: { ...message, execution: live }, gets: at.tree, records: [at.tree] };
      },
    ]),
  ),
  "a question in an isolated thread": (at) => {
    const gets = inTree(at, "tree", isolated);
    return { request: { ...message, mode: "ask" }, gets, records: [gets] };
  },
  // That tree can be ready from a start which was cut before the thread recorded it.
  "the message that gives an in-place thread its own tree": (at) => {
    writeFileSync(
      join(at.folder("project/.claudexor"), "config.yaml"),
      "version: 1\nconstraints:\n  protected_paths:\n    - migrations/**\n",
    );
    return { request: { ...message, execution: live }, gets: at.tree, records: [at.tree] };
  },
  "a message of a delegated thread": (at) => {
    const gets = inTree(at, "caller", (path) => ({ mode: "delegated", workspace_root: path }));
    const execution = { ...live, delegated: true, workspaceRoot: gets };
    return { request: { ...message, execution }, gets, records: [gets] };
  },
  "separate work in the project itself": ({ project }) => ({
    request: { execution: live },
    gets: project,
    records: [project],
  }),
  "a separate question about the project": ({ project }) => ({
    request: { mode: "ask" },
    gets: project,
    records: [project],
  }),
  "separate work in a caller's folder": (at) => {
    const gets = at.folder("caller");
    const execution = { ...live, delegated: true, workspaceRoot: gets };
    return { request: { execution }, gets, records: [gets] };
  },
  "separate work in a plain folder": ({ project }) => ({
    request: { execution: { ...live, workspaceKind: "directory" } },
    gets: project,
    records: [project],
  }),
  // The engine records a kept copy where it adopts it (`continuation-custody.ts`).
  "the continuation of a kept copy": (at) => ({
    request: { continueFrom: "run-old" },
    gets: keptCopy(at, "run-old"),
  }),
  "a question that continues work with a kept copy": (at) => {
    keptCopy(at, "run-old");
    const request = { continueFrom: "run-old", mode: "ask" };
    return { request, gets: at.project, records: [at.project] };
  },
};

beforeEach(() => {
  vi.stubEnv("CLAUDEXOR_CONFIG_DIR", join(root, "config"));
  // The engine's first steps: the run's own scope is recorded and handed over, and its
  // access is resolved by the trust file as it is now.
  stubs.engine.mockImplementation(async (input) => {
    await input.onRunScopeOpened(await stubs.index.open("run-new"));
    const { access_default: byDefault } = loadConfig(input.repoRoot).trust;
    input.onAccessResolved?.(resolveRunAccess(input, byDefault).effective);
    return { lifecycle: "succeeded" };
  });
  stubs.ensureThreadWorktree.mockImplementation(
    async (project: string, threadId: string, options: { beforeUse?: BeforeUse }) => {
      const path = treeOf(project, threadId);
      await options.beforeUse?.(path);
      stubs.prepares(path);
      return { path, baseSha: "abc", created: true };
    },
  );
});
afterEach(async () => {
  await Promise.all(indexes.splice(0).map((index) => index.dispose()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
/** The project's access default as somebody changes it while a start is being prepared. */
const readsByDefault = (project: string) => {
  const file = trustConfigPath(project);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "access_default: readonly\n");
};
/** The earlier runs the engine is told it could not learn about. */
const unconfirmed = () => {
  expect(stubs.engine).toHaveBeenCalledTimes(1);
  return stubs.engine.mock.calls[0]![0].unconfirmedPreviousRuns;
};

// On Windows this is the real case, elsewhere the index takes the host for one.
it("changes nothing where the host's processes cannot be looked through (#888)", async () => {
  const at = daemonOf();
  const here = row("run-old", { folders: [at.project] });
  const pc = machine({ 300: { marker: here.marker } });
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  at.restart([here], pc);
  platform.mockRestore();
  const engine = stubs.engine.getMockImplementation()!;
  stubs.engine.mockImplementation((input) => {
    readsByDefault(at.project);
    return engine(input);
  });
  const look = vi.spyOn(stubs.index, "recheckFolder");
  await at.start({ ...message, execution: live });
  // Neither looked for nor told about, and no reason to refuse it: the engine goes by the
  // access default it finds, as it always did.
  expect(look).not.toHaveBeenCalled();
  expect(unconfirmed()).toBeUndefined();
  expect(stubs.engine.mock.calls[0]![0].onAccessResolved).toBeUndefined();
  expect(at.rows()).toMatchObject([{ run_id: "run-old" }, { run_id: "run-new" }]);
  expect(at.rows()[1]!.folders).toBeUndefined();
});

it("drains an index write without waiting for a Windows folder read abandoned on Stop", async () => {
  const at = daemonOf();
  const other = row("run-other", { state: "open", folders: [] });
  at.restart([other], machine(), at.folder("windows-jobs"));
  const stop = new AbortController();
  let finishRead!: () => void;
  const check = vi
    .spyOn(WindowsJobScopeBridge.prototype, "recheck")
    .mockImplementationOnce(() => new Promise((resolve) => (finishRead = () => resolve([]))));
  const start = at.start({ execution: live }, stop.signal);
  expect(check).toHaveBeenCalledWith(at.project, stop.signal);
  stop.abort("user_cancelled");
  await expect(start).rejects.toMatchObject({ code: "user_cancelled" });
  expect(stubs.engine).not.toHaveBeenCalled();

  let enter!: () => void, release!: () => void;
  const writing = new Promise<void>((resolve) => (enter = resolve));
  stubs.beforeWrite.mockImplementationOnce(() => {
    enter();
    return new Promise<void>((resolve) => (release = resolve));
  });
  const folder = at.folder("other");
  const write = stubs.index.recordWindowsFolder(other.marker, folder);
  await writing;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const forceExit = vi.fn();
  const shutdown = new DaemonRuntimeShutdown({
    daemon: { stop: async () => {} },
    setup: { hasActiveWork: () => false, beginDrain: () => {}, shutdown: async () => {} },
    control: () => null,
    journal: { close: () => {} },
    finalize: () => stubs.index.dispose(),
    forceExit,
  });
  const done = vi.fn();
  const stopped = shutdown.beginShutdown("test").then(done);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(done).not.toHaveBeenCalled();
    release();
    await write;
    await vi.advanceTimersByTimeAsync(14_000);
    expect(forceExit).not.toHaveBeenCalledWith(1);
    expect(done).toHaveBeenCalledOnce();
    expect(at.rows()[0]?.folders).toEqual([folder]);
  } finally {
    release();
    finishRead();
    await Promise.all([write, stopped]);
    vi.useRealTimers();
  }
});

describe.skipIf(process.platform === "win32")("a start in a reused folder (#888)", () => {
  it("drains a slow index write under the stop deadline before arming the leaked-handle timer", async () => {
    const at = daemonOf();
    at.restart([]);
    let enter!: () => void, release!: () => void;
    const writing = new Promise<void>((resolve) => (enter = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    stubs.beforeWrite.mockImplementationOnce(async () => {
      enter();
      await gate;
    });
    const opening = stubs.index.open("run-slow");
    await writing;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const forceExit = vi.fn();
    const capture = vi.spyOn(stubs.index, "captureTick");
    const lifecycle = armDaemonLifecycle({
      daemonDir: root,
      beginShutdown: async () => {},
      scopeCapture: stubs.index,
      snapshot: () => {},
      pidsWriter: { refresh: async () => {}, settled: async () => {} },
    });
    lifecycle.beginPidSnapshots();
    const shutdown = new DaemonRuntimeShutdown({
      daemon: { stop: async () => {} },
      setup: { hasActiveWork: () => false, beginDrain: () => {}, shutdown: async () => {} },
      control: () => null,
      journal: { close: () => {} },
      forceExit,
      finalize: lifecycle.finalize,
    });
    const done = vi.fn();
    const stopped = shutdown.beginShutdown("test").then(done);
    try {
      await vi.advanceTimersByTimeAsync(3000);
      expect(done).not.toHaveBeenCalled();
      expect(forceExit).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
      release();
      await stopped;
      expect(at.rows()).toMatchObject([{ run_id: "run-slow" }]);
      await vi.advanceTimersByTimeAsync(1999);
      expect(forceExit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(forceExit).toHaveBeenCalledWith(0);
      await vi.advanceTimersByTimeAsync(15000);
      expect(forceExit).toHaveBeenCalledOnce();
    } finally {
      release();
      await Promise.all([opening, stopped]);
      await lifecycle.finalize();
      vi.useRealTimers();
    }
  });

  it.each(["refused", "stopped"])(
    "drains the last index write before disposal of a %s plan start",
    async (how) => {
      const at = daemonOf();
      const here = row("run-old", { folders: [at.project] });
      const pc = machine({ 300: { marker: here.marker, on: "EPERM" } });
      const stop = new AbortController();
      const census = async (markers: readonly string[]) => {
        if (how === "stopped") stop.abort("user_cancelled");
        return pc.census.census(markers);
      };
      at.restart([here], { ...pc, census: { ...pc.census, census } });
      let enter!: () => void, release!: () => void, landed!: () => void;
      const writing = new Promise<void>((resolve) => (enter = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const renamed = new Promise<void>((resolve) => (landed = resolve));
      const order: string[] = [];
      stubs.beforeWrite.mockImplementation(async (text) => {
        // A refused start also writes proof *before* signalling. Gate only the outcome.
        if (how === "refused" && !JSON.parse(text).entries[0].outcome) return;
        stubs.renamed.mockImplementationOnce(() => {
          order.push("renamed");
          landed();
        });
        enter();
        await gate;
      });
      try {
        await expect(at.start({ ...message, mode: "plan" }, stop.signal)).rejects.toMatchObject({
          code: how === "stopped" ? "user_cancelled" : "workspace_still_in_use",
        });
        await writing;
        expect(stubs.engine).not.toHaveBeenCalled();
        const disposed = Promise.resolve(stubs.index.dispose()).then(() => order.push("disposed"));
        release();
        await Promise.all([renamed, disposed]);
        expect(order).toEqual(["renamed", "disposed"]);
      } finally {
        release();
        stubs.beforeWrite.mockReset();
      }
    },
  );

  describe.each(Object.entries(routes))("%s", (_name, route) => {
    it("ends what an earlier run left there, then goes on and records the folder", async () => {
      const at = daemonOf();
      const { request, gets, records } = route(at);
      const [here, elsewhere] = [
        row("run-old", { folders: [gets] }),
        row("run-other", { folders: [tmpdir()] }),
      ];
      const pc = machine({ 300: { marker: here.marker }, 301: { marker: elsewhere.marker } });
      at.restart([here, elsewhere], pc);
      const look = vi.spyOn(stubs.index, "recheckFolder");
      await at.start(request);
      expect(look.mock.calls.map(([folder]) => folder)).toEqual([gets]); // that one, and once
      expect(pc.signals).toEqual(["300:SIGTERM"]);
      expect(unconfirmed()).toEqual([]);
      const [other, next, ...rest] = at.rows();
      expect([other!.run_id, next!.run_id, rest]).toEqual(["run-other", "run-new", []]);
      expect(next!.folders).toEqual(records);
    });

    it("is refused while a process there cannot be stopped, and Retry looks again", async () => {
      const at = daemonOf();
      const { request, gets } = route(at);
      const here = row("run-old", { folders: [gets] });
      const pc = machine({ 300: { marker: here.marker, on: "EPERM" } });
      at.restart([here], pc);
      await expect(at.start(request)).rejects.toMatchObject({
        status: 409,
        code: "workspace_still_in_use",
        retryable: true,
        message: expect.stringContaining("process 300 of run run-old"),
        context: { processes: [{ pid: 300, runId: "run-old" }], omitted: 0, folder: gets },
      });
      // Nothing was prepared, opened or launched.
      expect(stubs.prepares).not.toHaveBeenCalled();
      expect(stubs.engine).not.toHaveBeenCalled();
      expect(at.rows().map((entry) => entry.run_id)).toEqual(["run-old"]);

      pc.alive.delete(300);
      await at.start(request);
      expect(unconfirmed()).toEqual([]);
      expect(at.rows().map((entry) => entry.run_id)).toEqual(["run-new"]);
    });
  });

  it("goes on with a warning when nothing could be learned about an earlier run", async () => {
    const at = daemonOf();
    at.restart([row("run-old", { folders: [at.project] })], {
      ...machine(),
      reap: async () => outcome({ settled: false, incomplete: true }),
    });
    await at.start({ ...message, execution: live });
    expect(unconfirmed()).toEqual(["run-old"]);
    expect(at.rows().map((entry) => entry.run_id)).toEqual(["run-old", "run-new"]);
  });

  const given = (tree: string) => ({ ...live, delegated: true, workspaceRoot: tree });
  it.each<[string, (tree: string) => object]>([
    ["adopts it", () => ({ continueFrom: "run-old" })],
    ["gets it from its caller", (tree) => ({ continueFrom: "run-old", execution: given(tree) })],
    ["gets it from its caller and names no run", (tree) => ({ execution: given(tree) })],
  ])("finds an older engine's runs of a chain in its kept copy when it %s", async (_how, asks) => {
    const at = daemonOf();
    const tree = keptCopy(at, "run-older", "run-old");
    at.recorded("run-live", { scope: { kind: "project", root: at.project }, execution: live });
    const left = ["run-old", "run-older", "run-live"].map((id) => row(id, { folders: undefined }));
    const pc = machine(
      Object.fromEntries(left.map(({ marker }, n) => [300 + n, { marker }] as const)),
    );
    at.restart(left, pc);
    // Going on in the project itself gives nobody the copy, and loses nobody who worked in it.
    await at.start({ continueFrom: "run-old", execution: live });
    expect(pc.signals).toEqual(["302:SIGTERM"]);
    await at.start(asks(tree));
    expect(pc.signals.slice(1).sort()).toEqual(["300:SIGTERM", "301:SIGTERM"]);
  });

  it.each(["in one daemon life", "with a restart between"])(
    "finds an older engine's run in its tree once the project's path led elsewhere and back, %s",
    async (how) => {
      const at = daemonOf();
      const [first, second] = [at.folder("first"), at.folder("second")];
      const leadsTo = (place: string) => {
        rmSync(at.project, { recursive: true });
        symlinkSync(place, at.project);
      };
      const turn = { ...message, execution: live };
      leadsTo(first);
      Object.assign(at.thread.workspace, isolated(treeOf(at.project, at.thread.id)));
      at.recorded("run-old", { ...turn, scope: { kind: "project", root: at.project } });
      const left = row("run-old", { folders: undefined });
      const pc = machine({ 300: { marker: left.marker } });
      at.restart([left], pc);
      leadsTo(second);
      await at.start(turn);
      expect(pc.signals).toEqual([]);
      if (how !== "in one daemon life") at.restart(at.rows(), pc);
      leadsTo(first);
      await at.start(turn);
      expect(pc.signals).toEqual(["300:SIGTERM"]);
    },
  );

  it("does not look for anybody when the work gets a copy of its own or has no project", async () => {
    const at = daemonOf();
    const here = row("run-old", { folders: [at.project] });
    const pc = machine({ 300: { marker: here.marker } });
    at.restart([here], pc);
    await at.start({});
    await at.start({ mode: "ask", scope: { kind: "none" } });
    // The first message of an isolated thread: its tree is made now, and recorded.
    at.thread.workspace.mode = "isolated";
    await at.start({ ...message, execution: live });
    expect(stubs.engine).toHaveBeenCalledTimes(3);
    expect(pc.reads).toEqual({ census: 0, snapshot: 0, confirm: 0, identity: 0 });
    expect([...pc.alive.keys()]).toEqual([300]);
    expect(at.rows().map((entry) => entry.folders)).toEqual([
      [at.project],
      undefined,
      undefined,
      [at.tree],
    ]);
  });

  it("leaves the runs of this daemon's own life alone", async () => {
    const at = daemonOf();
    const pc = machine();
    at.restart([], pc);
    await at.start({ execution: live });
    pc.alive.set(300, { marker: at.rows()[0]!.marker });
    await at.start({ execution: live });
    expect(pc.signals).toEqual([]);
    expect(pc.reads.census).toBe(0);
  });

  it.each([
    ["in the project", (at: Daemon) => at.project],
    [
      "in its thread's own tree",
      (at: Daemon) => {
        Object.assign(at.thread.workspace, isolated(at.tree));
        return at.tree;
      },
    ],
  ])("ends at once when it is stopped, %s, and signals nobody afterwards", async (_at, gets) => {
    const at = daemonOf();
    const here = row("run-old", { folders: [gets(at)] });
    const pc = machine({ 300: { marker: here.marker } });
    const stop = new AbortController();
    const answers: Array<() => void> = [];
    const census = async (markers: readonly string[]) => {
      await new Promise<void>((resolve) => answers.push(resolve));
      return pc.census.census(markers);
    };
    at.restart([here], { ...pc, census: { ...pc.census, census } });
    const started = at.start({ ...message, execution: live }, stop.signal);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    stop.abort("user_cancelled");
    await expect(started).rejects.toMatchObject({
      message: "Stopped before the run started.",
      status: 409,
      code: "user_cancelled",
      retryable: true,
    });
    answers[0]!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([pc.signals, pc.reads.identity]).toEqual([[], 0]);
    expect(stubs.prepares).not.toHaveBeenCalled();
    expect(stubs.engine).not.toHaveBeenCalled();
  });

  it("is refused when the default it was checked by changed meanwhile", async () => {
    const at = daemonOf();
    const pc = machine();
    const census = async (markers: readonly string[]) => {
      readsByDefault(at.project);
      return pc.census.census(markers);
    };
    at.restart([row("run-old", { folders: [at.project] })], {
      ...pc,
      census: { ...pc.census, census },
    });
    const request = { ...message, execution: live };
    await expect(at.start(request)).rejects.toMatchObject({
      status: 409,
      code: "access_default_changed",
      retryable: true,
    });
    await at.start(request);
  });

  // Retry never replays a job that holds a deadline. A refusal that says it could would also
  // keep the answers from being sent again: they count as submitted while a Retry may follow.
  it.each([
    ["refused", true],
    ["stopped", true],
    ["refused", false],
    ["stopped", false],
  ])("%s with answers to a plan (deadline: %s), lets them get through", async (how, holds) => {
    const at = daemonOf();
    const here = row("run-old", { folders: [at.project] });
    const pc = machine({ 300: { marker: here.marker, on: "EPERM" } });
    const stop = new AbortController();
    const census = async (markers: readonly string[]) => {
      if (how === "stopped") stop.abort("user_cancelled");
      return pc.census.census(markers);
    };
    at.restart([here], { ...pc, census: { ...pc.census, census } });
    const thrown = await at.start({ ...message, mode: "plan" }, stop.signal, holds).then(
      () => undefined,
      (error: unknown) => error,
    );
    const job: JobRecord = { id: "job-next", state: "running", params: message, createdAt: "" };
    const turns: Array<Record<string, unknown>> = [];
    reportPreRunRefusal(
      await settleJobError({
        thrown,
        record: job,
        aborted: stop.signal.aborted,
        commands: {},
        update: (record, patch) => ({ ...record, ...patch }),
      }),
      (id, problem) =>
        turns.push({ id, answers_plan_run_id: "run-plan", enqueue_error: { ...problem } }),
    );
    const code = how === "stopped" ? "user_cancelled" : "workspace_still_in_use";
    expect(turns).toMatchObject([{ enqueue_error: { code, retryable: !holds } }]);
    const sendAgain = () =>
      assertPlanAnswerSubmission({
        sourcePlanRunId: "run-plan",
        implementPlanRunId: null,
        mode: "plan",
        headRunId: "run-plan",
        threadRunIds: ["run-plan"],
        turns,
      });
    if (holds) expect(sendAgain).not.toThrow();
    else expect(sendAgain).toThrow("already submitted");
  });
});
