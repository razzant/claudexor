/**
 * Envelope custody of a single-candidate Agent run (A9, PLAN §2.2).
 *
 * Start: a `continueFrom` successor adopts its predecessor's retained envelope
 * (same path, base and files); any other single-candidate mutating run gets a
 * fresh isolated envelope with `live` custody recorded before the harness runs.
 * End: the envelope is kept (`retained`) when the work stopped unfinished
 * (a non-success run terminal, or a needs_input / incomplete report) AND there is
 * something to continue (a tree that differs from its base, or a native
 * session capsule); otherwise it is disposed as before. Race candidates,
 * synthesis, review and in-place envelopes are untouched.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { waitForRead, withinTerminalJobs } from "@claudexor/core";
import { emitBestEffort, type EventLog } from "@claudexor/event-log";
import {
  RunResumable,
  engineClockAbortReason,
  type EnvelopeCustody,
  type ResumableCause,
  type RunOutcomeFacts,
  type WorkspaceEnvelope,
} from "@claudexor/schema";
import {
  absentPath,
  adoptRetainedEnvelope,
  envelopeBaseOf,
  envelopeTreeChanged,
  readEnvelopeCustodyStrict,
  retainForContinuationAsync,
  retainedEnvelopeOfRun,
  throwIfCancelled,
  type CreateEnvelopeOptions,
  type WorkspaceManager,
} from "@claudexor/workspace";
import { orderedAppender } from "@claudexor/util";
import { hasCandidateChanges, type CandidateRun } from "./candidateEvidence.js";
import type { ContinueFromSource } from "./continue-from.js";
import type { ContinuationPlan } from "./continuation-later.js";
import type { AnnouncedRunContext } from "./runTerminalContext.js";
import { safeErrorMessage } from "./runSupport.js";

interface EnvelopeHolder {
  runId: string;
  runDir: string;
}

/** The per-attempt native session capsule file, written by the in-run
 * continuation loop when `started` reports a native session id. */
export function sessionCapsuleFile(attemptDir: string): string {
  return join(attemptDir, "session-capsule.json");
}

/** What the daemon hands a run about continuation (`RunInput.continuation`). */
export interface RunContinuation {
  /** Keep this run's stopped work for `continueFrom`. Only a daemon-owned run
   * sets it: only the daemon admits a successor or discards a kept envelope. */
  retain: boolean;
  /** The predecessor's retained envelope this run adopts (`continueFrom`). */
  adopt?: EnvelopeCustody | null;
  /** The predecessor whose work the first candidate attempt continues
   * (`continueFrom`); consumed by that attempt (`continue-from.ts`). */
  from?: ContinueFromSource | null;
  /** What that consumed plan leaves for a later fallback or checkpoint attempt. */
  planned?: ContinuationPlan | null;
  /** Called when an unfinished keepable envelope cannot be checked or retained
   * before restart, so Continue refuses until recovery instead of starting fresh. */
  onRetentionUnconfirmed?: (runId: string) => void;
}

/**
 * The custody hooks of one run's candidate slot: `envelope` creates (or, for a
 * `continueFrom` successor, adopts) the candidate's envelope; `settle` keeps or
 * stages it until the final run outcome. Only a daemon-owned, single-candidate,
 * mutating run (`keepable`) records custody; every other run keeps today's
 * create/dispose behaviour.
 */
