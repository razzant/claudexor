import { afterEach, describe, expect, it } from "vitest";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  access,
  chmod,
  stat,
  readdir,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { summarizeDiffPaths } from "@claudexor/core";
import { WorkspaceManager } from "./manager.js";
import { applyWorkspaceFiles, verifyWorkspaceFiles } from "./files-apply.js";
import { git } from "./git.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const hash = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

describe("portable ordinary-folder capture and delivery", () => {
  it("captures full changed binary bytes, survives disposal, and applies with the platform's file modes", async () => {
    const root = await mkdtemp(join(tmpdir(), "cx-directory-portable-"));
    roots.push(root);
    const source = join(root, "source"),
      run = join(root, "run");
    await mkdir(source);
    await writeFile(join(source, "input.bin"), Buffer.from([0, 1, 2]));
    await writeFile(join(source, "unselected.txt"), "preserve source");
    const manager = new WorkspaceManager(source, { runtimeRoot: join(root, "runtime") });
    const envelope = await manager.create({
      taskId: "task",
      attemptId: "a",
      workspaceKind: "directory",
      scopePaths: ["input.bin"],
    });
    await expect(access(join(envelope.worktree_path, "unselected.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const output = Buffer.alloc(5 * 1024 * 1024 + 19, 0xa5);
    output[0] = 0;
    const changed = join(envelope.worktree_path, "input.bin");
    await writeFile(changed, output);
    if (process.platform !== "win32") await chmod(changed, 0o640);
    const mode = (await stat(changed)).mode & 0o777;
    await writeFile(join(envelope.worktree_path, "new.txt"), "new result");
    const capture = await manager.captureFiles(envelope, run);
    expect(capture.manifestSha256).toMatch(/^sha256:[a-f0-9]{64}$/);
    await manager.dispose(envelope);
    const image = capture.manifest.entries.find((entry) => entry.path === "input.bin")?.after;
    expect(image?.kind).toBe("file");
    if (image?.kind !== "file") throw new Error("no file result");
    expect(image.mode).toBe(mode);
    expect(hash(await readFile(join(run, image.artifactPath!)))).toBe(hash(output));
    await verifyWorkspaceFiles(capture.manifest, run);
    const first = await applyWorkspaceFiles(source, capture.manifest, run, ["new.txt"]);
    expect(first).toMatchObject({ applied: true, appliedPaths: ["new.txt"] });
    expect(await readFile(join(source, "new.txt"), "utf8")).toBe("new result");
    expect(await readFile(join(source, "input.bin"))).toEqual(Buffer.from([0, 1, 2]));
    const second = await applyWorkspaceFiles(source, capture.manifest, run, ["input.bin"]);
    expect(second.applied).toBe(true);
    expect(hash(await readFile(join(source, "input.bin")))).toBe(hash(output));
    expect((await stat(join(source, "input.bin"))).mode & 0o777).toBe(mode);
    expect(await readFile(join(source, "unselected.txt"), "utf8")).toBe("preserve source");
    await expect(access(join(source, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("a direct selected output uses file evidence without a copied baseline or Git", async () => {
    const root = await mkdtemp(join(tmpdir(), "cx-direct-portable-"));
    roots.push(root);
    const source = join(root, "source");
    await mkdir(source);
    const manager = new WorkspaceManager(source, { runtimeRoot: join(root, "runtime") });
    const direct = (attemptId: string) =>
      manager.create({
        taskId: "t",
        attemptId,
        workspaceKind: "directory",
        scopePaths: ["output.bin"],
        inPlace: true,
      });
    const env = await direct("a");
    await writeFile(join(source, "output.bin"), Buffer.from([255, 0, 10]));
    const run = join(root, "run");
    const capture = await manager.captureFiles(env, run);
    expect(capture.manifest).toMatchObject({
      isolation: "live",
      executionRoot: source,
      entries: [{ path: "output.bin", before: null }],
    });
    expect(capture.noChanges).toBe(false);
    await manager.dispose(env);
    expect(await readFile(join(source, "output.bin"))).toEqual(Buffer.from([255, 0, 10]));
    const saved = capture.manifest.entries[0]!.after;
    if (saved?.kind !== "file") throw new Error("no saved output");
    expect(await readFile(join(run, saved.artifactPath!))).toEqual(Buffer.from([255, 0, 10]));

    // The selected path now exists. Live runs record metadata but keep no baseline copy.
    const next = await direct("b");
    const base = await readdir(join(root, "runtime", "workspaces", "t", "b"));
    expect(base).toContain("directory-baseline.json");
    expect(base).not.toContain("baseline");
    await manager.dispose(next);
    await expect(access(join(source, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

// The Browser's files belong to the run, not to the project, on every OS (#837).
describe("the run's own artifact folder", () => {
  const parent = ".claudexor-artifacts";
  /** Where the volume ignores letter case this opens as the parent, and a listing gives this name. */
  const respelled = ".Claudexor-Artifacts";

  it.each([
    [true, null],
    [true, parent],
    [true, respelled],
    [false, null],
    [false, parent],
    [false, respelled],
  ])(
    "stays out of a folder result, and so does a parent made for it (in place: %s, there before: %s)",
    async (inPlace, existing) => {
      const root = await mkdtemp(join(tmpdir(), "cx-browser-portable-"));
      roots.push(root);
      const source = join(root, "source"),
        run = join(root, "run");
      await mkdir(existing ? join(source, existing) : source, { recursive: true });
      await writeFile(join(source, "input.txt"), "before");
      const manager = new WorkspaceManager(source, { runtimeRoot: join(root, "runtime") });
      const env = await manager.create({
        taskId: "t",
        attemptId: "a",
        workspaceKind: "directory",
        inPlace,
        scopePaths: ["."],
      });
      const owned = manager.ensureArtifactDirectory(env);
      await mkdir(join(owned, "browser"));
      await writeFile(join(owned, "browser", "report.pdf"), "%PDF");
      // The file may be reported under any spelling that opens it.
      const observedPaths = [parent, respelled, parent.toUpperCase()]
        .map((name) => `${name}/${env.id}/browser/report.pdf`)
        .filter((path) => existsSync(join(env.worktree_path, path)));
      const capture = async () => {
        const captured = await manager.captureFiles(env, run, { observedPaths });
        const listed = captured.manifest.entries
          .map((entry) => entry.path)
          .filter((path) => path.toLowerCase().startsWith(parent));
        return { ...captured, listed };
      };
      expect(await capture()).toMatchObject({
        listed: existing ? [existing] : [],
        changedPaths: [],
        noChanges: true,
      });

      // Anything else in the parent is the run's own work, even under a name that begins alike.
      const home = existing ?? parent;
      const beside = `${home}/${env.id}.txt`;
      await writeFile(join(env.worktree_path, beside), "kept");
      const captured = await capture();
      expect(captured).toMatchObject({
        listed: [home, beside],
        changedPaths: existing ? [beside] : [home, beside],
        noChanges: false,
      });
      if (inPlace) return;
      const applied = await applyWorkspaceFiles(source, captured.manifest, run);
      expect(applied.applied).toBe(true);
      expect(await readdir(join(source, home))).toEqual([`${env.id}.txt`]);
    },
  );

  it("is not a folder named alike where the volume tells letter case apart", async (context) => {
    const root = await mkdtemp(join(tmpdir(), "cx-browser-neighbour-"));
    roots.push(root);
    const source = join(root, "source");
    await mkdir(join(source, respelled), { recursive: true });
    if (existsSync(join(source, parent))) context.skip("this volume ignores letter case");
    const manager = new WorkspaceManager(source, { runtimeRoot: join(root, "runtime") });
    const env = await manager.create({
      taskId: "t",
      attemptId: "a",
      workspaceKind: "directory",
      inPlace: true,
      scopePaths: ["."],
    });
    const owned = manager.ensureArtifactDirectory(env);
    const folder = `${respelled}/${env.id}`;
    for (const file of [join(owned, "browser/report.csv"), join(source, folder, "report.csv")]) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "a,b\n");
    }
    const { changedPaths } = await manager.captureFiles(env, join(root, "run"), {
      observedPaths: [`${folder}/report.csv`],
    });
    expect(changedPaths).toEqual([folder, `${folder}/report.csv`]);
  });

  it.each([
    ["/", null],
    // Earlier releases recorded the folder with `\` on Windows; such a record stays valid.
    ["\\", null],
    ["/", respelled],
  ])(
    "stays out of a Git patch (recorded with %s, there before: %s)",
    async (separator, existing) => {
      const root = await mkdtemp(join(tmpdir(), "cx-browser-git-"));
      roots.push(root);
      const source = join(root, "source");
      const home = existing ?? parent;
      await mkdir(existing ? join(source, existing) : source, { recursive: true });
      await git(source, ["init", "-b", "main"]);
      const author = ["-c", "user.email=t@t.dev", "-c", "user.name=Test"];
      await git(source, [...author, "commit", "--allow-empty", "-m", "init"]);
      const manager = new WorkspaceManager(source, { runtimeRoot: join(root, "runtime") });
      const env = await manager.create({ taskId: "t", attemptId: "a", inPlace: true });
      const owned = manager.ensureArtifactDirectory(env);
      await mkdir(join(owned, "browser"));
      await writeFile(join(owned, "browser", "report.pdf"), "%PDF");
      const beside = `${home}/${env.id}.txt`;
      await writeFile(join(source, beside), "kept\n");
      const path = join(root, "runtime", "workspaces", "t", "a", "artifact-created.json");
      const record = JSON.parse(await readFile(path, "utf8"));
      record.relative_path = [parent, env.id].join(separator);
      await writeFile(path, JSON.stringify(record));

      expect(manager.ownedArtifactRelativeDirectory(env)).toBe(`${parent}/${env.id}`);
      const { paths } = summarizeDiffPaths(await manager.diff(env));
      expect(paths).toEqual([beside]);
      await manager.dispose(env);
      expect(await readdir(join(source, home))).toEqual([`${env.id}.txt`]);
    },
  );
});
