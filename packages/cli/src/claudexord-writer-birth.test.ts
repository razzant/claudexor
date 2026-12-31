import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  compareProcessBirth,
  executeWin32ProcessTimes,
  ProcessIdentityService,
  type KnownProcessIdentity,
} from "@claudexor/core";
import {
  canonicalDefaultSocketPath,
  DaemonClient,
  inspectDaemonWriterLease,
  inspectRawDaemonWriterLease,
  isWindowsPipePath,
  readRootAuthority,
  readToken,
  ROOT_AUTHORITY_MARKER_FILE,
  writerLeaseAnchorPath,
  writerLeasePath,
  writerLeaseTombstonePath,
  type DaemonLeaseOwner,
} from "@claudexor/daemon";
import { CLAUDEXOR_VERSION } from "@claudexor/util";
import { afterAll, expect, it } from "vitest";
import { CONTROL_PROTOCOL_MAJOR, controlApiAddress, controlApiFetch } from "./live.js";

const DAEMON = resolve(import.meta.dirname, "../dist/claudexord.js");
const CLI = resolve(import.meta.dirname, "../dist/cli.js");
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const LEGACY_V6_HOLDER = resolve(
  import.meta.dirname,
  "../../daemon/src/test-support/fixtures/legacy-v6.12.1/holder.ts",
);
const BUILD_SHA = "5".repeat(40);
const OS_FACTS = ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT"];

const timings: Record<string, number> = {};
// Observations for the lane's log, never a gate: hosted load decides these numbers. Written
// directly so that no reporter's handling of passing tests' console output can drop them.
afterAll(() => {
  process.stdout.write(`writer-birth timings (ms): ${JSON.stringify(timings)}\n`);
});

interface Finished {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  ms: number;
}

interface Owned {
  child: ChildProcess;
  label: string;
  finished: Promise<Finished>;
  diagnostics(): string;
}

/** Exact bytes of every file at or below `path`. A failed read is named, never thrown. */
function filesBelow(path: string): string[] {
  try {
    if (!statSync(path).isDirectory()) return [`--- ${path}\n${readFileSync(path, "utf8")}`];
    const names = readdirSync(path).sort();
    if (names.length === 0) return [`--- ${path} (empty directory)`];
    return names.flatMap((name) => filesBelow(join(path, name)));
  } catch (error) {
    return [`--- ${path} (${(error as NodeJS.ErrnoException).code ?? String(error)})`];
  }
}

function observeChild(child: ChildProcess, label: string, startedAt: number): Owned {
  let stdout = "";
  let stderr = "";
  let childError: string | undefined;
  child.stdout?.setEncoding("utf8").on("data", (part: string) => {
    stdout = (stdout + part).slice(-65_536);
  });
  child.stderr?.setEncoding("utf8").on("data", (part: string) => {
    stderr = (stderr + part).slice(-16_384);
  });
  child.on("error", (error) => {
    childError = error.message.slice(-2048);
  });
  let closed: Finished | undefined;
  const finished = new Promise<Finished>((done) => {
    child.once("close", (code, signal) => {
      closed = { code, signal, stdout, stderr, ms: Math.round(performance.now() - startedAt) };
      done(closed);
    });
  });
  const diagnostics = () => {
    const { code, signal } = closed ?? { code: child.exitCode, signal: child.signalCode };
    return [
      `${label} pid=${child.pid} code=${code} signal=${signal} closeObserved=${!!closed}`,
      ...(childError ? [`child process error: ${childError}`] : []),
      `stdout tail: ${stdout}`,
      `stderr tail: ${stderr}`,
    ].join("\n");
  };
  return { child, label, finished, diagnostics };
}

function nextChildMessage<T>(child: ChildProcess, label: string, timeoutMs = 30_000): Promise<T> {
  return new Promise<T>((done, fail) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      fail(new Error(`${label} already exited (${child.exitCode}/${child.signalCode})`));
      return;
    }
    const settle = (fn: () => void) => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
      fn();
    };
    const onMessage = (msg: unknown) => settle(() => done(msg as T));
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      settle(() => fail(new Error(`${label} exited before IPC message (${code}/${signal})`)));
    const onError = (error: Error) => settle(() => fail(error));
    const timer = setTimeout(
      () => settle(() => fail(new Error(`${label} IPC message timed out after ${timeoutMs}ms`))),
      timeoutMs,
    );
    child.on("message", onMessage);
    child.on("exit", onExit);
    child.on("error", onError);
  });
}

