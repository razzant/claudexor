import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CredentialProfile, HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import type { CliRunLoopOptions } from "@claudexor/core";
import { createClaudeAdapter, probeAuthStatus } from "./index.js";
import { defaultNativeClaudeConfigDir } from "./native-home.js";
import {
  canonicalProfileConfigDir,
  probeClaudeCredentialProfile,
  resolveClaudeProfileRoute,
} from "./profile.js";

const readonlySupported = async () => ({
  supported: true,
  missingFlags: [],
  detail: "test readonly profile supported",
});

function spec(over: Partial<HarnessRunSpec> = {}): HarnessRunSpec {
  return {
    session_id: "s1",
    intent: "implement",
    prompt: "do it",
    cwd: "/repo",
    access: "workspace_write",
    external_context_policy: "auto",
    tool_permission_policy: { web: "auto", allow: [], deny: [] },
    model_hint: null,
    effort_hint: null,
    max_turns: null,
    auth_preference: "auto",
    resume_session_id: null,
    env: {},
    extra: {},
    ...over,
  } as HarnessRunSpec;
}

function profile(over: Partial<CredentialProfile> = {}): CredentialProfile {
  return {
    profile_id: "work",
    harness_id: "claude",
    display_name: "Work",
    credential_kind: "config_dir_login",
    isolation_locator: "/tmp/claudexor-test-profile-dir",
    secret_ref: null,
    enabled: true,
    created_at: null,
    ...over,
  } as CredentialProfile;
}

// The profile-storage rule requires locators under the Claudexor-owned tree;
// under the vitest CLAUDEXOR_CONFIG_DIR sandbox that override IS the root
// (round-18 #4) — tests exercise the REAL discipline, not a bypass.
const ownedTmp = join(process.env.CLAUDEXOR_CONFIG_DIR as string, "test-tmp");
mkdirSync(ownedTmp, { recursive: true });

