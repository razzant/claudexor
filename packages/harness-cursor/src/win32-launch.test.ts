/**
 * Native Windows: Cursor CLI as its Windows installer lays it out, made of this
 * suite's own files. Each build's node.exe is this test's Node, so the started
 * process reports which build started it, with what. The suite reads no
 * installed Cursor, account or store, and no script it lays out may run. The
 * daemon's own override, PATH and HOME hold inert canaries, and every start,
 * version questions included, is first shown to be one fixture build's
 * node.exe and index.js.
 */
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  composeSpawnEnv,
  normalizedHarnessPath,
  prepareHarnessCommand,
  prepareNativeProgram,
  resolveHarnessBinary,
  resolveSelectedProgram,
  resolveSelectedProgramAsync,
  runCapture,
  selectProgramEntry,
  type ProgramResolutionOptions,
} from "@claudexor/core";
import { HarnessRunSpec } from "@claudexor/schema";
import { cursorLaunchAdvisory, resolveCursorBin } from "./bin.js";
import { CURSOR_PROGRAM } from "./program.js";
import { smokeIsolatedApiKey } from "./smoke.js";

const NEWEST = "2026.12.10-bbb5732";
const OLDER = "2026.11.22-e9042b2";
/** Staged by the installer with a later date; never a build to start. */
const STAGED = "2026.12.11-ccc1234.new";
/** A build's entry: `--version` answers its folder's name; anything else reports
 * the folder of the node.exe that runs it, its own path, arguments, two
 * variables and stdin. */
const ENTRY = `const { realpathSync } = require("node:fs");
const { basename, dirname } = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) console.log(basename(__dirname));
else {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (input += chunk));
  process.stdin.on("end", () =>
    console.log(
      JSON.stringify({
        node: realpathSync.native(dirname(process.execPath)),
        entry: realpathSync.native(__filename),
        args,
        invokedAs: process.env.CURSOR_INVOKED_AS ?? null,
        compileCache: process.env.NODE_COMPILE_CACHE ?? null,
        input,
      }),
    ),
  );
}
`;
/** Not a Windows image: a canary the resolver refuses, never starts. */
const INERT = "canary: never a Windows executable\r\n";
interface Started {
  node: string;
  entry: string;
  args: string[];
  invokedAs: string | null;
  compileCache: string | null;
  input: string;
}
type Patch = Record<string, string | null | undefined>;

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** The installer's layout under `local`. Each script, if anything ran it,
 * leaves a marker in `<local>\ran`. A build's node.exe links to `seed`. */
function install(local: string, builds: string[], seed: string | null): string {
  const root = join(local, "cursor-agent");
  const ran = join(local, "ran");
  mkdirSync(ran, { recursive: true });
  const cmd = (path: string) =>
    write(path, `@echo off\r\necho ran> "${join(ran, path.replaceAll(/[\\/:]/g, "_"))}"\r\n`);
  for (const name of ["cursor-agent.cmd", "agent.cmd", "versions/promote-staged.cmd"])
    cmd(join(root, name));
  for (const name of ["cursor-agent.ps1", "agent.ps1"])
    write(join(root, name), `Set-Content -LiteralPath '${join(ran, name)}' -Value ran\r\n`);
  for (const build of builds) {
    const folder = join(root, "versions", build);
    cmd(join(folder, "cursor-agent.cmd"));
    write(join(folder, "package.json"), '{ "type": "commonjs" }\n');
    write(join(folder, "index.js"), ENTRY);
    if (!seed) continue;
    try {
      linkSync(seed, join(folder, "node.exe"));
    } catch {
      copyFileSync(seed, join(folder, "node.exe"));
    }
  }
  return root;
}

