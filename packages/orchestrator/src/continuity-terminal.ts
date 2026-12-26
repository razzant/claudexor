/**
 * The terminal `resumable` block (INTERFACES §2): present on every terminal
 * whose WORK is unfinished and can be continued — non-success lifecycles and
 * `succeeded` runs whose work state is `needs_input`/`incomplete`. The attempt
 * loop decides it (`InRunContinuity.finish`); this owner materializes it as
 * `final/resumable.yaml` and the payload fragment every terminal event carries,
 * so no lane re-derives the block.
 */
import { dirname, join } from "node:path";
import type { ArtifactStore, RunPaths } from "@claudexor/artifact-store";
import { EffortPreferenceRejectedError } from "@claudexor/core";
import { readRunEvents } from "@claudexor/event-log";
import {
  engineClockAbortReason,
  type EffortResolution,
  type HarnessRunSpec,
  type PoolAttemptFailure,
  type ResumableCause,
  type RunResumable,
  type WorkState,
} from "@claudexor/schema";
import { runExecutionFacts } from "@claudexor/workspace";
import type { ScopedHarnessHome } from "./delegatedHome.js";
import type { ProducedOmission } from "./producedOmissions.js";

/** A stream receipt can refuse a mode before the task was sent. This is a
 * terminal request fact, not an unavailable account or a spent retry budget. */
export function reasoningModeTerminal(
  spec: Pick<HarnessRunSpec, "reasoning_mode">,
  effort: EffortResolution | undefined,
  moved = false,
): Error | null {
  if ((!spec.reasoning_mode && !moved) || effort?.resolution !== "rejected") return null;
  return Object.assign(
    new EffortPreferenceRejectedError(
      spec.reasoning_mode
        ? `The requested reasoning mode ${spec.reasoning_mode} could not be confirmed; no further try was started`
        : (effort.reason ??
            "Claude could not place the requested effort; no further try was started"),
    ),
    {
      category: "config_error",
      nextActions: [
        "Check that the exact model and serving account support the requested mode before trying again",
      ],
    },
  );
}

export interface ContinuityTerminalFacts {
  attemptId?: string;
  /** Output files that were not saved, with size, reason and any kept original. */
  producedOmitted?: ProducedOmission[];
  /** Its one-shot continuation, when that failed, and the files that one did not save. */
  failedContinuation?: Pick<ContinuityTerminalFacts, "attemptId" | "producedOmitted">;
  /** Every failed try of the attempt with its own account (diagnostic). */
  poolAttempts?: PoolAttemptFailure[];
  /** Some try of the attempt started with an accepted handshake. */
  started?: boolean;
  /** The attempt's own tries did work: an accepted answer, activity, a compaction or an edit.
   * A predecessor's work never counts. */
  worked?: boolean;
  moveStopped?: true;
  resumable?: RunResumable;
  /** Internal snapshot used only if gates/review/arbitration later leave work unfinished. */
  resumableOnFailure?: RunResumable;
}

/** Execution roots without an isolated envelope survive this run (Agent and Ask). */
export function continuityWorkspace(
  envelope: { worktree_path: string; repo_root: string; home_dir: string } | null,
  cwd: string,
  home: Pick<ScopedHarnessHome, "homeDir" | "laneHomeFor"> | null,
): { workspace: RunResumable["workspace"]; disposableRoot?: string } {
  if (!envelope) return { workspace: { kind: "in_place", root: cwd } };
  const disposableRoot = dirname(envelope.home_dir);
  if (envelope.worktree_path !== envelope.repo_root)
    return { workspace: { kind: "none", root: null }, disposableRoot };
  return {
    workspace: { kind: "in_place", root: cwd },
    ...(home?.homeDir && !home.laneHomeFor ? { disposableRoot } : {}),
  };
}

/**
 * A serial Ask chain: a completed winner speaks alone, so no failed attempt's
 * block survives it. Otherwise the newest started attempt whose own recorded
 * activity shows progress (the run log's facts, the successor planner's rule),
 * else the newest started one, carries the run's latest work. A block's
 * `packet` carrier is no such fact: a continued run's later attempt inherits
 * the chain's `acted`. So a fallback that never started, or started and did
 * nothing, cannot evict an earlier carrier. Concurrent candidates keep the
 * first-declared rule below.
 */
export function carryingAttempts<
  T extends ContinuityTerminalFacts & { attemptId: string; status?: string },
>(items: readonly T[], runDir: string): T[] {
  const winner = items.findLast((item) => item.status === "success");
  if (winner) return [winner];
  const { progressed } = runExecutionFacts(readRunEvents(join(runDir, "events.jsonl")).events);
  const started = items.filter((item) => item.started);
  const carrier = started.findLast((item) => progressed.has(item.attemptId)) ?? started.at(-1);
  return carrier ? [carrier] : [...items];
}

/** The first attempt that declared continuation facts speaks for the run. */
export function resumableOf(
  items: ReadonlyArray<ContinuityTerminalFacts>,
  cause?: ResumableCause,
): RunResumable | null {
  const declared = items.find((item) => item.resumable)?.resumable;
  if (declared) return declared;
  if (!cause) return null;
  const completed = items.find((item) => item.resumableOnFailure)?.resumableOnFailure;
  return completed ? { ...completed, cause } : null;
}

/** Write `final/resumable.yaml` when present and return the terminal payload fragment. */
export function resumableTerminal(
  store: ArtifactStore,
  paths: Pick<RunPaths, "finalDir">,
  items: ReadonlyArray<ContinuityTerminalFacts>,
  nonSuccess = false,
): { resumable: RunResumable } | Record<never, never> {
  const resumable = resumableOf(items, nonSuccess ? "other" : undefined);
  if (!resumable) return {};
  store.writeYaml(join(paths.finalDir, "resumable.yaml"), resumable);
  return { resumable };
}

/** Resolve the terminal `resumable` cause of an attempt, or null when the
 * attempt completed cleanly with no unfinished work to carry forward. */
export function finishResumableCause(input: {
  errored: boolean;
  nonSuccess?: boolean;
  aborted: boolean;
  cancelReason: string | null;
  workState: WorkState | null | undefined;
  hasSessionOrWork: boolean;
  lastCause: ResumableCause | null;
}): ResumableCause | null {
  const vetoed =
    input.workState?.state === "needs_input" || input.workState?.state === "incomplete";
  if (
    !input.errored &&
    !input.aborted &&
    !vetoed &&
    (!input.nonSuccess || !input.hasSessionOrWork)
  ) {
    return null;
  }
  if (vetoed) return input.workState?.state === "needs_input" ? "input_required" : "other";
  if (input.aborted) {
    return engineClockAbortReason(input.cancelReason) ? "wall_clock" : "cancelled";
  }
  return input.errored ? (input.lastCause ?? "other") : "other";
}

/**
 * A read-only attempt's continuity finish (receipt, capsule relocation, the
 * resumable block). A throw after the try settled is that attempt's own error:
 * the attempt, its recorded handoff and its telemetry still reach the run's
 * terminal instead of the throw escaping the run with none of them.
 */
export async function finishOrAttemptError<I>(
  continuity: { finish(input: I): Promise<RunResumable | null> },
  input: I,
): Promise<{ resumable: RunResumable | null; error: string | null }> {
  try {
    return { resumable: await continuity.finish(input), error: null };
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    return { resumable: null, error: `continuity finish failed: ${cause}` };
  }
}
