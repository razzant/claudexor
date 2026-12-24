import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ArtifactStore } from "@claudexor/artifact-store";
import { moveReversalEvidencePath } from "@claudexor/core";
import { priorRunDirs, threadContinuityRequest } from "./continuity-facts.js";
import { buildContinuation } from "./continuity.js";
import { continuationNotice } from "./continuity-notice.js";
import * as evidenceIO from "./continuation-evidence-io.js";
import {
  EVIDENCE_SECTION_BUDGET_BYTES,
  EVIDENCE_TOTAL_BUDGET_BYTES,
  EVIDENCE_TOOL_ROWS,
  OTHER_FOLDER_LINE,
  buildEvidenceIndex,
  type EvidenceIndexInput,
} from "./continuation-evidence.js";
import {
  collectEvidenceIndexInput,
  diffStatFromPatch,
  noteMoveThreadCorrections,
  steeringFromRunLog,
  toolCallIndex,
  unacceptedMoveWork,
} from "./continuation-evidence-io.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })), 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

it("fix7 A3: an ordinary current Claude checkpoint does not need its full journal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cx-current-checkpoint-"));
  roots.push(dir);
  const store = new ArtifactStore(dir, { claudexorDir: dir });
  const { eventsPath } = store.createRun("current-turn");
  writeFileSync(
    eventsPath,
    JSON.stringify({
      type: "message.delivered",
      payload: { message_id: "id", text: "already held" },
    }),
  );
  const lane = { harness: "claude", profileId: "a" };
  const read = vi.spyOn(evidenceIO, "threadReversalCorrections");
  try {
    const result = await threadContinuityRequest(
      {
        priorTurns: [{ id: "head", prompt: "already held", runId: "current-turn" }],
        laneCheckpoints: [{ ...lane, turnId: "head" }],
      },
      lane,
      true,
      store,
      dir,
    );
    expect(read).not.toHaveBeenCalled();
    expect(result.correctionEvidence).toEqual([]);
  } finally {
    read.mockRestore();
  }
});

