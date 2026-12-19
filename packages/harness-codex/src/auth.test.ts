import { expectStrictAuthRoute } from "../../core/src/test-support/strict-auth-route.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import { processTiming } from "@claudexor/util";
import type { CliRunLoopOptions } from "@claudexor/core";
import {
  CODEX_FILE_AUTH_OVERRIDE,
  codexAuthModeAt,
  codexExecArgs,
  codexNativeEnv,
  createCodexAdapter,
  defaultNativeCodexHome,
  ensureCodexApiAuth,
  probeLogin,
  selectCodexRunAuthRoute,
} from "./index.js";
import { missingCliError, missingCliReport } from "./missing-cli.js";

/**
 * Effort discovery is probed in the RUN's resolved env, so an unstubbed adapter
 * would spawn a real `codex app-server` into the isolated CODEX_HOME these tests
 * create. Auth routing does not need a live catalog; a null probe leaves the
 * recorded snapshot answering.
 */
const NO_EFFORT_PROBE = { probeEfforts: async () => null } as const;

describe("Codex strict runtime auth routing", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codex-native-root-"));
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", root);
    vi.stubEnv("CLAUDEXOR_CODEX_NATIVE_HOME", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }, 0); // synchronous cleanup (#376)

  it("REFUSES a CLAUDEXOR_CODEX_NATIVE_HOME override that escapes the Claudexor config root (A4)", () => {
    // A sibling of the config root — the codex child could mutate an arbitrary
    // home. The containment guard must throw, not silently honor it.
    expect(() =>
      defaultNativeCodexHome({ CLAUDEXOR_CODEX_NATIVE_HOME: join(root, "..", ".codex") }),
    ).toThrow(/must stay inside/);
  });

  it("the default native home is unchanged when no override is set anywhere", () => {
    const withoutOverride = { HOME: "/scoped/home" };
    expect(defaultNativeCodexHome(withoutOverride)).toBe(join(root, "native", "codex"));
    expect(defaultNativeCodexHome()).toBe(join(root, "native", "codex"));
  });

  it("the doctor probe inspects the override home when it rides the spec env only", async () => {
    // The override must stay inside the Claudexor config root (A4 containment).
    const loggedIn = join(root, "native", "codex", "override");
    mkdirSync(loggedIn, { recursive: true });
    writeFileSync(
      join(loggedIn, "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", tokens: {} }),
    );
    let probeEnv: Record<string, string | null | undefined> | undefined;
    const adapter = createCodexAdapter({
      detectVersion: async () => "codex 0.144.1",
      ...NO_EFFORT_PROBE,
      probeLogin: async (_bin, options) => {
        probeEnv = options?.env;
        return { authed: true, method: "chatgpt", probeError: null };
      },
      hasApiKey: () => false,
      codexApiKey: () => undefined,
      smokeIsolatedApiKey: async () => ({ ok: false, detail: "x" }),
    });
    const env = { HOME: "/scoped/home", CLAUDEXOR_CODEX_NATIVE_HOME: loggedIn };
    expect(defaultNativeCodexHome(env)).toBe(loggedIn);
    expect(codexNativeEnv(env).CODEX_HOME).toBe(loggedIn);
    await adapter.doctor({
      cwd: "/repo",
      env,
      authPreference: "subscription",
      authSource: "native_session",
      fresh: true,
    });
    expect(probeEnv?.CODEX_HOME).toBe(loggedIn);
  });

  it("does not fall back for explicit routes and keeps auto subscription-first", () => {
    expectStrictAuthRoute(selectCodexRunAuthRoute);
  });
});

