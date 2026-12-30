/** Ordinary Claude attempts must keep their dispatch and conversation behavior. */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, promises, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { RESUME_SESSION_MISSING } from "@claudexor/core";
import { EventLog, readRunEvents } from "@claudexor/event-log";
import { parse } from "yaml";
import {
  threadContinuityContext,
  threadRunResumeInputs,
} from "../../cli/src/thread-continuity-context.js";
import { BlobFiles } from "../../daemon/src/store/blob-files.js";
import { setGlobalGenerationInTx } from "../../daemon/src/store/generations.js";
import { createPartition } from "../../daemon/src/store/partitions.js";
import { EngineStore } from "../../daemon/src/store/store.js";
import { SqlThreadStore } from "../../daemon/src/store/threads.js";
import { Obligations } from "../../daemon/src/store/obligations.js";
import { claudeContinuity } from "../../harness-claude/src/continuity.js";
import { createClaudeParser } from "../../harness-claude/src/parse.js";
import { claudeApiRetryEvents } from "../../harness-claude/src/retry-signals.js";
import { withClaudeApiFailureParser } from "../../harness-claude/src/vendor-failure.js";
import type { PreProgressRefusalMemory } from "./pre-progress-refusal.js";
import { threadContextPointer } from "./prompt-framing.js";
import {
  fileStoreContinuity,
  limit,
  RESET,
  run,
  seedSession,
  tempStoreRoot,
} from "./inrun-continuity.test-support.js";

const SID = "ordinary-claude-id";
const PRIOR = "PRIOR-THREAD-DECISION-ONLY";
const ANSWER = "The retry's answer belongs to the original conversation.";
const specBinding = { claude: { sessionId: SID, profileId: "a" } };
const priorTurns = [{ id: "first", prompt: PRIOR, runId: null }];
const laneCheckpoints = [{ harness: "claude", profileId: "a", turnId: "first" }];
const boundInput = {
  resumeSessions: specBinding,
  threadAccountBindings: { claude: "a" },
  threadId: "ordinary-thread",
  threadContinuity: { turnId: "second", profileId: "a", priorTurns, laneCheckpoints },
};
const fallback = {
  harnessSettings: { fallback_model: "m2" },
  models: async () =>
    ["m1", "m2"].map((id) => ({ id, label: null, context_window: null, routes: null })),
};

type Scenario = Parameters<typeof run>[0];
type Ctx = Parameters<Scenario["script"]>[0];
const dispatches = ({ spawns }: Awaited<ReturnType<typeof run>>) =>
  spawns.map(({ profile, resume }) => [profile, resume]);
const fixture = (profiles = ["a"]) => {
  const storeRoot = tempStoreRoot();
  seedSession(storeRoot, "a", SID);
  return {
    mode: "ask" as const,
    harnessId: "claude",
    profiles,
    storeRoot,
    continuity: fileStoreContinuity({ rejectsCarriedState: claudeContinuity.rejectsCarriedState }),
  };
};
const init = (ctx: Ctx, sid = ctx.resume ?? "fresh-fixture") =>
  ctx.emit({ type: "started", payload: { native_session_id: sid } });
const complete = (ctx: Ctx, exit_code: number, payload = {}) =>
  ctx.emit({ type: "completed", payload: { exit_code, ...payload } });
function* finish(ctx: Ctx, payload = {}) {
  yield init(ctx);
  yield ctx.emit({ type: "message", text: ANSWER, final: true });
  yield complete(ctx, 0, payload);
}
const networkRetry = (ctx: Ctx) =>
  claudeApiRetryEvents(
    { error: "fixture network interruption", retry_delay_ms: 1 },
    ctx.spec.session_id,
    new Date().toISOString(),
  );
function* failure(ctx: Ctx, payload: Record<string, unknown> = { output_drain: "truncated" }) {
  yield ctx.emit({ type: "error", error: "fixture ordinary failure" });
  yield complete(ctx, 1, payload);
}

