import type {
  ContinuityDisclosure,
  LaneCheckpoint,
  Session,
  Thread,
  ThreadTurn,
  TurnEnqueueProblem,
} from "@claudexor/schema";
import { Thread as ThreadSchema, ThreadTurn as ThreadTurnSchema } from "@claudexor/schema";
import { newId, nowIso } from "@claudexor/util";
import {
  accountBindingsFrom,
  invalidateCredentialProfileMutation,
  latestLive,
  findLaneCheckpoint,
  makeSessionRecord,
  migrateProfileContinuityMutation,
  resumeMapAutoFrom,
  resumeMapFrom,
  type ResumeMap,
  unambiguousCheckpoints,
  sessionMarks,
  stampContinuity,
  staleSession,
} from "../thread-lane-checkpoints.js";
import { reduceThreadLifecycle, type ThreadLifecycleAction } from "../thread-lifecycle.js";
import { deriveThreadTitle } from "../thread-title.js";
import {
  threadCreationIdempotency,
  turnRunConflict,
  turnIdempotency,
  type ThreadMutation,
  buildNewThread,
  mergeThreadPatch,
} from "../thread-store-support.js";
import { threadWorktreeMutation } from "../thread-worktree-state.js";
import { syncThreadResourceUsesInTx } from "./resource-uses.js";

import type { CreateThreadInput, CreateTurnInput, UpdateThreadInput } from "../threads.js";
import { BlobFiles } from "./blob-files.js";
import { isServedPid, requireServedGeneration } from "./generations.js";
import { lookupIdempotency } from "./idempotency.js";
import { runMutation, type MutationContext } from "./mutation.js";
import { admitTurnClaimInTx, matchTurnStartClaim } from "./start-claims.js";
import { Obligations } from "./obligations.js";
import type { PartitionGeneration } from "./partitions.js";
import { appendEvent } from "./retention.js";
import type { EngineStore } from "./store.js";
import { findThreadCreationAcross } from "./thread-replay.js";
import {
  applyThreadMutation,
  decodeBody,
  hydrateTurn,
  pingThreadHeadInTx,
  prepareThreadMutation,
  readThread,
  readTurn,
  recordTurnRefusalInTx,
  type PreparedThreadMutation,
  type TurnRefusalCause,
} from "./thread-rows.js";

/** Addressed SQL conversation owner. It never loads retained journal history. */
export class SqlThreadStore {
  constructor(
    readonly store: EngineStore,
    readonly blobs: BlobFiles,
    readonly generation: Pick<PartitionGeneration, "pid" | "name" | "epoch">,
    readonly obligations: Obligations,
  ) {}

  private allThreads(): Thread[] {
    return this.store
      .prepare("SELECT body FROM thread WHERE pid=? ORDER BY rowid")
      .all(this.generation.pid)
      .map((row) => decodeBody<Thread>(row as { body: Uint8Array }));
  }
  private allSessions(): Session[] {
    return this.store
      .prepare("SELECT body FROM session WHERE pid=? ORDER BY insertion_ordinal")
      .all(this.generation.pid)
      .map((row) => decodeBody<Session>(row as { body: Uint8Array }));
  }
  private allCheckpoints(): LaneCheckpoint[] {
    return this.store
      .prepare("SELECT body FROM lane_checkpoint WHERE pid=? ORDER BY insertion_ordinal")
      .all(this.generation.pid)
      .map((row) => decodeBody<LaneCheckpoint>(row as { body: Uint8Array }));
  }

  prepare(mutation: ThreadMutation): PreparedThreadMutation {
    requireServedGeneration(this.store, this.generation.pid);
    return prepareThreadMutation(this.blobs, mutation);
  }

