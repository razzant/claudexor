import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CaptureTermination } from "@claudexor/core";
import { git, holdsObject, objectIds } from "../test-support/git.js";

// A snapshot no ref of the user names is kept in the project store, never in the user's
// repository. The two modules below are wrapped once: Git steps can be observed or made to
// fail, and the store can look as if it were on another volume.
type Step = { label: string; args: string[]; input?: string };
const observed = vi.hoisted(() => ({
  steps: [] as Step[],
  before: null as ((step: Step) => Promise<void> | void) | null,
  otherVolume: false,
}));
vi.mock("./git-observed.js", async (original) => {
  const real = await original<typeof import("./git-observed.js")>();
  return {
    ...real,
    gitObserved: async (...args: Parameters<typeof real.gitObserved>) => {
      const step = { label: args[2].label, args: args[1], input: args[2].input };
      observed.steps.push(step);
      await observed.before?.(step);
      return real.gitObserved(...args);
    },
  };
});
vi.mock("./object-transfer.js", async (original) => {
  const real = await original<typeof import("./object-transfer.js")>();
  return {
    ...real,
    sameDevice: (...args: Parameters<typeof real.sameDevice>) =>
      !observed.otherVolume && real.sameDevice(...args),
  };
});
let freeBlocks: number | null = null;
let onSize: ((path: string) => void) | null = null;
let onRemove: ((path: string) => void) | null = null;
let unseen: ((path: string) => boolean) | null = null;
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    statfsSync: (...args: Parameters<typeof fs.statfsSync>) =>
      freeBlocks === null ? fs.statfsSync(...args) : { bavail: freeBlocks, bsize: 1 },
    lstatSync: (...args: Parameters<typeof fs.lstatSync>) => {
      onSize?.(String(args[0]));
      return fs.lstatSync(...args);
    },
    unlinkSync: (...args: Parameters<typeof fs.unlinkSync>) => {
      onRemove?.(String(args[0]));
      return fs.unlinkSync(...args);
    },
    // As a lookup that fails answers: a file that cannot be seen "does not exist".
    existsSync: (...args: Parameters<typeof fs.existsSync>) =>
      !unseen?.(String(args[0])) && fs.existsSync(...args),
  };
});

const { gitObserved, GitOperationError } = await import("./git-observed.js");
const { PreparationStopped } = await import("./git-run.js");
const { snapshotTree, stashCreate } = await import("./git.js");
const { WorkspaceManager } = await import("./manager.js");
const { createRevertAnchor, readRevertPair } = await import("./anchor-store.js");
const { controlDir } = await import("./object-store-leases.js");
const { importIntoRepository, objectStorePath, pruneObjectStore, storeEnv, writeRootRecord } =
  await import("./object-store.js");
const { overProjectStore, storeSnapshot } = await import("./object-store-snapshot.js");

