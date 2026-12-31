import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { jobTicketName, recoverJobTickets } from "./windows-job-ticket.js";
import { Duplex, PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { mintRunScopeMarker } from "./process-scope.js";
import { withinRunScope, withinTerminalJobs } from "./run-spawn.js";
import {
  cancelWindowsJob,
  openWindowsJobs,
  pendingWindowsJobs,
  settleWindowsJobs,
  spawnWindowsJob,
  WINDOWS_JOB_UNCONFIRMED,
  windowsJobScope,
} from "./windows-run-job.js";

// Exercise the parent protocol on every platform, without a built helper.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    lstatSync: (path: string) =>
      path.endsWith("claudexor-conpty-helper.exe") ? { isFile: () => true } : fs.lstatSync(path),
  };
});

async function fixture() {
  const marker = mintRunScopeMarker();
  await openWindowsJobs(marker, tmpdir());
  const scope = windowsJobScope(marker)!;
  const commands: string[] = [];
  const control = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      commands.push(chunk.toString());
      done();
    },
  });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const helper = Object.assign(new EventEmitter(), {
    pid: 101,
    stdin: null,
    stdout,
    stderr,
    stdio: [null, stdout, stderr, control],
  });
  onTestFinished(async () => {
    control.destroy();
    stdout.destroy();
    stderr.destroy();
    await settleWindowsJobs(marker, 0);
  });
  const launch = vi.fn(() => helper as unknown as ChildProcess);
  const launched = vi.fn();
  const spawn = () =>
    spawnWindowsJob(
      scope,
      marker,
      process.execPath,
      [],
      { stdio: ["ignore", "pipe", "pipe"] },
      launch,
      launched,
    );
  const frame = async (line: string) => {
    control.push(`${line}\n`);
    await setImmediate();
  };
  return { marker, spawn, launch, launched, commands, frame, control, stdout, stderr };
}

it("archives only positively dated prior-boot tickets, even for one marker", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cx-boot-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const marker = mintRunScopeMarker();
  const log = vi.fn();
  const probe =
    (seq: string, birth: string, place = "a") =>
    async () =>
      `cx-job-v1 ${seq.padStart(8, "0")} ${birth.padStart(16, "0")} ${place.repeat(160)}\n`;
  const name = async (seq: string, birth: string, place?: string) =>
    jobTicketName(marker, await recoverJobTickets(dir, probe(seq, birth, place), log));
  const old = await name("a", "10");
  const keep = [
    jobTicketName(marker),
    await name("b", "20"),
    await name("c", "10"),
    await name("a", "20"),
    await name("b", "10"),
    await name("a", "10", "b"),
    old.replace("-0000000a-", "-00000009-"),
    await name("1", "2"),
  ];
  for (const file of [old, ...keep])
    await writeFile(join(dir, file), file === keep.at(-1) ? "unexpected" : "");
  for (const unavailable of [
    async () => "",
    async () => {
      throw new Error("unsupported");
    },
    probe("0", "10"),
    probe("b", "0"),
    probe("b", "20", "0"),
  ]) {
    expect(await recoverJobTickets(dir, unavailable, log)).toBeUndefined();
    expect((await readdir(dir)).sort()).toEqual([old, ...keep].sort());
  }
  for (let i = 0; i < 2; i++) {
    await recoverJobTickets(dir, probe("b", "20"), log);
    expect(await pendingWindowsJobs(dir)).toEqual(new Set([marker]));
    const files = await readdir(dir);
    expect(files.filter((f) => f.endsWith(".pending")).sort()).toEqual([...keep].sort());
    const archives = files.filter((f) => f.startsWith("previous-boot-"));
    expect(archives).toHaveLength(1);
    expect(await readdir(join(dir, archives[0]!))).toEqual([old]);
  }
});

it("does not grant creation when cancelled before ready", async () => {
  const { marker, spawn, launched, commands, frame } = await fixture();
  const child = spawn();
  const error = vi.fn();
  child.on("error", error);
  const cancelled = cancelWindowsJob(child, 30_000);
  await frame("ready\nerror 1223");
  expect(commands).toEqual(["S"]);
  expect(launched).not.toHaveBeenCalled();
  expect(child.pid).toBeUndefined();
  expect(error).toHaveBeenCalledWith(expect.objectContaining({ code: "ECANCELED" }));
  await expect(cancelled).resolves.toMatchObject({ state: "confirmed" });
  expect(await settleWindowsJobs(marker, 0)).toBe(true);
});

it("refuses a late launch through a captured scope after settlement", async () => {
  const { marker, spawn, launch } = await fixture();
  expect(await settleWindowsJobs(marker, 0)).toBe(true);
  expect(() => spawn()).toThrow(/no longer accepts launches/);
  expect(launch).not.toHaveBeenCalled();
});

