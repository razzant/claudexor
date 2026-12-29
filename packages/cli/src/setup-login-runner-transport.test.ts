import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProcessGroupService, type ProcessIdentityReader } from "@claudexor/core";
import { runSetupLoginWorker } from "./setup-login-runner.js";
import {
  CONPTY_HELPER_PROTOCOL,
  resolvePtyWrappedCommand,
  type TerminalTransportResolution,
} from "./setup-login-pty.js";
import { watchLoginInput } from "./setup-login-io.js";
import { stripLoginControls } from "./setup-login-url.js";
import {
  SETUP_LOGIN_PROTOCOL_VERSION,
  atomicPrivateJson,
  captureExecutableEvidence,
  commandDigest,
  readRunnerDeviceCode,
  readRunnerResult,
  readLoginManifest,
  sealLoginManifest,
} from "./setup-login-protocol.js";

// Inject only the requested refusals over the existing prefix. The held-reader
// test lets the filesystem decide whether the first replacement succeeds.
const sidecar = vi.hoisted(() => ({
  writes: [] as Array<{ tmp: string; replacing: boolean; refused: string | null }>,
  refuse: [] as string[],
  refuseRead: false,
  refuseCleanup: false,
  reader: undefined as number | undefined,
  onRefusal: undefined as (() => void) | undefined,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const openSync: typeof fs.openSync = (path, flags, mode) => {
    if (sidecar.refuseRead && String(path).endsWith("runner-devicecode.json")) {
      sidecar.refuseRead = false;
      throw Object.assign(new Error("fixture: read refused"), { code: "EACCES" });
    }
    return fs.openSync(path, flags, mode);
  };
  const rmSync: typeof fs.rmSync = (path, options) => {
    if (sidecar.refuseCleanup && String(path) === sidecar.writes.at(-1)?.tmp) {
      sidecar.refuseCleanup = false;
      throw Object.assign(new Error("fixture: cleanup refused"), { code: "EPERM" });
    }
    fs.rmSync(path, options);
  };
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (!String(to).endsWith("runner-devicecode.json")) return fs.renameSync(from, to);
    const write = {
      tmp: String(from),
      replacing: fs.existsSync(to),
      refused: null as string | null,
    };
    sidecar.writes.push(write);
    try {
      if (
        sidecar.refuse.length &&
        write.replacing &&
        JSON.parse(fs.readFileSync(to, "utf8")).verificationUrl === LINK_START
      ) {
        sidecar.onRefusal?.();
        const code = sidecar.refuse.shift();
        throw Object.assign(new Error("fixture: replacement refused"), { code });
      }
      fs.renameSync(from, to);
    } catch (error) {
      write.refused = (error as NodeJS.ErrnoException).code ?? "unknown";
      throw error;
    } finally {
      if (sidecar.reader !== undefined) {
        releaseReader();
        const answer = write.refused ?? "allowed";
        process.stderr.write(`replacing a held link file on ${process.platform}: ${answer}\n`);
      }
    }
  };
  return { ...fs, openSync, renameSync, rmSync };
});

let root: string;

function releaseReader(): void {
  if (sidecar.reader === undefined) return;
  closeSync(sidecar.reader);
  sidecar.reader = undefined;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "setup-conpty-runner-"));
  sidecar.writes = [];
  sidecar.refuse = [];
  sidecar.refuseRead = false;
  sidecar.refuseCleanup = false;
  sidecar.onRefusal = undefined;
});