it("fix7 A4b control: ordinary delivery_unknown remains a labelled reference, not a delivered message", () => {
  const dir = mkdtempSync(join(tmpdir(), "cx-uncertain-ordinary-"));
  roots.push(dir);
  const message = { message_id: "id", text: "Inspect the earlier result" };
  writeFileSync(
    join(dir, "events.jsonl"),
    [
      { type: "message.accepted", payload: message },
      { type: "message.refused", payload: { ...message, outcome: "delivery_unknown" } },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  );
  expect(steeringFromRunLog(dir)).toEqual([{ text: message.text, delivery: "uncertain" }]);
  const notice = continuationNotice({
    cause: "other",
    uncertainInput: message.text,
    callerText: null,
  });
  expect(notice).toContain("may not have been delivered");
  expect(notice).toContain("do not replay it blindly");
});

function input(over: Partial<EvidenceIndexInput> = {}): EvidenceIndexInput {
  return {
    cause: "vendor_limit",
    workOrder: "Implement the dashboard mockups.",
    steering: [],
    retainedOutput: "",
    toolCalls: [],
    diffStat: null,
    artifacts: { eventsLog: null, attemptDir: null, patch: null },
    ...over,
  };
}

describe("evidence index (pure)", () => {
  it("is a mechanical index: work order, steering with delivery, output, tools, files, paths", () => {
    const index = buildEvidenceIndex(
      input({
        steering: [
          { text: "Use the blue palette.", delivery: "confirmed" },
          { text: "Also add dark mode.", delivery: "uncertain" },
        ],
        retainedOutput: "Saved two mockups so far.",
        toolCalls: [
          { name: "Write", target: "web/a.html", resolved: true },
          { name: "Bash", target: "npm test", resolved: false },
        ],
        diffStat: "- web/a.html\n- web/b.html",
        artifacts: { eventsLog: "/r/events.jsonl", attemptDir: "/r/attempts/a01", patch: null },
      }),
    );
    expect(index.summarized).toBe(false);
    expect(index.toolCalls).toBe(2);
    expect(index.unresolvedToolCalls).toBe(1);
    const md = index.markdown;
    expect(md).toContain("## Original work order\n\nImplement the dashboard mockups.");
    expect(md).toContain("### Message 1 (delivered)\n\nUse the blue palette.");
    expect(md).toContain(
      "### Message 2 (delivery uncertain — reconcile against the work, do not replay blindly)\n\nAlso add dark mode.",
    );
    expect(md).toContain("Saved two mockups so far.");
    expect(md).toContain("- Write — web/a.html (completed)");
    expect(md).toContain("- Bash — npm test (unresolved: no result recorded)");
    expect(md).toContain("- web/a.html\n- web/b.html");
    expect(md).toContain("- Event log: /r/events.jsonl");
    expect(md).toContain("- Attempt artifacts: /r/attempts/a01");
    expect(md).not.toContain("Patch so far");
    expect(md).toContain("(a usage limit on its account)");
  });

  it("sends the reader to the current folder when recorded work may be in another one", () => {
    const line = "Recorded work may have been done in another folder: work in the current one";
    for (const completed of [false, true]) {
      const elsewhere = buildEvidenceIndex(input({ completed, otherFolder: true })).markdown;
      expect(elsewhere).toContain(line);
      expect(elsewhere).not.toContain("as it was left");
      expect(buildEvidenceIndex(input({ completed })).markdown).not.toContain(line);
    }
    expect(buildEvidenceIndex(input()).markdown).toContain("The workspace is as it was left.");
  });

  it("names the complete retained output in surviving refs; the cut notice cites only that exact copy", () => {
    const long = "y".repeat(EVIDENCE_SECTION_BUDGET_BYTES * 4);
    const complete = buildEvidenceIndex(
      input({
        retainedOutput: long,
        completeRetainedOutput: "/r/continuation/retained-output-try1.md",
      }),
    );
    expect(complete.markdown).toContain(
      "it is complete in the file /r/continuation/retained-output-try1.md.]",
    );
    expect(complete.markdown).toContain(
      "- Complete retained assistant output: /r/continuation/retained-output-try1.md",
    );
    // A finished run's own file is a reference, never claimed as this section's copy.
    const finished = buildEvidenceIndex(
      input({
        retainedOutput: long,
        artifacts: {
          eventsLog: null,
          attemptDir: null,
          patch: null,
          retainedOutput: "/p/final/retained-output.md",
        },
      }),
    );
    expect(finished.markdown).toContain(
      "- Retained output of a finished run: /p/final/retained-output.md",
    );
    expect(finished.markdown).not.toContain("it is complete in the file");
    expect(finished.markdown).not.toContain("Complete retained assistant output");
  });

  it("truncates honestly: a single cut section flips summarized, the tool index collapses to counts", () => {
    const long = "x".repeat(EVIDENCE_SECTION_BUDGET_BYTES + 100);
    const cut = buildEvidenceIndex(input({ retainedOutput: long }));
    expect(cut.summarized).toBe(true);
    expect(cut.markdown).toContain("…[truncated]");
    const many = buildEvidenceIndex(
      input({
        toolCalls: Array.from({ length: EVIDENCE_TOOL_ROWS + 5 }, (_, i) => ({
          name: `t${i}`,
          target: null,
          resolved: i % 2 === 0,
        })),
      }),
    );
    expect(many.summarized).toBe(true);
    expect(many.markdown).toContain(`${EVIDENCE_TOOL_ROWS + 5} tool calls recorded`);
    expect(many.markdown).not.toContain("- t0 ");
    expect(many.markdown).toContain(`- t${EVIDENCE_TOOL_ROWS + 4} `);
  });
});

describe("evidence collector (I/O)", () => {
  it("combines chain evidence without letting another run close a predecessor tool call", () => {
    const dir = mkdtempSync(join(tmpdir(), "cx-evidence-chain-"));
    roots.push(dir);
    const ancestor = join(dir, "ancestor");
    const current = join(dir, "current");
    for (const runDir of [ancestor, current])
      mkdirSync(join(runDir, "attempts", "a01"), { recursive: true });
    writeFileSync(
      join(ancestor, "attempts", "a01", "events.jsonl"),
      JSON.stringify({
        type: "tool_call",
        session_id: "same",
        tool: { name: "Edit", use_id: "shared" },
      }) + "\n",
    );
    writeFileSync(
      join(current, "attempts", "a01", "events.jsonl"),
      JSON.stringify({
        type: "tool_result",
        session_id: "same",
        tool: { use_id: "shared" },
      }) + "\n",
    );
    const collected = collectEvidenceIndexInput(
      {
        runDir: current,
        attemptId: "a01",
        workOrder: "whole chain",
        steering: [],
        predecessors: [
          {
            runDir: ancestor,
            attemptId: "a01",
            workOrder: "first part",
            steering: [{ text: "preserve the interface", delivery: "uncertain" }],
            retainedOutput: "earlier answer",
            diffStat: null,
          },
        ],
      },
      { cause: "transport", retainedOutput: "new answer", diffStat: null },
    );
    expect(collected.toolCalls).toEqual([{ name: "Edit", target: null, resolved: false }]);
    expect(collected.steering).toEqual([{ text: "preserve the interface", delivery: "uncertain" }]);
    expect(collected.retainedOutput).toBe("earlier answer\n\nnew answer");
    expect(collected.predecessorArtifacts?.[0]?.attemptDir).toBe(join(ancestor, "attempts", "a01"));
  });
  it("one source from another folder marks the whole index", () => {
    const source = { runDir: "/nope", attemptId: "a01", workOrder: "W", steering: [] };
    const collect = (predecessor: { otherFolder?: boolean }, own: { otherFolder?: boolean }) =>
      collectEvidenceIndexInput(
        {
          ...source,
          ...own,
          predecessors: [{ ...source, ...predecessor, retainedOutput: "", diffStat: null }],
        },
        { cause: "transport", retainedOutput: "", diffStat: null },
      ).otherFolder;
    expect(collect({}, {})).toBe(false);
    expect(collect({ otherFolder: true }, {})).toBe(true);
    expect(collect({}, { otherFolder: true })).toBe(true);
  });
  it("pairs legacy rows without ids and reads steering delivery from the run log", () => {
    const dir = mkdtempSync(join(tmpdir(), "cx-evidence-"));
    roots.push(dir);
    const row = (type: string, payload: Record<string, unknown>) =>
      JSON.stringify({ ts: "t", run_id: "r", task_id: "k", type, payload });
    writeFileSync(
      join(dir, "events.jsonl"),
      [
        row("harness.event", {
          attempt_id: "a01",
          type: "tool_call",
          tool: { name: "Read", target: "a.txt" },
        }),
        row("harness.event", { attempt_id: "a01", type: "tool_result", tool: { status: "ok" } }),
        row("harness.event", {
          attempt_id: "a01",
          type: "tool_call",
          tool: { name: "Bash", target: "sleep 100" },
        }),
        row("harness.event", { attempt_id: "zz", type: "tool_call", tool: { name: "Other" } }),
        row("message.accepted", { message_id: "m1", text: "first" }),
        row("message.delivered", { message_id: "m1", text: "first" }),
        row("message.accepted", { message_id: "m2", text: "second" }),
        row("message.accepted", { message_id: "m3", text: "third" }),
        row("message.refused", { message_id: "m3", text: "third" }),
        "{not json",
      ].join("\n"),
    );
    mkdirSync(join(dir, "attempts", "a01"), { recursive: true });
    writeFileSync(join(dir, "attempts", "a01", "patch.diff"), "diff");
    const collected = collectEvidenceIndexInput(
      { runDir: dir, attemptId: "a01", workOrder: "W", steering: [] },
      { cause: "transport", retainedOutput: "out", diffStat: null },
    );
    expect(collected.toolCalls).toEqual([
      { name: "Read", target: "a.txt", resolved: true },
      { name: "Bash", target: "sleep 100", resolved: false },
    ]);
    expect(collected.steering).toEqual([
      { text: "first", delivery: "confirmed" },
      { text: "second", delivery: "uncertain" },
    ]);
    expect(collected.artifacts).toEqual({
      eventsLog: join(dir, "events.jsonl"),
      attemptDir: join(dir, "attempts", "a01"),
      patch: join(dir, "attempts", "a01", "patch.diff"),
      // An unfinished run has no final/retained-output.md of its own yet.
      retainedOutput: null,
    });
    expect(steeringFromRunLog(join(dir, "nope"))).toEqual([]);
    expect(toolCallIndex([{ type: "tool_call", text: "Grep for x\nmore" }])).toEqual([
      { name: "Grep for x", target: null, resolved: false },
    ]);
  });

  it("retains steering and tools from a reversed physical try as reconciliation evidence, not part of the restored history", () => {
    const dir = mkdtempSync(join(tmpdir(), "cx-reversed-evidence-"));
    roots.push(dir);
    const row = (type: string, payload: Record<string, unknown>) =>
      JSON.stringify({ type, payload });
    const delivered = (id: string, nativeTry: string) => [
      row("message.accepted", { message_id: id, text: id }),
      row("harness.event", {
        attempt_id: "a01",
        session_id: nativeTry,
        type: "status",
        payload: { code: "live_input_delivered", message_id: id },
      }),
      row("message.delivered", { attempt_id: "a01", message_id: id, text: id }),
    ];
    writeFileSync(
      join(dir, "events.jsonl"),
      [
        ...delivered("A correction", "try-a"),
        ...delivered("B correction", "try-b"),
        row("harness.event", {
          attempt_id: "a01",
          session_id: "try-a",
          type: "tool_call",
          tool: { name: "Read" },
        }),
        row("harness.event", {
          attempt_id: "a01",
          session_id: "try-b",
          type: "tool_call",
          tool: { name: "Edit" },
        }),
        row("run.continuity", {
          harness_id: "claude",
          attempt_id: "a01",
          session_id: "try-b",
          move_outcome: "reversed",
        }),
      ].join("\n"),
    );
    expect(steeringFromRunLog(dir)).toEqual([
      { text: "A correction", delivery: "confirmed" },
      { text: "B correction", delivery: "uncertain" },
    ]);
    expect(unacceptedMoveWork(dir, new Set(["a01"]))).toContain("1 recorded tool action(s)");
    expect(unacceptedMoveWork(dir, new Set(["other"]))).toBe("");
  });

  it("carries a correction past a native thread checkpoint after a crash before the reversal receipt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cx-reversed-thread-"));
    roots.push(dir);
    const store = new ArtifactStore(dir, { claudexorDir: dir });
    const { root, eventsPath } = store.createRun("failed-turn");
    const delivery = (message_id: string, session_id: string) => [
      { type: "message.accepted", payload: { message_id, text: message_id } },
      {
        type: "harness.event",
        payload: {
          attempt_id: "a01",
          session_id,
          type: "status",
          payload: { code: "live_input_delivered", message_id },
        },
      },
      { type: "message.delivered", payload: { attempt_id: "a01", message_id, text: message_id } },
    ];
    writeFileSync(
      eventsPath,
      [...delivery("A correction", "try-a"), ...delivery("B correction", "try-b")]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    );
    const intent = moveReversalEvidencePath(root, "a01", "try-b");
    mkdirSync(dirname(intent), { recursive: true });
    writeFileSync(intent, "", { flag: "wx" });
    expect(steeringFromRunLog(root)).toEqual([
      { text: "A correction", delivery: "confirmed" },
      { text: "B correction", delivery: "uncertain" },
    ]);
    const lane = { harness: "claude", profileId: "a" };
    const req = await threadContinuityRequest(
      {
        priorTurns: [
          { id: "t1", prompt: "initial instruction already held", runId: "failed-turn" },
        ],
        laneCheckpoints: [{ ...lane, turnId: "t1" }],
      },
      lane,
      true,
      store,
      dir,
    );
    const built = buildContinuation(req);
    expect(built.disclosure.kind).toBe("native_resume");
    expect(built.inlineMarkdown).toContain("B correction");
    expect(built.inlineMarkdown).not.toContain("A correction");
    expect(built.inlineMarkdown).not.toContain("initial instruction already held");
  });

  it("reads a relinked thread's earlier runs where they were recorded, its own store first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cx-relinked-thread-"));
    roots.push(dir);
    const [before, now] = ["before", "now"].map(
      (name) => new ArtifactStore(join(dir, name), { claudexorDir: join(dir, name) }),
    ) as [ArtifactStore, ArtifactStore];
    const record = (store: ArtifactStore, runId: string, file: string, text: string) => {
      const { root } = store.createRun(runId);
      writeFileSync(join(root, file), text);
      return root;
    };
    const planned = record(before, "planned", "final/plan.md", "PLAN");
    const answered = record(before, "answered", "final/answer.md", "ANSWER BEFORE");
    const stopped = record(before, "stopped", "final/retained-output.md", "PARTIAL OUTPUT");
    const sent = { message_id: "m1", text: "LATE CORRECTION" };
    const move = { harness_id: "claude", attempt_id: "a01", session_id: "b", move_outcome: "kept" };
    const rows = [
      { type: "message.accepted", payload: sent },
      { type: "run.continuity", payload: move },
    ].map((row) => JSON.stringify(row));
    const corrected = record(before, "corrected", "events.jsonl", rows.join("\n"));
    record(before, "here", "final/answer.md", "ANOTHER PROJECT'S RUN");
    const here = record(now, "here", "final/answer.md", "ANSWER HERE");

    const lane = { harness: "claude", profileId: "a" };
    const runIds = ["planned", "answered", "stopped", "corrected", "here"];
    const ctx = {
      priorTurns: runIds.map((runId) => ({ id: runId, prompt: `${runId}?`, runId })),
      laneCheckpoints: [],
      recordedRunDir: (runId: string) => before.runPaths(runId).root,
    };
    expect(priorRunDirs(ctx, now)).toEqual([planned, answered, stopped, corrected, here]);
    const request = await threadContinuityRequest(ctx, lane, false, now, dir);
    const packet = buildContinuation(request).packetMarkdown;
    for (const told of [
      join(planned, "final", "plan.md"),
      "ANSWER BEFORE",
      "PARTIAL OUTPUT",
      "LATE CORRECTION",
      "ANSWER HERE",
      OTHER_FOLDER_LINE,
    ])
      expect(packet).toContain(told);
    expect(packet).not.toContain("ANOTHER PROJECT'S RUN");
  });

  it.each(["reversed", "kept"])(
    "B6: reads late correction evidence in a %s thread try without a reversal file",
    async (move_outcome) => {
      const dir = mkdtempSync(join(tmpdir(), "cx-uncertain-thread-"));
      roots.push(dir);
      const store = new ArtifactStore(dir, { claudexorDir: dir });
      const { root, eventsPath } = store.createRun("unaccepted-turn");
      noteMoveThreadCorrections(root);
      const attempt_id = "a01";
      const session_id = "try-b";
      const message_id = "late-b";
      const text = "Correction for the unaccepted turn";
      const denied = { message_id: "denied", text: "outside permissions" };
      writeFileSync(
        eventsPath,
        [
          { type: "message.accepted", payload: { message_id, text } },
          {
            type: "message.refused",
            payload: { message_id, text, attempt_id, outcome: "delivery_unknown" },
          },
          {
            type: "harness.event",
            payload: {
              type: "status",
              attempt_id,
              session_id,
              payload: { code: "live_input_delivered", message_id },
            },
          },
          { type: "message.accepted", payload: denied },
          { type: "message.refused", payload: { ...denied, attempt_id, outcome: "rejected" } },
          {
            type: "run.continuity",
            payload: { harness_id: "claude", attempt_id, session_id, move_outcome },
          },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n"),
      );
      const lane = { harness: "claude", profileId: "a" };
      const req = await threadContinuityRequest(
        {
          priorTurns: [{ id: "t1", prompt: "work already held", runId: "unaccepted-turn" }],
          laneCheckpoints: [{ ...lane, turnId: "t1" }],
        },
        lane,
        true,
        store,
        dir,
      );
      expect(req.correctionEvidence).toEqual([{ source: eventsPath, text }]);
      const built = buildContinuation(req);
      expect(built.disclosure.kind).toBe("native_resume");
      expect(built.inlineMarkdown).toContain("uncertain delivery");
      expect(built.inlineMarkdown).toContain(text);
      expect(built.inlineMarkdown).not.toContain(denied.text);
      expect(steeringFromRunLog(root)).toEqual([{ text, delivery: "uncertain" }]);
    },
  );

  it("a repeated untyped edit frame (pre-#410 codex log) is one call whose completion is not confirmed", () => {
    const edit = (session: string) => ({
      type: "file_change",
      session_id: session,
      tool: { name: "apply_patch", kind: "file", use_id: "item-7", target: "src/a.ts" },
    });
    // The repeat may be a completion or a second start: its count proves neither.
    for (const events of [[edit("s1")], [edit("s1"), edit("s1")]]) {
      const calls = toolCallIndex(events);
      expect(calls).toEqual([
        { name: "apply_patch", target: "src/a.ts", resolved: false, unconfirmed: true },
      ]);
      const { markdown } = buildEvidenceIndex(input({ toolCalls: calls }));
      expect(markdown).toContain("- apply_patch — src/a.ts (completion not confirmed)");
      expect(markdown).not.toContain("no result recorded");
      expect(markdown).toContain("Tool calls: 1; unresolved: 1 (completion not confirmed: 1).");
    }
    // A single untyped frame proves no completion either way; another session's id is its own call.
    expect(toolCallIndex([edit("s1"), edit("s2")])).toEqual([
      { name: "apply_patch", target: "src/a.ts", resolved: false, unconfirmed: true },
      { name: "apply_patch", target: "src/a.ts", resolved: false, unconfirmed: true },
    ]);
  });

  it("one codex item with several paths is one call per path, each resolved by its own typed completion", () => {
    const edit = (path: string, phase?: "started" | "completed") => ({
      type: "file_change",
      session_id: "s1",
      tool: { name: "apply_patch", kind: "file", use_id: "patch-1", target: path, phase },
    });
    expect(toolCallIndex([edit("one.ts", "started"), edit("two.ts", "started")])).toEqual([
      { name: "apply_patch", target: "one.ts", resolved: false },
      { name: "apply_patch", target: "two.ts", resolved: false },
    ]);
    expect(
      toolCallIndex([
        edit("one.ts", "started"),
        edit("two.ts", "started"),
        edit("one.ts", "completed"),
        edit("two.ts", "completed"),
      ]),
    ).toEqual([
      { name: "apply_patch", target: "one.ts", resolved: true },
      { name: "apply_patch", target: "two.ts", resolved: true },
    ]);
    // The same untyped frames from an older log only prove that each path was named.
    expect(toolCallIndex([edit("one.ts"), edit("two.ts"), edit("one.ts"), edit("two.ts")])).toEqual(
      [
        { name: "apply_patch", target: "one.ts", resolved: false, unconfirmed: true },
        { name: "apply_patch", target: "two.ts", resolved: false, unconfirmed: true },
      ],
    );
  });

  it("prefers the attempt's own event log when present and lists changed files from a patch", () => {
    const dir = mkdtempSync(join(tmpdir(), "cx-evidence-"));
    roots.push(dir);
    mkdirSync(join(dir, "attempts", "a01"), { recursive: true });
    writeFileSync(
      join(dir, "attempts", "a01", "events.jsonl"),
      JSON.stringify({ type: "tool_call", tool: { name: "Edit" } }) + "\n",
    );
    writeFileSync(
      join(dir, "events.jsonl"),
      JSON.stringify({
        type: "harness.event",
        payload: { attempt_id: "a01", type: "tool_call", tool: { name: "Read" } },
      }) + "\n",
    );
    const collected = collectEvidenceIndexInput(
      {
        runDir: dir,
        attemptId: "a01",
        workOrder: "W",
        steering: [{ text: "s", delivery: "confirmed" }],
      },
      { cause: "transport", retainedOutput: "", diffStat: null },
    );
    expect(collected.toolCalls).toEqual([{ name: "Edit", target: null, resolved: false }]);
    expect(collected.steering).toEqual([{ text: "s", delivery: "confirmed" }]);
    expect(
      diffStatFromPatch("diff --git a/src/a.ts b/src/a.ts\n+x\ndiff --git a/b.md b/b.md\n"),
    ).toBe("- src/a.ts\n- b.md");
    expect(diffStatFromPatch("")).toBeNull();
  });
});

