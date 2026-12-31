import { selectProgramLauncher } from "@claudexor/core";
import { AGY_PROGRAM } from "./program.js";
import { join } from "node:path";
import { lstat } from "node:fs/promises";
import { canonicalIsolationLocator, providerScrubEnv } from "@claudexor/core";
import type { CredentialProfile, CredentialProfileStatus, HarnessRunSpec } from "@claudexor/schema";
import { CredentialProfileStatus as CredentialProfileStatusSchema } from "@claudexor/schema";
import { nowIso, redactSecrets } from "@claudexor/util";
import { agyProfileKeychainPath, isAgyProfileKeychainUnsafe } from "./keychain.js";
import { AGY_KNOWN_MODELS } from "./known-models.js";
import {
  classifyAgyPrintResult,
  runAgyPrintCommand,
  type AgyPrintCommandResult,
} from "./print-command.js";

type EnvMap = Record<string, string | null | undefined>;

export const AGY_BIN = () => selectProgramLauncher(AGY_PROGRAM);

/** Canonical, Claudexor-owned HOME for one named Antigravity binding. */
export function canonicalAgyProfileHome(locator: string): string {
  return canonicalIsolationLocator(locator, "credential profile Antigravity HOME");
}

/** Diagnostic-only path for stale-file precedence fixtures. Credential
 * readiness and routing never infer auth from this file: the effective
 * transport is platform/version dependent and only the vendor probe proves it. */
