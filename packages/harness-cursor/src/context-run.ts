import { randomUUID } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  ModelSelectionRequiredError,
  RunPreparationError,
  type CliRunLoopOptions,
} from "@claudexor/core";
import { parseModelContextSelector, type HarnessEvent } from "@claudexor/schema";
import { resolveCursorMcpConfigDir } from "./mcp-config.js";
import { cursorEnvKey } from "./profile.js";
import { cursorChatsConfigDir } from "./session-store.js";

/**
 * The config-folder entries a headless run reads, per cursor-agent's own path
 * module (`cursor-config/dist/paths.js`, `src/state/index.ts`, 2026.12.04):
 * `cli-config.json` (model, Max Mode, permissions; `--model` rewrites it) and
 * `permissions.json` (tool permissions and auto-run rules) are COPIED, so the
 * run reads them and its writes stay its own; `chats/` (resume and new
 * sessions, keyed by the working folder) is the one LINKED entry. `mcp.json`
 * is copied too, after the reconcile of the folder the run was given
 * (`mcp-config.ts`, which keeps its stale-belt cleanup there), so
 * `<CURSOR_CONFIG_DIR>/mcp.json` stays that folder's set. That CLI reads user
 * MCP from `homedir()/.cursor/mcp.json`, and HOME is unchanged, so that reading
 * is the same file as any run of the route: the given folder's own when it is
 * HOME's `.cursor`, the profile's when an account row runs in a lane. Neither
 * file is merged into the other. Nothing else is carried: credentials live
 * under HOME/XDG/APPDATA, project state and MCP approvals under
 * CURSOR_DATA_DIR, and none of those moves.
 */
const COPIED = ["cli-config.json", "permissions.json", "mcp.json"] as const;
const LINKED = "chats";

/**
 * Runs with a CURSOR_CONFIG_DIR of its own when the folder the run was given
 * cannot serve it whole:
 * - a `context/…` selection: `--model` persists `model` and `maxMode` into
 *   `cli-config.json`, and a 1M choice would turn Max Mode on for every later
 *   run of that folder. Only a Claudexor-owned folder (an account row or a
 *   scoped HOME) is isolated; an unscoped run (the host's own config) is refused
 *   before the spawn;
 * - a thread's ordinary Agent turn on an account: its settings are the account's
 *   and its chats the lane's, where the thread's other turns keep theirs
 *   (`cursorChatsConfigDir`).
 * Every other run goes exactly as before, with the env it was given.
 */
export async function* runInCursorConfigFolder(
  run: (options: CliRunLoopOptions) => AsyncIterable<HarnessEvent>,
  options: CliRunLoopOptions,
): AsyncIterable<HarnessEvent> {
  const selection = parseModelContextSelector(options.spec.model_hint);
  const env = options.env ?? {};
  const settings = resolveCursorMcpConfigDir(env);
  if (selection && !settings)
    throw new ModelSelectionRequiredError(
      `model context selector "${selection.selector}" was refused before the task was sent: ` +
        "its run needs a Claudexor-owned Cursor config folder (an account row or a scoped HOME) " +
        "to keep the persisted model and Max Mode out of later runs; nothing was spawned",
    );
  const lane = cursorChatsConfigDir(options.spec.env, env);
  if (!settings || !lane || (!selection && lane === settings)) return yield* run(options);
  let folder: ReturnType<typeof cursorRunConfigFolder>;
  try {
    folder = cursorRunConfigFolder(settings, lane);
  } catch (err) {
    // A copy that cannot be made must not become a run with default settings or
    // permissions, nor one on another account: refuse before anything is spawned.
    const why = `its own Cursor config folder could not be prepared (${(err as Error).message}); nothing was spawned`;
    if (selection)
      throw new ModelSelectionRequiredError(
        `model context selector "${selection.selector}" was refused before the task was sent: ${why}`,
      );
    throw new RunPreparationError(`the Cursor turn was refused: ${why}`, { cause: err });
  }
  const diagnose = selection ? cursorContextDiagnosis(selection) : (event: HarnessEvent) => event;
  try {
    const key = cursorEnvKey(env, "CURSOR_CONFIG_DIR") ?? "CURSOR_CONFIG_DIR";
    for await (const event of run({ ...options, env: { ...env, [key]: folder.path } }))
      yield diagnose(event);
  } finally {
    folder.remove();
  }
}

/** The run's config folder, next to the one that keeps its chats (`lane`), so a
 * leftover goes with that lane: copies of `COPIED` from `settings` and one link
 * to the lane's `chats/` (created there first, so a new session lands in the
 * lane). Removal deletes the folder only once that link is gone; a link the run
 * replaced or that will not go keeps the folder (and nothing it reaches).
 * Removal never throws: a folder that will not go stays where it is, owner-only,
 * and the run's own outcome (its events, its result, its error) is kept. */
export function cursorRunConfigFolder(
  settings: string,
  lane: string,
): { path: string; remove: () => void } {
  const chats = join(lane, LINKED);
  mkdirSync(chats, { recursive: true, mode: 0o700 });
  const path = join(dirname(lane), `${basename(lane)}-run-${randomUUID()}`);
  mkdirSync(path, { mode: 0o700 });
  const link = join(path, LINKED);
  const remove = () => {
    try {
      if (unlinked(link))
        rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Kept: a leftover copy of the run's settings, never the run's outcome.
    }
  };
  try {
    for (const name of COPIED) copyPresent(join(settings, name), join(path, name), name);
    symlinkSync(chats, link, "junction");
  } catch (err) {
    remove();
    throw err;
  }
  return { path, remove };
}

/** Copy `from` when it exists; only a missing file is skipped (the run then
 * lacks it exactly as those settings do). Any other failure is thrown, naming
 * the entry and its code, never read past. */
function copyPresent(from: string, to: string, name: string): void {
  try {
    copyFileSync(from, to);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw new Error(`${name} could not be copied (${code ?? "unknown"})`);
  }
}

function unlinked(link: string): boolean {
  try {
    if (!lstatSync(link).isSymbolicLink()) return false;
    unlinkSync(link);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

const VENDOR_REFUSAL = /cannot use this model/i;

/** "Cannot use this model" names the exact pair the vendor received and why it
 * may refuse it, on the error that carries it or, when it arrived as a failed
 * result's prose (a `status` with `non_success_result`, parse.ts), on the next
 * error (that result's own terminal one). Events keep every other field (their
 * typed classes included); nothing is retried and no limit is recorded. */
function cursorContextDiagnosis(selection: {
  selector: string;
  nativeId: string;
  modelId: string;
}): (event: HarnessEvent) => HarnessEvent {
  const note =
    `; context selector "${selection.selector}" was sent as "${selection.nativeId}": ` +
    `the account may not offer this context for "${selection.modelId}", or cursor-agent did not ` +
    "load its parameterized model list in time (it then accepts only listed ids)";
  let refusedResult = false;
  return (event) => {
    if (typeof event.error === "string") {
      if (!refusedResult && !VENDOR_REFUSAL.test(event.error)) return event;
      refusedResult = false;
      return { ...event, error: `${event.error}${note}` };
    }
    if (
      event.type === "status" &&
      event.payload?.["non_success_result"] === true &&
      VENDOR_REFUSAL.test(event.text ?? "")
    )
      refusedResult = true;
    return event;
  };
}
