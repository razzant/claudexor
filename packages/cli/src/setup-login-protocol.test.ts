import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProcessGroupService,
  inspectExecutable,
  resolveHarnessBinary,
  type KnownProcessIdentity,
  type ProcessIdentityReader,
} from "@claudexor/core";
import { defaultNativeCodexHome } from "@claudexor/harness-codex";
import { runSetupLogin, runSetupLoginWorker } from "./setup-login-runner.js";
import { waitForSetupLoginPermit } from "./setup-login-permit.js";
import {
  SETUP_LOGIN_PROTOCOL_VERSION,
  atomicPrivateJson,
  captureExecutableEvidence,
  commandDigest,
  readLoginManifest,
  readRunnerDeviceCode,
  readRunnerResult,
  readRunnerState,
  sealLoginManifest,
  type SetupLoginManifest,
} from "./setup-login-protocol.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "setup protocol with spaces ")));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function knownLeader(pid: number): KnownProcessIdentity {
  return {
    status: "known",
    pid,
    platform: "darwin",
    source: "proc_pidinfo",
    startToken: "darwin:1710000000:000001",
    processGroupId: pid,
  };
}

function processGroups(pid = 4242): ProcessGroupService {
  const leader = knownLeader(pid);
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

function prepare(
  script: string,
  overrides: Partial<
    Omit<SetupLoginManifest, "manifestDigest" | "executable" | "commandDigest">
  > = {},
  name = "setup-protocol",
) {
  const jobDir = join(root, name);
  mkdirSync(jobDir, { mode: 0o700 });
  const binary = join(jobDir, "codex");
  writeFileSync(binary, script, { mode: 0o700 });
  chmodSync(binary, 0o700);
  const executable = captureExecutableEvidence(binary);
  const args = overrides.args ?? ["login"];
  const spec = sealLoginManifest({
    version: SETUP_LOGIN_PROTOCOL_VERSION,
    jobId: "setup-protocol",
    executionId: "execution-1",
    harness: "codex",
    jobDir,
    binary,
    args,
    cwd: jobDir,
    statePath: join(jobDir, "runner-state.json"),
    resultPath: join(jobDir, "runner-result.json"),
    permitPath: join(jobDir, "runner-permit.json"),
    permitDeadlineAt: new Date(Date.now() + 5_000).toISOString(),
    executable,
    commandDigest: commandDigest(executable, args),
    ...overrides,
  });
  const manifestPath = join(jobDir, "runner-manifest.json");
  atomicPrivateJson(manifestPath, spec);
  return { jobDir, manifestPath, spec };
}

function issuePermit(spec: SetupLoginManifest, issuedAt = new Date().toISOString()): void {
  atomicPrivateJson(spec.permitPath, {
    version: SETUP_LOGIN_PROTOCOL_VERSION,
    jobId: spec.jobId,
    executionId: spec.executionId,
    issuedAt,
    commandDigest: spec.commandDigest,
    manifestDigest: spec.manifestDigest,
  });
}

describe("setup-login sidecar protocol v2", () => {
  it("preserves a sealed Node entrypoint, interpreter, help prefix and exact argv", async () => {
    const script = `const fs = require('node:fs');
if (process.argv.includes('--help')) console.log('--device-auth');
else fs.writeFileSync('observed.json', JSON.stringify({ args: process.argv.slice(2), marker: process.env.LAUNCH_MARKER }));`;
    const { manifestPath, spec } = prepare(script, {
      args: ["login", "--device-auth", 'with spaces and "quotes"', ""],
      interpreter: {
        binary: process.execPath,
        args: ["--no-warnings"],
        env: { LAUNCH_MARKER: "sealed" },
      },
    });
    expect(readLoginManifest(manifestPath).interpreter).toEqual(spec.interpreter);
    expect(spec.executable.realpath).toBe(spec.binary);
    expect(spec.executable.realpath).not.toBe(process.execPath);
    issuePermit(spec);
    const spawned: Array<{ args: readonly string[]; options: SpawnOptions }> = [];
    expect(
      await runSetupLoginWorker(manifestPath, {
        processGroupService: processGroups(),
        selfPid: 4242,
        spawnProcess: ((command: string, args: readonly string[], options: SpawnOptions) => {
          spawned.push({ args, options });
          return spawn(command, args, options);
        }) as never,
      }),
    ).toBe(0);
    expect(JSON.parse(readFileSync(join(spec.cwd, "observed.json"), "utf8"))).toEqual({
      args: spec.args,
      marker: "sealed",
    });
    // The captured help probe has no console window; the Terminal sign-in it
    // precedes keeps its own terminal policy.
    expect(spawned.map((call) => call.args)).toEqual([
      ["--no-warnings", spec.binary, "login", "--help"],
      ["--no-warnings", spec.binary, ...spec.args],
    ]);
    expect(spawned[0]?.options).toMatchObject({
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    expect(spawned[1]?.options.windowsHide).toBeUndefined();
  });

  it("hides the no-Terminal sign-in child that the console-less worker starts", async () => {
    const { manifestPath, spec } = prepare("process.exit(0);\n", {
      loginMode: "url_disclosure",
      deviceCodePath: join(root, "setup-protocol", "runner-devicecode.json"),
      interpreter: { binary: process.execPath, args: [] },
    });
    issuePermit(spec);
    const spawned: SpawnOptions[] = [];
    expect(
      await runSetupLoginWorker(manifestPath, {
        processGroupService: processGroups(),
        selfPid: 4242,
        spawnProcess: ((command: string, args: readonly string[], options: SpawnOptions) => {
          spawned.push(options);
          return spawn(command, args, options);
        }) as never,
      }),
    ).toBe(0);
    // Without the flag Windows gives this child a visible console of its own;
    // the Terminal sign-in above keeps the window it exists to show.
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      detached: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  });

  it("still refuses changed script bytes when the sealed interpreter is unchanged", async () => {
    const { manifestPath, spec } = prepare("process.exit(0);\n", {
      interpreter: { binary: process.execPath, args: [] },
    });
    issuePermit(spec);
    writeFileSync(spec.binary, "process.exit(17);\n");
    let spawned = false;
    expect(
      await runSetupLoginWorker(manifestPath, {
        processGroupService: processGroups(),
        selfPid: 4242,
        spawnProcess: (() => {
          spawned = true;
          throw new Error("unexpected spawn");
        }) as never,
      }),
    ).toBe(1);
    expect(spawned).toBe(false);
  });

  it("passes the complete safe bootstrap environment to the detached worker", async () => {
    const { manifestPath } = prepare("#!/bin/sh\nexit 0\n");
    const safeEnvironment = {
      CLAUDEXOR_CODEX_NATIVE_HOME: join(root, "disposable-codex-home"),
      CODEX_CA_CERTIFICATE: join(root, "codex ca.pem"),
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      LC_CTYPE: "en_US.UTF-8",
      NO_COLOR: "1",
      SHELL: "/bin/zsh",
      all_proxy: "socks5://proxy.test:1080",
    };
    const secrets = {
      OPENAI_API_KEY: "provider-secret",
      OPENAI_BASE_URL: "https://fixture.invalid",
      ANTHROPIC_API_KEY: "provider-secret",
      GOOGLE_API_KEY: "provider-secret",
      CLAUDEXOR_DAEMON_TOKEN: "control-secret",
    };
    const changed = { ...safeEnvironment, ...secrets };
    const previous = new Map(Object.keys(changed).map((key) => [key, process.env[key]] as const));
    Object.assign(process.env, changed);
    let workerEnvironment: NodeJS.ProcessEnv | undefined;
    let workerCommand: string | undefined;
    let workerArgs: readonly string[] | undefined;
    let workerOptions: SpawnOptions | undefined;
    const child = new EventEmitter() as ChildProcess;
    try {
      const result = runSetupLogin(manifestPath, {
        runnerPath: "/runtime/setup-login-runner.js",
        spawnProcess: ((command: string, args: readonly string[], options: SpawnOptions) => {
          workerCommand = command;
          workerArgs = args;
          workerOptions = options;
          workerEnvironment = options.env;
          // waitForExit settles on `close` now (wave-1: `exit` can race the
          // final piped chunks) — a real child emits both, so the fake must too.
          queueMicrotask(() => {
            child.emit("exit", 0, null);
            child.emit("close", 0, null);
          });
          return child;
        }) as never,
      });
      await expect(result).resolves.toBe(0);
      expect(workerCommand).toBe(process.execPath);
      expect(workerArgs).toEqual([
        "/runtime/setup-login-runner.js",
        "--worker",
        resolve(manifestPath),
      ]);
      expect(workerOptions).toMatchObject({
        cwd: join(root, "setup-protocol"),
        windowsHide: true,
        detached: true,
        stdio: "inherit",
      });
      expect(workerEnvironment).toMatchObject(safeEnvironment);
      for (const key of Object.keys(secrets)) {
        expect(workerEnvironment).not.toHaveProperty(key);
      }
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("spawns the exact absolute argv with provider credentials scrubbed", async () => {
    const script = [
      "#!/bin/sh",
      'printf \'%s\\n\' "$0" "$#" "$@" > argv.txt',
      'printf \'%s|%s|%s|%s\' "$OPENAI_API_KEY" "$ANTHROPIC_API_KEY" "$OPENAI_BASE_URL" "$CODEX_HOME" > env.txt',
      "exit 0",
      "",
    ].join("\n");
    const { jobDir, manifestPath, spec } = prepare(script);
    const issuedAt = new Date().toISOString();
    issuePermit(spec, issuedAt);
    const old = [
      process.env.OPENAI_API_KEY,
      process.env.ANTHROPIC_API_KEY,
      process.env.OPENAI_BASE_URL,
    ];
    process.env.OPENAI_API_KEY = "secret-openai";
    process.env.ANTHROPIC_API_KEY = "secret-anthropic";
    process.env.OPENAI_BASE_URL = "https://override.invalid";
    try {
      expect(
        await runSetupLoginWorker(manifestPath, {
          processGroupService: processGroups(),
          selfPid: 4242,
        }),
      ).toBe(0);
      expect(readFileSync(join(jobDir, "argv.txt"), "utf8")).toBe(`${spec.binary}\n1\nlogin\n`);
      expect(readRunnerState(spec.statePath)).toMatchObject({
        version: 2,
        jobId: spec.jobId,
        executionId: spec.executionId,
        stage: "running",
        commandDigest: spec.commandDigest,
        manifestDigest: spec.manifestDigest,
      });
      expect(readRunnerResult(spec.resultPath)).toMatchObject({
        version: 2,
        jobId: spec.jobId,
        executionId: spec.executionId,
        commandStarted: true,
        permitIssuedAt: issuedAt,
        commandDigest: spec.commandDigest,
        manifestDigest: spec.manifestDigest,
        exitCode: 0,
        signal: null,
      });
      expect(readFileSync(join(jobDir, "env.txt"), "utf8")).toBe("|||" + defaultNativeCodexHome());
    } finally {
      ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_BASE_URL"].forEach((key, index) => {
        if (old[index] === undefined) delete process.env[key];
        else process.env[key] = old[index];
      });
    }
  });

  it.each([
    { script: "sleep 0.01\nexit 7", exitCode: 7, signal: null },
    { script: "sleep 0.01\nkill -TERM $$", exitCode: null, signal: "SIGTERM" },
  ])("persists non-success exit evidence %#", async ({ script, exitCode, signal }) => {
    const { manifestPath, spec } = prepare("#!/bin/sh\n" + script + "\n");
    issuePermit(spec);
    expect(
      await runSetupLoginWorker(manifestPath, {
        processGroupService: processGroups(),
        selfPid: 4242,
      }),
    ).toBe(1);
    expect(readRunnerResult(spec.resultPath)).toMatchObject({
      commandStarted: true,
      permitIssuedAt: expect.any(String),
      exitCode,
      signal,
    });
  });

  it.each(["expired", "foreign execution", "different command"] as const)(
    "never starts without a matching durable permit (%s)",
    async (reason) => {
      let spawned = 0;
      let now = Date.now();
      const { manifestPath, spec } = prepare("#!/bin/sh\nexit 0\n", {
        permitDeadlineAt: new Date(now + (reason === "expired" ? -1 : 50)).toISOString(),
      });
      if (reason !== "expired")
        issuePermit(
          reason === "foreign execution"
            ? { ...spec, executionId: "foreign" }
            : { ...spec, commandDigest: "f".repeat(64) },
          new Date(now).toISOString(),
        );
      expect(
        await runSetupLoginWorker(manifestPath, {
          processGroupService: processGroups(),
          selfPid: 4242,
          now: () => new Date(now),
          sleep: async (delay) => {
            now += delay;
          },
          spawnProcess: (() => {
            spawned += 1;
            throw new Error("must not spawn");
          }) as never,
        }),
      ).toBe(1);
      expect(spawned).toBe(0);
      expect(readRunnerResult(spec.resultPath)).toMatchObject({
        commandStarted: false,
        permitIssuedAt: null,
        errorCode: "permit_timeout",
        exitCode: null,
        signal: null,
      });
    },
  );

  it("starts a deferred runner within its sealed relative permit window", async () => {
    const legacyDeadline = new Date(Date.now() - 10_000).toISOString();
    const runnerStartedAt = new Date(Date.parse(legacyDeadline) + 20_000);
    const { manifestPath, spec } = prepare("#!/bin/sh\nexit 0\n", {
      permitDeadlineAt: legacyDeadline,
      permitWaitMs: 5_000,
    });
    issuePermit(spec, runnerStartedAt.toISOString());

    expect(
      await runSetupLoginWorker(manifestPath, {
        processGroupService: processGroups(),
        selfPid: 4242,
        now: () => runnerStartedAt,
      }),
    ).toBe(0);
    expect(readRunnerResult(spec.resultPath)).toMatchObject({
      commandStarted: true,
      permitIssuedAt: runnerStartedAt.toISOString(),
      exitCode: 0,
    });
  });

  it("rejects a permit left by an earlier deferred runner", async () => {
    const runnerStartedAt = Date.now();
    const { manifestPath, spec } = prepare("#!/bin/sh\nexit 0\n", {
      permitWaitMs: 100,
    });
    issuePermit(spec, new Date(runnerStartedAt - 60_000).toISOString());
    let currentTime = runnerStartedAt;
    let spawned = 0;

    expect(
      await runSetupLoginWorker(manifestPath, {
        processGroupService: processGroups(),
        selfPid: 4242,
        now: () => new Date(currentTime),
        sleep: async (ms) => {
          currentTime += ms;
        },
        spawnProcess: (() => {
          spawned += 1;
          throw new Error("must not spawn");
        }) as never,
      }),
    ).toBe(1);
    expect(spawned).toBe(0);
    expect(readRunnerResult(spec.resultPath)).toMatchObject({
      commandStarted: false,
      permitIssuedAt: null,
      errorCode: "permit_timeout",
    });
  });

  it("measures the deferred permit window from runner observation, not wait entry", async () => {
    const observedAt = Date.now();
    const { spec } = prepare("#!/bin/sh\nexit 0\n", { permitWaitMs: 100 });
    issuePermit(spec, new Date(observedAt + 50).toISOString());

    await expect(
      waitForSetupLoginPermit(
        spec,
        () => new Date(observedAt + 101),
        async () => undefined,
        new Date(observedAt).toISOString(),
      ),
    ).resolves.toBeNull();
  });

  it("refuses an executable changed after authorization even with a valid permit", async () => {
    let spawned = 0;
    const { manifestPath, spec } = prepare("#!/bin/sh\nexit 0\n");
    issuePermit(spec);
    writeFileSync(spec.binary, "#!/bin/sh\nexit 9\n", { mode: 0o700 });
    expect(
      await runSetupLoginWorker(manifestPath, {
        processGroupService: processGroups(),
        selfPid: 4242,
        spawnProcess: (() => {
          spawned += 1;
          throw new Error("must not spawn");
        }) as never,
      }),
    ).toBe(1);
    expect(spawned).toBe(0);
    expect(readRunnerResult(spec.resultPath)).toMatchObject({
      commandStarted: false,
      permitIssuedAt: expect.any(String),
      errorCode: "spawn_failed",
    });
  });

  it("rejects sidecar and cwd escapes after schema validation", () => {
    const outside = join(root, "outside");
    mkdirSync(outside, { mode: 0o700 });
    for (const [name, statePath] of [
      ["outside", join(outside, "runner-state.json")],
      ["renamed", join(root, "escape-renamed", "state.json")],
    ] as const) {
      const escapedState = prepare("#!/bin/sh\nexit 0\n", { statePath }, `escape-${name}`);
      expect(() => readLoginManifest(escapedState.manifestPath)).toThrow(/sidecar path escapes/);
    }

    const escapedCwd = prepare("#!/bin/sh\nexit 0\n", { cwd: outside }, "escape-cwd");
    expect(() => readLoginManifest(escapedCwd.manifestPath)).toThrow(/cwd escapes/);
  });

  it("rejects malformed process identities and result shapes", () => {
    const statePath = join(root, "runner-state.json");
    const resultPath = join(root, "runner-result.json");
    const stamp = "2026-01-01T00:00:00.000Z";
    const shared = {
      version: 2,
      jobId: "setup-protocol",
      executionId: "execution-1",
      commandDigest: "a".repeat(64),
      manifestDigest: "b".repeat(64),
    };
    const processGroup = { schemaVersion: 1, pgid: 42, leader: knownLeader(42) };
    const state = { ...shared, processGroup, stage: "running", observedAt: stamp };
    const result = {
      ...shared,
      permitIssuedAt: stamp,
      commandStarted: true,
      exitCode: 0,
      signal: null,
      finishedAt: stamp,
    };
    atomicPrivateJson(statePath, state);
    atomicPrivateJson(resultPath, result);
    expect(readRunnerState(statePath)).toEqual(state);
    expect(readRunnerResult(resultPath)).toEqual(result);
    for (const change of [
      { processGroup: { ...processGroup, pgid: 2 } },
      { processGroup: { ...processGroup, leader: knownLeader(-1) } },
      { observedAt: "now" },
      { commandDigest: "x" },
      { manifestDigest: "y" },
    ]) {
      atomicPrivateJson(statePath, { ...state, ...change });
      expect(readRunnerState(statePath)).toBeNull();
    }
    for (const change of [
      { exitCode: -1 },
      { permitIssuedAt: null },
      { finishedAt: "now" },
      { commandDigest: "x" },
      { manifestDigest: "y" },
    ]) {
      atomicPrivateJson(resultPath, { ...result, ...change });
      expect(readRunnerResult(resultPath)).toBeNull();
    }
  });

  it("never follows manifest or runner-sidecar symlinks", () => {
    const { jobDir, spec } = prepare("#!/bin/sh\nexit 0\n");
    const outside = join(root, "outside");
    mkdirSync(outside, { mode: 0o700 });
    const externalManifest = join(outside, "manifest.json");
    atomicPrivateJson(externalManifest, spec);
    const linkedManifest = join(jobDir, "linked-manifest.json");
    symlinkSync(externalManifest, linkedManifest);
    expect(() => readLoginManifest(linkedManifest)).toThrow();

    const externalState = join(outside, "state.json");
    atomicPrivateJson(externalState, {
      version: 2,
      jobId: spec.jobId,
      executionId: spec.executionId,
      processGroup: { schemaVersion: 1, pgid: 2, leader: knownLeader(2) },
      stage: "running",
      observedAt: new Date().toISOString(),
      commandDigest: spec.commandDigest,
      manifestDigest: spec.manifestDigest,
    });
    symlinkSync(externalState, spec.statePath);
    expect(readRunnerState(spec.statePath)).toBeNull();
  });

  it("atomically replaces a hostile destination symlink without modifying its target", () => {
    const jobDir = join(root, "atomic-result");
    mkdirSync(jobDir, { mode: 0o700 });
    const outside = join(root, "outside.json");
    writeFileSync(outside, "do-not-touch\n", { mode: 0o600 });
    const destination = join(jobDir, "runner-result.json");
    symlinkSync(outside, destination);
    atomicPrivateJson(destination, {
      version: 2,
      jobId: "setup-protocol",
      executionId: "execution-1",
      commandDigest: "a".repeat(64),
      manifestDigest: "b".repeat(64),
      permitIssuedAt: new Date().toISOString(),
      commandStarted: true,
      exitCode: 0,
      signal: null,
      finishedAt: new Date().toISOString(),
    });
    expect(readFileSync(outside, "utf8")).toBe("do-not-touch\n");
    expect(readRunnerResult(destination)).toMatchObject({ exitCode: 0, commandStarted: true });
  });
});

// W2: the official vendor installer (e.g. @anthropic-ai/claude-code) hard-links
// its platform binary into the launcher, so a legitimate CLI has nlink >= 2.
// Setup-login must accept it (dev+inode+sha256 identify the exact bytes) and
// must agree with the PATH resolver — the parity break that shipped in v2.0.0.
describe("setup-login executable evidence — hard-link tolerance (W2)", () => {
  function writeExecutable(dir: string, name: string): string {
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const p = join(dir, name);
    writeFileSync(p, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    chmodSync(p, 0o755);
    return p;
  }

  it("accepts a hard-linked (nlink=2) vendor binary and pins its exact bytes", () => {
    const primary = writeExecutable(join(root, "vendor"), "claude-code");
    const launcher = join(root, "vendor", "claude.exe");
    linkSync(primary, launcher); // second hard link → both inodes are nlink=2

    const facts = inspectExecutable(launcher);
    expect(facts.nlink).toBe(2); // captured as a FACT, not a rejection
    expect(facts.isRegularFile).toBe(true);
    expect(facts.identityStable).toBe(true);

    const evidence = captureExecutableEvidence(launcher);
    const primaryEvidence = captureExecutableEvidence(primary);
    // Same inode/device/bytes: the two links are the same file.
    expect(evidence.inode).toBe(primaryEvidence.inode);
    expect(evidence.device).toBe(primaryEvidence.device);
    expect(evidence.sha256).toBe(primaryEvidence.sha256);
    expect(evidence.sha256).toBe(createHash("sha256").update(readFileSync(primary)).digest("hex"));
  });

  it("resolveHarnessBinary and evidence agree on the same hard-linked binary (parity)", () => {
    const dir = join(root, "path-vendor");
    const primary = writeExecutable(dir, "claude-code");
    const onPath = join(dir, "claude");
    linkSync(primary, onPath);

    // Fully hermetic PATH resolution, independent of what is installed on the
    // host. HOME points at the empty temp root so the home-derived preferred
    // dirs resolve to nothing, and `execPath` is a launchable fake `node`
    // INSIDE the fixture dir so `managedRunnerNodeDir` anchors THAT dir first
    // on the normalized harness PATH. The fixture therefore wins before any
    // ambient entry — including the hardcoded system dirs (`/opt/homebrew/bin`,
    // `/usr/local/bin`, …) that `normalizedHarnessPath` always prepends ahead
    // of the inherited PATH, where an `npm -g` `claude` commonly lives. Without
    // this the resolver anchored the REAL running Node's dir (on the operator's
    // Mac `~/.claudexor/node/bin`, whose own `claude` sits beside the bundled
    // node) and shadowed this fixture, reddening the battery on this machine.
    const hermeticExecPath = writeExecutable(dir, "node");

    // Resolver (cheap launchable probe) accepts it...
    const resolvedAbsolute = resolveHarnessBinary(
      onPath,
      { HOME: root, PATH: "" },
      hermeticExecPath,
    );
    expect(resolvedAbsolute).toBe(onPath);
    const resolvedByName = resolveHarnessBinary(
      "claude",
      { HOME: root, PATH: dir },
      hermeticExecPath,
    );
    expect(resolvedByName).toBe(onPath);
    // ...and the evidence gate accepts the very same file (no nlink rejection).
    expect(() => captureExecutableEvidence(onPath)).not.toThrow();
  });

  it("realpath-resolves a symlinked launcher before capturing evidence", () => {
    const primary = writeExecutable(join(root, "sym-vendor"), "claude-code");
    const link = join(root, "sym-vendor", "claude");
    symlinkSync(primary, link);
    const evidence = captureExecutableEvidence(link);
    expect(evidence.realpath).toBe(realpathSync(primary));
    expect(evidence.sha256).toBe(captureExecutableEvidence(primary).sha256);
  });
});

describe("device-auth capability probe + output tee (v3.0.3 S6)", () => {
  const helpWithout =
    'if [ "$1" = "login" ] && [ "$2" = "--help" ]; then echo "Usage: codex login"; echo "  --with-api-key"; exit 0; fi';
  const helpWith =
    'if [ "$1" = "login" ] && [ "$2" = "--help" ]; then echo "Usage: codex login"; echo "  --device-auth"; exit 0; fi';

  it("refuses an old CLI with device_auth_unsupported WITHOUT running the vendor command", async () => {
    const { manifestPath, spec, jobDir } = prepare(
      `#!/bin/sh\n${helpWithout}\ntouch real-run.txt\nexit 0\n`,
      { args: ["login", "--device-auth"] },
      "probe-unsupported",
    );
    issuePermit(spec);
    expect(
      await runSetupLoginWorker(manifestPath, {
        processGroupService: processGroups(),
        selfPid: 4242,
      }),
    ).toBe(1);
    const result = readRunnerResult(spec.resultPath);
    expect(result).toMatchObject({
      commandStarted: false,
      errorCode: "device_auth_unsupported",
      exitCode: null,
    });
    expect((result as { outputTail?: string }).outputTail).toContain("--with-api-key");
    expect(existsSync(join(jobDir, "real-run.txt"))).toBe(false);
  });

  it("runs the vendor command when the help advertises --device-auth", async () => {
    const { manifestPath, spec, jobDir } = prepare(
      `#!/bin/sh\n${helpWith}\ntouch real-run.txt\nexit 0\n`,
      { args: ["login", "--device-auth"] },
      "probe-supported",
    );
    issuePermit(spec);
    expect(
      await runSetupLoginWorker(manifestPath, {
        processGroupService: processGroups(),
        selfPid: 4242,
      }),
    ).toBe(0);
    expect(readRunnerResult(spec.resultPath)).toMatchObject({ commandStarted: true, exitCode: 0 });
    expect(existsSync(join(jobDir, "real-run.txt"))).toBe(true);
  });

  it.each(["daemon", "client_pty"] as const)(
    "runs Grok's own --device-auth login on the %s transport without the codex help gate",
    async (transport) => {
      // Grok's login also passes --device-auth. The old-CLI gate and its upgrade advice
      // belong to codex, so Grok runs as sealed and its own failure is the result.
      process.env.CLAUDEXOR_CONFIG_DIR = root;
      const name = `grok-${transport}`;
      const probed = join(root, `${name}-help-probed`);
      const { manifestPath, spec } = prepare(
        `#!/bin/sh\nif [ "$2" = "--help" ]; then touch '${probed}'; echo "Usage: grok login"; exit 0; fi\n` +
          `echo "device code expired" >&2\nexit 1\n`,
        {
          harness: "grok",
          args: ["login", "--device-auth"],
          profileConfigDir: join(root, `${name}-profile`),
          // A daemon-hosted login tees the vendor output; client_pty inherits the terminal.
          ...(transport === "daemon"
            ? {
                loginMode: "url_disclosure" as const,
                deviceCodePath: join(root, name, "runner-devicecode.json"),
              }
            : {}),
        },
        name,
      );
      issuePermit(spec);
      expect(
        await runSetupLoginWorker(manifestPath, {
          processGroupService: processGroups(),
          selfPid: 4242,
        }),
      ).toBe(1);
      expect(existsSync(probed)).toBe(false);
      const result = readRunnerResult(spec.resultPath) as {
        errorCode?: string;
        outputTail?: string;
      };
      expect(result).toMatchObject({ commandStarted: true, exitCode: 1 });
      expect(result.errorCode).toBeUndefined();
      if (transport === "daemon") expect(result.outputTail).toContain("device code expired");
    },
  );

  it.each([0, 7])(
    "falls through to the real command when help is empty (exit %i)",
    async (code) => {
      const { manifestPath, spec, jobDir } = prepare(
        `#!/bin/sh\nif [ "$1" = "login" ] && [ "$2" = "--help" ]; then exit ${code}; fi\ntouch real-run.txt\nexit 0\n`,
        { args: ["login", "--device-auth"] },
        "probe-broken",
      );
      issuePermit(spec);
      expect(
        await runSetupLoginWorker(manifestPath, {
          processGroupService: processGroups(),
          selfPid: 4242,
        }),
      ).toBe(0);
      expect(existsSync(join(jobDir, "real-run.txt"))).toBe(true);
    },
  );

  it.each([
    [
      "stderr",
      3,
      "я".repeat(2200),
      "\\033[94mdevice code rejected\\033[0m by server\\n",
      "device code rejected by server",
    ],
    ["stdout", 4, "ж".repeat(2048), "начало ЛОГ вывод конец", "начало ЛОГ вывод конец"],
  ] as const)(
    "keeps the clean UTF-8 diagnostic after a real %s overflow",
    async (stream, code, padding, body, ending) => {
      const { manifestPath, spec } = prepare(
        `#!/bin/sh\nprintf '${padding} ${body}'${stream === "stderr" ? " >&2" : ""}\nexit ${code}\n`,
      );
      issuePermit(spec);
      let bytes = 0;
      const output = vi.spyOn(process[stream], "write").mockImplementation((chunk) => {
        bytes += Buffer.byteLength(chunk);
        return true;
      });
      try {
        expect(
          await runSetupLoginWorker(manifestPath, {
            processGroupService: processGroups(),
            selfPid: 4242,
          }),
        ).toBe(1);
      } finally {
        output.mockRestore();
      }
      expect(bytes).toBeGreaterThan(4096);
      expect(readRunnerResult(spec.resultPath)).toMatchObject({
        exitCode: code,
        outputTail: ending,
      });
    },
  );

  it("omits the output tail on success", async () => {
    const { manifestPath, spec } = prepare(
      `#!/bin/sh\necho "Successfully logged in"\nexit 0\n`,
      { args: ["login"] },
      "tee-success",
    );
    issuePermit(spec);
    expect(
      await runSetupLoginWorker(manifestPath, {
        processGroupService: processGroups(),
        selfPid: 4242,
      }),
    ).toBe(0);
    expect(
      (readRunnerResult(spec.resultPath) as { outputTail?: string }).outputTail,
    ).toBeUndefined();
  });

  it("an errored-but-chatty probe falls through to the real spawn (fail-open)", async () => {
    // An old CLI whose `login --help` prints an error to stderr AND exits
    // nonzero must NOT be classified as device_auth_unsupported: the probe
    // settles on `close` with code===0, so a chatty-but-errored probe fails
    // OPEN to the real spawn (whose own failure would carry the diagnostics).
    const { manifestPath, spec, jobDir } = prepare(
      `#!/bin/sh\nif [ "$1" = "login" ] && [ "$2" = "--help" ]; then echo "error: unrecognized subcommand 'login'" >&2; exit 2; fi\ntouch real-run.txt\nexit 0\n`,
      { args: ["login", "--device-auth"] },
      "probe-chatty-error",
    );
    issuePermit(spec);
    expect(
      await runSetupLoginWorker(manifestPath, {
        processGroupService: processGroups(),
        selfPid: 4242,
      }),
    ).toBe(0);
    expect(existsSync(join(jobDir, "real-run.txt"))).toBe(true);
    const result = readRunnerResult(spec.resultPath) as {
      errorCode?: string;
      commandStarted?: boolean;
      exitCode?: number;
    };
    expect(result.errorCode).not.toBe("device_auth_unsupported");
    expect(result).toMatchObject({ commandStarted: true, exitCode: 0 });
  });

  it("the persisted tail carries no ESC bytes and redacts secret-like tokens", async () => {
    // Assembled at runtime so no token-like literal lands in the source tree
    // (secret-scan CI, INV-146). This matches the redactor's `sk-…` rule.
    const token = ["sk", "or", "FAKE".repeat(4) + "1234"].join("-");
    // The script emits, to stderr: an OSC-8 hyperlink (ESC ] 8 ; ; URI ESC \),
    // readable words, a bare ESC, and the secret — then fails (exit 3).
    const script =
      "#!/bin/sh\n" +
      "printf 'plain readable words here\\n' >&2\n" +
      "printf '\\033]8;;https://example\\033\\\\hyperlinked words\\n' >&2\n" +
      "printf 'a bare \\033 escape then secret " +
      token +
      " tail end\\n' >&2\n" +
      "exit 3\n";
    const { manifestPath, spec } = prepare(script, { args: ["login"] }, "tee-redact");
    issuePermit(spec);
    expect(
      await runSetupLoginWorker(manifestPath, {
        processGroupService: processGroups(),
        selfPid: 4242,
      }),
    ).toBe(1);
    const result = readRunnerResult(spec.resultPath) as { outputTail?: string; exitCode?: number };
    expect(result.exitCode).toBe(3);
    const tail = result.outputTail ?? "";
    // The readable prose survives the escape-stripping.
    expect(tail).toContain("plain readable words here");
    expect(tail).toContain("hyperlinked words");
    expect(tail).toContain("a bare");
    expect(tail).toContain("tail end");
    // No terminal escape byte anywhere — OSC hyperlink and bare ESC are gone.
    expect(/\u001b/.test(tail)).toBe(false);
    // The secret is redacted, not passed through.
    expect(tail).not.toContain(token);
    expect(tail).toContain("[redacted]");
  });
});

describe("D-17 device-code runner worker", () => {
  /** Fake `codex app-server --stdio` child: answers initialize + login/start
   * over line-delimited JSON-RPC and then emits the completed notification. */
  function fakeAppServer(disclosure: {
    loginId: string;
    verificationUrl: string;
    userCode: string;
  }): { child: ChildProcess; startCalls: number } {
    const emitter = new EventEmitter();
    const stdout = new PassThrough();
    const state = { startCalls: 0 };
    const push = (frame: unknown) => stdout.write(`${JSON.stringify(frame)}\n`);
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        for (const line of chunk.toString().split("\n")) {
          if (!line.trim()) continue;
          const frame = JSON.parse(line) as { id?: number; method?: string };
          if (frame.method === "initialize") push({ id: frame.id, result: {} });
          else if (frame.method === "account/login/start") {
            state.startCalls += 1;
            push({ id: frame.id, result: disclosure });
            setImmediate(() =>
              push({ method: "account/login/completed", params: { loginId: disclosure.loginId } }),
            );
          }
        }
        cb();
      },
    });
    const child = Object.assign(emitter, {
      stdout,
      stdin,
      stderr: new PassThrough(),
      kill: () => {
        setImmediate(() => emitter.emit("exit", 0, null));
        return true;
      },
    }) as unknown as ChildProcess;
    return { child, startCalls: state.startCalls };
  }

  function prepareDeviceCode() {
    const jobDir = join(root, "device-code");
    mkdirSync(jobDir, { mode: 0o700 });
    const binary = join(jobDir, "codex");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    chmodSync(binary, 0o700);
    const executable = captureExecutableEvidence(binary);
    const args = ["app-server", "--stdio"];
    const spec = sealLoginManifest({
      version: SETUP_LOGIN_PROTOCOL_VERSION,
      jobId: "setup-devicecode",
      executionId: "execution-dc",
      harness: "codex",
      jobDir,
      binary,
      args,
      cwd: jobDir,
      loginMode: "device_code",
      appServerFlow: "chatgptDeviceCode",
      deviceCodePath: join(jobDir, "runner-devicecode.json"),
      statePath: join(jobDir, "runner-state.json"),
      resultPath: join(jobDir, "runner-result.json"),
      permitPath: join(jobDir, "runner-permit.json"),
      permitDeadlineAt: new Date(Date.now() + 5_000).toISOString(),
      executable,
      commandDigest: commandDigest(executable, args),
    });
    const manifestPath = join(jobDir, "runner-manifest.json");
    atomicPrivateJson(manifestPath, spec);
    return { manifestPath, spec };
  }

  it("discloses the code via the transient sidecar and keeps it OUT of the durable result", async () => {
    const { manifestPath, spec } = prepareDeviceCode();
    const issuedAt = new Date().toISOString();
    atomicPrivateJson(spec.permitPath, {
      version: SETUP_LOGIN_PROTOCOL_VERSION,
      jobId: spec.jobId,
      executionId: spec.executionId,
      issuedAt,
      commandDigest: spec.commandDigest,
      manifestDigest: spec.manifestDigest,
    });
    const disclosure = {
      loginId: "L-1",
      verificationUrl: "https://chatgpt.com/device",
      userCode: "SECR-ET99",
    };

    const ca = join(root, "codex ca.pem");
    vi.stubEnv("CODEX_CA_CERTIFICATE", ca);
    vi.stubEnv("OPENAI_BASE_URL", "https://fixture.invalid");
    let appServerOptions: SpawnOptions | undefined;
    const exit = await runSetupLoginWorker(manifestPath, {
      processGroupService: processGroups(),
      selfPid: 4242,
      spawnProcess: ((_command: string, _args: readonly string[], options: SpawnOptions) => {
        appServerOptions = options;
        return fakeAppServer(disclosure).child;
      }) as never,
    });
    expect(exit).toBe(0);
    // No Terminal: the console-less worker's app-server opens no console window.
    expect(appServerOptions).toMatchObject({ stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    expect(appServerOptions?.env?.CODEX_CA_CERTIFICATE).toBe(ca);
    expect(appServerOptions?.env).not.toHaveProperty("OPENAI_BASE_URL");
    expect(appServerOptions?.detached).toBeFalsy(); // it stays in the worker's process group

    // The one-time code rides ONLY the transient sidecar.
    const sidecar = readRunnerDeviceCode(spec.deviceCodePath!);
    expect(sidecar?.userCode).toBe("SECR-ET99");
    expect(sidecar?.verificationUrl).toBe("https://chatgpt.com/device");

    // The durable result receipt records success WITHOUT the code.
    const result = readRunnerResult(spec.resultPath);
    expect(result?.commandStarted).toBe(true);
    expect(result?.exitCode).toBe(0);
    expect(readRunnerState(spec.statePath)).toMatchObject({
      stage: "running",
      executionId: spec.executionId,
    });
    for (const path of [spec.resultPath, spec.statePath]) {
      const raw = readFileSync(path, "utf8");
      for (const field of Object.values(disclosure)) expect(raw).not.toContain(field);
    }
  });

  it.each([
    { method: "account/login/start", code: -32601, reason: "method not found" },
    { method: "account/login/start", code: -32600, reason: "Invalid request" },
    { method: "initialize", code: -32600, reason: "Invalid request" },
  ])("projects a $method reply ($code) without guessing compatibility", async (reply) => {
    const { method, code, reason } = reply;
    const { manifestPath, spec } = prepareDeviceCode();
    atomicPrivateJson(spec.permitPath, {
      version: SETUP_LOGIN_PROTOCOL_VERSION,
      jobId: spec.jobId,
      executionId: spec.executionId,
      issuedAt: new Date().toISOString(),
      commandDigest: spec.commandDigest,
      manifestDigest: spec.manifestDigest,
    });
    const methods: string[] = [];
    const refusingAppServer = (): ChildProcess => {
      const emitter = new EventEmitter();
      const stdout = new PassThrough();
      const stdin = new Writable({
        write(chunk, _enc, cb) {
          for (const line of chunk.toString().split("\n")) {
            if (!line.trim()) continue;
            const frame = JSON.parse(line) as { id?: number; method?: string };
            if (frame.method) methods.push(frame.method);
            if (frame.method === method)
              stdout.write(
                `${JSON.stringify({ id: frame.id, error: { code, message: reason } })}\n`,
              );
            else if (frame.method === "initialize")
              stdout.write(
                `${JSON.stringify({ id: frame.id, result: { userAgent: "codex/0.42.1 (fixture)" } })}\n`,
              );
          }
          cb();
        },
      });
      return Object.assign(emitter, {
        stdout,
        stdin,
        stderr: new PassThrough(),
        kill: () => {
          setImmediate(() => emitter.emit("exit", 0, null));
          return true;
        },
      }) as unknown as ChildProcess;
    };

    const spawnProcess = vi.fn(() => refusingAppServer());
    const exit = await runSetupLoginWorker(manifestPath, {
      processGroupService: processGroups(),
      selfPid: 4242,
      spawnProcess: spawnProcess as never,
    });
    expect(exit).toBe(1);
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    expect(methods).toEqual(
      method === "initialize" ? [method] : ["initialize", "initialized", method],
    );
    const result = readRunnerResult(spec.resultPath);
    if (code === -32601) {
      expect(result?.errorCode).toBe("device_auth_unsupported");
      expect(result?.codexCapabilityMiss).toEqual({ method, version: "0.42.1" });
      expect(result?.commandStarted).toBe(false);
    } else {
      const version = method === "initialize" ? "version unknown" : "0.42.1";
      expect(result?.exitCode).toBe(1);
      expect(result?.commandStarted).toBe(true);
      expect(result?.errorCode).toBeUndefined();
      expect(result?.codexCapabilityMiss).toBeUndefined();
      expect(result?.outputTail).toContain(`Selected Codex “${spec.binary}” (${version})`);
      expect(result?.outputTail).toContain(`rejected ${method} (JSON-RPC -32600): ${reason}`);
      expect(result?.outputTail).toContain("claudexor harness inspect codex --latest");
    }
  });
});
