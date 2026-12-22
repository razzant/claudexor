import { CLAUDE_CAPABILITY_PROFILE } from "./capability-profile.js";
import { existsSync, lstatSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  composeBaseEnv,
  normalizeThroughExistingAncestor,
  providerScrubEnv,
  needsScopedHomeKeychainBridge,
} from "@claudexor/core";
import type { AccountIdentity } from "@claudexor/schema";
import {
  claudexorOwnedRoot,
  ensureDir,
  nativeHarnessStateRoot,
  userHomeDir,
} from "@claudexor/util";

export const CLAUDE_KEYCHAIN_BRIDGE_ENV = "CLAUDEXOR_CLAUDE_KEYCHAIN_BRIDGE";
export const CLAUDE_NATIVE_DIR_ENV = "CLAUDEXOR_CLAUDE_NATIVE_DIR";

/**
 * Inherited settings that could replace a managed login or the requested
 * model: any Anthropic variable (key, token, profile, header, endpoint,
 * federation, model override), a cloud route selector or another OAuth token.
 * Windows names are case-insensitive, so the match is too.
 */
export const CLAUDE_PROVIDER_SELECTOR = /^(?:ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_)/i;

/**
 * `env` with every provider credential (the shared provider scrub, any vendor's
 * key or token) and every Claude selector, its own and the daemon's inherited
 * ones, set to null (an env patch deletes it). Preparation reads (login status,
 * `--help`, `--version`) use this: they need no credential, and no inherited
 * setting may pick another credential, route or model. PATH, the config dir and
 * the rest stay as given; an Agent run keeps the credentials it was explicitly
 * given and never calls this.
 */
export function selectorFreeEnv(
  env: Record<string, string | null | undefined> = {},
): Record<string, string | null | undefined> {
  const scrub = providerScrubEnv();
  const out = { ...env, ...scrub };
  for (const key of [...Object.keys(composeBaseEnv("mirror_native")), ...Object.keys(out)])
    if (CLAUDE_PROVIDER_SELECTOR.test(key) || Object.hasOwn(scrub, key.toUpperCase()))
      out[key] = null;
  return out;
}

export interface ClaudeNativeHomeOptions {
  platform?: NodeJS.Platform;
  userHome?: string;
}

/**
 * Claudexor-owned default store; ordinary ~/.claude is never used.
 *
 * The `CLAUDEXOR_CLAUDE_NATIVE_DIR` override is read from the AUTHORITATIVE run
 * env first (the exact env the claude child spawns under, threaded through
 * `claudeNativeEnv`/`probeAuthStatus`), falling back to `process.env` — reading
 * only `process.env` made the doctor/run auth probe ignore an override carried
 * in the run env and silently probe the default store (symmetry with codex's
 * defaultNativeCodexHome). The config-root ownership guard still applies.
 */
export function defaultNativeClaudeConfigDir(
  env?: Record<string, string | null | undefined>,
): string {
  const override = env?.[CLAUDE_NATIVE_DIR_ENV] ?? process.env.CLAUDEXOR_CLAUDE_NATIVE_DIR;
  if (!override?.trim()) return join(nativeHarnessStateRoot(), "claude", "default");
  // Owned state root is claudexorOwnedRoot(), NOT userConfigDir(): registered
  // credential-profile stores live at <ownedRoot>/profiles (that root's own
  // doc: "credential-profile locators ... derive from here"), and Claude Code
  // keys its Keychain item by the EXACT config-dir path, so no symlink or copy
  // inside the narrower root can substitute. The narrower guard made the
  // product refuse its own registered profile stores (hit live 2026-08-04
  // wiring the release-wave fable lane to a registered profile).
  const ownedRoot = resolve(claudexorOwnedRoot());
  const target = resolve(override.trim());
  if (target !== ownedRoot && !target.startsWith(ownedRoot + sep)) {
    throw new Error(
      `CLAUDEXOR_CLAUDE_NATIVE_DIR must stay inside the Claudexor-owned root ${ownedRoot}`,
    );
  }
  return target;
}

/**
 * Give ONLY the Claude child a disposable HOME that can discover the user's
 * macOS login Keychain. The generic envelope HOME remains unbridged.
 *
 * Claude Code keys its own credential item by the exact CLAUDE_CONFIG_DIR,
 * but locates the login Keychain via HOME/Library/Keychains. A scoped HOME
 * therefore makes a valid native login look logged-out. This narrow symlink
 * bridge exposes the same OS-keychain context a normal native Claude process
 * receives without copying/exporting credentials or exposing the rest of the
 * user's HOME. The child HOME remains under the envelope and is disposed with
 * it.
 */
