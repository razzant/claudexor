import { createHash } from "node:crypto";
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import {
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { planCursorProfileProgramCleanup } from "../../harness-cursor/src/profile-program-cleanup.js";
import { GROK_PROGRAM } from "../../harness-grok/src/program.js";
import { OPENCODE_PROGRAM } from "../../harness-opencode/src/program.js";
import { inspectHarness, runHarnessUpdate } from "./harness-maintenance.js";
import {
  writeWindowsImage as image,
  writeNpmLauncher,
  SCRIPT,
  executable,
  result,
  vendorFixture,
} from "./test-support/vendor-program-fixture.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of roots.splice(0)) rmSync(home, { recursive: true, force: true });
}, 0);
function world() {
  const w = vendorFixture();
  roots.push(w.home);
  return w;
}
// A dangling launcher is still a directory entry, even when existsSync is false.
function expectLauncher(path: string, retained: boolean) {
  if (retained) expect(existsSync(path), path).toBe(true);
  else expect(lstatSync(path, { throwIfNoEntry: false }), path).toBeUndefined();
}
function oldCopy(w: ReturnType<typeof world>, remote = false, name = "@fixture/harness") {
  const prefix = join(w.home, remote ? ".claudexor/remote/vendor" : ".claudexor/node");
  const pkg = join(prefix, "lib/node_modules", name);
  const entry = join(pkg, "bin/fixture-harness");
  executable(entry);
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({
      name,
      version: "9.9.9",
      bin: { "fixture-harness": "bin/fixture-harness" },
    }),
  );
  const launcher = join(prefix, "bin/fixture-harness");
  mkdirSync(dirname(launcher), { recursive: true });
  symlinkSync(entry, launcher);
  if (remote) w.options.sourceEnv!.CLAUDEXOR_REMOTE_RUNTIME = "1";
  return { pkg, entry, launcher };
}
/** Answers its own version only under the declared switch (null: refuses the
 * switch); a plain --version reaches a newer cached copy, as Copilot does
 * without --no-auto-update. Logs every invocation's argv. */
function cachedVendor(path: string, own: string | null, cached: string, log: string) {
  mkdirSync(dirname(path), { recursive: true });
  const switched =
    own === null
      ? `echo "error: unknown option '--fixture-no-update'" >&2; exit 2`
      : `[ "$2" = --version ] && [ "$#" = 2 ] && echo ${own} && exit 0`;
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
if [ "$1" = --fixture-no-update ]; then ${switched}; fi
[ "$1" = --version ] && [ "$#" = 1 ] && echo ${cached} && exit 0
exit 9
`,
    { mode: 0o755 },
  );
}
const asked = (log: string) => readFileSync(log, "utf8").trim().split("\n");

describe("selected vendor operation", () => {
  it.each([
    { error: new DOMException("Download was aborted", "AbortError"), code: "maintenance_failed" },
    {
      error: Object.assign(new Error("Download unavailable"), { code: "download_unavailable" }),
      code: "download_unavailable",
    },
  ])("retains a script-download failure receipt with code $code", async ({ error, code }) => {
    const w = world();
    const spawn = vi.fn();
    const receipt = await runHarnessUpdate("fixture", undefined, {
      ...w.options,
      spawn,
      fetch: async () => {
        throw error;
      },
    });
    expect(receipt).toMatchObject({
      ok: false,
      problem: { code, message: error.message },
      exitCode: null,
      commands: [],
      mutation: "none",
    });
    expect(spawn).not.toHaveBeenCalled();
  });
  it.each(
    [true, false].flatMap((acceptable) => [false, true].map((linked) => ({ acceptable, linked }))),
  )(
    "recovers a killed conversion's fixed hidden package through ordinary or linked HOME: %j",
    async ({ acceptable, linked }) => {
      const w = world();
      if (linked) {
        const actual = join(w.home, "actual-home"),
          home = join(w.home, "linked-home");
        mkdirSync(actual);
        symlinkSync(actual, home);
        w.home = home;
        w.installed = join(home, ".vendor/bin/fixture-harness");
        w.options.home = home;
        w.options.sourceEnv!.HOME = home;
      }
      const old = oldCopy(w);
      w.program.versionScheme = "semver";
      executable(w.installed, "2.0.0");
      const hidden = `${old.pkg}.claudexor-converted`;
      const script = join(w.home, "killed-conversion.mjs");
      writeFileSync(
        script,
        `
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolveSelectedProgram, defineHarnessProgram } from ${JSON.stringify(new URL("../../core/dist/index.js", import.meta.url).href)};
import { installerRuntime } from ${JSON.stringify(new URL("../dist/harness-install-runtime.js", import.meta.url).href)};
import { productNpmCopy, retireProductNpmCopy } from ${JSON.stringify(new URL("../dist/harness-npm-conversion.js", import.meta.url).href)};
const program = defineHarnessProgram(${JSON.stringify(w.program)});
const runtime = installerRuntime(program, ${JSON.stringify(w.options)});
runtime.spawn = (bin, args, options) => {
  if (existsSync(${JSON.stringify(hidden)})) process.kill(process.pid, 'SIGKILL');
  return spawnSync(bin, args, options);
};
const before = resolveSelectedProgram(program, runtime);
retireProductNpmCopy(program, productNpmCopy(program, before, runtime), runtime, before);
throw new Error('The child must die while the package is hidden');
`,
      );
      const child = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 15_000 });
      expect(child.signal, child.stderr).toBe("SIGKILL");
      expect(existsSync(hidden)).toBe(true);
      expect(existsSync(old.pkg)).toBe(false);
      expect(lstatSync(old.launcher).isSymbolicLink()).toBe(true);
      if (!acceptable) executable(w.installed, "0.9.0");
      const acknowledgments: string[] = [];
      w.options.beforeMutation = async (receipt) => {
        acknowledgments.push(
          ...receipt.limitations.filter((line) => line.startsWith("Recovering interrupted")),
        );
      };
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) => {
        if (args[0] === "--version") return spawnSync(bin, args, opts);
        return result("Vendor command result", acceptable ? 0 : 1);
      }) as typeof spawnSync;
      const receipt = await runHarnessUpdate("fixture", undefined, w.options);
      expect(acknowledgments).toContain(`Recovering interrupted npm conversion at ${hidden}.`);
      expect(existsSync(hidden)).toBe(false);
      expect(existsSync(old.pkg)).toBe(!acceptable);
      expectLauncher(old.launcher, !acceptable);
      expect(receipt.after?.version).toBe(acceptable ? "2.0.0" : "1.0.0");
      expect(receipt.ok).toBe(acceptable);
      expect(receipt.limitations.join(" ")).not.toContain("hidden package identity is not proven");
    },
  );
  it("preserves a hidden package whose real parent escapes the product prefix", async () => {
    const w = world(),
      old = oldCopy(w);
    const hidden = `${old.pkg}.claudexor-converted`;
    renameSync(old.pkg, hidden);
    const elsewhere = join(w.home, "outside-prefix");
    renameSync(dirname(old.pkg), elsewhere);
    symlinkSync(elsewhere, dirname(old.pkg));
    executable(w.installed, "2.0.0");
    const receipt = await runHarnessUpdate("fixture", undefined, w.options);
    expect(receipt.ok).toBe(true);
    expect(existsSync(hidden)).toBe(true);
    expect(existsSync(old.pkg)).toBe(false);
    expect(receipt.limitations.join(" ")).toContain("hidden package identity is not proven");
  });
  it.each(
    ["install", "update", "exact"].flatMap((route) =>
      [false, true].map((answers) => ({ route, answers })),
    ),
  )(
    "settles from the final version answer without repeating the vendor command: %j",
    async ({ route, answers }) => {
      const w = world();
      if (route !== "install") executable(w.installed);
      const marker = join(w.home, "version-asked");
      let commands = 0;
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) => {
        if (args[0] === "--version") return spawnSync(bin, args, opts);
        commands++;
        executable(w.installed);
        writeFileSync(
          w.installed,
          `#!/bin/sh
