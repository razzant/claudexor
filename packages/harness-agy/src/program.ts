import { defineHarnessProgram } from "@claudexor/core";
import {
  HarnessCapabilityProfile as HarnessCapabilityProfileSchema,
  type HarnessCapabilityProfile,
  type HarnessProgramPlatform,
} from "@claudexor/schema";

const posix: HarnessProgramPlatform = {
  launcherDirs: ["{home}/.local/bin"],
  newest: {
    url: "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{arch}.json",
    pick: {
      kind: "json",
      field: "version",
    },
  },
  update: {
    kind: "exec",
    command: "{program}",
    args: ["update"],
  },
  install: {
    kind: "script",
    url: "https://antigravity.google/cli/install.sh",
    interpreter: "/bin/bash",
    interpreterArgs: [],
    args: [],
  },
  reasons: {
    exactVersion: "agy does not provide an exact-version command.",
  },
  architectures: {
    arm64: "darwin_arm64",
    x64: "darwin_amd64",
  },
};

/** Vendor distribution contract; fixture stamps never select an install. */
export const AGY_PROGRAM = defineHarnessProgram({
  id: "agy",
  launchers: [
    {
      name: "agy",
    },
  ],
  versionScheme: "semver",
  releaseNotesUrl: "https://antigravity.google/docs/cli/commands/changelog/",
  overrideEnv: "CLAUDEXOR_AGY_BIN",
  installationEnv: ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"],
  childUpdateEnv: {
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  },
  platforms: {
    darwin: posix,
    linux: { ...posix, architectures: { arm64: "linux_arm64", x64: "linux_amd64" } },
    win32: {
      launcherDirs: [
        "{home}/.local/bin",
        "{localAppData}/Microsoft/WinGet/Links",
        "{localAppData}/agy/bin",
      ],
      newest: {
        url: "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{arch}.json",
        pick: {
          kind: "json",
          field: "version",
        },
      },
      update: {
        kind: "exec",
        command: "{program}",
        args: ["update"],
      },
      install: {
        kind: "script",
        url: "https://antigravity.google/cli/install.ps1",
        interpreter: "powershell",
        interpreterArgs: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"],
        args: [],
      },
      reasons: {
        exactVersion: "agy does not provide an exact-version command.",
      },
      architectures: {
        arm64: "windows_arm64",
        x64: "windows_amd64",
      },
    },
  },
});

/**
 * Agy's print mode treats an openable CONIN$ as an interactive terminal
 * (print-command.ts, antigravity-cli#508), and its runs select print mode from
 * piped stdin. Until a supported agy is proven to ignore CONIN$, its runs and
 * its version probes (the discovery probe and the workspace_write run's
 * observation, workspace-write-cli.ts) keep starting without a console on
 * Windows, while other harnesses get an invisible one; console programs an agy
 * run starts may open windows of their own.
 */
export const AGY_WINDOWS_CONSOLE = "none";

/** One manifest-owned declaration of the managed login's stdin contract. */
export const AGY_MANAGED_LOGIN = { stdin: "terminal" } as const;

/**
 * Static auth/profile policy. Windows Credential Manager is scoped to the OS
 * user, not the profile HOME, so only one enabled binding is honest there.
 * Darwin keeps both the vendor file fallback and its private profile-local
 * keychain; Linux retains the legacy profile-scoped file route.
 */
export const AGY_CAPABILITY_PROFILE: HarnessCapabilityProfile =
  HarnessCapabilityProfileSchema.parse({
    auth: {
      supported_sources: ["native_session"],
      preferred_source: "native_session",
      credential_transports: [
        {
          source: "native_session",
          kind: "config_file",
          relocatable_by: ["HOME"],
          platforms: ["linux"],
        },
        {
          source: "native_session",
          kind: "config_file",
          relocatable_by: ["HOME"],
          platforms: ["darwin"],
        },
        {
          source: "native_session",
          kind: "os_keychain",
          relocatable_by: ["HOME"],
          platforms: ["darwin"],
        },
        {
          source: "native_session",
          kind: "os_keychain",
          relocatable_by: [],
          platforms: ["win32"],
        },
      ],
      credential_profile_policies: [
        {
          source: "native_session",
          platforms: ["win32"],
          identity_scope: "os_user",
          max_enabled_profiles: 1,
          cleanup_owner: "vendor",
        },
      ],
      managed_login: AGY_MANAGED_LOGIN,
    },
    // workspace_write rides the vendor's `--mode accept-edits` permission policy;
    // on agy >= 1.5.8 its session-only `--settings` also request the vendor's
    // terminal sandbox (requested, not verified by the engine) — the same
    // tool_policy class as claude/cursor.
    access_control: {
      readonly_mechanism: "permission_deny",
      write_mechanism: "tool_policy",
      auxiliary_writable_roots: false,
    },
    isolation: {
      supported_containment: ["env_or_file_injection", "private_per_profile_keychain"],
    },
    // Offered as exact private copies the model reaches through its own tools
    // (attachments.ts): print mode has no native media input. Only the types
    // its read_file tool read live on agy 1.6.1 are declared (audio ended the
    // turn there). Engine admission bounds, not vendor guarantees: agy's own
    // per-request media budget may leave media out, and no run used the maxima.
    attachment_inputs: [
      {
        kind: "image",
        mime_types: ["image/png"],
        max_bytes: 20 * 1024 * 1024,
        max_count: 4,
        transport: "file_path",
      },
      {
        kind: "file",
        mime_types: ["application/pdf", "video/mp4"],
        max_bytes: 20 * 1024 * 1024,
        max_count: 4,
        transport: "file_path",
      },
    ],
  });