function waitForClose(owned: Owned, ms: number): Promise<Finished> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new Error(`close exceeded ${ms}ms\n${owned.diagnostics()}`)), ms);
  });
  return Promise.race([owned.finished, expired]).finally(() => clearTimeout(timer));
}

/** Private root, credential-free environment and exact custody of every child. */
function createFixture() {
  // The default daemon socket must also fit beneath a long private TMPDIR on macOS.
  const root = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), "wb-")));
  const [home, config, temp] = ["h", "c", "t"].map((name) => join(root, name)) as [
    string,
    string,
    string,
  ];
  for (const dir of [home, config, temp]) mkdirSync(dir, { mode: 0o700 });
  // The test's own lease and Control reads address this root; vitest.setup restores it.
  process.env.CLAUDEXOR_CONFIG_DIR = config;
  const anchor = writerLeaseAnchorPath(canonicalDefaultSocketPath());
  const systemRoot = process.env.SystemRoot;
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      OS_FACTS.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])),
    ),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    PATH: [
      dirname(process.execPath),
      ...(systemRoot ? [join(systemRoot, "System32")] : ["/usr/bin", "/bin"]),
    ].join(delimiter),
    CLAUDEXOR_CONFIG_DIR: config,
    CLAUDEXOR_CONTROL_PORT: "0",
    CLAUDEXOR_BUILD_SHA: BUILD_SHA,
  };
  const owned: Owned[] = [];
  let detachedMayRun = false;
  let detachedBirth: KnownProcessIdentity | undefined;
  const identity = new ProcessIdentityService({ runWin32Reader: executeWin32ProcessTimes });
  const noteDetachedLaunch = () => {
    detachedMayRun = true;
  };
  const readDetachedBirth = () => {
    const lease = inspectRawDaemonWriterLease(canonicalDefaultSocketPath());
    return lease.status === "owned" ? lease.owner.identity : undefined;
  };
  const noteDetachedServing = (expectedPid?: unknown) => {
    detachedBirth = readDetachedBirth();
    expect(detachedBirth, "serving detached daemon must publish its birth identity").toBeDefined();
    if (expectedPid !== undefined) expect(detachedBirth?.pid).toBe(expectedPid);
  };
  const noteDetachedStopped = async () => {
    // A Stop receipt can precede process exit. The detached daemon inherits
    // the fixture's cwd, which Windows can refuse to remove while it is in use.
    const owner = detachedBirth;
    if (!owner) {
      throw new Error(`no birth identity for possibly launched detached daemon; kept ${root}`);
    }
    const deadline = Date.now() + 20_000;
    for (;;) {
      const current = identity.read(owner.pid);
      if (current.status === "missing" || compareProcessBirth(owner, current) === "different") {
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `detached daemon pid ${owner.pid} did not prove exit; kept ${root}: ${JSON.stringify(current)}`,
        );
      }
      await delay(150);
    }
    detachedMayRun = false;
    detachedBirth = undefined;
  };
  const track = (child: ChildProcess, label: string, startedAt: number) => {
    const entry = observeChild(child, label, startedAt);
    owned.push(entry);
    return entry;
  };
  const launch = (label: string, args: readonly string[]): Owned => {
    const startedAt = performance.now();
    const child = spawn(process.execPath, args, {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return track(child, label, startedAt);
  };
  const finish = (label: string, args: readonly string[]): Promise<Finished> =>
    waitForClose(launch(label, args), 120_000);

  /** An unrelated process the test owns; its answer proves that it kept running. */
  const startWitness = () => {
    const startedAt = performance.now();
    const child = spawn(
      process.execPath,
      ["-e", "process.on('message', (m) => process.send(m)); setInterval(() => {}, 1000);"],
      { cwd: root, env, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true },
    );
    track(child, "witness", startedAt);
    const answers = () =>
      new Promise<void>((done, fail) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          fail(new Error(`witness exited (${child.exitCode}/${child.signalCode})`));
          return;
        }
        const nonce = randomUUID();
        const settle = (error?: Error | null) => {
          clearTimeout(timer);
          child.off("message", onMessage);
          child.off("exit", onExit);
          if (error) fail(error);
          else done();
        };
        const onMessage = (message: unknown) => {
          if (message === nonce) settle();
        };
        const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
          settle(new Error(`witness exited (${code}/${signal})`));
        const timer = setTimeout(() => settle(new Error("the witness stopped answering")), 30_000);
        child.on("message", onMessage);
        child.on("exit", onExit);
        child.send(nonce, (error) => {
          if (error) settle(error);
        });
      });
    return { pid: child.pid!, answers };
  };

  /** Taken before any cleanup: active, tombstone and backup owners, and the marker with its floor. */
  const diagnostics = () => {
    const log = join(config, "daemon", "claudexord.log");
    return [
      ...owned.map((entry) => entry.diagnostics()),
      ...filesBelow(anchor),
      filesBelow(log).join("\n").slice(-16_384),
    ].join("\n");
  };

  /** Closes direct children, stops any detached daemon gracefully via this private
   * config only, and preserves the root rather than removing under uncertainty. */
  const dispose = async (): Promise<string[]> => {
    const notes: string[] = [];
    const closeOwned = async ({ child, label, finished }: Owned) => {
      const closed = (ms: number) =>
        Promise.race([finished.then(() => true), delay(ms, false, { ref: false })]);
      if (await closed(0)) return;
      if (child.exitCode === null && child.signalCode === null) child.kill();
      if (await closed(10_000)) return;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      if (!(await closed(10_000))) notes.push(`${label} pid ${child.pid} did not close`);
    };
    for (const entry of owned) await closeOwned(entry);
    if (notes.length > 0) return [...notes, `kept ${root}`];

    const socket = canonicalDefaultSocketPath();
    if (detachedMayRun) {
      detachedBirth ??= readDetachedBirth();
      const token = readToken();
      // The CLI's operator Stop can escalate. Cleanup only requests a graceful
      // shutdown on the fixture's private socket, then waits for its own birth.
      let stopError: unknown;
      if (token && inspectDaemonWriterLease(socket).status !== "absent") {
        try {
          await new DaemonClient(socket, token).shutdown();
        } catch (error) {
          stopError = error;
        }
      }
      try {
        await noteDetachedStopped();
      } catch (error) {
        if (stopError) notes.push(`fixture shutdown RPC: ${String(stopError)}`);
        return [...notes, String(error)];
      }
    }
    if (inspectDaemonWriterLease(socket).status !== "absent") {
      return [`writer lease still present after cleanup; kept ${root}`];
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    return notes;
  };

  return {
    env,
    launch,
    finish,
    track,
    startWitness,
    noteDetachedLaunch,
    noteDetachedServing,
    noteDetachedStopped,
    diagnostics,
    dispose,
  };
}

