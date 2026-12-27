import type { HarnessContinuityCapability } from "./adapter.js";

/** A completed try whose resume RPC was refused before dispatch and whose resolved
 * store provably lacks the requested native_session_id. Neither fact alone suffices. */
export const RESUME_SESSION_MISSING = "resume_session_missing";

/**
 * The session store of a CLI whose resume answers a missing session with a new, empty one
 * under the requested id. Such a CLI echoes the id either way, so nothing it reports can show
 * that the history was there: the engine compares this store with the session's own record
 * before it resumes, and otherwise continues from the recorded work in a new session.
 * It says where a session is; it never moves one to another account (`continuity`).
 */
export interface ResumeStoreCapability {
  /** The history file a resume started in `ref.cwd` with this env would read. The adapter
   * looks at names and times only and never opens the history. */
  locate: HarnessContinuityCapability["locate"];
  /** What a thread's ordinary in-place turn takes from its lane's env, so that its session is
   * kept where the thread's other turns resume it. HOME, login and settings stay the account's.
   * Asked only for an account with a folder of its own (`isolation_locator`). */
  laneEnv(lane: Record<string, string>): Record<string, string>;
}
