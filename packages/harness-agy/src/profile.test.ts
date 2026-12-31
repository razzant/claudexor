import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { EventEmitter } from "node:events";
import { spawnSync, type SpawnOptions, type ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HarnessRunSpec, type CredentialProfile } from "@claudexor/schema";
import { claudexorOwnedRoot } from "@claudexor/util";
import { createAgyAdapter } from "./index.js";
import { AGY_UNSUPPORTED_LOCATION } from "./eligibility.js";
import { AgyProfileKeychainError } from "./keychain.js";
import {
  agyProfileLoginIdentity,
  agyProfileRunEnv,
  classifyAgyModelProbeResult,
  defaultAgyModelProbe,
  probeAgyCredentialProfile,
  resolveAgyProfileRoute,
  type AgyModelProbe,
} from "./profile.js";
import {
  classifyAgyPrintResult,
  runAgyPrintCommand,
  type AgyPrintCommandOptions,
} from "./print-command.js";

const tokenFile = (home: string) =>
  join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
function startProbe(
  command: "/model" | "/quota",
  options: AgyPrintCommandOptions = {},
  fakeOwnedPid?: number,
  env: NodeJS.ProcessEnv = {},
) {
  const child = Object.assign(new EventEmitter(), {
    pid: fakeOwnedPid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: (): boolean => true,
  });
  const starts: SpawnOptions[] = [];
  const run = runAgyPrintCommand("agy", command, env, {
    platform: "linux",
    drainMs: 1,
    resolveBinary: () => "/fake/agy",
    ...options,
    spawnProcess: (_binary, _args, opts) => {
      starts.push(opts);
      return child as unknown as ChildProcess;
    },
  });
  return { child, run, starts };
}

function profile(home: string): CredentialProfile {
  return {
    profile_id: "work",
    harness_id: "agy",
    display_name: "Work",
    credential_kind: "config_dir_login",
    isolation_locator: home,
    secret_ref: null,
    enabled: true,
    created_at: null,
  };
}