export function claudeNativeHomeEnv(
  base: Record<string, string | null | undefined>,
  options: ClaudeNativeHomeOptions = {},
): Record<string, string | null | undefined> {
  if (base[CLAUDE_KEYCHAIN_BRIDGE_ENV] === "ready") return base;

  const platform = options.platform ?? process.platform;
  const realHome = options.userHome ?? userHomeDir();
  const scopedHome = base.HOME?.trim();
  if (platform !== "darwin" || !scopedHome || scopedHome === realHome || !existsSync(scopedHome)) {
    return base;
  }

  const source = join(realHome, "Library", "Keychains");
  if (!existsSync(source)) {
    return { ...base, [CLAUDE_KEYCHAIN_BRIDGE_ENV]: "unavailable" };
  }

  const claudeHome = join(scopedHome, ".claudexor-claude-native");
  const library = join(claudeHome, "Library");
  const target = join(library, "Keychains");
  ensureDir(library);

  if (existsSync(target)) {
    const stat = lstatSync(target);
    if (!stat.isSymbolicLink() || realpathSync(target) !== realpathSync(source)) {
      throw new Error(`refusing unexpected Claude Keychain bridge target: ${target}`);
    }
  } else {
    symlinkSync(source, target, "dir");
  }

  return {
    ...base,
    HOME: claudeHome,
    [CLAUDE_KEYCHAIN_BRIDGE_ENV]: "ready",
  };
}

/**
 * DAEMON-SIDE, PURE, non-secret identity reader for a claude account (INV-067).
 *
 * Given a Claudexor-owned CLAUDE_CONFIG_DIR (a profile's isolation_locator or
 * the native `defaultNativeClaudeConfigDir`), read the account's OWN
 * `.claude.json` and project ONLY the allowlisted `{email, plan}` out of its
 * `oauthAccount`. Session tokens and every other oauthAccount field never leave
 * this function. Containment is enforced HERE: a config dir outside the
 * Claudexor-owned root (the ordinary vendor `~/.claude` above all) is refused
 * WITHOUT a read. Missing/malformed/undisclosed → `null`, never a throw.
 */
export function claudeAccountIdentity(
  configDir: string | null | undefined,
): AccountIdentity | null {
  if (!configDir || !configDir.trim() || !isWithinOwnedRoot(configDir)) return null;
  try {
    const parsed = JSON.parse(readFileSync(join(resolve(configDir), ".claude.json"), "utf8")) as {
      oauthAccount?: unknown;
    };
    const account = parsed.oauthAccount;
    if (!account || typeof account !== "object") return null;
    const fields = account as Record<string, unknown>;
    const emailField = fields["emailAddress"];
    const email = typeof emailField === "string" && emailField.trim() ? emailField : undefined;
    const planField = fields["organizationType"];
    const plan = typeof planField === "string" && planField.trim() ? planField : undefined;
    if (email === undefined && plan === undefined) return null;
    return { ...(email !== undefined ? { email } : {}), ...(plan !== undefined ? { plan } : {}) };
  } catch {
    return null;
  }
}

/**
 * True when `dir` resolves inside the Claudexor-owned tree — the same path
 * authority the isolation-locator discipline uses, normalized through the
 * deepest existing ancestor so a symlinked root (/var → /private/var) matches.
 */
function isWithinOwnedRoot(dir: string): boolean {
  const owned = normalizeThroughExistingAncestor(claudexorOwnedRoot());
  const target = normalizeThroughExistingAncestor(dir);
  return target === owned || target.startsWith(owned + sep);
}

/** Secret-backed routes (OAuth token, API key) use the scoped config directory
 * exactly as given to the process. No positive custody proof comes from the
 * unscoped vendor default. */
export function claudeOAuthConfigDir(
  env: Record<string, string | null | undefined>,
): string | undefined {
  return env.CLAUDE_CONFIG_DIR || undefined;
}

export function claudeNativeEnv(
  base?: Record<string, string | null | undefined>,
  configDir?: string,
): Record<string, string | null | undefined> {
  const raw = {
    ...(base ?? {}),
    ...providerScrubEnv(),
  };
  const native = needsScopedHomeKeychainBridge(CLAUDE_CAPABILITY_PROFILE)
    ? claudeNativeHomeEnv(raw)
    : raw;
  return {
    ...native,
    CLAUDE_CONFIG_DIR: configDir ?? defaultNativeClaudeConfigDir(base),
  };
}
