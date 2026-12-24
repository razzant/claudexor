/** What maintenance offers for one observed selection, and why it does not. */
import { resolveHarnessCommandOnPath } from "@claudexor/core";
import type {
  HarnessMaintenanceEntry,
  HarnessProgram,
  HarnessProgramCommand,
  HarnessProgramPlatform,
  SelectedHarnessProgram,
} from "@claudexor/schema";
import type { InstallerRuntime } from "./harness-install-runtime.js";
import type { SelectionCommands } from "./harness-native-install.js";
import { previewProgramCommand } from "./harness-program-command.js";

const action = (available: boolean, reason: string, commands: HarnessProgramCommand[]) => ({
  available,
  reason: available ? null : reason,
  commands: available ? commands : [],
});

/** Why an installer with declared effects did not run: the effects, and the
 * commands that take consent to them. No other surface takes it. */
export function installerEffectsReason(
  harness: string,
  effects: string,
  verb: "install" | "update" = "update",
): string {
  const command = `claudexor harness ${verb} ${harness}`;
  return `This installer runs only after you accept what else it changes. ${effects} To accept, run \`${command}\` in a terminal on this machine, or \`${command} --yes --accept-installer-effects\` without one.`;
}

/** Why Install does not run. It points to Update only where Update has a command
 * for the selection; otherwise this platform's own reason stands. */
function installRefusal(
  program: HarnessProgram,
  data: HarnessProgramPlatform | undefined,
  platform: NodeJS.Platform,
  selection: Pick<SelectedHarnessProgram, "path" | "version">,
  updates: boolean,
): string {
  const own = data?.install
    ? "A program is already selected."
    : (data?.reasons?.install ?? `${program.id} has no installer for ${platform}.`);
  if (!selection.path) return own;
  if (selection.version) return updates ? "A program is already selected; use Update." : own;
  return updates
    ? "The selected program cannot answer --version; repair it or use Update before installing."
    : `The selected program cannot answer --version. ${own}`;
}

export function programActions(
  program: HarnessProgram,
  selection: SelectedHarnessProgram,
  runtime: InstallerRuntime,
  { copy, data }: SelectionCommands,
): HarnessMaintenanceEntry["actions"] {
  const harness = program.id;
  const converting = copy !== null;
  const pinnedCopy = converting && selection.overrideValue !== null;
  const pinnedReason =
    "An override pins the program to the old product-made npm copy; clearing the override lets Update replace it.";
  const update = converting ? data?.install : data?.update;
  const preview = (command: HarnessProgramCommand | undefined, path = selection.path) =>
    command ? [previewProgramCommand(command, runtime, path)] : [];
  const exactCommands =
    converting && data?.exactVersion?.kind === "exec" && data.exactVersion.command === "{program}"
      ? [...preview(data.install), ...preview(data.exactVersion, null)]
      : preview(data?.exactVersion);
  // An action this platform has no command for gives the platform's own reason,
  // never a pointer to the other action, which may be unavailable too.
  const actions = {
    install: action(
      !selection.path && !!data?.install,
      installRefusal(program, data, runtime.platform, selection, !!update),
      preview(data?.install),
    ),
    update: action(
      !!selection.path && !!update && !pinnedCopy,
      pinnedCopy
        ? pinnedReason
        : !selection.path && update
          ? data?.install
            ? "No program is selected; use Install."
            : `No program is selected. ${installRefusal(program, data, runtime.platform, selection, false)}`
          : ((converting ? data?.reasons?.install : data?.reasons?.update) ??
            `${harness} has no update command for ${runtime.platform}.`),
      preview(update),
    ),
    exactVersion: action(
      !pinnedCopy &&
        !!data?.exactVersion &&
        (!converting || !!data.install) &&
        (data.exactVersion.kind !== "exec" ||
          data.exactVersion.command !== "{program}" ||
          !!selection.path),
      pinnedCopy
        ? pinnedReason
        : converting && !data?.install
          ? (data?.reasons?.install ??
            `${harness} has no vendor installer for this conversion on ${runtime.platform}.`)
          : (data?.reasons?.exactVersion ??
            (selection.path
              ? `${harness} has no exact-version command for ${runtime.platform}.`
              : "Install the program before requesting an exact version.")),
      exactCommands,
    ),
  };
  // Windows can launch app execution aliases that are not readable executable
  // images. Only the OS launch can establish that an installer command is absent.
  if (runtime.platform === "win32") return actions;
  for (const offered of Object.values(actions)) {
    if (!offered.available) continue;
    for (const command of offered.commands) {
      if (command.kind !== "exec" || command.command.startsWith("{")) continue;
      if (
        !resolveHarnessCommandOnPath(
          command.command,
          runtime.environment.PATH ?? "",
          runtime.platform,
          runtime.environment,
        ).command
      ) {
        offered.available = false;
        offered.reason = `${command.command} is not available on this machine; install it before running this vendor command.`;
        offered.commands = [];
        break;
      }
    }
  }
  return actions;
}