const dirs: string[] = [];
beforeEach(() => {
  vi.stubEnv("CLAUDEXOR_CLAUDE_NATIVE_DIR", undefined);
  vi.stubEnv("CLAUDEXOR_CLAUDE_BIN", join(ownedTmp, "not-installed"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

describe("canonicalProfileConfigDir (INV-135)", () => {
  it("refuses relative paths", () => {
    expect(() => canonicalProfileConfigDir("relative/dir")).toThrow(/absolute/);
  });

  it("refuses any dir outside the owned tree (ordinary ~/.claude above all)", () => {
    // ~/.claude is outside the Claudexor-owned profile tree, as are arbitrary
    // user and repository directories.
    expect(() => canonicalProfileConfigDir(join(homedir(), ".claude"))).toThrow(/must live under/);
    expect(() => canonicalProfileConfigDir("/tmp/anywhere")).toThrow(/must live under/);
  });

  it("accepts the Claudexor-owned legacy native dir — the claude-default row locator", () => {
    // The startup migration auto-registers the legacy default store as the
    // `claude-default` row without moving bytes (Claude Code keys its Keychain
    // item by this exact path), so the exact dir is a legal locator now.
    const dir = defaultNativeClaudeConfigDir();
    const expected = join(
      realpathSync(process.env.CLAUDEXOR_CONFIG_DIR!),
      "native",
      "claude",
      "default",
    );
    expect(canonicalProfileConfigDir(dir)).toBe(expected);
    expect(canonicalProfileConfigDir(`${dir}/`)).toBe(expected);
  });

  it("under a CLAUDEXOR_CONFIG_DIR override, the override IS the root — the host's real ~/.claudexor is rejected (round-18 #4)", () => {
    // The vitest sandbox override is active for this whole suite: a profile
    // under the disposable root is accepted (ownedTmp tests above), while a
    // host-home locator must NOT leak host credential state into it.
    expect(() => canonicalProfileConfigDir(join(homedir(), ".claudexor", "profiles", "x"))).toThrow(
      /must live under/,
    );
  });

  it("resolves symlinked existing dirs to one canonical path", () => {
    const dir = mkdtempSync(join(ownedTmp, "claudexor-profile-"));
    dirs.push(dir);
    const target = join(dir, "target");
    const link = join(dir, "alias");
    mkdirSync(target);
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    for (const entry of [dir, target, link]) {
      expect(canonicalProfileConfigDir(entry)).toBe(realpathSync(entry));
      expect(canonicalProfileConfigDir(`${entry}/`)).toBe(realpathSync(entry));
    }
  });
});

// Capture the directory selected on entry and the one the normalized child sees.
function observedProbe() {
  const requested: unknown[] = [];
  const child: unknown[] = [];
  const probe: typeof probeAuthStatus = (bin, options) => {
    requested.push(options?.env?.CLAUDE_CONFIG_DIR);
    return probeAuthStatus(bin, {
      ...options,
      runCapture: async (_cmd, _args, opts) => {
        child.push(opts?.env?.CLAUDE_CONFIG_DIR);
        return {
          code: 0,
          signal: null,
          stdout: '{"loggedIn":true,"authMethod":"claude.ai"}',
          stderr: "",
        };
      },
    });
  };
  return { probe, requested, child };
}

describe("Claude strict profile routing (INV-135)", () => {
  it("config_dir_login runs with CLAUDE_CONFIG_DIR = the profile dir and stamps the profile on events", async () => {
    const dir = mkdtempSync(join(ownedTmp, "claudexor-profile-"));
    dirs.push(dir);
    const { probe, requested, child } = observedProbe();
    let runEnv: Record<string, string | null | undefined> | undefined;
    let stamped: HarnessEvent | undefined;
    const adapter = createClaudeAdapter({
      detectVersion: async () => "2.1.165",
      probeReadonlyProfile: readonlySupported,
      probeAuthStatus: probe,
      probeEffortLevels: async () => ({ levels: [], live: true }),
      anthropicApiKey: () => {
        throw new Error("default key ladder must not run under a profile");
      },
      claudeOAuthToken: () => {
        throw new Error("default token ladder must not run under a profile");
      },
      resolveProfileSecret: () => null,
      runCliHarness: async function* (options: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
        runEnv = options.env;
        const out = options.parseEvent?.(
          { type: "system", subtype: "init", session_id: "n1" },
          "s1",
        );
        for (const ev of out ?? []) {
          stamped = ev;
          yield ev;
        }
        yield { type: "completed", session_id: "s1", ts: new Date().toISOString() };
      },
    });
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(
      spec({ credential_profile: profile({ isolation_locator: dir }) }),
    ))
      events.push(ev);
    expect(events.some((e) => e.type === "error")).toBe(false);
    const expected = realpathSync(dir);
    expect(requested).toEqual([expected]);
    expect(child).toEqual([expected]);
    expect(runEnv?.CLAUDE_CONFIG_DIR).toBe(expected);
    expect(stamped?.credential_profile_id).toBe("work");
    expect(stamped?.credential_route).toBe("vendor_native");
  });

  it("uses a stale last-known-good profile session and emits typed disclosure", async () => {
    const dir = mkdtempSync(join(ownedTmp, "claudexor-profile-"));
    dirs.push(dir);
    const sent: unknown[] = [];
    const adapter = createClaudeAdapter({
      probeEffortLevels: async () => ({ levels: [], live: true }),
      detectVersion: async () => "2.1.165",
      probeReadonlyProfile: readonlySupported,
      probeAuthStatus: async () => ({
        loggedIn: true,
        authed: true,
        authMethod: "claude.ai",
        probeError: null,
        stale: true,
        staleAgeMs: 42,
      }),
      anthropicApiKey: () => {
        throw new Error("default key ladder must not run under a profile");
      },
      claudeOAuthToken: () => {
        throw new Error("default token ladder must not run under a profile");
      },
      resolveProfileSecret: () => null,
      runCliHarness: async function* (options: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
        sent.push(options.env?.CLAUDE_CONFIG_DIR);
        yield {
          type: "completed",
          session_id: options.spec.session_id,
          ts: new Date().toISOString(),
        };
      },
    });
    const events: HarnessEvent[] = [];
    for await (const event of adapter.run(
      spec({ credential_profile: profile({ isolation_locator: dir }) }),
    )) {
      events.push(event);
    }
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "status",
        payload: { auth_status_stale: true, auth_status_stale_age_ms: 42 },
      }),
    );
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(sent).toEqual([realpathSync(dir)]);
  });

  it("config_dir_login with no verified login refuses typed — no fallback to the default ladder", async () => {
    const dir = mkdtempSync(join(ownedTmp, "claudexor-profile-"));
    dirs.push(dir);
    let launches = 0;
    const adapter = createClaudeAdapter({
      detectVersion: async () => "2.1.165",
      probeReadonlyProfile: readonlySupported,
      probeAuthStatus: async () => ({
        loggedIn: false,
        authed: false,
        authMethod: null,
        probeError: null,
      }),
      anthropicApiKey: () => {
        throw new Error("default key ladder must not run under a profile");
      },
      claudeOAuthToken: () => {
        throw new Error("default token ladder must not run under a profile");
      },
      resolveProfileSecret: () => null,
      runCliHarness: async function* (): AsyncGenerator<HarnessEvent> {
        launches += 1;
      },
    });
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(
      spec({ credential_profile: profile({ isolation_locator: dir }) }),
    ))
      events.push(ev);
    expect(events.map((e) => e.type)).toEqual(["error", "completed"]);
    expect((events[0] as { error?: string }).error).toContain('credential profile "work"');
    expect(launches).toBe(0);
  });

  it("oauth_token profile injects the namespaced secret and NEVER passes --bare", async () => {
    let runArgs: string[] | undefined;
    let runEnv: Record<string, string | null | undefined> | undefined;
    const reads: string[] = [];
    const adapter = createClaudeAdapter({
      detectVersion: async () => "2.1.165",
      probeReadonlyProfile: readonlySupported,
      probeAuthStatus: async () => {
        throw new Error("no native probe for a token profile");
      },
      anthropicApiKey: () => null,
      claudeOAuthToken: () => null,
      resolveProfileSecret: (ref) => {
        reads.push(ref);
        return ref === "claude_oauth:work" ? "sk-token-value" : null;
      },
      runCliHarness: async function* (options: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
        runArgs = options.args;
        runEnv = options.env;
        yield { type: "completed", session_id: "s1", ts: new Date().toISOString() };
      },
    });
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(
      spec({
        credential_profile: profile({
          credential_kind: "oauth_token",
          isolation_locator: null,
          secret_ref: "claude_oauth:work",
        }),
        // W5.2 sol #24 conformance: a token profile is non-bare ONLY — even a
        // caller-requested bare must not disable OAuth for this route.
        extra: { bare: true },
      }),
    ))
      events.push(ev);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(reads).toEqual(["claude_oauth:work"]);
    expect(runEnv?.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-token-value");
    expect(runArgs).not.toContain("--bare");
  });

  it("secret refs are provider-BOUND — a claude profile cannot read another vendor's slot", async () => {
    const reads: string[] = [];
    const adapter = createClaudeAdapter({
      detectVersion: async () => "2.1.165",
      probeReadonlyProfile: readonlySupported,
      probeAuthStatus: async () => {
        throw new Error("no native probe for a secret-ref profile");
      },
      anthropicApiKey: () => null,
      claudeOAuthToken: () => null,
      resolveProfileSecret: (ref) => {
        reads.push(ref);
        return "leaked-key";
      },
      runCliHarness: async function* (): AsyncGenerator<HarnessEvent> {},
    });
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(
      spec({
        credential_profile: profile({
          credential_kind: "api_key",
          isolation_locator: null,
          secret_ref: "openai:work",
        }),
      }),
    ))
      events.push(ev);
    expect(events.map((e) => e.type)).toEqual(["error", "completed"]);
    expect((events[0] as { error?: string }).error).toContain("anthropic slot");
    // The foreign slot is never even read.
    expect(reads).toEqual([]);
  });

  it("api_key profile with an unstored secret refuses typed", async () => {
    const adapter = createClaudeAdapter({
      detectVersion: async () => "2.1.165",
      probeReadonlyProfile: readonlySupported,
      probeAuthStatus: async () => {
        throw new Error("no native probe for a key profile");
      },
      anthropicApiKey: () => {
        throw new Error("default key ladder must not run under a profile");
      },
      claudeOAuthToken: () => null,
      resolveProfileSecret: () => null,
      runCliHarness: async function* (): AsyncGenerator<HarnessEvent> {},
    });
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(
      spec({
        credential_profile: profile({
          credential_kind: "api_key",
          isolation_locator: null,
          secret_ref: "anthropic:work",
        }),
      }),
    ))
      events.push(ev);
    expect(events.map((e) => e.type)).toEqual(["error", "completed"]);
    expect((events[0] as { error?: string }).error).toContain('"anthropic:work"');
  });
});

