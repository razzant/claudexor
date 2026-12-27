import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "@claudexor/artifact-store";
import type { HarnessAdapter } from "@claudexor/core";
import { afterAll, describe, expect, it } from "vitest";
import type { ContinuityDisclosureResult } from "./continuity.js";
import {
  continuityThreadServices,
  discloseContinuedTry,
  observeThreadSession,
  observeUntoldSession,
  rebriefedPrompt,
  stampContinuity,
  takeTurnOver,
} from "./inrun-continuity-thread.js";
import { run, seedSession, crash, limit } from "./inrun-continuity.test-support.js";
import type { RunInput } from "./orchestrator.js";
import { threadContextPointer, turnPrompt, type ThreadFraming } from "./prompt-framing.js";

describe("thread continuity across in-run tries", () => {
  it.each(["agent", "ask"] as const)(
    "%s retries a pre-progress transient on the thread's session",
    async (mode) => {
      const observed: string[] = [];
      const o = await run({
        mode,
        profiles: ["a"],
        input: {
          threadId: "thread-fixture",
          resumeSessions: { fake: { sessionId: "sid-thread", profileId: "a" } },
          onSessionObserved: (_harness, id) => void observed.push(id),
        },
        script: function* ({ emit, resume, tryOfProfile }) {
          yield emit({ type: "started", payload: { native_session_id: resume ?? "sid-new" } });
          if (tryOfProfile === 1) {
            yield emit({
              type: "error",
              error: "connection reset",
              transient: { kind: "network", retry_delay_ms: 0 },
            });
          } else {
            yield emit({ type: "message", text: "continued thread", final: true });
          }
          yield emit({ type: "completed" });
        },
      });
      expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
      expect(o.spawns.map((s) => s.resume)).toEqual(["sid-thread", "sid-thread"]);
      expect(observed).toEqual(["sid-thread", "sid-thread"]);
    },
  );
});

describe("thread publication and disclosure", () => {
  it.each(["agent", "ask"] as const)(
    "%s never publishes a stranger or retains its later events",
    async (mode) => {
      const observed: string[] = [];
      const o = await run({
        mode,
        profiles: ["a", "b"],
        maxRetries: 3,
        input: {
          threadId: "thread-fixture",
          onSessionObserved: (_h, id) => void observed.push(id),
        },
        script: function* ({ emit, spec, tryOfProfile }) {
          if (tryOfProfile === 1) {
            seedSession(spec.cwd, "a", "sid-good");
            yield emit({ type: "started", payload: { native_session_id: "sid-good" } });
            yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
            yield emit({ type: "message", text: "first try finding" });
            yield* crash(emit);
          } else if (tryOfProfile === 2) {
            yield emit({ type: "message", text: "stranger before handshake" });
            yield emit({ type: "started", payload: { native_session_id: "sid-stranger" } });
            yield emit({ type: "message", text: "stranger after handshake" });
            yield emit({ type: "tool_call", tool: { name: "StrangerTool", kind: "command" } });
          } else {
            yield emit({ type: "started", payload: { native_session_id: "sid-packet" } });
            yield emit({ type: "message", text: "finished", final: true });
          }
          yield emit({ type: "completed" });
        },
      });
      expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
      expect(o.spawns.map((s) => [s.profile, s.resume])).toEqual([
        ["a", null],
        ["a", "sid-good"],
        ["a", null],
      ]);
      expect(o.receipts.map((r) => [r["carrier"], r["identityCheck"]])).toEqual([
        ["native", "mismatch_before_effects"],
        ["packet", "not_applicable"],
      ]);
      expect(observed).toEqual(["sid-good"]);
      expect(o.spawns[2]!.prompt).toContain("first try finding");
      expect(o.spawns[2]!.prompt).not.toContain("stranger");
      expect(o.spawns[2]!.prompt).not.toContain("StrangerTool");
      expect(
        o.events.some((e) => JSON.stringify(e.payload).includes("stranger after handshake")),
      ).toBe(false);
    },
  );

  it.each(["agent", "ask"] as const)(
    "%s discloses a packet hop and preserves the previous lane binding",
    async (mode) => {
      const observed: string[] = [];
      const disclosures: unknown[] = [];
      const o = await run({
        mode,
        profiles: ["a", "b"],
        continuity: null,
        input: {
          threadId: "thread-fixture",
          threadContinuity: {
            turnId: "turn-fixture",
            profileId: null,
            priorTurns: [],
            laneCheckpoints: [],
          },
          onSessionObserved: (_h, id) => void observed.push(id),
          onContinuityResolved: (_turn, disclosure) => disclosures.push(disclosure),
        },
        script: function* ({ profile, emit }) {
          yield emit({ type: "started", payload: { native_session_id: `sid-${profile}` } });
          if (profile === "a") {
            yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
            yield* limit(emit);
          } else {
            yield emit({ type: "message", text: "finished", final: true });
            yield emit({ type: "completed" });
          }
        },
      });
      expect(o.result.lifecycle).toBe("succeeded");
      expect(observed).toEqual(["sid-a"]);
      expect(disclosures.at(-1)).toMatchObject({
        kind: "packet",
        laneSwitchedFrom: { harness: "fake", profileId: "a" },
      });
      expect(o.events.filter((e) => e.type === "session.continuity").at(-1)?.payload).toMatchObject(
        { kind: "packet", lane_switched_from: { harness: "fake", profileId: "a" } },
      );
    },
  );
});