export function forRun(
  input: { continuation?: RunContinuation; signal?: AbortSignal },
  keepable: boolean,
  runId: string,
  paths: { root: string; attemptsDir: string },
  log?: EventLog,
  /** Awaited before an agent starts in a copy that a later run may continue in. */
  onKeepable?: (folder: string) => Promise<void> | undefined,
) {
  const holder: EnvelopeHolder | null =
    input.continuation?.retain && keepable ? { runId, runDir: paths.root } : null;
  const pending = new Map<
    string,
    { wsm: WorkspaceManager; env: WorkspaceEnvelope; runs: readonly (CandidateRun | undefined)[] }
  >();
  /** Envelopes this run adopted from its predecessor (`continueFrom`). */
  const adopted = new Set<string>();
  const finish = async (facts: RunOutcomeFacts) => {
    for (const { wsm, env, runs } of pending.values()) {
      await settleCandidateEnvelope(wsm, env, {
        runId,
        runs,
        signal: input.signal,
        attemptsDir: paths.attemptsDir,
        log,
        facts,
        adopted: adopted.has(env.id),
        onRetentionUnconfirmed: input.continuation?.onRetentionUnconfirmed,
      });
      pending.delete(env.id);
    }
  };
  if (holder && log) {
    log.deferTerminal();
    pendingRuns.set(log, finish);
  }
  return {
    envelope: async (wsm: WorkspaceManager, opts: CreateEnvelopeOptions) => {
      const adopt = holder ? (input.continuation?.adopt ?? null) : null;
      const env = await candidateEnvelope(wsm, holder, adopt, opts);
      const adoptedEnv = Boolean(adopt && env.id === adopt.envelope.id);
      if (adoptedEnv) adopted.add(env.id);
      if (holder) {
        let custody: EnvelopeCustody | null;
        try {
          custody = readEnvelopeCustodyStrict(envelopeBaseOf(env));
        } catch (error) {
          if (adoptedEnv || (!opts.inPlace && opts.workspaceKind !== "directory")) {
            pending.set(env.id, { wsm, env, runs: [] });
          }
          input.continuation?.onRetentionUnconfirmed?.(runId);
          settlementFailed(log, env, "custody", error);
          throw error;
        }
        if (custody?.holder_run_id === holder.runId) {
          pending.set(env.id, { wsm, env, runs: [] });
          const recorded = onKeepable?.(env.worktree_path);
          // A stop does not wait for the record: the copy is settled with the run as usual.
          if (recorded && opts.signal)
            await waitForRead(recorded, opts.signal).finally(() => throwIfCancelled(opts.signal));
          else await recorded;
        }
      }
      return env;
    },
    settle: async (
      wsm: WorkspaceManager,
      env: WorkspaceEnvelope,
      runs: readonly (CandidateRun | undefined)[],
    ) => {
      if (pending.has(env.id)) pending.set(env.id, { wsm, env, runs });
      else await releaseEnvelope(wsm, env, log);
    },
    finish,
  };
}

/**
 * The candidate's envelope: the predecessor's retained envelope when `adopt`
 * hands one over (adoption transfers custody, never deletes), else a new one —
 * with `live` custody when `holder` says this run may keep it.
 */
async function candidateEnvelope(
  wsm: WorkspaceManager,
  holder: EnvelopeHolder | null,
  adopt: EnvelopeCustody | null,
  opts: CreateEnvelopeOptions,
): Promise<WorkspaceEnvelope> {
  if (!holder || opts.inPlace || opts.workspaceKind === "directory") return wsm.create(opts);
  if (adopt) {
    // A stop before adoption leaves the predecessor's custody exactly as it was.
    throwIfCancelled(opts.signal);
    return adoptRetainedEnvelope(adopt, holder);
  }
  return wsm.create({ ...opts, custody: holder });
}

/** Why the candidate's work is unfinished (null = unfinished, cause not known
 * at this layer), or undefined when it finished. */
function unfinishedCause(
  run: CandidateRun | undefined,
  signal: AbortSignal | undefined,
  facts: RunOutcomeFacts,
): ResumableCause | null | undefined {
  if (signal?.aborted) return engineClockAbortReason(signal.reason) ? "wall_clock" : "cancelled";
  const state = run?.telemetry.outcome?.workState?.state;
  if (state === "needs_input") return "input_required";
  if (facts.lifecycle !== "succeeded")
    return facts.reason === "context_capacity_exhausted"
      ? "context_exhausted"
      : (run?.resumable?.cause ?? null);
  return state === "incomplete" ? null : undefined;
}

function treePresent(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if (absentPath(error)) return false;
    throw error;
  }
}

async function worthKeeping(
  env: WorkspaceEnvelope,
  run: CandidateRun | undefined,
  attemptsDir: string,
  adopted: boolean,
): Promise<boolean> {
  // An adopted envelope holds the predecessor's continuable work, whose session
  // capsule lives in the predecessor's run: a successor that stopped unfinished
  // (even before its harness ran) keeps it, with or without a change of its own.
  if (adopted || (run && hasCandidateChanges(run))) return true;
  const attempts = new Set([env.attempt_id, ...(run ? [run.attemptId] : [])]);
  if ([...attempts].some((id) => existsSync(sessionCapsuleFile(join(attemptsDir, id))))) {
    return true;
  }
  const changed = await withinTerminalJobs(() => envelopeTreeChanged(env), [env.worktree_path]);
  if (changed === null) {
    if (!treePresent(env.worktree_path)) return false;
    throw new Error("Git cannot compare the envelope tree with its base");
  }
  return changed;
}

