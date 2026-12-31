/** Real thread framing, native attempt loop and Codex app-server transport.
 * Scripted RPC peer and accounts, with a fake first planner for web blocks. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import {
  RESUME_SESSION_MISSING,
  WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE,
  type spawnProcess,
} from "@claudexor/core";
import { createFakeHarness } from "@claudexor/harness-fake";
import {
  HarnessCapabilityProfile,
  HarnessEvent,
  HarnessRunSpec,
  RunFailure,
} from "@claudexor/schema";
import { formatRunEventLine } from "../../cli/src/live.js";
import { runCodexAppServer } from "../../harness-codex/src/app-server-run.js";
import * as rollout from "../../harness-codex/src/missing-rollout.js";
import * as deadlines from "../../harness-codex/src/reading-deadline.js";
import { run, seedSession, tempStoreRoot } from "./inrun-continuity.test-support.js";
import { createAttemptTelemetry, observeAttemptTelemetry } from "./attemptTelemetry.js";
import { beginNativeRetry } from "./native-retry-telemetry.js";
import { InRunContinuity } from "./inrun-continuity.js";
import * as contracts from "./task-contract-builder.js";

const old = "0199dddd-eeee-7fff-8000-111122223333";
const fresh = "0199dddd-eeee-7fff-8000-111122224444";
const refused = JSON.parse(
  readFileSync(
    new URL(
      "../../harness-codex/fixtures/app-server/synthetic-resume-refusal.jsonl",
      import.meta.url,
    ),
    "utf8",
  ),
) as { error: { code: number; message: string } };
const windows = {
  survivors: [] as number[],
  unresolved: [{ pgid: 42, reason: WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE }],
};
const unsupported = { error: { code: -32601, message: "Method not found" } };
type Frame = Record<string, unknown>;
type Call = { id: number; method: string; params: Frame };
type Script = {
  onOpen?: () => void;
  resume?: Frame | "ok" | "disconnect";
  refuseTurn?: boolean;
  refuseStart?: boolean;
  loseTurnReply?: boolean;
  disconnectAfter?: "start" | "progress";
  /** Includes the started notification when the peer sends it before its reply. */
  beforeTurnReply?: Frame[];
  badEcho?: boolean;
  conflict?: Frame;
  wrongId?: boolean;
  duplicate?: boolean;
  truncated?: boolean;
  cleanup?: typeof windows;
  configRead?: Frame;
  quota?: boolean;
  noExit?: boolean;
  threadRead?: Frame;
  lateRead?: boolean;
  streamOnly?: boolean;
  stop?: AbortController;
};

function peer(calls: Call[], script: Script): typeof spawnProcess {
  return async function* (_bin, args, options = {}) {
    // The managed window lookup can launch a second, non-RPC catalog process.
    if (args.includes("debug")) {
      const models = [{ slug: "m1", context_window: 128000, max_context_window: 256000 }];
      yield { type: "stdout", line: JSON.stringify({ models }) };
      yield { type: "exit", code: 0, signal: null };
      return;
    }
    const queue: Frame[] = [];
    let wake: (() => void) | undefined;
    let close!: () => void;
    const done = new Promise<void>((resolve) => (close = resolve));
    let closed = false;
    let readId: number | undefined;
    let threadId = fresh;
    const end = () => {
      closed = true;
      wake?.();
    };
    options.onSpawn?.({
      write(line) {
        const call = JSON.parse(line) as Call;
        calls.push(call);
        const { id, method } = call;
        if (method === "thread/start") script.onOpen?.();
        const result = (value: Frame) => queue.push({ id, result: value });
        if (method === "initialize") result({ userAgent: "codex/0.179.0" });
        if (method === "config/read" && script.configRead) queue.push({ id, ...script.configRead });
        else if (method === "config/read")
          result({
            config: {
              model_context_window: script.threadRead || script.lateRead ? null : 128000,
              model_provider: "openai",
            },
          });
        if (method === "model/list") {
          const supportedReasoningEfforts = [{ reasoningEffort: "persistent" }];
          result({
            data: [{ id: "m1", model: "m1", supportedReasoningEfforts }],
            nextCursor: null,
          });
        }
        if (method === "thread/resume" && script.resume !== "ok") {
          if (script.resume === "disconnect") return end();
          queue.push({ id: script.wrongId ? id + 1 : id, ...(script.resume ?? refused) });
          if (script.wrongId) result({});
          if (script.duplicate) result({ thread: { id: old } });
          if (script.conflict) queue.push(script.conflict);
          if (readId !== undefined && script.threadRead)
            queue.push({ id: readId, ...script.threadRead });
          script.stop?.abort();
        } else if (method === "thread/start" && script.refuseStart) {
          queue.push({ id, ...unsupported });
        } else if (method === "thread/start" || method === "thread/resume") {
          threadId = method === "thread/resume" ? String(call.params["threadId"]) : fresh;
          const reasoningEffort = script.badEcho ? "high" : "persistent";
          result({ thread: { id: threadId }, model: "m1", reasoningEffort });
        }
        if (method === "turn/start") {
          if (script.loseTurnReply) return end();
          if (script.disconnectAfter) {
            const turn = { id: script.resume === "ok" ? "next" : "first" };
            queue.push(...(script.beforeTurnReply ?? []));
            result({ turn });
            if (!script.beforeTurnReply)
              queue.push({ method: "turn/started", params: { threadId, turn } });
            if (script.disconnectAfter === "progress")
              queue.push({
                method: "item/completed",
                params: {
                  threadId,
                  turnId: turn.id,
                  item: { id: "step", type: "reasoning", summary: ["Checking the workspace"] },
                },
              });
            return end();
          }
          if (script.refuseTurn) queue.push({ id, ...refused });
          else if (script.quota) {
            const turn = { id: "turn-refused" };
            const error = { codexErrorInfo: "usageLimitExceeded", message: "No capacity" };
            result({ turn });
            queue.push(
              { method: "turn/started", params: { threadId, turn } },
              {
                method: "turn/completed",
                params: { threadId, turn: { ...turn, status: "failed", error } },
              },
            );
          } else {
            const turn = { id: "turn-id" };
            const text = call.params["outputSchema"]
              ? JSON.stringify({
                  work_report: { state: "completed", required_inputs: [] },
                  output: "Done",
                })
              : "Done";
            result({ turn });
            queue.push(
              { method: "turn/started", params: { threadId, turn } },
              {
                method: "item/completed",
                params: {
                  threadId,
                  turnId: turn.id,
                  item: { id: "msg", type: "agentMessage", text },
                },
              },
              {
                method: "turn/completed",
                params: { threadId, turn: { ...turn, status: "completed" } },
              },
            );
          }
        }
        if (method === "thread/read") {
          if (call.params["threadId"] === old && script.lateRead) readId = id;
          else if (call.params["threadId"] === old && script.threadRead)
            queue.push({ id, ...script.threadRead });
          else result({ thread: { id: threadId, status: { type: "idle" } } });
        }
        if (method === "thread/goal/get") result({ goal: null });
        if (method === "thread/backgroundTerminals/list") result({ data: [] });
        wake?.();
      },
      end,
      closed: done,
    });
    while (!closed || queue.length) {
      if (queue.length) yield { type: "stdout", line: JSON.stringify(queue.shift()) };
      else await new Promise<void>((resolve) => (wake = resolve));
    }
    close();
    if (!script.noExit)
      yield {
        type: "exit",
        code: 0,
        signal: null,
        ...(script.truncated ? { drain: "truncated" as const } : {}),
      };
    if (script.cleanup) yield { type: "termination_unconfirmed", rootPid: 42, ...script.cleanup };
  };
}

