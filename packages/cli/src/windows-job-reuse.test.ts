import { afterEach, describe, it, expect, vi } from "vitest";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, rm, readdir, rename, symlink } from "node:fs/promises";
import { join, sep } from "node:path";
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
  mintRunScopeMarker,
  settleWindowsJobs,
  WINDOWS_JOB_UNCONFIRMED,
  type ScopeReapOutcome,
} from "@claudexor/core";
import {
  processScopeDescendantsStopped,
  WINDOWS_JOB_DESCENDANTS_STOPPED_REASON,
} from "@claudexor/schema";
import { DaemonRunScopeIndex } from "./run-scope-index.js";
import { terminalRunDetailLines } from "./terminal-run-output.js";
import {
  WindowsJobScopeBridge,
  checkWindowsTickets,
  windowsFoldersMayOverlap,
  windowsTicketsBlockFolder,
} from "./windows-job-reuse.js";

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
      const outcome = await (async () => {
        const settling = index.settle("run-a", marker);
        // Active marker must remain registered until settlement completes.
        expect(await index.hasPendingWindowsJobs()).toBe(false);
        await expect(index.recheckFolder(root, signal)).resolves.toEqual([]);
        return settling;
      })();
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

  it("refuses before launch without fallback when Job ticket creation fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "cx-wj-refuse-"));
    roots.push(root);
    const blocked = join(root, "blocked-jobs");
    await mkdir(blocked);
    const index = new DaemonRunScopeIndex({
      path: join(root, "run-scopes.json"),
      owner: async () => null,
      windowsJobs: blocked,
      roots: () => [],
    });
    const opened = await index.open("run-refuse");
    // Replace the ticket directory with a regular file after open so helper CreateFileW fails.
    await rm(blocked, { recursive: true, force: true });
    await writeFile(blocked, "not a directory");
    const proof = join(root, "must-not-exist.txt");
    try {
      await expect(
        withinRunScope(opened.marker, () =>
          runCapture(process.execPath, [
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(proof)}, "RAN")`,
          ]),
        ),
      ).rejects.toThrow();
      await expect(readdir(root)).resolves.not.toContain("must-not-exist.txt");
    } finally {
      await index.settle("run-refuse", opened.marker);
    }
  }, 30000);

  it("places terminal Git folders and matches Windows case aliases", async () => {
    const { root, index, create, marker, signal } = await fixture();
    const a = join(root, "ProjectA");
    const b = join(root, "ProjectB");
    const newTreeB = join(root, "projects", "b".repeat(64), "threads", "th-b", "tree");
    await mkdir(a);
    await mkdir(b);
    await withinRunScope(marker, async () => {
      await index.settle("run-a", marker);
      await withinTerminalJobs(async () => {
        const command = spawnRunOwned(process.execPath, ["-e", "setTimeout(()=>{},30000)"], {
          env: process.env,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        }).child;
        await once(command, "spawn");
        const next = create();
        await expect(next.recheckFolder(a, signal)).rejects.toMatchObject({
          code: "workspace_still_in_use",
        });
        await expect(next.recheckFolder(a.toUpperCase(), signal)).rejects.toMatchObject({
          code: "workspace_still_in_use",
        });
        await expect(next.recheckFolder(b, signal)).resolves.toEqual([]);
        await expect(next.recheckFolder(newTreeB, signal)).resolves.toEqual([]);
      }, [a]);
    });
  }, 30000);

  it("releases the helper's cwd before launch so temp trees can be removed while detached descendants keep the helper alive", async () => {
    const { root, index, jobs, marker } = await fixture();
    const tempCwd = join(root, "verify-tree");
    const otherCwd = join(root, "other-cwd");
    await mkdir(tempCwd);
    await mkdir(otherCwd);
    const script = [
      `const { spawn } = require("node:child_process");`,
      `const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], {`,
      `  cwd: ${JSON.stringify(otherCwd)}, stdio: "ignore", detached: true, windowsHide: true`,
      `});`,
      `child.unref();`,
      `process.stdout.write(JSON.stringify({ cwd: process.cwd(), childPid: child.pid }));`,
    ].join("\n");
    const child = withinRunScope(
      marker,
      () =>
        spawnRunOwned(process.execPath, ["-e", script], {
          cwd: tempCwd,
          env: process.env,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        }).child,
    );
    let stdout = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    const closed = once(child, "close");
    try {
      const [code] = await closed;
      expect(code).toBe(0);
      const observed = JSON.parse(stdout) as { cwd: string; childPid: number };
      expect(realpathSync.native(observed.cwd)).toBe(realpathSync.native(tempCwd));
      // Detached descendant is still running in otherCwd, keeping the Job helper alive.
      expect(process.kill(observed.childPid, 0)).toBe(true);
      expect(await pendingWindowsJobs(jobs)).toEqual(new Set([marker]));
      // Removing tempCwd with zero retries proves the live helper released tempCwd.
      await rm(tempCwd, { recursive: true });
      expect(existsSync(tempCwd)).toBe(false);
      await index.settle("run-a", marker);
      expect(() => process.kill(observed.childPid, 0)).toThrow();
      expect(await readdir(jobs)).toEqual([]);
    } finally {
      child.kill();
      await index.settle("run-a", marker);
    }
  }, 30000);
});

describe("Windows folder identity, aliases, ENOENT and compact warning rules", () => {
  it("allows unrelated existing folders and first isolated thread ENOENT, while holding aliases, raw .., junctions and renames", async () => {
    const root = await mkdtemp(join(tmpdir(), "cx-wj-match-"));
    roots.push(root);
    const runtimeRoot = join(root, "config");
    const jobs = join(root, "windows-jobs");
    const projA = join(root, "proj-a");
    const projB = join(root, "proj-b");
    const copyB = join(
      runtimeRoot,
      "projects",
      "b".repeat(64),
      "workspaces",
      "task-b",
      "a01",
      "tree",
    );
    const newTreeB = join(runtimeRoot, "projects", "b".repeat(64), "threads", "th-b", "tree");
    await mkdir(jobs, { recursive: true });
    await mkdir(projA, { recursive: true });
    await mkdir(projB, { recursive: true });
    await mkdir(copyB, { recursive: true });
    const marker = mintRunScopeMarker();
    await writeFile(join(jobs, `${marker}.fixture.pending`), "");
    const entry = {
      marker,
      run_id: "run-a",
      owner: null,
      state: "open" as const,
      opened_at: "2026-10-12T14:00:00.000Z",
      scope_start: null,
      root_groups: [],
      captured: [],
      folders: [projA],
    };
    const signal = new AbortController().signal;
    const context = {
      directory: jobs,
      entries: () => [entry],
      active: new Set<string>(),
      runtimeRoot,
    };

    // Existing A blocks A, allows B, allows ENOENT first thread tree B, allows B's copy.
    expect(await windowsTicketsBlockFolder(context, projA, signal)).toBe(true);
    expect(await windowsTicketsBlockFolder(context, projB, signal)).toBe(false);
    expect(await windowsTicketsBlockFolder(context, newTreeB, signal)).toBe(false);
    expect(await windowsTicketsBlockFolder(context, copyB, signal)).toBe(false);
    await expect(checkWindowsTickets(jobs, newTreeB, signal, [entry], new Set())).resolves.toEqual(
      [],
    );

    // Real junction on Windows (works without symlink privileges) / dir symlink on POSIX:
    // alias to A blocks; dangling junction and a child beneath it fail closed.
    const linkType = process.platform === "win32" ? "junction" : "dir";
    const aliasA = join(root, "alias-a");
    const danglingTarget = join(root, "dangling-target");
    const dangling = join(root, "dangling-link");
    await mkdir(danglingTarget, { recursive: true });
    await symlink(projA, aliasA, linkType);
    await symlink(danglingTarget, dangling, linkType);
    await rm(danglingTarget, { recursive: true, force: true });
    expect(await windowsTicketsBlockFolder(context, aliasA, signal)).toBe(true);
    expect(await windowsTicketsBlockFolder(context, dangling, signal)).toBe(true);
    expect(await windowsTicketsBlockFolder(context, join(dangling, "child"), signal)).toBe(true);

    // Raw uncollapsed `..` paths (never `path.join`, which strips `missing/..` before the call).
    // Windows normalizes `missing\..\proj-b` when `proj-b` exists, whereas an absent target
    // hits ENOENT + the `..` guard on every OS, and `missing\..\proj-a` blocks on every OS.
    const rawMissingToAbsent = `${root}${sep}missing${sep}..${sep}absent-b`;
    const rawMissingToA = `${root}${sep}missing${sep}..${sep}proj-a`;
    const rawMissingToB = `${root}${sep}missing${sep}..${sep}proj-b`;
    expect(await windowsTicketsBlockFolder(context, rawMissingToAbsent, signal)).toBe(true);
    expect(await windowsTicketsBlockFolder(context, rawMissingToA, signal)).toBe(true);
    expect(await windowsTicketsBlockFolder(context, rawMissingToB, signal)).toBe(
      process.platform !== "win32",
    );

    // Real rename of user folder A onto B's path keeps the ticket and blocks B (fail-closed).
    await rm(projB, { recursive: true, force: true });
    await rename(projA, projB);
    expect(await windowsTicketsBlockFolder(context, projB, signal)).toBe(true);
    expect(await readdir(jobs)).toEqual([`${marker}.fixture.pending`]);
  });

  it("narrows absent-tree exemptions to this daemon's runtime namespace and guards user suffixes, links and short names", async () => {
    const root = await mkdtemp(join(tmpdir(), "cx-wj-owned-"));
    roots.push(root);
    const runtimeRoot = join(root, "config");
    const jobs = join(root, "windows-jobs");
    const projB = join(root, "proj-b");
    const hA = "a".repeat(64);
    const hB = "b".repeat(64);
    const copyB = join(runtimeRoot, "projects", hB, "workspaces", "task-b", "a01", "tree");
    const goneCopyA = join(runtimeRoot, "projects", hA, "workspaces", "task-a", "a01", "tree");
    const goneTreeA = join(runtimeRoot, "projects", hA, "threads", "th-a", "tree");
    const goneOneShotA = join(runtimeRoot, "one-shot", "workspaces", "task-o", "a01", "tree");
    const goneTreeB = join(runtimeRoot, "projects", hB, "threads", "th-b", "tree");
    await mkdir(jobs, { recursive: true });
    await mkdir(projB, { recursive: true });
    await mkdir(copyB, { recursive: true });
    const marker = mintRunScopeMarker();
    await writeFile(join(jobs, `${marker}.fixture.pending`), "");
    const makeEntry = (folders: string[]) => ({
      marker,
      run_id: "thread-preparation:job-a",
      owner: null,
      state: "open" as const,
      opened_at: "2026-10-12T14:00:00.000Z",
      scope_start: null,
      root_groups: [],
      captured: [],
      folders,
    });
    const ownedContext = {
      directory: jobs,
      entries: () => [makeEntry([goneCopyA, goneTreeA, goneOneShotA])],
      active: new Set<string>(),
      runtimeRoot,
    };
    expect(await windowsTicketsBlockFolder(ownedContext, projB)).toBe(false);
    expect(await windowsTicketsBlockFolder(ownedContext, copyB)).toBe(false);
    expect(await windowsTicketsBlockFolder(ownedContext, goneTreeB)).toBe(false);
    expect(await windowsTicketsBlockFolder(ownedContext, goneTreeA)).toBe(true);
    expect(await windowsTicketsBlockFolder(ownedContext, goneCopyA)).toBe(true);
    expect(await windowsTicketsBlockFolder(ownedContext, goneOneShotA)).toBe(true);

    // A user folder outside runtimeRoot that happens to end in `workspaces/<x>/<y>/tree`
    // is NOT engine-owned: once removed or renamed it must fail closed.
    const userDecoy = join(root, "workspaces", "task-a", "a01", "tree");
    await mkdir(userDecoy, { recursive: true });
    const decoyContext = {
      directory: jobs,
      entries: () => [makeEntry([userDecoy])],
      active: new Set<string>(),
      runtimeRoot,
    };
    expect(await windowsTicketsBlockFolder(decoyContext, projB)).toBe(false);
    await rm(userDecoy, { recursive: true, force: true });
    expect(await windowsTicketsBlockFolder(decoyContext, projB)).toBe(true);

    // A junction/symlink inside runtimeRoot escaping to a user folder also fails closed.
    const threadsDir = join(runtimeRoot, "projects", hA, "threads");
    const escapedThread = join(threadsDir, "th-link");
    await mkdir(threadsDir, { recursive: true });
    await symlink(projB, escapedThread, process.platform === "win32" ? "junction" : "dir");
    const escapedContext = {
      directory: jobs,
      entries: () => [makeEntry([join(escapedThread, "tree")])],
      active: new Set<string>(),
      runtimeRoot,
    };
    expect(await windowsTicketsBlockFolder(escapedContext, projB)).toBe(true);

    // Pure win32 normalization: case, extended prefix, trailing dots/spaces,
    // runtime-root narrowing, and 8.3 short-name doubt.
    expect(
      windowsFoldersMayOverlap(
        { path: "\\\\?\\C:\\Work\\ProjA. ", gone: true, missingTail: ["ProjA. "] },
        { path: "c:/work/proja", gone: true, missingTail: ["proja"] },
        "win32",
        "C:/cfg",
      ),
    ).toBe(true);
    expect(
      windowsFoldersMayOverlap(
        {
          path: `C:/cfg/projects/${hB}/workspaces/t/a/tree`,
          gone: true,
          missingTail: ["tree"],
        },
        {
          path: `C:/cfg/projects/${hA}/workspaces/t/a/tree`,
          gone: true,
          missingTail: ["tree"],
        },
        "win32",
        "C:/cfg",
      ),
    ).toBe(false);
    expect(
      windowsFoldersMayOverlap(
        {
          path: `C:/cfg/projects/${hB}/workspaces/t/a/tree`,
          gone: true,
          missingTail: ["tree"],
        },
        {
          path: "C:/user/workspaces/t/a/tree",
          gone: true,
          missingTail: ["tree"],
        },
        "win32",
        "C:/cfg",
      ),
    ).toBe(true);
    expect(
      windowsFoldersMayOverlap(
        {
          path: `C:/cfg/projects/${hB}/workspaces/t/a/tree`,
          gone: true,
          missingTail: ["PROJB~1"],
        },
        {
          path: `C:/cfg/projects/${hA}/workspaces/t/a/tree`,
          gone: true,
          missingTail: ["tree"],
        },
        "win32",
        "C:/cfg",
      ),
    ).toBe(true);
  });

  it("renders force-stopped warning only for engine rows, never harness events", () => {
    const payload = processScopeDescendantsStopped();
    const engineRow = {
      type: "harness.event",
      harnessId: null,
      attemptId: null,
      textKind: null,
      toolName: null,
      severity: "warning",
      title: payload.title,
      detail: payload.text,
    };
    expect(terminalRunDetailLines({ timeline: [engineRow] })).toContain(
      `  warning: ${payload.text}`,
    );

    // Negative controls: same-title warning rows emitted by a harness/attempt, tool, text block,
    // or missing typed null producer identity must not trigger the engine warning.
    for (const forged of [
      { ...engineRow, harnessId: "codex", attemptId: "a01" },
      { ...engineRow, harnessId: "claude", attemptId: null },
      { ...engineRow, harnessId: null, attemptId: "a01" },
      { ...engineRow, toolName: "command" },
      { ...engineRow, textKind: "message" },
      {
        type: "harness.event",
        severity: "warning",
        title: payload.title,
        detail: payload.text,
      },
    ]) {
      expect(terminalRunDetailLines({ timeline: [forged] })).toEqual([]);
    }
  });

  it("bounds unplaced-ticket scans once per sweep while refreshing live reuse", async () => {
    const root = await mkdtemp(join(tmpdir(), "cx-wj-sweep-bound-"));
    roots.push(root);
    const jobs = join(root, "windows-jobs");
    const folderA = join(root, "a");
    const folderB = join(root, "b");
    await mkdir(jobs, { recursive: true });
    await mkdir(folderA, { recursive: true });
    await mkdir(folderB, { recursive: true });
    const marker = mintRunScopeMarker();
    const ticket = join(jobs, `${marker}.fixture.pending`);
    await writeFile(ticket, "");

    const makeBridge = () =>
      new WindowsJobScopeBridge(jobs, {
        load: () => [],
        remove: () => {},
        own: (entry) => entry,
        owner: async () => null,
        now: () => "2026-10-12T14:00:00.000Z",
        publish: async () => true,
        log: () => {},
      });

    // 1) Sweep refreshes at most once: after Envelope 1 confirms the unplaced ticket is present,
    //    Envelope 2 uses the bounded sweep snapshot instead of re-scanning windows-jobs/.
    const sweep1 = await makeBridge().sweepCheck();
    expect(sweep1.pending).toBe(true);
    expect(await sweep1.isBlocked!(folderA)).toBe(true);
    await rm(ticket);
    expect(await sweep1.isBlocked!(folderB)).toBe(true);

    // Live reuse (no sweep cache) still refreshes on every call and sees the ticket cleared.
    const signal = new AbortController().signal;
    await expect(checkWindowsTickets(jobs, folderB, signal, [], new Set())).resolves.toEqual([]);

    // 2) Sweep's one bounded refresh still catches an unplaced ticket that vanished in flight.
    await writeFile(ticket, "");
    const sweep2 = await makeBridge().sweepCheck();
    expect(sweep2.pending).toBe(true);
    await rm(ticket);
    expect(await sweep2.isBlocked!(folderA)).toBe(false);
    expect(await sweep2.isBlocked!(folderB)).toBe(false);
  });

  it("sets prunedDescendants only when pruned and confirmed empty", async () => {
    const root = await mkdtemp(join(tmpdir(), "cx-wj-pruned-"));
    roots.push(root);
    const reapOutcome = (): ScopeReapOutcome => ({
      coverage: "tree_only",
      census: "unsupported",
      censusFailure: null,
      ended: [],
      survivors: [],
      unreadable: [],
      reusedGroups: [],
      settled: false,
      incomplete: false,
      completeness: "not_provable",
      completenessReason: "no environment census exists on this platform",
      restricted: false,
      durationMs: 1,
    });
    const index = new DaemonRunScopeIndex({
      path: join(root, "run-scopes.json"),
      owner: async () => null,
      windowsJobs: join(root, "windows-jobs"),
      roots: () => [],
      reap: async () => reapOutcome(),
    });
    const unconfirmed = await index.open("run-unconfirmed");
    const confirmed = await index.open("run-confirmed");
    const spy = vi
      .spyOn(WindowsJobScopeBridge.prototype, "settle")
      .mockResolvedValueOnce({ empty: false, pruned: true })
      .mockResolvedValueOnce({ empty: true, pruned: true });
    try {
      const first = await index.settle("run-unconfirmed", unconfirmed.marker);
      expect(first.prunedDescendants).toBeUndefined();
      expect(first.incomplete).toBe(true);
      expect(first.settled).toBe(false);
      expect(first.completeness).toBe("not_provable");
      expect(first.completenessReason).toBe(WINDOWS_JOB_UNCONFIRMED);
      expect(index.list().find((e) => e.marker === unconfirmed.marker)?.state).toBe("unresolved");

      const second = await index.settle("run-confirmed", confirmed.marker);
      expect(second.prunedDescendants).toBe(true);
      expect(second.incomplete).toBe(false);
      expect(second.completenessReason).toBe(WINDOWS_JOB_DESCENDANTS_STOPPED_REASON);
      expect(index.list().find((e) => e.marker === confirmed.marker)).toBeUndefined();
    } finally {
      spy.mockRestore();
      await settleWindowsJobs(unconfirmed.marker, 0);
      await settleWindowsJobs(confirmed.marker, 0);
    }
  });
});
