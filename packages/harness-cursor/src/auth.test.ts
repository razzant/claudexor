import { readFileSync, realpathSync } from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import { runCapture, type CliRunLoopOptions } from "@claudexor/core";
import {
  cleanupCursorSmokeBase,
  createCursorAdapter,
  cursorApiSmokeFinalText,
  cursorApiSmokePassed,
  cursorStatusAuthenticated,
  cursorStatusLoggedOut,
  parseCursorModelList,
  selectCursorAuthRoute,
  shouldDiscloseCursorAutoApiRoute,
  smokeIsolatedApiKey,
} from "./index.js";
import { probeCursorNativeAuth } from "./auth.js";

const PROFILE_ENV = {
  AGENT_CLI_CREDENTIAL_STORE: "file",
  CURSOR_CONFIG_DIR: "/tmp/profile/.cursor",
};

/** A capture that never answers until its abort signal fires (the probe's own
 * budget or a caller's cancel), then reports the kill the way runCapture does. */
const untilAborted =
  (signal: NodeJS.Signals): typeof runCapture =>
  (_bin, _argv, opts = {}) =>
    new Promise((resolve) => {
      const done = () => resolve({ code: null, signal, stdout: "", stderr: "" });
      if (opts.abortSignal?.aborted) done();
      else opts.abortSignal?.addEventListener("abort", done, { once: true });
    });

const nativeProbe = (authed: boolean, probeError: string | null = null) =>
  authed
    ? ({ kind: "authenticated" } as const)
    : probeError
      ? ({ kind: "unknown", error: probeError } as const)
      : ({ kind: "loggedOut" } as const);