function server(spec: HarnessRunSpec, home: string, calls: Call[], script: Script, managed = true) {
  return runCodexAppServer({
    bin: join(home, "scripted-codex"),
    args: [],
    spec,
    env: { CODEX_HOME: home },
    spawn: peer(calls, script),
    effort: spec.reasoning_mode ?? spec.effort_hint,
    managedSubscription: managed,
  });
}

const methods = (calls: Call[], method: string) => calls.filter((c) => c.method === method);
const turnText = (call: Call) => (call.params["input"] as { text: string }[])[0]!.text;
function prompt(calls: Call[]): string {
  const turns = methods(calls, "turn/start");
  expect(turns).toHaveLength(1);
  return turnText(turns[0]!);
}

function thread() {
  const root = tempStoreRoot();
  const storeRoot = tempStoreRoot();
  const home = join(storeRoot, "store-a");
  mkdirSync(home);
  const previous = join(storeRoot, "earlier");
  mkdirSync(join(previous, "final"), { recursive: true });
  writeFileSync(join(previous, "final", "answer.md"), "RECORD-ONE");
  const interrupted = join(storeRoot, "stopped");
  mkdirSync(join(interrupted, "final"), { recursive: true });
  writeFileSync(join(interrupted, "final", "retained-output.md"), "PARTIAL-TWO");
  writeFileSync(
    join(interrupted, "final", "run_facts.yaml"),
    "outcome:\n  lifecycle: interrupted\n",
  );
  // The old session got this clarification. Only rebuilding the record for
  // a fresh session (rather than reusing the old delta) brings it back.
  const attempt_id = "a01";
  const session_id = "ses-two";
  const interaction_id = "ask-two";
  const rows = [
    {
      type: "harness.event",
      payload: {
        type: "started",
        harness_id: "codex",
        session_id,
        payload: { native_session_id: old },
      },
    },
    {
      type: "interaction.requested",
      payload: {
        interaction_id,
        source_tool: "request_user_input_async",
        delivery: "async",
        clarification: { session_id, tool_use_id: "item-two" },
        questions: [{ id: "format", question: "Which format?" }],
      },
    },
    {
      type: "interaction.answered",
      payload: {
        interaction_id,
        answer_count: 1,
        answers: [{ question_id: "format", selected_labels: [], free_text: "Use TSV" }],
      },
    },
    {
      type: "harness.event",
      payload: {
        type: "status",
        session_id,
        payload: {
          code: "interaction_answer_steer",
          interaction_id,
          message_id: "m",
          outcome: "delivered",
        },
      },
    },
  ];
  writeFileSync(
    join(interrupted, "events.jsonl"),
    rows
      .map(({ type, payload }) => JSON.stringify({ type, payload: { attempt_id, ...payload } }))
      .join("\n") + "\n",
  );
  return {
    root,
    storeRoot,
    profiles: ["a", "b"],
    harnessId: "codex",
    capabilities: { plan: true },
    maxRetries: 0,
    adapterControls: {
      capabilityProfile: HarnessCapabilityProfile.parse({ reasoning_modes: ["persistent"] }),
      effortParameter: "model_reasoning_effort",
    },
    input: {
      workspaceKind: "directory" as const,
      threadId: "thread-fixture",
      resumeSessions: { codex: { sessionId: old, profileId: "a" } },
      threadContinuity: {
        turnId: "now",
        profileId: "a",
        priorTurns: [
          { id: "one", prompt: "QUESTION-ONE", runId: "run-one" },
          { id: "two", prompt: "QUESTION-TWO", runId: "run-two" },
        ],
        laneCheckpoints: [{ harness: "codex", profileId: "a", turnId: "one" }],
        recordedRunDir: (id: string) => (id === "run-one" ? previous : interrupted),
      },
      onSessionObserved: vi.fn(),
      onSessionAnswered: vi.fn(),
      onSessionRejected: vi.fn(),
      onContinuityResolved: vi.fn(),
    },
  };
}

function scripted(calls: Call[], behavior: Script = {}): Parameters<typeof run>[0]["script"] {
  return async function* ({ spec, emit }) {
    const home = spec.credential_profile!.isolation_locator!;
    for await (const event of server(spec, home, calls, behavior))
      yield emit(HarnessEvent.parse(event));
  };
}

function assertPacket(calls: Call[]) {
  const text = prompt(calls);
  expect(text.match(/WORK-ORDER-7f3a/g)).toHaveLength(1);
  expect(text.match(/Earlier conversation context/g)).toHaveLength(1);
  const path = /Earlier conversation context for this thread is at: (.+) — read/.exec(text)?.[1];
  expect(path).toBeTruthy();
  const packet = readFileSync(path!, "utf8");
  expect(packet).toContain("QUESTION-ONE");
  expect(packet).toContain("RECORD-ONE");
  expect(packet).toContain("QUESTION-TWO");
  expect(packet.match(/Which format\? → Use TSV/g)).toHaveLength(1);
  expect(packet).toContain("PARTIAL-TWO");
  expect(packet).toContain("ended without a final answer");
  expect(packet).not.toContain("WORK-ORDER-7f3a");
}

function failureOf({ root, result }: Awaited<ReturnType<typeof run>>) {
  return RunFailure.parse(
    new ArtifactStore(root).readYaml(join(result.runDir, "final", "failure.yaml")),
  );
}

