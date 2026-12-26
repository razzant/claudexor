import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { ProjectThreadPort, ProjectStorePort } from "@claudexor/daemon";
import { sqlActivityRecords, sqlRecordedRoots } from "./sql-daemon-queries.js";
import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import { ArtifactStore } from "@claudexor/artifact-store";
import { noProjectRepoRoot, projectRuntimeDir } from "@claudexor/util";
import { createRetentionRunner, scheduleStartupRetention } from "./retention-service.js";
import { createNativeHomeRetention } from "./native-home-retention.js";
import { createCodexAdapter } from "@claudexor/harness-codex";
import { CredentialProfile } from "@claudexor/schema";
import { threadPurgeOwner } from "./thread-purge.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";

const roots: string[] = [];
const sqlStores: Array<Awaited<ReturnType<typeof sqlFixture>>> = [];
let previousConfigDir: string | undefined;
let previousHome: string | undefined;

beforeEach(() => {
  // Run trees live in the per-project RUNTIME dir under the user config dir,
  // not inside the repo — scope it so fixtures never touch the real one.
  previousConfigDir = process.env.CLAUDEXOR_CONFIG_DIR;
  previousHome = process.env.HOME;
  const configDir = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-retention-cfg-")));
  roots.push(configDir);
  process.env.CLAUDEXOR_CONFIG_DIR = configDir;
  // keep_last_runs_per_project defaults to 20 — a single aged run would be
  // spared as "recent". These tests are about the health/serialization gates,
  // so the keep-N sparing (covered in retention.test.ts) is set aside.
  writeFileSync(join(configDir, "config.yaml"), "retention:\n  keep_last_runs_per_project: 0\n");
});

