import { afterEach, describe, it, expect, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import {
  runCaptureRaw,
  runCapture,
  spawnRunOwned,
  withinRunScope,
  withinTerminalJobs,
  sharedLaunch,
  scopeMarkerEnv,
  pendingWindowsJobs,
} from "@claudexor/core";
import { DaemonRunScopeIndex } from "./run-scope-index.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "cx-wj-"));
  roots.push(root);
  const jobs = join(root, "windows-jobs");
  const create = () =>
    new DaemonRunScopeIndex({
      path: join(root, "run-scopes.json"),
      owner: async () => null,
      windowsJobs: jobs,
      roots: () => [],
    });
  const index = create();
  const { marker } = await index.open("run-a");
  return { root, index, create, jobs, marker, signal: new AbortController().signal };
}

describe.runIf(process.platform === "win32")("Windows Job process custody", () => {
  it("does not hold unrelated starts during terminal cleanup, but a new daemon waits", async () => {
    const { index, create, jobs, marker, signal, root } = await fixture();
    await withinRunScope(marker, async () => {
      await index.settle("run-a", marker);
      await withinTerminalJobs(async () => {
        const command = spawnRunOwned(process.execPath, ["-e", "setTimeout(()=>{},30000)"], {
          env: process.env,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        }).child;
        await once(command, "spawn");
        expect((await pendingWindowsJobs(jobs)).size).toBe(1);
        expect(await index.hasPendingWindowsJobs()).toBe(false);
        await expect(index.recheckFolder(root, signal)).resolves.toEqual([]);
        await expect(create().recheckFolder(root, signal)).rejects.toMatchObject({
          code: "workspace_still_in_use",
        });
      });
      expect(await readdir(jobs)).toEqual([]);
    });
  }, 30000);
  it("refuses a pending ticket before reuse, not a different tree; release unblocks the next turn", async () => {
    const { root, index, create, jobs, marker, signal } = await fixture();
    const a = join(root, "A"),
      b = join(root, "B");
    await mkdir(a);
    await mkdir(b);
    await index.recordFolder(marker, a);
    const pending = join(jobs, marker + ".fixture.pending");
    await writeFile(pending, "");
    const next = create();
    await next.settleDeadOwners();
    await expect(next.recheckFolder(a, signal)).rejects.toMatchObject({
      code: "workspace_still_in_use",
    });
    await expect(next.recheckFolder(b, signal)).resolves.toEqual([]);
    await rm(pending);
    await expect(next.recheckFolder(a, signal)).resolves.toEqual([]);
    await index.settle("run-a", marker);
  });
  it("resolves real image and PID, not helper; preserves bytes, argv, exit and per-launch cancellation", async () => {
    const { index, jobs, marker } = await fixture();
    try {
      const env = scopeMarkerEnv(marker);
      let captured: number | undefined;
      const argv = ["", "a b", '"', "проба\\"];
      const capture = await runCaptureRaw(
        process.execPath,
        [
          "-e",
          `process.stdin.pipe(process.stdout);process.stderr.write(JSON.stringify([process.pid,...process.argv.slice(1)]));process.exitCode=17`,
          ...argv,
        ],
        {
          env,
          input: "a\0\r\nb",
          stdoutBytes: true,
          onCaptured(pid) {
            captured = pid;
          },
        },
      );
      expect(capture.code).toBe(17);
      expect(capture.stdoutBytes).toEqual(Buffer.from("a\0\r\nb"));
      expect(captured).toBeGreaterThan(0);
      expect(JSON.parse(capture.stderr)).toEqual([captured, ...argv]);
      const onLaunched = vi.fn();
      await expect(
        runCapture(join(jobs, "no-such.exe"), [], { env, onLaunched }),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(onLaunched).not.toHaveBeenCalled();
      const abort = new AbortController();
      const cancelled = await runCaptureRaw(
        process.execPath,
        ["-e", "console.log('started');setTimeout(()=>{},30000)"],
        { env, abortSignal: abort.signal, onOutput: () => abort.abort() },
      );
      expect(cancelled.code).not.toBe(0);
      expect(cancelled.termination?.status).toBe("confirmed");
      const ok = await runCapture("git", ["--version"], { env, onLaunched });
      expect(ok.code).toBe(0);
      expect(ok.stdout).toContain("git version");
      expect(onLaunched).toHaveBeenCalledOnce();
    } finally {
      const result = await index.settle("run-a", marker);
      expect(result.completeness).toBe("not_provable");
      expect(result.incomplete).toBe(false);
    }
    expect(await readdir(jobs)).toEqual([]);
  }, 30000);
  it("tracks a detached writer after actual root exit and leaves a shared command alone", async () => {
    const { index, marker, jobs, create, root, signal } = await fixture();
    await index.recordFolder(marker, root);
    const spawn = (code: string) =>
      spawnRunOwned(process.execPath, ["-e", code], {
        env: process.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      }).child;
    const wait = "setTimeout(()=>{},30000)";
    const shared = withinRunScope(marker, () => sharedLaunch("outside", () => spawn(wait)));
    const child = withinRunScope(marker, () =>
      spawn(
        `const c=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(wait)}],{stdio:'ignore',detached:true,windowsHide:true}); console.log(c.pid);c.unref();`,
      ),
    );
    const closed = once(child, "close");
    try {
      const [pid] = await once(child.stdout!, "data");
      expect((await closed)[0]).toBe(0);
      expect(process.kill(Number(pid), 0)).toBe(true);
      expect(await pendingWindowsJobs(jobs)).toEqual(new Set([marker]));
      const next = create();
      await expect(next.recheckFolder(root, signal)).rejects.toMatchObject({
        code: "workspace_still_in_use",
      });
      await expect(next.recheckFolder(jobs, signal)).resolves.toEqual([]);
      const outcome = await index.settle("run-a", marker);
      expect(outcome.incomplete).toBe(false);
      expect(outcome.completenessReason).toContain("work may be partial");
      await expect(next.recheckFolder(root, signal)).resolves.toEqual([]);
      expect(() => process.kill(Number(pid), 0)).toThrow();
      expect(await readdir(jobs)).toEqual([]);
      expect(process.kill(shared.pid!, 0)).toBe(true);
    } finally {
      child.kill();
      shared.kill();
      await index.settle("run-a", marker);
    }
  }, 30000);
});
