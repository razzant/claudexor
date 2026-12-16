export const CODEX_ACCESS_PROFILES = [
  "readonly",
  "workspace_write",
  "full",
  "inherit_native",
] as const;

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type {
  AccountIdentity,
  CredentialProfile,
  CredentialProfileStatus,
} from "@claudexor/schema";
import { CredentialProfileStatus as CredentialProfileStatusSchema } from "@claudexor/schema";
import { namespacedSecretRefBase } from "@claudexor/secrets";
import { claudexorOwnedRoot, nowIso, redactSecrets } from "@claudexor/util";
import { codexAuthModeAt, ensureCodexApiAuth } from "./auth.js";
import { canonicalIsolationLocator, normalizeThroughExistingAncestor } from "@claudexor/core";
import { computeCodexAccountFingerprint } from "./model-auth.js";
import { resolveCodexBin, codexNativeEnv, type CodexProfileRuntimeDeps } from "./index.js";

/**
 * DAEMON-SIDE, PURE, non-secret identity reader for a codex account (INV-067).
 *
 * Given a Claudexor-owned CODEX_HOME (a profile's isolation_locator or the
 * native `defaultNativeCodexHome`), read the account's OWN `auth.json` and
 * project ONLY the allowlisted `{email, plan}` claims out of the id_token. The
 * token itself and every other claim never leave this function — nothing is
 * returned or logged but email and plan. Path ownership is enforced HERE: a home
 * outside the Claudexor-owned root (the ordinary vendor `~/.codex` above all)
 * is refused WITHOUT a read. Missing/malformed/undisclosed → `null`, never a
 * throw — an unreadable store must not break the accounts listing.
 */
export function codexAccountIdentity(home: string | null | undefined): AccountIdentity | null {
  if (!home || !home.trim() || !isWithinOwnedRoot(home)) return null;
  try {
    const parsed = JSON.parse(readFileSync(join(resolve(home), "auth.json"), "utf8")) as {
      tokens?: { id_token?: unknown };
    };
    const idToken = parsed.tokens?.id_token;
    if (typeof idToken !== "string") return null;
    const claims = decodeJwtClaims(idToken);
    if (!claims) return null;
    const emailClaim = claims["email"];
    const email = typeof emailClaim === "string" && emailClaim.trim() ? emailClaim : undefined;
    const auth = claims["https://api.openai.com/auth"];
    const planClaim =
      auth && typeof auth === "object"
        ? (auth as Record<string, unknown>)["chatgpt_plan_type"]
        : undefined;
    const plan = typeof planClaim === "string" && planClaim.trim() ? planClaim : undefined;
    if (email === undefined && plan === undefined) return null;
    return { ...(email !== undefined ? { email } : {}), ...(plan !== undefined ? { plan } : {}) };
  } catch {
    return null;
  }
}

/**
 * Pure non-secret provider account fingerprint reader for an owned CODEX_HOME.
 * Uses the exact same formula and consistency checks as `prepareCodexModelAuth`;
 * never reads outside the owned root and never returns token material.
 */
export function codexAccountFingerprint(
  home: string | null | undefined,
  expectedAccountId?: string,
): string | null {
  if (!home || !home.trim() || !isWithinOwnedRoot(home)) return null;
  try {
    const authPath = canonicalIsolationLocator(
      join(resolve(home), "auth.json"),
      "credential profile auth.json",
    );
    const parsed = JSON.parse(readFileSync(authPath, "utf8")) as {
      auth_mode?: unknown;
      tokens?: { access_token?: unknown; id_token?: unknown; account_id?: unknown };
    };
    if (parsed.auth_mode !== undefined && parsed.auth_mode !== "chatgpt") return null;
    const accessToken = parsed.tokens?.access_token;
    const accountId = parsed.tokens?.account_id;
    if (
      typeof accessToken !== "string" ||
      !accessToken ||
      typeof accountId !== "string" ||
      !accountId.trim() ||
      (expectedAccountId !== undefined && accountId !== expectedAccountId)
    )
      return null;
    const access = decodeJwtClaims(accessToken);
    const identity =
      typeof parsed.tokens?.id_token === "string" ? decodeJwtClaims(parsed.tokens.id_token) : null;
    const accessAuth =
      access?.["https://api.openai.com/auth"] &&
      typeof access["https://api.openai.com/auth"] === "object"
        ? (access["https://api.openai.com/auth"] as Record<string, unknown>)
        : null;
    const identityAuth =
      identity?.["https://api.openai.com/auth"] &&
      typeof identity["https://api.openai.com/auth"] === "object"
        ? (identity["https://api.openai.com/auth"] as Record<string, unknown>)
        : null;
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
    const accessPrincipal = str(accessAuth?.chatgpt_user_id) ?? str(accessAuth?.user_id);
    const identityPrincipal = str(identityAuth?.chatgpt_user_id) ?? str(identityAuth?.user_id);
    const principal = accessPrincipal ?? identityPrincipal ?? str(identity?.sub);
    const claimedAccount = str(accessAuth?.chatgpt_account_id);
    if (
      !principal ||
      (claimedAccount && claimedAccount !== accountId) ||
      (accessPrincipal && identityPrincipal && accessPrincipal !== identityPrincipal)
    )
      return null;
    return computeCodexAccountFingerprint(accountId, principal);
  } catch {
    return null;
  }
}

