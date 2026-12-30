/**
 * One shape, one wording and one reader for the engine's own status line of a run that got a
 * folder where an earlier run may still have a process: the check for one could not finish, or
 * could not tell whether that run worked there (#888). So the text claims neither. A process that
 * is found refuses the start instead.
 */
const PHASE = "workspace.previous_run_unconfirmed";
const REVERT_PHASE = "workspace.revert_unavailable";
const NAMED_RUNS = 5;

/** The `harness.event` payload that names those earlier runs. */
export function previousRunUnconfirmed(runs: readonly string[]) {
  const more = runs.length > NAMED_RUNS ? ` and ${runs.length - NAMED_RUNS} more` : "";
  const named = `${runs.length === 1 ? "run" : "runs"} ${runs.slice(0, NAMED_RUNS).join(", ")}${more}`;
  return {
    type: "status",
    source: "claudexor",
    phase: PHASE,
    title: "Previous run not confirmed stopped",
    text:
      `Claudexor could not rule out that ${named}, from before the engine restarted, left a ` +
      "process working in this folder. If so, it may still change files here.",
  };
}

export function revertUnavailable(reason: string) {
  return {
    type: "status",
    source: "claudexor",
    phase: REVERT_PHASE,
    title: "Revert unavailable",
    text: `Revert is unavailable for this turn. ${reason}`,
  };
}

export function isWorkspaceWarning(payload: Record<string, unknown>): boolean {
  const { type, source, phase } = payload;
  return type === "status" && source === "claudexor" && (phase === PHASE || phase === REVERT_PHASE);
}

/** The original public predicate recognizes only the earlier-run warning. */
export function isPreviousRunUnconfirmed(payload: Record<string, unknown>): boolean {
  return payload["phase"] === PHASE && isWorkspaceWarning(payload);
}
