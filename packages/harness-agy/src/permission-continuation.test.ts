/** The bounded continuation of a turn agy ended on a refused approval (#818),
 * with the actual parser and native completion per process. Each vendor
 * process replays a RECORDED agy 1.5.25 fixture (fixtures/manifest.yaml);
 * only the process launch is replaced. */
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  CONTINUITY_IDENTITY_MISMATCH_CODE,
  confirmedNativeModel,
  defineHarnessProgram,
  observeCredentialExecution,
  runCliHarness,
  type CredentialExecutionObserverFactory,
} from "@claudexor/core";
import type { HarnessEvent } from "@claudexor/schema";
import { HarnessEvent as EventSchema, HarnessRunSpec } from "@claudexor/schema";
import {
  AGY_MAX_PERMISSION_CONTINUATIONS,
  agyPermissionContinuationNote,
  runAgyWithPermissionContinuation,
  type AgyContinuationOptions,
  type AgyProcessLaunch,
} from "./permission-continuation.js";

const frames = (name: string): Record<string, unknown>[] =>
  readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const AFTER_TEXT = "workspace-write-denied-after-text.jsonl";
const NO_TEXT = "workspace-write-denied-no-text.jsonl";
const CONTINUED = "workspace-write-denial-continued.jsonl";
const SURVIVED = "readonly-deny-continue-1-5-25.jsonl";
const CONVERSATION = "00000000-0000-4000-8000-000000000001";
const JETSKI =
  'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.';

/** Re-labels a recording's conversation, so any fixture can stand for a turn of one conversation. */
const inConversation = (recorded: Record<string, unknown>[], id: string) =>
  JSON.parse(
    JSON.stringify(recorded).replace(/"conversation_id":"[^"]+"/g, `"conversation_id":"${id}"`),
  ) as Record<string, unknown>[];

const specOf = (session_id: string, extra: Record<string, unknown> = {}) =>
  HarnessRunSpec.parse({
    session_id,
    intent: "implement",
    cwd: "/workspace/demo",
    prompt: "Do the task.",
    access: "workspace_write",
    extra,
  });

type Turn = { frames: Record<string, unknown>[]; stderr?: string; during?: () => void };

function harness(turns: Turn[], extra: Partial<AgyContinuationOptions> = {}) {
  const launched: AgyProcessLaunch[] = [];
  const spec = extra.spec ?? specOf("ses-continuation");
  const options: AgyContinuationOptions = {
    args: [
      "--settings",
      "/tmp/session-settings.json",
      "--output-format",
      "stream-json",
      "--mode",
      "accept-edits",
    ],
    input: "first input",
    ...extra,
    spec,
    launch: (vendor) => {
      launched.push(vendor);
      const turn = turns[launched.length - 1];
      return (async function* () {
        if (!turn) throw new Error("no more recorded turns");
        for (const frame of turn.frames) {
          if (turn.stderr && frame["event"] === "result") vendor.observeStderr(turn.stderr);
          yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
        }
        turn.during?.();
        yield {
          type: "completed" as const,
          session_id: vendor.spec.session_id,
          ts: new Date().toISOString(),
          ...(vendor.spec.extra["abortSignal"] &&
          (vendor.spec.extra["abortSignal"] as AbortSignal).aborted
            ? { aborted: true }
            : {}),
          payload: { exit_code: 0, ...(turn.stderr ? { stderr_tail: turn.stderr } : {}) },
        };
      })();
    },
  };
  return {
    launched,
    /** `consume` stands for the consumer's own wait on an event (its journal write);
     * `observer` observes the execution as the engine does (credential binding). */
    async collect(
      consume?: (event: HarnessEvent) => Promise<void> | void,
      observer?: CredentialExecutionObserverFactory,
    ): Promise<HarnessEvent[]> {
      const out: HarnessEvent[] = [];
      const stream = runAgyWithPermissionContinuation(options);
      for await (const event of observer
        ? observeCredentialExecution("agy", options.spec, stream, observer)
        : stream) {
        out.push(EventSchema.parse(event));
        await consume?.(out.at(-1)!);
      }
      return out;
    },
  };
}

const ofType = (events: HarnessEvent[], type: HarnessEvent["type"]) =>
  events.filter((event) => event.type === type);
const codes = (events: HarnessEvent[]) =>
  events.map((event) => event.payload?.["code"]).filter(Boolean);