afterEach(() => {
  releaseReader();
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

describe("ConPTY one-shot input write completion", () => {
  it("issues one completed record write at a time without queued _writev batching", async () => {
    const { stdin, batches, callbacks, stop, onDelivered, inputPath } = prepareInputWatch();
    try {
      expect(onDelivered).toHaveBeenCalledExactlyOnceWith("A");
      expect(JSON.parse(readFileSync(inputPath, "utf8"))).toMatchObject({ consumed: true });
      expect(readFileSync(inputPath, "utf8")).not.toContain('"value"');
      while (callbacks.length > 0) {
        callbacks.shift()!();
        await new Promise<void>((done) => setImmediate(done));
      }
      expect(batches).toEqual([
        ["\u001b[231;0;65;1;0;1_"],
        ["\u001b[231;0;65;0;0;1_"],
        ["\u001b[13;28;13;1;0;1_"],
        ["\u001b[13;28;13;0;0;1_"],
      ]);
      vi.advanceTimersByTime(900);
      expect(batches).toHaveLength(4);
      expect(onDelivered).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      stdin.destroy();
    }
  });

  it.each(["error", "cancel"] as const)(
    "stops unsent records after %s without replaying input",
    async (reason) => {
      const { stdin, batches, callbacks, stop, onDelivered, inputPath } = prepareInputWatch();
      try {
        if (reason === "cancel") stop();
        callbacks.shift()!(reason === "error" ? new Error("fixture write failed") : undefined);
        await new Promise<void>((done) => setImmediate(done));
        vi.advanceTimersByTime(900);
        expect(batches).toHaveLength(1);
        expect(callbacks).toHaveLength(0);
        expect(onDelivered).toHaveBeenCalledTimes(1);
        expect(JSON.parse(readFileSync(inputPath, "utf8"))).toMatchObject({ consumed: true });
        expect(readFileSync(inputPath, "utf8")).not.toContain('"value"');
      } finally {
        stop();
        stdin.destroy();
      }
    },
  );

  it("preserves the ordinary non-Windows single LF write", () => {
    const { stdin, batches, callbacks, stop } = prepareInputWatch(false);
    try {
      expect(batches).toEqual([["A\n"]]);
      callbacks.shift()!();
      vi.advanceTimersByTime(900);
      expect(batches).toEqual([["A\n"]]);
    } finally {
      stop();
      stdin.destroy();
    }
  });
});

function prepareInputWatch(windowsConpty = true) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const prepared = prepareManifest();
  atomicPrivateJson(prepared.inputPath, {
    version: SETUP_LOGIN_PROTOCOL_VERSION,
    jobId: prepared.jobId,
    executionId: prepared.executionId,
    value: "A",
    submittedAt: new Date().toISOString(),
  });
  const batches: string[][] = [];
  const callbacks: Array<(error?: Error | null) => void> = [];
  const onDelivered = vi.fn();
  // A real Writable owns buffering/_writev. Only physical completion is held,
  // as it can be for a Windows pipe; no cork or fake batching is introduced.
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      expect(onDelivered).toHaveBeenCalledExactlyOnceWith("A");
      batches.push([chunk.toString("utf8")]);
      callbacks.push(callback);
    },
    writev(chunks, callback) {
      batches.push(chunks.map(({ chunk }) => chunk.toString("utf8")));
      callbacks.push(callback);
    },
  });
  const stop = watchLoginInput(
    readLoginManifest(prepared.manifestPath),
    { stdin } as ChildProcess,
    () => new Date(),
    {
      windowsConpty,
      onDelivered,
    },
  );
  vi.advanceTimersByTime(300);
  return { stdin, batches, callbacks, stop, onDelivered, inputPath: prepared.inputPath };
}