function assertRecoveryFailure(
  outcome: Awaited<ReturnType<typeof run>>,
  cause: "deferred" | "windows" | "packet",
  phase = "harness",
  completions = 1,
) {
  const { result, events } = outcome;
  const final = join(result.runDir, "final");
  const failure = failureOf(outcome);
  const reason =
    cause === "packet"
      ? "Could not restore the recorded thread. No further message was sent."
      : "The saved local chat is missing. No message was sent.";
  const action = cause === "packet" ? "Open diagnostics" : "Send a new message in this thread";
  expect(failure).toMatchObject({ category: "harness_error", phase, code: null });
  expect(failure.nextActions).toEqual([expect.stringContaining(action)]);
  const follow = events.filter((e) => e.type === "harness.completed").map(formatRunEventLine);
  expect(follow).toHaveLength(completions);
  const summary = readFileSync(join(final, "summary.md"), "utf8");
  for (const text of [result.summary, failure.safeMessage, summary]) {
    expect(text).toContain(refused.error.message);
    const lead = text.slice(0, text.indexOf(refused.error.message));
    expect(lead).toContain(failure.nextActions[0]);
  }
  expect(failure.nextActions[0]).toContain(reason);
  if (cause === "windows") expect(failure.nextActions[0]).toContain("Windows could not confirm");
  expect(follow.at(-1)).toContain(failure.nextActions[0]);
}

it.each(["ask", "agent"] as const)(
  "restores %s on the bound account before its only turn/start",
  async (mode) => {
    const s = thread();
    const calls: Call[] = [];
    const result = await run({
      ...s,
      mode,
      input: {
        ...s.input,
        ...(mode === "ask"
          ? { strictModel: true, reasoningMode: "persistent", effort: undefined }
          : {}),
      },
      script: scripted(calls),
    });
    expect(result.result.lifecycle, result.result.summary).toBe("succeeded");
    expect(result.spawns.map(({ profile, resume }) => [profile, resume])).toEqual([
      ["a", old],
      ["a", null],
    ]);
    expect(result.rotated).toEqual([]);
    const { threadId, ...params } = methods(calls, "thread/resume")[0]!.params;
    expect(threadId).toBe(old);
    expect(methods(calls, "thread/start").map((c) => c.params)).toEqual([params]);
    if (mode === "ask") expect(methods(calls, "model/list")).toHaveLength(2);
    assertPacket(calls);
    expect(s.input.onContinuityResolved).toHaveBeenLastCalledWith("now", {
      kind: "packet",
      packetTurns: 2,
      laneSwitchedFrom: null,
      summarized: false,
    });
    expect(s.input.onSessionRejected).not.toHaveBeenCalled();
    expect(s.input.onSessionAnswered.mock.calls.map((c) => c.slice(0, 4))).toEqual([
      ["codex", fresh, null, "a"],
    ]);
  },
);

it.each([
  ["disabled", "b"],
  ["replaced", "b"],
  ["pinned disabled", ""],
  ["renamed", "a"],
  ["shared after limit", "ac"],
  ["shared after structural refusal", "b"],
] as const)("first send after recovery, %s", async (change, expected) => {
  const s = thread();
  const profiles = ["a", "b", "c"];
  for (const id of profiles.slice(1)) mkdirSync(join(s.storeRoot, "store-" + id));
  const calls = new Map(profiles.map((id) => [id, [] as Call[]]));
  const shared = change.startsWith("shared");
  let changed = false;
  const outcome = await run({
    ...s,
    profiles,
    mode: "ask",
    pinned: change === "pinned disabled" ? "a" : undefined,
    // A typed limit reaches the attempt, with no external quota event sink.
    deps: {
      accountFacts: () =>
        shared && changed
          ? ["a", "b"].map((profile_id) => ({
              profile_id,
              harness_id: "codex",
              shared_key: "same",
            }))
          : [],
    },
    script: async function* (ctx) {
      yield* scripted(calls.get(ctx.profile)!, {
        quota: ctx.profile === "a" && change === "shared after limit",
        refuseStart: ctx.profile === "a" && change === "shared after structural refusal",
        onOpen: () => {
          if (ctx.profile !== (shared ? "b" : "a")) return;
          changed = true;
          if (shared) return;
          const path = join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml");
          const config = JSON.parse(readFileSync(path, "utf8"));
          const row = config.credential_profiles[0];
          if (change === "renamed") row.display_name = "renamed";
          else if (change === "replaced") row.isolation_locator += "-new";
          else row.enabled = false;
          writeFileSync(path, JSON.stringify(config));
        },
      })(ctx);
    },
  });
  expect(changed).toBe(true);
  const sends = profiles.flatMap((id) => methods(calls.get(id)!, "turn/start").map(() => id));
  expect(sends.join(""), outcome.result.summary).toBe(expected);
  expect(outcome.result.lifecycle).toBe(expected ? "succeeded" : "failed");
  if (expected) assertPacket(calls.get(expected.at(-1)!)!);
  else expect(outcome.rotated).toEqual([]);
});

function persistRejection(s: ReturnType<typeof thread>) {
  const saved = new Map(Object.entries(s.input.resumeSessions));
  s.input.onSessionRejected.mockImplementation((harness, profile, id) => {
    const current = saved.get(harness);
    if (current?.profileId === profile && current?.sessionId === id) saved.delete(harness);
  });
  return saved;
}

it("Plan fails once and the next message gets a packet with the whole thread", async () => {
  const s = thread();
  const calls: Call[] = [];
  const saved = persistRejection(s);
  const plan = await run({ ...s, mode: "plan", script: scripted(calls) });
  expect(plan.result.lifecycle).toBe("failed");
  assertRecoveryFailure(plan, "deferred");
  expect(plan.spawns).toHaveLength(1);
  expect(methods(calls, "turn/start")).toHaveLength(0);
  expect(s.input.onSessionRejected.mock.calls).toEqual([["codex", "a", old]]);
  const next = await run({
    ...s,
    mode: "ask",
    input: { ...s.input, resumeSessions: Object.fromEntries(saved) },
    script: scripted(calls),
  });
  expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
  expect(next.spawns.map((s) => s.resume)).toEqual([null]);
  assertPacket(calls);
});

it.each([
  ["goes on with the next planner once the miss is certain", undefined, "succeeded"],
  ["stops while the old process may still be there", windows, "failed"],
] as const)("Plan in a pool %s", async (_, cleanup, lifecycle) => {
  const s = thread();
  const calls: Call[] = [];
  const other = createFakeHarness("fake-same-model-fallback");
  const o = await run({
    ...s,
    mode: "plan",
    others: [other],
    input: {
      ...s.input,
      primaryHarness: "codex",
      harnesses: ["codex", other.id],
      authPreference: "auto",
    },
    script: scripted(calls, { cleanup }),
  });
  expect(o.result.lifecycle, o.result.summary).toBe(lifecycle);
  expect(methods(calls, "turn/start")).toHaveLength(0);
  expect(s.input.onSessionRejected.mock.calls).toEqual([["codex", "a", old]]);
  // Nobody is told to send it again while another planner may still answer.
  const first = o.events.find((event) => event.type === "harness.completed");
  expect(formatRunEventLine(first!)).toContain(
    cleanup
      ? "Windows could not confirm that the whole process tree stopped. Send a new message in this thread."
      : "Send a new message in this thread if no other planner answers",
  );
});