it("fix7 A4c: an ordinary Ask budget stop retains the native carrier without adding packet progress", async () => {
  const first = await run({
    ...fixture(),
    input: {
      ...boundInput,
      processingPreference: "standard",
      paidBudget: { kind: "finite", maxUsd: 1 },
    },
    script: function* (ctx) {
      yield init(ctx);
      yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
      yield ctx.emit({
        type: "usage",
        usage: { cost_usd: 2, cost_basis: { kind: "cash", source: "fixture" } },
      });
    },
  });
  expect(first.result.facts.reason).toBe("budget_exhausted");
  expect(dispatches(first)).toEqual([["a", SID]]);
  expect(first.resumable?.["carriers"]).toEqual(["native", "native_moved"]);
});

it("fix8 budget stop clears the served account and model's earlier refusal", async () => {
  const marks = new Set(["a/m1", "a/m2"]);
  const memory: PreProgressRefusalMemory = {
    live: () => [],
    generation: () => 0,
    record: () => {},
    clear: (_harness, profile, model) => {
      marks.delete(`${profile}/${model}`);
    },
  };
  const o = await run({
    ...fixture(),
    deps: { preProgressRefusals: memory },
    input: {
      ...boundInput,
      processingPreference: "standard",
      paidBudget: { kind: "finite", maxUsd: 1 },
    },
    script: function* (ctx) {
      yield init(ctx);
      yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
      yield ctx.emit({
        type: "usage",
        usage: { cost_usd: 2, cost_basis: { kind: "cash", source: "fixture" } },
      });
    },
  });
  expect(o.result.facts.reason).toBe("budget_exhausted");
  expect(o.resumable?.["carriers"]).toEqual(["native", "native_moved"]);
  expect([...marks]).toEqual(["a/m2"]);
});

it.each([
  { also: "nothing else", frames: [], goes: ["a", null] },
  { also: "an API 400", frames: [{ type: "error", payload: { api_error_status: 400 } }] },
] as const)(
  "a missing session, which also rejects the resume, starts a new one unless a history was refused too ($also)",
  async ({ frames, ...expected }) => {
    const o = await run({
      ...fixture(),
      input: boundInput,
      script: function* (ctx) {
        if (!ctx.resume) return yield* finish(ctx);
        for (const frame of frames) yield ctx.emit({ ...frame, error: "fixture refusal" });
        yield ctx.emit({ type: "error", error: "result subtype: error_during_execution" });
        yield complete(ctx, 1, {
          code: RESUME_SESSION_MISSING,
          native_session_id: ctx.resume,
          harness_reported_error: true,
          stderr_tail: `No conversation found with session ID: ${randomUUID()}`,
        });
      },
    });
    const goes = "goes" in expected ? [expected.goes] : [];
    expect(dispatches(o)).toEqual([["a", SID], ...goes]);
    expect(o.result.lifecycle).toBe(goes.length ? "succeeded" : "failed");
  },
);

it("fix8 ordinary fresh Continue publishes its new native thread binding", async () => {
  const f = {
    mode: "ask" as const,
    harnessId: "claude",
    profiles: ["a"],
    storeRoot: tempStoreRoot(),
    maxRetries: 1,
  };
  const first = await run({
    ...f,
    maxRetries: 0,
    script: function* (ctx) {
      yield* failure(ctx);
    },
  });
  expect(first.result.lifecycle).toBe("failed");
  expect(first.capsule).toBeNull();
  const observed: string[] = [];
  const next = await run({
    ...f,
    input: {
      threadId: "ordinary-fresh-fixture",
      threadContinuity: { profileId: "a", turnId: "second", priorTurns: [], laneCheckpoints: [] },
      onSessionObserved: (_harness, sid) => {
        observed.push(sid);
      },
      continuation: {
        retain: false,
        from: {
          runId: first.result.runId,
          runDir: first.result.runDir,
          state: "failed",
          preference: "auto",
          workOrder: "Continue the work",
        },
      },
    },
    script: function* (ctx) {
      if (ctx.tryOfProfile > 1) return yield* finish(ctx);
      seedSession(f.storeRoot, "a", SID);
      yield init(ctx, SID);
      yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
      yield* failure(ctx, {});
    },
  });
  expect(dispatches(next)).toEqual([
    ["a", null],
    ["a", SID],
  ]);
  expect(next.receipts).toEqual([
    expect.objectContaining({ carrier: "fresh", memory: "partial" }),
    expect.objectContaining({ carrier: "native", memory: "full" }),
  ]);
  expect(observed).toEqual([SID, SID]);
});