describe("cursor auth status parsing", () => {
  it("recognizes authenticated status text only on success", () => {
    expect(cursorStatusAuthenticated(0, "Logged in as user@example.com\n")).toBe(true);
    expect(cursorStatusAuthenticated(1, "Logged in as user@example.com\n")).toBe(false);
    expect(cursorStatusAuthenticated(0, "✓ Logged in as user@example.com\n")).toBe(true);
    expect(cursorStatusAuthenticated(0, "Authenticated\n")).toBe(true);
    expect(cursorStatusAuthenticated(0, "Account: user@example.com\n")).toBe(true);
  });

  it("rejects bare or explicitly empty account text and unknown exit-0 output", () => {
    expect(cursorStatusAuthenticated(0, "Not logged in\n")).toBe(false);
    expect(cursorStatusLoggedOut("Not logged in\n")).toBe(true);
    expect(cursorStatusAuthenticated(0, "No account configured\n")).toBe(false);
    expect(cursorStatusAuthenticated(0, "Account: none\n")).toBe(false);
    expect(cursorStatusAuthenticated(0, "Unauthenticated account\n")).toBe(false);
    expect(cursorStatusAuthenticated(0, "Authenticated: false\n")).toBe(false);
    expect(cursorStatusAuthenticated(0, "Authenticated: no\n")).toBe(false);
    expect(cursorStatusAuthenticated(0, "Logged in: false\n")).toBe(false);
    expect(cursorStatusAuthenticated(0, "Account settings are available\n")).toBe(false);
    expect(cursorStatusAuthenticated(0, "Status OK\n")).toBe(false);
    expect(cursorStatusLoggedOut("No account configured\n")).toBe(true);
    expect(cursorStatusLoggedOut("Account: none\n")).toBe(true);
    expect(cursorStatusLoggedOut("Status OK\n")).toBe(false);
  });

  it("does not persist an account principal from unrecognized status output", async () => {
    const result = await probeCursorNativeAuth(undefined, undefined, async () => ({
      code: 0,
      signal: null,
      stdout: "Account owner private@example.com is connected\n",
      stderr: "",
    }));
    expect(result).toEqual({
      kind: "unknown",
      error: "cursor-agent status returned unrecognized output (0)",
    });
    expect(result.kind === "unknown" ? result.error : null).not.toContain("private@example.com");
  });

  it("extracts only an anchored bounded email while keeping plan absent", async () => {
    for (const stdout of [
      "Logged in as user@example.com\n",
      "✓ Logged in as user@example.com\n",
      "Account: user@example.com\n",
    ]) {
      const result = await probeCursorNativeAuth(undefined, undefined, async () => ({
        code: 0,
        signal: null,
        stdout,
        stderr: "unrelated diagnostics",
      }));
      expect(result).toEqual({ kind: "authenticated", email: "user@example.com" });
      expect(result).not.toHaveProperty("plan");
    }

    const oversized = `${"a".repeat(321)}@example.com`;
    const result = await probeCursorNativeAuth(undefined, undefined, async () => ({
      code: 0,
      signal: null,
      stdout: `Logged in as ${oversized}\n`,
      stderr: "",
    }));
    expect(result).toEqual({ kind: "authenticated" });
    expect(JSON.stringify(result)).not.toContain(oversized);
  });

  it("treats a non-zero status as unknown even when stderr says logged out", async () => {
    const result = await probeCursorNativeAuth(undefined, undefined, async () => ({
      code: 1,
      signal: null,
      stdout: "",
      stderr: "Not logged in for private@example.com",
    }));
    expect(result).toEqual({ kind: "unknown", error: "cursor-agent status failed (1)" });
    expect(JSON.stringify(result)).not.toContain("private@example.com");
  });

  it("uses the profile-scoped JSON status shape, including an explicit logged-out verdict", async () => {
    const calls: string[][] = [];
    const capture = async (_bin: string, argv: string[]) => {
      calls.push(argv);
      return {
        code: 0,
        signal: null,
        stdout: JSON.stringify({ authenticated: true, account: { email: "profile@example.com" } }),
        stderr: "",
      };
    };
    await expect(
      probeCursorNativeAuth(
        { AGENT_CLI_CREDENTIAL_STORE: "file", CURSOR_CONFIG_DIR: "/tmp/profile/.cursor" },
        undefined,
        capture as never,
      ),
    ).resolves.toEqual({ kind: "authenticated", email: "profile@example.com" });
    expect(calls).toEqual([["--disable-auto-update", "status", "--format", "json"]]);

    await expect(
      probeCursorNativeAuth(
        { AGENT_CLI_CREDENTIAL_STORE: "file", CURSOR_CONFIG_DIR: "/tmp/profile/.cursor" },
        undefined,
        async () => ({
          code: 0,
          signal: null,
          stdout: JSON.stringify({ authenticated: false }),
          stderr: "",
        }),
      ),
    ).resolves.toEqual({ kind: "loggedOut" });
  });

  it("falls back once to text status when a profile-scoped binary rejects JSON output", async () => {
    const calls: string[][] = [];
    const result = await probeCursorNativeAuth(
      { AGENT_CLI_CREDENTIAL_STORE: "file", CURSOR_CONFIG_DIR: "/tmp/profile/.cursor" },
      undefined,
      (async (_bin: string, argv: string[]) => {
        calls.push(argv);
        return argv.includes("--format")
          ? { code: 2, signal: null, stdout: "", stderr: "unknown option --format" }
          : { code: 0, signal: null, stdout: "Logged in as fallback@example.com\n", stderr: "" };
      }) as never,
    );
    expect(result).toEqual({ kind: "authenticated", email: "fallback@example.com" });
    expect(calls).toEqual([
      ["--disable-auto-update", "status", "--format", "json"],
      ["--disable-auto-update", "status"],
    ]);
  });

  it("does not turn a signalled JSON probe into authenticated text fallback", async () => {
    const calls: string[][] = [];
    const result = await probeCursorNativeAuth(
      { AGENT_CLI_CREDENTIAL_STORE: "file", CURSOR_CONFIG_DIR: "/tmp/profile/.cursor" },
      undefined,
      (async (_bin: string, argv: string[]) => {
        calls.push(argv);
        return argv.includes("--format")
          ? { code: null, signal: "SIGTERM", stdout: "", stderr: "unknown option --format" }
          : { code: 0, signal: null, stdout: "Logged in as fallback@example.com\n", stderr: "" };
      }) as never,
    );
    expect(result).toEqual({ kind: "unknown", error: "cursor-agent status failed (SIGTERM)" });
    expect(calls).toEqual([["--disable-auto-update", "status", "--format", "json"]]);
  });

  it("reports a probe killed by its OWN budget timer as an unanswered, unknown login state (#363)", async () => {
    const result = await probeCursorNativeAuth(PROFILE_ENV, undefined, untilAborted("SIGKILL"), 20);
    expect(result).toEqual({
      kind: "unknown",
      error: "cursor-agent status did not answer within 0.02s (SIGKILL); login state unknown",
      timedOut: true,
    });
    // Never the logged-out verdict, which alone may carry login advice.
    expect(result.kind).not.toBe("loggedOut");
  });

  it("never reports a caller's cancellation as an unanswered probe, however long it ran (#363)", async () => {
    const caller = new AbortController();
    const pending = probeCursorNativeAuth(
      PROFILE_ENV,
      caller.signal,
      untilAborted("SIGTERM"),
      60_000,
    );
    caller.abort();
    const result = await pending;
    expect(result).toEqual({ kind: "unknown", error: "cursor-agent status failed (SIGTERM)" });
    expect(result).not.toHaveProperty("timedOut");
  });

  it("never infers a timeout from elapsed wall time: a clock step or an outside kill is not one (#363)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const result = await probeCursorNativeAuth(PROFILE_ENV, undefined, (async () => {
        // The wall clock jumps an hour and an outside actor kills the child,
        // all long before the probe's own budget could fire.
        vi.setSystemTime(Date.now() + 60 * 60_000);
        return { code: null, signal: "SIGKILL", stdout: "", stderr: "" };
      }) as never);
      expect(result).toEqual({ kind: "unknown", error: "cursor-agent status failed (SIGKILL)" });
      expect(result).not.toHaveProperty("timedOut");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["budget", "outside"])(
    "gives the legacy status retry a fresh budget (%s)",
    async (fallback) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const calls: string[][] = [];
        const signals: (AbortSignal | undefined)[] = [];
        const pending = probeCursorNativeAuth(
          PROFILE_ENV,
          undefined,
          async (bin, argv, opts) => {
            calls.push(argv);
            signals.push(opts?.abortSignal);
            if (argv.includes("--format")) {
              await new Promise((resolve) => setTimeout(resolve, 15));
              return { code: 2, signal: null, stdout: "", stderr: "unknown option --format" };
            }
            if (fallback === "outside") {
              await new Promise((resolve) => setTimeout(resolve, 10));
              return { code: null, signal: "SIGKILL", stdout: "", stderr: "" };
            }
            return untilAborted("SIGKILL")(bin, argv, opts);
          },
          20,
        );
        await vi.advanceTimersByTimeAsync(15);
        expect(calls).toEqual([
          ["--disable-auto-update", "status", "--format", "json"],
          ["--disable-auto-update", "status"],
        ]);
        expect(signals[0]?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(fallback === "outside" ? 10 : 19);
        expect(signals[1]?.aborted).toBe(false);
        if (fallback === "outside") {
          const outside = await pending;
          expect(outside).toEqual({ kind: "unknown", error: "cursor-agent status failed (2)" });
          expect(outside).not.toHaveProperty("timedOut");
        } else {
          await vi.advanceTimersByTimeAsync(1);
          expect(signals[1]?.aborted).toBe(true);
          expect(await pending).toEqual({
            kind: "unknown",
            error: "cursor-agent status did not answer within 0.02s (SIGKILL); login state unknown",
            timedOut: true,
          });
        }
        expect(calls).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("tells the owned timeout, a caller cancel and an outside SIGKILL apart on a real child (#363)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claudexor-cursor-status-child-"));
    let childIndex = 0;
    const withReadyChild = async (
      check: (capture: typeof runCapture, pid: number) => Promise<void>,
    ) => {
      const pidFile = join(dir, `pid-${childIndex++}`);
      const cleanup = new AbortController();
      let onExit: NonNullable<Parameters<typeof runCapture>[2]>["onExit"];
      // Deliberately slower than the tested 80ms budget. Start the real child
      // first: process startup and host load are not the probe cause under test.
      const script = [
        "const fs = require('node:fs')",
        `const file = ${JSON.stringify(pidFile)}`,
        "setTimeout(() => { fs.writeFileSync(file + '.tmp', String(process.pid)); fs.renameSync(file + '.tmp', file); }, 200)",
        "setInterval(() => {}, 1000)",
      ].join(";");
      const captured = runCapture(process.execPath, ["-e", script], {
        abortSignal: cleanup.signal,
        cancelSignal: "SIGTERM",
        cancelKillDelayMs: 0,
        onExit: (code, signal) => onExit?.(code, signal),
      });
      const capture: typeof runCapture = (_bin, _args, opts) => {
        onExit = opts?.onExit;
        const abort = () => cleanup.abort();
        if (opts?.abortSignal?.aborted) abort();
        else opts?.abortSignal?.addEventListener("abort", abort, { once: true });
        return captured.finally(() => opts?.abortSignal?.removeEventListener("abort", abort));
      };
      const ready = async () => {
        // Directory notifications are hints and can be missed/coalesced. Read
        // the atomic receipt itself with a fixture-only bound before arming
        // the probe budget; expiry still enters owned-child cleanup below.
        const deadline = Date.now() + 10_000;
        while (!cleanup.signal.aborted && Date.now() < deadline) {
          const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : 0;
          if (Number.isSafeInteger(pid) && pid > 1) return pid;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error("fixture child did not publish a valid PID before readiness deadline");
      };
      try {
        const pid = await Promise.race([
          ready(),
          captured.then(() => {
            throw new Error("fixture child exited before readiness");
          }),
        ]);
        await check(capture, pid);
      } finally {
        cleanup.abort();
        await captured;
      }
    };
    try {
      await withReadyChild(async (capture) => {
        expect(await probeCursorNativeAuth(PROFILE_ENV, undefined, capture, 80)).toMatchObject({
          kind: "unknown",
          timedOut: true,
        });
      });
      await withReadyChild(async (capture) => {
        const caller = new AbortController();
        const cancelled = probeCursorNativeAuth(PROFILE_ENV, caller.signal, capture, 30_000);
        caller.abort();
        const cancelledResult = await cancelled;
        expect(cancelledResult.kind).toBe("unknown");
        expect(cancelledResult).not.toHaveProperty("timedOut");
      });
      await withReadyChild(async (capture, pid) => {
        const killed = probeCursorNativeAuth(PROFILE_ENV, undefined, capture, 30_000);
        process.kill(pid, "SIGKILL");
        expect(await killed).toEqual({
          kind: "unknown",
          error: "cursor-agent status failed (SIGKILL)",
        });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not retry an ordinary non-zero probe without explicit JSON-option evidence", async () => {
    const calls: string[][] = [];
    const result = await probeCursorNativeAuth(
      { AGENT_CLI_CREDENTIAL_STORE: "file", CURSOR_CONFIG_DIR: "/tmp/profile/.cursor" },
      undefined,
      (async (_bin: string, argv: string[]) => {
        calls.push(argv);
        return {
          code: 2,
          signal: null,
          stdout: "",
          stderr: "status failed: temporary vendor transport error",
        };
      }) as never,
    );
    expect(result).toEqual({ kind: "unknown", error: "cursor-agent status failed (2)" });
    expect(calls).toEqual([["--disable-auto-update", "status", "--format", "json"]]);
  });

  it("keeps successful unrecognized profile JSON and diagnostics unknown", async () => {
    for (const result of [
      {
        code: 0,
        signal: null,
        stdout: JSON.stringify({ unexpected: "shape" }),
        stderr: "Logged in as unrelated@example.com",
      },
      { code: 0, signal: null, stdout: "not-json\nLogged in as unrelated@example.com", stderr: "" },
    ]) {
      await expect(
        probeCursorNativeAuth(
          { AGENT_CLI_CREDENTIAL_STORE: "file", CURSOR_CONFIG_DIR: "/tmp/profile/.cursor" },
          undefined,
          async () => result,
        ),
      ).resolves.toEqual({
        kind: "unknown",
        error: "cursor-agent status returned unrecognized JSON output (0)",
      });
    }
  });

  it.each(["", " "])("bounds and redacts thrown probe errors (separator %j)", async (separator) => {
    const secret = `sk-${"x".repeat(80)}`;
    const result = await probeCursorNativeAuth(undefined, undefined, async () => {
      throw new Error(`${secret}${separator}${"y".repeat(800)}`);
    });
    expect(result).toEqual({
      kind: "unknown",
      error: separator ? "[redacted] " + "y".repeat(489) : "[redacted]",
    });
  });
});

describe("cursor model inventory parsing", () => {
  it.each([
    [
      "with header",
      "Available models\n\nWarning: API route - reconnecting\ngpt-5.5-extra-high - GPT-5.5 1M Extra High\ngpt-5.5-xhigh-1M - GPT-5.5 1M XHigh\nmeta-llama/llama_3.1-70b - Llama 3.1 70B\norg:model:v2 - Vendor Model V2\ngemini-3.1-pro - Gemini 3.1 Pro\n2026-06-29T17:00:00Z - log line\n\nTip: use --model <id>\n",
      [
        ["gpt-5.5-extra-high", "GPT-5.5 1M Extra High"],
        ["gpt-5.5-xhigh-1M", "GPT-5.5 1M XHigh"],
        ["meta-llama/llama_3.1-70b", "Llama 3.1 70B"],
        ["org:model:v2", "Vendor Model V2"],
        ["gemini-3.1-pro", "Gemini 3.1 Pro"],
      ],
    ],
    [
      "without header",
      ["GPT-4 - GPT 4", "O1 - O1", "1234 - Numeric", "2026-06-29T17:00:00Z - log line"].join("\n"),
      [
        ["GPT-4", "GPT 4"],
        ["O1", "O1"],
        ["1234", "Numeric"],
      ],
    ],
  ] as const)("parses model ids and ignores timestamped log lines (%s)", (_name, output, rows) => {
    expect(parseCursorModelList(output)).toEqual(
      rows.map(([id, label]) => ({ id, label, context_window: null, routes: null })),
    );
  });
});

describe("cursor API-key smoke parsing", () => {
  it("requires the final stream-json assistant/result reply to equal exactly OK", () => {
    const env = JSON.stringify({ type: "system", apiKeySource: "env" });
    const output = [
      env,
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "thinking OK is required" }] },
      }),
      JSON.stringify({ type: "result", result: "OK" }),
    ].join("\n");
    expect(cursorApiSmokeFinalText(output)).toBe("OK");
    expect(cursorApiSmokePassed(0, output)).toBe(true);
    expect(
      cursorApiSmokePassed(
        0,
        [
          JSON.stringify({ type: "system", apiKeySource: "env" }),
          JSON.stringify({ type: "result", result: "NOT OK" }),
        ].join("\n"),
      ),
    ).toBe(false);
    expect(cursorApiSmokePassed(0, "log: OK\n")).toBe(false);
    expect(cursorApiSmokePassed(0, `${env}\nlog: OK\n`)).toBe(false);
    expect(
      cursorApiSmokePassed(
        1,
        [
          JSON.stringify({ type: "system", apiKeySource: "env" }),
          JSON.stringify({ type: "result", result: "OK" }),
        ].join("\n"),
      ),
    ).toBe(false);
  });

  it("takes the last nonempty assistant text and trims it", () => {
    expect(
      cursorApiSmokeFinalText(
        [
          JSON.stringify({
            type: "assistant",
            message: { content: [{ type: "text", text: "NOT OK" }] },
          }),
          JSON.stringify({
            type: "assistant",
            message: { content: [{ type: "text", text: " OK \n" }] },
          }),
        ].join("\n"),
      ),
    ).toBe("OK");
  });

  it("keeps API-key smoke cleanup failures best-effort", async () => {
    let attempts = 0;
    await expect(
      cleanupCursorSmokeBase("/tmp/claudexor-cursor-smoke-test", {
        retries: 1,
        sleepMs: async () => {},
        remove: () => {
          attempts += 1;
          if (attempts === 1)
            throw Object.assign(new Error("Directory not empty"), { code: "ENOTEMPTY" });
        },
      }),
    ).resolves.toBeUndefined();
    expect(attempts).toBe(2);

    await expect(
      cleanupCursorSmokeBase("/tmp/claudexor-cursor-smoke-test", {
        retries: 1,
        sleepMs: async () => {},
        remove: () => {
          throw Object.assign(new Error("Directory not empty"), { code: "ENOTEMPTY" });
        },
      }),
    ).resolves.toBeUndefined();
  });

  it("never bridges the host Keychain into the smoke home (D-U3) and requires env API-key proof", async () => {
    const base = mkdtempSync(join(tmpdir(), "claudexor-cursor-smoke-test-"));
    const realHome = mkdtempSync(join(tmpdir(), "claudexor-cursor-real-home-"));
    const previousHome = process.env.HOME;
    let smokeEnv: Record<string, string | null | undefined> | undefined;

    try {
      mkdirSync(join(realHome, "Library", "Keychains"), { recursive: true });
      process.env.HOME = realHome;

      const result = await smokeIsolatedApiKey("cursor-key", {
        makeBaseDir: () => base,
        cleanupBase: async () => {},
        runCapture: async (_cmd, _args, opts) => {
          smokeEnv = opts?.env;
          return {
            code: 0,
            signal: null,
            stdout:
              `${JSON.stringify({ type: "system", apiKeySource: "env" })}\n` +
              `${JSON.stringify({ type: "result", result: "OK" })}\n`,
            stderr: "",
          };
        },
      });

      expect(result.ok).toBe(true);
      expect(smokeEnv?.["HOME"]).toBe(join(base, "home"));
      expect(smokeEnv?.["CURSOR_API_KEY"]).toBe("cursor-key");
      // Windows keeps Cursor's user files by USERPROFILE and APPDATA: both move into
      // the smoke home there. LOCALAPPDATA, which holds the installed program, stays.
      const windows = process.platform === "win32";
      expect(smokeEnv?.["USERPROFILE"]).toBe(windows ? join(base, "home") : undefined);
      expect(smokeEnv?.["APPDATA"]).toBe(
        windows ? join(base, "home", "AppData", "Roaming") : undefined,
      );
      expect(smokeEnv).not.toHaveProperty("LOCALAPPDATA");
      // Unified account model: the host Keychain (where the retired host CLI
      // login lives) is never linked into a Claudexor env — a bridged smoke
      // could silently authenticate with the HOST login instead of the key.
      expect(existsSync(join(base, "home", "Library", "Keychains"))).toBe(false);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(base, { recursive: true, force: true });
      rmSync(realHome, { recursive: true, force: true });
    }
  });

  it("does not accept a Cursor API-key smoke that lacks env-key route proof", async () => {
    const result = await smokeIsolatedApiKey("cursor-key", {
      runCapture: async () => ({
        code: 0,
        signal: null,
        stdout: `${JSON.stringify({ type: "result", result: "OK" })}\n`,
        stderr: "",
      }),
    });

    expect(result.ok).toBe(false);
    expect(result.detail).toContain("isolated cursor-agent API-key smoke failed");
  });
});