/** Fake `codex` binary printing a canned login-status verdict. */
function fakeCodexBin(dir: string, script: string): string {
  const bin = join(dir, "codex-fake");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

const KEY_VARS = [
  "CODEX_HOME",
  "CLAUDEXOR_CODEX_API_KEY",
  "CODEX_API_KEY",
  "OPENAI_API_KEY",
  "CLAUDEXOR_DISABLE_STORED_SECRETS",
] as const;

describe("ensureCodexApiAuth", () => {
  let home: string;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "codex-home-"));
    saved = Object.fromEntries(KEY_VARS.map((k) => [k, process.env[k]]));
    for (const k of KEY_VARS) delete process.env[k];
    process.env.CLAUDEXOR_DISABLE_STORED_SECRETS = "1";
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    for (const k of KEY_VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

  it("seeds api_key auth.json into an isolated CODEX_HOME", () => {
    process.env.OPENAI_API_KEY = "sk-test-123";
    ensureCodexApiAuth({ CODEX_HOME: home });
    const authPath = join(home, "auth.json");
    expect(existsSync(authPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(authPath, "utf8"));
    expect(parsed).toEqual({ auth_mode: "apikey", OPENAI_API_KEY: "sk-test-123" });
  });

  it("prefers CLAUDEXOR_CODEX_API_KEY over OPENAI_API_KEY", () => {
    process.env.OPENAI_API_KEY = "sk-generic";
    process.env.CLAUDEXOR_CODEX_API_KEY = "sk-scoped";
    ensureCodexApiAuth({ CODEX_HOME: home });
    const parsed = JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));
    expect(parsed.OPENAI_API_KEY).toBe("sk-scoped");
  });

  it("does not seed the ambient CODEX_HOME without an explicit destination", () => {
    process.env.OPENAI_API_KEY = "sk-test-123";
    process.env.CODEX_HOME = home;
    for (const env of [undefined, {}]) {
      ensureCodexApiAuth(env);
      expect(existsSync(join(home, "auth.json"))).toBe(false);
    }
  });

  it("is a no-op when no api key is available", () => {
    ensureCodexApiAuth({ CODEX_HOME: home });
    expect(existsSync(join(home, "auth.json"))).toBe(false);
  });

  it("does not overwrite an existing auth.json (respects native login)", () => {
    const authPath = join(home, "auth.json");
    const previous = JSON.stringify({ auth_mode: "chatgpt", tokens: { id: "preexisting" } });
    writeFileSync(authPath, previous);
    process.env.OPENAI_API_KEY = "sk-test-123";
    ensureCodexApiAuth({ CODEX_HOME: home });
    expect(readFileSync(authPath, "utf8")).toBe(previous);
  });
});

describe("Codex legacy exec arguments", () => {
  it("discloses its argv spelling, including the resume form", () => {
    const exec = createCodexAdapter({ runCliHarness: async function* () {} });
    const spec = (access: string, resume_session_id?: string) =>
      HarnessRunSpec.parse({
        session_id: "s-codex-native-access",
        intent: "implement",
        prompt: "go",
        cwd: "/repo",
        access,
        resume_session_id,
      });
    const readonly = spec("readonly");
    expect(exec.nativeAccess?.(readonly)).toBe("--sandbox read-only");
    const fresh = codexExecArgs(readonly);
    expect(fresh).toContain("--sandbox");
    expect(fresh[fresh.indexOf("--sandbox") + 1]).toBe("read-only");

    const resumed = spec("workspace_write", "thread-1");
    expect(exec.nativeAccess?.(resumed)).toBe('-c sandbox_mode="workspace-write"');
    const args = codexExecArgs(resumed);
    expect(args[args.indexOf('sandbox_mode="workspace-write"') - 1]).toBe("-c");

    const inherited = spec("inherit_native");
    expect(exec.nativeAccess?.(inherited)).toBeNull();
    expect(
      codexExecArgs(inherited).some(
        (arg) => arg === "--sandbox" || arg.startsWith("sandbox_mode="),
      ),
    ).toBe(false);
  });

  it("emits `exec resume <id>` args when resuming a native session", () => {
    const args = codexExecArgs({
      access: "workspace_write",
      model_hint: null,
      effort_hint: null,
      external_context_policy: "auto",
      attachments: [],
      browser: null,
      prompt: "follow up",
      resume_session_id: "th-123",
    });
    expect(args.slice(0, 4)).toEqual(["exec", "resume", "th-123", "--json"]);
    expect(args).toContain(CODEX_FILE_AUTH_OVERRIDE);
    expect(args[args.length - 1]).toBe("-");
    expect(args).not.toContain("follow up");
  });

  it("forwards model and reasoning effort as separate Codex config", () => {
    expect(
      codexExecArgs({
        access: "readonly",
        model_hint: "gpt-5.5",
        effort_hint: "xhigh",
        external_context_policy: "cached",
        attachments: [],
        browser: null,
        prompt: "review",
      }),
    ).toEqual([
      "exec",
      "--json",
      "-c",
      CODEX_FILE_AUTH_OVERRIDE,
      "-c",
      'project_doc_fallback_filenames=["CLAUDE.md"]',
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "-m",
      "gpt-5.5",
      "-c",
      'model_reasoning_effort="xhigh"',
      "-c",
      'web_search="cached"',
      "-",
    ]);
  });
});

