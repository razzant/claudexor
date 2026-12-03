/**
 * Continuity facts the daemon hands the engine for a thread turn (INV-137).
 * Cheap thread-store data only; the engine reads prior outputs + git anchor
 * itself (it owns the artifact store) and does the checkpoint math.
 */
export interface ThreadContinuityContext {
  /** The current turn being run (the disclosure is stamped here). */
  turnId: string;
  /** Requested credential profile for this run (null = engine default). */
  profileId: string | null;
  /** Prior turns of the thread, in order (EXCLUDES the current turn). */
  priorTurns: Array<{ id: string; prompt: string; runId: string | null }>;
  /** All lane checkpoints of the thread (to locate the prior head's lane). */
  laneCheckpoints: Array<{ harness: string; profileId: string | null; turnId: string }>;
}