describe("agy permission continuation (#818)", () => {
  it("continues a cut turn in the same conversation and returns the continued turn's final", async () => {
    const run = harness([{ frames: frames(AFTER_TEXT) }, { frames: frames(CONTINUED) }]);
    const out = await run.collect();
    expect(run.launched).toHaveLength(2);
    // Same settings and arguments; only the conversation and the input differ.
    const [first, second] = run.launched;
    expect(second!.args).toEqual([...first!.args, "--conversation", CONVERSATION]);
    expect(second!.args).toContain("--settings");
    expect(second!.input).toBe(agyPermissionContinuationNote(1, ["command"]));
    expect(second!.input).toContain("work_report");
    // Externally one try: one started, one completed, one final, no refusal flag.
    expect(ofType(out, "started")).toHaveLength(1);
    expect(ofType(out, "completed")).toHaveLength(1);
    expect(out.at(-1)!.type).toBe("completed");
    expect(out.some((event) => event.permission_denial)).toBe(false);
    expect(ofType(out, "error")).toEqual([]);
    const continued = out.find(
      (event) => event.payload?.["code"] === "agy_permission_denial_continued",
    );
    expect(continued).toMatchObject({
      type: "status",
      payload: { denied_actions: ["command"], continuation: 1 },
    });
    expect(codes(out)).toContain("native_turn_started");
    expect(out.find((event) => event.payload?.["code"] === "native_turn_started")).toMatchObject({
      type: "status",
      payload: {
        code: "native_turn_started",
        turn: 2,
        continuation: 1,
        native_session_id: CONVERSATION,
        reason: "agy_permission_continuation",
      },
    });
    const finals = out.filter((event) => event.type === "message" && event.final === true);
    expect(finals).toHaveLength(1);
    expect(finals[0]!.text).toContain("DONE.");
    expect(finals[0]!.payload).toMatchObject({ refused_actions: ["command"] });
    expect(codes(out)).toContain("agy_permission_refused_actions");
    // The cut turn's partial response is retained, never a final.
    expect(out.filter((event) => event.payload?.["non_success_result"] === true)).toHaveLength(1);
    // agy's usage is cumulative per conversation (recorded): the continuation adds its own share only.
    expect(ofType(out, "usage").map((event) => event.usage?.input_tokens)).toEqual([7530, 1228]);
  });

  it("a cut turn without text, with the stderr diagnostic too, still yields ONE refusal when it cannot continue", async () => {
    const run = harness([{ frames: frames(NO_TEXT), stderr: JETSKI }], {
      spec: specOf("ses-single", { singleNativeDispatch: true }),
    });
    const out = await run.collect();
    expect(run.launched).toHaveLength(1);
    const refusals = out.filter((event) => event.permission_denial);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({
      type: "error",
      permission_denial: { permission: "command", source: "agy_result_denied_actions" },
      payload: {
        code: "permission_denied",
        continuations: 0,
        continuation_stopped: "single_native_dispatch",
      },
    });
    expect(ofType(out, "completed")).toHaveLength(1);
  });

  it("a deny rule the model survived is a plain success: no continuation", async () => {
    const run = harness([{ frames: frames(SURVIVED) }]);
    const out = await run.collect();
    expect(run.launched).toHaveLength(1);
    expect(out.some((event) => event.permission_denial)).toBe(false);
    expect(out.filter((event) => event.type === "message" && event.final === true)).toHaveLength(1);
  });

  it(`ends in one resumable typed refusal after ${AGY_MAX_PERMISSION_CONTINUATIONS} continuations`, async () => {
    const cut = { frames: frames(AFTER_TEXT) };
    const run = harness([cut, cut, cut]);
    const out = await run.collect();
    expect(run.launched).toHaveLength(AGY_MAX_PERMISSION_CONTINUATIONS + 1);
    expect(run.launched[2]!.input).toBe(agyPermissionContinuationNote(2, ["command"]));
    const refusals = out.filter((event) => event.permission_denial);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({
      type: "error",
      payload: { continuations: 2, continuation_stopped: "exhausted" },
    });
    expect(refusals[0]!.error).toContain("after 2 continuation(s)");
    expect(codes(out).filter((code) => code === "agy_permission_denial_continued")).toHaveLength(2);
    expect(ofType(out, "started")).toHaveLength(1);
    expect(ofType(out, "completed")).toHaveLength(1);
    expect(out.some((event) => event.type === "message" && event.final === true)).toBe(false);
    // The partial text of every cut turn stays retained.
    expect(out.filter((event) => event.payload?.["non_success_result"] === true)).toHaveLength(3);
  });

  it("stops early on the same refusal with no progress in between", async () => {
    const quiet = { frames: inConversation(frames(NO_TEXT), CONVERSATION) };
    const run = harness([quiet, quiet, quiet]);
    const out = await run.collect();
    expect(run.launched).toHaveLength(2);
    expect(out.find((event) => event.permission_denial)?.payload).toMatchObject({
      continuations: 1,
      continuation_stopped: "repeated_without_progress",
    });
  });

  it("stops with the saved work when the continuation is another conversation", async () => {
    const run = harness([
      { frames: frames(AFTER_TEXT) },
      { frames: inConversation(frames(CONTINUED), "another-conversation") },
    ]);
    const out = await run.collect();
    expect(run.launched).toHaveLength(2);
    expect(codes(out)).toContain("agy_permission_continuation_mismatch");
    expect(out.filter((event) => event.permission_denial)).toHaveLength(1);
    expect(ofType(out, "completed")).toHaveLength(1);
    expect(ofType(out, "completed")[0]!.aborted).toBeUndefined();
    expect(out.some((event) => event.type === "message" && event.final === true)).toBe(false);
  });

  it("never starts a continuation after Stop or adapter.cancel between processes", async () => {
    for (const how of ["stop", "cancel"] as const) {
      const stop = new AbortController();
      const cancel = new AbortController();
      const run = harness(
        [
          { frames: frames(AFTER_TEXT), during: () => (how === "stop" ? stop : cancel).abort() },
          { frames: frames(CONTINUED) },
        ],
        {
          cancelled: cancel.signal,
          spec: specOf(`ses-${how}`, { abortSignal: stop.signal }),
        },
      );
      const out = await run.collect();
      expect(run.launched).toHaveLength(1);
      expect(out.find((event) => event.permission_denial)?.payload).toMatchObject({
        continuation_stopped: "stopped",
      });
      expect(ofType(out, "completed")).toHaveLength(1);
    }
  });

  it("does not continue without the conversation id or after the program changed", async () => {
    const anonymous = frames(AFTER_TEXT).map((frame) =>
      frame["event"] === "init" ? { ...frame, conversation_id: undefined } : frame,
    );
    const run = harness([{ frames: anonymous }, { frames: frames(CONTINUED) }]);
    const out = await run.collect();
    expect(run.launched).toHaveLength(1);
    expect(out.find((event) => event.permission_denial)?.payload).toMatchObject({
      continuation_stopped: "no_conversation",
    });

    const changed = harness([{ frames: frames(AFTER_TEXT) }, { frames: frames(CONTINUED) }], {
      confirmProgram: async function* () {
        yield {
          type: "error",
          session_id: "ses-continuation",
          ts: new Date().toISOString(),
          error: "agy changed",
        };
        yield { type: "completed", session_id: "ses-continuation", ts: new Date().toISOString() };
        return false;
      },
    });
    const refused = await changed.collect();
    expect(changed.launched).toHaveLength(1);
    // The program is confirmed at the launch boundary, after the notice.
    expect(codes(refused)).toContain("agy_permission_denial_continued");
    expect(refused.filter((event) => event.permission_denial)).toHaveLength(1);
    expect(refused.find((event) => event.permission_denial)?.payload).toMatchObject({
      continuations: 0,
      continuation_stopped: "program_changed",
    });
    expect(refused.some((event) => event.error === "agy changed")).toBe(true);
    expect(ofType(refused, "completed")).toHaveLength(1);
  });

  it("preserves both the earlier refused action and a later survived denial on the final turn", async () => {
    const survivedMcpTurn = [
      { event: "init", conversation_id: CONVERSATION, init: { model: "claude-sonnet-5-5-high" } },
      {
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "ERROR",
          step_type: "tool",
          tool_info: { name: "mcp_call", parameters: {} },
        },
      },
      {
        event: "step_update",
        step_update: { step_type: "agent_response", text_delta: "Continued after mcp denial." },
      },
      {
        event: "result",
        result: {
          status: "SUCCESS",
          response: "DONE without command or mcp.",
          denied_actions: [{ action: "mcp", display_name: "MCP" }],
          usage: { input_tokens: 8000, output_tokens: 100 },
        },
      },
    ];
    const run = harness([{ frames: frames(AFTER_TEXT) }, { frames: survivedMcpTurn }]);
    const out = await run.collect();
    const final = out.find((event) => event.type === "message" && event.final === true);
    expect(final?.payload).toMatchObject({ refused_actions: ["command", "mcp"] });
  });

  it("review path: the cut turn's text is keyed and abandoned; an echoed final completes its key while a differing final stays unkeyed", async () => {
    const run = harness([{ frames: frames(AFTER_TEXT) }, { frames: frames(CONTINUED) }], {
      speechKeys: true,
    });
    const out = await run.collect();
    const cutKey = "agy-turn-ses-continuation-0";
    const cutText = out.filter(
      (event) => event.speech?.key === cutKey && event.speech.op === "fragment",
    );
    // Every streamed frame of the cut turn and its retained buffered response share the key.
    expect(cutText.length).toBeGreaterThan(1);
    expect(cutText.at(-1)!.payload).toMatchObject({ non_success_result: true, buffered: true });
    expect(out.find((event) => event.speech?.op === "abandoned")).toMatchObject({
      type: "status",
      speech: { key: cutKey, op: "abandoned" },
    });
    expect(
      out.filter((event) => event.speech?.key === "agy-turn-ses-continuation-1").length,
    ).toBeGreaterThan(0);
    // The continued turn's final echoes its streamed frames verbatim, proving the speech link.
    expect(out.find((event) => event.type === "message" && event.final === true)?.speech).toEqual({
      key: "agy-turn-ses-continuation-1",
      op: "complete",
    });

    // A final whose text differs from its streamed fragments stays unkeyed.
    const differingFrames = frames(CONTINUED).map((frame) =>
      frame["event"] === "result"
        ? {
            ...frame,
            result: {
              ...(frame["result"] as Record<string, unknown>),
              response: "DIFFERENT FINAL.",
            },
          }
        : frame,
    );
    const differing = await harness([{ frames: frames(AFTER_TEXT) }, { frames: differingFrames }], {
      speechKeys: true,
    }).collect();
    expect(
      differing.find((event) => event.type === "message" && event.final === true)?.speech,
    ).toBeUndefined();
  });

  it("never launches a continuation when Stop or adapter.cancel fires on the continuation notice yield", async () => {
    for (const how of ["stop", "cancel"] as const) {
      const stop = new AbortController();
      const cancel = new AbortController();
      const launched: AgyProcessLaunch[] = [];
      const out: HarnessEvent[] = [];
      const stream = runAgyWithPermissionContinuation({
        spec: specOf(`ses-notice-${how}`, { abortSignal: stop.signal }),
        args: ["--output-format", "stream-json"],
        input: "first input",
        cancelled: cancel.signal,
        launch: (vendor) => {
          launched.push(vendor);
          return (async function* () {
            for (const frame of frames(AFTER_TEXT))
              yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
            yield {
              type: "completed" as const,
              session_id: vendor.spec.session_id,
              ts: new Date().toISOString(),
              payload: { exit_code: 0 },
            };
          })();
        },
      });
      for await (const raw of stream) {
        const event = EventSchema.parse(raw);
        out.push(event);
        if (event.payload?.["code"] === "agy_permission_denial_continued") {
          (how === "stop" ? stop : cancel).abort();
        }
      }
      expect(launched).toHaveLength(1);
      expect(out.find((event) => event.permission_denial)?.payload).toMatchObject({
        continuations: 0,
        continuation_stopped: "stopped",
      });
      expect(ofType(out, "completed")).toHaveLength(1);
      expect(ofType(out, "completed")[0]!.aborted).toBe(true);
    }
  });

  it("preserves the saved permission_denial and spawn_failed diagnostic when continuation spawn fails", async () => {
    const launched: AgyProcessLaunch[] = [];
    const out: HarnessEvent[] = [];
    for await (const raw of runAgyWithPermissionContinuation({
      spec: specOf("ses-spawn-fail"),
      args: ["--output-format", "stream-json"],
      input: "first input",
      launch: (vendor) => {
        launched.push(vendor);
        return (async function* () {
          if (launched.length === 1) {
            for (const frame of frames(AFTER_TEXT))
              yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
            yield {
              type: "completed" as const,
              session_id: vendor.spec.session_id,
              ts: new Date().toISOString(),
              payload: { exit_code: 0 },
            };
            return;
          }
          yield {
            type: "error" as const,
            session_id: vendor.spec.session_id,
            ts: new Date().toISOString(),
            error: "agy failed to start: spawn agy ENOENT",
          };
          yield {
            type: "completed" as const,
            session_id: vendor.spec.session_id,
            ts: new Date().toISOString(),
            payload: { spawn_failed: true },
          };
        })();
      },
    })) {
      out.push(EventSchema.parse(raw));
    }
    expect(launched).toHaveLength(2);
    expect(out.some((event) => event.error?.includes("ENOENT"))).toBe(true);
    expect(out.find((event) => event.permission_denial)?.payload).toMatchObject({
      continuations: 0,
      continuation_stopped: "spawn_failed",
    });
    expect(ofType(out, "completed")).toHaveLength(1);
    expect(ofType(out, "completed")[0]!.payload).toMatchObject({ spawn_failed: true });
  });

  it("does not misclassify a survived mcp refusal followed by an unrelated read_file directory ERROR", async () => {
    const turn = [
      { event: "init", conversation_id: CONVERSATION, init: { model: "claude-sonnet-5-5-high" } },
      {
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "mcp_call",
          tool_info: { name: "mcp_call", parameters: {} },
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "ERROR",
          step_type: "tool",
          tool_name: "mcp_call",
          tool_info: {
            name: "mcp_call",
            parameters: {},
            error: { type: "TOOL_ERROR", message: "denied" },
          },
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: "Trying files instead.",
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 3,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { Path: "/workspace/demo" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 3,
          state: "ERROR",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: {
            name: "read_file",
            parameters: { Path: "/workspace/demo" },
            error: { type: "TOOL_ERROR", message: "path is a directory, not a file" },
          },
        },
      },
      {
        event: "result",
        result: {
          conversation_id: CONVERSATION,
          status: "SUCCESS",
          response: "Trying files instead. Finished.",
          denied_actions: [{ action: "mcp", display_name: "MCP" }],
          usage: { input_tokens: 1000, output_tokens: 100 },
        },
      },
    ];
    const run = harness([{ frames: turn }]);
    const out = await run.collect();
    expect(run.launched).toHaveLength(1);
    expect(out.some((event) => event.permission_denial)).toBe(false);
    expect(codes(out)).toContain("agy_permission_refused_actions");
    expect(out.find((event) => event.type === "message" && event.final === true)).toMatchObject({
      text: "Trying files instead. Finished.",
      payload: { refused_actions: ["mcp"] },
    });
  });

  it("rejects an unconfirmed continuation omitting init and keeps a requested resume_session_id fixed", async () => {
    const noInit = frames(CONTINUED).filter((frame) => frame["event"] !== "init");
    const runNoInit = harness([{ frames: frames(AFTER_TEXT) }, { frames: noInit }]);
    const outNoInit = await runNoInit.collect();
    expect(runNoInit.launched).toHaveLength(2);
    expect(codes(outNoInit)).toContain("agy_permission_continuation_unconfirmed");
    expect(outNoInit.some((event) => event.type === "message" && event.final === true)).toBe(false);
    expect(outNoInit.find((event) => event.permission_denial)?.payload).toMatchObject({
      continuations: 0,
      continuation_stopped: "unconfirmed_conversation",
    });

    const resumedSpec = HarnessRunSpec.parse({
      session_id: "ses-resumed",
      intent: "implement",
      cwd: "/workspace/demo",
      prompt: "Continue.",
      access: "workspace_write",
      resume_session_id: "requested-conversation",
    });
    // Turn 0 explicit resume reporting a foreign conversation rejects immediately (no foreign final, no continuation).
    const mismatchedInitial = harness(
      [{ frames: frames(CONTINUED) }, { frames: frames(CONTINUED) }],
      {
        spec: resumedSpec,
        args: ["--output-format", "stream-json", "--conversation", "requested-conversation"],
      },
    );
    const outResumed = await mismatchedInitial.collect();
    expect(mismatchedInitial.launched).toHaveLength(1);
    expect(outResumed.some((event) => event.type === "message" && event.final === true)).toBe(
      false,
    );
    expect(outResumed.some((event) => event.type === "started")).toBe(false);
    expect(outResumed.find((event) => event.type === "error")?.payload).toMatchObject({
      code: CONTINUITY_IDENTITY_MISMATCH_CODE,
      requested_session_id: "requested-conversation",
      native_session_id: CONVERSATION,
    });
    expect(outResumed.at(-1)?.aborted).toBeUndefined();
  });

  it("rejects conflicting conversation ids on fresh Turn 0 and prevents late init from overriding premature continuation output", async () => {
    // 1. Fresh Turn 0: init reports A, cut result reports B -> rejects conflict, never continues into A or B.
    const conflictingFresh = frames(AFTER_TEXT).map((frame) =>
      frame["event"] === "result" ? { ...frame, conversation_id: "other-conv" } : frame,
    );
    const runFreshConflict = harness(
      [{ frames: conflictingFresh }, { frames: frames(CONTINUED) }],
      { speechKeys: true },
    );
    const outFreshConflict = await runFreshConflict.collect();
    expect(runFreshConflict.launched).toHaveLength(1);
    expect(outFreshConflict.some((event) => event.type === "message" && event.final === true)).toBe(
      false,
    );
    expect(outFreshConflict.some((event) => event.permission_denial)).toBe(false);
    expect(outFreshConflict.find((event) => event.type === "error")?.payload).toMatchObject({
      code: "agy_conversation_id_conflict",
      earlier_session_id: CONVERSATION,
      native_session_id: "other-conv",
    });
    expect(outFreshConflict.find((event) => event.speech?.op === "abandoned")).toBeTruthy();

    // 2. Continuation emits vendor output BEFORE a matching late init -> irreversible rejection (no final accepted).
    const lateInitContinuation: Record<string, unknown>[] = [
      {
        event: "step_update",
        step_update: { step_type: "agent_response", text_delta: "premature output" },
      },
      { event: "init", conversation_id: CONVERSATION, init: { model: "claude-sonnet-5-5-high" } },
      {
        event: "result",
        conversation_id: CONVERSATION,
        result: { status: "SUCCESS", response: "must not be accepted" },
      },
    ];
    const runLateInit = harness([{ frames: frames(AFTER_TEXT) }, { frames: lateInitContinuation }]);
    const outLateInit = await runLateInit.collect();
    expect(runLateInit.launched).toHaveLength(2);
    expect(outLateInit.some((event) => event.type === "message" && event.final === true)).toBe(
      false,
    );
    expect(codes(outLateInit)).toContain("agy_permission_continuation_unconfirmed");
    expect(codes(outLateInit)).not.toContain("native_turn_started");
    expect(outLateInit.find((event) => event.permission_denial)?.payload).toMatchObject({
      continuations: 0,
      continuation_stopped: "unconfirmed_conversation",
    });

    // 3. Explicit resume with matching init still succeeds normally.
    const matchingResume = HarnessRunSpec.parse({
      session_id: "ses-resumed-ok",
      intent: "implement",
      cwd: "/workspace/demo",
      prompt: "Continue.",
      access: "workspace_write",
      resume_session_id: CONVERSATION,
    });
    const runMatch = harness([{ frames: frames(CONTINUED) }], {
      spec: matchingResume,
      args: ["--output-format", "stream-json", "--conversation", CONVERSATION],
    });
    const outMatch = await runMatch.collect();
    expect(outMatch.find((event) => event.type === "started")?.payload).toMatchObject({
      native_session_id: CONVERSATION,
    });
    expect(
      outMatch.find((event) => event.type === "message" && event.final === true)?.text,
    ).toContain("DONE. I created both files");
  });

  it("accounts for separate-resume usage from confirmed baseline or current-turn steps, and never bills unbaselined cumulative usage as new", async () => {
    const resumedSpec = HarnessRunSpec.parse({
      session_id: "ses-sep-resume",
      intent: "implement",
      cwd: "/workspace/demo",
      prompt: "Continue.",
      access: "workspace_write",
      resume_session_id: CONVERSATION,
    });
    // Recorded pair as TWO separate adapter calls:
    // Call 1 (fresh Turn 0) -> 7530 input tokens (and records cumulative baseline).
    let capturedBaseline: { input_tokens?: number; output_tokens?: number } | null = null;
    const call1 = harness([{ frames: frames(AFTER_TEXT) }], {
      spec: specOf("ses-sep-1", { singleNativeDispatch: true }),
      onConfirmedUsage: (_id, usage) => {
        capturedBaseline = usage;
      },
    });
    const out1 = await call1.collect();
    expect(ofType(out1, "usage").map((e) => e.usage?.input_tokens)).toEqual([7530]);
    expect(capturedBaseline).toMatchObject({ input_tokens: 7530, output_tokens: 505 });

    // Call 2a (separate resume WITH confirmed baseline) -> 8758 - 7530 = 1228.
    const call2WithBase = harness([{ frames: frames(CONTINUED) }], {
      spec: resumedSpec,
      args: ["--output-format", "stream-json", "--conversation", CONVERSATION],
      initialUsageBaseline: capturedBaseline,
    });
    const out2WithBase = await call2WithBase.collect();
    expect(ofType(out2WithBase, "usage").map((e) => e.usage?.input_tokens)).toEqual([1228]);

    // Call 2b (separate resume WITHOUT baseline, e.g. fresh process after restart) -> confirmed step sum = 1228 (never 8758!).
    const call2NoBase = harness([{ frames: frames(CONTINUED) }], {
      spec: resumedSpec,
      args: ["--output-format", "stream-json", "--conversation", CONVERSATION],
    });
    const out2NoBase = await call2NoBase.collect();
    expect(ofType(out2NoBase, "usage").map((e) => e.usage)).toEqual([
      { input_tokens: 1228, output_tokens: 430, cached_input_tokens: 32329 },
    ]);

    // Call 2c (separate resume WITHOUT baseline and WITHOUT per-step usage) -> never bills 8758 as new, never fabricates 0.
    const noStepUsage = frames(CONTINUED).map((frame) => {
      if (frame["event"] !== "step_update") return frame;
      const su = { ...(frame["step_update"] as Record<string, unknown>) };
      delete su["usage"];
      return { ...frame, step_update: su };
    });
    const call2CumulativeOnly = harness([{ frames: noStepUsage }], {
      spec: resumedSpec,
      args: ["--output-format", "stream-json", "--conversation", CONVERSATION],
    });
    const out2CumulativeOnly = await call2CumulativeOnly.collect();
    expect(ofType(out2CumulativeOnly, "usage")).toEqual([]);
    const unbaselined = out2CumulativeOnly.find(
      (event) => event.payload?.["code"] === "agy_resumed_usage_cumulative_unbaselined",
    );
    expect(unbaselined?.payload).toMatchObject({
      native_session_id: CONVERSATION,
      cumulative_usage: { input_tokens: 8758, output_tokens: 935, cached_input_tokens: 71858 },
    });
  });

  it("enforces policy immutability via confirmPolicy: same revision continues with fresh settings args, changed revision stops with saved denial", async () => {
    // Positive control: unchanged policy revision supplies fresh --settings path and disposes it after turn.
    let disposed = 0;
    const samePolicy = harness([{ frames: frames(AFTER_TEXT) }, { frames: frames(CONTINUED) }], {
      confirmPolicy: () => ({
        ok: true,
        settingsArgs: ["--settings", "/tmp/fresh-turn-1-settings.json"],
        dispose: () => {
          disposed += 1;
        },
      }),
    });
    const outSame = await samePolicy.collect();
    expect(samePolicy.launched).toHaveLength(2);
    expect(samePolicy.launched[1]!.args.slice(0, 2)).toEqual([
      "--settings",
      "/tmp/fresh-turn-1-settings.json",
    ]);
    expect(samePolicy.launched[1]!.args).not.toContain("/tmp/session-settings.json");
    expect(disposed).toBe(1);
    expect(
      outSame.find((event) => event.type === "message" && event.final === true)?.text,
    ).toContain("DONE. I created both files");

    // Negative control: synthetic policy revision change stops continuation before admission or spawn.
    let admissionChecks = 0;
    const changedSpec = specOf("ses-policy-changed", {
      processingAdmission: async () => {
        admissionChecks += 1;
      },
    });
    const changedPolicy = harness([{ frames: frames(AFTER_TEXT) }, { frames: frames(CONTINUED) }], {
      spec: changedSpec,
      confirmPolicy: () => ({
        ok: false,
        reason: "policy_changed",
        detail: "profile settings.json changed after the initial turn",
      }),
    });
    const outChanged = await changedPolicy.collect();
    expect(changedPolicy.launched).toHaveLength(1);
    expect(admissionChecks).toBe(0);
    expect(codes(outChanged)).toContain("agy_permission_continuation_policy_changed");
    expect(outChanged.find((event) => event.permission_denial)?.payload).toMatchObject({
      continuations: 0,
      continuation_stopped: "policy_changed",
    });
  });

  it("never spends processingAdmission when Stop fires before continuation admission", async () => {
    const ac = new AbortController();
    let admissionCalls = 0;
    const spec = specOf("ses-cancel-admission", {
      abortSignal: ac.signal,
      processingAdmission: async () => {
        admissionCalls += 1;
      },
    });
    const run = harness([{ frames: frames(AFTER_TEXT) }, { frames: frames(CONTINUED) }], {
      spec,
      confirmPolicy: () => {
        ac.abort();
        return { ok: true };
      },
    });
    const out = await run.collect();
    expect(admissionCalls).toBe(0);
    expect(run.launched).toHaveLength(1);
    expect(out.find((event) => event.permission_denial)?.payload).toMatchObject({
      continuation_stopped: "stopped",
    });
  });

  it("abandons review speech on terminal denial (no_conversation / single_native_dispatch) while keeping transcript evidence", async () => {
    const anonymous = frames(AFTER_TEXT).map((frame) =>
      frame["event"] === "init" ? { ...frame, conversation_id: undefined } : frame,
    );
    const out = await harness([{ frames: anonymous }], { speechKeys: true }).collect();
    const cutKey = "agy-turn-ses-continuation-0";
    expect(out.find((event) => event.speech?.op === "abandoned")).toMatchObject({
      type: "status",
      speech: { key: cutKey, op: "abandoned" },
    });
    expect(out.filter((event) => event.payload?.["non_success_result"] === true)).toHaveLength(1);
    expect(out.find((event) => event.permission_denial)?.payload).toMatchObject({
      continuation_stopped: "no_conversation",
    });
  });

  it("re-runs processingAdmission before each continuation and stops without spawning on refusal", async () => {
    let checks = 0;
    const spec = specOf("ses-admission", {
      processingAdmission: async () => {
        checks += 1;
        throw new Error("family quota exhausted for sk-secret-token-123");
      },
    });
    const run = harness([{ frames: frames(AFTER_TEXT) }, { frames: frames(CONTINUED) }], { spec });
    const out = await run.collect();
    expect(checks).toBe(1);
    expect(run.launched).toHaveLength(1);
    // Admission is decided at the launch boundary, after the notice it follows.
    expect(codes(out)).toEqual(
      expect.arrayContaining([
        "agy_permission_denial_continued",
        "agy_permission_continuation_admission_refused",
      ]),
    );
    expect(codes(out).indexOf("agy_permission_denial_continued")).toBeLessThan(
      codes(out).indexOf("agy_permission_continuation_admission_refused"),
    );
    expect(out.find((event) => event.permission_denial)?.payload).toMatchObject({
      continuations: 0,
      continuation_stopped: "admission_refused",
    });
  });

  it("decides each continuation at its launch boundary, after the consumer's wait on the notice", async () => {
    const GEMINI_FIXTURE = "workspace-write-denied-after-text-gemini.jsonl";
    const GEMINI_CONVERSATION = "00000000-0000-4000-8000-000000000002";
    type Change = "none" | "policy" | "quota" | "binding";
    // Fictional account facts the consumer's wait on the notice may change.
    const scenario = async (change: Change, turns: Turn[]) => {
      const state = { policyRevision: 1, thirdPartyCooled: false, bindingCurrent: true };
      const admitted: Array<string | null> = [];
      let policyChecks = 0;
      const run = harness(turns, {
        spec: specOf(`ses-boundary-${change}`, {
          processingAdmission: (actual: HarnessRunSpec) => {
            const model = confirmedNativeModel(actual);
            admitted.push(model);
            if (state.thirdPartyCooled && model?.startsWith("claude-"))
              throw new Error(`synthetic third-party cooldown refuses "${model}"`);
          },
        }),
        confirmPolicy: () => {
          policyChecks += 1;
          return state.policyRevision === 1
            ? { ok: true }
            : { ok: false, reason: "policy_changed", detail: "synthetic revision moved" };
        },
      });
      const out = await run.collect(
        async (event) => {
          if (event.payload?.["code"] !== "agy_permission_denial_continued") return;
          await new Promise((resolve) => setTimeout(resolve, 0)); // the consumer's journal wait
          if (change === "policy") state.policyRevision = 2;
          if (change === "quota") state.thirdPartyCooled = true;
          if (change === "binding") state.bindingCurrent = false;
        },
        () => ({ observe: () => {}, finish: () => {}, bindingCurrent: () => state.bindingCurrent }),
      );
      const cut = out.find((event) => event.permission_denial);
      return { out, cut, admitted, policyChecks, launched: run.launched.length };
    };
    const cutThenDone = (): Turn[] => [
      { frames: frames(AFTER_TEXT) },
      { frames: frames(CONTINUED) },
    ];

    // Positive control: the confirmed conversation's model reaches the one admission per send.
    const twice = await scenario("none", [
      { frames: frames(AFTER_TEXT) },
      { frames: frames(AFTER_TEXT) },
      { frames: frames(CONTINUED) },
    ]);
    expect(twice.launched).toBe(3);
    expect(twice.admitted).toEqual(["claude-sonnet-5-5-high", "claude-sonnet-5-5-high"]);
    expect(twice.policyChecks).toBe(2);
    expect(twice.cut).toBeUndefined();
    expect(twice.out.find((event) => event.final === true)?.text).toContain("DONE.");

    // A policy change during the wait: no admission spent, nothing launched.
    const policy = await scenario("policy", cutThenDone());
    expect(policy.launched).toBe(1);
    expect(policy.admitted).toEqual([]);
    expect(codes(policy.out)).toContain("agy_permission_continuation_policy_changed");
    expect(policy.cut?.payload).toMatchObject({ continuation_stopped: "policy_changed" });

    // A 429 recorded during the wait refuses the actual (Claude) model: one admission, no launch.
    const quota = await scenario("quota", cutThenDone());
    expect(quota.launched).toBe(1);
    expect(quota.admitted).toEqual(["claude-sonnet-5-5-high"]);
    expect(quota.cut?.payload).toMatchObject({ continuation_stopped: "admission_refused" });
    expect(String(quota.cut?.payload?.["admission_refusal"])).toContain("claude-sonnet-5-5-high");

    // The profile's binding moved during the wait: refused before any admission is spent.
    const binding = await scenario("binding", cutThenDone());
    expect(binding.launched).toBe(1);
    expect(binding.admitted).toEqual([]);
    expect(binding.cut?.payload).toMatchObject({ continuation_stopped: "admission_refused" });
    expect(String(binding.cut?.payload?.["admission_refusal"])).toContain("changed binding");

    // The same third-party cooldown does not stop a Gemini conversation.
    const gemini = await scenario("quota", [
      { frames: frames(GEMINI_FIXTURE) },
      { frames: inConversation(frames(CONTINUED), GEMINI_CONVERSATION) },
    ]);
    expect(gemini.launched).toBe(2);
    expect(gemini.admitted).toEqual(["gemini-4-hydrogen-high"]);
    expect(gemini.cut).toBeUndefined();
  });

  it("preserves termination_unconfirmed error and payload on a mismatched continuation and keeps mismatch usage raw", async () => {
    const otherFrames = inConversation(frames(CONTINUED), "other-conv").map((frame) =>
      frame["event"] === "result"
        ? {
            ...frame,
            result: {
              ...(frame["result"] as Record<string, unknown>),
              usage: { input_tokens: 400, output_tokens: 50 },
            },
          }
        : frame,
    );
    const launched: AgyProcessLaunch[] = [];
    const out: HarnessEvent[] = [];
    for await (const raw of runAgyWithPermissionContinuation({
      spec: specOf("ses-mismatch-reap"),
      args: ["--output-format", "stream-json"],
      input: "first input",
      launch: (vendor) => {
        launched.push(vendor);
        return (async function* () {
          if (launched.length === 1) {
            for (const frame of frames(AFTER_TEXT))
              yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
            yield {
              type: "completed" as const,
              session_id: vendor.spec.session_id,
              ts: new Date().toISOString(),
              payload: { exit_code: 0 },
            };
            return;
          }
          for (const frame of otherFrames)
            yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
          yield {
            type: "error" as const,
            session_id: vendor.spec.session_id,
            ts: new Date().toISOString(),
            error: "agy cancellation could not confirm process death: 1 surviving group(s)",
          };
          yield {
            type: "completed" as const,
            session_id: vendor.spec.session_id,
            ts: new Date().toISOString(),
            aborted: true,
            payload: {
              aborted: true,
              termination_unconfirmed: { survivors: [4242], unresolved: [] },
            },
          };
        })();
      },
    })) {
      out.push(EventSchema.parse(raw));
    }
    expect(launched).toHaveLength(2);
    expect(out.some((event) => event.error?.includes("could not confirm process death"))).toBe(
      true,
    );
    expect(ofType(out, "completed")).toHaveLength(1);
    expect(ofType(out, "completed")[0]!.aborted).toBeUndefined();
    expect(ofType(out, "completed")[0]!.payload).toMatchObject({
      termination_unconfirmed: { survivors: [4242], unresolved: [] },
    });
    // Separate conversation's 400 tokens were NOT subtracted against Turn 0's 7530 tokens.
    expect(ofType(out, "usage").map((event) => event.usage?.input_tokens)).toEqual([7530, 400]);
  });

  it("forwards observed_model on confirmed continuation and strips it on mismatch", async () => {
    const rotatedModel = frames(CONTINUED).map((frame) =>
      frame["event"] === "init"
        ? {
            ...frame,
            init: { ...(frame["init"] as Record<string, unknown>), model: "gemini-4-carbon-high" },
          }
        : frame,
    );
    const confirmedOut = await harness([
      { frames: frames(AFTER_TEXT) },
      { frames: rotatedModel },
    ]).collect();
    expect(
      confirmedOut.find((event) => event.payload?.["code"] === "native_turn_started")
        ?.observed_model,
    ).toBe("gemini-4-carbon-high");

    const mismatchedOut = await harness([
      { frames: frames(AFTER_TEXT) },
      { frames: inConversation(rotatedModel, "another-conversation") },
    ]).collect();
    expect(
      mismatchedOut.find(
        (event) => event.payload?.["code"] === "agy_permission_continuation_mismatch",
      )?.observed_model,
    ).toBeUndefined();
  });

  it("does not emit saved permission_denial when an already-launched continuation is externally aborted", async () => {
    const abort = new AbortController();
    const out: HarnessEvent[] = [];
    let launchCount = 0;
    for await (const raw of runAgyWithPermissionContinuation({
      spec: specOf("ses-external-abort", { abortSignal: abort.signal }),
      args: ["--output-format", "stream-json"],
      input: "first input",
      launch: (vendor) => {
        launchCount += 1;
        return (async function* () {
          if (launchCount === 1) {
            for (const frame of frames(AFTER_TEXT))
              yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
            yield {
              type: "completed" as const,
              session_id: vendor.spec.session_id,
              ts: new Date().toISOString(),
              payload: { exit_code: 0 },
            };
            return;
          }
          abort.abort();
          yield {
            type: "completed" as const,
            session_id: vendor.spec.session_id,
            ts: new Date().toISOString(),
            aborted: true,
            payload: { aborted: true },
          };
        })();
      },
    })) {
      out.push(EventSchema.parse(raw));
    }
    expect(launchCount).toBe(2);
    expect(out.some((event) => event.permission_denial)).toBe(false);
    expect(ofType(out, "completed")).toHaveLength(1);
    expect(ofType(out, "completed")[0]!.aborted).toBe(true);
  });

  it("lets a confirmed continuation ending on a third-party quota limit emit rate_limit and the saved permission_denial without vendor_not_retryable", async () => {
    const quotaFrames = [
      { event: "init", conversation_id: CONVERSATION, init: { model: "claude-opus-5-5-high" } },
      {
        event: "result",
        result: {
          status: "ERROR",
          response: "",
          error: "Third-party quota reached. Please switch to Gemini models. Resets in 3h44m33s.",
          usage: { input_tokens: 7600, output_tokens: 1 },
        },
      },
    ];
    const agyErrorQuota = `AGY_ERROR: ${JSON.stringify({
      short_error: "RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Resets in 3h44m33s.",
      status: "RESOURCE_EXHAUSTED",
      error_code: 429,
      retryable: false,
      error_id: "fx-cont-429",
    })}`;
    const launched: AgyProcessLaunch[] = [];
    const out: HarnessEvent[] = [];
    for await (const raw of runAgyWithPermissionContinuation({
      spec: specOf("ses-cont-quota"),
      args: ["--output-format", "stream-json"],
      input: "first input",
      launch: (vendor) => {
        launched.push(vendor);
        return (async function* () {
          if (launched.length === 1) {
            for (const frame of frames(AFTER_TEXT))
              yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
            yield {
              type: "completed" as const,
              session_id: vendor.spec.session_id,
              ts: new Date().toISOString(),
              payload: { exit_code: 0 },
            };
            return;
          }
          vendor.observeStderr(agyErrorQuota);
          for (const frame of quotaFrames)
            yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
          yield {
            type: "completed" as const,
            session_id: vendor.spec.session_id,
            ts: new Date().toISOString(),
            payload: { exit_code: 3, harness_reported_error: true, stderr_tail: agyErrorQuota },
          };
        })();
      },
    })) {
      out.push(EventSchema.parse(raw));
    }
    expect(launched).toHaveLength(2);
    expect(out.filter((event) => event.permission_denial)).toHaveLength(1);
    expect(out.find((event) => event.permission_denial)?.payload).toMatchObject({
      code: "permission_denied",
      denied_actions: ["command"],
      continuations: 1,
      continuation_stopped: "rate_limited",
    });
    expect(out.some((event) => event.request_refusal)).toBe(false);
    expect(out.filter((event) => event.rate_limit)).toHaveLength(1);
    expect(out.find((event) => event.rate_limit)?.rate_limit).toMatchObject({
      applies_to_model_prefixes: ["claude-", "gpt-"],
      retry_delay_ms: (3 * 3600 + 44 * 60 + 33) * 1000,
    });
    expect(ofType(out, "completed")).toHaveLength(1);
    expect(out.at(-1)!.type).toBe("completed");
    expect(ofType(out, "completed")[0]!.payload?.["vendor_failure"]).toMatchObject({
      code: "ERROR",
      source: "agy_result",
    });
  });

  it.each(["stderr_only", "result_without_init", "text_then_quota_without_init"] as const)(
    "preserves quota rate_limit with saved permission_denial and suppresses unconfirmed text when continuation fails before init (%s)",
    async (mode) => {
      const agyErrorQuota = `AGY_ERROR: ${JSON.stringify({
        short_error: "RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Resets in 3h32m4s.",
        status: "RESOURCE_EXHAUSTED",
        error_code: 429,
        retryable: false,
        error_id: "fx-noinit-429",
      })}`;
      const launched: AgyProcessLaunch[] = [];
      const out: HarnessEvent[] = [];
      for await (const raw of runAgyWithPermissionContinuation({
        spec: specOf(`ses-noinit-quota-${mode}`),
        args: ["--output-format", "stream-json"],
        input: "first input",
        launch: (vendor) => {
          launched.push(vendor);
          return (async function* () {
            if (launched.length === 1) {
              for (const frame of frames(AFTER_TEXT))
                yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
              yield {
                type: "completed" as const,
                session_id: vendor.spec.session_id,
                ts: new Date().toISOString(),
                payload: { exit_code: 0 },
              };
              return;
            }
            vendor.observeStderr(agyErrorQuota);
            if (mode === "stderr_only") {
              const stderrErr = vendor.parseStderrFailure(agyErrorQuota, vendor.spec.session_id);
              if (stderrErr) yield stderrErr;
            } else {
              if (mode === "text_then_quota_without_init") {
                yield* (
                  vendor.parseEvent(
                    {
                      event: "step_update",
                      step_update: {
                        step_type: "agent_response",
                        text_delta: "UNCONFIRMED TEXT MUST NOT REACH CALLER OR REVIEW",
                      },
                    },
                    vendor.spec.session_id,
                  ) ?? []
                );
              }
              yield* (
                vendor.parseEvent(
                  {
                    event: "result",
                    result: {
                      status: "ERROR",
                      response: "UNCONFIRMED TEXT MUST NOT REACH CALLER OR REVIEW",
                      error: "Third-party quota reached. Resets in 3h32m4s.",
                      usage: { input_tokens: 42, output_tokens: 1 },
                    },
                  },
                  vendor.spec.session_id,
                ) ?? []
              );
            }
            const ownAborted =
              (vendor.spec.extra["abortSignal"] as AbortSignal | undefined)?.aborted === true;
            yield {
              type: "completed" as const,
              session_id: vendor.spec.session_id,
              ts: new Date().toISOString(),
              ...(ownAborted ? { aborted: true } : {}),
              payload: {
                exit_code: 3,
                harness_reported_error: true,
                stderr_tail: agyErrorQuota,
                ...(ownAborted ? { aborted: true } : {}),
              },
            };
          })();
        },
      })) {
        out.push(EventSchema.parse(raw));
      }
      expect(launched).toHaveLength(2);
      // Only the initial turn's non_success_result exists; the unconfirmed turn's text is never emitted.
      expect(
        out.some(
          (event) =>
            event.type === "message" &&
            event.text?.includes("UNCONFIRMED TEXT MUST NOT REACH CALLER OR REVIEW"),
        ),
      ).toBe(false);
      expect(out.filter((event) => event.payload?.["non_success_result"] === true)).toHaveLength(1);
      expect(out.filter((event) => event.permission_denial)).toHaveLength(1);
      expect(out.find((event) => event.permission_denial)?.payload).toMatchObject({
        code: "permission_denied",
        denied_actions: ["command"],
        continuations: 0,
        continuation_stopped: "rate_limited",
      });
      expect(out.some((event) => event.request_refusal)).toBe(false);
      if (mode !== "text_then_quota_without_init") {
        expect(codes(out)).not.toContain("agy_permission_continuation_unconfirmed");
      }
      expect(out.filter((event) => event.rate_limit)).toHaveLength(1);
      if (mode !== "stderr_only") {
        expect(ofType(out, "usage").map((event) => event.usage?.input_tokens)).toEqual([7530, 42]);
      }
      expect(ofType(out, "completed")).toHaveLength(1);
      expect(out.at(-1)!.type).toBe("completed");
      expect(ofType(out, "completed")[0]!.aborted).toBeUndefined();
      expect(ofType(out, "completed")[0]!.payload?.["aborted"]).toBeUndefined();
      expect(ofType(out, "completed")[0]!.payload?.["exit_code"]).toBe(3);
    },
  );

  it("initial turn ending on third-party quota without prior permission_denial emits rate_limit alone", async () => {
    const quotaTurn = [
      { event: "init", conversation_id: CONVERSATION, init: { model: "claude-opus-5-5-high" } },
      {
        event: "result",
        result: {
          status: "ERROR",
          response: "",
          error: "Third-party quota reached. Resets in 3h32m4s.",
          usage: { input_tokens: 100, output_tokens: 1 },
        },
      },
    ];
    const run = harness([{ frames: quotaTurn }]);
    const out = await run.collect();
    expect(run.launched).toHaveLength(1);
    expect(out.some((event) => event.permission_denial)).toBe(false);
    expect(out.filter((event) => event.rate_limit)).toHaveLength(1);
  });

  it("preserves vendor_not_retryable without permission_denial when continuation fails before init with retryable:false", async () => {
    const agyErrorRefusal = `AGY_ERROR: ${JSON.stringify({
      short_error: "INVALID_ARGUMENT: bad tool schema",
      status: "INVALID_ARGUMENT",
      retryable: false,
      error_id: "fx-noinit-invalid",
    })}`;
    const launched: AgyProcessLaunch[] = [];
    const out: HarnessEvent[] = [];
    for await (const raw of runAgyWithPermissionContinuation({
      spec: specOf("ses-noinit-not-retryable"),
      args: ["--output-format", "stream-json"],
      input: "first input",
      launch: (vendor) => {
        launched.push(vendor);
        return (async function* () {
          if (launched.length === 1) {
            for (const frame of frames(AFTER_TEXT))
              yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
            yield {
              type: "completed" as const,
              session_id: vendor.spec.session_id,
              ts: new Date().toISOString(),
              payload: { exit_code: 0 },
            };
            return;
          }
          vendor.observeStderr(agyErrorRefusal);
          yield {
            type: "error" as const,
            session_id: vendor.spec.session_id,
            ts: new Date().toISOString(),
            error: "agy exited with code 3",
          };
          yield {
            type: "completed" as const,
            session_id: vendor.spec.session_id,
            ts: new Date().toISOString(),
            payload: { exit_code: 3, harness_reported_error: true, stderr_tail: agyErrorRefusal },
          };
        })();
      },
    })) {
      out.push(EventSchema.parse(raw));
    }
    expect(launched).toHaveLength(2);
    expect(out.some((event) => event.permission_denial)).toBe(false);
    expect(out.filter((event) => event.request_refusal)).toHaveLength(1);
    expect(out.find((event) => event.request_refusal)?.request_refusal).toEqual({
      kind: "vendor_not_retryable",
      source: "agy_stderr",
      error_id: "fx-noinit-invalid",
    });
    expect(ofType(out, "completed")).toHaveLength(1);
    expect(out.at(-1)!.type).toBe("completed");
  });

  it("reconciles later non-quota error steps, provisional cancellation, and live stderr quota timestamps during continuation (#818 + #819)", async () => {
    vi.useFakeTimers();
    try {
      // 1) Confirmed continuation: provisional quota step superseded by a later non-quota error step.
      const nonQuotaOut: HarnessEvent[] = [];
      let nonQuotaLaunch = 0;
      for await (const raw of runAgyWithPermissionContinuation({
        spec: specOf("ses-cont-nonquota-step"),
        args: ["--output-format", "stream-json"],
        input: "first input",
        launch: (vendor) => {
          nonQuotaLaunch += 1;
          return (async function* () {
            if (nonQuotaLaunch === 1) {
              for (const frame of frames(AFTER_TEXT))
                yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
              yield {
                type: "completed" as const,
                session_id: vendor.spec.session_id,
                ts: new Date().toISOString(),
                payload: { exit_code: 0 },
              };
              return;
            }
            for (const frame of [
              {
                event: "init",
                conversation_id: CONVERSATION,
                init: { model: "claude-opus-5-5-high" },
              },
              {
                event: "step_update",
                step_update: {
                  step_index: 1,
                  step_type: "error",
                  state: "ERROR",
                  error: "Third-party quota reached. Resets in 3h.",
                },
              },
              {
                event: "step_update",
                step_update: {
                  step_index: 2,
                  step_type: "error",
                  state: "ERROR",
                  error: "connection reset by peer",
                },
              },
            ]) {
              yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
            }
            yield {
              type: "completed" as const,
              session_id: vendor.spec.session_id,
              ts: new Date().toISOString(),
              payload: { exit_code: 1, harness_reported_error: true },
            };
          })();
        },
      })) {
        nonQuotaOut.push(EventSchema.parse(raw));
      }
      expect(nonQuotaOut.filter((event) => event.rate_limit)).toEqual([]);
      expect(nonQuotaOut.filter((event) => event.permission_denial)).toEqual([]);
      expect(nonQuotaOut.find((event) => event.type === "error")).toMatchObject({
        error: "connection reset by peer",
        payload: { vendor_failure: { message: "connection reset by peer", source: "agy_step" } },
      });

      // 2) Confirmed continuation: external abort clears actionable rate_limit on a provisional step
      // and never hijacks cancellation into a saved permission_denial.
      const abort = new AbortController();
      const cancelledOut: HarnessEvent[] = [];
      let cancelLaunch = 0;
      for await (const raw of runAgyWithPermissionContinuation({
        spec: specOf("ses-cont-cancel-provisional", { abortSignal: abort.signal }),
        args: ["--output-format", "stream-json"],
        input: "first input",
        launch: (vendor) => {
          cancelLaunch += 1;
          return (async function* () {
            if (cancelLaunch === 1) {
              for (const frame of frames(AFTER_TEXT))
                yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
              yield {
                type: "completed" as const,
                session_id: vendor.spec.session_id,
                ts: new Date().toISOString(),
                payload: { exit_code: 0 },
              };
              return;
            }
            for (const frame of [
              {
                event: "init",
                conversation_id: CONVERSATION,
                init: { model: "claude-opus-5-5-high" },
              },
              {
                event: "step_update",
                step_update: {
                  step_index: 1,
                  step_type: "error",
                  state: "ERROR",
                  error: "Third-party quota reached. Resets in 3h.",
                },
              },
            ]) {
              yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
            }
            abort.abort();
            yield {
              type: "completed" as const,
              session_id: vendor.spec.session_id,
              ts: new Date().toISOString(),
              aborted: true,
              payload: { exit_code: 0, harness_reported_error: true, aborted: true },
            };
          })();
        },
      })) {
        cancelledOut.push(EventSchema.parse(raw));
      }
      expect(cancelledOut.filter((event) => event.rate_limit)).toEqual([]);
      expect(cancelledOut.filter((event) => event.permission_denial)).toEqual([]);
      expect(ofType(cancelledOut, "completed")[0]?.aborted).toBe(true);

      // 3) Unconfirmed continuation hitting generic ERROR result adopts live stderr quota timestamp
      // alongside saved permission_denial without leaking unconfirmed response text.
      const agyErrorQuota = `AGY_ERROR: ${JSON.stringify({
        short_error: "RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Resets in 3h.",
        status: "RESOURCE_EXHAUSTED",
        error_code: 429,
        retryable: false,
        error_id: "fx-cont-live-ts",
      })}`;
      const liveTsOut: HarnessEvent[] = [];
      let liveTsLaunch = 0;
      for await (const raw of runAgyWithPermissionContinuation({
        spec: specOf("ses-cont-live-ts"),
        args: ["--output-format", "stream-json"],
        input: "first input",
        launch: (vendor) => {
          liveTsLaunch += 1;
          return (async function* () {
            if (liveTsLaunch === 1) {
              for (const frame of frames(AFTER_TEXT))
                yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
              yield {
                type: "completed" as const,
                session_id: vendor.spec.session_id,
                ts: "2026-12-09T11:59:59.000Z",
                payload: { exit_code: 0 },
              };
              return;
            }
            vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
            vendor.observeStderr(agyErrorQuota);
            vi.setSystemTime(new Date("2026-12-09T12:00:05.000Z"));
            yield* (
              vendor.parseEvent(
                {
                  event: "result",
                  result: {
                    status: "ERROR",
                    response: "UNCONFIRMED TEXT MUST STAY SUPPRESSED",
                    error: "",
                  },
                },
                vendor.spec.session_id,
              ) ?? []
            );
            yield {
              type: "completed" as const,
              session_id: vendor.spec.session_id,
              ts: "2026-12-09T12:00:05.000Z",
              payload: { exit_code: 3, harness_reported_error: true, stderr_tail: agyErrorQuota },
            };
          })();
        },
      })) {
        liveTsOut.push(EventSchema.parse(raw));
      }
      expect(
        liveTsOut.some(
          (event) =>
            event.type === "message" &&
            event.text?.includes("UNCONFIRMED TEXT MUST STAY SUPPRESSED"),
        ),
      ).toBe(false);
      const quotaEv = liveTsOut.find((event) => event.rate_limit);
      expect(quotaEv?.ts).toBe("2026-12-09T12:00:00.000Z");
      expect(quotaEv?.rate_limit?.resets_at).toBe("2026-12-09T15:00:00.000Z");
      expect(liveTsOut.filter((event) => event.permission_denial)).toHaveLength(1);
      expect(liveTsOut.find((event) => event.permission_denial)?.payload).toMatchObject({
        code: "permission_denied",
        continuations: 0,
        continuation_stopped: "rate_limited",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a parsed frame carrying conflicting outer and nested result conversation ids while allowing a single id", async () => {
    const withResultIds = (
      recorded: Record<string, unknown>[],
      outerId: string | undefined,
      nestedId: string | undefined,
    ) =>
      recorded.map((frame) => {
        if (frame["event"] !== "result") return frame;
        const result = { ...(frame["result"] as Record<string, unknown>) };
        if (nestedId === undefined) delete result["conversation_id"];
        else result["conversation_id"] = nestedId;
        const next: Record<string, unknown> = { ...frame, result };
        if (outerId === undefined) delete next["conversation_id"];
        else next["conversation_id"] = outerId;
        return next;
      });

    // 1. Negative (fresh final): outer matches init, nested result.conversation_id conflicts -> rejected before final.
    const freshFinalConflict = harness(
      [{ frames: withResultIds(frames(CONTINUED), CONVERSATION, "other-conv") }],
      { speechKeys: true },
    );
    const outFreshFinal = await freshFinalConflict.collect();
    expect(outFreshFinal.some((event) => event.type === "message" && event.final === true)).toBe(
      false,
    );
    expect(outFreshFinal.find((event) => event.type === "error")?.payload).toMatchObject({
      code: "agy_conversation_id_conflict",
      earlier_session_id: CONVERSATION,
      native_session_id: "other-conv",
    });
    expect(outFreshFinal.find((event) => event.speech?.op === "abandoned")).toBeTruthy();

    // 2. Negative (fresh cut turn): outer matches init, nested result.conversation_id conflicts -> no continuation launched.
    const freshCutConflict = harness([
      { frames: withResultIds(frames(AFTER_TEXT), CONVERSATION, "other-conv") },
      { frames: frames(CONTINUED) },
    ]);
    const outFreshCut = await freshCutConflict.collect();
    expect(freshCutConflict.launched).toHaveLength(1);
    expect(outFreshCut.some((event) => event.permission_denial)).toBe(false);
    expect(outFreshCut.find((event) => event.type === "error")?.payload).toMatchObject({
      code: "agy_conversation_id_conflict",
      earlier_session_id: CONVERSATION,
      native_session_id: "other-conv",
    });

    // 3. Negative (continuation final): outer matches expected, nested result.conversation_id conflicts -> rejected.
    const contConflict = harness([
      { frames: frames(AFTER_TEXT) },
      { frames: withResultIds(frames(CONTINUED), CONVERSATION, "other-conv") },
    ]);
    const outContConflict = await contConflict.collect();
    expect(contConflict.launched).toHaveLength(2);
    expect(outContConflict.some((event) => event.type === "message" && event.final === true)).toBe(
      false,
    );
    expect(
      outContConflict.find(
        (event) => event.payload?.["code"] === "agy_permission_continuation_mismatch",
      )?.payload,
    ).toMatchObject({ native_session_id: "other-conv" });
    expect(outContConflict.find((event) => event.permission_denial)?.payload).toMatchObject({
      continuations: 0,
      continuation_stopped: "conversation_mismatch",
    });

    // 4. Positive: ordinary absence of the nested id (outer only) and matching outer+nested both succeed.
    for (const [outerId, nestedId] of [
      [CONVERSATION, undefined],
      [undefined, CONVERSATION],
      [CONVERSATION, CONVERSATION],
    ] as const) {
      const ok = harness([
        { frames: frames(AFTER_TEXT) },
        { frames: withResultIds(frames(CONTINUED), outerId, nestedId) },
      ]);
      const outOk = await ok.collect();
      expect(
        outOk.find((event) => event.type === "message" && event.final === true)?.text,
      ).toContain("DONE. I created both files");
      expect(outOk.some((event) => event.type === "error")).toBe(false);
    }
  });

  it("resolves cumulative resumed usage per counter without treating absent baseline fields as zero or dropping known fields", async () => {
    const resumedSpec = HarnessRunSpec.parse({
      session_id: "ses-per-counter-usage",
      intent: "implement",
      cwd: "/workspace/demo",
      prompt: "Continue.",
      access: "workspace_write",
      resume_session_id: CONVERSATION,
    });
    const stripStepUsage = (recorded: Record<string, unknown>[]) =>
      recorded.map((frame) => {
        if (frame["event"] !== "step_update") return frame;
        const su = { ...(frame["step_update"] as Record<string, unknown>) };
        delete su["usage"];
        return { ...frame, step_update: su };
      });

    // 1. Negative: baseline omits cached_input_tokens and no per-step usage exists ->
    // keep input/output baseline deltas, omit cached_input_tokens (never bill 71858 or fabricate 0).
    const partialUnknown = await harness([{ frames: stripStepUsage(frames(CONTINUED)) }], {
      spec: resumedSpec,
      args: ["--output-format", "stream-json", "--conversation", CONVERSATION],
      initialUsageBaseline: { input_tokens: 7530, output_tokens: 505 },
    }).collect();
    expect(ofType(partialUnknown, "usage").map((e) => e.usage)).toEqual([
      { input_tokens: 1228, output_tokens: 430 },
    ]);
    expect(
      partialUnknown.find(
        (event) => event.payload?.["code"] === "agy_resumed_usage_cumulative_unbaselined",
      )?.payload,
    ).toMatchObject({
      native_session_id: CONVERSATION,
      unknown_fields: ["cached_input_tokens"],
      cumulative_usage: { input_tokens: 8758, output_tokens: 935, cached_input_tokens: 71858 },
    });

    // 2. Positive: baseline omits cached_input_tokens while steps report reliable current-turn usage ->
    // baseline subtraction stays authoritative for input/output, and step usage fills ONLY cached_input_tokens.
    const tweakedResult = frames(CONTINUED).map((frame) => {
      if (frame["event"] !== "result") return frame;
      const result = frame["result"] as Record<string, unknown>;
      return {
        ...frame,
        result: {
          ...result,
          usage: { ...(result["usage"] as Record<string, unknown>), input_tokens: 8800 },
        },
      };
    });
    const mixedResolved = await harness([{ frames: tweakedResult }], {
      spec: resumedSpec,
      args: ["--output-format", "stream-json", "--conversation", CONVERSATION],
      initialUsageBaseline: { input_tokens: 7530, output_tokens: 505 },
    }).collect();
    expect(ofType(mixedResolved, "usage").map((e) => e.usage)).toEqual([
      { input_tokens: 1270, output_tokens: 430, cached_input_tokens: 32329 },
    ]);
    expect(codes(mixedResolved)).not.toContain("agy_resumed_usage_cumulative_unbaselined");

    // 3. Negative: baseline omits cached_input_tokens and one of two steps omits cache_read_tokens ->
    // partial step sum is not treated as reliable; known input/output deltas are preserved.
    const incompleteStepCache = frames(CONTINUED).map((frame) => {
      if (frame["event"] !== "step_update") return frame;
      const su = frame["step_update"] as Record<string, unknown>;
      if (su["step_index"] !== 11 || !su["usage"]) return frame;
      const usage = { ...(su["usage"] as Record<string, unknown>) };
      delete usage["cache_read_tokens"];
      return { ...frame, step_update: { ...su, usage } };
    });
    const partialSteps = await harness([{ frames: incompleteStepCache }], {
      spec: resumedSpec,
      args: ["--output-format", "stream-json", "--conversation", CONVERSATION],
      initialUsageBaseline: { input_tokens: 7530, output_tokens: 505 },
    }).collect();
    expect(ofType(partialSteps, "usage").map((e) => e.usage)).toEqual([
      { input_tokens: 1228, output_tokens: 430 },
    ]);
    expect(
      partialSteps.find(
        (event) => event.payload?.["code"] === "agy_resumed_usage_cumulative_unbaselined",
      )?.payload,
    ).toMatchObject({ unknown_fields: ["cached_input_tokens"] });

    // 4. Negative: a single counter regresses below baseline with no step usage ->
    // keep the monotonic counters and omit only the regressed one.
    const singleRegressed = stripStepUsage(frames(CONTINUED)).map((frame) => {
      if (frame["event"] !== "result") return frame;
      const result = frame["result"] as Record<string, unknown>;
      return {
        ...frame,
        result: {
          ...result,
          usage: { ...(result["usage"] as Record<string, unknown>), output_tokens: 100 },
        },
      };
    });
    const outRegressed = await harness([{ frames: singleRegressed }], {
      spec: resumedSpec,
      args: ["--output-format", "stream-json", "--conversation", CONVERSATION],
      initialUsageBaseline: { input_tokens: 7530, output_tokens: 505, cached_input_tokens: 39529 },
    }).collect();
    expect(ofType(outRegressed, "usage").map((e) => e.usage)).toEqual([
      { input_tokens: 1228, cached_input_tokens: 32329 },
    ]);
    expect(
      outRegressed.find(
        (event) => event.payload?.["code"] === "agy_resumed_usage_cumulative_unbaselined",
      )?.payload,
    ).toMatchObject({ unknown_fields: ["output_tokens"] });
  });
});

describe("agy continuation spawn boundary", () => {
  it.skipIf(process.platform === "win32")(
    "confirms the credential binding again after the launcher's native-program preparation, right before spawn",
    async () => {
      // A fixture program resolved to this node binary: the actual preparation
      // (program selection and version probe) runs; no vendor, account or network.
      const program = defineHarnessProgram({
        id: "fixture-agy-continuation",
        overrideEnv: "CLAUDEXOR_TEST_AGY_CONTINUATION_BIN",
        launchers: [{ name: "fixture-agy-continuation" }],
        installationEnv: [],
        platforms: {},
      });
      const root = mkdtempSync(join(tmpdir(), "agy-continuation-spawn-"));
      const bin = join(root, "fixture-agy-continuation");
      symlinkSync(process.execPath, bin);
      const scenario = async (moveDuringPreparation: boolean) => {
        const binding = { current: true };
        let admissions = 0;
        let spawns = 0;
        const launched: AgyProcessLaunch[] = [];
        const spec = specOf(`ses-spawn-boundary-${moveDuringPreparation}`, {
          processingAdmission: () => {
            admissions += 1;
          },
        });
        const options: AgyContinuationOptions = {
          args: ["--output-format", "stream-json"],
          input: "first input",
          spec,
          launch: (vendor) => {
            launched.push(vendor);
            if (launched.length === 1) {
              // The initial turn replays the recorded cut.
              return (async function* () {
                for (const frame of frames(AFTER_TEXT))
                  yield* vendor.parseEvent(frame, vendor.spec.session_id) ?? [];
                yield {
                  type: "completed" as const,
                  session_id: vendor.spec.session_id,
                  ts: new Date().toISOString(),
                  payload: { exit_code: 0 },
                };
              })();
            }
            // The continuation goes through the actual run loop, as index.ts launches it.
            const stream = runCliHarness({
              program,
              bin,
              args: vendor.args,
              input: vendor.input,
              spec: vendor.spec,
              parseEvent: vendor.parseEvent,
              observeStderr: vendor.observeStderr,
              parseStderrFailure: vendor.parseStderrFailure,
              ...(vendor.beforeSpawn ? { beforeSpawn: vendor.beforeSpawn } : {}),
              spawn: async function* () {
                spawns += 1;
                for (const frame of frames(CONTINUED))
                  yield { type: "stdout" as const, line: JSON.stringify(frame) };
                yield { type: "exit" as const, code: 0, signal: null };
              },
            });
            return (async function* () {
              const it = stream[Symbol.asyncIterator]();
              // Runs the loop up to its await inside prepareNativeProgram; the
              // continuation's admission is already behind it.
              const first = it.next();
              if (moveDuringPreparation) binding.current = false;
              for (let next = await first; !next.done; next = await it.next()) yield next.value;
            })();
          },
        };
        const out: HarnessEvent[] = [];
        for await (const event of observeCredentialExecution(
          "agy",
          spec,
          runAgyWithPermissionContinuation(options),
          () => ({ observe: () => {}, finish: () => {}, bindingCurrent: () => binding.current }),
        ))
          out.push(EventSchema.parse(event));
        return { out, admissions, spawns, launched };
      };
      try {
        // Control: the binding holds; the one admitted continuation spawns once.
        const held = await scenario(false);
        expect(held.launched[0]!.beforeSpawn).toBeUndefined();
        expect(typeof held.launched[1]!.beforeSpawn).toBe("function");
        expect(held.admissions).toBe(1);
        expect(held.spawns).toBe(1);
        expect(held.out.some((event) => event.permission_denial)).toBe(false);
        expect(held.out.find((event) => event.final === true)?.text).toContain("DONE.");

        // The binding moves while the launcher prepares: admission is not spent
        // again, nothing is spawned, and the original denial is what remains.
        const moved = await scenario(true);
        expect(moved.admissions).toBe(1);
        expect(moved.spawns).toBe(0);
        expect(codes(moved.out)).not.toContain("native_turn_started");
        expect(
          moved.out.find(
            (event) => event.payload?.["code"] === "agy_permission_continuation_admission_refused",
          )?.payload,
        ).toMatchObject({ continuation: 1 });
        const refusals = moved.out.filter((event) => event.permission_denial);
        expect(refusals).toHaveLength(1);
        expect(refusals[0]).toMatchObject({
          type: "error",
          permission_denial: { permission: "command" },
          payload: { continuations: 0, continuation_stopped: "admission_refused" },
        });
        expect(String(refusals[0]!.payload?.["admission_refusal"])).toContain("changed binding");
        expect(ofType(moved.out, "completed")).toHaveLength(1);
        expect(ofType(moved.out, "completed")[0]!.aborted).not.toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
