/** Agent/Ask using real Claude custody on scripted native attempts. */
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
import { RunContinuityReceipt, type HarnessEvent, type QuotaSnapshot } from "@claudexor/schema";
import {
  effortResolutionEvent,
  isRunScopeMarkerName,
  ModelSelectionRequiredError,
  throwIfEffortRejected,
  type ReversibleSessionMove,
} from "@claudexor/core";
import { runExecutionFacts, continuedTryStarted } from "@claudexor/workspace";
import { claudeContinuity, claudeProjectDirName } from "../../harness-claude/src/continuity.js";
import { createClaudeParser } from "../../harness-claude/src/parse.js";
import { claudeApiRetryEvents } from "../../harness-claude/src/retry-signals.js";
import { withClaudeApiFailureParser } from "../../harness-claude/src/vendor-failure.js";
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
    rejectsCarriedState: claudeContinuity.rejectsCarriedState,
  });
/** Custody as macOS and Windows have it: no census can prove that the writer is
 * gone, only the adapter's own observation of this process. */
const withoutCensus = (over: Partial<ReversibleSessionMove> = {}) => {
  const base = continuity();
  return fileStoreContinuity({
    ...base,
    async move(...args) {
      const result = await base.move(...args);
      if (result.ok && result.custody)
        Object.assign(result.custody, { writerGone: async () => false }, over);
      return result;
    },
  });
};
const receiptsOf = (o: Awaited<ReturnType<typeof run>>) =>
  o.events.filter((e) => e.type === "run.continuity");
function* prior({ emit }: Ctx, resetsAt: string | null = RESET) {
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
const fixtureRows = (path: string) =>
  readFileSync(new URL(`../../harness-claude/fixtures/${path}`, import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
/** A refused turn as Claude reports it: the recorded init, the limit, the CLI's
 * own API-error message and the result, read by the production parser. */
function* refusedTurn({ emit, spec }: Ctx, status = 429): Generator<HarnessEvent> {
  const parse = withClaudeApiFailureParser(createClaudeParser(), null);
  for (const { frame } of fixtureRows("stream-json/scripted-quota-refusal.jsonl").slice(-4)) {
    if (status !== 429 && frame.type === "rate_limit_event") continue;
    if (frame.type === "system") frame.model = "m1";
    if (frame.type === "assistant" && status !== 429) frame.error = "invalid_request";
    if (frame.type === "result") frame.api_error_status = status;
    for (const ev of parse({ ...frame, session_id: SID }, spec.session_id) ?? []) yield emit(ev);
  }
  yield emit({ type: "completed", payload: { exit_code: 1, harness_reported_error: true } });
}
/** A finished turn of the profile that holds the moved session. */
function* finishedTurn({ emit, profile }: Ctx, exit: Record<string, unknown> = {}) {
  yield init(emit);
  appendFileSync(transcript(profile), `${profile} finished the work\n`);
  yield emit({ type: "status", payload: { claude_result_success: true } });
  yield emit({ type: "message", final: true, text: "finished" });
  yield emit({ type: "completed", payload: { exit_code: 0, ...exit } });
}
const spawnsOf = (o: Awaited<ReturnType<typeof run>>) => o.spawns.map((s) => [s.profile, s.resume]);

it("keeps A's history in place if its own quota exit left the writer unproven", async () => {
  const o = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    script: function* (ctx) {
      if (ctx.profile === "b") return yield* finishedTurn(ctx);
      for (const frame of prior(ctx))
        yield frame.type === "completed"
          ? { ...frame, payload: { ...frame.payload, output_drain: "truncated" } }
          : frame;
    },
  });
  expect(spawnsOf(o)).toEqual([["a", null]]);
  expect(o.capsule).toMatchObject({ holderProfileId: "a", nativeSessionId: SID });
  expect(o.resumable).toMatchObject({ cause: "vendor_limit", resetsAt: RESET, session: null });
  expect(readFileSync(transcript("a"), "utf8")).toContain(DECISION);
});

it("does not hop after a typed 429 when B also left an unreported workspace change", async () => {
  const o = await run({
    mode: "agent",
    harnessId: "claude",
    profiles: ["a", "b", "c"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    script: function* (ctx) {
      if (ctx.profile === "a") return yield* prior(ctx);
      if (ctx.profile === "c") return yield* finishedTurn(ctx);
      writeFileSync(join(ctx.spec.cwd, "B-effect"), "fixture write with no tool receipt\n");
      yield* refusedTurn(ctx);
    },
  });
  expect(spawnsOf(o)).toEqual([
    ["a", null],
    ["b", SID],
  ]);
  expect(o.resumable).toMatchObject({
    cause: "vendor_limit",
    resetsAt: RESET,
    session: { holderProfileId: "a", nativeSessionId: SID },
  });
});

it.each(["agent", "ask"] as const)(
  "%s retains custody on a request refusal and never sends to C",
  async (mode) => {
    const o = await run({
      mode,
      harnessId: "claude",
      profiles: ["a", "b", "c"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      maxRetries: 2,
      script: function* (ctx) {
        if (ctx.profile === "a") return yield* prior(ctx);
        expect(ctx.profile).toBe("b");
        throw new ModelSelectionRequiredError("fixture: request requires an exact model");
      },
    });
    expect(o.spawns.map((s) => s.profile)).toEqual(["a", "b"]);
    expect(o.rotated).toHaveLength(0); // B supplied neither a start nor an exit observation.
    expect(o.resumable).toMatchObject({ cause: "other", session: null });
    expect(receiptsOf(o)[0]?.payload).toMatchObject({
      move_outcome: "kept",
      move_stop_reason: "custody_unresolved",
    });
    expect(readFileSync(join(o.result.runDir, "final", "failure.yaml"), "utf8")).toContain(
      "model_selection_required",
    );
  },
);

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
      cause: "other",
      limitCode: null,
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
    input: {
      threadId: "thread-claude",
      threadTurnBinding: { turnId: "turn-claude" },
      onSessionObserved: (...args) => observed.push(args),
    },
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
        if (allow) yield emit({ type: "status", payload: { account_switch_consent: "passed" } });
        yield init(emit);
        yield emit({ type: "message", final: true, text: "continued" });
        yield completed(emit);
      },
    });
    expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
    expect(receiptsOf(next).map(({ payload }) => payload.account_switch_consent)).toEqual(
      allow ? ["passed"] : [],
    );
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

