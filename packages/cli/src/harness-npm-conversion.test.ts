import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  type PathLike,
  type RmOptions,
  type StatOptions,
} from "node:fs";
import { dirname, join } from "node:path";
import { ControlProblem, type SelectedHarnessProgram } from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runHarnessUpdate, type MaintenanceOptions } from "./harness-maintenance.js";
import {
  recoveryRefusalAdvice,
  renameRefusalProblem,
  type WindowsRenameRefusal,
} from "./harness-npm-conversion.js";
import {
  writeWindowsImage as image,
  writeNpmLauncher,
  executable,
  result,
  vendorFixture,
} from "./test-support/vendor-program-fixture.js";

type HideHandle = ReturnType<typeof import("@claudexor/core").hideProgramPaths>;

// The fixture counts calls at the filesystem boundary, not the number of times
// conversion enters a retry or a preflight. Uninjected file operations are real.
const faults = vi.hoisted(() => ({
  packageRoot: "",
  refusals: [] as string[],
  log: [] as string[],
  beforeStat: null as ((path: string, options?: StatOptions) => void) | null,
  afterRetire: null as (() => void) | null,
  // A synthetic outcome of the shared hide helper; null runs the real helper.
  hideOutcome: null as (() => HideHandle) | null,
}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: ((path: PathLike, options?: StatOptions) => {
      faults.beforeStat?.(String(path), options);
      return actual.lstatSync(path, options);
    }) as typeof actual.lstatSync,
    rmSync(path: PathLike, options?: RmOptions) {
      actual.rmSync(path, options);
      if (String(path) === `${faults.packageRoot}.claudexor-converted`) faults.afterRetire?.();
    },
    renameSync(from: PathLike, to: PathLike) {
      const root = faults.packageRoot;
      if (root && String(from) === root && String(to) === `${root}.claudexor-converted`) {
        const code = faults.refusals.shift();
        faults.log.push(code ? `rename refused ${code}` : "rename");
        if (code)
          throw Object.assign(
            new Error(`${code}: synthetic refusal, rename '${root}' -> '${to}'`),
            {
              code,
              syscall: "rename",
              path: root,
              dest: String(to),
            },
          );
      }
      actual.renameSync(from, to);
    },
  };
});
vi.mock("@claudexor/core", async (original) => {
  const actual = await original<typeof import("@claudexor/core")>();
  const hideProgramPaths: typeof actual.hideProgramPaths = (...args) =>
    faults.hideOutcome?.() ?? actual.hideProgramPaths(...args);
  return { ...actual, hideProgramPaths };
});

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(faults, {
    packageRoot: "",
    refusals: [],
    log: [],
    beforeStat: null,
    afterRetire: null,
    hideOutcome: null,
  });
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

/** The whole retry window, spelled out here so that a changed constant fails. */
const WINDOW_MS = 15_000;

/** A clock only the retry pauses move. `duringWait` runs once, in the first
 * pause that reaches `from` milliseconds after the refusal. */
function virtualTime(duringWait?: (advance: (ms: number) => void) => void, from = 0) {
  let now = 0;
  const advance = (ms: number) => {
    now += ms;
  };
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const wait = vi.spyOn(Atomics, "wait").mockImplementation((...args: unknown[]) => {
    faults.log.push("wait");
    advance(args[3] as number);
    if (now < from) return "timed-out";
    const during = duringWait;
    duringWait = undefined;
    during?.(advance);
    return "timed-out";
  });
  return { wait, elapsed: () => now };
}

/** Exercise the real maintenance receipt; the installer and version probes are scripted. */
function conversionFixture(platform: "win32" | "darwin" = "win32", installerExit = 0) {
  const w = vendorFixture();
  // The old copy's answer; afterRefusal, when set, is its answer once a hide was refused.
  const versions = {
    old: "1.0.0",
    afterInstaller: "1.0.0",
    afterRefusal: undefined as string | undefined,
    // The vendor copy's answer, which its own exact-version command changes.
    replacement: "2.0.0",
  };
  w.program.versionScheme = "semver";
  roots.push(w.home);
  const windows = platform === "win32";
  const prefix = join(w.home, ".claudexor/node");
  const pkg = join(prefix, windows ? "node_modules" : "lib/node_modules", "@fixture/harness");
  const bin = `bin/fixture-harness${windows ? ".exe" : ""}`;
  const entry = join(pkg, bin);
  const launcher = join(prefix, windows ? "fixture-harness.cmd" : "bin/fixture-harness");
  const installed = windows ? `${w.installed}.exe` : w.installed;
  (windows ? image : executable)(entry);
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: "@fixture/harness", version: "1.0.0", bin: { "fixture-harness": bin } }),
  );
  if (windows) {
    writeNpmLauncher(launcher);
    w.program.platforms.win32 = {
      ...w.program.platforms.darwin!,
      install: { kind: "exec", command: "fixture-installer.exe", args: [] },
    };
    image(join(w.home, "tools/fixture-installer.exe"));
    w.options.sourceEnv!.PATH = join(w.home, "tools");
  } else {
    mkdirSync(dirname(launcher), { recursive: true });
    symlinkSync(entry, launcher);
  }
  w.options.platform = platform;
  w.options.spawn = ((bin: string, args: readonly string[] = []) => {
    if (args[0] === "--version") {
      const old = bin === entry || bin === launcher;
      faults.log.push(old ? "probe old" : "probe new");
      const refused = faults.log.some((event) => event.startsWith("rename refused"));
      const ordinary =
        refused && versions.afterRefusal !== undefined
          ? versions.afterRefusal
          : faults.log.includes("install")
            ? versions.afterInstaller
            : versions.old;
      return result(old ? ordinary : versions.replacement);
    }
    if (args[0] === "query") {
      faults.log.push("probe registry");
      return result("", 1);
    }
    if (args[0] === "update") {
      // The vendor copy's exact-version command, `update --version <version>`.
      faults.log.push("exact");
      versions.replacement = args.at(-1)!;
      return result(`Updated to ${versions.replacement}`);
    }
    faults.log.push("install");
    if (windows) image(installed);
    else executable(installed, "2.0.0");
    return result("Installed vendor copy", installerExit);
  }) as typeof spawnSync;
  faults.packageRoot = pkg;
  return {
    home: w.home,
    pkg,
    entry,
    launcher,
    installed,
    versions,
    hidden: `${pkg}.claudexor-converted`,
    update: (version?: string, extra: Partial<MaintenanceOptions> = {}) =>
      runHarnessUpdate(w.program.id, version, { ...w.options, ...extra }),
  };
}