/**
 * Decode a JWT's PAYLOAD claims WITHOUT verifying the signature — we only read
 * non-secret identity claims from a token the account already holds, never
 * trust it. Any structural defect yields null; the raw token never escapes.
 */
function decodeJwtClaims(jwt: string): Record<string, unknown> | null {
  const segments = jwt.split(".");
  if (segments.length < 2) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(segments[1] ?? "", "base64url").toString("utf8"),
    ) as unknown;
    return payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * True when `dir` resolves inside the Claudexor-owned tree — the SAME
 * ownership rule the isolation-locator discipline uses, normalized through the
 * deepest existing ancestor so a symlinked root (/var → /private/var) matches.
 */
function isWithinOwnedRoot(dir: string): boolean {
  const owned = normalizeThroughExistingAncestor(claudexorOwnedRoot());
  const target = normalizeThroughExistingAncestor(dir);
  return target === owned || target.startsWith(owned + sep);
}

/**
 * Canonicalize a profile's CODEX_HOME (INV-135): absolute, symlinks resolved
 * when the dir exists. Under the unified account model the Claudexor-owned
 * legacy native home IS a legal row locator — the exact dir the startup
 * migration auto-registers as `codex-default` (bytes never move). The
 * operator's ordinary ~/.codex stays outside the owned root and is still
 * refused by the shared locator check.
 */
export function canonicalCodexProfileHome(locator: string): string {
  return canonicalIsolationLocator(locator, "credential profile CODEX_HOME");
}

/**
 * INV-135 strict profile routing for a run: exactly the profile's transport
 * or a typed refusal — never the default ladder, never a cross-profile
 * fallback. Pure resolution; the caller yields the refusal into the stream.
 */
export async function resolveCodexProfileRoute(
  profile: CredentialProfile,
  specEnv: Record<string, string>,
  runtime: CodexProfileRuntimeDeps,
  abortSignal?: AbortSignal,
): Promise<
  | {
      route: "subscription" | "api_key";
      nativeEnv: Record<string, string | null | undefined>;
      tempCodexHome: string | null;
      key: string | null;
      refusal: null;
    }
  | { refusal: string }
> {
  let nativeEnv = codexNativeEnv(specEnv);
  if (profile.credential_kind === "config_dir_login") {
    try {
      const home = canonicalCodexProfileHome(profile.isolation_locator ?? "");
      nativeEnv = codexNativeEnv(specEnv, home);
      // codexHome rides EXPLICITLY (round-17 BLOCK): the production probe
      // re-normalizes its env, and without the explicit home it would inspect
      // the DEFAULT store while claiming to verify the profile.
      const login = await runtime.probeLogin(resolveCodexBin(), {
        env: nativeEnv,
        codexHome: home,
        abortSignal,
      });
      if (login.method === "chatgpt" && login.probeError === null)
        return { route: "subscription", nativeEnv, tempCodexHome: null, key: null, refusal: null };
      return {
        refusal: login.probeError
          ? `credential profile "${profile.profile_id}": login probe failed — ${login.probeError}`
          : `credential profile "${profile.profile_id}" has no ChatGPT login in its CODEX_HOME (run the profile login first)`,
      };
    } catch (err) {
      return { refusal: err instanceof Error ? err.message : String(err) };
    }
  }
  if (profile.credential_kind === "api_key") {
    const slotRefusal = codexProfileSlotRefusal(profile);
    if (slotRefusal) return { refusal: slotRefusal };
    const key = profile.secret_ref ? runtime.resolveProfileSecret(profile.secret_ref) : null;
    if (!key)
      return {
        refusal: `credential profile "${profile.profile_id}": secret "${profile.secret_ref ?? "(missing ref)"}" is not stored`,
      };
    // The prefix rides the daemon's orphan-temp sweep allowlist
    // (claudexor-ro-*), and any pre-flight THROW cleans the temp home before
    // propagating — otherwise a failing ensureCodexApiAuth/codexAuthModeAt
    // leaks the dir (round-21 #3). The success path hands tempCodexHome to
    // the caller, which deletes it on run exit.
    const tempCodexHome = mkdtempSync(join(tmpdir(), "claudexor-ro-codex-auth-"));
    try {
      ensureCodexApiAuth({ CODEX_HOME: tempCodexHome }, true, key);
      if (codexAuthModeAt(tempCodexHome, specEnv) === "api_key")
        return { route: "api_key", nativeEnv, tempCodexHome, key, refusal: null };
    } catch (err) {
      rmSync(tempCodexHome, { recursive: true, force: true });
      throw err;
    }
    rmSync(tempCodexHome, { recursive: true, force: true });
    return {
      refusal: `credential profile "${profile.profile_id}": scoped auth.json could not be established`,
    };
  }
  return {
    refusal: `credential profile "${profile.profile_id}": codex does not support the ${profile.credential_kind} transport`,
  };
}

