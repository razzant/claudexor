import { existsSync, lstatSync, realpathSync, symlinkSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import {
  programPath,
  programPlatform,
  programUpdateAvailable,
  rawPathEntries,
  resolveHarnessCommandOnPath,
  selectProgramEntry,
  type ProgramResolutionOptions,
} from "@claudexor/core";
import {
  ControlProblem,
  type HarnessProgram,
  type HarnessProgramCommand,
  type HarnessProgramPlatform,
  type SelectedHarnessProgram,
} from "@claudexor/schema";
import type { InstallerRuntime } from "./harness-install-runtime.js";
import { productNpmCopy, type ProductNpmCopy } from "./harness-npm-conversion.js";

/** A path through the real path of its nearest existing ancestor. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), basename(path));
  }
}

/** The declared installer's file through its folder's real path, as selections
 * report real paths; a linked HOME or folder compares as what it points to. */
export function nativeTarget(program: HarnessProgram, runtime: InstallerRuntime): string | null {
  const native = programPlatform(program, runtime.platform)?.nativeInstall;
  if (!native) return null;
  const file = programPath(native.path, runtime.sourceEnv);
  return file ? join(real(resolve(dirname(file))), basename(file)) : null;
}

const offLine = (program: HarnessProgram, version: string | null) =>
  !!program.majorVersion && !!version && Number(version.split(".")[0]) !== program.majorVersion;

/** Observes the program with some paths masked; inventory passes a nonblocking one. */
type ProgramRead = (
  program: HarnessProgram,
  options: Omit<ProgramResolutionOptions, "spawn">,
) => SelectedHarnessProgram | Promise<SelectedHarnessProgram>;
export interface SelectionCommands {
  copy: ProductNpmCopy | null;
  data: HarnessProgramPlatform | undefined;
}

/** The product npm copy a selection is and the commands available for it. */
export async function selectionCommands(
  program: HarnessProgram,
  selection: SelectedHarnessProgram,
  runtime: InstallerRuntime,
  read: ProgramRead,
): Promise<SelectionCommands> {
  const copy = productNpmCopy(program, selection, runtime);
  return { copy, data: await platformFor(program, selection, runtime, copy, read) };
}

/**
 * A declared installer serves a missing program, an unpinned product npm copy
 * and its own file, at the newest or one exact version in one step. It never
 * replaces a link, folder or other file at its target, nor a program behind an
 * npm copy that is not its declared line. A plain Update leaves a selected
 * program of another line, or its own file when that cannot be identified, to an
 * exact version. A displaced copy gets no Update or exact version. Only a
 * conversion to an existing file needs a version read behind the npm copy.
 */
async function platformFor(
  program: HarnessProgram,
  selection: SelectedHarnessProgram,
  runtime: InstallerRuntime,
  copy: ProductNpmCopy | null,
  read: ProgramRead,
): Promise<HarnessProgramPlatform | undefined> {
  const data = programPlatform(program, runtime.platform);
  const target = nativeTarget(program, runtime);
  const pinned = copy && selection.overrideValue !== null;
  if (!data?.nativeInstall || !data.install || !target || pinned) return data;
  const native = data.nativeInstall;
  const serve = { ...data, update: data.install, exactVersion: native.exactVersion };
  const refuse = (reason: string, exactVersion?: HarnessProgramCommand) => ({
    ...data,
    install: undefined,
    update: undefined,
    exactVersion,
    reasons: { install: reason, update: reason, exactVersion: reason },
  });
  let found: "absent" | "file" | "other" = "absent";
  try {
    found = lstatSync(target).isFile() ? "file" : "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") found = "other";
  }
  const occupied = `${target} already exists. The installer can replace only a regular file it can identify as the selected program; it leaves links and other entries in place.`;
  const line = `Claudexor supports only ${program.majorVersion}.x`;
  const exact = program.majorVersion
    ? `an exact ${program.majorVersion}.x version`
    : "an exact version";
  if (!selection.path) return found === "absent" ? serve : refuse(occupied);
  if (copy) {
    if (found === "other") return refuse(occupied);
    const maskedPaths = [...copy.launchers, ...copy.entrypoints];
    if (found === "absent") {
      // The target is not on disk yet. Search only the existing PATH prefix
      // that could beat it, using the same resolver and npm mask as conversion.
      const entries = rawPathEntries(runtime.environment.PATH ?? "", runtime.platform);
      const slot = entries.findIndex((entry) => real(resolve(entry)) === dirname(target));
      if (slot > 0) {
        const environment = {
          ...runtime.environment,
          PATH: entries.slice(0, slot).join(delimiter),
        };
        const { path } = selectProgramEntry(program, {
          ...runtime,
          environment,
          maskedPaths,
        }).observed;
        if (path)
          return refuse(
            `${path} would be selected before ${target} after setting aside the npm copy.`,
          );
      }
      return serve;
    }
    const hidden = await read(program, { ...runtime, maskedPaths });
    if (hidden.realPath !== target)
      return refuse(
        `Conversion needs ${target}, which the installer writes, to be the program found once the npm copy is set aside, but ${hidden.path ? `${hidden.path} is found` : "nothing is found"}.`,
      );
    if (!hidden.version || offLine(program, hidden.version))
      return refuse(
        `${target}, found once the npm copy is set aside, ${hidden.version ? `reports ${hidden.version}; ${line}` : "did not answer --version"}. Select that path with ${program.overrideEnv} and request ${exact} before converting the npm copy.`,
      );
    return serve;
  }
  if (selection.realPath === target)
    return !selection.version
      ? refuse(
          `A plain Update does not overwrite a program it cannot identify; request ${exact} to replace ${target}.`,
          native.exactVersion,
        )
      : offLine(program, selection.version)
        ? refuse(
            `The selected ${program.id} reports ${selection.version}; ${line}. Request an exact ${program.majorVersion}.x version to replace it.`,
            native.exactVersion,
          )
        : serve;
  if (selection.realPath && new RegExp(native.displaced).test(selection.realPath))
    return refuse(
      `The selected ${program.id} at ${selection.realPath} is not ${target}, where the vendor's installer and its own updater write, so an update would leave this copy selected.`,
    );
  // Another copy keeps its vendor commands; its own updater stays on its line.
  return offLine(program, selection.version)
    ? refuse(
        `The selected ${program.id} at ${selection.realPath ?? selection.path} reports ${selection.version}; ${line}, and a plain Update keeps its line.`,
        data.exactVersion,
      )
    : data;
}