it.each(["solo", "Windows", "Council", "ordinary failure"])(
  "keeps the earlier Plan web block and attributes the last planner's remedy (%s)",
  async (scenario) => {
    const s = thread();
    const calls: Call[] = [];
    const first = createFakeHarness("fake-same-model-fallback");
    const council = scenario === "Council";
    const ordinary = scenario === "ordinary failure";
    // Only stored contracts can require web evidence. Exercise the real chain
    // with that contract, without adding a run control for it.
    const build = contracts.buildTaskContract;
    const stored = vi.spyOn(contracts, "buildTaskContract").mockImplementation((...args) => {
      const contract = build(...args);
      contract.external_context.web_required = true;
      return contract;
    });
    try {
      const o = await run({
        ...s,
        mode: "plan",
        others: [first],
        input: {
          ...s.input,
          primaryHarness: first.id,
          harnesses: [first.id, "codex"],
          authPreference: "auto",
          web: "live",
          council,
        },
        script: scripted(calls, {
          resume: ordinary ? "disconnect" : refused,
          cleanup: scenario === "Windows" ? windows : undefined,
        }),
      });
      expect(o.result.lifecycle, o.result.summary).toBe("failed");
      expect(o.result.candidates.map((c) => c.status)).toEqual([
        "blocked",
        ordinary ? "blocked" : "failed",
      ]);
      expect(o.result.summary).toContain("web evidence unsatisfied");
      const starts = o.events.filter(
        (e) => e.type === "harness.event" && e.payload["type"] === "started",
      );
      expect(starts.map((e) => e.payload["harness_id"])).toEqual([first.id]);
      expect(methods(calls, "thread/resume")).toHaveLength(1);
      expect(methods(calls, "turn/start")).toHaveLength(0);
      const failure = failureOf(o);
      expect(failure).toMatchObject({
        category: "policy",
        attemptId: council ? null : "p02",
        harnessId: council ? null : "codex",
      });
      if (ordinary || council) {
        expect(failure.nextActions.join(" ")).not.toContain("Send a new message");
        return;
      }
      expect(s.input.onSessionRejected.mock.calls).toEqual([["codex", "a", old]]);
      expect(failure.nextActions).toEqual([expect.stringContaining("Send a new message")]);
      const action = failure.nextActions[0]!;
      expect(action).toContain("No message was sent");
      if (scenario === "Windows") expect(action).toContain("Windows could not confirm");
      expect(failure.safeMessage).toContain(action);
      expect(o.result.summary).toContain(action);
      const last = o.events.findLast((event) => event.type === "harness.completed");
      expect(formatRunEventLine(last!)).toContain(action);
    } finally {
      stored.mockRestore();
    }
  },
);

it("a single native try retires only the rejected reference and sends nothing", async () => {
  const s = thread();
  const calls: Call[] = [];
  const settle = InRunContinuity.prototype.afterTry;
  const once = vi.spyOn(InRunContinuity.prototype, "afterTry").mockImplementation(function (
    this: InRunContinuity,
    facts,
  ) {
    return settle.call(this, { ...facts, singleNativeTry: true });
  });
  try {
    const o = await run({ ...s, mode: "ask", script: scripted(calls) });
    expect(o.result.lifecycle).toBe("failed");
    assertRecoveryFailure(o, "deferred");
    expect(o.spawns.map((t) => t.resume)).toEqual([old]);
    expect(methods(calls, "turn/start")).toEqual([]);
    expect(s.input.onSessionRejected.mock.calls).toEqual([["codex", "a", old]]);
  } finally {
    once.mockRestore();
  }
});

it.each(["ask", "agent", "convergence"] as const)(
  "%s keeps the binding and never sends a bare prompt when the packet cannot be saved",
  async (strategy) => {
    const s = thread();
    s.input.threadContinuity.laneCheckpoints[0]!.turnId = "two";
    const calls: Call[] = [];
    const message = `${refused.error.message}. ${"Long native diagnostic. ".repeat(20)}`;
    const serve = scripted(calls, { resume: { error: { code: -32602, message } } });
    const o = await run({
      ...s,
      mode: strategy === "convergence" ? "agent" : strategy,
      input: strategy === "convergence" ? { ...s.input, attempts: 2 } : s.input,
      script: async function* (ctx) {
        if (ctx.resume) mkdirSync(join(ctx.spec.input_file_dir!, "THREAD.md"));
        yield* serve(ctx);
      },
    });
    expect(o.result.lifecycle).toBe("failed");
    assertRecoveryFailure(o, "packet", strategy === "convergence" ? "convergence" : "harness");
    expect(o.result.summary).toContain(message.trim());
    expect(o.spawns.map((t) => t.resume)).toEqual([old]);
    expect(methods(calls, "turn/start")).toEqual([]);
    expect(s.input.onSessionRejected).not.toHaveBeenCalled();
    expect(s.input.onContinuityResolved).toHaveBeenLastCalledWith(
      "now",
      expect.objectContaining({ degraded: true }),
    );
  },
);

const fallback = {
  harnessSettings: { fallback_model: "m2" },
  capabilities: { known_models: ["m1", "m2"] },
  models: async () =>
    ["m1", "m2"].map((id) => ({ id, label: null, context_window: null, routes: null })),
};

function assertInspectFirst(o: Awaited<ReturnType<typeof run>>, started = false) {
  const failure = failureOf(o);
  const reason = started ? "The turn started" : "Delivery of this turn is unconfirmed";
  expect(failure.nextActions).toEqual([expect.stringContaining(reason)]);
  const action = failure.nextActions[0]!;
  expect(action).toContain("Check the run result");
  expect(action).not.toMatch(/retry|send a new message|no (further )?message was sent/i);
  const last = o.events.findLast((event) => event.type === "harness.completed");
  expect(formatRunEventLine(last!)).toContain(action);
  expect(failure.safeMessage).toContain(action);
  expect(o.result.summary).toContain(action);
  expect(readFileSync(join(o.result.runDir, "final", "summary.md"), "utf8")).toContain(action);
}

