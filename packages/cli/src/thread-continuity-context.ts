import type { RunInput, ThreadContinuityContext } from "@claudexor/orchestrator";
import { reconcileClaudeMove } from "@claudexor/harness-claude";
import type { ContinuityDisclosure, CredentialProfile } from "@claudexor/schema";
import { projectRuntimeDir } from "@claudexor/util";
import { harnessHomeEnv, laneHomeDir } from "@claudexor/workspace";

/** The thread-store reads this projection needs; narrower than the whole store. */
export interface ThreadContinuitySource {
  getThread(threadId: string): { run_ids: readonly string[] } | undefined;
  /** In insertion order, which can differ from run order. */
  turnsFor(threadId: string): ReadonlyArray<{
    id: string;
    prompt: string;
    run_id: string | null;
  }>;
  laneCheckpointsForThread(threadId: string): ReadonlyArray<{
    harness_id: string;
    profile_id: string | null;
    turn_id: string;
  }>;
}

/** HTTP reserves a turn at enqueue. A socket caller may create it only at
 * launch. Both the journal writer and SQL append run_ids at bindTurnRun.
 * Imported turns predating that list keep their stored order. With gaps in
 * either direction no checkpoint proves which prefix a session received. */
function boundTurns(threads: ThreadContinuitySource, threadId: string) {
  const runs = threads.getThread(threadId)?.run_ids ?? [];
  const order = new Map(runs.map((run, index) => [run, index]));
  const seen = new Set<string>();
  const turns: { id: string; prompt: string; runId: string }[] = [];
  let complete = order.size === runs.length;
  for (const { id, prompt, run_id: runId } of threads.turnsFor(threadId)) {
    if (runId == null) continue;
    if (!order.has(runId) || seen.has(runId)) complete = false;
    turns.push({ id, prompt, runId });
    seen.add(runId);
  }
  for (const runId of order.keys()) {
    if (seen.has(runId)) continue;
    // Preserve the recorded answer even if the original prompt row was lost.
    complete = false;
    turns.push({ id: `missing-turn:${runId}`, prompt: "[Original prompt unavailable]", runId });
  }
  turns.sort((a, b) => (order.get(a.runId) ?? -1) - (order.get(b.runId) ?? -1));
  return { turns, complete };
}

type ResumeMap = NonNullable<RunInput["resumeSessions"]>;

/**
 * Native resume inputs for one thread run (unified account model): a PINNED
 * turn resumes only the pin's own sessions; an UNPINNED turn gets the latest
 * session per harness plus the thread's durable account bindings — the engine
 * boundary re-verifies each session against the RESOLVED holder. A verified
 * transfer may change the holder (INV-135, D-U1 order pin → binding → pool).
 */
export function threadRunResumeInputs(
  threads: {
    resumeMap(threadId: string, profileId: string | null): ResumeMap;
    resumeMapAuto(threadId: string): ResumeMap;
    accountBindings(threadId: string): Record<string, string>;
  },
  threadId: string | undefined,
  requestedProfileId: string | null,
): {
  resumeSessions?: ResumeMap;
  threadAccountBindings?: Record<string, string>;
} {
  if (!threadId) return {};
  if (requestedProfileId)
    return { resumeSessions: threads.resumeMap(threadId, requestedProfileId) };
  return {
    resumeSessions: threads.resumeMapAuto(threadId),
    threadAccountBindings: threads.accountBindings(threadId),
  };
}

/** What the engine disclosed of a turn's lane (INV-137), as the thread store keeps it. */
export function turnContinuityRecord({
  kind,
  packetTurns,
  summarized,
  laneSwitchedFrom: from,
  degraded,
}: Parameters<NonNullable<RunInput["onContinuityResolved"]>>[1]): ContinuityDisclosure {
  return {
    kind,
    packet_turns: packetTurns,
    summarized,
    lane_switched_from: from && { harness_id: from.harness, profile_id: from.profileId },
    ...(degraded ? { degraded } : {}),
  };
}

/** Reconcile all exact Claude IDs on this thread, including a lane displaced
 * by a packet. Publication may replace an older checkpoint, never a newer one; a lane without
 * one has seen no turn, whatever session it holds. The moved session keeps the last turn it had
 * seen, so its next turn is told the one it moved in. */
