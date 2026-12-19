import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { retentionProjects } from "./retention-projects.js";
import {
  noProjectRepoRoot,
  oneShotRuntimeDir,
  projectRuntimeDir,
  sha256,
  writePatchObject,
} from "@claudexor/util";
import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import { createRetentionRunner } from "./retention-service.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";
import { threadPurgeOwner } from "./thread-purge.js";

let root: string;
let configBefore: string | undefined;
let sql: Awaited<ReturnType<typeof sqlFixture>>;
const old = new Date("2020-01-01");
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "cx-retention-inventory-")));
  configBefore = process.env.CLAUDEXOR_CONFIG_DIR;
  process.env.CLAUDEXOR_CONFIG_DIR = join(root, "engine");
  mkdirSync(process.env.CLAUDEXOR_CONFIG_DIR);
  sql = await sqlFixture(join(root, "sql"));
});
afterEachClosed(async () => {
  await sql?.close();
  return () => {
    if (configBefore === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = configBefore;
    rmSync(root, { recursive: true, force: true });
  };
});
function repo(name: string) {
  const path = join(root, name);
  mkdirSync(path);
  return path;
}
function run(repoRoot: string, id: string, terminal = true) {
  const path = join(new ArtifactStore(repoRoot).runsDir(), id);
  mkdirSync(join(path, "final"), { recursive: true });
  if (terminal) writeFileSync(join(path, "final", "failure.yaml"), "terminal failure");
  utimesSync(path, old, old);
  return path;
}
function runner(cap?: number, threads = sql.graph.threads) {
  return createRetentionRunner({
    projects: () => sql.graph.projects,
    threads,
    daemonJobs: () => [],
    purgeThread: async () => {
      throw new Error("unexpected purge");
    },
    hasPurgeLeftovers: () => false,
    maxDeletionsPerPass: cap,
  });
}
/** Containers older than the pass: only an aged empty one may go (retention-directories). */
function ageDirectories(path: string) {
  for (const entry of readdirSync(path, { withFileTypes: true }))
    if (entry.isDirectory()) ageDirectories(join(path, entry.name));
  utimesSync(path, old, old);
}
/** A thread on a disposable root: what `scope.ephemeral` leaves, no registration (#503). */
function disposableThread(name: string) {
  const disposable = repo(name);
  const thread = sql.graph.threads.createThread({
    title: name,
    repoRoot: disposable,
    workspace: "in_place",
    ephemeral: true,
  });
  expect(sql.graph.projects.list()).toEqual([]);
  const runtime = projectRuntimeDir(disposable);
  const lane = join(runtime, "lanes", thread.id, "default", "home");
  mkdirSync(lane, { recursive: true });
  const end = async () => {
    sql.graph.threads.trashThread(thread.id);
    await threadPurgeOwner(
      sql.graph.threads,
      noProjectRepoRoot(),
      sql.graph.purgeFiles,
    ).purgeThread(thread.id);
    expect(existsSync(join(runtime, "lanes", thread.id))).toBe(false);
  };
  return { disposable, thread, runtime, lane, end };
}
it("retires an unregistered thread namespace as its thread, run and envelope end (#503)", async () => {
  const { disposable, thread, runtime, lane, end } = disposableThread("thread-owned");
  const turn = sql.graph.threads.createTurn(thread.id, "prompt");
  sql.graph.threads.bindTurnRun(turn.id, "thread-run");
  const tree = run(disposable, "thread-run");
  const envelope = join(runtime, "workspaces", "task-one", "a01");
  mkdirSync(join(envelope, "home"), { recursive: true });
  const gc = runner();

  // The live thread owns its run and lane, however old: this is persistent thread state.
  const alive = await gc({ dry_run: false });
  expect(alive.deleted_runs).toEqual([]);
  expect(alive.kept.referenced).toBe(1);
  expect(existsSync(join(tree, "final"))).toBe(true);
  expect(existsSync(lane)).toBe(true);

  await end();
  const purged = await gc({ dry_run: false });
  expect(purged.deleted_runs.map((row) => row.run_id)).toEqual(["thread-run"]);
  expect(existsSync(join(tree, "final"))).toBe(false);
  // An envelope belongs to its own lifecycle owner: retention never reaches into it.
  expect(existsSync(join(envelope, "home"))).toBe(true);
  ageDirectories(runtime);
  await gc({ dry_run: false });
  expect(existsSync(join(envelope, "home"))).toBe(true);

  rmSync(envelope, { recursive: true });
  ageDirectories(runtime);
  await gc({ dry_run: false });
  // Everything is gone but the limitation: a retired run keeps its tombstone, so readers
  // can answer run_expired_by_retention, and the namespace directory stays for it.
  expect(readdirSync(runtime)).toEqual(["runs"]);
  expect(readdirSync(join(runtime, "runs"))).toEqual(["thread-run"]);
  expect(readdirSync(tree)).toEqual(["tombstone.yaml"]);
});
it("removes an unregistered thread namespace outright when no run retired in it (#503)", async () => {
  const { runtime, end } = disposableThread("never-ran");
  await end();
  ageDirectories(runtime);
  await runner()({ dry_run: false });
  expect(existsSync(runtime)).toBe(false);
});
it("reclaims old unregistered runs, preserves unproven and young runs, previews without writes", async () => {
  const project = repo("ghost");
  const ids = ["orphan-0", "orphan-1", "orphan-2"];
  const expired = ids.map((id) => run(project, id));
  const unknown = run(project, "unknown", false);
  const young = run(project, "young");
  utimesSync(young, new Date(), new Date());
  const gc = runner();
  const preview = await gc({ dry_run: true });
  expect(preview.deleted_runs.map((row) => row.run_id).sort()).toEqual(ids);
  for (const row of preview.deleted_runs) expect(row.project_root).toBe(projectRuntimeDir(project));
  for (const path of expired) expect(existsSync(join(path, "final", "failure.yaml"))).toBe(true);
  const result = await gc({ dry_run: false });
  expect(result.policy.keep_last_runs_per_project).toBe(20);
  expect(result.deleted_runs.map((row) => row.run_id).sort()).toEqual(ids);
  expect(result.kept.recent).toBe(0);
  for (const [index, path] of expired.entries()) {
    expect(existsSync(join(path, "tombstone.yaml"))).toBe(true);
    expect(readFileSync(join(path, "tombstone.yaml"), "utf8")).toContain(ids[index]);
    expect(existsSync(join(path, "final"))).toBe(false);
  }
  expect(existsSync(unknown)).toBe(true);
  expect(existsSync(join(young, "final"))).toBe(true);
});
it("retains archived thread lineage and pending interactions while deleting an unreferenced neighbor", async () => {
  writeFileSync(
    join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
    "retention:\n  keep_last_runs_per_project: 0\n",
  );
  const projectRoot = repo("archived");
  const project = sql.graph.projects.register({
    root: projectRoot,
    clientId: "test",
    idempotencyKey: "project",
  }).project;
  const thread = sql.graph.threads.createThread({
    title: "retained",
    repoRoot: projectRoot,
    workspace: "in_place",
  });
  const turn = sql.graph.threads.createTurn(thread.id, "prompt", {
    parentRunId: "parent",
    answersPlanRunId: "answer",
    planRunId: "plan",
  });
  sql.graph.threads.bindTurnRun(turn.id, "bound");
  for (const id of ["parent", "answer", "plan", "bound", "pending", "unreferenced"])
    run(projectRoot, id);
  const pid = sql.graph.projects.partition(project.id)!.pid;
  sql.store
    .prepare("INSERT INTO interaction(id,pid,run_id,state,request) VALUES(?,?,?,?,?)")
    .run("pending", pid, "pending", "pending", Buffer.from("{}"));
  sql.graph.projects.unregister(project.id);
  expect(sql.graph.threads.listThreads()).toEqual([]);
  const result = await runner()({ dry_run: false });
  expect(result.deleted_runs.map((row) => row.run_id)).toEqual(["unreferenced"]);
  expect(result.kept.referenced).toBe(5);
});

it.each(["active", "archived", "missing-active", "no-project"])(
  "keeps three old %s runs with the default keep-last policy",
  async (kind) => {
    const projectRoot = kind === "no-project" ? noProjectRepoRoot() : repo(kind);
    if (kind !== "no-project") {
      const project = sql.graph.projects.register({
        root: projectRoot,
        clientId: "test",
        idempotencyKey: kind,
      }).project;
      if (kind.endsWith("archived")) sql.graph.projects.unregister(project.id);
      if (kind.startsWith("missing-")) rmSync(projectRoot, { recursive: true });
    }
    const paths = [0, 1, 2].map((n) => run(projectRoot, `owned-${n}`));
    const result = await runner()({ dry_run: false });
    expect(result.policy.keep_last_runs_per_project).toBe(20);
    expect(result.deleted_runs).toEqual([]);
    expect(result.kept.recent).toBe(3);
    for (const path of paths) expect(existsSync(join(path, "final", "failure.yaml"))).toBe(true);
  },
);

it("keeps an orphan's referenced run while retiring its unreferenced neighbors at default keep-last", async () => {
  const projectRoot = repo("referenced-orphan");
  const thread = sql.graph.threads.createThread({
    title: "retained",
    workspace: "in_place",
  });
  sql.graph.threads.createTurn(thread.id, "continue", { parentRunId: "held" });
  rmSync(projectRoot, { recursive: true });
  const held = run(projectRoot, "held");
  for (const id of ["expired-a", "expired-b"]) run(projectRoot, id);
  const gc = runner();
  const preview = await gc({ dry_run: true });
  expect(preview.deleted_runs.map((row) => row.run_id).sort()).toEqual(["expired-a", "expired-b"]);
  const result = await gc({ dry_run: false });
  expect(result.policy.keep_last_runs_per_project).toBe(20);
  expect(result.deleted_runs.map((row) => row.run_id).sort()).toEqual(["expired-a", "expired-b"]);
  expect(result.kept.referenced).toBe(1);
  expect(existsSync(join(held, "final", "failure.yaml"))).toBe(true);
});
it("fails closed on corrupt archived thread references before deleting any namespace", async () => {
  const projectRoot = repo("broken");
  const project = sql.graph.projects.register({
    root: projectRoot,
    clientId: "test",
    idempotencyKey: "project",
  }).project;
  const thread = sql.graph.threads.createThread({
    title: "broken",
    repoRoot: projectRoot,
    workspace: "in_place",
  });
  sql.graph.projects.unregister(project.id);
  const row = sql.store.prepare("SELECT pid,body FROM thread WHERE id=?").get(thread.id) as {
    pid: number;
    body: Uint8Array;
  };
  const update = sql.store.prepare("UPDATE thread SET body=? WHERE id=?");
  update.run(Buffer.from("bad json"), thread.id);
  const path = run(repo("other"), "otherwise-deletable");
  await expect(runner()({ dry_run: false })).rejects.toThrow(
    `retention thread ${thread.id} in partition ${row.pid}`,
  );
  expect(existsSync(join(path, "final"))).toBe(true);
  update.run(row.body, thread.id);
  const result = await runner()({ dry_run: false });
  expect(result.deleted_runs.map((row) => row.run_id)).toEqual(["otherwise-deletable"]);
});
it.each(["healthy", "recovery_required"])(
  "keeps a linked namespace and checks its plain neighbour (%s)",
  async (state) => {
    let protectedRun: string | undefined;
    if (state === "recovery_required") {
      const projectRoot = repo("recovery-pending");
      const { project } = sql.graph.projects.register({
        root: projectRoot,
        clientId: "test",
        idempotencyKey: "project",
      });
      sql.store
        .prepare("UPDATE partition SET status='recovery_required' WHERE id=?")
        .run(sql.graph.projects.partition(project.id)!.pid);
      protectedRun = run(projectRoot, "protected");
    }
    const ordinary = run(repo("ordinary"), "retired");
    const outside = repo("outside");
    const target = join(outside, "runs", "old", "final");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "failure.yaml"), "keep");
    utimesSync(join(outside, "runs", "old"), old, old);
    symlinkSync(outside, projectRuntimeDir(repo("linked")), "dir");
    const result = await runner()({ dry_run: false });
    if (protectedRun) {
      expect(result.deleted_runs).toEqual([]);
      expect(result.holds).toContainEqual(expect.objectContaining({ class: "recovery_pending" }));
      expect(existsSync(join(protectedRun, "final"))).toBe(true);
      expect(existsSync(join(ordinary, "final"))).toBe(true);
    } else {
      expect(result.deleted_runs.map((row) => row.run_id)).toEqual(["retired"]);
      expect(result.errors).toEqual([
        expect.stringMatching(/^namespace .* kept: not a plain directory$/),
      ]);
    }
    expect(existsSync(join(target, "failure.yaml"))).toBe(true);
    expect(readFileSync(join(target, "failure.yaml"), "utf8")).toBe("keep");
  },
);