if [ ! -e '${marker}' ]; then : > '${marker}'; exit 1; fi
${answers ? "echo 2.0.0" : "exit 1"}
`,
        );
        return result("Vendor command completed");
      }) as typeof spawnSync;
      const receipt = await runHarnessUpdate("fixture", route === "exact" ? "2.0.0" : undefined, {
        ...w.options,
        installOnly: route === "install",
      });
      expect(commands).toBe(1);
      expect(receipt).toMatchObject({
        ok: answers,
        exitCode: 0,
        after: { version: answers ? "2.0.0" : null },
      });
      expect(receipt.problem).toEqual(
        answers ? null : expect.objectContaining({ code: "program_verification_failed" }),
      );
      expect(
        receipt.limitations.filter((line) => line.includes("next check answered")),
      ).toHaveLength(answers ? 1 : 0);
    },
  );
  it.each(
    ["replacement", "before-exact", "hidden", "exact"].flatMap((phase) =>
      [false, true].map((answers) => ({ phase, answers })),
    ),
  )(
    "checks a missing answer once more before committing conversion or exact version: %j",
    async ({ phase, answers }) => {
      const w = world(),
        old = oldCopy(w);
      const marker = join(w.home, "version-asked");
      let commands = 0;
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) => {
        if (args[0] === "--version") return spawnSync(bin, args, opts);
        commands++;
        executable(w.installed);
        const check =
          phase === "hidden"
            ? `[ -d '${old.pkg}.claudexor-converted' ]`
            : phase === "exact" && commands === 1
              ? "false"
              : "true";
        writeFileSync(
          w.installed,
          `#!/bin/sh
if ${check}; then
  if [ ! -e '${marker}' ]; then : > '${marker}'; exit 1; fi
  ${answers ? ":" : "exit 1"}