const renames = () => faults.log.filter((entry) => entry.startsWith("rename"));
const retryLines = (limitations: string[]) =>
  limitations.filter((entry) => entry.startsWith("Windows npm conversion:"));
function expectRetryReceipt(limitations: string[], code: string, ms: number) {
  expect(retryLines(limitations)).toEqual([
    `Windows npm conversion: first rename error ${code}; ${renames().length} attempts; elapsed ${ms} ms.`,
  ]);
}
function expectNoRetrySpawns() {
  const first = faults.log.findIndex((event) => event.startsWith("rename refused"));
  const last = faults.log.findLastIndex((event) => event === "wait" || event.startsWith("rename"));
  const spawned = faults.log.slice(first + 1, last).some((event) => /^(probe|install)/.test(event));
  expect(spawned).toBe(false);
  expect(faults.log.filter((event) => event === "install")).toHaveLength(1);
}

function expectOldCopy(copy: ReturnType<typeof conversionFixture>) {
  expect(existsSync(join(copy.pkg, "package.json"))).toBe(true);
  expect(existsSync(copy.hidden)).toBe(false);
  expect(existsSync(copy.launcher)).toBe(true);
}

describe("Windows npm conversion hide refusals", () => {
  it("refuses a replacement older than the just observed npm selection without another probe", async () => {
    const copy = conversionFixture();
    copy.versions.afterInstaller = "3.0.0";
    const receipt = await copy.update();
    expect(receipt).toMatchObject({
      ok: false,
      before: { version: "1.0.0" },
      outcome: "changed",
      mutation: "applied",
      problem: {
        code: "conversion_older_program",
        message: expect.stringContaining(
          `With the old npm launcher masked, ${copy.installed} version 2.0.0 is found first and is older than the selected 3.0.0`,
        ),
      },
      after: { path: copy.entry, version: "3.0.0" },
    });
    expect(renames()).toEqual([]);
    expect(faults.log.filter((event) => event === "install")).toHaveLength(1);
    // Initial, ordinary-before-hide and existing final observations, no new ask.
    expect(faults.log.filter((event) => event === "probe old")).toHaveLength(3);
    expectOldCopy(copy);
  });

  it.each([
    { state: "reoccupied", installerExit: 0 },
    { state: "reoccupied", installerExit: 17 },
    { state: "unreadable", installerExit: 17 },
  ])(
    "preserves the launcher when the normal path is $state after retirement (installer exit $installerExit)",
    async ({ state, installerExit }) => {
      const copy = conversionFixture("win32", installerExit);
      const script = readFileSync(copy.launcher);
      const bin = readFileSync(copy.entry);
      const manifestPath = join(copy.pkg, "package.json");
      const manifest = readFileSync(manifestPath, "utf8").replace("1.0.0", "3.0.0");
      faults.afterRetire = () => {
        if (state === "reoccupied") {
          mkdirSync(dirname(copy.entry), { recursive: true });
          writeFileSync(copy.entry, bin);
          writeFileSync(manifestPath, manifest);
          copy.versions.afterInstaller = "3.0.0";
        } else {
          faults.beforeStat = (path) => {
            if (path === copy.pkg)
              throw Object.assign(new Error("package path stat refused"), { code: "EACCES" });
          };
        }
      };
      const receipt = await copy.update();
      expect(readFileSync(copy.launcher)).toEqual(script);
      expect(existsSync(copy.hidden)).toBe(false);
      expect(receipt.limitations.join(" ")).toContain(
        state === "reoccupied" ? "the npm package path is occupied" : "package path stat refused",
      );
      if (state === "reoccupied") {
        expect(readFileSync(manifestPath, "utf8")).toBe(manifest);
        expect(receipt).toMatchObject({
          ok: false,
          after: { path: copy.entry, version: "3.0.0" },
          problem: {
            code: installerExit ? "vendor_command_failed" : "conversion_verification_failed",
          },
        });
        const reason = installerExit ? receipt.limitations.join(" ") : receipt.problem?.message;
        expect(reason).toContain("differs from the verified replacement");
        expect(receipt.limitations.join(" ")).not.toContain("but conversion completed");
      } else {
        expect(receipt).toMatchObject({
          ok: true,
          after: { path: copy.installed, version: "2.0.0" },
        });
      }
    },
  );

  it.each([null, "EPERM", "EACCES", "EBUSY"])(
    "finishes an ordinary hide or retries only the refused rename (%s)",
    async (code) => {
      const copy = conversionFixture();
      if (code) faults.refusals = [code, "EBUSY"];
      const time = virtualTime();
      const receipt = await copy.update();
      expect(receipt).toMatchObject({
        ok: true,
        problem: null,
        after: { path: copy.installed, version: "2.0.0" },
      });
      if (code) {
        expect(renames()).toEqual([`rename refused ${code}`, "rename refused EBUSY", "rename"]);
        expect(time.elapsed()).toBeGreaterThan(0);
        expectRetryReceipt(receipt.limitations, code, time.elapsed());
        expectNoRetrySpawns();
      } else {
        expect(renames()).toEqual(["rename"]);
        expect(time.wait).not.toHaveBeenCalled();
        expect(retryLines(receipt.limitations)).toEqual([]);
      }
      // The replacement must answer again after hiding the old copy.
      expect(faults.log[faults.log.indexOf("rename") + 1]).toBe("probe new");
      for (const path of [copy.pkg, copy.hidden, copy.launcher])
        expect(existsSync(path)).toBe(false);
    },
  );

  // Retries start 50, 150, 350 and 750 ms after the first refusal, then every 400 ms.
  it.each([
    { refusals: 8, ms: 2_350 },
    { refusals: 39, ms: 14_750 },
  ])(
    "converts in the same Update once Windows allows the move after $ms ms",
    async ({ refusals, ms }) => {
      const copy = conversionFixture();
      faults.refusals = Array<string>(refusals).fill("EPERM");
      const time = virtualTime();
      const receipt = await copy.update();
      expect(receipt).toMatchObject({
        ok: true,
        problem: null,
        after: { path: copy.installed, version: "2.0.0" },
      });
      expect(renames()).toHaveLength(refusals + 1);
      expect(time.elapsed()).toBe(ms);
      expectRetryReceipt(receipt.limitations, "EPERM", ms);
      expectNoRetrySpawns();
      for (const path of [copy.pkg, copy.hidden, copy.launcher])
        expect(existsSync(path)).toBe(false);
    },
  );

  it("stops at a package changed 10 s into the wait and keeps the new bytes", async () => {
    const copy = conversionFixture();
    const manifest = join(copy.pkg, "package.json");
    const updated = readFileSync(manifest, "utf8").replace("1.0.0", "3.0.0");
    faults.refusals = Array<string>(64).fill("EPERM");
    const time = virtualTime(() => writeFileSync(manifest, updated), 10_000);
    const receipt = await copy.update();
    expect(receipt).toMatchObject({
      ok: false,
      problem: {
        code: "conversion_source_changed",
        message: expect.stringContaining("the npm package manifest changed"),
        requiredActions: [],
      },
      after: { path: copy.entry, version: "1.0.0" },
    });
    // The first pause to reach 10 s ends at 10,350 ms; no other follows it.
    expect(time.elapsed()).toBe(10_350);
    expectRetryReceipt(receipt.limitations, "EPERM", 10_350);
    expectNoRetrySpawns();
    expectOldCopy(copy);
    expect(readFileSync(manifest, "utf8")).toBe(updated);
  });

  it("reports the first persistent refusal at the 15 s deadline and keeps the old copy", async () => {
    const copy = conversionFixture();
    faults.refusals = ["EPERM", ...Array<string>(64).fill("EACCES")];
    const time = virtualTime();
    const receipt = await copy.update();
    const attempts = renames().length;
    expect(receipt).toMatchObject({
      ok: false,
      exitCode: 0,
      problem: { code: "EPERM", requiredActions: ["retry_update"] },
      after: { path: copy.entry, realPath: copy.entry, version: "1.0.0" },
    });
    // The failed move, not the installer, is the problem; its first error stays exact.
    expect(receipt.problem?.context).toEqual({
      windowsRenameRefusal: { path: copy.pkg, dest: copy.hidden, attempts, elapsedMs: WINDOW_MS },
    });
    expect(receipt.problem?.message).toBe(
      `Npm conversion could not move the old npm package aside: EPERM: synthetic refusal, rename '${copy.pkg}' -> '${copy.hidden}'. Windows refused all ${attempts} attempts within ${WINDOW_MS} ms, so conversion removed nothing. The npm copy at ${copy.entry} (real path ${copy.entry}) is still selected and reports 1.0.0, as it did just before the move. Its folder may still be in use: Windows can refuse to move a folder while a program has a file in it open. Run the same Update again when nothing is using it.`,
    );
    // The last one started at 14,750 ms; none starts at the deadline itself.
    expect(attempts).toBe(40);
    expect(time.elapsed()).toBe(WINDOW_MS);
    expectRetryReceipt(receipt.limitations, "EPERM", WINDOW_MS);
    expectNoRetrySpawns();
    expectOldCopy(copy);
  });

  it.each([
    { version: undefined, retry: "Run the same Update again" },
    { version: "2.0.0", retry: "Request 2.0.0 again" },
  ])(
    "keeps an exhausted refusal as the problem beside a failed installer ($retry)",
    async ({ version, retry }) => {
      const copy = conversionFixture("win32", 17);
      faults.refusals = Array<string>(64).fill("EBUSY");
      virtualTime();
      const receipt = await copy.update(version);
      expect(receipt).toMatchObject({
        ok: false,
        exitCode: 17,
        target: version ? { kind: "version", version } : { kind: "latest", version: null },
        problem: {
          code: "EBUSY",
          requiredActions: ["retry_update"],
          context: { windowsRenameRefusal: { path: copy.pkg, dest: copy.hidden } },
        },
        after: { path: copy.entry, version: "1.0.0" },
      });
      expect(receipt.problem?.message).toMatch(
        /^Npm conversion could not move the old npm package aside: EBUSY: synthetic refusal, rename /,
      );
      expect(receipt.problem?.message.endsWith(`${retry} when nothing is using it.`)).toBe(true);
      // The installer's exit stays recorded as its own fact, apart from the move.
      expect(receipt.limitations).toContain("The installer exited 17: Installed vendor copy");
      expect(receipt.problem?.message).not.toContain("exited 17");
      expect(receipt.limitations.join(" ")).not.toContain("npm copy conversion failed");
      expectNoRetrySpawns();
      expectOldCopy(copy);
    },
  );

  it("keeps both commands' outcomes when the exact version follows a failed installer", async () => {
    const copy = conversionFixture("win32", 17);
    faults.refusals = Array<string>(64).fill("EBUSY");
    virtualTime();
    const receipt = await copy.update("2.1.0");
    const attempts = renames().length;
    // exitCode is the last command's: the exact version succeeded after the failed installer.
    expect(receipt).toMatchObject({
      ok: false,
      exitCode: 0,
      target: { kind: "version", version: "2.1.0" },
      problem: {
        code: "EBUSY",
        requiredActions: ["retry_update"],
        context: {
          windowsRenameRefusal: {
            path: copy.pkg,
            dest: copy.hidden,
            attempts,
            elapsedMs: WINDOW_MS,
          },
        },
      },
      after: { path: copy.entry, version: "1.0.0" },
    });
    expect(receipt.commands.map((command) => command.args)).toEqual([
      [],
      ["update", "--version", "2.1.0"],
    ]);
    expect(receipt.problem?.message).toBe(
      `Npm conversion could not move the old npm package aside: EBUSY: synthetic refusal, rename '${copy.pkg}' -> '${copy.hidden}'. Windows refused all ${attempts} attempts within ${WINDOW_MS} ms, so conversion removed nothing. The npm copy at ${copy.entry} (real path ${copy.entry}) is still selected and reports 1.0.0, as it did just before the move. Its folder may still be in use: Windows can refuse to move a folder while a program has a file in it open. Request 2.1.0 again when nothing is using it.`,
    );
    // The installer's exit stays in the limitations, once as the exit and once beside the move.
    expect(receipt.limitations).toContain("Vendor installer exit status: 17.");
    expect(receipt.limitations).toContain("The installer exited 17: Installed vendor copy");
    expect(receipt.limitations.join(" ")).not.toContain("npm copy conversion failed");
    // One installer call and one exact-version command; nothing repeats either.
    expect(faults.log.filter((event) => event === "exact")).toHaveLength(1);
    expectRetryReceipt(receipt.limitations, "EBUSY", WINDOW_MS);
    expectNoRetrySpawns();
    expectOldCopy(copy);
  });

  it.each([
    {
      answer: "",
      facts: "is still selected but did not answer --version.",
    },
    {
      answer: "1.1.0",
      facts: "is still selected but now reports 1.1.0; just before the move it reported 1.0.0.",
    },
  ])(
    "offers no repeat when the old copy's final answer is '$answer'",
    async ({ answer, facts }) => {
      const copy = conversionFixture();
      copy.versions.afterRefusal = answer;
      faults.refusals = Array<string>(64).fill("EPERM");
      virtualTime();
      const receipt = await copy.update();
      expect(receipt).toMatchObject({
        ok: false,
        problem: { code: "EPERM", requiredActions: [] },
        after: { path: copy.entry, realPath: copy.entry, version: answer || null },
      });
      expect(receipt.problem?.message).toBe(
        `Npm conversion could not move the old npm package aside: EPERM: synthetic refusal, rename '${copy.pkg}' -> '${copy.hidden}'. Windows refused all ${renames().length} attempts within ${WINDOW_MS} ms, so conversion removed nothing. The npm copy at ${copy.entry} (real path ${copy.entry}) ${facts}`,
      );
      expectRetryReceipt(receipt.limitations, "EPERM", WINDOW_MS);
      expectOldCopy(copy);
    },
  );

  it("advises after an interrupted conversion's recovery is refused for the whole window", async () => {
    const copy = conversionFixture();
    // The killed conversion left the package at its sibling beside a working vendor copy.
    cpSync(copy.pkg, copy.hidden, { recursive: true });
    rmSync(copy.pkg, { recursive: true });
    image(copy.installed);
    faults.refusals = Array<string>(64).fill("EPERM");
    virtualTime();
    const receipt = await copy.update(undefined, { installOnly: true });
    expect(receipt).toMatchObject({
      ok: true,
      problem: null,
      after: { path: copy.entry, version: "1.0.0" },
    });
    expect(receipt.limitations).toContain(
      `Npm conversion recovery could not move ${copy.pkg} aside: Windows refused all ${renames().length} attempts within ${WINDOW_MS} ms, so conversion removed nothing. The npm copy at ${copy.entry} (real path ${copy.entry}) is still selected and reports 1.0.0, as it did just before the move. Its folder may still be in use: Windows can refuse to move a folder while a program has a file in it open. Run Update when nothing is using it.`,
    );
    // The recovery's own first error stays recorded before the advice.
    expect(receipt.limitations).toContainEqual(
      expect.stringMatching(/^Npm conversion recovery at .*: EPERM: synthetic refusal, rename /),
    );
    expect(faults.log).not.toContain("install");
    expectOldCopy(copy);
  });

  it("gives no recovery advice when the restored copy no longer answers", async () => {
    const copy = conversionFixture();
    cpSync(copy.pkg, copy.hidden, { recursive: true });
    rmSync(copy.pkg, { recursive: true });
    image(copy.installed);
    copy.versions.afterRefusal = "";
    faults.refusals = Array<string>(64).fill("EPERM");
    virtualTime();
    const receipt = await copy.update(undefined, { installOnly: true });
    expect(receipt).toMatchObject({
      ok: false,
      problem: { code: "program_verification_failed" },
      after: { path: copy.entry, version: null },
    });
    expect(receipt.limitations.join(" ")).not.toContain("Npm conversion recovery could not move");
    expect(receipt.limitations).toContainEqual(
      expect.stringMatching(/^Npm conversion recovery at .*: EPERM: synthetic refusal, rename /),
    );
    expectOldCopy(copy);
  });

  it.each([false, true])(
    "settles Install of a restored copy that does not answer and frees the lock (selection gone: %s)",
    async (gone) => {
      const copy = conversionFixture();
      // A killed conversion left the package at its sibling and no vendor copy: nothing is
      // selected until recovery restores the package, which then does not answer.
      cpSync(copy.pkg, copy.hidden, { recursive: true });
      rmSync(copy.pkg, { recursive: true });
      copy.versions.old = "";
      const receipt = await copy.update(undefined, {
        installOnly: true,
        lock: true,
        credentialProfiles: [],
        // Stands in for a removal after Install chose to verify the selection, before settlement.
        planProfileProgramCleanup: () => {
          if (gone) for (const path of [copy.pkg, copy.launcher]) rmSync(path, { recursive: true });
          return { paths: [], limitations: [], execute: () => ({ removed: [], limitations: [] }) };
        },
      });
      expect(receipt).toMatchObject({
        ok: false,
        phase: "settled",
        before: { path: null },
        after: { path: gone ? null : copy.entry, version: null },
        problem: {
          code: "program_verification_failed",
          message: gone
            ? "The selected program did not answer --version after maintenance and profile cleanup."
            : "The selected program cannot answer --version; repair it or use Update before installing.",
        },
        commands: [],
        exitCode: null,
      });
      // Restored, never replaced: no installer ran and no vendor copy appeared.
      expect(faults.log).not.toContain("install");
      expect(existsSync(copy.installed)).toBe(false);
      if (!gone) expectOldCopy(copy);
      expect(existsSync(join(copy.home, ".claudexor/harness-install.lock"))).toBe(false);
    },
  );

  it.each(["wake", "launcher proof", "sibling check"] as const)(
    "does not start a retry when the deadline passes during the %s",
    async (where) => {
      const copy = conversionFixture();
      faults.refusals = ["EPERM"];
      let lateRead = false;
      const time = virtualTime((advance) => {
        if (where === "wake") advance(WINDOW_MS + 1);
        faults.beforeStat = (path, options) => {
          const hit =
            where === "wake"
              ? path === copy.pkg && options?.bigint
              : path === (where === "launcher proof" ? copy.launcher : copy.hidden);
          if (!hit) return;
          lateRead = true;
          if (where !== "wake") advance(WINDOW_MS + 1);
          faults.beforeStat = null;
        };
      });
      const receipt = await copy.update();
      expect(receipt).toMatchObject({
        ok: false,
        problem: { code: "EPERM", requiredActions: ["retry_update"] },
      });
      expect(lateRead).toBe(where !== "wake");
      expect(renames()).toEqual(["rename refused EPERM"]);
      expect(time.wait).toHaveBeenCalledOnce();
      expect(time.elapsed()).toBeGreaterThan(WINDOW_MS);
      expectRetryReceipt(receipt.limitations, "EPERM", time.elapsed());
      expectOldCopy(copy);
    },
  );

  it.each([
    { refusals: ["EXDEV"], code: "EXDEV" },
    { refusals: ["EPERM", "ENOENT"], code: "ENOENT" },
  ])("reports another rename error as itself ($code)", async ({ refusals, code }) => {
    const copy = conversionFixture();
    faults.refusals = [...refusals];
    const time = virtualTime();
    const receipt = await copy.update();
    expect(receipt).toMatchObject({
      ok: false,
      problem: { code },
      after: { path: copy.entry, version: "1.0.0" },
    });
    // Only a refusal that outlasted the window is typed for a repeated Update.
    expect([receipt.problem?.requiredActions, receipt.problem?.context]).toEqual([[], {}]);
    expect(renames()).toEqual(refusals.map((refusal) => `rename refused ${refusal}`));
    if (refusals.length === 1) {
      expect(time.wait).not.toHaveBeenCalled();
      expect(retryLines(receipt.limitations)).toEqual([]);
    } else expectRetryReceipt(receipt.limitations, "EPERM", time.elapsed());
    expectOldCopy(copy);
  });

  it.each([false, true])(
    "does not retry an EACCES checking the sibling (after rename: %s)",
    async (afterRename) => {
      const copy = conversionFixture();
      if (afterRename) faults.refusals = ["EPERM"];
      faults.beforeStat = (path) => {
        const ready = afterRename ? faults.log.includes("wait") : faults.log.includes("install");
        if (path === copy.hidden && ready)
          throw Object.assign(new Error("Fixture sibling stat failed"), {
            code: "EACCES",
            syscall: "lstat",
          });
      };
      const time = virtualTime();
      const receipt = await copy.update();
      expect(receipt).toMatchObject({ ok: false, problem: { code: "EACCES" } });
      expect(renames()).toEqual(afterRename ? ["rename refused EPERM"] : []);
      expect(time.wait).toHaveBeenCalledTimes(afterRename ? 1 : 0);
      if (afterRename) expectRetryReceipt(receipt.limitations, "EPERM", time.elapsed());
      else expect(retryLines(receipt.limitations)).toEqual([]);
      expectOldCopy(copy);
    },
  );

  it.skipIf(process.platform === "win32")("does not retry a POSIX copy's EPERM", async () => {
    const copy = conversionFixture("darwin");
    faults.refusals = ["EPERM"];
    const time = virtualTime();
    const receipt = await copy.update();
    expect(receipt).toMatchObject({ ok: false, problem: { code: "EPERM" } });
    expect(renames()).toEqual(["rename refused EPERM"]);
    expect(time.wait).not.toHaveBeenCalled();
    expect(retryLines(receipt.limitations)).toEqual([]);
    expectOldCopy(copy);
  });

  it.each([
    "replaced directory",
    "linked directory",
    "changed launcher",
    "changed relation",
    "removed replacement",
    "occupied sibling",
    "existing hidden copy without source",
  ] as const)("preserves paths and counts one rename with a %s", async (change) => {
    const copy = conversionFixture();
    const moved = `${copy.pkg}.moved`;
    const changeDirectory = change === "replaced directory" || change === "linked directory";
    const siblingExists =
      change === "occupied sibling" || change === "existing hidden copy without source";
    const occupySibling = () => {
      mkdirSync(copy.hidden);
      writeFileSync(join(copy.hidden, "occupant"), "kept");
    };
    faults.refusals = ["EPERM"];
    const time = virtualTime(() => {
      if (changeDirectory) {
        renameSync(copy.pkg, moved);
        // A Windows junction needs neither Developer Mode nor symlink privilege.
        if (change === "linked directory") symlinkSync(moved, copy.pkg, "junction");
        else cpSync(moved, copy.pkg, { recursive: true });
      }
      if (change === "changed launcher") {
        const touched = new Date("2000-01-01T00:00:00Z");
        utimesSync(copy.launcher, touched, touched);
      }
      if (change === "changed relation") {
        const manifest = join(copy.pkg, "package.json");
        const before = JSON.parse(readFileSync(manifest, "utf8"));
        writeFileSync(manifest, JSON.stringify({ ...before, name: "@fixture/other" }));
      }
      if (change === "removed replacement") rmSync(copy.installed);
      if (change === "occupied sibling") occupySibling();
      if (change === "existing hidden copy without source") {
        // The shared helper normally recognizes an interrupted hide. A retry
        // after a failed forward rename must not adopt this newly occupied path.
        faults.beforeStat = (path) => {
          if (path !== copy.hidden) return;
          faults.beforeStat = null;
          renameSync(copy.pkg, moved);
          occupySibling();
        };
      }
    });
    const receipt = await copy.update();
    expect(receipt).toMatchObject({
      ok: false,
      problem: {
        code: change === "occupied sibling" ? "maintenance_failed" : "conversion_source_changed",
      },
    });
    expect(receipt.problem?.requiredActions).toEqual([]);
    expect(renames()).toEqual(["rename refused EPERM"]);
    expect(time.wait).toHaveBeenCalledOnce();
    expectRetryReceipt(receipt.limitations, "EPERM", time.elapsed());
    if (siblingExists) expect(readFileSync(join(copy.hidden, "occupant"), "utf8")).toBe("kept");
    else expect(existsSync(copy.hidden)).toBe(false);
    if (changeDirectory || change === "existing hidden copy without source")
      expect(existsSync(join(moved, "package.json"))).toBe(true);
    if (change !== "existing hidden copy without source")
      expect(lstatSync(copy.pkg).isSymbolicLink()).toBe(change === "linked directory");
    expect(existsSync(copy.launcher)).toBe(true);
  });

  it.each([
    { file: "manifest", afterProof: false },
    { file: "bin", afterProof: false },
    { file: "manifest", afterProof: true },
    { file: "bin", afterProof: true },
  ])(
    "preserves an updated $file at the same path (after proof: $afterProof)",
    async ({ file, afterProof }) => {
      const copy = conversionFixture();
      const path = file === "manifest" ? join(copy.pkg, "package.json") : copy.entry;
      const original = readFileSync(path);
      const updated = Buffer.from(original);
      if (file === "manifest") updated.write("1.1.0", original.indexOf("1.0.0"));
      else updated[updated.length - 1] = 1; // Keep the executable header and length.
      const updateFile = () => {
        writeFileSync(path, updated);
        if (file === "bin") {
          const touched = new Date("2000-01-01T00:00:00Z");
          utimesSync(path, touched, touched);
        }
      };
      faults.refusals = ["EPERM"];
      const time = virtualTime(() => {
        if (!afterProof) updateFile();
        else {
          // The sibling check runs after the retry's reproof but before its rename.
          faults.beforeStat = (path) => {
            if (path !== copy.hidden) return;
            faults.beforeStat = null;
            updateFile();
          };
        }
      });
      const receipt = await copy.update();
      expect(receipt).toMatchObject({
        ok: false,
        problem: {
          code: "conversion_source_changed",
          message:
            file === "manifest"
              ? expect.stringContaining("manifest changed")
              : expect.stringContaining("fixture-harness.exe changed"),
        },
        after: { path: copy.entry, version: "1.0.0" },
      });
      expect(renames()).toEqual(
        afterProof ? ["rename refused EPERM", "rename"] : ["rename refused EPERM"],
      );
      expectRetryReceipt(receipt.limitations, "EPERM", time.elapsed());
      expectNoRetrySpawns();
      expectOldCopy(copy);
      expect(readFileSync(path)).toEqual(updated);
    },
  );

  it("restores the package when a proven entry cannot be read after the hide", async () => {
    const copy = conversionFixture();
    faults.beforeStat = (path) => {
      if (path === join(copy.hidden, "bin/fixture-harness.exe"))
        throw Object.assign(new Error("Fixture hidden entry stat failed"), { code: "EACCES" });
    };
    const receipt = await copy.update();
    expect(receipt).toMatchObject({
      ok: false,
      problem: {
        code: "conversion_source_changed",
        message: expect.stringContaining("could not be reverified"),
      },
      after: { path: copy.entry, version: "1.0.0" },
    });
    expect(renames()).toEqual(["rename"]);
    expectOldCopy(copy);
  });

  it("keeps the launcher and both packages if npm reoccupies the old path after hide", async () => {
    const copy = conversionFixture();
    const manifest = readFileSync(join(copy.pkg, "package.json"));
    const launcher = readFileSync(copy.launcher);
    const binary = readFileSync(copy.entry);
    faults.refusals = ["EPERM"];
    virtualTime(() => {
      faults.beforeStat = (path) => {
        if (path !== join(copy.hidden, "bin/fixture-harness.exe")) return;
        faults.beforeStat = null;
        // An npm update has recreated the package root but not its launcher yet.
        mkdirSync(copy.pkg);
        writeFileSync(join(copy.pkg, "package.json"), "new package");
      };
    });
    const receipt = await copy.update();
    expect(receipt).toMatchObject({
      ok: false,
      problem: {
        code: "conversion_source_changed",
        message: expect.stringContaining("was reoccupied before pruning"),
      },
    });
    expect(renames()).toEqual(["rename refused EPERM", "rename"]);
    expect(readFileSync(join(copy.pkg, "package.json"), "utf8")).toBe("new package");
    expect(readFileSync(join(copy.hidden, "package.json"))).toEqual(manifest);
    expect(readFileSync(join(copy.hidden, "bin/fixture-harness.exe"))).toEqual(binary);
    expect(readFileSync(copy.launcher)).toEqual(launcher);
  });
});