describe("selectCursorAuthRoute", () => {
  it.each([
    ["auto", true, true, true, false, "local_session"],
    ["auto", true, true, true, true, "local_session"],
    ["auto", true, false, true, true, "local_session"],
    ["auto", true, false, false, true, "unavailable"],
    ["subscription", true, true, true, true, "local_session"],
    ["subscription", true, true, false, true, "unavailable"],
    ["api_key", false, false, true, true, "unavailable"],
    ["auto", false, false, false, false, "unavailable"],
    ["api_key", true, true, true, true, "api_key"],
    ["auto", true, true, false, true, "api_key"],
  ] as const)(
    "%s with key=%s, verified=%s, signed in=%s, scoped=%s selects %s",
    (authPreference, hasKey, apiKeyReady, nativeAuthed, scopedHome, expected) => {
      expect(
        selectCursorAuthRoute({ authPreference, hasKey, apiKeyReady, nativeAuthed, scopedHome }),
      ).toBe(expected);
    },
  );

  it("discloses every auto API-key fallback", () => {
    expect(
      shouldDiscloseCursorAutoApiRoute({
        authPreference: "auto",
        route: "api_key",
        nativeAuthed: true,
      }),
    ).toBe(true);
    expect(
      shouldDiscloseCursorAutoApiRoute({
        authPreference: "api_key",
        route: "api_key",
        nativeAuthed: true,
      }),
    ).toBe(false);
    expect(
      shouldDiscloseCursorAutoApiRoute({
        authPreference: "auto",
        route: "api_key",
        nativeAuthed: false,
      }),
    ).toBe(true);
  });
});

