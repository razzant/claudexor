import { git as gitWithEnv, holdsObject, objectIds } from "../../workspace/test-support/git.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import type { HarnessAdapter } from "@claudexor/core";
import { revertInPlaceFromAnchor } from "@claudexor/delivery";
import { createFakeHarness } from "@claudexor/harness-fake";
import { GitObjectResult } from "@claudexor/schema";
import { projectRuntimeDir } from "@claudexor/util";
import { objectStorePath, pruneProjectObjectStore, storeEnv } from "@claudexor/workspace";
import { Orchestrator, type RunInput } from "./orchestrator.js";

// A run snapshots a dirty tree, untracked files included, before a live turn, at its
// envelope and after it, as commits no ref names. Those objects belong to the project's
// object store: in the user's repository nothing would ever remove them. So a run leaves
// the user's Git directory exactly as it was, and so does the Revert of its turn, while the
// capture, the diff and the Revert still work.
const LIMIT = { timeout: 120_000 }; // whole runs, two and more in some tests
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const git = (root: string, ...args: string[]) => gitWithEnv(root, args);
const read = (root: string, file: string) => readFileSync(join(root, file), "utf8");
function temporary(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `cx-user-objects-${name}-`));
  roots.push(root);
  return root;
}

/** Large enough to be seen in a size, small enough for a test; not compressible. */
const VIDEO_BYTES = 256 * 1024;

/** A user's project mid-work: a committed file edited since, and an untracked "video". */
function project(config: string[] = [], format = "sha1"): string {
  const root = temporary("project");
  git(root, "init", "-q", "-b", "main", `--object-format=${format}`);
  for (const entry of config) git(root, "config", ...entry.split("="));
  writeFileSync(join(root, "file.txt"), "committed\n");
  writeFileSync(join(root, "other.txt"), "other\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  dirty(root);
  return root;
}
function dirty(tree: string): void {
  writeFileSync(join(tree, "file.txt"), "the user's edit\n");
  writeFileSync(join(tree, "video.bin"), randomBytes(VIDEO_BYTES));
}

const files = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => `${relative(dir, path)} ${statSync(path).size}`)
    .sort();
/** Every file of the Git directory behind `tree` with its size: the object database (what
 * `git count-objects` sums up), and the refs, logs and index beside it. */
const userRepository = (tree: string) => ({
  files: files(git(tree, "rev-parse", "--path-format=absolute", "--git-common-dir")),
  objects: git(tree, "count-objects", "-v"),
});
const storeBytes = (root: string) =>
  files(join(objectStorePath(root), "objects")).reduce(
    (sum, line) => sum + Number(line.split(" ").at(-1)),
    0,
  );

type Behaviour = "edit" | "none" | "fail-after-edit";
/** Edits the project the way an agent does; `during` runs in the middle of its work. */
function harness(
  behaviour: Behaviour,
  text: string,
  during?: (cwd: string) => Promise<void>,
): HarnessAdapter {
  return {
    ...createFakeHarness("fake-success"),
    async *run(spec) {
      const common = { session_id: spec.session_id, ts: new Date().toISOString() };
      yield { ...common, type: "started", observed_model: "fixture" };
      await during?.(spec.cwd);
      if (behaviour !== "none") {
        writeFileSync(join(spec.cwd, "file.txt"), `${text}\n`);
        writeFileSync(join(spec.cwd, `${text}.txt`), `${text}\n`);
      }
      if (behaviour === "fail-after-edit") {
        yield { ...common, type: "error", text: "boom", payload: { code: "boom" } };
        yield { ...common, type: "completed", exit_code: 1 };
      } else {
        const final = { final: true, payload: { final_source: "fake" } };
        yield { ...common, type: "message", text: "Done.", ...final };
        yield { ...common, type: "completed", exit_code: 0 };
      }
    },
  };
}

interface Meta {
  git_result?: unknown;
  apply_state?: string;
  pre_turn_sha?: string | null;
  post_turn_sha?: string | null;
  revert_anchor_id?: string | null;
}
async function run(
  input: Pick<RunInput, "repoRoot"> & Partial<RunInput>,
  work: { behaviour?: Behaviour; text?: string; during?: (cwd: string) => Promise<void> } = {},
) {
  const adapter = harness(work.behaviour ?? "edit", work.text ?? "turn", work.during);
  const result = await new Orchestrator({
    registry: new Map([[adapter.id, adapter]]),
    reviewers: [],
  }).run({
    mode: "agent",
    prompt: "edit",
    harnesses: [adapter.id],
    n: 1,
    review: false,
    inPlace: true,
    ...input,
  });
  const workProduct = join(result.runDir, "final/work_product.yaml");
  const meta = existsSync(workProduct)
    ? new ArtifactStore(result.runDir).readYaml<{ meta: Meta }>(workProduct)!.meta
    : null;
  return { result, meta };
}