describe("codexAuthModeAt (route evidence from codex's own auth.json)", () => {
  it("maps the file's typed auth_mode to the engine AuthMode values", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-authmode-"));
    try {
      writeFileSync(join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: {} }));
      expect(codexAuthModeAt(home)).toBe("local_session");
      writeFileSync(
        join(home, "auth.json"),
        JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-x" }),
      );
      expect(codexAuthModeAt(home)).toBe("api_key");
      writeFileSync(join(home, "auth.json"), JSON.stringify({ auth_mode: "quantum" }));
      expect(codexAuthModeAt(home)).toBeNull(); // unknown mode: undisclosed, never guessed
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("returns null when auth.json is absent or unreadable", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-authmode-empty-"));
    try {
      expect(codexAuthModeAt(home)).toBeNull();
      writeFileSync(join(home, "auth.json"), "not-json{");
      expect(codexAuthModeAt(home)).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("probeLogin (native-session probe vs probe failure)", () => {
  let dir: string;
  let previousConfigDir: string | undefined;
  let previousNativeHome: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "codex-probe-"));
    previousConfigDir = process.env.CLAUDEXOR_CONFIG_DIR;
    previousNativeHome = process.env.CLAUDEXOR_CODEX_NATIVE_HOME;
    process.env.CLAUDEXOR_CONFIG_DIR = join(dir, "claudexor");
    delete process.env.CLAUDEXOR_CODEX_NATIVE_HOME;
  });

  afterEach(() => {
    if (previousConfigDir === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = previousConfigDir;
    if (previousNativeHome === undefined) delete process.env.CLAUDEXOR_CODEX_NATIVE_HOME;
    else process.env.CLAUDEXOR_CODEX_NATIVE_HOME = previousNativeHome;
    rmSync(dir, { recursive: true, force: true });
  }, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

  it("scrubs provider credentials and endpoint redirects from the native login-status probe", async () => {
    const previousKey = process.env.OPENAI_API_KEY;
    const previousBase = process.env.OPENAI_BASE_URL;
    process.env.OPENAI_API_KEY = "must-not-reach-probe";
    process.env.OPENAI_BASE_URL = "https://redirect.invalid";
    try {
      const bin = fakeCodexBin(
        dir,
        `[ -z "$OPENAI_API_KEY" ] && [ -z "$OPENAI_BASE_URL" ] || exit 9\necho 'Logged in using ChatGPT'; exit 0`,
      );
      expect(await probeLogin(bin)).toEqual({ authed: true, method: "chatgpt", probeError: null });
    } finally {
      if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previousKey;
      if (previousBase === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = previousBase;
    }
  });

  it("'Not logged in' on a failing exit is a clean logged-out verdict, not a probe error", async () => {
    const bin = fakeCodexBin(dir, 'echo "Not logged in" >&2; exit 1');
    expect(await probeLogin(bin)).toEqual({
      authed: false,
      method: "logged_out",
      probeError: null,
    });
  });

  it("a config-load failure is a PROBE ERROR, never silently 'not logged in'", async () => {
    // The live regression: a stale pinned codex 0.137 shim + a config.toml
    // written for 0.142 ("unknown variant `ultra`") reported the logged-in
    // subscription as logged out.
    const bin = fakeCodexBin(
      dir,
      'echo "Error loading configuration: config.toml:3:26: unknown variant \\`ultra\\`" >&2; exit 1',
    );
    const r = await probeLogin(bin);
    expect(r.authed).toBe(false);
    expect(r.method).toBe("unknown");
    expect(r.probeError).toContain("unknown variant");
  });

  it("a missing binary is a probe error", async () => {
    const r = await probeLogin(join(dir, "does-not-exist"));
    expect(r.authed).toBe(false);
    expect(r.method).toBe("unknown");
    expect(r.probeError).toBeTruthy();
  });

  it("classifies API-key and access-token status without accepting either as native", async () => {
    const api = fakeCodexBin(dir, 'echo "Logged in using an API key"; exit 0');
    expect(await probeLogin(api)).toEqual({ authed: true, method: "api_key", probeError: null });
    const access = fakeCodexBin(dir, 'echo "Logged in using access token"; exit 0');
    expect(await probeLogin(access)).toEqual({
      authed: true,
      method: "access_token",
      probeError: null,
    });
  }, 10_000);

  it.each(["Logged in somehow", "ChatGPT authentication unavailable", "Use ChatGPT to log in"])(
    "reports unrecognized login status for %s despite exit 0",
    async (line) => {
      const result = await probeLogin(fakeCodexBin(dir, `echo "${line}"; exit 0`));
      expect(result).toMatchObject({ authed: false, method: "unknown" });
      expect(result.probeError).toContain("unrecognized login status");
      expect(result.probeError).toContain(line);
    },
  );

  it("uses the independent native CODEX_HOME, file storage, and hard-cancel options", async () => {
    const controller = new AbortController();
    let captured: Record<string, unknown> | undefined;
    let capturedArgs: string[] = [];
    const count = () =>
      processTiming.facts().work.find((row) => row.kind === "process.launch")?.lifetime.count ?? 0;
    const before = count();
    const result = await probeLogin("/fake/codex", {
      env: { HOME: "/scoped/home", CODEX_HOME: "/must/not/win", OPENAI_API_KEY: "secret" },
      abortSignal: controller.signal,
      runCapture: async (_cmd, args, options) => {
        capturedArgs = args;
        captured = options as unknown as Record<string, unknown>;
        return { code: 0, signal: null, stdout: "Logged in using ChatGPT\n", stderr: "" };
      },
    });
    expect(count() - before).toBe(1);
    expect(result.method).toBe("chatgpt");
    expect((captured?.env as Record<string, unknown>).HOME).toBe("/scoped/home");
    expect((captured?.env as Record<string, unknown>).CODEX_HOME).toBe(defaultNativeCodexHome());
    expect((captured?.env as Record<string, unknown>).OPENAI_API_KEY).toBeNull();
    expect(capturedArgs).toEqual(["-c", CODEX_FILE_AUTH_OVERRIDE, "login", "status"]);
    expect(captured?.abortSignal).toBe(controller.signal);
    expect(captured?.cancelSignal).toBe("SIGTERM");
    expect(captured?.cancelKillDelayMs).toBe(0);
  });
});

describe("Codex transport-aware native doctor", () => {
  it("probes only native_session in the exact host-user context without API smoke", async () => {
    let smokeCalls = 0;
    let probeEnv: Record<string, string | null | undefined> | undefined;
    const adapter = createCodexAdapter({
      detectVersion: async () => "codex 0.144.1",
      ...NO_EFFORT_PROBE,
      probeLogin: async (_bin, options) => {
        probeEnv = options?.env;
        return { authed: true, method: "chatgpt", probeError: null };
      },
      hasApiKey: () => true,
      codexApiKey: () => "api-key",
      smokeIsolatedApiKey: async () => {
        smokeCalls += 1;
        return { ok: true, detail: "must not run" };
      },
    });

    const report = await adapter.doctor({
      cwd: "/repo",
      env: { HOME: "/scoped/home", CODEX_HOME: "/scoped/codex" },
      authPreference: "subscription",
      authSource: "native_session",
      fresh: true,
    });

    expect(smokeCalls).toBe(0);
    expect(probeEnv?.HOME).toBe("/scoped/home");
    expect(probeEnv?.CODEX_HOME).toBe(defaultNativeCodexHome());
    expect(report.auth_sources).toEqual([
      expect.objectContaining({
        source: "native_session",
        availability: "available",
        verification: "passed",
      }),
    ]);
    const manifest = await adapter.discover();
    expect(manifest).toMatchObject({
      capability_profile: {
        auth: {
          supported_sources: ["native_session", "provider_auth_file"],
          credential_transports: expect.arrayContaining([
            { source: "native_session", kind: "config_file", relocatable_by: ["CONFIG_DIR"] },
          ]),
        },
        isolation: { supported_containment: expect.arrayContaining(["host_user_context"]) },
        // turn/steer into the active turn, recorded on codex-cli 0.156.1
        // (fixtures/app-server/recorded-steer-0.156.1.jsonl).
        live_input: "mid_turn",
      },
    });
    expect(manifest.capability_profile.auth.credential_transports).not.toContainEqual({
      source: "native_session",
      kind: "os_keychain",
      relocatable_by: [],
    });
  });

  it("runs native Codex against the same vendor-owned home the probe verified", async () => {
    let probeEnv: Record<string, string | null | undefined> | undefined;
    let cliOptions: CliRunLoopOptions | undefined;
    const adapter = createCodexAdapter({
      detectVersion: async () => "codex 0.144.1",
      ...NO_EFFORT_PROBE,
      probeLogin: async (_bin, options) => {
        probeEnv = options?.env;
        return { authed: true, method: "chatgpt", probeError: null };
      },
      hasApiKey: () => true,
      codexApiKey: () => "api-key",
      runCliHarness: async function* (options: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
        cliOptions = options;
        yield {
          type: "completed",
          session_id: options.spec.session_id,
          ts: "2026-01-01T00:00:00.000Z",
        };
      },
    });
    const spec = HarnessRunSpec.parse({
      session_id: "codex-native-run",
      intent: "review",
      prompt: "review",
      cwd: "/repo",
      env: { HOME: "/scoped/home", CODEX_HOME: "/scoped/codex" },
      auth_preference: "auto",
    });

    for await (const _event of adapter.run(spec)) {
      // drain
    }

    expect(probeEnv?.HOME).toBe("/scoped/home");
    expect(probeEnv?.CODEX_HOME).toBe(defaultNativeCodexHome());
    expect(cliOptions?.env?.HOME).toBe("/scoped/home");
    expect(cliOptions?.env?.CODEX_HOME).toBe(defaultNativeCodexHome());
    expect(cliOptions?.env?.OPENAI_API_KEY).toBeNull();
    expect(cliOptions?.input).toBe("review");
    expect(cliOptions?.args).not.toContain("review");
  });
});

describe("Codex missing-CLI diagnosis", () => {
  it("discloses a broken preferred entry without rejecting the working fallback", async () => {
    const advisory = "Using /fixture/codex; skipped /preferred/codex (symlink target is missing)";
    const adapter = createCodexAdapter({
      ...NO_EFFORT_PROBE,
      detectVersion: async () => "codex-cli 0.156.1",
      brokenInstallAdvisory: () => advisory,
      probeLogin: async () => ({ authed: true, method: "chatgpt", probeError: null }),
      hasApiKey: () => false,
    });
    const report = await adapter.doctor({ cwd: "/fixture", authPreference: "subscription" });
    expect(report.status).toBe("ok");
    expect(report.checks.find((check) => check.id === "installed")).toMatchObject({
      status: "pass",
      detail: expect.stringContaining(advisory),
    });
    expect(report.reasons).toEqual([]);
  });

  // This fixture models PATH lookup, independently of an operator's explicit
  // binary override. Version/advisory I/O is injected, so no vendor is probed.
  async function pathMissReport(advisory: string | null) {
    const previous = process.env.CLAUDEXOR_CODEX_BIN;
    delete process.env.CLAUDEXOR_CODEX_BIN;
    vi.resetModules();
    try {
      const { createCodexAdapter: isolatedAdapter } = await import("./index.js");
      const adapter = isolatedAdapter({
        detectVersion: async () => null,
        brokenInstallAdvisory: () => advisory,
      });
      return await adapter.doctor({ cwd: "/repo", env: {}, fresh: true });
    } finally {
      if (previous === undefined) delete process.env.CLAUDEXOR_CODEX_BIN;
      else process.env.CLAUDEXOR_CODEX_BIN = previous;
      vi.resetModules();
    }
  }
  const ADVISORY =
    "Homebrew still lists codex as installed (/opt/homebrew/Caskroom/codex) but no runnable binary is on the harness PATH — broken install; run `brew reinstall --cask codex`";

  it("doctor surfaces the broken-install advisory in the installed check and reasons", async () => {
    const report = await pathMissReport(ADVISORY);
    expect(report.status).toBe("unavailable");
    expect(report.checks).toEqual([
      { id: "installed", status: "fail", detail: `codex not found on PATH — ${ADVISORY}` },
    ]);
    expect(report.reasons).toEqual([
      "codex CLI not found (install Codex or set CLAUDEXOR_CODEX_BIN)",
      ADVISORY,
    ]);
  });

  it("doctor keeps the plain dead-end wording when there is no advisory evidence", async () => {
    const report = await pathMissReport(null);
    expect(report.checks).toEqual([
      { id: "installed", status: "fail", detail: "codex not found on PATH" },
    ]);
    expect(report.reasons).toEqual([
      "codex CLI not found (install Codex or set CLAUDEXOR_CODEX_BIN)",
    ]);
  });

  it("discover appends the advisory to the unavailable error", async () => {
    const adapter = createCodexAdapter({
      detectVersion: async () => null,
      brokenInstallAdvisory: () => ADVISORY,
    });
    await expect(adapter.discover()).rejects.toThrow(ADVISORY);
  });

  it("doctor probes AND diagnoses in the scoped spec env (INV-067 same-env doctrine)", async () => {
    const probeEnvs: Array<Record<string, string | null | undefined> | undefined> = [];
    const advisoryPaths: Array<string | undefined> = [];
    const adapter = createCodexAdapter({
      detectVersion: async (_signal, env) => {
        probeEnvs.push(env);
        return null;
      },
      brokenInstallAdvisory: (_bin, source) => {
        advisoryPaths.push(source?.PATH);
        return null;
      },
    });
    await adapter.doctor({ cwd: "/repo", env: { PATH: "/scoped/bin" }, fresh: true });
    // The version probe receives the raw spec patch (runCapture merges it);
    // the advisory receives the MERGED effective env — both name the same
    // scoped PATH, so the diagnosis can never describe a different env than
    // the probe that failed.
    expect(probeEnvs).toEqual([{ PATH: "/scoped/bin" }]);
    expect(advisoryPaths).toEqual(["/scoped/bin"]);
  });

  it("an absolute override is described as a broken override, never as a PATH miss", () => {
    const report = missingCliReport(null, "/custom/codex");
    expect(report.checks[0]?.detail).toBe("codex override /custom/codex is not runnable");
    expect(report.reasons).toEqual([
      "codex CLI override /custom/codex is not runnable (fix CLAUDEXOR_CODEX_BIN)",
    ]);
    expect(JSON.stringify(report)).not.toContain("not found on PATH");

    const error = missingCliError("advisory detail", "/custom/codex");
    expect(error.message).toBe(
      "codex CLI override /custom/codex is not runnable (fix CLAUDEXOR_CODEX_BIN) — advisory detail",
    );
  });
});