export function agyTokenPath(profileHome: string): string {
  return join(profileHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

/** Versions of the named store, never credential bytes or proof of login.
 * A platform-owned store cannot be versioned by this named HOME. */
export async function agyProfileLoginIdentity(profile: CredentialProfile): Promise<string | null> {
  if (process.platform === "win32" || profile.credential_kind !== "config_dir_login") return null;
  try {
    const home = canonicalAgyProfileHome(profile.isolation_locator ?? "");
    const paths = [agyTokenPath(home)];
    if (process.platform === "darwin") paths.push(agyProfileKeychainPath(home));
    const versions = await Promise.all(
      paths.map(async (path) => {
        try {
          if (canonicalIsolationLocator(path, "Antigravity profile login store") !== path)
            return null;
          const file = await lstat(path, { bigint: true });
          if (!file.isFile()) return null;
          return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].map(String);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          return null;
        }
      }),
    );
    return versions.every((version) => version !== null) &&
      versions.some((version) => version?.length)
      ? JSON.stringify([home, versions])
      : null;
  } catch {
    return null;
  }
}

/**
 * Exact strict-profile env: the profile HOME selects the vendor's whole
 * config root (`$HOME/.gemini/...`) — agy has no config-dir env var, HOME is
 * the single lever. `USERPROFILE` mirrors HOME for the win32 resolver, the
 * auto-updater is pinned off so the closed vendor binary cannot replace
 * itself mid-run, and the provider scrub drops every API-key route
 * (`GEMINI_API_KEY` included) so a native subscription run can never silently
 * turn metered (INV-061).
 *
 * Unlike Cursor — whose mutable state is separately relocatable via
 * `CURSOR_CONFIG_DIR`, so a run keeps state in its LANE home and reads auth
 * from the profile — agy has exactly one lever. Overriding HOME therefore
 * moves the vendor's conversations/brain/cache into the profile HOME too, and
 * the per-lane home is unused for agy runs. Deliberate, not an oversight: a
 * lane-scoped `.gemini` would be a dead directory the vendor never reads.
 * What holds today is per-lane RESUME: a lane replays its own vendor
 * conversation by id (`--conversation`, INV-137). Nothing scopes those
 * conversations to a lane yet — the vendor's project mechanism
 * (`--new-project`/`--project`, Л-19) is not wired here — so one profile HOME
 * accumulates every thread's vendor state, and conversations are NOT scoped per
 * chat thread.
 */
export function agyProfileRunEnv(profileHome: string, specEnv: EnvMap = {}): EnvMap {
  const home = canonicalAgyProfileHome(profileHome);
  return {
    ...specEnv,
    ...providerScrubEnv(),
    HOME: home,
    USERPROFILE: home,
    ...AGY_PROGRAM.childUpdateEnv,
  };
}

export type AgyResolvedProfileRoute = { home: string; env: EnvMap } | { refusal: string };

/**
 * INV-135 route construction only: validate the named binding and build the
 * exact scoped environment. Credential evidence belongs exclusively to the
 * vendor probe; this resolver never treats a fallback token file (or its
 * absence) as an auth oracle.
 */
export function resolveAgyProfileRoute(
  profile: Pick<CredentialProfile, "profile_id" | "credential_kind" | "isolation_locator">,
  specEnv: EnvMap = {},
): AgyResolvedProfileRoute {
  if (profile.credential_kind !== "config_dir_login")
    return {
      refusal: `credential profile "${profile.profile_id}": agy supports only the config_dir_login transport (a named profile HOME)`,
    };
  try {
    const home = canonicalAgyProfileHome(profile.isolation_locator ?? "");
    return { home, env: agyProfileRunEnv(home, specEnv) };
  } catch (err) {
    return { refusal: err instanceof Error ? err.message : String(err) };
  }
}

/** The HOME an agy child receives: the named binding's own HOME (applied
 * attempt evidence), since agy has no config-dir variable. */
export function agyChildHome(spec: Pick<HarnessRunSpec, "credential_profile">): string | null {
  const route = spec.credential_profile ? resolveAgyProfileRoute(spec.credential_profile) : null;
  return route && !("refusal" in route) ? route.home : null;
}

export interface AgyProfileProbeDeps {
  /** Injectable live probe (tests): print-mode `/model` under the profile env. */
  runModelProbe: (env: EnvMap, abortSignal?: AbortSignal) => Promise<AgyModelProbe>;
  /** Production adapter seam: prepare the profile before the vendor probe. */
  prepareProfileKeychain?: (home: string) => void;
  onLocalTimeout?: () => void;
}

export type AgyModelProbe =
  | { kind: "authenticated"; modelId: string | null }
  | { kind: "unauthenticated"; detail: string }
  | { kind: "unsupported_location"; detail: string }
  | { kind: "local_timeout"; detail: string }
  | { kind: "probe_failed"; detail: string };

/**
 * Quota-free liveness probe: `agy -p "/model" --output-format json` answers
 * from the CLI without spending a turn (vendor 1.1.11+ print-mode
 * slash-commands). SUCCESS proves the named binding authenticates in the
 * exact env its runs will spawn with (INV-067); an auth error is an honest
 * logged-out/revoked verdict, and a spawn/parse failure stays `unknown`.
 */
export async function defaultAgyModelProbe(
  env: EnvMap,
  abortSignal?: AbortSignal,
): Promise<AgyModelProbe> {
  try {
    const result = await runAgyPrintCommand(AGY_BIN(), "/model", env, { abortSignal });
    return classifyAgyModelProbeResult(result);
  } catch (err) {
    return {
      kind: "probe_failed",
      detail: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300),
    };
  }
}

/** Only the runner owns the typed quiet-timeout fact; empty output or a
 * diagnostic string cannot substitute for it. */
export function classifyAgyModelProbeResult(result: AgyPrintCommandResult): AgyModelProbe {
  const classified = classifyAgyPrintResult(result);
  if (classified.kind === "unauthenticated" || classified.kind === "unsupported_location")
    return classified;
  if (classified.kind === "probe_failed") {
    return result.kind === "failed" && result.reason === "timed_out" && result.quietLocalTimeout
      ? { kind: "local_timeout", detail: classified.detail }
      : classified;
  }
  const command = classified.envelope["command"];
  const data =
    command && typeof command === "object" && !Array.isArray(command)
      ? (command as Record<string, unknown>)["data"]
      : null;
  const id =
    data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)["id"]
      : null;
  return typeof id === "string" && id.trim()
    ? { kind: "authenticated", modelId: id }
    : { kind: "probe_failed", detail: "agy model envelope carried no model id" };
}