async function disposeFixture(fixture: ReturnType<typeof createFixture>, failed: boolean) {
  if (failed) console.error(fixture.diagnostics());
  try {
    const notes = await fixture.dispose();
    if (notes.length) throw new Error(`fixture cleanup incomplete:\n${notes.join("\n")}`);
  } catch (error) {
    if (failed) console.error("fixture cleanup incomplete:", error);
    else {
      console.error(fixture.diagnostics());
      throw error;
    }
  }
}

interface Served {
  version: string;
  sha: string;
  storeId: string | undefined;
  ms: number;
}

/** The real authenticated handshake over the descriptor the daemon published. */
async function awaitServing(daemon: Owned): Promise<Served> {
  const startedAt = performance.now();
  const deadline = Date.now() + 90_000;
  const failure = async (reason: string) => {
    // exit precedes close; give buffered output a chance to arrive even if a pipe stays open.
    await Promise.race([daemon.finished, delay(1_000, undefined, { ref: false })]);
    return new Error(`${daemon.label} ${reason}\n${daemon.diagnostics()}`);
  };
  for (;;) {
    if (daemon.child.exitCode !== null || daemon.child.signalCode !== null) {
      throw await failure("exited before serving");
    }
    try {
      const response = await controlApiFetch(controlApiAddress(), "/v2/handshake", {
        method: "POST",
        headers: { "content-type": "application/json", "X-Claudexor-Store-Identity": "1" },
        body: JSON.stringify({
          protocolMajor: CONTROL_PROTOCOL_MAJOR,
          client: "writer-birth-qualification",
        }),
        signal: AbortSignal.timeout(5_000),
      });
      const answer = (await response.json()) as {
        servingMode?: string;
        engine?: { version: string; sha: string };
        storeId?: string;
      };
      if (response.ok && answer.servingMode === "normal" && answer.engine) {
        return {
          version: answer.engine.version,
          sha: answer.engine.sha,
          storeId: answer.storeId,
          ms: Math.round(performance.now() - startedAt),
        };
      }
    } catch {
      /* descriptor or listener not ready yet; the bounded loop owns the verdict */
    }
    if (Date.now() >= deadline) {
      throw await failure("never reached normal admission before the deadline");
    }
    await delay(100);
  }
}