describe("the REAL auth probe inspects the profile's own store (round-17 BLOCK)", () => {
  it("a config_dir_login profile probe reaches the child with the PROFILE dir, not the default", async () => {
    const dir = mkdtempSync(join(ownedTmp, "claudexor-profile-"));
    dirs.push(dir);
    const { probe, requested, child } = observedProbe();
    const adapter = createClaudeAdapter({
      detectVersion: async () => "2.1.165",
      probeReadonlyProfile: readonlySupported,
      probeAuthStatus: probe,
      anthropicApiKey: () => null,
      claudeOAuthToken: () => null,
      resolveProfileSecret: () => null,
    });
    const status = await adapter.probeCredentialProfile!(profile({ isolation_locator: dir }));
    expect(status).toMatchObject({
      profile_id: "work",
      harness_id: "claude",
      availability: "available",
      verification: "passed",
      last_verified_at: expect.any(String),
    });
    expect(requested).toEqual([realpathSync(dir)]);
    expect(child).toEqual([realpathSync(dir)]);
  });

  it("without an explicit configDir the probe still normalizes to the DEFAULT native dir", async () => {
    const { probe, child } = observedProbe();
    await probe("claude-test-bin", { env: { SOME_VAR: "x" } });
    expect(child).toEqual([defaultNativeClaudeConfigDir()]);
  });
});