describe("setup-login runner ConPTY integration", () => {
  it.each([
    [
      "unavailable",
      {
        status: "unavailable",
        backend: "windows_conpty",
        errorCode: "terminal_transport_unavailable",
        detail: "terminal transport helper is unavailable on this host",
      },
    ],
    [
      "unsupported",
      {
        status: "unsupported",
        backend: "windows_conpty",
        errorCode: "terminal_transport_unsupported",
        detail: "terminal transport is unsupported on this host",
      },
    ],
    [
      "probe_failed",
      {
        status: "probe_failed",
        backend: "windows_conpty",
        errorCode: "terminal_transport_probe_failed",
        detail: "terminal transport capability probe failed",
      },
    ],
  ] as const)(
    "persists the typed %s resolver outcome before vendor start",
    async (_name, resolution) => {
      const prepared = prepareManifest();
      expect(await runWorker(prepared.manifestPath, async () => resolution)).toBe(1);
      expect(readRunnerResult(prepared.resultPath)).toMatchObject({
        commandStarted: false,
        errorCode: resolution.errorCode,
        exitCode: null,
        signal: null,
        outputTail: resolution.detail,
      });
    },
  );

  it("holds the captured worker through a cancellation signal during the async probe", async () => {
    const prepared = prepareManifest();
    const termListeners = process.listenerCount("SIGTERM");
    const intListeners = process.listenerCount("SIGINT");
    let announceProbe!: () => void;
    const probeStarted = new Promise<void>((resolveStarted) => {
      announceProbe = resolveStarted;
    });
    let finishProbe!: (resolution: TerminalTransportResolution) => void;
    const probe = new Promise<TerminalTransportResolution>((resolveProbe) => {
      finishProbe = resolveProbe;
    });

    const worker = runWorker(prepared.manifestPath, async () => {
      announceProbe();
      return await probe;
    });
    await probeStarted;
    expect(process.listenerCount("SIGTERM")).toBe(termListeners + 1);
    expect(process.listenerCount("SIGINT")).toBe(intListeners + 1);
    const signalWasHeld = process.emit("SIGTERM");
    finishProbe({
      status: "probe_failed",
      backend: "windows_conpty",
      errorCode: "terminal_transport_probe_failed",
      detail: "terminal transport capability probe failed",
    });

    expect(signalWasHeld).toBe(true);
    expect(await worker).toBe(1);
    expect(process.listenerCount("SIGTERM")).toBe(termListeners);
    expect(process.listenerCount("SIGINT")).toBe(intListeners);
    expect(readRunnerResult(prepared.resultPath)).toMatchObject({
      commandStarted: false,
      errorCode: "terminal_transport_probe_failed",
    });
  });

  it.each([
    [
      "child create",
      `${CONPTY_HELPER_PROTOCOL}\terror\t6\t2\n`,
      1,
      { commandStarted: false, errorCode: "spawn_failed" },
    ],
    [
      "post-start pump",
      `${CONPTY_HELPER_PROTOCOL}\tstarted\t4321\n` + `${CONPTY_HELPER_PROTOCOL}\terror\t8\t109\n`,
      4,
      { commandStarted: true, errorCode: "terminal_transport_failed" },
    ],
    [
      "malformed secret control",
      "raw-control-secret-123\n",
      4,
      { commandStarted: false, errorCode: "terminal_transport_failed" },
    ],
  ] as const)(
    "classifies %s without retaining helper control stderr",
    async (_name, control, exit, expected) => {
      const prepared = prepareManifest();
      expect(await runWorker(prepared.manifestPath, async () => fakeConpty(control, exit))).toBe(1);
      expect(readRunnerResult(prepared.resultPath)).toMatchObject(expected);
      const durable = readFileSync(prepared.resultPath, "utf8");
      expect(durable).not.toContain(CONPTY_HELPER_PROTOCOL);
      expect(durable).not.toContain("\terror\t");
      expect(durable).not.toContain("raw-control-secret-123");
    },
  );

  it("preserves an arbitrary vendor exit after the validated started frame", async () => {
    const prepared = prepareManifest();
    expect(
      await runWorker(prepared.manifestPath, async () =>
        fakeConpty(`${CONPTY_HELPER_PROTOCOL}\tstarted\t4321\n`, 42),
      ),
    ).toBe(1);
    expect(readRunnerResult(prepared.resultPath)).toMatchObject({
      commandStarted: true,
      exitCode: 42,
      signal: null,
    });
    expect(readRunnerResult(prepared.resultPath)).not.toHaveProperty("errorCode");
  });

  it("re-resolves a helper that disappears between probe and spawn", async () => {
    const prepared = prepareManifest();
    let calls = 0;
    const resolveTransport = async (): Promise<TerminalTransportResolution> => {
      calls += 1;
      if (calls === 1) return fakeConpty(`${CONPTY_HELPER_PROTOCOL}\tstarted\t1\n`, 0);
      return {
        status: "unavailable",
        backend: "windows_conpty",
        errorCode: "terminal_transport_unavailable",
        detail: "terminal transport helper is unavailable on this host",
      };
    };
    expect(
      await runWorker(prepared.manifestPath, resolveTransport, {
        spawnProcess: (() => {
          throw Object.assign(new Error("helper disappeared at spawn"), { code: "ENOENT" });
        }) as typeof spawn,
      }),
    ).toBe(1);
    expect(calls).toBe(2);
    expect(readRunnerResult(prepared.resultPath)).toMatchObject({
      commandStarted: false,
      errorCode: "terminal_transport_unavailable",
    });
  });

  it("keeps URL/input on transient streams and redacts the echoed code from failure evidence", async () => {
    const prepared = prepareManifest();
    const vendor = fakeInteractiveConpty(prepared.deviceCodePath);
    expect(await signIn(prepared, vendor, () => publishes(prepared, LINK))).toBe(1);
    const result = readRunnerResult(prepared.resultPath);
    expect(result).toMatchObject({ commandStarted: true, exitCode: 7, signal: null });
    expect(result).not.toHaveProperty("errorCode");
    expect(result?.outputTail).toContain("?[redacted]");
    expect(result?.outputTail).toContain("CODE:[redacted]");
    const durable = readFileSync(prepared.resultPath, "utf8");
    expect(durable).not.toContain(CODE);
    expect(durable).not.toContain("state=conpty-secret");
    expect(durable).not.toContain("started");
  });
});