/** What an account's new session does before its usage window ends, which accounts' sessions the
 * thread is given to go on from, and which one it is told gave the final answer. After work the
 * next account goes on from a packet: its session holds a part of the conversation. */
it.each([
  { mode: "ask", first: "it was refused", did: null, kept: ["b"], answered: ["b"] },
  { mode: "agent", first: "it was refused", did: null, kept: ["b"], answered: ["b"] },
  {
    mode: "ask",
    first: "it had begun to answer",
    did: "message",
    kept: ["a", "b"],
    answered: ["b"],
  },
  { mode: "agent", first: "it had begun to work", did: "tool_call", kept: ["a"], answered: [] },
] as const)(
  "$mode, a new session whose account runs out of quota: $first",
  async ({ mode, did, kept, answered }) => {
    const recorded: unknown[] = [];
    const final: unknown[] = [];
    const o = await run({
      mode,
      profiles: ["a", "b"],
      continuity: null,
      input: {
        threadId: "thread-fixture",
        onSessionObserved: (_harness, id, _model, account) => void recorded.push([id, account]),
        onSessionAnswered: (_harness, id, _model, account) => void final.push([id, account]),
      },
      script: function* ({ profile, emit }) {
        yield emit({ type: "started", payload: { native_session_id: `sid-${profile}` } });
        if (profile === "a") {
          if (did === "message") yield emit({ type: "message", text: "let me look" });
          if (did === "tool_call") yield emit({ type: did, tool: { name: "Read", kind: "file" } });
          return yield* limit(emit);
        }
        yield emit({ type: "message", text: "finished", final: true });
        yield emit({ type: "completed" });
      },
    });
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    expect(o.spawns.map((s) => [s.profile, s.resume])).toEqual([
      ["a", null],
      ["b", null],
    ]);
    const rows = (accounts: readonly string[]) => accounts.map((each) => [`sid-${each}`, each]);
    expect({ recorded, final }).toEqual({ recorded: rows(kept), final: rows(answered) });
  },
);

/** A thread turn of a run of this shape, and what it says after each of its lanes is told. */
function turnOf(shape: Partial<RunInput>) {
  const says: ContinuityDisclosureResult[] = [];
  const input: RunInput = {
    ...shape,
    repoRoot: "/project",
    prompt: "p",
    threadContinuity: { turnId: "t2", profileId: null, priorTurns: [], laneCheckpoints: [] },
    onContinuityResolved: (_turn, disclosure) => void says.push(disclosure),
  };
  const none = {
    kind: "fresh",
    packetTurns: 0,
    summarized: false,
    laneSwitchedFrom: null,
  } as const;
  return {
    says,
    tell: (attemptId: string, told: Partial<ContinuityDisclosureResult>) =>
      stampContinuity(input, attemptId, { ...none, ...told }),
  };
}
const TOLD = { kind: "packet", packetTurns: 3 } as const;
const UNTOLD = { kind: "fresh", degraded: true } as const;
const lane = (profileId: string) => ({ harness: "fake", profileId });