describe("agy profile route and vendor probe", () => {
  const roots: string[] = [];
  const originalBin = process.env.CLAUDEXOR_AGY_BIN;

  afterEach(() => {
    if (originalBin === undefined) delete process.env.CLAUDEXOR_AGY_BIN;
    else process.env.CLAUDEXOR_AGY_BIN = originalBin;
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

  function fixture(script: string): { root: string; home: string; bin: string } {
    const fixtureRoot = join(claudexorOwnedRoot(), "profiles");
    mkdirSync(fixtureRoot, { recursive: true });
    const root = mkdtempSync(join(fixtureRoot, "agy-test-"));
    roots.push(root);
    const homePath = join(root, "profile-home");
    mkdirSync(homePath, { recursive: true });
    const home = realpathSync(homePath);
    const bin = join(root, "fake-agy");
    writeFileSync(bin, script);
    chmodSync(bin, 0o755);
    process.env.CLAUDEXOR_AGY_BIN = bin;
    return { root, home, bin };
  }

  it.skipIf(process.platform === "win32")(
    "versions the owned fake store, never its contents",
    async () => {
      const { home } = fixture("#!/bin/sh\nexit 0\n");
      const subject = profile(home);
      expect(await agyProfileLoginIdentity(subject)).toBeNull();
      mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
      writeFileSync(tokenFile(home), "synthetic store bytes");
      const before = await agyProfileLoginIdentity(subject);
      expect(before).toBeTruthy();
      expect(before).not.toContain("synthetic store bytes");
      writeFileSync(tokenFile(home), "synthetic store bytes with a changed version");
      const after = await agyProfileLoginIdentity(subject);
      expect(after).toBeTruthy();
      expect(after).not.toBe(before);
      expect(after).not.toContain("synthetic store bytes");
    },
  );

  it("names the profile HOME its child receives for applied attempt evidence", () => {
    const { home } = fixture("#!/bin/sh\nexit 0\n");
    const adapter = createAgyAdapter({ prepareProfileKeychain: () => undefined });
    const live = HarnessRunSpec.parse({
      session_id: "s",
      intent: "explain",
      cwd: home,
      prompt: "p",
      credential_profile: profile(home),
      env: { HOME: "/engine/lane/home" },
    });
    expect(adapter.childHome?.(live)).toBe(home);
    expect(adapter.childHome?.({ ...live, credential_profile: null })).toBeNull();
  });

  it("constructs the exact route without requiring a fallback token file", () => {
    const { home } = fixture("#!/bin/sh\nexit 0\n");
    const route = resolveAgyProfileRoute(profile(home), {
      GEMINI_API_KEY: "must-be-scrubbed",
      GOOGLE_API_KEY: "must-also-be-scrubbed",
    });
    expect(route).not.toHaveProperty("refusal");
    if ("refusal" in route) return;
    expect(route.home).toBe(home);
    expect(route.env).toMatchObject({
      HOME: home,
      USERPROFILE: home,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      GEMINI_API_KEY: null,
      GOOGLE_API_KEY: null,
    });
  });

  it("accepts vendor SUCCESS without a token file and stamps vendor provenance", async () => {
    const { home } = fixture(
      '#!/bin/sh\nprintf \'%s\\n\' \'{"status":"SUCCESS","command":{"data":{"id":"gemini-3.7-flash-high"}}}\'\n',
    );
    const status = await probeAgyCredentialProfile(profile(home), {
      runModelProbe: defaultAgyModelProbe,
      prepareProfileKeychain: () => undefined,
    });
    expect(status).toMatchObject({
      availability: "available",
      verification: "passed",
      verification_source: "vendor",
    });
    expect(status.last_verified_at).toBeTruthy();
    expect(status.detail).toContain("not inferred");
    expect(status.detail).toContain("(model gemini-3.7-flash-high)");
  });

  it.each(["fixture-private-tag-7", '{"fixture": "body"}'])(
    "names the probed model only from the adapter's own hints, not %s",
    async (modelId) => {
      const { home } = fixture("#!/bin/sh\nexit 0\n");
      const status = await probeAgyCredentialProfile(profile(home), {
        runModelProbe: async (): Promise<AgyModelProbe> => ({ kind: "authenticated", modelId }),
        prepareProfileKeychain: () => undefined,
      });
      expect(status).toMatchObject({ availability: "available", verification: "passed" });
      expect(status.detail).not.toContain("fixture");
      expect(status.detail).not.toContain("(model");
    },
  );

  it("lets explicit vendor auth rejection outrank a stale token file", async () => {
    const { home } = fixture(
      '#!/bin/sh\nprintf \'%s\\n\' \'{"status":"ERROR","error":"authentication required. Run agy to log in"}\'\n',
    );
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(tokenFile(home), "stale", { mode: 0o600 });
    const status = await probeAgyCredentialProfile(profile(home), {
      runModelProbe: defaultAgyModelProbe,
      prepareProfileKeychain: () => undefined,
    });
    expect(status).toMatchObject({
      availability: "unavailable",
      verification: "failed",
      verification_source: "vendor",
    });
  });

  describe("location refusal from a scripted child (#793)", () => {
    const S = AGY_UNSUPPORTED_LOCATION;
    // The lines #793 quotes from agy's own log; no live stream was captured.
    const issueLog = [
      "I1212 10:00:00.000001   4242 printmode.go:494] Print mode: authenticated as person@example.com",
      `server_oauth.go:133] Account ineligible: ${S}`,
      `printmode.go:298] Print mode: eligibility check failed: Eligibility check failed: ${S}`,
    ];
    const other = "server_oauth.go:133] Account ineligible: fixture other reason";
    const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
    async function probe(stdout: object, stderr: string[], end = "exit 1") {
      const lines = stderr.map(quote).join(" ");
      const { home } = fixture(
        `#!/bin/sh\nprintf '%s\\n' ${lines} >&2\nprintf '%s\\n' ${quote(JSON.stringify(stdout))}\n${end}\n`,
      );
      return probeAgyCredentialProfile(profile(home), {
        runModelProbe: defaultAgyModelProbe,
        prepareProfileKeychain: () => undefined,
      });
    }

    it.each([
      ["the issue's lines beside no error", { status: "ERROR" }, issueLog, "exit 1"],
      [
        "the issue's lines beside a null error",
        { status: "ERROR", error: null },
        issueLog,
        "exit 1",
      ],
      [
        "the issue's lines beside a generic error",
        { status: "ERROR", error: "fixture generic failure" },
        issueLog,
        "exit 1",
      ],
      ["the sentence alone as the error", { status: "ERROR", error: S }, [], "exit 1"],
      [
        "the inner verdict as the error, even at exit 0",
        { status: "ERROR", error: { message: `Eligibility check failed: ${S}` } },
        [],
        "exit 0",
      ],
    ])("types %s as signed in but unusable", async (_, stdout, stderr, end) => {
      const asked = Date.now();
      const { last_verified_at: dated, ...status } = await probe(stdout, stderr, end);
      expect(status).toEqual({
        profile_id: "work",
        harness_id: "agy",
        availability: "available",
        verification: "failed",
        verification_source: "vendor",
        verification_reason: "unsupported_location",
        detail: S,
      });
      // The vendor's verdict is dated within this probe.
      expect(Date.parse(dated ?? "")).toBeGreaterThanOrEqual(asked);
      expect(Date.parse(dated ?? "")).toBeLessThanOrEqual(Date.now());
    });

    it("dates the refusal when the vendor was asked, never when it answered", async () => {
      const { home } = fixture("#!/bin/sh\nexit 0\n");
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-12-13T10:00:00.000Z"));
        const status = await probeAgyCredentialProfile(profile(home), {
          runModelProbe: async () => {
            vi.setSystemTime(new Date("2026-12-13T10:00:05.000Z"));
            return { kind: "unsupported_location", detail: S };
          },
          prepareProfileKeychain: () => undefined,
        });
        expect(status).toMatchObject({
          verification_reason: "unsupported_location",
          last_verified_at: "2026-12-13T10:00:00.000Z",
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ["another eligibility verdict", { status: "ERROR" }, [...issueLog, other], "exit 1"],
      ["a non-location verdict", { status: "ERROR" }, [other], "exit 1"],
      [
        "a verdict ending in the sentence after another",
        { status: "ERROR", error: `Account ineligible: ${S}` },
        [`${other}. ${S}`],
        "exit 1",
      ],
      ["the issue's lines alone at exit 0", { status: "ERROR" }, issueLog, "exit 0"],
      ["a wrapped sentence", { status: "ERROR", error: `Error: ${S}` }, [], "exit 1"],
      ["an unreadable error", { status: "ERROR", error: { code: 7 } }, issueLog, "exit 1"],
      [
        "private text",
        { status: "ERROR", error: "fixture person@example.com" },
        ["fixture me"],
        "exit 1",
      ],
    ])("keeps %s a generic failure that quotes nothing", async (_, stdout, stderr, end) => {
      const status = await probe(stdout, stderr, end);
      expect(status).toMatchObject({
        availability: "unknown",
        verification: "not_run",
        detail: `agy returned an unsuccessful status (${end}; status ERROR)`,
      });
      expect(JSON.stringify(status)).not.toMatch(/fixture|person@|location/);
    });

    it("keeps a signal, auth first and a SUCCESS that logged the same lines", async () => {
      const killed = await probe({ status: "ERROR" }, issueLog, "kill -TERM $$");
      expect(killed).toMatchObject({
        availability: "unknown",
        detail: "agy exited by signal SIGTERM",
      });
      const auth = { status: "ERROR", error: "authentication required. Run agy to log in" };
      const rejected = await probe(auth, issueLog);
      expect(rejected).toMatchObject({ availability: "unavailable", verification: "failed" });
      const success = { status: "SUCCESS", command: { data: { id: "fixture-model" } } };
      const accepted = await probe(success, issueLog, "exit 0");
      expect(accepted).toMatchObject({ availability: "available", verification: "passed" });
      for (const status of [killed, rejected, accepted])
        expect(JSON.stringify(status)).not.toMatch(/person@|location|verification_reason/);
    });

    it("never reads the lines of a stream cut at its bound", async () => {
      const logged = issueLog.map(quote).join(" ");
      const { bin, home } = fixture(
        `#!/bin/sh\nprintf '%s\\n' '{"status":"ERROR"}'\nprintf '%s\\n' ${logged} ${quote("x".repeat(200))} >&2\nexec sleep 30\n`,
      );
      const result = await runAgyPrintCommand(bin, "/model", agyProfileRunEnv(home), {
        maxStderrBytes: issueLog.join("\n").length + 16,
      });
      expect(result).toMatchObject({ kind: "failed", reason: "output_overflow" });
      const classified = classifyAgyModelProbeResult(result);
      expect(classified).toMatchObject({ kind: "probe_failed" });
      expect(JSON.stringify(classified)).toMatch(/exceeded its bounded stream limit on stderr/);
      expect(JSON.stringify(classified)).not.toMatch(/person@|location/);
    });
  });

  it("keeps malformed/non-auth/exit failures unknown instead of declaring logout", async () => {
    const { home } = fixture("#!/bin/sh\nprintf 'not-json\\n'\nexit 7\n");
    const status = await probeAgyCredentialProfile(profile(home), {
      runModelProbe: defaultAgyModelProbe,
      prepareProfileKeychain: () => undefined,
    });
    expect(status).toMatchObject({
      availability: "unknown",
      verification: "not_run",
      detail: "agy output was not valid JSON (exit 7)",
    });
  });

  it("reports a local route failure without claiming a missing login", async () => {
    const status = await probeAgyCredentialProfile(
      { ...profile(""), credential_kind: "api_key" },
      {
        runModelProbe: async () => {
          throw new Error("unexpected vendor probe");
        },
      },
    );
    expect(status).toMatchObject({
      availability: "unavailable",
      verification: "failed",
      verification_source: "local_store",
    });
  });

  it("refuses a probe when the profile keychain path is unsafe", async () => {
    const { home } = fixture("#!/bin/sh\nexit 0\n");
    let probed = false;
    const status = await probeAgyCredentialProfile(profile(home), {
      prepareProfileKeychain: () => {
        throw new AgyProfileKeychainError("profile keychain is unsafe", { unsafe: true });
      },
      runModelProbe: async () => {
        probed = true;
        return { kind: "authenticated", modelId: "gemini-test" };
      },
    });
    expect(status).toMatchObject({ availability: "unknown", verification: "not_run" });
    expect(probed).toBe(false);
  });

  it("keeps the vendor's ambiguous headless auth timeout unknown", async () => {
    const { home } = fixture(
      '#!/bin/sh\necho \'{"status":"ERROR","error":"authentication failed or timed out"}\'\nexit 1\n',
    );
    const status = await probeAgyCredentialProfile(profile(home), {
      runModelProbe: defaultAgyModelProbe,
    });
    expect(status).toMatchObject({
      availability: "unknown",
      verification: "not_run",
      detail:
        "agy returned an unsuccessful status (exit 1; status ERROR): authentication failed or timed out",
    });
  });

  it.each(["local_timeout", "probe_failed", "unauthenticated"] as const)(
    "keeps %s observed and signals only the typed local timeout",
    async (kind) => {
      const { home } = fixture("#!/bin/sh\nexit 0\n");
      let localTimeouts = 0;
      const status = await probeAgyCredentialProfile(profile(home), {
        runModelProbe: async () => ({ kind, detail: "authentication failed or timed out" }),
        prepareProfileKeychain: () => undefined,
        onLocalTimeout: () => {
          localTimeouts++;
        },
      });
      expect(localTimeouts).toBe(kind === "local_timeout" ? 1 : 0);
      expect(status.verification).toBe(kind === "unauthenticated" ? "failed" : "not_run");
      expect(status.stale).not.toBe(true);
    },
  );

  it("keeps the probe detail after a recoverable keychain warning", async () => {
    const { home } = fixture("#!/bin/sh\nexit 0\n");
    const status = await probeAgyCredentialProfile(profile(home), {
      prepareProfileKeychain: () => {
        throw new AgyProfileKeychainError("security tool unavailable");
      },
      runModelProbe: async () => ({ kind: "probe_failed", detail: "no vendor response" }),
    });
    expect(status).toMatchObject({
      availability: "unknown",
      verification: "not_run",
      detail: "no vendor response",
    });
  });

  it("keeps a recoverable keychain-tool miss on the vendor fallback path", async () => {
    const { home } = fixture("#!/bin/sh\nexit 0\n");
    let probed = false;
    const status = await probeAgyCredentialProfile(profile(home), {
      prepareProfileKeychain: () => {
        throw new AgyProfileKeychainError("security tool unavailable");
      },
      runModelProbe: async () => {
        probed = true;
        return { kind: "authenticated", modelId: "gemini-test" };
      },
    });
    expect(status).toMatchObject({ availability: "available", verification: "passed" });
    expect(status.detail).toContain("private profile keychain setup degraded");
    expect(probed).toBe(true);
  });

  it("runs the real adapter path without a token-file admission gate", async () => {
    const { home } = fixture(`#!/bin/sh
printf '%s\n' '{"event":"init","conversation_id":"c1","init":{"model":"gemini-3.7-flash-high","cwd":"/tmp","tools":[],"permission_mode":"plan"}}'
printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":"ok","usage":{"input_tokens":1,"output_tokens":1,"cache_read_tokens":0}}}'
`);
    const events = [];
    for await (const event of createAgyAdapter({ prepareProfileKeychain: () => undefined }).run(
      HarnessRunSpec.parse({
        session_id: "ses",
        cwd: home,
        prompt: "hello",
        intent: "explain",
        access: "readonly",
        credential_profile: profile(home),
      }),
    )) {
      events.push(event);
    }
    expect(events.some((event) => event.type === "started")).toBe(true);
    expect(events.some((event) => event.type === "message" && event.final)).toBe(true);
  });

  it("adapter.cancel on the permission notice prevents a second vendor process", async () => {
    const { root, home } = fixture(`#!/bin/sh
if [ "$1" = "--version" ]; then echo 1.5.25; exit 0; fi
echo task >> "$TASK_LOG"
cat >/dev/null
cat "$TURN_FILE"
`);
    const log = join(root, "launches");
    const recording = join(root, "recording.jsonl");
    writeFileSync(
      recording,
      readFileSync(new URL("../fixtures/workspace-write-denied-after-text.jsonl", import.meta.url)),
    );
    const adapter = createAgyAdapter({ prepareProfileKeychain: () => undefined });
    const spec = HarnessRunSpec.parse({
      session_id: "notice",
      intent: "implement",
      cwd: home,
      access: "workspace_write",
      prompt: "Continue.",
      credential_profile: profile(home),
      env: { TASK_LOG: log, TURN_FILE: recording },
    });
    const events = [];
    for await (const ev of adapter.run(spec)) {
      events.push(ev);
      if (ev.payload?.code === "agy_permission_denial_continued")
        await adapter.cancel!(spec.session_id);
    }
    expect(readFileSync(log, "utf8")).toBe("task\n");
    expect(events.filter((e) => e.permission_denial)).toMatchObject([
      { payload: { continuations: 0, continuation_stopped: "stopped" } },
    ]);
    expect(events.filter((e) => e.type === "completed")).toMatchObject([{ aborted: true }]);
  });

  it("refuses the run before the vendor when the private path is unsafe", async () => {
    const { root, home } = fixture('#!/bin/sh\ntouch "$RUN_SENTINEL"\nexit 0\n');
    const sentinel = join(root, "vendor-spawned");
    const events = [];
    for await (const event of createAgyAdapter({
      prepareProfileKeychain: () => {
        throw new AgyProfileKeychainError("unsafe", { unsafe: true });
      },
    }).run(
      HarnessRunSpec.parse({
        session_id: "ses-unsafe",
        cwd: home,
        prompt: "hello",
        intent: "explain",
        access: "readonly",
        env: { RUN_SENTINEL: sentinel },
        credential_profile: profile(home),
      }),
    )) {
      events.push(event);
    }
    expect(existsSync(sentinel)).toBe(false);
    expect(events.map((event) => event.type)).toEqual(["error", "completed"]);
  });

  it.each(["/model", "/quota"] as const)(
    "gives %s EOF without a character device or controlling tty",
    async (command) => {
      const { root, home, bin } = fixture(`#!/usr/bin/env node
const fs = require("node:fs");
const characterDevice = fs.fstatSync(0).isCharacterDevice();
let interactive = characterDevice;
try { const fd = fs.openSync("/dev/tty", "r"); fs.closeSync(fd); interactive = true; } catch {}
if (interactive) fs.writeFileSync(process.env.BROWSER_SENTINEL, "opened");
const eof = fs.readSync(0, Buffer.alloc(1), 0, 1, null) === 0;
console.log(JSON.stringify({characterDevice, interactive, eof}));
`);
      const sentinel = join(root, "browser-spawned");
      const control = spawnSync(bin, [], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, BROWSER_SENTINEL: join(root, "control-browser") },
        encoding: "utf8",
        timeout: 5_000,
      });
      expect(control.status).toBe(0);
      expect(JSON.parse(control.stdout)).toEqual({
        characterDevice: true,
        interactive: true,
        eof: true,
      });
      const result = await runAgyPrintCommand(
        bin,
        command,
        agyProfileRunEnv(home, { BROWSER_SENTINEL: sentinel }),
      );
      expect(result).toMatchObject({ kind: "completed", code: 0 });
      expect(JSON.parse(result.stdout)).toEqual({
        characterDevice: false,
        interactive: false,
        eof: true,
      });
      expect(existsSync(sentinel)).toBe(false);
    },
  );

  it("bounds timeout and output overflow", async () => {
    const slow = fixture("#!/bin/sh\nsleep 30\n");
    const timed = await runAgyPrintCommand(slow.bin, "/model", agyProfileRunEnv(slow.home), {
      timeoutMs: 25,
    });
    expect(timed).toMatchObject({ kind: "failed", reason: "timed_out" });

    const noisy = fixture("#!/bin/sh\nyes x\n");
    const overflow = await runAgyPrintCommand(noisy.bin, "/quota", agyProfileRunEnv(noisy.home), {
      maxStdoutBytes: 512,
    });
    expect(overflow).toMatchObject({ kind: "failed", reason: "output_overflow" });
  });

  it("treats bytes after an exactly-full cap (and a zero cap) as overflow", async () => {
    for (const cap of [4, 0]) {
      const { child, run } = startProbe("/quota", { maxStdoutBytes: cap, cancelDeadlineMs: 50 });
      const kill = vi.fn(() => {
        queueMicrotask(() => child.emit("exit", null, "SIGKILL"));
        return true;
      });
      child.kill = kill;
      if (cap > 0) child.stdout.write(Buffer.alloc(cap, "x"));
      const early = kill.mock.calls.length;
      child.stdout.write("y");
      const result = await run;
      expect(early).toBe(0);
      expect(kill).toHaveBeenCalledOnce();
      expect(result).toMatchObject({
        kind: "failed",
        reason: "output_overflow",
        stdout: "x".repeat(cap),
      });
    }
  });

  it("observes an abort that races inside synchronous spawn", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const controller = new AbortController();
    const child = Object.assign(new EventEmitter(), {
      pid: undefined,
      stdin: new PassThrough(),
      stdout,
      stderr,
      kill: () => {
        queueMicrotask(() => child.emit("exit", null, "SIGKILL"));
        return true;
      },
    });
    const run = runAgyPrintCommand(
      "agy",
      "/model",
      {},
      {
        timeoutMs: 30_000,
        cancelDeadlineMs: 25,
        drainMs: 1,
        abortSignal: controller.signal,
        resolveBinary: () => "/fake/agy",
        spawnProcess: (() => {
          controller.abort();
          return child;
        }) as never,
      },
    );
    await expect(run).resolves.toMatchObject({
      kind: "failed",
      reason: "aborted",
      detail: "agy print probe was aborted (signal SIGKILL)",
    });
  });

  it.each([
    { platform: "linux", pid: undefined, deadline: 25 },
    { platform: "win32", pid: 42424, deadline: 10 },
  ] as const)(
    "bounds an aborted /model with a stuck child on $platform (pid: $pid)",
    async ({ platform, pid, deadline }) => {
      const controller = new AbortController();
      const registration = { pid };
      const register = vi.fn((_pid: number) => registration);
      const unregister = vi.fn<(entry: unknown) => void>();
      const reap = vi.fn(() => new Promise<never>(() => {}));
      const kill = vi.fn(() => true);
      const started = Date.now();
      const { child, run, starts } = startProbe(
        "/model",
        {
          platform,
          timeoutMs: 30_000,
          cancelDeadlineMs: deadline,
          abortSignal: controller.signal,
          resolveBinary: () => (platform === "win32" ? "/fake/agy.exe" : "/fake/agy"),
          reap,
          processRegistry: { register, unregister },
        },
        pid,
      );
      child.kill = kill;
      controller.abort();
      await expect(run).resolves.toMatchObject({
        kind: "failed",
        reason: "termination_unconfirmed",
      });
      expect(Date.now() - started).toBeLessThan(500);
      expect(starts).toMatchObject([
        {
          detached: true,
          shell: false,
          windowsHide: platform === "win32",
          stdio: ["pipe", "pipe", "pipe"],
        },
      ]);
      expect(kill).toHaveBeenCalled();
      expect(reap).toHaveBeenCalledTimes(pid === undefined ? 0 : 1);
      expect(register).toHaveBeenCalledTimes(pid === undefined ? 0 : 1);
      expect(unregister).not.toHaveBeenCalled();
      if (pid !== undefined) {
        expect(register.mock.calls[0]?.[0]).toBe(pid);
        expect(reap).toHaveBeenCalledWith(
          expect.objectContaining({ rootPid: pid, deadlineMs: deadline }),
        );
        child.emit("exit", null, "SIGKILL");
        expect(unregister).toHaveBeenCalledOnce();
        expect(unregister.mock.calls[0]?.[0]).toBe(registration);
      }
    },
  );

  it("registers the print probe under the run's scope marker its env carries (run-deadline/1)", async () => {
    const marker = `CLAUDEXOR_RUN_SCOPE_${"9".repeat(32)}`;
    const markers: Array<string | undefined> = [];
    // No outer run and no host process-table lookup for the synthetic PID.
    for (const key of Object.keys(process.env))
      if (key.startsWith("CLAUDEXOR_RUN_SCOPE_")) vi.stubEnv(key, undefined);
    try {
      const { child, run, starts } = startProbe(
        "/model",
        {
          platform: "win32",
          resolveBinary: () => "/fake/agy.exe",
          timeoutMs: 30_000,
          processRegistry: {
            register: (_pid, _cmd, scope) => markers.push(scope),
            unregister: () => {},
          },
          reap: async () => ({ state: "unconfirmed", survivors: [], unresolved: [] }),
        },
        42425,
        { [marker]: "1" },
      );
      child.stdout.end("ok");
      child.stderr.end();
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
      await expect(run).resolves.toMatchObject({ kind: "completed", code: 0, stdout: "ok" });
      expect(markers).toEqual([marker]);
      expect(starts[0]?.env?.[marker]).toBe("1");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("normalizes a synchronous spawn throw to spawn_failed", async () => {
    await expect(
      runAgyPrintCommand(
        "agy",
        "/model",
        {},
        {
          resolveBinary: () => "/fake/agy",
          spawnProcess: (() => {
            throw new Error("synthetic spawn throw");
          }) as never,
        },
      ),
    ).resolves.toEqual({
      kind: "failed",
      reason: "spawn_failed",
      detail: "agy print probe could not be spawned",
      stdout: "",
      stderr: "",
    });
    await expect(
      runAgyPrintCommand(
        "agy",
        "/model",
        {},
        {
          resolveBinary: () => "/fake/agy",
          spawnProcess: (() => {
            throw Object.assign(new Error("spawn /fake/agy fixture words"), { code: "EACCES" });
          }) as never,
        },
      ),
    ).resolves.toMatchObject({ detail: "agy print probe could not be spawned (EACCES)" });
  });
});

describe("shared agy print classifier", () => {
  const completed = (stdout: string, code: number | null = 0, stderr = "") =>
    classifyAgyPrintResult({ kind: "completed", code, signal: null, stdout, stderr });
  const probeDetail = (stdout: string, code: number | null = 0, stderr = ""): string => {
    const classified = completed(stdout, code, stderr);
    if (classified.kind !== "probe_failed")
      throw new Error(`expected a probe failure, got ${classified.kind}`);
    return classified.detail;
  };

  // The #709 shape: a SUCCESS envelope whose response, command and data are stdout.
  const success709 = JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    response: "fixture-model\tFixture Model\n",
    command: { name: "model", data: { id: "fixture-model" } },
  });

  it("names a SUCCESS beside a nonzero or unknown exit without the envelope (#709)", () => {
    expect(probeDetail(success709, 1, "late stderr")).toBe(
      "agy reported SUCCESS but exited nonzero (exit 1; status SUCCESS)",
    );
    expect(probeDetail(success709, null)).toBe(
      "agy reported SUCCESS without an exit code (status SUCCESS)",
    );
  });

  it("says that parsing failed, never what the cut or invalid stdout held (#709)", () => {
    const token = `sk-${"a".repeat(48)}`;
    for (const stdout of [success709.slice(0, 120), `${success709}\n${success709}`])
      expect(probeDetail(stdout, 0, `fixture stderr ${token}`)).toBe(
        "agy output was not valid JSON (exit 0)",
      );
    expect(probeDetail("", 3, "fixture stderr")).toBe("agy returned empty stdout (exit 3)");
    expect(probeDetail('["fixture body"]')).toBe("agy output was not a JSON object (exit 0)");
  });

  it.each([
    ["{}", "agy response had no status"],
    ['{"status":{"toString":0,"valueOf":0}}', "agy response had a non-string status"],
    ['{"status":["fixture body"]}', "agy response had a non-string status"],
  ])("describes an invalid status without echoing its envelope (%s)", (raw, cause) => {
    expect(probeDetail(raw, 2, "fixture stderr")).toBe(`${cause} (exit 2)`);
  });

  it("names a known status, marks any other, and quotes only a recognized vendor phrase", () => {
    expect(probeDetail('{"status":"ERROR","error":"network down"}')).toBe(
      "agy returned an unsuccessful status (exit 0; status ERROR)",
    );
    expect(probeDetail('{"status":"fixture picnic words","error":"fixture"}', 4)).toBe(
      "agy returned an unsuccessful status (exit 4; status unrecognized)",
    );
    expect(
      probeDetail('{"status":"ERROR","error":"Authentication failed or timed out: fixture"}', 1),
    ).toBe(
      "agy returned an unsuccessful status (exit 1; status ERROR): authentication failed or timed out",
    );
  });

  it("reports a signal death by its signal alone", () => {
    const classified = classifyAgyPrintResult({
      kind: "completed",
      code: null,
      signal: "SIGKILL",
      stdout: "partial",
      stderr: "fixture stderr",
    });
    expect(classified).toEqual({ kind: "probe_failed", detail: "agy exited by signal SIGKILL" });
  });

  it("accepts SUCCESS with exit 0 and names only the recognized auth rejection", () => {
    expect(completed('{"status":"SUCCESS","command":{"data":{}}}')).toEqual({
      kind: "success",
      envelope: { status: "SUCCESS", command: { data: {} } },
    });
    expect(
      completed('{"status":"ERROR","error":"authentication required. Run agy to log in"}'),
    ).toEqual({ kind: "unauthenticated", detail: "authentication required" });
    expect(
      completed('{"status":"ERROR","error":"authentication service network unavailable"}'),
    ).toEqual({
      kind: "probe_failed",
      detail: "agy returned an unsuccessful status (exit 0; status ERROR)",
    });
    // A rejection phrase under another status proves nothing about the credential.
    expect(completed('{"status":"SUCCESS","error":"token expired"}', 1).kind).toBe("probe_failed");
  });

  describe("location refusal (#793)", () => {
    const S = AGY_UNSUPPORTED_LOCATION;
    const refused = { kind: "unsupported_location", detail: S };
    // The two forms #793 quotes from agy's log, after their Go source headers.
    const quoted = [
      `Account ineligible: ${S}`,
      `Print mode: eligibility check failed: Eligibility check failed: ${S}`,
    ];
    // As the envelope's own error, the sentence alone, the second line without
    // its `Print mode: ` prefix or its inner verdict also say it.
    const stripped = `eligibility check failed: Eligibility check failed: ${S}`;
    const stated = [...quoted, S, stripped, `Eligibility check failed: ${S}`];
    const envelope = (error: unknown, status = "ERROR") =>
      JSON.stringify(error === undefined ? { status } : { status, error });
    const drained = (
      stderr: string,
      complete = true,
      stdout = envelope(undefined),
      code: number | null = 1,
    ) =>
      classifyAgyPrintResult({
        kind: "completed",
        code,
        signal: null,
        stdout,
        stderr,
        ...(complete ? { stderrComplete: true as const } : {}),
      });

    it.each(stated)("types a stated form as the vendor error at any exit: %s", (error) => {
      expect(completed(envelope(error), 1)).toEqual(refused);
      // The vendor's own answer, like an auth rejection: also at exit 0, 2 or none.
      for (const code of [0, 2, null])
        expect(completed(envelope({ message: ` ${error} ` }), code)).toEqual(refused);
    });

    it("never types a fragment, wrapped or quoted prose, another status or an auth rejection", () => {
      for (const error of [
        S.slice(0, 60),
        `Error: ${S}`,
        `"${quoted[0]}"`,
        `${S} Contact your administrator.`,
        `Account ineligible: ${S.toLowerCase()}`,
        `account ineligible: ${S}`,
        "Account ineligible: fixture other reason",
        // A second verdict is not hidden by ending in the same sentence.
        `Account ineligible: fixture other reason. ${S}`,
        `Eligibility check failed: fixture other reason. ${quoted[0]}`,
        `Error: Account ineligible: fixture other reason; ${S}`,
      ])
        expect(completed(envelope(error), 1).kind).toBe("probe_failed");
      expect(completed(envelope(`authentication required: ${S}`), 1).kind).toBe("unauthenticated");
      // A SUCCESS envelope is success or a nonzero-exit failure, never a refusal.
      expect(completed(envelope(quoted[0], "SUCCESS"), 1).kind).toBe("probe_failed");
    });

    it("weighs the envelope's error with every line the same probe wrote to stderr", () => {
      const line = `server_oauth.go:133] ${quoted[0]}`;
      const otherVerdict = "Account ineligible: fixture other reason";
      // A quoted error outranks unrelated lines, also beside a cut stream.
      expect(drained("fixture unrelated line", true, envelope(quoted[1]))).toEqual(refused);
      expect(drained("fixture cut line", false, envelope(quoted[1]))).toEqual(refused);
      // A complete stream's quoted line proves it beside no, null or generic error.
      for (const error of [undefined, null, "fixture generic failure"])
        expect(drained(line, true, envelope(error))).toEqual(refused);
      // An error this reader cannot read might say anything else.
      for (const error of [{ code: 7 }, {}, ["fixture"], 7])
        expect(drained(line, true, envelope(error)).kind).toBe("probe_failed");
      // On stderr the sentence alone or a shorter verdict proves nothing, nor refutes.
      for (const alone of [
        S,
        `printmode.go:298] Eligibility check failed: ${S}`,
        `printmode.go:298] ${stripped}`,
      ]) {
        expect(drained(alone).kind).toBe("probe_failed");
        expect(drained(alone, true, envelope(quoted[0]))).toEqual(refused);
      }
      // Conflicting evidence on either side leaves it generic, even when it
      // ends in the same sentence.
      expect(drained(otherVerdict, false, envelope(quoted[1])).kind).toBe("probe_failed");
      expect(drained(`${otherVerdict}. ${S}`, true, envelope(S)).kind).toBe("probe_failed");
      expect(drained(line, true, envelope(otherVerdict)).kind).toBe("probe_failed");
      expect(drained(line, true, envelope("authentication failed or timed out"))).toEqual({
        kind: "probe_failed",
        detail:
          "agy returned an unsuccessful status (exit 1; status ERROR): authentication failed or timed out",
      });
    });

    it("weighs only the verdict words without case, never a variant as proof alone", () => {
      // The same sentence after the same verdict words in another case is no
      // other verdict beside the vendor's own error.
      for (const variant of [
        `printmode.go:298] Print mode: eligibility check failed: ${S}`,
        `server_oauth.go:133] ACCOUNT INELIGIBLE: ${S}`,
      ]) {
        expect(drained(variant, true, envelope(S))).toEqual(refused);
        expect(drained(variant, false, envelope({ message: quoted[1] }))).toEqual(refused);
        // Neither as the error nor on stderr does a variant prove it by itself.
        expect(drained(variant).kind).toBe("probe_failed");
        const unprefixed = variant.slice(variant.indexOf("] ") + 2);
        expect(completed(envelope(unprefixed), 1).kind).toBe("probe_failed");
      }
      // The sentence itself is still exact, and other reasons still refute.
      for (const conflict of [
        `Print mode: eligibility check failed: ${S.toUpperCase()}`,
        `Print mode: eligibility check failed: fixture other reason. ${S}`,
        `account ineligible: ${S} fixture`,
      ])
        expect(drained(conflict, true, envelope(S)).kind).toBe("probe_failed");
    });

    it("reads a complete stderr through Go log headers, never a cut one", () => {
      const lines = [
        "I1212 10:00:00.000001   4242 printmode.go:494] Print mode: authenticated as fixture-account",
        `E1212 10:00:00.000002   4242 server_oauth.go:133] ${quoted[0]}`,
        `printmode.go:298] ${quoted[1]}`,
      ].join("\n");
      expect(drained(lines)).toEqual(refused);
      expect(drained(`${lines}\r\n`)).toEqual(refused);
      // A forced drain is not the whole stream.
      expect(drained(lines, false)).not.toEqual(refused);
      // A SUCCESS envelope or a signal death keeps its own meaning.
      expect(drained(lines, true, envelope(undefined, "SUCCESS"), 1).kind).toBe("probe_failed");
      expect(
        classifyAgyPrintResult({
          kind: "completed",
          code: null,
          signal: "SIGKILL",
          stdout: envelope(undefined),
          stderr: lines,
          stderrComplete: true,
        }),
      ).toEqual({ kind: "probe_failed", detail: "agy exited by signal SIGKILL" });
    });

    it("takes stderr alone only at the exit #793 reports, never 0, another or no code", () => {
      const line = `server_oauth.go:133] ${quoted[0]}`;
      // Circumstantial beside the envelope: exit 0 contradicts ERROR and a
      // missing code does not show a normal end.
      for (const code of [0, 2, null])
        expect(drained(line, true, envelope(undefined), code).kind).toBe("probe_failed");
      expect(drained(line, true, envelope("fixture generic failure"), 0)).toEqual({
        kind: "probe_failed",
        detail: "agy returned an unsuccessful status (exit 0; status ERROR)",
      });
      expect(drained(line, true, envelope(undefined), 1)).toEqual(refused);
    });

    it("lets any other eligibility verdict or known phrase in the stream make it ambiguous", () => {
      const exact = `server_oauth.go:133] ${quoted[0]}`;
      for (const other of [
        "server_oauth.go:133] Account ineligible: fixture other reason",
        "Eligibility check failed: fixture other reason",
        // A verdict counts anywhere in a line, in any case, after any prefix.
        "[fixture] account ineligible: fixture other reason",
        "authentication required. Run agy to log in",
        "Authentication failed or timed out: fixture",
      ]) {
        const classified = drained(`${exact}\n${other}`);
        expect(classified.kind).toBe("probe_failed");
        expect(JSON.stringify(classified)).not.toContain("fixture");
      }
      expect(drained("unrelated fixture stderr").kind).toBe("probe_failed");
    });
  });
});

describe("agy print command failure diagnostics", () => {
  it.each(["quiet", "partial", "unconfirmed", "natural refusal"] as const)(
    "keeps %s distinct at the physical probe's deadline",
    async (kind) => {
      vi.useFakeTimers();
      try {
        // An entirely synthetic child. Use the Windows runner policy so its
        // fake PID is never looked up in the test host's process table.
        const reap = vi.fn(async () =>
          kind === "unconfirmed"
            ? { state: "unconfirmed" as const, survivors: [1234], unresolved: [] }
            : { state: "confirmed" as const, pgids: [] },
        );
        const { child, run } = startProbe(
          "/model",
          {
            platform: "win32",
            timeoutMs: 25,
            cancelDeadlineMs: 20,
            resolveBinary: () => join(process.cwd(), "fake-agy.exe"),
            processRegistry: { register: vi.fn(), unregister: vi.fn() },
            reap,
          },
          1234,
        );
        if (kind === "partial") child.stdout.write('{"status":"ERROR"');
        child.kill = () => {
          if (kind === "natural refusal") {
            child.stdout.end('{"status":"ERROR","error":"login required"}');
            child.stderr.end();
            return child.emit("exit", 17, null);
          }
          child.stdout.end();
          child.stderr.end();
          return child.emit("exit", null, "SIGKILL");
        };
        await vi.advanceTimersByTimeAsync(25);
        await vi.advanceTimersByTimeAsync(25);
        const result = await run;
        const probe = classifyAgyModelProbeResult(result);
        expect(reap).toHaveBeenCalledTimes(1);
        if (kind === "quiet") {
          expect(result).toMatchObject({ reason: "timed_out", quietLocalTimeout: true });
          expect(probe.kind).toBe("local_timeout");
        } else if (kind === "natural refusal") {
          expect(result).toMatchObject({ kind: "completed", code: 17 });
          expect(probe).toEqual({ kind: "unauthenticated", detail: "login required" });
        } else {
          expect(result).toMatchObject({
            kind: "failed",
            reason: kind === "partial" ? "timed_out" : "termination_unconfirmed",
          });
          expect(result).not.toHaveProperty("quietLocalTimeout");
          expect(probe.kind).toBe("probe_failed");
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps the timeout and observed signal, never the partial stream, through classification", async () => {
    const { child, run } = startProbe("/model", { timeoutMs: 25 });
    child.kill = () => child.emit("exit", null, "SIGKILL");
    child.stdout.write('{"status":"SUCCESS","response":"fixture-model');
    const result = await run;
    if (result.kind !== "failed") throw new Error("expected a failed print command");
    expect(result.reason).toBe("timed_out");
    expect(result.detail).toBe("agy did not answer /model within 0.025s (signal SIGKILL)");
    expect(result.stdout).toContain("fixture-model");
    expect(classifyAgyPrintResult(result)).toEqual({ kind: "probe_failed", detail: result.detail });
  });

  it.each([null, 17])(
    "reports only exit facts observed after the abort deadline (late exit %s)",
    async (lateExit) => {
      vi.useFakeTimers();
      try {
        const controller = new AbortController();
        const { child, run } = startProbe("/quota", {
          cancelDeadlineMs: 25,
          abortSignal: controller.signal,
        });
        child.stderr.write("fixture diagnostic");
        controller.abort();
        await vi.advanceTimersByTimeAsync(25);
        if (lateExit !== null) child.emit("exit", lateExit, null);
        await vi.advanceTimersByTimeAsync(1);
        const facts = lateExit === null ? "" : " (exit 17)";
        await expect(run).resolves.toMatchObject({
          kind: "failed",
          reason: "termination_unconfirmed",
          detail:
            "agy print probe was aborted; agy print probe termination could not be confirmed" +
            facts,
          stderr: "fixture diagnostic",
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps overflow and exit 0 without disclosing the cut token", async () => {
    const { child, run } = startProbe("/quota", { maxStdoutBytes: 4 });
    child.kill = () => child.emit("exit", 0, null);
    child.stderr.write("fixture note");
    child.stdout.write(`sk-${"x".repeat(48)}`);
    const result = await run;
    expect(result).toMatchObject({ kind: "failed", reason: "output_overflow" });
    if (result.kind !== "failed") return;
    expect(result.detail).toBe(
      "agy print output exceeded its bounded stream limit on stdout (exit 0)",
    );
    expect(classifyAgyPrintResult(result).kind).toBe("probe_failed");
  });

  it("reports the asynchronous spawn error by its system code, without its words or streams", async () => {
    const { child, run } = startProbe("/model");
    child.emit("error", Object.assign(new Error("fixture spawn error"), { code: "ENOENT" }));
    child.stdout.end("fixture payload");
    child.stderr.end();
    await expect(run).resolves.toMatchObject({
      kind: "failed",
      reason: "spawn_failed",
      detail: "agy print probe could not be spawned (ENOENT)",
    });
  });
});
