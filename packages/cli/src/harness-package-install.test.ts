/**
 * An installer with declared effects that serves a vendor package: Cursor on
 * Windows, through the engine and the CLI on an injected win32. The real
 * installer is proven only by scripts/vendor-program-smoke.mjs.
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { PathLike, StatOptions } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "./args.js";
import { harnessInstallCommand, harnessMutationCommand } from "./harness-installer.js";
import {
  inspectHarness,
  runHarnessUpdate,
  type MaintenanceOptions,
} from "./harness-maintenance.js";
import { cursorPackageFixture } from "./test-support/cursor-package-fixture.js";
import { result, writeWindowsImage } from "./test-support/vendor-program-fixture.js";

/** What the person at the terminal types. */
const terminal = vi.hoisted(() => ({ reply: "" }));
/** Where a path leads; a test can refuse it or find it as Windows would. */
const disk = vi.hoisted(() => ({ find: (path: string) => path }));
const refuse = (folder: string) => (path: string) => {
  if (!path.startsWith(folder)) return path;
  throw Object.assign(new Error(`EACCES: synthetic, lstat '${path}'`), { code: "EACCES" });
};
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    readSync: ((fd: number, buffer: Buffer, offset: number, length: number, position: null) =>
      fd === 0
        ? buffer.write(terminal.reply)
        : actual.readSync(fd, buffer, offset, length, position)) as typeof actual.readSync,
    lstatSync: ((path: PathLike, options?: StatOptions) =>
      actual.lstatSync(disk.find(String(path)), options)) as typeof actual.lstatSync,
  };
});

const OLD = "2026.11.22-aaa1111";
const NEW = "2026.12.15-bbb2222";
/** Another build of NEW's date. */
const TWIN = "2026.12.15-ccc3333";
const LATER = "2026.12.16-ddd4444";
type World = ReturnType<typeof cursorPackageFixture>;
const homes: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  disk.find = (path) => path;
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
}, 0);
/** Cursor with `builds`, and an installer for NEW that adds it until a test says otherwise. */
function world(...builds: string[]): World {
  const w = cursorPackageFixture(...builds);
  homes.push(w.home);
  w.names = NEW;
  w.install = () => {
    w.add(NEW);
    return result("Installed.");
  };
  return w;
}
/** One operation whose caller accepted the effects, unless `options` say otherwise. */
const update = (w: World, options: MaintenanceOptions = {}) =>
  runHarnessUpdate("cursor", undefined, {
    ...w.options,
    acceptInstallerEffects: () => true,
    ...options,
  });
/** The words of a message are free; what it must name is not. */
const tells = (text: string | null | undefined, ...names: string[]) =>
  expect(
    names.filter((name) => !text?.includes(name)),
    `missing from: ${text}`,
  ).toEqual([]);

