import { describe, expect, it, vi } from "vitest";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ArtifactStore } from "@claudexor/artifact-store";
import { captureSessionBindings, createAccountEvidence } from "@claudexor/daemon";
import { CredentialProfile } from "@claudexor/schema";
import { WorkspaceManager } from "@claudexor/workspace";
import { buildContinuation } from "../../orchestrator/src/continuity.js";
import { threadContinuityRequest } from "../../orchestrator/src/continuity-facts.js";
import { BlobFiles } from "../../daemon/src/store/blob-files.js";
import { setGlobalGenerationInTx } from "../../daemon/src/store/generations.js";
import { Obligations } from "../../daemon/src/store/obligations.js";
import { createPartition } from "../../daemon/src/store/partitions.js";
import { EngineStore } from "../../daemon/src/store/store.js";
import { SqlThreadStore } from "../../daemon/src/store/threads.js";
import { moveClaudeSession } from "../../harness-claude/src/session-move.js";
import { storeIdentity } from "../../harness-claude/src/session-store-path.js";
import {
  reconcileClaudeThread,
  threadContinuityContext,
  threadRunResumeInputs,
  turnContinuityRecord,
  type ThreadContinuitySource,
} from "./thread-continuity-context.js";

/**
 * The daemon-side BUILDER of the INV-137 continuity context. Its three filter
 * conditions used to live inline inside `claudexord.ts`'s run-start closure,
 * where nothing could reach them: the orchestrator's continuity tests all
 * CONSTRUCT a `ThreadContinuityContext` and start from there, so a wrong prior
 * -turn set produced here would have hydrated a lane switch with the wrong
 * conversation and no test would have moved.
 */
function source(
  turns: ReadonlyArray<{ id: string; prompt: string; run_id: string | null; created_at: string }>,
  checkpoints: ReadonlyArray<{
    harness_id: string;
    profile_id: string | null;
    turn_id: string;
    updated_at?: string;
  }> = [],
): ThreadContinuitySource {
  return {
    getThread: () => ({ run_ids: turns.flatMap((t) => (t.run_id ? [t.run_id] : [])) }),
    turnsFor: () => turns,
    laneCheckpointsForThread: () => checkpoints,
  };
}

const turns = [
  { id: "t1", prompt: "first", run_id: "run-1", created_at: "2026-01-01T00:00:00.000Z" },
  { id: "t2", prompt: "never ran", run_id: null, created_at: "2026-01-01T00:01:00.000Z" },
  { id: "t3", prompt: "current", run_id: "run-3", created_at: "2026-01-01T00:02:00.000Z" },
  { id: "t4", prompt: "later", run_id: "run-4", created_at: "2026-01-01T00:03:00.000Z" },
];

