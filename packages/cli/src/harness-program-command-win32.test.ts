import { spawnSync, type SpawnSyncOptions } from "node:child_process";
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
  "$PSModuleAutoLoadingPreference = 'None'",
  "$tar = @(Get-Command tar -CommandType Application -ErrorAction Stop)[0]",
  "[System.IO.File]::WriteAllText($Report, $tar.Path)",
  "& tar --version",
  "exit $LASTEXITCODE",
].join("\r\n");
// A runner's temp folder may be named in its short 8.3 form.
const real = (path: string) => realpathSync.native(path.trim()).toLowerCase();

const NATIVE_TIMEOUT_MS = 60_000;

function runNative(
  phase: string,
  binary: string,
  args: readonly string[],
  options: SpawnSyncOptions,
) {
  const started = performance.now();
  const result = spawnSync(binary, args, {
    ...options,
    encoding: "utf8",
    windowsHide: true,
    timeout: NATIVE_TIMEOUT_MS,
  });
  const diagnostic = [
    `${phase}: ${Math.round(performance.now() - started)} ms, status=${result.status}, signal=${result.signal}`,
    result.error?.message,
    result.stdout,
    result.stderr,
  ]
    .filter(Boolean)
    .join("\n");
  expect(result.error, diagnostic).toBeUndefined();
  expect(result.signal, diagnostic).toBeNull();
  return { result, diagnostic };
}

describe.skipIf(process.platform !== "win32")("Windows maintenance child PATH (#680)", () => {
  it(
    "runs a vendor script's bare tar from System32 although an earlier PATH entry has another",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "claudexor-680-"));
      roots.push(home);
      const systemRoot = process.env.SystemRoot!;
      const system32 = join(systemRoot, "System32");
      const systemTar = join(system32, "tar.exe");
      const powershellDir = join(system32, "WindowsPowerShell", "v1.0");
      expect(existsSync(systemTar), "Windows provides System32\\tar.exe").toBe(true);
      // Stands in for Git Bash's GNU tar ahead of the system folders; it records its use.
      const wrong = join(home, "gnu tools");
      const used = join(wrong, "used.txt");
      mkdirSync(wrong);
      writeFileSync(
        join(wrong, "tar.cmd"),
        '@echo off\r\necho %*> "%~dp0used.txt"\r\nexit /b 3\r\n',
      );
      // Keep the old precedence without searching the runner's unrelated PATH entries.
      const source = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !/^(PATH|PATHEXT|APPDATA|LOCALAPPDATA)$/i.test(key),
        ),
      );
      const program = harnessPrograms().find((entry) => entry.id === "codex")!;
      const runtime = installerRuntime(program, {
        home,
        platform: "win32",
        sourceEnv: {
          ...source,
          PATH: [wrong, system32, powershellDir].join(";"),
          PATHEXT: ".COM;.EXE;.BAT;.CMD",
          APPDATA: join(home, "AppData", "Roaming"),
          LOCALAPPDATA: join(home, "AppData", "Local"),
        },
        spawn: ((binary: string, args: readonly string[], options: SpawnSyncOptions) =>
          runNative(
            binary === "where" ? "maintenance where" : "maintenance PowerShell",
            binary,
            args,
            options,
          ).result) as typeof spawnSync,
      });
      const command: HarnessProgramCommand = {
        kind: "script",
        url: "https://example.invalid/install.ps1",
        interpreter: "powershell",
        interpreterArgs: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"],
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
      try {
        const where = await prepareProgramCommand(
          { kind: "exec", command: "where", args: ["tar"] },
          runtime,
          null,
          null,
        );
        try {
          const controlReport = join(home, "control.txt");
          const { result: control, diagnostic } = runNative(
            "old PATH PowerShell",
            prepared.evidence.binary,
            [...prepared.evidence.args.slice(0, -1), controlReport],
            { cwd: prepared.folder, env: { ...runtime.environment, ...command.env } },
          );
          expect(control.status, diagnostic).toBe(3);
          expect(existsSync(controlReport), diagnostic).toBe(true);
          expect(real(readFileSync(controlReport, "utf8")), diagnostic).toBe(
            real(join(wrong, "tar.cmd")),
          );
          expect(readFileSync(used, "utf8").trim(), diagnostic).toBe("--version");
          rmSync(used);

          const product = prepared.run();
          const productDiagnostic = `maintenance PowerShell: ${product.progress.join("\n")}`;
          const productReport = join(home, "product.txt");
          expect(product.exitCode, productDiagnostic).toBe(0);
          expect(existsSync(productReport), productDiagnostic).toBe(true);
          expect(real(readFileSync(productReport, "utf8")), productDiagnostic).toBe(
            real(systemTar),
          );
          expect(existsSync(used), productDiagnostic).toBe(false);
          expect(prepared.evidence.binary.toLowerCase()).toBe(
            join(powershellDir, "powershell.exe").toLowerCase(),
          );
          expect(prepared.evidence.env).toEqual({ CODEX_NON_INTERACTIVE: "1" });

          expect(where.evidence.binary).toBe("where");
          const found = where.run();
          const whereDiagnostic = `maintenance where: ${found.progress.join("\n")}`;
          expect(found.exitCode, whereDiagnostic).toBe(0);
          expect(found.progress[0]?.toLowerCase(), whereDiagnostic).toBe(systemTar.toLowerCase());
        } finally {
          where.dispose();
        }
      } finally {
        prepared.dispose();
      }
    },
    3 * NATIVE_TIMEOUT_MS + 30_000,
  );
});