it("never walks a project's linked workspaces directory while its runs retire", async () => {
  const project = repo("linked-workspaces");
  const retired = run(project, "retired");
  const outside = repo("outside-workspaces");
  mkdirSync(join(outside, "task", "a01", "home"), { recursive: true });
  // Only an aged, empty container would have been removed if the link were followed.
  const exposed = join(outside, "empty");
  const plain = join(projectRuntimeDir(repo("plain")), "workspaces", "empty");
  for (const dir of [plain, exposed]) {
    mkdirSync(dir, { recursive: true });
    utimesSync(dir, old, old);
  }
  const link = join(projectRuntimeDir(project), "workspaces");
  symlinkSync(outside, link, "dir");

  const result = await runner()({ dry_run: false });

  expect(result.deleted_runs.map((row) => row.run_id)).toEqual(["retired"]);
  expect(existsSync(join(retired, "final"))).toBe(false);
  expect(existsSync(join(outside, "task", "a01", "home"))).toBe(true);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(existsSync(plain)).toBe(false);
  expect(existsSync(exposed)).toBe(true);
});

it("continues bounded passes until all eligible orphan runs retire", async () => {
  const projectRoot = repo("many");
  for (let i = 0; i < 5; i++) run(projectRoot, `run-${i}`);
  const gc = runner(2);
  expect((await gc({ dry_run: false })).deleted_runs).toHaveLength(2);
  expect(gc.hasMore!()).toBe(true);
  expect((await gc({ dry_run: false })).deleted_runs).toHaveLength(2);
  expect(gc.hasMore!()).toBe(true);
  expect((await gc({ dry_run: false })).deleted_runs).toHaveLength(1);
  expect(gc.hasMore!()).toBe(false);
});