it("fix9 a failed opening write leaves an unbound thread resumable on A", async () => {
  const f = fixture(["a", "b"]);
  const { threadAccountBindings: _binding, ...unbound } = boundInput;
  const path = join(f.storeRoot, "store-a", "sessions", `${SID}.jsonl`);
  const original = readFileSync(path, "utf8");
  let openings = 0;
  const o = await run({
    ...f,
    ...fallback,
    input: {
      ...unbound,
      onEventPersist(event) {
        const body = event.payload["payload"] as Record<string, unknown> | undefined;
        if (body?.["code"] !== "claude_native_resume_open") return;
        openings++;
        throw new Error("fixture declined the opening write");
      },
    },
    script: finish,
  });
  expect(dispatches(o)).toEqual([]);
  expect(o.rotated).toEqual([]);
  expect(openings).toBe(1);
  expect(o.result).toMatchObject({ lifecycle: "failed" });
  expect(parse(readFileSync(join(o.result.runDir, "final", "failure.yaml"), "utf8"))).toMatchObject(
    {
      category: "internal",
      code: "claude_native_resume_journal_unavailable",
    },
  );
  expect(o.resumable).toMatchObject({ session: { nativeSessionId: SID, holderProfileId: "a" } });
  expect(o.resumable?.["carriers"]).toContain("native");
  expect(readFileSync(path, "utf8")).toBe(original);
});

it.each([
  ["ask", "partial write"],
  ["ask", "close"],
  ["plan", "close"],
] as const)(
  "a journal opening failure refuses ordinary %s before launch (%s)",
  async (mode, fault) => {
    const f = fixture(["a", "b"]);
    const { threadAccountBindings: _binding, ...unbound } = boundInput;
    const session = join(f.storeRoot, "store-a", "sessions", `${SID}.jsonl`);
    const original = readFileSync(session, "utf8");
    const marker = '"code":"claude_native_resume_open"';
    const error = Object.assign(new Error(`fixture opening ${fault}`), { code: "ENOSPC" });
    const open = promises.open;
    let openings = 0;
    let failures = 0;
    let partialBytes = 0;
    const spy = vi.spyOn(promises, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[1] !== "a" || !String(args[0]).endsWith("/events.jsonl")) return handle;
      const write = handle.write.bind(handle);
      const close = handle.close.bind(handle);
      let cut = false;
      let failClose = false;
      handle.write = (async (
        buffer: Uint8Array,
        offset: number,
        length: number,
        position: number | null,
      ) => {
        if (cut) {
          failures++;
          throw error;
        }
        const at = Buffer.from(buffer.subarray(offset, offset + length)).indexOf(marker);
        if (at >= 0 && ++openings === 1) {
          if (fault === "partial write") {
            const first = await write(buffer, offset, at + marker.length, position);
            partialBytes = first.bytesWritten;
            cut = true;
            return first;
          }
          failClose = true;
        }
        return write(buffer, offset, length, position);
      }) as typeof handle.write;
      handle.close = async () => {
        await close();
        if (failClose) {
          failures++;
          throw error;
        }
      };
      return handle;
    });
    const onSessionObserved = vi.fn();
    const o = await run({
      ...f,
      ...fallback,
      mode,
      capabilities: { plan: true },
      input: { ...unbound, onSessionObserved },
      script: finish,
    }).finally(() => spy.mockRestore());
    if (fault === "partial write") expect(partialBytes).toBeGreaterThan(marker.length);
    expect(failures).toBe(1);
    expect.soft(openings, "the opening cannot be appended a second time").toBe(1);
    expect.soft(dispatches(o)).toEqual([]);
    expect.soft(o.rotated).toEqual([]);
    expect.soft(o.events.filter((e) => e.type.startsWith("route.fallback."))).toEqual([]);
    expect.soft(o.result.lifecycle).toBe("failed");
    const failure = join(o.result.runDir, "final", "failure.yaml");
    expect.soft(existsSync(failure) ? parse(readFileSync(failure, "utf8")) : null).toMatchObject({
      category: "internal",
      code: "claude_native_resume_journal_unavailable",
      safeMessage: expect.stringContaining(error.message),
    });
    if (mode === "plan") {
      // Plan uses the thread's existing binding without emitting Ask's resumable receipt.
      expect(onSessionObserved).not.toHaveBeenCalled();
      expect(existsSync(join(f.storeRoot, "store-b", "sessions", `${SID}.jsonl`))).toBe(false);
      expect(readRunEvents(join(o.result.runDir, "events.jsonl")).events).toContainEqual(
        expect.objectContaining({
          type: "harness.event",
          payload: expect.objectContaining({
            credential_profile_id: "a",
            payload: { code: "claude_native_resume_open", native_session_id: SID },
          }),
        }),
      );
    } else {
      expect
        .soft(o.resumable)
        .toMatchObject({ session: { nativeSessionId: SID, holderProfileId: "a" } });
      expect.soft(o.resumable?.["carriers"]).toContain("native");
    }
    expect(readFileSync(session, "utf8")).toBe(original);
  },
);

