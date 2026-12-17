/** Agent/Ask using real Claude custody on scripted native attempts. */
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  acceptedClaudeSubscription,
  moveClaudeSession,
  reconcileClaudeMove,
  settledClaudeMove,
} from "../../harness-claude/src/session-move.js";
import { RunContinuityReceipt, type QuotaSnapshot } from "@claudexor/schema";
import { isRunScopeMarkerName } from "@claudexor/core";
import { runExecutionFacts, continuedTryStarted } from "@claudexor/workspace";
import {
  fileStoreContinuity,
  limit,
  RESET,
  run,
  seedSession,
} from "./inrun-continuity.test-support.js";

type Ctx = Parameters<Parameters<typeof run>[0]["script"]>[0];
let SID: string;
const DECISION = "A-ONLY-DECISION";
let testStore: string;
beforeEach(() => {
  testStore = mkdtempSync(join(process.env.CLAUDEXOR_CONFIG_DIR!, "moved-test-"));
  SID = basename(testStore);
});
afterEach(() => {
  rmSync(testStore, { recursive: true, force: true });
});
const storeRoot = () => testStore;
const transcript = (profile: string) =>
  join(storeRoot(), `store-${profile}`, "sessions", `${SID}.jsonl`);
const continuity = (afterMove?: () => void) =>
  fileStoreContinuity({
    acceptedSubscription: acceptedClaudeSubscription,
    settledMove: settledClaudeMove,
    async move(located, _from, env, _cwd, runId) {
      const target = join(String(env.CLAUDEXOR_PROFILE_LOCATOR), "sessions");
      const moved = moveClaudeSession(located.file, SID, target, runId);
      afterMove?.();
      return moved;
    },
    rejectsCarriedState: (ev) => ev.payload?.["api_error_status"] === 400,
  });
const receiptsOf = (o: Awaited<ReturnType<typeof run>>) =>
  o.events.filter((e) => e.type === "run.continuity");
function* prior({ emit }: Ctx, resetsAt = RESET) {
  seedSession(storeRoot(), "a", SID);
  appendFileSync(transcript("a"), `${DECISION}\n`);
  yield emit({ type: "started", payload: { native_session_id: SID } });
  yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
  yield* limit(emit, resetsAt);
}
const init = (emit: Ctx["emit"], id = SID) =>
  emit({ type: "started", payload: { native_session_id: id } });
const completed = (emit: Ctx["emit"], exit_code = 0) =>
  emit({ type: "completed", payload: { exit_code } });

for (const stop of [
  "typed rejection",
  "unknown error",
  "init-only clean exit",
  "false success",
  "late init",
  "B appended then died",
] as const) {
  it(`reverses ${stop}; keeps A's reset and never consumes retry budget blindly`, async () => {
    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a", "b"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      script: function* (ctx) {
        if (ctx.profile === "a") {
          yield* prior(ctx);
          return;
        }
        const { emit } = ctx;
        expect(existsSync(transcript("a"))).toBe(false);
        if (stop === "late init") {
          appendFileSync(transcript("b"), "not yet validated\n");
          yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        }
        yield init(emit);
        if (stop === "init-only clean exit") {
          yield completed(emit);
          return;
        }
        if (stop === "false success") {
          yield emit({ type: "status", payload: { claude_result_success: false } });
          yield completed(emit);
          return;
        }
        if (stop === "late init") {
          yield emit({ type: "status", payload: { claude_result_success: true } });
          yield completed(emit);
          return;
        }
        if (stop === "B appended then died") appendFileSync(transcript("b"), "unaccepted bytes\n");
        yield emit({
          type: "error",
          error: "fixture refusal",
          ...(stop === "typed rejection" ? { payload: { api_error_status: 400 } } : {}),
        });
        yield completed(emit, 1);
      },
    });
    expect(o.spawns.map((s) => [s.profile, s.resume])).toEqual([
      ["a", null],
      ["b", SID],
    ]);
    expect(o.capsule).toMatchObject({ holderProfileId: "a", nativeSessionId: SID });
    expect(o.resumable).toMatchObject({
      cause: "pool_exhausted",
      limitCode: "credential_pool_exhausted",
      resetsAt: RESET,
      session: { holderProfileId: "a", nativeSessionId: SID },
    });
    expect(readFileSync(transcript("a"), "utf8")).toContain(DECISION);
    expect(existsSync(transcript("b"))).toBe(false);
    expect(receiptsOf(o)[0]?.payload).toMatchObject({ move_outcome: "reversed" });
    expect(o.receipts[0]).toMatchObject({ inputDelivery: "uncertain" });
    expect(continuedTryStarted(runExecutionFacts(o.events))).toBe(false);
  });
}