it.each([
  { lane: "fullest lane of a best-of", shape: { n: 2 }, kind: "packet" },
  { lane: "latest lane of a repair loop", shape: { n: 2, attempts: 3 }, kind: "native_resume" },
  { lane: "latest lane until clean", shape: { n: 2, untilClean: true }, kind: "native_resume" },
])("a turn keeps the disclosure of the $lane", ({ shape, kind }) => {
  const { says, tell } = turnOf(shape);
  tell("a01", TOLD);
  tell("a02", { kind: "native_resume" });
  expect(says.at(-1)).toMatchObject({ kind });
});

it.each([
  ["before", [UNTOLD, TOLD]],
  ["after", [TOLD, UNTOLD]],
] as const)(
  "side by side, a record that failed %s another lane got its packet stays disclosed",
  (_when, lanes) => {
    const { says, tell } = turnOf({ n: 2 });
    lanes.forEach((told, i) => tell(`a0${i + 1}`, told));
    expect(says.at(-1)).toMatchObject(UNTOLD);
  },
);

it("side by side, only the participant whose record failed can take that back", () => {
  const { says, tell } = turnOf({ n: 2 });
  tell("a01", UNTOLD);
  tell("a02", UNTOLD);
  // Another account took a01 over and was told the thread; a02 still runs without it.
  tell("a01", TOLD);
  expect(says.at(-1)).toMatchObject(UNTOLD);
  tell("a02", { kind: "packet", packetTurns: 2 });
  expect(says.at(-1)).toMatchObject(TOLD);
  expect(says.at(-1)).not.toHaveProperty("degraded");
});

it("one lane after another, the turn says what its last lane was told", () => {
  const { says, tell } = turnOf({});
  tell("a01", UNTOLD);
  tell("a01", TOLD);
  expect(says).toMatchObject([UNTOLD, TOLD]);
  expect(says.at(-1)).not.toHaveProperty("degraded");
});

const stood = (profileId: string, turnId: string) => ({ harness: "fake", profileId, turnId });
/** A turn whose record failed goes on in the thread's own session, moved from a to b: what the
 * thread hears of it, and where the run finds the session then. `laneCheckpoints` is where the
 * thread's lanes stood before the turn. */
function moveUntold(laneCheckpoints: ReturnType<typeof stood>[], record?: () => boolean | void) {
  const observed: unknown[][] = [];
  const resumeSessions = { fake: { sessionId: "sid", profileId: "a" } };
  const thread = { turnId: "this-turn", profileId: null, priorTurns: [], laneCheckpoints };
  const telemetry: Parameters<typeof observeUntoldSession>[0]["telemetry"] = {};
  const recorded = observeUntoldSession(
    {
      input: {
        repoRoot: "/project",
        prompt: "p",
        resumeSessions,
        threadContinuity: thread,
        onSessionObserved: (...args) => {
          observed.push(args);
          return record?.();
        },
      },
      harness: "fake",
      telemetry,
    },
    {
      type: "started",
      session_id: "try",
      ts: "2026-12-25T00:00:00.000Z",
      credential_profile_id: "b",
      payload: { native_session_id: "sid" },
    },
    {},
  );
  const { profileId: holder } = resumeSessions.fake;
  return { recorded, observed, telemetry, holder, lanes: thread.laneCheckpoints };
}

it.each([
  {
    place: "the last turn it has seen",
    before: [stood("b", "later"), stood("a", "seen"), stood("c", "earlier")],
    // The lanes stay in the order of their answers, and a holds no session any more.
    after: [stood("b", "seen"), stood("c", "earlier")],
  },
  { place: "no turn when that is not known", before: [stood("b", "later")], after: [] },
])("a session that moves without its record stands there at $place", ({ before, after }) => {
  const { recorded, observed, telemetry, holder, lanes } = moveUntold(before);
  expect(recorded).toBe(true);
  expect(observed).toEqual([["fake", "sid", null, "b"]]);
  // A later attempt of this run finds it on b, and b's own earlier session no longer counts.
  expect(holder).toBe("b");
  expect(lanes).toEqual(after);
  // Even if this try gives the final answer, its lane does not move on to a turn it lacks.
  expect(telemetry).toEqual({});
});