  /** Compound project relink and terminal owners compose in their one transaction. */
  applyInTx(tx: MutationContext, prepared: PreparedThreadMutation): void {
    requireServedGeneration(tx, this.generation.pid);
    const time = tx.now().toISOString();
    admitTurnClaimInTx(tx, this.generation.pid, prepared.mutation.idempotency, time);
    tx.changes.blobChanged(...applyThreadMutation(tx, this.generation.pid, prepared, time));
    // The former full entity event consumes sequence, but has no stream row.
    appendEvent(tx, this.generation.pid, { type: "thread.entities_upserted", payload: null, time });
    const touched = new Set([
      ...(prepared.mutation.threads ?? []).map((item) => item.id),
      ...(prepared.mutation.turns ?? []).map((item) => item.thread_id),
      ...(prepared.mutation.sessions ?? []).map((item) => item.thread_id),
      ...(prepared.mutation.checkpoints ?? []).map((item) => item.thread_id),
      ...(prepared.mutation.unseen ?? []).map((item) => item.thread_id),
    ]);
    for (const id of touched) this.pingHeadInTx(tx, id);
    syncThreadResourceUsesInTx(tx, prepared.mutation, this);
  }

  private commit(mutation: ThreadMutation, purge?: Thread): void {
    const prepared = this.prepare(mutation);
    runMutation(this.store, (tx) => {
      this.applyInTx(tx, prepared);
      if (purge)
        this.obligations.create("purge_fs", purge.id, this.generation.pid, { thread: purge });
    });
  }

  pingHeadInTx(tx: MutationContext, threadId: string): void {
    pingThreadHeadInTx(tx, this.blobs, this.generation, threadId);
  }

  pingHead(threadId: string): void {
    requireServedGeneration(this.store, this.generation.pid);
    runMutation(this.store, (tx) => this.pingHeadInTx(tx, threadId));
  }
  revision(threadId: string): number {
    return Number(
      (
        this.store
          .prepare("SELECT head_revision FROM thread WHERE id=? AND pid=?")
          .get(threadId, this.generation.pid) as { head_revision: number } | undefined
      )?.head_revision ?? 0,
    );
  }
  createThread(input: CreateThreadInput): Thread {
    const creation = threadCreationIdempotency(this.generation.name, input.idempotency);
    const existing = this.findThreadCreation(input.idempotency);
    if (existing) return existing;
    const thread = buildNewThread(input);
    if (creation) creation.threadId = thread.id;
    this.commit({ threads: [thread], ...(creation ? { threadCreation: creation } : {}) });
    return thread;
  }

  /** Accepted-creation replay lookup, recovered before mutable path admission. */
  findThreadCreation(
    input: CreateThreadInput["idempotency"],
    exactRequestOnly = false,
  ): Thread | undefined {
    if (!isServedPid(this.store, this.generation.pid)) return undefined;
    return findThreadCreationAcross(this.store, [this.generation], input, exactRequestOnly);
  }

  /** Rename and/or open/close (archive) a thread. */
  updateThread(id: string, patch: UpdateThreadInput): Thread {
    const thread = this.getThread(id);
    if (!thread) throw Object.assign(new Error(`no such thread: ${id}`), { status: 404 });
    if (thread.state === "trashed" || thread.state === "purged") {
      throw Object.assign(new Error(`thread ${id} is ${thread.state}`), {
        status: 409,
        code: `thread_${thread.state}`,
      });
    }
    const next = mergeThreadPatch(thread, patch);
    this.commit({ threads: [next] });
    return next;
  }

  trashThread(id: string): Thread {
    return this.changeLifecycle(id, "trash");
  }

  restoreThread(id: string): Thread {
    return this.changeLifecycle(id, "restore");
  }

  purgeThread(id: string): Thread {
    const thread = this.changeLifecycle(id, "purge");
    // An imported purged conversation may still have filesystem leftovers.
    // Repeating purge preserves its revision and accepted creation bindings.
    if (
      !this.store.prepare("SELECT 1 FROM effect_obligation WHERE kind='purge_fs' AND key=?").get(id)
    ) {
      // A retired thread's accepted inventory cleared with its cleanup, so nothing
      // that reappeared since was exported: this cleanup holds every such byte.
      const held = thread.retirement ? { retirement: thread.retirement, acceptedLane: [] } : {};
      runMutation(this.store, () =>
        this.obligations.create("purge_fs", id, this.generation.pid, { thread, ...held }),
      );
    }
    return thread;
  }

