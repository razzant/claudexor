import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { RawContextPacket, RawGitPatchEnvelope } from "@claudexor/schema";
import { sha256 } from "@claudexor/util";
import {
  WorkspaceManager,
  adoptRetainedEnvelope,
  consumeRawPatchEnvelope,
  envelopeBaseOf,
  rawCandidateTree,
  readEnvelopeCustody,
  releaseRetainedEnvelope,
  retainForContinuation,
  retainForInspection,
  retainedEnvelopeOfRun,
  retainedSourcesOfRun,
} from "@claudexor/workspace";
import { sweepOrphanWorkspaces } from "./orphan-sweeper.js";
import { sweepAndRemove } from "./test-support/sweep-and-remove.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function temp(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `claudexor-sweep-custody-${name}-`)));
  dirs.push(dir);
  return dir;
}

function initRepo(): string {
  const dir = temp("repo");
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "config", "user.email", "t@t"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "t"]);
  writeFileSync(join(dir, "a.txt"), "a\n");
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "commit", "-qm", "init"]);
  return dir;
}

/** The previous daemon process is gone: its owner marker names a dead pid. */
function ownerDied(base: string, facts: object = {}): void {
  const path = join(base, "owner.json");
  const record = JSON.parse(readFileSync(path, "utf8")) as object;
  writeFileSync(
    path,
    JSON.stringify({
      ...record,
      pid: 999_999_990,
      started: "Thu Jan  1 00:00:00 1970",
      ...facts,
    }) + "\n",
  );
}

async function editedEnvelope(repo: string, runDir: string, taskId: string) {
  const env = await new WorkspaceManager(repo).create({
    taskId,
    attemptId: "a01",
    baseRef: "HEAD",
    custody: { runId: `run-${taskId}`, runDir },
  });
  writeFileSync(join(env.worktree_path, "a.txt"), "edited\n");
  writeFileSync(join(env.worktree_path, "new.txt"), "new file\n");
  return env;
}