it("after acceptance uses the real pool's earliest reset, not B's own limit", async () => {
  const aReset = new Date(Date.now() + 3_600_000).toISOString();
  const bReset = new Date(Date.now() + 7_200_000).toISOString();
  const snapshots: QuotaSnapshot[] = [];
  const o = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    snapshots,
    script: function* (ctx) {
      if (ctx.profile === "a") {
        snapshots.push(quota("a", aReset, 1));
        return yield* prior(ctx, aReset);
      }
      yield init(ctx.emit);
      appendFileSync(transcript("b"), "B's accepted progress\n");
      yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
      snapshots.push(quota("b", bReset, 1));
      yield ctx.emit({
        type: "error",
        error: "B quota refusal",
        payload: { api_error_status: 429 },
        rate_limit: { resets_at: bReset, retry_delay_ms: null, constraint_id: "five_hour" },
      });
      yield completed(ctx.emit, 1);
    },
  });
  expect(o.resumable).toMatchObject({
    cause: "pool_exhausted",
    resetsAt: aReset,
    session: { holderProfileId: "b" },
  });
  expect(readFileSync(join(o.result.runDir, "final", "failure.yaml"), "utf8")).toContain(aReset);
});

it("reverses a second prepared move when Stop arrives before C starts", async () => {
  const stop = new AbortController();
  let moves = 0;
  let stoppedWithCPrepared = false;
  const o = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b", "c"],
    storeRoot: storeRoot(),
    input: { signal: stop.signal },
    continuity: continuity(() => {
      if (++moves !== 2) return;
      stoppedWithCPrepared = !existsSync(transcript("a")) && existsSync(transcript("c"));
      stop.abort();
    }),
    script: function* (ctx) {
      if (ctx.profile === "a") return yield* prior(ctx);
      yield* refusedTurn(ctx);
    },
  });
  expect(moves).toBe(2);
  expect(stoppedWithCPrepared).toBe(true);
  expect(o.spawns.map((s) => s.profile)).toEqual(["a", "b"]);
  expect(o.rotated.map((ev) => ev.to_profile_id)).toEqual(["b"]);
  expect(readFileSync(transcript("a"), "utf8")).toContain(DECISION);
  expect(existsSync(transcript("c"))).toBe(false);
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
      cause: "other",
      limitCode: null,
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