describe("cursor adapter auth route wiring", () => {
  const spec = (overrides: Partial<HarnessRunSpec> = {}): HarnessRunSpec =>
    HarnessRunSpec.parse({
      session_id: "s-cursor",
      intent: "review",
      prompt: "review this",
      cwd: "/repo",
      ...overrides,
    });

  it("emits fallback disclosure and runs with the prepared API-key env when native is unavailable", async () => {
    let nativeProbes = 0;
    let cliOpts: CliRunLoopOptions | undefined;
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async () => {
        nativeProbes += 1;
        return nativeProbe(false);
      },
      cursorApiKey: () => "cursor-key",
      listCursorModels: async () => [],
      smokeIsolatedApiKey: async () => ({ ok: true, detail: "ok" }),
      runCliHarness: async function* (opts: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
        cliOpts = opts;
        yield {
          type: "completed",
          session_id: opts.spec.session_id,
          ts: "2026-01-01T00:00:00.000Z",
        };
      },
    });

    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(
      spec({
        env: {
          HOME: "/tmp/scoped-home",
          CUSTOM_CA_BUNDLE: "/ca.pem",
          OPENAI_API_KEY: "must-be-scrubbed",
          CLAUDEXOR_CURSOR_API_KEY: "must-be-scrubbed",
        },
      }),
    )) {
      events.push(ev);
    }

    // D-U3: a scoped-but-not-file-store env has no native session to probe —
    // probing it would read the HOST Keychain login, which is retired.
    expect(nativeProbes).toBe(0);
    expect(cliOpts?.env?.["CUSTOM_CA_BUNDLE"]).toBe("/ca.pem");
    expect(cliOpts?.env?.["OPENAI_API_KEY"]).toBeNull();
    expect(cliOpts?.env?.["CLAUDEXOR_CURSOR_API_KEY"]).toBeNull();
    expect(cliOpts?.env?.["CURSOR_API_KEY"]).toBe("cursor-key");
    expect(events[0]).toMatchObject({
      type: "message",
      payload: {
        auth_switched: true,
        from_auth_mode: "local_session",
        to_auth_mode: "api_key",
        reason: "readiness_preferred",
      },
    });
    expect(events[0]?.text).toBeUndefined();
    expect(events.at(-1)?.type).toBe("completed");
  });

  it("keeps a FILE-STORE env on its native session without spending the API key (D-U3)", async () => {
    let smokeCalled = false;
    let cliOpts: CliRunLoopOptions | undefined;
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async () => nativeProbe(true),
      cursorApiKey: () => "cursor-key",
      listCursorModels: async () => [],
      smokeIsolatedApiKey: async () => {
        smokeCalled = true;
        return { ok: true, detail: "ok" };
      },
      runCliHarness: async function* (opts: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
        cliOpts = opts;
        yield {
          type: "completed",
          session_id: opts.spec.session_id,
          ts: "2026-01-01T00:00:00.000Z",
        };
      },
    });

    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(
      spec({
        env: {
          HOME: "/tmp/row-home",
          AGENT_CLI_CREDENTIAL_STORE: "file",
          CURSOR_API_KEY: "must-be-scrubbed",
          CLAUDEXOR_CURSOR_API_KEY: "must-be-scrubbed",
        },
      }),
    ))
      events.push(ev);

    expect(smokeCalled).toBe(false);
    expect(cliOpts?.env?.["CURSOR_API_KEY"]).toBeNull();
    expect(cliOpts?.env?.["CLAUDEXOR_CURSOR_API_KEY"]).toBeNull();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("completed");
  });

  it("reports advisory model discovery and only the default API key without probing the host", async () => {
    const nativeAuthOk = vi.fn(async () => nativeProbe(true));
    const listCursorModels = vi.fn(async () => []);
    const smokeIsolatedApiKey = vi.fn(async () => ({ ok: true, detail: "ok" }));
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      cursorApiKey: () => "cursor-key",
      nativeAuthOk,
      listCursorModels,
      smokeIsolatedApiKey,
    });
    const manifest = await adapter.discover();
    expect(manifest).toMatchObject({
      capability_profile: { auth: { preferred_source: "api_key_env" } },
      auth_modes: ["api_key"],
    });
    expect(nativeAuthOk).not.toHaveBeenCalled();
    expect(listCursorModels).not.toHaveBeenCalled();
    expect(smokeIsolatedApiKey).not.toHaveBeenCalled();
    expect(manifest.capabilities.model_inventory_absence).toBe("advisory");
    expect(manifest.capabilities.model_inventory_routes).toBeUndefined();
    expect(typeof adapter.models).toBe("function");
  });

  function scopedRuns(ttl?: number) {
    let now = 1000;
    const smoke = vi.fn(async () => ({ ok: true, detail: "ok" }));
    const launched: string[] = [];
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async () => nativeProbe(false),
      cursorApiKey: () => "cursor-key",
      listCursorModels: async () => [],
      smokeIsolatedApiKey: smoke,
      ...(ttl === undefined ? {} : { apiSmokeCacheTtlMs: ttl }),
      nowMs: () => now,
      runCliHarness: async function* (opts: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
        launched.push(opts.spec.session_id);
        yield {
          type: "completed",
          session_id: opts.spec.session_id,
          ts: "2026-01-01T00:00:00.000Z",
        };
      },
    });
    async function run(session_id: string, elapsed = 0) {
      now += elapsed;
      const events: HarnessEvent[] = [];
      for await (const ev of adapter.run(spec({ session_id, env: { HOME: "/tmp/scoped-home" } })))
        events.push(ev);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "message",
          payload: expect.objectContaining({ reason: "readiness_preferred" }),
        }),
      );
      expect(events.filter((event) => event.type === "error")).toEqual([]);
      expect(events.at(-1)?.type).toBe("completed");
    }
    return { smoke, launched, run };
  }

  it("retains a successful API-key smoke across scoped runs and a 45-minute panel", async () => {
    const { smoke, launched, run } = scopedRuns();
    await run("s-one");
    await run("s-two");
    expect(smoke).toHaveBeenCalledTimes(1);
    await run("s-three", 45 * 60_000);
    expect(smoke).toHaveBeenCalledTimes(1);
    expect(launched).toEqual(["s-one", "s-two", "s-three"]);
  });

  it("re-smokes a cached API key after the smoke cache TTL expires", async () => {
    const { smoke, launched, run } = scopedRuns(100);
    await run("s-one");
    await run("s-two", 99);
    expect(smoke).toHaveBeenCalledTimes(1);
    await run("s-three", 2);
    expect(smoke).toHaveBeenCalledTimes(2);
    expect(launched).toEqual(["s-one", "s-two", "s-three"]);
  });

  it("caches failed API-key smoke briefly to avoid repeated stale-key probes", async () => {
    let now = 1_000;
    let smokeCalls = 0;
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async () => nativeProbe(false),
      cursorApiKey: () => "stale-cursor-key",
      listCursorModels: async () => [],
      smokeIsolatedApiKey: async () => {
        smokeCalls += 1;
        return { ok: false, detail: "stale key" };
      },
      apiSmokeCacheTtlMs: 10_000,
      apiSmokeFailureCacheTtlMs: 100,
      nowMs: () => now,
    });
    const check = async () =>
      expect((await adapter.doctor({ cwd: "/repo" })).status).toBe("degraded");
    await check();
    now = 1099;
    await check();
    expect(smokeCalls).toBe(1);
    now = 1101;
    await check();
    expect(smokeCalls).toBe(2);
  });

  it("fresh doctor bypasses the inner API smoke cache without replacing it", async () => {
    let smokeCalls = 0;
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async () => nativeProbe(false),
      cursorApiKey: () => "cursor-key",
      smokeIsolatedApiKey: async () => {
        smokeCalls += 1;
        return { ok: smokeCalls !== 2, detail: `smoke-${smokeCalls}` };
      },
      apiSmokeCacheTtlMs: 60_000,
      apiSmokeFailureCacheTtlMs: 60_000,
    });

    const cached = await adapter.doctor({ cwd: "/repo", authPreference: "api_key" });
    const fresh = await adapter.doctor({ cwd: "/repo", authPreference: "api_key", fresh: true });
    const cachedAgain = await adapter.doctor({ cwd: "/repo", authPreference: "api_key" });

    expect(cached.status).toBe("ok");
    expect(fresh.status).toBe("degraded");
    expect(cachedAgain.status).toBe("ok");
    expect(smokeCalls).toBe(2);
  });

  it("probes only a file store and removes both key overrides from the native environment", async () => {
    const probedEnvs: Array<Record<string, string | null | undefined> | undefined> = [];
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async (env) => {
        probedEnvs.push(structuredClone(env));
        return nativeProbe(false);
      },
      cursorApiKey: () => "cursor-key",
      listCursorModels: async () => [],
      smokeIsolatedApiKey: async () => ({ ok: false, detail: "stale key" }),
    });

    await adapter.discover();
    await adapter.doctor({ cwd: "/repo" });

    // D-U3: neither discover nor a default doctor probes the host login at
    // all — there is nothing for a probe env to leak.
    expect(probedEnvs).toHaveLength(0);

    const fileStoreEnv = {
      HOME: "/tmp/row-home",
      AGENT_CLI_CREDENTIAL_STORE: "file",
      CURSOR_API_KEY: "scoped",
      CLAUDEXOR_CURSOR_API_KEY: "other",
    };
    await adapter.doctor({ cwd: "/repo", env: fileStoreEnv });
    expect(probedEnvs).toEqual([
      expect.objectContaining({
        HOME: "/tmp/row-home",
        CURSOR_API_KEY: null,
        CLAUDEXOR_CURSOR_API_KEY: null,
      }),
    ]);
  });

  it("the default Accounts receipt has NO host identity; a file-store env carries its row's identity (D-U3)", async () => {
    let nativeStatusCalls = 0;
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async () => {
        nativeStatusCalls += 1;
        return { kind: "authenticated", email: "row-cursor@example.test" };
      },
      cursorApiKey: () => null,
      listCursorModels: async () => [],
    });

    await adapter.discover();
    const receipt = await adapter.doctorForAccounts!({ cwd: "/repo", fresh: true });
    // The host Keychain login is never probed: no identity, no native source.
    expect(nativeStatusCalls).toBe(0);
    expect(receipt.identity).toBeNull();
    const native = receipt.report.auth_sources.find((source) => source.source === "native_session");
    expect(native).toMatchObject({ availability: "unavailable", verification: "not_run" });
    expect(native?.detail).toContain("claudexor auth login cursor");
    expect(receipt.report.reasons).toContainEqual(
      expect.stringContaining("claudexor auth login cursor"),
    );
    expect(JSON.stringify(receipt.report)).not.toMatch(/\bcursor-agent\s+login\b/i);

    // A row's file-store env proves ITS identity through the same receipt.
    const rowReceipt = await adapter.doctorForAccounts!({
      cwd: "/repo",
      fresh: true,
      env: { HOME: "/tmp/row-home", AGENT_CLI_CREDENTIAL_STORE: "file" },
    });
    expect(nativeStatusCalls).toBe(1);
    expect(rowReceipt.identity).toEqual({ email: "row-cursor@example.test" });
    expect(rowReceipt.report).toMatchObject({ harness_id: "cursor", status: "ok" });
  });

  it("uses scoped doctor env for Cursor API key readiness without probing a non-file-store native session", async () => {
    const previousHostKey = process.env.CURSOR_API_KEY;
    process.env.CURSOR_API_KEY = "host-key-must-not-be-used";
    const probedEnvs: Array<Record<string, string | null | undefined> | undefined> = [];
    const smokedKeys: string[] = [];
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async (env) => {
        probedEnvs.push(env);
        return nativeProbe(false);
      },
      listCursorModels: async () => [],
      smokeIsolatedApiKey: async (key) => {
        smokedKeys.push(key ?? "");
        return { ok: key === "scoped-key", detail: "ok" };
      },
    });

    try {
      const report = await adapter.doctor({
        cwd: "/repo",
        authPreference: "api_key",
        env: { HOME: "/tmp/scoped-home", CURSOR_API_KEY: "scoped-key" },
      });

      expect(smokedKeys).toEqual(["scoped-key"]);
      expect(report.status).toBe("ok");
      expect(report.enabled_intents).toContain("implement");
      expect(probedEnvs).toHaveLength(0);
    } finally {
      if (previousHostKey === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = previousHostKey;
    }
  });

  it("honors subscription auth preference in doctor readiness without API-key smoke", async () => {
    let smokeCalls = 0;
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async () => nativeProbe(true),
      cursorApiKey: () => "available-but-forbidden-key",
      listCursorModels: async () => [],
      smokeIsolatedApiKey: async () => {
        smokeCalls += 1;
        return { ok: true, detail: "would spend" };
      },
    });

    const report = await adapter.doctor({
      cwd: "/repo",
      authPreference: "subscription",
      env: {
        HOME: "/tmp/scoped-home",
        AGENT_CLI_CREDENTIAL_STORE: "file",
        CURSOR_API_KEY: "available-but-forbidden-key",
      },
    });

    expect(smokeCalls).toBe(0);
    expect(report.status).toBe("ok");
    expect(report.enabled_intents).toEqual([
      "plan",
      "spec",
      "implement",
      "repair",
      "create_from_scratch",
      "review",
      "verify",
      "synthesize",
      "explain",
      "audit",
    ]);
  });

  it.each([
    {
      name: "authenticated",
      probe: nativeProbe(true),
      availability: "available",
      verification: "passed",
      status: "ok",
    },
    {
      name: "logged out",
      probe: nativeProbe(false),
      availability: "unavailable",
      verification: "not_run",
      status: "unavailable",
    },
    {
      name: "probe error",
      probe: nativeProbe(false, "status transport failed"),
      availability: "unknown",
      verification: "not_run",
      status: "degraded",
    },
  ])(
    "normalizes native readiness for $name",
    async ({ name, probe, availability, verification, status }) => {
      let keyReads = 0;
      let observedSignal: AbortSignal | undefined;
      const adapter = createCursorAdapter({
        detectVersion: async () => "cursor-test",
        nativeAuthOk: async (_env, signal) => {
          observedSignal = signal;
          return probe;
        },
        cursorApiKey: () => {
          keyReads += 1;
          return "must-not-read";
        },
        listCursorModels: async () => [],
        smokeIsolatedApiKey: async () => ({ ok: true, detail: "must not run" }),
      });
      const controller = new AbortController();
      const report = await adapter.doctor({
        cwd: "/repo",
        authPreference: "subscription",
        authSource: "native_session",
        // D-U3: only a file-store env may probe a native session.
        env: { HOME: "/tmp/row-home", AGENT_CLI_CREDENTIAL_STORE: "file" },
        abortSignal: controller.signal,
      });
      expect(keyReads).toBe(0);
      expect(observedSignal).toBe(controller.signal);
      expect(report.status).toBe(status);
      expect(report.auth_sources).toEqual([
        expect.objectContaining({ source: "native_session", availability, verification }),
      ]);
      if (name === "logged out") {
        expect(report.reasons).toContainEqual(
          expect.stringContaining("claudexor auth login cursor"),
        );
        expect(JSON.stringify(report)).not.toMatch(/\bcursor-agent\s+login\b/i);
      }
    },
  );

  it.each([
    {
      key: "stale-key",
      env: { HOME: "/tmp/scoped-home" },
      reason: /^scoped Cursor HOME requires .*smoke-proven Cursor API key fallback$/,
    },
    {
      key: null,
      env: undefined,
      reason: "Cursor requires either a native session or a smoke-proven Cursor API key fallback",
    },
  ])("refuses an unavailable route before spawning (key $key)", async ({ key, env, reason }) => {
    const smokes: (string | null)[] = [];
    const launch = vi.fn();
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async () => nativeProbe(false),
      cursorApiKey: () => key,
      listCursorModels: async () => [],
      smokeIsolatedApiKey: async (value) => {
        smokes.push(value);
        return { ok: false, detail: key ? "smoke failed" : "no key" };
      },
      runCliHarness: async function* () {
        launch();
      },
    });
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(env ? spec({ env }) : spec())) events.push(ev);
    expect(smokes).toEqual(key ? [key] : []);
    expect(launch).not.toHaveBeenCalled();
    expect(events.map((e) => e.type)).toEqual(["error", "completed"]);
    expect(events[0]?.error).toMatch(reason);
  });

  it("reads the default model inventory after a successful key check", async () => {
    const calls: unknown[] = [];
    const nativeAuthOk = vi.fn(async () => nativeProbe(true));
    const adapter = createCursorAdapter({
      nativeAuthOk,
      cursorApiKey: () => "cursor-key",
      listCursorModels: async (env, cwd) => {
        calls.push(["list", env?.CURSOR_API_KEY, cwd]);
        return [
          { id: "api-model", label: "API Model", context_window: null, routes: null },
          {
            id: "gpt-5.5-extra-high",
            label: "GPT-5.5 1M Extra High",
            context_window: null,
            routes: null,
          },
        ];
      },
      smokeIsolatedApiKey: async (key) => {
        calls.push(["smoke", key]);
        return { ok: true, detail: "ok" };
      },
    });
    const models = await adapter.models?.({ cwd: "/repo" });
    expect(nativeAuthOk).not.toHaveBeenCalled();
    expect(calls).toEqual([
      ["smoke", "cursor-key"],
      ["list", "cursor-key", "/repo"],
    ]);
    expect(models).toEqual([
      { id: "api-model", label: "API Model", context_window: null, routes: null },
      {
        id: "gpt-5.5-extra-high",
        label: "GPT-5.5 1M Extra High",
        context_window: null,
        routes: null,
      },
    ]);
  });

  it("still reads the default catalog after an unsuccessful key check", async () => {
    const calls: unknown[] = [];
    const adapter = createCursorAdapter({
      nativeAuthOk: async () => nativeProbe(false),
      cursorApiKey: () => "stale-key",
      listCursorModels: async (env, cwd) => {
        calls.push(["list", env?.CURSOR_API_KEY, cwd]);
        return env?.CURSOR_API_KEY === "stale-key"
          ? [{ id: "catalog-model", label: "Catalog Model", context_window: null, routes: null }]
          : [];
      },
      smokeIsolatedApiKey: async (key) => {
        calls.push(["smoke", key]);
        return { ok: false, detail: "smoke failed" };
      },
    });
    const models = await adapter.models?.({ cwd: "/repo" });
    expect(calls).toEqual([
      ["smoke", "stale-key"],
      ["list", "stale-key", "/repo"],
    ]);
    expect(models).toEqual([
      { id: "catalog-model", label: "Catalog Model", context_window: null, routes: null },
    ]);
  });

  it("does not use clean catalog fallback for scoped route model validation", async () => {
    const modelEnvs: Array<Record<string, string | null | undefined> | undefined> = [];
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async () => nativeProbe(true),
      cursorApiKey: () => "cursor-key",
      listCursorModels: async (env) => {
        modelEnvs.push(structuredClone(env));
        if (env?.["CURSOR_API_KEY"] === "cursor-key" && !env?.["HOME"])
          return [
            { id: "catalog-model", label: "Catalog Model", context_window: null, routes: null },
          ];
        return [];
      },
      smokeIsolatedApiKey: async () => ({ ok: false, detail: "smoke failed" }),
    });

    await expect(
      adapter.models?.({
        cwd: "/repo",
        env: { HOME: "/tmp/scoped-home", AGENT_CLI_CREDENTIAL_STORE: "file" },
        authPreference: "auto",
      }),
    ).resolves.toEqual([]);
    expect(modelEnvs).toHaveLength(1);
    expect(modelEnvs[0]?.["HOME"]).toBe("/tmp/scoped-home");
    expect(modelEnvs[0]?.["CURSOR_API_KEY"]).toBeNull();
  });

  it("does not use API-key catalog fallback for explicit subscription model inventory", async () => {
    const modelEnvs: Array<Record<string, string | null | undefined> | undefined> = [];
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async () => nativeProbe(true),
      cursorApiKey: () => "available-but-forbidden-key",
      listCursorModels: async (env) => {
        modelEnvs.push(structuredClone(env));
        return [];
      },
      smokeIsolatedApiKey: async () => ({ ok: true, detail: "ok" }),
    });

    await expect(
      adapter.models?.({
        cwd: "/repo",
        env: {
          HOME: "/tmp/scoped-home",
          AGENT_CLI_CREDENTIAL_STORE: "file",
          CURSOR_API_KEY: "available-but-forbidden-key",
        },
        authPreference: "subscription",
      }),
    ).resolves.toEqual([]);
    expect(modelEnvs).toHaveLength(1);
    expect(modelEnvs[0]?.["HOME"]).toBe("/tmp/scoped-home");
    expect(modelEnvs[0]?.["CURSOR_API_KEY"]).toBeNull();
  });

  it("uses scoped native model inventory before an available API key", async () => {
    let smokeCalls = 0;
    const modelEnvs: Array<Record<string, string | null | undefined> | undefined> = [];
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async () => nativeProbe(true),
      cursorApiKey: () => "cursor-key",
      listCursorModels: async (env) => {
        modelEnvs.push(structuredClone(env));
        return env?.["CURSOR_API_KEY"] === "cursor-key"
          ? [
              {
                id: "api-review-model",
                label: "API Review Model",
                context_window: null,
                routes: null,
              },
            ]
          : [
              {
                id: "native-review-model",
                label: "Native Review Model",
                context_window: null,
                routes: null,
              },
            ];
      },
      smokeIsolatedApiKey: async () => {
        smokeCalls += 1;
        return { ok: true, detail: "ok" };
      },
    });

    await expect(
      adapter.models?.({
        cwd: "/repo",
        env: { HOME: "/tmp/scoped-home", AGENT_CLI_CREDENTIAL_STORE: "file" },
        authPreference: "auto",
      }),
    ).resolves.toEqual([
      {
        id: "native-review-model",
        label: "Native Review Model",
        context_window: null,
        routes: null,
      },
    ]);
    expect(smokeCalls).toBe(0);
    expect(modelEnvs).toHaveLength(1);
    expect(modelEnvs[0]?.["CURSOR_API_KEY"]).toBeNull();
    expect(modelEnvs[0]?.HOME).toBe("/tmp/scoped-home");
  });
});