it("accepts B only with ordered evidence and verified growth, then publishes its binding", async () => {
  const observed: unknown[][] = [];
  const o = await run({
    mode: "agent",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    input: { threadId: "thread-claude", onSessionObserved: (...args) => observed.push(args) },
    script: function* (ctx) {
      const { emit, spec, context } = ctx;
      if (ctx.profile === "a") {
        yield* prior(ctx);
        return;
      }
      expect(context?.mayConsentToAccountSwitch?.(spec)).toBe(true);
      expect(
        Object.entries(spec.env).some(([key, value]) => isRunScopeMarkerName(key) && value === "1"),
      ).toBe(true);
      yield emit({ type: "status", payload: { account_switch_consent: "passed" } });
      yield init(emit);
      expect(observed.map((row) => row[3])).toEqual(["a"]);
      const history = readFileSync(transcript("b"), "utf8");
      expect(history).toContain(DECISION);
      appendFileSync(transcript("b"), "B accepted\n");
      yield emit({
        type: "message",
        text: `restored ${history.includes(DECISION) ? DECISION : "nothing"}`,
        final: true,
      });
      yield emit({ type: "status", payload: { claude_result_success: true } });
      yield completed(emit);
    },
  });
  expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
  expect(observed.map((row) => row.slice(3))).toEqual([["a"], ["b", "a"]]);
  expect(receiptsOf(o)[0]?.payload).toMatchObject({
    move_outcome: "accepted",
    account_switch_consent: "passed",
  });
  expect(o.receipts[0]).toMatchObject({ sourceRetirement: "retired" });
  expect(RunContinuityReceipt.parse(o.receipts[0])).toEqual(o.receipts[0]);
  expect(readFileSync(transcript("b"), "utf8")).toContain("B accepted");
  for (const allow of [true, false]) {
    const next = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["b"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      pinned: "b",
      harnessSettings: { allow_account_switch: allow },
      input: {
        threadId: "thread-claude",
        resumeSessions: { claude: { sessionId: SID, profileId: "b" } },
      },
      script: function* ({ emit, resume, spec, context }) {
        expect(resume).toBe(SID);
        expect(context?.mayConsentToAccountSwitch?.(spec)).toBe(allow);
        yield init(emit);
        yield emit({ type: "message", final: true, text: "continued" });
        yield completed(emit);
      },
    });
    expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
  }
});

it("continues by packet when a target exists; fails neither the run nor the target's data", async () => {
  const o = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    script: function* (ctx) {
      if (ctx.profile === "a") {
        seedSession(storeRoot(), "b", SID);
        writeFileSync(transcript("b"), "unrelated B history");
        yield* prior(ctx);
        return;
      }
      expect(ctx.resume).toBeNull();
      expect(ctx.context).toBeUndefined();
      expect(ctx.spec.prompt).toContain("WORK-ORDER-7f3a");
      yield init(ctx.emit, "packet-B");
      yield ctx.emit({ type: "message", text: "packet delivered", final: true });
      yield completed(ctx.emit);
    },
  });
  expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
  expect(o.receipts[0]).toMatchObject({ carrier: "packet" });
  expect(receiptsOf(o)[0]?.payload["move_note"]).toContain("Destination already contains");
  expect(readFileSync(transcript("b"), "utf8")).toBe("unrelated B history");
});

it("cleans up a move stopped after preparation and before beginTry", async () => {
  const stop = new AbortController();
  const o = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    input: { signal: stop.signal },
    continuity: continuity(() => stop.abort()),
    script: function* (ctx) {
      expect(ctx.profile).toBe("a");
      yield* prior(ctx);
    },
  });
  expect(o.spawns).toHaveLength(1);
  expect(existsSync(transcript("a"))).toBe(true);
  expect(existsSync(transcript("b"))).toBe(false);
  expect(receiptsOf(o)[0]?.payload).toMatchObject({ move_outcome: "reversed" });
});

function quota(row: string, resets_at: string, used_ratio: number): QuotaSnapshot {
  return {
    subject: {
      harness: "claude",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: row,
    },
    constraints: [
      {
        id: "five_hour",
        label: "5 hours",
        used_ratio,
        window_seconds: 18000,
        resets_at,
        cooldown_until: null,
      },
    ],
    source: "claude_oauth_usage",
    observed_at: new Date().toISOString(),
    freshness: "fresh",
  } as QuotaSnapshot;
}