describe("Cursor's Windows installer", () => {
  it.each([
    ["install", [] as string[]],
    ["update", [OLD]],
  ])("%s downloads and starts nothing until its effects are accepted", async (verb, builds) => {
    const w = world(...builds);
    const installOnly = verb === "install";
    const command = `claudexor harness ${verb} cursor`;
    const refused = await update(w, { installOnly, acceptInstallerEffects: undefined });
    expect(refused).toMatchObject({
      ok: false,
      commands: [],
      mutation: "none",
      problem: { code: "installer_effects_not_accepted" },
    });
    tells(
      refused.problem!.message,
      w.effects,
      `\`${command}\``,
      `\`${command} --yes --accept-installer-effects\``,
    );
    expect(refused.after).toEqual(refused.before);
    expect([w.downloads, w.installs]).toEqual([[], []]);
    const accept = vi.fn(() => true);
    // Cursor records its switch of agent to Grok in its settings folder; the installer ends it.
    const settings = { CURSOR_CONFIG_DIR: join(w.home, "settings") };
    const receipt = await update(w, {
      installOnly,
      acceptInstallerEffects: accept,
      sourceEnv: { ...w.options.sourceEnv, ...settings },
    });
    expect(accept.mock.calls).toEqual([[w.effects]]);
    const env = { LOCALAPPDATA: join(w.home, "Local") };
    const url = "https://cursor.com/install?win32=true";
    expect(receipt).toMatchObject({
      ok: true,
      outcome: "changed",
      mutation: "applied",
      before: { path: builds.length ? w.entry(OLD) : null },
      after: { path: w.entry(NEW), version: NEW },
      commands: [{ env, script: { url } }],
      limitations: [w.effects],
    });
    expect(w.downloads).toEqual([url]);
    expect(w.installs).toMatchObject([{ env: { ...env, ...settings } }]);
    expect(w.installs[0]!.args.slice(0, -1)).toEqual([
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
    ]);
  });

  it("needs no acceptance for a dry run or a repeat Install, which start nothing", async () => {
    const w = world(OLD);
    const unasked = { acceptInstallerEffects: undefined };
    const dry = await update(w, { ...unasked, dryRun: true });
    expect(dry).toMatchObject({ ok: true, mutation: "none", limitations: [w.effects] });
    const repeat = await update(w, { ...unasked, installOnly: true });
    expect(repeat).toMatchObject({ ok: true, outcome: "not_changed", limitations: [] });
    expect(w.installs).toEqual([]);
    // Without LOCALAPPDATA the installer gets the folder the engine searches then.
    const { LOCALAPPDATA: _unset, ...sourceEnv } = w.options.sourceEnv!;
    const bare = await update(w, { ...unasked, dryRun: true, sourceEnv });
    expect(bare.commands[0]!.env).toEqual({ LOCALAPPDATA: join(w.home, "AppData", "Local") });
  });

  // The version question can fail on its own, as on a busy machine.
  const mute = (w: World, build = NEW) => w.answers.set(w.entry(build), result("", 3));
  it.each<[string, (w: World) => MaintenanceOptions, object]>([
    [
      "goes missing during a dry run",
      (w) => ({
        dryRun: true,
        fetch: (url) => {
          mute(w);
          return w.options.fetch!(url);
        },
      }),
      { ok: true, outcome: "unknown", mutation: "none" },
    ],
    [
      "comes back before the effects are refused",
      (w) => {
        mute(w);
        return {
          acceptInstallerEffects: () => {
            w.answers.clear();
            return false;
          },
        };
      },
      { ok: false, outcome: "not_changed", mutation: "none" },
    ],
    [
      "goes missing while the installer fails",
      (w) => {
        w.install = () => {
          mute(w);
          return result("Download failed", 1);
        };
        return {};
      },
      { ok: false, outcome: "unknown", mutation: "unknown" },
    ],
    [
      "comes back with that build put in place again",
      (w) => {
        mute(w);
        w.install = () => {
          w.answers.clear();
          w.add(NEW);
          return result();
        };
        return {};
      },
      { ok: true, outcome: "changed", mutation: "applied" },
    ],
    [
      "comes back with that build put in place before the installer fails",
      (w) => {
        mute(w);
        w.install = () => {
          w.answers.clear();
          w.add(NEW);
          return result("Download failed", 1);
        };
        return {};
      },
      { ok: false, outcome: "changed", mutation: "applied" },
    ],
    [
      "only comes back while the installer fails",
      (w) => {
        mute(w);
        w.install = () => {
          w.answers.clear();
          return result("Download failed", 1);
        };
        return {};
      },
      { ok: false, outcome: "unknown", mutation: "unknown" },
    ],
    [
      "only comes back while the installer adds nothing",
      (w) => {
        mute(w);
        w.install = () => {
          w.answers.clear();
          return result();
        };
        return {};
      },
      { ok: false, outcome: "unknown", mutation: "unknown" },
    ],
    // The build put in place is not the one that answers again.
    [
      "comes back for a later build that stays selected",
      (w) => {
        w.add(LATER);
        mute(w, LATER);
        w.install = () => {
          w.answers.clear();
          w.add(NEW);
          return result();
        };
        return {};
      },
      { ok: true, outcome: "unknown", mutation: "applied" },
    ],
  ])("settles an operation whose version answer %s", async (_name, arrange, settled) => {
    const w = world(NEW);
    expect(await update(w, arrange(w))).toMatchObject(settled);
  });

  const pinned = (path: string) => ({
    env: { CLAUDEXOR_CURSOR_BIN: path },
    names: ["CLAUDEXOR_CURSOR_BIN", path],
  });
  // Each returns what the reason must name.
  it.each<[string, (w: World) => { names: string[]; env?: NodeJS.ProcessEnv }]>([
    ["a pin whose file is missing", (w) => pinned(join(w.home, "absent", "cursor-agent.exe"))],
    [
      "a pinned copy",
      (w) => {
        const path = join(w.home, "pinned", "cursor-agent.exe");
        writeWindowsImage(path);
        return pinned(path);
      },
    ],
    [
      "another copy that is selected first",
      (w) => {
        const path = join(w.home, ".local", "bin", "cursor-agent.exe");
        writeWindowsImage(path);
        return { names: [path, w.launcher] };
      },
    ],
    [
      "two builds of the newest date",
      (w) => {
        const choices = [NEW, TWIN].map((build) => {
          w.add(build);
          return join(w.folder(build), "cursor-agent.cmd");
        });
        return { names: [w.launcher, "CLAUDEXOR_CURSOR_BIN", ...choices] };
      },
    ],
    [
      "an incomplete newest build",
      (w) => {
        w.add(NEW);
        rmSync(w.entry(NEW));
        return { names: [w.launcher, w.entry(NEW)] };
      },
    ],
    [
      "a link in place of the newest build",
      (w) => {
        symlinkSync(w.folder(OLD), w.folder(NEW), "junction");
        return { names: [w.launcher, w.folder(NEW)] };
      },
    ],
  ])("leaves %s alone, even with its effects accepted", async (_name, arrange) => {
    const w = world(OLD);
    const { names, env } = arrange(w);
    const sourceEnv = { ...w.options.sourceEnv, ...env };
    const { actions } = await inspectHarness("cursor", { ...w.options, sourceEnv });
    const { reason } = actions.update;
    tells(reason, ...names);
    const unavailable = { available: false, reason, commands: [] };
    expect([actions.install, actions.update]).toEqual([unavailable, unavailable]);
    expect(await update(w, { sourceEnv })).toMatchObject({
      ok: false,
      mutation: "none",
      problem: { code: "program_action_unavailable", message: reason },
    });
    expect([w.downloads, w.installs]).toEqual([[], []]);
  });

  // Each returns what the problem must name.
  it.each<[string, string, (w: World) => string[]]>([
    [
      "an ambiguous",
      NEW,
      (w) => {
        w.add(TWIN);
        return [w.launcher, NEW, TWIN];
      },
    ],
    [
      "a foreign",
      OLD,
      (w) => {
        const other = join(w.home, ".local", "bin", "cursor-agent.exe");
        w.add(NEW);
        writeWindowsImage(other);
        return [other, w.launcher];
      },
    ],
    [
      "an older",
      LATER,
      (w) => {
        w.remove(LATER);
        w.add(NEW);
        return [LATER, NEW];
      },
    ],
  ])("reports %s result instead of a finished update", async (_name, before, arrange) => {
    const w = world(before);
    let names: string[] = [];
    w.install = () => {
      names = arrange(w);
      return result();
    };
    const receipt = await update(w);
    expect(receipt).toMatchObject({
      ok: false,
      exitCode: 0,
      mutation: "applied",
      problem: { code: "program_verification_failed" },
    });
    tells(receipt.problem!.message, ...names);
  });

  it.each<[string, string[], string, string?]>([
    ["an install", [], NEW],
    ["an update of an older build", [OLD], NEW, NEW],
    ["an update of another build of that date", [TWIN], NEW, NEW],
    ["an update of the build it names", [NEW], NEW, NEW],
    ["an update of that build below a later one", [NEW, LATER], NEW, NEW],
    ["an update to an unnamed version", [OLD], "", OLD],
  ])("does not take %s that added nothing for finished", async (_name, builds, names, expected) => {
    const w = world(...builds);
    w.names = names;
    // A failed download ends the vendor's script without an error code, and so does an agent
    // that still runs from the copy an earlier reinstall set aside.
    const failed = "Invoke-WebRequest : The remote name could not be resolved";
    w.install = () => result(failed);
    const receipt = await update(w, { installOnly: !builds.length });
    expect(receipt).toMatchObject({
      ok: false,
      exitCode: 0,
      mutation: "unknown",
      progress: [failed],
      problem: { code: "program_verification_failed" },
    });
    if (expected) tells(receipt.problem!.message, w.folder(expected), "running cursor agent");
    expect(receipt.after).toEqual(receipt.before);
  });

  // Each returns what the run changes without putting a build in place.
  it.each<[string, string[], (w: World) => () => void]>([
    [
      "an earlier build in other capitals",
      [NEW.toUpperCase()],
      () => {
        disk.find = (path) => path.replace(NEW, NEW.toUpperCase());
        return () => {};
      },
    ],
    [
      "an earlier build that could not be read",
      [NEW, LATER],
      (w) => {
        disk.find = refuse(w.folder(NEW));
        return () => {
          disk.find = (path) => path;
        };
      },
    ],
    [
      "an earlier build behind a link to a missing folder",
      [LATER],
      (w) => {
        const target = join(w.home, "elsewhere");
        symlinkSync(target, w.folder(NEW), "junction");
        return () => {
          mkdirSync(target);
          writeFileSync(join(target, "index.js"), "never executed\n");
        };
      },
    ],
    [
      "an earlier build whose root command was gone",
      [NEW],
      (w) => {
        rmSync(w.launcher);
        return () => writeFileSync(w.launcher, "never executed\n");
      },
    ],
    // Below, a later build stays selected and answers for a new one that cannot start.
    ["a folder without its index.js", [LATER], (w) => () => mkdirSync(w.folder(NEW))],
    [
      "a folder whose index.js is no file",
      [LATER],
      (w) => () => {
        w.add(NEW);
        rmSync(w.entry(NEW));
        mkdirSync(w.entry(NEW));
      },
    ],
    [
      "a folder without its node.exe",
      [LATER],
      (w) => () => {
        w.add(NEW);
        rmSync(join(w.folder(NEW), "node.exe"));
      },
    ],
    [
      "a link to a build",
      [LATER],
      (w) => () => symlinkSync(w.folder(LATER), w.folder(NEW), "junction"),
    ],
  ])("does not take %s for a new build", async (_name, builds, hide) => {
    const w = world(...builds);
    const reveal = hide(w);
    w.install = () => {
      reveal();
      return result();
    };
    const receipt = await update(w);
    expect(receipt).toMatchObject({
      ok: false,
      exitCode: 0,
      problem: { code: "program_verification_failed" },
    });
    tells(receipt.problem!.message, w.folder(NEW));
  });

  it.each<[string, (w: World) => void]>([
    ["no builds folder", () => {}],
    ["an empty builds folder", (w) => mkdirSync(dirname(w.folder(NEW)))],
    ["only a staged build", (w) => mkdirSync(w.folder(`${NEW}.new`), { recursive: true })],
  ])("installs behind a launcher left with %s", async (_name, arrange) => {
    const w = world();
    mkdirSync(w.root, { recursive: true });
    writeFileSync(w.launcher, "never executed\n");
    arrange(w);
    const { actions } = await inspectHarness("cursor", w.options);
    expect(actions.install).toMatchObject({ available: true, reason: null });
    expect(await update(w, { installOnly: true })).toMatchObject({
      ok: true,
      outcome: "changed",
      before: { path: null },
      after: { path: w.entry(NEW), version: NEW },
    });
  });

  it("runs over a file in place of the builds, but not past builds it cannot list", async () => {
    const w = world();
    const builds = dirname(w.folder(NEW));
    mkdirSync(w.root, { recursive: true });
    writeFileSync(builds, "");
    w.install = () => result();
    expect(await update(w)).toMatchObject({ ok: false, mutation: "unknown" });
    expect(w.installs).toHaveLength(1);
    disk.find = refuse(builds);
    expect(await update(w)).toMatchObject({ ok: false, mutation: "none" });
    expect(w.installs).toHaveLength(1);
  });

  it("takes a build put in place of its own remains for a finished install", async () => {
    const w = world(NEW);
    for (const file of [w.launcher, w.entry(NEW)]) rmSync(file);
    expect(await update(w, { installOnly: true })).toMatchObject({
      ok: true,
      outcome: "changed",
      before: { path: null },
      after: { path: w.entry(NEW), version: NEW },
    });
  });

  it.each<[string, string[], string, string[]]>([
    ["a new build of an unnamed version", [OLD], "", [NEW]],
    ["the same build of an unnamed version", [NEW], "", [NEW]],
    ["the same build", [NEW], NEW, [NEW]],
    ["the same build below a later one", [NEW, LATER], NEW, [NEW]],
    ["that build in other capitals", [NEW, LATER], NEW.toUpperCase(), [NEW.toUpperCase()]],
    // To end Cursor's own switch to Grok, its installer starts the launcher that can do this.
    ["a new build and an activated later one", [OLD], NEW, [NEW, LATER]],
  ])("takes %s put in place for a finished update", async (_name, builds, names, added) => {
    const w = world(...builds);
    w.names = names;
    w.install = () => {
      for (const build of added) w.add(build);
      return result();
    };
    const before = builds.at(-1)!;
    const after = [before, ...added].sort().at(-1)!;
    expect(await update(w)).toMatchObject({
      ok: true,
      outcome: after === before ? "not_changed" : "changed",
      mutation: "applied",
      before: { path: w.entry(before), version: before },
      after: { path: w.entry(after), version: after },
    });
  });

  it("keeps the selected build and an open effect when the installer fails", async () => {
    const w = world(OLD);
    w.install = () => {
      // Staged with a later date and never promoted, so not a build to start.
      w.add(`${NEW}.new`);
      return result("Download failed", 1);
    };
    expect(await update(w)).toMatchObject({
      ok: false,
      exitCode: 1,
      outcome: "not_changed",
      mutation: "unknown",
      after: { path: w.entry(OLD), version: OLD },
      problem: { code: "vendor_command_failed", message: "Download failed" },
    });
  });

  it("selects the added build and passes on that a running agent keeps the old commands", async () => {
    const w = world(OLD);
    const busy = "A Cursor agent is still running, so agent keeps the previous version.";
    w.install = () => {
      w.add(NEW);
      return result(busy);
    };
    expect(await update(w)).toMatchObject({
      ok: true,
      after: { path: w.entry(NEW), version: NEW },
      progress: [busy],
    });
  });

  it("updates its own build that does not answer --version and says how each check ended", async () => {
    const w = world(OLD);
    const silent = result("synthetic output", 3);
    w.answers.set(w.entry(OLD), silent);
    const { actions } = await inspectHarness("cursor", w.options);
    expect(actions.update.available).toBe(true);
    tells(actions.install.reason, "use Update", "exit code 3");
    const limitations = [expect.stringContaining("exit code 3"), w.effects];
    expect(await update(w)).toMatchObject({
      ok: true,
      before: { path: w.entry(OLD), version: null },
      after: { path: w.entry(NEW), version: NEW },
      limitations,
    });
    w.answers.set(w.entry(NEW), silent);
    expect(await update(w)).toMatchObject({
      ok: false,
      after: { path: w.entry(NEW), version: null, versionOutput: null },
      problem: { code: "program_verification_failed" },
      limitations,
    });
  });
});