/**
 * Dispose an envelope, disclosing as a dated fact that its release began
 * (#794). The disclosure is the engine's own status line — a `harness.event`
 * whose structural top-level marker is `source: "claudexor"` and
 * `phase: "workspace.release_started"`, never a harness message — so a stream
 * reader on the established event vocabulary parses the envelope like any
 * other journal event. The released envelope's slot is named by the separate
 * `released_attempt_id` field, because `attempt_id` belongs to the adapter
 * attempt history this line must not join. It is emitted from inside the
 * release: `dispose` calls it back after its own kept/no-op choice, so the
 * line is emitted only when the release will act — a kept envelope's no-op
 * disposal is not announced. Best effort: a journal that refuses the line
 * never delays, fails or changes the release.
 */
export async function releaseEnvelope(
  wsm: WorkspaceManager,
  env: WorkspaceEnvelope,
  log: EventLog | undefined,
): Promise<void> {
  const onReleaseStarted = log
    ? () => {
        // Best effort: the release proceeds exactly as without the line.
        try {
          emitBestEffort(log, "harness.event", {
            type: "status",
            source: "claudexor",
            phase: "workspace.release_started",
            released_attempt_id: env.attempt_id,
            envelope_id: env.id,
            title: "workspace release started",
            text: "cleanup of this slot's temporary environment started",
          });
        } catch {
          // Best effort: the release proceeds exactly as without the line.
        }
      }
    : undefined;
  const inPlace = env.worktree_path === env.repo_root;
  const folders =
    !inPlace && env.workspace_kind !== "directory"
      ? [env.worktree_path, env.repo_root]
      : [env.worktree_path];
  await withinTerminalJobs(() => wsm.dispose(env, onReleaseStarted), folders);
}

/** A copy has a slot but no adapter attempt yet. Only a failed removal
 * needs the envelope identity and the path of the entire unfinished base. */
export function directoryProgress(
  log: EventLog,
): NonNullable<CreateEnvelopeOptions["onDirectoryProgress"]> {
  return (slot, id, message) => {
    if (typeof message !== "string")
      return settlementFailed(
        log,
        { id, attempt_id: slot, base: message.base },
        "dispose",
        message.error,
      );
    emitBestEffort(log, "harness.event", {
      type: "status",
      source: "claudexor",
      phase: "workspace.directory_preparation",
      title: `Directory copy [${slot}]`,
      text: message,
    });
  };
}

type SettlementStage = "custody" | "dispose" | "retain" | "resumable";

/**
 * One typed diagnostic for a settlement failure, including disposal before
 * handoff (MCP run detail carries no timeline). It never changes
 * the outcome: its own failure is ignored, and the original error keeps its path.
 * Made aside, it never takes another line's held failure from the run (#704).
 */
function settlementFailed(
  log: EventLog | undefined,
  env: WorkspaceEnvelope | { id: string; attempt_id: string; base: string },
  stage: SettlementStage,
  error: unknown,
): void {
  try {
    if (log)
      emitBestEffort(log, "workspace.settlement_failed", {
        attempt_id: env.attempt_id,
        envelope_id: env.id,
        root: "base" in env ? env.base : env.worktree_path,
        stage,
        cause: safeErrorMessage(error),
      });
  } catch {
    // Best effort: the terminal is still flushed and nothing is retried.
  }
}

/**
 * End of a candidate: keep or dispose its envelope. Only an envelope under
 * this run's `live` custody can be kept, or one it already holds for inspection
 * because an output could not be copied; everything else is disposed exactly
 * as before. Keeping is durable before the run's terminal is reported and is
 * disclosed with a `workspace.retained` event (disk use measured once); a
 * failure at any stage is disclosed as `workspace.settlement_failed`.
 */