afterEachClosed(async () => {
  // This test's entries, taken before its closes: a later test never removes them.
  const ownedRoots = roots.splice(0);
  for (const sql of sqlStores.splice(0).reverse()) await sql.close();
  return () => {
    if (previousConfigDir === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = previousConfigDir;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    for (const root of ownedRoots) rmSync(root, { recursive: true, force: true });
  };
});

/** A project root whose runtime dir holds one long-terminal run tree. */
function projectWithAgedRun(runId: string): string {
  const root = mkdtempSync(join(tmpdir(), "claudexor-retention-svc-"));
  roots.push(root);
  const runDir = join(new ArtifactStore(root).runsDir(), runId);
  mkdirSync(join(runDir, "final"), { recursive: true });
  writeFileSync(join(runDir, "final", "summary.md"), "# done\n");
  return root;
}

type FakeThread = {
  id: string;
  run_ids: string[];
  state?: string;
  purge_after?: string | null;
  repo?: { root: string } | null;
  workspace?: { mode: string };
};

/** A project root whose runtime dir still holds a thread's isolated worktree
 * dir and a lane home (what the purge owner deletes). */
function projectWithThreadDirs(threadId: string): string {
  const root = mkdtempSync(join(tmpdir(), "claudexor-retention-purge-"));
  roots.push(root);
  const runtime = projectRuntimeDir(root);
  mkdirSync(join(runtime, "threads", threadId, "tree"), { recursive: true });
  writeFileSync(join(runtime, "threads", threadId, "tree", "unapplied.txt"), "work\n");
  mkdirSync(join(runtime, "lanes", threadId, "claude-default", "home"), { recursive: true });
  return root;
}

const worktreeDir = (root: string, threadId: string) =>
  join(projectRuntimeDir(root), "threads", threadId);

function deps(input: {
  projectRoots: string[];
  healthyRoots: string[];
  threads?: FakeThread[];
  records: Array<{ runId?: string; state: string; finishedAt?: string; params?: unknown }>;
  purged?: string[];
  /** Directory errors the purge owner throws AFTER journaling `purged`, per
   * thread and in attempt order (the real owner journals first, then deletes). */
  cleanupErrors?: Record<string, Error[]>;
}) {
  const projects = {
    list: () => input.projectRoots.map((root, i) => ({ id: `p${i}`, root })),
  } as unknown as ProjectStorePort;
  let rows: FakeThread[] = input.threads ?? [];
  const threads = {
    healthyProjectRoots: () => input.healthyRoots,
    retentionThreads: async () => rows.slice(),
    retentionReferences: async (ignored = new Set<string>()) => ({
      isCurrent: () => true,
      projectRoots: input.projectRoots,
      registeredProjectRoots: new Set(input.projectRoots),
      protectedProjectRoots: new Set(
        input.projectRoots.filter((root) => !input.healthyRoots.includes(root)),
      ),
      referencedRunIds: new Set(
        rows
          .filter((row) => row.state !== "purged" && !ignored.has(row.id))
          .flatMap((row) => row.run_ids),
      ),
      nativeSessions: new Map(),
      records: input.records.filter((row) => row.runId),
    }),
    // Like the store, a purged thread drops out of every listing; only the
    // retention pass lists it, to finish a cleanup that failed.
    listThreads: () => rows.filter((thread) => thread.state !== "purged"),
    getThread: (id: string) => rows.find((thread) => thread.id === id),
  } as unknown as ProjectThreadPort;
  return {
    projects: () => projects,
    threads,
    daemonJobs: async () => input.records,
    purgeThread: async (id: string) => {
      rows = rows.map((thread) => (thread.id === id ? { ...thread, state: "purged" } : thread));
      const error = input.cleanupErrors?.[id]?.shift();
      if (error) throw error;
      const thread = rows.find((row) => row.id === id);
      if (thread?.repo) {
        for (const dir of ["threads", "lanes"]) {
          rmSync(join(projectRuntimeDir(thread.repo.root), dir, id), {
            recursive: true,
            force: true,
          });
        }
      }
      input.purged?.push(id);
      return { id, state: "purged" };
    },
    // The REAL leftover check of the purge owner, over the directories above.
    hasPurgeLeftovers: threadPurgeOwner(threads, noProjectRepoRoot()).hasPurgeLeftovers,
  };
}

const ancient = new Date(Date.now() - 400 * 24 * 3600 * 1000).toISOString();

describe("retention service composition", () => {
  it("selects generation ownership from the real default and override roots", async () => {
    const home = mkdtempSync(join(tmpdir(), "claudexor-retention-home-"));
    roots.push(home);
    process.env.HOME = home;
    delete process.env.CLAUDEXOR_CONFIG_DIR;
    const defaultRoot = join(home, ".claudexor");
    for (const name of ["v1", "v2", "v3"]) mkdirSync(join(defaultRoot, name), { recursive: true });
    writeFileSync(
      join(defaultRoot, "v3", "config.yaml"),
      "retention:\n  keep_last_runs_per_project: 0\n",
    );

    const defaultReceipt = await createRetentionRunner(
      deps({ projectRoots: [], healthyRoots: [], records: [] }),
    )({ dry_run: true, data_root_report: true });
    expect(defaultReceipt.data_root_unrecognized).toEqual(["v1"]);

    const overrideRoot = mkdtempSync(join(tmpdir(), "claudexor-retention-override-"));
    roots.push(overrideRoot);
    process.env.CLAUDEXOR_CONFIG_DIR = overrideRoot;
    for (const name of ["v1", "v2", "v3"]) {
      mkdirSync(join(overrideRoot, name), { recursive: true });
    }
    writeFileSync(
      join(overrideRoot, "config.yaml"),
      "retention:\n  keep_last_runs_per_project: 0\n",
    );

    const overrideReceipt = await createRetentionRunner(
      deps({ projectRoots: [], healthyRoots: [], records: [] }),
    )({ dry_run: true, data_root_report: true });
    expect(overrideReceipt.data_root_unrecognized).toEqual(["v1", "v2", "v3"]);
  });

  it("serializes concurrent passes — two never run at once", async () => {
    // Pinned on the property itself, not on its side effects: the tombstone
    // guard makes overlapping passes idempotent on DISK regardless, so a
    // deletion-count assertion would pass with no serialization at all. This
    // observes concurrency directly through a dep the pass must call.
    const root = projectWithAgedRun("run-serial");
    let active = 0;
    let peak = 0;
    const base = deps({
      projectRoots: [root],
      healthyRoots: [root],
      records: [{ runId: "run-serial", state: "succeeded", finishedAt: ancient }],
    });
    const runner = createRetentionRunner({
      ...base,
      threads: {
        ...base.threads,
        retentionThreads: async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 10));
          try {
            return await base.threads.retentionThreads();
          } finally {
            active -= 1;
          }
        },
      },
    });
    // The startup pass and an operator `gc` firing together.
    await Promise.all([runner({ dry_run: true }), runner({ dry_run: true })]);
    expect(peak).toBe(1);
  });
});

