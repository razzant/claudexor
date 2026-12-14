import type { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineHarnessProgram } from "@claudexor/core";
import { harnessPrograms } from "./harness-programs.js";
import { runHarnessUpdate } from "./harness-maintenance.js";
import { result, vendorFixture } from "./test-support/vendor-program-fixture.js";

// #672 on actual NTFS: the test holds its own handle on a file in the npm
// package and releases it itself. Installers and version answers are
// scripted; no process is started, sought or stopped.
const REFUSED = /^(EPERM|EACCES|EBUSY)$/;
const roots: string[] = [];
const releases: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const release of releases.splice(0)) release();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

const image = (path: string) => {
  const bytes = Buffer.alloc(512);
  bytes.write("MZ");
  bytes.writeUInt32LE(128, 60);
  bytes.write("PE\0\0", 128);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
};

/** A product npm copy of the real declaration beside the vendor copy that the
 * smoke's earlier phases leave: winget then reports nothing newer (exit
 * 2316632107) for Copilot, Codex's script installs again. */
function npmCopy(id: "codex" | "copilot") {
  const w = vendorFixture();
  roots.push(w.home);
  const declared = harnessPrograms().find((program) => program.id === id)!;
  const name = `fixture-${id}`;
  const program = defineHarnessProgram({
    ...declared,
    launchers: [{ name }],
    overrideEnv: `FIXTURE_${id.toUpperCase()}_BIN`,
  });
  const npmName = declared.legacyNpmPackage!;
  const prefix = join(w.home, ".claudexor", "node");
  const pkg = join(prefix, "node_modules", npmName);
  const entry = join(pkg, "bin", `${name}.exe`);
  const launcher = join(prefix, `${name}.cmd`);
  const local = join(w.home, "Local");
  const installed = join(
    local,
    id === "codex" ? "Programs/OpenAI/Codex/bin" : "GitHubCopilotCLI",
    `${name}.exe`,
  );
  image(entry);
  image(installed);
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: npmName, version: "1.0.0", bin: { [name]: `bin/${name}.exe` } }),
  );
  writeFileSync(
    launcher,
    [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      `"%dp0%\\node_modules\\${npmName.replace("/", "\\")}\\bin\\${name}.exe"   %*`,
    ].join("\r\n"),
  );
  const question = JSON.stringify([...(program.childUpdateArgs ?? []), "--version"]);
  const installers: string[] = [];
  const options = {
    ...w.options,
    program,
    platform: "win32" as const,
    sourceEnv: {
      HOME: w.home,
      LOCALAPPDATA: local,
      PATH: "",
      SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
    },
    spawn: ((bin: string, args: readonly string[] = []) => {
      if (JSON.stringify(args) === question) return result(bin === entry ? "1.0.0" : "2.0.0");
      installers.push(bin);
      image(installed);
      return result("Installed vendor copy", id === "copilot" ? 2316632107 : 0);
    }) as typeof spawnSync,
  };
  return {
    pkg,
    hidden: `${pkg}.claudexor-converted`,
    entry,
    launcher,
    installed,
    installers,
    update: () => runHarnessUpdate(id, undefined, options),
  };
}

const remaining = (copy: ReturnType<typeof npmCopy>) =>
  [copy.pkg, copy.hidden, copy.launcher].filter(existsSync);

/** The test's own handle on the npm entry. The control makes the very move the
 * hide makes, so the hold is established only if Windows itself refuses it. */
function hold(copy: ReturnType<typeof npmCopy>) {
  const fd = openSync(copy.entry, "r");
  let open = true;
  const release = () => {
    if (open) closeSync(fd);
    open = false;
  };
  releases.push(release);
  let refusal: NodeJS.ErrnoException | undefined;
  try {
    renameSync(copy.pkg, copy.hidden);
  } catch (error) {
    refusal = error as NodeJS.ErrnoException;
  }
  // A move that went through proves no hold: put the package back, then fail.
  if (!refusal) renameSync(copy.hidden, copy.pkg);
  expect(refusal?.code, "the held handle must make Windows refuse the hide's own move").toMatch(
    REFUSED,
  );
  expect(remaining(copy)).toEqual([copy.pkg, copy.launcher]);
  return release;
}

describe.skipIf(process.platform !== "win32")("Windows npm conversion under a held file", () => {
  it.each(["codex", "copilot"] as const)(
    "%s converts when its handle is released during the first retry pause",
    async (id) => {
      const copy = npmCopy(id);
      const release = hold(copy);
      const sleep = Atomics.wait;
      vi.spyOn(Atomics, "wait").mockImplementation((...args: unknown[]) => {
        release();
        return Reflect.apply(sleep, Atomics, args) as ReturnType<typeof Atomics.wait>;
      });
      const receipt = await copy.update();
      expect(receipt).toMatchObject({
        ok: true,
        problem: null,
        after: { path: copy.installed, version: "2.0.0" },
      });
      const retry = receipt.limitations.find((line) => line.startsWith("Windows npm conversion:"));
      const counted = retry?.match(
        /^Windows npm conversion: first rename error (EPERM|EACCES|EBUSY); (\d+) attempts; elapsed \d+ ms\.$/,
      );
      expect(Number(counted?.[2])).toBeGreaterThanOrEqual(2);
      expect(copy.installers).toHaveLength(1);
      expect(remaining(copy)).toEqual([]);
    },
  );

  it.each(["codex", "copilot"] as const)(
    "%s keeps the npm copy through a persistent hold and converts on the next explicit Update",
    async (id) => {
      const copy = npmCopy(id);
      const release = hold(copy);
      const first = await copy.update();
      release();
      expect(first).toMatchObject({
        ok: false,
        exitCode: id === "copilot" ? 2316632107 : 0,
        problem: {
          code: expect.stringMatching(REFUSED),
          requiredActions: ["retry_update"],
          context: { windowsRenameRefusal: { path: copy.pkg, dest: copy.hidden } },
        },
        after: { path: copy.entry, version: "1.0.0" },
      });
      const window = first.problem?.context.windowsRenameRefusal as {
        attempts: number;
        elapsedMs: number;
      };
      expect(window.attempts).toBeGreaterThanOrEqual(2);
      expect(window.elapsedMs).toBeGreaterThanOrEqual(2_000);
      // Windows' own first error leads, apart from the installer's status.
      expect(first.problem?.message).toMatch(
        new RegExp(
          `^Npm conversion could not move the old npm package aside: ${first.problem?.code}: `,
        ),
      );
      expect(first.problem?.message).toContain(
        "is still selected and reports 1.0.0, as it did just before the move.",
      );
      if (id === "copilot")
        expect(first.limitations).toContain(
          "The installer exited 2316632107: Installed vendor copy",
        );
      expect(remaining(copy)).toEqual([copy.pkg, copy.launcher]);
      const second = await copy.update();
      expect(second).toMatchObject({
        ok: true,
        problem: null,
        after: { path: copy.installed, version: "2.0.0" },
      });
      expect(copy.installers).toHaveLength(2);
      expect(remaining(copy)).toEqual([]);
    },
  );
});