it.each(["HTTP 400", "truncated drain"])(
  "keeps the progressed B and vetoes all in-run sends after %s",
  async (reason) => {
    const base = continuity();
    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a", "b", "c"],
      maxRetries: 2,
      storeRoot: storeRoot(),
      continuity: fileStoreContinuity({
        ...base,
        async move(...args) {
          const result = await base.move(...args);
          if (result.ok && result.custody) result.custody.writerGone = async () => false;
          return result;
        },
      }),
      script: function* (ctx) {
        if (ctx.profile === "a") return yield* prior(ctx);
        if (ctx.profile !== "b" || ctx.tryOfProfile > 1) {
          yield ctx.emit({ type: "message", final: true, text: "unexpected second dispatch" });
          return;
        }
        yield init(ctx.emit);
        appendFileSync(transcript("b"), "verified B progress\n");
        yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        yield ctx.emit({
          type: "error",
          error: "fixture failure",
          payload: { api_error_status: reason === "HTTP 400" ? 400 : 500 },
        });
        yield ctx.emit({
          type: "completed",
          payload: {
            exit_code: 1,
            ...(reason === "truncated drain" ? { output_drain: "truncated" } : {}),
          },
        });
      },
    });
    expect(o.spawns.map((s) => [s.profile, s.resume])).toEqual([
      ["a", null],
      ["b", SID],
    ]);
    expect(o.result.lifecycle).toBe("failed");
    expect(o.capsule).toMatchObject({ holderProfileId: "b", nativeSessionId: SID });
    expect(o.resumable).toBeTruthy();
    expect(receiptsOf(o)[0]?.payload).toMatchObject({
      move_outcome: "accepted",
      move_stop_reason: expect.any(String),
    });
  },
);

it.each(["left unchanged", "extended by the prompt and the refusal"])(
  "goes on to C after B's own quota refusal with B's transcript %s",
  async (state) => {
    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a", "b", "c"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      script: function* (ctx) {
        if (ctx.profile === "a") return yield* prior(ctx);
        if (ctx.profile === "c") {
          expect(readFileSync(transcript("c"), "utf8")).toContain(DECISION);
          return yield* finishedTurn(ctx);
        }
        if (state !== "left unchanged") appendFileSync(transcript("b"), "B's refused prompt\n");
        yield* refusedTurn(ctx);
      },
    });
    expect(spawnsOf(o)).toEqual([
      ["a", null],
      ["b", SID],
      ["c", SID],
    ]);
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    expect(receiptsOf(o).map((e) => e.payload.move_outcome)).toEqual(["reversed", "accepted"]);
    expect(o.rotated.map((ev) => ev.to_profile_id)).toEqual(["b", "c"]);
    const left = readdirSync(dirname(transcript("b")));
    if (state === "left unchanged") return expect(left).toEqual([]);
    expect(left).toEqual([expect.stringMatching(/\.unaccepted$/)]);
    expect(readFileSync(join(dirname(transcript("b")), left[0]!), "utf8")).toContain(
      "B's refused prompt",
    );
  },
);

