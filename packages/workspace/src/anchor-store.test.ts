import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_OBJECTS_V1, type GitDeliveryPair } from "@claudexor/schema";
import { projectRuntimeDir } from "@claudexor/util";
import {
  createPairRevertAnchor,
  createPairRevertAnchorOrNull,
  createTurnRevertAnchorOrNull,
  readRevertPair,
} from "./anchor-store.js";
import { snapshotTree } from "./git-snapshot.js";
import { ensureObjectStore, objectStorePath } from "./object-store.js";

// #535 round 9: a pair anchor is published only with its objects kept. A call
// whose store custody fails leaves no anchor of its own behind, and never
// removes one an earlier call published.
const dirs: string[] = [];
let configDir: string | undefined;
beforeEach(() => {
  configDir = process.env["CLAUDEXOR_CONFIG_DIR"];
  process.env["CLAUDEXOR_CONFIG_DIR"] = temp("cx-anchor-config-");
});
afterEach(() => {
  if (configDir === undefined) delete process.env["CLAUDEXOR_CONFIG_DIR"];
  else process.env["CLAUDEXOR_CONFIG_DIR"] = configDir;
});
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)
const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
const git = (repo: string, args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { env: ENV })
    .toString("utf8")
    .trim();

/** A repository whose second commit is a delivery's pair (T = its parent, M = its tree). */
function delivered(): { repo: string; pair: GitDeliveryPair } {
  const repo = temp("cx-anchor-repo-");
  git(repo, ["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "file.txt"), "before\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  const pre = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(join(repo, "file.txt"), "after\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "delivered"]);
  return {
    repo,
    pair: {
      schema: GIT_OBJECTS_V1,
      object_format: "sha1",
      pre_commit: pre,
      pre_tree: git(repo, ["rev-parse", `${pre}^{tree}`]),
      post_tree: git(repo, ["rev-parse", "HEAD^{tree}"]),
    },
  };
}
const anchorFiles = (repo: string) => {
  const dir = join(projectRuntimeDir(repo), "anchors", "objects");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};
/** A store Claudexor refuses to use (it has alternates): every retain into it fails. */
const refusingStore = async (repo: string) => {
  const { store } = await ensureObjectStore(repo, "sha1");
  writeFileSync(join(store, "objects", "info", "alternates"), `${join(repo, ".git", "objects")}\n`);
};

describe("an in-place turn's Revert warning", () => {
  it("does not infer the worktree root from an empty prefix outside core.worktree", async () => {
    const { repo, pair } = delivered();
    const top = join(repo, "work");
    mkdirSync(top);
    git(repo, ["config", "core.worktree", top]);
    expect(git(repo, ["rev-parse", "--show-prefix"])).toBe("");
    expect(git(repo, ["rev-parse", "--is-inside-work-tree"])).toBe("false");
    const warnings: string[] = [];
    const turn = (dir: string, pre: string | null) =>
      createTurnRevertAnchorOrNull(dir, pre, "HEAD", repo, (s) => warnings.push(s));
    expect(await turn(repo, pair.pre_commit)).toBeNull();
    expect(await turn(repo, "missing-tree")).toBeNull();
    expect(await turn(repo, null)).toBeNull();
    expect(warnings).toEqual([
      expect.stringContaining("could not verify"),
      expect.stringContaining("could not verify"),
      expect.stringContaining("missing"),
    ]);
    expect(await turn(top, pair.pre_commit)).not.toBeNull();
    expect(warnings).toHaveLength(3);
  });

  it("warns without throwing when Git cannot locate the worktree", async () => {
    const { repo, pair } = delivered();
    const warnings: string[] = [];
    const turn = (pre: string | null) =>
      createTurnRevertAnchorOrNull(join(repo, "gone"), pre, "HEAD", repo, (s) => warnings.push(s));
    expect(await turn(pair.pre_commit)).toBeNull();
    expect(await turn(null)).toBeNull();
    expect(warnings).toEqual([
      expect.stringContaining("could not verify"),
      expect.stringContaining("missing"),
    ]);
  });

  it.each([null, "missing-tree"])(
    "reports failed snapshots (%s) only below the root",
    async (bad) => {
      const { repo, pair } = delivered();
      const folder = join(repo, "sub");
      mkdirSync(folder);
      for (const dir of [repo, folder]) {
        const warnings: string[] = [];
        const turn = (pre: string | null, post: string | null) =>
          createTurnRevertAnchorOrNull(dir, pre, post, dir, (reason) => warnings.push(reason));
        expect(await turn(bad, pair.pre_commit)).toBeNull();
        expect(await turn(pair.pre_commit, bad)).toBeNull();
        expect(warnings).toHaveLength(dir === repo ? 0 : 2);
      }
    },
  );

  it("recognizes the same directory under the spelling stored by Git", async ({ skip }) => {
    const { repo } = delivered();
    const folder = join(repo, "App");
    mkdirSync(folder);
    if (!existsSync(join(repo, "app"))) skip();
    writeFileSync(join(folder, "file"), "new");
    const post = await snapshotTree(folder);
    renameSync(folder, join(repo, "app"));
    const id = await createTurnRevertAnchorOrNull(
      join(repo, "app"),
      git(repo, ["rev-parse", "HEAD"]),
      post,
      repo,
    );
    expect(id).not.toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "rejects a sibling edit when the project path ends in a symlink followed by ..",
    async () => {
      const { repo } = delivered();
      mkdirSync(join(repo, "app", "child"), { recursive: true });
      mkdirSync(join(repo, "other"));
      const link = join(repo, "other", "link");
      symlinkSync("../app/child", link);
      const folder = `${link}/..`; // join(link, "..") would collapse to other before Git sees it.
      expect(git(folder, ["rev-parse", "--show-prefix"])).toBe("app/");
      const before = await snapshotTree(folder);
      writeFileSync(join(repo, "app", "file"), "local");
      writeFileSync(join(repo, "other", "note"), "outside");
      const after = await snapshotTree(folder);
      expect(git(repo, ["diff-tree", "-r", "--name-only", before, after])).toBe(
        "app/file\nother/note",
      );
      const warnings: string[] = [];
      const id = await createTurnRevertAnchorOrNull(folder, before, after, repo, (s) =>
        warnings.push(s),
      );
      expect.soft(id).toBeNull();
      expect(warnings).toEqual([expect.stringContaining('"other/note"')]);
    },
  );

  it("rejects a sibling whose name matches a lossy realpath", async ({ onTestFinished }) => {
    const { repo } = delivered();
    const folder = join(repo, "project");
    const sibling = join(repo, "\uFFFD");
    mkdirSync(folder);
    mkdirSync(sibling);
    const before = await snapshotTree(folder);
    writeFileSync(join(sibling, "note"), "outside");
    const after = await snapshotTree(folder);

    // Simulate a physical name the host filesystem may not support, in both native encodings.
    const physical = Buffer.concat([Buffer.from(repo + sep), Buffer.of(0xff)]);
    const native = realpathSync.native;
    const lookup = vi.spyOn(realpathSync, "native").mockImplementation((path, options) => {
      const result = native(path, options);
      if (path !== folder) return result;
      return Buffer.isBuffer(result) ? physical : physical.toString();
    });
    onTestFinished(() => lookup.mockRestore());
    const warnings: string[] = [];
    const id = await createTurnRevertAnchorOrNull(folder, before, after, repo, (s) =>
      warnings.push(s),
    );
    expect.soft(id).toBeNull();
    expect(warnings).toEqual([expect.stringContaining("could not verify")]);
  });

  it.runIf(process.platform === "linux")(
    "keeps only the byte-exact local edit through a link to a non-UTF-8 folder",
    async () => {
      const { repo } = delivered();
      // Global ignore rules must not hide the files compared below.
      execFileSync("git", ["-C", repo, "config", "core.excludesFile", "/dev/null"], { env: ENV });
      const physical = Buffer.concat([Buffer.from(repo + "/"), Buffer.of(0xff)]);
      const folder = join(repo, "link");
      const sibling = join(repo, "\uFFFD");
      mkdirSync(physical);
      symlinkSync(physical, folder);
      mkdirSync(sibling);
      const prefix = execFileSync("git", ["-C", folder, "rev-parse", "--show-prefix"], {
        env: ENV,
      });
      expect(prefix).toEqual(Buffer.from("\xff/\n", "latin1"));
      const before = await snapshotTree(folder);
      writeFileSync(join(sibling, "note"), "outside");
      const middle = await snapshotTree(folder);
      writeFileSync(join(folder, "file"), "local");
      const after = await snapshotTree(folder);
      const names = (a: string, b: string) =>
        execFileSync("git", ["-C", repo, "diff-tree", "-r", "--name-only", "-z", a, b], {
          env: ENV,
        });
      expect(names(before, middle)).toEqual(Buffer.from("\uFFFD/note\0"));
      expect(names(middle, after)).toEqual(Buffer.from("\xff/file\0", "latin1"));

      const warnings: string[] = [];
      const turn = (a: string, b: string) =>
        createTurnRevertAnchorOrNull(folder, a, b, repo, (s) => warnings.push(s));
      expect.soft(await turn(before, middle)).toBeNull();
      expect(warnings).toEqual([expect.stringContaining("could not verify")]);
      expect(await turn(middle, after)).toMatch(/^sha256:/);
      expect(warnings).toHaveLength(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not follow a parent symlink into the project",
    async () => {
      const { repo } = delivered();
      const before = await snapshotTree(repo);
      const old = join(repo, "old");
      mkdirSync(join(old, "sub"), { recursive: true });
      writeFileSync(join(old, "sub", "file"), "new");
      const after = await snapshotTree(repo);
      const moved = join(repo, "moved");
      renameSync(old, moved);
      symlinkSync(moved, old);
      const warnings: string[] = [];
      const id = await createTurnRevertAnchorOrNull(join(moved, "sub"), before, after, repo, (s) =>
        warnings.push(s),
      );
      expect(id).toBeNull();
      expect(warnings[0]).toMatch(/could not verify/);
    },
  );
});

describe("a pair revert anchor", () => {
  it("whose objects could not be kept is not left behind", async () => {
    const { repo, pair } = delivered();
    await refusingStore(repo);

    await expect(createPairRevertAnchor(repo, pair)).rejects.toThrow(/alternates/);

    expect(anchorFiles(repo)).toEqual([]);
    expect(await createPairRevertAnchorOrNull(repo, pair)).toBeNull();
    expect(anchorFiles(repo)).toEqual([]);
  });

  it("published by an earlier call stays when a later call's custody fails", async () => {
    const { repo, pair } = delivered();
    const id = await createPairRevertAnchor(repo, pair);
    writeFileSync(
      join(objectStorePath(repo), "objects", "info", "alternates"),
      `${join(repo, ".git", "objects")}\n`,
    );

    await expect(createPairRevertAnchor(repo, pair)).rejects.toThrow(/alternates/);

    expect(readRevertPair(repo, id)).toEqual(pair);
  });

  it("two concurrent calls for one pair publish one exact anchor and leave no temporary file", async () => {
    const { repo, pair } = delivered();

    const ids = await Promise.all([
      createPairRevertAnchor(repo, pair),
      createPairRevertAnchor(repo, pair),
    ]);

    expect(ids[0]).toBe(ids[1]);
    expect(readRevertPair(repo, ids[0])).toEqual(pair);
    expect(anchorFiles(repo)).toEqual([`${ids[0].slice(7)}.pair`]);
    const anchor = join(projectRuntimeDir(repo), "anchors", "objects", `${ids[0].slice(7)}.pair`);
    expect(readFileSync(anchor, "utf8")).toBe(`${JSON.stringify(pair)}\n`);
  });

  it("reused while a prune of old unnamed anchors runs keeps its handle and its file", async () => {
    const { repo, pair } = delivered();
    const id = await createPairRevertAnchor(repo, pair);
    const anchor = join(projectRuntimeDir(repo), "anchors", "objects", `${id.slice(7)}.pair`);
    const old = new Date("2020-01-01");
    utimesSync(anchor, old, old);

    const reuse = createPairRevertAnchorOrNull(repo, pair);
    // Retention's last synchronous check while the reuse awaits Git I/O.
    const expired = lstatSync(anchor).mtimeMs < Date.now() - 30 * 86400000;
    if (expired) unlinkSync(anchor);
    const reused = await reuse;
    expect(expired).toBe(false);
    expect(reused).toBe(id);
    expect(readRevertPair(repo, id)).toEqual(pair);
  });

  it("removed while its custody is pending is published again with its handle", async () => {
    const { repo, pair } = delivered();
    const id = await createPairRevertAnchor(repo, pair);
    const anchor = join(projectRuntimeDir(repo), "anchors", "objects", `${id.slice(7)}.pair`);

    const reuse = createPairRevertAnchor(repo, pair);
    // A prune whose cutoff passed the claim (a suspend longer than the age window).
    unlinkSync(anchor);

    expect(await reuse).toBe(id);
    expect(existsSync(anchor)).toBe(true);
    expect(readRevertPair(repo, id)).toEqual(pair);
  });

  it("removed with its emptied directory while custody is pending is published again", async () => {
    const { repo, pair } = delivered();
    const id = await createPairRevertAnchor(repo, pair);
    const anchor = join(projectRuntimeDir(repo), "anchors", "objects", `${id.slice(7)}.pair`);

    const reuse = createPairRevertAnchor(repo, pair);
    // A second pass removes the directory the first pass's unlink left empty.
    unlinkSync(anchor);
    rmdirSync(dirname(anchor));

    expect(await reuse).toBe(id);
    expect(readRevertPair(repo, id)).toEqual(pair);
  });
});