it("a move that cannot be recorded says so, and the run's own facts stay as they were", () => {
  const before = [stood("a", "seen")];
  const { recorded, holder, lanes } = moveUntold(before, () => {
    throw new Error("fixture: thread store is down");
  });
  expect({ recorded, holder, lanes }).toEqual({ recorded: false, holder: "a", lanes: before });
});

it("a skipped write leaves an untold session and both checkpoints in place", () => {
  const before = [stood("b", "later"), stood("a", "seen")];
  const { recorded, holder, lanes } = moveUntold(before, () => false);
  expect({ recorded, holder, lanes }).toEqual({ recorded: false, holder: "a", lanes: before });
});

it("a late winner cannot advance a session whose first observation was declined", () => {
  const telemetry: Parameters<typeof observeThreadSession>[0]["telemetry"] = {};
  const writes: string[] = [];
  const input = {
    repoRoot: "/project",
    prompt: "p",
    onSessionObserved: () => {
      writes.push("start");
      return false;
    },
    onSessionAnswered: () => void writes.push("answer"),
  };
  observeThreadSession(
    { input, harness: "fake", telemetry, beside: true },
    {
      type: "started",
      session_id: "try",
      ts: "2026-12-25T00:00:00.000Z",
      payload: { native_session_id: "winner" },
    },
    {},
  );
  expect(writes).toEqual([]);
  telemetry.moveLaneOn!();
  expect(writes).toEqual(["start"]);
});

it.each([
  { mode: "agent", record: "is written", again: false },
  { mode: "ask", record: "is written", again: false },
  { mode: "agent", record: "fails as well", again: true },
  { mode: "ask", record: "fails as well", again: true },
] as const)(
  "$mode, an account that took over without the thread: when a later packet's record $record, the turn says so",
  async ({ mode, again }) => {
    const says: ContinuityDisclosureResult[] = [];
    const o = await run({
      mode,
      profiles: ["a", "b"],
      input: {
        threadId: "thread-fixture",
        resumeSessions: { fake: { sessionId: "sid-a", profileId: "a" } },
        threadContinuity: {
          turnId: "turn-fixture",
          profileId: null,
          priorTurns: [{ id: "earlier", prompt: "EARLIER-QUESTION", runId: null }],
          laneCheckpoints: [{ ...lane("a"), turnId: "earlier" }],
        },
        onContinuityResolved: (_turn, disclosure) => says.push(disclosure),
      },
      script: function* ({ profile, resume, tryOfProfile, spec, emit }) {
        const session = resume ?? `sid-${profile}${tryOfProfile}`;
        // A folder in a record's place: it cannot be written.
        const block = (...path: string[]) =>
          mkdirSync(join(spec.input_file_dir!, ...path), { recursive: true });
        yield emit({ type: "started", payload: { native_session_id: session } });
        if (profile === "a") {
          block("THREAD.md");
          yield* limit(emit);
        } else if (tryOfProfile === 1) {
          if (again) block("..", "attempts", "a01", "continuation", "thread-try2.md");
          yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
          yield* crash(emit);
        } else {
          yield emit({ type: "message", text: "finished", final: true });
          yield emit({ type: "completed" });
        }
      },
    });
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    expect(o.spawns.map((s) => [s.profile, s.resume])).toEqual([
      ["a", "sid-a"],
      ["b", null],
      ["b", null],
    ]);
    expect(o.receipts.map((r) => r["carrier"])).toEqual(["packet"]);
    const [first, untold, packet] = o.spawns.map((s) => s.prompt);
    expect(untold).toBe(first);
    const record = join(o.attemptDir!, "continuation", "thread-try2.md");
    expect(packet!.includes(threadContextPointer(record))).toBe(!again);
    if (!again) expect(readFileSync(record, "utf8")).toContain("EARLIER-QUESTION");
    // Whatever the packet was told, the turn still shows that it left the first account.
    const failed = { degraded: true, laneSwitchedFrom: lane("a") };
    expect(says).toMatchObject([
      { kind: "native_resume" },
      { ...failed, kind: "fresh" },
      again
        ? { ...failed, kind: "packet", packetTurns: 0 }
        : { kind: "packet", packetTurns: 1, laneSwitchedFrom: lane("a") },
    ]);
    const told = o.events.filter((e) => e.type === "session.continuity").map((e) => e.payload);
    const reason = expect.any(String);
    expect(told).toMatchObject([
      { kind: "native_resume" },
      { ...UNTOLD, reason },
      again ? { kind: "packet", degraded: true, reason } : { kind: "packet", packet_turns: 1 },
    ]);
    const having = (key: string, all: object[]) => all.map((said) => key in said);
    expect(having("degraded", says)).toEqual([false, true, again]);
    expect(having("degraded", told)).toEqual([false, true, again]);
    // The raw reason stays in the run log.
    expect(having("reason", says)).toEqual([false, false, false]);
  },
);

