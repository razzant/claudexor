import { existsSync, lstatSync, readdirSync, realpathSync, symlinkSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import {
  describeSkipped,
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

/** What is at a path, by identity: a reinstall puts a new one there. Null when unreadable. */
function fileId(path: string): string | null {
  try {
    const { dev, ino } = lstatSync(path, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return null;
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

/** What a declared package's file starts by the resolver runs use, or why it starts nothing. */
function starts(file: string, { environment, platform }: InstallerRuntime) {
  const { command, skipped } = resolveHarnessCommandOnPath(file, "", platform, environment);
  return {
    path: command?.entrypoint ?? null,
    refusal: describeSkipped(skipped),
    vacant: skipped.some((item) => item.vacant),
  };
}

/** A declared package's own launcher and what it starts; null where no package is declared. */
function ownPackage(program: HarnessProgram, runtime: InstallerRuntime) {
  const launcher = programPlatform(program, runtime.platform)?.packageLauncher;
  if (!launcher) return null;
  const file = join(resolve(programPath(launcher.root, runtime.environment)), launcher.script);
  return { file, ...starts(file, runtime) };
}

/** Why an installed package leaves nothing selected; null when that is not the case. */
export function packageProblem(
  program: HarnessProgram,
  runtime: InstallerRuntime,
  selection: SelectedHarnessProgram,
): string | null {
  const refusal = selection.path ? null : ownPackage(program, runtime)?.refusal;
  return refusal ? `No ${program.id} program is selected: ${refusal}.` : null;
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
 *
 * A package's installer serves a missing program, which a launcher without any
 * build is too, and what the package's own launcher starts, even when that does
 * not answer --version. It serves no override, no other copy and no package
 * whose builds its launcher refuses to choose from.
 */
async function platformFor(
  program: HarnessProgram,
  selection: SelectedHarnessProgram,
  runtime: InstallerRuntime,
  copy: ProductNpmCopy | null,
  read: ProgramRead,
): Promise<HarnessProgramPlatform | undefined> {
  const data = programPlatform(program, runtime.platform);
  const own = data?.install && ownPackage(program, runtime);
  if (data && own) {
    const refused = own.vacant ? null : packageProblem(program, runtime, selection);
    const reason =
      selection.overrideValue !== null
        ? `${program.overrideEnv} names ${selection.overrideValue}, which the installer does not replace; clear it before installing or updating.`
        : refused
          ? `${refused} Repair or remove what this names, then install.`
          : selection.path && selection.path !== own.path
            ? `The selected ${program.id} is ${selection.path}, not what ${own.file} starts, and the installer changes only the latter. Update this copy with the tool that installed it, or take it off PATH.`
            : null;
    if (!reason) return data;
    const reasons = { ...data.reasons, install: reason, update: reason };
    return { ...data, install: undefined, update: undefined, reasons };
  }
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

/** What the selection must show once a declared installer has run. */
interface InstallerResult {
  /** The version it replaces; a plain Update may not end on an older one. */
  previousVersion: string | null;
  /** The version its script names, where the newest version is read from it. */
  names?: string | null;
  /** What it installed, in words, when the selection is something else. */
  missed(after: SelectedHarnessProgram): string | null;
  /** The build folder a finished run puts in place, unless it is proven new and starts. */
  unproven?(after: SelectedHarnessProgram): string | null;
  /** Whether the installer put the selected build's own folder in place; only a package tells. */
  renewed?(after: SelectedHarnessProgram): boolean;
  /** The one file a native installer writes, by its real path. */
  target?: string;
  environment?(env: NodeJS.ProcessEnv, scratch: string): NodeJS.ProcessEnv;
}

/**
 * A package's installer must leave selected what the package's own launcher
 * starts, and the build its script names, or else the selected one, must be in
 * a new folder and able to start: the script may end without an error code
 * although it installed nothing or a part, a reinstall changes neither path nor
 * version, and a later build stays selected over the one just added.
 *
 * A native one checks its own target first. If absent, a competing launcher
 * must not satisfy its "already installed" version check. Mask just that name
 * in the installer's child; keep every directory and its tools.
 */
export function installerResult(
  program: HarnessProgram,
  runtime: InstallerRuntime,
  command: HarnessProgramCommand,
  before: SelectedHarnessProgram,
): InstallerResult | null {
  const data = programPlatform(program, runtime.platform);
  const launcher = data?.packageLauncher;
  const own = ownPackage(program, runtime);
  if (launcher && own && command.kind === "script") {
    const builds = join(dirname(own.file), launcher.builds);
    // Windows finds a build in any capitalization; the script may use another one.
    const key = (name: string) => (runtime.platform === "win32" ? name.toLowerCase() : name);
    // Without that folder there are no builds; an unreadable one throws before anything runs.
    const there = lstatSync(builds, { throwIfNoEntry: false });
    const earlier = new Map(
      (!there || there.isFile() ? [] : readdirSync(builds)).map(
        (name) => [key(name), fileId(join(builds, name))] as const,
      ),
    );
    const isNew = (folder: string) => {
      const id = fileId(folder);
      // Undefined: not there before. Null: there but unread, so nothing proves this one new.
      const was = earlier.get(key(basename(folder)));
      return !!id && was !== null && id !== was;
    };
    return {
      previousVersion: before.version,
      missed: (after) =>
        after.path === ownPackage(program, runtime)?.path ? null : `what ${own.file} starts`,
      renewed: ({ path }) => !!path && dirname(dirname(path)) === builds && isNew(dirname(path)),
      unproven({ path }) {
        const folder = join(builds, this.names ?? basename(dirname(path!)));
        if (!isNew(folder)) return folder;
        const { path: entry, refusal } = starts(join(folder, launcher.entry), runtime);
        return entry ? null : refusal ? `${folder}: ${refusal}` : folder;
      },
    };
  }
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
    missed: (after) => (after.realPath === target ? null : `${target}, which the installer writes`),
    environment(env, scratch) {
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
 * back. After a declared installer, what it installed at any requested `version`.
 */
export function settledProblem(
  program: HarnessProgram,
  runtime: InstallerRuntime,
  after: SelectedHarnessProgram,
  started: boolean,
  version: string | null,
  installer: InstallerResult | null,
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
  const missed = started ? installer?.missed(after) : null;
  const unproven = started ? installer?.unproven?.(after) : null;
  const wrong =
    !started || !installer
      ? null
      : missed
        ? `the selected ${program.id} is ${after.path} (real path ${after.realPath}), not ${missed}`
        : version && after.version !== version
          ? `the selected ${program.id} reports ${after.version}, not the requested ${version}`
          : !version &&
              programUpdateAvailable(
                program.versionScheme,
                after.version,
                installer.previousVersion,
              ) === "yes"
            ? `the selected ${program.id} changed from ${installer.previousVersion} to the older version ${after.version} during a plain Update. The installed program was kept`
            : unproven
              ? `nothing shows that it put a new build in ${unproven}. Close any running ${program.id} agent and run it again`
              : null;
  return wrong
    ? ControlProblem.parse({
        code: "program_verification_failed",
        message: `After the installer, ${wrong}.`,
        retryable: true,
      })
    : null;
}