it.each([{ refuseTurn: true }, { loseTurnReply: true }])(
  "never repeats a failed fresh send (%j) or evicts the old binding",
  async (script) => {
    const s = thread();
    const calls: Call[] = [];
    const outcome = await run({
      ...s,
      mode: "ask",
      maxRetries: 2,
      ...fallback,
      script: scripted(calls, script),
    });
    expect(outcome.result.lifecycle).toBe("failed");
    expect(outcome.spawns.map((t) => t.resume)).toEqual([old, null]);
    assertPacket(calls);
    assertInspectFirst(outcome);
    expect(s.input.onSessionObserved).not.toHaveBeenCalled();
    expect(s.input.onSessionRejected).not.toHaveBeenCalled();
  },
);

it.each(["ask", "agent"] as const)(
  "%s never repeats an unacknowledged replacement send after a failed start",
  async (mode) => {
    const s = thread();
    const calls: Call[] = [];
    // A third account, a fallback model and a second repair round are available.
    // The first replacement cannot start. The next sends but gets no reply.
    for (const profile of ["b", "c"]) mkdirSync(join(s.storeRoot, `store-${profile}`));
    const outcome = await run({
      ...s,
      mode,
      profiles: ["a", "b", "c"],
      maxRetries: 4,
      ...fallback,
      input: mode === "agent" ? { ...s.input, attempts: 2, scopePaths: ["."] } : s.input,
      script: async function* (ctx) {
        yield* scripted(calls, {
          refuseStart: ctx.profile === "a",
          loseTurnReply: ctx.profile === "b",
        })(ctx);
      },
    });
    expect(methods(calls, "turn/start")).toHaveLength(1);
    expect(outcome.spawns.map(({ profile, resume }) => [profile, resume])).toEqual([
      ["a", old],
      ["a", null],
      ["b", null],
    ]);
    expect(outcome.result.lifecycle).toBe("failed");
    expect(outcome.result.summary).not.toMatch(/No (further )?message was sent/);
    assertPacket(calls);
    assertInspectFirst(outcome);
    expect(s.input.onSessionObserved).not.toHaveBeenCalled();
    expect(s.input.onSessionRejected).not.toHaveBeenCalled();
    expect(s.input.onSessionAnswered).not.toHaveBeenCalled();
  },
);

it.each([
  { started: false, attempts: undefined },
  { started: true, attempts: 2 },
])(
  "an incomplete directory capture cannot prove replacement progress (started: $started)",
  async ({ started, attempts }) => {
    const s = thread();
    const calls: Call[] = [];
    const outcome = await run({
      ...s,
      mode: "agent",
      maxRetries: 2,
      input: { ...s.input, attempts },
      script: scripted(calls, started ? { disconnectAfter: "start" } : { loseTurnReply: true }),
    });
    expect(outcome.result.lifecycle).toBe("failed");
    expect(outcome.spawns.map((t) => t.resume)).toEqual([old, null]);
    expect(methods(calls, "turn/start")).toHaveLength(1);
    assertInspectFirst(outcome, started);
  },
);

it("allows repair after the replacement worked even with no native retries", async () => {
  const s = thread();
  const calls: Call[] = [];
  const o = await run({
    ...s,
    mode: "agent",
    maxRetries: 0,
    input: { ...s.input, attempts: 2, scopePaths: ["."] },
    script: async function* (ctx) {
      const first = methods(calls, "turn/start").length === 0;
      yield* scripted(calls, first ? { disconnectAfter: "progress" } : {})(ctx);
    },
  });
  expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
  const sends = methods(calls, "turn/start").map(turnText);
  expect(sends).toHaveLength(2);
  expect(sends[0]).not.toContain("Runtime errors from the previous attempt");
  expect(sends[1]).toContain("Runtime errors from the previous attempt");
  const completed = o.events.filter((e) => e.type === "harness.completed");
  expect(completed.map((e) => e.payload)).toMatchObject([
    { attempt_id: "a01", status: "failed" },
    { attempt_id: "a02", status: "success" },
  ]);
});

it.each(["no retries", "lost reply", "started only"])(
  "Ask never replays the request after recovery made progress (%s)",
  async (scenario) => {
    const calls: Call[] = [];
    const maxRetries = scenario === "no retries" ? 0 : 2;
    const later: Script =
      scenario === "started only" ? { disconnectAfter: "start" } : { loseTurnReply: true };
    const o = await run({
      ...thread(),
      ...fallback,
      mode: "ask",
      maxRetries,
      script: async function* (ctx) {
        const first = methods(calls, "turn/start").length === 0;
        yield* scripted(calls, first ? { disconnectAfter: "progress" } : later)(ctx);
      },
    });
    expect(o.result.lifecycle).toBe("failed");
    expect(o.spawns.map((t) => t.model)).toEqual(maxRetries ? ["m1", "m1", "m1"] : ["m1", "m1"]);
    expect(methods(calls, "turn/start")).toHaveLength(maxRetries ? 2 : 1);
    expect(o.events.some((e) => e.type === "route.fallback.started")).toBe(false);
    if (maxRetries) {
      expect(o.receipts).toMatchObject([{ carrier: "packet" }]);
      assertInspectFirst(o, scenario === "started only");
    }
  },
);

it.each([
  { source: "previous", event: "thinking", early: true },
  { source: "previous", event: "tool_call", early: false },
  { source: "child", event: "thinking", early: true },
  { source: "child", event: "tool_call", early: false },
  { source: "child", event: "file_change", early: false },
  { source: "current", event: "thinking", early: false },
  { source: "child then current", event: "file_change", early: true },
])(
  "only work of the resumed turn allows another continuation after disconnect ($source $event)",
  async ({ source, event, early }) => {
    const s = thread();
    const calls: Call[] = [];
    const child = source === "child" || source === "child then current";
    const own = source === "current" || source === "child then current";
    const started = { method: "turn/started", params: { threadId: fresh, turn: { id: "next" } } };
    const warning = { method: "warning", params: { threadId: fresh, message: "Fixture warning" } };
    const agent = event !== "thinking";
    const reasoning = { type: "reasoning", id: "step", summary: ["Checking the workspace"] };
    const work = {
      method: event === "tool_call" ? "item/started" : "item/completed",
      params: {
        threadId: child ? "child-thread" : fresh,
        turnId: child ? "child-turn" : own ? "next" : "first",
        item:
          event === "tool_call"
            ? { type: "commandExecution", id: "cmd", command: "pwd" }
            : event === "file_change"
              ? { type: "fileChange", id: "edit", changes: [{ path: "child.txt" }] }
              : reasoning,
      },
    };
    const beforeTurnReply: Frame[] = early ? [work, warning, started] : [started, warning, work];
    if (source === "child then current")
      beforeTurnReply.push({
        method: "item/completed",
        params: { threadId: fresh, turnId: "next", item: reasoning },
      });
    const o = await run({
      ...s,
      ...fallback,
      mode: agent ? "agent" : "ask",
      input: agent ? { ...s.input, attempts: 2, scopePaths: ["."] } : s.input,
      maxRetries: 2,
      script: async function* (ctx) {
        if (!ctx.resume) seedSession(s.storeRoot, "a", fresh);
        if (ctx.resume !== fresh) yield* scripted(calls, { disconnectAfter: "progress" })(ctx);
        else if (methods(calls, "turn/start").length === 1)
          yield* scripted(calls, { resume: "ok", disconnectAfter: "start", beforeTurnReply })(ctx);
        else yield* scripted(calls, { resume: "ok" })(ctx);
      },
    });
    expect(o.spawns.map((t) => t.resume)).toEqual(
      own ? [old, null, fresh, fresh] : [old, null, fresh],
    );
    expect(methods(calls, "turn/start")).toHaveLength(own ? 3 : 2);
    expect(o.receipts[0]).toMatchObject({ carrier: "native" });
    expect(o.events.some((e) => e.payload["text"] === "Fixture warning")).toBe(true);
    if (child) {
      const observations = o.events.filter((e) => e.type === "harness.event").map((e) => e.payload);
      expect(observations).toContainEqual(
        expect.objectContaining({
          type: event,
          payload: expect.objectContaining({
            subagent: true,
            native_thread_id: "child-thread",
            native_turn_id: "child-turn",
          }),
        }),
      );
    }
    expect(o.result.lifecycle, o.result.summary).toBe(own ? "succeeded" : "failed");
    if (!own) assertInspectFirst(o, true);
  },
);