it.each([
  { when: "before any work", works: false, from: null },
  { when: "after work", works: true, from: lane("a") },
])(
  "back on the thread's last account $when, the turn names the account it left only if that one worked",
  async ({ works, from }) => {
    const says: ContinuityDisclosureResult[] = [];
    const o = await run({
      mode: "agent",
      profiles: ["a", "b"],
      input: {
        threadId: "thread-fixture",
        threadContinuity: {
          turnId: "turn-fixture",
          profileId: null,
          priorTurns: [{ id: "earlier", prompt: "EARLIER-QUESTION", runId: null }],
          laneCheckpoints: [{ ...lane("b"), turnId: "earlier" }],
        },
        onContinuityResolved: (_turn, disclosure) => says.push(disclosure),
      },
      script: function* ({ profile, tryOfProfile, emit }) {
        const session = `sid-${profile}${tryOfProfile}`;
        yield emit({ type: "started", payload: { native_session_id: session } });
        if (profile === "b" && tryOfProfile === 2) {
          yield emit({ type: "message", text: "finished", final: true });
          return yield emit({ type: "completed" });
        }
        if (works || profile === "b")
          yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        yield* (profile === "a" ? limit : crash)(emit);
      },
    });
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    expect(o.spawns.map((s) => s.profile)).toEqual(["a", "b", "b"]);
    expect(says).toMatchObject([
      { kind: "packet", packetTurns: 1, laneSwitchedFrom: lane("b") },
      { kind: "packet", packetTurns: 1, laneSwitchedFrom: from },
      { kind: "packet", packetTurns: 1, laneSwitchedFrom: from },
    ]);
  },
);

it("a rejected move's final thread disclosure is packet, and neither rejected nor packet sessions are published", async () => {
  const observed: string[] = [];
  const disclosures: unknown[] = [];
  const o = await run({
    mode: "ask",
    profiles: ["a", "b"],
    input: {
      threadId: "thread-fixture",
      threadContinuity: {
        turnId: "turn-fixture",
        profileId: null,
        priorTurns: [],
        laneCheckpoints: [],
      },
      onSessionObserved: (_h, id) => void observed.push(id),
      onContinuityResolved: (_turn, disclosure) => disclosures.push(disclosure),
    },
    script: function* ({ profile, tryOfProfile, spec, emit }) {
      if (profile === "a") {
        seedSession(spec.cwd, "a", "sid-original");
        yield emit({ type: "started", payload: { native_session_id: "sid-original" } });
        yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        yield* limit(emit);
      } else if (tryOfProfile === 1) {
        yield emit({ type: "started", payload: { native_session_id: "sid-stranger" } });
      } else {
        yield emit({ type: "started", payload: { native_session_id: "sid-packet" } });
        yield emit({ type: "message", text: "finished", final: true });
        yield emit({ type: "completed" });
      }
    },
  });
  expect(o.result.lifecycle).toBe("succeeded");
  expect(observed).toEqual(["sid-original"]);
  expect(disclosures.slice(-2)).toMatchObject([
    { kind: "native_resume", laneSwitchedFrom: { profileId: "a" } },
    { kind: "packet", laneSwitchedFrom: { profileId: "a" } },
  ]);
});

