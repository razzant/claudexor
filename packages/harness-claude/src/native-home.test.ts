import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_SECRET_ENV } from "@claudexor/core";
import {
  CLAUDE_KEYCHAIN_BRIDGE_ENV,
  claudeNativeHomeEnv,
  defaultNativeClaudeConfigDir,
  selectorFreeEnv,
} from "./native-home.js";

const roots: string[] = [];

function root(prefix: string): string {
  const value = mkdtempSync(join(tmpdir(), prefix));
  roots.push(value);
  return value;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

describe("Claude-only macOS Keychain bridge (INV-067)", () => {
  it("refuses a native-dir override outside the Claudexor-owned config root", () => {
    const config = root("claudexor-owned-config-");
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", config);
    vi.stubEnv("CLAUDEXOR_CLAUDE_NATIVE_DIR", join(config, "native", "claude", "work"));
    expect(defaultNativeClaudeConfigDir()).toBe(join(config, "native", "claude", "work"));
    vi.stubEnv("CLAUDEXOR_CLAUDE_NATIVE_DIR", join(config, "..", ".claude"));
    expect(() => defaultNativeClaudeConfigDir()).toThrow(/must stay inside/);
  });
  it("honors CLAUDEXOR_CLAUDE_NATIVE_DIR carried in the RUN env, not only process.env", () => {
    const config = root("claudexor-owned-config-");
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", config);
    // Override lives ONLY in the run env (process.env is unset for it).
    vi.stubEnv("CLAUDEXOR_CLAUDE_NATIVE_DIR", "");
    const runDir = join(config, "native", "claude", "work");
    const runEnv = { HOME: "/scoped/home", CLAUDEXOR_CLAUDE_NATIVE_DIR: runDir };
    expect(defaultNativeClaudeConfigDir(runEnv)).toBe(runDir);
    // Default is unchanged when no override rides the run env either.
    expect(defaultNativeClaudeConfigDir({ HOME: "/scoped/home" })).toBe(
      join(config, "native", "claude", "default"),
    );
    vi.stubEnv("CLAUDEXOR_CLAUDE_NATIVE_DIR", undefined);
    const ordinary = defaultNativeClaudeConfigDir();
    expect(ordinary).toBe(join(config, "native", "claude", "default"));
    expect(ordinary).not.toBe(join(homedir(), ".claude"));
    // The config-root containment guard still applies to a run-env override.
    expect(() =>
      defaultNativeClaudeConfigDir({ CLAUDEXOR_CLAUDE_NATIVE_DIR: join(config, "..", ".claude") }),
    ).toThrow(/must stay inside/);
  });

  it("bridges only a disposable Claude child HOME and is idempotent", () => {
    const real = root("claudexor-real-home-");
    const scoped = root("claudexor-scoped-home-");
    const source = join(real, "Library", "Keychains");
    mkdirSync(source, { recursive: true });

    const first = claudeNativeHomeEnv(
      { HOME: scoped, CLAUDE_CONFIG_DIR: "/profile/a" },
      { platform: "darwin", userHome: real },
    );
    const child = join(scoped, ".claudexor-claude-native");
    const bridge = join(child, "Library", "Keychains");
    expect(first.HOME).toBe(child);
    expect(first.CLAUDE_CONFIG_DIR).toBe("/profile/a");
    expect(first[CLAUDE_KEYCHAIN_BRIDGE_ENV]).toBe("ready");
    expect(lstatSync(bridge).isSymbolicLink()).toBe(true);
    expect(realpathSync(bridge)).toBe(realpathSync(source));
    // The generic scoped HOME remains unbridged; other harnesses never see it.
    expect(existsSync(join(scoped, "Library", "Keychains"))).toBe(false);

    const second = claudeNativeHomeEnv(first, { platform: "darwin", userHome: real });
    expect(second).toEqual(first);
  });

  it("does not bridge non-macOS or the real host HOME", () => {
    const real = root("claudexor-real-home-");
    const scoped = root("claudexor-scoped-home-");
    mkdirSync(join(real, "Library", "Keychains"), { recursive: true });
    expect(claudeNativeHomeEnv({ HOME: scoped }, { platform: "linux", userHome: real })).toEqual({
      HOME: scoped,
    });
    expect(claudeNativeHomeEnv({ HOME: real }, { platform: "darwin", userHome: real })).toEqual({
      HOME: real,
    });
  });

  it("fails closed on an unexpected pre-existing bridge target", () => {
    const real = root("claudexor-real-home-");
    const scoped = root("claudexor-scoped-home-");
    mkdirSync(join(real, "Library", "Keychains"), { recursive: true });
    mkdirSync(join(scoped, ".claudexor-claude-native", "Library", "Keychains"), {
      recursive: true,
    });
    expect(() =>
      claudeNativeHomeEnv({ HOME: scoped }, { platform: "darwin", userHome: real }),
    ).toThrow(/unexpected Claude Keychain bridge target/);
  });

  it("marks a missing user Keychain as unavailable without copying credentials", () => {
    const real = root("claudexor-real-home-");
    const scoped = root("claudexor-scoped-home-");
    const result = claudeNativeHomeEnv({ HOME: scoped }, { platform: "darwin", userHome: real });
    expect(result.HOME).toBe(scoped);
    expect(result[CLAUDE_KEYCHAIN_BRIDGE_ENV]).toBe("unavailable");
  });
});

describe("selector-free preparation env", () => {
  it("nulls inherited and given selectors and keeps PATH, the config dir and the rest", () => {
    vi.stubEnv("ANTHROPIC_PROFILE", "work");
    vi.stubEnv("anthropic_custom_headers", "x-api-key: k");
    vi.stubEnv("CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "refresh");
    const given = {
      PATH: "/run/bin",
      CLAUDE_CONFIG_DIR: "/profile/a",
      CLAUDE_CODE_USE_VERTEX: "1",
    };
    const env = selectorFreeEnv(given);
    expect(env).toMatchObject({
      ANTHROPIC_PROFILE: null,
      anthropic_custom_headers: null,
      CLAUDE_CODE_OAUTH_REFRESH_TOKEN: null,
      CLAUDE_CODE_USE_VERTEX: null,
      PATH: "/run/bin",
      CLAUDE_CONFIG_DIR: "/profile/a",
    });
    expect(given.CLAUDE_CODE_USE_VERTEX).toBe("1");
  });

  it("nulls every provider credential, inherited or given; PATH and the config dir stay", () => {
    // Synthetic placeholders only: preparation reads need no credential at all.
    vi.stubEnv("OPENAI_API_KEY", "synthetic-openai-key");
    vi.stubEnv("codex_access_token", "synthetic-codex-token");
    const env = selectorFreeEnv({
      PATH: "/run/bin",
      CLAUDE_CONFIG_DIR: "/profile/a",
      OPENAI_API_KEY: "synthetic-given-key",
      openai_api_key: "synthetic-other-spelling",
    });
    expect(env).toMatchObject({
      OPENAI_API_KEY: null,
      openai_api_key: null,
      CODEX_ACCESS_TOKEN: null,
      codex_access_token: null,
      PATH: "/run/bin",
      CLAUDE_CONFIG_DIR: "/profile/a",
    });
    for (const name of PROVIDER_SECRET_ENV) expect(env[name]).toBeNull();
  });
});
