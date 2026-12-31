/** Agent/Ask using real Claude custody on scripted native attempts. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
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
import { readMove } from "../../harness-claude/src/session-move-record.js";
import { ArtifactStore } from "@claudexor/artifact-store";
import { appendRunEventLanded } from "@claudexor/event-log";
import {
  ConformanceReport,
  ControlRunStartRequest,
  HarnessManifest,
  RunContinuityReceipt,
  type HarnessEvent,
  type QuotaSnapshot,
  type RunEvent,
} from "@claudexor/schema";
import { continuationForRun } from "../../cli/src/continue-from-run.js";
import { threadSessionHooks } from "../../cli/src/daemon-agent-runner.js";
import {
  captureSessionBindings,
  createAccountEvidence,
} from "../../daemon/src/account-evidence.js";
import type { RunInput } from "./orchestrator.js";
import {
  effortResolutionEvent,
  isRunScopeMarkerName,
  ModelSelectionRequiredError,
  runCliHarness,
  throwIfEffortRejected,
  type ReversibleSessionMove,
} from "@claudexor/core";
import { projectRuntimeDir } from "@claudexor/util";
import {
  continuedTryStarted,
  laneHomeDir,
  purgeProfileLanes,
  runExecutionFacts,
  WorkspaceManager,
} from "@claudexor/workspace";
import { claudeContinuity, claudeProjectDirName } from "../../harness-claude/src/continuity.js";
import { createClaudeAdapter } from "../../harness-claude/src/index.js";
import { createClaudeParser } from "../../harness-claude/src/parse.js";
import { claudeApiRetryEvents } from "../../harness-claude/src/retry-signals.js";
import { withClaudeApiFailureParser } from "../../harness-claude/src/vendor-failure.js";
import {
  fileStoreContinuity,
  limit,
  RESET,
  run,
  saveAccountRules,
  seedSession,
  tempStoreRoot,
  UNPINNED,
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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
      const moved = moveClaudeSession(
        located.file,
        SID,
        target,
        runId,
        undefined,
        located.expectedSource,
      );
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
function* exitedLimit(emit: Ctx["emit"], resetsAt: string | null = RESET) {
  for (const frame of limit(emit, resetsAt))
    yield frame.type === "completed"
      ? { ...frame, payload: { exit_code: 1, harness_reported_error: true } }
      : frame;
}
function* prior({ emit }: Ctx, resetsAt: string | null = RESET) {
  seedSession(storeRoot(), "a", SID);
  appendFileSync(transcript("a"), `${DECISION}\n`);
  yield emit({ type: "started", payload: { native_session_id: SID } });
  yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
  yield* exitedLimit(emit, resetsAt);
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

function successor(first: Awaited<ReturnType<typeof run>>, state = "failed") {
  return {
    retain: false,
    from: {
      runDir: first.result.runDir,
      runId: first.result.runId,
      state,
      workOrder: "Carry on with the retained work",
      preference: "auto" as const,
    },
  };
}

function expectMoveStatus(o: Awaited<ReturnType<typeof run>>, code: string) {
  expect(o.events).toContainEqual(
    expect.objectContaining({
      type: "harness.event",
      payload: expect.objectContaining({ payload: expect.objectContaining({ code }) }),
    }),
  );
}

function nextProfile(first: Awaited<ReturnType<typeof run>>, holder: string, target: string) {
  return run({
    mode: "ask",
    harnessId: "claude",
    profiles: [holder, target],
    snapshots: [quota(holder, new Date(Date.now() + 600_000).toISOString(), 1)],
    storeRoot: storeRoot(),
    continuity: continuity(),
    input: { continuation: successor(first, first.result.lifecycle) },
    script: function* (ctx) {
      if (!ctx.resume) {
        expect(ctx.context?.mayConsentToAccountSwitch?.(ctx.spec) ?? false).toBe(false);
        yield init(ctx.emit, "new-packet-fixture");
        yield ctx.emit({ type: "message", text: "used evidence", final: true });
        yield completed(ctx.emit);
      } else {
        expect(ctx.context?.mayConsentToAccountSwitch?.(ctx.spec)).toBe(true);
        yield* finishedTurn(ctx);
      }
    },
  });
}

it.each(["in-run", "Continue", "same-profile Continue in the chain"])(
  "fix7 B1: a clean retry does not close the older unconfirmed launch (%s)",
  async (path) => {
    const first = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: path === "in-run" ? ["a", "b"] : ["a"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      maxRetries: 1,
      script: function* (ctx) {
        if (ctx.profile !== "a") return yield* finishedTurn(ctx);
        yield init(ctx.emit);
        if (ctx.tryOfProfile === 1) {
          seedSession(storeRoot(), "a", SID);
          yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
          yield ctx.emit({ type: "error", error: "fixture transport error" });
          yield ctx.emit({
            type: "completed",
            payload: { exit_code: 1, output_drain: "truncated" },
          });
        } else yield* exitedLimit(ctx.emit);
      },
    });
    expect(spawnsOf(first)).toEqual([
      ["a", null],
      ["a", SID],
    ]);
    expect(existsSync(transcript("b"))).toBe(false);
    if (path === "in-run") {
      expectMoveStatus(first, "native_session_writer_unconfirmed");
      expect(first.result.lifecycle).toBe("failed");
      expect(first.capsule?.holderProfileId).toBe("a");
      expect(existsSync(transcript("a"))).toBe(true);
      return;
    }
    const middle =
      path === "same-profile Continue in the chain"
        ? await run({
            mode: "ask",
            harnessId: "claude",
            profiles: ["a"],
            storeRoot: storeRoot(),
            continuity: continuity(),
            input: { continuation: successor(first) },
            script: function* (ctx) {
              yield* finishedTurn(ctx);
            },
          })
        : null;
    if (middle) expect(spawnsOf(middle)).toEqual([["a", SID]]);
    const old = readFileSync(transcript("a"), "utf8");
    const predecessor = middle
      ? {
          ...successor(middle, "succeeded"),
          from: { ...successor(middle, "succeeded").from, ancestors: [successor(first).from] },
        }
      : successor(first);
    const last = middle
      ? await run({
          mode: "ask",
          harnessId: "claude",
          profiles: ["a", "b"],
          snapshots: [quota("a", new Date(Date.now() + 600_000).toISOString(), 1)],
          storeRoot: storeRoot(),
          continuity: continuity(),
          input: { continuation: predecessor },
          script: function* (ctx) {
            if (ctx.resume) return yield* finishedTurn(ctx);
            yield init(ctx.emit, "chain-packet-fixture");
            yield ctx.emit({ type: "message", text: "carried chain evidence", final: true });
            yield completed(ctx.emit);
          },
        })
      : await nextProfile(first, "a", "b");
    expect(spawnsOf(last)).toEqual([["b", null]]);
    expectMoveStatus(last, "native_session_writer_unconfirmed");
    expect(last.receipts[0]).toMatchObject({ carrier: "packet", memory: "partial" });
    expect(receiptsOf(last)[0]?.payload["move_note"]).toContain("writer termination");
    expect(readFileSync(transcript("a"), "utf8")).toBe(old);
    expect(existsSync(transcript("b"))).toBe(false);
  },
);

function writeLegacyNativeJournal(runDir: string) {
  const file = join(runDir, "events.jsonl");
  const rows = readFileSync(file, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as RunEvent);
  const retained = rows.filter(
    (e) =>
      !["claude_native_resume_open", "claude_native_writer_reaped"].includes(
        String((e.payload["payload"] as Record<string, unknown> | undefined)?.["code"]),
      ),
  );
  writeFileSync(
    file,
    retained
      .map((e, i) => {
        const payload = { ...e.payload };
        if (e.type === "harness.started") delete payload["session_id"];
        return JSON.stringify({ ...e, payload, seq: i + 1 });
      })
      .join("\n") + "\n",
  );
}

it.each(["Continue", "in-run"] as const)(
  "fix8 legacy: a native receipt without init keeps A2 open after A1 exited (%s)",
  async (path) => {
    const first = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      maxRetries: 1,
      script: function* (ctx) {
        if (ctx.tryOfProfile === 1) {
          seedSession(storeRoot(), "a", SID);
          yield init(ctx.emit);
          yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
          yield ctx.emit({ type: "error", error: "fixture transport error" });
          yield completed(ctx.emit, 1);
          return;
        }
        expect(ctx.resume).toBe(SID);
        yield ctx.emit({ type: "error", error: "fixture drain failed before init" });
        yield ctx.emit({ type: "completed", payload: { exit_code: 1, output_drain: "truncated" } });
      },
    });
    expect(spawnsOf(first)).toEqual([
      ["a", null],
      ["a", SID],
    ]);
    expect(first.receipts).toEqual([expect.objectContaining({ carrier: "native" })]);
    writeLegacyNativeJournal(first.result.runDir);
    const before = readFileSync(transcript("a"), "utf8");
    const next =
      path === "Continue"
        ? await nextProfile(first, "a", "b")
        : await run({
            mode: "ask",
            harnessId: "claude",
            profiles: ["a", "b"],
            storeRoot: storeRoot(),
            continuity: continuity(),
            input: {
              repoRoot: first.root,
              threadId: "legacy-fixture",
              threadContinuity: {
                profileId: "a",
                turnId: "next",
                priorTurns: [{ id: "first", prompt: "prior", runId: first.result.runId }],
                laneCheckpoints: [],
              },
            },
            script: function* (ctx) {
              if (ctx.profile === "b") return yield* finishedTurn(ctx);
              yield init(ctx.emit);
              yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
              yield* exitedLimit(ctx.emit);
            },
          });
    expect(spawnsOf(next)).toEqual([path === "Continue" ? ["b", null] : ["a", null]]);
    expectMoveStatus(next, "native_session_writer_unconfirmed");
    expect(readFileSync(transcript("a"), "utf8")).toBe(before);
    expect(existsSync(transcript("b"))).toBe(false);
  },
);

it.each([false, true])(
  "fix8 lineage: deleted R0 command does not erase its writer (journal missing=%s)",
  async (missing) => {
    const cfg = {
      mode: "ask" as const,
      harnessId: "claude",
      profiles: ["a"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      maxRetries: 0,
    };
    const first = await run({
      ...cfg,
      script: function* (ctx) {
        seedSession(storeRoot(), "a", SID);
        yield init(ctx.emit);
        yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        yield ctx.emit({ type: "error", error: "fixture unconfirmed writer" });
        yield ctx.emit({ type: "completed", payload: { exit_code: 1, output_drain: "truncated" } });
      },
    });
    const middle = await run({
      ...cfg,
      input: { continuation: successor(first) },
      script: finishedTurn,
    });
    expect(spawnsOf(middle)).toEqual([["a", SID]]);
    expect(
      JSON.parse(
        readFileSync(join(middle.result.runDir, "context", "continuation.json"), "utf8"),
      )[0],
    ).toMatchObject({ runId: first.result.runId });
    if (missing) rmSync(join(first.result.runDir, "events.jsonl"));
    const before = readFileSync(transcript("a"), "utf8");
    const next = await run({
      ...cfg,
      profiles: ["a", "b"],
      snapshots: [quota("a", new Date(Date.now() + 600_000).toISOString(), 1)],
      input: {
        continuation: continuationForRun(
          ControlRunStartRequest.parse({ prompt: "continue", continueFrom: middle.result.runId }),
          {
            getByRunId: (id) =>
              id === middle.result.runId
                ? {
                    runId: id,
                    runDir: middle.result.runDir,
                    state: "succeeded",
                    params: { continueFrom: first.result.runId },
                  }
                : undefined,
          },
        ),
      },
      script: function* (ctx) {
        if (ctx.resume) return yield* finishedTurn(ctx);
        yield init(ctx.emit, "fresh-lineage-packet");
        yield ctx.emit({ type: "message", text: "carried evidence", final: true });
        yield completed(ctx.emit);
      },
    });
    expect(spawnsOf(next)).toEqual([["b", null]]);
    expectMoveStatus(next, "native_session_writer_unconfirmed");
    expect(next.receipts[0]).toMatchObject({ carrier: "packet" });
    expect(readFileSync(transcript("a"), "utf8")).toBe(before);
    expect(existsSync(transcript("b"))).toBe(false);
  },
);

it("fix8 stopped move keeps A's native session through its quota reset, but cannot transfer it to B", async () => {
  const reset = new Date(Date.now() + 600_000).toISOString();
  const cfg = {
    mode: "ask" as const,
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    maxRetries: 0,
  };
  const first = await run({
    ...cfg,
    script: function* (ctx) {
      if (ctx.profile === "b") return yield* finishedTurn(ctx);
      for (const ev of prior(ctx, reset))
        yield ev.type === "completed"
          ? { ...ev, payload: { ...ev.payload, output_drain: "truncated" } }
          : ev;
    },
  });
  expect(spawnsOf(first)).toEqual([["a", null]]);
  expectMoveStatus(first, "native_session_writer_unconfirmed");
  expect(first.resumable).toMatchObject({
    cause: "vendor_limit",
    resetsAt: reset,
    session: { nativeSessionId: SID, holderProfileId: "a" },
    carriers: ["native", "packet"],
  });
  const cross = await nextProfile(first, "a", "b");
  expect(spawnsOf(cross)).toEqual([["b", null]]);
  expectMoveStatus(cross, "native_session_writer_unconfirmed");
  expect(existsSync(transcript("b"))).toBe(false);
  const same = await run({
    ...cfg,
    profiles: ["a"],
    input: { continuation: successor(first) },
    script: function* (ctx) {
      expect(ctx.context?.mayConsentToAccountSwitch?.(ctx.spec) ?? false).toBe(false);
      expect(ctx.prompt).not.toContain("evidence-index-try0.md");
      expect(readFileSync(transcript("a"), "utf8")).toContain(DECISION);
      yield* finishedTurn(ctx);
    },
  });
  expect(spawnsOf(same)).toEqual([["a", SID]]);
  expect(same.receipts[0]).toMatchObject({ carrier: "native", to: { profileId: "a" } });
  expect(receiptsOf(same)[0]?.payload["account_switch_consent"]).toBeUndefined();
  expect(same.result.lifecycle).toBe("succeeded");
});

it("fix8 control: an exited writer moves to B and a spent pool retains B for native Continue", async () => {
  const cfg = {
    mode: "ask" as const,
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    maxRetries: 0,
  };
  const aReset = new Date(Date.now() + 600_000).toISOString();
  const bReset = new Date(Date.now() + 1_200_000).toISOString();
  const snapshots: QuotaSnapshot[] = [];
  const first = await run({
    ...cfg,
    snapshots,
    script: function* (ctx) {
      if (ctx.profile === "a") {
        snapshots.push(quota("a", aReset, 1));
        return yield* prior(ctx, aReset);
      }
      expect(ctx.resume).toBe(SID);
      yield init(ctx.emit);
      appendFileSync(transcript("b"), "B made progress before its limit\n");
      yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
      snapshots.push(quota("b", bReset, 1));
      yield ctx.emit({
        type: "error",
        error: "fixture B quota",
        payload: { api_error_status: 429 },
        rate_limit: { resets_at: bReset, retry_delay_ms: null, constraint_id: "five_hour" },
      });
      yield completed(ctx.emit, 1);
    },
  });
  expect(spawnsOf(first)).toEqual([
    ["a", null],
    ["b", SID],
  ]);
  expect(first.resumable).toMatchObject({
    cause: "pool_exhausted",
    resetsAt: aReset,
    session: { nativeSessionId: SID, holderProfileId: "b" },
  });
  const next = await run({
    ...cfg,
    profiles: ["b"],
    input: { continuation: successor(first) },
    script: finishedTurn,
  });
  expect(spawnsOf(next)).toEqual([["b", SID]]);
  expect(readFileSync(transcript("b"), "utf8")).toContain("B made progress before its limit");
});

function tryAcceptedB(later?: (ctx: Ctx) => Iterable<HarnessEvent>, withC = false) {
  return run({
    mode: "ask",
    harnessId: "claude",
    profiles: withC ? ["a", "b", "c"] : ["a", "b"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    maxRetries: later ? (withC ? 2 : 1) : 0,
    script: function* (ctx) {
      if (ctx.profile === "a") return yield* prior(ctx);
      if (ctx.profile === "c") return yield* finishedTurn(ctx);
      if (ctx.tryOfProfile > 1 && later) return yield* later(ctx);
      yield init(ctx.emit);
      appendFileSync(transcript("b"), "B accepted and acted\n");
      yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
      yield ctx.emit({
        type: "error",
        error: "fixture overload",
        payload: { api_error_status: 529 },
      });
      yield completed(ctx.emit, 1);
    },
  });
}

it.each([
  { label: "termination_unconfirmed", terminal: { termination_unconfirmed: true } },
  { label: "truncated drain", terminal: { output_drain: "truncated" } },
])("fix7 B2: Continue does not borrow B1's acceptance for B2's $label", async ({ terminal }) => {
  const first = await tryAcceptedB(function* (ctx) {
    yield init(ctx.emit);
    yield ctx.emit({ type: "error", error: "fixture second transport error" });
    yield ctx.emit({ type: "completed", payload: { exit_code: 1, ...terminal } });
  });
  expect(spawnsOf(first)).toEqual([
    ["a", null],
    ["b", SID],
    ["b", SID],
  ]);
  expect(receiptsOf(first)[0]?.payload).toMatchObject({ move_outcome: "accepted" });
  const b = readFileSync(transcript("b"), "utf8");
  const next = await nextProfile(first, "b", "c");
  expect(spawnsOf(next)).toEqual([["c", null]]);
  expectMoveStatus(next, "native_session_writer_unconfirmed");
  expect(readFileSync(transcript("b"), "utf8")).toBe(b);
  expect(existsSync(transcript("c"))).toBe(false);
});

it("fix7 B2: an in-run unconfirmed B resume without init blocks a transfer after B3's clean exit", async () => {
  const first = await tryAcceptedB(function* (ctx) {
    if (ctx.tryOfProfile === 2) {
      // The known SID is bound at fixture prelaunch, but the vendor never emits init.
      yield ctx.emit({ type: "error", error: "fixture transport error before init" });
      yield ctx.emit({ type: "completed", payload: { exit_code: 1, output_drain: "truncated" } });
      return;
    }
    yield init(ctx.emit);
    yield* exitedLimit(ctx.emit);
  }, true);
  expect(spawnsOf(first)).toEqual([
    ["a", null],
    ["b", SID],
    ["b", SID],
    ["b", SID],
  ]);
  expect(receiptsOf(first)[0]?.payload).toMatchObject({ move_outcome: "accepted" });
  expectMoveStatus(first, "native_session_writer_unconfirmed");
  expect(readFileSync(transcript("b"), "utf8")).toContain("B accepted and acted");
  expect(existsSync(transcript("c"))).toBe(false);
});

it.each([false, true])(
  "fix9 native holder still resumes; renewed consent requires B2 exit (confirmed=%s)",
  async (confirmed) => {
    const first = await tryAcceptedB(function* (ctx) {
      yield init(ctx.emit);
      for (const event of exitedLimit(ctx.emit))
        yield event.type === "completed" && !confirmed
          ? { ...event, payload: { ...event.payload, output_drain: "truncated" } }
          : event;
    }, !confirmed);
    expect(spawnsOf(first)).toEqual([
      ["a", null],
      ["b", SID],
      ["b", SID],
    ]);
    expect(first.resumable?.["session"]).toMatchObject({
      nativeSessionId: SID,
      holderProfileId: "b",
    });
    if (!confirmed) expectMoveStatus(first, "native_session_writer_unconfirmed");
    let consent: boolean | undefined;
    const next = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["b"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      input: { continuation: successor(first) },
      script: function* (ctx) {
        consent =
          ctx.context?.mayConsentToAccountSwitch?.(ctx.spec) === true &&
          ctx.context?.holderWritersGone?.(ctx.spec) !== false;
        yield* finishedTurn(ctx);
      },
    });
    expect(spawnsOf(next)).toEqual([["b", SID]]);
    expect(next.result.lifecycle).toBe("succeeded");
    expect(consent).toBe(confirmed);
  },
);

it.each(["fresh in-run", "inherited in-run", "fresh predecessor"] as const)(
  "fix9 expired lineage follows the native SID (%s)",
  async (path) => {
    const inherited = path === "inherited in-run";
    const firstSid = inherited ? SID : "unrelated-old-sid";
    const cfg = {
      mode: "ask" as const,
      harnessId: "claude",
      storeRoot: storeRoot(),
      continuity: continuity(),
      profiles: ["a"],
      maxRetries: 0,
    };
    const first = await run({
      ...cfg,
      script: function* (ctx) {
        seedSession(storeRoot(), "a", firstSid);
        yield init(ctx.emit, firstSid);
        yield ctx.emit({ type: "message", text: "old work", final: true });
        yield completed(ctx.emit);
      },
    });
    const priorRun = successor(first, "succeeded");
    const next = await run({
      ...cfg,
      ...(path === "fresh predecessor" ? {} : { profiles: ["a", "b"] }),
      input: {
        continuation: {
          ...priorRun,
          from: {
            ...priorRun.from,
            preference: inherited ? "auto" : "packet",
            expiredAncestors: ["expired-run-fixture"],
          },
        },
      },
      script: function* (ctx) {
        if (ctx.profile === "b") return yield* finishedTurn(ctx);
        if (!ctx.resume) seedSession(storeRoot(), "a", SID);
        yield init(ctx.emit);
        yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        if (path === "fresh predecessor") {
          yield ctx.emit({ type: "message", text: "new work", final: true });
          yield completed(ctx.emit);
        } else yield* exitedLimit(ctx.emit);
      },
    });
    if (path === "fresh predecessor") {
      expect(spawnsOf(next)).toEqual([["a", null]]);
      const last = await nextProfile(next, "a", "b");
      expect(spawnsOf(last)).toEqual([["b", SID]]);
    } else if (inherited) {
      expect(spawnsOf(next)).toEqual([["a", SID]]);
      expectMoveStatus(next, "native_session_writer_unconfirmed");
    } else {
      expect(spawnsOf(next)).toEqual([
        ["a", null],
        ["b", SID],
      ]);
      expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
    }
  },
);

it("fix7 Neon A1: another attempt with a different SID doesn't erase the held writer's exit", async () => {
  const first = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    maxRetries: 0,
    script: function* (ctx) {
      yield* prior(ctx);
    },
  });
  await appendRunEventLanded(
    join(first.result.runDir, "events.jsonl"),
    first.result.runId,
    first.events[0]!.task_id,
    "harness.event",
    {
      harness_id: "claude",
      attempt_id: "a02",
      session_id: "different-launch",
      type: "started",
      payload: { native_session_id: "different-sid" },
    },
  );
  const next = await nextProfile(first, "a", "b");
  expect(spawnsOf(next)).toEqual([["b", SID]]);
});

it.each(["current", "legacy truncated", "legacy clean"] as const)(
  "fix9 a Plan resume without init is a separate writer for the next Ask (%s)",
  async (record) => {
    const scenario = {
      mode: "ask" as const,
      harnessId: "claude",
      profiles: ["a"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      maxRetries: 0,
    };
    const first = await run({
      ...scenario,
      script: function* (ctx) {
        seedSession(storeRoot(), "a", SID);
        yield* finishedTurn(ctx);
      },
    });
    const firstTurn = { id: "first-turn", prompt: "previous turn", runId: first.result.runId };
    const binding = {
      repoRoot: first.root,
      threadId: "claude-writer-fixture",
      resumeSessions: { claude: { profileId: "a", sessionId: SID } },
      threadAccountBindings: { claude: "a" },
    };
    const lane = { harness: "claude", profileId: "a" };
    const plan = await run({
      ...scenario,
      capabilities: { plan: true },
      input: {
        ...binding,
        mode: "plan",
        threadContinuity: {
          profileId: "a",
          turnId: "plan-turn",
          priorTurns: [firstTurn],
          laneCheckpoints: [{ ...lane, turnId: firstTurn.id }],
        },
      },
      script: function* (ctx) {
        yield ctx.emit({ type: "error", error: "fixture Plan transport failure before init" });
        yield ctx.emit({
          type: "completed",
          payload: {
            exit_code: 1,
            ...(record === "legacy clean" ? {} : { output_drain: "truncated" }),
          },
        });
      },
    });
    expect(spawnsOf(plan), plan.result.summary).toEqual([["a", SID]]);
    if (record !== "current") writeLegacyNativeJournal(plan.result.runDir);
    const last = await run({
      ...scenario,
      profiles: ["a", "b"],
      input: {
        ...binding,
        threadContinuity: {
          profileId: "a",
          turnId: "ask-turn",
          laneCheckpoints: [{ ...lane, turnId: firstTurn.id }],
          priorTurns: [
            firstTurn,
            { id: "plan-turn", prompt: "try a plan", runId: plan.result.runId },
          ],
        },
      },
      script: function* (ctx) {
        if (ctx.profile === "b") return yield* finishedTurn(ctx);
        yield init(ctx.emit);
        yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        yield* exitedLimit(ctx.emit);
      },
    });
    if (record === "legacy clean") {
      expect(spawnsOf(last)).toEqual([
        ["a", SID],
        ["b", SID],
      ]);
    } else {
      expect(spawnsOf(last)).toEqual([["a", SID]]);
      expectMoveStatus(last, "native_session_writer_unconfirmed");
      expect(existsSync(transcript("a"))).toBe(true);
      expect(existsSync(transcript("b"))).toBe(false);
    }
  },
);

const SUBSTITUTED = "synthetic replacement of B's history\n";
const APPENDED = "B legitimately added more work\n";

it.each([false, true])(
  "fix7 B3: Continue tests the accepted prefix (append=%s)",
  async (append) => {
    const first = await tryAcceptedB();
    expect(receiptsOf(first)[0]?.payload).toMatchObject({ move_outcome: "accepted" });
    if (append) appendFileSync(transcript("b"), APPENDED);
    else writeFileSync(transcript("b"), SUBSTITUTED);
    const next = await nextProfile(first, "b", "c");
    expect(spawnsOf(next)).toEqual([["c", append ? SID : null]]);
    if (append) {
      expect(readFileSync(transcript("c"), "utf8")).toContain(APPENDED);
      expect(next.receipts[0]).toMatchObject({ carrier: "native_moved" });
    } else {
      expectMoveStatus(next, "native_session_source_changed");
      expect(readFileSync(transcript("b"), "utf8")).toBe(SUBSTITUTED);
      expect(existsSync(transcript("c"))).toBe(false);
    }
  },
);

it("fix7 B3: a later in-run transfer can't acquire B's substituted history", async () => {
  const first = await tryAcceptedB(function* (ctx) {
    writeFileSync(transcript("b"), SUBSTITUTED);
    yield init(ctx.emit);
    yield* exitedLimit(ctx.emit);
  }, true);
  expect(spawnsOf(first)).toEqual([
    ["a", null],
    ["b", SID],
    ["b", SID],
  ]);
  expect(receiptsOf(first)[0]?.payload).toMatchObject({ move_outcome: "accepted" });
  expectMoveStatus(first, "native_session_source_changed");
  expect(readFileSync(transcript("b"), "utf8")).toBe(SUBSTITUTED);
  expect(existsSync(transcript("c"))).toBe(false);
});

it.each(["same-size rewrite", "byte-identical replacement"])(
  "B2: refuses a third-account transfer after a %s during fresh readiness",
  async (kind) => {
    let changed = false;
    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a", "b", "c"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      onProbe(profile) {
        if (profile !== "c" || changed || !existsSync(transcript("a"))) return;
        // Only the second decision follows B's failed move: its unique copy is parked.
        const folder = dirname(transcript("b"));
        if (
          !existsSync(folder) ||
          !readdirSync(folder).some((file) => file.endsWith(".unaccepted"))
        )
          return;
        const original = readFileSync(transcript("a"), "utf8");
        if (kind === "same-size rewrite")
          writeFileSync(transcript("a"), original.replace(DECISION, "X".repeat(DECISION.length)));
        else {
          writeFileSync(`${transcript("a")}.fixture`, original);
          renameSync(`${transcript("a")}.fixture`, transcript("a"));
        }
        changed = true;
      },
      script: function* (ctx) {
        if (ctx.profile === "a") return yield* prior(ctx);
        if (ctx.profile === "c") return yield* finishedTurn(ctx);
        appendFileSync(transcript("b"), "B refused prompt\n");
        yield* refusedTurn(ctx);
      },
    });
    expect(changed).toBe(true);
    expect(spawnsOf(o)).toEqual([
      ["a", null],
      ["b", SID],
    ]);
    expect(o.result.lifecycle).toBe("failed");
    expect(o.capsule).toMatchObject({ holderProfileId: "a", nativeSessionId: SID });
    expect(o.resumable).toMatchObject({ cause: "vendor_limit", resetsAt: RESET, session: null });
    expect(existsSync(transcript("a"))).toBe(true);
    expect(existsSync(transcript("c"))).toBe(false);
    expect(o.events).toContainEqual(
      expect.objectContaining({
        type: "harness.event",
        payload: expect.objectContaining({
          payload: expect.objectContaining({ code: "native_session_move_source_unverified" }),
        }),
      }),
    );
    expect(readFileSync(join(o.result.runDir, "final", "failure.yaml"), "utf8")).toContain(
      "Restored source version changed",
    );
  },
);

it("B4: the watchdog must not transfer A after a quota signal without a terminal observation", async () => {
  let trySignal: AbortSignal | undefined;
  const o = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    inactivityTimeoutMs: 100,
    script: async function* (ctx) {
      if (ctx.profile === "b") return yield* finishedTurn(ctx);
      trySignal = ctx.spec.extra["abortSignal"] as AbortSignal;
      for (const frame of prior(ctx)) if (frame.type !== "completed") yield frame;
      // There is no terminal frame and iterator.return() cannot complete either.
      await new Promise<void>(() => {});
    },
  });
  expect(trySignal?.aborted).toBe(true);
  expect(spawnsOf(o)).toEqual([["a", null]]);
  expect(o.capsule).toMatchObject({ holderProfileId: "a", nativeSessionId: SID });
  expect(o.resumable).toMatchObject({
    cause: "vendor_limit",
    resetsAt: RESET,
    carriers: ["native", "packet"],
    session: { holderProfileId: "a", nativeSessionId: SID },
  });
  expect(readFileSync(transcript("a"), "utf8")).toContain(DECISION);
  expect(existsSync(transcript("b"))).toBe(false);
  expect(o.events).toContainEqual(
    expect.objectContaining({
      type: "harness.event",
      payload: expect.objectContaining({
        payload: expect.objectContaining({ code: "native_session_writer_unconfirmed" }),
      }),
    }),
  );
  expect(readFileSync(join(o.result.runDir, "final", "failure.yaml"), "utf8")).toContain(
    "watchdog",
  );
});

const FALLBACK = {
  harnessSettings: { fallback_model: "m2" },
  models: async () =>
    ["m1", "m2"].map((id) => ({ id, label: null, context_window: null, routes: null })),
  input: { strictModel: false },
};

/** Real parser and process-exit normalization with only fixture stdout. */
const contextExit = (ctx: Ctx, drain?: "truncated") =>
  runCliHarness({
    bin: "fixture-no-real-claude",
    args: [],
    spec: ctx.spec,
    parseEvent: withClaudeApiFailureParser(createClaudeParser(), null),
    spawn: async function* () {
      for (const row of fixtureRows("signals/terminal-prompt-too-long.jsonl"))
        yield {
          type: "stdout",
          line: JSON.stringify({
            ...row,
            session_id: SID,
            ...(row.type === "system" ? { model: "m1" } : {}),
          }),
        };
      yield { type: "exit", code: 1, signal: null, ...(drain ? { drain } : {}) };
    },
  });

