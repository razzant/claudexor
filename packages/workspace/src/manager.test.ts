import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { composeSpawnEnv, composeBaseEnv, summarizeDiffPaths } from "@claudexor/core";
import { projectRuntimeDir } from "@claudexor/util";
import {
  applyPatchProtected,
  diffWorkingTreeTransient,
  ensureGitRepository,
  git,
  isGitRepo,
  revParse,
  snapshotTree,
} from "./git.js";
import { revertWorkingTreePatch } from "./revert.js";
import { statusPorcelainMeaningful } from "./artifact-paths.js";
import { createRevertAnchor, readRevertPair } from "./anchor-store.js";
import { treeOf } from "./git-result.js";
import { gitEnv } from "./git-run.js";
import { importIntoRepository, objectStorePath } from "./object-store.js";
import { holdsObject } from "../test-support/git.js";
import { branchExists, expectRegistered, registrations } from "../test-support/worktree-state.js";
import { revertDeliveryPair } from "./object-revert.js";
import {
  CLAUDE_BRIDGE_CONTENT,
  CLAUDE_BRIDGE_MARKER,
  LEGACY_CLAUDE_BRIDGE_CONTENT,
} from "./claude-bridge.js";
import { WorkspaceManager } from "./manager.js";
import { removeReleasedEnvelope } from "./released-envelope.js";
import { relativizePlainDiffHeaders } from "./plain-diff.js";
import { advanceThreadWorktree, ensureThreadWorktree, purgeThreadWorktree } from "./thread-tree.js";
import { rmSync as __rmSyncReap } from "node:fs";
import { afterAll as __afterAllReap } from "vitest";

