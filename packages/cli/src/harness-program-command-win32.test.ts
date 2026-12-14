import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { envPath, rawPathEntries } from "@claudexor/core";
import type { HarnessProgramCommand } from "@claudexor/schema";
import { installerRuntime } from "./harness-install-runtime.js";
import { harnessPrograms } from "./harness-programs.js";
import { prepareProgramCommand } from "./harness-program-command.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

// Writes the path of the tar its PowerShell resolves, then runs that tar.
const SCRIPT = [
  "param([string]$Report)",
  "$tar = Get-Command tar -CommandType Application -ErrorAction Stop | Select-Object -First 1",
  "[System.IO.File]::WriteAllText($Report, $tar.Path)",
  "& tar --version | Out-Null",
  "exit $LASTEXITCODE",
].join("\r\n");
// A runner's temp folder may be named in its short 8.3 form.
const real = (path: string) => realpathSync.native(path.trim()).toLowerCase();

describe.skipIf(process.platform !== "win32")("Windows maintenance child PATH (#680)", () => {
  it("runs a vendor script's bare tar from System32 although an earlier PATH entry has another", async () => {
    const home = mkdtempSync(join(tmpdir(), "claudexor-680-"));
    roots.push(home);
    const systemRoot = process.env.SystemRoot!;
    const systemTar = join(systemRoot, "System32", "tar.exe");
    expect(existsSync(systemTar), "Windows provides System32\\tar.exe").toBe(true);
    // Stands in for Git Bash's GNU tar ahead of the system folders; it records its use.
    const wrong = join(home, "gnu tools");
    const used = join(wrong, "used.txt");
    mkdirSync(wrong);
    writeFileSync(join(wrong, "tar.cmd"), '@echo off\r\necho %*> "%~dp0used.txt"\r\nexit /b 3\r\n');
    const source = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"),
    );
    const inherited = [wrong, ...rawPathEntries(envPath(process.env, "win32") ?? "", "win32")];
    const program = harnessPrograms().find((entry) => entry.id === "codex")!;
    const runtime = installerRuntime(program, {
      home,
      platform: "win32",
      sourceEnv: { ...source, HOME: home, PATH: inherited.join(";") },
    });
    const command: HarnessProgramCommand = {
      kind: "script",
      url: "https://example.invalid/install.ps1",
      interpreter: "powershell",
      interpreterArgs: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"],
      args: [join(home, "product.txt")],
      env: { CODEX_NON_INTERACTIVE: "1" },
    };
    const prepared = await prepareProgramCommand(
      command,
      runtime,
      null,
      null,
      async () => new Response(SCRIPT),
    );
    const where = await prepareProgramCommand(
      { kind: "exec", command: "where", args: ["tar"] },
      runtime,
      null,
      null,
    );
    try {
      // Control: the same script, interpreter and declared values under the
      // inherited order run the earlier tar.
      const control = spawnSync(
        prepared.evidence.binary,
        [...prepared.evidence.args.slice(0, -1), join(home, "control.txt")],
        {
          cwd: prepared.folder,
          env: { ...runtime.environment, ...command.env },
          encoding: "utf8",
          windowsHide: true,
          timeout: 60_000,
        },
      );
      expect(control.status, control.stderr).toBe(3);
      expect(real(readFileSync(join(home, "control.txt"), "utf8"))).toBe(
        real(join(wrong, "tar.cmd")),
      );
      expect(existsSync(used)).toBe(true);
      rmSync(used);
      // The maintenance child itself runs System32's tar.
      expect(prepared.run()).toMatchObject({ exitCode: 0 });
      expect(real(readFileSync(join(home, "product.txt"), "utf8"))).toBe(real(systemTar));
      expect(existsSync(used)).toBe(false);
      expect(prepared.evidence.binary.toLowerCase()).toBe(
        join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe").toLowerCase(),
      );
      expect(prepared.evidence.env).toEqual({ CODEX_NON_INTERACTIVE: "1" });
      // A command left to CreateProcess searches the same order.
      expect(where.evidence.binary).toBe("where");
      expect(where.run().progress[0]?.toLowerCase()).toBe(systemTar.toLowerCase());
    } finally {
      prepared.dispose();
      where.dispose();
    }
  });
});
