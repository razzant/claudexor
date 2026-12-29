import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import type { HarnessProgram, SelectedHarnessProgram } from "@claudexor/schema";
import { measureWork, redactSecrets } from "@claudexor/util";
import { envPath } from "./launch-refusal.js";
import { interpretedCommand } from "./npm-launch.js";
import {
  normalizedHarnessPath,
  resolveHarnessCommandOnPath,
  type WindowsConsolePolicy,
} from "./runtime-env.js";
import { runCapture } from "./proc.js";

/** The program's override in `env`; an empty value selects none. The exact name
 * decides wherever it is set, even to nothing. Windows names variables
 * case-insensitively, so there a copied environment's other spelling is read
 * only where the exact name is absent. */
function programOverride(
  program: HarnessProgram,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const name = program.overrideEnv;
  const key =
    platform === "win32" && !Object.hasOwn(env, name)
      ? Object.keys(env).find((spelling) => spelling.toUpperCase() === name.toUpperCase())
      : name;
  return (key && env[key]) || null;
}

/** One launch-name/override/alias choice for runs and every program probe. */
export function selectProgramLauncher(
  program: HarnessProgram,
  env: NodeJS.ProcessEnv = process.env,
  resolve: (name: string) => string | null = (name) =>
    resolveHarnessCommandOnPath(name, normalizedHarnessPath(env), process.platform, env).command
      ?.entrypoint ?? null,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = programOverride(program, env, platform);
  if (override) return override;
  for (const launcher of program.launchers) {
    const path = resolve(launcher.name);
    if (!path) continue;
    if (!launcher.realPathPattern) return launcher.name;
    try {
      if (new RegExp(launcher.realPathPattern).test(realpathSync(path))) return path;
    } catch {
      /* Missing alias target is not a selection. */
    }
  }
  return program.launchers[0]!.name;
}

export interface ProgramResolutionOptions {
  sourceEnv?: NodeJS.ProcessEnv;
  /** Exact final child environment; only declared child-update values are added.
   * Its PATH, including an explicit patch, wins. */
  environment?: NodeJS.ProcessEnv;
  nodePath?: string;
  platform?: NodeJS.Platform;
  cwd?: string;
  maskedPaths?: readonly string[];
  spawn?: typeof spawnSync;
}

const VERSION_TIMEOUT_MS = 10_000;
/** How an observation's version question ended without an answer. Kept beside
 * the observation, which is wire data; it never carries the program's output. */
const unanswered = new WeakMap<SelectedHarnessProgram, string>();
export const unansweredVersion = (selection: SelectedHarnessProgram): string | null =>
  unanswered.get(selection) ?? null;

/** Maintenance decisions get one immediate second read after a missing answer.
 * The observer keeps its usual timeout; no vendor command is repeated. */
export function verifyProgramSelection(
  observe: () => SelectedHarnessProgram,
  limitations: string[],
): SelectedHarnessProgram {
  const first = observe();
  if (first.path && first.version) return first;
  const second = observe();
  const why = (selection: SelectedHarnessProgram) =>
    selection.path
      ? (unansweredVersion(selection) ?? "reason not recorded")
      : "no program was selected";
  const limitation =
    second.path && second.version
      ? `The first version check did not answer (${why(first)}); the next check answered without repeating a vendor command.`
      : first.path || second.path
        ? `Neither version check answered: ${why(first)}, then ${why(second)}.`
        : null;
  if (limitation && !limitations.includes(limitation)) limitations.push(limitation);
  return second;
}

export function selectProgramEntry(
  program: HarnessProgram,
  options: ProgramResolutionOptions = {},
) {
  const source = options.sourceEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  const env = options.environment
    ? { ...options.environment }
    : {
        ...source,
        PATH: normalizedHarnessPath(source, options.nodePath, platform),
      };
  // A supplied Windows environment may spell its search path `Path`.
  const resolve = (name: string) =>
    resolveHarnessCommandOnPath(
      name,
      envPath(env, platform) ?? "",
      platform,
      env,
      options.cwd,
      options.maskedPaths,
    ).command;
  const bin = selectProgramLauncher(
    program,
    source,
    (name) => resolve(name)?.entrypoint ?? null,
    platform,
  );
  const command = resolve(bin);
  const path = command?.entrypoint ?? null;
  let realPath: string | null = null;
  try {
    if (path) realPath = realpathSync(path);
  } catch {
    /* raced away */
  }
  const overrideValue = programOverride(program, source, platform);
  const observed: SelectedHarnessProgram = {
    path,
    realPath,
    version: null,
    versionOutput: null,
    overrideEnv: overrideValue ? program.overrideEnv : null,
    overrideValue,
  };
  return { command, env, observed };
}