const roots: string[] = [];
const configDir = process.env["CLAUDEXOR_CONFIG_DIR"];
beforeEach(() => {
  process.env["CLAUDEXOR_CONFIG_DIR"] = temporary("config");
});
afterEach(() => {
  Object.assign(observed, { steps: [], before: null, otherVolume: false });
  freeBlocks = onSize = onRemove = unseen = null;
  vi.unstubAllEnvs();
  process.env["CLAUDEXOR_CONFIG_DIR"] = configDir;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function temporary(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `cx-store-snapshot-${name}-`));
  roots.push(root);
  return root;
}
function put(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
/** A committed file edited since, and an untracked one. */
function dirtyRepository(): string {
  const repo = temporary("repo");
  git(repo, ["init", "-q", "-b", "main"]);
  put(repo, "tracked.txt", "committed\n");
  git(repo, ["add", "-A"]);
  // Finish fixture maintenance before userObjects inventories every file,
  // including Git 2.55's transient objects/maintenance.lock (see #565).
  git(repo, ["-c", "maintenance.autoDetach=false", "commit", "-qm", "base"]);
  put(repo, "tracked.txt", "edited\n");
  put(repo, "untracked.txt", "only on disk\n");
  return repo;
}
const files = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
const userObjects = (repo: string) => files(join(repo, ".git", "objects"));
const inStore = (repo: string, args: string[]) => {
  const store = objectStorePath(repo);
  return git(store, args, storeEnv(store));
};
const kept = (repo: string, oid: string) => {
  const store = objectStorePath(repo);
  return holdsObject(store, oid, storeEnv(store));
};
const userGc = (repo: string) => {
  git(repo, ["reflog", "expire", "--expire=now", "--all"]);
  git(repo, ["gc", "-q", "--prune=now"]);
};
const prune = (repo: string, graceMs = 0, retireEmpty = false) =>
  pruneObjectStore({ store: objectStorePath(repo), graceMs, objectFormat: "sha1", retireEmpty });
const leases = (repo: string) => readdirSync(controlDir(objectStorePath(repo), "pending"));
const custody = (repo: string, owner = repo) => ({ projectRoot: repo, owners: [owner] as const });
/** A live turn's: it goes into the repository when the store cannot be opened. */
const turn = { orRepository: true };
/** The commit of a dirty tree's snapshot. */
const snapshotOf = async (...args: Parameters<typeof storeSnapshot>) =>
  (await storeSnapshot(...args))!.commit;

describe("a snapshot in the project store", () => {
  it("is the tree one in the repository would be, and the repository holds nothing of it", async () => {
    const repo = dirtyRepository();
    put(repo, ".gitignore", "*.log\n");
    put(repo, "gone.txt", "committed\n");
    git(repo, ["add", ".gitignore", "gone.txt"]);
    git(repo, ["-c", "maintenance.autoDetach=false", "commit", "-qm", "more"]);
    rmSync(join(repo, "gone.txt"));
    put(repo, "kept.log", "ignored, and accepted\n");
    put(repo, "noise.log", "ignored\n");
    put(repo, "left/out.txt", "excluded\n");
    put(repo, "staged.txt", "staged\n");
    git(repo, ["add", "staged.txt"]);
    git(repo, ["init", "-q", join(repo, "nested")]);
    const options = { keep: ["kept.log"], without: [":(exclude,literal)left"] };
    const twin = join(temporary("twin"), "repo");
    cpSync(repo, twin, { recursive: true });
    const before = userObjects(repo);

    const snapshot = await snapshotOf(repo, custody(repo), options);

    const own = await snapshotTree(twin, [], options.keep, undefined, options.without);
    expect(inStore(repo, ["rev-parse", `${snapshot}^{tree}`])).toBe(
      git(twin, ["rev-parse", `${own}^{tree}`]),
    );
    expect(inStore(repo, ["ls-tree", "-r", "--name-only", snapshot]).split("\n")).toEqual([
      ".gitignore",
      "kept.log",
      "staged.txt",
      "tracked.txt",
      "untracked.txt",
    ]);
    expect(userObjects(repo)).toEqual(before);
    expect(leases(repo)).toEqual([]);
  });

  it("outlives the user's gc, with what only the repository held linked rather than copied", async () => {
    const repo = dirtyRepository();
    // What an earlier release left there: the same files, in a commit no ref names.
    const old = await stashCreate(repo);
    const blob = git(repo, ["hash-object", "untracked.txt"]);
    const loose = join("objects", blob.slice(0, 2), blob.slice(2));

    const snapshot = await snapshotOf(repo, custody(repo));

    const linked = [join(repo, ".git", loose), join(objectStorePath(repo), loose)] as const;
    expect(statSync(linked[1]).ino).toBe(statSync(linked[0]).ino);
    userGc(repo);
    expect(holdsObject(repo, old!)).toBe(false);
    expect(inStore(repo, ["show", `${snapshot}:untracked.txt`])).toBe("only on disk");
    expect(inStore(repo, ["show", `${snapshot}:tracked.txt`])).toBe("edited");
  });

  it("stays while any owner exists, whatever its age, and goes with the last one", async () => {
    const repo = dirtyRepository();
    const owners = [temporary("envelope"), temporary("run")] as const;
    const snapshot = await snapshotOf(repo, { projectRoot: repo, owners });

    rmSync(owners[0], { recursive: true });
    await prune(repo);
    expect(inStore(repo, ["show", `${snapshot}:untracked.txt`])).toBe("only on disk");

    // A run retention retired keeps its directory with a tombstone alone.
    writeFileSync(join(owners[1], "tombstone.yaml"), "");
    await prune(repo);
    expect(kept(repo, snapshot)).toBe(false);
    expect(files(join(objectStorePath(repo), "objects"))).toEqual([]);
  });

  it("does not open the store for a clean tree", async () => {
    const repo = dirtyRepository();
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "maintenance.autoDetach=false", "commit", "-qm", "all of it"]);

    expect(await storeSnapshot(repo, custody(repo))).toBeNull();

    expect(existsSync(objectStorePath(repo))).toBe(false);
  });

  it("anchors a turn's pair from the store for a later revert", async () => {
    const repo = dirtyRepository();
    const before = userObjects(repo);
    const run = temporary("run");
    const pre = await snapshotOf(repo, custody(repo, run));
    put(repo, "tracked.txt", "the turn's\n");
    const post = await snapshotOf(repo, custody(repo, run));

    const pair = readRevertPair(repo, await createRevertAnchor(repo, pre, post))!;

    expect(pair.pre_commit).toBe(pre);
    rmSync(run, { recursive: true });
    await prune(repo);
    expect(inStore(repo, ["show", `${pair.pre_tree}:tracked.txt`])).toBe("edited");
    expect(inStore(repo, ["show", `${pair.post_tree}:tracked.txt`])).toBe("the turn's");
    expect(userObjects(repo)).toEqual(before);
  });

  it("runs the project's filters and none of the user's hooks, as the turn's capture does", async () => {
    const repo = dirtyRepository();
    // A hook that keeps every index as a ref: over the store, or a capture's scratch, the
    // user would be left with a ref to an object that the next prune takes.
    const hooks = temporary("hooks");
    const backup = join(hooks, "post-index-change");
    const keep = 'KEPT=1 git update-ref refs/backup/index "$(KEPT=1 git write-tree)"';
    writeFileSync(backup, `#!/bin/sh\n[ -n "$KEPT" ] || ${keep}\n`, { mode: 0o755 });
    git(repo, ["config", "core.hooksPath", hooks]);
    git(repo, ["config", "filter.loud.clean", "tr a-z A-Z"]);
    put(repo, ".gitattributes", "*.txt filter=loud\n");
    const refs = () => git(repo, ["for-each-ref", "--format=%(refname)"]);
    const before = refs();
    const runDir = temporary("run");
    const manager = new WorkspaceManager(repo, { runtimeRoot: temporary("runtime"), runDir });

    const envelope = await manager.create({ taskId: "t", attemptId: "a01", inPlace: true });
    put(repo, "made.txt", "by the turn\n");
    const captured = await manager.captureDiff(envelope, runDir);
    const after = await manager.turnSnapshot();
    await manager.dispose(envelope);

    expect(captured.diff).toContain("+BY THE TURN");
    expect(inStore(repo, ["show", `${envelope.base_sha}:untracked.txt`])).toBe("ONLY ON DISK");
    expect(inStore(repo, ["show", `${after}:made.txt`])).toBe("BY THE TURN");
    expect(refs()).toBe(before);
    // The hook does work: Git's own write of the user's index runs it.
    git(repo, ["add", "made.txt"]);
    expect(refs()).toContain("refs/backup/index");
  });
});

