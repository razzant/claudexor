import type { spawnSync, SpawnSyncOptions } from "node:child_process";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { MaintenanceOptions } from "../harness-maintenance.js";
import { harnessProgram } from "../harness-programs.js";
import { result, vendorFixture, writeWindowsImage } from "./vendor-program-fixture.js";

/**
 * Cursor's own declaration on an injected win32, with `builds` below its
 * LOCALAPPDATA. The folder and every child are stand-ins: nothing is downloaded
 * and no vendor file runs. The caller removes `home`.
 */
export function cursorPackageFixture(...builds: string[]) {
  const { home, options: base } = vendorFixture();
  const program = harnessProgram("cursor");
  const local = join(home, "Local");
  const root = join(local, "cursor-agent");
  const launcher = join(root, "cursor-agent.cmd");
  const folder = (build: string) => join(root, "versions", build);
  /** The file that build's own node.exe runs. */
  const entry = (build: string) => join(folder(build), "index.js");
  const fixture = {
    home,
    root,
    launcher,
    folder,
    entry,
    effects: program.platforms.win32!.installerEffects!,
    /** Puts a build in place as the installer does: an earlier copy of it steps aside. */
    add(build: string) {
      const previous = `${folder(build)}.previous`;
      if (existsSync(folder(build))) {
        rmSync(previous, { recursive: true, force: true });
        renameSync(folder(build), previous);
      }
      writeWindowsImage(join(folder(build), "node.exe"));
      for (const file of [entry(build), launcher]) writeFileSync(file, "never executed\n");
    },
    remove: (build: string) => rmSync(folder(build), { recursive: true }),
    /** How a program's version question ends; by default it answers its folder's name. */
    answers: new Map<string, ReturnType<typeof spawnSync>>(),
    downloads: [] as string[],
    /** The version the downloaded script names. */
    names: "",
    installs: [] as Array<{ args: string[]; env: NodeJS.ProcessEnv }>,
    /** What the installer does, and how it ends. */
    install: (): ReturnType<typeof spawnSync> => result(),
  };
  const options: MaintenanceOptions = {
    ...base,
    program,
    platform: "win32",
    sourceEnv: { HOME: home, LOCALAPPDATA: local, PATH: join(home, "tools") },
    fetch: async (url) => {
      fixture.downloads.push(String(url));
      return new Response(`$version = '${fixture.names}'\n`);
    },
    spawn: ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args.at(-1) !== "--version") {
        fixture.installs.push({ args: [...args], env: opts.env! });
        return fixture.install();
      }
      // A build starts as its node.exe with index.js; another copy as itself.
      const file = args.length === 3 ? args[0]! : bin;
      return fixture.answers.get(file) ?? result(`${basename(dirname(file))}\n`);
    }) as typeof spawnSync,
  };
  writeWindowsImage(join(home, "tools", "powershell.exe"));
  for (const build of builds) fixture.add(build);
  return Object.assign(fixture, { options });
}
