import { HarnessProgram, type HarnessPackageLauncher } from "@claudexor/schema";
import { homedir } from "node:os";
import { join } from "node:path";

const programs = new Map<string, HarnessProgram>();

/** Called by each adapter's declaration, never by a second vendor table. */
export function defineHarnessProgram(value: HarnessProgram): HarnessProgram {
  const program = HarnessProgram.parse(value);
  programs.set(program.id, program);
  return program;
}

export function registeredHarnessPrograms(): HarnessProgram[] {
  return [...programs.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function programPlatform(program: HarnessProgram, platform: NodeJS.Platform) {
  return program.platforms[platform as keyof HarnessProgram["platforms"]];
}

/** The package launchers programs declare for `platform`, in id order. A
 * platform without any costs one pass over the registry and no sort. */
export function declaredPackageLaunchers(
  platform: NodeJS.Platform,
): Array<{ overrideEnv: string; declared: HarnessPackageLauncher }> {
  const declaring: HarnessProgram[] = [];
  for (const program of programs.values())
    if (programPlatform(program, platform)?.packageLauncher) declaring.push(program);
  if (declaring.length > 1) declaring.sort((a, b) => a.id.localeCompare(b.id));
  return declaring.map((program) => ({
    overrideEnv: program.overrideEnv,
    declared: programPlatform(program, platform)!.packageLauncher!,
  }));
}

/** LOCALAPPDATA as a Windows child receives it: under any capitalization, and
 * of several spellings the first in sort order, which Node passes on. */
function localAppData(env: NodeJS.ProcessEnv): string | undefined {
  if (env.LOCALAPPDATA) return env.LOCALAPPDATA;
  const key = Object.keys(env)
    .filter((name) => name.toUpperCase() === "LOCALAPPDATA")
    .sort()[0];
  return key === undefined ? undefined : env[key];
}

export function programPath(template: string, env: NodeJS.ProcessEnv): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  const missing = [...template.matchAll(/\{env:([A-Z_][A-Z_0-9]*)\}/g)].some(
    (match) => !env[match[1]!],
  );
  if (missing) return "";
  const local = template.includes("{localAppData}")
    ? localAppData(env) || join(home, "AppData", "Local")
    : "";
  return template
    .replace(/\{env:([A-Z_][A-Z_0-9]*)\}/g, (_match, key: string) => env[key]!)
    .replaceAll("{home}", home)
    .replaceAll("{localAppData}", local);
}

export function programLauncherDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  return registeredHarnessPrograms().flatMap((program) =>
    (programPlatform(program, platform)?.launcherDirs ?? [])
      .map((path) => programPath(path, env))
      .filter(Boolean),
  );
}