  private changeLifecycle(id: string, action: ThreadLifecycleAction): Thread {
    const thread = this.getThread(id);
    if (!thread) throw Object.assign(new Error(`no such thread: ${id}`), { status: 404 });
    const next = reduceThreadLifecycle(thread, action);
    if (next !== thread) this.commit({ threads: [next] }, action === "purge" ? thread : undefined);
    return next;
  }

  /** Persist the resolved isolated worktree path + base sha for a thread. */
  setThreadWorktree(
    id: string,
    worktreePath: string,
    baseSha: string,
    deliveredThroughRunId?: string,
  ): void {
    const thread = this.getThread(id);
    if (!thread) return;
    this.commit(
      threadWorktreeMutation(
        thread,
        this.sessionsForThread(id),
        worktreePath,
        baseSha,
        deliveredThroughRunId,
      ),
    );
  }

  listThreads(only?: "purged"): Thread[] {
    if (!isServedPid(this.store, this.generation.pid)) return [];
    return this.store
      .prepare(
        `SELECT body FROM thread WHERE pid=? AND state ${only ? "=" : "<>"} 'purged' ORDER BY updated_at DESC,rowid DESC`,
      )
      .all(this.generation.pid)
      .map((row) => decodeBody<Thread>(row as { body: Uint8Array }));
  }
  getThread(id: string): Thread | undefined {
    return isServedPid(this.store, this.generation.pid)
      ? readThread(this.store, this.generation.pid, id)
      : undefined;
  }
  turnsFor(threadId: string): ThreadTurn[] {
    if (!isServedPid(this.store, this.generation.pid)) return [];
    return this.store
      .prepare("SELECT body,prompt_sha FROM turn WHERE thread_id=? AND pid=? ORDER BY ordinal")
      .all(threadId, this.generation.pid)
      .map((row) => hydrateTurn(row as { body: Uint8Array; prompt_sha: string }, this.blobs));
  }
  getTurn(id: string): ThreadTurn | undefined {
    return isServedPid(this.store, this.generation.pid)
      ? readTurn(this.store, this.blobs, this.generation.pid, id)
      : undefined;
  }

  /**
   * Fail-loud prologue for the daemon runner: control-api validates thread/turn
   * ids at the HTTP boundary, but a direct socket caller can pass bogus ids —
   * a silent unbind would orphan the run from its conversation. A typed throw
   * settles the job `failed` instead. Returns the normalized ids.
   */
  assertKnownIds(rawThreadId: unknown, rawTurnId: unknown): { threadId?: string; turnId?: string } {
    const threadId = typeof rawThreadId === "string" && rawThreadId ? rawThreadId : undefined;
    const turnId = typeof rawTurnId === "string" && rawTurnId ? rawTurnId : undefined;
    if (threadId && !this.getThread(threadId)) {
      throw Object.assign(new Error(`no such thread: ${threadId}`), { code: "unknown_thread" });
    }
    if (turnId) {
      const turn = this.getTurn(turnId);
      if (!turn) {
        throw Object.assign(new Error(`no such turn: ${turnId}`), { code: "unknown_turn" });
      }
      // A turn is bound to ONE conversation: a foreign turnId would resolve
      // workspace/session context from one thread while advancing another
      // thread's lineage. A turn also never rides without its thread id.
      if (!threadId) {
        throw Object.assign(new Error(`turnId ${turnId} requires its threadId`), {
          code: "unbound_turn",
        });
      }
      if (turn.thread_id !== threadId) {
        throw Object.assign(
          new Error(`turn ${turnId} belongs to thread ${turn.thread_id}, not ${threadId}`),
          { code: "foreign_turn" },
        );
      }
    }
    return { threadId, turnId };
  }

  sessionsForThread(threadId: string): Session[] {
    if (!isServedPid(this.store, this.generation.pid)) return [];
    return this.store
      .prepare("SELECT body FROM session WHERE thread_id=? AND pid=? ORDER BY insertion_ordinal")
      .all(threadId, this.generation.pid)
      .map((row) => decodeBody<Session>(row as { body: Uint8Array }));
  }

