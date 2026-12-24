import type { spawnSync, SpawnSyncOptions } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { PathLike, StatOptions } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { packageFolders } from "./package-launch.js";
import { observeHarnessProgram } from "./program-observation.js";
import { defineHarnessProgram } from "./program-registry.js";
import {
  brokenInstallAdvisory,
  harnessBinaryIdentity,
  harnessBinaryIdentityOnPath,
  normalizedHarnessPath,
  prepareHarnessCommand,
  resolveHarnessCommandOnPath,
} from "./runtime-env.js";
import {
  resolveSelectedProgram,
  selectProgramEntry,
  selectProgramLauncher,
} from "./selected-program.js";

// A synthetic access error for one path; every other file system call is real.
const unreadable = vi.hoisted(() => ({ path: "" }));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: ((path: PathLike, options?: StatOptions) => {
      if (unreadable.path && String(path) === unreadable.path)
        throw Object.assign(new Error(`EACCES: synthetic refusal, lstat '${unreadable.path}'`), {
          code: "EACCES",
          syscall: "lstat",
          path: unreadable.path,
        });
      return actual.lstatSync(path, options);
    }) as typeof actual.lstatSync,
  };
});

/**
 * A declared vendor package on Windows, decided by the injected-win32 resolver.
 * Nothing here is executed: scripts are inert text and node.exe is only the PE
 * shape the resolver requires. Real Windows launches are proven by the native
 * Cursor suite (packages/harness-cursor/src/win32-launch.test.ts).
 */