it("B5: a recorded context terminal in moved B stops even a non-strict Ask with fallback", async () => {
  const o = await run({
    ...FALLBACK,
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    script: async function* (ctx) {
      if (ctx.model === "m2") {
        yield ctx.emit({ type: "message", text: "unexpected fallback", final: true });
        yield completed(ctx.emit);
      } else if (ctx.profile === "a") yield* prior(ctx);
      else for await (const frame of contextExit(ctx)) yield ctx.emit(frame);
    },
  });
  expect(o.spawns.map((s) => [s.profile, s.resume, s.model])).toEqual([
    ["a", null, "m1"],
    ["b", SID, "m1"],
  ]);
  expect(o.events.map((e) => e.type)).not.toContain("route.fallback.started");
  expect(o.resumable).toMatchObject({
    cause: "context_exhausted",
    resetsAt: RESET,
    session: { holderProfileId: "a" },
  });
  expect(readFileSync(transcript("a"), "utf8")).toContain(DECISION);
});

it.each(["restored A", "automatic C"])(
  "B6: a correction whose acknowledgement expired on B reaches %s solely as a reconciliation reference",
  async (next) => {
    const auto = next === "automatic C";
    const text = "Keep the new fixture service disabled until the check finishes.";
    const message_id = "fix4-timeout";
    let paths: ReturnType<ArtifactStore["runPaths"]> | undefined;
    let taskId = "";
    const first = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: auto ? ["a", "b", "c"] : ["a", "b"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      input: (root) => ({
        onEvent: (e) => {
          if (e.type === "run.created") {
            paths = new ArtifactStore(root).runPaths(e.run_id);
            taskId = e.task_id;
          }
        },
      }),
      script: async function* (ctx) {
        if (ctx.profile === "a") return yield* prior(ctx);
        if (ctx.profile === "c") return yield* finishedTurn(ctx);
        appendFileSync(transcript("b"), "B's received turn was not accepted\n");
        const own = paths!;
        await appendRunEventLanded(own.eventsPath, own.runId, taskId, "message.accepted", {
          message_id,
          text,
        });
        await appendRunEventLanded(own.eventsPath, own.runId, taskId, "message.refused", {
          message_id,
          text,
          attempt_id: "a01",
          outcome: "delivery_unknown",
          reason: "response_timeout",
        });
        yield ctx.emit({ type: "status", payload: { code: "live_input_delivered", message_id } });
        yield* refusedTurn(ctx);
      },
    });
    const successor = auto
      ? first
      : await run({
          mode: "ask",
          harnessId: "claude",
          profiles: ["a"],
          storeRoot: storeRoot(),
          continuity: continuity(),
          input: {
            continuation: {
              retain: false,
              from: {
                runDir: first.result.runDir,
                runId: first.result.runId,
                state: "failed",
                workOrder: "finish the check",
                preference: "auto",
              },
            },
          },
          script: function* (ctx) {
            yield* finishedTurn(ctx);
          },
        });
    expect(successor.spawns.at(-1)).toMatchObject({ profile: auto ? "c" : "a", resume: SID });
    const prompt = successor.spawns.at(-1)!.prompt;
    expect(prompt).toContain(`may not have been delivered. It was:\n\n${text}`);
    expect(prompt).toContain("do not replay it blindly");
    expect(successor.receipts.at(-1)).toMatchObject({ inputDelivery: "uncertain" });
    const rows = readFileSync(join(first.result.runDir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      rows
        .filter((row) => row.type.startsWith("message.") && row.payload?.message_id === message_id)
        .map((row) => row.type),
    ).toEqual(["message.accepted", "message.refused"]);
    if (!auto)
      expect(readFileSync(join(successor.result.runDir, "events.jsonl"), "utf8")).not.toContain(
        message_id,
      );
  },
);