describe("consent to an installer's declared effects", () => {
  /** What each output stream gets. One not named in `terminals` leads to a file or a pipe. */
  function capture(...terminals: Array<"stdin" | "stdout" | "stderr">) {
    const seen = { stdout: "", stderr: "" };
    const stream = (name: keyof typeof seen) => ({
      isTTY: terminals.includes(name),
      write(chunk: string) {
        seen[name] += chunk;
        return true;
      },
    });
    const stdin = { isTTY: terminals.includes("stdin") } as typeof process.stdin;
    const stdout = stream("stdout") as unknown as typeof process.stdout;
    const stderr = stream("stderr") as unknown as typeof process.stderr;
    vi.spyOn(process, "stdin", "get").mockReturnValue(stdin);
    vi.spyOn(process, "stdout", "get").mockReturnValue(stdout);
    vi.spyOn(process, "stderr", "get").mockReturnValue(stderr);
    return seen;
  }
  const ask = (w: World) =>
    harnessMutationCommand(parseArgs(["harness", "update", "cursor"]), false, w.options);

  it.each([
    ["install", harnessInstallCommand, [] as string[]],
    ["update", harnessMutationCommand, [OLD]],
  ])("%s --yes gives it only with its own flag", async (verb, command, builds) => {
    const w = world(...builds);
    const run = (...flags: string[]) =>
      command(parseArgs(["harness", verb, "cursor", "--yes", ...flags]), true, w.options);
    const output = capture();
    expect(await run()).toBe(1);
    expect(JSON.parse(output.stdout)).toMatchObject({
      ok: false,
      mutation: "none",
      problem: { code: "installer_effects_not_accepted" },
    });
    expect([w.downloads, w.installs]).toEqual([[], []]);
    output.stdout = "";
    expect(await run("--accept-installer-effects")).toBe(0);
    expect(JSON.parse(output.stdout)).toMatchObject({
      ok: true,
      after: { version: NEW },
      limitations: [w.effects],
    });
  });

  it.each([
    ["y\n", 0, [OLD, NEW]],
    ["n\n", 1, ["declined"]],
  ])("comes from a person who read them before one question (%j)", async (reply, code, end) => {
    const w = world(OLD);
    terminal.reply = reply;
    const output = capture("stdin", "stdout", "stderr");
    expect(await ask(w)).toBe(code);
    const [before, after, ...again] = output.stdout.split("[y/N] ");
    expect(again).toEqual([]);
    // What changes besides the program, checked against the text itself: the declaration
    // supplies `w.effects` too, so comparing with that alone would accept a shortened warning.
    tells(
      before!.slice(before!.lastIndexOf("}\n")),
      "%LOCALAPPDATA%\\cursor-agent",
      "user PATH",
      "even if the download fails",
      "agent and cursor-agent commands",
      "Grok",
      "folder of the build",
      "older builds",
      "running Cursor agents",
    );
    tells(after, ...end);
    expect(after).not.toContain(w.effects);
    expect(w.installs).toHaveLength(code ? 0 : 1);
  });

  it("is asked for on the terminal when the receipt goes to a file, which keeps them", async () => {
    const w = world(OLD);
    terminal.reply = "y\n";
    const output = capture("stdin", "stderr");
    expect(await ask(w)).toBe(0);
    const [before, after] = output.stderr.split("[y/N] ");
    tells(before, w.effects);
    expect(after).toBe("");
    tells(output.stdout, w.effects, OLD, NEW);
    expect(output.stdout).not.toContain("[y/N]");
    expect(w.installs).toHaveLength(1);
  });

  it("is not taken where no terminal shows the question", async () => {
    const w = world(OLD);
    terminal.reply = "y\n";
    const output = capture("stdin");
    expect(await ask(w)).toBe(2);
    tells(output.stderr, "--yes");
    expect([w.downloads, w.installs]).toEqual([[], []]);
  });

  it("is not needed for a dry run, which prints them", async () => {
    const w = world(OLD);
    const output = capture();
    const args = parseArgs(["harness", "update", "cursor", "--dry-run"]);
    expect(await harnessMutationCommand(args, false, w.options)).toBe(0);
    tells(output.stdout, w.effects);
    expect(w.installs).toEqual([]);
  });
});
