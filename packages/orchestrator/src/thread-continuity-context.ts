/**
 * Continuity facts the daemon hands the engine for a thread turn (INV-137).
 * Cheap thread-store data only; the engine reads prior outputs + git anchor
 * itself (it owns the artifact store) and does the checkpoint math.
 */
export interface ThreadContinuityContext {
  /** The current turn being run; null when the run creates it at its start. */
  turnId: string | null;
  /** Requested credential profile for this run (null = engine default). */
  profileId: string | null;
  /** Prior turns of the thread, in order (EXCLUDES the current turn). */
  priorTurns: Array<{ id: string; prompt: string; runId: string | null }>;
  /** Imported rows and run lineage disagree. Keep the packet, but no prior lane is certain. */
  incompleteOrder?: true;
  /** Where a prior run's files are. Asked only for a run this project's store does not
   * hold: relinking a project leaves its earlier runs in the store that recorded them. */
  recordedRunDir?: (runId: string) => string | undefined;
  /** All lane checkpoints of the thread, the latest answer first (to locate the prior head's lane). */
  laneCheckpoints: Array<{ harness: string; profileId: string | null; turnId: string }>;
}