it("keeps A's history and same-account carrier if its quota exit left the writer unproven", async () => {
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
  expect(o.resumable).toMatchObject({
    cause: "vendor_limit",
    resetsAt: RESET,
    carriers: ["native", "packet"],
    session: { holderProfileId: "a", nativeSessionId: SID },
  });
  expect(readFileSync(transcript("a"), "utf8")).toContain(DECISION);
});

it.each(["creates a file", "removes A's file back to baseline"])(
  "B3: does not hop on B's 429 after B silently %s",
  async (effect) => {
    const o = await run({
      mode: "agent",
      harnessId: "claude",
      profiles: ["a", "b", "c"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      script: function* (ctx) {
        const file = join(ctx.spec.cwd, "B-effect");
        const removal = effect.startsWith("removes");
        if (ctx.profile === "a") {
          if (removal) writeFileSync(file, "A's creation\n");
          return yield* prior(ctx);
        }
        if (ctx.profile === "c") return yield* finishedTurn(ctx);
        if (removal) rmSync(file);
        else writeFileSync(file, "fixture write with no tool receipt\n");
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
  },
);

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
      onSessionObserved: (...args) => void observed.push(args),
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
  expect(observed.map((row) => row.slice(3))).toEqual([["a"], ["b"]]);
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

it.each([
  ["b", false],
  ["a", true],
] as const)(
  "account %s set to manual before B starts: B may take the session over is %s",
  async (manual, allowed) => {
    const consent: unknown[] = [];
    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a", "b"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      script: function* (ctx) {
        if (ctx.profile === "a") return yield* prior(ctx);
        consent.push(ctx.context?.mayConsentToAccountSwitch?.(ctx.spec));
        // B was chosen and is about to start: only the account being entered is a new choice.
        saveAccountRules("claude", { [manual]: { role: "manual" } });
        consent.push(ctx.context?.mayConsentToAccountSwitch?.(ctx.spec));
        yield* finishedTurn(ctx);
      },
    });
    expect(spawnsOf(o)).toEqual([
      ["a", null],
      ["b", SID],
    ]);
    expect(consent).toEqual([true, allowed]);
  },
);

it.each([
  ["passed", "manual"],
  ["omitted", "reserve reached"],
  ["omitted", "allowed"],
  ["omitted", "B signed in during move"],
  ["omitted", "unrelated sign-in during move"],
] as const)("first send on moved Claude session, switch flag %s, %s", async (support, change) => {
  const launches: boolean[] = [];
  const writes: string[] = [];
  const week = {
    id: "seven_day",
    label: "week",
    used_ratio: 0.72,
    window_seconds: 604800,
    resets_at: new Date(Date.now() + 86400000).toISOString(),
    cooldown_until: null,
  };
  const probe = vi.fn(async () => support);
  vi.stubEnv("CLAUDEXOR_CLAUDE_BIN", join(testStore, "fixture-claude"));
  const adapter = createClaudeAdapter({
    detectVersion: async () => "2.1.341",
    probeAuthStatus: async () => ({
      authed: true,
      loggedIn: true,
      authMethod: "oauth",
      probeError: null,
    }),
    probeReadonlyProfile: async () => ({ supported: true, detail: "fixture", missingFlags: [] }),
    probeEffortLevels: async () => ({ levels: ["high"], live: true }),
    probeAccountSwitch: probe,
    runCliHarness: (opts) =>
      runCliHarness({
        ...opts,
        spawn: async function* (_bin, args, options) {
          launches.push(args.includes("--allow-account-switch"));
          options?.onLaunched?.();
          options?.onSpawn?.({
            write: (line) => {
              writes.push(line);
            },
            end() {},
            closed: Promise.resolve(),
          });
          options?.onTerminationConfirmed?.();
          yield { type: "exit", code: 1, signal: null };
        },
      }),
  });
  const root = tempStoreRoot();
  const file = (id: string) =>
    join(testStore, "store-" + id, "projects", claudeProjectDirName(root), SID + ".jsonl");
  mkdirSync(join(testStore, "store-b"));
  const history = JSON.stringify({ type: "assistant", message: DECISION }) + "\n";
  const opened = vi.fn();
  const { credentials } = createAccountEvidence();
  const changedTarget = change === "B signed in during move";
  const changedOther = change === "unrelated sign-in during move";
  const allowed = change === "allowed" || changedOther;
  const o = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: testStore,
    root,
    continuity: {
      ...claudeContinuity,
      async move(...args) {
        const moved = await claudeContinuity.move(...args);
        if (moved.ok && (changedTarget || changedOther))
          credentials.noteCredentialChange({
            harnessId: "claude",
            profileId: changedTarget ? "b" : "c",
          });
        return moved;
      },
    },
    deps: {
      preProgressRefusals: {
        live: () => [],
        generation: (h, id) => credentials.generation(h, id),
        bindingGeneration: (h, id) => credentials.bindingGeneration(h, id),
        record() {},
        clear() {},
      },
    },
    scriptedLaunch: true,
    input: () => {
      saveAccountRules("claude", { b: { weekly_keep_percent: 20 } });
      return {
        workspaceKind: "directory",
        threadId: "thread-move",
        threadAccountBindings: { claude: "a" },
        threadContinuity: { turnId: "now", profileId: "a", priorTurns: [], laneCheckpoints: [] },
      };
    },
    snapshots: [
      {
        subject: {
          harness: "claude",
          subject_id: "b",
          plan_label: null,
          credential_route: "vendor_native",
        },
        source: "claude_oauth_usage",
        freshness: "fresh",
        observed_at: new Date().toISOString(),
        constraints: [week],
      },
    ],
    script: async function* (ctx) {
      if (ctx.profile === "a") {
        mkdirSync(dirname(file("a")), { recursive: true });
        writeFileSync(file("a"), history);
        yield init(ctx.emit);
        yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        return yield* exitedLimit(ctx.emit);
      }
      const hooks = {
        ...ctx.hooks,
        async beforeClaudeResume() {
          await ctx.hooks.beforeClaudeResume!();
          opened();
          if (change === "manual") saveAccountRules("claude", { b: { role: "manual" } });
          if (change === "reserve reached") week.used_ratio = 0.8;
        },
      };
      for await (const event of adapter.runWithContext!(ctx.spec, hooks)) yield ctx.emit(event);
    },
  });
  if (changedTarget || changedOther)
    expect(credentials.bindingGeneration("claude", changedTarget ? "b" : "c")).toBeGreaterThan(0);
  expect(writes, o.result.summary).toHaveLength(allowed ? 1 : 0);
  expect(launches).toEqual(allowed ? [false] : []);
  if (changedTarget) {
    expect(o.result.summary).toContain("subscription login changed");
    expect(spawnsOf(o)).toEqual([["a", null]]);
  } else {
    expect(spawnsOf(o), o.result.summary).toEqual([
      ["a", null],
      ["b", SID],
    ]);
    expect(probe).toHaveBeenCalledOnce();
    expect(opened).toHaveBeenCalledOnce();
  }
  expect(receiptsOf(o)[0]?.payload).toMatchObject({ move_outcome: "reversed" });
  expect(o.capsule).toMatchObject({ holderProfileId: "a", nativeSessionId: SID });
  expect(readFileSync(file("a"), "utf8")).toBe(history);
  expect(existsSync(file("b"))).toBe(false);
});