it.each(["a", "b", "pinned-b"])(
  "actual pool exhaustion keeps A's window; later continueFrom uses %s",
  async (nextHolder) => {
    const aReset = new Date(Date.now() + 7_200_000).toISOString();
    const bReset = new Date(Date.now() + 3_600_000).toISOString();
    const snapshots: QuotaSnapshot[] = [];
    const first = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a", "b"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      snapshots,
      script: function* (ctx) {
        if (ctx.profile === "a") {
          snapshots.push(quota("a", aReset, 1));
          yield* prior(ctx, aReset);
          return;
        }
        snapshots.push(quota("b", bReset, 1));
        yield init(ctx.emit);
        yield ctx.emit({
          type: "error",
          error: "fixture quota refusal",
          payload: { api_error_status: 429 },
          rate_limit: { resets_at: bReset, retry_delay_ms: null, constraint_id: "five_hour" },
        });
        yield completed(ctx.emit, 1);
      },
    });
    expect(first.result.lifecycle, first.result.summary).toBe("failed");
    expect(first.resumable).toMatchObject({
      cause: "pool_exhausted",
      resetsAt: aReset,
      session: { holderProfileId: "a", nativeSessionId: SID },
    });
    expect(readFileSync(transcript("a"), "utf8")).toContain(DECISION);
    expect(existsSync(transcript("b"))).toBe(false);
    const holder = nextHolder === "a" ? "a" : "b";
    const next = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: holder === "a" ? ["a"] : ["a", "b"],
      ...(nextHolder === "pinned-b" ? { pinned: "b" } : {}),
      snapshots: holder === "a" ? [] : [quota("a", aReset, 0.3), quota("b", bReset, 0.1)],
      storeRoot: storeRoot(),
      continuity: continuity(),
      input: {
        continuation: {
          retain: false,
          from: {
            runDir: first.result.runDir,
            runId: first.result.runId,
            state: "failed",
            workOrder: "restore this work",
            preference: "auto",
          },
        },
      },
      script: function* (ctx) {
        expect(ctx.profile).toBe(holder);
        expect(ctx.resume).toBe(SID);
        expect(Boolean(ctx.context?.mayConsentToAccountSwitch?.(ctx.spec))).toBe(
          nextHolder === "b",
        );
        expect(readFileSync(transcript(holder), "utf8")).toContain(DECISION);
        appendFileSync(transcript(holder), "native follow-up\n");
        yield init(ctx.emit);
        yield ctx.emit({ type: "status", payload: { claude_result_success: true } });
        yield ctx.emit({ type: "message", text: "continued from full history", final: true });
        yield completed(ctx.emit);
      },
    });
    expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
    expect(next.receipts[0]).toMatchObject({
      carrier: holder === "a" ? "native" : "native_moved",
      to: { profileId: holder },
    });
  },
);

it("reverses a second prepared move when Stop arrives during an evidenced transport retry delay", async () => {
  const stop = new AbortController();
  let moves = 0;
  let stoppedWithBPrepared = false;
  const o = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    retryDelayMs: 350,
    input: { signal: stop.signal },
    continuity: continuity(() => {
      if (++moves === 2)
        setTimeout(() => {
          stoppedWithBPrepared = !existsSync(transcript("a")) && existsSync(transcript("b"));
          stop.abort();
        }, 30);
    }),
    script: function* (ctx) {
      if (ctx.profile === "a") {
        yield* prior(ctx);
        return;
      }
      yield init(ctx.emit);
      yield ctx.emit({
        type: "error",
        error: "fixture transport failure",
        transient: { kind: "network", retry_delay_ms: 350 },
      });
      yield completed(ctx.emit);
    },
  });
  expect(moves).toBe(2);
  expect(stoppedWithBPrepared).toBe(true);
  expect(o.spawns.map((s) => s.profile)).toEqual(["a", "b"]);
  expect(existsSync(transcript("a"))).toBe(true);
  expect(existsSync(transcript("b"))).toBe(false);
  expect(receiptsOf(o).map((e) => e.payload.move_outcome)).toEqual(["reversed", "reversed"]);
});