it("fix9 a slow opening journal write does not spend the idle window", async () => {
  const emitLanded = EventLog.prototype.emitLanded;
  const spy = vi.spyOn(EventLog.prototype, "emitLanded").mockImplementation(async function (
    this: EventLog,
    ...args
  ) {
    const body = args[1]?.["payload"] as Record<string, unknown> | undefined;
    if (body?.["code"] === "claude_native_resume_open")
      await new Promise((resolve) => setTimeout(resolve, 350));
    return emitLanded.apply(this, args);
  });
  try {
    const o = await run({
      ...fixture(),
      input: boundInput,
      maxRetries: 0,
      inactivityTimeoutMs: 120,
      script: finish,
    });
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    expect(dispatches(o)).toEqual([["a", SID]]);
  } finally {
    spy.mockRestore();
  }
});

it("fix9 explicit packet with a no-progress predecessor keeps the base fresh carrier", async () => {
  const f = fixture();
  const first = await run({ ...f, maxRetries: 0, script: failure });
  expect(first.result.lifecycle).toBe("failed");
  expect(first.capsule).toBeNull();
  const next = await run({
    ...f,
    input: {
      continuation: {
        retain: false,
        from: {
          runId: first.result.runId,
          runDir: first.result.runDir,
          state: "failed",
          preference: "packet",
          workOrder: "Continue the previous work",
        },
      },
    },
    script: finish,
  });
  expect(dispatches(next)).toEqual([["a", null]]);
  expect(next.receipts[0]).toMatchObject({ carrier: "fresh" });
});

it.each(["watchdog before init", "truncated drain", "confirmed exit", "no prior thread"])(
  "ordinary parity: a network retry after %s uses the same SID and prompt",
  async (event) => {
    let timeoutSignal: AbortSignal | undefined;
    const o = await run({
      ...fixture(),
      input: event === "no prior thread" ? { resumeSessions: specBinding } : boundInput,
      maxRetries: 1,
      ...(event === "watchdog before init" ? { inactivityTimeoutMs: 100 } : {}),
      script: async function* (ctx) {
        if (ctx.tryOfProfile > 1) return yield* finish(ctx);
        if (event !== "watchdog before init") yield init(ctx);
        yield* networkRetry(ctx);
        if (event === "watchdog before init") {
          timeoutSignal = ctx.spec.extra["abortSignal"] as AbortSignal;
          await new Promise<void>(() => {}); // no terminal frame and both cleanup waits expire
          return;
        }
        yield* failure(ctx, event === "confirmed exit" ? {} : undefined);
      },
    });
    expect(dispatches(o)).toEqual([
      ["a", SID],
      ["a", SID],
    ]);
    if (event === "watchdog before init") expect(timeoutSignal?.aborted).toBe(true);
    expect(o.spawns[1]?.prompt).toBe(o.spawns[0]?.prompt);
    expect(o.receipts).toEqual([]);
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
  },
);

