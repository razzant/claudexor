import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessProgramCommand, SelectedHarnessProgram } from "@claudexor/schema";
import { OPENCODE_PROGRAM } from "../../harness-opencode/src/program.js";
import { installerRuntime } from "./harness-install-runtime.js";
import { inspectHarness, runHarnessUpdate } from "./harness-maintenance.js";
import { installerResult, selectionCommands, settledProblem } from "./harness-native-install.js";
import { executable, result, vendorFixture } from "./test-support/vendor-program-fixture.js";

const roots: string[] = [];
afterEach(() => {
  for (const home of roots.splice(0)) rmSync(home, { recursive: true, force: true });
}, 0);

/** A reader for decisions that must read nothing behind their selection. */
const unread = () => {
  throw new Error("This decision must not read another program.");
};

const script = (...args: string[]): HarnessProgramCommand => ({
  kind: "script",
  url: "https://example.invalid/install",
  interpreter: "/bin/sh",
  interpreterArgs: [],
  args: ["--no-modify-path", ...args],
});

/** The fixture program with a declared installer that writes `.vendor/bin`. */
function world() {
  const w = vendorFixture();
  roots.push(w.home);
  const darwin = w.program.platforms.darwin!;
  darwin.install = script();
  darwin.nativeInstall = {
    path: "{home}/.vendor/bin/fixture-harness",
    exactVersion: script("--version", "{version}"),
    displaced: "\\.(?:vendor|local)/bin",
  };
  w.program.majorVersion = 1;
  w.program.versionScheme = "semver";
  const children: Array<{ args: string[]; path: string }> = [];
  /** The installer writes `wrote` (default: the target) at the version it was given. */
  const installer = (
    version: string,
    wrote = w.installed,
    inspect?: (opts: SpawnSyncOptions) => void,
  ) => {
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "--version") return spawnSync(bin, args, opts);
      children.push({ args: [...args], path: String(opts.env?.PATH) });
      inspect?.(opts);
      executable(wrote, version);
      return result("Installed");
    }) as typeof spawnSync;
  };
  installer("1.2.0");
  return { ...w, children, installer };
}

/** A product-made npm copy in the managed Node prefix, selected first. */
function npmCopy(w: ReturnType<typeof world>, version = "1.0.0") {
  const prefix = join(w.home, ".claudexor/node");
  const pkg = join(prefix, "lib/node_modules/@fixture/harness");
  const entry = join(pkg, "bin/fixture-harness");
  executable(entry, version);
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: "@fixture/harness", bin: { "fixture-harness": "bin/fixture-harness" } }),
  );
  const launcher = join(prefix, "bin/fixture-harness");
  mkdirSync(dirname(launcher), { recursive: true });
  symlinkSync(entry, launcher);
  return { pkg, launcher };
}

/** A program at the target running this shell body; the result counts its runs. */
function target(w: ReturnType<typeof world>, body = "printf '1.0.0\\n'") {
  const log = join(w.home, "runs.log");
  mkdirSync(dirname(w.installed), { recursive: true });
  writeFileSync(w.installed, `#!/bin/sh\necho >> '${log}'\n${body}\n`, { mode: 0o755 });
  return () => (existsSync(log) ? readFileSync(log, "utf8").length : 0);
}