it("reports the exit and both output tails when a child exits before serving", async () => {
  const fixture = createFixture();
  let failed = true;
  try {
    const child = fixture.launch("early exit fixture", [
      "-e",
      "process.stdout.write('out-marker'); process.stderr.write('err-marker'); process.exitCode = 23",
    ]);
    await expect(awaitServing(child)).rejects.toThrow(
      /exited before serving\n.*code=23 signal=null closeObserved=true\nstdout tail: out-marker\nstderr tail: err-marker/,
    );
    failed = false;
  } finally {
    await disposeFixture(fixture, failed);
  }
});

it("runs the built daemon's writer lease through its default endpoint and stop paths", async ({
  task,
}) => {
  for (const entry of [DAEMON, CLI]) {
    expect(existsSync(entry), `build the CLI before this qualification: ${entry}`).toBe(true);
  }
  const fixture = createFixture();
  let failed = true;
  try {
    const socket = canonicalDefaultSocketPath();
    if (process.platform === "win32") expect(isWindowsPipePath(socket)).toBe(true);
    const anchor = writerLeaseAnchorPath(socket);
    const reader = new ProcessIdentityService({ runWin32Reader: executeWin32ProcessTimes });

    const first = fixture.launch("first daemon", [DAEMON]);
    const served = await awaitServing(first);
    timings.start_to_normal = served.ms;
    expect(served).toMatchObject({ version: CLAUDEXOR_VERSION, sha: BUILD_SHA });
    expect(served.storeId).toBeTruthy();
    const health = await fixture.finish("status", [CLI, "daemon", "status", "--json"]);
    expect(health.code, health.stderr).toBe(0);
    expect(JSON.parse(health.stdout)).toMatchObject({ ok: true, servingMode: "normal" });

    const active = writerLeasePath(socket);
    expect(basename(active)).toBe("active.writer");
    const ownerPath = join(active, "owner.json");
    const ownerBytes = readFileSync(ownerPath, "utf8");
    const owner = JSON.parse(ownerBytes) as DaemonLeaseOwner;
    expect(owner.pid).toBe(first.child.pid);
    // The changed behavior. Soft, so the unchanged lifecycle below still runs when it is red.
    expect
      .soft(owner.identity)
      .toMatchObject(
        process.platform === "win32"
          ? { platform: "win32", source: "win32_process_times", pid: owner.pid }
          : { status: "known", pid: owner.pid },
      );
    expect.soft(inspectDaemonWriterLease(socket)).toMatchObject({
      status: "owned",
      capability: { status: "capable", reason: "identity_match" },
    });

    const markerPath = join(anchor, ROOT_AUTHORITY_MARKER_FILE);
    const marker = readFileSync(markerPath, "utf8");
    expect(readRootAuthority(anchor)).toMatchObject({
      status: "valid",
      record: { state: "served", floor: CLAUDEXOR_VERSION },
    });
    const expectAuthorityUnchanged = () => expect(readFileSync(markerPath, "utf8")).toBe(marker);

    const second = await fixture.finish("second daemon", [DAEMON]);
    timings.second_start_refused = second.ms;
    expect(second.code).toBe(1);
    expect(second.stderr).toContain(`another claudexor daemon owns ${active}`);
    expect(readFileSync(ownerPath, "utf8")).toBe(ownerBytes);
    expectAuthorityUnchanged();
    await awaitServing(first);

    // Exact replacement stop, retrying only refusals the daemon itself calls retryable.
    const stopDeadline = Date.now() + 30_000;
    for (;;) {
      const stop = await fixture.finish("replacement stop", [
        DAEMON,
        "--stop",
        served.version,
        served.sha,
      ]);
      const answer = JSON.parse(stop.stdout) as {
        stopped?: boolean;
        retryable?: boolean;
        outcome?: string;
      };
      timings.replacement_stop = stop.ms;
      if (stop.code === 0 && answer.stopped) {
        expect(answer.outcome).toBe("exited");
        break;
      }
      if (!answer.retryable || Date.now() >= stopDeadline) {
        throw new Error(`replacement stop failed: ${stop.stdout}\n${stop.stderr}`);
      }
      await delay(500);
    }
    expect(await waitForClose(first, 30_000)).toMatchObject({
      code: 0,
      signal: null,
    });
    expect(inspectDaemonWriterLease(socket)).toMatchObject({ status: "absent" });
    expectAuthorityUnchanged();

    const witness = fixture.startWitness();
    await witness.answers();
    const readStartedAt = performance.now();
    const birth = reader.read(witness.pid);
    timings.birth_read = Math.round(performance.now() - readStartedAt);
    if (birth.status !== "known") throw new Error(`no witness birth: ${JSON.stringify(birth)}`);
    const expectWitnessUntouched = async (known: KnownProcessIdentity) => {
      await witness.answers();
      expect(reader.read(witness.pid)).toEqual(known);
    };
    const seed = (seeded: DaemonLeaseOwner): string => {
      const bytes = `${JSON.stringify(seeded)}\n`;
      mkdirSync(active, { mode: 0o700 });
      writeFileSync(ownerPath, bytes, { mode: 0o600, flag: "wx" });
      return bytes;
    };
    const stopOperator = async (daemon: Owned, label: string) => {
      const stop = await fixture.finish(label, [CLI, "daemon", "stop", "--json"]);
      timings[label] = stop.ms;
      expect(stop.code, stop.stderr).toBe(0);
      expect(JSON.parse(stop.stdout)).toMatchObject({ stopped: true, outcome: "exited" });
      expect(await waitForClose(daemon, 30_000)).toMatchObject({
        code: 0,
        signal: null,
      });
      expect(inspectDaemonWriterLease(socket)).toMatchObject({ status: "absent" });
      expectAuthorityUnchanged();
    };

    // A PID-only record of a live process holds, and a failed stop neither proves nor moves it.
    const legacy: DaemonLeaseOwner = { pid: witness.pid, token: "synthetic-pid-only" };
    const legacyBytes = seed(legacy);
    const anchorEntries = readdirSync(anchor).sort();
    const held = await fixture.finish("daemon over PID-only record", [DAEMON]);
    timings.pid_only_refused = held.ms;
    expect(held.code).toBe(1);
    expect(held.stderr).toContain(`another claudexor daemon owns ${active}`);
    const failedStop = await fixture.finish("stop with no daemon", [
      CLI,
      "daemon",
      "stop",
      "--json",
    ]);
    expect(failedStop).toMatchObject({ code: 1, signal: null });
    const refusal = JSON.parse(failedStop.stdout);
    expect(refusal).toMatchObject({ ok: false, exitCode: 1, code: "daemon_busy", retryable: true });
    expect(refusal.stopped).not.toBe(true);
    expect(readFileSync(ownerPath, "utf8")).toBe(legacyBytes);
    expect(readdirSync(anchor).sort()).toEqual(anchorEntries);
    expectAuthorityUnchanged();
    await expectWitnessUntouched(birth);

    // The documented manual step: after outside proof, one reversible rename of this generation.
    const backup = `${active}.operator-backup-qualification`;
    renameSync(active, backup);
    const recovered = fixture.launch("daemon after manual rename", [DAEMON]);
    const recoveredServed = await awaitServing(recovered);
    timings.start_after_manual_rename = recoveredServed.ms;
    expect(recoveredServed.storeId).toBe(served.storeId);
    expect(readFileSync(join(backup, "owner.json"), "utf8")).toBe(legacyBytes);
    expectAuthorityUnchanged();
    await expectWitnessUntouched(birth);
    await stopOperator(recovered, "operator_stop");
    expect(readFileSync(join(backup, "owner.json"), "utf8")).toBe(legacyBytes);

    // SYNTHETIC mismatch: a seeded digit on a process that really lives, not a recycled PID.
    const mismatched: DaemonLeaseOwner = {
      pid: witness.pid,
      token: "synthetic-mismatch",
      identity: {
        ...birth,
        startToken: birth.startToken.replace(/\d$/, (d) => String((Number(d) + 1) % 10)),
      },
    };
    const mismatchedBytes = seed(mismatched);
    const replacement = fixture.launch("daemon over mismatched birth", [DAEMON]);
    const replacementServed = await awaitServing(replacement);
    timings.start_over_mismatch = replacementServed.ms;
    expect(replacementServed.storeId).toBe(served.storeId);
    expect(
      readFileSync(join(writerLeaseTombstonePath(active, mismatched), "owner.json"), "utf8"),
    ).toBe(mismatchedBytes);
    const replaced = JSON.parse(readFileSync(ownerPath, "utf8")) as DaemonLeaseOwner;
    expect(replaced.pid).toBe(replacement.child.pid);
    expectAuthorityUnchanged();
    await expectWitnessUntouched(birth);
    await stopOperator(replacement, "operator_stop_after_replacement");
    await expectWitnessUntouched(birth);
    failed = false;
  } finally {
    // A failed soft check lets the lifecycle reach `failed = false`; the test is red all the same.
    failed ||= task.result?.state === "fail";
    await disposeFixture(fixture, failed);
  }
}, 300_000);

