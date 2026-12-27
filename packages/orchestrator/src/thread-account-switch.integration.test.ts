/**
 * An account ends a thread's message, before any work or in the middle of it, and another account
 * answers (INV-137). A new session there is told the whole thread, and the turn shows the switch.
 * Only the session that gave the final answer has seen the message, whichever way the answer
 * came about. Any other that took part is told the message and its answer when the thread comes
 * back to it, and so is every session after a message that got no answer.
 * A session that ran without its record does not hold the thread: the next message is told it.
 *
 * The orchestrator, the daemon's thread store and the Claude adapter's parser are real. The
 * vendor's process is scripted: it knows the record its prompt gives it and what its session has
 * kept in the account's store, and no answer may come from one that lacks a part of the thread.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import {
  interactionChannelFromSpec,
  RESUME_SESSION_MISSING,
  type HarnessAdapter,
} from "@claudexor/core";
import { createFakeHarness, type FakeKind } from "@claudexor/harness-fake";
import { continuityLabel, type HarnessEvent, type QuotaSnapshot } from "@claudexor/schema";
import {
  threadContinuityContext,
  threadRunResumeInputs,
  turnContinuityRecord,
} from "../../cli/src/thread-continuity-context.js";
import { projectTurn } from "../../control-api/src/thread-projection.js";
import { BlobFiles } from "../../daemon/src/store/blob-files.js";
import { setGlobalGenerationInTx } from "../../daemon/src/store/generations.js";
import { Obligations } from "../../daemon/src/store/obligations.js";
import { createPartition } from "../../daemon/src/store/partitions.js";
import { EngineStore } from "../../daemon/src/store/store.js";
import { SqlThreadStore } from "../../daemon/src/store/threads.js";
import { createClaudeParser } from "../../harness-claude/src/parse.js";
import {
  withClaudeApiFailureParser,
  withClaudeVendorFailure,
} from "../../harness-claude/src/vendor-failure.js";
import {
  fileStoreContinuity,
  limit,
  run,
  seedSession,
  tempStoreRoot,
} from "./inrun-continuity.test-support.js";
import type { RunInput } from "./orchestrator.js";
import { threadContextPointer } from "./prompt-framing.js";

type Scenario = Parameters<typeof run>[0];
type Ctx = Parameters<Scenario["script"]>[0];
type Frame = Record<string, unknown>;

/** The adapter's scripted overload that ends in HTTP 401: its notice and its final refusal. */
const [, OVERLOAD, , REFUSED] = readFileSync(
  new URL(
    "../../harness-claude/fixtures/signals/scripted-overload-then-401.jsonl",
    import.meta.url,
  ),
  "utf8",
)
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Frame) as [Frame, Frame, Frame, Frame];
const LOGIN_REFUSED = [OVERLOAD, REFUSED];
const WINDOW_SPENT: Frame[] = [
  {
    type: "rate_limit_event",
    rate_limit_info: { status: "rejected", resetsAt: 1_900_000_000, rateLimitType: "seven_day" },
  },
  { ...REFUSED, api_error_status: 429, result: "API Error: 429 fixture words" },
];
/** The vendor's own failure: the account's login and usage window are good for a later try. */
const SERVER_ERROR: Frame[] = [
  { ...REFUSED, api_error_status: 500, result: "API Error: 500 fixture words" },
];

/** The context filled up again right after it was condensed: what the model said is not all. */
const FULL_CONTEXT = {
  type: "context",
  context: {
    kind: "capacity_exhausted",
    cause: "repeated_refill",
    native_code: null,
    trigger: "auto",
    pre_tokens: null,
  },
} as const;

/** One vendor process: its session starts, then it answers, or it ends with these frames. A
 * session that it does not name is null. */
async function* vendor(
  ctx: Ctx,
  session: string | null,
  reply: string | readonly Frame[],
  how: {
    cutShort?: boolean;
    started?: () => void;
    atWork?: () => void | Promise<void>;
    answers?: () => void;
  } = {},
): AsyncGenerator<HarnessEvent> {
  yield ctx.emit({ type: "started", payload: session ? { native_session_id: session } : {} });
  how.started?.();
  if (how.atWork) {
    yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
    await how.atWork();
  }
  if (typeof reply !== "string") {
    const { session_id } = ctx.spec;
    const parse = withClaudeApiFailureParser(createClaudeParser(), null);
    const refused = async function* (): AsyncGenerator<HarnessEvent> {
      for (const frame of reply) yield* parse(frame, session_id) ?? [];
      const payload = { exit_code: 1, harness_reported_error: true };
      yield { type: "completed", session_id, ts: new Date().toISOString(), payload };
    };
    for await (const event of withClaudeVendorFailure(refused())) yield ctx.emit({ ...event });
    return;
  }
  if (ctx.spec.access !== "readonly") {
    writeFileSync(join(ctx.spec.cwd, "served.txt"), ctx.profile);
    yield ctx.emit({ type: "file_change", payload: { path: "served.txt" } });
  }
  if (how.cutShort) yield ctx.emit(FULL_CONTEXT);
  how.answers?.();
  yield ctx.emit({ type: "message", text: reply, final: true });
  yield ctx.emit({ type: "completed" });
}

/** One vendor process that begins to work before the account's usage window ends. */
function* spentAtWork(ctx: Ctx, session: string): Generator<HarnessEvent> {
  yield ctx.emit({ type: "started", payload: { native_session_id: session } });
  yield ctx.emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
  yield* limit(ctx.emit);
}

/** The thread's record in a process's hands: in the file its prompt names, or in the prompt. */
function recordIn(prompt: string): string {
  const file = /context for this thread is at: (.+) — read it before answering/.exec(prompt)?.[1];
  const [inline, ...question] = prompt.split("## The question to answer now");
  return file ? readFileSync(file, "utf8") : question.length > 0 ? inline! : "";
}
/** What every record keeps of a question, however long: the words before its colon. */
const start = (question: string) => question.split(":")[0]!;
/** The same of the final answer that a run left; nothing when it left none. */
const finalAnswer = (runDir: string): readonly string[] =>
  ["answer.md", "plan.md", "report.md"]
    .map((name) => join(runDir, "final", name))
    .filter((file) => existsSync(file))
    .flatMap((file) => /\S+ (?:answers|merges): [^:\n]+/.exec(readFileSync(file, "utf8")) ?? []);

/** A try that does more or less than answer: it ends with these frames before any work; its usage
 * window ends once it is at work, or before it opens a session; it does not name the session it
 * answers in, or names another one; or this happens while it is at work. */
type Try =
  | readonly Frame[]
  | "spent"
  | "unopened"
  | "unnamed"
  | "another"
  | "missing"
  | (() => void | Promise<void>);

interface Message extends Omit<Partial<Scenario>, "profiles" | "storeRoot" | "input" | "script"> {
  input?: Partial<RunInput>;
  /** Harnesses with one login each take this message instead of the accounts. */
  harnesses?: readonly FakeKind[];
  /** The accounts, or the sessions, that end their first try at this message before any work. */
  refusing?: Record<string, readonly Frame[]>;
  /** The accounts whose usage window ends once their first try has begun to work. */
  spent?: readonly string[];
  /** Any other tries of an account or a harness, in their order; an undefined one answers. */
  tries?: Record<string, readonly (Try | undefined)[]>;
  /** The accounts whose answer a full context cuts short. */
  cutShort?: readonly string[];
  /** The record that cannot be written: a folder stands in its place from the start. */
  unrecorded?: string;
  /** The answer comes from a session that was not told all of the thread. */
  untold?: boolean;
  /** The thread's store fails when it is to say who has seen this message. */
  unmarked?: boolean;
  onSpawn?: (ctx: Ctx) => void;
  /** The session of a try that means to answer has started, and has not worked yet. */
  onStarted?: (ctx: Ctx) => void;
}

