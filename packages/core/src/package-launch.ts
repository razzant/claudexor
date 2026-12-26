import { lstatSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { HarnessPackageLauncher } from "@claudexor/schema";
import {
  isLaunchableExecutable,
  isProvenNonWindowsImage,
  NOT_WINDOWS_IMAGE,
} from "./executable-inspection.js";
import type { HarnessCommand } from "./npm-launch.js";
import { declaredPackageLaunchers, programPath } from "./program-registry.js";

/** A declared package's answer for one candidate file; `vacant` when it has no build at all. */
export type PackageLaunch =
  { command: HarnessCommand } | { reason: string; image?: string; vacant?: true };

/** A declared package launcher with its folders under one environment. */
export interface PackageFolders {
  declared: HarnessPackageLauncher;
  overrideEnv: string;
  root: string;
  builds: string;
}

/** The declared package launchers' folders, read once per resolution; empty,
 * and so free for every candidate, where no program declares one. */
export function packageFolders(
  platform: NodeJS.Platform,
  source: NodeJS.ProcessEnv,
): PackageFolders[] {
  return declaredPackageLaunchers(platform).flatMap(({ declared, overrideEnv }) => {
    const template = programPath(declared.root, source);
    if (!template) return [];
    const root = resolve(template);
    return [{ declared, overrideEnv, root, builds: join(root, declared.builds) }];
  });
}

/**
 * A file a program declares as its package launcher, started as the build's
 * own interpreter and entry; the vendor script never runs. The root script
 * selects the newest build by date, as that script does; a build's script or
 * entry selects that build. Null for every other file, which the generic
 * resolver decides as before. Windows compares names case-insensitively.
 * `refused` is one resolution's record of roots whose own launcher refused: a
 * build of that root reached later in the same search is refused too, so a
 * PATH entry never stands in for the newest build. Its own explicit name is
 * a search of its own and still selects it.
 */
export function packageLaunch(
  path: string,
  packages: readonly PackageFolders[],
  platform: NodeJS.Platform,
  source: NodeJS.ProcessEnv,
  refused: Set<string> = new Set(),
): PackageLaunch | null {
  if (!packages.length) return null;
  const same = (a: string, b: string) =>
    platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  const file = resolve(path);
  const name = basename(file);
  const folder = dirname(file);
  for (const { declared, overrideEnv, root, builds } of packages) {
    const atRoot = same(folder, root) && same(name, declared.script);
    const inBuild =
      same(dirname(folder), builds) && (same(name, declared.script) || same(name, declared.entry));
    if (!atRoot && !inBuild) continue;
    let regular: boolean;
    try {
      regular = lstatSync(file).isFile();
    } catch (error) {
      // A missing file is no answer; a root launcher that cannot be read refuses.
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (!atRoot || code === "ENOENT" || code === "ENOTDIR") return null;
      refused.add(root);
      return { reason: `could not be read (${code ?? "unknown error"})` };
    }
    if (!regular) {
      if (atRoot) refused.add(root);
      return { reason: "is not a regular file" };
    }
    if (atRoot) {
      const launch = newestBuild(declared, builds, file, overrideEnv, platform, source);
      if ("reason" in launch) refused.add(root);
      return launch;
    }
    if (refused.has(root))
      return {
        reason: `is a build of ${root}, whose own launcher was refused; a build there starts only when ${overrideEnv} names it`,
      };
    if (dateOf(declared, basename(folder), platform) === null)
      return { reason: `${basename(folder)} is not an installed build name` };
    const launcher = same(name, declared.script) ? file : undefined;
    return buildLaunch(declared, folder, launcher, platform, source);
  }
  return null;
}

/** Why a path could not be read: missing, or the file system's error code. */
const unread = (path: string, error: unknown) => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT"
    ? `${path} is missing`
    : `${path} could not be read (${code ?? "unknown error"})`;
};