it("publishes B's binding when the turn's thread record failed, and does not count the turn as seen", async () => {
  const observed: unknown[][] = [];
  const answered = vi.fn();
  const o = await run({
    mode: "agent",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    input: {
      threadId: "thread-claude",
      threadAccountBindings: { claude: "a" },
      resumeSessions: { claude: { sessionId: SID, profileId: "a" } },
      threadContinuity: {
        turnId: "this-turn",
        profileId: null,
        priorTurns: ["seen", "missed"].map((id) => ({ id, prompt: id, runId: null })),
        laneCheckpoints: [{ harness: "claude", profileId: "a", turnId: "seen" }],
      },
      onRunStart: ({ runDir }) => {
        // A folder in the record's place: it cannot be written.
        mkdirSync(join(runDir, "context", "THREAD.md"), { recursive: true });
      },
      onSessionObserved: (...args) => void observed.push(args),
      onSessionAnswered: answered,
    },
    script: function* (ctx) {
      yield* ctx.profile === "a" ? prior(ctx) : finishedTurn(ctx);
    },
  });
  expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
  expect(spawnsOf(o)).toEqual([
    ["a", SID],
    ["b", SID],
  ]);
  expect(receiptsOf(o)[0]?.payload).toMatchObject({ move_outcome: "accepted" });
  expect(o.receipts[0]).toMatchObject({ memory: "partial", sourceRetirement: "retired" });
  // The thread needs B's binding to find the session, which has still seen no more than "seen":
  // B gave the final answer, but never had the record of "missed".
  expect(observed.map((row) => row.slice(3))).toEqual([["a"], ["b"]]);
  expect(answered).not.toHaveBeenCalled();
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

it.each(["a", "b", "pinned-b", "unverified-a", "unverified-b", "packet-a", "auto-busy-b"])(
  "R1: actual pool exhaustion keeps A's window; later continueFrom uses %s",
  async (nextHolder) => {
    const unverified = nextHolder.startsWith("unverified-");
    const packet = nextHolder === "packet-a";
    const busy = nextHolder === "auto-busy-b";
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
        if (unverified) appendFileSync(transcript("b"), "retained B fixture\n");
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
    const original = readFileSync(transcript("a"), "utf8");
    expect(original).toContain(DECISION);
    expect(existsSync(transcript("b"))).toBe(false);
    const retainedOriginal = `${transcript("a")}.fixture-original`;
    let bEvidence: string | undefined;
    const replacement = '{"fixture":"not the verified restoration"}\n';
    if (unverified) {
      const name = readdirSync(dirname(transcript("b"))).find((file) =>
        file.endsWith(".unaccepted"),
      );
      expect(name).toBeDefined();
      bEvidence = join(dirname(transcript("b")), name!);
      expect(readFileSync(bEvidence, "utf8")).toBe(`${original}retained B fixture\n`);
      renameSync(transcript("a"), retainedOriginal);
      writeFileSync(transcript("a"), replacement);
    }
    const holder = nextHolder.endsWith("a") ? "a" : "b";
    if (busy) seedSession(storeRoot(), "b", SID);
    const dispatches: { profile: string; resume: string | null; consent: boolean }[] = [];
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
            preference: packet ? "packet" : "auto",
          },
        },
      },
      script: function* (ctx) {
        if (packet || busy) {
          const packetSid = "packet-born-fixture";
          expect(ctx.context?.mayConsentToAccountSwitch?.(ctx.spec) ?? false).toBe(false);
          if (ctx.tryOfProfile === 1) {
            expect(ctx.resume).toBeNull();
            expect(ctx.spec.prompt).toContain("evidence-index-try0.md");
            seedSession(storeRoot(), holder, packetSid);
            yield init(ctx.emit, packetSid);
            yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
            yield ctx.emit({ type: "error", error: "fixture interrupted the packet-born try" });
            yield completed(ctx.emit, 1);
          } else {
            yield init(ctx.emit, packetSid);
            yield ctx.emit({ type: "message", final: true, text: "continued from the packet" });
            yield completed(ctx.emit);
          }
          return;
        }
        if (unverified) {
          dispatches.push({
            profile: ctx.profile,
            resume: ctx.resume,
            consent: Boolean(ctx.context?.mayConsentToAccountSwitch?.(ctx.spec)),
          });
          yield init(ctx.emit, ctx.resume ?? "fresh-packet");
          yield ctx.emit({
            type: "message",
            text: "continued from retained evidence",
            final: true,
          });
          yield completed(ctx.emit);
          return;
        }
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
    if (packet || busy) {
      expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
      expect(spawnsOf(next)).toEqual([
        [holder, null],
        [holder, "packet-born-fixture"],
      ]);
      expect(next.receipts).toEqual([
        expect.objectContaining({ carrier: "packet", memory: "partial" }),
        expect.objectContaining({ carrier: "native", memory: "partial" }),
      ]);
      expect(readFileSync(transcript("a"), "utf8")).toBe(original);
      if (busy) expect(readFileSync(transcript("b"), "utf8")).toBe(`{"sid":"${SID}"}\n`);
      else expect(existsSync(transcript("b"))).toBe(false);
      return;
    }
    if (unverified) {
      expect(dispatches).toEqual([{ profile: holder, resume: null, consent: false }]);
      expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
      expect(next.receipts[0]).toMatchObject({ carrier: "packet", from: { profileId: "a" } });
      expect(next.events).toContainEqual(
        expect.objectContaining({
          type: "harness.event",
          payload: expect.objectContaining({
            payload: expect.objectContaining({ code: "native_session_move_source_unverified" }),
          }),
        }),
      );
      expect(readFileSync(transcript("a"), "utf8")).toBe(replacement);
      expect(readFileSync(retainedOriginal, "utf8")).toBe(original);
      expect(readFileSync(bEvidence!, "utf8")).toBe(`${original}retained B fixture\n`);
      expect(existsSync(transcript("b"))).toBe(false);
      return;
    }
    expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
    expect(next.receipts[0]).toMatchObject({
      carrier: holder === "a" ? "native" : "native_moved",
      to: { profileId: holder },
    });
  },
);