// W-h: reap every temp dir this suite creates so the gate stops leaking tmpdirs.
const __reapDirs: string[] = [];
function reapMk(...args: Parameters<typeof mkdtempSync>): string {
  const dir = mkdtempSync(...args);
  __reapDirs.push(dir);
  return dir;
}
__afterAllReap(() => {
  for (const dir of __reapDirs.splice(0)) __rmSyncReap(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function applyToFreshClone(repo: string, diff: string) {
  const clone = reapMk(join(tmpdir(), "claudexor-diff-clone-"));
  execFileSync("git", ["clone", "-q", repo, clone]);
  execFileSync("git", ["apply", "--check", "-"], { cwd: clone, input: diff });
  execFileSync("git", ["apply", "-"], { cwd: clone, input: diff });
  return clone;
}

/** Reads a repository together with its project store, where a live turn's snapshots are. */
const overStore = (project: string) => ({
  GIT_ALTERNATE_OBJECT_DIRECTORIES: join(objectStorePath(project), "objects"),
});

describe("revertWorkingTreePatch", () => {
  it("restores tracked bytes, reports turn additions including quoted names, and refuses later edits", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-revert-"));
    await git(repo, ["init", "-b", "main"]);
    writeFileSync(join(repo, "keep.ts"), "original\n");
    writeFileSync(join(repo, "other.ts"), "other original\n");
    await git(repo, ["add", "-A"]);
    await git(repo, ["-c", "user.email=t@t.dev", "-c", "user.name=Test", "commit", "-m", "init"]);

    const preTurn = await snapshotTree(repo); // clean -> HEAD
    const special = "naïve file with space.txt";
    function addTurnFiles() {
      writeFileSync(join(repo, "added.ts"), "new file from the turn\n");
      writeFileSync(join(repo, special), "added by turn\n");
    }
    writeFileSync(join(repo, "keep.ts"), "MUTATED by the turn\n");
    addTurnFiles();
    const postTurn = await snapshotTree(repo);
    const patch = (await git(repo, ["diff", "--binary", preTurn, postTurn])).stdout;

    // A later user edit outside the turn-owned patch (including staged index
    // state) must survive the scoped reverse apply byte-for-byte.
    writeFileSync(join(repo, "other.ts"), "later user edit\n");
    await git(repo, ["add", "--", "other.ts"]);
    const indexRel = (await git(repo, ["rev-parse", "--git-path", "index"])).stdout.trim();
    const indexPath = isAbsolute(indexRel) ? indexRel : resolve(repo, indexRel);
    const indexBefore = readFileSync(indexPath);

    // Happy path: turn-owned hunks still equal the postimage -> restore only them.
    const r1 = await revertWorkingTreePatch(repo, patch);
    expect(r1.reverted).toBe(true);
    expect(r1.removed.sort()).toEqual(["added.ts", special]);
    expect(readFileSync(join(repo, "keep.ts"), "utf8")).toBe("original\n");
    expect(existsSync(join(repo, "added.ts"))).toBe(false);
    expect(existsSync(join(repo, special))).toBe(false);
    expect(readFileSync(join(repo, "other.ts"), "utf8")).toBe("later user edit\n");
    expect(readFileSync(indexPath).equals(indexBefore)).toBe(true);

    // Restore both postimages so only the later edit to keep.ts can block the reverse.
    addTurnFiles();
    writeFileSync(join(repo, "keep.ts"), "edited again after the turn\n");
    const r2 = await revertWorkingTreePatch(repo, patch);
    expect(r2.reverted).toBe(false);
    expect(r2.reason).toMatch(/postimage no longer matches|user edits/);
    // W3: the producer classifies the refusal with a typed code (consumed by
    // control-api instead of regexing the English message).
    expect(r2.reasonCode).toBe("postimage_diverged");
    // The refused revert touched nothing.
    expect(readFileSync(join(repo, "keep.ts"), "utf8")).toBe("edited again after the turn\n");
    expect(readFileSync(join(repo, "added.ts"), "utf8")).toBe("new file from the turn\n");
    expect(readFileSync(join(repo, special), "utf8")).toBe("added by turn\n");
    expect(readFileSync(indexPath)).toEqual(indexBefore);
  });
});

describe("transient in-place diff", () => {
  it("keeps candidate blobs out of the user repository and refuses a diverged rollback", async () => {
    const repo = await initRepo();
    const base = await revParse(repo, "HEAD");
    const secret = `sk-${"a".repeat(24)}`;
    writeFileSync(join(repo, "unsafe.txt"), `${secret}\n`);

    const patch = await diffWorkingTreeTransient(repo, base);
    expect(patch).toContain(secret);
    function expectNoSecretInBlobs() {
      const objects = execFileSync(
        "git",
        [
          "-C",
          repo,
          "cat-file",
          "--batch-all-objects",
          "--batch-check=%(objectname) %(objecttype)",
        ],
        { encoding: "utf8" },
      );
      let blobs = 0;
      for (const line of objects.trim().split("\n")) {
        const [sha, type] = line.split(" ");
        if (type !== "blob" || !sha) continue;
        blobs++;
        expect(execFileSync("git", ["-C", repo, "cat-file", "blob", sha]).includes(secret)).toBe(
          false,
        );
      }
      expect(blobs).toBeGreaterThan(0);
    }
    expectNoSecretInBlobs();

    const reverted = await revertWorkingTreePatch(repo, patch, { isolateObjectWrites: true });
    expect(reverted).toMatchObject({ reverted: true });
    expect(existsSync(join(repo, "unsafe.txt"))).toBe(false);

    // Simulate a concurrent write after a fresh capture. The checked reverse
    // refuses and preserves the later bytes instead of claiming a safe rollback.
    writeFileSync(join(repo, "unsafe.txt"), `${secret}\n`);
    const divergentPatch = await diffWorkingTreeTransient(repo, base);
    writeFileSync(join(repo, "unsafe.txt"), "later user bytes\n");
    const refused = await revertWorkingTreePatch(repo, divergentPatch, {
      isolateObjectWrites: true,
    });
    expect(refused).toMatchObject({ reverted: false, reasonCode: "postimage_diverged" });
    expect(readFileSync(join(repo, "unsafe.txt"), "utf8")).toBe("later user bytes\n");
    expectNoSecretInBlobs();
  });

  it("handles a macOS repository path containing the path-list separator", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor:colon-"));
    await git(repo, ["init", "-b", "main"]);
    writeFileSync(join(repo, "README.md"), "# test\n");
    await git(repo, ["add", "-A"]);
    await git(repo, ["-c", "user.email=t@t.dev", "-c", "user.name=Test", "commit", "-m", "init"]);
    const base = await revParse(repo, "HEAD");
    writeFileSync(join(repo, "changed.txt"), "changed\n");
    expect(await diffWorkingTreeTransient(repo, base)).toContain("changed.txt");
  });
});

async function initRepo(): Promise<string> {
  const repo = reapMk(join(tmpdir(), "claudexor-ws-"));
  await git(repo, ["init", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "-A"]);
  await git(repo, ["-c", "user.email=t@t.dev", "-c", "user.name=Test", "commit", "-m", "init"]);
  return repo;
}

async function pruneUnreachable(repo: string) {
  expect((await git(repo, ["reflog", "expire", "--expire=now", "--all"])).code).toBe(0);
  expect((await git(repo, ["gc", "--prune=now"])).code).toBe(0);
}

async function repoWithGuidance() {
  const repo = reapMk(join(tmpdir(), "claudexor-ws-bridge-"));
  await git(repo, ["init", "-b", "main"]);
  writeFileSync(join(repo, "AGENTS.md"), "# project agents guidance\n");
  await git(repo, ["add", "-A"]);
  await git(repo, ["-c", "user.email=t@t.dev", "-c", "user.name=Test", "commit", "-m", "init"]);
  return repo;
}

describe("WorkspaceManager", () => {
  it("creates an isolated worktree with scoped dirs and captures a diff", async () => {
    const repo = await initRepo();
    const mgr = new WorkspaceManager(repo);
    const env = await mgr.create({ taskId: "task-1", attemptId: "a01", baseRef: "HEAD" });

    const base = join(projectRuntimeDir(repo), "workspaces", "task-1", "a01");
    expect(env.home_dir).toBe(join(base, "home"));
    expect(env.home_dir).not.toBe(process.env.HOME);
    expect(
      lstatSync(join(env.home_dir, "Library", "Keychains"), { throwIfNoEntry: false }),
    ).toBeUndefined();
    expect(env.harness_config_dirs["cursor_config"]).toBe(join(env.home_dir, ".cursor"));
    expect(env.harness_config_dirs["codex_home"]).toBe(join(env.home_dir, ".codex"));
    expect(existsSync(env.worktree_path)).toBe(true);
    expect(existsSync(env.harness_config_dirs["codex_home"] as string)).toBe(true);

    const scoped = mgr.envFor(env);
    expect(scoped.HOME).toBe(env.home_dir);
    expect(scoped.CODEX_HOME).toBe(join(env.home_dir, ".codex"));
    expect(scoped.CLAUDE_CONFIG_DIR).toBe(join(env.home_dir, ".claude"));

    writeFileSync(join(env.worktree_path, "NEW.txt"), "hello world\n");
    // Simulate a harness writing secrets/state into its scoped HOME (e.g. codex auth.json).
    writeFileSync(
      join(env.harness_config_dirs["codex_home"] as string, "auth.json"),
      '{"OPENAI_API_KEY":"sk-secret"}\n',
    );
    const diff = await mgr.diff(env);
    expect(diff).toContain("NEW.txt");
    expect(diff).toContain("hello world");
    // Scoped HOME lives outside the worktree, so its contents must never leak into the diff.
    expect(diff).not.toContain("auth.json");
    expect(diff).not.toContain("sk-secret");

    await mgr.dispose(env);
    expect(existsSync(env.worktree_path)).toBe(false);
    // Dispose also removes the scoped dirs (no lingering credentials).
    expect(existsSync(env.home_dir)).toBe(false);
  });

  it("writes the CLAUDE.md bridge into the envelope worktree and keeps it out of the candidate patch (INV-113)", async () => {
    // A project that standardizes on AGENTS.md with no CLAUDE.md.
    const repo = await repoWithGuidance();

    const mgr = new WorkspaceManager(repo);
    const env = await mgr.create({ taskId: "task-bridge", attemptId: "a01", baseRef: "HEAD" });

    // The worktree (materialized only from the COMMITTED tree) now carries a
    // generated compatibility CLAUDE.md (creation only; reading is not proven).
    const bridgePath = join(env.worktree_path, "CLAUDE.md");
    expect(existsSync(bridgePath)).toBe(true);
    const bridge = readFileSync(bridgePath, "utf8");
    expect(bridge).toContain("@AGENTS.md");
    expect(bridge).toContain(CLAUDE_BRIDGE_MARKER);

    // A candidate makes a real change; the generated bridge stays untouched.
    writeFileSync(join(env.worktree_path, "feature.ts"), "export const x = 1;\n");
    const diff = await mgr.diff(env);
    // The real change is captured...
    expect(diff).toContain("feature.ts");
    // ...but the bridge WE created this run, still byte-identical, NEVER pollutes
    // patch.diff (created-this-run fact AND byte-equality both hold).
    expect(diff).not.toContain("CLAUDE.md");
    expect(diff).not.toContain("@AGENTS.md");

    await mgr.dispose(env);
  });

  it("generates no CLAUDE.md bridge for a direct in-place run or a thread worktree (#691)", async () => {
    const repo = await repoWithGuidance();

    const mgr = new WorkspaceManager(repo);
    const live = await mgr.create({ taskId: "task-bridge-live", attemptId: "a01", inPlace: true });
    expect(existsSync(join(live.worktree_path, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(repo, "CLAUDE.md"))).toBe(false);
    await mgr.dispose(live);

    // A single-candidate thread turn runs directly in this persistent tree.
    const thread = await ensureThreadWorktree(repo, "th-bridge");
    expect(existsSync(join(thread.path, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(thread.path, "CLAUDE.md"))).toBe(false);
  });

  it("captures a candidate-authored CLAUDE.md (no bridge marker) in the patch", async () => {
    // No AGENTS.md -> no generated bridge; a candidate that authors its OWN
    // CLAUDE.md must have it captured like any real change (exact-path exclusion
    // is gated on the created-this-run fact plus byte-equality, never on the
    // basename alone — and here Claudexor created no bridge this run).
    const repo = await initRepo();
    const mgr = new WorkspaceManager(repo);
    const env = await mgr.create({ taskId: "task-userclaude", attemptId: "a01", baseRef: "HEAD" });
    expect(existsSync(join(env.worktree_path, "CLAUDE.md"))).toBe(false);
    writeFileSync(join(env.worktree_path, "CLAUDE.md"), "# my own claude notes\n");
    const diff = await mgr.diff(env);
    expect(diff).toContain("CLAUDE.md");
    expect(diff).toContain("my own claude notes");
    await mgr.dispose(env);
  });

  it("A-3: captures a candidate edit to the generated bridge even when the marker is kept", async () => {
    // A-3 regression: exclusion is BYTE-EQUALITY, not marker substring. A
    // candidate that appends real instructions to the generated CLAUDE.md but
    // leaves the ownership marker in place must NOT be silently dropped from
    // patch.diff (a substring check on the marker lost that work).
    const repo = await repoWithGuidance();

    const mgr = new WorkspaceManager(repo);
    const env = await mgr.create({ taskId: "task-bridge-edit", attemptId: "a01", baseRef: "HEAD" });
    const bridgePath = join(env.worktree_path, "CLAUDE.md");
    const generated = readFileSync(bridgePath, "utf8");
    expect(generated).toContain(CLAUDE_BRIDGE_MARKER);

    // The candidate EDITS the bridge but keeps the ownership marker comment.
    writeFileSync(bridgePath, generated + "\n# Candidate-added project rules: prefer X over Y.\n");
    expect(readFileSync(bridgePath, "utf8")).toContain(CLAUDE_BRIDGE_MARKER);

    const diff = await mgr.diff(env);
    // The candidate's edit — marker retained — IS captured, not dropped.
    expect(diff).toContain("CLAUDE.md");
    expect(diff).toContain("Candidate-added project rules");
    await mgr.dispose(env);
  });

  it("the created-this-run bridge fact survives a manager restart (persisted marker)", async () => {
    // gate-5 advisory: the fact was in-memory per-instance, so a daemon
    // restart mid-run lost it and diff() CAPTURED our own pristine bridge as
    // if candidate-authored. The envelope-id-bound bridge-created.json marker
    // keeps the exclusion across manager recreation; a pristine bridge stays
    // out of the patch even when a FRESH manager runs the diff.
    const repo = await repoWithGuidance();

    const runtimeRoot = reapMk(join(tmpdir(), "claudexor-ws-bridge-restart-rt-"));
    const creator = new WorkspaceManager(repo, { runtimeRoot });
    const env = await creator.create({
      taskId: "task-bridge-restart",
      attemptId: "a01",
      baseRef: "HEAD",
    });
    expect(readFileSync(join(env.worktree_path, "CLAUDE.md"), "utf8")).toBe(CLAUDE_BRIDGE_CONTENT);
    const marker = join(dirname(env.worktree_path), "bridge-created.json");
    expect(JSON.parse(readFileSync(marker, "utf8"))).toMatchObject({
      envelope_id: env.id,
      generation: "envelope-v1",
    });
    writeFileSync(join(env.worktree_path, "feature.ts"), "export const x = 1;\n");
    // A DIFFERENT manager instance (same runtime root) runs the diff — the
    // in-memory set is empty, only the persisted marker can prove the fact.
    const restarted = new WorkspaceManager(repo, { runtimeRoot });
    const diff = await restarted.diff(env);
    expect(diff).toContain("feature.ts");
    expect(diff).not.toContain("CLAUDE.md");
    await creator.dispose(env);
  });

  it("CX590: captures a candidate that rewrites this run's bridge to the other generation's exact bytes", async () => {
    // The created-this-run fact names WHICH bytes Claudexor wrote. A candidate
    // that turns the current generated bridge into the exact legacy bytes made
    // a real edit; neither the creating manager nor a restarted one may drop it.
    const repo = await repoWithGuidance();

    const runtimeRoot = reapMk(join(tmpdir(), "claudexor-ws-bridge-generation-rt-"));
    const creator = new WorkspaceManager(repo, { runtimeRoot });
    const env = await creator.create({
      taskId: "task-bridge-gen",
      attemptId: "a01",
      baseRef: "HEAD",
    });
    const bridgePath = join(env.worktree_path, "CLAUDE.md");
    expect(readFileSync(bridgePath, "utf8")).toBe(CLAUDE_BRIDGE_CONTENT);

    writeFileSync(bridgePath, LEGACY_CLAUDE_BRIDGE_CONTENT);
    for (const mgr of [creator, new WorkspaceManager(repo, { runtimeRoot })]) {
      const diff = await mgr.diff(env);
      expect(diff).toContain("CLAUDE.md");
      expect(diff).toContain("delete to stop bridging");
    }
    await creator.dispose(env);
  });

  it("CX590: a pre-upgrade envelope marker still means the legacy bytes, and only those", async () => {
    // An envelope prepared before CX590 recorded only its id; its writer could
    // emit only the legacy bytes. A restarted manager keeps that pristine
    // bridge out of the patch, and captures a candidate rewrite to the
    // current generation's bytes.
    const repo = await repoWithGuidance();

    const runtimeRoot = reapMk(join(tmpdir(), "claudexor-ws-bridge-legacy-marker-rt-"));
    const creator = new WorkspaceManager(repo, { runtimeRoot });
    const env = await creator.create({
      taskId: "task-bridge-legacy",
      attemptId: "a01",
      baseRef: "HEAD",
    });
    const bridgePath = join(env.worktree_path, "CLAUDE.md");
    // Reproduce the pre-CX590 envelope on disk: legacy bytes, id-only marker.
    writeFileSync(bridgePath, LEGACY_CLAUDE_BRIDGE_CONTENT);
    writeFileSync(
      join(dirname(env.worktree_path), "bridge-created.json"),
      JSON.stringify({ envelope_id: env.id, created_at: "2026-11-01T00:00:00.000Z" }) + "\n",
    );
    writeFileSync(join(env.worktree_path, "feature.ts"), "export const x = 1;\n");

    const pristine = await new WorkspaceManager(repo, { runtimeRoot }).diff(env);
    expect(pristine).toContain("feature.ts");
    expect(pristine).not.toContain("CLAUDE.md");

    writeFileSync(bridgePath, CLAUDE_BRIDGE_CONTENT);
    const rewritten = await new WorkspaceManager(repo, { runtimeRoot }).diff(env);
    expect(rewritten).toContain("CLAUDE.md");
    expect(rewritten).toContain("disposable compatibility file");
    await creator.dispose(env);
  });

  it("A-3 residual: captures a candidate that rewrites a PRE-EXISTING committed CLAUDE.md to exactly the bridge bytes", async () => {
    // The A-3 residual corner: byte-equality alone cannot tell "Claudexor wrote
    // this bridge this run" from "a candidate rewrote a pre-existing committed
    // CLAUDE.md to exactly CLAUDE_BRIDGE_CONTENT". Here a CLAUDE.md is already
    // committed with DIFFERENT content, so ensureClaudeBridge never creates the
    // bridge this run (claude_exists). The candidate then rewrites it to the exact
    // bridge bytes. Because the created-this-run fact is absent, the exclusion is
    // NOT applied and the candidate's real edit is captured — failing toward
    // CAPTURE, not silently dropped.
    const repo = reapMk(join(tmpdir(), "claudexor-ws-bridge-preexisting-"));
    await git(repo, ["init", "-b", "main"]);
    writeFileSync(join(repo, "AGENTS.md"), "# project agents guidance\n");
    writeFileSync(join(repo, "CLAUDE.md"), "# pre-existing hand-written claude rules\n");
    await git(repo, ["add", "-A"]);
    await git(repo, ["-c", "user.email=t@t.dev", "-c", "user.name=Test", "commit", "-m", "init"]);

    const mgr = new WorkspaceManager(repo);
    const env = await mgr.create({ taskId: "task-bridge-preexisting", attemptId: "a01" });
    const bridgePath = join(env.worktree_path, "CLAUDE.md");
    // The committed CLAUDE.md was materialized as-is; Claudexor did NOT create it.
    expect(readFileSync(bridgePath, "utf8")).toContain("pre-existing hand-written claude rules");

    // The candidate rewrites it to EXACTLY the generated bridge bytes.
    writeFileSync(bridgePath, CLAUDE_BRIDGE_CONTENT);

    const diff = await mgr.diff(env);
    // The rewrite is a real candidate edit and MUST be captured, not dropped.
    expect(diff).toContain("CLAUDE.md");
    expect(diff).toContain("pre-existing hand-written claude rules");
    await mgr.dispose(env);
  });

  it("every lane env (envelope / read-only scoped / durable thread lane) rides the managed-runner Node prepend (QA-022, INV-067)", async () => {
    const repo = await initRepo();
    const mgr = new WorkspaceManager(repo);

    // A fake, spawnable, non-Homebrew Node standing in for the daemon's own
    // notarized runtime; its dir must win over an ad-hoc Homebrew Node.
    // Canonicalize: the prepend now anchors the REAL dir (realpath), and on
    // macOS tmpdir is /var -> /private/var.
    const runnerDir = realpathSync(reapMk(join(tmpdir(), "lane-runner-")));
    const fakeNode = join(runnerDir, "node");
    writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeNode, 0o755);
    const hostileParent = { HOME: "/parent", PATH: "/opt/homebrew/bin:/usr/bin" };

    const envelope = await mgr.create({ taskId: "lane-env", attemptId: "a01", baseRef: "HEAD" });
    const readOnly = mgr.readOnlyHomeEnv();
    const laneHome = mgr.laneHomeEnv("thread-1", "codex", null);

    const laneEnvs: Array<[string, Record<string, string>]> = [
      ["isolated envelope", mgr.envFor(envelope)],
      ["read-only scoped HOME", readOnly.env],
      ["durable thread lane", laneHome.env],
    ];

    const original = process.execPath;
    try {
      process.execPath = fakeNode;
      vi.stubEnv("PATH", hostileParent.PATH).stubEnv("HOME", hostileParent.HOME);
      for (const mode of ["mirror_native", "clean"] as const) {
        expect(
          composeBaseEnv(mode, hostileParent, fakeNode, "darwin").PATH?.split(delimiter)[0],
        ).toBe(runnerDir);
        for (const [label, laneEnv] of laneEnvs) {
          const spawnEnv = composeSpawnEnv(mode, laneEnv);
          expect(spawnEnv.PATH?.split(delimiter)[0], `${mode} / ${label}`).toBe(runnerDir);
          expect(spawnEnv.HOME).toBe(laneEnv.HOME);
        }
      }
    } finally {
      process.execPath = original;
      vi.unstubAllEnvs();
      await Promise.all([mgr.dispose(envelope), readOnly.dispose()]);
    }
  });

  it("excludes the run-owned artifact child from the candidate diff but keeps real code (F4)", async () => {
    const repo = await initRepo();
    const mgr = new WorkspaceManager(repo);
    const env = await mgr.create({ taskId: "task-art", attemptId: "a01", baseRef: "HEAD" });

    // A harness saves a screenshot for the user into its run-owned artifact child...
    const artifactDir = mgr.ensureArtifactDirectory(env);
    mkdirSync(join(artifactDir, "browser"), { recursive: true });
    writeFileSync(join(artifactDir, "browser", "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    // ...and a screenshot-only run yields NO candidate diff → noChanges.
    expect((await mgr.diff(env)).trim()).toBe("");

    // A real code change alongside the artifact is still reviewed; the artifact
    // is never in the diff.
    writeFileSync(join(env.worktree_path, "src.ts"), "export const x = 1;\n");
    const mixed = await mgr.diff(env);
    expect(mixed).toContain("src.ts");
    expect(mixed).not.toContain("shot.png");
    expect(mixed).not.toContain(".claudexor-artifacts");

    await mgr.dispose(env);
  });

  it("excludes and cleans only the run-owned artifact child in an in-place repo", async () => {
    const repo = await initRepo();
    const artifactRoot = join(repo, ".claudexor-artifacts");
    mkdirSync(artifactRoot);
    const userFile = join(artifactRoot, "user-notes.txt");
    writeFileSync(userFile, "pre-existing\n");
    await git(repo, ["add", "--", ".claudexor-artifacts/user-notes.txt"]);
    await git(repo, [
      "-c",
      "user.email=t@t.dev",
      "-c",
      "user.name=Test",
      "commit",
      "-m",
      "user artifacts",
    ]);

    const runtimeRoot = reapMk(join(tmpdir(), "claudexor-artifact-owner-"));
    const mgr = new WorkspaceManager(repo, { runtimeRoot });
    const env = await mgr.create({ taskId: "task-owned-art", attemptId: "a01", inPlace: true });
    const owned = mgr.ensureArtifactDirectory(env);
    mkdirSync(join(owned, "browser"));
    writeFileSync(join(owned, "browser", "shot.png"), Buffer.from([0x89, 0x50]));
    writeFileSync(userFile, "user edit after run start\n");

    const diff = await mgr.diff(env);
    expect(diff).toContain("user edit after run start");
    expect(diff).not.toContain(`${env.id}/`);
    expect(diff).not.toContain("shot.png");

    await mgr.dispose(env);
    expect(readFileSync(userFile, "utf8")).toBe("user edit after run start\n");
    expect(existsSync(owned)).toBe(false);
    expect(existsSync(artifactRoot)).toBe(true);
  });

  it.each(["", "app"])(
    "in-place: exactly the run's artifact child stays out of a turn, project at %j (#837)",
    async (at) => {
      const repo = await initRepo();
      const project = join(repo, at);
      const put = (folder: string, name: string) => {
        mkdirSync(join(project, folder), { recursive: true });
        writeFileSync(join(project, folder, name), `${name}\n`);
      };
      const earlier = ".claudexor-artifacts/env-0123456789ab";
      put(earlier, "kept.pdf");
      const runtimeRoot = reapMk(join(tmpdir(), "claudexor-artifact-turn-"));
      const runDir = reapMk(join(tmpdir(), "claudexor-artifact-run-"));
      const mgr = new WorkspaceManager(project, { runtimeRoot, runDir });
      const env = await mgr.create({ taskId: "t-turn", attemptId: "a01", inPlace: true });
      const before = env.base_sha!;
      mgr.ensureArtifactDirectory(env);
      const own = mgr.ownedArtifactRelativeDirectory(env)!;
      put(own, "report.pdf");
      put(own, ".gitignore");
      const store = overStore(project);
      expect(await treeOf(repo, await mgr.turnSnapshot(), store)).toBe(
        await treeOf(repo, before, store),
      );
      expect(await mgr.diff(env)).toBe("");

      // Without a run nothing would ever let the snapshot go.
      const runless = new WorkspaceManager(project, { runtimeRoot });
      await expect(runless.turnSnapshot()).rejects.toThrow("the run that keeps it");

      // Another run's folder, and the same path below another folder, belong to the project.
      put(earlier, "added.txt");
      put(`nested/${own}`, "added.txt");
      const added = [`${earlier}/added.txt`, `nested/${own}/added.txt`];
      const changed = added.map((path) => posix.join(at, path));
      const turn = await mgr.turnSnapshot();
      const listed = await gitEnv(repo, ["diff", "--name-only", before, turn], store);
      expect(listed.stdout.trim().split("\n")).toEqual(changed);
      expect(summarizeDiffPaths(await mgr.diff(env)).paths).toEqual(changed);
      await mgr.dispose(env);
    },
  );

  it.each(["in place", "isolated"])(
    "captures a turn in a project that ignores the artifact folder, %s (#837)",
    async (mode) => {
      const repo = await initRepo();
      writeFileSync(join(repo, ".gitignore"), ".claudexor-artifacts/\n");
      await git(repo, ["add", "-A"]);
      const author = ["-c", "user.email=t@t.dev", "-c", "user.name=Test"];
      await git(repo, [...author, "commit", "-m", "ignore the artifact folder"]);
      const runDir = reapMk(join(tmpdir(), "claudexor-artifact-run-"));
      const mgr = new WorkspaceManager(repo, { runDir });
      const inPlace = mode === "in place";
      const env = await mgr.create({ taskId: "t-ignored", attemptId: "a01", inPlace });
      writeFileSync(join(mgr.ensureArtifactDirectory(env), "report.pdf"), "%PDF");
      writeFileSync(join(env.worktree_path, "work.txt"), "done\n");

      // Used to throw `add -A (capture)`: Git refuses to be told of an ignored path.
      expect(summarizeDiffPaths(await mgr.diff(env)).paths).toEqual(["work.txt"]);
      if (inPlace) {
        const turn = await mgr.turnSnapshot();
        const range = ["diff", "--name-only", env.base_sha!, turn];
        const listed = await gitEnv(repo, range, overStore(repo));
        expect(listed.stdout).toBe("work.txt\n");
      }
      await mgr.dispose(env);
    },
  );

  it("tells the next run which files of the artifact child nobody answered for (#837)", async () => {
    const repo = await initRepo();
    const run = () => new WorkspaceManager(repo); // Only the marker passes from one to another.
    const env = await run().create({ taskId: "t-handover", attemptId: "a01" });
    run().ensureArtifactDirectory(env);
    const base = join(projectRuntimeDir(repo), "workspaces", "t-handover", "a01");
    const marker = () => JSON.parse(readFileSync(join(base, "artifact-created.json"), "utf8"));
    // Like that of an earlier release, a marker without these facts leaves nothing open.
    const plain = marker();
    expect(run().artifactHandover(env)).toEqual({});

    const work = { found: { "a.pdf": "7:4:1.25:2.5" }, copies: join(base, "produced") };
    run().handOverArtifacts(env, work);
    expect(run().artifactHandover(env)).toEqual(work);
    expect(run().keepArtifactDirectory(env)).toBeNull();
    const unsaved = { "b.pdf": "8:4:1.25:2.5", closed: null };
    run().handOverArtifacts(env, { unsaved });
    expect(marker()).toEqual({ ...plain, kept: true, unsaved });

    // A marker that cannot be replaced stays whole.
    const next = join(base, `artifact-created.json.${process.pid}.tmp`);
    mkdirSync(next);
    run().handOverArtifacts(env, {});
    expect(run().artifactHandover(env)).toEqual({ unsaved });
    rmSync(next, { recursive: true });
    run().handOverArtifacts(env, {});
    expect(marker()).toEqual({ ...plain, kept: true });
    await run().dispose(env);
  });

  it("refuses an artifact-child collision without claiming or deleting its bytes", async () => {
    const repo = await initRepo();
    const runtimeRoot = reapMk(join(tmpdir(), "claudexor-artifact-collision-"));
    const mgr = new WorkspaceManager(repo, { runtimeRoot });
    const env = await mgr.create({ taskId: "task-art-collision", attemptId: "a01", inPlace: true });
    const collision = join(repo, ".claudexor-artifacts", env.id);
    mkdirSync(collision, { recursive: true });
    const sentinel = join(collision, "user.txt");
    writeFileSync(sentinel, "pre-existing user bytes\n");

    expect(() => mgr.ensureArtifactDirectory(env)).toThrow(/unexpectedly already exists/);
    await mgr.dispose(env);
    expect(readFileSync(sentinel, "utf8")).toBe("pre-existing user bytes\n");
  });

  it("capture/create/diff/dispose preserves the live index and arbitrary project .claudexor bytes", async () => {
    const repo = await initRepo();
    mkdirSync(join(repo, ".claudexor"), { recursive: true });
    const ignorePath = join(repo, ".claudexor", ".gitignore");
    const ignoreBytes = Buffer.from("# user-owned\r\n!keep-this\r\n", "utf8");
    writeFileSync(ignorePath, ignoreBytes);
    chmodSync(ignorePath, 0o640);
    await git(repo, ["add", "--", ".claudexor/.gitignore"]);
    await git(repo, [
      "-c",
      "user.email=t@t.dev",
      "-c",
      "user.name=Test",
      "commit",
      "-m",
      "user config",
    ]);

    // Preserve a pre-existing staged change, an unstaged edit, and a legal
    // newline-bearing untracked filename through every capture path.
    writeFileSync(join(repo, "staged.txt"), "already staged\n");
    await git(repo, ["add", "--", "staged.txt"]);
    writeFileSync(join(repo, "README.md"), "# unstaged user edit\n");
    writeFileSync(join(repo, "line\nbreak.txt"), "untracked\n");

    const indexRel = (await git(repo, ["rev-parse", "--git-path", "index"])).stdout.trim();
    const indexPath = isAbsolute(indexRel) ? indexRel : resolve(repo, indexRel);
    const indexBefore = readFileSync(indexPath);
    const statusBefore = (
      await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])
    ).stdout;
    const ignoreModeBefore = statSync(ignorePath).mode & 0o777;

    const manager = new WorkspaceManager(repo);
    const env = await manager.create({
      taskId: "safe-state",
      attemptId: "a01",
      dirtyPolicy: "snapshot",
    });
    writeFileSync(join(env.worktree_path, "candidate.txt"), "candidate\n");
    const diff = await manager.diff(env);
    expect(diff).toContain("candidate.txt");
    await manager.dispose(env);

    expect(readFileSync(indexPath).equals(indexBefore)).toBe(true);
    expect(
      (await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).stdout,
    ).toBe(statusBefore);
    expect(readFileSync(ignorePath).equals(ignoreBytes)).toBe(true);
    expect(statSync(ignorePath).mode & 0o777).toBe(ignoreModeBefore);
    expect(existsSync(join(repo, ".claudexor", "workspaces"))).toBe(false);
    expect(existsSync(join(repo, ".claudexor-review-evidence"))).toBe(false);
  });

  it("snapshotTree succeeds in-place when the project gitignores .claudexor (the v0.10 bug)", async () => {
    const repo = await initRepo();
    // The project ignores .claudexor in ITS OWN .gitignore — the failing case the
    // user hit on an in-place agent turn ("paths are ignored ... use -f").
    writeFileSync(join(repo, ".gitignore"), ".claudexor\n.claudexor-review-evidence\n");
    await git(repo, ["add", "-A"]);
    await git(repo, [
      "-c",
      "user.email=t@t.dev",
      "-c",
      "user.name=Test",
      "commit",
      "-m",
      "gitignore .claudexor",
    ]);
    // Materialize the self-ignored run dir (mirrors a concurrent in-place turn).
    mkdirSync(join(repo, ".claudexor", "runs", "run-x"), { recursive: true });
    writeFileSync(join(repo, ".claudexor", ".gitignore"), "*\n");
    writeFileSync(join(repo, ".claudexor", "runs", "run-x", "artifact.txt"), "run artifact\n");
    // A genuine dirty user edit so the snapshot path runs (not the clean->HEAD shortcut).
    writeFileSync(join(repo, "user-edit.txt"), "dirty work\n");

    // Used to throw `snapshot add -A failed: ... paths are ignored ... use -f`.
    const snap = await snapshotTree(repo);
    const head = (await git(repo, ["rev-parse", "HEAD"])).stdout.trim();
    expect(snap).not.toBe(head); // a real dirty snapshot, not the clean fallback
    // The snapshot captures the user edit but never the gitignored .claudexor artifacts.
    const tree = (await git(repo, ["ls-tree", "-r", "--name-only", snap])).stdout;
    expect(tree).toContain("user-edit.txt");
    expect(tree).not.toContain(".claudexor");
  });

  it("refuses a dirty repo by default, allows snapshot", async () => {
    const repo = await initRepo();
    writeFileSync(join(repo, "README.md"), "# changed (uncommitted)\n");
    const mgr = new WorkspaceManager(repo);

    await expect(mgr.create({ taskId: "t2", attemptId: "a01" })).rejects.toThrow(/dirty/);

    const env = await mgr.create({ taskId: "t3", attemptId: "a01", dirtyPolicy: "snapshot" });
    expect(existsSync(env.worktree_path)).toBe(true);
    expect(readFileSync(join(env.worktree_path, "README.md"), "utf8")).toBe(
      "# changed (uncommitted)\n",
    );
    expect(await revParse(env.worktree_path, "HEAD")).toBe(env.base_sha);
    expect(
      execFileSync("git", ["-C", env.worktree_path, "show", "HEAD:README.md"], {
        encoding: "utf8",
      }),
    ).toBe("# changed (uncommitted)\n");
    await mgr.dispose(env);
  });

  it("in-place: works on a non-git dir, diffs via snapshot, and dispose never deletes the live tree", async () => {
    // A plain (non-git) directory stands in for a stateful external environment.
    const dir = reapMk(join(tmpdir(), "claudexor-inplace-"));
    writeFileSync(join(dir, "a.txt"), "one\n");
    const artifactRoot = join(dir, ".claudexor-artifacts");
    mkdirSync(artifactRoot);
    const userArtifact = join(artifactRoot, "user-notes.txt");
    writeFileSync(userArtifact, "before\n");
    const mgr = new WorkspaceManager(dir);

    const env = await mgr.create({ taskId: "t-ip", attemptId: "converge", inPlace: true });
    // The envelope points at the live tree; base_sha is null (no git) and scoped HOME is outside it.
    expect(env.worktree_path).toBe(dir);
    expect(env.base_sha).toBeNull();
    expect(existsSync(env.harness_config_dirs["codex_home"] as string)).toBe(true);
    // In-place records the EFFECTIVE dirty policy (dirty state folds into the
    // per-turn base snapshot), never echoing an ignored request.
    expect(env.dirty_policy).toBe("snapshot");
    const ownedArtifactDir = mgr.ensureArtifactDirectory(env);

    // Simulate the harness mutating the live tree in place (incl. a file
    // under a path that repo-relative protected globs like `test/**` watch).
    writeFileSync(join(dir, "a.txt"), "two\n");
    writeFileSync(join(dir, "b.txt"), "new file\n");
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(join(dir, "test", "guard.spec.js"), "// protected\n");
    writeFileSync(userArtifact, "after\n");
    // A basename-only `diff -x <envelope-id>` would also hide these unrelated
    // user paths. Only the exact root child below may disappear from capture.
    const unrelatedSameBasename = join(dir, "notes", env.id);
    mkdirSync(unrelatedSameBasename, { recursive: true });
    writeFileSync(join(unrelatedSameBasename, "keep.txt"), "keep me\n");
    const nestedUserSameBasename = join(artifactRoot, "user-space", env.id);
    mkdirSync(nestedUserSameBasename, { recursive: true });
    writeFileSync(join(nestedUserSameBasename, "keep-too.txt"), "keep this too\n");
    mkdirSync(join(ownedArtifactDir, "browser"));
    // NUL forces GNU diff's standalone `Binary files … differ` form, which has
    // no preceding `diff …` block and still must be excluded by exact path.
    writeFileSync(join(ownedArtifactDir, "browser", "shot.png"), Buffer.from([0, 0x89, 0x50]));
    const diff = await mgr.diff(env);
    expect(diff).toContain("b.txt");
    expect(diff).toContain("after");
    expect(diff).not.toContain(`.claudexor-artifacts/${env.id}/browser`);
    expect(diff).not.toContain("shot.png");
    expect(diff).toContain(`notes/${env.id}/keep.txt`);
    expect(diff).toContain(`.claudexor-artifacts/user-space/${env.id}/keep-too.txt`);
    // Headers are RELATIVIZED to git-style a/<rel> b/<rel>: repo-relative
    // policy globs must see `test/guard.spec.js`, never an absolute
    // /tmp/.../test/... path they can never match (protected-path bypass).
    const paths = summarizeDiffPaths(diff);
    expect(paths.paths).toContain("b.txt");
    expect(paths.paths).toContain("test/guard.spec.js");
    expect(paths.paths.every((p) => !p.startsWith("/"))).toBe(true);

    await mgr.dispose(env);
    // The live tree and its files survive dispose (never rm the repo root)...
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(join(dir, "a.txt"))).toBe(true);
    expect(existsSync(join(dir, "b.txt"))).toBe(true);
    expect(readFileSync(userArtifact, "utf8")).toBe("after\n");
    expect(existsSync(ownedArtifactDir)).toBe(false);
    // ...but the scoped envelope base (home + baseline) is removed.
    expect(existsSync(env.home_dir)).toBe(false);
    expect(existsSync(join(projectRuntimeDir(dir), "workspaces", "t-ip", "converge"))).toBe(false);
  });

  it("in-place: a non-git diff leaves the run's artifact child out of a folder spelled its own way (#837)", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-inplace-spelled-"));
    // Where the volume ignores letter case, this folder is where the child is made.
    const home = join(dir, ".Claudexor-Artifacts");
    mkdirSync(home);
    const mgr = new WorkspaceManager(dir);
    const env = await mgr.create({ taskId: "t-spelled", attemptId: "a01", inPlace: true });
    const browser = join(mgr.ensureArtifactDirectory(env), "browser");
    mkdirSync(browser);
    writeFileSync(join(browser, "report.csv"), "a,b\n");
    writeFileSync(join(home, "notes.txt"), "kept\n");

    const { paths } = summarizeDiffPaths(await mgr.diff(env));
    expect(paths).toEqual([".Claudexor-Artifacts/notes.txt"]);
    await mgr.dispose(env);
    expect(existsSync(join(home, env.id))).toBe(false);
    expect(readFileSync(join(home, "notes.txt"), "utf8")).toBe("kept\n");
  });

  it("readonly in-place work creates no baseline or Git writes and never captures delivery", async () => {
    const repo = await initRepo();
    writeFileSync(join(repo, "dirty.txt"), "pre-existing uncommitted state\n");
    const indexRel = (await git(repo, ["rev-parse", "--git-path", "index"])).stdout.trim();
    const indexPath = isAbsolute(indexRel) ? indexRel : resolve(repo, indexRel);
    const indexBefore = readFileSync(indexPath);
    const objectsBefore = (await git(repo, ["count-objects", "-v"])).stdout;
    const headBefore = (await git(repo, ["rev-parse", "HEAD"])).stdout;
    const mgr = new WorkspaceManager(repo);

    const env = await mgr.create({
      taskId: "t-readonly",
      attemptId: "a01",
      inPlace: true,
      accessProfile: "readonly",
    });
    expect(env.worktree_path).toBe(repo);
    expect(env.base_sha).toBeNull();
    expect(await mgr.diff(env)).toBe("");
    await mgr.dispose(env);

    expect(readFileSync(indexPath).equals(indexBefore)).toBe(true);
    expect((await git(repo, ["count-objects", "-v"])).stdout).toBe(objectsBefore);
    expect((await git(repo, ["rev-parse", "HEAD"])).stdout).toBe(headBefore);
    expect(readFileSync(join(repo, "dirty.txt"), "utf8")).toBe("pre-existing uncommitted state\n");
  });

  it("keeps a credential-shaped binary postimage in a non-git in-place directory", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-inplace-binary-"));
    writeFileSync(join(dir, "README.md"), "plain folder\n");
    const mgr = new WorkspaceManager(dir);
    const env = await mgr.create({ taskId: "t-bin", attemptId: "a01", inPlace: true });
    const bytes = Buffer.concat([Buffer.from([0]), Buffer.from(["sk", "z".repeat(24)].join("-"))]);
    const file = join(dir, "LEAK.bin");
    writeFileSync(file, bytes);

    const captured = await mgr.captureDiff(env);

    expect(captured.diff).toContain("Binary files");
    expect(captured.captureIncomplete).toBe(false);
    // V4C: capture classifies, it never removes — the bytes stay in the folder.
    expect(readFileSync(file)).toEqual(bytes);
    await mgr.dispose(env);
    expect(readFileSync(file)).toEqual(bytes);
  });

  it("keeps a token beyond the 200k projection out of the bounded non-git copy", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-inplace-long-secret-"));
    writeFileSync(join(dir, "README.md"), "plain folder\n");
    const mgr = new WorkspaceManager(dir);
    const env = await mgr.create({ taskId: "t-long", attemptId: "a01", inPlace: true });
    const secret = `sk-${"v".repeat(24)}`;
    writeFileSync(join(dir, "LONG.txt"), `${"safe line\n".repeat(25_000)}${secret}\n`);

    const captured = await mgr.captureDiff(env);

    expect(captured.diff).toContain("[diff truncated]");
    expect(captured.diff).not.toContain(secret);
    // The display is clipped, so exact consumers must refuse. The live file
    // stays untouched and no secret-bearing suffix enters the preview.
    expect(captured.captureIncomplete).toBe(true);
    expect(captured.captureFailure).toMatchObject({ code: "capture_preview_truncated" });
    expect(readFileSync(join(dir, "LONG.txt"), "utf8")).toContain(secret);
    await mgr.dispose(env);
  });

  it("reports an incomplete capture when non-git diff cannot read a binary postimage", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-inplace-unreadable-"));
    writeFileSync(join(dir, "README.md"), "plain folder\n");
    const mgr = new WorkspaceManager(dir);
    const env = await mgr.create({ taskId: "t-unreadable", attemptId: "a01", inPlace: true });
    const leak = join(dir, "LEAK.bin");
    writeFileSync(leak, Buffer.concat([Buffer.from([0]), Buffer.from(`sk-${"u".repeat(24)}`)]));
    chmodSync(leak, 0o000);
    try {
      const captured = await mgr.captureDiff(env);
      expect(captured).toMatchObject({ diff: "", captureIncomplete: true });
      expect(captured.captureFailure?.message).toContain("Permission denied");
    } finally {
      chmodSync(leak, 0o600);
      await mgr.dispose(env);
    }
  });

  it("keeps the exact payload of git binaries whose pre- or postimage holds credential-shaped bytes", async () => {
    const repo = await initRepo();
    const token = ["sk", "q".repeat(24)].join("-");
    const withToken = Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(token)]);
    writeFileSync(join(repo, "old-leak.bin"), withToken);
    await git(repo, ["add", "old-leak.bin"]);
    await git(repo, [
      ...["-c", "user.email=t@t.dev", "-c", "user.name=Test"],
      ...["commit", "-q", "-m", "binary with token-shaped bytes"],
    ]);
    const mgr = new WorkspaceManager(repo);
    const env = await mgr.create({ taskId: "t-git-bin", attemptId: "a01", inPlace: true });
    // Postimage carries the token; the preimage-only case is scrubbed here.
    writeFileSync(join(repo, "new-leak.bin"), withToken);
    const oldAfter = Buffer.from([0, 9, 9, 9]);
    const plain = Buffer.from([0, 7, 7, 7]);
    writeFileSync(join(repo, "old-leak.bin"), oldAfter);
    writeFileSync(join(repo, "plain.bin"), plain);

    const captured = await mgr.captureDiff(env);

    expect(captured.captureIncomplete).toBe(false);
    // The exact patch still carries every binary payload (it is what gets applied).
    expect(captured.diff.match(/^GIT binary patch$/gm)?.length).toBe(3);
    expect(readFileSync(join(repo, "new-leak.bin")).equals(withToken)).toBe(true);
    // A clone already holds the old blob. Git can reuse it even when the
    // binary patch's reverse literal is wrong, so start with the file alone.
    const target = reapMk(join(tmpdir(), "claudexor-binary-target-"));
    execFileSync("git", ["init", "-q", target]);
    writeFileSync(join(target, "old-leak.bin"), withToken);
    expect((await git(target, ["apply", "--check", "-"], captured.diff)).code).toBe(0);
    expect((await git(target, ["apply", "-"], captured.diff)).code).toBe(0);
    expect(readFileSync(join(target, "old-leak.bin"))).toEqual(oldAfter);
    expect(readFileSync(join(target, "new-leak.bin"))).toEqual(withToken);
    expect(readFileSync(join(target, "plain.bin"))).toEqual(plain);
    expect((await git(target, ["apply", "--reverse", "-"], captured.diff)).code).toBe(0);
    expect(readFileSync(join(target, "old-leak.bin"))).toEqual(withToken);
    expect(existsSync(join(target, "new-leak.bin"))).toBe(false);
    expect(existsSync(join(target, "plain.bin"))).toBe(false);
    await mgr.dispose(env);
  });

  it("in-place non-git: header relativization never rewrites hunk CONTENT that looks like a header (INV-041)", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-inplace-fidelity-"));
    // Content lines that RENDER as `--- `/`+++ ` in a unified diff: a removed
    // line starting `-- <baseline path>` and an added line starting
    // `++ <live path>`. The relativizer must leave those bytes alone while
    // still relativizing the real file header.
    writeFileSync(join(dir, "notes.txt"), `keep\n-- ${dir}/replaced\n`);
    const mgr = new WorkspaceManager(dir);
    const env = await mgr.create({ taskId: "t-fid", attemptId: "converge", inPlace: true });
    writeFileSync(join(dir, "notes.txt"), `keep\n++ ${dir}/added\n`);
    const diff = await mgr.diff(env);
    // Real header relativized: policy sees repo-relative notes.txt.
    expect(summarizeDiffPaths(diff).paths).toContain("notes.txt");
    // Content bytes untouched: the removed/added CONTENT lines still carry
    // the raw absolute paths and were never rewritten to a/ b/ shape.
    expect(diff).toContain(`--- ${dir}/replaced`);
    expect(diff).toContain(`+++ ${dir}/added`);
    expect(diff).not.toContain("--- b/replaced");
    expect(diff).not.toContain("+++ b/added");
    await mgr.dispose(env);
  });

  it("relativizer: a mid-hunk FORGED full triple (---/+++/@@ from content) is never rewritten without a header witness", () => {
    // The parser demands a GNU timestamp (or /dev/null) witness on mid-hunk
    // header lines; the relativizer must apply the SAME bar. Here hunk content
    // forges the loose triple: a removed `-- <path>` line, an added
    // `++ <path>` line, then the NEXT hunk's real `@@` header.
    const root = reapMk(join(tmpdir(), "claudexor-forge-"));
    const base = join(root, "baseline");
    const live = join(root, "live");
    mkdirSync(base);
    mkdirSync(live);
    writeFileSync(join(base, "notes.txt"), "old\n");
    writeFileSync(join(live, "notes.txt"), "new\n");
    const doc = [
      `diff -ruN ${base}/notes.txt ${live}/notes.txt`,
      `--- ${base}/notes.txt\t2026-01-01 00:00:00`,
      `+++ ${live}/notes.txt\t2026-01-01 00:00:01`,
      "@@ -1,3 +1,3 @@",
      " keep",
      `--- ${base}/forged-old`, // removed content line, rendered with --- prefix
      `+++ ${live}/forged-new`, // added content line, rendered with +++ prefix
      "@@ -10,2 +10,2 @@",
      " tail",
      `-old ${base}/inline`,
      `+new ${live}/inline`,
      "",
    ].join("\n");
    const out = relativizePlainDiffHeaders(doc, base, live);
    // Real header (witnessed by timestamps) relativized.
    expect(out).toContain("--- a/notes.txt\t2026-01-01 00:00:00");
    expect(out).toContain("+++ b/notes.txt\t2026-01-01 00:00:01");
    // Forged mid-hunk triple: content bytes untouched.
    expect(out).toContain(`--- ${base}/forged-old`);
    expect(out).toContain(`+++ ${live}/forged-new`);
    expect(out).not.toContain("--- a/forged-old");
    expect(out).not.toContain("+++ b/forged-new");
    // Ordinary +/- content lines with absolute paths are untouched too.
    expect(out).toContain(`-old ${base}/inline`);
    expect(out).toContain(`+new ${live}/inline`);
  });

  it("in-place on a GIT repo: per-turn diff shows only this turn's net change", async () => {
    const repo = await initRepo();
    // A prior turn already left an uncommitted edit in the live tree.
    writeFileSync(join(repo, "prior.txt"), "from an earlier turn\n");
    const mgr = new WorkspaceManager(repo);

    // This turn's envelope snapshots the current (dirty) tree as its base.
    const env = await mgr.create({ taskId: "th-1", attemptId: "turn-2", inPlace: true });
    expect(env.worktree_path).toBe(repo);
    expect(env.base_sha).not.toBeNull(); // git mode records a snapshot sha

    // The harness mutates the live tree in place.
    writeFileSync(join(repo, "added.txt"), "this turn\n");
    writeFileSync(join(repo, "README.md"), "# test\nthis turn edit\n");
    const diff = await mgr.diff(env);
    expect(diff).toContain("added.txt");
    expect(diff).toContain("this turn edit");
    // Pre-existing dirty state was folded into the base, so it is NOT this turn's change.
    expect(diff).not.toContain("prior.txt");
    await mgr.dispose(env);
    // dispose never deletes the live tree in in-place mode.
    expect(existsSync(join(repo, "added.txt"))).toBe(true);
  });

  it("ensureThreadWorktree creates a reusable isolated worktree off the project snapshot", async () => {
    const repo = await initRepo();
    writeFileSync(join(repo, "live.txt"), "uncommitted project state\n");
    const first = await ensureThreadWorktree(repo, "th-iso");
    expect(first.created).toBe(true);
    expect(existsSync(join(first.path, ".git"))).toBe(true);
    // The worktree is seeded from the snapshot, so it carries the uncommitted state.
    expect(existsSync(join(first.path, "live.txt"))).toBe(true);
    // Reuse returns the same path without recreating.
    const second = await ensureThreadWorktree(repo, "th-iso");
    expect(second.created).toBe(false);
    expect(second.path).toBe(first.path);
    expect(second.baseSha).toBe(first.baseSha);
    // Runtime is external: no project `.claudexor` or ignore file is created.
    expect(first.path.startsWith(projectRuntimeDir(repo))).toBe(true);
    expect(existsSync(join(repo, ".claudexor"))).toBe(false);
  });

  it("explicit isolated work initializes a non-git project once and reuses its baseline", async () => {
    const project = reapMk(join(tmpdir(), "claudexor-isolated-init-"));
    writeFileSync(join(project, "README.md"), "# uninitialized project\n");

    const first = await ensureThreadWorktree(project, "th-init");
    const initializedHead = await revParse(project, "HEAD");
    expect(first.created).toBe(true);
    expect(first.baseSha).toBe(initializedHead);
    expect(readFileSync(join(first.path, "README.md"), "utf8")).toBe("# uninitialized project\n");

    const second = await ensureThreadWorktree(project, "th-init");
    expect(second).toEqual({
      path: first.path,
      baseSha: first.baseSha,
      created: false,
      projectGitInitialization: null,
    });
    expect(await revParse(project, "HEAD")).toBe(initializedHead);
  });

  it("advances the persistent thread branch so its delivered base survives git gc", async () => {
    const repo = await initRepo();
    const wt = await ensureThreadWorktree(repo, "th-gc");
    writeFileSync(join(wt.path, "delivered.txt"), "delivered\n");
    writeFileSync(join(repo, "delivered.txt"), "delivered\n");
    const target = await snapshotTree(repo);

    expect(await advanceThreadWorktree(repo, "th-gc", wt.path, target)).toBe(target);
    expect(await git(wt.path, ["status", "--porcelain"])).toMatchObject({ code: 0, stdout: "" });
    expect(await revParse(repo, "claudexor/thread-th-gc")).toBe(target);

    expect((await git(repo, ["worktree", "remove", "--force", wt.path])).code).toBe(0);
    await pruneUnreachable(repo);
    expect(existsSync(wt.path)).toBe(false);
    expect(holdsObject(repo, target)).toBe(true);
    const restored = await ensureThreadWorktree(repo, "th-gc");
    expect(restored.created).toBe(true);
    expect(restored.baseSha).toBe(target);
    expect(readFileSync(join(restored.path, "delivered.txt"), "utf8")).toBe("delivered\n");
  });

  it("does not publish the thread branch when worktree realignment fails", async () => {
    const repo = await initRepo();
    const wt = await ensureThreadWorktree(repo, "th-realign-fail");
    const original = await revParse(repo, "claudexor/thread-th-realign-fail");
    writeFileSync(join(repo, "new-file.txt"), "new target content\n");
    const target = await snapshotTree(repo);
    chmodSync(wt.path, 0o500);
    try {
      await expect(advanceThreadWorktree(repo, "th-realign-fail", wt.path, target)).rejects.toThrow(
        /realignment failed/,
      );
      expect(await revParse(repo, "claudexor/thread-th-realign-fail")).toBe(original);
    } finally {
      chmodSync(wt.path, 0o700);
    }
  });

  it("reverts from an external content-addressed anchor after snapshot GC", async () => {
    const repo = await initRepo();
    const pre = await snapshotTree(repo);
    writeFileSync(join(repo, "README.md"), "# changed by turn\n");
    const post = await snapshotTree(repo);
    const anchorId = await createRevertAnchor(repo, pre, post);

    await pruneUnreachable(repo);
    // #535: the anchor is the turn's actual object pair, kept in the project
    // store; revert imports what the user's gc removed, then runs on that pair.
    const pair = readRevertPair(repo, anchorId);
    expect(pair).not.toBeNull();
    expect(holdsObject(repo, pair!.post_tree)).toBe(false);
    const imported = await importIntoRepository({
      projectRoot: repo,
      repo,
      roots: [pair!.pre_tree, pair!.post_tree],
    });
    expect(imported.missing).toEqual([]);
    expect(holdsObject(repo, pair!.post_tree)).toBe(true);
    const reverted = await revertDeliveryPair({
      worktree: repo,
      pair: pair!,
      currentTree: await treeOf(repo, await snapshotTree(repo)),
    });

    expect(reverted.reverted).toBe(true);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# test\n");
  });

  it("purges only the owned isolated worktree and persistent branch", async () => {
    const repo = await initRepo();
    const wt = await ensureThreadWorktree(repo, "th-purge");
    expect(await revParse(repo, "claudexor/thread-th-purge")).toBe(wt.baseSha);

    await purgeThreadWorktree(repo, "th-purge");

    expect(existsSync(wt.path)).toBe(false);
    expect(await branchExists(repo, "claudexor/thread-th-purge")).toBe(false);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# test\n");
  });

  it("snapshotTree + applyPatch work INSIDE a linked worktree (.git is a file there)", async () => {
    // Regression for review #8/#9: a worktree's `.git` is a FILE (gitdir pointer),
    // so scratch index / patch paths must NOT live under `<worktree>/.git`.
    const repo = await initRepo();
    const wt = await ensureThreadWorktree(repo, "th-wt");
    // Dirty the worktree, then snapshot it (used to fail with "Not a directory").
    writeFileSync(join(wt.path, "wt-change.txt"), "edited in worktree\n");
    const snap = await snapshotTree(wt.path);
    expect(snap).not.toBe(wt.baseSha); // a real snapshot sha, not a crash
    const diff = await new WorkspaceManager(wt.path).diff(
      // craft an in-place envelope pointing at the worktree
      {
        worktree_path: wt.path,
        repo_root: wt.path,
        base_sha: wt.baseSha,
        task_id: "t",
        attempt_id: "a",
      } as never,
    );
    expect(diff).toContain("wt-change.txt");
    // Adopt a patch into the worktree (race-winner path) — must not throw.
    const patch =
      "diff --git a/adopted.txt b/adopted.txt\nnew file mode 100644\nindex 0000000..0905ab8\n--- /dev/null\n+++ b/adopted.txt\n@@ -0,0 +1 @@\n+adopted\n";
    expect((await applyPatchProtected(wt.path, patch)).ok).toBe(true);
    expect(existsSync(join(wt.path, "adopted.txt"))).toBe(true);
  });

  it("snapshotTree returns HEAD for a clean tree and a new sha for a dirty tree", async () => {
    const repo = await initRepo();
    const head = (await git(repo, ["rev-parse", "HEAD"])).stdout.trim();
    expect(await snapshotTree(repo)).toBe(head); // clean -> HEAD
    writeFileSync(join(repo, "dirty.txt"), "x\n");
    const dirty = await snapshotTree(repo);
    expect(dirty).not.toBe(head); // dirty -> dangling snapshot commit
  });

  it("captures committed-by-harness work in the diff (vs base_sha, not worktree HEAD)", async () => {
    const repo = await initRepo();
    const mgr = new WorkspaceManager(repo);
    const env = await mgr.create({ taskId: "task-commit", attemptId: "a01", baseRef: "HEAD" });
    // Simulate a harness that COMMITS its work inside the worktree (Claude Code does this
    // routinely). Diffing vs HEAD would now be empty (work is committed, no index delta);
    // diffing vs base_sha must still surface it, or the candidate's output is silently lost.
    writeFileSync(join(env.worktree_path, "feature.ts"), "export const x = 1;\n");
    expect((await git(env.worktree_path, ["add", "-A"])).code).toBe(0);
    const committed = await git(env.worktree_path, [
      "-c",
      "user.email=h@h.dev",
      "-c",
      "user.name=Harness",
      "commit",
      "-m",
      "harness work",
    ]);
    expect(committed.code, committed.stderr).toBe(0);
    expect(await revParse(env.worktree_path, "HEAD")).not.toBe(env.base_sha);
    expect(await git(env.worktree_path, ["status", "--porcelain"])).toMatchObject({
      code: 0,
      stdout: "",
    });
    const diff = await mgr.diff(env);
    expect(diff).toContain("feature.ts");
    expect(diff).toContain("export const x = 1;");
    await mgr.dispose(env);
  });

  it("keeps the candidate branch clone-local and permits a same-id re-attempt", async () => {
    const repo = await initRepo();
    const mgr = new WorkspaceManager(repo);
    const env1 = await mgr.create({ taskId: "task-gc", attemptId: "a01", baseRef: "HEAD" });
    const branch = env1.branch_name;
    if (!branch) throw new Error("Git envelope must carry its real branch");
    expect(await branchExists(env1.worktree_path, branch)).toBe(true);
    expect(await branchExists(repo, branch)).toBe(false);
    await mgr.dispose(env1);
    // No branch was ever published into the source repository...
    expect(await branchExists(repo, branch)).toBe(false);
    // ...the empty per-task dir was pruned...
    expect(existsSync(join(projectRuntimeDir(repo), "workspaces", "task-gc"))).toBe(false);
    // ...and a re-attempt with the SAME ids succeeds (previously collided on worktree add -b).
    const env2 = await mgr.create({ taskId: "task-gc", attemptId: "a01", baseRef: "HEAD" });
    expect(existsSync(env2.worktree_path)).toBe(true);
    await mgr.dispose(env2);
  });

  it("snapshot dirty policy includes UNTRACKED files (no silent drop)", async () => {
    const repo = await initRepo();
    // Only an untracked file is dirty: `git stash create` would have ignored it
    // entirely (tracked-only), dropping it from the run base. The temp-index
    // snapshot must carry it through.
    writeFileSync(join(repo, "untracked.txt"), "fresh\n");
    const mgr = new WorkspaceManager(repo);
    const env = await mgr.create({
      taskId: "task-snap",
      attemptId: "a01",
      dirtyPolicy: "snapshot",
    });
    expect(existsSync(join(env.worktree_path, "untracked.txt"))).toBe(true);
    await mgr.dispose(env);
  });
});

