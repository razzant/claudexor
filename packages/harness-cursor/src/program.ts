import { defineHarnessProgram } from "@claudexor/core";
import type { HarnessProgramCommand, HarnessProgramPlatform } from "@claudexor/schema";

const posix: HarnessProgramPlatform = {
  launcherDirs: ["{home}/.local/bin", "{home}/.cursor/bin"],
  newest: {
    url: "https://cursor.com/install",
    pick: {
      kind: "pattern",
      pattern: "versions/([0-9]{4}\\.[0-9]{2}\\.[0-9]{2}-[A-Za-z0-9]+)",
    },
  },
  update: {
    kind: "exec",
    command: "{program}",
    args: ["update"],
  },
  install: {
    kind: "script",
    url: "https://cursor.com/install",
    interpreter: "/bin/bash",
    interpreterArgs: [],
    args: [],
  },
  reasons: {
    exactVersion: "cursor does not provide an exact-version command.",
  },
};

/** The Windows installer's folder, which it puts first on the user PATH. */
const WINDOWS_ROOT = "{localAppData}/cursor-agent";
/** Its builds, as named and ordered (date only) by its launcher script. */
const WINDOWS_BUILD =
  "^(?<year>[0-9]{4})\\.(?<month>[0-9]{1,2})\\.(?<day>[0-9]{1,2})(?:-[0-9]{2}-[0-9]{2}-[0-9]{2})?-[a-f0-9]+$";
/** Cursor's installer, which it also asks to be run again for an update. It
 * writes below LOCALAPPDATA, so it gets the folder `WINDOWS_ROOT` names. */
const WINDOWS_INSTALLER: HarnessProgramCommand = {
  kind: "script",
  url: "https://cursor.com/install?win32=true",
  interpreter: "powershell",
  interpreterArgs: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"],
  args: [],
  env: { LOCALAPPDATA: "{localAppData}" },
};

/** Vendor distribution contract; fixture stamps never select an install. */
export const CURSOR_PROGRAM = defineHarnessProgram({
  id: "cursor",
  launchers: [
    {
      name: "cursor-agent",
    },
    {
      name: "agent",
      realPathPattern: "[/\\\\]cursor-agent[/\\\\]versions[/\\\\][^/\\\\]+[/\\\\]cursor-agent$",
    },
  ],
  versionScheme: "date-hash",
  // Accepted by the oldest recorded adapter build, 2026.08.11-e8db854.
  childUpdateArgs: ["--disable-auto-update"],
  overrideEnv: "CLAUDEXOR_CURSOR_BIN",
  installationEnv: [
    "CURSOR_CONFIG_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
  ],
  platforms: {
    darwin: posix,
    linux: posix,
    win32: {
      launcherDirs: [
        WINDOWS_ROOT,
        "{home}/.local/bin",
        "{home}/.cursor/bin",
        "{localAppData}/Microsoft/WinGet/Links",
      ],
      // The installed cmd and PowerShell scripts promote staged builds, then
      // start a build's node.exe with index.js. The engine starts that pair.
      packageLauncher: {
        root: WINDOWS_ROOT,
        script: "cursor-agent.cmd",
        builds: "versions",
        build: WINDOWS_BUILD,
        interpreter: "node.exe",
        entry: "index.js",
        env: { CURSOR_INVOKED_AS: "cursor-agent.cmd" },
        defaults: { NODE_COMPILE_CACHE: "{localAppData}/cursor-compile-cache" },
      },
      install: WINDOWS_INSTALLER,
      update: WINDOWS_INSTALLER,
      installerEffects:
        "Cursor's Windows installer puts %LOCALAPPDATA%\\cursor-agent first on your user PATH before it downloads anything, and that stays even if the download fails. It replaces the agent and cursor-agent commands in that folder, so agent starts Cursor even where Grok had taken that name. If Cursor had switched agent to Grok, the installer may start cursor-agent once to end that, which can activate an update Cursor had staged. It also replaces the folder of the build it installs and lets Cursor remove older builds; Cursor's other data in %LOCALAPPDATA%\\cursor-agent stays. Close running Cursor agents first: while one runs, those commands keep the previous version, although Claudexor may already start the new build.",
      // The Windows installer names the build it installs.
      newest: {
        url: WINDOWS_INSTALLER.url,
        pick: {
          kind: "pattern",
          pattern:
            "\\$version = '([0-9]{4}\\.[0-9]{1,2}\\.[0-9]{1,2}(?:-[0-9]{2}-[0-9]{2}-[0-9]{2})?-[A-Fa-f0-9]+)'",
        },
      },
      reasons: { exactVersion: "Cursor does not provide an exact-version command." },
    },
  },
});
