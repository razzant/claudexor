import type { CredentialProfile } from "@claudexor/schema";
import { measureModelPreparation, redactSecrets } from "@claudexor/util";
import type { ClaudeAuthStatusProbe } from "./auth-status.js";
import type { probeAuthStatus } from "./index.js";
import { ClaudeModelError } from "./model-refusal.js";
import { claudeNativeEnv, selectorFreeEnv } from "./native-home.js";
import { canonicalProfileConfigDir, probeClaudeCredentialProfile } from "./profile.js";

// The managed login a Claude model step runs under: its launch environment and
// its typed readiness in that environment.

type Env = Record<string, string | null | undefined>;

/**
 * Settings the unmodified CLI reads (named as in Claude Code 2.1.353): no
 * automatic compaction, no model substitution, no auto-memory section. They
 * prevent; the stream check (compaction frame, answering model) decides.
 */
const MODEL_STEP_ENV: Env = {
  DISABLE_AUTO_COMPACT: "1",
  CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
};

/** The managed login's own config dir and nothing that could select another
 * credential (`selectorFreeEnv`). The vendor CLI keeps custody of the
 * login; no token passes here. */
export function modelStepEnv(profile: CredentialProfile): Env {
  const configDir = canonicalProfileConfigDir(profile.isolation_locator ?? "");
  return selectorFreeEnv({ ...claudeNativeEnv({}, configDir), ...MODEL_STEP_ENV });
}

/** Only a managed Claude Code login is admitted to this transport (the
 * raw-model admission's own rule); other kinds stay Agent capabilities. */
export function refuseUnadmitted(profile: CredentialProfile): void {
  if (profile.credential_kind !== "config_dir_login")
    throw new ClaudeModelError(
      "auth_required",
      "The Claude model transport uses a managed Claude Code login only.",
      {
        credentialProfileId: profile.profile_id,
        failure: { cause: "auth", scope: "account", generation: "not_started" },
      },
    );
}

/**
 * Typed readiness, read by `claude auth status` in the launch's own
 * environment. A catalog read may lean on the short last-known-good grace;
 * a launch needs the vendor's current verdict, so a lost login or another
 * provider never reaches a paid or foreign route. A launch's proof reads the
 * very launcher it will spawn, from its working directory. Either wait is a
 * physical login probe of the operation that started it (`loginProbe`).
 */
export async function checkModelLogin(
  profile: CredentialProfile,
  signal: AbortSignal,
  purpose: "catalog" | "dispatch",
  probeStatus: typeof probeAuthStatus,
  launch?: { bin: string; cwd: string },
): Promise<void> {
  refuseUnadmitted(profile);
  const env = modelStepEnv(profile);
  const seen: { verdict?: ClaudeAuthStatusProbe } = {};
  const status = await measureModelPreparation("loginProbe", () =>
    probeClaudeCredentialProfile(
      profile,
      {
        probeAuthStatus: async (bin, options) =>
          (seen.verdict = await probeStatus(launch?.bin ?? bin, {
            ...options,
            env,
            ...(launch ? { cwd: launch.cwd } : {}),
          })),
        // A managed login has no Claudexor-held secret to resolve.
        resolveProfileSecret: () => null,
      },
      signal,
    ),
  );
  signal.throwIfAborted();
  // A login the vendor reports as fully gone is `auth_required` whatever
  // provider its settings name: there is nothing left to confirm a source of.
  const loggedOut = seen.verdict?.loggedIn === false && seen.verdict.probeError === null;
  const provider = seen.verdict?.apiProvider;
  if (!loggedOut && provider !== undefined && provider !== "firstParty")
    throw new ClaudeModelError(
      "credential_source_unconfirmed",
      "Claude Code reports a provider other than Anthropic for this login.",
      {
        credentialProfileId: profile.profile_id,
        reportedProvider: redactSecrets(provider).slice(0, 80),
        failure: { cause: "auth", scope: "account", generation: "not_started" },
      },
    );
  if (status.availability === "available" && status.verification !== "failed") return;
  if (status.availability === "unknown" && status.stale && purpose === "catalog") return;
  if (status.availability === "unknown")
    throw new ClaudeModelError(
      "credential_probe_failed",
      `The Claude account could not be verified: ${redactSecrets(status.detail ?? "unknown")}`,
      { credentialProfileId: profile.profile_id },
      true,
    );
  throw new ClaudeModelError(
    "auth_required",
    `The Claude account is not ready: ${redactSecrets(status.detail ?? "not logged in")}`,
    {
      credentialProfileId: profile.profile_id,
      failure: { cause: "auth", scope: "account", generation: "not_started" },
    },
  );
}