export async function reconcileClaudeThread(
  threads: Parameters<typeof threadRunResumeInputs>[0] &
    ThreadContinuitySource & {
      sessionsForThread(
        threadId: string,
      ): ReadonlyArray<{ harness_id: string; native_session_id: string | null }>;
      recordSession(
        threadId: string,
        harness: string,
        sessionId: string,
        model: string | null,
        holder: string | null,
      ): void;
    },
  threadId: string | undefined,
  current?: (harness: string, profile: string | null) => boolean,
  registry?: { profiles: readonly CredentialProfile[]; repoRoot: string },
): Promise<void> {
  if (!threadId) return;
  const sessions = new Set(
    threads
      .sessionsForThread(threadId)
      .flatMap(({ harness_id, native_session_id }) =>
        harness_id === "claude" && native_session_id ? [native_session_id] : [],
      ),
  );
  for (const sid of sessions)
    await reconcileClaudeMove(sid, undefined, (move) => {
      if (move.threadId !== threadId) return false;
      const { turns, complete } = boundTurns(threads, threadId);
      if (!complete) return false;
      const index = turns.findIndex((row) => row.id === move.turnId && row.runId === move.runId);
      if (index < 0) return false;
      const to = move.target.holderProfileId;
      if (current && !current("claude", to)) return false;
      // The current turn can start after this id was reassigned. Even an already
      // recorded session would acknowledge publication and release the backup.
      if (registry) {
        const { profiles, repoRoot } = registry;
        const row = profiles.find((p) => p.harness_id === "claude" && p.profile_id === to);
        if (!row || row.credential_kind === "api_key") return false;
        let store = row.isolation_locator;
        if (row.credential_kind === "oauth_token") {
          const home = laneHomeDir(projectRuntimeDir(repoRoot), threadId, "claude", to);
          store = harnessHomeEnv(home).CLAUDE_CONFIG_DIR;
        }
        if (!store || !move.matchesStore(store)) return false;
      }
      if (threads.resumeMap(threadId, to).claude?.sessionId === sid) return true;
      const checkpoint = threads
        .laneCheckpointsForThread(threadId)
        .find((row) => row.harness_id === "claude" && row.profile_id === to);
      if (checkpoint) {
        const last = turns.findIndex((row) => row.id === checkpoint.turn_id);
        if (last < 0 || last >= index) return false;
      }
      threads.recordSession(threadId, "claude", sid, null, to);
      return true;
    });
}

/**
 * Continuity facts for one thread turn (INV-137): the prior turns the engine
 * builds its delta packet from, plus every lane checkpoint of the thread.
 *
 * Only a thread run has any — a one-shot has no conversation to continue, so
 * this returns undefined and the engine hydrates nothing. A run given a thread
 * but no turn creates its turn at its start, after this read: every turn already
 * in the thread comes before it, in the thread's own order.
 *
 * Lives here rather than inline in `claudexord.ts` because it is a pure
 * thread-store projection with no daemon lifecycle in it, and `claudexord.ts`
 * is a tracked complexity-ratchet file (INV-124) whose job is wiring.
 */
export function threadContinuityContext(input: {
  threads: ThreadContinuitySource;
  threadId: string | null | undefined;
  turnId: string | null | undefined;
  profileId: string | null;
  recordedRunDir?: ThreadContinuityContext["recordedRunDir"];
}): ThreadContinuityContext | undefined {
  const { threads, threadId, turnId, profileId, recordedRunDir } = input;
  if (!threadId) return undefined;
  const { turns, complete } = boundTurns(threads, threadId);
  const current = turns.findIndex((t) => t.id === turnId);
  const priorTurns =
    current < 0 ? turns : complete ? turns.slice(0, current) : turns.filter((t) => t.id !== turnId);
  const order = new Map(priorTurns.map(({ id }, i) => [id, i]));
  return {
    turnId: turnId ?? null,
    profileId,
    recordedRunDir,
    priorTurns,
    ...(!complete ? { incompleteOrder: true as const } : {}),
    // Latest marked turn first, by execution order. A migrated login can also have a
    // mirror without a profile id. Neither the order of writes nor their dates prove who answered.
    laneCheckpoints: (complete ? [...threads.laneCheckpointsForThread(threadId)] : [])
      .sort(
        (a, b) =>
          (order.get(b.turn_id) ?? -1) - (order.get(a.turn_id) ?? -1) ||
          Number(!a.profile_id) - Number(!b.profile_id),
      )
      .map((c) => ({
        harness: c.harness_id,
        profileId: c.profile_id ?? null,
        turnId: c.turn_id,
      })),
  };
}
