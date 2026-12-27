import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CONTINUITY_IDENTITY_MISMATCH_CODE, type HarnessAdapter } from "@claudexor/core";
import { ArtifactStore } from "@claudexor/artifact-store";
import { continuityThreadServices, moveThreadCheckpoint } from "./inrun-continuity-thread.js";
import type { AttemptTelemetry } from "./attemptTelemetry.js";
import { fileStoreContinuity, run, tempStoreRoot } from "./inrun-continuity.test-support.js";

function scenario(mode: "ask" | "agent" | "plan") {
  const order: string[] = [];
  return {
    mode,
    root: tempStoreRoot(),
    storeRoot: tempStoreRoot(),
    profiles: ["a"],
    maxRetries: 0,
    capabilities: { plan: true },
    input: {
      workspaceKind: "directory" as const,
      threadId: "thread",
      onSessionObserved: vi.fn(),
      onSessionAnswered: vi.fn(() => {
        order.push("answered");
      }),
      onSessionRejected: vi.fn(),
      onEvent: ({ type }: { type: string }) => {
        if (type === "run.completed") order.push("published");
      },
    },
    order,
  };
}
const modes = ["ask", "plan", "agent"] as const;
const resumeSessions = { fake: { sessionId: "sid-a", profileId: "a" } };

it.each(modes)("publishes %s before advancing its answered session", async (mode) => {
  const s = scenario(mode);
  const o = await run({
    ...s,
    script: function* ({ emit }) {
      yield emit({ type: "started", payload: { native_session_id: "sid-a" } });
      yield emit({ type: "message", text: "Delivered", final: true });
      yield emit({ type: "completed", payload: { exit_code: 0 } });
    },
  });
  expect(o.result.lifecycle).toBe("succeeded");
  expect(s.input.onSessionObserved).toHaveBeenCalled();
  expect(s.order).toEqual(["published", "answered"]);
});

it.each([
  { strategy: "race", attempts: undefined, winner: "a01" },
  { strategy: "repair", attempts: 2, winner: "a02" },
])("credits the file-only $strategy winner after publication", async ({ attempts, winner }) => {
  const s = scenario("agent");
  const o = await run({
    ...s,
    input: { ...s.input, scopePaths: ["."], attempts },
    script: function* ({ emit, spec, tryOfProfile }) {
      if (attempts && tryOfProfile === 1) {
        yield emit({ type: "started", payload: { native_session_id: "failed" } });
        yield emit({ type: "error", error: "first attempt failed" });
        yield emit({ type: "completed", payload: { exit_code: 1 } });
        return;
      }
      yield emit({ type: "started", payload: { native_session_id: "writer" } });
      writeFileSync(join(spec.cwd, "answer.ts"), "export const answer = 42;\n");
      yield emit({ type: "file_change", payload: { path: "answer.ts" } });
      yield emit({ type: "completed", payload: { exit_code: 0 } });
    },
  });
  expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
  expect(o.result.winner).toBe(winner);
  expect(o.result.facts.noChanges).toBe(false);
  expect(existsSync(join(o.result.runDir, "final/answer.md"))).toBe(false);
  expect(s.order).toEqual(["published", "answered"]);
  expect(s.input.onSessionAnswered.mock.calls).toEqual([["fake", "writer", null, "a"]]);
});

it.each(["failed", "cancelled"] as const)(
  "keeps the file but does not advance the session of a %s repair",
  async (end) => {
    const s = scenario("agent");
    const stop = new AbortController();
    const o = await run({
      ...s,
      input: { ...s.input, scopePaths: ["."], attempts: 1, signal: stop.signal },
      script: function* ({ emit, spec }) {
        yield emit({ type: "started", payload: { native_session_id: "writer" } });
        writeFileSync(join(spec.cwd, "answer.ts"), "partial");
        yield emit({ type: "file_change", payload: { path: "answer.ts" } });
        if (end === "cancelled") stop.abort();
        else yield emit({ type: "error", error: "repair failed" });
        yield emit({ type: "completed", payload: { exit_code: 1 } });
      },
    });
    expect(o.result.lifecycle, o.result.summary).toBe(end);
    expect(readFileSync(join(s.root, "answer.ts"), "utf8")).toBe("partial");
    expect(s.input.onSessionObserved).toHaveBeenCalledOnce();
    expect(s.input.onSessionAnswered).not.toHaveBeenCalled();
  },
);

