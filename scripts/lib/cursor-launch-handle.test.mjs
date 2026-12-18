import { expect, test } from "vitest";
import {
  hasAskAnswer,
  hasPassedTests,
  launchHandle,
  matchesTestArgv,
  terminal,
} from "./cursor-launch-handle.mjs";

const bound = { jobId: "job-1", runId: "run-1", status: "running" };
const unbound = { jobId: "job-1", runId: null, status: "queued" };

function reply(id, data, summary, ...trailer) {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: [summary, "", ...trailer].join("\n") }],
      structuredContent: { summary, ...data },
    },
  };
}

function launch(data) {
  return reply(
    1,
    data,
    "accepted",
    ...(data.runId ? [`runId: ${data.runId}`] : []),
    ...(data.jobId && data.jobId !== data.runId ? [`jobId: ${data.jobId}`] : []),
    ...(data.status ? [`status: ${data.status}`] : []),
  );
}

// The strict read projection has the canonical runId but no jobId.
const read = (id, runId, status) =>
  reply(id, { runId, status }, `run ${runId}: ${status}`, `runId: ${runId}`, `status: ${status}`);
const statusTool = "claudexor_run_status";
const resultTool = "claudexor_run_result";
const fakeAnswer = "Implemented by the fake harness.";
const answer = { present: true, kind: "answer", path: "final/answer.md" };
const passed = {
  configured: true,
  required: 1,
  total: 1,
  executed: true,
  state: "passed",
  receipt_attempt_id: "a01",
};

// Only the consumed fields of the validated RunFacts receipt. The MCP read
// has runId (not jobId), and the result's summary starts with the primary output.
function succeeded(id, mode, facts = {}, summary = `# Answer\n\n${fakeAnswer}`) {
  const runFacts = {
    run_id: "run-1",
    mode,
    outcome: { lifecycle: "succeeded", reason: null },
    ...(mode === "ask" ? { deliverable: answer } : { gates: passed }),
    ...facts,
  };
  return reply(
    id,
    { runId: "run-1", status: "succeeded", runFacts },
    summary,
    "runId: run-1",
    "status: succeeded",
  );
}

function follow(frames, handle, name = statusTool) {
  const requests = [];
  const srv = {
    send: (request) => requests.push(request),
    waitFor: async (predicate) => frames.find(predicate) ?? null,
  };
  return {
    requests,
    result: terminal(srv, handle, name, 10_000, async () => {}),
  };
}

function expectReads(requests, name, ...ids) {
  expect(requests).toEqual(
    ids.map((runId, index) => ({
      jsonrpc: "2.0",
      id: 100 + index,
      method: "tools/call",
      params: { name, arguments: { runId } },
    })),
  );
}

test("accepts a bound run or a known unbound job with the matching text handle", () => {
  for (const data of [
    bound,
    { ...bound, runId: bound.jobId },
    { ...bound, status: null },
    unbound,
    { ...unbound, status: null },
    { ...unbound, status: "running" },
    { ...unbound, status: "failed" },
  ]) {
    expect(launchHandle(launch(data))).toMatchObject(data);
  }
  const noRunId = { jobId: "job-1", status: "running" };
  expect(launchHandle(launch(noRunId))).toMatchObject(noRunId);
});

test("rejects a malformed or mismatched launch handle", () => {
  const valid = launch(bound);
  const withText = (text) => ({
    ...valid,
    result: { ...valid.result, content: [{ type: "text", text }] },
  });
  const cases = {
    "JSON-RPC error": { ...valid, error: { code: -32603 } },
    "MCP tool error": { ...valid, result: { ...valid.result, isError: true } },
    "no structured facts": { result: { content: valid.result.content } },
    "no job id": launch({ ...bound, jobId: null }),
    "different summary in text": withText("different summary\n\nrunId: run-1\njobId: job-1"),
    "wrong run id in text": withText("accepted\n\nrunId: run-2\njobId: job-1"),
    "wrong job id in text": withText("accepted\n\nrunId: run-1\njobId: job-2"),
    "unbound unknown status": launch({ ...unbound, status: "starting" }),
    "bound unknown status": launch({ ...bound, status: "done" }),
    "unbound missing status": launch({ jobId: "job-1", runId: null }),
    "unbound success": launch({ ...unbound, status: "succeeded" }),
    "no reply": null,
  };
  for (const [label, frame] of Object.entries(cases)) expect(launchHandle(frame), label).toBeNull();
});

test("reads the accepted Ask until binding, then verifies that run's terminal answer", async () => {
  const done = succeeded(103, "ask");
  const { requests, result } = follow(
    [
      read(90, "other-run", "succeeded"), // an unrelated RPC response already in the inbox
      read(100, "job-1", "queued"),
      read(101, "job-1", "running"),
      read(102, "run-1", "running"),
      done,
    ],
    launchHandle(launch({ ...unbound, status: null })),
    resultTool,
  );
  const actual = await result;
  expect(actual).toEqual(done.result);
  expect(hasAskAnswer(actual, fakeAnswer)).toBe(true);
  expectReads(requests, resultTool, "job-1", "job-1", "job-1", "run-1");
});

