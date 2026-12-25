/**
 * An account ends a thread's message before any work, and another account answers it (INV-137).
 * The next account opens a new session: it is told the thread, and the turn shows the switch.
 * The account left behind has not seen the message, so a return to it tells it what it missed.
 * A session that ran without its record does not hold the thread: the next message is told it.
 *
 * The orchestrator, the daemon's thread store and the Claude adapter's parser are real. The
 * vendor's process is scripted: it knows its prompt and the record that prompt gives it.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { continuityLabel, type HarnessEvent } from "@claudexor/schema";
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
import { limit, run, seedSession, tempStoreRoot } from "./inrun-continuity.test-support.js";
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

/** One vendor process: its session starts, then it answers, or it ends with these frames. */
async function* vendor(
  ctx: Ctx,
  session: string,
  reply: string | readonly Frame[],
): AsyncGenerator<HarnessEvent> {
  yield ctx.emit({ type: "started", payload: { native_session_id: session } });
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
  if (ctx.spec.intent === "implement") {
    writeFileSync(join(ctx.spec.cwd, "served.txt"), "served\n");
    yield ctx.emit({ type: "file_change", payload: { path: "served.txt" } });
  }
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
  if (file) return readFileSync(file, "utf8");
  const [record, ...question] = prompt.split("## The question to answer now");
  return question.length > 0 ? record! : "";
}
/** What every record keeps of a question, however long: the words before its colon. */
const start = (question: string) => question.split(":")[0]!;

interface Message extends Pick<
  Partial<Scenario>,
  "mode" | "harnessId" | "pinned" | "capabilities"
> {
  council?: boolean;
  /** The accounts that end this message before any work, and how. */
  refusing?: Record<string, readonly Frame[]>;
  /** The accounts whose usage window ends once they have begun to work. */
  spent?: readonly string[];
  /** The record that cannot be written: a folder stands in its place from the start. */
  unrecorded?: string;
  onSpawn?: (ctx: Ctx) => void;
}

/** A thread that `accounts` can answer, wired to the daemon's store as its runner wires it. */
function conversation(threads: SqlThreadStore, storeRoot: string, accounts: string[]) {
  const { id } = threads.createThread({ repoRoot: storeRoot });
  let project: string | undefined; // every message works in the folder of the first one
  let opened = 0;

  async function send(question: string, message: Message = {}) {
    const { council, refusing = {}, spent = [], unrecorded, onSpawn, ...scenario } = message;
    const profileId = message.pinned ?? null;
    const asked = threads.turnsFor(id).map((turn) => start(turn.prompt));
    const turn: { turnId: string | null } = { turnId: null };
    const records: string[] = [];
    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: accounts,
      storeRoot,
      ...scenario,
      input: (root) => ({
        repoRoot: (project ??= root),
        prompt: question,
        council,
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
          if (unrecorded) mkdirSync(join(runDir, "context", unrecorded), { recursive: true });
        },
        onSessionObserved: (harness, session, model, account, movedFrom, cwd, seen) =>
          threads.recordSession(
            id,
            harness,
            session,
            model,
            account ?? null,
            movedFrom,
            seen === undefined ? turn.turnId : seen,
            cwd,
          ),
        onLaneLeft: (harnessId, account, seenTurnId) =>
          threads.leaveLane(id, {
            harnessId,
            profileId: account,
            turnId: turn.turnId,
            seenTurnId,
          }),
        onContinuityResolved: (turnId, disclosure) =>
          threads.setTurnContinuity(turnId, turnContinuityRecord(disclosure)),
      }),
      script: async function* (ctx) {
        onSpawn?.(ctx);
        const account = ctx.profile;
        const session = ctx.resume ?? `sid-${account}${(opened += 1)}`;
        seedSession(storeRoot, account, session);
        records.push(recordIn(ctx.prompt));
        if (spent.includes(account)) yield* spentAtWork(ctx, session);
        else yield* vendor(ctx, session, refusing[account] ?? `${account} answers: ${question}`);
      },
    });
    const answered = threads.turnsFor(id).at(-1)!;
    return {
      ...o,
      records,
      /** Who got the message, on which session, and which earlier questions it was told. */
      calls: o.spawns.map(({ profile, resume }, call) => [
        profile,
        resume,
        asked.filter((earlier) => records[call]!.includes(earlier)),
      ]),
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
      expect(second.line).toBe("continued with thread context · 1 turn · switched from claude");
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
    // A session that ended before any work may not hold the message it was opened for.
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
      "earlier messages could not be passed to the model · switched from claude",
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
      const second = await send("second question", { mode, ...route, unrecorded: "THREAD.md" });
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

it("a Council whose merge has no record: the thread does not go on from the draft's session", () =>
  inThread(["a"], async ({ send }) => {
    await send("first question", { harnessId: "fake" });
    const second = await send("second question", {
      mode: "plan",
      council: true,
      capabilities: { plan: true },
      unrecorded: "THREAD-p02.md",
    });
    // The draft was told the thread on the same lane, but never saw the plan merged from it.
    expect(second.calls, second.result.summary).toEqual([
      ["a", null, ["first question"]],
      ["a", null, []],
    ]);
    expect(second.stamp).toMatchObject({ degraded: true });
    const third = await send("third question");
    expect(third.calls).toEqual([["a", null, ["first question", "second question"]]]);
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
      const third = await send("third question", { unrecorded });
      expect(third.calls).toEqual([["a", "sid-a1", told]]);
      const fourth = await send("fourth question");
      expect(fourth.calls).toEqual([["a", "sid-a1", lacked]]);
    }),
);

it("a session without its record moves to the next account: the thread follows and tells it the rest", () =>
  inThread(["a", "b"], async ({ id, threads, send }) => {
    await send("first question", { harnessId: "fake" });
    await send("second question");
    // What the move records is all the thread learns: no later write can correct it.
    vi.spyOn(threads, "leaveLane").mockImplementation(() => {
      throw new Error("fixture: thread store is down");
    });
    const third = await send("third question", {
      harnessId: "fake",
      unrecorded: "THREAD.md",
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

it("a thread too long for its record is condensed without a model call", () =>
  inThread(["a", "b"], async ({ send }) => {
    const long = (question: string) => `${question}: ${"details ".repeat(700)}`;
    const asked = ["first question", "second question", "third question"];
    for (const question of asked) await send(long(question));
    const next = await send("fourth question", { refusing: { a: LOGIN_REFUSED } });
    expect(next.calls).toEqual([
      ["a", "sid-a1", []],
      ["b", null, asked],
    ]);
    expect(next.records[1]).toContain("- Turn 1 — user: first question: details");
    expect(next.told.at(-1)).toMatchObject({ kind: "packet", packet_turns: 3, summarized: true });
  }));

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