it.each([false, true])(
  "Ask guards the first send on the fallback model after failed starts (lost reply: %s)",
  async (loseTurnReply) => {
    const s = thread();
    mkdirSync(join(s.storeRoot, "store-b"));
    const calls: Call[] = [];
    const o = await run({
      ...s,
      ...fallback,
      mode: "ask",
      maxRetries: 2,
      script: async function* (ctx) {
        yield* scripted(calls, { refuseStart: ctx.model === "m1", loseTurnReply })(ctx);
      },
    });
    expect(o.result.lifecycle, o.result.summary).toBe(loseTurnReply ? "failed" : "succeeded");
    expect(o.spawns.filter((t) => t.model === "m2")).toHaveLength(1);
    assertPacket(calls);
    if (loseTurnReply) assertInspectFirst(o);
  },
);

it("Ask sends nothing if its fallback cannot save the recovered thread", async () => {
  const s = thread();
  mkdirSync(join(s.storeRoot, "store-b"));
  // Only the whole-thread packet needs a summary. Even that must use local evidence.
  s.input.threadContinuity.priorTurns.unshift(
    ...Array.from({ length: 8 }, (_, i) => ({
      id: `early-${i}`,
      prompt: "long".repeat(1024),
      runId: "run-one",
    })),
  );
  const calls: Call[] = [];
  const o = await run({
    ...s,
    ...fallback,
    mode: "ask",
    maxRetries: 2,
    script: async function* (ctx) {
      if (ctx.resume === old) mkdirSync(join(ctx.spec.input_file_dir!, "THREAD-a01-fb.md"));
      yield* scripted(calls, { refuseStart: ctx.model === "m1" })(ctx);
    },
  });
  expect(o.result.lifecycle).toBe("failed");
  expect(o.spawns.map((t) => t.resume)).toEqual([old, null, null]);
  expect(o.spawns.every((t) => t.model === "m1")).toBe(true);
  expect(methods(calls, "turn/start")).toEqual([]);
  expect(o.events.findLast((e) => e.type === "session.continuity")?.payload).toMatchObject({
    attempt_id: "a01-fb",
    degraded: true,
    reason: expect.stringContaining("THREAD-a01-fb.md"),
  });
  assertRecoveryFailure(o, "packet", "harness", 2);
  expect(s.input.onSessionObserved).not.toHaveBeenCalled();
  expect(s.input.onSessionRejected).not.toHaveBeenCalled();
  expect(s.input.onSessionAnswered).not.toHaveBeenCalled();
});

it.each(["ask", "agent"] as const)(
  "%s stops if the packet for the next account fails after a failed replacement launch",
  async (mode) => {
    const s = thread();
    mkdirSync(join(s.storeRoot, "store-b"));
    const calls: Call[] = [];
    const o = await run({
      ...s,
      ...fallback,
      mode,
      input: mode === "agent" ? { ...s.input, attempts: 2, scopePaths: ["."] } : s.input,
      script: async function* (ctx) {
        if (ctx.profile === "a" && !ctx.resume) {
          const packet = join(ctx.spec.input_file_dir!, "THREAD.md");
          renameSync(packet, `${packet}.saved`);
          mkdirSync(packet);
        }
        yield* scripted(calls, { refuseStart: ctx.profile === "a" })(ctx);
      },
    });
    expect(o.result.lifecycle).toBe("failed");
    expect(o.spawns.map((t) => t.resume)).toEqual([old, null]);
    expect(methods(calls, "turn/start")).toEqual([]);
    assertRecoveryFailure(o, "packet", mode === "agent" ? "convergence" : "harness");
    expect(s.input.onSessionRejected).not.toHaveBeenCalled();
    expect(s.input.onSessionAnswered).not.toHaveBeenCalled();
  },
);

it.each(["Stop", "credential change"])("honors %s during packet publication", async (what) => {
  const s = thread();
  const calls: Call[] = [];
  const stop = new AbortController();
  let generation = 0;
  s.input.onContinuityResolved.mockImplementation((_turnId, record) => {
    if (record.packetTurns !== 2) return;
    if (what === "Stop") stop.abort();
    else generation++;
  });
  const outcome = await run({
    ...s,
    mode: "ask",
    deps: {
      preProgressRefusals: {
        live: () => [],
        generation: () => generation,
        record: vi.fn(),
        clear: vi.fn(),
      },
    },
    input: { ...s.input, signal: stop.signal },
    script: scripted(calls),
  });
  expect(outcome.result.lifecycle).toBe(what === "Stop" ? "cancelled" : "failed");
  expect(outcome.spawns.map((t) => t.resume)).toEqual([old]);
  expect(methods(calls, "turn/start")).toHaveLength(0);
  expect(s.input.onSessionObserved).not.toHaveBeenCalled();
  expect(s.input.onSessionRejected).not.toHaveBeenCalled();
});

