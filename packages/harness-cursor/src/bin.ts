import { CURSOR_PROGRAM } from "./program.js";
import {
  normalizedHarnessPath,
  resolveHarnessBinary,
  resolveHarnessCommandOnPath,
  resolveSelectedProgramAsync,
  selectProgramLauncher,
} from "@claudexor/core";
import { redactSecrets } from "@claudexor/util";

/** Keep the vendor-specific alias rule in the program declaration. */
export function resolveCursorBin(
  env: NodeJS.ProcessEnv = process.env,
  resolve: (bin: string) => string | null = (bin) => resolveHarnessBinary(bin, env),
): string {
  return selectProgramLauncher(CURSOR_PROGRAM, env, resolve);
}

/** A null version alone cannot distinguish a missing CLI from an unanswered or
 * refused probe. Discovery and doctor must preserve that uncertainty. */
export const CURSOR_VERSION_UNAVAILABLE =
  "Cursor CLI is missing or did not answer the version probe with automatic updates disabled (`--disable-auto-update --version`). Check the selected Cursor CLI or set CLAUDEXOR_CURSOR_BIN.";

/** The resolver's own account of the selected Cursor CLI: each file it skipped and why. */
export function cursorLaunchAdvisory(env: NodeJS.ProcessEnv = process.env): string | null {
  const bin = resolveCursorBin(env);
  return resolveHarnessCommandOnPath(bin, normalizedHarnessPath(env), process.platform, env)
    .advisory;
}

/** Discovery's and doctor's one wording for an unanswered version probe: the
 * unavailable text, then the resolver's account when it has one, masked as
 * every engine diagnostic is. */
export function cursorVersionUnavailable(
  advisory: () => string | null = cursorLaunchAdvisory,
): string {
  return redactSecrets([CURSOR_VERSION_UNAVAILABLE, advisory()].filter(Boolean).join(" "));
}

/** The resolved Cursor CLI's protected `--version` line; null also covers a
 * failed, timed-out or empty answer, not only an absent executable. */
export async function detectCursorVersion(abortSignal?: AbortSignal): Promise<string | null> {
  return (await resolveSelectedProgramAsync(CURSOR_PROGRAM, { abortSignal })).versionOutput;
}