it("credits only the selected session when both parallel read-only Agents answer", async () => {
  const s = scenario("agent");
  const o = await run({
    ...s,
    input: { ...s.input, n: 2, access: "readonly", inPlace: false, review: true, resumeSessions },
    script: function* ({ emit, resume }) {
      yield emit({ type: "started", payload: { native_session_id: resume ?? "new" } });
      // A tool warning breaks the tie in favor of the second candidate, in either start order.
      if (resume)
        yield emit({ type: "tool_result", tool: { name: "Read", kind: "file", status: "error" } });
      yield emit({ type: "message", text: "Delivered", final: true });
      yield emit({ type: "completed", payload: { exit_code: 0 } });
    },
  });
  expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
  expect(o.result.candidates.map((c) => c.status)).toEqual(["green", "green"]);
  expect(o.result.winner).toBe("a02");
  expect(s.input.onSessionAnswered.mock.calls).toEqual([["fake", "new", null, "a"]]);
});

it("retains the final attempt in telemetry for empty Ask without inventing a live SID", async () => {
  const s = scenario("ask");
  const o = await run({
    ...s,
    script: function* ({ emit }) {
      yield emit({ type: "started", payload: { native_session_id: "empty" } });
      yield emit({ type: "completed", payload: { exit_code: 0 } });
    },
  });
  expect(o.result.lifecycle).toBe("succeeded");
  const telemetry = readFileSync(join(o.result.runDir, "final/telemetry.yaml"), "utf8");
  expect(telemetry).toMatch(/final_attempt_id: a01/);
  expect(s.input.onSessionObserved).not.toHaveBeenCalled();
  expect(s.input.onSessionAnswered).not.toHaveBeenCalled();
});

for (const typed of [true, false]) {
  it.each(modes)(
    `retires only the rejected %s binding before work (${typed ? "typed refusal" : "foreign start"})`,
    async (mode) => {
      const s = scenario(mode);
      const o = await run({
        ...s,
        input: { ...s.input, resumeSessions },
        script: function* ({ emit }) {
          if (typed)
            yield emit({ type: "error", payload: { code: CONTINUITY_IDENTITY_MISMATCH_CODE } });
          else yield emit({ type: "started", payload: { native_session_id: "foreign" } });
          yield emit({ type: "completed", payload: { exit_code: 1 } });
        },
      });
      expect(o.spawns.map((t) => t.resume)).toEqual(["sid-a"]);
      expect(s.input.onSessionRejected.mock.calls).toEqual([["fake", "a", "sid-a"]]);
      expect(s.input.onSessionObserved).not.toHaveBeenCalled();
      expect(s.input.onSessionAnswered).not.toHaveBeenCalled();
    },
  );
}

it.each(modes)(
  "does not retire or replay %s when delivery to a mismatching session is unknown",
  async (mode) => {
    const s = scenario(mode);
    const o = await run({
      ...s,
      input: { ...s.input, resumeSessions },
      script: function* ({ emit }) {
        yield emit({
          type: "error",
          payload: { code: CONTINUITY_IDENTITY_MISMATCH_CODE },
          request_refusal: {
            kind: "delivery_unknown",
            source: "claude_stream_json",
            reason: "unreadable_response",
          },
        });
        yield emit({ type: "completed", payload: { exit_code: 1 } });
      },
    });
    expect(o.spawns.map((t) => t.resume)).toEqual(["sid-a"]);
    expect(s.input.onSessionRejected).not.toHaveBeenCalled();
    expect(s.input.onSessionAnswered).not.toHaveBeenCalled();
  },
);

it("keeps real progress from a stopped agent without advancing the answer", async () => {
  const s = scenario("agent");
  const controller = new AbortController();
  const o = await run({
    ...s,
    input: { ...s.input, signal: controller.signal },
    script: function* ({ emit }) {
      yield emit({ type: "started", payload: { native_session_id: "agent" } });
      yield emit({ type: "tool_call", text: "read" });
      controller.abort();
      yield emit({ type: "completed", payload: { exit_code: 0 } });
    },
  });
  expect(o.result.lifecycle).toBe("cancelled");
  expect(s.input.onSessionObserved).toHaveBeenCalledOnce();
  expect(s.input.onSessionAnswered).not.toHaveBeenCalled();
});

it("an empty interrupted agent has no live binding or answer", async () => {
  const s = scenario("agent");
  const o = await run({
    ...s,
    script: function* ({ emit }) {
      yield emit({ type: "started", payload: { native_session_id: "no-work" } });
      yield emit({
        type: "context",
        context: {
          kind: "capacity_exhausted",
          cause: "repeated_refill",
          native_code: null,
          trigger: "auto",
          pre_tokens: null,
        },
      });
      yield emit({ type: "completed", payload: { exit_code: 0 } });
    },
  });
  expect(o.result.lifecycle).toBe("interrupted");
  expect(s.input.onSessionObserved).not.toHaveBeenCalled();
  expect(s.input.onSessionAnswered).not.toHaveBeenCalled();
});