it.each(["truncated drain", "termination unconfirmed", "confirmed exit", "retry then rotate"])(
  "structural rotation after %s sends B the original prompt and the thread it has not seen",
  async (event) => {
    const o = await run({
      ...fixture(["a", "b"]),
      rotationEligible: ["b"],
      input: boundInput,
      maxRetries: 1,
      script: function* (ctx) {
        if (ctx.profile === "b") return yield* finish(ctx);
        yield init(ctx);
        if (event === "retry then rotate" && ctx.tryOfProfile === 1) yield* networkRetry(ctx);
        yield* failure(
          ctx,
          event === "termination unconfirmed"
            ? { termination_unconfirmed: true }
            : event === "confirmed exit" || ctx.tryOfProfile > 1
              ? {}
              : undefined,
        );
      },
    });
    expect(dispatches(o)).toEqual([
      ["a", SID],
      ...(event === "retry then rotate" ? [["a", SID]] : []),
      ["b", null],
    ]);
    // B's session is new to the thread (INV-137): the same prompt, and a pointer to the record.
    const packet = join(o.result.runDir, "context", "THREAD.md");
    expect(o.spawns.at(-1)?.prompt).toBe(
      `${o.spawns[0]?.prompt}\n\n${threadContextPointer(packet)}`,
    );
    expect(o.spawns.at(-1)?.prompt).not.toContain(PRIOR);
    expect(readFileSync(packet, "utf8")).toContain(PRIOR);
    const told = o.events.filter((event) => event.type === "session.continuity");
    expect(told.map((event) => event.payload)).toMatchObject([
      { kind: "native_resume", packet_turns: 0, lane_switched_from: null },
      {
        kind: "packet",
        packet_turns: 1,
        lane_switched_from: { harness: "claude", profileId: "a" },
      },
    ]);
    expect(o.receipts).toEqual([]);
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
  },
);

/** The prompt a packet resends before its first notice; its notices and thread records, counted. */
const resent = ({ prompt }: { prompt: string }) => ({
  original: prompt.split("\n\nThe previous process stopped (")[0],
  notices: prompt.split("Continue the task from where it stopped.").length - 1,
  records: prompt.split("Earlier conversation context for this thread").length - 1,
});
it.each<[Scenario["mode"], string, Partial<Scenario>]>([
  ["agent", "a file", { input: boundInput }],
  [
    "ask",
    "the prompt itself",
    {
      capabilities: { implementation_transport: "git_patch_envelope" },
      // A's session holds the first turn only, so A's own record is a part of the thread.
      input: {
        ...boundInput,
        threadContinuity: {
          ...boundInput.threadContinuity,
          priorTurns: [...priorTurns, { id: "between", prompt: "BETWEEN", runId: null }],
        },
      },
    },
  ],
])(
  "%s, the record in %s: a later packet on B or on C resends the thread as B was told it",
  async (mode, _where, route) => {
    const o = await run({
      ...fixture(["a", "b", "c"]),
      ...route,
      mode,
      maxRetries: 2,
      script: function* (ctx) {
        if (ctx.profile === "c") return yield* finish(ctx);
        yield init(ctx, ctx.resume ?? `b-${ctx.tryOfProfile}`);
        if (ctx.profile === "a") return yield* failure(ctx, {});
        // B's first try is replayed as it was. The second dies after work, the third on its limit.
        if (ctx.tryOfProfile === 1) yield* networkRetry(ctx);
        else yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        if (ctx.tryOfProfile < 3) return yield* failure(ctx, {});
        yield* limit(ctx.emit).filter((ev) => ev.type !== "completed");
        yield complete(ctx, 1);
      },
    });
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    expect(dispatches(o)).toEqual([
      ["a", SID],
      ["b", null],
      ["b", null],
      ["b", null],
      ["c", null],
    ]);
    expect(o.receipts.map((r) => [r["carrier"], r["cause"]])).toEqual([
      ["packet", "transport"],
      ["packet", "vendor_limit"],
    ]);
    const [left, told, replay, ...packets] = o.spawns;
    expect(told!.prompt).not.toBe(left!.prompt);
    expect(replay!.prompt).toBe(told!.prompt);
    // A packet opens a new session: only the prompt it resends can give it the thread (INV-137).
    const again = { original: told!.prompt, notices: 1, records: 1 };
    expect(packets.map(resent)).toEqual([again, again]);
  },
);