describe("npm conversion hide ownership", () => {
  const platforms: Array<"win32" | "darwin"> =
    process.platform === "win32" ? ["win32"] : ["win32", "darwin"];

  it.each(platforms)(
    "keeps the old copy and neither restores nor prunes a hide it did not perform (%s)",
    async (platform) => {
      const copy = conversionFixture(platform);
      // An ordinary helper outcome: the hide is reported as already in place, so
      // the forward-rename hook never runs. Nothing here moves any bytes.
      const restore = vi.fn();
      const retire = vi.fn(() => ({ removed: [], limitations: [] }));
      faults.hideOutcome = () => ({ restore, retire });
      const time = virtualTime();
      const receipt = await copy.update();
      expect(receipt).toMatchObject({
        ok: false,
        problem: {
          code: "conversion_source_changed",
          message: expect.stringContaining("did not hide it"),
        },
        after: { version: "1.0.0" },
      });
      expect(restore).not.toHaveBeenCalled();
      expect(retire).not.toHaveBeenCalled();
      expect(renames()).toEqual([]);
      expect(time.wait).not.toHaveBeenCalled();
      expect(retryLines(receipt.limitations)).toEqual([]);
      expect(faults.log.filter((event) => event === "install")).toHaveLength(1);
      expectOldCopy(copy);
    },
  );
});