const REJECTED_EFFORT = {
  requested: "future-unplaced",
  submitted: null,
  resolution: "rejected" as const,
  source: "versioned_snapshot" as const,
  parameter: "--effort",
  observed: null,
  observedSource: null,
  reason: "fixture: this Claude has no such effort",
};
/** Everything B can end with before any work that is not its own typed quota refusal. */
const OTHER_REFUSALS: Record<string, (ctx: Ctx) => Generator<HarnessEvent>> = {
  "typed HTTP 400": (ctx) => refusedTurn(ctx, 400),
  "missing native session": function* ({ emit, spec }) {
    for (const row of fixtureRows("signals/missing-resume-session.jsonl"))
      yield emit({ ...row, session_id: spec.session_id });
  },
  "overload (529)": function* ({ emit, spec }) {
    yield init(emit);
    const at = new Date().toISOString();
    yield* claudeApiRetryEvents({ error: "overloaded", retry_delay_ms: 1 }, spec.session_id, at);
    yield emit({ type: "error", error: "overloaded", payload: { api_error_status: 529 } });
    yield completed(emit);
  },
  "unexplained error": function* ({ emit }) {
    yield init(emit);
    yield emit({ type: "error", error: "fixture structural refusal" });
    yield completed(emit, 1);
  },
  "rejected effort": function* ({ emit, spec }) {
    yield emit(effortResolutionEvent(spec.session_id, REJECTED_EFFORT, spec));
    throwIfEffortRejected(REJECTED_EFFORT);
  },
};
it.each(
  Object.keys(OTHER_REFUSALS).flatMap((refusal) =>
    (["ask", "agent"] as const).map((mode) => [mode, refusal] as const),
  ),
)("%s returns to A and never tries ready C after B's %s", async (mode, refusal) => {
  const o = await run({
    mode,
    harnessId: "claude",
    profiles: ["a", "b", "c"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    scriptedLaunch: true,
    script: function* (ctx) {
      if (ctx.profile === "a") return yield* prior(ctx);
      if (refusal !== "rejected effort") ctx.context?.beforeMovedResume?.(ctx.spec.env ?? {});
      yield* OTHER_REFUSALS[refusal]!(ctx);
    },
  });
  expect(spawnsOf(o)).toEqual([
    ["a", null],
    ["b", SID],
  ]);
  expect(o.result.lifecycle).toBe("failed");
  expect(receiptsOf(o).map((e) => e.payload.move_outcome)).toEqual(["reversed"]);
  expect(o.resumable).toMatchObject({
    cause: "other",
    limitCode: null,
    resetsAt: RESET,
    session: { holderProfileId: "a", nativeSessionId: SID },
  });
  expect(readFileSync(transcript("a"), "utf8")).toContain(DECISION);
  expect(existsSync(transcript("b"))).toBe(false);
  expect(existsSync(transcript("c"))).toBe(false);
  expect(o.events.map((e) => e.type)).not.toContain("route.transient.exhausted");
  if (refusal !== "rejected effort") return;
  expect(o.rotated).toEqual([]);
  const telemetry = readFileSync(join(o.result.runDir, "final", "telemetry.yaml"), "utf8");
  expect(telemetry).toContain("resolution: rejected");
  expect(readFileSync(join(o.result.runDir, "final", "failure.yaml"), "utf8")).toContain(
    REJECTED_EFFORT.reason,
  );
});

it.each(["A's bytes unproven", "the shared transcript changed"])(
  "keeps A's reset and sends nothing to C when B's quota refusal left %s",
  async (gap) => {
    const shared = gap === "the shared transcript changed";
    const base = continuity();
    // Token accounts of one HOME share a store: each row then resolves to A's file.
    const inA = { CLAUDEXOR_PROFILE_LOCATOR: join(storeRoot(), "store-a") };
    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a", "b", "c"],
      storeRoot: storeRoot(),
      continuity: fileStoreContinuity({
        ...base,
        ...(shared ? { locate: (ref) => base.locate(ref, inA) } : {}),
        async move(located, from, to, ...rest) {
          const result = await base.move(located, from, shared ? inA : to, ...rest);
          const custody = result.ok && !shared ? result.custody : undefined;
          const reverse = custody?.reverse.bind(custody);
          if (custody && reverse)
            custody.reverse = async () => ({ ...(await reverse()), sourceVerified: false });
          return result;
        },
      }),
      script: function* (ctx) {
        if (ctx.profile === "a") return yield* prior(ctx);
        appendFileSync(transcript(shared ? "a" : ctx.profile), "B's refused prompt\n");
        yield init(ctx.emit);
        yield ctx.emit({
          type: "error",
          error: "fixture quota refusal",
          payload: { api_error_status: 429 },
          rate_limit: { resets_at: null, retry_delay_ms: null, constraint_id: "five_hour" },
        });
        yield completed(ctx.emit, 1);
      },
    });
    expect(spawnsOf(o)).toEqual([
      ["a", null],
      ["b", SID],
    ]);
    expect(o.resumable).toMatchObject({
      cause: "vendor_limit",
      resetsAt: RESET,
      session: { holderProfileId: "a", nativeSessionId: SID },
    });
    const kept = readFileSync(transcript("a"), "utf8");
    expect(kept).toContain(DECISION);
    expect(kept.includes("B's refused prompt")).toBe(shared);
  },
);