it("Continue: a brief taken over before any work is not wrapped in a later packet", async () => {
  const f = fixture(["a", "b"]);
  const first = await run({ ...f, profiles: ["a"], maxRetries: 0, script: failure });
  expect(first.result.lifecycle).toBe("failed");
  const next = await run({
    ...f,
    maxRetries: 1,
    input: {
      continuation: {
        retain: false,
        from: {
          runId: first.result.runId,
          runDir: first.result.runDir,
          state: "failed",
          preference: "auto",
          workOrder: "Continue the previous work",
        },
      },
    },
    script: function* (ctx) {
      if (ctx.tryOfProfile > 1) return yield* finish(ctx);
      yield init(ctx, `${ctx.profile}-1`);
      if (ctx.profile === "b")
        yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
      yield* failure(ctx, {});
    },
  });
  expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
  expect(dispatches(next)).toEqual([
    ["a", null],
    ["b", null],
    ["b", null],
  ]);
  const [brief, taken, packet] = next.spawns;
  expect(taken!.prompt).toBe(brief!.prompt);
  expect(resent(brief!)).toMatchObject({ notices: 1, records: 0 });
  expect(resent(packet!)).toEqual(resent(brief!));
});

it.each([false, true])(
  "ordinary parity: Ask fallback after a truncated failure (bound=%s)",
  async (bound) => {
    const o = await run({
      ...fixture(),
      ...fallback,
      input: { strictModel: false, ...(bound ? boundInput : {}) },
      maxRetries: 0,
      script: function* (ctx) {
        if (ctx.model === "m2") return yield* finish(ctx);
        yield init(ctx);
        yield* failure(ctx);
      },
    });
    expect(o.spawns.map(({ model, resume }) => [model, resume])).toEqual([
      ["m1", bound ? SID : null],
      ["m2", null], // The Ask chain grants its lane's resume only once.
    ]);
    expect(o.events.some((event) => event.type === "route.fallback.completed")).toBe(true);
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
  },
);

const failingGate = {
  attempts: 2,
  tests: [{ program: process.execPath, args: ["-e", "process.exit(1)"], envAllowlist: [] }],
};
it.each(["fresh truncated", "bound truncated", "bound confirmed", "bound ordinary error"])(
  "ordinary parity: in-place Agent repair after %s keeps its binding and checks",
  async (event) => {
    const bound = event.startsWith("bound");
    const o = await run({
      ...fixture(),
      mode: "agent",
      input: { ...failingGate, ...(bound ? { resumeSessions: specBinding } : {}) },
      maxRetries: 0,
      script: function* (ctx) {
        if (ctx.tryOfProfile === 1 && event === "bound ordinary error") {
          yield init(ctx);
          yield* failure(ctx);
          return;
        }
        appendFileSync(join(ctx.spec.cwd, "answer.txt"), `fixture edit ${ctx.tryOfProfile}\n`);
        yield* finish(
          ctx,
          ctx.tryOfProfile === 1 && event.endsWith("truncated")
            ? { output_drain: "truncated" }
            : {},
        );
      },
    });
    expect(dispatches(o)).toEqual([
      ["a", bound ? SID : null],
      ["a", bound ? SID : null],
    ]);
    expect(o.result.facts).toMatchObject({ checks: "failed", reason: "checks_failed" });
  },
);