  /** Native resume map for a thread: harnessId -> native session id (live sessions only). */
  resumeMap(threadId: string, profileId: string | null = null): ResumeMap {
    return resumeMapFrom(this.sessionsForThread(threadId), threadId, profileId);
  }

  /** Off the request thread, before `createTurn`: write a large prompt body it will own. */
  async stageTurnPrompt(prompt: string): Promise<void> {
    await this.blobs.stageBody(Buffer.from(prompt));
  }

  createTurn(threadId: string, prompt: string, input: CreateTurnInput = {}): ThreadTurn {
    const idempotency = turnIdempotency(this.generation.name, threadId, input.idempotency);
    if (idempotency) {
      const existing = this.findTurnByIdempotency(threadId, input.idempotency!);
      if (existing) return existing;
    }
    const thread = this.getThread(threadId);
    if (!thread) throw Object.assign(new Error(`no such thread: ${threadId}`), { status: 404 });
    if (thread.state === "trashed" || thread.state === "purged") {
      throw Object.assign(new Error(`thread ${threadId} is ${thread.state}`), {
        status: 409,
        code: `thread_${thread.state}`,
      });
    }
    // Count turns: a recorded turn may still lack its run.
    const existingTurns =
      Number(
        (
          this.store
            .prepare(
              "SELECT ordinal FROM turn WHERE thread_id=? AND pid=? ORDER BY ordinal DESC LIMIT 1",
            )
            .get(threadId, this.generation.pid) as { ordinal: number } | undefined
        )?.ordinal ?? -1,
      ) + 1;
    const kind: ThreadTurn["kind"] = input.kind ?? (existingTurns === 0 ? "initial" : "followup");
    const turn = ThreadTurnSchema.parse({
      id: newId("tn"),
      thread_id: threadId,
      run_id: null,
      parent_run_id: input.parentRunId !== undefined ? input.parentRunId : thread.head_run_id,
      answers_plan_run_id: input.answersPlanRunId ?? null,
      plan_run_id: input.planRunId ?? null,
      plan_hash: input.planHash ?? null,
      plan_readiness_overridden: input.planOverridden === true,
      kind,
      // Exact: later turns, continuation and Run Again read this prompt back.
      prompt,
      attachments: input.attachments ?? [],
      created_at: nowIso(),
    });
    // First prompt names the thread (no LLM): cheap, honest, editable via rename.
    const nextThread = ThreadSchema.parse({
      ...thread,
      title: thread.title || deriveThreadTitle(turn.prompt),
      updated_at: nowIso(),
    });
    if (idempotency) idempotency.turnId = turn.id;
    this.commit({ threads: [nextThread], turns: [turn], ...(idempotency ? { idempotency } : {}) });
    return turn;
  }

  findTurnByIdempotency(
    threadId: string,
    input: NonNullable<CreateTurnInput["idempotency"]>,
  ): ThreadTurn | undefined {
    const idempotency = turnIdempotency(this.generation.name, threadId, input);
    if (!idempotency || !isServedPid(this.store, this.generation.pid)) return undefined;
    matchTurnStartClaim(this.store, this.generation.pid, threadId, idempotency);
    const binding = lookupIdempotency(
      this.store,
      { owner: "turn", pid: this.generation.pid, keyDigest: idempotency.keyDigest },
      idempotency.requestDigest,
    );
    if (!binding) return undefined;
    matchTurnStartClaim(this.store, this.generation.pid, threadId, idempotency, binding.targetId);
    const turn = this.getTurn(binding.targetId);
    if (!turn) throw new Error(`idempotency record points to missing turn ${binding.targetId}`);
    return turn;
  }