describe("declared native installer", () => {
  it("installs a missing program at its target and never replaces a link or other file there", async () => {
    const w = world();
    w.installer("1.2.0", w.installed, (opts) => {
      expect(spawnSync("/bin/bash", ["-c", "command -v fixture-harness"], opts).status).toBe(1);
    });
    const row = await inspectHarness("fixture", w.options);
    expect(row.actions.install.commands).toEqual([script()]);
    // An exact version needs no installed program: the installer takes it in one step.
    expect(row.actions.exactVersion.commands).toEqual([script("--version", "{version}")]);
    const receipt = await runHarnessUpdate("fixture", undefined, {
      ...w.options,
      installOnly: true,
    });
    expect(receipt).toMatchObject({
      ok: true,
      outcome: "changed",
      after: { path: w.installed, version: "1.2.0" },
    });
    expect(receipt.commands).toHaveLength(1);
    expect(receipt.commands[0]!.args.slice(1)).toEqual(["--no-modify-path"]);

    for (const occupy of [
      (path: string) => symlinkSync(join(dirname(path), "elsewhere"), path),
      (path: string) => writeFileSync(path, "not a program"),
    ]) {
      const v = world();
      mkdirSync(dirname(v.installed), { recursive: true });
      occupy(v.installed);
      const occupied = await inspectHarness("fixture", v.options);
      for (const key of ["install", "exactVersion"] as const)
        expect(occupied.actions[key]).toMatchObject({
          available: false,
          reason: expect.stringContaining(`${v.installed} already exists`),
        });
      const refused = await runHarnessUpdate("fixture", undefined, {
        ...v.options,
        installOnly: true,
      });
      expect(refused.problem?.code).toBe("program_action_unavailable");
      expect(v.children).toEqual([]);
      expect(() => lstatSync(v.installed)).not.toThrow();
    }
  });

  it("updates its own file, also through an alias, with the installer and an exact version in one step", async () => {
    const w = world();
    executable(w.installed, "1.0.0");
    const alias = join(w.home, "links/fixture-harness");
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(w.installed, alias);
    // A packaged copy in an inherited folder, as in /usr/bin beside the tools the
    // installer uses: the existing target is found first, so that folder stays.
    const tools = join(w.home, "tools");
    executable(join(tools, "fixture-harness"), "1.2.0");
    w.options.sourceEnv = { ...w.options.sourceEnv, FIXTURE_BIN: alias, PATH: tools };
    const row = await inspectHarness("fixture", w.options);
    expect(row.actions.update.commands).toEqual([script()]);
    expect(row.actions.exactVersion.commands).toEqual([script("--version", "{version}")]);
    w.installer("1.1.0");
    const exact = await runHarnessUpdate("fixture", "1.1.0", w.options);
    expect(exact).toMatchObject({ ok: true, outcome: "changed", after: { version: "1.1.0" } });
    expect(exact.commands.map(({ args }) => args.slice(1))).toEqual([
      ["--no-modify-path", "--version", "1.1.0"],
    ]);
    w.installer("1.2.0");
    const latest = await runHarnessUpdate("fixture", undefined, w.options);
    expect(latest).toMatchObject({ ok: true, outcome: "changed", after: { version: "1.2.0" } });
    expect(latest.commands.map(({ args }) => args.slice(1))).toEqual([["--no-modify-path"]]);
    const path = w.children.at(-1)!.path.split(delimiter);
    expect(path[0]).toBe(dirname(w.installed));
    expect(path).toContain(tools);
  });

  it("keeps the vendor updater for a program the installer does not write, but no plain Update off its line", async () => {
    const w = world();
    const custom = join(w.home, "custom/fixture-harness");
    executable(custom, "1.0.0");
    const options = { ...w.options, sourceEnv: { ...w.options.sourceEnv, FIXTURE_BIN: custom } };
    const row = await inspectHarness("fixture", options);
    expect(row.actions.update.commands).toEqual([
      { kind: "exec", command: custom, args: ["update"] },
    ]);
    expect(row.actions.exactVersion.commands).toEqual([
      { kind: "exec", command: custom, args: ["update", "--version", "{version}"] },
    ]);
    const alias = join(w.home, ".local/bin/fixture-harness");
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(custom, alias);
    const linked = await inspectHarness("fixture", w.options);
    expect(linked.selection).toMatchObject({ path: alias, realPath: custom });
    expect(linked.actions.update.commands).toEqual([
      { kind: "exec", command: alias, args: ["update"] },
    ]);
    executable(custom, "2.0.0");
    const other = await inspectHarness("fixture", options);
    expect(other.actions.update).toMatchObject({
      available: false,
      reason: expect.stringContaining("reports 2.0.0; Claudexor supports only 1.x, and a"),
    });
    expect(other.actions.exactVersion).toEqual(row.actions.exactVersion);
  });

  it("refuses Update and an exact version for a displaced copy, without pointing Install to Update, and serves a link there to its file", async () => {
    const w = world();
    const displaced = join(w.home, ".local/bin/fixture-harness");
    executable(displaced, "1.0.0");
    executable(w.installed, "1.0.0");
    const row = await inspectHarness("fixture", w.options);
    expect(row.selection.path).toBe(displaced);
    for (const key of ["install", "update", "exactVersion"] as const)
      expect(row.actions[key]).toMatchObject({
        available: false,
        reason: expect.stringContaining(`is not ${w.installed}`),
      });
    const receipt = await runHarnessUpdate("fixture", "1.1.0", w.options);
    expect(receipt.problem?.code).toBe("program_action_unavailable");
    expect(w.children).toEqual([]);

    rmSync(displaced);
    symlinkSync(w.installed, displaced);
    const linked = await inspectHarness("fixture", w.options);
    expect(linked.selection).toMatchObject({ path: displaced, realPath: w.installed });
    expect(linked.actions.update.commands).toEqual([script()]);
    const updated = await runHarnessUpdate("fixture", undefined, w.options);
    expect(updated).toMatchObject({ ok: true, after: { path: displaced, version: "1.2.0" } });
    expect(w.children).toHaveLength(1);
  });

  it("leaves a mute program at its file to an exact version", async () => {
    const w = world();
    target(w, "exit 1");
    const row = await inspectHarness("fixture", w.options);
    expect(row.selection).toMatchObject({ path: w.installed, version: null });
    expect(row.actions.update.reason).toContain("does not overwrite a program it cannot identify");
    expect(row.actions.exactVersion.commands).toEqual([script("--version", "{version}")]);
    const repeat = await runHarnessUpdate("fixture", undefined, {
      ...w.options,
      installOnly: true,
    });
    expect(repeat.problem).toMatchObject({ code: "program_verification_failed" });
    expect(repeat.problem?.message).toContain("request an exact 1.x version");
    const plain = await runHarnessUpdate("fixture", undefined, w.options);
    expect(plain.problem?.code).toBe("program_action_unavailable");
    expect(w.children).toEqual([]);
    w.installer("1.1.0");
    const repaired = await runHarnessUpdate("fixture", "1.1.0", w.options);
    expect(repaired).toMatchObject({ ok: true, after: { path: w.installed, version: "1.1.0" } });
    expect(w.children).toHaveLength(1);
  });

  it("never calls a selected other line healthy, offers no plain Update there and repairs it by exact version", async () => {
    const w = world();
    executable(w.installed, "2.0.0");
    const repeat = await runHarnessUpdate("fixture", undefined, {
      ...w.options,
      installOnly: true,
    });
    expect(repeat).toMatchObject({
      ok: false,
      commands: [],
      outcome: "not_changed",
      problem: { code: "program_unsupported_major", retryable: false },
    });
    expect(repeat.problem?.message).toContain("Install left it in place");
    const row = await inspectHarness("fixture", w.options);
    expect(row.actions.update).toMatchObject({
      available: false,
      reason: expect.stringContaining("Request an exact 1.x version"),
    });
    expect(row.actions.exactVersion.available).toBe(true);
    expect((await runHarnessUpdate("fixture", undefined, w.options)).problem?.code).toBe(
      "program_action_unavailable",
    );
    w.installer("1.1.0");
    const repaired = await runHarnessUpdate("fixture", "1.1.0", w.options);
    expect(repaired).toMatchObject({ ok: true, after: { path: w.installed, version: "1.1.0" } });
    expect(w.children).toHaveLength(1);
  });

  it("does not call a result other than its file at the requested version a success", async () => {
    const w = world();
    executable(w.installed, "1.0.0");
    w.installer("1.2.0");
    const ignored = await runHarnessUpdate("fixture", "1.1.0", w.options);
    expect(ignored).toMatchObject({
      ok: false,
      outcome: "changed",
      problem: { code: "program_verification_failed" },
    });
    expect(ignored.problem?.message).toContain("not the requested 1.1.0");
    const unchanged = await runHarnessUpdate("fixture", "1.1.0", w.options);
    expect(unchanged).toMatchObject({ ok: false, outcome: "not_changed", mutation: "unknown" });
    const displaced = join(w.home, ".local/bin/fixture-harness");
    w.installer("1.3.0", displaced);
    const elsewhere = await runHarnessUpdate("fixture", undefined, w.options);
    expect(elsewhere.problem?.message).toContain(`not ${w.installed}, which the installer writes`);
  });

  it("records a plain native downgrade as applied but unsuccessful; exact and equal versions pass", async () => {
    const w = world();
    executable(w.installed, "1.19.6");
    w.installer("1.19.5");
    expect(await runHarnessUpdate("fixture", undefined, w.options)).toMatchObject({
      ok: false,
      mutation: "applied",
      outcome: "changed",
      exitCode: 0,
      before: { version: "1.19.6" },
      after: { version: "1.19.5" },
      problem: {
        code: "program_verification_failed",
        message: expect.stringContaining("during a plain Update"),
      },
    });
    executable(w.installed, "1.19.6");
    expect(await runHarnessUpdate("fixture", "1.19.5", w.options)).toMatchObject({
      ok: true,
      outcome: "changed",
      after: { version: "1.19.5" },
    });
    expect(await runHarnessUpdate("fixture", undefined, w.options)).toMatchObject({
      ok: true,
      outcome: "not_changed",
      after: { version: "1.19.5" },
    });
  });

  it("converts an equal-version npm copy without losing tools beside competing launchers", async () => {
    const w = world();
    const old = npmCopy(w, "1.2.0");
    const tools = join(w.home, "tools");
    executable(join(tools, "fixture-harness"), "1.2.0");
    executable(join(tools, "fixture-utility"), "utility kept");
    w.options.sourceEnv = { ...w.options.sourceEnv, PATH: tools };
    w.installer("1.2.0", w.installed, (opts) => {
      const shadow = join(String(opts.cwd), "fixture-harness");
      expect(readlinkSync(shadow)).toMatch(/^\/(?:usr\/)?bin\/false$/);
      const lookup = spawnSync(
        "/bin/bash",
        [
          "-ec",
          `
        command -v fixture-harness
        if command -v which >/dev/null; then
          test "$(which fixture-harness)" = "$(command -v fixture-harness)"
        fi
        installed_version=$(fixture-harness --version 2>/dev/null || echo "")
        test "$installed_version" != "1.2.0"
        fixture-utility
      `,
        ],
        opts,
      );
      expect({ exit: lookup.status, output: String(lookup.stdout).trim().split("\n") }).toEqual({
        exit: 0,
        output: [shadow, "utility kept"],
      });
    });
    const row = await inspectHarness("fixture", w.options);
    expect(row.selection.path).toBe(old.launcher);
    expect(row.actions.update.commands).toEqual([script()]);
    expect(row.actions.exactVersion.commands).toEqual([script("--version", "{version}")]);
    // The installer must not see the equal npm copy and skip as "already installed".
    const receipt = await runHarnessUpdate("fixture", undefined, w.options);
    expect(receipt).toMatchObject({
      ok: true,
      outcome: "changed",
      after: { path: w.installed, version: "1.2.0" },
    });
    expect(existsSync(old.pkg)).toBe(false);
    const path = w.children[0]!.path.split(delimiter);
    expect(path[0]).toBe(dirname(w.installed));
    expect(path).toContain(dirname(old.launcher));
    expect(path).toContain(tools);
    expect(receipt.commands[0]!.env).toEqual({});

    const v = world();
    const kept = npmCopy(v);
    v.installer("1.1.0");
    const exact = await runHarnessUpdate("fixture", "1.1.0", v.options);
    expect(exact).toMatchObject({ ok: true, after: { path: v.installed, version: "1.1.0" } });
    expect(exact.commands.map(({ args }) => args.slice(1))).toEqual([
      ["--no-modify-path", "--version", "1.1.0"],
    ]);
    expect(existsSync(kept.pkg)).toBe(false);
  });

  it("keeps the npm copy if the installer ignores an exact request or returns an older version", async () => {
    const w = world();
    const old = npmCopy(w, "1.0.1");
    w.installer("1.2.0");
    const ignored = await runHarnessUpdate("fixture", "1.1.0", w.options);
    expect(ignored.problem?.code).toBe("conversion_verification_failed");
    expect(ignored.problem?.message).toContain("not the requested 1.1.0");
    expect(existsSync(old.pkg)).toBe(true);
    w.installer("1.0.0");
    const older = await runHarnessUpdate("fixture", "1.0.0", w.options);
    expect(older.problem?.code).toBe("conversion_older_program");
    expect(existsSync(old.pkg)).toBe(true);
  });

  it.each([true, false])(
    "checks a launcher ahead of the missing target (present before install: %s)",
    async (early) => {
      const w = world();
      const npm = npmCopy(w);
      const other = join(w.home, ".local/bin/fixture-harness");
      if (early) {
        executable(other, "1.0.5");
        expect((await inspectHarness("fixture", w.options)).actions.update.reason).toContain(
          `${other} would be selected before ${w.installed}`,
        );
      } else {
        w.installer("1.2.0", w.installed, () => executable(other, "1.0.5"));
      }
      const receipt = await runHarnessUpdate("fixture", undefined, w.options);
      expect(receipt.problem?.code).toBe(
        early ? "program_action_unavailable" : "conversion_verification_failed",
      );
      expect(w.children).toHaveLength(early ? 0 : 1);
      expect(existsSync(npm.pkg)).toBe(true);
      expect(existsSync(other)).toBe(true);
    },
  );

  it.each([true, false])(
    "restores a hidden npm package and retires it only in favor of its target (%s)",
    async (canonical) => {
      const w = world();
      const { pkg, launcher } = npmCopy(w);
      const hidden = `${pkg}.claudexor-converted`;
      renameSync(pkg, hidden);
      const other = canonical ? w.installed : join(w.home, ".local/bin/fixture-harness");
      executable(other, "1.2.0");
      const receipt = await runHarnessUpdate("fixture", undefined, {
        ...w.options,
        installOnly: true,
      });
      expect(receipt).toMatchObject({
        ok: true,
        commands: [],
        mutation: "applied",
        after: { path: canonical ? other : launcher },
      });
      expect(receipt.limitations.join("\n")).toContain(
        canonical
          ? "Retired interrupted npm conversion"
          : `not ${w.installed}, which the installer writes`,
      );
      expect([existsSync(pkg), existsSync(launcher), existsSync(hidden)]).toEqual([
        !canonical,
        !canonical,
        false,
      ]);
      expect(existsSync(other)).toBe(true);
    },
  );

  it("refuses conversion over a program of another line behind the npm copy", async () => {
    const w = world();
    const old = npmCopy(w);
    executable(w.installed, "2.0.0");
    const row = await inspectHarness("fixture", w.options);
    for (const key of ["update", "exactVersion"] as const)
      expect(row.actions[key]).toMatchObject({
        available: false,
        reason: expect.stringContaining("reports 2.0.0; Claudexor supports only 1.x"),
      });
    const receipt = await runHarnessUpdate("fixture", "1.1.0", w.options);
    expect(receipt.problem?.code).toBe("program_action_unavailable");
    expect(w.children).toEqual([]);
    expect(existsSync(old.pkg)).toBe(true);
  });

  it("reads the program behind an npm copy once per decision, never behind a pinned copy", async () => {
    const w = world();
    const old = npmCopy(w);
    const runs = target(w);
    const options = {
      ...w.options,
      sourceEnv: { ...w.options.sourceEnv, FIXTURE_BIN: old.launcher },
    };
    const pinned = await inspectHarness("fixture", options);
    expect(pinned.actions.update.reason).toContain("An override pins the program");
    // A copy of the observation, so this decision is made afresh with that reader.
    const selection = { ...pinned.selection };
    const runtime = installerRuntime(w.program, options);
    expect((await selectionCommands(w.program, selection, runtime, unread)).copy).not.toBeNull();
    const row = await inspectHarness("fixture", w.options);
    expect(row.actions.update.commands).toEqual([script()]);
    expect(runs()).toBe(1);
    // The elsewhere observation and one decision that the checks and the
    // dispatch share; the installer then replaced this program.
    const receipt = await runHarnessUpdate("fixture", undefined, w.options);
    expect(receipt).toMatchObject({ ok: true, after: { path: w.installed, version: "1.2.0" } });
    expect(runs()).toBe(3);
    expect(existsSync(old.pkg)).toBe(false);
  });

  it("reads the program behind an npm copy without blocking inventory", async () => {
    const w = world();
    delete w.options.spawn;
    npmCopy(w);
    const go = join(w.home, "go");
    const runs = target(
      w,
      `i=0; while [ ! -e '${go}' ] && [ $i -lt 100 ]; do /bin/sleep 0.05; i=$((i+1)); done
[ -e '${go}' ] && printf '1.0.0\\n'`,
    );
    // Only a free event loop lets this timer answer the probe in time.
    const timer = setInterval(() => runs() && writeFileSync(go, ""), 10);
    try {
      const row = await inspectHarness("fixture", w.options);
      expect(row.actions.update.commands).toEqual([script()]);
    } finally {
      clearInterval(timer);
    }
  });

  it("rechecks a transient missing version behind the npm copy before dispatch and records it", async () => {
    const w = world();
    npmCopy(w);
    executable(w.installed);
    const spawn = w.options.spawn!;
    let observations = 0;
    w.options.spawn = ((bin: string, args: readonly string[], opts: SpawnSyncOptions) => {
      // The first read is the separate `elsewhere` observation; the next is preflight.
      if (
        bin === w.installed &&
        args[0] === "--version" &&
        !w.children.length &&
        ++observations === 2
      )
        return result("", 1);
      return spawn(bin, args, opts);
    }) as typeof spawnSync;
    const receipt = await runHarnessUpdate("fixture", undefined, w.options);
    expect(receipt).toMatchObject({ ok: true, after: { path: w.installed, version: "1.2.0" } });
    expect(
      receipt.limitations.filter((line) => line.includes("first version check did not answer")),
    ).toHaveLength(1);
    expect(observations).toBe(3);
  });
});