describe("expired trash purge in the retention pass (owner decision E2)", () => {
  const past = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const future = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  const trashThreads: FakeThread[] = [
    { id: "t-expired", run_ids: ["run-trash-only"], state: "trashed", purge_after: past },
    { id: "t-fresh", run_ids: ["run-fresh"], state: "trashed", purge_after: future },
    { id: "t-active", run_ids: [], state: "active", purge_after: null },
  ];

  it.each([true, false])(
    "purges only expired trash (disclosure requested: %s)",
    async (disclose) => {
      const purged: string[] = [];
      const runner = createRetentionRunner(
        deps({ projectRoots: [], healthyRoots: [], threads: trashThreads, records: [], purged }),
      );
      const receipt = await runner(
        disclose ? { dry_run: false, trash_purge_report: true } : { dry_run: false },
      );
      expect(purged).toEqual(["t-expired"]);
      expect(receipt.errors).toEqual([]);
      if (disclose) expect(receipt.purged_threads).toEqual(["t-expired"]);
      else {
        expect(receipt).not.toHaveProperty("purged_threads");
        expect(receipt).not.toHaveProperty("purge_leftovers");
      }
    },
  );

  it("dry run lists expired trash, deletes nothing, and previews its runs as unreferenced", async () => {
    const root = projectWithAgedRun("run-trash-only");
    const freshRun = join(new ArtifactStore(root).runsDir(), "run-fresh");
    mkdirSync(join(freshRun, "final"), { recursive: true });
    writeFileSync(join(freshRun, "final", "summary.md"), "# done\n");
    const purged: string[] = [];
    const receipt = await createRetentionRunner(
      deps({
        projectRoots: [root],
        healthyRoots: [root],
        threads: trashThreads,
        records: [
          { runId: "run-trash-only", state: "succeeded", finishedAt: ancient },
          { runId: "run-fresh", state: "succeeded", finishedAt: ancient },
        ],
        purged,
      }),
    )({ dry_run: true, trash_purge_report: true });
    expect(purged).toEqual([]);
    expect(receipt.purged_threads).toEqual(["t-expired"]);
    // The would-be-purged thread no longer protects its run in the preview;
    // the still-restorable trashed thread keeps protecting its own.
    expect(receipt.deleted_runs.map((d) => d.run_id)).toEqual(["run-trash-only"]);
    expect(receipt.kept.referenced).toBe(1);
    for (const id of ["run-trash-only", "run-fresh"]) {
      const dir = join(new ArtifactStore(root).runsDir(), id);
      expect(existsSync(join(dir, "tombstone.yaml"))).toBe(false);
      expect(readFileSync(join(dir, "final", "summary.md"), "utf8")).toBe("# done\n");
    }
  });

  it("sees a live turn through the in-process activity projection the daemon feeds it", async () => {
    const sqlRoot = realpathSync(mkdtempSync(join(tmpdir(), "retention-sql-")));
    roots.push(sqlRoot);
    const sql = await sqlFixture(sqlRoot);
    sqlStores.push(sql);
    const commands = sql.graph.commands.current();
    commands.accept({
      id: "job-turn",
      params: { threadId: "t-expired", mode: "ask", scope: { kind: "none" }, prompt: "p" },
      idempotencyKey: "turn",
      clientId: "fixture",
    });
    const turn = (state: "running" | "succeeded") => {
      commands.update("job-turn", { runId: "run-turn", state });
      return sqlActivityRecords(sql.store);
    };
    for (const records of [
      turn("running"),
      [{ state: "running", params: { threadId: "t-expired", mode: "ask" } }],
    ]) {
      const purged: string[] = [];
      const kept = await createRetentionRunner(
        deps({
          projectRoots: [],
          healthyRoots: [],
          threads: trashThreads,
          records,
          purged,
        }),
      )({ dry_run: false, trash_purge_report: true });
      expect(purged).toEqual([]);
      expect(kept.purged_threads).toEqual([]);
      expect(kept.errors).toEqual(["expired trash thread t-expired kept: a turn is still running"]);
    }
    // A finished turn no longer holds the expired thread back.
    const preview = await createRetentionRunner(
      deps({
        projectRoots: [],
        healthyRoots: [],
        threads: trashThreads,
        records: turn("succeeded"),
      }),
    )({ dry_run: true, trash_purge_report: true });
    expect(preview.purged_threads).toEqual(["t-expired"]);
  });

  it.each([
    ["trashed", "t-expired"],
    ["purged", "t-locked"],
  ] as const)("retries directory cleanup after failure on a %s thread", async (state, id) => {
    const root = projectWithThreadDirs(id);
    const tree = worktreeDir(root, id);
    const lane = join(projectRuntimeDir(root), "lanes", id);
    expect(existsSync(lane)).toBe(true);
    const purged: string[] = [];
    const error =
      state === "trashed"
        ? new Error("worktree removal failed")
        : Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${tree}'`), {
            code: "ENOTEMPTY",
          });
    const runner = createRetentionRunner(
      deps({
        projectRoots: [root],
        healthyRoots: [root],
        threads: [
          {
            id,
            run_ids: [],
            state,
            ...(state === "trashed" ? { purge_after: past } : {}),
            repo: { root },
            workspace: { mode: "isolated" },
          },
        ],
        records: [],
        purged,
        cleanupErrors: { [id]: [error] },
      }),
    );
    const sweep = () => runner({ dry_run: false, trash_purge_report: true });
    const first = await sweep();
    expect(first.purged_threads).toEqual([]);
    expect(first.purge_leftovers).toEqual([]);
    expect(first.errors).toEqual([
      state === "trashed"
        ? "expired trash thread t-expired: worktree removal failed"
        : `purged thread t-locked cleanup: ${error.message}`,
    ]);
    expect(existsSync(tree)).toBe(true);

    const second = await sweep();
    expect(second.purge_leftovers).toEqual([id]);
    expect(second.errors).toEqual([]);
    expect(existsSync(tree)).toBe(false);
    expect(existsSync(lane)).toBe(false);
    expect(purged).toEqual([id]);

    expect((await sweep()).purge_leftovers).toEqual([]);
    expect(purged).toEqual([id]);
  });

  it("hands the purge owner the pass's own cancellation signal, for an unfinished purge and for expired trash", async () => {
    const root = projectWithThreadDirs("t-unfinished");
    const isolated = { repo: { root }, workspace: { mode: "isolated" } };
    const bindings = deps({
      projectRoots: [root],
      healthyRoots: [root],
      threads: [
        { id: "t-unfinished", run_ids: [], state: "purged", ...isolated },
        { id: "t-expired", run_ids: [], state: "trashed", purge_after: past, ...isolated },
      ],
      records: [],
    });
    const owner = bindings.purgeThread;
    let passSignal: AbortSignal | undefined;
    const seen: Array<{ id: string; signal: AbortSignal | undefined }> = [];
    const receipt = await createRetentionRunner({
      ...bindings,
      threads: {
        ...bindings.threads,
        retentionThreads: async (signal) => {
          passSignal = signal;
          return bindings.threads.retentionThreads(signal);
        },
      },
      purgeThread: async (id, signal) => {
        seen.push({ id, signal });
        return owner(id);
      },
    })({ dry_run: false, trash_purge_report: true });
    expect(receipt.purge_leftovers).toEqual(["t-unfinished"]);
    expect(receipt.purged_threads).toEqual(["t-expired"]);
    expect(seen.map(({ id }) => id)).toEqual(["t-unfinished", "t-expired"]);
    expect(passSignal).toBeInstanceOf(AbortSignal);
    expect(seen[0]!.signal).toBe(passSignal);
    expect(seen[1]!.signal).toBe(seen[0]!.signal);
  });

  it("dry run lists an unfinished purge without deleting; a finished purge is left alone", async () => {
    const root = projectWithThreadDirs("t-leftover");
    const purged: string[] = [];
    const isolated = { repo: { root }, workspace: { mode: "isolated" } };
    const receipt = await createRetentionRunner(
      deps({
        projectRoots: [root],
        healthyRoots: [root],
        threads: [
          { id: "t-leftover", run_ids: [], state: "purged", ...isolated },
          { id: "t-done", run_ids: [], state: "purged", ...isolated },
        ],
        records: [],
        purged,
      }),
    )({ dry_run: true, trash_purge_report: true });
    expect(receipt.purge_leftovers).toEqual(["t-leftover"]);
    expect(purged).toEqual([]);
    expect(existsSync(worktreeDir(root, "t-leftover"))).toBe(true);
  });

  it("the startup pass requests the trash disclosure and logs the purge count", async () => {
    const logDir = mkdtempSync(join(tmpdir(), "claudexor-retention-log-"));
    roots.push(logDir);
    const logPath = join(logDir, "daemon.log");
    const requests: unknown[] = [];
    const runner = createRetentionRunner(
      deps({ projectRoots: [], healthyRoots: [], threads: trashThreads, records: [] }),
    );
    const stop = scheduleStartupRetention(
      async (request) => {
        requests.push(request);
        return runner(request);
      },
      { logPath, shuttingDown: () => false, delayMs: 0 },
    );
    const readLog = () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "");
    for (let i = 0; i < 500 && !readLog().includes("retention:"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(requests).toEqual([
      { dry_run: false, trash_purge_report: true, native_home_report: true },
    ]);
    expect(readLog()).toContain("1 expired trash threads");
    await stop();
  });
});