it.each([
  { terminal: "stopped 1223", code: null, signal: "SIGKILL" },
  { terminal: "exit 1223", code: 1223, signal: null },
])("publishes only the target PID and honors $terminal", async ({ terminal, code, signal }) => {
  const { marker, spawn, launched, commands, frame, stdout, stderr } = await fixture();
  const child = spawn();
  const pids: (number | undefined)[] = [];
  child.on("spawn", () => pids.push(child.pid));
  expect(child.pid).toBeUndefined();
  await frame("ready");
  expect(commands).toEqual(["G"]);
  expect(launched).not.toHaveBeenCalled();
  expect(child.pid).toBeUndefined();
  await frame("started 202");
  expect(pids).toEqual([202]);
  expect(launched).toHaveBeenCalledTimes(1);
  expect(commands).toEqual(["G", "R"]);

  // A natural exit can race a stop request. Only the native frame distinguishes them.
  const exit = vi.fn();
  const close = vi.fn();
  child.on("exit", exit).on("close", close);
  child.kill();
  expect(commands).toEqual(["G", "R", "S"]);
  expect(exit).not.toHaveBeenCalled();
  await frame(terminal);
  await frame("empty");
  expect(exit.mock.calls).toEqual([[code, signal]]);
  expect(child.exitCode).toBe(code);
  expect(child.signalCode).toBe(signal);
  expect(close).not.toHaveBeenCalled();
  stdout.resume().end();
  stderr.resume().end();
  await setImmediate();
  expect(close.mock.calls).toEqual([[code, signal]]);
  expect(await settleWindowsJobs(marker, 0)).toBe(true);
});

it("drains both pipes after exit even when control is lost before empty", async () => {
  const { marker, spawn, frame, control, stdout, stderr } = await fixture();
  const child = spawn();
  const close = vi.fn();
  child.on("close", close);
  const data: string[] = [];
  child.stdout!.on("data", (chunk) => data.push(`out:${chunk}`));
  child.stderr!.on("data", (chunk) => data.push(`err:${chunk}`));
  await frame("ready");
  await frame("started 202");
  await frame("exit 0");
  control.destroy();
  await setImmediate();
  expect(close).not.toHaveBeenCalled();
  stdout.end("last answer");
  await setImmediate();
  expect(close).not.toHaveBeenCalled();
  stderr.end("last diagnostic");
  await setImmediate();
  expect(data).toEqual(["out:last answer", "err:last diagnostic"]);
  expect(close.mock.calls).toEqual([[0, null]]);
  expect(await settleWindowsJobs(marker, 0)).toBe(false);
});

it("shares in-flight settlement across concurrent callers and forwards pruned", async () => {
  const { marker, spawn, frame, control } = await fixture();
  const child = spawn();
  child.on("error", () => {});
  await frame("ready");
  await frame("started 202");
  await frame("exit 0");
  const prunedA = vi.fn();
  const prunedB = vi.fn();
  const first = settleWindowsJobs(marker, 5_000, prunedA);
  const second = settleWindowsJobs(marker, 5_000, prunedB);
  await frame("pruned");
  await frame("empty");
  expect(await Promise.all([first, second])).toEqual([true, true]);
  expect(prunedA).toHaveBeenCalledTimes(1);
  expect(prunedB).toHaveBeenCalledTimes(1);
  control.destroy();
});

it("registers and retires placed terminal Jobs before launch and after settlement", async () => {
  const marker = mintRunScopeMarker();
  const active = new Set<string>([marker]);
  const calls: Array<{
    op: string;
    marker: string;
    folders?: readonly string[];
    settled?: boolean;
  }> = [];
  await openWindowsJobs(marker, tmpdir(), active, undefined, {
    open: async (m, folders) => {
      calls.push({ op: "open", marker: m, folders });
    },
    finish: async (m, settled) => {
      expect(active.has(m)).toBe(true);
      calls.push({ op: "finish", marker: m, settled });
    },
  });
  await withinRunScope(marker, async () => {
    expect(await settleWindowsJobs(marker, 0)).toBe(true);
    active.delete(marker);
    const value = await withinTerminalJobs(async () => "ok", ["/proj-a/copy", "/proj-a/copy"]);
    expect(value).toBe("ok");
  });
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({ op: "open", folders: ["/proj-a/copy"] });
  expect(calls[1]).toEqual({ op: "finish", marker: calls[0]!.marker, settled: true });
  expect(active.size).toBe(0);
  expect(WINDOWS_JOB_UNCONFIRMED).toContain("not confirmed");
});