describe("a store that cannot be opened for a snapshot", () => {
  it("leaves a live turn's in the repository and writes nothing for an isolated run", async () => {
    const repo = dirtyRepository();
    await storeSnapshot(repo, custody(repo));
    // A store that lists alternates is refused before use.
    const info = join(objectStorePath(repo), "objects", "info");
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, "alternates"), "/nowhere\n");
    put(repo, "untracked.txt", "later\n");
    const manager = new WorkspaceManager(repo, { runtimeRoot: temporary("runtime") });

    const envelope = await manager.create({ taskId: "t", attemptId: "a01", inPlace: true });

    expect(git(repo, ["show", `${envelope.base_sha}:untracked.txt`])).toBe("later");
    // An isolated copy cannot be made without the store: nothing is left for its sake.
    put(repo, "untracked.txt", "later still\n");
    const before = userObjects(repo);
    const isolated = { taskId: "t", attemptId: "a02", dirtyPolicy: "snapshot" } as const;
    await expect(manager.create(isolated)).rejects.toThrow("has alternates");
    expect(userObjects(repo)).toEqual(before);
    expect(leases(repo)).toEqual([]);
  });

  it.each([
    { room: "none", free: 0, where: "repository" },
    { room: "enough", free: 2 ** 40, where: "store" },
  ])(
    "on another volume with $room free, the $where keeps the snapshot",
    async ({ free, where }) => {
      const repo = dirtyRepository();
      const before = userObjects(repo);
      observed.otherVolume = true;
      freeBlocks = free;

      const snapshot = (await storeSnapshot(repo, custody(repo), turn))!;

      const adds = observed.steps.filter((step) => step.label === "add -A (snapshot)");
      expect(adds).toHaveLength(1); // refused before anything was written there
      expect(snapshot.stored).toBe(where === "store");
      expect(kept(repo, snapshot.commit)).toBe(where === "store");
      expect(holdsObject(repo, snapshot.commit)).toBe(where === "repository");
      expect(userObjects(repo).length > before.length).toBe(where === "repository");
    },
  );

  it.each([
    { room: "none", free: 0, runs: "otherwise" },
    { room: "enough", free: 2 ** 40, runs: "over the store" },
  ])(
    "on another volume with $room free, what writes the tree's state on its way runs $runs",
    async ({ free, runs }) => {
      const repo = dirtyRepository();
      observed.otherVolume = true;
      freeBlocks = free;

      const ran = await overProjectStore(
        repo,
        repo,
        async () => "over the store",
        async () => "otherwise",
      );

      expect(ran).toBe(runs);
      expect(leases(repo)).toEqual([]);
    },
  );

  it("is not what a stop during its room check is: nothing more runs", async () => {
    const repo = dirtyRepository();
    const before = userObjects(repo);
    observed.otherVolume = true;
    const controller = new AbortController();
    observed.before = ({ label }) => {
      if (label === "status (space preflight)") controller.abort("user_cancelled");
    };

    await expect(
      storeSnapshot(repo, custody(repo), { ...turn, signal: controller.signal }),
    ).rejects.toThrow(PreparationStopped);

    expect(observed.steps.at(-1)!.label).toBe("status (space preflight)");
    expect(leases(repo)).toEqual([]);
    expect(userObjects(repo)).toEqual(before);
  });

  it("nor is a stop while the sizes are read: it does not wait for the last file", async () => {
    const repo = dirtyRepository();
    for (let at = 0; at < 600; at++) put(repo, `many/${at}.txt`, "x");
    observed.otherVolume = true;
    const controller = new AbortController();
    let sized = 0;
    onSize = (path) => {
      if (!path.includes(join("many", ""))) return;
      sized += 1;
      // As a stop comes in: between two turns of the event loop, never inside one.
      setImmediate(() => controller.abort("user_cancelled"));
    };

    await expect(
      storeSnapshot(repo, custody(repo), { ...turn, signal: controller.signal }),
    ).rejects.toThrow(PreparationStopped);

    expect(sized).toBeLessThan(600);
    expect(leases(repo)).toEqual([]);
  });

  // A second reading would put the whole state into the repository after all, and could
  // take in what the user changed since the first.
  it.each(["a filter", "the retention"])(
    "is not what %s that fails over an open store is: one reading, one answer",
    async (what) => {
      const repo = dirtyRepository();
      if (what === "a filter") {
        git(repo, ["config", "filter.broken.clean", "false"]);
        git(repo, ["config", "filter.broken.required", "true"]);
        put(repo, ".gitattributes", "untracked.txt filter=broken\n");
      }
      const before = userObjects(repo);
      const unread = new GitOperationError("capture_failed", "the store could not be read");
      observed.before = ({ label }) => {
        if (what === "the retention" && label === "rev-list --objects") throw unread;
      };

      const failure = what === "a filter" ? /snapshot add -A failed: .*filter/s : unread;
      await expect(storeSnapshot(repo, custody(repo), turn)).rejects.toThrow(failure);

      expect(observed.steps.filter((step) => step.label === "add -A (snapshot)")).toHaveLength(1);
      expect(leases(repo)).toEqual([]);
      expect(userObjects(repo)).toEqual(before);
    },
  );

  it("is not what a stop or an unproven end is: neither starts a second Git", async () => {
    const repo = dirtyRepository();
    const before = userObjects(repo);
    const unconfirmed: CaptureTermination = {
      status: "unconfirmed",
      reason: "output_held",
      rootPid: 4242,
      groups: [4242],
      directExited: true,
      directExitObservedAt: Date.now(),
      directExit: Promise.resolve(),
    };
    const stall = new GitOperationError("capture_git_stalled", "git add made no progress", {
      termination: unconfirmed,
    });
    for (const [act, error] of [
      ["stop", expect.any(PreparationStopped)],
      ["stall", stall],
    ] as const) {
      const controller = new AbortController();
      observed.steps = [];
      observed.before = ({ label }) => {
        if (label !== "add -A (snapshot)") return;
        if (act === "stall") throw stall;
        controller.abort("user_cancelled");
      };

      await expect(
        storeSnapshot(repo, custody(repo), { ...turn, signal: controller.signal }),
      ).rejects.toEqual(error);

      expect(observed.steps.filter((step) => step.label === "add -A (snapshot)")).toHaveLength(1);
      expect(leases(repo)).toEqual([]);
      expect(userObjects(repo)).toEqual(before);
    }
    observed.before = () => {
      throw stall;
    };
    const body = async () => "ran";
    await expect(overProjectStore(repo, repo, body, body)).rejects.toBe(stall);
  });
});

