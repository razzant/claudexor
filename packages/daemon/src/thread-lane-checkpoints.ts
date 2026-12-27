import type {
  ContinuityDisclosure,
  LaneCheckpoint,
  Session,
  Thread,
  ThreadTurn,
} from "@claudexor/schema";
import {
  ContinuityDisclosure as ContinuityDisclosureSchema,
  LaneCheckpoint as LaneCheckpointSchema,
  Session as SessionSchema,
  Thread as ThreadSchema,
  ThreadTurn as ThreadTurnSchema,
} from "@claudexor/schema";
import { newId, nowIso } from "@claudexor/util";
import type { ThreadMutation } from "./thread-store-support.js";

/**
 * Pure lane-checkpoint helpers (INV-137). Extracted from `threads.ts` so the
 * store file stays under the new-file complexity cap (INV-124); the ThreadStore
 * owns journaling/commit, these just build + query the checkpoint rows.
 *
 * A lane is a (thread, harness, profile) triple; its checkpoint is the last turn
 * it has SEEN (it produced it, or a continuation packet hydrated it up to there).
 */

/** Composite lane id `<thread>::<harness>::<profileOrDefault>` — the row identity. */
export function laneId(threadId: string, harnessId: string, profileId: string | null): string {
  return `${threadId}::${harnessId}::${profileId ?? "default"}`;
}

/** Build (and validate) a checkpoint row advancing a lane to `turnId`. */
export function makeLaneCheckpoint(
  threadId: string,
  harnessId: string,
  profileId: string | null,
  turnId: string,
): LaneCheckpoint {
  return LaneCheckpointSchema.parse({
    id: laneId(threadId, harnessId, profileId),
    thread_id: threadId,
    harness_id: harnessId,
    profile_id: profileId,
    turn_id: turnId,
    updated_at: nowIso(),
  });
}

/** The last turn a lane has seen, or null when the lane never ran. */
export function findLaneCheckpoint(
  checkpoints: readonly LaneCheckpoint[],
  threadId: string,
  harnessId: string,
  profileId: string | null,
): string | null {
  const id = laneId(threadId, harnessId, profileId);
  return (
    checkpoints.find((c) => c.id === id && (c.profile_id ?? null) === profileId)?.turn_id ?? null
  );
}

function agreedMark(holders: readonly Session[], checkpoints: readonly LaneCheckpoint[]) {
  const [seen, ...others] = holders.map((s) =>
    checkpoints.find(
      (c) =>
        c.thread_id === s.thread_id &&
        c.harness_id === s.harness_id &&
        (c.profile_id ?? null) === (s.profile_id ?? null),
    ),
  );
  return others.every((mark) => mark?.turn_id === seen?.turn_id) ? seen : undefined;
}

/**
 * The marks once `session` is recorded on its lane (INV-137). A mark belongs to a session: the last
 * turn it has seen, and when that was answered. So the lane now stands at `answeredTurnId`. When the
 * session has only started, it brings the mark it had on the lanes that held it. It has none if it is
 * new to the thread or if those lanes differ, and is then told the whole thread. A mark that another
 * session left on this lane goes, and so do those of the lanes that lost this one.
 */
export function sessionMarks(
  session: Session,
  holders: readonly Session[],
  checkpoints: readonly LaneCheckpoint[],
  answeredTurnId: string | null | undefined,
): Required<Pick<ThreadMutation, "checkpoints" | "unseen">> {
  const laneOf = ({ thread_id, harness_id, profile_id }: Session) => ({
    id: laneId(thread_id, harness_id, profile_id ?? null),
    thread_id,
    harness_id,
  });
  const lane = laneOf(session);
  const profileId = session.profile_id ?? null;
  const agreed = agreedMark(holders, checkpoints);
  const mark = answeredTurnId
    ? makeLaneCheckpoint(lane.thread_id, lane.harness_id, profileId, answeredTurnId)
    : agreed && { ...agreed, id: lane.id, profile_id: profileId };
  return {
    checkpoints: mark ? [mark] : [],
    unseen: [session, ...holders].map(laneOf).filter(({ id }) => id !== mark?.id),
  };
}

/** Stamp a turn's continuity disclosure (validated), returning the next turn. */
export function stampContinuity(turn: ThreadTurn, disclosure: ContinuityDisclosure): ThreadTurn {
  return ThreadTurnSchema.parse({
    ...turn,
    continuity: ContinuityDisclosureSchema.parse(disclosure),
  });
}

/** harnessId -> the session a turn may resume. The engine boundary re-verifies its profile
 * and, for a harness that binds a session to its folder, `originCwd`. */
export type ResumeMap = Record<
  string,
  { sessionId: string; profileId: string | null; originCwd?: string }
>;

function resumable(sessionId: string, session: Session): ResumeMap[string] {
  return {
    sessionId,
    profileId: session.profile_id ?? null,
    ...(session.origin_cwd === undefined ? {} : { originCwd: session.origin_cwd }),
  };
}