describe("crash GC honors continuation custody", () => {
  it("keeps a retained envelope across a daemon restart; a successor adopts the same files", async () => {
    const repo = initRepo();
    const runDir = temp("run");
    const env = await editedEnvelope(repo, runDir, "task-kept");
    retainForContinuation(env, { runId: "run-task-kept", runDir }, "pool_exhausted");
    ownerDied(envelopeBaseOf(env));
    expect(() => new WorkspaceManager(repo).releaseOrphan("task-kept", "a01")).toThrow(
      "it is retained",
    );

    const actions = await sweepAndRemove();

    expect(actions.some((a) => a.startsWith("kept retained envelope task-kept/a01"))).toBe(true);
    expect(actions.find((a) => a.includes("task-kept/a01"))).toMatch(/ for continueFrom$/);
    const custody = retainedEnvelopeOfRun(runDir, "run-task-kept");
    expect(custody?.envelope.id).toBe(env.id);
    const adopted = adoptRetainedEnvelope(custody!, { runId: "run-next", runDir: temp("next") });
    expect(readFileSync(join(adopted.worktree_path, "a.txt"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(adopted.worktree_path, "new.txt"), "utf8")).toBe("new file\n");
  });

  it("keeps a capture-refused directory copy for inspection, not continuation (#563)", async () => {
    const source = temp("folder");
    writeFileSync(join(source, "input.txt"), "selected\n");
    const runDir = temp("run");
    const env = await new WorkspaceManager(source).create({
      taskId: "task-inspect",
      attemptId: "a01",
      workspaceKind: "directory",
      scopePaths: ["input.txt"],
    });
    writeFileSync(join(env.worktree_path, "authored.txt"), "authored\n");
    retainForInspection(env, { runId: "run-task-inspect", runDir });
    rmSync(join(runDir, "attempts/a01/retained-envelope.json"));
    // An older engine's record names no root: custody is repaired all the same.
    ownerDied(envelopeBaseOf(env), { execution_root: undefined });

    const actions = await sweepAndRemove();

    const line = actions.find((a) => a.includes("task-inspect/a01"));
    expect(line).toMatch(/^kept retained envelope task-inspect\/a01 under .* for inspection$/);
    expect(line).not.toContain("continueFrom");
    expect(readFileSync(join(env.worktree_path, "authored.txt"), "utf8")).toBe("authored\n");
    // Recovery restored its per-attempt address; it is not a continuation source.
    expect(retainedSourcesOfRun(runDir, "run-task-inspect")).toHaveLength(1);
    expect(retainedEnvelopeOfRun(runDir, "run-task-inspect")).toBeNull();
  });

  it("keeps an interrupted envelope whose only change is an ignored file an accepted raw patch wrote", async () => {
    const repo = initRepo();
    writeFileSync(join(repo, ".gitignore"), "*.log\n");
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "ignore logs"]);
    const runDir = temp("run");
    const custodyOf = (taskId: string, dir: string) => ({ runId: `run-${taskId}`, runDir: dir });
    const accepted = await new WorkspaceManager(repo).create({
      taskId: "task-raw",
      attemptId: "a01",
      baseRef: "HEAD",
      custody: custodyOf("task-raw", runDir),
    });
    // The engine accepts a raw proposal that writes only an ignored file.
    const tree = await rawCandidateTree(accepted.worktree_path);
    const context = RawContextPacket.parse({
      schema_version: 1,
      packet_hash: `sha256:${tree}`,
      base_commit_sha: accepted.base_sha,
      base_tree_sha: tree,
      readable_files: [],
      editable_paths: [],
      creatable_roots: ["."],
      file_manifest: [],
      omissions: [],
      evidence_refs: [],
    });
    const patch =
      "diff --git a/debug.log b/debug.log\nnew file mode 100644\n--- /dev/null\n+++ b/debug.log\n@@ -0,0 +1 @@\n+accepted\n";
    await consumeRawPatchEnvelope({
      repoRoot: repo,
      worktreePath: accepted.worktree_path,
      baseCommitSha: accepted.base_sha!,
      context,
      envelope: RawGitPatchEnvelope.parse({
        schema_version: 1,
        context_packet_hash: context.packet_hash,
        base_tree_sha: tree,
        patch,
        patch_hash: sha256(patch),
        touched_paths: [{ path: "debug.log", expected_blob_oid: null }],
      }),
    });
    // What a gate or a native process leaves ignored is no reason to keep an envelope.
    const incidental = await new WorkspaceManager(repo).create({
      taskId: "task-raw-idle",
      attemptId: "a01",
      baseRef: "HEAD",
      custody: custodyOf("task-raw-idle", temp("idle-run")),
    });
    writeFileSync(join(incidental.worktree_path, "gate.log"), "incidental\n");
    ownerDied(envelopeBaseOf(accepted));
    ownerDied(envelopeBaseOf(incidental));

    const actions = await sweepAndRemove();

    expect(actions.some((a) => a.startsWith("retained interrupted envelope task-raw/a01"))).toBe(
      true,
    );
    expect(existsSync(envelopeBaseOf(incidental))).toBe(false);
    // Its successor adopts the same files, and a manager that never saw the run
    // captures and shows the accepted one.
    const custody = retainedEnvelopeOfRun(runDir, "run-task-raw");
    expect(custody?.envelope.id).toBe(accepted.id);
    const adopted = adoptRetainedEnvelope(custody!, { runId: "run-next", runDir: temp("next") });
    const captured = await new WorkspaceManager(repo).captureDiff(adopted);
    expect(captured.captureIncomplete).toBe(false);
    expect(captured.diff).toContain("diff --git a/debug.log b/debug.log");
    const next = await rawCandidateTree(adopted.worktree_path);
    expect(
      execFileSync("git", ["-C", adopted.worktree_path, "ls-tree", "--name-only", next], {
        encoding: "utf8",
      }).split("\n"),
    ).toContain("debug.log");
  });

  it("keeps the edits of a run interrupted mid-attempt and sweeps an untouched one", async () => {
    const repo = initRepo();
    const runDir = temp("run");
    const edited = await editedEnvelope(repo, runDir, "task-crash");
    const untouched = await new WorkspaceManager(repo).create({
      taskId: "task-idle",
      attemptId: "a01",
      baseRef: "HEAD",
      custody: { runId: "run-task-idle", runDir: temp("idle-run") },
    });
    ownerDied(envelopeBaseOf(edited));
    ownerDied(envelopeBaseOf(untouched));

    const actions = await sweepAndRemove();

    expect(actions.some((a) => a.startsWith("retained interrupted envelope task-crash/a01"))).toBe(
      true,
    );
    expect(readEnvelopeCustody(envelopeBaseOf(edited))).toMatchObject({
      state: "retained",
      cause: "host_restart",
      holder_run_id: "run-task-crash",
    });
    expect(retainedEnvelopeOfRun(runDir, "run-task-crash")?.envelope.id).toBe(edited.id);
    expect(existsSync(envelopeBaseOf(untouched))).toBe(false);
  });

  it("finishes a removal that was cut off half way, and never keeps the rest as somebody's edits", async () => {
    const repo = initRepo();
    const runDir = temp("run");
    const untouched = await new WorkspaceManager(repo).create({
      taskId: "task-cut",
      attemptId: "a01",
      baseRef: "HEAD",
      custody: { runId: "run-task-cut", runDir },
    });
    const base = envelopeBaseOf(untouched);
    ownerDied(base);
    const { orphans } = await sweepOrphanWorkspaces();
    expect(orphans).toHaveLength(1);
    // What a stop in the middle leaves: part of the tree gone, the markers still there.
    rmSync(join(untouched.worktree_path, "a.txt"));
    expect(await orphans[0]!(AbortSignal.abort())).toMatch(
      /^left the rest of orphan envelope task-cut\/a01 /,
    );
    expect(existsSync(join(untouched.worktree_path, ".git"))).toBe(true);

    const actions = await sweepAndRemove();

    expect(actions.filter((a) => a.includes("task-cut"))).toEqual([
      expect.stringMatching(/^disposed orphan envelope task-cut\/a01 /),
    ]);
    expect(existsSync(base)).toBe(false);
    expect(retainedEnvelopeOfRun(runDir, "run-task-cut")).toBeNull();
  });

  it("finishes the release of a kept copy that a stop cut off", async () => {
    const repo = initRepo();
    const runDir = temp("run");
    const env = await editedEnvelope(repo, runDir, "task-stopped");
    const holder = { runId: "run-task-stopped", runDir };
    const custody = retainForContinuation(env, holder, "cancelled");
    await releaseRetainedEnvelope(custody, { byAge: true, signal: AbortSignal.abort() });
    expect(retainedEnvelopeOfRun(runDir, "run-task-stopped")).toBeNull();
    expect(existsSync(env.worktree_path)).toBe(true);
    ownerDied(envelopeBaseOf(env));

    expect(await sweepAndRemove()).toContainEqual(
      expect.stringMatching(/^disposed orphan envelope task-stopped\/a01 /),
    );
    expect(existsSync(envelopeBaseOf(env))).toBe(false);
  });

  it.each(["moved", "copied"])(
    "keeps an interrupted run's edits in a store that was %s, and touches nothing where it came from",
    async (how) => {
      const from = temp("store");
      const to = join(temp("other"), "store");
      const repo = initRepo();
      vi.stubEnv("CLAUDEXOR_CONFIG_DIR", from);
      try {
        const runDir = join(from, "runs", "run-task-crash");
        mkdirSync(runDir, { recursive: true });
        const edited = await editedEnvelope(repo, runDir, "task-crash");
        ownerDied(envelopeBaseOf(edited));
        if (how === "moved") renameSync(from, to);
        else cpSync(from, to, { recursive: true, verbatimSymlinks: true });
        vi.stubEnv("CLAUDEXOR_CONFIG_DIR", to);

        const actions = await sweepAndRemove();

        expect(actions.join("\n")).toMatch(/kept envelope task-crash\/a01 .*moved or copied/);
        const here = join(to, relative(from, edited.worktree_path));
        expect(readFileSync(join(here, "new.txt"), "utf8")).toBe("new file\n");
        expect(existsSync(join(runDir, "final"))).toBe(false);
        if (how === "copied")
          expect(readEnvelopeCustody(envelopeBaseOf(edited))?.state).toBe("live");
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    ["a link", (store: string) => symlinkSync(store, `${store}-link`), "-link"],
    ["another letter case", () => {}, ""],
  ])(
    "retains an interrupted run's edits when the store is reached by %s",
    async (how, make, end) => {
      const store = join(temp("spelling"), "Store");
      mkdirSync(store);
      make(store);
      const other = end ? `${store}${end}` : join(dirname(store), "store");
      // A case-sensitive volume has no second spelling to try.
      if (!existsSync(other)) return expect(how).toBe("another letter case");
      const runDir = temp("run");
      try {
        vi.stubEnv("CLAUDEXOR_CONFIG_DIR", store);
        ownerDied(envelopeBaseOf(await editedEnvelope(initRepo(), runDir, "task-spelled")));
        vi.stubEnv("CLAUDEXOR_CONFIG_DIR", other);
        const actions = await sweepAndRemove();
        expect(actions.join("\n")).toMatch(/^retained interrupted envelope task-spelled\/a01/m);
        expect(retainedEnvelopeOfRun(runDir, "run-task-spelled")).not.toBeNull();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps an interrupted envelope whose session cannot be read, and retains one with edits all the same",
    async () => {
      const repo = initRepo();
      const runDir = temp("run");
      const edited = await editedEnvelope(repo, runDir, "task-edited");
      ownerDied(envelopeBaseOf(edited));
      const clean = await new WorkspaceManager(repo).create({
        taskId: "task-session",
        attemptId: "a01",
        baseRef: "HEAD",
        custody: { runId: "run-task-session", runDir },
      });
      ownerDied(envelopeBaseOf(clean));
      const attempts = join(runDir, "attempts");
      mkdirSync(join(attempts, "a01"), { recursive: true });
      const capsule = join(attempts, "a01", "session-capsule.json");
      writeFileSync(capsule, "{}");
      chmodSync(capsule, 0o000);
      const actions = await sweepAndRemove();

      expect(actions.find((a) => a.includes("task-session/a01"))).toMatch(/^kept .*EACCES/);
      expect(existsSync(clean.worktree_path)).toBe(true);
      expect(retainedEnvelopeOfRun(runDir, "run-task-edited")?.envelope.id).toBe(edited.id);
    },
  );

  it("keeps the edits of an interrupted run while the project's disk is away, and retains them once it is back", async () => {
    const repo = initRepo();
    const runDir = temp("run");
    const env = await editedEnvelope(repo, runDir, "task-away");
    ownerDied(envelopeBaseOf(env));
    const away = `${repo}-away`;
    renameSync(repo, away);
    try {
      const actions = await sweepAndRemove();
      expect(actions.join("\n")).toMatch(/kept envelope task-away\/a01 .*: Git cannot compare/);
      expect(existsSync(env.worktree_path)).toBe(true);
    } finally {
      renameSync(away, repo);
    }
    const actions = await sweepAndRemove();
    expect(actions.some((a) => a.startsWith("retained interrupted envelope task-away/a01"))).toBe(
      true,
    );
    expect(retainedEnvelopeOfRun(runDir, "run-task-away")?.envelope.id).toBe(env.id);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps an interrupted run's edits while its run folder cannot be looked at",
    async () => {
      const repo = initRepo();
      const runs = temp("runs");
      const runDir = join(runs, "run-task-shut");
      mkdirSync(runDir);
      const env = await editedEnvelope(repo, runDir, "task-shut");
      ownerDied(envelopeBaseOf(env));
      chmodSync(runs, 0o000);
      const actions = await sweepAndRemove().finally(() => chmodSync(runs, 0o700));
      expect(actions.join("\n")).toMatch(/kept envelope task-shut\/a01 .*: EACCES/);
      expect(readFileSync(join(env.worktree_path, "a.txt"), "utf8")).toBe("edited\n");
    },
  );
});