/** What `path` holds in a recorded commit or tree, read from the project store alone. */
function kept(root: string, revision: string, path: string): Buffer {
  const store = objectStorePath(root);
  const env = storeEnv(store);
  const blob = gitWithEnv(store, ["rev-parse", `${revision}:${path}`], env);
  return Buffer.from(gitWithEnv(store, ["cat-file", "blob", blob], env));
}
const prune = (root: string, retiredOwners?: ReadonlySet<string>) =>
  pruneProjectObjectStore(projectRuntimeDir(root), {
    dryRun: false,
    graceMs: 0,
    ...(retiredOwners ? { retiredOwners } : {}),
  });

describe("a live turn over a dirty tree", LIMIT, () => {
  it.each([
    { tree: "the project itself", config: [], format: "sha1" },
    // Git streams a file above this size into a pack of its own.
    { tree: "a project with a big file", config: ["core.bigFileThreshold=64k"], format: "sha1" },
    { tree: "a sha256 project", config: [], format: "sha256" },
    { tree: "a caller's linked worktree", config: [], format: "sha1", linked: true },
  ])(
    "leaves the user's repository as it was, and so does its Revert: $tree",
    async ({ config, format, linked = false }) => {
      const root = project(config, format);
      let tree = root;
      if (linked) {
        tree = join(temporary("linked"), "copy");
        git(root, "worktree", "add", "-q", "--detach", tree);
        dirty(tree);
        expect(statSync(join(tree, ".git")).isFile()).toBe(true);
      }
      const video = readFileSync(join(tree, "video.bin"));
      const before = userRepository(tree);
      const status = git(tree, "status", "--porcelain");

      const { result, meta } = await run({
        repoRoot: root,
        ...(linked ? { executionRoot: tree, delegated: true } : {}),
      });

      expect(result.lifecycle).toBe("succeeded");
      expect(userRepository(tree)).toEqual(before);
      // The capture: this turn's change over the user's dirty state, nothing of that state.
      expect(GitObjectResult.safeParse(meta?.git_result).success).toBe(true);
      const patch = read(result.runDir, "final/patch.diff");
      expect(patch).toContain("-the user's edit\n+turn\n");
      expect(patch).toContain("b/turn.txt");
      expect(patch).not.toContain("video.bin");
      // The recorded turn snapshots are whole in the store.
      expect(meta?.apply_state).toBe("applied");
      expect(kept(root, meta!.pre_turn_sha!, "file.txt").toString()).toBe("the user's edit");
      expect(kept(root, meta!.post_turn_sha!, "file.txt").toString()).toBe("turn");
      // Revert returns to the user's own state, which no commit of theirs holds.
      expect(await revertInPlaceFromAnchor(tree, meta!.revert_anchor_id!, root)).toMatchObject({
        reverted: true,
      });
      expect(read(tree, "file.txt")).toBe("the user's edit\n");
      expect(existsSync(join(tree, "turn.txt"))).toBe(false);
      expect(readFileSync(join(tree, "video.bin")).equals(video)).toBe(true);
      expect(git(tree, "status", "--porcelain")).toBe(status);
      expect(userRepository(tree)).toEqual(before);
    },
  );

  it.each([
    { how: "changes nothing", behaviour: "none" as const, lifecycle: "succeeded" },
    { how: "fails after it wrote", behaviour: "fail-after-edit" as const, lifecycle: "failed" },
    { how: "repairs", behaviour: "edit" as const, lifecycle: "succeeded", input: { attempts: 2 } },
    { how: "is stopped", behaviour: "edit" as const, lifecycle: "cancelled", stop: true },
  ])(
    "leaves it as it was when the turn $how",
    async ({ behaviour, lifecycle, input = {}, stop = false }) => {
      const root = project();
      const before = userRepository(root);
      const abort = new AbortController();

      const { result, meta } = await run(
        { repoRoot: root, signal: abort.signal, ...input },
        {
          behaviour,
          during: async () => {
            if (stop) setImmediate(() => abort.abort("user_cancelled"));
          },
        },
      );

      expect(result.lifecycle).toBe(lifecycle);
      expect(userRepository(root)).toEqual(before);
      if (behaviour === "none") {
        expect(meta?.revert_anchor_id ?? null).toBeNull();
        return;
      }
      expect(await revertInPlaceFromAnchor(root, meta!.revert_anchor_id!)).toMatchObject({
        reverted: true,
      });
      expect(read(root, "file.txt")).toBe("the user's edit\n");
      expect(userRepository(root)).toEqual(before);
    },
  );

  it.each([
    { stored: "loose", config: [] },
    { stored: "in a pack", config: ["core.bigFileThreshold=64k"] },
  ])(
    "stores an unchanged untracked file once, however many turns follow ($stored)",
    async ({ config }) => {
      const root = project(config);
      const before = userRepository(root);

      await run({ repoRoot: root }, { text: "first" });
      const first = { bytes: storeBytes(root), ids: objectIds(objectStorePath(root), {}) };
      expect(first.bytes).toBeGreaterThan(VIDEO_BYTES);
      const second = await run({ repoRoot: root }, { text: "second" });

      expect(second.result.lifecycle).toBe("succeeded");
      expect(objectIds(objectStorePath(root), {}).length).toBeGreaterThan(first.ids.length);
      expect(storeBytes(root) - first.bytes).toBeLessThan(VIDEO_BYTES / 4);
      expect(userRepository(root)).toEqual(before);
    },
  );

  it("reads its snapshots through a prune in the middle of a long run and gives them up with the run", async () => {
    const root = project(["core.bigFileThreshold=64k"]);
    const video = git(root, "hash-object", "video.bin");
    const store = objectStorePath(root);
    const holdsVideo = () => holdsObject(store, video, storeEnv(store));
    const passes: Array<{ yielded: boolean; held: boolean }> = [];

    const { result, meta } = await run(
      { repoRoot: root },
      {
        // The pass runs with no grace, as an hour into the run: only custody keeps anything.
        during: async () => {
          passes.push({ yielded: (await prune(root)).yielded, held: holdsVideo() });
        },
      },
    );

    expect(passes).toEqual([{ yielded: false, held: true }]);
    expect(result.lifecycle).toBe("succeeded");
    expect(read(result.runDir, "final/patch.diff")).toContain("-the user's edit\n+turn\n");
    // Between the end of the run and its retirement: the envelope is gone, the run is not.
    await prune(root);
    expect(kept(root, meta!.pre_turn_sha!, "file.txt").toString()).toBe("the user's edit");
    expect(kept(root, meta!.post_turn_sha!, "file.txt").toString()).toBe("turn");
    expect(holdsVideo()).toBe(true);
    expect(await revertInPlaceFromAnchor(root, meta!.revert_anchor_id!)).toMatchObject({
      reverted: true,
    });
    expect(read(root, "file.txt")).toBe("the user's edit\n");

    // Retention retires the run and its revert anchor: nothing else holds the user's file.
    rmSync(join(projectRuntimeDir(root), "anchors"), { recursive: true, force: true });
    const retired = await prune(root, new Set([result.runDir]));
    expect(retired.freedBytes).toBeGreaterThan(VIDEO_BYTES);
    expect(holdsVideo()).toBe(false);
    expect(files(join(store, "objects"))).toEqual([]);
  });
});