describe.skipIf(process.platform !== "win32")("Cursor CLI on native Windows", () => {
  let local = "";
  let root = "";
  let tie = "";
  let seed = "";
  let canary = "";
  const system = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "TEMP", "TMP", "COMSPEC", "PATHEXT"].includes(
        key.toUpperCase(),
      ),
    ),
  );
  const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  /** This suite's folders and System32 only: no installed Cursor, no override. */
  const env = (at = local, values: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    ...system,
    HOME: at,
    USERPROFILE: at,
    LOCALAPPDATA: at,
    PATH: system32,
    ...values,
  });
  /** A search anchored at this suite's Node, never the runner's own folder. */
  const searchPath = (source: NodeJS.ProcessEnv) => normalizedHarnessPath(source, seed);
  const probe = (sourceEnv: NodeJS.ProcessEnv): ProgramResolutionOptions => ({
    sourceEnv,
    nodePath: seed,
  });
  const build = (name: string, file: string) => resolve(root, "versions", name, file);
  const folderOf = (name: string) => realpathSync.native(resolve(root, "versions", name));
  /** Build `name`'s own pair, as the OS will start it. */
  const pair = (name: string) => ({
    binary: realpathSync.native(build(name, "node.exe")),
    entry: realpathSync.native(build(name, "index.js")),
  });
  const pairOf = (binary: string, entry: string) => ({
    binary: realpathSync.native(binary),
    entry: realpathSync.native(entry),
  });
  /** Before any start: the spawn layer's own invocation is build `name`'s pair. */
  function expectPair(
    bin: string,
    args: string[],
    patch: Patch,
    name: string,
    inheritEnv?: "mirror_native" | "clean",
  ): void {
    const invocation = prepareHarnessCommand(bin, args, composeSpawnEnv(inheritEnv, patch));
    expect(pairOf(invocation.binary, invocation.args[0]!)).toEqual(pair(name));
  }
  /** Before a version question: the selection it asks is build `name`'s pair, or none. */
  function expectSelected(options: ProgramResolutionOptions, name: string | null): void {
    const { command } = selectProgramEntry(CURSOR_PROGRAM, options);
    if (name === null) {
      expect(command).toBeNull();
      return;
    }
    expect(command?.interpreter).toBeDefined();
    expect(pairOf(command!.interpreter!.binary, command!.entrypoint)).toEqual(pair(name));
  }
  /** One spawn through the engine's own command preparation, as runs and probes do. */
  async function started(
    bin: string,
    args: string[],
    patch: Patch,
    input: string,
    name: string,
  ): Promise<Started> {
    expectPair(bin, args, patch, name);
    const result = await runCapture(bin, args, { env: patch, input, timeoutMs: 30_000 });
    expect(result.code, result.stderr).toBe(0);
    return JSON.parse(result.stdout.trim().split("\n").at(-1)!) as Started;
  }

  beforeAll(() => {
    local = mkdtempSync(join(tmpdir(), "cursor-win32-"));
    seed = join(local, "seed", "node.exe");
    mkdirSync(dirname(seed));
    copyFileSync(process.execPath, seed);
    root = install(local, [OLDER, NEWEST, STAGED], seed);
    tie = join(local, "tie");
    install(tie, ["2026.12.10-aaa1111", NEWEST], null);
    // Where the daemon's own variables would point a careless search: inert
    // stand-ins for an override, an installed program on PATH and in HOME.
    canary = join(local, "canary");
    for (const at of ["override", "path", "home/.local/bin", "home/.cursor/bin"])
      write(join(canary, at, "cursor-agent.exe"), INERT);
    write(
      join(canary, "path", "cursor-agent.cmd"),
      `@echo off\r\necho ran> "${join(local, "ran", "canary-path")}"\r\n`,
    );
  });
  beforeEach(() => {
    vi.stubEnv("CLAUDEXOR_CURSOR_BIN", join(canary, "override", "cursor-agent.exe"));
    vi.stubEnv("HOME", join(canary, "home"));
    vi.stubEnv("USERPROFILE", join(canary, "home"));
    vi.stubEnv("PATH", [system32, join(canary, "path")].join(";"));
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(() => {
    rmSync(local, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

  it("selects the newest dated build's index.js the same way with and without blocking", async () => {
    expectSelected(probe(env()), NEWEST);
    const sync = resolveSelectedProgram(CURSOR_PROGRAM, probe(env()));
    expect(sync).toMatchObject({ path: build(NEWEST, "index.js"), version: NEWEST });
    expect(await resolveSelectedProgramAsync(CURSOR_PROGRAM, probe(env()))).toEqual(sync);
  });

  it("runs the build's own node.exe with index.js, arguments and input exactly as given", async () => {
    const source = env();
    const patch = { ...source, PATH: searchPath(source) };
    const native = await prepareNativeProgram(
      CURSOR_PROGRAM,
      resolveCursorBin(source, (bin) => resolveHarnessBinary(bin, source, seed)),
      HarnessRunSpec.parse({
        session_id: "win32-launch",
        intent: "explain",
        prompt: "launch only",
        cwd: local,
      }),
      patch,
      true,
    );
    expect(native.bin).toBe(build(NEWEST, "index.js"));
    const args = ["-p", 'a "quoted" %PATH% ^&|<>! привет', "", "trailing\\"];
    const input = 'line "one" %PATH% ^&|<>!\r\nстрока\n';
    const run = { ...patch, NODE_COMPILE_CACHE: null };
    expect(await started(native.bin, args, run, input, NEWEST)).toEqual({
      node: folderOf(NEWEST),
      entry: realpathSync.native(build(NEWEST, "index.js")),
      args,
      invokedAs: "cursor-agent.cmd",
      compileCache: resolve(local, "cursor-compile-cache"),
      input,
    });
  });

  it("keeps the caller's own compile cache, under any capitalization of its name", async () => {
    const own = join(local, "own-cache");
    const patch = { ...env(), node_compile_cache: own };
    expect(await started(build(NEWEST, "index.js"), [], patch, "", NEWEST)).toMatchObject({
      compileCache: own,
    });
  });

  it("starts the same build for the routes that name only the program", async () => {
    const source = env();
    const bin = resolveCursorBin(source, (name) => resolveHarnessBinary(name, source, seed));
    expect(bin).toBe("cursor-agent");
    const patch = { ...source, PATH: searchPath(source) };
    expect(await started(bin, ["status"], patch, "", NEWEST)).toMatchObject({
      node: folderOf(NEWEST),
      args: ["status"],
    });
  });

  it("starts an explicitly chosen build, named in another capitalization", async () => {
    const chosen = build(OLDER, "cursor-agent.cmd").toUpperCase();
    const options = probe(env(local, { CLAUDEXOR_CURSOR_BIN: chosen }));
    expectSelected(options, OLDER);
    const selected = resolveSelectedProgram(CURSOR_PROGRAM, options);
    expect(selected.path?.toLowerCase()).toBe(build(OLDER, "index.js").toLowerCase());
    expect(selected.version?.toLowerCase()).toBe(OLDER);
    expect(await started(chosen, [], env(), "", OLDER)).toMatchObject({ node: folderOf(OLDER) });
  });

  it("refuses two builds of the newest date and names both choices", () => {
    const source = env(tie);
    expectSelected(probe(source), null);
    expect(resolveSelectedProgram(CURSOR_PROGRAM, probe(source))).toMatchObject({
      path: null,
      version: null,
    });
    const advisory = cursorLaunchAdvisory(source);
    expect(advisory).toContain("share the newest date");
    expect(advisory).toContain("CLAUDEXOR_CURSOR_BIN");
    expect(advisory).toContain("keeps that build selected until the variable is cleared");
    for (const name of ["2026.12.10-aaa1111", NEWEST])
      expect(advisory).toContain(
        resolve(tie, "cursor-agent", "versions", name, "cursor-agent.cmd"),
      );
  });

  it("starts the newest build for the key smoke and a profile run from the daemon's LOCALAPPDATA", async () => {
    // The daemon's own variables: its LOCALAPPDATA holds the program, no override
    // is set, and its HOME and PATH keep their canaries.
    vi.stubEnv("LOCALAPPDATA", local);
    vi.stubEnv("CLAUDEXOR_CURSOR_BIN", undefined);
    const base = join(local, "smoke");
    let patch: Patch | undefined;
    let smoked: Awaited<ReturnType<typeof runCapture>> | undefined;
    const outcome = await smokeIsolatedApiKey("fixture-key", {
      makeBaseDir: () => {
        mkdirSync(base);
        return base;
      },
      cleanupBase: async () => {},
      // The real spawn, once its command is shown to be the newest build's pair.
      runCapture: async (bin, args, options) => {
        patch = options?.env;
        expectPair(bin, args, options?.env ?? {}, NEWEST, options?.inheritEnv);
        return (smoked = await runCapture(bin, args, options));
      },
    });
    const home = join(base, "home");
    expect(patch).toMatchObject({
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      CURSOR_CONFIG_DIR: join(home, ".cursor"),
      CURSOR_DATA_DIR: join(home, ".cursor"),
    });
    expect(patch).not.toHaveProperty("LOCALAPPDATA");
    expect(smoked?.code, outcome.detail).toBe(0);
    const newest = {
      node: folderOf(NEWEST),
      entry: realpathSync.native(build(NEWEST, "index.js")),
    };
    expect(JSON.parse(smoked!.stdout.trim().split("\n").at(-1)!)).toMatchObject(newest);
    // A profile run re-resolves the selected entry, here in a clean environment.
    const profile = join(local, "profile");
    const profileEnv = {
      HOME: profile,
      USERPROFILE: profile,
      APPDATA: join(profile, "AppData", "Roaming"),
    };
    expectPair(build(NEWEST, "index.js"), ["status"], profileEnv, NEWEST, "clean");
    const run = await runCapture(build(NEWEST, "index.js"), ["status"], {
      env: profileEnv,
      inheritEnv: "clean",
      timeoutMs: 30_000,
    });
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout.trim().split("\n").at(-1)!)).toMatchObject(newest);
  });

  // After every start above.
  it("ran no script it laid out or planted and promoted no staged build", () => {
    expect(readdirSync(join(local, "ran"))).toEqual([]);
    expect(readdirSync(join(tie, "ran"))).toEqual([]);
    expect(existsSync(resolve(root, "versions", STAGED))).toBe(true);
    expect(existsSync(resolve(root, "versions", STAGED.replace(/\.new$/, "")))).toBe(false);
  });
});
