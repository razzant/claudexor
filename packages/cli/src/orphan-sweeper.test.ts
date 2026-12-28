import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, win32 } from "node:path";
import {
  envelopeBaseOf,
  processStartTime,
  readEnvelopeCustody,
  WorkspaceManager,
} from "@claudexor/workspace";
import { oneShotRuntimeDir, projectRuntimeDir } from "@claudexor/util";
import { storeSegments, sweepOrphanWorkspaces } from "./orphan-sweeper.js";
import { sweepAndRemove } from "./test-support/sweep-and-remove.js";

vi.mock("@claudexor/workspace", async (original) => {
  const workspace = await original<typeof import("@claudexor/workspace")>();
  return { ...workspace, processStartTime: vi.fn(workspace.processStartTime) };
});

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "claudexor-sweep-"));
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "config", "user.email", "t@t"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "t"]);
  writeFileSync(join(dir, "a.txt"), "a\n");
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "commit", "-qm", "init"]);
  return dir;
}

function envelope(
  root: string,
  taskId: string,
  attemptId: string,
  owner?: { pid: number; started: string | null },
): string {
  const base = join(projectRuntimeDir(root), "workspaces", taskId, attemptId);
  mkdirSync(join(base, "tree"), { recursive: true });
  mkdirSync(join(base, "home"), { recursive: true });
  writeFileSync(join(base, "tree", "work.txt"), "in flight\n");
  if (owner) {
    writeFileSync(
      join(base, "owner.json"),
      JSON.stringify({
        ...owner,
        created_at: new Date().toISOString(),
        envelope_id: `env-${taskId}`,
        workspace_mode: "isolated",
        execution_root: root,
      }) + "\n",
    );
  }
  return base;
}

const DEAD = { pid: 999_999_990, started: "Thu Jan  1 00:00:00 1970" };

