import { spawnSync } from "node:child_process";
import { delimiter, dirname, join } from "node:path";
import {
  prepareHarnessCommand,
  normalizedHarnessPath,
  selectProgramLauncher,
  prepareNativeProgram,
} from "../../packages/core/dist/index.js";
import { HarnessRunSpec } from "../../packages/schema/dist/index.js";

/** Match maintenance's second ask after a missing version; callers still
 * require exact agreement with the receipt's path and version. The log keeps
 * how each version check without an answer ended, as the inventory gives it. */
export function inspectProgramSelection(inspect, log = console.log) {
  const ask = () => {
    const row = inspect();
    if (row.selection.version === null)
      log(`${row.harness} gave no version: ${row.actions.install.reason ?? "nothing is selected"}`);
    return row;
  };
  const row = ask();
  return row.selection.version === null ? ask() : row;
}

/** Exercise the native run's selector without login, a session or a version child. */
export async function assertNativeRunSelection(program, selected, env, cwd) {
  const native = await prepareNativeProgram(
    program,
    selectProgramLauncher(program, env),
    HarnessRunSpec.parse({
      session_id: "vendor-proof",
      intent: "explain",
      prompt: "selection only",
      cwd,
    }),
    { ...env, PATH: normalizedHarnessPath(env) },
    true,
  );
  if (!selected.path || native.evidence().path !== selected.path || native.bin !== selected.path)
    throw new Error(
      `Native run selection differs from installed receipt: ${JSON.stringify({ selected, native: native.evidence(), bin: native.bin })}`,
    );
  return native.bin;
}

/** A copy of `env` with `values` set, replacing each variable under any other
 * capitalization, since Windows reads environment names case-insensitively. */
export function withValues(env, values) {
  const result = { ...env };
  for (const [key, value] of Object.entries(values)) {
    for (const name of Object.keys(result))
      if (name.toUpperCase() === key.toUpperCase()) delete result[name];
    result[key] = value;
  }
  return result;
}

/** #667: Cursor's Windows installer writes the user's PATH in the registry,
 * which no private LOCALAPPDATA contains. Its proof runs only where that user
 * is discarded with the machine: a GitHub-hosted Windows runner. A self-hosted
 * runner or any other machine refuses here. */
export function cursorInstallerRefusal(env, platform = process.platform) {
  if (platform !== "win32") return "Cursor's Windows installer runs only on Windows.";
  if (env.GITHUB_ACTIONS !== "true" || env.RUNNER_ENVIRONMENT !== "github-hosted")
    return "Cursor's Windows installer edits the user's PATH; it runs only on a GitHub-hosted runner.";
  return null;
}

/** A healthy old program does not prove the engine's update environment worked.
 * Only a direct failure of the same command on the runner establishes a vendor refusal. */
export function verifyVendorUpdateRefusal(receipt, env, { cwd, spawn = spawnSync }) {
  const command = receipt.commands[0];
  if (receipt.commands.length !== 1 || !command || command.script)
    throw new Error("Update refusal has no single direct vendor command to verify");
  const result = spawn(command.binary, command.args, {
    cwd,
    env: { ...env, ...command.env },
    encoding: "utf8",
    timeout: 15 * 60_000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  const progress = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
  if (result.error || typeof result.status !== "number" || result.status === 0)
    throw new Error(
      `Engine update failed but direct vendor refusal was not confirmed (exit ${result.status}${result.error ? `, ${result.error}` : ""}): ${progress}`,
    );
  return { exitCode: result.status, progress };
}

/** #680: a console started from Git Bash passes MinGW's and MSYS's GNU tools
 * ahead of the Windows entries. The control shows that the installer's own
 * interpreter then resolves a bare `tar` to Git's GNU copy, so a passing
 * install proves the maintenance child's order rather than the runner's. */
export function gitBashTarControl(env, { gitRoot, systemRoot, cwd, spawn = spawnSync }) {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const gnu = join(gitRoot, "usr", "bin");
  const ordered = {
    ...env,
    [key]: [join(gitRoot, "mingw64", "bin"), gnu, env[key]].filter(Boolean).join(delimiter),
  };
  const result = spawn(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-Command tar -CommandType Application | Select-Object -First 1).Path; tar --version",
    ],
    { cwd, env: ordered, encoding: "utf8", timeout: 60_000, windowsHide: true },
  );
  const [tar = "", version = ""] = `${result.stdout ?? ""}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (
    result.error ||
    result.status !== 0 ||
    dirname(tar).toLowerCase() !== gnu.toLowerCase() ||
    !version.includes("GNU tar")
  )
    throw new Error(
      `Under the Git Bash order a bare tar must be Git's GNU tar; observed ${JSON.stringify({ status: result.status, error: result.error?.message ?? null, stdout: result.stdout, stderr: result.stderr })}`,
    );
  return { env: ordered, control: { tar, version } };
}

/** CI's Windows Node distribution bundles npm beside node.exe. Run that JS
 * entry directly: CreateProcess cannot execute npm.cmd without a shell. */
export function runProofNpm(
  env,
  args,
  { cwd, platform = process.platform, execPath = process.execPath, spawn = spawnSync },
) {
  const invocation =
    platform === "win32"
      ? {
          binary: execPath,
          args: [join(dirname(execPath), "node_modules/npm/bin/npm-cli.js"), ...args],
          env,
        }
      : prepareHarnessCommand("npm", args, env, platform, cwd);
  const result = spawn(invocation.binary, invocation.args, {
    env: invocation.env,
    cwd,
    encoding: "utf8",
    timeout: 15 * 60_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0)
    throw new Error(
      `npm ${args.join(" ")} failed (exit ${result.status}${result.error ? `, ${result.error}` : ""})\n${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    );
  return result.stdout;
}
