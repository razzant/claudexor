import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as preparation from "./envelope-preparation.js";
import { fileCopyHost, FileSpaceError } from "./file-copy.js";
import { PreparationCancelled } from "./git-run.js";
import { WorkspaceManager, type CreateEnvelopeOptions } from "./manager.js";
import { DirectoryProgress } from "./directory-progress.js";
import { isPreparationUnderWay } from "./preparation-release.js";
import { recoverOrphanCustody, retainedEnvelopeOfRun } from "./retained-envelopes.js";

const removal = vi.hoisted(() => ({ before: undefined as ((base: string) => void) | undefined }));
vi.mock("@claudexor/util", async (original) => {
  const util = await original<typeof import("@claudexor/util")>();
  return {
    ...util,
    removeTree: (...args: Parameters<typeof util.removeTree>) => {
      removal.before?.(args[0]);
      return util.removeTree(...args);
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  removal.before = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cx-copy-"));
  roots.push(root);
  const source = join(root, "source");
  mkdirSync(join(source, "sub"), { recursive: true });
  for (const name of ["a", "b", "c"]) writeFileSync(join(source, "sub", name), name);
  const runtimeRoot = join(root, "runtime");
  const base = join(runtimeRoot, "workspaces", "task", "a01");
  const manager = new WorkspaceManager(source, { runtimeRoot });
  const report = vi.fn<NonNullable<CreateEnvelopeOptions["onDirectoryProgress"]>>();
  const stop = new AbortController();
  const options = {
    taskId: "task",
    attemptId: "a01",
    workspaceKind: "directory" as const,
    scopePaths: ["."],
    signal: stop.signal,
    onDirectoryProgress: report,
  };
  return { root, source, base, manager, options, report, stop };
}

async function handlePrototype(path: string): Promise<FileHandle> {
  const probe = await open(path, "r");
  await probe.close();
  return Object.getPrototypeOf(probe) as FileHandle;
}

it("flushes saved inputs and new result bytes, skipping only working files", async () => {
  const { root, source, manager, options } = fixture();
  const handles = await handlePrototype(join(source, "sub/a"));
  const flush = handles.sync;
  const flushed: number[] = [];
  vi.spyOn(handles, "sync").mockImplementation(async function (this: FileHandle) {
    flushed.push((await this.stat()).size);
    await flush.call(this);
  });
  const atCopy: number[] = [];
  vi.spyOn(fileCopyHost, "clone").mockImplementation(async () => {
    atCopy.push(flushed.length);
    return false;
  });
  const env = await manager.create(options);
  // All three inputs were saved before the first copy. No tree write flushed.
  expect(atCopy).toEqual([3, 3, 3]);
  expect(flushed).toEqual([1, 1, 1]);
  const output = "new output";
  writeFileSync(join(env.worktree_path, "new"), output);
  const result = await manager.captureFiles(env, join(root, "run"));
  expect(result.changedPaths).toEqual(["new"]);
  // One-byte inputs may also have been copied if hard links were unavailable.
  expect(flushed).toContain(output.length);
});

it("never offers a torn directory copy for continuation after a restart", async () => {
  const { source, root, base, manager, options } = fixture();
  const custody = { runId: "run", runDir: join(root, "run") };
  mkdirSync(custody.runDir);
  const env = await manager.create({ ...options, custody });
  writeFileSync(join(env.worktree_path, "sub/a"), "");
  expect(await recoverOrphanCustody(base)).toBeNull();
  expect(retainedEnvelopeOfRun(custody.runDir, custody.runId)).toBeNull();
  expect(readFileSync(join(source, "sub/a"), "utf8")).toBe("a");
});

it("finishes the current directory entry on Stop and starts no other", async () => {
  const { base, manager, options, stop } = fixture();
  const copy = vi.spyOn(fileCopyHost, "clone").mockImplementation(async () => {
    stop.abort("operator");
    return false;
  });
  let copied: string | undefined;
  removal.before = () => {
    copied = readFileSync(join(base, "tree/sub/a"), "utf8");
  };
  await expect(manager.create(options)).rejects.toBeInstanceOf(PreparationCancelled);
  expect(copied).toBe("a");
  expect(copy).toHaveBeenCalledTimes(1);
  expect(existsSync(base)).toBe(false);
});

it("Stop wins when the current directory write fails, even if cleanup fails too", async () => {
  const { source, base, manager, options, report, stop } = fixture();
  const handles = await handlePrototype(join(source, "sub/a"));
  const clone = vi.spyOn(fileCopyHost, "clone").mockImplementation(async () => {
    vi.spyOn(handles, "write").mockImplementationOnce(async () => {
      stop.abort("operator");
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    return false;
  });
  removal.before = () => {
    throw Object.assign(new Error("cleanup busy"), { code: "EBUSY" });
  };
  const result = await manager.create(options).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(PreparationCancelled);
  expect(result).toMatchObject({
    reason: "operator",
    cause: expect.any(FileSpaceError),
    cleanupError: { code: "EBUSY" },
  });
  expect(clone).toHaveBeenCalledTimes(1);
  expect(existsSync(join(base, "owner.json"))).toBe(true);
  expect(isPreparationUnderWay(base)).toBe(false);
  expect(readFileSync(join(source, "sub/a"), "utf8")).toBe("a");
  expect(report.mock.calls.slice(-2).map(([, , message]) => message)).toMatchObject([
    "Cleanup started.",
    { base, error: { code: "EBUSY" } },
  ]);
});

it("keeps the write failure when Stop arrives during cleanup", async () => {
  const { manager, options, stop, report } = fixture();
  vi.spyOn(fileCopyHost, "clone").mockRejectedValue(
    Object.assign(new Error("disk full"), { code: "ENOSPC" }),
  );
  removal.before = () => stop.abort("operator");
  await expect(manager.create(options)).rejects.toBeInstanceOf(FileSpaceError);
  expect(stop.signal.aborted).toBe(true);
  expect(report.mock.calls.slice(-2).map(([, , message]) => message)).toEqual([
    "Cleanup started.",
    "Cleanup finished.",
  ]);
});

it("reports the remaining base if Stop lands just after preparing:false and cleanup fails", async () => {
  const { base, manager, options, stop, report } = fixture();
  const update = preparation.updateEnvelopePreparationAsync;
  vi.spyOn(preparation, "updateEnvelopePreparationAsync").mockImplementation(async (...args) => {
    await update(...args);
    stop.abort("operator");
  });
  const error = new Error("cleanup busy");
  removal.before = () => {
    throw error;
  };
  await expect(manager.create(options)).rejects.toBeInstanceOf(PreparationCancelled);
  const owner = preparation.readEnvelopeOwner(base);
  expect(owner?.preparation?.preparing).toBe(false);
  expect(report).toHaveBeenLastCalledWith("a01", owner?.envelope_id, { base, error });
});

it("rechecks an already copied file and refuses a later edit of equal length", async () => {
  const { source, base, manager, options } = fixture();
  vi.spyOn(fileCopyHost, "clone").mockImplementation(async (_blob, target) => {
    if (target === join(base, "tree/sub/b")) writeFileSync(join(source, "sub/a"), "z");
    return false;
  });
  await expect(manager.create({ ...options, scopePaths: ["sub/a", "sub", "."] })).rejects.toThrow(
    "Selected source footprint changed",
  );
  expect(readFileSync(join(source, "sub/a"), "utf8")).toBe("z");
  expect(existsSync(base)).toBe(false);
});

it("propagates a failed tree write even when the progress callback throws", async () => {
  const { manager, options, report, base, source } = fixture();
  report.mockImplementation(() => {
    throw new Error("no journal");
  });
  vi.spyOn(fileCopyHost, "clone").mockRejectedValue(
    Object.assign(new Error("disk full"), { code: "ENOSPC" }),
  );
  await expect(manager.create(options)).rejects.toBeInstanceOf(FileSpaceError);
  expect(report).toHaveBeenCalled();
  expect(existsSync(base)).toBe(false);
  expect(readFileSync(join(source, "sub/a"), "utf8")).toBe("a");
});

it("rejects a runtime added under the selection during directory preparation", async () => {
  const { source, options } = fixture();
  const manager = new WorkspaceManager(source, { runtimeRoot: join(source, "runtime") });
  await expect(manager.create(options)).rejects.toThrow("Selected source footprint changed");
  expect(readFileSync(join(source, "sub/a"), "utf8")).toBe("a");
});

it("reports long waits by time, including a stalled file, with no event per entry", () => {
  const stop = new AbortController();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const lines: unknown[] = [];
  const progress = new DirectoryProgress((line) => lines.push(line), stop.signal);
  progress.count(1);
  vi.advanceTimersByTime(4999);
  expect(lines).toEqual([]);
  vi.advanceTimersByTime(1);
  progress.start("copying");
  for (let i = 0; i < 10_000; i++) progress.copied();
  vi.advanceTimersByTime(30_000);
  progress.start("rechecking");
  progress.count(30);
  vi.advanceTimersByTime(30_000);
  stop.abort();
  vi.advanceTimersByTime(30_000);
  progress.cleanup();
  vi.advanceTimersByTime(30_000);
  progress.dispose();
  vi.advanceTimersByTime(60_000);
  expect(lines).toEqual([
    "Saving baseline (1 entry).",
    "Copying selected entries (10000 copied).",
    "Rechecking source entries (30 read).",
    "Stopping preparation. Waiting for directory I/O.",
    "Cleanup started.",
    "Cleanup still in progress.",
  ]);
});