test.each([
  [bound, "run-1", "run-1", "cancelled"],
  [{ ...bound, status: null }, "run-1", "run-1", "interrupted"],
  [unbound, "job-1", "run-1", "succeeded"],
  [{ ...unbound, status: "failed" }, "job-1", "job-1", "failed"],
])(
  "reads a terminal already available at the first poll (%j)",
  async (data, address, id, state) => {
    const done = read(100, id, state);
    const { requests, result } = follow([done], launchHandle(launch(data)), resultTool);
    expect(await result).toEqual(done.result);
    expectReads(requests, resultTool, address);
  },
);

test.each([
  ["foreign run", read(101, "run-2", "succeeded")],
  ["back to the job", read(101, "job-1", "succeeded")],
  ["unknown state", read(101, "run-1", "done")],
  ["missing state", read(101, "run-1", null)],
  ["missing run id", read(101, null, "succeeded")],
  ["different RPC reply", read(99, "run-1", "succeeded")],
  ["RPC error", { jsonrpc: "2.0", id: 101, error: { code: -32603 } }],
  ["tool error", { ...read(101, "run-1", "succeeded"), result: { isError: true } }],
])("stops without another launch after binding: %s", async (_label, frame) => {
  const { requests, result } = follow(
    [read(100, "run-1", "running"), frame],
    launchHandle(launch(unbound)),
  );
  expect(await result).toBeNull();
  expectReads(requests, statusTool, "job-1", "run-1");
});

test("refuses purported success for an unbound job and reads nothing without a handle", async () => {
  const claimed = follow([read(100, "job-1", "succeeded")], launchHandle(launch(unbound)));
  expect(await claimed.result).toBeNull();
  expectReads(claimed.requests, statusTool, "job-1");
  const absent = follow([], launchHandle(null));
  expect(await absent.result).toBeNull();
  expect(absent.requests).toEqual([]);
});

test("an accepted, failed Ask yields a terminal diagnostic, never a valid answer", async () => {
  const handle = launchHandle(launch({ ...unbound, status: "failed" }));
  const failed = read(100, "job-1", "failed");
  const rejection = follow([failed], handle, resultTool);
  const actual = await rejection.result;
  expect(actual).toEqual(failed.result);
  expect(hasAskAnswer(actual, fakeAnswer)).toBe(false);
  expectReads(rejection.requests, resultTool, "job-1");

  const contradictory = follow([succeeded(100, "ask")], handle, resultTool);
  expect(await contradictory.result).toBeNull();
  expectReads(contradictory.requests, resultTool, "job-1");
});

test.each([
  ["no receipt", read(100, "run-1", "succeeded").result],
  ["wrong receipt", succeeded(100, "ask", { run_id: "another-run" }).result],
  ["wrong mode", succeeded(100, "agent", { deliverable: answer }).result],
  [
    "finished process with incomplete work",
    succeeded(100, "ask", { outcome: { lifecycle: "succeeded", reason: "work_incomplete" } })
      .result,
  ],
  [
    "empty deliverable",
    succeeded(100, "ask", { deliverable: { present: false, kind: null, path: null } }).result,
  ],
  [
    "different kind",
    succeeded(100, "ask", {
      deliverable: { present: true, kind: "report", path: "final/report.md" },
    }).result,
  ],
  ["summary fallback or diagnostic", succeeded(100, "ask", {}, "run run-1: succeeded").result],
  [
    "no answer in text content",
    {
      ...succeeded(100, "ask").result,
      content: [{ type: "text", text: "runId: run-1\nstatus: succeeded" }],
    },
  ],
])("does not accept an Ask with %s", (_label, result) => {
  expect(hasAskAnswer(result, fakeAnswer)).toBe(false);
});

test("requires the configured, executed and passed gate set of the terminal Agent run", async () => {
  const status = succeeded(100, "agent", {}, "run run-1: succeeded");
  const { requests, result } = follow([status], launchHandle(launch(bound)));
  expect(hasPassedTests(await result, 1)).toBe(true);
  expectReads(requests, statusTool, "run-1");

  for (const gates of [
    { configured: false, executed: false, state: "not_configured", required: 0, total: 0 },
    { ...passed, executed: false, state: "skipped", receipt_attempt_id: null },
    { ...passed, state: "failed" },
    { ...passed, required: 2, total: 2 },
    { ...passed, required: 0 },
  ]) {
    expect(hasPassedTests(succeeded(100, "agent", { gates }).result, 1), gates.state).toBe(false);
  }
  expect(hasPassedTests(read(100, "run-1", "succeeded").result, 1)).toBe(false);
});

test("checks frozen gate argv even when the gate count passes", () => {
  const tests = [{ program: "node", args: ["-e", "process.exit(0)"] }];
  const [invocation] = tests;
  const recorded = {
    ...invocation,
    id: "gate-1",
    required: true,
    trust_required: false,
    trust_grant: null,
    envAllowlist: [],
  };
  const { result } = succeeded(100, "agent");
  expect(hasPassedTests(result, tests.length)).toBe(true);
  expect(matchesTestArgv([recorded], tests)).toBe(true);
  expect(matchesTestArgv([{ ...recorded, program: "nodejs" }], tests)).toBe(false);
  expect(matchesTestArgv([{ ...recorded, args: ["-e", "void 0"] }], tests)).toBe(false);
  expect(matchesTestArgv(undefined, tests)).toBe(false);
});