it("keeps each capped receipt's continuation signal across queued manual passes", async () => {
  const projectRoot = repo("queued");
  for (let i = 0; i < 3; i++) run(projectRoot, `queued-${i}`);
  const gc = runner(2);
  const [scheduled, manual] = await Promise.all([gc({ dry_run: false }), gc({ dry_run: false })]);
  expect(scheduled.deleted_runs).toHaveLength(2);
  expect(manual.deleted_runs).toHaveLength(1);
  expect(gc.hasMore!(scheduled)).toBe(true);
  expect(gc.hasMore!(manual)).toBe(false);
  expect(gc.hasMore!()).toBe(false);
});

it("absorbs new SQL references during inventory while retiring unrelated runs", async () => {
  const projectRoot = repo("admission-during-inventory");
  const held = run(projectRoot, "new-reference");
  const cold = run(projectRoot, "unreferenced-neighbor");
  let admitted = false;
  const threads = new Proxy(sql.graph.threads, {
    get(target, key) {
      if (key === "retentionReferences")
        return async (...args: Parameters<typeof target.retentionReferences>) => {
          const snapshot = await target.retentionReferences(...args);
          if (!admitted)
            setImmediate(() => {
              const thread = target.createThread({
                title: "Admitted during inventory",
                workspace: "in_place",
              });
              target.createTurn(thread.id, "Continue retained work", {
                parentRunId: "new-reference",
              });
              admitted = true;
            });
          return snapshot;
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const gc = runner(undefined, threads);
  const interrupted = await gc({ dry_run: false });
  expect(admitted).toBe(true);
  expect(interrupted.deleted_runs.map((row) => row.run_id)).toEqual(["unreferenced-neighbor"]);
  expect(interrupted.errors).toEqual([]);
  expect(gc.hasMore!(interrupted)).toBe(false);
  expect(existsSync(join(held, "final"))).toBe(true);
  expect(existsSync(join(cold, "final"))).toBe(false);
  const resumed = await gc({ dry_run: false });
  expect(resumed.deleted_runs).toEqual([]);
  expect(resumed.kept.referenced).toBe(1);
  expect(existsSync(join(held, "final"))).toBe(true);
  expect(gc.hasMore!(resumed)).toBe(false);
});

it("invalidates the SQL snapshot for writes during its cooperative read and after it returns", async () => {
  const thread = sql.graph.threads.createThread({ title: "Snapshot", workspace: "in_place" });
  const pending = sql.graph.threads.retentionReferences();
  sql.graph.threads.createTurn(thread.id, "Admitted before inventory completed", {
    parentRunId: "held",
  });
  const earlier = await pending;
  try {
    expect(earlier.isCurrent()).toBe(false);
  } finally {
    earlier.close?.();
  }
  const current = await sql.graph.threads.retentionReferences();
  try {
    expect(current.isCurrent()).toBe(true);
    expect(current.referencedRunIds.has("held")).toBe(true);
    sql.graph.threads.createTurn(thread.id, "Admitted after inventory completed");
    expect(current.isCurrent()).toBe(false);
  } finally {
    current.close?.();
  }
});

it("limits maintenance listing to served threads while retaining unfinished purges with missing roots", async () => {
  const ids = new Map<string, string>();
  for (const kind of ["active", "archived", "missing", "purged"]) {
    const projectRoot = repo(`maintenance-${kind}`);
    const project = sql.graph.projects.register({
      root: projectRoot,
      clientId: "test",
      idempotencyKey: kind,
    }).project;
    const thread = sql.graph.threads.createThread({
      title: kind,
      repoRoot: projectRoot,
      workspace: "in_place",
    });
    ids.set(kind, thread.id);
    if (kind === "archived") sql.graph.projects.unregister(project.id);
    if (kind === "purged") {
      sql.graph.threads.trashThread(thread.id);
      sql.graph.threads.purgeThread(thread.id);
    }
    if (kind === "missing" || kind === "purged") rmSync(projectRoot, { recursive: true });
  }
  const listed = await sql.graph.threads.retentionThreads();
  expect(listed.map((thread) => thread.id).sort()).toEqual(
    [ids.get("active"), ids.get("purged")].sort(),
  );
  expect(listed.find((thread) => thread.id === ids.get("purged"))!.state).toBe("purged");
});

it("keeps a non-directory no-project namespace without probing its children", async () => {
  const cold = run(repo("ordinary-with-invalid-no-project"), "cold");
  const invalid = projectRuntimeDir(noProjectRepoRoot());
  writeFileSync(invalid, "not a runtime directory");
  const receipt = await runner()({ dry_run: false });
  expect(receipt.deleted_runs.map((row) => row.run_id)).toEqual(["cold"]);
  expect(existsSync(join(cold, "tombstone.yaml"))).toBe(true);
  expect(readFileSync(invalid, "utf8")).toBe("not a runtime directory");
});

it("holds the shared anchor cleanup while a one-shot store is not a plain directory (#503)", async () => {
  const config = process.env.CLAUDEXOR_CONFIG_DIR!;
  const store = oneShotRuntimeDir();
  const runtime = projectRuntimeDir(repo("anchor-owner"));
  const path = join(runtime, "anchors", "objects", `${sha256("old anchor").slice(7)}.patch`);
  writePatchObject(runtime, path, "old anchor");
  utimesSync(path, old, old);
  const gc = runner();
  async function inventory() {
    const references = await sql.graph.threads.retentionReferences();
    try {
      const errors: string[] = [];
      const held = new Set<string>();
      const projects = await retentionProjects(
        references,
        noProjectRepoRoot(),
        new Set(),
        errors,
        undefined,
        held,
      );
      return { errors, held, oneShot: projects.filter((project) => project.root === store) };
    } finally {
      references.close?.();
    }
  }
  // A moved store: its surviving runs are not inventoried, so the anchors they name stay.
  const moved = join(config, "moved-one-shot");
  mkdirSync(join(moved, "runs"), { recursive: true });
  symlinkSync(moved, store);
  const symlinked = await inventory();
  expect(symlinked.oneShot).toEqual([]);
  expect([...symlinked.held]).toEqual([store]);
  expect(symlinked.errors).toEqual([
    `run store ${join(store, "runs")} kept: not a plain directory`,
  ]);

  await gc({ dry_run: false });
  expect(existsSync(path)).toBe(true);
  rmSync(store);
  mkdirSync(store);
  writeFileSync(join(store, "runs"), "not a run store");
  const file = await inventory();
  expect(file.oneShot).toEqual([]);
  expect([...file.held]).toEqual([store]);

  await gc({ dry_run: false });
  expect(existsSync(path)).toBe(true);
  // A plain store is inventoried as its own namespace and holds nothing.
  rmSync(join(store, "runs"));
  mkdirSync(join(store, "runs"));
  const plain = await inventory();
  expect(plain.held.size).toBe(0);
  expect(plain.errors).toEqual([]);
  expect(plain.oneShot).toEqual([
    {
      root: store,
      runsDir: join(store, "runs"),
      reviewsDir: null,
      keepLastRuns: false,
      namespaceMaintenance: true,
    },
  ]);
  await gc({ dry_run: false });
  expect(existsSync(path)).toBe(false);
});