it("keeps the binding if the selected account has even an archived part", async () => {
  const s = thread();
  const calls: Call[] = [];
  const archive = join(s.storeRoot, "store-a", "archived_sessions");
  mkdirSync(archive);
  writeFileSync(join(archive, `rollout-old-${old}.jsonl.zst`), "");
  const o = await run({ ...s, mode: "ask", pinned: "a", script: scripted(calls) });
  expect(o.result.lifecycle).toBe("failed");
  expect(o.spawns.map((t) => t.resume)).toEqual([old]);
  expect(methods(calls, "turn/start")).toHaveLength(0);
  expect(s.input.onSessionRejected).not.toHaveBeenCalled();
});

it("rechecks the window for the fresh launch after a refused optional read", async () => {
  const calls: Call[] = [];
  const outcome = await run({
    ...thread(),
    mode: "ask",
    pinned: "a",
    script: scripted(calls, { threadRead: refused }),
  });
  expect(outcome.result.lifecycle).toBe("succeeded");
  expect(calls.slice(0, 5).map((c) => c.method)).toEqual([
    "initialize",
    "initialized",
    "config/read",
    "thread/read",
    "thread/resume",
  ]);
  expect(methods(calls, "thread/resume")[0]?.params["config"]).not.toHaveProperty(
    "model_context_window",
  );
  expect(methods(calls, "thread/start")[0]?.params["config"]).toMatchObject({
    model_context_window: 256000,
  });
  assertPacket(calls);
});

it("requires exact reasoning confirmation again after recovery", async () => {
  const s = thread();
  const calls: Call[] = [];
  const outcome = await run({
    ...s,
    mode: "ask",
    input: { ...s.input, strictModel: true, reasoningMode: "persistent", effort: undefined },
    script: scripted(calls, { badEcho: true }),
  });
  expect(outcome.result.lifecycle).toBe("failed");
  expect(outcome.spawns.map((t) => t.resume)).toEqual([old, null]);
  expect(methods(calls, "turn/start")).toHaveLength(0);
  expect(s.input.onSessionRejected).not.toHaveBeenCalled();
});

async function probe(script: Script, managed = true) {
  const home = tempStoreRoot();
  const calls: Call[] = [];
  const spec = HarnessRunSpec.parse({
    session_id: "probe",
    intent: "explain",
    model_hint: "m1",
    prompt: "CURRENT",
    access: "readonly",
    cwd: home,
    resume_session_id: old,
    ...(script.streamOnly ? { evidence_policy: "stream_only" } : {}),
  });
  if (script.stop) spec.extra["abortSignal"] = script.stop.signal;
  const events: HarnessEvent[] = [];
  for await (const event of server(spec, home, calls, script, managed))
    events.push(HarnessEvent.parse(event));
  return {
    calls,
    events,
    missing: events.some((event) => event.payload?.["code"] === RESUME_SESSION_MISSING),
  };
}

it("leaves healthy resumes packet-free without inspecting the store", async () => {
  const check = vi.spyOn(rollout, "missingCodexRollout");
  try {
    const seen = await probe({ resume: "ok" });
    expect(prompt(seen.calls)).toBe("CURRENT");
    expect(methods(seen.calls, "thread/resume")).toHaveLength(1);
    expect(methods(seen.calls, "thread/start")).toHaveLength(0);
    expect(check).not.toHaveBeenCalled();
  } finally {
    check.mockRestore();
  }
});

it.each([
  { resume: "disconnect" },
  { resume: "ok", refuseTurn: true },
  { resume: { error: { ...refused.error, code: -32601 } } },
  { resume: { error: { ...refused.error, code: -32603 } } },
  { resume: { error: { ...refused.error, data: { code: "auth_failed" } } } },
  { resume: { error: { ...refused.error, data: { code: "usage_limit_exceeded" } } } },
  { resume: { error: { ...refused.error, data: { code: "policy_denied" } } } },
  { resume: { error: { message: "thread not found" } } },
  { resume: { ...refused, result: {} } },
  { conflict: { method: "turn/started", params: { threadId: old } } },
  { conflict: { method: "error", params: { willRetry: false } } },
  { wrongId: true },
  { duplicate: true },
  { truncated: true },
  { noExit: true },
  { cleanup: { survivors: [42], unresolved: [] } },
  { cleanup: { ...windows, survivors: [43] } },
  { cleanup: { survivors: [], unresolved: [] } },
  {
    cleanup: {
      survivors: [],
      unresolved: [...windows.unresolved, { pgid: 43, reason: "unknown" }],
    },
  },
  { cleanup: windows, noExit: true },
  { cleanup: windows, truncated: true },
  { cleanup: windows, resume: "ok", refuseTurn: true },
  { cleanup: windows, threadRead: { result: { thread: { id: old } } } },
  { cleanup: windows, conflict: { method: "turn/started", params: { threadId: old } } },
  { cleanup: windows, stop: new AbortController() },
  { configRead: { error: { ...unsupported.error, data: { code: "auth_failed" } } } },
  { configRead: { ...unsupported, result: {} } },
  { streamOnly: true },
  { threadRead: { result: { thread: { id: old, modelProvider: "openai" } } } },
  { threadRead: { result: "bad shape" } },
  { threadRead: { error: { code: -32601, message: "Fixture method unavailable" } } },
  { threadRead: { error: { ...refused.error, data: { code: "auth_failed" } } } },
  { stop: new AbortController() },
] satisfies Script[])("cannot infer a missing session from %j", async (script) => {
  const seen = await probe(script);
  expect(seen.missing).toBe(false);
  expect(methods(seen.calls, "turn/start")).toHaveLength(script.resume === "ok" ? 1 : 0);
  if ("cleanup" in script) {
    expect(seen.events.at(-1)?.payload).toMatchObject({
      code: "codex_control_loss",
      termination_unconfirmed: script.cleanup,
    });
  }
});

it.each([undefined, { error: { code: -32601, message: "late refusal" } }])(
  "keeps an unanswered or late conflicting thread/read separate from the resume (%j)",
  async (threadRead) => {
    const clock = vi.spyOn(deadlines, "readingDeadline").mockImplementation((_ms, expire) => {
      const tick = setImmediate(expire);
      return () => clearImmediate(tick);
    });
    try {
      const seen = await probe({ lateRead: true, threadRead });
      expect(methods(seen.calls, "thread/resume")).toHaveLength(1);
      expect(seen.events.at(-1)?.native_context_window_default_reason).toBe("session_late");
      expect(seen.missing).toBe(false);
    } finally {
      clock.mockRestore();
    }
  },
);

it("requires the managed store and a correlated request refusal", async () => {
  expect((await probe({}, false)).missing).toBe(false);
  expect((await probe({})).missing).toBe(true);
  const error = { code: -32602, message: "No wording is required" };
  expect((await probe({ resume: { error } })).missing).toBe(true);
});