describe("crash-GC live-owner guard", () => {
  it("keeps envelopes whose recorded owner process is ALIVE or whose record names no root, and sweeps dead ones", async () => {
    const root = initRepo();
    try {
      // Live owner: this test process.
      const live = envelope(root, "task-live", "a01", {
        pid: process.pid,
        started: processStartTime(process.pid),
      });
      // Dead owner: a pid from the far end of the space.
      const dead = envelope(root, "task-dead", "a01", DEAD);
      // Without a record nothing names the tree to dispose against: kept and disclosed.
      const legacy = envelope(root, "task-legacy", "a01");

      const actions = await sweepAndRemove();

      expect(existsSync(live)).toBe(true);
      expect(existsSync(dead)).toBe(false);
      expect(existsSync(legacy)).toBe(true);
      expect(actions.join("\n")).toMatch(/kept envelope task-legacy\/a01 .*: no execution root/);
      expect(
        actions.some((a) => a.includes("kept envelope task-live/a01") && a.includes("live owner")),
      ).toBe(true);
      expect(actions.some((a) => a.includes("disposed orphan envelope task-dead/a01"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("judges an orphan without removing it: its removal is the caller's, for after admission", async () => {
    const root = initRepo();
    try {
      const dead = envelope(root, "task-dead", "a01", DEAD);
      writeFileSync(join(dead, "private-clone-v1"), "");
      const { actions, orphans } = await sweepOrphanWorkspaces();

      expect(existsSync(join(dead, "tree", "work.txt"))).toBe(true);
      expect(actions.some((a) => a.includes("task-dead"))).toBe(false);
      const removed = await Promise.all(orphans.map((r) => r(new AbortController().signal)));
      expect(removed.filter((a) => a.includes("task-dead"))).toEqual([
        `disposed orphan envelope task-dead/a01 under ${root}`,
      ]);
      expect(existsSync(dead)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const utc = "Thu Dec 24 20:47:47 2026";
  it.each([
    ["a different locale", "четверг, 24 декабря 2026 г. 20:47:47", utc, false],
    ["a different time zone", "Thu Dec 24 23:47:47 2026", utc, false],
    ["a possible pid reuse", utc, "Fri Dec 25 20:47:47 2026", false],
    ["a legacy marker without a start time", null, utc, false],
    ["no ps", utc, null, false],
    ["neither start time", null, null, false],
    ["EPERM and no ps", utc, null, true],
    ["matching start times", utc, utc, false],
  ] as const)(
    "keeps a live owner's work and scoped home across a 25h clock jump with %s",
    async (_, started, live, denied) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-sweep-clock-")));
      try {
        vi.stubEnv("CLAUDEXOR_CONFIG_DIR", join(root, "config"));
        for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, root);
        const probe = vi.spyOn(process, "kill").mockReturnValue(true);
        if (denied)
          probe.mockImplementation(() => {
            throw Object.assign(new Error("denied"), { code: "EPERM" });
          });
        vi.mocked(processStartTime).mockReturnValue(live);
        const written = new Date("2026-12-24T21:00:00Z");
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(written);
        const base = envelope(root, "task-clock", "a01", { pid: 123, started });
        writeFileSync(join(base, "private-clone-v1"), "");
        const auth = join(base, "home", ".codex", "auth.json");
        mkdirSync(dirname(auth));
        writeFileSync(auth, "{}");
        // Date is mocked, filesystem times are real. Age even the newest edit.
        const work = join(base, "tree", "work.txt");
        const edited = new Date("2026-12-24T21:15:00Z");
        utimesSync(work, edited, edited);
        for (const path of [
          auth,
          dirname(auth),
          join(base, "home"),
          dirname(work),
          join(base, "owner.json"),
          join(base, "private-clone-v1"),
          base,
        ])
          utimesSync(path, written, written);

        vi.setSystemTime(edited.getTime() + 25 * 60 * 60 * 1000);
        const { actions, orphans } = await sweepOrphanWorkspaces();
        const reason =
          started !== null && started === live
            ? "live owner pid 123"
            : "possible live owner pid 123 (start time unconfirmed)";
        expect(actions).toContain(`kept envelope task-clock/a01 under ${root}: ${reason}`);
        expect(probe).toHaveBeenCalledWith(123, 0);
        expect(orphans).toHaveLength(0);
        expect(readFileSync(work, "utf8")).toBe("in flight\n");
        expect(readFileSync(auth, "utf8")).toBe("{}");

        probe.mockImplementation(() => {
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        });
        expect(await sweepAndRemove()).toContain(
          `disposed orphan envelope task-clock/a01 under ${root}`,
        );
        expect(existsSync(base)).toBe(false);
        expect(existsSync(auth)).toBe(false);
      } finally {
        vi.useRealTimers();
        vi.mocked(processStartTime).mockReset();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("is strictly read-only on a clean root", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "claudexor-sweep-state-"));
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", stateDir);
    try {
      const actions = await sweepAndRemove();
      // The shared tmpdir ro-home sweep is environment-owned.
      expect(actions.filter((action) => !action.includes("stale tmp dir"))).toEqual([]);
      expect(readdirSync(stateDir)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("startup sweep removes a dead in-place run's marked artifact child and preserves siblings", async () => {
    const root = initRepo();
    try {
      const artifactRoot = join(root, ".claudexor-artifacts");
      mkdirSync(artifactRoot);
      const userFile = join(artifactRoot, "user-notes.txt");
      writeFileSync(userFile, "preserve me\n");
      const manager = new WorkspaceManager(root);
      const env = await manager.create({
        taskId: "task-inplace-orphan",
        attemptId: "a01",
        inPlace: true,
      });
      const owned = manager.ensureArtifactDirectory(env);
      writeFileSync(join(owned, "shot.png"), Buffer.from([0x89, 0x50]));
      const base = join(projectRuntimeDir(root), "workspaces", "task-inplace-orphan", "a01");
      const ownerPath = join(base, "owner.json");
      const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as Record<string, unknown>;
      writeFileSync(
        ownerPath,
        `${JSON.stringify({
          ...owner,
          pid: 999_999_990,
          started: "Thu Jan  1 00:00:00 1970",
        })}\n`,
      );
      const actions = await sweepAndRemove();

      expect(actions.some((action) => action.includes("task-inplace-orphan/a01"))).toBe(true);
      expect(existsSync(base)).toBe(false);
      expect(existsSync(owned)).toBe(false);
      expect(existsSync(artifactRoot)).toBe(true);
      expect(readFileSync(userFile, "utf8")).toBe("preserve me\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("crash-GC of the one-shot namespace (#503)", () => {
  /** An orphan a one-shot run left: its record names its execution root, its owner is dead. */
  function oneShotEnvelope(store: string, executionRoot: string): string {
    const base = join(store, "workspaces", "task-one", "a01");
    mkdirSync(join(base, "home"), { recursive: true });
    writeFileSync(
      join(base, "owner.json"),
      JSON.stringify({
        pid: 999_999_990,
        started: "Thu Jan  1 00:00:00 1970",
        created_at: new Date().toISOString(),
        envelope_id: "env-one",
        workspace_mode: "in_place",
        execution_root: executionRoot,
      }) + "\n",
    );
    return base;
  }
  const inConfig = async (run: (config: string, tree: string) => Promise<void>) => {
    const config = mkdtempSync(join(tmpdir(), "claudexor-sweep-config-"));
    const tree = initRepo();
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", config);
    try {
      await run(config, tree);
    } finally {
      vi.unstubAllEnvs();
      rmSync(config, { recursive: true, force: true });
      rmSync(tree, { recursive: true, force: true });
    }
  };

  it.each(["store", "workspaces"])("leaves a linked one-shot %s and its target intact", (level) =>
    inConfig(async (config, tree) => {
      const moved = join(config, "another-store");
      const base = oneShotEnvelope(moved, tree);
      const store = oneShotRuntimeDir();
      if (level === "workspaces") mkdirSync(store);
      const linked = level === "store" ? store : join(store, "workspaces");
      symlinkSync(level === "store" ? moved : join(moved, "workspaces"), linked);
      const actions = await sweepAndRemove();
      expect(lstatSync(linked).isSymbolicLink()).toBe(true);
      expect(existsSync(base)).toBe(true);
      expect(actions).toContain(`kept namespace ${linked}: not a plain directory`);
      expect(actions.filter((action) => action.includes("task-one"))).toEqual([]);
    }),
  );

  it("disposes a one-shot orphan whose temporary root is gone", () =>
    inConfig(async (_config, tree) => {
      const base = oneShotEnvelope(oneShotRuntimeDir(), tree);
      rmSync(tree, { recursive: true, force: true });
      const actions = await sweepAndRemove();
      expect(existsSync(base)).toBe(false);
      expect(actions).toContain(`disposed orphan envelope task-one/a01 under ${tree}`);
    }));
});

describe("crash-GC stays inside the namespace it sweeps (#503)", () => {
  /** A dead run's disposable orphan: a link is the only way to reach one in another store. */
  function orphan(workspaces: string, taskId: string, executionRoot: string): string {
    const base = join(workspaces, taskId, "a01");
    mkdirSync(join(base, "home"), { recursive: true });
    writeFileSync(join(base, "home", "kept.txt"), "another store's bytes\n");
    writeFileSync(
      join(base, "owner.json"),
      JSON.stringify({
        pid: 999_999_990,
        started: "Thu Jan  1 00:00:00 1970",
        created_at: new Date().toISOString(),
        envelope_id: `env-${taskId}`,
        workspace_mode: "in_place",
        execution_root: executionRoot,
      }) + "\n",
    );
    return base;
  }
  const namespaces = { "one-shot": () => oneShotRuntimeDir(), project: projectRuntimeDir };
  async function inStores(
    run: (stores: { other: string; tree: string }) => Promise<void>,
  ): Promise<void> {
    const config = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-sweep-swept-")));
    const other = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-sweep-other-")));
    const tree = initRepo();
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", config);
    try {
      await run({ other, tree });
    } finally {
      vi.unstubAllEnvs();
      for (const path of [config, other, tree]) rmSync(path, { recursive: true, force: true });
    }
  }

  it.each(["one-shot", "project"] as const)(
    "keeps a linked task directory of a %s namespace and still disposes its plain sibling",
    (kind) =>
      inStores(async ({ other, tree }) => {
        const namespace = namespaces[kind];
        const workspaces = join(namespace(tree), "workspaces");
        const target = orphan(join(other, "workspaces"), "task-linked", tree);
        const plain = orphan(workspaces, "task-plain", tree);
        const link = join(workspaces, "task-linked");
        symlinkSync(join(other, "workspaces", "task-linked"), link);

        const actions = await sweepAndRemove();

        expect(readFileSync(join(target, "home", "kept.txt"), "utf8")).toContain("another store");
        expect(existsSync(join(target, "owner.json"))).toBe(true);
        expect(lstatSync(link).isSymbolicLink()).toBe(true);
        expect(actions).toContain(
          `kept envelope task-linked under ${namespace(tree)}: not a plain directory`,
        );
        expect(existsSync(plain)).toBe(false);
        expect(actions).toContain(`disposed orphan envelope task-plain/a01 under ${tree}`);
      }),
  );

  it("never recovers custody through a linked attempt, in place or in the other store", () =>
    inStores(async ({ other, tree }) => {
      const swept = process.env.CLAUDEXOR_CONFIG_DIR!;
      // An interrupted run of the OTHER store: live custody, a changed tree, an auth file.
      vi.stubEnv("CLAUDEXOR_CONFIG_DIR", other);
      const runDir = join(other, "holder-run");
      mkdirSync(runDir);
      const env = await new WorkspaceManager(tree).create({
        taskId: "task-linked",
        attemptId: "a01",
        baseRef: "HEAD",
        custody: { runId: "run-other", runDir },
      });
      const base = envelopeBaseOf(env);
      writeFileSync(join(env.worktree_path, "a.txt"), "their edit\n");
      const auth = join(env.harness_config_dirs["codex_home"]!, "auth.json");
      mkdirSync(join(auth, ".."), { recursive: true });
      writeFileSync(auth, "{}");
      writeFileSync(
        join(base, "owner.json"),
        JSON.stringify({ pid: 999_999_990, started: "Thu Jan  1 00:00:00 1970" }) + "\n",
      );
      const custody = readEnvelopeCustody(base);
      expect(custody?.state).toBe("live");

      vi.stubEnv("CLAUDEXOR_CONFIG_DIR", swept);
      const task = join(projectRuntimeDir(tree), "workspaces", "task-linked");
      mkdirSync(task, { recursive: true });
      const link = join(task, "a01");
      symlinkSync(base, link);

      const actions = await sweepAndRemove();

      expect(readEnvelopeCustody(base)).toEqual(custody);
      expect(existsSync(auth)).toBe(true);
      expect(existsSync(join(runDir, "final"))).toBe(false);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(actions).toContain(
        `kept envelope task-linked/a01 under ${projectRuntimeDir(tree)}: not a plain directory`,
      );
    }));
});

describe("crash-GC follows no link below the config root (#503)", () => {
  const LINK_REFUSED = "daemon-owned runtime path is a link; refusing to follow it";
  const attemptBranches = (repo: string) =>
    execFileSync("git", ["-C", repo, "branch", "--list", "claudexor/*"], { encoding: "utf8" });
  /** A dead run's orphan whose bytes a followed link would delete. */
  function orphanAt(workspaces: string, taskId: string, executionRoot: string): string {
    const base = join(workspaces, taskId, "a01");
    mkdirSync(join(base, "home"), { recursive: true });
    writeFileSync(join(base, "home", "kept.txt"), "another store's bytes\n");
    writeFileSync(
      join(base, "owner.json"),
      JSON.stringify({
        pid: 999_999_990,
        started: "Thu Jan  1 00:00:00 1970",
        envelope_id: `env-${taskId}`,
        workspace_mode: "in_place",
        execution_root: executionRoot,
      }) + "\n",
    );
    return base;
  }
  /** Real private stores on both sides of each link; nothing here is the operator's. */
  async function inStores(
    run: (stores: { config: string; other: string; tree: string; plain: string }) => Promise<void>,
  ): Promise<void> {
    const config = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-links-swept-")));
    const other = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-links-other-")));
    const tree = realpathSync(initRepo());
    const plain = realpathSync(initRepo());
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", config);
    try {
      await run({ config, other, tree, plain });
    } finally {
      vi.unstubAllEnvs();
      for (const path of [config, other, tree, plain])
        rmSync(path, { recursive: true, force: true });
    }
  }
  const linkTo: Record<string, (namespace: string, target: string) => void> = {
    "its workspaces directory": (namespace, target) => {
      mkdirSync(namespace, { recursive: true });
      symlinkSync(join(target, "workspaces"), join(namespace, "workspaces"));
    },
    "the namespace itself": (namespace, target) => {
      mkdirSync(dirname(namespace), { recursive: true });
      symlinkSync(target, namespace);
    },
  };

  it.each(Object.keys(linkTo))(
    "keeps what a project reaches through %s, and still sweeps a plain project",
    (kind) =>
      inStores(async ({ other, tree, plain }) => {
        const namespace = projectRuntimeDir(tree);
        const target = orphanAt(join(other, "workspaces"), "task-linked", tree);
        linkTo[kind]!(namespace, other);
        const neighbour = orphanAt(
          join(projectRuntimeDir(plain), "workspaces"),
          "task-plain",
          plain,
        );

        const actions = await sweepAndRemove();

        expect(readFileSync(join(target, "home", "kept.txt"), "utf8")).toContain("another store");
        expect(actions.join("\n")).toContain(`kept namespace ${namespace}: ${LINK_REFUSED}`);
        expect(actions.filter((action) => action.includes("task-linked"))).toEqual([]);
        expect(existsSync(neighbour)).toBe(false);
        expect(actions).toContain(`disposed orphan envelope task-plain/a01 under ${plain}`);
      }),
  );

  it("keeps what a delegated execution root reaches through a link", () =>
    inStores(async ({ other, tree }) => {
      const target = orphanAt(join(other, "workspaces"), "task-linked", tree);
      linkTo["its workspaces directory"]!(projectRuntimeDir(tree), other);
      const actions = await sweepAndRemove();
      expect(existsSync(target)).toBe(true);
      expect(actions.join("\n")).toContain(LINK_REFUSED);
    }));

  it.each(Object.keys(linkTo))("discloses %s when what it leads to is away", (kind) =>
    inStores(async ({ other, tree }) => {
      const namespace = projectRuntimeDir(tree);
      linkTo[kind]!(namespace, join(other, "unmounted"));
      const actions = await sweepAndRemove();
      expect(actions.join("\n")).toContain(`kept namespace ${namespace}: ${LINK_REFUSED}`);
    }),
  );

  it("keeps everything behind a linked projects directory, and sweeps the one-shot store", () =>
    inStores(async ({ config, other, tree }) => {
      const digest = basename(projectRuntimeDir(tree));
      const target = orphanAt(join(other, "projects", digest, "workspaces"), "task-linked", tree);
      symlinkSync(join(other, "projects"), join(config, "projects"));
      const oneShot = orphanAt(join(oneShotRuntimeDir(), "workspaces"), "task-one", tree);
      const actions = await sweepAndRemove();
      expect(existsSync(target)).toBe(true);
      expect(actions).toContain(
        `kept namespace ${join(config, "projects")}: not a plain directory`,
      );
      expect(existsSync(oneShot)).toBe(false);
    }));

  // Attempts run in private clones, so whatever carries such a name in a user's
  // repository is not this sweep's to look for or delete.
  it("touches no branch in a project's repository", () =>
    inStores(async ({ tree }) => {
      for (const branch of ["claudexor/task-gone/a01", "claudexor/verify-gone"])
        execFileSync("git", ["-C", tree, "branch", branch]);
      const before = attemptBranches(tree);
      const orphan = orphanAt(join(projectRuntimeDir(tree), "workspaces"), "task-other", tree);
      await sweepAndRemove();
      expect(existsSync(orphan)).toBe(false);
      expect(attemptBranches(tree)).toBe(before);
    }));

  it.each(["threads", "threads/th-linked", "threads/th-linked/tree"])(
    "keeps the envelope of a thread tree reached through a linked %s",
    (linked) =>
      inStores(async ({ other, tree }) => {
        const foreign = join(other, "threads", "th-linked", "tree");
        mkdirSync(dirname(foreign), { recursive: true });
        renameSync(initRepo(), foreign);
        const link = join(projectRuntimeDir(tree), linked);
        mkdirSync(dirname(link), { recursive: true });
        symlinkSync(join(other, linked), link);
        const worktree = join(projectRuntimeDir(tree), "threads", "th-linked", "tree");
        const held = orphanAt(join(projectRuntimeDir(worktree), "workspaces"), "task-l", worktree);
        const actions = await sweepAndRemove();
        expect(existsSync(held)).toBe(true);
        expect(actions.join("\n")).toContain(LINK_REFUSED);
      }),
  );

  it("still sweeps a plain thread tree and its namespace beside the fence", () =>
    inStores(async ({ tree }) => {
      const worktree = join(projectRuntimeDir(tree), "threads", "th-plain", "tree");
      mkdirSync(dirname(worktree), { recursive: true });
      renameSync(initRepo(), worktree);
      const orphan = orphanAt(join(projectRuntimeDir(worktree), "workspaces"), "task-t", worktree);
      await sweepAndRemove();
      expect(existsSync(orphan)).toBe(false);
    }));

  it("still sweeps under a config root that is itself a link, at the path recorded there", () =>
    inStores(async ({ config, other, tree }) => {
      const relocated = join(other, "config-link");
      symlinkSync(config, relocated);
      vi.stubEnv("CLAUDEXOR_CONFIG_DIR", relocated);
      const env = await new WorkspaceManager(tree).create({
        taskId: "task-relocated",
        attemptId: "a01",
        baseRef: "HEAD",
      });
      const base = envelopeBaseOf(env);
      expect(base.startsWith(relocated)).toBe(true);
      // The private clone has no branch in the project.
      expect(attemptBranches(tree)).toBe("");
      const owner = JSON.parse(readFileSync(join(base, "owner.json"), "utf8")) as object;
      writeFileSync(
        join(base, "owner.json"),
        JSON.stringify({ ...owner, pid: 999_999_990, started: "Thu Jan  1 00:00:00 1970" }),
      );

      const actions = await sweepAndRemove();

      expect(actions).toContain(`disposed orphan envelope task-relocated/a01 under ${tree}`);
      expect(existsSync(base)).toBe(false);
      expect(actions.join("\n")).not.toContain(LINK_REFUSED);
    }));

  it("still disposes against the recorded execution root of a project's own namespace", () =>
    inStores(async ({ tree, plain }) => {
      const runtimeRoot = projectRuntimeDir(tree);
      const manager = new WorkspaceManager(plain, { runtimeRoot });
      const env = await manager.create({ taskId: "task-exec", attemptId: "a01", inPlace: true });
      const logical = join(runtimeRoot, "workspaces", "task-exec", "a01");
      const owned = manager.ensureArtifactDirectory(env);
      expect(existsSync(owned)).toBe(true);
      expect(owned.startsWith(join(plain, ".claudexor-artifacts"))).toBe(true);
      writeFileSync(
        join(logical, "owner.json"),
        JSON.stringify({
          pid: 999_999_990,
          started: "Thu Jan  1 00:00:00 1970",
          envelope_id: env.id,
          workspace_mode: "in_place",
          execution_root: plain,
        }) + "\n",
      );
      const actions = await sweepAndRemove();
      expect(existsSync(logical)).toBe(false);
      expect(actions).toContain(`disposed orphan envelope task-exec/a01 under ${plain}`);
      expect(existsSync(owned)).toBe(false);
      for (const folder of [tree, plain])
        expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("a\n");
    }));
});

describe("crash-GC reach (#503)", () => {
  it("disposes an orphan of a project nothing recorded while its root exists, and keeps it once that is gone", async () => {
    const config = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-sweep-reach-")));
    const root = realpathSync(initRepo());
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", config);
    try {
      const reached = envelope(root, "task-reached", "a01", DEAD);
      await sweepAndRemove();
      expect(existsSync(reached)).toBe(false);
      // The limitation: such an orphan stays until its root is back or an operator acts.
      const stranded = envelope(root, "task-stranded", "a01", DEAD);
      // A private clone left nothing in that root, so it does not wait for it.
      const clone = envelope(root, "task-clone", "a01", DEAD);
      writeFileSync(join(clone, "private-clone-v1"), "private Git authority\n");
      rmSync(root, { recursive: true, force: true });
      const actions = await sweepAndRemove();
      expect(existsSync(stranded)).toBe(true);
      expect(existsSync(clone)).toBe(false);
      expect(actions).toContain(
        `kept envelope task-stranded/a01 under ${root}: execution root is not there`,
      );
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
      rmSync(config, { recursive: true, force: true });
    }
  });

  it("clears an in-place orphan's folder at once, and finishes its files even when the project is gone by then", async () => {
    const config = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-sweep-released-")));
    const root = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-sweep-folder-")));
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", config);
    try {
      const manager = new WorkspaceManager(root);
      const env = await manager.create({
        taskId: "task-live",
        attemptId: "a01",
        workspaceKind: "directory",
        scopePaths: ["."],
        inPlace: true,
      });
      const owned = manager.ensureArtifactDirectory(env);
      const base = envelopeBaseOf(env);
      const owner = join(base, "owner.json");
      const record = JSON.parse(readFileSync(owner, "utf8")) as object;
      writeFileSync(owner, JSON.stringify({ ...record, ...DEAD }));

      const { orphans } = await sweepOrphanWorkspaces();
      expect(existsSync(owned)).toBe(false);
      expect(existsSync(join(base, "home"))).toBe(true);
      expect(await orphans[0]!(AbortSignal.abort())).toMatch(/^left the rest of .*task-live\/a01/);

      rmSync(root, { recursive: true, force: true });
      expect((await sweepAndRemove()).join("\n")).toMatch(/^disposed .*task-live\/a01/m);
      expect(existsSync(base)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      for (const path of [root, config]) rmSync(path, { recursive: true, force: true });
    }
  });

  it("keeps a live directory run's markers while its disk is away, and clears only its own folder once it is back", async () => {
    const config = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-sweep-live-")));
    const root = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-sweep-folder-")));
    const away = `${root}-away`;
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", config);
    try {
      const userFile = join(root, ".claudexor-artifacts", "user-notes.txt");
      mkdirSync(dirname(userFile));
      writeFileSync(userFile, "preserve me\n");
      const manager = new WorkspaceManager(root);
      const orphan = async (taskId: string, inPlace: boolean) => {
        const env = await manager.create({
          taskId,
          attemptId: "a01",
          workspaceKind: "directory",
          scopePaths: ["."],
          inPlace,
        });
        const owner = join(envelopeBaseOf(env), "owner.json");
        const record = JSON.parse(readFileSync(owner, "utf8")) as object;
        writeFileSync(owner, JSON.stringify({ ...record, ...DEAD }));
        return env;
      };
      const copy = envelopeBaseOf(await orphan("task-copy", false));
      const live = await orphan("task-live", true);
      const owned = manager.ensureArtifactDirectory(live);
      writeFileSync(join(owned, "shot.png"), "shot");
      const base = envelopeBaseOf(live);
      const markers = ["owner.json", "artifact-created.json"].map((name) => join(base, name));
      const recorded = markers.map((path) => readFileSync(path, "utf8"));

      renameSync(root, away);
      const whileAway = await sweepAndRemove();
      expect(markers.map((path) => existsSync(path))).toEqual([true, true]);
      expect(markers.map((path) => readFileSync(path, "utf8"))).toEqual(recorded);
      expect(whileAway).toContain(
        `kept envelope task-live/a01 under ${root}: execution root is not there`,
      );
      // A copy left nothing in that root, so it does not wait for it.
      expect(existsSync(copy)).toBe(false);

      renameSync(away, root);
      const back = await sweepAndRemove();
      expect(back).toContain(`disposed orphan envelope task-live/a01 under ${root}`);
      expect(existsSync(base)).toBe(false);
      expect(existsSync(owned)).toBe(false);
      expect(readFileSync(userFile, "utf8")).toBe("preserve me\n");
    } finally {
      vi.unstubAllEnvs();
      for (const path of [root, away, config]) rmSync(path, { recursive: true, force: true });
    }
  });
});

describe("crash-GC of what it cannot read", () => {
  async function inStore(run: (root: string, config: string) => Promise<void>): Promise<void> {
    const config = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-sweep-unread-")));
    const root = realpathSync(initRepo());
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", config);
    try {
      await run(root, config);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
      rmSync(config, { recursive: true, force: true });
    }
  }

  it("keeps an envelope with a torn custody record, says so, and sweeps the others", () =>
    inStore(async (root) => {
      const torn = envelope(root, "task-a-torn", "a01", DEAD);
      writeFileSync(join(torn, "continuation-custody.json"), '{"state": "retai');
      const plain = envelope(root, "task-b-plain", "a01", DEAD);
      const actions = await sweepAndRemove();
      // It may name the only copy of a run's work.
      expect(existsSync(join(torn, "tree", "work.txt"))).toBe(true);
      expect(actions.join("\n")).toMatch(
        /kept envelope task-a-torn\/a01 .*: invalid envelope custody record/,
      );
      expect(existsSync(plain)).toBe(false);
    }));

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names a directory it cannot read, at every level",
    () =>
      inStore(async (root) => {
        const held = envelope(root, "task-held", "a01", DEAD);
        const task = dirname(held);
        for (const dir of [projectRuntimeDir(root), dirname(task), task]) {
          chmodSync(dir, 0o000);
          const actions = await sweepAndRemove().finally(() => chmodSync(dir, 0o700));
          const line = actions.find((action) => action.includes("EACCES"));
          expect(line).toContain(dir);
          expect(existsSync(held)).toBe(true);
        }
      }),
  );

  it("tells a root inside the store from one beside it or on another drive", () => {
    const store = "C:\\cfg\\projects";
    expect(storeSegments(store, "D:\\repo", win32)).toBeNull();
    expect(storeSegments(store, "\\\\host\\share\\repo", win32)).toBeNull();
    expect(storeSegments(store, "C:\\repo", win32)).toBeNull();
    expect(storeSegments(store, "C:\\cfg\\projects\\ab\\threads\\t\\tree", win32)).toEqual([
      "ab",
      "threads",
      "t",
      "tree",
    ]);
    expect(storeSegments("/cfg/projects", "/repo", posix)).toBeNull();
    expect(storeSegments("/cfg/projects", "/cfg/projects/ab/threads/t/tree", posix)).toEqual([
      "ab",
      "threads",
      "t",
      "tree",
    ]);
  });
});

describe("crash-GC reach into caller-owned execution roots", () => {
  it("disposes only Claudexor scratch under a delegated root, never the caller's tree or refs", async () => {
    const copy = initRepo();
    try {
      // A caller ref shaped like attempt debris is not Claudexor's to collect.
      execFileSync("git", ["-C", copy, "branch", "claudexor/task-gone/a01"]);
      const base = join(projectRuntimeDir(copy), "workspaces", "task-del", "a01");
      mkdirSync(join(base, "home"), { recursive: true });
      writeFileSync(
        join(base, "owner.json"),
        JSON.stringify({
          pid: 999_999_990,
          started: "Thu Jan  1 00:00:00 1970",
          created_at: new Date().toISOString(),
          envelope_id: "env-del",
          workspace_mode: "in_place",
          execution_root: copy,
        }) + "\n",
      );
      const actions = await sweepAndRemove();
      expect(existsSync(base)).toBe(false);
      expect(actions.some((a) => a.includes("disposed orphan envelope task-del/a01"))).toBe(true);
      expect(
        execFileSync("git", ["-C", copy, "branch", "--list", "claudexor/*"], { encoding: "utf8" }),
      ).toContain("claudexor/task-gone/a01");
      expect(readFileSync(join(copy, "a.txt"), "utf8")).toBe("a\n");
    } finally {
      rmSync(copy, { recursive: true, force: true });
      rmSync(projectRuntimeDir(copy), { recursive: true, force: true });
    }
  });
});
