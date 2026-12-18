import { defineHarnessProgram } from "@claudexor/core";
import type {
  HarnessNewestSource,
  HarnessProgramCommand,
  HarnessProgramPlatform,
} from "@claudexor/schema";

/**
 * The published OpenCode 1 pointer that the vendor's V1 installer reads first:
 * `opencode-ai` carries only 1.x (2.x ships as `@opencode/cli`), whereas GitHub's
 * Latest release may be 2.x. One HTTPS metadata read; nothing runs through npm.
 * It does not prove every platform asset is published yet.
 */
const OPENCODE_V1_NEWEST: HarnessNewestSource = {
  url: "https://registry.npmjs.org/opencode-ai/latest",
  pick: {
    kind: "json",
    field: "version",
  },
};

/**
 * The vendor's OpenCode 1 installer at the commit of its v1.19.6 sources
 * (SHA-256 a2dd59522b9a091b6cdb2e4870c0f2135f7da09807cd5a7e04222d4316925b72).
 * `https://opencode.ai/install`, which 1.x's own `upgrade` also fetches for
 * programs under `.opencode/bin` or `.local/bin`, now serves OpenCode 2. This
 * script reads the newest 1.x itself, refuses 2.x and writes only
 * `~/.opencode/bin/opencode`; `--no-modify-path` leaves shell profiles alone.
 */
const v1Installer = (...args: string[]): HarnessProgramCommand => ({
  kind: "script",
  url: "https://raw.githubusercontent.com/anomalyco/opencode/f4e363c8295fa90a03dddc451882fffe8fbce357/install",
  interpreter: "/bin/bash",
  interpreterArgs: [],
  args: ["--no-modify-path", ...args],
});

const posix: HarnessProgramPlatform = {
  launcherDirs: ["{home}/.local/bin", "{home}/.opencode/bin"],
  newest: OPENCODE_V1_NEWEST,
  // Package managers and other copies keep OpenCode's own updater.
  update: {
    kind: "exec",
    command: "{program}",
    args: ["upgrade"],
  },
  install: v1Installer(),
  exactVersion: {
    kind: "exec",
    command: "{program}",
    args: ["upgrade", "{version}"],
  },
  nativeInstall: {
    path: "{home}/.opencode/bin/opencode",
    exactVersion: v1Installer("--version", "{version}"),
    // 1.x `upgrade` checks process.execPath for these folders and runs the
    // mutable curl installer for `$HOME`. An alias alone doesn't choose curl.
    displaced: "\\.(?:opencode|local)/bin",
  },
};

/** Vendor distribution contract; fixture stamps never select an install. */
export const OPENCODE_PROGRAM = defineHarnessProgram({
  id: "opencode",
  launchers: [
    {
      name: "opencode",
    },
  ],
  versionScheme: "semver",
  releaseNotesUrl: "https://github.com/anomalyco/opencode/releases",
  overrideEnv: "CLAUDEXOR_OPENCODE_BIN",
  installationEnv: ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"],
  legacyNpmPackage: "opencode-ai",
  majorVersion: 1,
  platforms: {
    darwin: posix,
    linux: posix,
    win32: {
      launcherDirs: [
        "{home}/.local/bin",
        "{home}/.opencode/bin",
        "{localAppData}/Microsoft/WinGet/Links",
      ],
      newest: OPENCODE_V1_NEWEST,
      update: {
        kind: "exec",
        command: "{program}",
        args: ["upgrade"],
      },
      exactVersion: {
        kind: "exec",
        command: "{program}",
        args: ["upgrade", "{version}"],
      },
      reasons: {
        install: "OpenCode 1.x has no supported unattended Windows installer (#668).",
      },
    },
  },
});