/** A thread that `accounts` can answer, wired to the daemon's store as its runner wires it. */
function conversation(threads: SqlThreadStore, storeRoot: string, accounts: string[]) {
  const { id } = threads.createThread({ repoRoot: storeRoot });
  let project: string | undefined; // every message works in the folder of the first one
  const runDirs = new Map<string | null, string>();
  let opened = 0;

  async function send(question: string, message: Message = {}) {
    const { input, harnesses, refusing = {}, spent = [], tries = {}, ...rest } = message;
    const { cutShort = [], unrecorded, untold = false, unmarked, ...hooked } = rest;
    const { onSpawn, onStarted, ...scenario } = hooked;
    const profileId = message.pinned ?? null;
    const earlier = threads.turnsFor(id);
    const asked = earlier.map((turn) => start(turn.prompt));
    const said = [...asked, ...earlier.flatMap((turn) => finalAnswer(runDirs.get(turn.run_id)!))];
    const turn: { turnId: string | null } = { turnId: null };
    const records: string[] = [];
    /** Who got the message, on which session, and which earlier questions it was told. */
    const calls: [who: string, resumed: string | null, told: string[]][] = [];
    /** What the thread had said before, and an answer was given without. */
    const lacked: string[] = [];

    const script = async function* (ctx: Ctx): AsyncGenerator<HarnessEvent> {
      onSpawn?.(ctx);
      const { profile: who, resume, tryOfProfile } = ctx;
      const session = resume ?? `sid-${who}${(opened += 1)}`;
      if (!resume) seedSession(storeRoot, who, session);
      const record = recordIn(ctx.prompt);
      records.push(record);
      calls.push([who, resume, asked.filter((words) => record.includes(words))]);
      const file = join(storeRoot, `store-${who}`, "sessions", `${session}.jsonl`);
      if (!existsSync(file)) {
        yield ctx.emit({ type: "error", error: `fixture: no session ${session}` });
        const payload = { exit_code: 1, harness_reported_error: true };
        return void (yield ctx.emit({ type: "completed", payload }));
      }
      const known = readFileSync(file, "utf8") + record;
      const keep = (text: string) => appendFileSync(file, [record, question, text, ""].join("\n"));
      const first = refusing[who] ?? (spent.includes(who) ? "spent" : undefined);
      const comes =
        tries[who]?.[tryOfProfile - 1] ??
        refusing[session] ??
        (tryOfProfile === 1 ? first : undefined);
      if (comes === "unopened") return yield* limit(ctx.emit);
      if (comes === "missing") {
        yield ctx.emit({ type: "error", error: "fixture: resume refused" });
        const payload = { code: RESUME_SESSION_MISSING, native_session_id: resume };
        return void (yield ctx.emit({ type: "completed", payload }));
      }
      if (comes === "spent") {
        keep("");
        return yield* spentAtWork(ctx, session);
      }
      // A refused or a stopped try is taken to have kept nothing.
      if (typeof comes === "object") return yield* vendor(ctx, session, comes);
      const answer = `${who} ${ctx.prompt.includes("You are MERGING") ? "merges" : "answers"}: ${question}`;
      const named = comes === "another" ? `another-${session}` : session;
      yield* vendor(ctx, comes === "unnamed" ? null : named, answer, {
        cutShort: cutShort.includes(who),
        started: () => onStarted?.(ctx),
        atWork: typeof comes === "function" ? comes : undefined,
        answers: () => {
          if (input?.signal?.aborted) return;
          keep(answer);
          lacked.push(...said.filter((words) => !known.includes(words)));
        },
      });
    };
    const others = harnesses?.map((kind): HarnessAdapter => {
      let tryOfProfile = 0;
      return {
        ...createFakeHarness(kind),
        run(spec) {
          tryOfProfile += 1;
          const { session_id, prompt, resume_session_id: resume = null } = spec;
          const emit = (event: Partial<HarnessEvent>) =>
            ({ session_id, ts: new Date().toISOString(), ...event }) as HarnessEvent;
          const one = { profile: kind, resume, prompt, model: null, tryOfProfile };
          return script({ ...one, spec, emit, hooks: {} });
        },
      };
    });

    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: accounts,
      storeRoot,
      root: project,
      ...(others ? { others, model: null } : {}),
      ...scenario,
      input: (root) => ({
        ...input,
        ...(harnesses
          ? {
              harnesses: [...harnesses],
              primaryHarness: harnesses[0],
              authPreference: "auto",
              effort: undefined,
            }
          : {}),
        repoRoot: (project = root),
        prompt: question,
        threadId: id,
        ...threadRunResumeInputs(threads, id, profileId),
        threadContinuity: threadContinuityContext({
          threads,
          threadId: id,
          turnId: null,
          profileId,
        }),
        threadTurnBinding: turn,
        onRunStart: ({ runId, runDir }) => {
          turn.turnId = threads.createTurn(id, question).id;
          threads.bindTurnRun(turn.turnId, runId);
          runDirs.set(runId, runDir);
          if (unrecorded) mkdirSync(join(runDir, "context", unrecorded), { recursive: true });
        },
        onSessionObserved: (harness, session, model, account, cwd) =>
          threads.recordSession(id, harness, session, model, account, null, cwd),
        onSessionAnswered: (harness, session, model, account, cwd) => {
          if (unmarked) throw new Error("fixture: thread store is down");
          threads.recordSession(id, harness, session, model, account, turn.turnId, cwd);
        },
        onSessionRejected: (harness, account, session) =>
          threads.rejectSession(id, harness, account, session),
        onContinuityResolved: (turnId, disclosure) =>
          threads.setTurnContinuity(turnId, turnContinuityRecord(disclosure)),
      }),
      script,
    });
    if (untold) expect(lacked, question).not.toEqual([]);
    else expect(lacked, question).toEqual([]);
    const answered = threads.turnsFor(id).find((row) => row.id === turn.turnId)!;
    return {
      ...o,
      records,
      calls,
      told: disclosed(o),
      /** What the store keeps for the turn, and the line the CLI and the app show from it. */
      stamp: answered.continuity,
      line: continuityLabel(projectTurn(answered, new Map()).continuity!),
    };
  }
  return { id, threads, send };
}
const disclosed = ({ events }: Pick<Awaited<ReturnType<typeof run>>, "events">) =>
  events.filter(({ type }) => type === "session.continuity").map(({ payload }) => payload);