it.each(modes)("does not credit %s with text followed by a harness failure", async (mode) => {
  const s = scenario(mode);
  await run({
    ...s,
    script: function* ({ emit }) {
      yield emit({ type: "started", payload: { native_session_id: "partial" } });
      yield emit({ type: "message", text: "Partial", final: true });
      yield emit({ type: "error", error: "vendor failure" });
      yield emit({ type: "completed", payload: { exit_code: 1 } });
    },
  });
  expect(s.input.onSessionObserved).toHaveBeenCalledOnce();
  expect(s.input.onSessionAnswered).not.toHaveBeenCalled();
});

it("neither scouts nor reducer probe the parent thread", async () => {
  const s = scenario("ask");
  const probe = vi.fn(async () => null);
  const intents: string[] = [];
  const o = await run({
    ...s,
    capabilities: { synthesize: true },
    continuity: fileStoreContinuity({ resumeBlocked: probe }),
    input: { ...s.input, resumeSessions, deepScan: true, n: 2 },
    script: function* ({ emit, spec }) {
      intents.push(spec.intent);
      yield emit({ type: "started", payload: { native_session_id: spec.session_id } });
      yield emit({ type: "message", text: "Report", final: true });
      yield emit({ type: "completed", payload: { exit_code: 0 } });
    },
  });
  expect(intents).toHaveLength(3);
  expect(intents[2]).toBe("synthesize");
  expect(o.spawns.map((t) => t.resume)).toEqual([null, null, null]);
  expect(probe).not.toHaveBeenCalled();
  expect(s.input.onSessionAnswered).not.toHaveBeenCalled();
});

it("an interrupted reply preserves its session and evidence without acknowledging the turn", async () => {
  const s = scenario("ask");
  const o = await run({
    ...s,
    script: function* ({ emit, tryOfProfile }) {
      if (tryOfProfile > 1) {
        yield emit({ type: "started", payload: { native_session_id: "refused" } });
        yield emit({ type: "error", error: "continuation failed" });
        yield emit({ type: "completed", payload: { exit_code: 1 } });
        return;
      }
      yield emit({ type: "started", payload: { native_session_id: "in-progress" } });
      yield emit({
        type: "context",
        context: {
          kind: "capacity_exhausted",
          cause: "repeated_refill",
          native_code: null,
          trigger: "auto",
          pre_tokens: null,
        },
      });
      yield emit({ type: "message", text: "Partial reply", final: true });
      yield emit({ type: "completed", payload: { exit_code: 0 } });
    },
  });
  expect(o.result.lifecycle).toBe("interrupted");
  expect(o.spawns).toHaveLength(2);
  expect(s.input.onSessionObserved.mock.calls.map((call) => call[1])).toEqual(["in-progress"]);
  expect(s.input.onSessionAnswered).not.toHaveBeenCalled();
  expect(readFileSync(join(o.result.runDir, "final/answer.md"), "utf8")).toContain("Partial reply");
});

it("provides crash recovery only for the thread's own untold move and keeps the older mark", () => {
  const s = scenario("ask");
  const telemetry: Pick<AttemptTelemetry, "moveLaneOn" | "keepSession"> = {};
  const threadContinuity = {
    turnId: "t2",
    profileId: null,
    priorTurns: [],
    laneCheckpoints: [{ harness: "claude", profileId: "a", turnId: "t1" }],
  };
  const services = continuityThreadServices(
    {
      ...s.input,
      repoRoot: s.root,
      prompt: "question",
      threadContinuity,
      resumeSessions: { claude: { sessionId: "original", profileId: "a" } },
    },
    { id: "claude" } as HarnessAdapter,
    true,
    () => undefined,
    {
      attemptId: "a01",
      telemetry,
      store: new ArtifactStore(s.root),
      contextDir: s.root,
      repoRoot: s.root,
      route: undefined,
      emit: () => {},
    },
  );
  const deps: Parameters<typeof moveThreadCheckpoint>[0] = {
    ...services,
    framing: {
      record: {
        pointerLine: null,
        told: {
          kind: "fresh",
          packetTurns: 0,
          summarized: false,
          laneSwitchedFrom: null,
          degraded: true,
        },
        degraded: true,
      },
      promptWith: () => "question",
    },
  };
  expect(moveThreadCheckpoint(deps, false, "from-packet")).toBeUndefined();
  expect(moveThreadCheckpoint(deps, false, "original")).toEqual({
    threadId: "thread",
    turnId: "t2",
  });
  expect(
    services.publishUntoldSession!(
      {
        type: "started",
        session_id: "try",
        ts: "2026-12-25T00:00:00.000Z",
        credential_profile_id: "b",
        payload: { native_session_id: "original" },
      },
      { moved: true },
    ),
  ).toBe(true);
  expect(threadContinuity.laneCheckpoints).toEqual([
    { harness: "claude", profileId: "b", turnId: "t1" },
  ]);
  expect(telemetry.moveLaneOn).toBeUndefined();
  expect(s.input.onSessionAnswered).not.toHaveBeenCalled();
});