it.each([true, false])(
  "Continue moves a legacy-writer transcript with recorded exit (consent=%s)",
  async (allow) => {
    const first = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a"],
      storeRoot: storeRoot(),
      continuity: continuity(),
      maxRetries: 0,
      script: function* (ctx) {
        yield* prior(ctx);
      },
    });
    const original = readFileSync(transcript("a"), "utf8");
    expect(first.resumable?.session).toMatchObject({ nativeSessionId: SID, holderProfileId: "a" });
    expect(first.capsule).not.toHaveProperty("writerExit"); // same capsule schema as before the feature
    const consent: boolean[] = [];
    const next = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a", "b"],
      storeRoot: storeRoot(),
      snapshots: [quota("a", new Date(Date.now() + 60_000).toISOString(), 1)],
      harnessSettings: { allow_account_switch: allow },
      continuity: continuity(),
      input: {
        continuation: {
          retain: false,
          from: {
            runDir: first.result.runDir,
            runId: first.result.runId,
            state: "failed",
            preference: "auto",
            workOrder: "continue on B",
          },
        },
      },
      script: function* (ctx) {
        const flag = ctx.context?.mayConsentToAccountSwitch?.(ctx.spec) ?? false;
        consent.push(flag);
        if (flag) yield ctx.emit({ type: "status", payload: { account_switch_consent: "passed" } });
        yield* finishedTurn(ctx);
      },
    });
    expect(spawnsOf(next)).toEqual([["b", SID]]);
    expect(consent).toEqual([allow]);
    expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
    expect(next.receipts[0]).toMatchObject({ carrier: "native_moved", to: { profileId: "b" } });
    expect(receiptsOf(next)[0]?.payload["account_switch_consent"]).toBe(
      allow ? "passed" : undefined,
    );
    expect(readFileSync(transcript("b"), "utf8")).toBe(`${original}b finished the work\n`);
    expect(existsSync(transcript("a"))).toBe(false);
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

