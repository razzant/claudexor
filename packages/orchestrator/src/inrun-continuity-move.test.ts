/** Agent/Ask using real Claude custody on scripted native attempts. */
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  appendFileSync,
  existsSync,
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
import { RunContinuityReceipt, type QuotaSnapshot } from "@claudexor/schema";
import {
  isRunScopeMarkerName,
  ModelSelectionRequiredError,
  type ReversibleSessionMove,
} from "@claudexor/core";
import { runExecutionFacts, continuedTryStarted } from "@claudexor/workspace";
import { claudeApiRetryEvents } from "../../harness-claude/src/retry-signals.js";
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
      yield* claudeApiRetryEvents(
        { error: "overloaded", retry_delay_ms: 350 },
        ctx.spec.session_id,
        new Date().toISOString(),
      );
      yield ctx.emit({
        type: "error",
        error: "fixture transport failure",
        payload: { api_error_status: 529 },
      });
      yield completed(ctx.emit);
    },
  });
  expect(moves).toBe(2);
  expect(stoppedWithBPrepared).toBe(true);
  expect(o.spawns.map((s) => s.profile)).toEqual(["a", "b"]);
  expect(o.rotated.map((ev) => ev.to_profile_id)).toEqual(["b"]);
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

it.each(["clean structural refusal", "429 with a written queue record"])(
  "lets the existing rotation evidence select C after %s",
  async (reason) => {
    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a", "b", "c"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      script: function* (ctx) {
        if (ctx.profile === "a") return yield* prior(ctx);
        yield init(ctx.emit);
        if (ctx.profile === "b") {
          if (reason.startsWith("429")) {
            appendFileSync(transcript("b"), "B saved a queue operation\n");
            yield ctx.emit({
              type: "error",
              error: "fixture quota refusal",
              payload: { api_error_status: 429 },
              rate_limit: { resets_at: RESET, retry_delay_ms: null, constraint_id: "five_hour" },
            });
          } else yield ctx.emit({ type: "error", error: "fixture structural refusal" });
          yield completed(ctx.emit, 1);
        } else {
          expect(readFileSync(transcript("c"), "utf8")).toContain(DECISION);
          appendFileSync(transcript("c"), "C's verified response\n");
          yield ctx.emit({ type: "status", payload: { claude_result_success: true } });
          yield ctx.emit({ type: "message", final: true, text: "continued" });
          yield completed(ctx.emit);
        }
      },
    });
    expect(o.spawns.map((s) => [s.profile, s.resume])).toEqual([
      ["a", null],
      ["b", SID],
      ["c", SID],
    ]);
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    expect(receiptsOf(o).map((e) => e.payload.move_outcome)).toEqual(["reversed", "accepted"]);
    expect(o.rotated.map((ev) => ev.to_profile_id)).toEqual(["b", "c"]);
    expect(existsSync(transcript("b"))).toBe(false);
    if (reason.startsWith("429")) {
      const dir = dirname(transcript("b"));
      const kept = readdirSync(dir).find((name) => name.endsWith(".unaccepted"));
      expect(kept).toBeDefined();
      expect(readFileSync(join(dir, kept!), "utf8")).toContain("B saved a queue operation");
    }
  },
);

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