describe("ensureGitRepository", () => {
  it("initializes a non-git folder without creating .gitignore and makes a baseline commit", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-ensure-"));
    writeFileSync(join(dir, "data.txt"), "hello\n");
    const result = await ensureGitRepository(dir);
    expect(result.initialized).toBe(true);
    expect(result.baselineCommitted).toBe(true);
    expect(result.gitignoreSeeded).toBe(false);
    expect(result.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(await isGitRepo(dir)).toBe(true);
    expect(result.headSha).toBe(await revParse(dir, "HEAD"));
    expect(await git(dir, ["show", "HEAD:data.txt"])).toMatchObject({ code: 0, stdout: "hello\n" });
    expect(existsSync(join(dir, ".gitignore"))).toBe(false);
    const tracked = await git(dir, ["ls-files"]);
    expect(tracked.stdout).toContain("data.txt");
    expect(tracked.stdout).not.toContain(".gitignore");
    const author = await git(dir, ["log", "-1", "--format=%an"]);
    expect(author.stdout.trim()).toBe("Claudexor");
  });

  it("creates a baseline commit for a repo with an unborn HEAD", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-ensure-"));
    expect((await git(dir, ["init", "-b", "main"])).code).toBe(0);
    writeFileSync(join(dir, "x.txt"), "x\n");
    const result = await ensureGitRepository(dir);
    expect(result.initialized).toBe(false);
    expect(result.baselineCommitted).toBe(true);
    expect((await git(dir, ["rev-parse", "--verify", "HEAD"])).code).toBe(0);
    expect(result.gitignoreSeeded).toBe(false);
    expect(result.headSha).toBe(await revParse(dir, "HEAD"));
    expect(await git(dir, ["show", "HEAD:x.txt"])).toMatchObject({ code: 0, stdout: "x\n" });
  });

  it("is a no-op for a healthy repo and never rewrites an existing .gitignore entry", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-ensure-"));
    await git(dir, ["init", "-b", "main"]);
    writeFileSync(join(dir, ".gitignore"), ".claudexor/\nnode_modules/\n");
    writeFileSync(join(dir, "y.txt"), "y\n");
    await git(dir, ["add", "-A"]);
    await git(dir, ["-c", "user.email=t@t.dev", "-c", "user.name=Test", "commit", "-m", "init"]);
    const before = (await git(dir, ["rev-parse", "HEAD"])).stdout.trim();
    const result = await ensureGitRepository(dir);
    expect(result.initialized).toBe(false);
    expect(result.baselineCommitted).toBe(false);
    expect(result.gitignoreSeeded).toBe(false);
    expect(result.headSha).toBe(before);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(".claudexor/\nnode_modules/\n");
  });

  it("preserves an existing .gitignore byte-for-byte and treats repo .claudexor as user state", async () => {
    const dir = reapMk(join(tmpdir(), "claudexor-ensure-"));
    // A user may version any shape below `.claudexor`; Claudexor neither
    // classifies it as runtime nor repairs the user's no-newline ignore file.
    mkdirSync(join(dir, ".claudexor", "runs", "run-x"), { recursive: true });
    writeFileSync(join(dir, ".claudexor", "runs", "run-x", "events.jsonl"), "{}\n");
    writeFileSync(join(dir, ".gitignore"), "node_modules");
    writeFileSync(join(dir, "data.txt"), "hello\n");
    const result = await ensureGitRepository(dir);
    expect(result.gitignoreSeeded).toBe(false);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("node_modules");
    const tracked = await git(dir, ["ls-files"]);
    expect(tracked.stdout).toContain("data.txt");
    expect(tracked.stdout).toContain(".claudexor/runs/run-x/events.jsonl");
  });
});