// Git fetches an object a partial clone lacks when a command needs it, into the object
// directory of that command, and ends the fetch with its automatic maintenance.
describe("a partial clone", { timeout: 120_000 }, () => {
  /** A blobless clone with an untracked file. It fetched HEAD's files at checkout, a sparse
   * one only those of `kept`; the older `far/b.txt` is in neither. */
  function partialClone(sparse: boolean): { origin: string; clone: string } {
    const origin = temporary("origin");
    git(origin, ["init", "-q", "-b", "main"]);
    for (const age of ["older", "newer"]) {
      put(origin, "kept/a.txt", `${age}\n`);
      put(origin, "far/b.txt", `${age} and far\n`);
      git(origin, ["add", "-A"]);
      git(origin, ["commit", "-qm", age]);
    }
    for (const key of ["allowFilter", "allowAnySHA1InWant"])
      git(origin, ["config", `uploadpack.${key}`, "true"]);
    const clone = join(temporary("partial"), "clone");
    const partial = ["--no-checkout", "--filter=blob:none"];
    git(origin, ["clone", "-q", ...partial, `file://${origin}`, clone]);
    if (sparse) git(clone, ["sparse-checkout", "set", "--cone", "kept"]);
    git(clone, ["checkout", "-q", "main"]);
    put(clone, "kept/untracked.txt", "only on disk\n");
    return { origin, clone };
  }

  it("fetches what its HEAD lacks into the repository, once, and not into the store", async () => {
    const { origin, clone } = partialClone(true);
    const far = git(clone, ["rev-parse", "HEAD:far/b.txt"]);
    expect(objectIds(clone, {})).not.toContain(far);

    const first = await snapshotOf(clone, custody(clone));

    expect(objectIds(clone, {})).toContain(far);
    expect(kept(clone, far)).toBe(false);
    expect(inStore(clone, ["show", `${first}:kept/untracked.txt`])).toBe("only on disk");
    // Offline from here on.
    rmSync(origin, { recursive: true });
    put(clone, "kept/untracked.txt", "later\n");
    const second = await snapshotOf(clone, custody(clone));
    expect(inStore(clone, ["show", `${second}:kept/untracked.txt`])).toBe("later");
    expect(objectIds(clone, {})).not.toContain(second);
  });

  it("is asked for nothing the store holds, from the envelope to the import of its result", async () => {
    const { clone } = partialClone(false);
    for (const name of ["one", "two", "three"]) put(clone, `kept/${name}.txt`, `${name}\n`);
    const trace = join(temporary("trace"), "git.txt");
    vi.stubEnv("GIT_TRACE", trace);
    const runDir = temporary("run");
    const manager = new WorkspaceManager(clone, { runtimeRoot: temporary("runtime"), runDir });

    const create = { taskId: "t", attemptId: "a01", dirtyPolicy: "snapshot" } as const;
    const envelope = await manager.create(create);
    put(envelope.worktree_path, "made.txt", "by the run\n");
    const { base_tree, candidate_tree } = (await manager.captureDiff(envelope, runDir)).result!;
    await manager.dispose(envelope);
    const roots = [base_tree, candidate_tree];
    const imported = await importIntoRepository({ projectRoot: clone, repo: clone, roots });

    expect(imported.missing).toEqual([]);
    expect(git(clone, ["show", `${candidate_tree}:kept/three.txt`])).toBe("three");
    const ran = readFileSync(trace, "utf8");
    expect(ran).toMatch(/built-in: git cat-file/);
    expect(ran).not.toMatch(/run_command:.*fetch /);
  });

  it("never has Git's own maintenance run on the store", async () => {
    const { clone } = partialClone(true);
    // Two packs are already too many; an environment's own configuration stays in force.
    git(clone, ["config", "gc.autoPackLimit", "1"]);
    for (const key of ["gc.autoDetach", "maintenance.autoDetach"])
      git(clone, ["config", key, "false"]);
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.bigFileThreshold");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "1k");
    put(clone, "kept/big.bin", "x".repeat(4_096));
    const snapshot = await snapshotOf(clone, custody(clone, temporary("run")));
    const objects = join(objectStorePath(clone), "objects");
    expect(files(join(objects, "pack")).filter((name) => name.endsWith(".pack"))).toHaveLength(1);
    // A run is kept longer than the two weeks after which Git drops what no ref reaches.
    const weeksAgo = new Date(Date.now() - 21 * 24 * 3_600_000);
    for (const file of files(objects)) utimesSync(join(objects, file), weeksAgo, weeksAgo);

    const read = await overProjectStore(clone, clone, ({ source: { env } }) =>
      gitObserved(clone, ["cat-file", "blob", "HEAD^:far/b.txt"], { env, label: "a late fetch" }),
    );

    expect(read.stdout).toBe("older and far\n");
    expect(kept(clone, snapshot)).toBe(true);
    expect(inStore(clone, ["show", `${snapshot}:kept/untracked.txt`])).toBe("only on disk");
    expect(inStore(clone, ["show", `${snapshot}:kept/big.bin`])).toHaveLength(4_096);
    expect(files(join(objects, "pack")).filter((name) => name.endsWith(".pack"))).toHaveLength(2);
  });
});