async function settleCandidateEnvelope(
  wsm: WorkspaceManager,
  env: WorkspaceEnvelope,
  ctx: {
    runId: string;
    runs: readonly (CandidateRun | undefined)[];
    signal?: AbortSignal;
    attemptsDir: string;
    log?: EventLog;
    facts: RunOutcomeFacts;
    adopted: boolean;
    onRetentionUnconfirmed?: (runId: string) => void;
  },
): Promise<void> {
  let stage: SettlementStage = "custody";
  let kept: Record<string, unknown>;
  try {
    const custody = readEnvelopeCustodyStrict(envelopeBaseOf(env));
    const open = custody?.state === "live" || custody?.continuation_eligible === false;
    if (!custody || !open || custody.envelope.id !== env.id) {
      stage = "dispose";
      return await releaseEnvelope(wsm, env, ctx.log);
    }
    const run = ctx.runs.find((candidate) => candidate?.reviewCwd === env.worktree_path);
    const cause = unfinishedCause(run, ctx.signal, ctx.facts);
    stage = "retain";
    if (cause === undefined || !(await worthKeeping(env, run, ctx.attemptsDir, ctx.adopted))) {
      stage = "dispose";
      return await releaseEnvelope(wsm, env, ctx.log);
    }
    const holder = { runId: custody.holder_run_id, runDir: custody.holder_run_dir };
    // Awaited: the disk-use walk of the kept tree never holds the main thread (#704).
    const retained = await retainForContinuationAsync(env, holder, cause);
    // The terminal `resumable` block (written after this settle) names the kept tree.
    // Deferred terminal payloads share these workspace objects, including a
    // resumableOnFailure promoted by the final budget verdict.
    for (const resumable of [run?.resumable, run?.resumableOnFailure])
      if (resumable)
        Object.assign(resumable.workspace, { kind: "retained_envelope", root: env.worktree_path });
    kept = {
      attempt_id: run?.attemptId ?? env.attempt_id,
      root: env.worktree_path,
      cause,
      bytes: retained.bytes,
    };
  } catch (error) {
    if (stage === "custody" || stage === "retain") ctx.onRetentionUnconfirmed?.(ctx.runId);
    settlementFailed(ctx.log, env, stage, error);
    throw error;
  }
  // The envelope is kept on disk: a journal failure from here on is the run's
  // own, never a failure of this settlement (#704).
  ctx.log?.emit("workspace.retained", kept);
}

const pendingRuns = new WeakMap<EventLog, (facts: RunOutcomeFacts) => Promise<void>>();

/** Lines the run had held or in flight when its verdict's flush began, lost at
 * landing (`lost`): the failure net names them in the terminal it builds (#704). */
export class RunEventsLost extends Error {
  constructor(readonly lost: unknown) {
    super("the run lost events before its verdict was committed");
  }
}

/** Settle custody after the strategy and Delegate budget verdict, before terminal
 * publication. What the run directory holds or still has in flight settles first.
 * On a verdict's flush a landing failure rejects there (`RunEventsLost`), before
 * custody changes or the terminal commits, so it reaches the failure net, which
 * settles custody under its own facts. The net's own flush (`net`) does not reject
 * there: what it meets is either named by the net already or one of the net's own
 * lines, which its terminal does not restate (#704). */
export async function flushContinuationTerminal(
  context: AnnouncedRunContext,
  facts: RunOutcomeFacts,
  net = false,
): Promise<void> {
  await orderedAppender.settledUnder(context.paths.root).catch((error: unknown) => {
    if (!net) throw new RunEventsLost(error);
  });
  const finish = pendingRuns.get(context.log);
  try {
    if (finish) {
      await finish(facts);
      const kept = retainedEnvelopeOfRun(context.paths.root, context.runId);
      const path = join(context.paths.finalDir, "resumable.yaml");
      const resumable = RunResumable.safeParse(context.store.readYaml(path)).data;
      try {
        if (kept && resumable)
          await context.store.writeYamlAsync(path, {
            ...resumable,
            workspace: { kind: "retained_envelope", root: kept.envelope.worktree_path },
          });
      } catch (error) {
        if (kept) settlementFailed(context.log, kept.envelope, "resumable", error);
        throw error;
      }
    }
  } finally {
    pendingRuns.delete(context.log);
    // The held terminal's durable bytes are staged off the request thread
    // first; its verdict is already fixed and its commit stays synchronous.
    await context.log.commitDeferredTerminal();
  }
}