  /** Bind a started run to its turn and advance the thread head (runner-owned). */
  bindTurnRun(turnId: string, runId: string): void {
    const turn = this.getTurn(turnId);
    if (!turn) return;
    if (turn.run_id === runId) return;
    if (turn.run_id) throw turnRunConflict(turnId, turn.run_id, runId);
    const nextTurn = ThreadTurnSchema.parse({ ...turn, run_id: runId, enqueue_error: null });
    const thread = this.getThread(turn.thread_id);
    let nextThread: Thread | undefined;
    if (thread) {
      nextThread = ThreadSchema.parse({
        ...thread,
        run_ids: thread.run_ids.includes(runId) ? thread.run_ids : [...thread.run_ids, runId],
        head_run_id: runId,
        updated_at: nowIso(),
      });
    }
    this.commit({ turns: [nextTurn], ...(nextThread ? { threads: [nextThread] } : {}) });
  }

  setTurnEnqueueError(turnId: string, problem: TurnEnqueueProblem, firstCreateOnly = false): void {
    runMutation(this.store, (tx) =>
      this.writeTurnEnqueueErrorInTx(tx, turnId, problem, firstCreateOnly ? "first_create" : "job"),
    );
  }

  writeTurnEnqueueErrorInTx(
    tx: MutationContext,
    turnId: string,
    problem: TurnEnqueueProblem,
    cause: TurnRefusalCause,
    at?: string,
  ): void {
    recordTurnRefusalInTx(tx, this.blobs, this.generation, turnId, problem, cause, at);
  }

  /**
   * Record/refresh a harness's native session; see `makeSessionRecord` (INV-135).
   * A session lives on one lane: any other that held it has lost it to this one. `answeredTurnId`
   * is the turn this session gave its final answer; without one it has only started. It may have
   * moved on between the two, and then stays where it is, so an answer never undoes a move. Nor
   * does it bring back a session that has gone out of use since, because its account was removed.
   * For the turn its lane stands at now see `sessionMarks` (INV-137).
   */
  recordSession(
    threadId: string,
    harnessId: string,
    nativeSessionId: string,
    observedModel?: string | null,
    profileId: string | null = null,
    answeredTurnId?: string | null,
    originCwd?: string,
  ): void {
    const ofHarness = this.sessionsForThread(threadId).filter((s) => s.harness_id === harnessId);
    const holders = ofHarness.filter(
      (s) => s.state === "live" && s.native_session_id === nativeSessionId,
    );
    const startedOn = (s: Session) => (s.profile_id ?? null) === profileId;
    const movedTo = answeredTurnId && !holders.some(startedOn) ? holders[0] : undefined;
    const onLane = ofHarness.filter(startedOn);
    const existing = movedTo ?? latestLive(onLane) ?? onLane[0];
    if (answeredTurnId && !holders.length && existing && existing.state !== "live") return;
    const session = makeSessionRecord(
      existing,
      threadId,
      harnessId,
      nativeSessionId,
      observedModel,
      movedTo ? (movedTo.profile_id ?? null) : profileId,
      originCwd,
    );
    const thread = this.getThread(threadId);
    const nextThread = thread
      ? ThreadSchema.parse({ ...thread, updated_at: session.updated_at })
      : undefined;
    // Retire duplicate rows on the affected lanes, including a legacy
    // runner-up that would otherwise become resumable when the holder moves.
    const affected = new Set([session, ...holders].map((s) => s.profile_id ?? null));
    const retired = ofHarness.filter(
      (s) => s !== existing && s.state === "live" && affected.has(s.profile_id ?? null),
    );
    this.commit({
      sessions: [session, ...retired.map(staleSession)],
      ...(nextThread ? { threads: [nextThread] } : {}),
      ...sessionMarks(
        session,
        holders,
        this.laneCheckpointsForThread(threadId, ofHarness),
        answeredTurnId,
      ),
    });
  }

