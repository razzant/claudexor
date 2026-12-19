import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Load Vite's native dependencies before a test changes the reported platform.
import "vitest/config";
import { CLI, cli, makeSandbox } from "./support.js";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn(), spawnSync: vi.fn() }));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  chmodSync: vi.fn(),
  mkdirSync: vi.fn(),
  mkdtempSync: vi.fn(),
  rmSync: vi.fn(),
  writeFileSync: vi.fn(),
  realpathSync: Object.assign(
    vi.fn((path: string) => path),
    {
      native: vi.fn((path: string) => path),
    },
  ),
}));

const BASE = join(tmpdir(), "cx-unit-fixture");
const LEASE_PATH = join(BASE, "c", "daemon", "claudexord.sock.writer", "active.writer");
const ABSENT = { status: "absent", path: LEASE_PATH };
const ACTIVE = {
  status: "owned",
  path: LEASE_PATH,
  pid: 101,
  capability: "capable",
  reason: "identity_match",
};
const STALE = { ...ACTIVE, capability: "proven_stale", reason: "process_missing" };

function processResult(overrides: Partial<ReturnType<typeof spawnSync>> = {}) {
  return {
    pid: 42,
    output: [null, "", ""],
    status: 0,
    signal: null,
    stdout: "",
    stderr: "",
    ...overrides,
  } as ReturnType<typeof spawnSync>;
}

function leaseResult(observation: unknown) {
  return processResult({ stdout: JSON.stringify(observation) });
}

function cleanupReceipt() {
  const call = vi
    .mocked(writeFileSync)
    .mock.calls.find(([path]) => path === join(BASE, "canary-cleanup.json"));
  expect(call, "cleanup failure must leave a root-addressed receipt").toBeDefined();
  return JSON.parse(String(call![1]));
}

function thrownReceipt(sb: ReturnType<typeof makeSandbox>) {
  try {
    sb.dispose();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const prefix = `Canary cleanup incomplete at ${BASE}: `;
    expect(error.message.startsWith(prefix)).toBe(true);
    return JSON.parse(error.message.slice(prefix.length));
  }
  expect.fail("cleanup unexpectedly succeeded");
}

beforeEach(() => {
  vi.mocked(mkdtempSync).mockReturnValue(BASE);
  vi.mocked(rmSync).mockReset();
  vi.mocked(writeFileSync).mockReset();
  vi.mocked(spawnSync).mockReset().mockReturnValue(leaseResult(ABSENT));
});
afterEach(() => vi.unstubAllEnvs(), 0);

describe("canary candidate and endpoint ownership", () => {
  it("binds the built candidate and removes only the inherited socket override", () => {
    vi.stubEnv("CLAUDEXOR_DAEMON_ENTRY", "/foreign/claudexord.js");
    vi.stubEnv("CLAUDEXOR_DAEMON_SOCK", "/foreign/daemon.sock");
    vi.stubEnv("CLAUDEXOR_MAX_CONCURRENT", "2");
    vi.stubEnv("CLAUDEXOR_HARNESS_INACTIVITY_TIMEOUT_MS", "600000");
    const sb = makeSandbox();
    expect(sb.env.CLAUDEXOR_DAEMON_ENTRY).toBe(CLI.replace(/cli\.js$/, "claudexord.js"));
    expect(sb.env).not.toHaveProperty("CLAUDEXOR_DAEMON_SOCK");
    expect(sb.env.CLAUDEXOR_CONFIG_DIR).toBe(join(BASE, "c"));
    expect(sb.env.CLAUDEXOR_MAX_CONCURRENT).toBe("2");
    expect(sb.env.CLAUDEXOR_HARNESS_INACTIVITY_TIMEOUT_MS).toBe("600000");
    cli(sb, ["agent", "fixture"], { env: { CLAUDEXOR_MAX_CONCURRENT: "3" } });
    expect(vi.mocked(spawnSync).mock.calls[0]?.[2]?.env).toMatchObject({
      CLAUDEXOR_DAEMON_ENTRY: sb.env.CLAUDEXOR_DAEMON_ENTRY,
      CLAUDEXOR_MAX_CONCURRENT: "3",
    });
    expect(process.env.CLAUDEXOR_DAEMON_ENTRY).toBe("/foreign/claudexord.js");
    expect(process.env.CLAUDEXOR_DAEMON_SOCK).toBe("/foreign/daemon.sock");
  });
});

