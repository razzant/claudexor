import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { runCapture, spawnProcess, type ChildStdin, type ProcEvent } from "./proc.js";
import { WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE } from "./process-tree.js";

const { spawnRunOwned, unregisterChildProcess } = vi.hoisted(() => ({
  spawnRunOwned: vi.fn(),
  unregisterChildProcess: vi.fn(),
}));
vi.mock("./run-spawn.js", () => ({ spawnRunOwned }));
vi.mock("./process-registry.js", () => ({ unregisterChildProcess }));

function fakeChild() {
  // A fake handle, not an OS PID. No process launches, probes or signals.
  const child = Object.assign(new EventEmitter(), {
    pid: 313,
    exitCode: null as number | null,
    signalCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const registration = { pid: child.pid };
  spawnRunOwned.mockReturnValueOnce({ child, registration });
  const exit = () => {
    child.exitCode = 7;
    child.emit("exit", 7, null);
  };
  const close = () => {
    child.stdout.end();
    child.stderr.end();
    child.emit("close", 7, null);
  };
  return { child, registration, exit, close };
}

it("does not resolve ordinary runCapture until close, even after a direct survivor report", async () => {
  const first = fakeChild();
  const second = fakeChild();
  const reap = vi.fn(async () => ({
    state: "unconfirmed" as const,
    survivors: [first.child.pid],
    unresolved: [],
  }));
  let firstResult: Awaited<ReturnType<typeof runCapture>> | undefined;
  const pending = runCapture(process.execPath, [], { abortSignal: AbortSignal.abort(), reap }).then(
    (result) => {
      firstResult = result;
      // The sequencing used by deterministic gates sharing the same checkout.
      return runCapture(process.execPath, []);
    },
  );
  try {
    await vi.waitFor(() => expect(reap).toHaveBeenCalledOnce());
    // Allow the reaper's promise and any prematurely destroyed streams to drain.
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(firstResult).toBeUndefined();
    expect(first.child.stdout.destroyed).toBe(false);
    first.exit();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(spawnRunOwned).toHaveBeenCalledOnce();
    expect(unregisterChildProcess).not.toHaveBeenCalled();
  } finally {
    if (first.child.exitCode === null) first.exit();
    first.close();
    await vi.waitFor(() => expect(spawnRunOwned).toHaveBeenCalledTimes(2));
    second.exit();
    second.close();
    await pending;
  }
  expect(firstResult).toMatchObject({ code: 7, signal: null });
});

it("waits for delayed Node close after the Windows reaper saw the direct child go", async () => {
  const { child, exit, close } = fakeChild();
  const unresolved = [{ pgid: child.pid, reason: WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE }];
  const reap = vi.fn(async () => ({ state: "unconfirmed" as const, survivors: [], unresolved }));
  const events: ProcEvent[] = [];
  const collecting = (async () => {
    for await (const event of spawnProcess(process.execPath, [], {
      abortSignal: AbortSignal.abort(),
      allowUnconfirmedReadEnd: true,
      reap,
    }))
      events.push(event);
  })();
  try {
    await vi.waitFor(() => expect(reap).toHaveBeenCalledOnce());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(child.stdout.destroyed).toBe(false);
    expect(events).toEqual([]);
    exit();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(unregisterChildProcess).not.toHaveBeenCalled();
  } finally {
    if (child.exitCode === null) exit();
    close();
    await collecting;
  }
  expect(events).toEqual([
    { type: "exit", code: 7, signal: null },
    { type: "termination_unconfirmed", rootPid: child.pid, survivors: [], unresolved },
  ]);
});

it.each([
  { name: "proven direct survivor", survivors: [313], unresolved: [] },
  {
    name: "unreadable direct group",
    survivors: [],
    unresolved: [{ pgid: 313, reason: "permission_denied" }],
  },
])(
  "ends a bounded read with $name without claiming exit or releasing ownership",
  async ({ survivors, unresolved }) => {
    const { child, registration, exit, close } = fakeChild();
    let io!: ChildStdin;
    const onExit = vi.fn();
    let closed = false;
    const events: ProcEvent[] = [];
    const reap = vi.fn(async () => ({ state: "unconfirmed" as const, survivors, unresolved }));
    const collecting = (async () => {
      for await (const event of spawnProcess(process.execPath, [], {
        timeoutMs: 10,
        allowUnconfirmedReadEnd: true,
        keepStdinOpen: true,
        streamLimits: { queuedFrames: 1, stdoutFrameBytes: 128, stderrBytes: 128 },
        onSpawn(childIo) {
          io = childIo;
          void io.closed.then(() => {
            closed = true;
          });
          child.stdout.write("ready\n");
        },
        onExit,
        reap,
      }))
        events.push(event);
    })();
    try {
      await vi.waitFor(
        () => expect(events.at(-1)).toMatchObject({ type: "termination_unconfirmed" }),
        {
          timeout: 250,
        },
      );
      await collecting;
      expect(events).toEqual([
        { type: "stdout", line: "ready", wire: "ready\n" },
        {
          type: "termination_unconfirmed",
          rootPid: child.pid,
          survivors,
          unresolved,
        },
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
    } finally {
      exit();
      close();
      await collecting;
    }
    await io.closed;
    expect(closed).toBe(true);
    expect(onExit).toHaveBeenCalledWith(7, null);
    expect(unregisterChildProcess).toHaveBeenCalledExactlyOnceWith(registration);
  },
);

it.each([
  { name: "a confirmed reap", end: "running", state: "confirmed", told: true },
  { name: "an unconfirmed reap", end: "running", state: "unconfirmed", told: false },
  { name: "the child's own complete exit", end: "closed", state: null, told: true },
  { name: "an exit whose pipe was still held", end: "held", state: null, told: false },
])("a reader that stops early learns of $name: $told", async ({ end, state, told }) => {
  const { child, exit, close } = fakeChild();
  const onTerminationConfirmed = vi.fn();
  const onTerminationUnconfirmed = vi.fn();
  const reap = vi.fn(async () =>
    state === "confirmed"
      ? { state: "confirmed" as const, pgids: [child.pid] }
      : { state: "unconfirmed" as const, survivors: [child.pid], unresolved: [] },
  );
  const stream = spawnProcess(process.execPath, [], {
    reap,
    cancelKillDelayMs: 1,
    exitDrainMs: 50,
    onTerminationConfirmed,
    onTerminationUnconfirmed,
  });
  try {
    const first = stream.next();
    child.stdout.write("ready\n");
    expect((await first).value).toMatchObject({ type: "stdout", line: "ready" });
    if (end !== "running") exit();
    if (end === "held") await vi.waitFor(() => expect(child.stdout.destroyed).toBe(true));
    if (end !== "running") {
      close();
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    await stream.return(undefined);
    expect(reap).toHaveBeenCalledTimes(end === "running" ? 1 : 0);
    expect(onTerminationConfirmed).toHaveBeenCalledTimes(told ? 1 : 0);
    expect(onTerminationUnconfirmed).toHaveBeenCalledTimes(state === "unconfirmed" ? 1 : 0);
  } finally {
    if (child.exitCode === null) {
      exit();
      close();
    }
  }
});