describe("disposeOrphan (crash GC)", () => {
  it.each(["private", "legacy", "private with same-name source branch"])(
    "cleans up an orphan by ids alone: %s",
    async (kind) => {
      const repo = reapMk(join(tmpdir(), "claudexor-orphan-"));
      execFileSync("git", ["init", "-q"], { cwd: repo });
      writeFileSync(join(repo, "a.txt"), "x\n");
      execFileSync("git", ["add", "-A"], { cwd: repo });
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], {
        cwd: repo,
      });

      const taskId = "task-orph";
      const branch = "claudexor/task-orph/a01";
      const base = join(projectRuntimeDir(repo), "workspaces", taskId, "a01");
      const tree = join(base, "tree");
      const marker = join(base, "private-clone-v1");
      const collision = kind === "private with same-name source branch";
      const userHead = await revParse(repo, "HEAD");
      const sourceRegistrations = registrations(repo);
      if (kind === "legacy") {
        mkdirSync(base, { recursive: true });
        expect((await git(repo, ["worktree", "add", "-b", branch, tree, "HEAD"])).code).toBe(0);
        expectRegistered(repo, tree, userHead, branch);
        expect(existsSync(marker)).toBe(false);
      } else {
        const env = await new WorkspaceManager(repo).create({ taskId, attemptId: "a01" });
        expect(env.worktree_path).toBe(tree);
        expect(existsSync(marker)).toBe(true);
        expect(await branchExists(repo, branch)).toBe(false);
        if (collision) expect((await git(repo, ["branch", branch, "HEAD"])).code).toBe(0);
      }
      expect(await branchExists(tree, branch)).toBe(true);
      await new WorkspaceManager(repo).disposeOrphan(taskId, "a01");
      expect(existsSync(dirname(base))).toBe(false);
      expect(registrations(repo)).toEqual(sourceRegistrations);
      const branches = execFileSync(
        "git",
        ["-C", repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/claudexor"],
        { encoding: "utf8" },
      );
      expect(branches.trim()).toBe(collision ? `refs/heads/${branch} ${userHead}` : "");
    },
  );

  it("recovers an in-place envelope identity and removes its run-created artifact root", async () => {
    const repo = await initRepo();
    const artifactRoot = join(repo, ".claudexor-artifacts");
    const runtimeRoot = reapMk(join(tmpdir(), "claudexor-orphan-inplace-"));
    const wsm = new WorkspaceManager(repo, { runtimeRoot });
    const env = await wsm.create({ taskId: "task-orph-ip", attemptId: "a01", inPlace: true });
    const owned = wsm.ensureArtifactDirectory(env);
    writeFileSync(join(owned, "shot.png"), Buffer.from([0x89, 0x50]));
    const base = join(runtimeRoot, "workspaces", "task-orph-ip", "a01");

    await new WorkspaceManager(repo, { runtimeRoot }).disposeOrphan("task-orph-ip", "a01");

    expect(existsSync(base)).toBe(false);
    expect(existsSync(owned)).toBe(false);
    expect(existsSync(artifactRoot)).toBe(false);
  });

  it.each(["disposeOrphan", "releaseOrphan"] as const)(
    "leaves an in-place artifact child that was kept for its files (#837): %s",
    async (end) => {
      const repo = await initRepo();
      const runtimeRoot = reapMk(join(tmpdir(), "claudexor-orphan-kept-"));
      const wsm = new WorkspaceManager(repo, { runtimeRoot });
      const env = await wsm.create({ taskId: "task-orph-kept", attemptId: "a01", inPlace: true });
      // A download may have any name: keeping its folder writes nothing there.
      const download = join(wsm.ensureArtifactDirectory(env), ".gitignore");
      writeFileSync(download, "dist/\n");
      expect(wsm.keepArtifactDirectory(env)).toBeNull();
      // Recorded once, it needs no second write, and none can fail.
      const base = join(runtimeRoot, "workspaces", "task-orph-kept", "a01");
      mkdirSync(join(base, `artifact-created.json.${process.pid}.tmp`));
      expect(wsm.keepArtifactDirectory(env)).toBeNull();

      await new WorkspaceManager(repo, { runtimeRoot })[end]("task-orph-kept", "a01");
      await removeReleasedEnvelope(base);

      expect(existsSync(join(runtimeRoot, "workspaces", "task-orph-kept"))).toBe(false);
      expect(readFileSync(download, "utf8")).toBe("dist/\n");
    },
  );

  it.each([
    ["invalid", /artifact ownership exists without valid recovery identity/],
    ["mismatched", /artifact ownership does not match recovery identity/],
  ] as const)("preserves recovery evidence for %s owner identity", async (kind, message) => {
    const repo = await initRepo();
    const runtimeRoot = reapMk(join(tmpdir(), "claudexor-orphan-invalid-owner-"));
    const wsm = new WorkspaceManager(repo, { runtimeRoot });
    const env = await wsm.create({
      taskId: "task-orph-invalid",
      attemptId: "a01",
      inPlace: true,
    });
    const owned = wsm.ensureArtifactDirectory(env);
    writeFileSync(join(owned, "shot.png"), Buffer.from([0x89, 0x50]));
    const base = join(runtimeRoot, "workspaces", "task-orph-invalid", "a01");
    const ownerPath = join(base, "owner.json");
    const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
    const replacement =
      kind === "invalid"
        ? { pid: 999_999_990, created_at: new Date().toISOString() }
        : { ...owner, envelope_id: "env-other" };
    writeFileSync(ownerPath, `${JSON.stringify(replacement)}\n`);
    await expect(
      new WorkspaceManager(repo, { runtimeRoot }).disposeOrphan("task-orph-invalid", "a01"),
    ).rejects.toThrow(message);
    expect(existsSync(base)).toBe(true);
    expect(existsSync(join(base, "artifact-created.json"))).toBe(true);
    expect(existsSync(owned)).toBe(true);
    expect(readFileSync(join(owned, "shot.png"))).toEqual(Buffer.from([0x89, 0x50]));

    await wsm.dispose(env);
  });
});