describe("the store's prune", () => {
  it("removes the pack a killed Git was still writing, once past its grace", async () => {
    const repo = dirtyRepository();
    const snapshot = await snapshotOf(repo, custody(repo));
    const pack = join(objectStorePath(repo), "objects", "pack");
    mkdirSync(pack, { recursive: true });
    const [old, young] = [join(pack, "tmp_pack_old"), join(pack, "tmp_pack_young")];
    writeFileSync(old, "0123456789");
    writeFileSync(young, "0123456789");
    const past = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(old, past, past);

    expect((await prune(repo, 3_600_000)).freedBytes).toBe(10);

    expect([existsSync(old), existsSync(young)]).toEqual([false, true]);
    expect(kept(repo, snapshot)).toBe(true);
  });

  it("takes a pack with all that stands beside it, so an emptied store can go", async () => {
    const repo = dirtyRepository();
    const run = temporary("run");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.bigFileThreshold");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "4");
    await snapshotOf(repo, custody(repo, run));
    const packs = join(objectStorePath(repo), "objects", "pack");
    const [index] = files(packs).filter((name) => name.endsWith(".idx"));
    // As Git leaves a pack that a partial clone fetched.
    for (const beside of ["promisor", "rev"])
      writeFileSync(join(packs, index!.replace(/idx$/, beside)), "");
    rmSync(run, { recursive: true });
    const whole = files(packs);
    // Something holds the pack open, as a virus scanner may on Windows: nothing is lost sight of.
    onRemove = (path) => {
      if (path.endsWith(".pack")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    };
    await expect(prune(repo)).rejects.toThrow("busy");
    expect(files(packs)).toEqual(whole);
    onRemove = null;

    await prune(repo);
    expect(files(packs)).toEqual([]);
    // What a removal cut off after the pack leaves holds nothing and keeps nothing.
    writeFileSync(join(packs, index!), "");
    await prune(repo, 0, true);

    expect(existsSync(objectStorePath(repo))).toBe(false);
  });

  it("removes no pack that it could not look at", async () => {
    const repo = dirtyRepository();
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.bigFileThreshold");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "4");
    const snapshot = await snapshotOf(repo, custody(repo));
    unseen = (path) => path.endsWith(".pack");

    await prune(repo, 0, true);

    unseen = null;
    expect(inStore(repo, ["show", `${snapshot}:untracked.txt`])).toBe("only on disk");
  });

  it("hands Git its roots on stdin, so their number meets no command-line limit", async () => {
    const repo = dirtyRepository();
    const snapshot = await snapshotOf(repo, custody(repo));
    const store = objectStorePath(repo);
    const tree = inStore(repo, ["rev-parse", `${snapshot}^{tree}`]);
    writeRootRecord(store, repo, [tree]);
    observed.steps = [];

    await prune(repo);

    const reached = observed.steps.find((step) => step.label === "rev-list reachable")!;
    expect(reached.args.some((arg) => /^[0-9a-f]{40}$/.test(arg))).toBe(false);
    expect(reached.input!.trim().split("\n").sort()).toEqual([snapshot, tree].sort());
    expect(inStore(repo, ["show", `${tree}:untracked.txt`])).toBe("only on disk");
  });
});

it.each([true, false])(
  "an envelope's dirty base stays for its run when the envelope is gone (in place: %s)",
  async (inPlace) => {
    const repo = dirtyRepository();
    const before = userObjects(repo);
    const runDir = temporary("run");
    const manager = new WorkspaceManager(repo, { runtimeRoot: temporary("runtime"), runDir });
    const envelope = await manager.create({
      taskId: "t",
      attemptId: "a01",
      dirtyPolicy: "snapshot",
      inPlace,
    });
    expect(readFileSync(join(envelope.worktree_path, "untracked.txt"), "utf8")).toBe(
      "only on disk\n",
    );
    await manager.dispose(envelope);

    await prune(repo);
    expect(inStore(repo, ["show", `${envelope.base_sha}:untracked.txt`])).toBe("only on disk");

    rmSync(runDir, { recursive: true });
    await prune(repo);
    expect(kept(repo, envelope.base_sha!)).toBe(false);
    expect(userObjects(repo)).toEqual(before);
  },
);

it("an in-place envelope keeps its dirty base while it lives, through both prunes", async () => {
  const repo = dirtyRepository();
  const before = userObjects(repo);
  const manager = new WorkspaceManager(repo, { runtimeRoot: temporary("runtime") });
  const envelope = await manager.create({ taskId: "t", attemptId: "a01", inPlace: true });
  expect(userObjects(repo)).toEqual(before);

  userGc(repo);
  await prune(repo);
  put(repo, "tracked.txt", "the turn's\n");
  const captured = await manager.captureDiff(envelope, temporary("run"));

  expect(captured.captureFailure).toBeUndefined();
  expect(captured.diff).toContain("-edited\n+the turn's\n");
  expect(captured.diff).not.toContain("untracked.txt");
  expect(readFileSync(join(repo, "untracked.txt"), "utf8")).toBe("only on disk\n");
  await manager.dispose(envelope);
});