/**
 * A declared installer checks its own target first. If absent, a competing
 * launcher must not satisfy its "already installed" version check. Mask just
 * that name in the installer's child; keep every directory and its tools.
 */
export function nativeScript(
  program: HarnessProgram,
  runtime: InstallerRuntime,
  command: HarnessProgramCommand,
  before: SelectedHarnessProgram,
) {
  const data = programPlatform(program, runtime.platform);
  const target = nativeTarget(program, runtime);
  if (
    !data?.nativeInstall ||
    !target ||
    command.kind !== "script" ||
    (command !== data.install && command !== data.nativeInstall.exactVersion)
  )
    return null;
  return {
    target,
    previousVersion: before.realPath === target ? before.version : null,
    environment(env: NodeJS.ProcessEnv, scratch: string): NodeJS.ProcessEnv {
      const { platform } = runtime;
      const inherited = env.PATH ?? "";
      const folder = dirname(target);
      const name = basename(target);
      const head = [folder];
      if (
        !existsSync(target) &&
        resolveHarnessCommandOnPath(name, inherited, platform, env).command
      ) {
        const fail = ["/usr/bin/false", "/bin/false"].find(
          (file) => resolveHarnessCommandOnPath(file, "", platform, env).command,
        );
        if (!fail)
          throw new Error(
            `Cannot mask ${name} for the installer without a system false executable.`,
          );
        // The symlink runs a system executable even when the scratch mount is noexec.
        symlinkSync(fail, join(scratch, name));
        head.push(scratch);
      }
      const PATH = [
        ...head,
        ...rawPathEntries(inherited, platform).filter((entry) => entry !== folder),
      ].join(delimiter);
      return { ...env, PATH };
    },
  };
}

/**
 * What the final observation `after` must show: the declared line after a
 * vendor command (`started`), and after a repeat Install where a declared
 * installer serves the platform; its effect stays recorded and is never rolled
 * back. After a declared installer, its `target` file at any requested `version`.
 */
export function settledProblem(
  program: HarnessProgram,
  runtime: InstallerRuntime,
  after: SelectedHarnessProgram,
  started: boolean,
  version: string | null,
  script: ReturnType<typeof nativeScript>,
): ControlProblem | null {
  const judged = started || !!programPlatform(program, runtime.platform)?.nativeInstall;
  if (judged && offLine(program, after.version))
    return ControlProblem.parse({
      code: "program_unsupported_major",
      message: started
        ? `After the vendor command, the selected ${program.id} reports ${after.version}; Claudexor supports only ${program.majorVersion}.x. The installed program was kept; nothing was rolled back.`
        : `The selected ${program.id} reports ${after.version}; Claudexor supports only ${program.majorVersion}.x. Install left it in place.`,
      retryable: false,
    });
  const wrong =
    !started || !script
      ? null
      : after.realPath !== script.target
        ? `the selected ${program.id} is ${after.path} (real path ${after.realPath}), not ${script.target}, which the installer writes`
        : version && after.version !== version
          ? `the selected ${program.id} reports ${after.version}, not the requested ${version}`
          : !version &&
              programUpdateAvailable(
                program.versionScheme,
                after.version,
                script.previousVersion,
              ) === "yes"
            ? `the selected ${program.id} changed from ${script.previousVersion} to the older version ${after.version} during a plain Update. The installed program was kept`
            : null;
  return wrong
    ? ControlProblem.parse({
        code: "program_verification_failed",
        message: `After the installer, ${wrong}.`,
        retryable: true,
      })
    : null;
}