fi
echo ${commands === 1 ? "2.0.0" : "3.0.0"}
`,
        );
        return result("Vendor command completed");
      }) as typeof spawnSync;
      const receipt = await runHarnessUpdate(
        "fixture",
        phase === "exact" || phase === "before-exact" ? "3.0.0" : undefined,
        w.options,
      );
      expect(receipt.ok).toBe(answers);
      const exactRan = phase === "exact" || (phase === "before-exact" && answers);
      expect(commands).toBe(exactRan ? 2 : 1);
      expect(receipt.after?.version).toBe(answers ? (exactRan ? "3.0.0" : "2.0.0") : "1.0.0");
      expect(existsSync(old.pkg)).toBe(!answers);
      expectLauncher(old.launcher, !answers);
      expect(existsSync(`${old.pkg}.claudexor-converted`)).toBe(false);
      if (answers) {
        expect(receipt.problem).toBeNull();
        expect(
          receipt.limitations.filter((line) => line.includes("next check answered")),
        ).toHaveLength(1);
      } else expect(receipt.problem).not.toBeNull();
    },
  );
  it("updates a person's npm copy without converting when the adapter never owned that package", async () => {
    const w = world();
    const old = oldCopy(w, false, "@xai-official/grok");
    w.program.legacyNpmPackage = GROK_PROGRAM.legacyNpmPackage;
    const calls: string[] = [];
    const fetcher = vi.fn(w.options.fetch);
    w.options.fetch = fetcher;
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "--version") return spawnSync(bin, args, opts);
      calls.push(bin);
      return result("Vendor update handled this copy");
    }) as typeof spawnSync;
    const receipt = await runHarnessUpdate("fixture", undefined, w.options);
    expect(fetcher).not.toHaveBeenCalled();
    expect(receipt.ok).toBe(true);
    expect(calls).toEqual([old.launcher]);
    expect(existsSync(old.pkg)).toBe(true);
    expect(existsSync(old.launcher)).toBe(true);
  });
  it.each([false, true])("updates an arbitrary selected entry (override: %s)", async (override) => {
    const w = world();
    const selected = join(w.home, "hand-placed", override ? "wrapper" : "fixture-harness");
    executable(selected);
    w.options.sourceEnv!.PATH = dirname(selected);
    if (override) w.options.sourceEnv!.FIXTURE_BIN = selected;
    const calls: string[] = [];
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "--version") return spawnSync(bin, args, opts);
      calls.push(bin);
      executable(selected, "2.0.0");
      return result("Updated selected program");
    }) as typeof spawnSync;
    const receipt = await runHarnessUpdate("fixture", undefined, {
      ...w.options,
      activeRunsAtStart: 3,
      requester: { source: "test", requestId: "a" },
    });
    expect(calls).toEqual([selected]);
    expect(receipt).toMatchObject({
      ok: true,
      outcome: "changed",
      mutation: "applied",
      activeRunsAtStart: 3,
      requester: { source: "test", requestId: "a" },
      before: { path: selected, version: "1.0.0", overrideEnv: override ? "FIXTURE_BIN" : null },
      after: { path: selected, version: "2.0.0" },
    });
  });
  it("runs a hand-placed engine-bin wrapper beside stale npm metadata without replacing it", async () => {
    const w = world();
    const old = oldCopy(w);
    rmSync(old.launcher);
    const wrapper = join(w.home, "custom/wrapper");
    executable(wrapper);
    symlinkSync(wrapper, old.launcher);
    const bytes = readFileSync(wrapper);
    const calls: string[] = [];
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "--version") return spawnSync(bin, args, opts);
      calls.push(bin);
      return result("Use your own installer to update this copy.");
    }) as typeof spawnSync;
    const receipt = await runHarnessUpdate("fixture", undefined, w.options);
    expect(calls).toEqual([old.launcher]);
    expect(receipt).toMatchObject({
      ok: true,
      outcome: "not_changed",
      mutation: "none",
      progress: ["Use your own installer to update this copy."],
    });
    expect(readFileSync(wrapper)).toEqual(bytes);
    expect(existsSync(old.pkg)).toBe(true);
  });
  it.each([false, true])(
    "converts a proven old npm copy only after a vendor copy answers (remote: %s)",
    async (remote) => {
      const w = world();
      const old = oldCopy(w, remote);
      const calls: { binary: string; args: string[]; script?: string }[] = [];
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) => {
        if (args[0] === "query") return result("", 1);
        if (args[0] === "--version") return spawnSync(bin, args, opts);
        const path = args[0];
        calls.push({
          binary: bin,
          args: [...args],
          script: path && existsSync(path) ? readFileSync(path, "utf8") : undefined,
        });
        executable(w.installed, "2.0.0");
        return result("Installed vendor copy");
      }) as typeof spawnSync;
      const receipt = await runHarnessUpdate("fixture", undefined, w.options);
      const path = receipt.commands[0]!.args[0]!;
      expect(calls).toEqual([{ binary: "/bin/sh", args: [path], script: SCRIPT }]);
      expect(receipt).toMatchObject({
        ok: true,
        outcome: "changed",
        before: { path: old.launcher, version: "1.0.0" },
        after: { path: w.installed, version: "2.0.0" },
      });
      expect(existsSync(old.pkg)).toBe(false);
      expectLauncher(old.launcher, false);
      expect(receipt.commands[0]!.script).toEqual({
        url: "https://example.invalid/install",
        size: Buffer.byteLength(SCRIPT),
        sha256: createHash("sha256").update(SCRIPT).digest("hex"),
      });
      expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
    },
  );
  it.each([true, false])(
    "converts a Windows product npm .cmd shim only after a versioned replacement (verified: %s)",
    async (verified) => {
      const w = world(),
        prefix = join(w.home, ".claudexor/node");
      const pkg = join(prefix, "node_modules/@fixture/harness"),
        entry = join(pkg, "bin/fixture-harness.exe");
      const launcher = join(prefix, "fixture-harness.cmd"),
        installed = `${w.installed}.exe`;
      image(entry);
      writeFileSync(
        join(pkg, "package.json"),
        JSON.stringify({
          name: "@fixture/harness",
          bin: { "fixture-harness": "bin/fixture-harness.exe" },
        }),
      );
      writeNpmLauncher(launcher);
      w.program.platforms.win32 = {
        ...w.program.platforms.darwin!,
        install: { kind: "exec", command: "fixture-installer.exe", args: [] },
      };
      image(join(w.home, "tools/fixture-installer.exe"));
      w.options.platform = "win32";
      w.options.sourceEnv!.PATH = join(w.home, "tools");
      const commands: string[] = [];
      w.options.spawn = ((bin: string, args: readonly string[] = []) => {
        if (args[0] === "query") return result("", 1);
        if (args[0] === "--version")
          return result(
            bin === entry ? "1.0.0" : verified ? "2.0.0" : "",
            bin === entry || verified ? 0 : 1,
          );
        commands.push(bin);
        image(installed);
        return result("Installed vendor copy");
      }) as typeof spawnSync;
      expect((await inspectHarness("fixture", w.options)).actions.update.commands).toEqual([
        { kind: "exec", command: "fixture-installer.exe", args: [] },
      ]);
      const receipt = await runHarnessUpdate("fixture", undefined, w.options);
      expect(receipt.ok).toBe(verified);
      expect(commands).toEqual(["fixture-installer.exe"]);
      expect(receipt.before).toMatchObject({ path: entry, realPath: entry, version: "1.0.0" });
      expect(receipt.after).toMatchObject({
        path: verified ? installed : entry,
        version: verified ? "2.0.0" : "1.0.0",
      });
      expect(existsSync(pkg)).toBe(!verified);
      expect(existsSync(launcher)).toBe(!verified);
    },
  );
  it("preserves the npm copy when the installed program answers with an empty version", async () => {
    const w = world();
    const old = oldCopy(w);
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "query") return result("", 1);
      if (args[0] === "--version") return spawnSync(bin, args, opts);
      executable(w.installed, "");
      return result("Installed");
    }) as typeof spawnSync;
    const receipt = await runHarnessUpdate("fixture", undefined, w.options);
    expect(receipt.ok).toBe(false);
    expect(receipt.problem?.message).toContain("conversion removed nothing");
    expect(existsSync(old.pkg)).toBe(true);
    expect((await inspectHarness("fixture", w.options)).selection).toMatchObject({
      path: old.launcher,
      version: "1.0.0",
    });
  });
  it.each(
    [false, true].flatMap((failExact) =>
      [0, 2316632107].map((installerExit) => ({ failExact, installerExit })),
    ),
  )(
    "converts before an exact native verb and retains both command results: %j",
    async ({ failExact, installerExit }) => {
      const w = world();
      const old = oldCopy(w);
      const prepared: unknown[] = [];
      const exactCalls: string[][] = [];
      w.options.beforeMutation = async (receipt) => {
        prepared.push({
          commands: structuredClone(receipt.commands),
          present: existsSync(old.pkg),
        });
      };
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        options: SpawnSyncOptions = {},
      ) => {
        if (args[0] === "query") return result("", 1);
        if (args[0] === "--version") return spawnSync(bin, args, options);
        if (bin === "/bin/sh") {
          executable(w.installed, "2.0.0");
          return result("Native installed", installerExit);
        }
        exactCalls.push([bin, ...args]);
        if (failExact) return result("Exact release unavailable", 7);
        executable(w.installed, "3.4.5");
        return result("Exact installed");
      }) as typeof spawnSync;
      const receipt = await runHarnessUpdate("fixture", "3.4.5", w.options);
      expect(prepared).toMatchObject([
        { commands: [{ binary: "/bin/sh" }], present: true },
        {
          commands: [
            { binary: "/bin/sh" },
            { binary: w.installed, args: ["update", "--version", "3.4.5"] },
          ],
          present: true,
        },
      ]);
      expect(exactCalls).toEqual([[w.installed, "update", "--version", "3.4.5"]]);
      expect(receipt.commands).toHaveLength(2);
      expect(receipt.exitCode).toBe(failExact ? 7 : 0);
      expect(receipt.limitations).toContain(`Vendor installer exit status: ${installerExit}.`);
      expect(receipt.ok).toBe(!failExact);
      expect(existsSync(old.pkg)).toBe(failExact);
      expect(receipt.after).toMatchObject({
        path: failExact ? old.launcher : w.installed,
        version: failExact ? "1.0.0" : "3.4.5",
      });
      if (failExact) {
        expect(receipt.progress).toEqual(["Native installed", "Exact release unavailable"]);
        expect(receipt.problem).toMatchObject({
          code: "vendor_command_failed",
          message: installerExit === 0 ? "Exact release unavailable" : "Native installed",
        });
      }
      // A failed installer stays the problem, and the exact step's failure stays visible.
      expect(
        receipt.limitations.includes(
          `After the installer exited ${installerExit}, npm copy conversion failed (vendor_command_failed): Exact release unavailable`,
        ),
      ).toBe(failExact && installerExit !== 0);
    },
  );
  it.each(["0.153.3", "0.162.1", "0.167.1", "unorderable-build"])(
    "retires npm only when the resulting vendor program is not known older (%s)",
    async (replacement) => {
      const w = world(),
        old = oldCopy(w);
      w.program.versionScheme = "semver";
      executable(old.entry, "0.162.1");
      executable(w.installed, replacement);
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) =>
        args[0] === "--version"
          ? spawnSync(bin, args, opts)
          : result("Installer did nothing")) as typeof spawnSync;
      const receipt = await runHarnessUpdate("fixture", undefined, w.options);
      const accepted = replacement !== "0.153.3";
      expect(receipt).toMatchObject({
        ok: accepted,
        exitCode: 0,
        progress: ["Installer did nothing"],
      });
      expect(existsSync(old.pkg)).toBe(!accepted);
      expect(receipt.after?.version).toBe(accepted ? replacement : "0.162.1");
      if (!accepted)
        expect(receipt.problem?.message).toContain(
          `version 0.153.3 is found first and is older than the selected 0.162.1`,
        );
    },
  );
  it.each(
    [0, 1].flatMap((exit) =>
      [false, true].flatMap((exact) =>
        ["1.19.5", "2.2.7"].map((replacement) => ({ exit, exact, replacement })),
      ),
    ),
  )(
    "keeps conversion and its exact step on the adapter's declared major: %j",
    async ({ exit, exact, replacement }) => {
      const w = world(),
        old = oldCopy(w);
      w.program.majorVersion = OPENCODE_PROGRAM.majorVersion;
      w.program.versionScheme = OPENCODE_PROGRAM.versionScheme;
      executable(old.entry, "1.18.9");
      const commands: string[] = [];
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) => {
        if (args[0] === "--version") return spawnSync(bin, args, opts);
        commands.push(bin);
        if (bin === "/bin/sh") {
          executable(w.installed, replacement);
          return result("Installer result", exit);
        }
        executable(w.installed, "1.19.6");
        return result("Exact version selected");
      }) as typeof spawnSync;
      const accepted = replacement === "1.19.5";
      const receipt = await runHarnessUpdate("fixture", exact ? "1.19.6" : undefined, w.options);
      expect(receipt.ok).toBe(accepted);
      expect(existsSync(old.pkg)).toBe(!accepted);
      expectLauncher(old.launcher, !accepted);
      expect(receipt.after?.version).toBe(accepted ? (exact ? "1.19.6" : "1.19.5") : "1.18.9");
      expect(commands).toHaveLength(accepted && exact ? 2 : 1);
      if (!accepted) {
        expect(receipt.exitCode).toBe(exit);
        expect(receipt.problem?.code).toBe(
          exit ? "vendor_command_failed" : "conversion_unsupported_major",
        );
      }
    },
  );
  it("names the stale first-found replacement and keeps npm until the installer copy becomes selected", async () => {
    const w = world(),
      old = oldCopy(w);
    w.program.versionScheme = "semver";
    executable(old.entry, "1.18.9");
    const shadow = join(w.home, ".local/bin/fixture-harness");
    const installed = join(w.home, "installer-finished"),
      asked = join(w.home, "shadow-asked");
    executable(shadow, "1.18.0");
    writeFileSync(
      shadow,
      `#!/bin/sh