describe("Claude credential-profile doctor probe (INV-135)", () => {
  it("projects a stale profile session as unknown/not_run until refreshed", async () => {
    const dir = mkdtempSync(join(ownedTmp, "claudexor-profile-"));
    dirs.push(dir);
    const adapter = createClaudeAdapter({
      detectVersion: async () => "2.1.165",
      probeReadonlyProfile: readonlySupported,
      probeAuthStatus: async () => ({
        loggedIn: true,
        authed: true,
        authMethod: "claude.ai",
        probeError: null,
        stale: true,
        staleAgeMs: 17,
      }),
      anthropicApiKey: () => null,
      claudeOAuthToken: () => null,
      resolveProfileSecret: () => null,
    });
    const status = await adapter.probeCredentialProfile!(profile({ isolation_locator: dir }));
    expect(status).toMatchObject({
      availability: "unknown",
      verification: "not_run",
      stale: true,
      stale_age_ms: 17,
      detail: "auth-status probe is stale; using last-known-good claude.ai login (17ms old)",
    });
    expect(status.last_verified_at).toBeNull();
  });

  it("reads the profile's own login without inherited selectors, and an Agent route keeps its own", async () => {
    const dir = mkdtempSync(join(ownedTmp, "claudexor-profile-"));
    dirs.push(dir);
    vi.stubEnv("ANTHROPIC_PROFILE", "other");
    vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", "x-api-key: k");
    vi.stubEnv("CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "refresh");
    const seen: Array<Record<string, string | null | undefined> | undefined> = [];
    const runtime = {
      probeAuthStatus: async (_bin?: string, options?: { env?: (typeof seen)[number] }) => {
        seen.push(options?.env);
        return { loggedIn: true, authed: true, authMethod: "claude.ai", probeError: null };
      },
      resolveProfileSecret: () => null,
    };
    const row = profile({ isolation_locator: dir });
    await probeClaudeCredentialProfile(row, runtime);
    // The Agent route carries what its spec explicitly gives it.
    await resolveClaudeProfileRoute(row, { ANTHROPIC_PROFILE: "agent" }, runtime);
    const [doctor, agent] = seen;
    expect(doctor).toMatchObject({
      ANTHROPIC_PROFILE: null,
      ANTHROPIC_CUSTOM_HEADERS: null,
      CLAUDE_CODE_OAUTH_REFRESH_TOKEN: null,
      CLAUDE_CONFIG_DIR: realpathSync(dir),
    });
    expect(doctor?.PATH).not.toBeNull();
    expect(agent).toMatchObject({
      ANTHROPIC_PROFILE: "agent",
      CLAUDE_CONFIG_DIR: realpathSync(dir),
    });
  });

  it("maps the config-dir readiness edges to the documented contract (round-20)", async () => {
    const dir = mkdtempSync(join(ownedTmp, "claudexor-profile-"));
    dirs.push(dir);
    const mk = (probe: {
      loggedIn: boolean;
      authed: boolean;
      authMethod: string | null;
      probeError: string | null;
    }) =>
      createClaudeAdapter({
        detectVersion: async () => "2.1.165",
        probeReadonlyProfile: readonlySupported,
        probeAuthStatus: async () => probe,
        anthropicApiKey: () => null,
        claudeOAuthToken: () => null,
        resolveProfileSecret: () => null,
      });
    // Cleanly logged out = absent → unavailable + NOT_RUN (no login to fail).
    expect(
      await mk({ loggedIn: false, authed: false, authMethod: null, probeError: null })
        .probeCredentialProfile!(profile({ isolation_locator: dir })),
    ).toMatchObject({ availability: "unavailable", verification: "not_run" });
    // Probe could not decide → unknown + not_run.
    expect(
      await mk({
        loggedIn: false,
        authed: false,
        authMethod: null,
        probeError: "cli exploded",
      }).probeCredentialProfile!(profile({ isolation_locator: dir })),
    ).toMatchObject({ availability: "unknown", verification: "not_run" });
    // Logged in under the WRONG method (an API key, not claude.ai) =
    // present-but-wrong → available + failed.
    expect(
      await mk({ loggedIn: true, authed: false, authMethod: "console", probeError: null })
        .probeCredentialProfile!(profile({ isolation_locator: dir })),
    ).toMatchObject({ availability: "available", verification: "failed" });
  });

  it("a foreign or bare slot is unavailable at PROBE time — never admitted then refused at run (round-15 #4)", async () => {
    const reads: string[] = [];
    const adapter = createClaudeAdapter({
      detectVersion: async () => "2.1.165",
      probeReadonlyProfile: readonlySupported,
      probeAuthStatus: async () => {
        throw new Error("no native probe for a secret-ref profile");
      },
      anthropicApiKey: () => null,
      claudeOAuthToken: () => null,
      resolveProfileSecret: (ref) => {
        reads.push(ref);
        return "stored-anyway";
      },
    });
    for (const secret_ref of ["openai:work", "anthropic", "claude_oauth:work"]) {
      const status = await adapter.probeCredentialProfile!(
        profile({ credential_kind: "api_key", isolation_locator: null, secret_ref }),
      );
      expect(status).toMatchObject({ availability: "unavailable", verification: "failed" });
      expect(status.detail).toContain("anthropic slot");
    }
    // The mis-bound slots are never even read.
    expect(reads).toEqual([]);
  });

  it("reports secret-ref presence without claiming liveness", async () => {
    const adapter = createClaudeAdapter({
      detectVersion: async () => "2.1.165",
      probeReadonlyProfile: readonlySupported,
      probeAuthStatus: async () => {
        throw new Error("no native probe for a secret-ref profile");
      },
      anthropicApiKey: () => null,
      claudeOAuthToken: () => null,
      resolveProfileSecret: (ref) => (ref === "anthropic:work" ? "sk" : null),
    });
    const stored = await adapter.probeCredentialProfile!(
      profile({
        credential_kind: "api_key",
        isolation_locator: null,
        secret_ref: "anthropic:work",
      }),
    );
    expect(stored).toMatchObject({ availability: "available", verification: "not_run" });
    const missing = await adapter.probeCredentialProfile!(
      profile({
        credential_kind: "api_key",
        isolation_locator: null,
        secret_ref: "anthropic:gone",
      }),
    );
    expect(missing).toMatchObject({ availability: "unavailable", verification: "not_run" });
  });
});