it.each(["pinned quota", "bound context", "permission", "turn limit"])(
  "ordinary parity: a truncated drain does not override %s or withhold its SID",
  async (terminal) => {
    const o = await run({
      ...fixture(),
      input: { ...boundInput, strictModel: true },
      pinned: terminal === "pinned quota" ? "a" : undefined,
      script: function* (ctx) {
        yield init(ctx);
        if (terminal === "pinned quota") {
          yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
          yield* limit(ctx.emit).filter((ev) => ev.type !== "completed");
          yield complete(ctx, 1, { output_drain: "truncated" });
          return;
        }
        if (terminal === "permission")
          yield ctx.emit({
            type: "status",
            permission_denial: { permission: "Bash", source: "fixture" },
          });
        if (terminal === "bound context")
          yield ctx.emit({
            type: "status",
            context: {
              kind: "capacity_exhausted",
              cause: "prompt_too_long",
              native_code: null,
              pre_tokens: null,
              trigger: null,
            },
          });
        if (terminal === "turn limit")
          for (const ev of createClaudeParser()(
            { type: "result", subtype: "error_max_turns", is_error: true, num_turns: 1 },
            ctx.spec.session_id,
          ) ?? [])
            yield ctx.emit(ev);
        yield* failure(ctx);
      },
    });
    expect(dispatches(o)).toEqual([["a", SID]]);
    expect(o.resumable).toMatchObject({
      cause: {
        "pinned quota": "pinned_limit",
        "bound context": "context_exhausted",
        permission: "permission_denied",
        "turn limit": "turn_limit",
      }[terminal],
      session: { nativeSessionId: SID, holderProfileId: "a" },
      ...(terminal === "pinned quota"
        ? { resetsAt: RESET, limitCode: "subscription_window_exhausted" }
        : {}),
    });
  },
);

it.each([
  [400, true],
  [400, false],
  [529, true],
] as const)(
  "ordinary parity: after earlier transient, HTTP %s with a diagnostic message=%s",
  async (status, marker) => {
    const o = await run({
      ...fixture(),
      input: { resumeSessions: specBinding },
      maxRetries: 1,
      script: function* (ctx) {
        if (ctx.tryOfProfile > 1) return yield* finish(ctx);
        yield init(ctx);
        yield* networkRetry(ctx);
        // Real Claude parser in both versions; it attaches the new diagnostic marker on HEAD.
        const parse = withClaudeApiFailureParser(createClaudeParser(), null);
        if (marker) {
          for (const ev of parse(
            {
              type: "assistant",
              session_id: SID,
              is_api_error_message: true,
              error: status === 400 ? "invalid_request" : "overloaded",
              message: {
                model: "<synthetic>",
                content: [{ type: "text", text: `fixture API ${status}` }],
              },
            },
            ctx.spec.session_id,
          ) ?? [])
            yield ctx.emit(ev);
        }
        yield ctx.emit({
          type: "error",
          error: `fixture API ${status}`,
          payload: { api_error_status: status },
        });
        yield complete(ctx, 1, { harness_reported_error: true });
      },
    });
    expect(dispatches(o)).toEqual(
      marker
        ? [["a", SID]]
        : [
            ["a", SID],
            ["a", SID],
          ],
    );
    if (marker) {
      expect(o.events).toContainEqual(
        expect.objectContaining({
          type: "harness.event",
          payload: expect.objectContaining({ type: "message", text: `fixture API ${status}` }),
        }),
      );
      expect(o.result.lifecycle).toBe("failed");
      if (status === 400) expect(o.resumable?.session).toBeNull();
    } else expect(o.result.lifecycle).toBe("succeeded");
  },
);