describe("diff fidelity", () => {
  it("round-trips CRLF content: captured diff applies cleanly to a fresh clone of base", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-crlf-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(join(repo, "win.txt"), "line one\r\nline two\r\nline three\r\n");
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], {
      cwd: repo,
    });
    const wsm = new WorkspaceManager(repo);
    const env = await wsm.create({ taskId: "task-crlf", attemptId: "a01" });
    // Harness edit inside the worktree keeps CRLF endings.
    const expected = "line one\r\nCHANGED two\r\nline three\r\n";
    writeFileSync(join(env.worktree_path, "win.txt"), expected);
    const diff = await wsm.diff(env);
    expect(diff).toContain("\r"); // CR bytes SURVIVE capture (readline used to strip them)
    // The patch must apply cleanly onto the base tree.
    const clone = applyToFreshClone(repo, diff);
    expect(readFileSync(join(clone, "win.txt"), "utf8")).toBe(expected);
    await wsm.dispose(env);
    rmSync(repo, { recursive: true, force: true });
    rmSync(clone, { recursive: true, force: true });
  });

  it("captures binary changes with an applyable payload (--binary), never a stub", async () => {
    const repo = reapMk(join(tmpdir(), "claudexor-bin-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(join(repo, "a.txt"), "x\n");
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], {
      cwd: repo,
    });
    const wsm = new WorkspaceManager(repo);
    const env = await wsm.create({ taskId: "task-bin", attemptId: "a01" });
    const expected = Buffer.from([0, 1, 2, 3, 255, 254, 0, 10, 13, 7]);
    writeFileSync(join(env.worktree_path, "img.bin"), expected);
    const diff = await wsm.diff(env);
    expect(diff).toContain("GIT binary patch");
    expect(diff).not.toContain("img.bin differ");
    const clone = applyToFreshClone(repo, diff);
    expect(readFileSync(join(clone, "img.bin"))).toEqual(expected);
    await wsm.dispose(env);
    rmSync(repo, { recursive: true, force: true });
    rmSync(clone, { recursive: true, force: true });
  });
});