describe("canary cleanup custody", () => {
  it.each([
    ["win32", 1],
    ["win32", 2], // Keep the configured headroom for two sequential disposals.
    ["linux", 1],
    ["darwin", 1],
  ] as const)(
    "gives %s hooks time for %i actual disposal subprocess budgets",
    async (platformName, sandboxCount) => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { ...platform, value: platformName });
      try {
        vi.resetModules();
        const { default: config } = await import("../../../vitest.canary.config.js");
        for (let i = 0; i < sandboxCount; i++) {
          vi.mocked(spawnSync)
            .mockReturnValueOnce(leaseResult(ACTIVE))
            .mockReturnValueOnce(processResult())
            .mockReturnValueOnce(leaseResult(ABSENT));
          makeSandbox().dispose();
        }
        expect(spawnSync).toHaveBeenCalledTimes(3 * sandboxCount);
        const subprocessBudget = vi
          .mocked(spawnSync)
          .mock.calls.reduce((total, [, , options]) => total + (options?.timeout ?? 0), 0);
        expect(config.test?.hookTimeout).toBeGreaterThan(subprocessBudget);
        if (platformName !== "win32") expect(config.test?.hookTimeout).toBe(60_000);
      } finally {
        Object.defineProperty(process, "platform", platform);
        vi.resetModules();
      }
    },
  );
  it.each([
    ["never started or already stopped", ABSENT],
    ["a proven-stale prior owner", STALE],
  ])("removes a fixture with %s and makes repeated disposal a no-op", (_label, lease) => {
    vi.mocked(spawnSync).mockReturnValue(leaseResult(lease));
    const sb = makeSandbox();
    sb.dispose();
    sb.dispose();
    expect(spawnSync).toHaveBeenCalledTimes(1);
    const [node, args, options] = vi.mocked(spawnSync).mock.calls[0]!;
    expect(node).toBe(process.execPath);
    expect(args?.slice(0, 2)).toEqual(["--input-type=module", "--eval"]);
    expect(options).toMatchObject({
      env: sb.env,
      cwd: sb.repo,
      timeout: process.platform === "win32" ? 65_000 : 10_000,
    });
    expect(rmSync).toHaveBeenCalledExactlyOnceWith(BASE, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 200,
    });
  });

  it("stops the daemon but keeps the fixture when asked to keep its files", () => {
    vi.mocked(spawnSync)
      .mockReturnValueOnce(leaseResult(ACTIVE))
      .mockReturnValueOnce(processResult())
      .mockReturnValueOnce(leaseResult(ABSENT));
    const sb = makeSandbox();
    sb.dispose({ keepFiles: true });
    expect(spawnSync).toHaveBeenCalledTimes(3);
    expect(vi.mocked(spawnSync).mock.calls[1]?.[1]).toEqual([CLI, "daemon", "stop", "--json"]);
    expect(rmSync).not.toHaveBeenCalled();
  });

  it.each([ABSENT, { ...STALE, pid: 202 }])(
    "removes after successful stop only when the current lease is inactive: %j",
    (after) => {
      vi.mocked(spawnSync)
        .mockReturnValueOnce(leaseResult(ACTIVE))
        .mockReturnValueOnce(processResult())
        .mockReturnValueOnce(leaseResult(after));
      const sb = makeSandbox();
      sb.dispose();
      expect(spawnSync).toHaveBeenCalledTimes(3);
      expect(vi.mocked(spawnSync).mock.calls[1]).toEqual([
        process.execPath,
        [CLI, "daemon", "stop", "--json"],
        {
          env: sb.env,
          cwd: sb.repo,
          encoding: "utf8",
          timeout: process.platform === "win32" ? 95_000 : 30_000,
        },
      ]);
      expect(rmSync).toHaveBeenCalledOnce();
      expect(
        vi
          .mocked(writeFileSync)
          .mock.calls.some(([path]) => String(path).endsWith("canary-cleanup.json")),
      ).toBe(false);
    },
  );

  it.each([
    ["nonzero exit", { status: 1 }],
    ["missing exit", { status: null }],
    ["signal", { status: 0, signal: "SIGTERM" as const }],
    ["timeout", { status: 0, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) }],
    [
      "missing-token refusal",
      { status: 1, stdout: JSON.stringify({ ok: false, message: "daemon not initialized" }) },
    ],
  ])("retains the root and stop facts on %s, regardless of CLI prose", (_label, stop) => {
    const stdout = "stdout" in stop ? stop.stdout : "claudexord stopped";
    vi.mocked(spawnSync)
      .mockReturnValueOnce(leaseResult(ACTIVE))
      .mockReturnValueOnce(processResult({ ...stop, stdout }));
    const sb = makeSandbox();
    expect(thrownReceipt(sb).failure.message).toBe("daemon stop did not complete successfully");
    expect(rmSync).not.toHaveBeenCalled();
    expect(cleanupReceipt()).toMatchObject({
      base: BASE,
      configDir: sb.configDir,
      daemonEntry: sb.env.CLAUDEXOR_DAEMON_ENTRY,
      before: ACTIVE,
      stop: {
        status: stop.status,
        stdout,
        signal: "signal" in stop ? stop.signal : null,
        ...("error" in stop ? { error: { code: "ETIMEDOUT", message: "timed out" } } : {}),
      },
    });
  });

  // Windows `daemon stop` pins its target with the strict inspection before any shutdown
  // request, so a slow birth reader spends the allowance first. Durations are simulated
  // against the timeout the stop receives; nothing sleeps.
  it.each([
    ["one capped birth read", 30_000 + 20_000, true],
    ["two capped reads of a changing record", 2 * 30_000 + 20_000, true],
    ["a stop that never returns", Number.POSITIVE_INFINITY, false],
  ])("bounds a slow Windows birth reader before shutdown: %s", (_label, stopMs, completes) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      const timedOut = Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" });
      vi.mocked(spawnSync)
        .mockReturnValueOnce(leaseResult(ACTIVE))
        .mockImplementationOnce((_command, _args, options) =>
          (options?.timeout ?? 0) >= stopMs
            ? processResult()
            : processResult({ status: null, signal: "SIGTERM", error: timedOut }),
        )
        .mockReturnValueOnce(leaseResult(ABSENT));
      const sb = makeSandbox();
      if (completes) {
        sb.dispose();
        expect(rmSync).toHaveBeenCalledOnce();
      } else {
        expect(() => sb.dispose()).toThrow(`Canary cleanup incomplete at ${BASE}`);
        expect(rmSync).not.toHaveBeenCalled();
        expect(cleanupReceipt()).toMatchObject({
          before: ACTIVE,
          stop: { error: { code: "ETIMEDOUT" } },
        });
      }
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("retains the root and records a thrown stop-launch error", () => {
    vi.mocked(spawnSync)
      .mockReturnValueOnce(leaseResult(ACTIVE))
      .mockImplementationOnce(() => {
        throw Object.assign(new Error("stop executable unavailable"), { code: "ENOENT" });
      });
    const sb = makeSandbox();
    expect(() => sb.dispose()).toThrow("stop executable unavailable");
    expect(rmSync).not.toHaveBeenCalled();
    expect(cleanupReceipt().failure).toEqual({
      message: "stop executable unavailable",
      code: "ENOENT",
    });
  });

  it.each([
    { ...ACTIVE, pid: 202 },
    { ...ACTIVE, pid: 202, capability: "unknown", reason: "identity_unavailable" },
    { status: "unknown", path: LEASE_PATH, reason: "owner_malformed" },
  ])("retains a live/unknown successor after exit 0: %j", (after) => {
    vi.mocked(spawnSync)
      .mockReturnValueOnce(leaseResult(ACTIVE))
      .mockReturnValueOnce(processResult({ stdout: "claudexord stopped" }))
      .mockReturnValueOnce(leaseResult(after));
    const sb = makeSandbox();
    expect(() => sb.dispose()).toThrow("writer-lease activity remains live or unknown");
    expect(rmSync).not.toHaveBeenCalled();
    expect(cleanupReceipt()).toMatchObject({ before: ACTIVE, after, stop: { status: 0 } });
    // Retention is retryable after a later independently confirmed stopped state.
    vi.mocked(spawnSync).mockReturnValue(leaseResult(ABSENT));
    sb.dispose();
    expect(rmSync).toHaveBeenCalledOnce();
  });

  // Even well-formed "absent" output cannot clear a failed inspection.
  it.each([
    ["nonzero exit", { status: 1 }, /inspection failed: .*"status":1/],
    ["missing exit", { status: null }, /inspection failed: .*"status":null/],
    [
      "killed",
      { status: null, signal: "SIGKILL" as const },
      /inspection failed: .*"signal":"SIGKILL"/,
    ],
    [
      "signal with exit zero",
      { signal: "SIGKILL" as const },
      /inspection failed: .*"signal":"SIGKILL"/,
    ],
    [
      "timeout",
      { error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) },
      /inspection failed: .*ETIMEDOUT/,
    ],
    ["invalid JSON", { stdout: "unreadable observation" }, /\S/],
    ["no path", { stdout: JSON.stringify({ status: "absent" }) }, /invalid observation/],
  ])(
    "retains the root when lease inspection cannot prove ownership: %s",
    (_label, inspection, reason) => {
      vi.mocked(spawnSync).mockReturnValue(
        processResult({ stdout: JSON.stringify(ABSENT), ...inspection }),
      );
      const sb = makeSandbox();
      expect(() => sb.dispose()).toThrow(`Canary cleanup incomplete at ${BASE}`);
      expect(spawnSync).toHaveBeenCalledOnce();
      expect(rmSync).not.toHaveBeenCalled();
      expect(cleanupReceipt().failure.message).toMatch(reason);
    },
  );

  it("keeps successful stop evidence when the final ownership observation fails", () => {
    vi.mocked(spawnSync)
      .mockReturnValueOnce(leaseResult(ACTIVE))
      .mockReturnValueOnce(processResult())
      .mockReturnValueOnce(processResult({ status: null, signal: "SIGKILL" }));
    const sb = makeSandbox();
    expect(() => sb.dispose()).toThrow("writer-lease inspection failed");
    expect(rmSync).not.toHaveBeenCalled();
    expect(cleanupReceipt()).toMatchObject({ before: ACTIVE, stop: { status: 0 } });
    expect(cleanupReceipt().failure.message).toContain('"signal":"SIGKILL"');
  });

  it("reports failed directory removal instead of silently accepting residue", () => {
    vi.mocked(rmSync).mockImplementation(() => {
      throw Object.assign(new Error("directory busy"), { code: "EBUSY" });
    });
    const sb = makeSandbox();
    expect(() => sb.dispose()).toThrow("directory busy");
    expect(cleanupReceipt()).toMatchObject({ before: ABSENT, failure: { code: "EBUSY" } });
  });

  it("keeps the receipt in the thrown failure if writing it is unavailable", () => {
    const sb = makeSandbox();
    vi.mocked(spawnSync).mockReturnValue(processResult({ status: 1 }));
    vi.mocked(writeFileSync).mockImplementation(() => {
      throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    });
    expect(thrownReceipt(sb)).toMatchObject({
      failure: { message: expect.stringContaining("writer-lease inspection failed") },
      receiptWriteFailure: { message: "no space", code: "ENOSPC" },
    });
    expect(rmSync).not.toHaveBeenCalled();
  });
});
