import { spawnSync } from "node:child_process";
import { publishedPid } from "../../core/src/test-support/process-fixtures.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git, gitWithin, holdsObject, objectIds } from "../test-support/git.js";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultProcessIdentityService } from "@claudexor/core";
import type { GitObjectFormat } from "@claudexor/schema";
import { GitOperationError } from "./git-observed.js";
import {
  beginPendingRoots,
  endPendingRoots,
  ensureObjectStore,
  importIntoRepository,
  objectStorePath,
  pruneObjectStore,
  retainInObjectStore,
  storeEnv,
  writeRootRecord,
} from "./object-store.js";
import { looseObjectPath, transferObjects, type ObjectEndpoint } from "./object-transfer.js";

// Real Git runs behind this wrapper. While the step named here runs, one file is out of its
// reach, and back once the step ends: a lookup that fails only for a moment (#916).
let outOfReach: { during: string; path: string; dangling?: boolean } | null = null;
let rootDiagnostic = false;
vi.mock("./git-observed.js", async (original) => {
  const actual = await original<typeof import("./git-observed.js")>();
  return {
    ...actual,
    gitObserved: async (...args: Parameters<typeof actual.gitObserved>) => {
      if (rootDiagnostic && args[2].label === "cat-file --batch-check") {
        rootDiagnostic = false;
        const result = await actual.gitObserved(...args);
        return { ...result, stderr: "error: could not read index\n" };
      }
      if (!outOfReach || outOfReach.during !== args[2].label) return actual.gitObserved(...args);
      const { path, dangling } = outOfReach;
      renameSync(path, `${path}.away`);
      try {
        if (dangling) symlinkSync("absent", path);
        return await actual.gitObserved(...args);
      } finally {
        if (dangling) rmSync(path, { force: true });
        renameSync(`${path}.away`, path);
      }
    },
  };
});

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function userRepo(objectFormat: GitObjectFormat = "sha1"): string {
  const dir = mkdtempSync(join(tmpdir(), "claudexor-store-user-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main", `--object-format=${objectFormat}`]);
  writeFileSync(join(dir, "kept.txt"), "committed\n");
  mkdirSync(join(dir, "same"));
  writeFileSync(join(dir, "same", "kept.txt"), "committed too\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  return dir;
}

/** A capture-shaped scratch: candidate objects in a private object dir, the user ODB as alternate. */
function scratchCapture(
  repo: string,
  files: Record<string, string>,
): { source: ObjectEndpoint; tree: string } {
  const scratch = mkdtempSync(join(tmpdir(), "claudexor-store-scratch-"));
  dirs.push(scratch);
  const objects = join(scratch, "objects");
  mkdirSync(objects, { recursive: true });
  const env = {
    GIT_INDEX_FILE: join(scratch, "index"),
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(repo, ".git", "objects"),
  };
  git(repo, ["read-tree", "HEAD"], env);
  for (const [path, content] of Object.entries(files)) {
    const oid = git(repo, ["hash-object", "-w", "--stdin"], env, content);
    git(repo, ["update-index", "--add", "--cacheinfo", `100644,${oid},${path}`], env);
  }
  return { source: { cwd: repo, env, objectsDir: objects }, tree: git(repo, ["write-tree"], env) };
}

/**
 * A project store an hour after its last use. Live: a capture of a file, a file in a directory
 * and a file in a pack, and one that changed nothing, whose root only the user's repository
 * holds. Garbage: a capture whose run is gone, and the index of a pack whose removal was cut
 * short.
 */
async function usedStore(objectFormat: GitObjectFormat = "sha1") {
  const repo = userRepo(objectFormat);
  const boundary = {
    commit: git(repo, ["rev-parse", "HEAD"]),
    tree: git(repo, ["rev-parse", "HEAD^{tree}"]),
  };
  async function retain(files: Record<string, string>) {
    const { source, tree } = scratchCapture(repo, files);
    const owner = mkdtempSync(join(tmpdir(), "claudexor-store-owner-"));
    dirs.push(owner);
    const roots = [tree];
    await retainInObjectStore({ projectRoot: repo, source, roots, boundary, objectFormat, owner });
    return { owner, tree };
  }
  const { tree: root } = await retain({
    "live.txt": "keep me\n",
    "dir/live.txt": "keep me below\n",
    "packed.txt": "keep me packed\n",
  });
  await retain({});
  const store = objectStorePath(repo);
  const env = storeEnv(store);
  const objects = join(store, "objects");
  const id = (path: string) => git(store, ["rev-parse", `${root}:${path}`], env);
  /** Packs one object into the store; returns the pack's path without its extension. */
  function pack(from: string, oid: string, fromEnv: Record<string, string> = {}): string {
    const base = join(objects, "pack", "pack");
    return `${base}-${git(from, ["pack-objects", "-q", base], fromEnv, `${oid}\n`)}`;
  }
  const packed = pack(store, id("packed.txt"), env);
  git(store, ["prune-packed", "-q"], env);
  rmSync(`${pack(repo, git(repo, ["rev-parse", "HEAD:kept.txt"]))}.pack`);
  const live = objectIds(store, env);
  const dead = await retain({ "dead.txt": "drop me\n" });
  rmSync(dead.owner, { recursive: true });
  const files = () => readdirSync(objects, { encoding: "utf8", recursive: true }).sort();
  const hourAgo = new Date(Date.now() - 3_600_000);
  for (const path of files()) utimesSync(join(objects, path), hourAgo, hourAgo);
  const directoryOid = id("dir");
  return {
    store,
    directoryOid,
    /** All that the live captures keep here. */
    live,
    dead: dead.tree,
    paths: {
      root: looseObjectPath(objects, root),
      directory: looseObjectPath(objects, directoryOid),
      fanOut: dirname(looseObjectPath(objects, id("live.txt"))),
      pack: `${packed}.pack`,
      index: `${packed}.idx`,
    },
    files,
    objects: () => objectIds(store, env),
    prune: (graceMs = 60_000) => pruneObjectStore({ store, graceMs, objectFormat }),
  };
}

function bareStore(objectFormat: GitObjectFormat) {
  const store = mkdtempSync(join(tmpdir(), "claudexor-store-complete-"));
  dirs.push(store);
  git(store, ["init", "-q", "--bare", `--object-format=${objectFormat}`]);
  const env = storeEnv(store);
  const objects = join(store, "objects");
  const blob = (text: string) => git(store, ["hash-object", "-w", "--stdin"], env, text);
  const prune = () => pruneObjectStore({ store, objectFormat, graceMs: 60_000 });
  const old = new Date(Date.now() - 3_600_000);
  return { store, env, objects, blob, prune, old };
}

/** One complete tree, no boundary gaps to trigger a check. Its only file and unrelated
 * garbage are old enough to be swept together if Git skips the directory. */
function completeStore(objectFormat: GitObjectFormat) {
  const { store, env, objects, blob, prune, old } = bareStore(objectFormat);
  const live = blob("saved");
  const dead = blob("garbage");
  const dir = git(store, ["mktree"], env, `100644 blob ${live}\tfile\n`);
  const root = git(store, ["mktree"], env, `040000 tree ${dir}\tdir\n`);
  writeRootRecord(store, store, [root]);
  for (const oid of [root, dir, live, dead]) utimesSync(looseObjectPath(objects, oid), old, old);
  const read = () => git(store, ["cat-file", "blob", `${root}:dir/file`], env);
  return { store, env, root, directory: looseObjectPath(objects, dir), dead, prune, read };
}

beforeEach(() => {
  outOfReach = null;
  rootDiagnostic = false;
  process.env["CLAUDEXOR_CONFIG_DIR"] = mkdtempSync(join(tmpdir(), "claudexor-store-config-"));
  dirs.push(process.env["CLAUDEXOR_CONFIG_DIR"]);
});

describe("project object store (rev 12/14 D)", () => {
  it("retains a capture beyond its boundary and verifies it against the store alone", async () => {
    const repo = userRepo();
    const head = git(repo, ["rev-parse", "HEAD"]);
    const added = { "big.txt": "x".repeat(200_000), "small.txt": "s\n" };
    const { source, tree } = scratchCapture(repo, added);
    const retained = await retainInObjectStore({
      projectRoot: repo,
      source,
      roots: [tree],
      boundary: { commit: head, tree: git(repo, ["rev-parse", "HEAD^{tree}"]) },
      objectFormat: "sha1",
      owner: repo,
    });
    const store = objectStorePath(repo);
    expect(existsSync(join(store, "objects", "info", "alternates"))).toBe(false);
    // tree + 2 new blobs; the committed blob stays the user's.
    expect(retained.objects).toBe(3);
    const env = storeEnv(store);
    expect(git(store, ["cat-file", "-t", tree], env)).toBe("tree");
    const expected = [tree];
    for (const [name, bytes] of Object.entries(added)) {
      const oid = git(repo, ["hash-object", "--stdin"], {}, bytes);
      expect(git(store, ["rev-parse", `${tree}:${name}`], env)).toBe(oid);
      expected.push(oid);
    }
    const kept = git(repo, ["rev-parse", "HEAD:kept.txt"]);
    expect(holdsObject(store, kept, env)).toBe(false);
    expect(objectIds(store, env)).toEqual(expected.sort());
  });

  it("deduplicates: a second retain of the same bytes copies nothing", async () => {
    const repo = userRepo();
    const head = git(repo, ["rev-parse", "HEAD"]);
    const boundary = { commit: head, tree: git(repo, ["rev-parse", "HEAD^{tree}"]) };
    const first = scratchCapture(repo, { "dirty.bin": "d".repeat(50_000) });
    await retainInObjectStore({
      projectRoot: repo,
      source: first.source,
      roots: [first.tree],
      boundary,
      objectFormat: "sha1",
      owner: repo,
    });
    const second = scratchCapture(repo, { "dirty.bin": "d".repeat(50_000) });
    const again = await retainInObjectStore({
      projectRoot: repo,
      source: second.source,
      roots: [second.tree],
      boundary,
      objectFormat: "sha1",
      owner: repo,
    });
    expect(again.linkedLoose + again.linkedPacks + again.streamedObjects).toBe(0);
  });

  it("imports into the user repository after its gc --prune=now; fsck stays clean", async () => {
    const repo = userRepo();
    const head = git(repo, ["rev-parse", "HEAD"]);
    const boundary = { commit: head, tree: git(repo, ["rev-parse", "HEAD^{tree}"]) };
    const { source, tree } = scratchCapture(repo, { "new.txt": "candidate bytes\n" });
    await retainInObjectStore({
      projectRoot: repo,
      source,
      roots: [tree],
      boundary,
      objectFormat: "sha1",
      owner: repo,
    });
    rmSync(source.objectsDir, { recursive: true, force: true });
    git(repo, ["reflog", "expire", "--expire=now", "--all"]);
    git(repo, ["gc", "-q", "--prune=now"]);
    expect(holdsObject(repo, tree)).toBe(false);
    const imported = await importIntoRepository({ projectRoot: repo, repo, roots: [tree] });
    expect(imported.missing).toEqual([]);
    const commit = git(repo, ["commit-tree", tree, "-p", head, "-m", "result"]);
    git(repo, ["update-ref", "refs/heads/result", commit]);
    git(repo, ["fsck", "--connectivity-only"]);
    git(repo, ["gc", "-q", "--prune=now"]);
    expect(git(repo, ["show", `result:new.txt`])).toBe("candidate bytes");
  });

  it("reports objects neither side holds instead of pretending success", async () => {
    const repo = userRepo();
    await ensureObjectStore(repo, "sha1");
    const ghost = "1".repeat(40);
    const imported = await importIntoRepository({ projectRoot: repo, repo, roots: [ghost] });
    expect(imported.missing).toEqual([ghost]);
  });

  it("prunes by reachability, keeps young objects, and yields to a live import", async () => {
    const { store, live, dead, objects, prune } = await usedStore();
    // Young objects survive any prune.
    expect(await prune(2 * 3_600_000)).toEqual({ freedBytes: 0, yielded: false });
    const pending = await beginPendingRoots(store, [dead]);
    expect(await prune()).toEqual({ freedBytes: 0, yielded: true });
    endPendingRoots(pending);
    const pass = await prune();
    expect(pass.yielded).toBe(false);
    expect(pass.freedBytes).toBeGreaterThan(0);
    expect(objects()).toEqual(live);
  });

  it.each(["sha1", "sha256"] as const)(
    "removes nothing when Git misses for a moment what the store holds (#916, %s)",
    async (objectFormat) => {
      const { live, paths, files, objects, prune } = await usedStore(objectFormat);
      const before = files();
      for (const [during, path] of [
        ["cat-file --batch-check", paths.root],
        ["rev-list reachable", paths.directory],
        ["rev-list reachable", paths.pack],
        ["rev-list reachable", paths.index],
      ] as const) {
        outOfReach = { during, path };
        expect(await prune(), path).toEqual({ freedBytes: 0, yielded: true, unread: true });
        expect(files()).toEqual(before);
      }
      outOfReach = null;
      // Even a successful root probe with plausible stdout can report a read error.
      rootDiagnostic = true;
      expect(await prune()).toEqual({ freedBytes: 0, yielded: true, unread: true });
      expect(files()).toEqual(before);
      // Once Git sees all of it, the garbage goes, and only the garbage.
      expect((await prune()).yielded).toBe(false);
      expect(objects()).toEqual(live);
    },
  );

  it.skipIf(process.platform === "win32").each(["sha1", "sha256"] as const)(
    "keeps descendants when Git lists a tree but silently skips its children (#916, %s)",
    async (format) => {
      const { store, env, directory, dead, prune, read } = completeStore(format);
      // Git can see the name (lstat) but cannot open it. rev-list can exit 0 and print
      // the directory as present, without a single '?' or error.
      for (const during of ["rev-list reachable", "diff-tree reachable"]) {
        outOfReach = { during, path: directory, dangling: true };
        expect(await prune(), during).toEqual({ yielded: true, freedBytes: 0, unread: true });
        expect(read()).toBe("saved");
        expect(holdsObject(store, dead, env)).toBe(true);
      }
      outOfReach = null;
      expect((await prune()).yielded).toBe(false);
      expect(read()).toBe("saved");
      expect(holdsObject(store, dead, env)).toBe(false);
    },
  );

  it.each(["sha1", "sha256"] as const)(
    "reports a damaged pack index hiding the only root before deleting anything (#916, %s)",
    async (format) => {
      const { store, env, root, dead, prune, read } = completeStore(format);
      const base = join(store, "objects", "pack", "pack");
      const pack = git(store, ["pack-objects", "-q", base], env, `${root}\n`);
      git(store, ["prune-packed", "-q"], env);
      const index = `${base}-${pack}.idx`;
      const original = readFileSync(index);
      const broken = Buffer.from(original);
      broken.writeUInt32BE(1, 8 + 254 * 4);
      broken.writeUInt32BE(0, 8 + 255 * 4);
      rmSync(index);
      writeFileSync(index, broken);
      await expect(prune()).rejects.toThrow(/non-monotonic pack index/);
      // A zeroed fanout is monotonic, but the file is too long for an empty index.
      writeFileSync(index, broken.fill(0, 8, 8 + 256 * 4));
      await expect(prune()).rejects.toThrow(/invalid pack index size/);
      writeFileSync(index, original);
      expect(read()).toBe("saved");
      expect(holdsObject(store, dead, env)).toBe(true);
      expect((await prune()).yielded).toBe(false);
      expect(read()).toBe("saved");
      expect(holdsObject(store, dead, env)).toBe(false);
    },
  );

  it.each(["sha1", "sha256"] as const)(
    "keeps a packed root and its loose blob when a plausible fanout hides the root (#916, %s)",
    async (format) => {
      const { store, env, objects, blob, prune, old } = bareStore(format);
      const blobs = Array.from({ length: 10 }, (_, i) => blob(`file ${i}`));
      const entries = blobs.map((oid) => `100644 blob ${oid}\tfile\n`).join("\n");
      const trees = git(store, ["mktree", "--batch"], env, entries).split("\n");
      expect(trees).toHaveLength(10);
      const root = [...trees].sort().at(-1)!;
      const file = trees.indexOf(root);
      writeRootRecord(store, store, [root]);
      const base = join(objects, "pack", "pack");
      const pack = git(store, ["pack-objects", "-q", base], env, `${trees.join("\n")}\n`);
      git(store, ["prune-packed", "-q"], env);
      utimesSync(`${base}-${pack}.pack`, old, old);
      for (const oid of blobs) utimesSync(looseObjectPath(objects, oid), old, old);

      const index = `${base}-${pack}.idx`;
      const original = readFileSync(index);
      const broken = Buffer.from(original);
      // The missing entries look like seven (SHA-1) or five (SHA-256) large offsets.
      const limit = format === "sha1" ? 8 : 9;
      for (let at = 8; at < 8 + 256 * 4; at += 4)
        broken.writeUInt32BE(Math.min(broken.readUInt32BE(at), limit), at);
      rmSync(index);
      writeFileSync(index, broken);
      const files = () => readdirSync(objects, { encoding: "utf8", recursive: true }).sort();
      const before = files();
      await expect.soft(prune()).rejects.toThrow(/pack index checksum/);
      expect(files()).toEqual(before);

      writeFileSync(index, original);
      expect((await prune()).yielded).toBe(false);
      expect(objectIds(store, env)).toEqual([root, blobs[file]!].sort());
      expect(git(store, ["cat-file", "blob", `${root}:file`], env)).toBe(`file ${file}`);
    },
  );

  // Windows has no such modes, and root reads whatever they say.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "removes nothing when a part of the store cannot be read (#916)",
    async () => {
      const { live, paths, directoryOid, files, objects, prune } = await usedStore();
      const before = files();
      // rev-list can skip the unreadable tree's children or fail opening the tree itself.
      for (const path of [paths.fanOut, paths.index, paths.directory]) {
        const mode = statSync(path).mode & 0o777;
        chmodSync(path, 0o000);
        try {
          expect(await prune(), path).toEqual({ freedBytes: 0, yielded: true, unread: true });
        } catch (error) {
          if (path !== paths.directory || !(error instanceof GitOperationError)) throw error;
          expect(error.code).toBe("capture_failed");
          expect(error.message.split("\n")[0]).toBe(
            `git rev-list reachable failed: error: unable to open loose object ${directoryOid}: Permission denied`,
          );
        } finally {
          chmodSync(path, mode);
        }
        expect(files()).toEqual(before);
      }
      expect((await prune()).yielded).toBe(false);
      expect(objects()).toEqual(live);
    },
  );

  it("fails on a malformed index of a pack that is there, and removes nothing (#916)", async () => {
    const { paths, files, prune } = await usedStore();
    rmSync(paths.index);
    writeFileSync(paths.index, "cut short");
    const before = files();
    await expect(prune()).rejects.toThrow(/short pack index/);
    expect(files()).toEqual(before);
  });

  it("streams a wanted subset of a pack (bounded memory) when the pack cannot be adopted whole", async () => {
    const repo = userRepo();
    for (const name of ["one", "two", "three"])
      writeFileSync(join(repo, `${name}.txt`), `${name} `.repeat(50_000));
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-qm", "packed"]);
    git(repo, ["gc", "-q"]);
    const wanted = git(repo, ["rev-parse", "HEAD:two.txt"]);
    const dest = mkdtempSync(join(tmpdir(), "claudexor-store-dest-"));
    dirs.push(dest);
    git(dest, ["init", "-q", "--bare"]);
    const moved = await transferObjects(
      { cwd: repo, env: {}, objectsDir: join(repo, ".git", "objects") },
      { cwd: dest, env: { GIT_DIR: dest }, objectsDir: join(dest, "objects") },
      [wanted],
      20,
    );
    expect(objectIds(dest, { GIT_DIR: dest })).toEqual([wanted]);
    expect(moved).toMatchObject({ linkedPacks: 0, linkedLoose: 0, streamedObjects: 1 });
    expect(git(dest, ["cat-file", "-t", wanted], { GIT_DIR: dest })).toBe("blob");
    // Only the wanted object travelled; the rest of the pack stayed behind.
    const unwanted = git(repo, ["rev-parse", "HEAD:one.txt"]);
    expect(holdsObject(dest, unwanted, { GIT_DIR: dest })).toBe(false);
  });

  it("adopts a capture's big-blob pack by hard link instead of copying it", async () => {
    const repo = userRepo();
    const head = git(repo, ["rev-parse", "HEAD"]);
    const scratch = mkdtempSync(join(tmpdir(), "claudexor-store-pack-"));
    dirs.push(scratch);
    const objects = join(scratch, "objects");
    mkdirSync(objects, { recursive: true });
    const env = {
      GIT_INDEX_FILE: join(scratch, "index"),
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(repo, ".git", "objects"),
    };
    writeFileSync(join(repo, "huge.bin"), Buffer.alloc(3 * 1024 * 1024, 7));
    git(repo, ["read-tree", "HEAD"], env);
    // core.bigFileThreshold below the file size makes `add` stream it into a pack (bulk checkin).
    git(repo, ["-c", "core.bigFileThreshold=1m", "add", "huge.bin"], env);
    const tree = git(repo, ["write-tree"], env);
    rmSync(join(repo, "huge.bin"));
    const packs = readdirSync(join(objects, "pack")).filter((name) => name.endsWith(".pack"));
    expect(packs.length).toBe(1);
    const retained = await retainInObjectStore({
      projectRoot: repo,
      source: { cwd: repo, env, objectsDir: objects },
      roots: [tree],
      boundary: { commit: head, tree: git(repo, ["rev-parse", "HEAD^{tree}"]) },
      objectFormat: "sha1",
      owner: repo,
    });
    expect(retained.linkedPacks).toBe(1);
    expect(statSync(join(objects, "pack", packs[0]!)).nlink).toBe(2);
  });
});