function versionedConfig() {
  const repo = reapMk(join(tmpdir(), "cx-snap-art-"));
  const g = (args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  g(["init", "-q"]);
  mkdirSync(join(repo, ".claudexor"), { recursive: true });
  writeFileSync(join(repo, ".claudexor", "config.yaml"), "tests: []\n");
  writeFileSync(join(repo, "src.txt"), "hello\n");
  g(["add", "-A"]);
  g(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base"]);
  return { repo, g };
}

describe("repo .claudexor is entirely USER STATE", () => {
  it("counts both tracked config and untracked similarly-named files as user changes", async () => {
    const repo = reapMk(join(tmpdir(), "cx-tracked-art-"));
    const g = (args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    g(["init", "-q"]);
    g(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root"]);
    mkdirSync(join(repo, ".claudexor"), { recursive: true });
    writeFileSync(join(repo, ".claudexor", "config.yaml"), "tests: []\n");
    g(["add", ".claudexor/config.yaml"]);
    g(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "versioned config"]);
    // Both paths are user-owned. Real runtime never appears below the repo.
    writeFileSync(join(repo, ".claudexor", "config.yaml"), 'tests: ["node --test"]\n');
    mkdirSync(join(repo, ".claudexor", "runs", "run-x"), { recursive: true });
    writeFileSync(join(repo, ".claudexor", "runs", "run-x", "events.jsonl"), "{}\n");
    // Dirty check must not hide either path based on its name.
    const dirty = await statusPorcelainMeaningful(repo);
    expect(dirty).toContain(" M .claudexor/config.yaml");
    expect(dirty).toContain("?? .claudexor/runs/run-x/events.jsonl");
  });
});

describe("snapshot keeps every repo .claudexor change", () => {
  it("captures tracked config edits and untracked similarly-named files", async () => {
    // An independent checkout: no earlier status read can refresh its index.
    const { repo, g } = versionedConfig();
    // The turn edits tracked config and adds another user-owned project file.
    writeFileSync(join(repo, ".claudexor", "config.yaml"), 'tests: ["node --test"]\n');
    mkdirSync(join(repo, ".claudexor", "runs", "run-y"), { recursive: true });
    writeFileSync(join(repo, ".claudexor", "runs", "run-y", "events.jsonl"), "{}\n");
    const sha = await snapshotTree(repo);
    const files = g(["ls-tree", "-r", "--name-only", sha]);
    expect(files).toContain(".claudexor/config.yaml");
    expect(files).toContain(".claudexor/runs/run-y/events.jsonl");
    const content = g(["show", `${sha}:.claudexor/config.yaml`]);
    expect(content).toContain("node --test"); // the EDIT, not the base version
  });
});

describe("pre-STAGED deletion of a versioned artifact-dir file (R33 cycle-3)", () => {
  it("a user-staged `git rm .claudexor/config.yaml` counts as dirty and the snapshot carries the deletion", async () => {
    const { repo, g } = versionedConfig();
    // The USER stages the deletion before any run (index entry gone).
    g(["rm", "-q", ".claudexor/config.yaml"]);
    const dirty = await statusPorcelainMeaningful(repo);
    expect(dirty).toContain("D  .claudexor/config.yaml");
    const sha = await snapshotTree(repo);
    const files = g(["ls-tree", "-r", "--name-only", sha]);
    // The snapshot tree reflects the DELETION (file absent), not HEAD's copy.
    expect(files).not.toContain(".claudexor/config.yaml");
    expect(files).toContain("src.txt");
    // And it IS a snapshot, not a fall-through to HEAD.
    const headSha = g(["rev-parse", "HEAD"]).trim();
    expect(sha).not.toBe(headSha);
  });
});
