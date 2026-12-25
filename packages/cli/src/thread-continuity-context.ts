import type { RunInput, ThreadContinuityContext } from "@claudexor/orchestrator";
import { reconcileClaudeMove } from "@claudexor/harness-claude";
import type { ContinuityDisclosure } from "@claudexor/schema";

/** The thread-store reads this projection needs; narrower than the whole store. */
export interface ThreadContinuitySource {
  getTurn(id: string): { created_at?: string } | undefined;
  turnsFor(threadId: string): ReadonlyArray<{
    id: string;
    prompt: string;
    run_id: string | null;
    created_at: string;
  }>;
  laneCheckpointsForThread(threadId: string): ReadonlyArray<{
    harness_id: string;
    profile_id: string | null;
    turn_id: string;
    updated_at?: string;
  }>;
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
 * by a packet. Publication may replace an older checkpoint, never a newer one. */
export async function reconcileClaudeThread(
  threads: Parameters<typeof threadRunResumeInputs>[0] &
    Pick<ThreadContinuitySource, "turnsFor" | "laneCheckpointsForThread"> & {
      sessionsForThread(
        threadId: string,
      ): ReadonlyArray<{ harness_id: string; native_session_id: string | null }>;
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
      const turns = threads.turnsFor(threadId);
      const index = turns.findIndex((row) => row.id === move.turnId && row.run_id === move.runId);
      if (index < 0) return false;
      const turn = turns[index]!;
      const from = move.source.holderProfileId;
      const to = move.target.holderProfileId;
      const b = threads.resumeMap(threadId, to).claude;
      const checkpoint = threads
        .laneCheckpointsForThread(threadId)
        .find((row) => row.harness_id === "claude" && row.profile_id === to);
      if (b?.sessionId === sid && checkpoint?.turn_id === turn.id) return true;
      if (b || checkpoint) {
        const last = turns.findIndex((row) => row.id === checkpoint?.turn_id);
        if (last < 0 || last >= index) return false;
      }
      threads.recordSession(threadId, "claude", sid, null, to, from, turn.id);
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
  const currentCreatedAt = (turnId && threads.getTurn(turnId)?.created_at) || "";
  return {
    turnId: turnId ?? null,
    profileId,
    recordedRunDir,
    priorTurns: threads
      .turnsFor(threadId)
      .filter(
        (t) =>
          t.id !== turnId &&
          t.run_id != null &&
          (!currentCreatedAt || t.created_at < currentCreatedAt),
      )
      .map((t) => ({ id: t.id, prompt: t.prompt, runId: t.run_id })),
    // Latest first: a turn that left one account before any work can leave two lanes standing
    // at it, and the one recorded last answered it.
    laneCheckpoints: [...threads.laneCheckpointsForThread(threadId)]
      .sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""))
      .map((c) => ({
        harness: c.harness_id,
        profileId: c.profile_id ?? null,
        turnId: c.turn_id,
      })),
  };
}