/** The session that goes on, among those of one lane or one harness: the live one updated last. A
 * lane has two live ones when the unnamed login got the id of an account with a session there. */
export function latestLive(sessions: readonly Session[]): Session | undefined {
  let latest: Session | undefined;
  for (const s of sessions)
    if (s.state === "live" && s.native_session_id && !(latest && latest.updated_at >= s.updated_at))
      latest = s;
  return latest;
}

/**
 * Native resume map for a thread (INV-135).
 * Resume never crosses credential profiles — a session recorded under one
 * profile (or the null engine default) is eligible ONLY for a turn running as
 * exactly that profile; the entry carries its profile so the engine boundary
 * re-verifies against the RESOLVED profile (preflight rotation may differ).
 */
export function resumeMapFrom(
  sessions: readonly Session[],
  threadId: string,
  profileId: string | null,
): ResumeMap {
  return resumeMapAutoFrom(
    sessions.filter((s) => (s.profile_id ?? null) === profileId),
    threadId,
  );
}

/**
 * The thread's durable per-harness ACCOUNT BINDINGS (unified account model,
 * D-U1 order 2): the account an UNPINNED turn stays on — derived from the
 * lane evidence the thread already persists (its latest live session, else
 * its latest lane checkpoint, per harness), never a second hand-maintained
 * record. Null-profile lanes (unmigrated legacy state) bind nothing.
 */
export function accountBindingsFrom(
  sessions: readonly Session[],
  checkpoints: readonly LaneCheckpoint[],
  threadId: string,
): Record<string, string> {
  const bindings: Record<string, string> = {};
  const freshest: Record<string, string> = {};
  const consider = (harnessId: string, profileId: string | null, updatedAt: string): void => {
    if (!profileId) return;
    const seen = freshest[harnessId];
    if (seen !== undefined && seen >= updatedAt) return;
    freshest[harnessId] = updatedAt;
    bindings[harnessId] = profileId;
  };
  for (const s of sessions) {
    if (s.thread_id !== threadId || s.state !== "live") continue;
    consider(s.harness_id, s.profile_id ?? null, s.updated_at);
  }
  for (const c of checkpoints) {
    if (c.thread_id !== threadId) continue;
    consider(c.harness_id, c.profile_id ?? null, c.updated_at);
  }
  return bindings;
}

/**
 * Native resume map for an UNPINNED thread turn: the latest live session per
 * harness REGARDLESS of profile. Each entry carries its own profile, and the
 * engine boundary (`resumeSessionForProfile`) re-verifies it against the
 * RESOLVED account, so a pool switch away from the recorded account starts
 * fresh instead of crossing profiles (INV-135/137).
 */
export function resumeMapAutoFrom(sessions: readonly Session[], threadId: string): ResumeMap {
  const map: ResumeMap = {};
  const ofThread = sessions.filter((s) => s.thread_id === threadId);
  for (const harness of new Set(ofThread.map((s) => s.harness_id))) {
    const session = latestLive(ofThread.filter((s) => s.harness_id === harness));
    if (session?.native_session_id) map[harness] = resumable(session.native_session_id, session);
  }
  return map;
}

/** A legacy merge may have put several SIDs on one lane, or one SID on
 * lanes that disagree. Hydrate before the first write in either case. */
export function unambiguousCheckpoints(
  sessions: readonly Session[],
  checkpoints: readonly LaneCheckpoint[],
) {
  const key = (s: Session | LaneCheckpoint) =>
    JSON.stringify([s.thread_id, s.harness_id, s.profile_id ?? null]);
  const owner = new Map<string, string | null>();
  const holders = new Map<string, Session[]>();
  for (const s of sessions) {
    if (s.state !== "live" || !s.native_session_id) continue;
    const id = key(s);
    const sid = JSON.stringify([s.thread_id, s.harness_id, s.native_session_id]);
    const rows = holders.get(sid) ?? [];
    rows.push(s);
    holders.set(sid, rows);
    owner.set(
      id,
      owner.has(id) && owner.get(id) !== s.native_session_id ? null : s.native_session_id,
    );
  }
  for (const rows of holders.values()) {
    if (rows.length < 2) continue;
    if (!agreedMark(rows, checkpoints) || rows.some((s) => owner.get(key(s)) === null))
      for (const s of rows) owner.set(key(s), null);
  }
  return checkpoints.filter((c) => owner.get(key(c)) !== null);
}

/** Move the default login to its row (or back on downgrade), in one write.
 * Preserve entity ids and dates in both directions. Select the session first,
 * then carry only what it saw on its ORIGINAL lane. The other lane may have
 * a more recent answer, even when this one just started and saw nothing.
 * A mark without any session still records the account of a legacy answer. */