it("re-briefs an already bound Claude thread while its recorded move is unresolved", async () => {
  seedSession(storeRoot(), "a", SID);
  const staged = moveClaudeSession(transcript("a"), SID, dirname(transcript("b")), "already-owned");
  if (!staged.ok || !staged.custody)
    throw new Error(`Could not stage fixture: ${JSON.stringify(staged)}`);
  const move = staged.custody;
  const paths = [move.recoveryPaths.sourceBackup, move.recoveryPaths.target];
  const movedBytes = paths.map((path) => readFileSync(path, "utf8"));
  try {
    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a"],
      storeRoot: storeRoot(),
      continuity: fileStoreContinuity({ resumeBlocked: (id) => reconcileClaudeMove(id) }),
      input: {
        threadId: "thread-fixture",
        resumeSessions: { claude: { sessionId: SID, profileId: "a" } },
        threadContinuity: {
          turnId: "next-turn",
          profileId: "a",
          priorTurns: [{ id: "prior-turn", prompt: "The prior thread instruction", runId: null }],
          laneCheckpoints: [{ harness: "claude", profileId: "a", turnId: "prior-turn" }],
        },
      },
      script: function* (ctx) {
        expect(ctx.resume).toBeNull();
        yield init(ctx.emit, "fresh-after-packet");
        yield ctx.emit({ type: "message", text: "Used the thread packet", final: true });
        yield completed(ctx.emit);
      },
    });
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    expect(o.spawns.map((s) => s.resume)).toEqual([null]);
    expect(o.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "session.continuity",
          payload: expect.objectContaining({ kind: "packet", packet_turns: 1 }),
        }),
        expect.objectContaining({
          type: "harness.event",
          payload: expect.objectContaining({
            type: "status",
            payload: expect.objectContaining({ code: "native_session_move_unresolved" }),
          }),
        }),
      ]),
    );
    expect(paths.map((path) => readFileSync(path, "utf8"))).toEqual(movedBytes);
    expect(existsSync(transcript("a"))).toBe(false);
  } finally {
    await move.reverse();
  }
});

it.each(["agent", "ask"] as const)(
  "%s: a clean target exit without accepted work fails, with A's own limit",
  async (mode) => {
    const o = await run({
      mode,
      harnessId: "claude",
      profiles: ["a", "b"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      script: function* (ctx) {
        if (ctx.profile === "a") {
          if (mode === "agent") writeFileSync(join(ctx.spec.cwd, "unfinished.txt"), "first part\n");
          yield* prior(ctx);
          return;
        }
        yield init(ctx.emit);
        yield completed(ctx.emit);
      },
    });
    expect(o.result.lifecycle).toBe("failed");
    expect(o.resumable).toMatchObject({
      cause: "pool_exhausted",
      limitCode: "credential_pool_exhausted",
      resetsAt: RESET,
      session: { holderProfileId: "a", nativeSessionId: SID },
    });
    expect(existsSync(join(o.result.runDir, "final", "resumable.yaml"))).toBe(true);
    expect(readFileSync(transcript("a"), "utf8")).toContain(DECISION);
    expect(existsSync(transcript("b"))).toBe(false);
  },
);

it("keeps an unaccepted moved transcript when the terminal event cannot prove the writer stopped", async () => {
  const base = continuity();
  const unresolved = fileStoreContinuity({
    ...base,
    async move(...args) {
      const move = await base.move(...args);
      if (move.ok && move.custody) move.custody.writerGone = async () => false;
      return move;
    },
  });
  const o = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    continuity: unresolved,
    script: function* (ctx) {
      if (ctx.profile === "a") {
        yield* prior(ctx);
        return;
      }
      yield init(ctx.emit);
    },
  });
  expect(o.result.lifecycle).toBe("failed");
  expect(o.spawns).toHaveLength(2);
  expect(receiptsOf(o)[0]?.payload).toMatchObject({ move_outcome: "kept" });
  expect(readFileSync(transcript("b"), "utf8")).toContain(DECISION);
  expect(existsSync(transcript("a"))).toBe(false);
});

it("holds B after verified growth and matched tool progress followed by a non-quota API error", async () => {
  const o = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b"],
    maxRetries: 0,
    storeRoot: storeRoot(),
    continuity: continuity(),
    script: function* (ctx) {
      if (ctx.profile === "a") {
        yield* prior(ctx);
        return;
      }
      yield init(ctx.emit);
      appendFileSync(transcript("b"), "B acted\n");
      yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
      yield ctx.emit({
        type: "error",
        error: "fixture overload",
        payload: { api_error_status: 529 },
      });
      yield completed(ctx.emit, 1);
    },
  });
  expect(o.result.lifecycle).toBe("failed");
  expect(o.resumable).toMatchObject({
    resetsAt: null,
    session: { holderProfileId: "b", nativeSessionId: SID },
  });
  expect(receiptsOf(o)[0]?.payload).toMatchObject({ move_outcome: "accepted" });
  expect(readFileSync(transcript("b"), "utf8")).toContain("B acted");
  expect(existsSync(transcript("a"))).toBe(false);
});
