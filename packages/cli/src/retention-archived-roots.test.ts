// INV-034/035: recent history belongs to active projects and extant archives.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import { createRetentionRunner, type RetentionRunnerDeps } from "./retention-service.js";

import { afterEachClosed } from "./test-support/after-each-closed.js";

let root: string;
let sql: Awaited<ReturnType<typeof sqlFixture>>;
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "cx-archive-")));
  const config = join(root, "engine");
  vi.stubEnv("CLAUDEXOR_CONFIG_DIR", config);
  mkdirSync(config);
  sql = await sqlFixture(join(root, "sql"));
});
afterEachClosed(async () => {
  const owned = root;
  await sql.close();
  return () => {
    vi.unstubAllEnvs();
    rmSync(owned, { recursive: true, force: true });
  };
});

function seed(projectRoot: string, id: string, date = new Date("2020-01-01")) {
  const paths = new ArtifactStore(projectRoot).createRun(id);
  writeFileSync(join(paths.finalDir, "failure.yaml"), "terminal failure");
  utimesSync(paths.root, date, date);
  return paths.root;
}

function runner(nativeHomes?: RetentionRunnerDeps["nativeHomes"]) {
  return createRetentionRunner({
    projects: () => sql.graph.projects,
    threads: sql.graph.threads,
    daemonJobs: () => [],
    purgeThread: async () => {},
    hasPurgeLeftovers: () => false,
    nativeHomes,
  });
}

it.each(["archived-present", "active-missing", "archived-missing", "reregistered-active-missing"])(
  "applies default keep-last to %s while always preserving references",
  async (kind) => {
    const repo = join(root, "review-checkout");
    mkdirSync(repo);
    const project = sql.graph.projects.register({
      root: repo,
      idempotencyKey: "project",
      clientId: "fixture",
    }).project;
    if (kind === "reregistered-active-missing") {
      sql.graph.projects.unregister(project.id);
      sql.graph.projects.register({
        root: repo,
        idempotencyKey: "new-registration",
        clientId: "fixture",
      });
    }
    const thread = sql.graph.threads.createThread({ title: "reference", workspace: "in_place" });
    sql.graph.threads.createTurn(thread.id, "retain foreign evidence", { parentRunId: "held" });
    if (kind.endsWith("missing")) rmSync(repo, { recursive: true });
    if (kind === "archived-present") sql.graph.projects.unregister(project.id);
    if (kind === "archived-missing")
      expect(sql.graph.threads.quarantineGhostProjects()).toEqual([
        { projectId: project.id, root: repo, reason: "root_permanently_missing" },
      ]);
    const coldIds = Array.from(
      { length: kind === "archived-missing" ? 3 : 20 },
      (_, i) => `cold-${i}`,
    );
    const held = seed(repo, "held", new Date("2019-01-01"));
    for (const id of coldIds) seed(repo, id);
    const receipt = await runner()({ dry_run: false });
    expect(receipt.policy.keep_last_runs_per_project).toBe(20);
    expect(existsSync(join(held, "final", "failure.yaml"))).toBe(true);
    expect(receipt.kept.referenced).toBe(1);
    if (kind === "archived-missing") {
      expect(receipt.deleted_runs.map((run) => run.run_id).sort()).toEqual(coldIds);
      expect(receipt.kept.recent).toBe(0);
    } else {
      expect(receipt.deleted_runs).toEqual([]);
      expect(receipt.kept.recent).toBe(20);
    }
  },
);

for (const kind of ["ENOENT", "ENOTDIR", "EACCES"] as const) {
  it.skipIf(kind === "EACCES" && (process.platform === "win32" || process.getuid?.() === 0))(
    `continues both passes when an archived root reports ${kind}`,
    async () => {
      const parent = join(root, "parent");
      const repo = join(parent, "repo");
      try {
        mkdirSync(repo, { recursive: true });
        const project = sql.graph.projects.register({
          root: repo,
          idempotencyKey: "archive",
          clientId: "fixture",
        }).project;
        sql.graph.projects.unregister(project.id);
        const thread = sql.graph.threads.createThread({
          title: "foreign reference",
          workspace: "in_place",
        });
        sql.graph.threads.createTurn(thread.id, "keep evidence", { parentRunId: "archive-held" });
        const cold = seed(repo, "archive-cold");
        const held = seed(repo, "archive-held");
        if (kind === "EACCES") chmodSync(parent, 0o000);
        else {
          rmSync(parent, { recursive: true });
          if (kind === "ENOTDIR") writeFileSync(parent, "parent became a file");
        }
        const nativeHomes = vi.fn(async () => ({
          reports: [],
          errors: [],
          freedBytes: 0,
          truncated: false,
        }));
        const gc = runner(nativeHomes);
        for (let pass = 1; pass <= 2; pass++) {
          const neighbor = `neighbor-${pass}`;
          seed(join(root, "orphan"), neighbor);
          const receipt = await gc({ dry_run: false });
          expect(receipt.policy.keep_last_runs_per_project).toBe(20);
          expect(receipt.deleted_runs.map((run) => run.run_id).sort()).toEqual(
            pass === 1 && kind !== "EACCES" ? ["archive-cold", neighbor] : [neighbor],
          );
          expect(existsSync(join(held, "final", "failure.yaml"))).toBe(true);
          expect(existsSync(join(cold, "final", "failure.yaml"))).toBe(kind === "EACCES");
          if (kind === "EACCES") {
            expect(receipt.errors).toHaveLength(1);
            expect(receipt.errors[0]).toContain(repo);
            expect(receipt.errors[0]).toContain("EACCES");
            expect(receipt.errors[0]).toContain("keep-last preserved");
          } else expect(receipt.errors).toEqual([]);
        }
        expect(nativeHomes).toHaveBeenCalledTimes(2);
      } finally {
        if (kind === "EACCES") chmodSync(parent, 0o755);
      }
    },
  );
}
