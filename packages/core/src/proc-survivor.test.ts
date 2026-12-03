import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { spawnProcess, type ChildStdin } from "./proc.js";

const { spawnRunOwned, unregisterChildProcess } = vi.hoisted(() => ({
  spawnRunOwned: vi.fn(),
  unregisterChildProcess: vi.fn(),
}));
vi.mock("./run-spawn.js", () => ({ spawnRunOwned }));
vi.mock("./process-registry.js", () => ({ unregisterChildProcess }));

it("ends the stream after an observed direct survivor without releasing ownership", async () => {
  // This is not an operating-system PID. No process launches, probes or signals.
  const child = Object.assign(new EventEmitter(), {
    pid: 313,
    exitCode: null,
    signalCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const registration = { pid: child.pid };
  spawnRunOwned.mockReturnValueOnce({ child, registration });
  let io!: ChildStdin;
  const onExit = vi.fn();
  let closed = false;
  const events = [];
  const reap = vi.fn(async () => ({
    state: "unconfirmed" as const,
    survivors: [child.pid],
    unresolved: [],
  }));
  for await (const event of spawnProcess(process.execPath, [], {
    timeoutMs: 50,
    keepStdinOpen: true,
    streamLimits: { queuedFrames: 1, stdoutFrameBytes: 128, stderrBytes: 128 },
    onSpawn(childIo) {
      io = childIo;
      void io.closed.then(() => {
        closed = true;
      });
      child.stdout.write("ready\n");
      child.stderr.write("diagnostic");
    },
    onExit,
    reap,
  })) {
    events.push(event);
  }
  expect(events).toEqual([
    { type: "stdout", line: "ready", wire: "ready\n" },
    { type: "stderr", line: "diagnostic" },
    { type: "termination_unconfirmed", rootPid: child.pid, survivors: [child.pid], unresolved: [] },
  ]);
  expect(reap).toHaveBeenCalledOnce();
  expect(onExit).not.toHaveBeenCalled();
  expect(closed).toBe(false);
  expect(unregisterChildProcess).not.toHaveBeenCalled();
  expect([child.stdin, child.stdout, child.stderr].every((pipe) => pipe.destroyed)).toBe(true);
  await expect(io.send!("no more requests")).resolves.toEqual({
    outcome: "not_written",
    reason: "ended",
  });
  child.emit("exit", 0, null);
  child.emit("close", 0, null);
  await io.closed;
  expect(closed).toBe(true);
  expect(onExit).toHaveBeenCalledWith(0, null);
  expect(unregisterChildProcess).toHaveBeenCalledExactlyOnceWith(registration);
}, 1_000);