// #535 repair r1 (F1, F2): custody of live imports and the prune lock.
describe("pending custody and the prune lock under concurrency", () => {
  const hour = 3_600_000;
  function age(path: string, ms: number) {
    const then = new Date(Date.now() - ms);
    utimesSync(path, then, then);
  }
  /** A store whose only content is an old capture no root record keeps any more. */
  async function storeWithUnreferencedCapture() {
    const repo = userRepo();
    const head = git(repo, ["rev-parse", "HEAD"]);
    const boundary = { commit: head, tree: git(repo, ["rev-parse", "HEAD^{tree}"]) };
    const capture = scratchCapture(repo, { "old.txt": "found present by an import\n" });
    const owner = mkdtempSync(join(tmpdir(), "claudexor-store-owner-"));
    await retainInObjectStore({
      projectRoot: repo,
      source: capture.source,
      roots: [capture.tree],
      boundary,
      objectFormat: "sha1",
      owner,
    });
    rmSync(owner, { recursive: true, force: true });
    const store = objectStorePath(repo);
    const objects = join(store, "objects");
    for (const fan of readdirSync(objects).filter((entry) => /^[0-9a-f]{2}$/.test(entry)))
      for (const name of readdirSync(join(objects, fan))) age(join(objects, fan, name), 3 * hour);
    return { store, tree: capture.tree };
  }
  const present = (store: string, oid: string) => holdsObject(store, oid, storeEnv(store));
  const pendingDir = (store: string) => join(store, "claudexor", "pending");
  function writePending(store: string, record: Record<string, unknown>, ageMs: number): string {
    const path = join(pendingDir(store), `${String(record["pid"])}-${Math.random()}.json`);
    writeFileSync(path, JSON.stringify({ created_at: new Date().toISOString(), ...record }));
    age(path, ageMs);
    return path;
  }
  /** This process's PID with another process's kernel birth (a reused PID). */
  function reusedPidIdentity(): Record<string, unknown> | null {
    const self = defaultProcessIdentityService.self();
    if (self.status !== "known") return null;
    const startToken = self.platform === "darwin" ? "darwin:1:000001" : "linux:1";
    return { ...self, startToken };
  }
  function deadPid(): number {
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
    expect(child).toMatchObject({ status: 0, signal: null });
    const pid = publishedPid(child.stdout.toString("utf8"), "fixture");
    expect(pid).toBe(child.pid);
    return pid;
  }

  it("keeps a live import's custody past any age while its process lives (F1)", async () => {
    const { store, tree } = await storeWithUnreferencedCapture();
    // An import found `tree` present and skipped it; it has been progressing for two hours.
    const pending = await beginPendingRoots(store, [tree]);
    try {
      age(pending.path, 2 * hour);
      const pass = await pruneObjectStore({ store, graceMs: 60_000, objectFormat: "sha1" });
      expect(pass).toMatchObject({ yielded: true, freedBytes: 0 });
      expect(existsSync(pending.path)).toBe(true);
      expect(present(store, tree)).toBe(true);
    } finally {
      endPendingRoots(pending);
    }
    // Once the import ends, the unreferenced objects are reclaimable again.
    const pass = await pruneObjectStore({ store, graceMs: 60_000, objectFormat: "sha1" });
    expect(pass.yielded).toBe(false);
    expect(present(store, tree)).toBe(false);
  });

  it("reclaims custody of a dead owner and of a reused PID (F1)", async () => {
    const reused = reusedPidIdentity();
    if (!reused) return; // no kernel birth identity on this platform: nothing to compare
    const { store, tree } = await storeWithUnreferencedCapture();
    const dead = writePending(store, { pid: deadPid(), roots: [tree] }, 30 * 60_000);
    const impostor = writePending(
      store,
      { pid: process.pid, identity: reused, roots: [tree] },
      30 * 60_000,
    );
    const pass = await pruneObjectStore({ store, graceMs: 60_000, objectFormat: "sha1" });
    expect(pass.yielded).toBe(false);
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(impostor)).toBe(false);
    expect(present(store, tree)).toBe(false);
  });

  it("treats a prune lock still being created as held, and reaps an abandoned one (F2)", async () => {
    const { store, tree } = await storeWithUnreferencedCapture();
    const lock = join(store, "claudexor", "prune.lock");
    // A racing pruner between creating the lock and naming itself in it.
    mkdirSync(lock);
    let pass = await pruneObjectStore({ store, graceMs: 60_000, objectFormat: "sha1" });
    expect(pass.yielded).toBe(true);
    expect(existsSync(lock)).toBe(true);
    expect(present(store, tree)).toBe(true);
    // An ownerless lock left long ago is debris and must not block pruning forever.
    age(lock, hour);
    pass = await pruneObjectStore({ store, graceMs: 60_000, objectFormat: "sha1" });
    expect(pass.yielded).toBe(false);
    expect(existsSync(lock)).toBe(false);
    expect(present(store, tree)).toBe(false);
  });

  it("reaps a prune lock whose PID now names another process (F2)", async () => {
    const reused = reusedPidIdentity();
    if (!reused) return;
    const { store, tree } = await storeWithUnreferencedCapture();
    const lock = join(store, "claudexor", "prune.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, identity: reused }));
    const pass = await pruneObjectStore({ store, graceMs: 60_000, objectFormat: "sha1" });
    expect(pass.yielded).toBe(false);
    expect(present(store, tree)).toBe(false);
  });

  it("an import waits for a prune lock that is still being created (F2)", async () => {
    const { store } = await storeWithUnreferencedCapture();
    const lock = join(store, "claudexor", "prune.lock");
    mkdirSync(lock);
    const started = Date.now();
    let released = false;
    const release = setTimeout(() => {
      rmSync(lock, { recursive: true, force: true });
      released = true;
    }, 500);
    try {
      const pending = await beginPendingRoots(store, []);
      try {
        expect(released).toBe(true);
        expect(Date.now() - started).toBeGreaterThanOrEqual(450);
      } finally {
        endPendingRoots(pending);
      }
    } finally {
      clearTimeout(release);
    }
  });
});