it("a later try that cannot be told the earlier turns says so, and changes nothing for the lanes", async () => {
  const disclosures: unknown[] = [];
  const recorded: unknown[] = [];
  const answered: unknown[] = [];
  let unreadable = false;
  const o = await run({
    mode: "ask",
    profiles: ["a", "b"],
    continuity: null,
    input: {
      threadId: "thread-fixture",
      resumeSessions: { fake: { sessionId: "sid-thread", profileId: "a" } },
      threadContinuity: {
        turnId: "turn-fixture",
        profileId: null,
        priorTurns: [{ id: "turn-before", prompt: "BEFORE", runId: "run-elsewhere" }],
        laneCheckpoints: [{ ...lane("a"), turnId: "turn-before" }],
        recordedRunDir: () => {
          if (unreadable) throw new Error("the earlier run cannot be read");
          return undefined;
        },
      },
      onContinuityResolved: (_turn, disclosure) => disclosures.push(disclosure),
      onSessionObserved: (...args) => void recorded.push(args),
      onSessionAnswered: (...args) => void answered.push(args),
    },
    script: function* ({ profile, resume, emit }) {
      yield emit({ type: "started", payload: { native_session_id: resume ?? "sid-b" } });
      if (profile === "a") {
        unreadable = true;
        yield emit({ type: "message", text: "first account's finding" });
        yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        yield* limit(emit);
      } else {
        yield emit({ type: "message", text: "finished", final: true });
        yield emit({ type: "completed" });
      }
    },
  });
  expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
  expect(o.spawns.map((s) => [s.profile, s.resume])).toEqual([
    ["a", "sid-thread"],
    ["b", null],
  ]);
  expect(o.spawns[1]!.prompt).toContain("first account's finding");
  const told = o.events.filter((e) => e.type === "session.continuity").map((e) => e.payload);
  expect(told).toMatchObject([
    { kind: "native_resume" },
    {
      kind: "packet",
      packet_turns: 0,
      lane_switched_from: lane("a"),
      degraded: true,
      reason: "the earlier run cannot be read",
    },
  ]);
  expect(told[0]).not.toHaveProperty("degraded");
  expect(disclosures.at(-1)).toEqual({
    kind: "packet",
    packetTurns: 0,
    summarized: false,
    laneSwitchedFrom: lane("a"),
    degraded: true,
  });
  // The first account's session stays the thread's own, where it stood. The one that answered was
  // not told all of the thread: it is not recorded, and no lane moves on to this turn.
  expect(recorded).toEqual([["fake", "sid-thread", null, "a"]]);
  expect(answered).toEqual([]);
});

it.each([
  { retry: "stays on its lane", own: null, left: lane("b") },
  { retry: "changes account itself", own: lane("a"), left: lane("a") },
])("the lane a best-of turn says it left, when its retry $retry", ({ own, left }) => {
  const stamps: ContinuityDisclosureResult[] = [];
  const input: RunInput = {
    n: 2,
    repoRoot: "/project",
    prompt: "p",
    threadContinuity: { turnId: "t3", profileId: null, priorTurns: [], laneCheckpoints: [] },
    onContinuityResolved: (_turn, said) => void stamps.push(said),
  };
  const began = { summarized: false, laneSwitchedFrom: lane("b") };
  stampContinuity(input, "a01", { kind: "packet", packetTurns: 1, ...began });
  const events: Record<string, unknown>[] = [];
  type Disclose = Parameters<typeof discloseContinuedTry>;
  discloseContinuedTry(
    {
      adapter: { id: "fake" },
      attemptId: "a01",
      emit: (_type: string, payload: Record<string, unknown>) => void events.push(payload),
      thread: {
        threadId: "th",
        turnId: "t3",
        onContinuityResolved: (_turn: string, said: ContinuityDisclosureResult) =>
          stampContinuity(input, "a01", said),
      },
    } as unknown as Disclose[0],
    {
      carrier: "packet",
      summarized: false,
      told: { packetTurns: 2, ...began },
    } as unknown as Disclose[1],
    own,
  );
  expect(events).toMatchObject([{ kind: "packet", packet_turns: 2 }]);
  expect(events[0]!["lane_switched_from"] ?? null).toEqual(left);
  expect(stamps.at(-1)).toMatchObject({ packetTurns: 2, laneSwitchedFrom: left });
});