describe("evidence review regressions", () => {
  it("keeps a long predecessor chain within the packet budget with honest truncation", () => {
    const index = buildEvidenceIndex(
      input({
        predecessorArtifacts: Array.from({ length: 200 }, (_, n) => ({
          eventsLog: `/runs/${n}/${"path".repeat(50)}/events.jsonl`,
          attemptDir: null,
          patch: null,
        })),
      }),
    );
    expect(index.summarized).toBe(true);
    expect(index.bytes).toBe(Buffer.byteLength(index.markdown));
    expect(index.bytes).toBeLessThanOrEqual(EVIDENCE_TOTAL_BUDGET_BYTES);
    expect(index.markdown).toContain("Tool calls: 0; unresolved: 0.");
  });
  it("pairs results by use id within a try and retains unresolved edit calls", () => {
    const calls = toolCallIndex([
      { session_id: "try-1", type: "file_change", tool: { name: "Write", use_id: "first" } },
      { session_id: "try-1", type: "tool_call", tool: { name: "Read", use_id: "second" } },
      { session_id: "try-1", type: "tool_result", tool: { use_id: "second" } },
      { session_id: "try-2", type: "tool_result", tool: { use_id: "first" } },
      { session_id: "try-1", type: "file_change", tool: { name: "Edit", use_id: "edit" } },
    ]);
    expect(calls).toEqual([
      { name: "Write", target: null, resolved: false, unconfirmed: true },
      { name: "Read", target: null, resolved: true },
      { name: "Edit", target: null, resolved: false, unconfirmed: true },
    ]);
  });

  it("leaves unmatched and ambiguous ids unresolved, with oldest-open fallback only for idless results", () => {
    const rows = [
      { type: "tool_call", tool: { name: "Write", use_id: "duplicate" } },
      { type: "tool_call", tool: { name: "Read", use_id: "duplicate" } },
      { type: "tool_result", tool: { use_id: "missing" } },
      { type: "tool_result", tool: { use_id: "duplicate" } },
    ];
    expect(toolCallIndex(rows).map((c) => c.resolved)).toEqual([false, false]);
    expect(
      toolCallIndex([...rows, { type: "tool_result", tool: {} }]).map((c) => c.resolved),
    ).toEqual([true, false]);
  });

  it("preserves absolute paths and tool counts when the whole index is truncated", () => {
    const index = buildEvidenceIndex(
      input({
        workOrder: "w".repeat(8100),
        steering: [
          { text: "s".repeat(8100), delivery: "confirmed" },
          { text: "t".repeat(8100), delivery: "uncertain" },
        ],
        retainedOutput: "r".repeat(8100),
        toolCalls: [{ name: "Write", target: "pending.txt", resolved: false }],
        artifacts: {
          eventsLog: "/fixture/events.jsonl",
          attemptDir: "/fixture/attempts/a01",
          patch: "/fixture/attempts/a01/patch.diff",
        },
      }),
    );
    expect(index.summarized).toBe(true);
    expect(index.markdown).toContain("/fixture/events.jsonl");
    expect(index.markdown).toContain("/fixture/attempts/a01/patch.diff");
    expect(index.markdown).toContain("Tool calls: 1; unresolved: 1.");
    expect(index.bytes).toBe(Buffer.byteLength(index.markdown));
    expect(index.bytes).toBeLessThanOrEqual(EVIDENCE_TOTAL_BUDGET_BYTES);
  });

  it("filters steering by attempt when the log carries an attempt id", () => {
    const dir = mkdtempSync(join(tmpdir(), "cx-evidence-"));
    roots.push(dir);
    writeFileSync(
      join(dir, "events.jsonl"),
      [
        {
          type: "message.accepted",
          payload: { attempt_id: "a01", message_id: "one", text: "mine" },
        },
        {
          type: "message.accepted",
          payload: { attempt_id: "a02", message_id: "two", text: "other attempt" },
        },
        {
          type: "message.delivered",
          payload: { attempt_id: "a02", message_id: "two", text: "other attempt" },
        },
        { type: "message.accepted", payload: { message_id: "global", text: "run steering" } },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );
    const collected = collectEvidenceIndexInput(
      { runDir: dir, attemptId: "a01", workOrder: "W", steering: [] },
      { cause: "transport", retainedOutput: "", diffStat: null },
    );
    expect(collected.steering).toEqual([
      { text: "mine", delivery: "uncertain" },
      { text: "run steering", delivery: "uncertain" },
    ]);
  });
});

// #450: a command result that reports a background handoff, an elapsed
// timeout or an unknown outcome carries a recorded result, yet the command did
// not finish; the packet must never list it as completed.
describe("command outcomes in the evidence index (#450)", () => {
  const call = (id: string, target: string) => ({
    type: "tool_call",
    session_id: "s1",
    tool: { name: "shell", kind: "command", use_id: id, target },
  });
  const result = (id: string, extra: Record<string, unknown> = {}) => ({
    type: "tool_result",
    session_id: "s1",
    tool: { name: "shell", kind: "command", use_id: id, status: "ok", ...extra },
  });
  const handoff = {
    state: "backgrounded",
    background_reason: "timeout",
    timeout_ms: 30000,
    shell_id: "3",
    pid: 4242,
  };

  it("forwards the stored result's command facts onto its call", () => {
    const calls = toolCallIndex([
      call("bg", "find /workspace -name '*.log'"),
      result("bg", { command_outcome: handoff }),
      call("ls", "ls"),
      result("ls", { exit_code: 0, command_outcome: { state: "exited" } }),
      call("legacy", "pnpm test"),
      result("legacy"),
    ]);
    expect(calls).toEqual([
      {
        name: "shell",
        target: "find /workspace -name '*.log'",
        resolved: true,
        commandOutcome: handoff,
      },
      { name: "shell", target: "ls", resolved: true, commandOutcome: { state: "exited" } },
      { name: "shell", target: "pnpm test", resolved: true },
    ]);
    expect(calls[2]).not.toHaveProperty("commandOutcome");
  });

  it("labels unconfirmed commands and keeps exits, legacy and cut-off calls as before", () => {
    const md = buildEvidenceIndex(
      input({
        toolCalls: [
          { name: "shell", target: "find /workspace", resolved: true, commandOutcome: handoff },
          {
            name: "shell",
            target: "sleep 120",
            resolved: true,
            commandOutcome: { state: "timed_out", timeout_ms: 30000 },
          },
          { name: "shell", target: "x", resolved: true, commandOutcome: { state: "suspended" } },
          { name: "shell", target: "ls", resolved: true, commandOutcome: { state: "exited" } },
          { name: "shell", target: "pnpm test", resolved: true },
          { name: "shell", target: "pnpm build", resolved: false },
        ],
      }),
    ).markdown;
    expect(md).toContain(
      "- shell — find /workspace (unconfirmed: Handed off to background after its 30s timeout; completion not observed · shell 3 · pid 4242)",
    );
    expect(md).toContain(
      "- shell — sleep 120 (unconfirmed: Timed out after 30s · exit status unknown)",
    );
    expect(md).toContain("- shell — x (unconfirmed: Command outcome not reported)");
    expect(md).toContain("- shell — ls (completed)");
    expect(md).toContain("- shell — pnpm test (completed)");
    expect(md).toContain("- shell — pnpm build (unresolved: no result recorded)");
    expect(md).not.toContain("find /workspace (completed)");
    expect(md).toContain("Tool calls: 6; unresolved: 1.");
  });
});

// #546: a later correlated refinement (a `status` event with
// `payload.code: command_outcome_refined`) replaces the command facts of the
// call its result closed, so the next run never inherits a stale handoff. It
// is never a result: it closes nothing and names no other call.
describe("command outcome refinements in the evidence index (#546)", () => {
  const handoff = {
    state: "backgrounded",
    background_reason: "timeout",
    timeout_ms: 30000,
    shell_id: "3",
    pid: 4242,
  };
  const completion = { ...handoff, state: "completion_reported", completion_status: "success" };
  const call = (id: string, target: string) => ({
    type: "tool_call",
    session_id: "s1",
    tool: { name: "shell", kind: "command", use_id: id, target },
  });
  const result = (id: string, extra: Record<string, unknown> = {}) => ({
    type: "tool_result",
    session_id: "s1",
    tool: { name: "shell", kind: "command", use_id: id, status: "ok", ...extra },
  });
  const refined = (id: string, over: Record<string, unknown> = {}) => ({
    type: "status",
    session_id: "s1",
    tool: { name: "shell", kind: "command", use_id: id, target: "sleep 45" },
    payload: { code: "command_outcome_refined" },
    ...over,
  });
  const withOutcome = (id: string, outcome: unknown, over: Record<string, unknown> = {}) => {
    const event = refined(id, over);
    return { ...event, tool: { ...event.tool, command_outcome: outcome } };
  };

  it("replaces the closed call's command facts with the refined outcome", () => {
    const calls = toolCallIndex([
      call("bg", "sleep 45"),
      result("bg", { command_outcome: handoff }),
      call("neighbour", "pnpm test"),
      withOutcome("bg", completion),
    ]);
    expect(calls).toEqual([
      { name: "shell", target: "sleep 45", resolved: true, commandOutcome: completion },
      { name: "shell", target: "pnpm test", resolved: false },
    ]);
  });

  it("adds nothing for an unknown id, another session, an open call or an untyped status", () => {
    const calls = toolCallIndex([
      call("bg", "sleep 45"),
      result("bg", { command_outcome: handoff }),
      call("open", "pnpm dev"),
      withOutcome("unknown", completion),
      withOutcome("bg", completion, { session_id: "s2" }),
      withOutcome("open", completion),
      withOutcome("bg", completion, { payload: { code: "live_input_delivered" } }),
      withOutcome("bg", { state: "suspended" }),
    ]);
    expect(calls).toEqual([
      { name: "shell", target: "sleep 45", resolved: true, commandOutcome: handoff },
      { name: "shell", target: "pnpm dev", resolved: false },
    ]);
  });

  it("refines only a handoff, and never lets a status row claim an exit", () => {
    const calls = toolCallIndex([
      call("exit", "ls"),
      result("exit", { exit_code: 0, command_outcome: { state: "exited" } }),
      call("slow", "sleep 120"),
      result("slow", { command_outcome: { state: "timed_out", timeout_ms: 30000 } }),
      call("bg", "sleep 45"),
      result("bg", { command_outcome: handoff }),
      withOutcome("exit", completion),
      withOutcome("slow", completion),
      withOutcome("bg", { state: "exited" }),
      withOutcome("bg", { ...completion, completion_status: "paused" }),
    ]);
    expect(calls.map((c) => c.commandOutcome)).toEqual([
      { state: "exited" },
      { state: "timed_out", timeout_ms: 30000 },
      handoff,
    ]);
    const md = buildEvidenceIndex(input({ toolCalls: calls })).markdown;
    expect(md).toContain("- shell — ls (completed)");
    expect(md).not.toContain("sleep 45 (completed");
  });

  it("the first report wins, and an id two calls share is refused", () => {
    const first = toolCallIndex([
      call("bg", "sleep 45"),
      result("bg", { command_outcome: handoff }),
      withOutcome("bg", { ...completion, completion_status: "error" }),
      withOutcome("bg", completion),
    ]);
    expect(first[0]?.commandOutcome).toEqual({ ...completion, completion_status: "error" });
    const shared = toolCallIndex([
      call("bg", "sleep 45"),
      result("bg", { command_outcome: handoff }),
      call("bg", "sleep 46"),
      result("bg", { command_outcome: handoff }),
      withOutcome("bg", completion),
    ]);
    expect(shared.map((c) => c.commandOutcome)).toEqual([handoff, handoff]);
  });

  it("keeps a negative report in the packet", () => {
    const md = buildEvidenceIndex(
      input({
        toolCalls: toolCallIndex([
          call("bg", "pnpm test"),
          result("bg", { command_outcome: handoff }),
          withOutcome("bg", { ...completion, completion_status: "error" }),
        ]),
      }),
    ).markdown;
    expect(md).toContain(
      "- shell — pnpm test (unconfirmed: Completion reported (error); exit code unknown · handed off to background after its 30s timeout · shell 3 · pid 4242)",
    );
  });

  it("names the reported completion in the packet without calling the command completed", () => {
    const md = buildEvidenceIndex(
      input({
        toolCalls: toolCallIndex([
          call("bg", "sleep 45"),
          result("bg", { command_outcome: handoff }),
          withOutcome("bg", completion),
        ]),
      }),
    ).markdown;
    expect(md).toContain(
      "- shell — sleep 45 (unconfirmed: Completion reported; exit code unknown · handed off to background after its 30s timeout · shell 3 · pid 4242)",
    );
    expect(md).not.toContain("completion not observed");
    expect(md).not.toContain("sleep 45 (completed");
    expect(md).toContain("Tool calls: 1; unresolved: 0.");
  });
});