it.each(["deny path", "Git capture refusal", "requested review"])(
  "NR5-B1: a finished B with open custody still runs %s and never repairs",
  async (gate) => {
    let reviewLaunches = 0;
    let refuseCapture = false;
    const actual = WorkspaceManager.prototype.captureDiff;
    if (gate === "Git capture refusal") {
      vi.spyOn(WorkspaceManager.prototype, "captureDiff").mockImplementation(function (
        this: WorkspaceManager,
        envelope,
        owner,
      ) {
        if (refuseCapture)
          return Promise.reject(
            Object.assign(new Error("fixture Git capture refused"), {
              code: "capture_read_failed",
            }),
          );
        return actual.call(this, envelope, owner);
      });
    }
    const review = gate === "requested review";
    const o = await run({
      mode: "agent",
      harnessId: "claude",
      profiles: ["a", "b"],
      storeRoot: storeRoot(),
      continuity: withoutCensus(),
      input: {
        ...FAILING_GATE,
        inPlace: false,
        review,
        denyPaths: gate === "deny path" ? ["custody-test.txt"] : [],
        paidBudget: { kind: "finite", maxUsd: 10 },
      },
      ...(review
        ? {
            reviewers: (["openai", "anthropic"] as const).map((providerFamily) => ({
              providerFamily,
              adapter: {
                id: `fixture-reviewer-${providerFamily}`,
                async discover() {
                  return HarnessManifest.parse({
                    id: this.id,
                    display_name: "Fake reviewer",
                    kind: "local_cli",
                    provider_family: providerFamily,
                    capabilities: { review: true, read_files: true },
                  });
                },
                async doctor() {
                  return ConformanceReport.parse({
                    harness_id: this.id,
                    status: "ok",
                    enabled_intents: ["review"],
                  });
                },
                async *run(spec) {
                  reviewLaunches++;
                  const frame = { session_id: spec.session_id, ts: new Date().toISOString() };
                  yield {
                    ...frame,
                    type: "started",
                    observed_model: "fixture-reviewer",
                    credential_route: "managed_api_key",
                  };
                  yield { ...frame, type: "message", text: "[]", final: true };
                  yield {
                    ...frame,
                    type: "usage",
                    usage: { cost_usd: 0.001 },
                    credential_route: "managed_api_key",
                  };
                  yield { ...frame, type: "completed" };
                },
              },
            })),
          }
        : {}),
      script: function* (ctx) {
        if (ctx.profile === "a" && ctx.tryOfProfile === 1) return yield* prior(ctx);
        refuseCapture = gate === "Git capture refusal";
        writeFileSync(join(ctx.spec.cwd, "custody-test.txt"), "B's work\n");
        yield* finishedTurn(ctx, { output_drain: "truncated" });
      },
    });
    expect(spawnsOf(o)).toEqual([
      ["a", null],
      ["b", SID],
    ]);
    if (gate === "Git capture refusal") {
      expect(o.result.facts).toMatchObject({ lifecycle: "failed", reason: "capture_refused" });
      expect(readFileSync(join(o.result.runDir, "final", "failure.yaml"), "utf8")).toContain(
        "capture_read_failed",
      );
    } else if (review) expect(reviewLaunches).toBe(2);
    else {
      const findings = readFileSync(join(o.result.runDir, "reviews", "a01.yaml"), "utf8");
      expect(findings).toContain("candidate touched denied path(s) (deny_paths): custody-test.txt");
      expect(findings).toContain("severity: BLOCK");
    }
    const decision = join(o.result.runDir, "final", "decision.yaml");
    if (existsSync(decision))
      expect(readFileSync(decision, "utf8")).not.toMatch(/apply_recommendation: apply(?:\s|$)/);
  },
);