describe("Windows rename refusal guidance", () => {
  const root = "/prefix/node_modules/@fixture/harness";
  const entry = `${root}/bin/fixture-harness.exe`;
  const vendor = "/home/.vendor/bin/fixture-harness.exe";
  const refusal: WindowsRenameRefusal = {
    path: root,
    dest: `${root}.claudexor-converted`,
    attempts: 9,
    elapsedMs: 2_000,
    npmEntry: { path: entry, realPath: entry, version: "1.0.0" },
  };
  const first = ControlProblem.parse({
    code: "EPERM",
    message: `EPERM: operation not permitted, rename '${root}' -> '${root}.claudexor-converted'`,
    retryable: true,
  });
  const selected = (change: Partial<SelectedHarnessProgram> = {}): SelectedHarnessProgram => ({
    path: entry,
    realPath: entry,
    version: "1.0.0",
    versionOutput: "1.0.0",
    overrideEnv: null,
    overrideValue: null,
    ...change,
  });
  const window = "Windows refused all 9 attempts within 2000 ms, so conversion removed nothing.";
  const answering = `The npm copy at ${entry} (real path ${entry}) is still selected and reports 1.0.0, as it did just before the move. Its folder may still be in use: Windows can refuse to move a folder while a program has a file in it open.`;

  it.each([null, "1.0.1"])(
    "offers a typed repeat only for the still answering copy (%s)",
    (version) => {
      const retry = version ? `Request ${version} again` : "Run the same Update again";
      expect(renameRefusalProblem(first, refusal, selected(), version)).toEqual({
        ...first,
        message: `Npm conversion could not move the old npm package aside: ${first.message}. ${window} ${answering} ${retry} when nothing is using it.`,
        requiredActions: ["retry_update"],
        context: {
          windowsRenameRefusal: {
            path: root,
            dest: `${root}.claudexor-converted`,
            attempts: 9,
            elapsedMs: 2_000,
          },
        },
      });
      expect(recoveryRefusalAdvice([refusal], selected())).toBe(
        `Npm conversion recovery could not move ${root} aside: ${window} ${answering} Run Update when nothing is using it.`,
      );
    },
  );

  it.each([
    {
      state: "no selection",
      after: { path: null, realPath: null, version: null, versionOutput: null },
      facts: "The final check found no selected program.",
    },
    {
      state: "another program",
      after: { path: vendor, realPath: vendor, version: "2.0.0", versionOutput: "2.0.0" },
      facts: `The final check selects ${vendor} (real path ${vendor}), which reports 2.0.0, not the npm copy at ${entry} (real path ${entry}).`,
    },
    {
      state: "another real path",
      after: { realPath: vendor },
      facts: `The final check selects ${entry} (real path ${vendor}), which reports 1.0.0, not the npm copy at ${entry} (real path ${entry}).`,
    },
    {
      state: "an unread real path",
      after: { realPath: null },
      facts: `The final check selects ${entry} but could not read its real path.`,
    },
    {
      state: "a mute copy",
      after: { version: null, versionOutput: null },
      facts: `The npm copy at ${entry} (real path ${entry}) is still selected but did not answer --version.`,
    },
    {
      state: "another answer",
      after: { version: "1.1.0", versionOutput: "1.1.0" },
      facts: `The npm copy at ${entry} (real path ${entry}) is still selected but now reports 1.1.0; just before the move it reported 1.0.0.`,
    },
  ])("states only the facts for $state", ({ after, facts }) => {
    const problem = renameRefusalProblem(first, refusal, selected(after), "1.0.1");
    expect(problem).toMatchObject({ code: "EPERM", retryable: true, requiredActions: [] });
    expect(problem.message).toBe(
      `Npm conversion could not move the old npm package aside: ${first.message}. ${window} ${facts}`,
    );
    expect(recoveryRefusalAdvice([refusal], selected(after))).toBeNull();
  });

  it("redacts credential-shaped text in the guidance", () => {
    const token = `ghp_${"a1".repeat(18)}`;
    const leaked = `/home/${token}/fixture-harness.exe`;
    const shown = renameRefusalProblem(
      first,
      { ...refusal, npmEntry: { ...refusal.npmEntry, path: leaked, realPath: leaked } },
      selected({ path: leaked, realPath: leaked }),
      null,
    );
    expect(shown.requiredActions).toEqual(["retry_update"]);
    expect(shown.message).not.toContain(token);
  });

  it("masks the move's paths in the whole serialized problem and keeps the refusal exact", () => {
    const token = `ghp_${"b2".repeat(18)}`;
    const leakedRoot = `/home/${token}/node_modules/@fixture/harness`;
    const leakedEntry = `${leakedRoot}/bin/fixture-harness.exe`;
    const exact: WindowsRenameRefusal = {
      path: leakedRoot,
      dest: `${leakedRoot}.claudexor-converted`,
      attempts: 9,
      elapsedMs: 2_000,
      npmEntry: { path: leakedEntry, realPath: leakedEntry, version: "1.0.0" },
    };
    const kept = structuredClone(exact);
    // As the engine builds it: the thrown move's own message, already masked.
    const thrown = ControlProblem.parse({
      ...first,
      message: redactSecrets(
        `EPERM: operation not permitted, rename '${exact.path}' -> '${exact.dest}'`,
      ),
    });
    const after = selected({ path: leakedEntry, realPath: leakedEntry });
    const shown = renameRefusalProblem(thrown, exact, after, null);
    expect(JSON.stringify(shown)).not.toContain(token);
    expect(shown).toEqual({
      ...thrown,
      message: expect.stringMatching(/^Npm conversion could not move the old npm package aside: /),
      requiredActions: ["retry_update"],
      context: {
        windowsRenameRefusal: {
          path: redactSecrets(exact.path),
          dest: redactSecrets(exact.dest),
          attempts: 9,
          elapsedMs: 2_000,
        },
      },
    });
    // Only the problem's copies are masked; the refusal the engine works with stays exact.
    expect(exact).toEqual(kept);
  });
});