/** The status of the vendor's explicit refusal of one profile, for the doctor
 * probe and the quota cycle's reads alike (#793). A rejected sign-in is
 * unavailable. A location refusal is signed in but unusable, dated when the
 * vendor was asked; the fixed sentence is its whole detail, no login a cure. */
export function agyVendorRefusalStatus(
  profileId: string,
  refusal: { kind: "unauthenticated" | "unsupported_location"; detail: string },
  askedAt: string,
): CredentialProfileStatus {
  const vendor = {
    profile_id: profileId,
    harness_id: "agy",
    verification: "failed",
    verification_source: "vendor",
  };
  return CredentialProfileStatusSchema.parse(
    refusal.kind === "unauthenticated"
      ? {
          ...vendor,
          availability: "unavailable",
          detail: `Antigravity rejected the named binding credential: ${refusal.detail}`,
        }
      : {
          ...vendor,
          availability: "available",
          verification_reason: "unsupported_location",
          detail: refusal.detail,
          last_verified_at: askedAt,
        },
  );
}

/**
 * Doctor projection for one agy profile (INV-135): the SAME route resolution
 * the run uses, then the quota-free live probe. A valid profile must admit
 * the route even though agy has no default store at all — the orchestrator
 * consults THIS probe for pinned routing.
 */
export async function probeAgyCredentialProfile(
  profile: CredentialProfile,
  deps: AgyProfileProbeDeps = { runModelProbe: defaultAgyModelProbe },
  abortSignal?: AbortSignal,
): Promise<CredentialProfileStatus> {
  const base = { profile_id: profile.profile_id, harness_id: "agy" };
  const route = resolveAgyProfileRoute(profile);
  if ("refusal" in route)
    return CredentialProfileStatusSchema.parse({
      ...base,
      availability: "unavailable",
      verification: "failed",
      verification_source: "local_store",
      detail: route.refusal,
    });
  let keychainSetupWarning: string | null = null;
  try {
    deps.prepareProfileKeychain?.(route.home);
  } catch (error) {
    if (isAgyProfileKeychainUnsafe(error)) {
      return CredentialProfileStatusSchema.parse({
        ...base,
        availability: "unknown",
        verification: "not_run",
        detail: redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300),
      });
    }
    // A custom operational seam may model a recoverable security-tool miss.
    // Keep the vendor file fallback and disclose the degraded container on
    // the profile status rather than presenting a completely clean proof.
    keychainSetupWarning = redactSecrets(
      error instanceof Error ? error.message : String(error),
    ).slice(0, 300);
  }
  // When the vendor was asked: a refusal is dated no later than its question,
  // so evidence observed while it ran is never older than it (#793).
  const askedAt = nowIso();
  const probe = await deps.runModelProbe(route.env, abortSignal);
  // The id comes from the vendor's stdout: the detail names it only when it is
  // one of the adapter's own model hints, never an arbitrary value (#709).
  const known: readonly string[] = AGY_KNOWN_MODELS;
  const shownModel =
    probe.kind === "authenticated" && probe.modelId !== null && known.includes(probe.modelId)
      ? ` (model ${probe.modelId})`
      : "";
  if (probe.kind === "authenticated")
    return CredentialProfileStatusSchema.parse({
      ...base,
      availability: "available",
      verification: "passed",
      verification_source: "vendor",
      detail:
        `Antigravity accepted the named binding${shownModel}; whether the credential is backed by a keyring or file is not inferred` +
        (keychainSetupWarning
          ? `; private profile keychain setup degraded: ${keychainSetupWarning}`
          : ""),
      last_verified_at: nowIso(),
    });
  if (probe.kind === "unsupported_location" || probe.kind === "unauthenticated")
    return agyVendorRefusalStatus(profile.profile_id, probe, askedAt);
  if (probe.kind === "local_timeout" && !keychainSetupWarning) deps.onLocalTimeout?.();
  return CredentialProfileStatusSchema.parse({
    ...base,
    availability: "unknown",
    verification: "not_run",
    detail: keychainSetupWarning
      ? `Private profile keychain setup failed: ${keychainSetupWarning}`
      : probe.detail,
  });
}