/** The version question runs in the update mode of the program's ordinary
 * children: declared arguments before `--version`, declared values over the
 * caller's environment. A refused switch leaves the version unknown; it is
 * never asked again without it. */
function versionQuestion(program: HarnessProgram, env: NodeJS.ProcessEnv) {
  return {
    args: [...(program.childUpdateArgs ?? []), "--version"],
    env: program.childUpdateEnv ? { ...env, ...program.childUpdateEnv } : env,
  };
}

function withVersion(observed: SelectedHarnessProgram, output: string): SelectedHarnessProgram {
  const versionOutput = redactSecrets(output.trim()).split(/\r?\n/)[0]?.slice(0, 256) || null;
  const version =
    versionOutput?.match(
      /(?:^|\s)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?=\s|$|[.,;:!?)](?![0-9A-Za-z]))/,
    )?.[1] ?? versionOutput;
  const answered = { ...observed, versionOutput, version };
  if (!version) unanswered.set(answered, "no output");
  return answered;
}

/** How a version child ended, in words that repeat none of its output. */
function endReason(
  end: { error?: unknown; signal?: string | null; code?: number | null },
  timedOut = false,
): string {
  const code = (end.error as NodeJS.ErrnoException | null | undefined)?.code;
  if (timedOut || code === "ETIMEDOUT") return `no answer within ${VERSION_TIMEOUT_MS / 1000} s`;
  if (end.error) return code ? `failed with ${code}` : "failed";
  if (end.signal) return `ended by ${end.signal}`;
  return typeof end.code === "number" ? `exit code ${end.code}` : "ended without an exit code";
}

/** Synchronous CLI child variant. No memo: an unchanged wrapper can change its target. */
export function resolveSelectedProgram(
  program: HarnessProgram,
  options: ProgramResolutionOptions = {},
): SelectedHarnessProgram {
  const { command, env, observed } = selectProgramEntry(program, options);
  if (command) {
    let reason: string;
    try {
      const question = versionQuestion(program, env);
      const invocation = interpretedCommand(
        command.entrypoint,
        question.args,
        question.env,
        command.interpreter,
      );
      const result = measureWork({ operation: "process.sync", site: "version" }, () =>
        (options.spawn ?? spawnSync)(invocation.binary, invocation.args, {
          env: invocation.env,
          cwd: options.cwd,
          encoding: "utf8",
          timeout: VERSION_TIMEOUT_MS,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );
      if (result.status === 0 && !result.error)
        return withVersion(observed, String(result.stdout ?? ""));
      reason = endReason({ error: result.error, signal: result.signal, code: result.status });
    } catch (error) {
      /* A selected but unreadable version stays unknown. */
      reason = endReason({ error });
    }
    unanswered.set(observed, reason);
  }
  return observed;
}

/** The same observation in daemon/adapter code without blocking its event loop. */
export async function resolveSelectedProgramAsync(
  program: HarnessProgram,
  options: Omit<ProgramResolutionOptions, "spawn"> & {
    abortSignal?: AbortSignal;
    windowsConsole?: WindowsConsolePolicy;
  } = {},
): Promise<SelectedHarnessProgram> {
  const { command, env, observed } = selectProgramEntry(program, options);
  if (command) {
    let reason: string;
    try {
      const question = versionQuestion(program, env);
      const started = performance.now();
      let ended: number | undefined;
      const result = await runCapture(command.entrypoint, question.args, {
        inheritEnv: "clean",
        env: question.env,
        cwd: options.cwd,
        timeoutMs: VERSION_TIMEOUT_MS,
        abortSignal: options.abortSignal,
        windowsConsole: options.windowsConsole,
        cancelSignal: "SIGTERM",
        cancelKillDelayMs: 0,
        onExit: () => {
          ended = performance.now();
        },
      });
      if (result.code === 0) return withVersion(observed, result.stdout);
      // The capture reports its own timeout only as the end it caused, which on
      // Windows is an ordinary exit code. Its output may close long after that end.
      reason = endReason(result, (ended ?? performance.now()) - started >= VERSION_TIMEOUT_MS);
    } catch (error) {
      /* Missing or failed version does not invent a version. */
      reason = endReason({ error });
    }
    unanswered.set(observed, reason);
  }
  return observed;
}