// Release wave round-15 #1/#4: a valid cursor profile must be probe-admissible
// past a logged-out default store, and a mis-bound ref must be unavailable at
// PROBE time (never admitted then refused at run). One owner: the probe maps
// the SAME cursorProfileKeyOrRefusal resolution the run route uses.
describe("cursor credential-profile doctor probe (INV-135)", () => {
  const profile = (over: Record<string, unknown> = {}) =>
    ({
      profile_id: "acc2",
      harness_id: "cursor",
      display_name: "Second",
      credential_kind: "api_key",
      isolation_locator: null,
      secret_ref: "cursor:acc2",
      enabled: true,
      created_at: null,
      ...over,
    }) as never;

  it("a stored namespaced cursor slot is available (presence, not liveness)", async () => {
    const adapter = createCursorAdapter({
      resolveProfileSecret: (ref) => (ref === "cursor:acc2" ? "sk-cursor" : null),
    });
    const status = await adapter.probeCredentialProfile!(profile());
    expect(status).toMatchObject({
      profile_id: "acc2",
      harness_id: "cursor",
      availability: "available",
      verification: "not_run",
    });
  });

  it("a foreign or bare slot is unavailable and never read; a missing secret is unavailable", async () => {
    const reads: string[] = [];
    const adapter = createCursorAdapter({
      resolveProfileSecret: (ref) => {
        reads.push(ref);
        return null;
      },
    });
    for (const secret_ref of ["openai:acc2", "cursor"]) {
      const status = await adapter.probeCredentialProfile!(profile({ secret_ref }));
      expect(status).toMatchObject({ availability: "unavailable", verification: "failed" });
      expect(status.detail).toContain("cursor slot");
    }
    expect(reads).toEqual([]);
    const missing = await adapter.probeCredentialProfile!(profile());
    expect(missing).toMatchObject({ availability: "unavailable", verification: "not_run" });
    expect(reads).toEqual(["cursor:acc2"]);
    // config_dir_login IS a supported transport (valentine); this probe fails
    // because "/x" is an out-of-tree isolation locator, which the profile
    // route owner rejects before any vendor probe (see profile.test.ts for
    // the valid config-dir routes).
    const outOfTree = await adapter.probeCredentialProfile!(
      profile({ credential_kind: "config_dir_login", secret_ref: null, isolation_locator: "/x" }),
    );
    expect(outOfTree).toMatchObject({ availability: "unavailable", verification: "failed" });
    expect(outOfTree.detail).toContain("must live under");
  });
});