it("rechecks current trash state after inventory before invoking the purge owner", async () => {
  const row: FakeThread = {
    id: "restored-during-inventory",
    run_ids: [],
    state: "trashed",
    purge_after: ancient,
  };
  const purged: string[] = [];
  const rows = [row, { ...row, id: "still-expired" }];
  const bindings = deps({ projectRoots: [], healthyRoots: [], records: [], threads: rows, purged });
  bindings.daemonJobs = async () => {
    // Replace the stored row without updating the snapshot the pass already read.
    rows[0] = { ...row, state: "active" };
    return [];
  };
  const receipt = await createRetentionRunner(bindings)({
    dry_run: false,
    trash_purge_report: true,
  });
  expect(purged).toEqual(["still-expired"]);
  expect(receipt.purged_threads).toEqual(["still-expired"]);
});

it("requests fast continuation at a deletion cap and waits after a namespace hold or native error", async () => {
  const root = projectWithAgedRun("run-held");
  // 1. Held namespace -> hasMore is false (waits for hourly revisit, no 1s tight loop!)
  const heldRunner = createRetentionRunner(
    deps({
      projectRoots: [root],
      healthyRoots: [],
      records: [{ runId: "run-held", state: "succeeded", finishedAt: ancient }],
    }),
  );
  const heldReceipt = await heldRunner({ dry_run: false });
  expect(heldReceipt.held.roots).toBe(1);
  expect(heldRunner.hasMore!(heldReceipt)).toBe(false);

  // 2. Native home error/veto -> hasMore is false!
  const nativeVetoRunner = createRetentionRunner({
    ...deps({ projectRoots: [], healthyRoots: [], records: [] }),
    nativeHomes: async () => {
      throw new Error("native home busy");
    },
  });
  const vetoReceipt = await nativeVetoRunner({ dry_run: false });
  expect(vetoReceipt.errors).toContain("native home retention stopped: Error: native home busy");
  expect(vetoReceipt.truncated).toBe(true);
  expect(nativeVetoRunner.hasMore!(vetoReceipt)).toBe(false);

  // 3. Batch cap hit with remaining candidates -> hasMore is true!
  const capRoot = projectWithAgedRun("run-cap-1");
  const secondRun = join(new ArtifactStore(capRoot).runsDir(), "run-cap-2");
  mkdirSync(join(secondRun, "final"), { recursive: true });
  writeFileSync(join(secondRun, "final", "summary.md"), "# done\n");
  const cappedRunner = createRetentionRunner({
    ...deps({
      projectRoots: [capRoot],
      healthyRoots: [capRoot],
      records: [
        { runId: "run-cap-1", state: "succeeded", finishedAt: ancient },
        { runId: "run-cap-2", state: "succeeded", finishedAt: ancient },
      ],
    }),
    maxDeletionsPerPass: 1,
  });
  const firstPass = await cappedRunner({ dry_run: false });
  expect(firstPass.deleted_runs).toHaveLength(1);
  expect(cappedRunner.hasMore!(firstPass)).toBe(true);
  const secondPass = await cappedRunner({ dry_run: false });
  expect(secondPass.deleted_runs).toHaveLength(1);
  expect(cappedRunner.hasMore!(secondPass)).toBe(false);
});

