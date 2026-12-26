import { describe, expect, it, vi } from "vitest";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { moveClaudeSession } from "../../harness-claude/src/session-move.js";
import {
  reconcileClaudeThread,
  threadContinuityContext,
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
    getTurn: (id) => turns.find((t) => t.id === id),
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
    // The current turn is not in the store yet (created_at unknown): the engine
    // must still see the ran turns, just without the newer-than cut.
    const ctx = threadContinuityContext({
      threads: source(turns),
      threadId: "th-1",
      turnId: "t9",
      profileId: null,
    });
    expect(ctx?.priorTurns.map((t) => t.id)).toEqual(["t1", "t3", "t4"]);
  });

  it("never feeds the current turn back to itself when its timestamp is missing", () => {
    // The ordering cut is disabled without a `created_at` on the current turn,
    // so the id check is the only thing left standing between the engine and a
    // continuity packet that quotes the prompt currently being run.
    const undated = [
      { id: "t1", prompt: "first", run_id: "run-1", created_at: "2026-01-01T00:00:00.000Z" },
      { id: "t3", prompt: "current", run_id: "run-3", created_at: "" },
    ];
    const ctx = threadContinuityContext({
      threads: source(undated),
      threadId: "th-1",
      turnId: "t3",
      profileId: null,
    });
    expect(ctx?.priorTurns).toEqual([{ id: "t1", prompt: "first", runId: "run-1" }]);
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

  it("puts the lane recorded last first: of two standing at a turn, that one answered it", () => {
    const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`;
    const lane = { harness_id: "claude", turn_id: "t1" };
    const ctx = threadContinuityContext({
      threads: source(turns, [
        { ...lane, profile_id: "left", updated_at: at(1) },
        { ...lane, profile_id: "answered", updated_at: at(2) },
      ]),
      threadId: "th-1",
      turnId: "t3",
      profileId: null,
    });
    expect(ctx?.laneCheckpoints.map(({ profileId }) => profileId)).toEqual(["answered", "left"]);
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

it.each(["older", "newer", "unknown"])(
  "reconciles a crashed Claude handover against a %s B binding",
  async (age) => {
    const root = process.env.CLAUDEXOR_CONFIG_DIR!;
    const sid = `claude-recovery-${age}`;
    const dir = join(root, `stores-${age}`);
    const sourceDir = join(dir, "a");
    const targetDir = join(dir, "b");
    mkdirSync(sourceDir, { recursive: true });
    const file = join(sourceDir, `${sid}.jsonl`);
    writeFileSync(file, "A history\n");
    const result = moveClaudeSession(file, sid, targetDir, "run-3");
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
    const thread = { threadId: "th-1", turnId: "t3" };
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

    let b = "sid0";
    let bTurn: string | null = age === "older" ? "t1" : age === "newer" ? "t4" : null;
    const recordSession = vi.fn(
      (
        _thread: string,
        _harness: string,
        id: string,
        _model: string | null,
        _holder: string | null,
        _movedFrom: string | null,
        turn: string,
      ) => {
        b = id;
        bTurn = turn;
      },
    );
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
    if (age === "older") {
      expect(recordSession).toHaveBeenCalledExactlyOnceWith(
        "th-1",
        "claude",
        sid,
        null,
        "b",
        "a",
        "t3",
      );
      expect(existsSync(c.recoveryPaths.sourceBackup)).toBe(false);
    } else {
      expect(recordSession).not.toHaveBeenCalled();
      expect(existsSync(c.recoveryPaths.sourceBackup)).toBe(true);
    }
  },
);