const program = defineHarnessProgram({
  id: "package-fixture",
  overrideEnv: "PACKAGE_FIXTURE_BIN",
  launchers: [{ name: "fixture-agent" }],
  installationEnv: [],
  childUpdateArgs: ["--no-update"],
  platforms: {
    win32: {
      launcherDirs: ["{localAppData}/fixture-agent"],
      packageLauncher: {
        root: "{localAppData}/fixture-agent",
        script: "fixture-agent.cmd",
        builds: "versions",
        build:
          "^(?<year>[0-9]{4})\\.(?<month>[0-9]{1,2})\\.(?<day>[0-9]{1,2})(?:-[0-9]{2}-[0-9]{2}-[0-9]{2})?-[a-f0-9]+$",
        interpreter: "node.exe",
        entry: "index.js",
        env: { FIXTURE_INVOKED_AS: "fixture-agent.cmd" },
        defaults: { FIXTURE_CACHE: "{localAppData}/fixture-cache" },
      },
    },
  },
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

/** The PE minimum shape: `MZ`, then `PE\0\0` at e_lfanew. */
function image(): Buffer {
  const bytes = Buffer.alloc(512);
  bytes.write("MZ", 0, "latin1");
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write("PE\0\0", 0x80, "latin1");
  return bytes;
}

function build(versions: string, name: string): string {
  const dir = join(versions, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "node.exe"), image());
  writeFileSync(join(dir, "index.js"), "never executed\n");
  writeFileSync(join(dir, "fixture-agent.cmd"), "never executed\r\n");
  return dir;
}

/** A LOCALAPPDATA holding the package: its root script and complete builds. */
function install(...builds: string[]) {
  const local = realpathSync(mkdtempSync(join(tmpdir(), "package launch ")));
  roots.push(local);
  const root = join(local, "fixture-agent");
  const versions = join(root, "versions");
  mkdirSync(versions, { recursive: true });
  writeFileSync(join(root, "fixture-agent.cmd"), "never executed\r\n");
  for (const name of builds) build(versions, name);
  const env: NodeJS.ProcessEnv = { HOME: local, LOCALAPPDATA: local, PATH: "" };
  return { local, root, versions, env, path: normalizedHarnessPath(env, "/absent/node", "win32") };
}

function find(bin: string, pkg: ReturnType<typeof install>, env = pkg.env) {
  return resolveHarnessCommandOnPath(bin, pkg.path, "win32", env);
}

/** Surfaces that read `process.platform` report win32 for the duration of `run`. */
function onWindows<T>(run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: "win32" });
  try {
    return run();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

describe("declared package launcher on Windows", () => {
  it("starts the newest dated build's own interpreter and entry, never a staged or kept build", () => {
    const pkg = install("2026.1.5-aaa", "2026.12.10-bbb");
    // An interrupted update leaves these; only the vendor script promotes them.
    for (const name of ["2026.12.11-ccc.new", "2026.12.9-ddd.previous", "pending-launchers"])
      build(pkg.versions, name);
    const newest = join(pkg.versions, "2026.12.10-bbb");
    const found = find("fixture-agent", pkg);
    expect(found.command).toEqual({
      entrypoint: join(newest, "index.js"),
      interpreter: {
        binary: join(newest, "node.exe"),
        args: [],
        env: {
          FIXTURE_CACHE: resolve(pkg.local, "fixture-cache"),
          FIXTURE_INVOKED_AS: "fixture-agent.cmd",
        },
      },
      launcher: join(pkg.root, "fixture-agent.cmd"),
    });
    expect(found.advisory).toBeNull();
    // A newer build installed later is selected without any restart.
    const later = build(pkg.versions, "2026.12.12-eee");
    expect(find("fixture-agent", pkg).command?.entrypoint).toBe(join(later, "index.js"));
  });

  it("orders builds by date alone and asks for an explicit build when the newest date is shared", () => {
    const pkg = install("2026.11.22-aaa", "2026.12.10-bbb", "2026.12.10-14-30-00-ccc");
    const found = find("fixture-agent", pkg);
    const script = join(pkg.root, "fixture-agent.cmd");
    expect(found.command).toBeNull();
    expect(found.skipped).toHaveLength(1);
    expect(found.skipped[0]!.path).toBe(script);
    const reason = found.skipped[0]!.reason;
    expect(reason).toContain("PACKAGE_FIXTURE_BIN");
    for (const name of ["2026.12.10-bbb", "2026.12.10-14-30-00-ccc"])
      expect(reason).toContain(join(pkg.versions, name, "fixture-agent.cmd"));
    expect(reason).not.toContain("2026.11.22-aaa");
    // The override is a lasting choice; the reason says so.
    expect(reason).toContain("which keeps that build selected until the variable is cleared");
    expect(found.advisory).toContain(reason);
    // The spawn is refused with that reason, never handed to the OS's own search.
    expect(found.refusal).toEqual({
      code: "ENOEXEC",
      path: script,
      message: `Cannot launch ${script} (${reason})`,
    });
    // The stated choice selects exactly that build.
    const chosen = find(join(pkg.versions, "2026.12.10-bbb", "fixture-agent.cmd"), pkg);
    expect(chosen.command?.entrypoint).toBe(join(pkg.versions, "2026.12.10-bbb", "index.js"));
  });

  it("re-resolves a build's entry to the same interpreter and identity as its script", () => {
    const pkg = install("2026.1.5-aaa", "2026.12.10-bbb");
    const older = join(pkg.versions, "2026.1.5-aaa");
    const script = find(join(older, "fixture-agent.cmd"), pkg).command;
    expect(script).toMatchObject({
      entrypoint: join(older, "index.js"),
      interpreter: { binary: join(older, "node.exe") },
      launcher: join(older, "fixture-agent.cmd"),
    });
    expect(find(join(older, "index.js"), pkg).command).toEqual({
      entrypoint: script!.entrypoint,
      interpreter: script!.interpreter,
    });
    const identity = harnessBinaryIdentityOnPath(join(older, "index.js"), "", "win32", pkg.env);
    expect(identity).toMatchObject({
      path: realpathSync(join(older, "index.js")),
      interpreter: { path: realpathSync(join(older, "node.exe")) },
    });
  });

  it("passes argv after the entry and keeps the caller's values under the declared ones", () => {
    const pkg = install("2026.12.10-bbb");
    const dir = join(pkg.versions, "2026.12.10-bbb");
    const text = 'a "b" %PATH% ^&|<>! привет';
    const env = {
      ...pkg.env,
      PATH: pkg.path,
      KEEP: "caller",
      FIXTURE_INVOKED_AS: "caller",
      fixture_cache: "caller-cache",
    };
    const invocation = prepareHarnessCommand("fixture-agent", ["--no-update", text], env, "win32");
    expect(invocation.binary).toBe(join(dir, "node.exe"));
    expect(invocation.args).toEqual([join(dir, "index.js"), "--no-update", text]);
    expect(invocation.env).toMatchObject({
      KEEP: "caller",
      FIXTURE_INVOKED_AS: "fixture-agent.cmd",
      fixture_cache: "caller-cache",
    });
    expect(invocation.env.FIXTURE_CACHE).toBeUndefined();
  });

  it("finds the root under any spelling of LOCALAPPDATA, so PATH's node.exe never runs a build", () => {
    const pkg = install("2026.12.10-bbb");
    const dir = join(pkg.versions, "2026.12.10-bbb");
    // With a shebang, the generic rule would run an unrecognized entry on PATH's node.exe.
    writeFileSync(join(dir, "index.js"), "#!/usr/bin/env node\nnever executed\n");
    const decoy = join(pkg.local, "decoy");
    mkdirSync(decoy);
    writeFileSync(join(decoy, "node.exe"), image());
    // A profile's HOME and USERPROFILE elsewhere; Windows matches names in any case.
    const profile = join(pkg.local, "profile");
    const env: NodeJS.ProcessEnv = { HOME: profile, USERPROFILE: profile, LocalAppData: pkg.local };
    env.PATH = [normalizedHarnessPath(env, "/absent/node", "win32"), decoy].join(delimiter);
    for (const bin of ["fixture-agent", join(dir, "index.js")])
      expect(prepareHarnessCommand(bin, [], env, "win32").binary).toBe(join(dir, "node.exe"));
  });

  it("gives the declared folders only on the platform that declares them", () => {
    const pkg = install("2026.12.10-bbb");
    expect(packageFolders("darwin", pkg.env)).toEqual([]);
    expect(packageFolders("win32", pkg.env)).toEqual([
      {
        declared: program.platforms.win32!.packageLauncher,
        overrideEnv: "PACKAGE_FIXTURE_BIN",
        root: pkg.root,
        builds: pkg.versions,
      },
    ]);
  });

  it("asks the selected build's interpreter for the version with the declared switch", () => {
    const pkg = install("2026.12.10-bbb");
    const dir = join(pkg.versions, "2026.12.10-bbb");
    const calls: Array<{ bin: string; args: string[]; env: NodeJS.ProcessEnv | undefined }> = [];
    const spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      calls.push({ bin, args: [...args], env: opts.env });
      return {
        pid: 0,
        output: [],
        stdout: "2026.12.10-bbb\n",
        stderr: "",
        status: 0,
        signal: null,
      };
    }) as unknown as typeof spawnSync;
    const selected = resolveSelectedProgram(program, {
      sourceEnv: pkg.env,
      nodePath: "/absent/node",
      platform: "win32",
      spawn,
    });
    expect(selected).toMatchObject({ path: join(dir, "index.js"), version: "2026.12.10-bbb" });
    expect(calls).toEqual([
      {
        bin: join(dir, "node.exe"),
        args: [join(dir, "index.js"), "--no-update", "--version"],
        env: expect.objectContaining({ FIXTURE_INVOKED_AS: "fixture-agent.cmd" }),
      },
    ]);
  });

  it("calls a launcher vacant only when it has no build, not when it refuses the ones it has", () => {
    const pkg = install();
    const vacant = () => find("fixture-agent", pkg).skipped.map((item) => item.vacant ?? false);
    // A staged build is not installed yet.
    build(pkg.versions, "2026.12.11-ccc.new");
    expect(vacant()).toEqual([true]);
    rmSync(pkg.versions, { recursive: true });
    expect(vacant()).toEqual([true]);
    writeFileSync(pkg.versions, "");
    expect(vacant()).toEqual([false]);
    rmSync(pkg.versions);
    for (const name of ["2026.12.10-bbb", "2026.12.10-ccc"]) build(pkg.versions, name);
    expect(vacant()).toEqual([false]);
  });

  it("refuses a broken newest build instead of starting an older one", () => {
    const pkg = install("2026.1.5-aaa", "2026.12.10-bbb");
    const newest = join(pkg.versions, "2026.12.10-bbb");
    writeFileSync(join(newest, "node.exe"), "not an image\n");
    const damaged = find("fixture-agent", pkg);
    expect(damaged.command).toBeNull();
    expect(damaged.refusal).toMatchObject({ code: "EFTYPE", path: join(newest, "node.exe") });
    expect(damaged.refusal?.message).toContain("reinstall");
    rmSync(join(newest, "index.js"));
    const missing = find("fixture-agent", pkg);
    expect(missing.command).toBeNull();
    expect(missing.skipped[0]?.reason).toContain(join(newest, "index.js"));
    expect(missing.refusal).toMatchObject({
      code: "ENOEXEC",
      path: join(pkg.root, "fixture-agent.cmd"),
    });
    expect(missing.refusal?.message).toContain(join(newest, "index.js"));
  });

  it("never falls back to another build of the same package that PATH lists later", () => {
    const pkg = install("2026.1.5-aaa", "2026.12.10-bbb");
    const script = join(pkg.root, "fixture-agent.cmd");
    const older = join(pkg.versions, "2026.1.5-aaa");
    const newest = join(pkg.versions, "2026.12.10-bbb");
    // The older build's own folder on PATH after the package root.
    const path = [pkg.path, older].join(delimiter);
    const resolve = (bin: string, value = path) =>
      resolveHarnessCommandOnPath(bin, value, "win32", pkg.env);
    const sameBuild = `is a build of ${pkg.root}, whose own launcher was refused; a build there starts only when PACKAGE_FIXTURE_BIN names it`;
    writeFileSync(join(newest, "node.exe"), "not an image\n");
    const damaged = resolve("fixture-agent");
    expect(damaged.command).toBeNull();
    expect(damaged.skipped.map((item) => item.path)).toEqual([
      script,
      join(older, "fixture-agent.cmd"),
    ]);
    expect(damaged.skipped[1]!.reason).toBe(sameBuild);
    expect(damaged.refusal).toMatchObject({ code: "EFTYPE", path: join(newest, "node.exe") });
    expect(damaged.refusal?.message).toContain(
      `also skipped ${join(older, "fixture-agent.cmd")} (${sameBuild})`,
    );
    // A shared newest date: the older build is refused the same way.
    writeFileSync(join(newest, "node.exe"), image());
    build(pkg.versions, "2026.12.10-14-30-00-ccc");
    const tied = resolve("fixture-agent");
    expect(tied.command).toBeNull();
    expect(tied.skipped.map((item) => item.reason)[1]).toBe(sameBuild);
    expect(tied.refusal).toMatchObject({ code: "ENOEXEC", path: script });
    expect(tied.refusal?.message).toContain("share the newest date");
    expect(tied.refusal?.message).toContain(`${join(older, "fixture-agent.cmd")} (${sameBuild})`);
    expect(() =>
      prepareHarnessCommand("fixture-agent", [], { ...pkg.env, PATH: path }, "win32"),
    ).toThrow(expect.objectContaining({ code: "ENOEXEC", message: tied.refusal!.message }));
    // A stated build is its own search and still starts; so does another installation.
    const chosen = resolve(join(older, "fixture-agent.cmd"));
    expect(chosen.command?.entrypoint).toBe(join(older, "index.js"));
    const elsewhere = join(pkg.local, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "fixture-agent.exe"), image());
    const other = resolve("fixture-agent", [path, elsewhere].join(delimiter));
    expect(other.command?.entrypoint).toBe(join(elsewhere, "fixture-agent.exe"));
    expect(other.advisory).toContain(sameBuild);
  });

  it("refuses a root launcher that is not a regular file, so PATH's older build never stands in", () => {
    const pkg = install("2026.1.5-aaa", "2026.12.10-bbb");
    const script = join(pkg.root, "fixture-agent.cmd");
    const older = join(pkg.versions, "2026.1.5-aaa");
    // The older build's own folder on PATH after the package root.
    const path = [pkg.path, older].join(delimiter);
    const resolve = (bin: string, value = path) =>
      resolveHarnessCommandOnPath(bin, value, "win32", pkg.env);
    const sameBuild = `is a build of ${pkg.root}, whose own launcher was refused; a build there starts only when PACKAGE_FIXTURE_BIN names it`;
    expect(resolve("fixture-agent").command?.entrypoint).toBe(
      join(pkg.versions, "2026.12.10-bbb", "index.js"),
    );
    // A folder where the root script belongs.
    rmSync(script);
    mkdirSync(script);
    const refused = resolve("fixture-agent");
    expect(refused.command).toBeNull();
    expect(refused.skipped).toEqual([
      { path: script, reason: "is not a regular file", packaged: true },
      { path: join(older, "fixture-agent.cmd"), reason: sameBuild, packaged: true },
    ]);
    expect(refused.refusal).toMatchObject({ code: "ENOEXEC", path: script });
    // A stated build is its own search and still starts; so does another installation.
    const chosen = resolve(join(older, "fixture-agent.cmd"));
    expect(chosen.command?.entrypoint).toBe(join(older, "index.js"));
    const elsewhere = join(pkg.local, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "fixture-agent.exe"), image());
    const other = resolve("fixture-agent", [path, elsewhere].join(delimiter));
    expect(other.command?.entrypoint).toBe(join(elsewhere, "fixture-agent.exe"));
    expect(other.advisory).toContain(sameBuild);
  });

  it("refuses a root launcher that cannot be read, while a missing one gives no answer", () => {
    const pkg = install("2026.1.5-aaa", "2026.12.10-bbb");
    const script = join(pkg.root, "fixture-agent.cmd");
    const older = join(pkg.versions, "2026.1.5-aaa");
    const path = [pkg.path, older].join(delimiter);
    const sameBuild = `is a build of ${pkg.root}, whose own launcher was refused; a build there starts only when PACKAGE_FIXTURE_BIN names it`;
    // An access error is no proof that the script is absent.
    unreadable.path = script;
    try {
      const denied = resolveHarnessCommandOnPath("fixture-agent", path, "win32", pkg.env);
      expect(denied.command).toBeNull();
      expect(denied.skipped).toEqual([
        { path: script, reason: "could not be read (EACCES)", packaged: true },
        { path: join(older, "fixture-agent.cmd"), reason: sameBuild, packaged: true },
      ]);
      expect(denied.refusal).toMatchObject({ code: "ENOEXEC", path: script });
    } finally {
      unreadable.path = "";
    }
    // Without its root script the package gives no answer, and PATH's next entry decides.
    rmSync(script);
    const missing = resolveHarnessCommandOnPath("fixture-agent", path, "win32", pkg.env);
    expect(missing.command?.entrypoint).toBe(join(older, "index.js"));
    expect(missing.skipped).toEqual([]);
  });

  it("reads the override under the spelling a copied Windows environment keeps", async () => {
    const pkg = install("2026.1.5-aaa", "2026.12.10-bbb");
    const older = join(pkg.versions, "2026.1.5-aaa");
    const choice = join(older, "fixture-agent.cmd");
    // A copy of a Windows environment keeps the spelling it was given.
    const copied = { ...pkg.env, PATH: pkg.path, Package_Fixture_Bin: choice };
    const select = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = "win32") =>
      selectProgramEntry(program, { sourceEnv: env, environment: env, platform }).observed;
    const chosen = {
      path: join(older, "index.js"),
      overrideEnv: "PACKAGE_FIXTURE_BIN",
      overrideValue: choice,
    };
    expect(select(copied)).toMatchObject(chosen);
    expect(onWindows(() => selectProgramLauncher(program, copied))).toBe(choice);
    const passive = await onWindows(() =>
      observeHarnessProgram(program, undefined, undefined, { environment: copied, probe: false }),
    );
    expect(passive.selection).toMatchObject(chosen);
    // The exact name decides wherever it is set, even to nothing.
    expect(select({ ...copied, PACKAGE_FIXTURE_BIN: "" })).toMatchObject({
      path: join(pkg.versions, "2026.12.10-bbb", "index.js"),
      overrideEnv: null,
      overrideValue: null,
    });
    // POSIX names stay exact.
    expect(select(copied, "linux").overrideValue).toBeNull();
  });

  it("finds the package through the given environment for identity, advisory and selection", () => {
    const pkg = install("2026.12.10-bbb");
    const dir = join(pkg.versions, "2026.12.10-bbb");
    // Only the given environment names LOCALAPPDATA; the test process's own is not read.
    const identity = onWindows(() => harnessBinaryIdentity("fixture-agent", pkg.env));
    expect(identity).toMatchObject({
      path: realpathSync(join(dir, "index.js")),
      interpreter: { path: realpathSync(join(dir, "node.exe")) },
    });
    expect(onWindows(() => brokenInstallAdvisory("fixture-agent", pkg.env, []))).toBeNull();
    // A supplied Windows environment may spell its search path `Path`.
    const selected = selectProgramEntry(program, {
      sourceEnv: pkg.env,
      environment: { HOME: pkg.local, LOCALAPPDATA: pkg.local, Path: pkg.path },
      platform: "win32",
    });
    expect(selected.command?.entrypoint).toBe(join(dir, "index.js"));
    build(pkg.versions, "2026.12.10-14-30-00-ccc");
    const reason = find("fixture-agent", pkg).skipped[0]!.reason;
    expect(onWindows(() => brokenInstallAdvisory("fixture-agent", pkg.env, []))).toBe(
      `Cannot launch ${join(pkg.root, "fixture-agent.cmd")} (${reason})`,
    );
    expect(onWindows(() => harnessBinaryIdentity("fixture-agent", pkg.env))).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "keeps POSIX environment names exact: `Path` is not the search path there",
    () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "package launch posix ")));
      roots.push(dir);
      // An inert executable file: resolution inspects it and never runs it.
      writeFileSync(join(dir, "fixture-agent"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const select = (environment: NodeJS.ProcessEnv) =>
        selectProgramEntry(program, { sourceEnv: {}, environment, platform: "linux" }).command;
      expect(select({ PATH: dir })?.entrypoint).toBe(join(dir, "fixture-agent"));
      expect(select({ Path: dir })).toBeNull();
    },
  );

  it("refuses an explicitly named staged build and a link in place of a build", () => {
    const pkg = install("2026.1.5-aaa");
    const staged = build(pkg.versions, "2026.12.11-ccc.new");
    const named = find(join(staged, "fixture-agent.cmd"), pkg);
    expect(named.command).toBeNull();
    expect(named.refusal).toMatchObject({ code: "ENOEXEC" });
    expect(named.refusal?.message).toContain("is not an installed build name");
    // A junction on Windows, a directory symlink elsewhere: never followed.
    const elsewhere = install("2026.12.10-bbb");
    const link = join(pkg.versions, "2026.12.10-bbb");
    symlinkSync(join(elsewhere.versions, "2026.12.10-bbb"), link, "junction");
    const newest = find("fixture-agent", pkg);
    expect(newest.command).toBeNull();
    expect(newest.skipped[0]?.reason).toContain("is a link, not a build");
    expect(find(join(link, "index.js"), pkg).command).toBeNull();
  });

  it("refuses a newest link whose target is gone and ignores a file with a build name", () => {
    const pkg = install("2026.1.5-aaa");
    // A plain file is no build, whatever its name.
    writeFileSync(join(pkg.versions, "2026.12.30-fff"), "not a build\n");
    const older = join(pkg.versions, "2026.1.5-aaa", "index.js");
    expect(find("fixture-agent", pkg).command?.entrypoint).toBe(older);
    // A link the script would still list dates the newest build; its target is gone.
    const gone = install("2026.12.10-bbb");
    const link = join(pkg.versions, "2026.12.10-bbb");
    symlinkSync(join(gone.versions, "2026.12.10-bbb"), link, "junction");
    rmSync(gone.local, { recursive: true, force: true });
    const dangling = find("fixture-agent", pkg);
    expect(dangling.command).toBeNull();
    expect(dangling.skipped[0]?.reason).toBe(`${link} is a link, not a build`);
  });

  it("leaves other scripts and the same layout outside the declared root to the generic rule", () => {
    const pkg = install("2026.12.10-bbb");
    writeFileSync(join(pkg.root, "fixture-alias.cmd"), "never executed\r\n");
    const alias = find("fixture-alias", pkg);
    expect(alias.command).toBeNull();
    expect(alias.skipped).toEqual([
      {
        path: join(pkg.root, "fixture-alias.cmd"),
        reason: "is not a supported standard npm launcher",
      },
    ]);
    const moved = { ...pkg.env, LOCALAPPDATA: join(pkg.local, "Other") };
    const outside = resolveHarnessCommandOnPath("fixture-agent", pkg.root, "win32", moved);
    expect(outside.command).toBeNull();
    expect(outside.skipped).toEqual([
      {
        path: join(pkg.root, "fixture-agent.cmd"),
        reason: "is not a supported standard npm launcher",
      },
    ]);
  });
});