describe("setup-login link publication", () => {
  it.each(["EBUSY", "EPERM", "EACCES", "ENOSPC"])(
    "handles %s on replacement of a partial link without waiting for more output",
    async (code) => {
      sidecar.refuse = [code];
      await replayLink((emit, path) => {
        emit(LINK_START + "\u001b[3");
        emit("2m" + LINK.slice(LINK_START.length) + "\u001b[0m\r\n");
        const corrected = code !== "ENOSPC";
        const writes = sidecar.writes.slice(1);
        expect(writes.map((w) => w.refused)).toEqual(corrected ? [code, null] : [code]);
        expect(writes.every((w) => w.replacing)).toBe(true);
        expect(new Set(writes.map((w) => w.tmp)).size).toBe(writes.length);
        const expected = corrected ? LINK : LINK_START;
        expect(readRunnerDeviceCode(path)?.verificationUrl === expected).toBe(true);
      });
    },
  );

  it("keeps the prefix through persistent refusal and shares one wait budget with later chunks", async () => {
    await replayLink((emit, path) => {
      emit(LINK_START);
      const prefix = readFileSync(path);
      const rest = LINK.slice(LINK_START.length);
      const copiesAtWait: number[] = [];
      const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => {
        copiesAtWait.push(temporaryCopies(path).length);
        return "timed-out";
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      sidecar.refuse = Array(6).fill("EBUSY");
      emit(rest.slice(0, 1));
      const writes = sidecar.writes.slice(1);
      expect(writes.map((w) => w.refused)).toEqual(Array(5).fill("EBUSY"));
      expect(new Set(writes.map((w) => w.tmp)).size).toBe(writes.length);
      expect(readFileSync(path).equals(prefix)).toBe(true);
      vi.advanceTimersByTime(60_000);
      expect(sidecar.writes).toHaveLength(6);
      emit(rest.slice(1, 2));
      expect(readFileSync(path).equals(prefix)).toBe(true);
      expect(wait.mock.calls.map((call) => call[3])).toEqual([5, 10, 20, 40]);
      expect(copiesAtWait).toEqual([0, 0, 0, 0]);
      emit(rest.slice(2) + "\n");
      expect(readRunnerDeviceCode(path)?.verificationUrl === LINK).toBe(true);
    });
  });

  it("stops without waiting or making another copy when cleanup fails", async () => {
    await replayLink((emit, path) => {
      emit(LINK_START);
      const prefix = readFileSync(path);
      const wait = vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
      sidecar.refuse = ["EBUSY"];
      sidecar.refuseCleanup = true;
      emit("auth");
      emit("?state=late\n");
      expect(sidecar.refuseCleanup).toBe(false);
      expect(wait).not.toHaveBeenCalled();
      expect(sidecar.writes.map((w) => w.refused)).toEqual([null, "EBUSY"]);
      expect(readFileSync(path).equals(prefix)).toBe(true);
      expect(temporaryCopies(path)).toHaveLength(1);
      rmSync(sidecar.writes.at(-1)!.tmp);
    });
  });

  it("recovers from a transient refusal to read the prefix before replacement", async () => {
    await replayLink((emit, path) => {
      emit(LINK_START);
      sidecar.refuseRead = true;
      emit(LINK.slice(LINK_START.length) + "\n");
      expect(sidecar.refuseRead).toBe(false);
      expect(readRunnerDeviceCode(path)?.verificationUrl === LINK).toBe(true);
    });
  });

  it("recognizes its own bytes even when the partial hostname cannot be parsed yet", async () => {
    await replayLink((emit, path) => {
      const start = "https://login.example%";
      const rest = "2Einvalid/oauth";
      emit(start);
      expect(readRunnerDeviceCode(path) === null).toBe(true);
      emit(rest + "\n");
      expect(readRunnerDeviceCode(path)?.verificationUrl === start + rest).toBe(true);
    });
  });

  it("stops disclosing after Cancel removes the prefix, even on later chunks", async () => {
    await replayLink((emit, path) => {
      emit(LINK_START);
      const prefix = readFileSync(path);
      rmSync(path);
      emit("auth");
      expect(existsSync(path)).toBe(false);
      writeFileSync(path, prefix, { mode: 0o600 });
      emit("?state=late\n");
      expect(sidecar.writes).toHaveLength(1);
    });
  });

  it.each(["removed", "jobId", "executionId", "verificationUrl", "disclosedAt"])(
    "rechecks the prefix after a refusal (%s)",
    async (change) => {
      await replayLink((emit, path) => {
        emit(LINK_START);
        sidecar.refuse = ["EBUSY"];
        let next = "another-id";
        if (change === "verificationUrl") next = LINK_START + "another";
        if (change === "disclosedAt") next = "2020-01-01T00:00:00.000Z";
        sidecar.onRefusal = () => {
          if (change === "removed") return rmSync(path);
          const prior = readRunnerDeviceCode(path);
          writeFileSync(path, JSON.stringify({ ...prior, [change]: next }, null, 2) + "\n");
        };
        emit(LINK.slice(LINK_START.length) + "\n");
        expect(sidecar.writes.map((w) => w.refused)).toEqual([null, "EBUSY"]);
        if (change === "removed") expect(existsSync(path)).toBe(false);
        else expect(JSON.parse(readFileSync(path, "utf8"))[change] === next).toBe(true);
      });
    },
  );

  it("ends the link at a real line break", async () => {
    await replayLink((emit, path) => {
      emit(LINK_START + "\r\n");
      emit(LINK.slice(LINK_START.length) + "\n");
      expect(readRunnerDeviceCode(path)?.verificationUrl === LINK_START).toBe(true);
    });
  });

  it("publishes the whole link after a reader holds the first replacement attempt", async () => {
    const prepared = prepareManifest();
    const gate = join(root, "reader-holds-the-file");
    await signIn(prepared, fakeInteractiveConpty(gate), async () => {
      await publishes(prepared, LINK_START);
      sidecar.reader = openSync(prepared.deviceCodePath, "r");
      writeFileSync(gate, "");
      await publishes(prepared, LINK);
      expect(sidecar.reader).toBeUndefined();
    });
  });

  it("publishes a link wider than a console line through a real terminal", async (ctx) => {
    const link = `${LINK_START}auth?state=${"0123456789abcdef".repeat(26)}&end=fixture`;
    // No braces or backslashes: the macOS terminal helper refuses them in an argument.
    const vendor = [
      `process.stdout.write("Sign in at ${link.slice(0, 200)}");`,
      `setTimeout(() => console.log("${link.slice(200)}"), 40);`,
      `require("node:readline").createInterface(process.stdin).once("line", line => process.exit(line === "${CODE}" ? 0 : 9));`,
      `setTimeout(() => process.exit(3), 20000);`,
    ].join(" ");
    const args = ["-e", vendor];
    const terminal = await resolvePtyWrappedCommand(process.execPath, args);
    if (terminal.status === "unavailable" && !(process.platform === "win32" && process.env.CI)) {
      return ctx.skip("No local PTY helper installed (expect, util-linux script or ConPTY helper)");
    }
    expect(terminal.status).toBe("ready");
    const prepared = prepareManifest(args);
    expect(await signIn(prepared, terminal, (output) => publishes(prepared, link, output))).toBe(0);
  });
});

function temporaryCopies(path: string): string[] {
  return readdirSync(dirname(path)).filter((file) => file.endsWith(".tmp"));
}

/** Deliver exact chunks through the worker's actual stream listeners, with no vendor process. */
async function replayLink(play: (emit: (text: string) => void, path: string) => void) {
  const prepared = prepareManifest();
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const worker = runWorker(prepared.manifestPath, async () => readyNodeCommand(""), {
    spawnProcess: (() => {
      started();
      return child;
    }) as unknown as typeof spawn,
  });
  await Promise.race([ready, worker]);
  try {
    child.stderr.write(`${CONPTY_HELPER_PROTOCOL}\tstarted\t4321\n`);
    play((chunk) => child.stdout.write(chunk), prepared.deviceCodePath);
    expect(temporaryCopies(prepared.deviceCodePath)).toEqual([]);
  } finally {
    child.emit("close", 0, null);
    await worker;
  }
  expect(await worker).toBe(0);
}

/** What the fake vendor prints as its sign-in link, first half first, and the code it expects. */
const LINK_START = "https://login.example.invalid/oauth2/";
const LINK = `${LINK_START}auth?state=conpty-secret`;
const CODE = "one-shot-conpty-code-77";

/** One sign-in. `whileWaiting` looks at it before the code is pasted; the code then lets the
 * vendor go even if that look failed. */
async function signIn(
  prepared: ReturnType<typeof prepareManifest>,
  terminal: TerminalTransportResolution,
  whileWaiting: (output: () => string) => Promise<void>,
): Promise<number> {
  // Keep even synthetic URLs and echoed input out of test output.
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const worker = runWorker(prepared.manifestPath, async () => terminal);
  try {
    await whileWaiting(() => output.mock.calls.map(([chunk]) => String(chunk)).join(""));
  } finally {
    atomicPrivateJson(prepared.inputPath, {
      version: SETUP_LOGIN_PROTOCOL_VERSION,
      jobId: prepared.jobId,
      executionId: prepared.executionId,
      value: CODE,
      submittedAt: new Date().toISOString(),
    });
    await worker;
  }
  return worker;
}

async function publishes(
  { deviceCodePath, resultPath }: ReturnType<typeof prepareManifest>,
  url: string,
  output?: () => string,
): Promise<void> {
  await vi.waitFor(() => {
    const actual = readRunnerDeviceCode(deviceCodePath)?.verificationUrl;
    const plain = stripLoginControls(output?.() ?? "");
    const start = plain.indexOf(LINK_START);
    const facts = {
      length: actual?.length,
      expectedLength: url.length,
      firstLineBreak: start < 0 ? undefined : plain.slice(start).indexOf("\n"),
      endingObserved: output && plain.includes("&end=fixture"),
      writes: sidecar.writes.length,
      refusal: sidecar.writes.at(-1)?.refused,
      exit: readRunnerResult(resultPath)?.exitCode,
    };
    expect(actual === url, JSON.stringify(facts)).toBe(true);
  }, 8_000);
}

function prepareManifest(args = ["-e", "process.exit(0)"]): {
  manifestPath: string;
  resultPath: string;
  deviceCodePath: string;
  inputPath: string;
  jobId: string;
  executionId: string;
} {
  const jobDir = join(root, "job");
  const profileDir = join(root, "profile");
  mkdirSync(jobDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  const executable = captureExecutableEvidence(process.execPath);
  const jobId = "setup-conpty";
  const executionId = "execution-conpty-1";
  const manifestPath = join(jobDir, "runner-manifest.json");
  const resultPath = join(jobDir, "runner-result.json");
  const deviceCodePath = join(jobDir, "runner-devicecode.json");
  const inputPath = join(jobDir, "runner-input.json");
  const manifest = sealLoginManifest({
    version: SETUP_LOGIN_PROTOCOL_VERSION,
    jobId,
    executionId,
    harness: "agy",
    jobDir,
    binary: process.execPath,
    args,
    cwd: jobDir,
    loginMode: "url_disclosure_with_input",
    ptyStdin: true,
    profileConfigDir: profileDir,
    deviceCodePath,
    inputPath,
    statePath: join(jobDir, "runner-state.json"),
    resultPath,
    permitPath: join(jobDir, "runner-permit.json"),
    permitDeadlineAt: new Date(Date.now() + 5_000).toISOString(),
    executable,
    commandDigest: commandDigest(executable, args),
  });
  atomicPrivateJson(manifestPath, manifest);
  atomicPrivateJson(manifest.permitPath, {
    version: SETUP_LOGIN_PROTOCOL_VERSION,
    jobId,
    executionId,
    issuedAt: new Date().toISOString(),
    commandDigest: manifest.commandDigest,
    manifestDigest: manifest.manifestDigest,
  });
  return { manifestPath, resultPath, deviceCodePath, inputPath, jobId, executionId };
}

async function runWorker(
  manifestPath: string,
  resolvePtyCommand: typeof resolvePtyWrappedCommand,
  options: { spawnProcess?: typeof spawn } = {},
): Promise<number> {
  const previous = process.env.CLAUDEXOR_CONFIG_DIR;
  process.env.CLAUDEXOR_CONFIG_DIR = root;
  try {
    return await runSetupLoginWorker(manifestPath, {
      ...options,
      resolvePtyCommand,
      processGroupService: fakeProcessGroups(),
      selfPid: 4242,
      prepareAgyProfileKeychain: () => undefined,
    });
  } finally {
    if (previous === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = previous;
  }
}

function fakeProcessGroups(pid = 4242): ProcessGroupService {
  const leader = {
    status: "known" as const,
    pid,
    platform: "darwin" as const,
    source: "proc_pidinfo" as const,
    startToken: "darwin:1710000000:000001",
    processGroupId: pid,
  };
  const identity: ProcessIdentityReader = {
    read: (requested) =>
      requested === pid ? leader : { status: "missing", pid: requested, platform: "darwin" },
    self: () => leader,
  };
  return new ProcessGroupService({
    platform: "darwin",
    identity,
    probeProcessGroup: () => undefined,
    signalProcessGroup: () => undefined,
  });
}

function fakeConpty(control: string, exitCode: number): TerminalTransportResolution {
  const source = `process.stderr.write(${JSON.stringify(control)}); process.exit(${exitCode});`;
  return readyNodeCommand(source);
}

/** Prints the first half of its link, the rest once `gate` exists, and then only waits. */
function fakeInteractiveConpty(gate: string): TerminalTransportResolution {
  const source = [
    `process.stderr.write(${JSON.stringify(`${CONPTY_HELPER_PROTOCOL}\tstarted\t4321\n`)});`,
    `process.stdout.write("Sign in at ${LINK_START}");`,
    `const rest = setInterval(() => {`,
    `  if (!require("node:fs").existsSync(${JSON.stringify(gate)})) return;`,
    `  clearInterval(rest);`,
    `  process.stdout.write("${LINK.slice(LINK_START.length)}\\r\\n");`,
    `}, 10);`,
    `let input = "";`,
    `process.stdin.setEncoding("utf8");`,
    `process.stdin.on("data", chunk => {`,
    `  input += chunk;`,
    `  const enter = input.indexOf("\\u001b[13;28;13;1;0;1_");`,
    `  if (enter < 0) return;`,
    `  const code = [...input.slice(0, enter).matchAll(/\\u001b\\[231;0;([0-9]+);1;0;1_/g)]`,
    `    .map(match => String.fromCharCode(Number(match[1])))`,
    `    .join("");`,
    `  process.stdout.write("\\u001b[31mCODE:" + code + "\\u001b[0m\\r\\n");`,
    `  setTimeout(() => process.exit(code === "${CODE}" ? 7 : 9),10);`,
    `});`,
    `setTimeout(() => process.exit(3), 5000);`,
  ].join("\n");
  return readyNodeCommand(source);
}

function readyNodeCommand(source: string): TerminalTransportResolution {
  return {
    status: "ready",
    backend: "windows_conpty",
    command: { binary: process.execPath, args: ["-e", source] },
    helperControlStderr: true,
  };
}
