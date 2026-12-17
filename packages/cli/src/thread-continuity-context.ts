import type { ThreadContinuityContext } from "@claudexor/orchestrator";
import { reconcileClaudeMove } from "@claudexor/harness-claude";

/** The thread-store reads this projection needs; narrower than the whole store. */
export interface ThreadContinuitySource {
  getTurn(id: string): { created_at?: string } | undefined;
  turnsFor(threadId: string): ReadonlyArray<{
    id: string;
    prompt: string;
    run_id: string | null;
    created_at: string;
  }>;
  laneCheckpointsForThread(
    threadId: string,
  ): ReadonlyArray<{ harness_id: string; profile_id: string | null; turn_id: string }>;
}

/**
 * Native resume inputs for one thread run (unified account model): a PINNED
 * turn resumes only the pin's own sessions; an UNPINNED turn gets the latest
 * session per harness plus the thread's durable account bindings — the engine
 * boundary re-verifies every cached session against the RESOLVED account, so
 * resume never crosses profiles (INV-135, D-U1 order pin → binding → pool).
 */
export function threadRunResumeInputs(
  threads: {
    resumeMap(
      threadId: string,
      profileId: string | null,
    ): Record<string, { sessionId: string; profileId: string | null }>;
    resumeMapAuto(
      threadId: string,
    ): Record<string, { sessionId: string; profileId: string | null }>;
    accountBindings(threadId: string): Record<string, string>;
  },
  threadId: string | undefined,
  requestedProfileId: string | null,
): {
  resumeSessions?: Record<string, { sessionId: string; profileId: string | null }>;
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

/** Retry the old turn's existing publication, only against the same binding. */
export async function reconcileClaudeThread(
  threads: Parameters<typeof threadRunResumeInputs>[0] &
    Pick<ThreadContinuitySource, "turnsFor" | "laneCheckpointsForThread"> & {
      recordSession(
        threadId: string,
        harness: string,
        sessionId: string,
        model: string | null,
        holder: string | null,
        movedFrom: string | null,
        turnId: string,
      ): void;
    },
  threadId: string | undefined,
): Promise<void> {
  if (!threadId) return;
  const sid = threads.resumeMapAuto(threadId).claude?.sessionId;
  if (!sid) return;
  await reconcileClaudeMove(sid, undefined, (move) => {
    if (move.threadId !== threadId) return false;
    const turns = threads.turnsFor(threadId);
    const turn = turns.find((row) => row.id === move.turnId && row.run_id === move.runId);
    if (!turn) return false;
    const from = move.source.holderProfileId;
    const to = move.target.holderProfileId;
    const a = threads.resumeMap(threadId, from).claude;
    const b = threads.resumeMap(threadId, to).claude;
    const checkpoint = threads
      .laneCheckpointsForThread(threadId)
      .find((row) => row.harness_id === "claude" && row.profile_id === to);
    if (b?.sessionId === sid && checkpoint?.turn_id === turn.id) return true;
    if (
      a?.sessionId !== sid ||
      (b && b.sessionId !== sid) ||
      (checkpoint &&
        !turns.some((row) => row.id === checkpoint.turn_id && row.created_at <= turn.created_at))
    )
      return false;
    threads.recordSession(threadId, "claude", sid, move.target.requestedModel, to, from, turn.id);
    return true;
  });
}

/**
 * Continuity facts for one thread turn (INV-137): the prior turns the engine
 * builds its delta packet from, plus every lane checkpoint of the thread.
 *
 * Only a BOUND thread turn has any — a non-thread one-shot has no conversation
 * to continue, so this returns undefined and the engine hydrates nothing.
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
}): ThreadContinuityContext | undefined {
  const { threads, threadId, turnId, profileId } = input;
  if (!threadId || !turnId) return undefined;
  const currentCreatedAt = threads.getTurn(turnId)?.created_at ?? "";
  return {
    turnId,
    profileId,
    priorTurns: threads
      .turnsFor(threadId)
      .filter(
        (t) =>
          t.id !== turnId &&
          t.run_id != null &&
          (!currentCreatedAt || t.created_at < currentCreatedAt),
      )
      .map((t) => ({ id: t.id, prompt: t.prompt, runId: t.run_id })),
    laneCheckpoints: threads.laneCheckpointsForThread(threadId).map((c) => ({
      harness: c.harness_id,
      profileId: c.profile_id ?? null,
      turnId: c.turn_id,
    })),
  };
}