describe("OpenCode declaration", () => {
  it("pins the vendor's 1.x installer on macOS and Linux only, for copies it writes", () => {
    const url =
      "https://raw.githubusercontent.com/anomalyco/opencode/f4e363c8295fa90a03dddc451882fffe8fbce357/install";
    for (const platform of ["darwin", "linux"] as const) {
      const data = OPENCODE_PROGRAM.platforms[platform]!;
      expect(data.install).toEqual({
        kind: "script",
        url,
        interpreter: "/bin/bash",
        interpreterArgs: [],
        args: ["--no-modify-path"],
      });
      expect(data.nativeInstall).toMatchObject({
        path: "{home}/.opencode/bin/opencode",
        exactVersion: { url, args: ["--no-modify-path", "--version", "{version}"] },
      });
      expect(data.update).toEqual({ kind: "exec", command: "{program}", args: ["upgrade"] });
      const displaced = new RegExp(data.nativeInstall!.displaced);
      expect(displaced.test("/home/u/.local/bin/opencode")).toBe(true);
      expect(displaced.test("/srv/other/.opencode/bin/opencode")).toBe(true);
      expect(displaced.test("/opt/homebrew/Cellar/opencode/1.19.6/bin/opencode")).toBe(false);
      expect(
        displaced.test("/home/u/.claudexor/node/lib/node_modules/opencode-ai/bin/opencode"),
      ).toBe(false);
    }
    expect(OPENCODE_PROGRAM.platforms.win32!.nativeInstall).toBeUndefined();
  });

  it("leaves Windows decisions, the installer's PATH and the repeat Install check as they were", async () => {
    const { home } = world();
    const runtime = (platform: NodeJS.Platform) =>
      installerRuntime(OPENCODE_PROGRAM, { home, platform, sourceEnv: { HOME: home, PATH: "" } });
    const win = runtime("win32");
    const v2: SelectedHarnessProgram = {
      path: join(home, "opencode.exe"),
      realPath: join(home, "opencode.exe"),
      version: "2.0.0",
      versionOutput: "2.0.0",
      overrideEnv: null,
      overrideValue: null,
    };
    expect(await selectionCommands(OPENCODE_PROGRAM, v2, win, unread)).toEqual({
      copy: null,
      data: OPENCODE_PROGRAM.platforms.win32,
    });
    const v1Installer = OPENCODE_PROGRAM.platforms.darwin!.install!;
    expect(installerResult(OPENCODE_PROGRAM, win, v1Installer, v2)).toBeNull();
    expect(settledProblem(OPENCODE_PROGRAM, win, v2, false, null, null)).toBeNull();
    expect(settledProblem(OPENCODE_PROGRAM, win, v2, true, null, null)?.code).toBe(
      "program_unsupported_major",
    );
    const mac = runtime("darwin");
    expect(installerResult(OPENCODE_PROGRAM, mac, v1Installer, v2)).not.toBeNull();
    expect(settledProblem(OPENCODE_PROGRAM, mac, v2, false, null, null)?.code).toBe(
      "program_unsupported_major",
    );
  });
});
