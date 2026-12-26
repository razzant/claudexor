import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { prepareHarnessCommand, programPath, rawPathEntries } from "@claudexor/core";
import type { HarnessProgramCommand, HarnessMaintenanceCommand } from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";
import type { InstallerRuntime } from "./harness-install-runtime.js";
import { readVendorBytes } from "./harness-newest.js";

/** The head of Windows' stock machine PATH, below SystemRoot. */
const WINDOWS_SYSTEM_FOLDERS = ["System32", "", "System32/Wbem", "System32/WindowsPowerShell/v1.0"];

/**
 * A Windows maintenance child searches the system folders first, as a console
 * that Windows opens does. A vendor installer naming a bare system utility, as
 * Codex's names `tar`, then runs System32's copy rather than the GNU one an
 * earlier Git Bash or MSYS entry provides (#680). Selection, version probes and
 * runs keep the inherited order. Without an absolute SystemRoot or windir the
 * environment stays as it is.
 */
function windowsSystemFirst(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // A child receives one value per name: Node keeps the first key in sort order.
  const keys = Object.keys(env).sort();
  const value = (name: string) => {
    const key = keys.find((candidate) => candidate.toUpperCase() === name);
    return key === undefined ? undefined : env[key];
  };
  const root = [value("SYSTEMROOT"), value("WINDIR")].find((dir) => !!dir && isAbsolute(dir));
  if (!root) return env;
  const system = WINDOWS_SYSTEM_FOLDERS.map((folder) => join(root, folder));
  const comparable = (entry: string) =>
    entry
      .replace(/^["']|["']$/g, "")
      .replaceAll("/", "\\")
      .replace(/\\+$/, "")
      .toLowerCase();
  const listed = new Set(system.map(comparable));
  // Other entries keep their text, quotes included, and their order.
  const inherited = rawPathEntries(value("PATH") ?? "", "win32").filter(
    (entry) => !listed.has(comparable(entry)),
  );
  const rest = Object.entries(env).filter(([key]) => key.toUpperCase() !== "PATH");
  return { ...Object.fromEntries(rest), PATH: [...system, ...inherited].join(delimiter) };
}

/** Resolve display arguments without fetching scripts or executing anything. */
export function previewProgramCommand(
  command: HarnessProgramCommand,
  runtime: InstallerRuntime,
  selectedPath: string | null,
  version = "{version}",
): HarnessProgramCommand {
  const replace = (value: string) =>
    programPath(value, runtime.sourceEnv)
      .replaceAll("{program}", selectedPath ?? "{installedProgram}")
      .replaceAll("{version}", version)
      .replaceAll("{arch}", runtime.arch);
  return {
    ...command,
    ...(command.kind === "exec" ? { command: replace(command.command) } : {}),
    args: command.args.map(replace),
    ...(command.env
      ? { env: Object.fromEntries(Object.entries(command.env).map(([k, v]) => [k, replace(v)])) }
      : {}),
  };
}

export async function prepareProgramCommand(
  command: HarnessProgramCommand,
  runtime: InstallerRuntime,
  selectedPath: string | null,
  version: string | null,
  fetcher?: typeof fetch,
  scriptEnvironment?: (env: NodeJS.ProcessEnv, folder: string) => NodeJS.ProcessEnv,
) {
  const replace = (value: string) =>
    programPath(value, runtime.sourceEnv)
      .replaceAll("{program}", selectedPath ?? "")
      .replaceAll("{version}", version ?? "")
      .replaceAll("{arch}", runtime.arch);
  if (command.kind === "exec" && command.command === "{program}" && !selectedPath)
    throw new Error("Install the program before requesting an exact version");
  const env = Object.fromEntries(
    Object.entries(command.env ?? {}).map(([key, value]) => [key, replace(value)]),
  );
  const folder = mkdtempSync(join(tmpdir(), "claudexor-vendor-"));
  try {
    let binary: string;
    let args: string[];
    let script: HarnessMaintenanceCommand["script"] = null;
    let source: { url: string; text: string } | null = null;
    if (command.kind === "script") {
      const bytes = await readVendorBytes(command.url, fetcher);
      source = { url: command.url, text: bytes.toString("utf8") };
      script = {
        url: command.url,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
      const path = join(
        folder,
        command.interpreter === "powershell" ? "install.ps1" : "install.sh",
      );
      writeFileSync(path, bytes, { mode: 0o600 });
      binary = command.interpreter;
      args = [...command.interpreterArgs, path, ...command.args.map(replace)];
    } else {
      binary = replace(command.command);
      args = command.args.map(replace);
    }
    const declared = { ...runtime.environment, ...env };
    const environment =
      runtime.platform === "win32"
        ? windowsSystemFirst(declared)
        : command.kind === "script"
          ? (scriptEnvironment?.(declared, folder) ?? declared)
          : declared;
    // An external Windows command may be an OS app execution alias rather than
    // a readable image. Let CreateProcess resolve it; selected vendor programs
    // and the script interpreter still use the shared resolver/interpreter
    // contract, on the child's own PATH.
    const invocation =
      runtime.platform === "win32" && command.kind === "exec" && command.command !== "{program}"
        ? { binary, args, env: environment }
        : prepareHarnessCommand(binary, args, environment, runtime.platform, folder);
    const evidence: HarnessMaintenanceCommand = {
      binary: invocation.binary,
      args: invocation.args,
      env,
      script,
    };
    return {
      evidence,
      source,
      folder,
      run() {
        const result = runtime.spawn(invocation.binary, invocation.args, {
          cwd: folder,
          env: invocation.env,
          stdio: ["ignore", "pipe", "pipe"],
          encoding: "utf8",
          windowsHide: true,
          timeout: 10 * 60_000,
          maxBuffer: 4 * 1024 * 1024,
        });
        if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
          throw Object.assign(
            new Error(
              `${binary} is not available on this machine; install it before running this vendor command.`,
            ),
            { code: "program_action_unavailable" },
          );
        const progress = redactSecrets(
          `${result.stdout ?? ""}\n${result.stderr ?? ""}${result.error ? `\n${result.error.message}` : ""}`,
        )
          .split(/\r?\n/)
          .map((line) => line.trimEnd().slice(0, 400))
          .filter(Boolean)
          .slice(-40);
        return { exitCode: result.status ?? 1, progress };
      },
      dispose: () => rmSync(folder, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}