it("scopes sqlRecordedRoots to product commands via command_list without scanning model rows", async () => {
  const sqlRoot = realpathSync(mkdtempSync(join(tmpdir(), "startup-roots-sql-")));
  roots.push(sqlRoot);
  const sql = await sqlFixture(sqlRoot);
  sqlStores.push(sql);
  const prepared: string[] = [];
  const orig = sql.store.prepare.bind(sql.store);
  const proxy = new Proxy(sql.store, {
    get(target, key) {
      if (key !== "prepare") {
        const v = Reflect.get(target, key, target);
        return typeof v === "function" ? v.bind(target) : v;
      }
      return (query: string) => {
        prepared.push(query);
        return orig(query);
      };
    },
  });
  const startup = sqlRecordedRoots(proxy);
  expect(startup.projects()).toEqual([]);
  expect(startup.execution()).toEqual([]);
  expect(prepared).toHaveLength(2);
  for (const query of prepared) {
    const plan = (
      sql.store.prepare(`EXPLAIN QUERY PLAN ${query}`).all() as Array<{ detail: string }>
    )
      .map((r) => r.detail)
      .join("\n");
    expect(plan).toContain("USING INDEX command_list");
    expect(plan).not.toMatch(/^SCAN command$/m);
  }

  // At this storage boundary even a model row can carry these fields.
  for (const id of ["product-a", "product-b", "model"]) {
    const model = id === "model";
    sql.graph.commands.current().accept({
      id,
      clientId: "test",
      idempotencyKey: id,
      params: {
        ...(model ? { kind: "model" } : { mode: "ask" }),
        scope: { kind: "project", root: model ? "/irrelevant" : "/repo" },
        execution: { workspaceRoot: model ? "/other" : "/work" },
      },
    });
  }
  expect(
    sql.store
      .prepare("SELECT kind, live, count(*) AS n FROM command GROUP BY kind,live ORDER BY kind")
      .all(),
  ).toEqual([
    { kind: "model", live: 1, n: 1 },
    { kind: "product", live: 1, n: 2 },
  ]);
  expect(startup.projects()).toEqual(["/repo"]);
  expect(startup.execution()).toEqual(["/work"]);
});