/** ONE owner of the codex slot binding, shared by the run route and the
 * doctor probe (INV-135): the ref must be a NAMESPACED openai slot — a
 * foreign-provider ref would send that key to OpenAI, and a bare "openai"
 * would alias the engine-default credential. Null = the binding holds. */
function codexProfileSlotRefusal(profile: CredentialProfile): string | null {
  if (namespacedSecretRefBase(profile.secret_ref) === "openai") return null;
  return `credential profile "${profile.profile_id}": api_key secret_ref must use a namespaced openai slot (base:profile, e.g. openai:${profile.profile_id}; got "${profile.secret_ref ?? ""}")`;
}

/** Doctor projection for one codex profile (INV-135). */
export async function probeCodexCredentialProfile(
  profile: CredentialProfile,
  runtime: CodexProfileRuntimeDeps,
  abortSignal?: AbortSignal,
): Promise<CredentialProfileStatus> {
  const base = { profile_id: profile.profile_id, harness_id: "codex" };
  try {
    if (profile.credential_kind === "config_dir_login") {
      const home = canonicalCodexProfileHome(profile.isolation_locator ?? "");
      const login = await runtime.probeLogin(resolveCodexBin(), {
        env: codexNativeEnv(undefined, home),
        codexHome: home,
        abortSignal,
      });
      if (login.method === "chatgpt" && login.probeError === null)
        return CredentialProfileStatusSchema.parse({
          ...base,
          availability: "available",
          verification: "passed",
          detail: "ChatGPT login verified in the profile CODEX_HOME",
          last_verified_at: nowIso(),
        });
      // Readiness-edge contract (ARCHITECTURE §auth / DEVELOPMENT): probe
      // failure = unknown+not_run; a cleanly logged-out home is absent →
      // unavailable+NOT_RUN; a home logged in under a NON-ChatGPT method
      // (api_key / access_token) is present-but-wrong → available+failed.
      if (login.probeError)
        return CredentialProfileStatusSchema.parse({
          ...base,
          availability: "unknown",
          verification: "not_run",
          detail: login.probeError,
        });
      if (login.authed)
        return CredentialProfileStatusSchema.parse({
          ...base,
          availability: "available",
          verification: "failed",
          detail: `logged in via ${login.method}, not ChatGPT subscription auth`,
        });
      return CredentialProfileStatusSchema.parse({
        ...base,
        availability: "unavailable",
        verification: "not_run",
        detail: "no ChatGPT login in the profile CODEX_HOME (run the profile login)",
      });
    }
    if (profile.credential_kind === "api_key") {
      // The probe enforces the SAME slot binding as the run path (release
      // wave round-15 #4) — a foreign-provider or bare ref is unavailable,
      // never admitted-then-rejected at execution; the slot is never read.
      const slotRefusal = codexProfileSlotRefusal(profile);
      if (slotRefusal)
        return CredentialProfileStatusSchema.parse({
          ...base,
          availability: "unavailable",
          verification: "failed",
          detail: slotRefusal,
        });
      // PRESENCE is the honest doctor fact here; liveness is the
      // capability smoke's job, not a listing probe's.
      const stored = profile.secret_ref
        ? runtime.resolveProfileSecret(profile.secret_ref) !== null
        : false;
      return CredentialProfileStatusSchema.parse({
        ...base,
        availability: stored ? "available" : "unavailable",
        verification: "not_run",
        detail: stored
          ? `secret "${profile.secret_ref}" is stored`
          : `secret "${profile.secret_ref ?? "(missing ref)"}" is not stored`,
      });
    }
    return CredentialProfileStatusSchema.parse({
      ...base,
      availability: "unavailable",
      verification: "failed",
      detail: `codex does not support the ${profile.credential_kind} transport`,
    });
  } catch (err) {
    return CredentialProfileStatusSchema.parse({
      ...base,
      availability: "unavailable",
      verification: "failed",
      detail: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300),
    });
  }
}