if [ -e '${installed}' ] && [ ! -e '${asked}' ]; then : > '${asked}'; exit 1; fi
echo 1.18.0
`,
    );
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "--version") return spawnSync(bin, args, opts);
      executable(w.installed, "1.19.5");
      writeFileSync(installed, "done");
      return result("Installed 1.19.5");
    }) as typeof spawnSync;
    const refused = await runHarnessUpdate("fixture", undefined, w.options);
    expect(refused.problem).toMatchObject({
      code: "conversion_older_program",
      message: `After the installer, ${shadow} version 1.18.0 is found first and is older than the selected 1.18.9; the installer's copy may be hidden behind it. Conversion removed nothing.`,
    });
    expect(existsSync(w.installed)).toBe(true);
    expect(existsSync(old.pkg)).toBe(true);
    expect(refused.after?.path).toBe(old.launcher);
    expect(refused.limitations.filter((line) => line.includes("next check answered"))).toHaveLength(
      1,
    );
    rmSync(shadow);
    const converted = await runHarnessUpdate("fixture", undefined, w.options);
    expect(converted).toMatchObject({ ok: true, after: { path: w.installed, version: "1.19.5" } });
    expect(converted.limitations.some((line) => line.includes("next check answered"))).toBe(false);
    expect(existsSync(old.pkg)).toBe(false);
  });
  it("compares an old npm copy with its replacement by their own answers, not a newer cached copy", async () => {
    const w = world(),
      old = oldCopy(w),
      log = join(w.home, "asked.log");
    w.program.versionScheme = "semver";
    w.program.childUpdateArgs = ["--fixture-no-update"];
    cachedVendor(old.entry, "1.0.111", "1.0.112", log);
    let replacement = "1.0.110";
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args.at(-1) === "--version") return spawnSync(bin, args, opts);
      cachedVendor(w.installed, replacement, "1.0.112", log);
      return result(`Installed ${replacement}`);
    }) as typeof spawnSync;
    const refused = await runHarnessUpdate("fixture", undefined, w.options);
    // The package metadata says 9.9.9; the receipt carries the program's own answer.
    expect(refused.before).toMatchObject({ path: old.launcher, version: "1.0.111" });
    expect(refused.problem).toMatchObject({
      code: "conversion_older_program",
      message: `After the installer, ${w.installed} version 1.0.110 is found first and is older than the selected 1.0.111; the installer's copy may be hidden behind it. Conversion removed nothing.`,
    });
    expect(existsSync(old.pkg)).toBe(true);
    expect(existsSync(old.launcher)).toBe(true);
    replacement = "1.0.113";
    const converted = await runHarnessUpdate("fixture", undefined, w.options);
    expect(converted).toMatchObject({
      ok: true,
      before: { version: "1.0.111" },
      after: { path: w.installed, version: "1.0.113" },
    });
    expect(existsSync(old.pkg)).toBe(false);
    expect(new Set(asked(log))).toEqual(new Set(["--fixture-no-update --version"]));
  });
  it("runs an exact version the installed copy lacks even when a newer cached copy answers it", async () => {
    const w = world(),
      log = join(w.home, "asked.log");
    w.program.childUpdateArgs = ["--fixture-no-update"];
    cachedVendor(w.installed, "1.0.111", "1.0.112", log);
    const commands: string[][] = [];
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args.at(-1) === "--version") return spawnSync(bin, args, opts);
      commands.push([...args]);
      cachedVendor(w.installed, "1.0.112", "1.0.112", log);
      return result("Installed 1.0.112");
    }) as typeof spawnSync;
    const receipt = await runHarnessUpdate("fixture", "1.0.112", w.options);
    expect(commands).toEqual([["update", "--version", "1.0.112"]]);
    expect(receipt).toMatchObject({
      ok: true,
      outcome: "changed",
      before: { version: "1.0.111" },
      after: { path: w.installed, version: "1.0.112" },
    });
    expect(new Set(asked(log))).toEqual(new Set(["--fixture-no-update --version"]));
  });
  it("keeps a program that refuses its declared switch selected but unanswered, never asking without it", async () => {
    const w = world(),
      log = join(w.home, "asked.log");
    w.program.childUpdateArgs = ["--fixture-no-update"];
    cachedVendor(w.installed, null, "1.0.112", log);
    const row = await inspectHarness("fixture", w.options);
    expect(row.selection).toMatchObject({ path: w.installed, version: null });
    expect(row.actions.update).toMatchObject({ available: true, reason: null });
    const unanswered =
      "The selected program cannot answer --version; repair it or use Update before installing.";
    expect(row.actions.install).toMatchObject({
      available: false,
      reason: `${unanswered} Version check: exit code 2.`,
    });
    const receipt = await runHarnessUpdate("fixture", undefined, {
      ...w.options,
      installOnly: true,
    });
    expect(receipt).toMatchObject({
      ok: false,
      outcome: "unknown",
      mutation: "none",
      commands: [],
      problem: { code: "program_verification_failed", message: unanswered },
    });
    // One inventory read, then two reads before and two after: none without the switch.
    expect(asked(log)).toEqual(Array(5).fill("--fixture-no-update --version"));
  });
  it.each([
    {
      replacement: "1.0.109",
      healthy: true,
      exit: 2316632107,
      message: "No available upgrade found",
    },
    {
      replacement: "0.9.0",
      healthy: false,
      exit: 2316632107,
      message: "No available upgrade found",
    },
    { replacement: null, healthy: false, exit: 2316632107, message: "No available upgrade found" },
    { replacement: null, healthy: false, exit: 9, message: "Download failed" },
  ])(
    "checks the replacement and preserves a nonzero installer result: %j",
    async ({ replacement, healthy, exit, message }) => {
      const w = world(),
        old = oldCopy(w);
      if (replacement) {
        w.program.versionScheme = "semver";
        executable(w.installed, replacement);
      }
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) => {
        if (args[0] === "query") return result("", 1);
        return args[0] === "--version" ? spawnSync(bin, args, opts) : result(message, exit);
      }) as typeof spawnSync;
      const receipt = await runHarnessUpdate("fixture", undefined, w.options);
      expect(receipt).toMatchObject({ ok: healthy, exitCode: exit, progress: [message] });
      expect(existsSync(old.pkg)).toBe(!healthy);
      expectLauncher(old.launcher, !healthy);
      if (healthy) {
        expect(receipt.limitations.join(" ")).toContain("installer exited 2316632107");
        expect(receipt.limitations.join(" ")).not.toContain("npm copy conversion failed");
      } else {
        expect(receipt.problem).toMatchObject({ code: "vendor_command_failed", message });
        const reason = replacement
          ? `(conversion_older_program): After the installer, ${w.installed} version 0.9.0 is found first and is older than the selected 1.0.0; the installer's copy may be hidden behind it. Conversion removed nothing.`
          : "(conversion_verification_failed): Vendor installation did not produce a selected program with a version while the old npm launcher was masked; conversion removed nothing";
        expect(receipt.limitations).toContain(
          `After the installer exited ${exit}, npm copy conversion failed ${reason}`,
        );
        const retained = { path: old.launcher, version: "1.0.0" };
        expect(receipt.after).toMatchObject(retained);
        expect((await inspectHarness("fixture", w.options)).selection).toMatchObject(retained);
      }
    },
  );
  it("keeps the commit-point failure and the hidden package when the old npm copy cannot be restored", async () => {
    const w = world(),
      old = oldCopy(w);
    w.program.versionScheme = "semver";
    executable(w.installed, "2.0.0");
    const hidden = `${old.pkg}.claudexor-converted`;
    const manifest = readFileSync(join(old.pkg, "package.json"), "utf8");
    let planted = false;
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] !== "--version") return result("Installed");
      if (!planted && existsSync(hidden)) {
        // While the package is hidden, something occupies its path and the
        // selection moves, so the commit check fails and restore must refuse.
        planted = true;
        mkdirSync(old.pkg);
        executable(w.installed, "2.0.1");
      }
      return spawnSync(bin, args, opts);
    }) as typeof spawnSync;
    const failed = await runHarnessUpdate("fixture", undefined, w.options);
    expect(failed).toMatchObject({ ok: false, exitCode: 0 });
    const selected = (version: string) =>
      JSON.stringify({ path: w.installed, realPath: w.installed, version });
    expect(failed.problem?.message).toBe(
      `Selection changed before conversion committed: expected ${selected("2.0.0")}, observed ${selected("2.0.1")}; the old npm package could not be restored (Cannot restore hidden program over a replacement: ${old.pkg}) and remains hidden at ${hidden}; the next explicit maintenance attempts to recover it without overwriting anything at ${old.pkg}`,
    );
    expect(failed.problem?.message).not.toMatch(/\brestored the\b|is runnable/);
    expect(readFileSync(join(hidden, "package.json"), "utf8")).toBe(manifest);
    expect(lstatSync(old.launcher).isSymbolicLink()).toBe(true);

    // While the path stays occupied, the next maintenance only attempts recovery.
    writeFileSync(join(old.pkg, "occupant"), "kept");
    const attempted = await runHarnessUpdate("fixture", undefined, w.options);
    expect(attempted.limitations).toContain(`Recovering interrupted npm conversion at ${hidden}.`);
    expect(attempted.limitations).toContain(
      `Npm conversion recovery at ${old.pkg}: Both program and hidden copy exist: ${old.pkg}`,
    );
    expect(readFileSync(join(hidden, "package.json"), "utf8")).toBe(manifest);
    expect(readFileSync(join(old.pkg, "occupant"), "utf8")).toBe("kept");

    // The retained bytes keep the existing recovery contract.
    rmSync(old.pkg, { recursive: true });
    const recovered = await runHarnessUpdate("fixture", undefined, w.options);
    expect(recovered.limitations).toContain(`Recovering interrupted npm conversion at ${hidden}.`);
    expect(recovered.limitations).toContain(`Retired interrupted npm conversion at ${old.pkg}.`);
    expect(recovered).toMatchObject({ ok: true, after: { path: w.installed, version: "2.0.1" } });
    expect(existsSync(hidden)).toBe(false);
    expect(existsSync(old.pkg)).toBe(false);
  });
  it.each(["relation", "added launcher", "selection", "launcher"] as const)(
    "names the values a refused commit boundary compared and keeps the npm copy (%s)",
    async (boundary) => {
      const w = world(),
        old = oldCopy(w);
      w.program.versionScheme = "semver";
      executable(w.installed, "2.0.0");
      const hidden = `${old.pkg}.claudexor-converted`;
      const extra = join(dirname(old.launcher), "fixture-extra");
      const linkTime = lstatSync(old.launcher).mtimeMs;
      const touched = new Date("2000-01-01T00:00:00Z");
      let changed = false;
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) => {
        if (args[0] !== "--version") {
          // The vendor installer changes the old package's bin relation.
          const manifest = JSON.parse(readFileSync(join(old.pkg, "package.json"), "utf8"));
          if (boundary === "relation") manifest.name = "@fixture/other";
          if (boundary === "added launcher") {
            manifest.bin["fixture-extra"] = "bin/fixture-harness";
            symlinkSync(old.entry, extra);
          }
          writeFileSync(join(old.pkg, "package.json"), JSON.stringify(manifest));
          return result("Installed");
        }
        if (!changed && existsSync(hidden)) {
          // The commit check observes while the package is hidden.
          changed = true;
          if (boundary === "selection") executable(w.installed, "2.0.1");
          if (boundary === "launcher") lutimesSync(old.launcher, touched, touched);
        }
        return spawnSync(bin, args, opts);
      }) as typeof spawnSync;
      const receipt = await runHarnessUpdate("fixture", undefined, w.options);
      const selection = (path: string, version: string) =>
        JSON.stringify({ path, realPath: path === old.launcher ? old.entry : path, version });
      const relation = (launchers: string[]) =>
        JSON.stringify({
          packageRoot: old.pkg,
          launchers,
          entrypoints: launchers.map(() => old.entry),
        });
      const changedRelation = (now: string) =>
        `The old package/launcher relation changed during conversion: before ${relation([old.launcher])}, now ${now} for the ordinary selection ${selection(old.launcher, "1.0.0")}; conversion removed nothing`;
      const problem = {
        relation: {
          code: "conversion_source_changed",
          message: changedRelation("no proven relation"),
        },
        "added launcher": {
          code: "conversion_source_changed",
          message: changedRelation(relation([old.launcher, extra])),
        },
        selection: {
          code: "maintenance_failed",
          message: `Selection changed before conversion committed: expected ${selection(w.installed, "2.0.0")}, observed ${selection(w.installed, "2.0.1")}`,
        },
        launcher: {
          code: "maintenance_failed",
          message: `An npm launcher changed before conversion committed: ${old.launcher} (mtimeMs ${linkTime} → ${touched.getTime()})`,
        },
      }[boundary];
      expect(receipt).toMatchObject({ ok: false, exitCode: 0, problem });
      expect(existsSync(old.pkg)).toBe(true);
      expect(existsSync(hidden)).toBe(false);
      expect(lstatSync(old.launcher).isSymbolicLink()).toBe(true);
    },
  );
  it("masks credential-shaped text in npm conversion recovery limitations", async () => {
    const w = world();
    const token = `ghp_${"a".repeat(36)}`;
    w.home = join(w.home, token);
    mkdirSync(w.home);
    w.installed = join(w.home, ".vendor/bin/fixture-harness");
    w.options.home = w.home;
    w.options.sourceEnv!.HOME = w.home;
    const old = oldCopy(w);
    renameSync(old.pkg, `${old.pkg}.claudexor-converted`);
    mkdirSync(old.pkg);
    executable(w.installed, "2.0.0");
    const receipt = await runHarnessUpdate("fixture", undefined, w.options);
    const masked = old.pkg.replace(token, "[redacted]");
    expect(receipt.limitations).toContain(
      `Npm conversion recovery at ${masked}: Both program and hidden copy exist: ${masked}`,
    );
  });
  it.each([false, true].flatMap((healthy) => [0, 2316632107].map((exit) => ({ healthy, exit }))))(
    "recognizes vendor removal of the npm copy only when ordinary resolution proves the replacement: %j",
    async ({ healthy, exit }) => {
      const w = world(),
        old = oldCopy(w);
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) => {
        if (args[0] === "--version") return spawnSync(bin, args, opts);
        rmSync(old.pkg, { recursive: true });
        rmSync(old.launcher);
        if (healthy) executable(w.installed, "2.1.322");
        return result("Cleaning up npm installations", exit);
      }) as typeof spawnSync;
      const receipt = await runHarnessUpdate("fixture", undefined, w.options);
      expect(receipt).toMatchObject({
        ok: healthy,
        exitCode: exit,
        progress: ["Cleaning up npm installations"],
        outcome: "changed",
        mutation: "applied",
      });
      expect(existsSync(old.pkg)).toBe(false);
      expect(receipt.after?.version).toBe(healthy ? "2.1.322" : null);
      if (healthy) return;
      // The vendor removed the old copy itself; the failure speaks only for
      // conversion and never claims that copy is unchanged.
      const reason =
        "Vendor installation did not produce a selected program with a version while the old npm launcher was masked; conversion removed nothing";
      if (exit) {
        expect(receipt.problem).toMatchObject({
          code: "vendor_command_failed",
          message: "Cleaning up npm installations",
        });
        expect(receipt.limitations).toContain(
          `After the installer exited ${exit}, npm copy conversion failed (conversion_verification_failed): ${reason}`,
        );
      } else
        expect(receipt.problem).toMatchObject({
          code: "conversion_verification_failed",
          message: reason,
        });
      expect(JSON.stringify(receipt)).not.toContain("unchanged");
    },
  );
  it("offers conversion only when an override does not pin the old product copy", async () => {
    const w = world(),
      old = oldCopy(w);
    expect((await inspectHarness("fixture", w.options)).actions.update.available).toBe(true);
    w.options.sourceEnv!.FIXTURE_BIN = old.launcher;
    const row = await inspectHarness("fixture", w.options);
    expect(row.actions.update).toEqual({
      available: false,
      commands: [],
      reason: expect.stringMatching(
        /override pins.*old product-made.*clearing the override.*Update/,
      ),
    });
    expect(row.actions.exactVersion).toEqual(row.actions.update);
    const fetcher = vi.fn(w.options.fetch);
    const cleanup = vi.fn(() => ({
      paths: [],
      limitations: [],
      execute: () => ({ removed: [], limitations: [] }),
    }));
    w.options.planProfileProgramCleanup = cleanup;
    w.options.credentialProfiles = [];
    w.options.fetch = fetcher;
    for (const target of [undefined, "3.4.5"]) {
      const receipt = await runHarnessUpdate("fixture", target, w.options);
      expect(receipt).toMatchObject({
        ok: false,
        commands: [],
        exitCode: null,
        problem: { code: "program_action_unavailable", message: row.actions.update.reason },
      });
    }
    expect(existsSync(old.pkg)).toBe(true);
    expect((await inspectHarness("fixture", w.options)).selection).toMatchObject({
      path: old.launcher,
      version: "1.0.0",
      overrideValue: old.launcher,
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(existsSync(old.entry)).toBe(true);
    delete w.options.sourceEnv!.FIXTURE_BIN;
    expect((await inspectHarness("fixture", w.options)).actions.update.available).toBe(true);
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "--version") return spawnSync(bin, args, opts);
      executable(w.installed, "2.0.0");
      return result();
    }) as typeof spawnSync;
    expect((await runHarnessUpdate("fixture", undefined, w.options)).ok).toBe(true);
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it.each(
    [false, true].flatMap((dryRun) =>
      (["answers", "second", "never"] as const).map((answer) => ({ dryRun, answer })),
    ),
  )(
    "Install verifies its before and final state, including a dry run: %j",
    async ({ dryRun, answer }) => {
      const w = world();
      const healthy = answer !== "never";
      executable(w.installed);
      const marker = join(w.home, "first-version-ask");
      const log = join(w.home, "version-asks");
      writeFileSync(
        w.installed,
        `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
if [ '${answer}' = never ]; then exit 1; fi
if [ '${answer}' = second ] && [ ! -e '${marker}' ]; then : > '${marker}'; exit 1; fi
echo 1.0.0
`,
      );
      const receipt = await runHarnessUpdate("fixture", undefined, {
        ...w.options,
        installOnly: true,
        dryRun,
      });
      expect(receipt).toMatchObject({
        ok: healthy,
        outcome: healthy ? "not_changed" : "unknown",
        commands: [],
        exitCode: null,
        mutation: "none",
      });
      expect(receipt.problem).toEqual(
        healthy ? null : expect.objectContaining({ code: "program_verification_failed" }),
      );
      expect(receipt.before?.version).toBe(healthy ? "1.0.0" : null);
      expect(receipt.after?.version).toBe(healthy ? "1.0.0" : null);
      const reads = { answers: 2, second: 3, never: 4 }[answer];
      expect(asked(log)).toEqual(Array(reads).fill("--version"));
      expect(
        receipt.limitations.filter((line) => line.includes("next check answered")),
      ).toHaveLength(answer === "second" ? 1 : 0);
    },
  );
  it.each([false, true])(
    "uses the verified npm version for the downgrade guard (answers on second ask: %s)",
    async (answers) => {
      const w = world(),
        old = oldCopy(w);
      w.program.versionScheme = "semver";
      const marker = join(w.home, "npm-version-asked");
      writeFileSync(
        old.entry,
        `#!/bin/sh
if [ ! -e '${marker}' ]; then : > '${marker}'; exit 1; fi
${answers ? "echo 1.5.0" : "exit 1"}
`,
      );
      let commands = 0;
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) => {
        if (args[0] === "--version") return spawnSync(bin, args, opts);
        commands++;
        executable(w.installed, "1.0.0");
        return result("Installed 1.0.0");
      }) as typeof spawnSync;
      const receipt = await runHarnessUpdate("fixture", undefined, w.options);
      expect(commands).toBe(1);
      expect(receipt).toMatchObject({
        ok: !answers,
        before: { version: answers ? "1.5.0" : null },
        after: { path: answers ? old.launcher : w.installed, version: answers ? "1.5.0" : "1.0.0" },
        outcome: answers ? "changed_elsewhere" : "changed",
        mutation: "applied",
        problem: answers ? { code: "conversion_older_program" } : null,
      });
      expect(existsSync(old.pkg)).toBe(answers);
      expectLauncher(old.launcher, answers);
      expect(
        receipt.limitations.filter((line) => line.includes("next check answered")),
      ).toHaveLength(answers ? 1 : 0);
    },
  );
  it("states the missing vendor installer when a platform cannot convert its old npm copy", async () => {
    const w = world();
    const old = oldCopy(w);
    delete w.program.platforms.darwin!.install;
    w.program.platforms.darwin!.reasons = {
      install: "No unattended vendor installer on this platform (#fixture).",
    };
    const row = await inspectHarness("fixture", w.options);
    expect(row.actions.update).toEqual({
      available: false,
      reason: "No unattended vendor installer on this platform (#fixture).",
      commands: [],
    });
    expect(row.actions.exactVersion).toEqual(row.actions.update);
    expect((await runHarnessUpdate("fixture", "2.0.0", w.options)).ok).toBe(false);
    expect(existsSync(old.pkg)).toBe(true);
  });
  it("gives a platform's own reason for an action it has no command for, selected or not", async () => {
    const w = world();
    delete w.program.platforms.darwin!.install;
    delete w.program.platforms.darwin!.update;
    const reasons = {
      install: "The fixture vendor installs this program itself (#fixture).",
      update: "The fixture vendor updates this program itself (#fixture).",
    };
    w.program.platforms.darwin!.reasons = reasons;
    const unavailable = (reason: string) => ({ available: false, reason, commands: [] });
    const none = await inspectHarness("fixture", w.options);
    expect(none.selection.path).toBeNull();
    expect(none.actions.install).toEqual(unavailable(reasons.install));
    // Not "use Install": that action is unavailable here as well.
    expect(none.actions.update).toEqual(unavailable(reasons.update));
    executable(w.installed);
    const selected = await inspectHarness("fixture", w.options);
    expect(selected.selection.path).toBe(w.installed);
    // Not "use Update": that action is unavailable here as well.
    expect(selected.actions.install).toEqual(unavailable(reasons.install));
    expect(selected.actions.update).toEqual(unavailable(reasons.update));
    // A selected program that does not answer: Install and its receipt say the
    // same; the inspection adds how the version check ended.
    writeFileSync(w.installed, "#!/bin/sh\nexit 3\n");
    const mute = await inspectHarness("fixture", w.options);
    expect(mute.selection).toMatchObject({ path: w.installed, version: null });
    const unanswered = `The selected program cannot answer --version. ${reasons.install}`;
    expect(mute.actions.install).toEqual(unavailable(`${unanswered} Version check: exit code 3.`));
    const receipt = await runHarnessUpdate("fixture", undefined, {
      ...w.options,
      installOnly: true,
    });
    expect(receipt).toMatchObject({
      ok: false,
      commands: [],
      problem: { code: "program_verification_failed", message: unanswered },
    });
  });
  it("points Update to Install only where this platform has an installer", async () => {
    const w = world();
    // As OpenCode 1.x on Windows: an update command and no installer.
    delete w.program.platforms.darwin!.install;
    const reason = "The fixture vendor installs this program itself (#fixture).";
    w.program.platforms.darwin!.reasons = { install: reason };
    const none = await inspectHarness("fixture", w.options);
    expect(none.selection.path).toBeNull();
    expect(none.actions.install).toEqual({ available: false, reason, commands: [] });
    expect(none.actions.update).toMatchObject({
      available: false,
      reason: `No program is selected. ${reason}`,
    });
    // A selected program there still updates, so Install points to Update as before.
    executable(w.installed);
    const selected = await inspectHarness("fixture", w.options);
    expect(selected.actions.update.available).toBe(true);
    expect(selected.actions.install.reason).toBe("A program is already selected; use Update.");
  });
  it.each([false, true])(
    "acknowledges paths before cleanup, then verifies selection (broken: %s)",
    async (breaks) => {
      const w = world();
      executable(w.installed);
      const removedPath = join(w.home, "obsolete-profile-program");
      writeFileSync(removedPath, "fixture");
      const acknowledgments: unknown[] = [];
      let acknowledgedAtRemoval = 0;
      const receipt = await runHarnessUpdate("fixture", undefined, {
        ...w.options,
        credentialProfiles: [],
        planProfileProgramCleanup: (_profiles, _selected, mode) => ({
          paths: mode?.recoverOnly ? [] : [removedPath],
          limitations: [],
          execute: () => {
            acknowledgedAtRemoval = acknowledgments.length;
            rmSync(removedPath);
            if (breaks) rmSync(w.installed);
            return { removed: [removedPath], limitations: [] };
          },
        }),
        beforeMutation: async (evidence) => {
          acknowledgments.push({ present: existsSync(removedPath), ...structuredClone(evidence) });
        },
      });
      expect(acknowledgedAtRemoval).toBe(2);
      expect(acknowledgments).toMatchObject([
        { present: true },
        {
          present: true,
          profileCleanup: { plannedPaths: [removedPath], removedPaths: [] },
          after: { path: w.installed, version: "1.0.0" },
        },
      ]);
      expect(existsSync(removedPath)).toBe(false);
      expect(receipt).toMatchObject({
        ok: !breaks,
        after: { version: breaks ? null : "1.0.0" },
        outcome: breaks ? "changed" : "not_changed",
        mutation: "applied",
        profileCleanup: { plannedPaths: [removedPath], removedPaths: [removedPath] },
        problem: breaks ? { code: "program_verification_failed" } : null,
      });
    },
  );
  it.each([
    { answer: "answers", copies: 2 },
    { answer: "second", copies: 2 },
    { answer: "never", copies: 0 },
    { answer: "never", copies: 18 },
  ])("plans ordinary cleanup only after a verified result: %j", async ({ answer, copies }) => {
    const w = world();
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", w.home);
    executable(w.installed);
    const profiles = Array.from({ length: copies }, (_, index) => {
      const home = join(w.home, `profiles/cursor-${index}`);
      executable(join(home, ".local/share/cursor-agent/versions/current/cursor-agent"));
      return {
        profile_id: String(index),
        harness_id: "cursor",
        display_name: String(index),
        credential_kind: "config_dir_login" as const,
        isolation_locator: home,
        enabled: true,
        secret_ref: null,
        created_at: null,
      };
    });
    const plan = vi.fn(planCursorProfileProgramCleanup);
    const acknowledgments: Array<{ after: unknown; cleanup: unknown }> = [];
    let commands = 0,
      asksAfterCommand = 0;
    const marker = join(w.home, "first-result-ask");
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "--version") {
        if (commands) asksAfterCommand++;
        return spawnSync(bin, args, opts);
      }
      commands++;
      writeFileSync(
        w.installed,
        `#!/bin/sh
if [ '${answer}' = never ]; then exit 1; fi
if [ '${answer}' = second ] && [ ! -e '${marker}' ]; then : > '${marker}'; exit 1; fi
echo 2.0.0
`,
      );
      return result("Updated");
    }) as typeof spawnSync;
    const receipt = await runHarnessUpdate("fixture", undefined, {
      ...w.options,
      credentialProfiles: profiles,
      planProfileProgramCleanup: plan,
      beforeMutation: async (evidence) => {
        acknowledgments.push(
          JSON.parse(
            JSON.stringify({ after: evidence.after, cleanup: evidence.profileCleanup ?? null }),
          ),
        );
      },
    });
    const healthy = answer !== "never";
    expect(commands).toBe(1);
    expect(plan.mock.calls.filter(([, , mode]) => mode?.recoverOnly)).toHaveLength(1);
    expect(plan.mock.calls.filter(([, , mode]) => !mode?.recoverOnly)).toHaveLength(
      healthy ? 1 : 0,
    );
    expect(acknowledgments).toHaveLength(healthy ? 2 : 1);
    if (healthy)
      expect(acknowledgments[1]?.after).toMatchObject({ path: w.installed, version: "2.0.0" });
    else {
      // Two post-command asks and two final asks, independent of profile count.
      expect(asksAfterCommand).toBe(4);
      expect(receipt.profileCleanup).toBeUndefined();
    }
    for (const profile of profiles) {
      expect(existsSync(join(profile.isolation_locator, ".local/share/cursor-agent"))).toBe(
        !healthy,
      );
      expect(
        existsSync(join(profile.isolation_locator, ".local/share/.cursor-agent.claudexor-hidden")),
      ).toBe(false);
    }
    // An answer that only went missing shows no other program.
    expect(receipt).toMatchObject({
      ok: healthy,
      after: { version: healthy ? "2.0.0" : null },
      outcome: healthy ? "changed" : "unknown",
      mutation: healthy ? "applied" : "unknown",
      problem: healthy ? null : { code: "program_verification_failed" },
    });
    expect(receipt.limitations.some((line) => line.includes("in use"))).toBe(false);
    expect(receipt.limitations.filter((line) => line.includes("next check answered"))).toHaveLength(
      answer === "second" ? 1 : 0,
    );
  });
  it.each(
    [false, true].flatMap((dependent) =>
      [false, true].flatMap((override) =>
        [false, true].map((recover) => ({ dependent, override, recover })),
      ),
    ),
  )(
    "maintains real-shaped Cursor launchers and recovers interrupted hides: %j",
    async ({ dependent, override, recover }) => {
      const w = world();
      vi.stubEnv("CLAUDEXOR_CONFIG_DIR", w.home);
      const home = join(w.home, "profiles/cursor-a"),
        tree = join(home, ".local/share/cursor-agent");
      const vendor = (base: string, name: string) => {
        const dir = join(base, "share/cursor-agent/versions/current"),
          link = join(base, "bin", name);
        mkdirSync(dir, { recursive: true });
        mkdirSync(dirname(link), { recursive: true });
        writeFileSync(
          join(dir, "cursor-agent"),
          '#!/usr/bin/env bash\nset -euo pipefail\nSCRIPT_DIR="$(dirname "$(realpath "$0")")"\nexec "$SCRIPT_DIR/node" "$SCRIPT_DIR/index.js" "$@"\n',
          { mode: 0o755 },
        );
        writeFileSync(join(dir, "node"), "#!/bin/sh\necho 2026.11.10-731fb78\n", { mode: 0o755 });
        writeFileSync(join(dir, "index.js"), "fixture");
        symlinkSync(join(dir, "cursor-agent"), link);
        return link;
      };
      const target = vendor(join(home, ".local"), "cursor-agent");
      const selected = vendor(join(w.home, ".vendor"), "fixture-harness");
      if (dependent) writeFileSync(realpathSync(selected), `#!/bin/sh\nexec '${target}' "$@"\n`);
      w.options.sourceEnv!.PATH = "/usr/bin:/bin";
      if (override) w.options.sourceEnv!.FIXTURE_BIN = selected;
      const hidden = join(dirname(tree), ".cursor-agent.claudexor-hidden");
      if (recover) {
        const died = spawnSync(process.execPath, [
          "--input-type=module",
          "-e",
          "import {renameSync} from 'node:fs'; renameSync(process.argv[1], process.argv[2]); process.exit(17)",
          tree,
          hidden,
        ]);
        expect(died.status).toBe(17);
      }
      const receipt = await runHarnessUpdate("fixture", undefined, {
        ...w.options,
        credentialProfiles: [
          {
            profile_id: "a",
            harness_id: "cursor",
            display_name: "A",
            credential_kind: "config_dir_login",
            isolation_locator: home,
            enabled: true,
            secret_ref: null,
            created_at: null,
          },
        ],
        planProfileProgramCleanup: planCursorProfileProgramCleanup,
      });
      expect(receipt).toMatchObject({ ok: true, after: { version: "2026.11.10-731fb78" } });
      expectLauncher(target, dependent);
      expect(existsSync(hidden)).toBe(false);
      if (dependent) {
        expect(receipt.profileCleanup?.removedPaths).toEqual([]);
        expect(receipt.limitations.join(" ")).toContain("in use");
      } else {
        expect(receipt.profileCleanup?.removedPaths).toContain(target);
        expect(receipt.limitations.join(" ")).not.toContain("in use");
      }
    },
  );
  it("a newest read failure cannot block Update", async () => {
    const w = world();
    executable(w.installed);
    const fetcher = vi.fn(async () => {
      throw new Error("offline");
    });
    w.options.fetch = fetcher;
    expect((await inspectHarness("fixture", { ...w.options, latest: true })).newest).toMatchObject({
      status: "unavailable",
      problem: { message: "offline" },
    });
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "--version") return spawnSync(bin, args, opts);
      executable(w.installed, "2.0.0");
      return result();
    }) as typeof spawnSync;
    const receipt = await runHarnessUpdate("fixture", undefined, w.options);
    expect(receipt).toMatchObject({
      ok: true,
      outcome: "changed",
      before: { version: "1.0.0" },
      after: { version: "2.0.0" },
      commands: [{ binary: w.installed, args: ["update"] }],
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("reports a changed unselected copy while keeping the selected wrapper", async () => {
    const w = world();
    const selected = join(w.home, "wrapper");
    executable(selected);
    executable(w.installed);
    w.options.sourceEnv!.FIXTURE_BIN = selected;
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "--version") return spawnSync(bin, args, opts);
      executable(w.installed, "2.0.0");
      return result("Installed another copy");
    }) as typeof spawnSync;
    expect(await runHarnessUpdate("fixture", undefined, w.options)).toMatchObject({
      ok: true,
      outcome: "changed_elsewhere",
      mutation: "applied",
      before: { path: selected, version: "1.0.0" },
      after: { path: selected, version: "1.0.0" },
      elsewhere: { before: { version: "1.0.0" }, after: { version: "2.0.0" } },
    });
  });
  // The program's file stays the same; it only starts to answer once the vendor command ran.
  it.each([
    ["selected", 0, "changed", "applied"],
    ["selected", 17, "unknown", "unknown"],
    ["unselected", 0, "changed_elsewhere", "applied"],
    ["unselected", 17, "not_changed", "unknown"],
  ])(
    "settles a first version answer of the %s program after exit %i as %s with mutation %s",
    async (place, exit, outcome, mutation) => {
      const w = world();
      const ran = join(w.home, "command-ran");
      mkdirSync(dirname(w.installed), { recursive: true });
      writeFileSync(w.installed, `#!/bin/sh\n[ -e '${ran}' ] && echo 1.0.0\n`, { mode: 0o755 });
      if (place === "unselected") {
        const wrapper = join(w.home, "wrapper");
        executable(wrapper);
        w.options.sourceEnv!.FIXTURE_BIN = wrapper;
      }
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) => {
        if (args[0] === "--version") return spawnSync(bin, args, opts);
        writeFileSync(ran, "");
        return result("Vendor command ended", exit);
      }) as typeof spawnSync;
      expect(await runHarnessUpdate("fixture", undefined, w.options)).toMatchObject({
        ok: exit === 0,
        exitCode: exit,
        outcome,
        mutation,
      });
    },
  );
  it("uses installation HOME and declared inputs in a clean environment, with bounded redacted vendor advice", async () => {
    const w = world();
    executable(w.installed);
    Object.assign(w.options.sourceEnv!, {
      CODEX_HOME: join(w.home, "codex-state"),
      XDG_CONFIG_HOME: join(w.home, "config"),
      ANTHROPIC_API_KEY: "unrelated-secret",
      RANDOM_SECRET: "also-secret",
    });
    let env: NodeJS.ProcessEnv | undefined;
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "--version") return spawnSync(bin, args, opts);
      env = opts.env;
      return result(
        Array.from({ length: 45 }, (_, i) => `line ${i}`).join("\n") +
          "\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789\n",
      );
    }) as typeof spawnSync;
    const receipt = await runHarnessUpdate("fixture", undefined, w.options);
    expect(env).toMatchObject({
      HOME: w.home,
      CODEX_HOME: join(w.home, "codex-state"),
      XDG_CONFIG_HOME: join(w.home, "config"),
    });
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("RANDOM_SECRET");
    expect(receipt.progress).toHaveLength(40);
    expect(receipt.progress[0]).toBe("line 6");
    expect(receipt.progress.at(-1)).toBe("Authorization: [redacted]");
    expect(receipt.progress.join("\n")).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });
  it.each(["absent", "empty"])(
    "stops and releases the install lease on failed acknowledgment (code: %s)",
    async (code) => {
      const w = world();
      executable(w.installed);
      let mutated = false;
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) => {
        if (args[0] === "--version") return spawnSync(bin, args, opts);
        mutated = true;
        return result();
      }) as typeof spawnSync;
      const lock = join(w.home, ".claudexor", "harness-install.lock");
      const attempts: unknown[] = [];
      const receipt = await runHarnessUpdate("fixture", undefined, {
        ...w.options,
        beforeMutation: async (evidence) => {
          attempts.push({ locked: existsSync(lock), ...structuredClone(evidence) });
          const error = new Error("store unavailable");
          if (code === "empty") Object.assign(error, { code: "" });
          throw error;
        },
      });
      expect(attempts).toMatchObject([
        {
          locked: true,
          phase: "installing",
          before: { version: "1.0.0" },
          commands: [{ binary: w.installed, args: ["update"] }],
        },
      ]);
      expect(mutated).toBe(false);
      expect(receipt).toMatchObject({
        ok: false,
        phase: "settled",
        mutation: "none",
        problem: { code: "maintenance_failed", message: "store unavailable" },
      });
      expect(existsSync(lock)).toBe(false);
    },
  );
  it.each(["none", "removes", "fails"] as const)(
    "reads the selection again before the vendor command only after recovery cleanup started (%s)",
    async (recovery) => {
      const w = world(),
        log = join(w.home, "asked.log"),
        hidden = join(w.home, "hidden-profile-copy");
      writeFileSync(hidden, "fixture");
      mkdirSync(dirname(w.installed), { recursive: true });
      writeFileSync(w.installed, `#!/bin/sh\necho ask >> '${log}'\necho 1.0.0\n`, {
        mode: 0o755,
      });
      const asksAtCommand: number[] = [];
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) => {
        if (args[0] === "--version") return spawnSync(bin, args, opts);
        asksAtCommand.push(asked(log).length);
        return result("Updated");
      }) as typeof spawnSync;
      const receipt = await runHarnessUpdate("fixture", undefined, {
        ...w.options,
        credentialProfiles: [],
        planProfileProgramCleanup: (_profiles, _selected, mode) => ({
          paths: mode?.recoverOnly && recovery !== "none" ? [hidden] : [],
          limitations: [],
          execute: () => {
            rmSync(hidden);
            if (recovery === "fails") throw new Error("restore stopped part-way");
            return { removed: [hidden], limitations: [] };
          },
        }),
      });
      // One answered reading; a second only when removal may have moved the selection.
      expect(asksAtCommand).toEqual([recovery === "none" ? 1 : 2]);
      // The authoritative after-reading is unchanged.
      expect(asked(log).length).toBeGreaterThan(asksAtCommand[0]!);
      expect(receipt).toMatchObject({ ok: true, after: { version: "1.0.0" }, problem: null });
      expect(receipt.limitations.some((line) => line.includes("part-way"))).toBe(
        recovery === "fails",
      );
    },
  );
  it.each([
    { after: "2.0.1", supported: false },
    { after: "1.4.0", supported: true },
  ])(
    "ends a plain Update that leaves another declared major non-OK, keeping its change: %j",
    async ({ after, supported }) => {
      const w = world();
      w.program.majorVersion = OPENCODE_PROGRAM.majorVersion;
      w.program.versionScheme = OPENCODE_PROGRAM.versionScheme;
      executable(w.installed, "1.3.0");
      const commands: string[][] = [];
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) => {
        if (args[0] === "--version") return spawnSync(bin, args, opts);
        commands.push([...args]);
        executable(w.installed, after);
        return result("Upgraded");
      }) as typeof spawnSync;
      const receipt = await runHarnessUpdate("fixture", undefined, w.options);
      // No second command: the receipt reports, it never rolls back.
      expect(commands).toEqual([["update"]]);
      expect(receipt).toMatchObject({
        ok: supported,
        exitCode: 0,
        outcome: "changed",
        mutation: "applied",
        before: { version: "1.3.0" },
        after: { path: w.installed, version: after },
        problem: supported ? null : { code: "program_unsupported_major", retryable: false },
      });
      if (!supported) {
        expect(receipt.problem?.message).toContain("reports 2.0.1");
        expect(receipt.problem?.message).toContain("only 1.x");
      }
    },
  );
  it("only a declared exact-version command can select an explicit target", async () => {
    const w = world();
    executable(w.installed);
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "--version") return spawnSync(bin, args, opts);
      expect(args).toEqual(["update", "--version", "3.4.5"]);
      executable(w.installed, "3.4.5");
      return result();
    }) as typeof spawnSync;
    expect(await runHarnessUpdate("fixture", "3.4.5", w.options)).toMatchObject({
      ok: true,
      after: { version: "3.4.5" },
    });
    for (const target of ["previous", "baseline", "^3.0.0", "$(echo bad)"])
      expect((await runHarnessUpdate("fixture", target, w.options)).problem?.message).toContain(
        "--vendor-version",
      );
  });
});
