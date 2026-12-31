/**
 * One shape, one wording and one reader for the engine's own status warning
 * when a run's Windows Job had to force-stop descendants that kept running
 * after their root command exited. Emitted before deferred terminal commit so
 * live streams, timelines and compact CLI summaries surface the partial-file
 * warning without changing the strict ControlProcessScope schema.
 */
const PHASE = "process_scope.descendants_stopped";

/** Persisted in `final/process_scope.yaml` (`completeness_reason`) when descendants were pruned. */
export const WINDOWS_JOB_DESCENDANTS_STOPPED_REASON =
  "Windows Job descendants were stopped after command exit; work may be partial; no environment census";

export const PROCESS_SCOPE_DESCENDANTS_STOPPED_TITLE =
  "Background processes force-stopped after command exit";

/** Compact historical timelines retain the title, not the original status phase. */
export function isProcessScopeDescendantsStoppedTitle(title: unknown): boolean {
  return (
    title === PROCESS_SCOPE_DESCENDANTS_STOPPED_TITLE ||
    title === "Background processes force-stopped at run end"
  );
}

export const PROCESS_SCOPE_DESCENDANTS_STOPPED_TEXT =
  "Background processes started by a command were still running after it exited and were " +
  "force-stopped; files they were writing may be partial.";

/** The standard `harness.event` status payload emitted before terminal commit. */
export function processScopeDescendantsStopped() {
  return {
    type: "status",
    source: "claudexor",
    phase: PHASE,
    title: PROCESS_SCOPE_DESCENDANTS_STOPPED_TITLE,
    text: PROCESS_SCOPE_DESCENDANTS_STOPPED_TEXT,
  };
}

/** Whether a `harness.event` payload is that warning: typed fields decide, never prose. */
export function isProcessScopeDescendantsStopped(payload: Record<string, unknown>): boolean {
  return (
    payload["type"] === "status" &&
    payload["source"] === "claudexor" &&
    payload["phase"] === PHASE &&
    payload["harness_id"] == null &&
    payload["harness"] == null &&
    payload["attempt_id"] == null &&
    payload["attemptId"] == null
  );
}