it(
  "an isolated run over a dirty tree leaves the user's repository as it was too",
  LIMIT,
  async () => {
    const root = project();
    const video = readFileSync(join(root, "video.bin"));
    const before = userRepository(root);
    const seen: string[] = [];

    const { result } = await run(
      { repoRoot: root, inPlace: false },
      {
        during: async (cwd) => {
          // The candidate starts from the user's state and can use Git on it.
          seen.push(read(cwd, "file.txt"), git(cwd, "show", "HEAD:file.txt"));
          expect(readFileSync(join(cwd, "video.bin")).equals(video)).toBe(true);
          mkdirSync(join(cwd, "made"));
          writeFileSync(join(cwd, "made", "by-agent.txt"), "agent\n");
          git(cwd, "add", "-A");
        },
      },
    );

    expect(result.lifecycle).toBe("succeeded");
    expect(seen).toEqual(["the user's edit\n", "the user's edit"]);
    const patch = read(result.runDir, "final/patch.diff");
    expect(patch).toContain("-the user's edit\n+turn\n");
    expect(patch).toContain("b/made/by-agent.txt");
    expect(patch).not.toContain("video.bin");
    // The fresh verifier checked the result out at that base, which only the store holds.
    const decision = join(result.runDir, "arbitration/decision.yaml");
    expect(new ArtifactStore(result.runDir).readYaml(decision)).toMatchObject({
      final_verify: { attempted: true, applied_cleanly: true },
    });
    expect(read(root, "file.txt")).toBe("the user's edit\n");
    expect(userRepository(root)).toEqual(before);
  },
);