describe("a new session after a first prompt that named only the missed turns", () => {
  const root = mkdtempSync(join(tmpdir(), "claudexor-told-thread-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }), 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)
  const missed = {
    kind: "packet" as const,
    packetTurns: 1,
    summarized: false,
    laneSwitchedFrom: lane("b"),
  };
  /** An attempt that was told "MISSED" at its start, when HEAD was c0ffee. */
  function attempt(runId: string | null) {
    const events: Record<string, unknown>[] = [];
    const framing: ThreadFraming = {
      record: {
        pointerLine: null,
        lead: "MISSED",
        told: missed,
        whole: false,
        anchor: { headSha: "c0ffee", dirtyCount: 0 },
      },
      promptWith: (record) => turnPrompt(record, "NOW"),
    };
    const services = continuityThreadServices(
      {
        repoRoot: root,
        prompt: "NOW",
        threadId: "th",
        threadContinuity: {
          turnId: "t3",
          profileId: "a",
          priorTurns: [
            { id: "t1", prompt: "ONE", runId },
            { id: "t2", prompt: "TWO", runId: null },
          ],
          laneCheckpoints: [
            { ...lane("a"), turnId: "t1" },
            { ...lane("b"), turnId: "t2" },
          ],
          recordedRunDir: () => {
            throw new Error("unreadable");
          },
        },
      },
      { id: "fake" } as HarnessAdapter,
      true,
      () => undefined,
      {
        attemptId: "a01",
        telemetry: {},
        store: new ArtifactStore(root),
        contextDir: root,
        repoRoot: root,
        route: { implementationTransport: "git_patch_envelope" },
        emit: (_type, payload) => void events.push(payload),
      },
    );
    type Deps = Parameters<typeof rebriefedPrompt>[0];
    const deps = { ...services, framing, runDir: root, attemptDir: root, attemptId: "a01" };
    return { events, framing, deps: deps as unknown as Deps };
  }
  const brief = { originalPrompt: "FIRST", notice: "NOTICE", evidenceMarkdown: "WORK" };
  const whole =
    /^(?![^]*MISSED)[^]*ONE[^]*TWO[^]*HEAD c0ffee [^]*## The question to answer now\n\nNOW/;

  it("over recorded work: the whole thread in their place, before the question, and only once", async () => {
    const { deps, events, framing } = attempt(null);
    const { prompt, told } = await rebriefedPrompt(deps, 1, "a", brief);
    expect(prompt).toMatch(whole);
    expect(prompt).toContain("NOW\n\nNOTICE\n\n");
    expect(told).toMatchObject({ packetTurns: 2, laneSwitchedFrom: lane("b") });
    const record = framing.record;
    const next = await rebriefedPrompt(deps, 2, "a", brief);
    expect(next.prompt.split("NOTICE")[0]).toBe(prompt.split("NOTICE")[0]);
    expect(framing.record).toBe(record);
    // The try discloses it when it starts.
    expect(events).toEqual([]);
  });

  it("on another account before any work: the same thread and workspace, disclosed at once", async () => {
    const { deps, events, framing } = attempt(null);
    type Take = Parameters<typeof takeTurnOver>;
    const next = { prompt: "FIRST", credential_profile: { profile_id: "b" } } as unknown as Take[1];
    const { prompt } = await takeTurnOver(deps, next);
    expect(prompt).toMatch(whole);
    expect(framing.record).toMatchObject({ whole: true, told: { packetTurns: 2 } });
    expect(events).toMatchObject([{ kind: "packet", packet_turns: 2, lane_switched_from: null }]);
  });

  it("keeps the first prompt, and counts what it says, when the thread cannot be read", async () => {
    const { deps, framing } = attempt("run-elsewhere");
    const { prompt, told } = await rebriefedPrompt(deps, 1, "a", brief);
    expect(prompt).toMatch(/^MISSED\n\nNOW\n\nNOTICE\n\n/);
    expect(told).toEqual(missed);
    expect(framing.record).toMatchObject({ degraded: true, reason: "unreadable" });
  });
});
