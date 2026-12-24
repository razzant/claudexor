/**
 * Where a saved vendor session may continue (#839). Some CLIs bind a conversation to the
 * folder it was created in: resumed from another one they only add that folder, while their
 * shell keeps running in the old one, even a deleted one. Such an adapter declares
 * `resumeKeepsCreationCwd`; the engine records the folder and resumes the session natively
 * only there. No other harness is recorded or checked.
 *
 * The record is the folder's real path, read just before the creating process starts: a link
 * in the caller's spelling may point elsewhere later. A folder that was not recorded then
 * stays unknown. The record holds because a session reaches a try in one of three ways: that
 * try creates it, this gate has matched its folder (`continueFrom`, thread lanes), or an
 * attempt retries its own session, which never changes the attempt's folder.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { HarnessAdapter } from "@claudexor/core";
import { emitMoveCustodyStatus } from "./laneStreamEvents.js";

export type ResumeRootAdapter = Pick<HarnessAdapter, "id" | "resumeKeepsCreationCwd">;

/** What a try starts as: a session it creates belongs to `originCwd`. */
export interface SessionLaunch {
  harness: string;
  originCwd?: string;
}

/** The folder behind `path` now; undefined when it cannot be resolved. The native call
 * follows links before `..`, as the system does for a starting process; Node's own drops
 * `link/..` from the name first and can end up in another folder. */
function realFolder(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/** Whether two paths name one work tree now; a missing one is compared by its name. */
export function samePath(a: string | null, b: string): boolean {
  const tree = (path: string) => realFolder(path) ?? resolve(path);
  return a !== null && tree(a) === tree(b);
}

/** The folder to record for a session a process about to start in `cwd` may create. */
export function sessionOriginCwd(adapter: ResumeRootAdapter, cwd: string): string | undefined {
  return adapter.resumeKeepsCreationCwd ? realFolder(cwd) : undefined;
}

export interface ResumeRootRefusal {
  code: "native_session_root_changed" | "native_session_root_unknown";
  note: string;
}

/** Why a saved session cannot continue in `cwd`; null when it can. An unrecorded folder (an
 * empty one included) proves nothing: the capsule's `cwd` is only where the session was last
 * started. The note does not say what the new session is told: that is decided later. */
export function resumeRootRefusal(
  adapter: ResumeRootAdapter,
  originCwd: string | undefined,
  cwd: string,
): ResumeRootRefusal | null {
  if (!adapter.resumeKeepsCreationCwd) return null;
  if (originCwd && originCwd === realFolder(cwd)) return null;
  const kept = `${adapter.id} keeps running a resumed session in the folder it was created in`;
  return originCwd
    ? {
        code: "native_session_root_changed",
        note: `${kept} (${originCwd}), and this run works in ${cwd}; a new session starts instead`,
      }
    : {
        code: "native_session_root_unknown",
        note: `${kept}, and that folder was not recorded for the saved session; a new session starts instead`,
      };
}

/** Whether recorded work was done in the tree `cwd` names now. The folder recorded for its
 * session is a real path already: resolving it again would follow a link that took the
 * folder's place later. Work without that record has only the name of its root. */
export function sameTree(
  work: { capsule: { originCwd?: string } | null; root: string | null },
  cwd: string,
): boolean {
  const recorded = work.capsule?.originCwd;
  return recorded ? recorded === realFolder(cwd) : samePath(work.root, cwd);
}

/** Whether recorded work was, or may have been, done outside `cwd`: in another tree, or by a
 * session of this harness that belongs to another or an unrecorded folder. */
export function workedElsewhere(
  adapter: ResumeRootAdapter,
  work: { capsule: { harness: string; originCwd?: string } | null; root: string | null },
  cwd: string,
): boolean {
  const { capsule } = work;
  if (!sameTree(work, cwd)) return true;
  return (
    capsule?.harness === adapter.id && resumeRootRefusal(adapter, capsule.originCwd, cwd) !== null
  );
}

/** Whether a saved session of this harness belongs to another or an unrecorded folder. */
export function boundElsewhere(
  adapter: ResumeRootAdapter | undefined,
  session: { originCwd?: string } | undefined,
  cwd: string,
): boolean {
  return Boolean(adapter && session && resumeRootRefusal(adapter, session.originCwd, cwd));
}

/** Tell the run why its saved session is not resumed. */
export function discloseRootRefusal(
  emit: Parameters<typeof emitMoveCustodyStatus>[0],
  harnessId: string,
  { code, note }: ResumeRootRefusal,
  attemptId?: string,
): void {
  emitMoveCustodyStatus(emit, harnessId, note, { code }, attemptId);
}