/** The date the declared pattern's year, month and day groups give; null for other names. */
function dateOf(
  declared: HarnessPackageLauncher,
  name: string,
  platform: NodeJS.Platform,
): number | null {
  const groups = new RegExp(declared.build, platform === "win32" ? "i" : "").exec(name)?.groups;
  if (!groups?.year || !groups.month || !groups.day) return null;
  return Number(groups.year) * 10_000 + Number(groups.month) * 100 + Number(groups.day);
}

/** Every dated name the script itself could list, links and unreadable entries
 * included; only a plain file is no build. One newest date wins, then
 * `buildLaunch` refuses it if broken: an older build is never chosen instead.
 * A shared newest date asks for a stated choice, which the override keeps. */
function newestBuild(
  declared: HarnessPackageLauncher,
  builds: string,
  launcher: string,
  overrideEnv: string,
  platform: NodeJS.Platform,
  source: NodeJS.ProcessEnv,
): PackageLaunch {
  let names: string[];
  try {
    names = readdirSync(builds);
  } catch (error) {
    const reason = unread(builds, error);
    const missing = (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
    return missing ? { reason, vacant: true } : { reason };
  }
  const dated = names.flatMap((name) => {
    const date = dateOf(declared, name, platform);
    if (date === null) return [];
    try {
      if (lstatSync(join(builds, name)).isFile()) return [];
    } catch {
      /* Unreadable: still the build its name dates; buildLaunch says why it fails. */
    }
    return [{ name, date }];
  });
  if (!dated.length) return { reason: `${builds} has no installed build`, vacant: true };
  const newest = Math.max(...dated.map((build) => build.date));
  const tied = dated.filter((build) => build.date === newest).map((build) => build.name);
  if (tied.length > 1) {
    const choices = tied.sort().map((name) => join(builds, name, declared.script));
    return {
      reason: `builds ${tied.join(", ")} share the newest date, and builds are ordered by date only; set ${overrideEnv} to ${choices.join(" or ")}, which keeps that build selected until the variable is cleared`,
    };
  }
  return buildLaunch(declared, join(builds, tied[0]!), launcher, platform, source);
}

function buildLaunch(
  declared: HarnessPackageLauncher,
  folder: string,
  launcher: string | undefined,
  platform: NodeJS.Platform,
  source: NodeJS.ProcessEnv,
): PackageLaunch {
  const regular = (path: string) => {
    try {
      return lstatSync(path).isFile();
    } catch {
      return false;
    }
  };
  try {
    if (!lstatSync(folder).isDirectory()) return { reason: `${folder} is a link, not a build` };
  } catch (error) {
    return { reason: unread(folder, error) };
  }
  const entry = join(folder, declared.entry);
  const interpreter = join(folder, declared.interpreter);
  if (!regular(entry)) return { reason: `${entry} is missing, unreadable or not a regular file` };
  if (!regular(interpreter) || !isLaunchableExecutable(interpreter, platform)) {
    return isProvenNonWindowsImage(interpreter)
      ? {
          reason: `runs ${entry} with ${interpreter}, which ${NOT_WINDOWS_IMAGE}`,
          image: interpreter,
        }
      : { reason: `${interpreter} is missing or not launchable` };
  }
  const has = (key: string) =>
    Object.entries(source).some(
      ([name, value]) =>
        !!value && (platform === "win32" ? name.toUpperCase() === key.toUpperCase() : name === key),
    );
  const defaults = Object.entries(declared.defaults ?? {}).flatMap(([key, template]) => {
    const value = has(key) ? "" : programPath(template, source);
    return value ? [[key, resolve(value)] as const] : [];
  });
  const env = { ...Object.fromEntries(defaults), ...declared.env };
  return {
    command: {
      entrypoint: entry,
      interpreter: { binary: interpreter, args: [], ...(Object.keys(env).length ? { env } : {}) },
      ...(launcher ? { launcher } : {}),
    },
  };
}