describe("this file's Git reads are bounded, and a failed read is no absent object (#650)", () => {
  const oid = "1".repeat(40);
  function standIn(script: string) {
    const bin = mkdtempSync(join(tmpdir(), "claudexor-store-bin-"));
    dirs.push(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return { bin, env: { PATH: `${bin}:${process.env["PATH"] ?? ""}` } };
  }

  it("answers present and absent for what a real repository holds", () => {
    const repo = userRepo();
    expect(holdsObject(repo, git(repo, ["rev-parse", "HEAD"]))).toBe(true);
    expect(holdsObject(repo, oid)).toBe(false);
  });

  it("fails the read of a directory Git cannot open as a repository", () => {
    const empty = mkdtempSync(join(tmpdir(), "claudexor-store-empty-"));
    dirs.push(empty);
    expect(() => holdsObject(empty, oid, { GIT_DIR: empty })).toThrow(
      expect.objectContaining({
        status: 128,
        message: expect.stringContaining(
          `git -C ${empty} cat-file -e ${oid} failed (status 128, signal null): `,
        ),
      }),
    );
  });

  it.each([
    ["exits 1 with a diagnostic", "echo broken >&2\nexit 1", "failed (status 1, signal null)"],
    ["dies by a signal", "kill -KILL $$", "failed (status null, signal SIGKILL)"],
  ])("fails the read when Git %s", (_ending, script, outcome) => {
    const { bin, env } = standIn(script);
    expect(() => holdsObject(bin, oid, env)).toThrow(
      expect.objectContaining({
        message: expect.stringContaining(`git -C ${bin} cat-file -e ${oid} ${outcome}: `),
      }),
    );
  });

  it.each([
    ["never exits", "trap '' TERM\nexec sleep 20", 500, "(status null, signal SIGKILL)"],
    // A process Git started keeps its output open: status 1 or 0 arrives beside ETIMEDOUT.
    // A new script can take hundreds of milliseconds to start, so its bound lets it exit first.
    ["exits 1 while its child holds its output open", "sleep 5 &\nexit 1", 2_000, "(status "],
    ["exits 0 while its child holds its output open", "sleep 5 &\nexit 0", 2_000, "(status "],
  ])("fails the read at the bound when Git %s", (_ending, script, bound, outcome) => {
    const { bin, env } = standIn(script);
    expect(() => holdsObject(bin, oid, env, gitWithin(bound))).toThrow(
      expect.objectContaining({
        code: "ETIMEDOUT",
        message: expect.stringContaining(
          `git -C ${bin} cat-file -e ${oid} timed out after ${bound} ms ${outcome}`,
        ),
      }),
    );
  });
});