describe("models() under a pinned credential profile (INV-135 x INV-104)", () => {
  // A real directory UNDER a Claudexor-owned root: the locator is canonicalized
  // and containment-checked, so a synthetic path would refuse for the wrong
  // reason and hide the regression this pins.
  const profileHome = join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", "cursor-valentine");
  mkdirSync(profileHome, { recursive: true });
  const fileStoreProfile = {
    profile_id: "valentine",
    harness_id: "cursor",
    display_name: "Valentine",
    credential_kind: "config_dir_login" as const,
    isolation_locator: profileHome,
    secret_ref: null,
    enabled: true,
    created_at: "2026-01-01T00:00:00.000Z",
  };

  it("enumerates through the profile's own route, not the engine-default ladder", async () => {
    // The counterexample this pins: without the profile arm, `models()` fell to
    // the default ladder, which under D-U3 can only find the API-key route.
    // With no key it returned [] and the strict model gate then refused a model
    // the pinned account really offers — preflight and spawn disagreeing about
    // WHICH account they are talking about.
    const seen: Array<Record<string, unknown>> = [];
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async () => nativeProbe(true),
      cursorApiKey: () => null,
      listCursorModels: async (env, cwd) => {
        seen.push({ env: env as Record<string, unknown>, cwd });
        return [
          {
            id: "gpt-5.6-sol-xhigh",
            label: "GPT-5.6 Sol Extra High",
            context_window: null,
            routes: null,
          },
        ];
      },
      smokeIsolatedApiKey: async () => ({ ok: false, detail: "no key" }),
    });

    const models = await adapter.models?.({
      cwd: "/repo/attempt",
      env: {},
      authPreference: "auto",
      credentialProfile: fileStoreProfile,
    });

    expect(models).toEqual([
      {
        id: "gpt-5.6-sol-xhigh",
        label: "GPT-5.6 Sol Extra High",
        context_window: null,
        routes: null,
      },
    ]);
    expect(seen).toHaveLength(1);
    // The account's own HOME answered, the API key was explicitly cleared, and
    // the inventory ran in the run's cwd.
    expect(seen[0]?.cwd).toBe("/repo/attempt");
    const env = seen[0]?.env as Record<string, unknown>;
    expect(env["HOME"]).toBe(realpathSync(profileHome));
    expect(env["CURSOR_API_KEY"]).toBeNull();
  });

  it("returns an empty list after the pinned profile refuses without consulting the default account", async () => {
    const probes: unknown[] = [];
    const cursorApiKey = vi.fn(() => "default-account-key");
    const listCursorModels = vi.fn(async () => [
      { id: "leaked-from-default", label: "Leaked", context_window: null, routes: null },
    ]);
    const smokeIsolatedApiKey = vi.fn(async () => ({ ok: true, detail: "ok" }));
    const adapter = createCursorAdapter({
      nativeAuthOk: async (env) => {
        probes.push({
          home: env?.HOME,
          store: env?.AGENT_CLI_CREDENTIAL_STORE,
          key: env?.CURSOR_API_KEY,
        });
        return nativeProbe(false);
      },
      cursorApiKey,
      listCursorModels,
      smokeIsolatedApiKey,
    });

    const models = await adapter.models?.({
      cwd: "/repo",
      env: {},
      authPreference: "auto",
      credentialProfile: fileStoreProfile,
    });

    expect(probes).toEqual([{ home: realpathSync(profileHome), store: "file", key: null }]);
    expect(cursorApiKey).not.toHaveBeenCalled();
    expect(smokeIsolatedApiKey).not.toHaveBeenCalled();
    expect(listCursorModels).not.toHaveBeenCalled();
    expect(models).toEqual([]);
  });
});