type StoreHandshake = { version: string; storeId: string | undefined };

/** Handshake the currently published Control API descriptor without a direct child handle. */
async function handshakePublishedStore(): Promise<StoreHandshake> {
  const response = await controlApiFetch(controlApiAddress(), "/v2/handshake", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Claudexor-Store-Identity": "1" },
    body: JSON.stringify({
      protocolMajor: CONTROL_PROTOCOL_MAJOR,
      client: "writer-birth-qualification",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const answer = (await response.json()) as {
    servingMode?: string;
    engine?: { version: string; sha: string };
    storeId?: string;
  };
  expect(response.ok).toBe(true);
  expect(answer.servingMode).toBe("normal");
  expect(answer.engine).toBeDefined();
  return { version: answer.engine!.version, storeId: answer.storeId };
}

// A malformed owner is deliberately ambiguous in the legacy protocol. Only
// a new generation and the kernel lock together allow unattended recovery.
it.runIf(process.platform === "win32")(
  "survives owner corruption, accepted Stop, daemon start, autostart, and 6.x transitions on the same store",
  async ({ task }) => {
    const fixture = createFixture();
    let failed = true;
    const spawnExtra = (label: string, args: readonly string[], ipc = false): Owned => {
      const startedAt = performance.now();
      const child = spawn(process.execPath, args, {
        cwd: REPO_ROOT,
        windowsHide: true,
        env: { ...fixture.env, CX_LEGACY_VERSION: CLAUDEXOR_VERSION },
        stdio: ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
      });
      return fixture.track(child, label, startedAt);
    };
    try {
      const socket = canonicalDefaultSocketPath();
      const witness = fixture.startWitness();
      await witness.answers();

      // 1. Live daemon with zeroed owner.json blocks a second writer, lets `daemon start`
      // attach to the live answering endpoint without launching, and shuts down cleanly
      // on accepted RPC `daemon stop` without signalling any PID.
      const first = fixture.launch("writer", [DAEMON]);
      const before = await awaitServing(first);
      expect(before.storeId).toBeTruthy();
      const active = writerLeasePath(socket);
      const file = join(active, "owner.json");
      const firstOwner = JSON.parse(readFileSync(file, "utf8")) as DaemonLeaseOwner;
      const damaged = Buffer.alloc(149);
      writeFileSync(file, damaged);

      const blockedDirect = await fixture.finish("contender direct", [DAEMON]);
      expect(blockedDirect.code).toBe(1);
      expect(blockedDirect.stderr).toContain(`another claudexor daemon owns ${active}`);

      const attachedCliStart = await fixture.finish("attach cli start", [
        CLI,
        "daemon",
        "start",
        "--json",
      ]);
      expect(attachedCliStart.code, attachedCliStart.stderr).toBe(0);
      expect(JSON.parse(attachedCliStart.stdout)).toMatchObject({
        ready: true,
        alreadyRunning: true,
        pid: null,
        servingMode: "normal",
      });
      expect(readFileSync(file)).toEqual(damaged);
      expect((await awaitServing(first)).storeId).toBe(before.storeId);
      await witness.answers();

      const stopCorrupt = await fixture.finish("stop corrupt live writer", [
        CLI,
        "daemon",
        "stop",
        "--json",
      ]);
      expect(stopCorrupt.code, stopCorrupt.stderr).toBe(0);
      expect(JSON.parse(stopCorrupt.stdout)).toMatchObject({
        ok: true,
        stopped: true,
        outcome: "exited",
      });
      expect((await waitForClose(first, 30_000)).code).toBe(0);
      await witness.answers();

      // Passive rotate-token stays fail-closed while the damaged generation awaits quarantine.
      const rotateBlocked = await fixture.finish("rotate-token over damaged slot", [
        CLI,
        "daemon",
        "rotate-token",
        "--json",
      ]);
      expect(rotateBlocked.code).toBe(1);
      expect(JSON.parse(rotateBlocked.stdout)).toMatchObject({
        ok: false,
        code: "daemon_busy",
      });

      // 2. Owned ChildProcess crashes with zeroed owner.json -> `claudexor daemon start`
      // recovers on the same storeId, then exits cleanly via graceful CLI `daemon stop`.
      const crashZero = fixture.launch("crash writer zeroed", [DAEMON]);
      expect((await awaitServing(crashZero)).storeId).toBe(before.storeId);
      const firstTombstone = join(writerLeaseTombstonePath(active, firstOwner), "owner.json");
      expect(readFileSync(firstTombstone)).toEqual(damaged);
      const crashZeroOwner = JSON.parse(readFileSync(file, "utf8")) as DaemonLeaseOwner;
      writeFileSync(file, damaged);
      expect(crashZero.child.kill("SIGKILL")).toBe(true);
      await waitForClose(crashZero, 30_000);

      fixture.noteDetachedLaunch();
      const cliStarted = await fixture.finish("daemon start after zeroed crash", [
        CLI,
        "daemon",
        "start",
        "--json",
      ]);
      expect(cliStarted.code, cliStarted.stderr).toBe(0);
      const cliStartedJson = JSON.parse(cliStarted.stdout) as Record<string, unknown>;
      expect(cliStartedJson).toMatchObject({
        ready: true,
        pid: expect.any(Number),
        servingMode: "normal",
      });
      expect(cliStartedJson.alreadyRunning).toBeUndefined();
      expect((await handshakePublishedStore()).storeId).toBe(before.storeId);
      fixture.noteDetachedServing(cliStartedJson.pid);
      expect(
        readFileSync(join(writerLeaseTombstonePath(active, crashZeroOwner), "owner.json")),
      ).toEqual(damaged);

      const blockedAfterStart = await fixture.finish("contender after cli start", [DAEMON]);
      expect(blockedAfterStart.code).toBe(1);
      await witness.answers();

      const stopStarted = await fixture.finish("stop cli started daemon", [
        CLI,
        "daemon",
        "stop",
        "--json",
      ]);
      expect(stopStarted.code, stopStarted.stderr).toBe(0);
      expect(inspectDaemonWriterLease(socket).status).toBe("absent");
      await fixture.noteDetachedStopped();

      // 3. New owned ChildProcess crashes with missing owner.json -> real CLI autostart
      // (`project list`) reopens the exact same storeId.
      const crashMissing = fixture.launch("crash writer missing", [DAEMON]);
      expect((await awaitServing(crashMissing)).storeId).toBe(before.storeId);
      const crashMissingOwner = JSON.parse(readFileSync(file, "utf8")) as DaemonLeaseOwner;
      rmSync(file);
      expect(crashMissing.child.kill("SIGKILL")).toBe(true);
      await waitForClose(crashMissing, 30_000);

      fixture.noteDetachedLaunch();
      const autostart = await fixture.finish("autostart after missing owner crash", [
        CLI,
        "project",
        "list",
        "--json",
      ]);
      expect(autostart.code, autostart.stderr).toBe(0);
      expect(JSON.parse(autostart.stdout)).toMatchObject({ projects: [] });
      expect((await handshakePublishedStore()).storeId).toBe(before.storeId);
      fixture.noteDetachedServing();
      expect(existsSync(writerLeaseTombstonePath(active, crashMissingOwner))).toBe(true);

      const blockedAfterAutostart = await fixture.finish("contender after autostart", [DAEMON]);
      expect(blockedAfterAutostart.code).toBe(1);
      await witness.answers();

      // 4. Bidirectional 6.x (`6.12.1` writer-lease + root-authority) <-> built daemon on the same storeId.
      const v6WhileBuiltLive = await waitForClose(
        spawnExtra("v6 claim while built live", ["--import", "tsx", LEGACY_V6_HOLDER, "claim"]),
        30_000,
      );
      expect(v6WhileBuiltLive.code).toBe(1);
      expect(JSON.parse(v6WhileBuiltLive.stdout)).toMatchObject({
        ok: false,
        code: "daemon_writer_busy",
      });

      const stopAutostart = await fixture.finish("stop autostarted daemon", [
        CLI,
        "daemon",
        "stop",
        "--json",
      ]);
      expect(stopAutostart.code, stopAutostart.stderr).toBe(0);
      expect(inspectDaemonWriterLease(socket).status).toBe("absent");
      await fixture.noteDetachedStopped();

      const v6Entry = spawnExtra(
        "v6 hold after clean stop",
        ["--import", "tsx", LEGACY_V6_HOLDER, "hold"],
        true,
      );
      const v6Acquired = await nextChildMessage<{
        ok: boolean;
        event: string;
        pid: number;
        owner: DaemonLeaseOwner;
      }>(v6Entry.child, v6Entry.label);
      expect(v6Acquired).toMatchObject({ ok: true, event: "acquired" });

      const blockedByLiveV6 = await fixture.finish("built daemon over live 6.x", [DAEMON]);
      expect(blockedByLiveV6.code).toBe(1);
      v6Entry.child.send("ping");
      expect(await nextChildMessage(v6Entry.child, v6Entry.label)).toMatchObject({
        ok: true,
        event: "pong",
        pid: v6Acquired.pid,
      });

      v6Entry.child.kill("SIGKILL");
      await waitForClose(v6Entry, 30_000);

      fixture.noteDetachedLaunch();
      const afterV6Crash = await fixture.finish("daemon start after 6.x crash", [
        CLI,
        "daemon",
        "start",
        "--json",
      ]);
      expect(afterV6Crash.code, afterV6Crash.stderr).toBe(0);
      const afterV6CrashJson = JSON.parse(afterV6Crash.stdout) as Record<string, unknown>;
      expect(afterV6CrashJson).toMatchObject({
        ready: true,
        pid: expect.any(Number),
        servingMode: "normal",
      });
      expect((await handshakePublishedStore()).storeId).toBe(before.storeId);
      fixture.noteDetachedServing(afterV6CrashJson.pid);
      expect(existsSync(writerLeaseTombstonePath(active, v6Acquired.owner))).toBe(true);
      await witness.answers();

      const finalStop = await fixture.finish("final stop", [CLI, "daemon", "stop", "--json"]);
      expect(finalStop.code, finalStop.stderr).toBe(0);
      expect(inspectDaemonWriterLease(socket).status).toBe("absent");
      await fixture.noteDetachedStopped();
      await witness.answers();
      failed = false;
    } finally {
      failed ||= task.result?.state === "fail";
      await disposeFixture(fixture, failed);
    }
  },
  300_000,
);