  /** A late rejection cannot evict a replacement or follow a moved session. */
  rejectSession(
    threadId: string,
    harnessId: string,
    profileId: string | null,
    sessionId: string,
  ): void {
    const lane = this.sessionsForThread(threadId).filter(
      (s) =>
        s.harness_id === harnessId && (s.profile_id ?? null) === profileId && s.state === "live",
    );
    if (latestLive(lane)?.native_session_id !== sessionId) return;
    // The legacy composite id aliases null and the literal profile "default".
    const unseen = this.storedCheckpoints(threadId)
      .filter((c) => c.harness_id === harnessId && (c.profile_id ?? null) === profileId)
      .map(({ id, thread_id, harness_id }) => ({ id, thread_id, harness_id }));
    this.commit({
      sessions: lane.filter((s) => s.native_session_id === sessionId).map(staleSession),
      unseen,
    });
  }

  /** The last turn a lane has seen, or null when the lane never ran. */
  laneCheckpoint(threadId: string, harnessId: string, profileId: string | null): string | null {
    return findLaneCheckpoint(
      this.laneCheckpointsForThread(threadId),
      threadId,
      harnessId,
      profileId,
    );
  }

  /** All lane checkpoints of a thread (used to identify the prior head's lane). */
  laneCheckpointsForThread(
    threadId: string,
    sessions = this.sessionsForThread(threadId),
  ): LaneCheckpoint[] {
    return unambiguousCheckpoints(sessions, this.storedCheckpoints(threadId));
  }

  private storedCheckpoints(threadId: string): LaneCheckpoint[] {
    if (!isServedPid(this.store, this.generation.pid)) return [];
    return this.store
      .prepare(
        "SELECT body FROM lane_checkpoint WHERE thread_id=? AND pid=? ORDER BY insertion_ordinal",
      )
      .all(threadId, this.generation.pid)
      .map((row) => decodeBody<LaneCheckpoint>(row as { body: Uint8Array }));
  }

  /** Stamp how a turn's lane was continued (INV-137); last-writer-wins. */
  setTurnContinuity(turnId: string, disclosure: ContinuityDisclosure): void {
    const turn = this.getTurn(turnId);
    if (!turn) return;
    this.commit({ turns: [stampContinuity(turn, disclosure)] });
  }

  relinkProjectRoot(root: string): void {
    const threads = this.allThreads()
      .filter((thread) => thread.repo && thread.repo.root !== root)
      .map((thread) =>
        ThreadSchema.parse({
          ...thread,
          repo: { ...thread.repo!, root },
          updated_at: nowIso(),
        }),
      );
    if (threads.length > 0) this.commit({ threads });
  }

  /** D-U1 order 2 / INV-137 unified-accounts readers and mutations — the
   * derivation contracts live in thread-lane-checkpoints.ts. */
  accountBindings(threadId: string): Record<string, string> {
    const sessions = this.sessionsForThread(threadId);
    return accountBindingsFrom(
      sessions,
      this.laneCheckpointsForThread(threadId, sessions),
      threadId,
    );
  }

  resumeMapAuto(threadId: string): ResumeMap {
    return resumeMapAutoFrom(this.sessionsForThread(threadId), threadId);
  }

  migrateNullProfileContinuity(harnessId: string, rowId: string) {
    return this.migrateContinuity(harnessId, null, rowId);
  }

  rollbackProfileContinuity(harnessId: string, rowId: string) {
    return this.migrateContinuity(harnessId, rowId, null);
  }

  private migrateContinuity(harnessId: string, from: string | null, to: string | null) {
    const mutation = migrateProfileContinuityMutation(
      this.allSessions(),
      this.allCheckpoints(),
      harnessId,
      from,
      to,
    );
    const sessions = mutation.sessions.length;
    const checkpoints = mutation.checkpoints.length + mutation.unseen.length;
    if (sessions || checkpoints) this.commit(mutation);
    return { sessions, checkpoints };
  }

  invalidateCredentialProfile(
    harnessId: string,
    profileId: string,
  ): { clearedThreads: number; invalidatedSessions: number } {
    const mutation = invalidateCredentialProfileMutation(
      this.allThreads(),
      this.allSessions(),
      harnessId,
      profileId,
    );
    if (mutation.threads.length > 0 || mutation.sessions.length > 0) this.commit(mutation);
    return {
      clearedThreads: mutation.threads.length,
      invalidatedSessions: mutation.sessions.length,
    };
  }
}