it("a missing optional config method does not contradict two independent proofs", async () => {
  const calls: Call[] = [];
  const o = await run({
    ...thread(),
    mode: "ask",
    script: scripted(calls, { configRead: unsupported }),
  });
  expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
  expect(methods(calls, "thread/read").every((c) => c.params["threadId"] !== old)).toBe(true);
  expect(o.spawns.map((s) => [s.profile, s.resume])).toEqual([
    ["a", old],
    ["a", null],
  ]);
  assertPacket(calls);
});

it.each(["ask", "plan", "agent", "convergence"] as const)(
  "Windows proof limitation after %s refusal keeps the warning and waits for the next turn",
  async (strategy) => {
    const mode = strategy === "convergence" ? "agent" : strategy;
    const s = thread();
    const saved = persistRejection(s);
    const calls: Call[] = [];
    const o = await run({
      ...s,
      mode,
      harnessSettings: { fallback_model: "m2" },
      models: async () =>
        ["m1", "m2"].map((id) => ({ id, label: null, context_window: null, routes: null })),
      input: {
        ...s.input,
        ...(strategy === "convergence" ? { attempts: 2 } : {}),
        ...(mode === "plan"
          ? { strictModel: true, reasoningMode: "persistent", effort: undefined }
          : {}),
      },
      script: scripted(calls, { cleanup: windows, threadRead: refused }),
    });
    expect(o.result.lifecycle).toBe("failed");
    expect(o.spawns.map((t) => t.resume)).toEqual([old]);
    expect(methods(calls, "turn/start")).toHaveLength(0);
    expect(s.input.onSessionRejected.mock.calls).toEqual([["codex", "a", old]]);
    expect(s.input.onSessionObserved).not.toHaveBeenCalled();
    const events = o.events.filter((e) => e.type === "harness.event").map((e) => e.payload);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "completed",
        payload: expect.objectContaining({
          code: RESUME_SESSION_MISSING,
          termination_unconfirmed: windows,
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "status",
        text: expect.stringContaining("Windows could not confirm"),
      }),
    );
    assertRecoveryFailure(o, "windows", strategy === "convergence" ? "convergence" : "harness");
    const next = await run({
      ...s,
      mode: "ask",
      input: { ...s.input, resumeSessions: Object.fromEntries(saved) },
      script: scripted(calls, { cleanup: windows }),
    });
    expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
    expect(next.spawns.map((t) => t.resume)).toEqual([null]);
    assertPacket(calls);
  },
);

it("keeps Windows custody uncertainty when the archive still holds the session", async () => {
  const s = thread();
  const archive = join(s.storeRoot, "store-a", "archived_sessions");
  mkdirSync(archive);
  writeFileSync(join(archive, `${old}.jsonl`), "");
  const calls: Call[] = [];
  const o = await run({
    ...s,
    pinned: "a",
    mode: "ask",
    script: scripted(calls, { cleanup: windows }),
  });
  expect(o.result.lifecycle).toBe("failed");
  expect(s.input.onSessionRejected).not.toHaveBeenCalled();
  expect(methods(calls, "turn/start")).toHaveLength(0);
});

it("Auto without a named account does not re-elect a source for the same turn", async () => {
  const s = thread();
  const calls: Call[] = [];
  const home = tempStoreRoot();
  const o = await run({
    ...s,
    mode: "ask",
    profiles: [],
    input: {
      ...s.input,
      authPreference: "auto",
      resumeSessions: { codex: { sessionId: old, profileId: null } },
      threadContinuity: { ...s.input.threadContinuity, profileId: null, laneCheckpoints: [] },
    },
    script: async function* ({ spec, emit }) {
      for await (const event of server(spec, home, calls, {})) yield emit(event);
    },
  });
  expect(o.result.lifecycle).toBe("failed");
  assertRecoveryFailure(o, "deferred");
  expect(o.spawns.map((t) => t.resume)).toEqual([old]);
  expect(s.input.onSessionRejected.mock.calls).toEqual([["codex", null, old]]);
  expect(methods(calls, "turn/start")).toHaveLength(0);
});

it.each(["refuseStart", "quota"] as const)(
  "uses the fresh try's own failure for normal failover (%s)",
  async (cause) => {
    const s = thread();
    mkdirSync(join(s.storeRoot, "store-b"));
    const calls: Call[] = [];
    const o = await run({
      ...s,
      mode: "ask",
      script: async function* (ctx) {
        yield* scripted(calls, { [cause]: ctx.profile === "a" })(ctx);
      },
    });
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    expect(o.spawns.map((t) => [t.profile, t.resume])).toEqual([
      ["a", old],
      ["a", null],
      ["b", null],
    ]);
    expect(o.rotated.map((r) => r["reason"])).toEqual([
      cause === "quota" ? "vendor_limit_rejected" : "structural_pre_progress_failure",
    ]);
    expect(methods(calls, "turn/start")).toHaveLength(cause === "quota" ? 2 : 1);
    expect(s.input.onSessionRejected).not.toHaveBeenCalled();
  },
);

it("discards the entire old resume proof before the next physical try", () => {
  const telemetry = createAttemptTelemetry("auto", false);
  observeAttemptTelemetry(telemetry, {
    type: "completed",
    session_id: "first",
    ts: new Date().toISOString(),
    credential_route: "vendor_native",
    credential_profile_id: "a",
    payload: { code: RESUME_SESSION_MISSING, native_session_id: old },
  });
  expect(telemetry.missingResume).toMatchObject({ tryId: "first", sessionId: old });
  const next = HarnessRunSpec.parse({
    session_id: "first",
    intent: "explain",
    prompt: "fresh",
    cwd: tempStoreRoot(),
  });
  beginNativeRetry(telemetry, next);
  expect(telemetry.missingResume).toBeUndefined();
  expect(telemetry.recoverySend).toBeUndefined();
  const observe = next.extra["observeRecoverySend"];
  expect(observe).toBeTypeOf("function");
  if (typeof observe === "function") observe();
  const edit = { type: "file_change", session_id: "first", ts: new Date().toISOString() } as const;
  observeAttemptTelemetry(telemetry, { ...edit, payload: { subagent: true } });
  expect(telemetry.outputMarkers).toMatchObject({ sawAgentProgress: true, fileChanges: 1 });
  expect(telemetry.recoverySend).toEqual({ sawRootProgress: false });
  observeAttemptTelemetry(telemetry, edit);
  expect(telemetry.recoverySend).toEqual({ sawRootProgress: true });
  beginNativeRetry(telemetry, next);
  expect(telemetry.recoverySend).toBeUndefined();
  expect(next.extra).not.toHaveProperty("observeRecoverySend");
});