it("never gives A the reset of the limit that stopped B", async () => {
  const o = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b", "c"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    script: function* (ctx) {
      if (ctx.profile === "a") return yield* prior(ctx, null); // A's limit names no reopening time
      yield init(ctx.emit);
      appendFileSync(transcript("b"), "B's unaccepted answer\n");
      yield ctx.emit({ type: "message", text: "B had started to answer" });
      yield ctx.emit({
        type: "error",
        error: "fixture quota refusal",
        payload: { api_error_status: 429 },
        rate_limit: { resets_at: RESET, retry_delay_ms: null, constraint_id: "seven_day" },
      });
      yield completed(ctx.emit, 1);
    },
  });
  expect(o.spawns.map((s) => s.profile)).toEqual(["a", "b"]);
  expect(receiptsOf(o)[0]?.payload).toMatchObject({ move_outcome: "reversed" });
  expect(o.resumable).toMatchObject({
    cause: "vendor_limit",
    resetsAt: null,
    limitWindow: null,
    session: { holderProfileId: "a", nativeSessionId: SID },
  });
});

it("does not preserve a transport backoff ahead of the same holder's later vendor reset", async () => {
  const reset = new Date(Date.now() + 3_600_000).toISOString();
  const o = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a"],
    pinned: "a",
    storeRoot: storeRoot(),
    continuity: continuity(),
    script: function* (ctx) {
      const { emit } = ctx;
      if (ctx.tryOfProfile === 1) seedSession(storeRoot(), "a", SID);
      yield init(emit);
      if (ctx.tryOfProfile === 1) {
        yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        yield emit({
          type: "error",
          error: "backoff",
          rate_limit: { resets_at: null, retry_delay_ms: 1 },
          transient: { kind: "network", retry_delay_ms: 1 },
        });
      } else {
        yield emit({
          type: "error",
          error: "quota",
          rate_limit: { resets_at: reset, retry_delay_ms: null, constraint_id: "five_hour" },
        });
      }
      yield completed(emit, 1);
    },
  });
  expect(o.spawns.map((s) => s.resume)).toEqual([null, SID]);
  expect(o.resumable).toMatchObject({ resetsAt: reset, limitWindow: "five_hour" });
});

it("continueFrom reconciles a prior kept Claude move even when the terminal listed no session", async () => {
  const base = continuity();
  let prepared: ReversibleSessionMove | undefined;
  let lookups = 0;
  const adapter = fileStoreContinuity({
    ...base,
    async move(...args) {
      const result = await base.move(...args);
      if (result.ok) prepared = result.custody;
      if (prepared) prepared.writerGone = async () => false;
      return result;
    },
    async settledMove(ref) {
      lookups++;
      return settledClaudeMove(ref);
    },
  });
  const first = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    continuity: adapter,
    script: function* (ctx) {
      if (ctx.profile === "a") return yield* prior(ctx);
      yield init(ctx.emit);
      yield ctx.emit({ type: "error", error: "lost capture" });
    },
  });
  expect(first.resumable?.session).toBeNull();
  expect(prepared).toBeDefined();
  prepared?.observeExit?.(); // later proof from this fixture's fake child
  const next = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a"],
    storeRoot: storeRoot(),
    continuity: adapter,
    input: {
      continuation: {
        retain: false,
        from: {
          runDir: first.result.runDir,
          runId: first.result.runId,
          state: "failed",
          workOrder: "restore",
          preference: "auto",
        },
      },
    },
    script: function* (ctx) {
      yield init(ctx.emit, ctx.resume ?? "new-packet");
      yield ctx.emit({ type: "message", final: true, text: "resumed" });
      yield completed(ctx.emit);
    },
  });
  expect(lookups).toBe(1);
  expect(next.spawns.map((s) => s.resume)).toEqual([SID]);
  expect(readFileSync(transcript("a"), "utf8")).toContain(DECISION);
  expect(existsSync(transcript("b"))).toBe(false);
});