describe("threadContinuityContext", () => {
  it.each([{ ids: [] }, { ids: ["run-3", "run-4"] }])(
    "retains imported rows left out of the run list $ids",
    ({ ids }) => {
      const threads = source(turns, [{ harness_id: "claude", profile_id: "a", turn_id: "t3" }]);
      threads.getThread = () => ({ run_ids: ids });
      const ctx = threadContinuityContext({
        threads,
        threadId: "th-1",
        turnId: null,
        profileId: "a",
      });
      expect(ctx?.priorTurns.map((t) => t.id)).toEqual(["t1", "t3", "t4"]);
      expect(ctx?.incompleteOrder).toBe(true);
      expect(ctx?.laneCheckpoints).toEqual([]);
    },
  );

  it("keeps the recorded run and names the gap when an imported turn row is missing", () => {
    const threads = source(turns, [{ harness_id: "claude", profile_id: "a", turn_id: "t3" }]);
    threads.getThread = () => ({ run_ids: ["run-1", "run-missing", "run-3", "run-4"] });
    const ctx = threadContinuityContext({
      threads,
      threadId: "th-1",
      turnId: null,
      profileId: "a",
    });
    expect(ctx?.priorTurns.map((t) => t.runId)).toEqual(threads.getThread("th-1")?.run_ids);
    expect(ctx?.priorTurns[1]?.prompt).toContain("unavailable");
    expect(ctx?.incompleteOrder).toBe(true);
    expect(ctx?.laneCheckpoints).toEqual([]);
  });

  it("keeps only prior turns that actually ran, excluding the current turn", () => {
    const ctx = threadContinuityContext({
      threads: source(turns),
      threadId: "th-1",
      turnId: "t3",
      profileId: null,
    });
    // t2 never bound a run (nothing to continue FROM), t3 is the current turn,
    // t4 is newer than it. Only t1 is prior conversation.
    expect(ctx?.priorTurns).toEqual([{ id: "t1", prompt: "first", runId: "run-1" }]);
  });

  it("treats an unknown current turn as 'no ordering bound' rather than dropping history", () => {
    // The current turn is not in the store yet, so it has no place in the thread:
    // the engine must still see the ran turns, just without the newer-than cut.
    const ctx = threadContinuityContext({
      threads: source(turns),
      threadId: "th-1",
      turnId: "t9",
      profileId: null,
    });
    expect(ctx?.priorTurns.map((t) => t.id)).toEqual(["t1", "t3", "t4"]);
  });

  it.each([
    { clock: "stood still", time: () => "2026-01-01T00:00:00.000Z" },
    { clock: "went back", time: (i: number) => `2026-01-01T00:0${9 - i}:00.000Z` },
    { clock: "gave no time", time: () => "" },
  ])("keeps every turn before this one, and only those, when the clock $clock", ({ time }) => {
    const ctx = threadContinuityContext({
      threads: source(turns.map((turn, i) => ({ ...turn, created_at: time(i) }))),
      threadId: "th-1",
      turnId: "t4",
      profileId: null,
    });
    expect(ctx?.priorTurns.map((t) => t.id)).toEqual(["t1", "t3"]);
  });

  it("carries the requested profile and renames lane checkpoints for the engine", () => {
    const ctx = threadContinuityContext({
      threads: source(turns, [
        { harness_id: "codex", profile_id: "prof-1", turn_id: "t1" },
        { harness_id: "claude", profile_id: null, turn_id: "t3" },
      ]),
      threadId: "th-1",
      turnId: "t3",
      profileId: "prof-2",
    });
    expect(ctx?.profileId).toBe("prof-2");
    expect(ctx?.laneCheckpoints).toEqual([
      { harness: "codex", profileId: "prof-1", turnId: "t1" },
      { harness: "claude", profileId: null, turnId: "t3" },
    ]);
  });

  it("orders checkpoints by run order even when the clock went back", () => {
    const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`;
    const ctx = threadContinuityContext({
      threads: source(turns, [
        { harness_id: "claude", turn_id: "t1", profile_id: "left", updated_at: at(2) },
        { harness_id: "claude", turn_id: "t3", profile_id: "answered", updated_at: at(1) },
      ]),
      threadId: "th-1",
      turnId: "t4",
      profileId: null,
    });
    expect(ctx?.laneCheckpoints.map(({ profileId }) => profileId)).toEqual(["answered", "left"]);
  });

  it("puts a login's id before the mark that the same login left without one", () => {
    const mark = { harness_id: "claude", turn_id: "t1", updated_at: "2026-01-01T00:00:01.000Z" };
    for (const ids of [
      [null, "named"],
      ["named", null],
    ]) {
      const ctx = threadContinuityContext({
        threads: source(
          turns,
          ids.map((profile_id) => ({ ...mark, profile_id })),
        ),
        threadId: "th-1",
        turnId: "t3",
        profileId: null,
      });
      expect(ctx?.laneCheckpoints.map(({ profileId }) => profileId)).toEqual(["named", null]);
    }
  });

  it("has no continuity for an unbound one-shot run", () => {
    const threads = source(turns);
    expect(
      threadContinuityContext({ threads, threadId: null, turnId: "t3", profileId: null }),
    ).toBeUndefined();
  });

  it("puts a run that creates its turn at its start after every turn, in the thread's order", () => {
    const created_at = "2026-01-01T00:00:00.000Z";
    const recordedRunDir = () => "/recorded";
    const ctx = threadContinuityContext({
      threads: source(turns.map((turn) => ({ ...turn, created_at }))),
      threadId: "th-1",
      turnId: undefined,
      profileId: null,
      recordedRunDir,
    });
    expect(ctx).toMatchObject({ turnId: null, recordedRunDir });
    expect(ctx?.priorTurns.map((t) => t.id)).toEqual(["t1", "t3", "t4"]);
  });
});

it("records what a turn disclosed, with `degraded` only where the delivery failed", () => {
  const packet = { kind: "packet", packetTurns: 2, summarized: true } as const;
  const from = { harness: "claude", profileId: null };
  expect(turnContinuityRecord({ ...packet, laneSwitchedFrom: from })).toStrictEqual({
    kind: "packet",
    packet_turns: 2,
    summarized: true,
    lane_switched_from: { harness_id: "claude", profile_id: null },
  });
  const fresh = {
    kind: "fresh",
    packetTurns: 0,
    summarized: false,
    laneSwitchedFrom: null,
  } as const;
  expect(turnContinuityRecord({ ...fresh, degraded: true })).toStrictEqual({
    kind: "fresh",
    packet_turns: 0,
    summarized: false,
    lane_switched_from: null,
    degraded: true,
  });
});

/** Account a's Claude session went on with account b in this turn, and the daemon died before the
 * thread recorded it: only the move's own custody knows where the session is. */
function crashedHandover(
  sid: string,
  thread: { threadId: string; turnId: string },
  runId: string,
  targetStore?: string,
) {
  const dir = join(process.env.CLAUDEXOR_CONFIG_DIR!, `stores-${sid}`);
  const file = join(dir, "a", `${sid}.jsonl`);
  const target = targetStore ?? join(dir, "b");
  mkdirSync(join(dir, "a"), { recursive: true });
  mkdirSync(target, { recursive: true });
  writeFileSync(file, "A history\n");
  const result = moveClaudeSession(file, sid, target, runId, {
    source: storeIdentity(join(dir, "a")),
    target: storeIdentity(target),
  });
  if (!result.ok || !result.custody) throw new Error("missing move fixture");
  const c = result.custody;
  const capsule = {
    harness: "claude",
    nativeSessionId: sid,
    requestedModel: "requested-not-observed",
    file,
    mtimeMs: 1,
    sidecars: [],
    cwd: "/fixture",
    holderProfileId: "a",
  };
  c.bind?.({
    attemptId: "a01",
    source: capsule,
    target: { ...capsule, file: c.target.file, holderProfileId: "b" },
    sourceLimit: null,
  });
  c.beforeLaunch?.({});
  appendFileSync(c.target.file, "B continued\n");
  c.accepted?.(null, thread);
  c.observeExit?.();
  c.retain?.();
  /** Whether the move still waits for the thread: until then the source's copy is kept. */
  const backup = c.recoveryPaths.sourceBackup;
  return { backup, waits: () => existsSync(backup) };
}

it.each([false, true])(
  "keeps the backup when the destination id was reused between turns (already recorded: %s)",
  async (recorded) => {
    const sid = `reassigned-${recorded}`;
    const threadId = "th-1";
    const repoRoot = join(process.env.CLAUDEXOR_CONFIG_DIR!, sid);
    const login = join(repoRoot, "login");
    mkdirSync(login, { recursive: true });
    const token = new WorkspaceManager(repoRoot).laneHomeEnv(threadId, "claude", "b").env;
    const target = recorded ? token.CLAUDE_CONFIG_DIR : login;
    const move = crashedHandover(sid, { threadId, turnId: "t3" }, "run-3", target);
    const threads = {
      ...source(turns),
      sessionsForThread: () => [{ harness_id: "claude", native_session_id: sid }],
      resumeMap: () => ({ claude: { sessionId: recorded ? sid : "prior", profileId: "b" } }),
      resumeMapAuto: () => ({}),
      accountBindings: () => ({}),
      recordSession: vi.fn(),
    };
    const recover = async (registration: Partial<CredentialProfile>) => {
      const profiles = [
        CredentialProfile.parse({
          harness_id: "claude",
          profile_id: "b",
          display_name: "B",
          ...registration,
        }),
      ];
      const { credentials } = createAccountEvidence();
      const current = captureSessionBindings(credentials, profiles, () => profiles);
      expect(current("claude", "b")).toBe(true);
      await reconcileClaudeThread(threads, threadId, current, { profiles, repoRoot });
    };
    const native = { credential_kind: "config_dir_login", isolation_locator: login } as const;
    const scoped = { credential_kind: "oauth_token", secret_ref: "claude_oauth:b" } as const;
    for (const replacement of [
      { ...native, isolation_locator: repoRoot },
      recorded ? native : scoped,
      { credential_kind: "api_key", secret_ref: "anthropic:b" } as const,
    ]) {
      await recover(replacement);
      expect(threads.recordSession).not.toHaveBeenCalled();
      expect(readFileSync(move.backup, "utf8")).toBe("A history\n");
    }
    await recover(recorded ? scoped : native);
    expect(move.waits()).toBe(false);
    expect(threads.recordSession.mock.calls).toEqual(
      recorded ? [] : [[threadId, "claude", sid, null, "b"]],
    );
  },
);

/** The session moved in turn t3. Where b's lane stands decides, whatever session b had there. */
it.each([
  { stands: "at an earlier turn", bTurn: "t1", records: true },
  { stands: "at no turn yet", bTurn: null, records: true },
  { stands: "at this turn", bTurn: "t3", records: false },
  { stands: "at a later turn", bTurn: "t4", records: false },
  { stands: "at an unknown turn", bTurn: "t0", records: false },
])("a crashed Claude handover to b, which stands $stands", async ({ bTurn, records }) => {
  const sid = `claude-recovery-${bTurn}`;
  const move = crashedHandover(sid, { threadId: "th-1", turnId: "t3" }, "run-3");
  let b = "sid0";
  const recordSession = vi.fn((_thread: string, _harness: string, id: string) => {
    b = id;
  });
  const threads = {
    ...source(turns),
    sessionsForThread: () =>
      [sid, b].map((id) => ({ harness_id: "claude", native_session_id: id })),
    resumeMapAuto: () => ({ claude: { sessionId: sid, profileId: "a" } }),
    resumeMap: (_id: string, holder: string | null) => ({
      claude: { sessionId: holder === "a" ? sid : b, profileId: holder },
    }),
    accountBindings: () => ({ claude: "a" }),
    laneCheckpointsForThread: () =>
      bTurn ? [{ harness_id: "claude", profile_id: "b", turn_id: bTurn }] : [],
    recordSession,
  };
  await reconcileClaudeThread(threads, "th-1");
  await reconcileClaudeThread(threads, "th-1");
  // No turn is named: the session keeps the last one it had seen (INV-137).
  expect(recordSession.mock.calls).toEqual(records ? [["th-1", "claude", sid, null, "b"]] : []);
  expect(move.waits()).toBe(!records);
});

async function withThreads(
  name: string,
  run: (threads: SqlThreadStore, root: string) => Promise<void>,
) {
  const root = join(process.env.CLAUDEXOR_CONFIG_DIR!, name);
  const engine = await EngineStore.open({
    daemonDir: join(root, "engine"),
    workerEntry: resolve(import.meta.dirname, "../../daemon/dist/store/flusher-worker.js"),
  });
  const obligations = new Obligations(engine);
  try {
    const generation = engine.transaction(() => {
      const created = createPartition(engine, "global");
      setGlobalGenerationInTx(engine, created.pid);
      return created;
    });
    const threads = new SqlThreadStore(engine, new BlobFiles(engine), generation, obligations);
    await run(threads, root);
  } finally {
    obligations.close();
    await engine.close();
  }
}

it("hydrates socket R → HTTP H → R in execution order when HTTP reserved its turn first", async () => {
  await withThreads("mixed-order", async (threads, root) => {
    const { id } = threads.createThread({ repoRoot: root });
    const store = new ArtifactStore(root, { claudexorDir: join(root, "artifacts") });
    const packet = async (profileId: string, turnId?: string) => {
      const ctx = threadContinuityContext({ threads, threadId: id, turnId, profileId })!;
      const native = !!threads.resumeMap(id, profileId).claude;
      return buildContinuation(
        await threadContinuityRequest(
          ctx,
          { harness: "claude", profileId },
          native,
          store,
          root,
          false,
          null,
        ),
      );
    };
    const answer = (turn: string, profile: string) => {
      const run = `run-${profile}`;
      threads.bindTurnRun(turn, run);
      const dir = store.runPaths(run).finalDir;
      mkdirSync(dir, { recursive: true });
      store.writeText(join(dir, "answer.md"), `reply from ${profile}`);
      store.writeYaml(join(dir, "run_facts.yaml"), { outcome: { lifecycle: "succeeded" } });
      threads.recordSession(id, "claude", `sid-${profile}`, null, profile, turn);
    };
    const http = threads.createTurn(id, "HTTP prompt").id;
    expect((await packet("R")).packetMarkdown).toBeNull();
    const socket = threads.createTurn(id, "socket prompt").id;
    answer(socket, "R");
    expect((await packet("H", http)).packetMarkdown).toContain("reply from R");
    answer(http, "H");
    expect(threads.turnsFor(id).map((t) => t.id)).toEqual([http, socket]);
    const returned = await packet("R");
    expect(returned.disclosure.packetTurns).toBe(1);
    expect(returned.packetMarkdown).toContain("HTTP prompt");
    expect(returned.packetMarkdown).toContain("reply from H");
    expect(returned.packetMarkdown).not.toContain("reply from R");
    threads.rejectSession(id, "claude", "R", "sid-R");
    const fresh = await packet("R");
    expect(fresh.disclosure.packetTurns).toBe(2);
    expect(fresh.packetMarkdown).toMatch(/reply from R[\s\S]*reply from H/);
  });
});

it("after a crash, the next run finds the session on an account whose own first turn was stopped", async () => {
  await withThreads("stopped-first-turn", async (threads, root) => {
    const { id } = threads.createThread({ repoRoot: root });
    const send = (prompt: string, runId: string) => {
      const turn = threads.createTurn(id, prompt);
      threads.bindTurnRun(turn.id, runId);
      return turn.id;
    };
    const first = send("a answers this one", "run-1");
    threads.recordSession(id, "claude", "sid-a", null, "a", first);
    // Stopped before its answer: b has a session, which stands at no turn.
    send("b takes this one, and the person stops it", "run-2");
    threads.recordSession(id, "claude", "sid-b", null, "b");
    const third = send("a begins this one, and reaches its limit", "run-3");
    threads.recordSession(id, "claude", "sid-a", null, "a");
    const move = crashedHandover("sid-a", { threadId: id, turnId: third }, "run-3");

    // A stale callback may neither publish into a removed account nor retire its backup.
    await reconcileClaudeThread(threads, id, (_, profile) => profile !== "b");
    expect(move.waits()).toBe(true);
    expect(threads.resumeMap(id, "b").claude?.sessionId).toBe("sid-b");
    await reconcileClaudeThread(threads, id);
    expect(move.waits()).toBe(false);
    expect(threadRunResumeInputs(threads, id, null)).toEqual({
      resumeSessions: { claude: { sessionId: "sid-a", profileId: "b" } },
      threadAccountBindings: { claude: "b" },
    });
    expect(threadRunResumeInputs(threads, id, "a")).toEqual({ resumeSessions: {} });
    // It brought its own place: the next turn there is told the two it has not answered.
    expect(threads.laneCheckpoint(id, "claude", "b")).toBe(first);
  });
});