describe("API smoke observation identity", () => {
  it("keeps an opaque UUID for each credential across A, B, A reads", async () => {
    const { smokeCursorApiKey } = await import("./smoke.js");
    const cache = new Map();
    const smoke = vi.fn(async (_key: string | null) => ({ ok: true, detail: "fixture" }));
    const deps = {
      smokeIsolatedApiKey: smoke,
      apiSmokeCache: cache,
      apiSmokeCacheTtlMs: 1000,
      apiSmokeFailureCacheTtlMs: 1000,
      nowMs: () => 0,
    };
    await smokeCursorApiKey(deps, "synthetic-key-a");
    const first = [...cache.keys()][0]!;
    expect(JSON.parse(first)[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(first).not.toContain("synthetic-key");
    await smokeCursorApiKey(deps, "synthetic-key-a");
    expect(smoke).toHaveBeenCalledTimes(1);
    await smokeCursorApiKey(deps, "synthetic-key-b");
    expect(smoke).toHaveBeenCalledTimes(2);
    await smokeCursorApiKey(deps, "synthetic-key-a");
    expect(smoke).toHaveBeenCalledTimes(2);
    expect(cache.has(first)).toBe(true);
    expect(cache.size).toBe(2);
  });
  it("a late answer for A never lands under B", async () => {
    const { smokeCursorApiKey } = await import("./smoke.js");
    let release!: (result: { ok: boolean; detail: string }) => void;
    const smoke = vi.fn(async (_key: string | null) => ({ ok: true, detail: "new" }));
    smoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const cache = new Map();
    const deps = {
      smokeIsolatedApiKey: smoke,
      apiSmokeCache: cache,
      apiSmokeCacheTtlMs: 1000,
      apiSmokeFailureCacheTtlMs: 1000,
      nowMs: () => 0,
    };
    const old = smokeCursorApiKey(deps, "synthetic-old");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await smokeCursorApiKey(deps, "synthetic-new");
    release({ ok: true, detail: "old" });
    await old;
    expect(cache.size).toBe(2);
    expect(await smokeCursorApiKey(deps, "synthetic-new")).toEqual({ ok: true, detail: "new" });
    expect(await smokeCursorApiKey(deps, "synthetic-old")).toEqual({ ok: true, detail: "old" });
    expect(smoke).toHaveBeenCalledTimes(2);
  });
});

describe("per-credential smoke expiry", () => {
  it("expires only the failed key and leaves fresh reads outside retained entries", async () => {
    const { smokeCursorApiKey } = await import("./smoke.js");
    let now = 0;
    const smoke = vi.fn(async (key: string | null) => ({ ok: key === "A", detail: key! }));
    const deps = {
      smokeIsolatedApiKey: smoke,
      apiSmokeCache: new Map(),
      apiSmokeCacheTtlMs: 3_600_000,
      apiSmokeFailureCacheTtlMs: 30_000,
      nowMs: () => now,
    };
    await smokeCursorApiKey(deps, "A");
    await smokeCursorApiKey(deps, "B");
    now = 29_999;
    await smokeCursorApiKey(deps, "B");
    await smokeCursorApiKey(deps, "A");
    expect(smoke.mock.calls.map(([key]) => key)).toEqual(["A", "B"]);
    now = 30_001;
    await smokeCursorApiKey(deps, "B");
    await smokeCursorApiKey(deps, "A");
    expect(smoke.mock.calls.map(([key]) => key)).toEqual(["A", "B", "B"]);
    smoke.mockResolvedValueOnce({ ok: false, detail: "fresh refusal" });
    expect((await smokeCursorApiKey(deps, "A", true)).ok).toBe(false);
    expect((await smokeCursorApiKey(deps, "A")).ok).toBe(true);
    expect(smoke.mock.calls.map(([key]) => key)).toEqual(["A", "B", "B", "A"]);
  });
});