it("stops Agent convergence before round two while the moved writer may still be live", async () => {
  const base = continuity();
  const o = await run({
    mode: "agent",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    input: { attempts: 2 },
    continuity: fileStoreContinuity({
      ...base,
      async move(...args) {
        const result = await base.move(...args);
        if (result.ok && result.custody) result.custody.writerGone = async () => false;
        return result;
      },
    }),
    script: function* (ctx) {
      if (ctx.tryOfProfile > 1) {
        yield ctx.emit({ type: "message", final: true, text: "unexpected second repair" });
        return;
      }
      if (ctx.profile === "a") return yield* prior(ctx);
      yield init(ctx.emit);
      yield ctx.emit({ type: "error", error: "unconfirmed writer" });
      yield ctx.emit({ type: "completed", payload: { exit_code: 1, output_drain: "truncated" } });
    },
  });
  expect(o.spawns.map((s) => s.profile)).toEqual(["a", "b"]);
  expect(o.result.lifecycle).toBe("failed");
  expect(o.resumable?.session).toBeNull();
  expect(readFileSync(join(o.result.runDir, "final", "resumable.yaml"), "utf8")).toContain(
    "session: null",
  );
  expect(existsSync(transcript("b"))).toBe(true);
});

const FAILING_GATE = {
  attempts: 2,
  tests: [{ program: process.execPath, args: ["-e", "process.exit(1)"], envAllowlist: [] }],
};
it.each([
  ["ask", "a pipe its child kept open"],
  ["agent", "a pipe its child kept open"],
  ["agent", "an unconfirmed thread publication"],
] as const)("%s counts B's finished turn despite %s", async (mode, cause) => {
  const unpublished = cause === "an unconfirmed thread publication";
  const o = await run({
    mode,
    harnessId: "claude",
    profiles: ["a", "b", "c"],
    storeRoot: storeRoot(),
    continuity: withoutCensus(),
    ...(unpublished
      ? {
          input: {
            threadId: "thread-claude",
            threadTurnBinding: { turnId: "turn-claude" },
            onSessionObserved: (...args) => {
              if (args[4] !== undefined) throw new Error("fixture: thread store is down");
            },
          },
        }
      : {}),
    script: function* (ctx) {
      if (ctx.profile === "a") return yield* prior(ctx);
      yield* finishedTurn(ctx, unpublished ? {} : { output_drain: "truncated" });
    },
  });
  expect(spawnsOf(o)).toEqual([
    ["a", null],
    ["b", SID],
  ]);
  expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
  expect(receiptsOf(o)[0]?.payload).toMatchObject({
    move_outcome: "accepted",
    move_stop_reason: "custody_unresolved",
  });
  // Custody stays open: A's own copy is kept beside the accepted B.
  const source = dirname(transcript("a"));
  expect(readdirSync(source)).toEqual([expect.stringContaining(".claudexor-moved-")]);
  expect(readFileSync(join(source, readdirSync(source)[0]!), "utf8")).toContain(DECISION);
  expect(readFileSync(transcript("b"), "utf8")).toContain("b finished the work");
});

it("starts no repair round over a finished B whose custody is open", async () => {
  const o = await run({
    mode: "agent",
    harnessId: "claude",
    profiles: ["a", "b", "c"],
    storeRoot: storeRoot(),
    continuity: withoutCensus(),
    input: FAILING_GATE,
    script: function* (ctx) {
      if (ctx.profile === "a" && ctx.tryOfProfile === 1) return yield* prior(ctx);
      writeFileSync(join(ctx.spec.cwd, "B-work.txt"), "work delivered before the gate failed\n");
      yield* finishedTurn(ctx, { output_drain: "truncated" });
    },
  });
  expect(spawnsOf(o)).toEqual([
    ["a", null],
    ["b", SID],
  ]);
  expect(o.result.lifecycle).toBe("succeeded");
  expect(o.result.facts).toMatchObject({ checks: "failed", reason: "checks_failed" });
  expect(receiptsOf(o)[0]?.payload).toMatchObject({ move_outcome: "accepted" });
});

