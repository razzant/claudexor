import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ContinuityDisclosureResult } from "./continuity.js";
import { observeUntoldSession, stampContinuity } from "./inrun-continuity-thread.js";
import { run, seedSession, crash, limit } from "./inrun-continuity.test-support.js";
import type { RunInput } from "./orchestrator.js";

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
          onSessionObserved: (_harness, id) => observed.push(id),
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
        input: { threadId: "thread-fixture", onSessionObserved: (_h, id) => observed.push(id) },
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
          onSessionObserved: (_h, id) => observed.push(id),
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
/** What the thread hears when a turn whose record failed goes on in the thread's own session,
 * moved from a to b. `laneCheckpoints` is where the thread's lanes stood before the turn. */
function moveUntold(laneCheckpoints: ReturnType<typeof stood>[], record = () => {}) {
  const observed: unknown[][] = [];
  const left: unknown[][] = [];
  const recorded = observeUntoldSession(
    {
      repoRoot: "/project",
      prompt: "p",
      resumeSessions: { fake: { sessionId: "sid", profileId: "a" } },
      threadContinuity: { turnId: "this-turn", profileId: null, priorTurns: [], laneCheckpoints },
      onSessionObserved: (...args) => {
        observed.push(args);
        record();
      },
      onLaneLeft: (...args) => left.push(args),
    },
    "fake",
    {
      type: "started",
      session_id: "try",
      ts: "2026-12-25T00:00:00.000Z",
      credential_profile_id: "b",
      payload: { native_session_id: "sid" },
    },
    "a",
  );
  return { recorded, observed, left };
}

it.each([
  {
    place: "the last turn it has seen",
    lanes: [stood("b", "later"), stood("a", "seen")],
    seen: "seen",
  },
  { place: "no turn when that is not known", lanes: [stood("b", "later")], seen: null },
])("a session that moves without its record is recorded once, with $place", ({ lanes, seen }) => {
  const { recorded, observed, left } = moveUntold(lanes);
  expect(recorded).toBe(true);
  expect(observed).toEqual([["fake", "sid", null, "b", "a", undefined, seen]]);
  // Nothing is left for a second write, which could fail with this turn shown as seen on b.
  expect(left).toEqual([]);
});

it("a move that cannot be recorded says so, and still puts the lane it went to back", () => {
  const { recorded, left } = moveUntold([stood("a", "seen")], () => {
    throw new Error("fixture: thread store is down");
  });
  expect(recorded).toBe(false);
  expect(left).toEqual([["fake", "b", "seen"]]);
});

it.each(["agent", "ask"] as const)(
  "%s: a later packet does not hide that the account it goes on from never had the thread",
  async (mode) => {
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
          laneCheckpoints: [{ harness: "fake", profileId: "a", turnId: "earlier" }],
        },
        onContinuityResolved: (_turn, disclosure) => says.push(disclosure),
      },
      script: function* ({ profile, resume, tryOfProfile, spec, emit }) {
        const session = resume ?? `sid-${profile}${tryOfProfile}`;
        yield emit({ type: "started", payload: { native_session_id: session } });
        if (profile === "a") {
          // A folder in the place of the next account's record: it cannot be written.
          mkdirSync(join(spec.input_file_dir!, "THREAD.md"), { recursive: true });
          yield* limit(emit);
        } else if (tryOfProfile === 1) {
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
    expect(o.spawns[2]!.prompt).not.toContain("EARLIER-QUESTION");
    expect(says).toMatchObject([
      { kind: "native_resume" },
      { ...UNTOLD, laneSwitchedFrom: { harness: "fake", profileId: "a" } },
      { kind: "packet", degraded: true },
    ]);
    const told = o.events.filter((e) => e.type === "session.continuity").map((e) => e.payload);
    expect(told).toMatchObject([
      { kind: "native_resume" },
      { ...UNTOLD, reason: expect.any(String) },
      { kind: "packet", degraded: true },
    ]);
    expect(told[0]).not.toHaveProperty("degraded");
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
      onSessionObserved: (_h, id) => observed.push(id),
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