export function migrateProfileContinuityMutation(
  sessions: readonly Session[],
  checkpoints: readonly LaneCheckpoint[],
  harnessId: string,
  from: string | null,
  to: string | null,
): Required<Pick<ThreadMutation, "sessions" | "checkpoints" | "unseen">> {
  type Lanes = { rows: Session[]; source?: LaneCheckpoint; target?: LaneCheckpoint };
  const byThread = new Map<string, Lanes>();
  const group = (id: string): Lanes => {
    const lanes = byThread.get(id) ?? { rows: [] };
    byThread.set(id, lanes);
    return lanes;
  };
  for (const s of sessions) {
    const profile = s.profile_id ?? null;
    if (s.harness_id === harnessId && (profile === from || profile === to))
      group(s.thread_id).rows.push(s);
  }
  for (const c of checkpoints) {
    if (c.harness_id !== harnessId) continue;
    if ((c.profile_id ?? null) === from) group(c.thread_id).source = c;
    if ((c.profile_id ?? null) === to) group(c.thread_id).target = c;
  }
  const moved: Session[] = [];
  const marks: LaneCheckpoint[] = [];
  const unseen: NonNullable<ThreadMutation["unseen"]> = [];
  for (const [threadId, { rows, source, target }] of byThread) {
    const winner = latestLive(rows);
    for (const row of rows) {
      const retire = row.state === "live" && row !== winner;
      if ((row.profile_id ?? null) === from || retire)
        moved.push(SessionSchema.parse({ ...(retire ? staleSession(row) : row), profile_id: to }));
    }
    let mark = !target || (source && source.updated_at > target.updated_at) ? source : target;
    if (winner) {
      const candidates = [source, target].filter((c): c is LaneCheckpoint => !!c);
      const safe = unambiguousCheckpoints(rows, candidates);
      const otherHolders = rows.filter(
        (r) =>
          r !== winner && r.state === "live" && r.native_session_id === winner.native_session_id,
      );
      mark = agreedMark([winner, ...otherHolders], safe);
      // Keep the legacy mirror only when it actually names the same answer.
      if (source && source.turn_id !== mark?.turn_id)
        unseen.push({ id: source.id, thread_id: threadId, harness_id: harnessId });
    }
    if (!mark && target) unseen.push({ id: target.id, thread_id: threadId, harness_id: harnessId });
    if (
      mark &&
      mark !== target &&
      (to === null || mark.turn_id !== target?.turn_id || mark.updated_at !== target.updated_at)
    )
      marks.push(
        LaneCheckpointSchema.parse({
          ...mark,
          id: laneId(threadId, harnessId, to),
          profile_id: to,
        }),
      );
  }
  return { sessions: moved, checkpoints: marks, unseen };
}

/**
 * Credential-profile deletion mutation (INV-135): clear every matching scalar
 * thread pin (pins predate a harness discriminator, so any harness's pin at
 * the id clears rather than leave an unrunnable route) and stale the deleted
 * account's live sessions.
 */
export function invalidateCredentialProfileMutation(
  threads: readonly Thread[],
  sessions: readonly Session[],
  harnessId: string,
  profileId: string,
): { threads: Thread[]; sessions: Session[] } {
  const now = nowIso();
  return {
    threads: threads
      .filter((thread) => thread.credential_profile_id === profileId)
      .map((thread) =>
        ThreadSchema.parse({ ...thread, credential_profile_id: null, updated_at: now }),
      ),
    sessions: sessions
      .filter(
        (session) =>
          session.harness_id === harnessId &&
          session.profile_id === profileId &&
          session.state === "live",
      )
      .map(staleSession),
  };
}

/** Mark a session row stale (its profile was deleted): drop the resumable id. */
export function staleSession(session: Session): Session {
  return SessionSchema.parse({
    ...session,
    native_session_id: null,
    resume_kind: "none",
    state: "stale",
    updated_at: nowIso(),
  });
}

/**
 * Build (and validate) the native-session row a harness emitted, keyed by
 * (thread, harness, PROFILE) so profile B's session never overwrites A's row
 * (an A→B→A sequence resumes A's own native conversation; the null engine
 * default is its own row). `existing` is the current row for that lane, if any.
 */
export function makeSessionRecord(
  existing: Session | undefined,
  threadId: string,
  harnessId: string,
  nativeSessionId: string,
  observedModel: string | null | undefined,
  profileId: string | null,
  originCwd?: string,
): Session {
  const now = nowIso();
  return SessionSchema.parse({
    ...(existing ?? {
      id: newId("se"),
      thread_id: threadId,
      harness_id: harnessId,
      created_at: now,
    }),
    profile_id: profileId,
    native_session_id: nativeSessionId,
    last_observed_model:
      observedModel ||
      (existing?.native_session_id === nativeSessionId ? existing.last_observed_model : null),
    // The engine names the folder on every record; an earlier session's never stands in for it.
    origin_cwd: originCwd,
    resume_kind: "resume_by_id",
    state: "live",
    updated_at: now,
  });
}