it.each([
  ["ask", "never started"],
  ["agent", "never started"],
  ["ask", "was reaped after another session answered"],
  ["agent", "was reaped after another session answered"],
] as const)("%s gives A its session back when B's process %s", async (mode, gone) => {
  const o = await run({
    mode,
    harnessId: "claude",
    profiles: ["a", "b", "c"],
    storeRoot: storeRoot(),
    continuity: withoutCensus(),
    scriptedLaunch: true,
    script: function* (ctx) {
      if (ctx.profile === "a") return yield* prior(ctx);
      const { context, emit, spec } = ctx;
      context?.beforeMovedResume?.(spec.env ?? {});
      try {
        if (gone === "never started") {
          yield emit({ type: "error", error: "claude failed to start: spawn claude ENOENT" });
          yield emit({ type: "completed", payload: { spawn_failed: true } });
        } else {
          yield init(emit, "another-session"); // the engine stops reading here
          yield emit({ type: "message", final: true, text: "unexpected read" });
        }
      } finally {
        context?.movedResumeWriterGone?.();
      }
    },
  });
  expect(spawnsOf(o)).toEqual([
    ["a", null],
    ["b", SID],
  ]);
  expect(o.result.lifecycle).toBe("failed");
  expect(receiptsOf(o)[0]?.payload).toMatchObject({ move_outcome: "reversed" });
  expect(o.resumable).toMatchObject({
    cause: "other",
    resetsAt: RESET,
    session: { holderProfileId: "a", nativeSessionId: SID },
  });
  expect(readFileSync(transcript("a"), "utf8")).toContain(DECISION);
  expect(existsSync(transcript("b"))).toBe(false);
});

it.each(["agent", "ask"] as const)(
  "a one-shot %s never moves A's conversation into the HOME it deletes",
  async (mode) => {
    let source = "";
    const first = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a"],
      storeRoot: storeRoot(),
      continuity: claudeContinuity,
      script: function* ({ emit, spec }) {
        const store = join(storeRoot(), "store-a", "projects", claudeProjectDirName(spec.cwd));
        source = join(store, `${SID}.jsonl`);
        mkdirSync(store, { recursive: true });
        writeFileSync(source, `${DECISION}\n`);
        yield init(emit);
        yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        yield* limit(emit);
      },
    });
    expect(first.resumable).toMatchObject({ session: { nativeSessionId: SID } });
    let targetStore = "";
    const next = await run({
      mode,
      harnessId: "claude",
      profiles: ["a", "b"],
      pinned: "b",
      storeRoot: storeRoot(),
      continuity: claudeContinuity,
      // B logs in by token: its Claude store hangs off the HOME this run gives it.
      registryProfiles: ([a, b]) => [
        a!,
        {
          ...b!,
          credential_kind: "oauth_token",
          secret_ref: "claude_oauth:b",
          isolation_locator: null,
        },
      ],
      input: (repoRoot) => ({
        ...(mode === "agent" ? { delegated: true, executionRoot: repoRoot } : {}),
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
      }),
      script: function* ({ emit, spec, resume }) {
        targetStore = spec.env!.CLAUDE_CONFIG_DIR!;
        const project = join(targetStore, "projects", claudeProjectDirName(spec.cwd));
        if (resume) appendFileSync(join(project, `${SID}.jsonl`), "B continued\n");
        yield init(emit, resume ?? "fresh-after-packet");
        yield emit({ type: "status", payload: { claude_result_success: true } });
        yield emit({ type: "message", final: true, text: "finished" });
        yield completed(emit);
      },
    });
    expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
    expect(targetStore).not.toBe("");
    expect(existsSync(targetStore)).toBe(false); // the run deleted B's whole store
    expect(existsSync(source) && readFileSync(source, "utf8")).toContain(DECISION);
    expect(spawnsOf(next)).toEqual([["b", null]]);
    expect(next.receipts[0]).toMatchObject({ carrier: "packet" });
    // Ask's throwaway HOME is already outside the stores the adapter may own.
    expect(receiptsOf(next)[0]?.payload["move_note"]).toContain(
      mode === "agent" ? "disposable envelope" : "must live under",
    );
  },
);