it.each(["ask", "agent"] as const)(
  "Neon D-16d: %s does not start a one-shot continuation over unresolved moved custody",
  async (mode) => {
    let launches = 0;
    const o = await run({
      mode,
      harnessId: "claude",
      profiles: ["a", "b"],
      storeRoot: storeRoot(),
      continuity: withoutCensus(),
      input: { inPlace: false },
      script: function* (ctx) {
        if (++launches > 2) {
          yield init(ctx.emit, "fresh-over-unsettled-writer");
          yield ctx.emit({ type: "message", text: "unexpected one-shot", final: true });
          yield completed(ctx.emit);
          return;
        }
        if (ctx.profile === "a") return yield* prior(ctx);
        yield init(ctx.emit);
        appendFileSync(transcript("b"), "verified partial work\n");
        yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        for (const ev of createClaudeParser()(
          {
            type: "result",
            subtype: "success",
            is_error: true,
            terminal_reason: "rapid_refill_breaker",
          },
          ctx.spec.session_id,
        ) ?? [])
          yield ctx.emit(ev);
        yield ctx.emit({ type: "completed", payload: { exit_code: 0, output_drain: "truncated" } });
      },
    });
    expect(spawnsOf(o)).toEqual([
      ["a", null],
      ["b", SID],
    ]);
    expect(o.events.map((e) => e.type)).not.toContain("run.continuation");
    expect(receiptsOf(o)[0]?.payload).toMatchObject({
      move_outcome: "accepted",
      move_stop_reason: "custody_unresolved",
    });
    expect(readFileSync(transcript("b"), "utf8")).toContain("verified partial work");
  },
);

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
            onSessionObserved: (_harness, _session, _model, holder) => {
              if (holder === "b") throw new Error("fixture: thread store is down");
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

it("a skipped holder write keeps A's backup and sends B's answer on the next turn", async () => {
  const { credentials } = createAccountEvidence();
  const threadId = "thread-claude";
  const resumeSessions = { claude: { sessionId: SID, profileId: "a" } };
  const previous = { id: "previous", prompt: "First question", runId: null };
  const mark = { harness: "claude", profileId: "a", turnId: previous.id };
  const threadContinuity = {
    turnId: "moved",
    profileId: null,
    priorTurns: [previous],
    laneCheckpoints: [mark],
  };
  const recordSession = vi.fn();
  let current: ReturnType<typeof captureSessionBindings>;
  const first = await run({
    root: tempStoreRoot(),
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: storeRoot(),
    continuity: continuity(),
    registryProfiles(rows) {
      current = captureSessionBindings(credentials, rows, () => rows);
      return rows;
    },
    input: () => ({
      prompt: "Moved question",
      workspaceKind: "directory",
      threadId,
      threadContinuity,
      resumeSessions,
      ...threadSessionHooks(
        { recordSession, rejectSession: vi.fn() },
        threadId,
        threadContinuity,
        current,
      ),
    }),
    script: function* (ctx) {
      if (ctx.profile === "a") return yield* prior(ctx);
      // Same row metadata, different registration by the time B finishes.
      credentials.clearSubject("claude", "b");
      yield* finishedTurn(ctx);
    },
  });
  expect(spawnsOf(first)).toEqual([
    ["a", SID],
    ["b", SID],
  ]);
  expect(first.result.lifecycle, first.result.summary).toBe("succeeded");
  expect(receiptsOf(first)[0]?.payload).toMatchObject({
    move_outcome: "accepted",
    move_stop_reason: "custody_unresolved",
    receipt: { sourceRetirement: "not_confirmed", memory: "unknown" },
  });
  expect(recordSession.mock.calls).toEqual([[threadId, "claude", SID, null, "a", null, undefined]]);
  expect(threadContinuity.laneCheckpoints).toEqual([mark]);
  expect(readMove(SID)).toMatchObject({
    state: "accepted",
    thread: { threadId, turnId: "moved" },
  });
  const source = dirname(transcript("a"));
  const [backup] = readdirSync(source);
  expect(backup).toContain(".claudexor-moved-");
  const saved = readFileSync(join(source, backup!), "utf8");
  expect(saved).toContain(DECISION);
  expect(readFileSync(transcript("b"), "utf8")).toContain("b finished the work");

  // B is absent on the next input. A's native history is still in custody.
  const next = await run({
    mode: "ask",
    root: first.root,
    harnessId: "claude",
    profiles: ["a"],
    storeRoot: storeRoot(),
    continuity: fileStoreContinuity({ resumeBlocked: (id) => reconcileClaudeMove(id) }),
    input: {
      prompt: "Next question",
      workspaceKind: "directory",
      threadId,
      resumeSessions,
      threadContinuity: {
        ...threadContinuity,
        turnId: "next",
        priorTurns: [
          previous,
          { id: "moved", prompt: "Moved question", runId: first.result.runId },
        ],
      },
    },
    script: function* ({ emit }) {
      yield init(emit, "fresh");
      yield emit({ type: "message", final: true, text: "continued" });
      yield completed(emit);
    },
  });
  expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
  expect(spawnsOf(next)).toEqual([["a", null]]);
  expectMoveStatus(next, "native_session_move_unresolved");
  expect(next.spawns[0]?.prompt).toContain("THREAD.md");
  const packet = readFileSync(join(next.result.runDir, "context", "THREAD.md"), "utf8");
  const answer = readFileSync(join(first.result.runDir, "final", "answer.md"), "utf8").trim();
  expect(answer).toContain("finished");
  expect(packet).toContain("Moved question");
  expect(packet).toContain(answer);
  expect(readFileSync(join(source, backup!), "utf8")).toBe(saved);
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

it.each([
  ["agent", "oauth_token"],
  ["ask", "oauth_token"],
  ["agent", "api_key"],
  ["ask", "api_key"],
] as const)(
  "a one-shot %s uses a packet for a disposable %s Claude profile",
  async (mode, kind) => {
    const defaultStore = join(storeRoot(), "default-login");
    vi.stubEnv("CLAUDEXOR_CLAUDE_NATIVE_DIR", defaultStore);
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
        yield* exitedLimit(emit);
      },
    });
    expect(first.resumable).toMatchObject({ session: { nativeSessionId: SID } });
    const sourceBefore = readFileSync(source, "utf8");
    const defaultProjects = join(defaultStore, "projects");
    let targetStore = "";
    const next = await run({
      mode,
      harnessId: "claude",
      profiles: ["a", "b"],
      pinned: "b",
      storeRoot: storeRoot(),
      continuity: claudeContinuity,
      // B has no native-login locator: its store belongs to the scoped HOME.
      registryProfiles: ([a, b]) => [
        a!,
        {
          ...b!,
          credential_kind: kind,
          secret_ref: kind === "oauth_token" ? "claude_oauth:b" : "anthropic:b",
          isolation_locator: null,
        },
      ],
      input: (repoRoot) => ({
        ...(mode === "agent" ? { delegated: true, executionRoot: repoRoot } : {}),
        ...(kind === "api_key" ? { authPreference: "api_key" as const } : {}),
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
      script: function* ({ context, emit, spec, resume }) {
        targetStore = spec.env!.CLAUDE_CONFIG_DIR!;
        expect(spec.credential_profile).toMatchObject({ profile_id: "b", credential_kind: kind });
        if (kind === "api_key") {
          expect(spec.auth_preference).toBe("api_key");
          expect(context?.beforeMovedResume).toBeUndefined();
          expect(existsSync(defaultProjects)).toBe(false);
          expect(readFileSync(source, "utf8")).toBe(sourceBefore);
        }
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
    expect(readFileSync(source, "utf8")).toBe(sourceBefore);
    expect(spawnsOf(next)).toEqual([["b", null]]);
    expect(next.receipts).toEqual([
      expect.objectContaining({ carrier: "packet", memory: "partial", to: { profileId: "b" } }),
    ]);
    expect(next.spawns[0]?.prompt).toContain("evidence-index-try0.md");
    if (kind === "api_key") expect(existsSync(defaultProjects)).toBe(false);
    // Ask's throwaway HOME is already outside the stores the adapter may own.
    expect(receiptsOf(next)[0]?.payload["move_note"]).toContain(
      kind === "api_key"
        ? "API-key profile has no verified native session store"
        : mode === "agent"
          ? "disposable envelope"
          : "must live under",
    );
  },
);

/** A pinned Claude API-key or setup-token row has no login directory: the store of its sessions
 * is the scoped CLAUDE_CONFIG_DIR of the try that wrote them. */
const paidRow = (
  mode: "agent" | "ask" = "ask",
  kind: "api_key" | "oauth_token" = "api_key",
): Omit<Parameters<typeof run>[0], "script" | "input"> => ({
  mode,
  harnessId: "claude",
  profiles: ["b"],
  pinned: "b",
  storeRoot: storeRoot(),
  continuity: claudeContinuity,
  registryProfiles: ([b]) => [
    {
      ...b!,
      credential_kind: kind,
      secret_ref: kind === "api_key" ? "anthropic:b" : "claude_oauth:b",
      isolation_locator: null,
    },
  ],
});

/** Write the session transcript where this try's Claude process would keep it. */
function writeScopedTranscript(spec: Ctx["spec"]): string {
  const store = spec.env!.CLAUDE_CONFIG_DIR!;
  const file = join(store, "projects", claudeProjectDirName(spec.cwd), `${SID}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${DECISION}\n`);
  return file;
}

/** No pinned account: the explicit API key has no account row, and `b` is an unrelated
 * subscription row. */
const paidNoRow = (
  mode: "agent" | "ask" = "ask",
): Omit<Parameters<typeof run>[0], "script" | "input"> => ({
  mode,
  harnessId: "claude",
  profiles: ["b"],
  storeRoot: storeRoot(),
  continuity: claudeContinuity,
  apiKeyReady: true,
});

/** A first thread Ask on the paid key or row `b` (`null` with `paidNoRow`), and the input of
 * the thread's next turn bound to it. */
async function paidThreadAsk(
  profileId: string | null = "b",
  scenario = paidRow(),
  authPreference: "api_key" | "subscription" = "api_key",
) {
  vi.stubEnv("CLAUDEXOR_CLAUDE_NATIVE_DIR", join(storeRoot(), "default-login"));
  const threadId = `api-key-thread-${SID}`;
  const observed: Array<{ sessionId: string; profileId: string | null }> = [];
  let lane = "";
  let transcriptFile = "";
  const sends: unknown[] = [];
  const first = await run({
    ...scenario,
    input: {
      threadId,
      authPreference,
      onSessionObserved: (_harness, sessionId, _model, profileId) =>
        void observed.push({ sessionId, profileId: profileId ?? null }),
    },
    script: function* ({ emit, spec }) {
      sends.push([spec.auth_preference, spec.credential_profile?.profile_id ?? null]);
      lane = spec.env!.CLAUDE_CONFIG_DIR!;
      transcriptFile = writeScopedTranscript(spec);
      yield init(emit);
      yield emit({ type: "message", final: true, text: "first answer" });
      yield completed(emit);
    },
  });
  expect(first.result.lifecycle, first.result.summary).toBe("succeeded");
  expect(sends).toEqual([[authPreference, profileId]]);
  expect(observed.at(-1)).toEqual({ sessionId: SID, profileId });
  expect(readFileSync(transcriptFile, "utf8")).toBe(`${DECISION}\n`);
  const next: Partial<RunInput> = {
    repoRoot: first.root,
    threadId,
    authPreference,
    resumeSessions: { claude: observed.at(-1)! },
    threadContinuity: {
      turnId: "turn-2",
      profileId,
      priorTurns: [{ id: "turn-1", prompt: "first question", runId: first.result.runId }],
      laneCheckpoints: [{ harness: "claude", profileId, turnId: "turn-1" }],
    },
  };
  return { next, lane, transcriptFile, profileId, authPreference };
}

/** The thread's next turn resumes that Ask from the same owned Claude config.
 * `agent` is one ordinary in-place Agent turn (not delegated). */
async function expectNextTurnResumes(
  {
    next,
    lane,
    transcriptFile,
    profileId,
    authPreference,
  }: Awaited<ReturnType<typeof paidThreadAsk>>,
  scenario: Omit<Parameters<typeof run>[0], "script" | "input">,
) {
  const sends: unknown[] = [];
  const second = await run({
    ...scenario,
    input: next,
    script: function* ({ emit, spec, resume }) {
      sends.push([
        spec.env?.["CLAUDE_CONFIG_DIR"],
        spec.env?.["HOME"] ?? process.env["HOME"],
        spec.auth_preference,
        spec.credential_profile?.profile_id ?? null,
      ]);
      if (resume) {
        // Appended where this try's Claude would look, not at the path the first turn used.
        const project = join(
          spec.env!.CLAUDE_CONFIG_DIR!,
          "projects",
          claudeProjectDirName(spec.cwd),
        );
        appendFileSync(join(project, `${resume}.jsonl`), "second turn\n");
      }
      if (scenario.mode === "agent") writeFileSync(join(spec.cwd, "turn-2.txt"), "done\n");
      yield init(emit, resume ?? "fresh-without-resume");
      yield emit({ type: "message", final: true, text: "second answer" });
      yield completed(emit);
    },
  });
  // Ask runs under the lane HOME; the ordinary Agent keeps the native HOME.
  const home = scenario.mode === "ask" ? dirname(lane) : process.env["HOME"];
  expect(sends).toEqual([[lane, home, authPreference, profileId]]);
  expect(spawnsOf(second)).toEqual([[profileId ?? UNPINNED, SID]]);
  expect(second.result.lifecycle, second.result.summary).toBe("succeeded");
  expect(readFileSync(transcriptFile, "utf8")).toBe(`${DECISION}\nsecond turn\n`);
  expect(JSON.stringify(second.events)).not.toContain("native_session_store_unverified");
}

it.each([
  ["ask", "api_key", "api_key"],
  ["agent", "api_key", "api_key"],
  ["ask", "oauth_token", "subscription"],
] as const)(
  "a thread %s turn resumes the pinned %s row's Ask from the same owned Claude config",
  async (mode, kind, preference) => {
    const asked = await paidThreadAsk("b", paidRow("ask", kind), preference);
    await expectNextTurnResumes(asked, paidRow(mode, kind));
  },
);

it.each(["ask", "agent"] as const)(
  "a thread %s turn whose lane transcript is gone sends the thread packet, not --resume",
  async (mode) => {
    const { next, lane, transcriptFile } = await paidThreadAsk();
    rmSync(transcriptFile);
    const stores: Array<string | undefined> = [];
    const second = await run({
      ...paidRow(mode),
      input: next,
      script: function* ({ emit, spec, resume }) {
        stores.push(spec.env?.["CLAUDE_CONFIG_DIR"]);
        if (mode === "agent") writeFileSync(join(spec.cwd, "turn-2.txt"), "done\n");
        yield init(emit, resume ?? "fresh-after-packet");
        yield emit({ type: "message", final: true, text: "second answer" });
        yield completed(emit);
      },
    });
    expect(spawnsOf(second)).toEqual([["b", null]]);
    // The fresh session still belongs to the lane, so a later turn can resume it.
    expect(stores).toEqual([lane]);
    expect(second.events).toContainEqual(
      expect.objectContaining({
        type: "session.continuity",
        payload: expect.objectContaining({ kind: "packet", packet_turns: 1 }),
      }),
    );
    expect(second.spawns[0]?.prompt).toContain("THREAD.md");
    expect(second.result.lifecycle, second.result.summary).toBe("succeeded");
  },
);

it.each(["ask", "agent"] as const)(
  "deleting the default login's lanes keeps the unregistered API-key thread for its next %s",
  async (mode) => {
    const asked = await paidThreadAsk(null, paidNoRow());
    const { next, transcriptFile } = asked;
    // The alias lane that deletion of the migrated default login sweeps, with its own marker.
    const legacy = join(
      laneHomeDir(projectRuntimeDir(next.repoRoot!), next.threadId!, "claude", "default"),
      "legacy-default-login-marker",
    );
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, "legacy\n");
    purgeProfileLanes(next.repoRoot!, "claude", "default");
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(transcriptFile)).toBe(true);
    await expectNextTurnResumes(asked, paidNoRow(mode));
  },
);

it("a Deep Scan after a pinned API-key Ask gives its disposable scout no session id", async () => {
  const { next, lane } = await paidThreadAsk();
  let scoutStore: string | undefined;
  const scan = await run({
    ...paidRow(),
    input: { ...next, deepScan: true, n: 1 },
    script: function* ({ emit, spec, resume }) {
      scoutStore = spec.env?.["CLAUDE_CONFIG_DIR"];
      yield init(emit, resume ?? "scout-session");
      yield emit({ type: "message", final: true, text: "scout report" });
      yield completed(emit);
    },
  });
  // The scout runs in the run's throwaway HOME, which never held the lane transcript.
  expect(scoutStore).not.toBe(lane);
  expect(spawnsOf(scan)).toEqual([["b", null]]);
  expect(scan.result.lifecycle, scan.result.summary).toBe("succeeded");
});

it("a stopped isolated API-key Agent offers its own session or a packet, not a native move", async () => {
  vi.stubEnv("CLAUDEXOR_CLAUDE_NATIVE_DIR", join(storeRoot(), "default-login"));
  let workspace = "";
  const o = await run({
    ...paidRow("agent"),
    input: { inPlace: false, authPreference: "api_key" },
    script: function* ({ emit, spec }) {
      workspace = spec.cwd;
      writeScopedTranscript(spec);
      yield init(emit);
      yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
      yield* exitedLimit(emit);
    },
  });
  expect(workspace).not.toBe(o.root);
  expect(o.resumable).toMatchObject({ session: { holderProfileId: "b", nativeSessionId: SID } });
  // The adapter refuses to move an API-key session, so offering that carrier would be false.
  expect(o.resumable?.["carriers"]).toEqual(["native", "packet"]);
});

it("an unpinned API-key Continue of a claude-default Ask takes the packet and opens no move", async () => {
  // A run without a row names no store, so the lookup lands on claude-default's managed one.
  const defaultStore = join(storeRoot(), "store-claude-default");
  vi.stubEnv("CLAUDEXOR_CLAUDE_NATIVE_DIR", defaultStore);
  let source = "";
  const scenario: Omit<Parameters<typeof run>[0], "script" | "input"> = {
    mode: "ask",
    harnessId: "claude",
    profiles: ["claude-default"],
    storeRoot: storeRoot(),
    continuity: claudeContinuity,
    apiKeyReady: true,
  };
  const first = await run({
    ...scenario,
    script: function* ({ emit, spec }) {
      source = join(defaultStore, "projects", claudeProjectDirName(spec.cwd), `${SID}.jsonl`);
      mkdirSync(dirname(source), { recursive: true });
      writeFileSync(source, `${DECISION}\n`);
      yield init(emit);
      yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
      yield emit({ type: "message", final: true, text: "first answer" });
      yield completed(emit);
    },
  });
  expect(first.result.lifecycle, first.result.summary).toBe("succeeded");
  expect(first.capsule).toMatchObject({
    holderProfileId: "claude-default",
    nativeSessionId: SID,
  });

  let paid: unknown[] = [];
  const next = await run({
    ...scenario,
    input: {
      repoRoot: first.root,
      authPreference: "api_key",
      continuation: successor(first, "succeeded"),
    },
    script: function* ({ emit, spec, resume }) {
      paid = [spec.auth_preference, spec.credential_profile ?? null];
      yield init(emit, resume ?? "paid-fresh-after-packet");
      yield emit({ type: "status", payload: { claude_result_success: true } });
      yield emit({ type: "message", final: true, text: "finished" });
      yield completed(emit);
    },
  });
  expect(next.receipts[0]).toMatchObject({
    carrier: "packet",
    memory: "partial",
    from: { profileId: "claude-default" },
    to: { profileId: null },
  });
  expect(spawnsOf(next)).toEqual([[UNPINNED, null]]);
  expect(paid).toEqual(["api_key", null]);
  expect(next.spawns[0]?.prompt).toContain("evidence-index-try0.md");
  // Nothing was staged: no move record exists, not even a settled same-store one.
  expect(readMove(SID)).toBeNull();
  expect(readFileSync(source, "utf8")).toBe(`${DECISION}\n`);
  expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
  expect(next.events).toContainEqual(
    expect.objectContaining({
      type: "route.account.pool_exhausted",
      payload: expect.objectContaining({ fallback: "api_key_route" }),
    }),
  );
});

/** A paid thread Ask with no account row, its transcript retained in the null-account lane,
 * then a namesake of that session in the default login's store.
 *
 * PLANNER ONLY: the next run combines `threadId` with `continueFrom`, which public admission
 * refuses (`continuation-admission.test.ts` in the schema package). The two tests below drive the
 * carrier planner with a retained lane transcript; they are not an end-to-end public flow. */
async function paidNoRowAsk() {
  const defaultStore = join(storeRoot(), "default-login");
  vi.stubEnv("CLAUDEXOR_CLAUDE_NATIVE_DIR", defaultStore);
  const threadId = `no-row-thread-${SID}`;
  const scenario = paidNoRow();
  let source = "";
  let namesake = "";
  const first = await run({
    ...scenario,
    input: { threadId, authPreference: "api_key" },
    script: function* ({ emit, spec }) {
      const session = join("projects", claudeProjectDirName(spec.cwd), `${SID}.jsonl`);
      source = join(spec.env!.CLAUDE_CONFIG_DIR!, session);
      namesake = join(defaultStore, session);
      mkdirSync(dirname(source), { recursive: true });
      writeFileSync(source, `${DECISION}\n`);
      yield init(emit);
      yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
      yield emit({ type: "message", final: true, text: "first answer" });
      yield completed(emit);
    },
  });
  expect(first.result.lifecycle, first.result.summary).toBe("succeeded");
  expect(spawnsOf(first)).toEqual([[UNPINNED, null]]);
  expect(first.capsule).toMatchObject({ holderProfileId: null, nativeSessionId: SID });
  const held = first.capsule!.file!;
  expect(realpathSync(held)).toBe(realpathSync(source));
  mkdirSync(dirname(namesake), { recursive: true });
  writeFileSync(namesake, "default login namesake\n");
  // B's store exists, so a move of the namesake would have a real destination.
  mkdirSync(join(storeRoot(), "store-b"));
  const input = {
    repoRoot: first.root,
    threadId,
    continuation: successor(first, "succeeded"),
    // A bound turn: without one the engine would re-brief before looking at any store.
    threadContinuity: {
      turnId: "turn-2",
      profileId: null,
      priorTurns: [{ id: "turn-1", prompt: "first question", runId: first.result.runId }],
      laneCheckpoints: [{ harness: "claude", profileId: null, turnId: "turn-1" }],
    },
  };
  return { scenario, input, source, held, namesake };
}

it("planner only: a paid no-row Ask continued on subscription B takes a packet, not the namesake", async () => {
  const { scenario, input, source, namesake } = await paidNoRowAsk();
  const next = await run({
    ...scenario,
    input,
    script: function* ({ emit, resume }) {
      yield init(emit, resume ?? "b-fresh-after-packet");
      yield emit({ type: "status", payload: { claude_result_success: true } });
      yield emit({ type: "message", final: true, text: "finished" });
      yield completed(emit);
    },
  });
  expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
  expect(spawnsOf(next)).toEqual([["b", null]]);
  expect(next.receipts).toHaveLength(1);
  expect(next.receipts[0]).toMatchObject({
    carrier: "packet",
    memory: "partial",
    from: { profileId: null },
    to: { profileId: "b" },
  });
  expect(next.spawns[0]?.prompt).toContain("evidence-index-try0.md");
  expect(receiptsOf(next)[0]?.payload["move_note"]).toContain(
    "Could not verify the same Claude credential and store for the saved session (api_key_env)",
  );
  expect(readMove(SID)).toBeNull();
  expect(existsSync(join(storeRoot(), "store-b", "projects"))).toBe(false);
  expect(readFileSync(source, "utf8")).toBe(`${DECISION}\n`);
  expect(readFileSync(namesake, "utf8")).toBe("default login namesake\n");
  for (const file of [source, namesake])
    expect(readdirSync(dirname(file))).toEqual([`${SID}.jsonl`]);
});

it("planner only: a paid no-row Ask continued on the paid route resumes its lane transcript", async () => {
  const { scenario, input, source, namesake } = await paidNoRowAsk();
  const next = await run({
    ...scenario,
    input: { ...input, authPreference: "api_key" },
    script: function* ({ emit, spec, resume }) {
      const project = join(
        spec.env!.CLAUDE_CONFIG_DIR!,
        "projects",
        claudeProjectDirName(spec.cwd),
      );
      if (resume) appendFileSync(join(project, `${resume}.jsonl`), "continued\n");
      yield init(emit, resume ?? "paid-fresh-after-packet");
      yield emit({ type: "status", payload: { claude_result_success: true } });
      yield emit({ type: "message", final: true, text: "finished" });
      yield completed(emit);
    },
  });
  expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
  expect(spawnsOf(next)).toEqual([[UNPINNED, SID]]);
  expect(next.receipts[0]).toMatchObject({
    carrier: "native",
    from: { profileId: null },
    to: { profileId: null },
  });
  expect(readMove(SID)).toBeNull();
  expect(readFileSync(source, "utf8")).toBe(`${DECISION}\ncontinued\n`);
  expect(readFileSync(namesake, "utf8")).toBe("default login namesake\n");
});