it("drives native-home 1s continuation from shared budgetExhausted rather than per-home lineage holds", async () => {
  const defaultHome = join(process.env.CLAUDEXOR_CONFIG_DIR!, "native", "codex");
  mkdirSync(defaultHome, { recursive: true });
  const makeProfileHome = (name: string) => {
    const dir = join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", name);
    mkdirSync(join(dir, "sessions", "2020", "01", "01"), { recursive: true });
    return dir;
  };
  const writeRollout = (home: string, uuid: string, content: string) => {
    const file = join(
      home,
      "sessions",
      "2020",
      "01",
      "01",
      `rollout-2020-01-01T00-00-00-${uuid}.jsonl`,
    );
    writeFileSync(file, content);
    const oldDate = new Date("2020-01-01T00:00:00.000Z");
    utimesSync(file, oldDate, oldDate);
    return file;
  };

  // (a) Two profiles sharing maxDeletions = 1: profile 1 deletes 1 (truncated: false),
  //     profile 2 sees 0 remaining budget (deleted: 0, truncated: true, budgetExhausted: true) -> hasMore === true!
  const homeA = makeProfileHome("a");
  const homeB = makeProfileHome("b");
  const fileA = writeRollout(
    homeA,
    "00000000-0000-4000-8000-000000000001",
    '{"type":"session_meta","payload":{"id":"00000000-0000-4000-8000-000000000001"}}\n',
  );
  const fileB = writeRollout(
    homeB,
    "00000000-0000-4000-8000-000000000002",
    '{"type":"session_meta","payload":{"id":"00000000-0000-4000-8000-000000000002"}}\n',
  );
  const profiles = [
    CredentialProfile.parse({
      profile_id: "p-a",
      harness_id: "codex",
      display_name: "A",
      credential_kind: "config_dir_login",
      isolation_locator: homeA,
    }),
    CredentialProfile.parse({
      profile_id: "p-b",
      harness_id: "codex",
      display_name: "B",
      credential_kind: "config_dir_login",
      isolation_locator: homeB,
    }),
  ];
  const baseDeps = deps({ projectRoots: [], healthyRoots: [], records: [] });
  const exhaustedRunner = createRetentionRunner({
    ...baseDeps,
    nativeHomes: createNativeHomeRetention({
      threads: baseDeps.threads,
      isBusy: () => false,
      registry: () => new Map([["codex", createCodexAdapter()]]),
      profiles: () => profiles,
      maxDeletions: 1,
    }),
  });
  const rA = await exhaustedRunner({ dry_run: false, native_home_report: true });
  expect(existsSync(fileA)).toBe(false);
  expect(existsSync(fileB)).toBe(true);
  expect(rA.native_homes?.flatMap((h) => h.deleted_files)).toEqual([fileA]);
  expect(exhaustedRunner.hasMore!(rA)).toBe(true);
  const rB = await exhaustedRunner({ dry_run: false, native_home_report: true });
  expect(rB.native_homes?.flatMap((h) => h.deleted_files)).toEqual([fileB]);
  expect(existsSync(fileB)).toBe(false);
  expect(exhaustedRunner.hasMore!(rB)).toBe(false);

  // (b) 1 sole unreadable rollout deleted + 1 readable sibling deferred by lineage hold with 499 budget slots left ->
  //     receipt.truncated === true, yet budgetExhausted === false so hasMore === false!
  const homeHold = makeProfileHome("hold");
  const unreadable = writeRollout(
    homeHold,
    "00000000-0000-4000-8000-000000000011",
    "{corrupt-header\n",
  );
  const neighbor = writeRollout(
    homeHold,
    "00000000-0000-4000-8000-000000000012",
    '{"type":"session_meta","payload":{"id":"00000000-0000-4000-8000-000000000012"}}\n',
  );
  const holdRunner = createRetentionRunner({
    ...baseDeps,
    nativeHomes: createNativeHomeRetention({
      threads: baseDeps.threads,
      isBusy: () => false,
      registry: () => new Map([["codex", createCodexAdapter()]]),
      profiles: () => [
        CredentialProfile.parse({
          profile_id: "p-hold",
          harness_id: "codex",
          display_name: "Hold",
          credential_kind: "config_dir_login",
          isolation_locator: homeHold,
        }),
      ],
      maxDeletions: 500,
    }),
  });
  const rHold = await holdRunner({ dry_run: false, native_home_report: true });
  expect(existsSync(unreadable)).toBe(false);
  expect(existsSync(neighbor)).toBe(true);
  expect(rHold.native_homes?.flatMap((h) => h.deleted_files)).toEqual([unreadable]);
  expect(rHold.holds).toEqual([
    { class: "native_home_veto", count: 1, example: expect.stringContaining(unreadable) },
  ]);
  expect(rHold.truncated).toBe(true);
  expect(holdRunner.hasMore!(rHold)).toBe(false);
});