it("ordinary parity: the next thread turn resumes the SID that contains the retry's answer", async () => {
  const f = fixture();
  const nativeHistory = join(f.storeRoot, "store-a", "sessions", `${SID}.jsonl`);
  const engine = await EngineStore.open({
    daemonDir: join(f.storeRoot, "engine"),
    workerEntry: resolve(import.meta.dirname, "../../daemon/dist/store/flusher-worker.js"),
  });
  const obligations = new Obligations(engine);
  try {
    const gen = engine.transaction(() => {
      const generation = createPartition(engine, "global");
      setGlobalGenerationInTx(engine, generation.pid);
      return generation;
    });
    const threads = new SqlThreadStore(engine, new BlobFiles(engine), gen, obligations);
    const thread = threads.createThread({ repoRoot: f.storeRoot });
    const bindings: string[] = [];
    const forTurn = (turnId: string): NonNullable<Scenario["input"]> => ({
      ...threadRunResumeInputs(threads, thread.id, null),
      threadId: thread.id,
      threadContinuity: threadContinuityContext({
        threads,
        threadId: thread.id,
        turnId,
        profileId: "a",
      }),
      onRunStart: ({ runId }) => threads.bindTurnRun(turnId, runId),
      onSessionObserved: (harness, sid, model, profile) => {
        bindings.push(sid);
        threads.recordSession(thread.id, harness, sid, model, profile);
      },
      onSessionAnswered: (harness, sid, model, profile) =>
        threads.recordSession(thread.id, harness, sid, model, profile, turnId),
    });
    const first = threads.createTurn(thread.id, PRIOR);
    threads.bindTurnRun(first.id, "prior-run");
    threads.recordSession(thread.id, "claude", SID, "m1", "a", first.id);
    const second = threads.createTurn(thread.id, "answer after retry");
    const o = await run({
      ...f,
      input: forTurn(second.id),
      maxRetries: 1,
      script: function* (ctx) {
        if (ctx.tryOfProfile === 1) {
          yield init(ctx);
          yield* networkRetry(ctx);
          yield* failure(ctx);
          return;
        }
        const used = ctx.resume ?? "fresh-retry";
        appendFileSync(join(f.storeRoot, "store-a", "sessions", `${used}.jsonl`), `${ANSWER}\n`);
        yield* finish(ctx);
      },
    });
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    expect(threads.laneCheckpointsForThread(thread.id)).toEqual([
      expect.objectContaining({ harness_id: "claude", profile_id: "a", turn_id: second.id }),
    ]);
    const third = threads.createTurn(thread.id, "what was your last answer?");
    let latest = "";
    const next = await run({
      ...f,
      input: forTurn(third.id),
      script: function* (ctx) {
        if (ctx.resume === SID) latest = readFileSync(nativeHistory, "utf8");
        yield* finish(ctx);
      },
    });
    expect(dispatches(next)).toEqual([["a", SID]]);
    expect(latest).toContain(ANSWER);
    expect(bindings).toEqual([SID, SID, SID]);
  } finally {
    obligations.close();
    await engine.close();
  }
});

it.each(["truncated", "legacy without an exit", "same profile"])(
  "ordinary predecessor: Continue with %s distinguishes resume from transfer",
  async (kind) => {
    const f = fixture();
    const source = join(f.storeRoot, "store-a", "sessions", `${SID}.jsonl`);
    appendFileSync(source, `${PRIOR}\n`);
    const original = readFileSync(source, "utf8");
    const first = await run({
      ...f,
      maxRetries: 0,
      input: { resumeSessions: specBinding },
      script: function* (ctx) {
        yield init(ctx);
        yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        yield ctx.emit({ type: "error", error: "fixture incomplete native turn" });
        if (kind !== "legacy without an exit")
          yield complete(ctx, 1, { output_drain: "truncated" });
      },
    });
    expect(first.result.lifecycle).toBe("failed");
    expect(first.resumable?.session).toMatchObject({ nativeSessionId: SID, holderProfileId: "a" });
    const same = kind === "same profile";
    const next = await run({
      ...f,
      profiles: same ? ["a"] : ["a", "b"],
      // Use pool selection so a prior writer that can safely move is not pinned.
      rotationEligible: same ? undefined : ["b"],
      input: {
        continuation: {
          retain: false,
          from: {
            runDir: first.result.runDir,
            runId: first.result.runId,
            state: "failed",
            preference: "auto",
            workOrder: "continue the retained work",
          },
        },
      },
      script: function* (ctx) {
        expect(ctx.context?.mayConsentToAccountSwitch?.(ctx.spec) ?? false).toBe(false);
        yield* finish(ctx);
      },
    });
    expect(dispatches(next)).toEqual([[same ? "a" : "b", same ? SID : null]]);
    expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
    expect(next.receipts[0]).toMatchObject({ carrier: same ? "native" : "packet" });
    if (!same) {
      expect(next.spawns[0]?.prompt).toContain("evidence-index-try0.md");
      expect(next.events).toContainEqual(
        expect.objectContaining({
          type: "harness.event",
          payload: expect.objectContaining({
            payload: expect.objectContaining({ code: "native_session_writer_unconfirmed" }),
          }),
        }),
      );
      expect(next.events.find((event) => event.type === "run.continuity")?.payload).toMatchObject({
        move_outcome: "refused",
        move_note: expect.stringContaining("unconfirmed"),
      });
      expect(existsSync(join(f.storeRoot, "store-b", "sessions", `${SID}.jsonl`))).toBe(false);
    }
    expect(readFileSync(source, "utf8")).toBe(original);
  },
);