/** Runs `body` over a new thread in a store of its own, and closes that store after it. */
async function inThread(
  accounts: string[],
  body: (thread: ReturnType<typeof conversation>) => Promise<void>,
): Promise<void> {
  const storeRoot = tempStoreRoot();
  const engine = await EngineStore.open({
    daemonDir: join(storeRoot, "engine"),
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
    await body(conversation(threads, storeRoot, accounts));
  } finally {
    obligations.close();
    await engine.close();
  }
}

it.each([
  ["ask", "an overload that ends in HTTP 401", LOGIN_REFUSED],
  ["agent", "an overload that ends in HTTP 401", LOGIN_REFUSED],
  ["agent", "HTTP 401 alone", [REFUSED]],
  ["ask", "a spent usage window", WINDOW_SPENT],
] as const)(
  "%s, %s: the next account is told the thread, the turn shows the switch, the thread stays there",
  (mode, _ending, frames) =>
    inThread(["a", "b"], async ({ send }) => {
      await send("first question");
      const second = await send("second question", { mode, refusing: { a: frames } });
      expect(second.result.lifecycle, second.result.summary).toBe("succeeded");
      expect(second.calls).toEqual([
        ["a", "sid-a1", []],
        ["b", null, ["first question"]],
      ]);
      const [left, next] = second.spawns;
      const packet = join(second.result.runDir, "context", "THREAD.md");
      expect(next!.prompt).toBe(`${left!.prompt}\n\n${threadContextPointer(packet)}`);
      expect(second.records[1]).toContain("a answers: first question");
      expect(second.told).toMatchObject([
        { kind: "native_resume", packet_turns: 0 },
        {
          kind: "packet",
          packet_turns: 1,
          lane_switched_from: { harness: "claude", profileId: "a" },
        },
      ]);
      expect(second.stamp).toEqual({
        kind: "packet",
        packet_turns: 1,
        summarized: false,
        lane_switched_from: { harness_id: "claude", profile_id: "a" },
      });
      expect(second.line).toBe("continued with thread context · 1 turn · switched from claude (a)");
      const third = await send("third question");
      expect(third.calls).toEqual([["b", "sid-b2", []]]);
      expect(third.stamp).toMatchObject({ kind: "native_resume" });
      expect(third.line).toBeNull();
    }),
);

it.each(["ask", "agent"] as const)(
  "%s: a return to the account left behind tells it that message and its answer",
  (mode) =>
    inThread(["a", "b"], async ({ send }) => {
      await send("first question");
      await send("second question", { mode, refusing: { a: LOGIN_REFUSED } });
      const back = await send("third question", { pinned: "a" });
      expect(back.calls).toEqual([["a", "sid-a1", ["second question"]]]);
      expect(back.records[0]).toContain("b answers: second question");
      expect(back.stamp).toMatchObject({
        kind: "packet",
        packet_turns: 1,
        lane_switched_from: { harness_id: "claude", profile_id: "b" },
      });
    }),
);

/** An account's usage window with nothing left: for every model, or for the one named. */
const spentWindow = (account: string, model?: string): QuotaSnapshot => ({
  subject: {
    harness: "claude",
    credential_route: "vendor_native",
    plan_label: null,
    subject_id: account,
  },
  source: "claude_oauth_usage",
  observed_at: new Date().toISOString(),
  freshness: "fresh",
  constraints: [
    {
      id: model ? "seven_day_opus" : "seven_day",
      label: model ? "7 day (Opus)" : "7 day",
      ...(model ? { applies_to_models: [model] } : {}),
      used_ratio: 1,
      window_seconds: 604_800,
      resets_at: new Date(Date.now() + 3_600_000).toISOString(),
      cooldown_until: null,
    },
  ],
});
const MODELS = ["m1", "m2"];
/** Every account has the run's own model, `m1`, and the one it falls back to. Account a ends the
 * message on `m1` with these frames, and b has spent its window for that model: the answer comes
 * on `m2`, from b unless a can still give it. */
function answeredOnFallback(frames: readonly Frame[], ...then: Try[]): Message {
  const snapshots = [spentWindow("b", "m1")];
  return {
    harnessSettings: { fallback_model: "m2" },
    capabilities: { known_models: MODELS },
    models: async () =>
      MODELS.map((id) => ({ id, label: null, context_window: null, routes: null })),
    maxRetries: 0,
    tries: { a: [frames, ...then] },
    snapshots,
    onSpawn: ({ profile }) => {
      // As the daemon does, the run learns from a's own refusal that its window is spent.
      if (profile === "a" && frames === WINDOW_SPENT) snapshots.push(spentWindow("a"));
    },
  };
}

/** Runs in the work folder after each round, and passes only what this account wrote. */
const passes = (account: string) => ({
  program: process.execPath,
  args: ["-e", `process.exit(+(fs.readFileSync("served.txt", "utf8") !== "${account}"))`],
  envAllowlist: [],
});
const REPAIRED_BY_A: Message = {
  mode: "agent",
  input: { attempts: 2, tests: [passes("a")] },
};
/** The store of these accounts gives a session away once, and refuses the next account. */
const movesOnce = () => {
  const store = fileStoreContinuity();
  let moved = 0;
  return fileStoreContinuity({
    move: async (...move) =>
      (moved += 1) === 1 ? store.move!(...move) : { ok: false, reason: "fixture: in use" },
  });
};

const [ONE, TWO, THREE] = ["first question", "second question", "third question"];
type Call = [who: string, resumed: string | null, told: string[]];
/** The thread's own session on account a gets each second message. */
const BY_A: Call = ["a", "sid-a1", []];
const MOVED: Message = { harnessId: "fake", spent: ["a"] };
/** The stream of a try closes while it is at work. */
const BREAKS_OFF: Try = () => {
  throw new Error("fixture: the stream closed");
};

it.each([false, true])(
  "an old start mark cannot hide the fallback answer (winner has since answered again: %s)",
  (later) =>
    inThread(["a", "b"], async ({ id, threads, send }) => {
      await send(ONE);
      const second = await send(TWO, answeredOnFallback(LOGIN_REFUSED));
      expect(second.calls).toEqual([BY_A, ["b", null, [ONE]]]);
      // The old engine also marked A at this turn. Write A last to make date order misleading.
      const mark = threads.turnsFor(id)[1]!.id;
      threads.recordSession(id, "claude", "sid-a1", null, "a", mark);
      if (later) {
        const winner = await send(THREE, { pinned: "b" });
        expect(winner.calls).toEqual([["b", "sid-b2", []]]);
      }
      const back = await send("back to a", { pinned: "a" });
      expect(back.calls).toEqual([["a", "sid-a1", later ? [TWO, THREE] : [TWO]]]);
      expect(back.records[0]).toContain("b answers: second question");
      expect(back.stamp).toMatchObject({
        kind: "packet",
        lane_switched_from: { harness_id: "claude", profile_id: "b" },
      });
    }),
);

it("an old mark on another session of the same account includes just the missed answer", () =>
  inThread(["a", "b"], async ({ id, threads, send }) => {
    await send(ONE);
    const second = await send(TWO, answeredOnFallback(SERVER_ERROR));
    // The terminal receipt still names the exact producer when telemetry is gone.
    rmSync(join(second.result.runDir, "final", "telemetry.yaml"));
    threads.recordSession(id, "claude", "sid-a1", null, "a", threads.turnsFor(id)[1]!.id);
    const back = await send(THREE, { pinned: "a" });
    expect(back.calls).toEqual([["a", "sid-a1", [TWO]]]);
    expect(back.records[0]).toContain("a answers: second question");
  }));

/** Each second message starts on the thread's own session, on account a. The third is not pinned:
 * the session that gave the answer goes on with it, and is told nothing. If the thread did not keep
 * that session, because it began from a packet of the work or was not named, the thread goes back
 * to its own, which is told the answer. The fourth is pinned to another account than the third went
 * to: the session there, an earlier or a new one, is told both messages and their answers. */
it.each<[way: string, second: Message, onward: Call[], next: Call, back: Call]>([
  [
    "ask, another account on the fallback model after HTTP 401 alone",
    answeredOnFallback([REFUSED]),
    [["b", null, [ONE]]],
    ["b", "sid-b2", []],
    ["a", "sid-a1", [TWO, THREE]],
  ],
  [
    "ask, another account on the fallback model after an overload that ends in HTTP 401",
    answeredOnFallback(LOGIN_REFUSED),
    [["b", null, [ONE]]],
    ["b", "sid-b2", []],
    ["a", "sid-a1", [TWO, THREE]],
  ],
  [
    "ask, another account on the fallback model after a spent usage window",
    answeredOnFallback(WINDOW_SPENT),
    [["b", null, [ONE]]],
    ["b", "sid-b2", []],
    ["a", "sid-a1", [TWO, THREE]],
  ],
  [
    "ask, the same account on the fallback model",
    answeredOnFallback(SERVER_ERROR),
    [["a", null, [ONE]]],
    ["a", "sid-a2", []],
    ["b", null, [ONE, TWO, THREE]],
  ],
  [
    "ask, the same account on the fallback model, in a session it does not name",
    answeredOnFallback(SERVER_ERROR, "unnamed"),
    [["a", null, [ONE]]],
    ["a", "sid-a1", [TWO]],
    ["b", null, [ONE, TWO, THREE]],
  ],
  [
    "ask, another account after the same one could not open a session on the fallback model",
    answeredOnFallback(SERVER_ERROR, "unopened"),
    [
      ["a", null, [ONE]],
      ["b", null, [ONE]],
    ],
    ["b", "sid-b3", []],
    ["a", "sid-a1", [TWO, THREE]],
  ],
  [
    "ask, the first account in a checkpoint continuation",
    { refusing: { a: SERVER_ERROR }, cutShort: ["b"] },
    [
      ["b", null, [ONE]],
      ["a", null, [ONE]],
    ],
    ["a", "sid-a3", []],
    ["b", "sid-b2", [ONE, TWO, THREE]],
  ],
  [
    "ask, the next account, whose continuation fails on both",
    {
      tries: { a: [SERVER_ERROR, SERVER_ERROR], b: [undefined, SERVER_ERROR] },
      maxRetries: 0,
      cutShort: ["b"],
    },
    [
      ["b", null, [ONE]],
      ["a", null, [ONE]],
      ["b", null, [ONE]],
    ],
    // The interrupted reply left a session on B, but no completed turn there.
    ["b", "sid-b2", [ONE, TWO]],
    ["a", "sid-a1", [TWO, THREE]],
  ],
  [
    "agent, the first account in a repair",
    { refusing: { a: SERVER_ERROR }, ...REPAIRED_BY_A },
    [["b", null, [ONE]], BY_A],
    ["a", "sid-a1", []],
    ["b", "sid-b2", [ONE, TWO, THREE]],
  ],
  [
    "agent, the first account in a repair after its session has moved",
    { ...MOVED, ...REPAIRED_BY_A },
    [
      ["b", "sid-a1", []],
      ["a", null, [ONE]],
    ],
    ["a", "sid-a2", []],
    ["b", "sid-a1", [TWO, THREE]],
  ],
  [
    "ask, the next account in the session that has moved to it",
    MOVED,
    [["b", "sid-a1", []]],
    ["b", "sid-a1", []],
    ["a", null, [ONE, TWO, THREE]],
  ],
  [
    "ask, a third account in a session that the second one could not open",
    { ...MOVED, tries: { b: ["unopened"] } },
    [
      ["b", "sid-a1", []],
      ["c", "sid-a1", []],
    ],
    ["c", "sid-a1", []],
    ["a", null, [ONE, TWO, THREE]],
  ],
  [
    "ask, the next account from a packet of the work",
    { continuity: null, spent: ["a"] },
    [["b", null, [ONE]]],
    ["a", "sid-a1", [TWO]],
    ["b", null, [ONE, TWO, THREE]],
  ],
  [
    "ask, the same account from a packet while its session cannot be found",
    {
      harnessId: "fake",
      continuity: fileStoreContinuity({ locate: async () => ({ found: false }) }),
      tries: { a: [BREAKS_OFF] },
    },
    [["a", null, [ONE]]],
    ["a", "sid-a1", [TWO]],
    ["b", null, [ONE, TWO, THREE]],
  ],
  [
    "agent, the next account from a packet of the work",
    { mode: "agent", continuity: null, spent: ["a"] },
    [["b", null, [ONE]]],
    ["a", "sid-a1", [TWO]],
    ["b", null, [ONE, TWO, THREE]],
  ],
  [
    "ask, a third account from a packet after the session has moved to the second",
    { harnessId: "fake", spent: ["a", "b"], continuity: movesOnce() },
    [
      ["b", "sid-a1", []],
      ["c", null, [ONE]],
    ],
    ["b", "sid-a1", [TWO]],
    ["a", null, [ONE, TWO, THREE]],
  ],
])(
  "the answer comes from %s: no other session counts as having seen it",
  (_way, second, onward, next, back) =>
    inThread([...new Set([BY_A, ...onward, back].map(([who]) => who))], async ({ send }) => {
      const { harnessId = "claude" } = second;
      await send(ONE, { harnessId });
      const answered = await send(TWO, second);
      expect(finalAnswer(answered.result.runDir), answered.result.summary).toHaveLength(1);
      expect(answered.calls).toEqual([BY_A, ...onward]);
      expect((await send(THREE, { harnessId })).calls).toEqual([next]);
      expect((await send("fourth question", { harnessId, pinned: back[0] })).calls).toEqual([back]);
    }),
);

/** This lane opens no files: its record comes in the prompt itself. */
const NO_FILES: Message = { capabilities: { implementation_transport: "git_patch_envelope" } };
it.each<[mode: "ask" | "agent", where: string, route: Message]>([
  ["ask", "a file", {}],
  ["agent", "a file", {}],
  ["ask", "the prompt itself", NO_FILES],
])(
  "%s, the record in %s: an account that goes on with the work is told all of the thread",
  (mode, _where, route) =>
    inThread(["a", "b"], async ({ send }) => {
      await send(ONE);
      // Another harness answers this one, so account a's session has a part of the thread.
      await send(TWO, { harnessId: "fake" });
      const third = await send(THREE, { ...route, mode, continuity: null, spent: ["a"] });
      expect(third.result.lifecycle, third.result.summary).toBe("succeeded");
      expect(third.calls).toEqual([
        ["a", "sid-a1", [TWO]],
        ["b", null, [ONE, TWO]],
      ]);
      const opening = "Earlier conversation context for this thread";
      expect(third.spawns.map(({ prompt }) => prompt.split(opening).length - 1)).toEqual([1, 1]);
      const from = { harness: "claude", profileId: "a" };
      expect(third.told).toMatchObject([
        { kind: "packet", packet_turns: 1 },
        { kind: "packet", packet_turns: 2, summarized: false, lane_switched_from: from },
      ]);
      expect(third.line).toBe("continued with thread context · 2 turns · switched from claude (a)");
    }),
);

it("an account goes on with the work without the thread's record: the turn says so", () =>
  inThread(["a", "b"], async ({ send }) => {
    await send(ONE);
    const second = await send(TWO, {
      continuity: null,
      spent: ["a"],
      untold: true,
      onSpawn: ({ profile, spec: { input_file_dir: context } }) => {
        // A folder in the place of the next account's record: that one cannot be written.
        const record = join("attempts", "a01", "continuation", "thread-try1.md");
        if (profile === "a") mkdirSync(join(context!, "..", record), { recursive: true });
      },
    });
    expect(second.result.lifecycle, second.result.summary).toBe("succeeded");
    expect(second.calls).toEqual([BY_A, ["b", null, []]]);
    expect(second.told).toMatchObject([
      { kind: "native_resume" },
      { kind: "packet", packet_turns: 0, degraded: true, reason: expect.any(String) },
    ]);
    expect(second.line).toBe(
      "earlier messages could not be passed to the model · switched from claude (a)",
    );
  }));

/** The person stops this message once account `at` is at work on its `nth` try. */
function stoppedAt(at: string, nth: number, message: Message): Message {
  const stop = new AbortController();
  const tries: Try[] = [...Array<Try>(nth - 1), () => stop.abort()];
  return {
    ...message,
    input: { ...message.input, signal: stop.signal },
    tries: { [at]: tries },
  };
}
it.each<[string, Message, string, next: Call, back: Call]>([
  [
    "stopped on the thread's own session",
    stoppedAt("a", 1, {}),
    "cancelled",
    ["a", "sid-a1", [TWO]],
    ["b", null, [ONE, TWO, THREE]],
  ],
  [
    "stopped after a switch",
    stoppedAt("b", 1, { refusing: { a: LOGIN_REFUSED } }),
    "cancelled",
    ["b", "sid-b2", [ONE, TWO]],
    ["a", "sid-a1", [TWO, THREE]],
  ],
  [
    "stopped in a repair",
    stoppedAt("a", 2, { refusing: { a: SERVER_ERROR }, ...REPAIRED_BY_A }),
    "cancelled",
    ["a", "sid-a1", [TWO]],
    ["b", "sid-b2", [ONE, TWO, THREE]],
  ],
  [
    "refused by every account",
    { refusing: { a: LOGIN_REFUSED, b: LOGIN_REFUSED } },
    "failed",
    ["a", "sid-a1", [TWO]],
    ["b", null, [ONE, TWO, THREE]],
  ],
])("a message %s: every session is told it again", (_end, second, lifecycle, next, back) =>
  inThread(["a", "b"], async ({ send }) => {
    await send(ONE);
    const ended = await send(TWO, second);
    expect(ended.result.lifecycle, ended.result.summary).toBe(lifecycle);
    const third = await send(THREE);
    expect(third.calls).toEqual([next]);
    expect(third.records[0]).toContain("The turn ended without a final answer.");
    expect((await send("fourth question", { pinned: back[0] })).calls).toEqual([back]);
  }),
);

it("the daemon dies while an account is at work: its session is told that message again", () =>
  inThread(["a"], async ({ send }) => {
    await send(ONE);
    let [begins, ends] = [() => {}, () => {}];
    const atWork = new Promise<void>((go) => (begins = go));
    const forGood = new Promise<void>((go) => (ends = go));
    const cutOff = send(TWO, { tries: { a: [() => (begins(), forGood)] } });
    try {
      await atWork;
      expect((await send(THREE)).calls).toEqual([["a", "sid-a1", [TWO]]]);
    } finally {
      ends();
      await cutOff;
    }
  }));

it("a new session moves and is stopped before the next account works: the thread finds it there", () =>
  inThread(["a", "b"], async ({ send }) => {
    const stop = new AbortController();
    const first = await send(ONE, {
      ...MOVED,
      input: { signal: stop.signal },
      onStarted: ({ profile }) => {
        if (profile === "b") stop.abort();
      },
    });
    expect(first.result.lifecycle, first.result.summary).toBe("cancelled");
    expect(first.calls).toEqual([
      ["a", null, []],
      ["b", "sid-a1", []],
    ]);
    const next = await send(TWO, { harnessId: "fake" });
    expect(next.calls).toEqual([["b", "sid-a1", [ONE]]]);
  }));

it("a session moved after a plan remembers that plan even without a capsule", () =>
  inThread(["a", "b"], async ({ send }) => {
    const first = await send(ONE, {
      harnessId: "fake",
      mode: "plan",
      capabilities: { plan: true },
    });
    expect(first.result.lifecycle).toBe("succeeded");
    expect(first.capsule).toBeNull();
    const second = await send(TWO, stoppedAt("b", 1, MOVED));
    expect(second.result.lifecycle).toBe("cancelled");
    const back = await send(THREE, { harnessId: "fake" });
    expect(back.calls).toEqual([["b", "sid-a1", [TWO]]]);
  }));

it("the first message is stopped once the user has answered a question: its session is told the answer", () =>
  inThread(["a"], async ({ send }) => {
    const stop = new AbortController();
    let ask = async (): Promise<void> => {};
    const first = await send(ONE, {
      capabilities: { interactive: true },
      onSpawn: ({ spec: { session_id, ...spec } }) => {
        const asked = { id: "q1", question: "Which port?", header: null };
        ask = async () =>
          void (await interactionChannelFromSpec({ session_id, ...spec })!.request({
            interaction_id: "ask-1",
            source_tool: "AskUserQuestion",
            delivery: "blocking",
            questions: [{ ...asked, options: [], multi_select: false }],
            clarification: { session_id, tool_use_id: "call-1" },
          }));
      },
      tries: { a: [() => ask()] },
      input: {
        signal: stop.signal,
        onInteraction: async ({ request: { interaction_id } }) => {
          stop.abort();
          const answer = { question_id: "q1", selected_labels: [], free_text: "8080" };
          return { interaction_id, answers: [answer] };
        },
      },
    });
    expect(first.result.lifecycle, first.result.summary).toBe("cancelled");
    const second = await send(TWO);
    expect(second.calls).toEqual([["a", "sid-a1", [ONE]]]);
    expect(second.records[0]).toContain(
      "1. Which port? → 8080 [the assistant never got this answer]",
    );
    const third = await send(THREE);
    expect(third.calls).toEqual([["a", "sid-a1", []]]);
    expect(third.records).toEqual([""]);
  }));

it("an account is removed while it is at work: the thread does not go on in its session", () =>
  inThread(["a"], async ({ threads, send }) => {
    await send(ONE);
    const removed: Try = () => void threads.invalidateCredentialProfile("claude", "a");
    await send(TWO, { tries: { a: [removed] } });
    // An account with that id is there again.
    expect((await send(THREE)).calls).toEqual([["a", null, [ONE, TWO]]]);
  }));

it("after Plan opens the wrong session, the next turn gets the whole thread in a new one", () =>
  inThread(["a"], async ({ send }) => {
    await send(ONE);
    const second = await send(TWO, {
      mode: "plan",
      capabilities: { plan: true },
      tries: { a: ["another"] },
    });
    expect(second.calls).toEqual([BY_A]);
    expect(second.result.lifecycle, second.result.summary).toBe("failed");
    expect(second.result.summary).toContain(
      "resumed native session another-sid-a1 is not the requested sid-a1; the try was stopped before any effect",
    );
    const third = await send(THREE);
    expect(third.calls).toEqual([["a", null, [ONE, TWO]]]);
    expect(third.records[0]).toContain(`a answers: ${ONE}`);
    expect(third.records[0]).toContain("The turn ended without a final answer.");
  }));

it.each(["resume home", "fresh home", "pin work"])(
  "after Plan retires the missing Codex chat, disclose the last answering account (%s)",
  (next) =>
    inThread(["home", "work"], async ({ id, threads, send }) => {
      const harnessId = "codex";
      const fresh = next === "fresh home";
      const back = next === "pin work";
      await send(ONE, { harnessId, pinned: "home", tries: { home: fresh ? ["unnamed"] : [] } });
      await send(TWO, { harnessId, pinned: "work" });
      const plan = await send(THREE, {
        harnessId,
        mode: "plan",
        capabilities: { plan: true },
        pinned: "work",
        tries: { work: ["missing"] },
      });
      expect(plan.result.lifecycle).toBe("failed");
      expect(plan.calls).toEqual([["work", "sid-work2", []]]);
      expect(plan.result.summary).toContain("The saved local chat is missing.");
      expect(threads.laneCheckpoint(id, harnessId, "work")).toBeNull();
      expect(threads.accountBindings(id)).toEqual(fresh ? {} : { codex: "home" });
      const ask = await send("fourth question", { harnessId, pinned: back ? "work" : undefined });
      const missed = fresh || back ? [ONE, TWO, THREE] : [TWO, THREE];
      expect(ask.calls).toEqual([
        [back ? "work" : "home", fresh || back ? null : "sid-home1", missed],
      ]);
      expect(ask.records[0]).toContain(`work answers: ${TWO}`);
      expect(ask.told).toMatchObject([
        {
          kind: "packet",
          lane_switched_from: back ? null : { harness: harnessId, profileId: "work" },
        },
      ]);
      expect(ask.stamp).toMatchObject({
        packet_turns: missed.length,
        lane_switched_from: back ? null : { harness_id: harnessId, profile_id: "work" },
      });
      expect(ask.line).toBe(
        `continued with thread context · ${missed.length} turns` +
          (back ? "" : " · switched from codex (work)"),
      );
    }),
);

it("a store that cannot take the mark: the message succeeds, and every session is told it again", () =>
  inThread(["a", "b"], async ({ send }) => {
    await send(ONE);
    const second = await send(TWO, { refusing: { a: LOGIN_REFUSED }, unmarked: true });
    expect(second.result.lifecycle, second.result.summary).toBe("succeeded");
    expect((await send(THREE)).calls).toEqual([["b", "sid-b2", [ONE, TWO]]]);
    const back = await send("fourth question", { pinned: "a" });
    expect(back.calls).toEqual([["a", "sid-a1", [TWO, THREE]]]);
  }));

it("a message that failed on one account: the next one still shows that it goes on from there", () =>
  inThread(["a", "b"], async ({ send }) => {
    await send(ONE);
    await send(TWO, { refusing: { a: LOGIN_REFUSED }, pinned: "a" });
    const third = await send(THREE, { pinned: "b" });
    expect(third.line).toBe("continued with thread context · 2 turns · switched from claude (a)");
  }));

const [MAIN, OTHER] = ["fake-success", "fake-session"] as const;
it.each<[string, Message]>([
  ["plan", { mode: "plan" }],
  ["agent, in a later round", { mode: "agent", input: { attempts: 3 } }],
])("%s, another harness answers: the one that broke off is told that answer", (_way, message) =>
  inThread([], async ({ send }) => {
    await send(ONE, { ...message, harnesses: [MAIN] });
    const tries = { [MAIN]: [BREAKS_OFF, BREAKS_OFF, BREAKS_OFF] };
    const both: Message = { ...message, harnesses: [MAIN, OTHER], maxRetries: 0, tries };
    const second = await send(TWO, both);
    expect(second.result.lifecycle, second.result.summary).toBe("succeeded");
    expect(second.calls.at(-1)).toEqual([OTHER, null, [ONE]]);
    const back = await send(THREE, { ...message, harnesses: [MAIN] });
    expect(back.calls).toEqual([[MAIN, `sid-${MAIN}1`, [TWO]]]);
    expect(back.stamp).toMatchObject({ kind: "packet", packet_turns: 1 });
  }),
);

const COUNCIL: Message = { mode: "plan", input: { council: true, n: 2 } };
// `review: undefined`: a best-of refuses the `false` that these runs have otherwise.
const BEST_OF: Message = {
  mode: "agent",
  input: { n: 2, access: "readonly", inPlace: false, review: undefined },
};
const ONE_BREAKS_OFF: Message = { maxRetries: 0, tries: { [MAIN]: [BREAKS_OFF, BREAKS_OFF] } };
it.each<[string, Message, seen: FakeKind, told: FakeKind, missed: string[]]>([
  ["a Council", COUNCIL, MAIN, OTHER, [THREE]],
  ["a Council, one breaks off", { ...COUNCIL, ...ONE_BREAKS_OFF }, OTHER, MAIN, [TWO, THREE]],
  ["a read-only best-of", BEST_OF, MAIN, OTHER, [THREE]],
  [
    "a read-only best-of, one breaks off",
    { ...BEST_OF, ...ONE_BREAKS_OFF },
    OTHER,
    MAIN,
    [TWO, THREE],
  ],
])("%s: the harness with the final answer has seen it, the other is told", (_way, ...row) =>
  inThread([], async ({ send }) => {
    const [by, seen, told, missed] = row;
    await send(ONE, { harnesses: [MAIN] });
    await send(TWO, { harnesses: [OTHER] });
    const third = await send(THREE, { ...by, harnesses: [MAIN, OTHER] });
    expect(third.result.lifecycle, third.result.summary).toBe("succeeded");
    const own = { [MAIN]: `sid-${MAIN}1`, [OTHER]: `sid-${OTHER}2` } as Record<string, string>;
    const back = await send("fourth question", { harnesses: [told] });
    expect(back.calls).toEqual([[told, own[told], missed]]);
    const next = await send("fifth question", { harnesses: [seen] });
    expect(next.calls).toEqual([[seen, own[seen], ["fourth question"]]]);
  }),
);

it("a read-only best-of on one account: the thread goes on with the session of the winner", () =>
  inThread(["a"], async ({ send }) => {
    // Whichever try starts last breaks off, so the other one wins.
    const tries = { a: [undefined, SERVER_ERROR] };
    const first = await send(ONE, { ...BEST_OF, maxRetries: 0, tries });
    expect(first.result.lifecycle, first.result.summary).toBe("succeeded");
    expect(first.calls).toEqual([
      ["a", null, []],
      ["a", null, []],
    ]);
    expect((await send(TWO)).calls).toEqual([["a", "sid-a1", []]]);
  }));

it.each<{ way: string; refusing: Message["refusing"]; goesOn: string }>([
  { way: "the resumed one wins", refusing: {}, goesOn: "sid-a1" },
  { way: "the new one wins", refusing: { "sid-a1": SERVER_ERROR }, goesOn: "sid-a2" },
])(
  "a read-only best-of on one account goes on in the thread's session with one try only: $way",
  ({ refusing, goesOn }) =>
    inThread(["a"], async ({ send }) => {
      await send(ONE);
      const second = await send(TWO, { ...BEST_OF, maxRetries: 0, refusing });
      expect(second.result.lifecycle, second.result.summary).toBe("succeeded");
      // They start side by side, in either order.
      expect(second.calls.sort()).toEqual([["a", null, [ONE]], BY_A]);
      expect((await send(THREE)).calls).toEqual([["a", goesOn, []]]);
    }),
);

it("a read-only best-of on an account that its session has left: the winner's is kept there", () =>
  inThread(["a", "b"], async ({ send }) => {
    await send(ONE, { harnessId: "fake" });
    await send(TWO, MOVED);
    const third = await send(THREE, {
      ...BEST_OF,
      harnessId: "fake",
      pinned: "a",
      maxRetries: 0,
      // The first try ends at once, so the one beside it wins.
      onSpawn: ({ prompt }) => {
        if (!prompt.includes("THREAD-a02.md")) throw new Error("fixture: the stream closed");
      },
    });
    expect(third.calls, third.result.summary).toEqual([["a", null, [ONE, TWO]]]);
    const next = await send("fourth question", { harnessId: "fake", pinned: "a" });
    expect(next.calls).toEqual([["a", "sid-a2", []]]);
  }));

it("a read-only best-of on one account that is stopped: the thread goes on in its own session", () =>
  inThread(["a"], async ({ send }) => {
    await send(ONE);
    // The person stops it once both tries are at work.
    const stop = new AbortController();
    const stopped = new Promise<void>((go) => stop.signal.addEventListener("abort", () => go()));
    let atWork = 0;
    const works: Try = () => ((atWork += 1) === 2 ? stop.abort() : stopped);
    const second = await send(TWO, {
      ...BEST_OF,
      input: { ...BEST_OF.input, signal: stop.signal },
      tries: { a: [works, works] },
    });
    expect(second.result.lifecycle, second.result.summary).toBe("cancelled");
    expect(second.calls.sort()).toEqual([["a", null, [ONE]], BY_A]);
    expect((await send(THREE)).calls).toEqual([["a", "sid-a1", [TWO]]]);
  }));

it("a best-of that is left with one harness: an account that it leaves is told the answer", () =>
  inThread(["a", "b"], async ({ send }) => {
    await send(ONE);
    const fake = createFakeHarness(OTHER);
    const readonly: HarnessAdapter = {
      ...fake,
      discover: async (...args) => ({
        ...(await fake.discover(...args)),
        kind: "local_cli",
        access_profiles_supported: ["readonly"],
      }),
    };
    const second = await send(TWO, {
      mode: "agent",
      input: { n: 2, harnesses: undefined, review: undefined },
      others: [readonly],
      refusing: { a: LOGIN_REFUSED },
    });
    expect(second.calls, second.result.summary).toEqual([BY_A, ["b", null, [ONE]]]);
    const back = await send(THREE, { pinned: "a" });
    expect(back.calls).toEqual([["a", "sid-a1", [TWO]]]);
  }));

it("a switch on the thread's first message: a return opens a new session and tells it the thread", () =>
  inThread(["a", "b"], async ({ send }) => {
    const first = await send("first question", { refusing: { a: LOGIN_REFUSED } });
    expect(first.calls).toEqual([
      ["a", null, []],
      ["b", null, []],
    ]);
    expect(first.spawns[1]!.prompt).toBe(first.spawns[0]!.prompt);
    expect(first.told).toMatchObject([{ kind: "fresh" }, { kind: "fresh" }]);
    expect(first.stamp).not.toHaveProperty("degraded");
    expect(first.line).toBeNull();
    // The session that a opened was refused before it answered anything: the thread has no such one.
    const back = await send("second question", { pinned: "a" });
    expect(back.calls).toEqual([["a", null, ["first question"]]]);
    expect(back.records[0]).toContain("b answers: first question");
    expect(back.stamp).toMatchObject({
      kind: "packet",
      packet_turns: 1,
      lane_switched_from: { harness_id: "claude", profile_id: "b" },
    });
  }));

it.each([
  ["a file", {}],
  ["the prompt itself", { capabilities: { implementation_transport: "git_patch_envelope" } }],
] as const)(
  "two switches with the record in %s: each account gets one record, with all it has not seen",
  (_where, route) =>
    inThread(["a", "b", "c"], async ({ send }) => {
      await send("first question");
      // Another harness answers this one, so account a's session has a part of the thread.
      await send("second question", { harnessId: "fake" });
      const third = await send("third question", {
        ...route,
        refusing: { a: LOGIN_REFUSED, b: LOGIN_REFUSED },
      });
      expect(third.result.lifecycle, third.result.summary).toBe("succeeded");
      expect(third.calls).toEqual([
        ["a", "sid-a1", ["second question"]],
        ["b", null, ["first question", "second question"]],
        ["c", null, ["first question", "second question"]],
      ]);
      const opening = "Earlier conversation context for this thread";
      expect(third.spawns.map(({ prompt }) => prompt.split(opening).length - 1)).toEqual([1, 1, 1]);
      expect(third.told).toMatchObject([
        { kind: "packet", packet_turns: 1 },
        { kind: "packet", packet_turns: 2 },
        { kind: "packet", packet_turns: 2 },
      ]);
      expect(third.stamp).toMatchObject({ kind: "packet", packet_turns: 2 });
    }),
);

it("a record that cannot be written is shown on the turn, and the thread does not go on from that session", () =>
  inThread(["a", "b"], async ({ id, threads, send }) => {
    await send("first question");
    const second = await send("second question", {
      refusing: { a: LOGIN_REFUSED },
      untold: true,
      onSpawn: ({ profile, spec }) => {
        // A folder in the record's place: the next account's record cannot replace it.
        if (profile === "a")
          mkdirSync(join(spec.input_file_dir!, "THREAD.md"), { recursive: true });
      },
    });
    expect(second.result.lifecycle, second.result.summary).toBe("succeeded");
    expect(second.calls).toEqual([
      ["a", "sid-a1", []],
      ["b", null, []],
    ]);
    expect(second.spawns[1]!.prompt).toBe(second.spawns[0]!.prompt);
    expect(second.told).toMatchObject([
      { kind: "native_resume" },
      {
        kind: "fresh",
        degraded: true,
        reason: expect.any(String),
        lane_switched_from: { harness: "claude", profileId: "a" },
      },
    ]);
    // The raw reason stays in the run log: the turn and its line only say what the model lacked.
    expect(second.stamp).toEqual({
      kind: "fresh",
      packet_turns: 0,
      summarized: false,
      lane_switched_from: { harness_id: "claude", profile_id: "a" },
      degraded: true,
    });
    expect(second.line).toBe(
      "earlier messages could not be passed to the model · switched from claude (a)",
    );
    expect(threads.resumeMap(id, "b")).toEqual({});
    expect(threads.laneCheckpoint(id, "claude", "b")).toBeNull();
    const third = await send("third question");
    expect(third.calls).toEqual([["a", "sid-a1", ["second question"]]]);
    expect(third.records[0]).toContain("b answers: second question");
  }));

it.each([
  ["ask", {}],
  ["agent", {}],
  ["plan", { capabilities: { plan: true } }],
] as const)(
  "%s, no record for the first account: the thread does not go on from the session it opens",
  (mode, route) =>
    inThread(["a"], async ({ id, threads, send }) => {
      await send("first question", { harnessId: "fake" });
      const second = await send("second question", {
        mode,
        ...route,
        unrecorded: "THREAD.md",
        untold: true,
      });
      expect(second.result.lifecycle, second.result.summary).toBe("succeeded");
      expect(second.calls).toEqual([["a", null, []]]);
      expect(second.stamp).toMatchObject({ kind: "fresh", degraded: true });
      expect(threads.resumeMap(id, "a").claude).toBeUndefined();
      expect(threads.laneCheckpoint(id, "claude", "a")).toBeNull();
      const third = await send("third question");
      expect(third.calls).toEqual([["a", null, ["first question", "second question"]]]);
      // That session has its record, so the thread goes on from it and tells it nothing twice.
      const fourth = await send("fourth question");
      expect(fourth.calls).toEqual([["a", "sid-a3", []]]);
    }),
);

it("a Council whose merge has no record: the draft's session is told the thread and that plan", () =>
  inThread(["a"], async ({ send }) => {
    await send("first question", { harnessId: "fake" });
    const second = await send("second question", {
      mode: "plan",
      input: { council: true },
      capabilities: { plan: true },
      unrecorded: "THREAD-p02.md",
      untold: true,
    });
    // The draft on the same lane was told the thread, but never saw the plan merged from it.
    expect(second.calls, second.result.summary).toEqual([
      ["a", null, ["first question"]],
      ["a", null, []],
    ]);
    expect(second.stamp).toMatchObject({ degraded: true });
    const third = await send("third question");
    expect(third.calls).toEqual([["a", "sid-a2", ["first question", "second question"]]]);
  }));

it.each([
  ["cannot be written", "THREAD.md", [], ["second question", "third question"]],
  ["is written", undefined, ["second question"], []],
] as const)(
  "the record for the thread's own session %s: the next message tells it what it still lacks",
  (_record, unrecorded, told, lacked) =>
    inThread(["a"], async ({ send }) => {
      await send("first question");
      await send("second question", { harnessId: "fake" });
      const third = await send("third question", { unrecorded, untold: !!unrecorded });
      expect(third.calls).toEqual([["a", "sid-a1", told]]);
      const fourth = await send("fourth question");
      expect(fourth.calls).toEqual([["a", "sid-a1", lacked]]);
    }),
);

it("a session without its record moves to the next account: the thread follows and tells it the rest", () =>
  inThread(["a", "b"], async ({ id, threads, send }) => {
    await send("first question", { harnessId: "fake" });
    await send("second question");
    const third = await send("third question", {
      harnessId: "fake",
      unrecorded: "THREAD.md",
      untold: true,
      spent: ["a"],
    });
    expect(third.result.lifecycle, third.result.summary).toBe("succeeded");
    expect(third.calls).toEqual([
      ["a", "sid-a1", []],
      ["b", "sid-a1", []],
    ]);
    expect(third.stamp).toMatchObject({ kind: "native_resume", degraded: true });
    // The thread finds its session on the new account, at the last message it had seen.
    expect(threads.resumeMap(id, "a").fake).toBeUndefined();
    expect(threads.resumeMap(id, "b").fake).toMatchObject({ sessionId: "sid-a1", profileId: "b" });
    expect(threads.laneCheckpoint(id, "fake", "b")).toBe(threads.turnsFor(id)[0]!.id);
    const fourth = await send("fourth question", { harnessId: "fake" });
    expect(fourth.calls).toEqual([["b", "sid-a1", ["second question", "third question"]]]);
  }));

it("a record that fails on the first account but not on the next: the thread goes on from the next", () =>
  inThread(["a", "b"], async ({ send }) => {
    await send("first question");
    await send("second question", { harnessId: "fake" });
    const third = await send("third question", {
      unrecorded: "THREAD.md",
      refusing: { a: LOGIN_REFUSED },
      onSpawn: ({ profile, spec }) => {
        // The folder is gone before the next account's record is written.
        if (profile === "a") rmSync(join(spec.input_file_dir!, "THREAD.md"), { recursive: true });
      },
    });
    expect(third.calls).toEqual([
      ["a", "sid-a1", []],
      ["b", null, ["first question", "second question"]],
    ]);
    expect(third.stamp).toMatchObject({ kind: "packet", packet_turns: 2 });
    expect(third.stamp).not.toHaveProperty("degraded");
    const fourth = await send("fourth question");
    expect(fourth.calls).toEqual([["b", "sid-b3", []]]);
    const back = await send("fifth question", { pinned: "a" });
    expect(back.calls).toEqual([
      ["a", "sid-a1", ["second question", "third question", "fourth question"]],
    ]);
  }));

it.each<[string, Message]>([
  ["before any work", { refusing: { a: LOGIN_REFUSED } }],
  ["in the middle of work", { continuity: null, spent: ["a"] }],
])("a switch %s: a thread too long for its record is condensed without a model call", (_at, how) =>
  inThread(["a", "b"], async ({ send }) => {
    const long = (question: string) => `${question}: ${"details ".repeat(700)}`;
    const asked = ["first question", "second question", "third question"];
    for (const question of asked) await send(long(question));
    const next = await send("fourth question", how);
    expect(next.calls).toEqual([
      ["a", "sid-a1", []],
      ["b", null, asked],
    ]);
    expect(next.records[1]).toContain("- Turn 1 — user: first question: details");
    expect(next.told.at(-1)).toMatchObject({ kind: "packet", packet_turns: 3, summarized: true });
  }),
);

it("a Deep Scan takes no place in the thread: every session is told its report", () =>
  inThread(["a", "b"], async ({ send }) => {
    await send(ONE);
    const scan = await send(TWO, { input: { deepScan: true, n: 1 } });
    expect(scan.result.lifecycle, scan.result.summary).toBe("succeeded");
    expect(scan.calls).toEqual([["a", null, [ONE]]]);
    const other = await send(THREE, { pinned: "b" });
    expect(other.calls).toEqual([["b", null, [ONE, TWO]]]);
    expect(other.records[0]).toContain("a answers: second question");
    const back = await send("fourth question", { pinned: "a" });
    expect(back.calls).toEqual([["a", "sid-a1", [TWO, THREE]]]);
  }));

it("a Deep Scan whose account reaches its limit at work: the thread's session stays where it was", () =>
  inThread(["a", "b"], async ({ send }) => {
    await send(ONE, { harnessId: "fake" });
    const scan = await send(TWO, { ...MOVED, input: { deepScan: true, n: 1 } });
    expect(scan.result.lifecycle, scan.result.summary).toBe("succeeded");
    expect(scan.calls).toEqual([
      ["a", null, [ONE]],
      ["b", "sid-a2", []],
    ]);
    expect((await send(THREE, { harnessId: "fake" })).calls).toEqual([["a", "sid-a1", [TWO]]]);
  }));

it.each<[where: string, route: Message]>([
  ["a file", {}],
  ["the prompt itself", NO_FILES],
])("two plans, the record in %s: another account is told the text of both", (_where, route) =>
  inThread(["a", "b"], async ({ send }) => {
    const plan: Message = { mode: "plan", capabilities: { plan: true } };
    const asks = "## Open Questions\n\n- [text] Which store?";
    const first = await send(`${ONE}: ${"details ".repeat(700)}\n\n${asks}`, plan);
    await send(TWO, plan);
    const third = await send(THREE, { ...route, pinned: "b" });
    expect(third.calls).toEqual([["b", null, [ONE, TWO]]]);
    const [record] = third.records;
    expect(record).toContain("a answers: second question");
    // A long plan is cut like an answer, and the cut names its file.
    expect(record).toContain("a answers: first question: details");
    const file = join(first.result.runDir, "final", "plan.md");
    expect(record).toContain(`complete in ${file}]\n\n${asks}`);
  }),
);

it.each(["ask", "agent"] as const)(
  "outside a thread, %s gives the next account the same prompt and discloses no thread",
  async (mode) => {
    const o = await run({
      mode,
      harnessId: "claude",
      profiles: ["a", "b"],
      storeRoot: tempStoreRoot(),
      script: (ctx) =>
        vendor(ctx, `sid-${ctx.profile}`, ctx.profile === "a" ? LOGIN_REFUSED : "served"),
    });
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    expect(o.spawns.map(({ profile, resume }) => [profile, resume])).toEqual([
      ["a", null],
      ["b", null],
    ]);
    expect(o.spawns[1]!.prompt).toBe(o.spawns[0]!.prompt);
    expect(disclosed(o)).toEqual([]);
  },
);
