/** What a thread turn is told from the logs of the runs before it, beside their answers. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { RunTelemetry, SCHEMA_VERSION } from "@claudexor/schema";
import { threadContinuityRequest } from "./continuity-facts.js";
import { buildContinuation } from "./continuity.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

const id = { attempt_id: "a01", session_id: "ses-1", interaction_id: "i1" };
const row = (type: string, payload: Record<string, unknown>) => ({
  type,
  payload: { ...id, ...payload },
});
const started = (native_session_id: string) =>
  row("harness.event", {
    type: "started",
    harness_id: "lane-a",
    payload: { native_session_id },
  });
const asked = row("interaction.requested", {
  source_tool: "AskUserQuestion",
  questions: [{ id: "q1", question: "Which port?" }],
  delivery: "blocking",
  clarification: { session_id: "ses-1", tool_use_id: "call-1" },
});
const answered = row("interaction.answered", {
  answer_count: 1,
  answers: [{ question_id: "q1", selected_labels: [], free_text: "8080" }],
});
const received = row("harness.event", {
  type: "tool_result",
  tool: { name: "AskUserQuestion", use_id: "call-1", status: "ok" },
});
/** A message that a kept Claude transfer may have left behind. */
const correction = [
  { type: "message.accepted", payload: { message_id: "m1", text: "LATE CORRECTION" } },
  row("run.continuity", { harness_id: "claude", session_id: "ses-9", move_outcome: "kept" }),
];

/** A thread of two runs that both left an answer. */
function thread() {
  const dir = mkdtempSync(join(tmpdir(), "cx-continuity-facts-"));
  roots.push(dir);
  const store = new ArtifactStore(dir, { claudexorDir: dir });
  const run = (runId: string) => {
    const paths = store.createRun(runId);
    writeFileSync(join(paths.finalDir, "answer.md"), `ANSWER OF ${runId}`);
    return paths;
  };
  const [first, second] = [run("run-1"), run("run-2")];
  const priorTurns = [1, 2].map((n) => ({ id: `t${n}`, prompt: `ask ${n}`, runId: `run-${n}` }));
  return { dir, store, first, second, priorTurns };
}

// 6.11.0 marked a lane when its session started: here lane A at t2, which lane B then answered.
// What A's session holds ends with t1, and nothing says which session t1 ran in.
it.each([
  ["what A's session may lack", [started("native-a"), asked, answered], true],
  ["nothing that A's session got", [started("native-a"), asked, answered, received], false],
  ["what another session got", [started("native-b"), asked, answered, received], true],
])("a lane marked at a turn that another answered is told %s", async (_what, rows, told) => {
  const { dir, store, first, second, priorTurns } = thread();
  const log = [...rows, ...correction].map((entry) => JSON.stringify(entry)).join("\n");
  writeFileSync(first.eventsPath, log);
  store.writeYaml(
    join(second.finalDir, "telemetry.yaml"),
    RunTelemetry.parse({
      schema_version: SCHEMA_VERSION,
      run_id: "run-2",
      task_id: "task-2",
      mode: "ask",
      requested_access: "readonly",
      effective_access: "readonly",
      external_context_policy: "off",
      effective_web_mode: "off",
      web: {},
      attempts: [
        {
          attempt_id: "a01",
          harness_id: "lane-b",
          web: {},
          outcome: { status: "success", deliverable_present: true },
        },
      ],
      final_attempt_id: "a01",
      generated_at: "2026-12-26T00:00:00.000Z",
    }),
  );
  const lane = { harness: "lane-a", profileId: null };
  const request = await threadContinuityRequest(
    { priorTurns, laneCheckpoints: [{ ...lane, turnId: "t2" }] },
    lane,
    true,
    store,
    dir,
    false,
    null,
    "native-a",
  );
  expect(request.laneCheckpointTurnId).toBe("t1");
  const { packetMarkdown } = buildContinuation(request);
  expect(packetMarkdown).toContain("ANSWER OF run-2");
  expect(packetMarkdown).toContain("LATE CORRECTION");
  const reply = packetMarkdown!.indexOf("1. Which port? → 8080");
  expect(reply >= 0).toBe(told);
  expect(request.unheardAnswers?.source).toBe(told ? first.eventsPath : undefined);
  // It is older than the turn that the lane missed.
  if (told) expect(reply).toBeLessThan(packetMarkdown!.indexOf("ANSWER OF run-2"));
});

it("a told turn whose log cannot be read says so, and its answer still counts as complete", async () => {
  const { dir, store, first, priorTurns } = thread();
  mkdirSync(first.eventsPath);
  const request = await threadContinuityRequest(
    { priorTurns, laneCheckpoints: [] },
    { harness: "lane-b", profileId: null },
    false,
    store,
    dir,
    false,
    null,
  );
  expect(request.priorTurns[0]).toMatchObject({
    outputText: "ANSWER OF run-1",
    exchanges: { log: first.eventsPath, items: [], unread: true },
  });
  expect(request.priorTurns[1]).not.toHaveProperty("exchanges");
  // Only prompts and outputs feed the summary, so it can still be cached.
  for (const turn of request.priorTurns) expect(turn).not.toHaveProperty("incomplete");
});
