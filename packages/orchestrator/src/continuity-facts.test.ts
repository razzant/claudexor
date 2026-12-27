/** What a thread turn is told from the logs of the runs before it, beside their answers. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { RunFacts, RunTelemetry, SCHEMA_VERSION, makeOutcomeFacts } from "@claudexor/schema";
import { threadContinuityRequest } from "./continuity-facts.js";
import { buildContinuation } from "./continuity.js";
import { writeSessionCapsule } from "./session-capsule.js";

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

const codexMark = (profileId: string | null, turnId = "t2") => ({
  harness: "codex",
  profileId,
  turnId,
});

function thread(
  secondFile: "answer.md" | "report.md" | null = "answer.md",
  firstFile: "answer.md" | null = "answer.md",
) {
  const dir = mkdtempSync(join(tmpdir(), "cx-continuity-facts-"));
  roots.push(dir);
  const store = new ArtifactStore(dir, { claudexorDir: dir });
  const run = (runId: string, file: string | null) => {
    const paths = store.createRun(runId);
    if (file) writeFileSync(join(paths.finalDir, file), `ANSWER OF ${runId}`);
    return paths;
  };
  const [first, second] = [run("run-1", firstFile), run("run-2", secondFile)];
  const priorTurns = [1, 2].map((n) => ({ id: `t${n}`, prompt: `ask ${n}`, runId: `run-${n}` }));
  const previous = async (marks: ReturnType<typeof codexMark>[] = [], harness = "codex") => {
    const lane = { harness, profileId: "next" };
    const ctx = { priorTurns, laneCheckpoints: marks };
    const request = await threadContinuityRequest(ctx, lane, false, store, dir, false, null);
    return buildContinuation(request).disclosure.laneSwitchedFrom;
  };
  const receipt = (run_id: string, producer_attempt_id: string | null) =>
    store.writeYaml(join(store.runPaths(run_id).finalDir, "run_facts.yaml"), {
      run_id,
      outcome: { lifecycle: "succeeded" },
      deliverable: { present: true, producer_attempt_id },
    });
  return { dir, store, first, second, priorTurns, previous, receipt };
}

function selection(final_attempt_id: string | null, harness_id: string, rows: (string | null)[]) {
  return RunTelemetry.parse({
    schema_version: SCHEMA_VERSION,
    run_id: "run-2",
    task_id: "task-2",
    mode: "ask",
    requested_access: "readonly",
    effective_access: "readonly",
    external_context_policy: "off",
    effective_web_mode: "off",
    web: {},
    attempts: rows.map((profile_id, i) => ({
      attempt_id: `a0${i + 1}`,
      harness_id,
      profile_id,
      web: {},
      outcome: { status: "success", deliverable_present: true },
    })),
    final_attempt_id,
    generated_at: "2026-12-26T00:00:00.000Z",
  });
}

it("reads only the last delivery's selection and never guesses across gaps", async () => {
  const { dir, store, priorTurns, receipt } = thread();
  const lane = { harness: "codex", profileId: "b" };
  const mark = { ...lane, turnId: "t1" };
  const ctx = { priorTurns, laneCheckpoints: [{ ...mark, turnId: "outside" }, mark] };
  const read = vi.spyOn(store, "readYaml");
  const request = (incompleteOrder?: true) =>
    threadContinuityRequest({ ...ctx, incompleteOrder }, lane, false, store, dir, false, null);
  for (const { runId } of priorTurns) receipt(runId, "a02");
  const telemetry = join(store.runPaths("run-2").finalDir, "telemetry.yaml");
  store.writeYaml(telemetry, selection("a02", "codex", ["b", "a", "c"]));
  const packet = buildContinuation(await request());
  expect(packet.disclosure.laneSwitchedFrom).toEqual({ harness: "codex", profileId: "a" });
  const lookups = read.mock.calls.filter(([path]) => path.endsWith("telemetry.yaml"));
  expect(lookups).toEqual([[telemetry]]);
  const unordered = buildContinuation(await request(true));
  expect(unordered.disclosure.laneSwitchedFrom).toBeNull();
  expect(unordered.packetMarkdown).toBe(packet.packetMarkdown);
  receipt("run-2", "another");
  expect((await request()).priorHeadLane).toBeNull();
  receipt("run-2", "a02");
  store.writeYaml(telemetry, { run_id: "run-2" });
  expect((await request()).priorHeadLane).toBeNull();
});

it("attributes a Deep Scan report to its producer and leaves a bundle unattributed", async () => {
  const { store, second, previous, receipt } = thread("report.md");
  const path = join(second.finalDir, "telemetry.yaml");
  const scan = selection(null, "codex", ["scout", "other", "writer"]);
  scan.attempts[0].harness_id = "claude";
  scan.attempts[2].attempt_id = "synth";
  scan.deep_scan_synthesis = { status: "succeeded", reducer_attempt_id: "synth", reason: null };
  store.writeYaml(path, scan);
  receipt("run-2", "synth");
  expect(await previous()).toEqual({ harness: "codex", profileId: "writer" });
  scan.attempts.pop();
  scan.deep_scan_synthesis = { status: "failed", reducer_attempt_id: null, reason: "no reducer" };
  store.writeYaml(path, scan);
  receipt("run-2", null);
  expect(await previous()).toBeNull();
  scan.attempts.pop();
  scan.deep_scan_synthesis = { status: "skipped", reducer_attempt_id: null, reason: "one scout" };
  store.writeYaml(path, scan);
  receipt("run-2", "a01");
  expect(await previous()).toEqual({ harness: "claude", profileId: "scout" });
});

function singleAttemptFacts(telemetry: RunTelemetry, kind: "answer" | "files" | null = "answer") {
  const { attempt_id, harness_id, outcome } = telemetry.attempts[0];
  const role = telemetry.deep_scan_synthesis ? "scout" : "candidate";
  const { status, deliverable_present } = outcome;
  const path = kind === "files" ? "final/files/manifest.json" : "final/answer.md";
  return RunFacts.parse({
    schema_version: SCHEMA_VERSION,
    run_id: telemetry.run_id,
    task_id: telemetry.task_id,
    mode: telemetry.mode,
    outcome: makeOutcomeFacts("succeeded"),
    deliverable: {
      present: kind !== null,
      kind,
      path: kind ? path : null,
      producer_attempt_id: kind ? attempt_id : null,
    },
    participants: {
      planners: 0,
      attempts: [{ attempt_id, harness_id, role, status, deliverable_present }],
    },
    gates: { configured: false, required: 0, total: 0, executed: false, state: "not_configured" },
    review: { state: "not_run", blockers: 0 },
    apply: {},
    generated_at: telemetry.generated_at,
  });
}

it("a try without a session can answer after another account left its capsule", async () => {
  const { store, second, previous, dir } = thread();
  const telemetry = selection("a01", "codex", ["b"]);
  store.writeYaml(join(second.finalDir, "run_facts.yaml"), singleAttemptFacts(telemetry));
  writeSessionCapsule(join(second.attemptsDir, "a01"), {
    harness: "codex",
    nativeSessionId: "old",
    holderProfileId: "a",
    cwd: dir,
    requestedModel: null,
    file: null,
    mtimeMs: null,
    sidecars: [],
  });
  const marks = [codexMark("a", "t1")];
  expect(await previous(marks)).toBeNull();
  expect(await previous(marks, "claude")).toEqual({ harness: "codex", profileId: null });
  store.writeYaml(join(second.finalDir, "telemetry.yaml"), telemetry);
  expect(await previous(marks)).toEqual({ harness: "codex", profileId: "b" });
});

function emptyAsk(kind: "answer" | "report", delivery: "answer" | "files" = "answer") {
  const { dir, store, first, second, priorTurns, previous } = thread(
    null,
    delivery === "files" ? null : "answer.md",
  );
  const a = { ...selection("a01", "codex", ["a"]), run_id: "run-1", task_id: "task-1" };
  if (delivery === "files") {
    a.mode = "agent";
    a.requested_access = "workspace_write";
    a.effective_access = "workspace_write";
  }
  const source = join(first.finalDir, "telemetry.yaml");
  store.writeYaml(source, a);
  store.writeYaml(join(first.finalDir, "run_facts.yaml"), singleAttemptFacts(a, delivery));
  // Deep Scan shares Ask's terminal facts. Supply the same stale mark for both.
  const scan = kind === "report";
  const b = selection(scan ? null : "a01", "codex", ["b"]);
  b.attempts[0].outcome.deliverable_present = false;
  if (scan)
    b.deep_scan_synthesis = { status: "skipped", reducer_attempt_id: null, reason: "one scout" };
  const heading = scan ? "# Deep scan synthesis\n\n### a01 / codex" : "# Answer";
  const checkpoint = join(second.finalDir, "telemetry.yaml");
  store.writeText(join(second.finalDir, `${kind}.md`), `${heading}\n\n(no output)\n`);
  store.writeYaml(checkpoint, b);
  store.writeYaml(join(second.finalDir, "run_facts.yaml"), singleAttemptFacts(b, null));
  const ctx = { priorTurns, laneCheckpoints: [codexMark("b"), codexMark("a", "t1")] };
  const resume = async (profileId: string) => {
    const lane = { harness: "codex", profileId };
    const sid = `native-${profileId}`;
    const req = await threadContinuityRequest(ctx, lane, true, store, dir, false, null, sid);
    return buildContinuation(req);
  };
  return { store, second, ctx, previous, resume, source, checkpoint };
}

it.each(["answer", "report"] as const)(
  "a start mark on an empty Ask %s cannot replace the last delivery",
  async (kind) => {
    const { store, second, ctx, previous, resume, source, checkpoint } = emptyAsk(kind);

    // Even if A's checkpoint was retired, the packet already has both receipts.
    const read = vi.spyOn(store, "readYaml");
    expect(await previous([codexMark("b")])).toEqual({ harness: "codex", profileId: "a" });
    expect(read.mock.calls.filter(([p]) => p.endsWith("telemetry.yaml"))).toEqual([[source]]);

    read.mockClear();
    const back = await resume("a");
    expect(back.disclosure).toMatchObject({
      kind: "packet",
      packetTurns: 1,
      laneSwitchedFrom: null,
    });
    expect(back.packetMarkdown).toContain("ask 2");
    expect(read.mock.calls).toEqual([[source], [join(second.finalDir, "run_facts.yaml")]]);
    read.mockClear();
    expect((await resume("b")).disclosure).toMatchObject({
      kind: "native_resume",
      laneSwitchedFrom: null,
    });
    expect(read.mock.calls).toEqual([[checkpoint]]);

    // A crash between the two runs left text but no terminal receipt.
    const gap = store.createRun("gap");
    store.writeText(join(gap.finalDir, "answer.md"), "Saved before the crash");
    ctx.priorTurns.splice(1, 0, { id: "gap", prompt: "interrupted", runId: gap.runId });
    expect(await previous(ctx.laneCheckpoints)).toBeNull();
  },
);

it.each([
  ["answer", "answer"],
  ["report", "answer"],
  ["answer", "files"],
] as const)(
  "resuming an empty Ask %s after Plan retired the account that delivered %s",
  async (kind, delivery) => {
    const { store, ctx, resume, source, checkpoint } = emptyAsk(kind, delivery);
    // Plan on A rejected the resume (RESUME_SESSION_MISSING), retiring A's mark.
    // B already holds the empty Ask. Only the failed Plan belongs in its packet.
    ctx.laneCheckpoints = [codexMark("b")];
    const plan = store.createRun("run-3");
    ctx.priorTurns.push({ id: "t3", prompt: "plan 3", runId: plan.runId });
    store.writeYaml(join(plan.finalDir, "run_facts.yaml"), {
      run_id: plan.runId,
      mode: "plan",
      outcome: makeOutcomeFacts("failed", { reason: "harness_failed", noChanges: true }),
      deliverable: { present: false, producer_attempt_id: null },
    });
    const read = vi.spyOn(store, "readYaml");
    const next = await resume("b");
    expect(next.disclosure).toMatchObject({
      kind: "packet",
      packetTurns: 1,
      laneSwitchedFrom: { harness: "codex", profileId: "a" },
    });
    expect(next.packetMarkdown).toContain("plan 3");
    expect(next.packetMarkdown).not.toContain("ask 2");
    expect(next.packetMarkdown).not.toContain("ANSWER OF run-1");
    expect(read.mock.calls.filter(([p]) => p.endsWith("telemetry.yaml"))).toEqual([
      [checkpoint],
      [source],
    ]);

    ctx.priorTurns.splice(1, 0, { id: "gap", prompt: "interrupted", runId: "gap" });
    read.mockClear();
    const unknown = await resume("b");
    expect(unknown.disclosure.laneSwitchedFrom).toBeNull();
    expect(unknown.packetMarkdown).toBe(next.packetMarkdown);
    expect(read.mock.calls).not.toContainEqual([source]);
  },
);

it("a file-only Agent delivery still counts without a text answer or checkpoint", async () => {
  const { store, second, previous, receipt } = thread(null);
  receipt("run-1", "a01");
  const b = selection("a01", "codex", ["b"]);
  b.mode = "agent";
  b.requested_access = "workspace_write";
  b.effective_access = "workspace_write";
  store.writeYaml(join(second.finalDir, "telemetry.yaml"), b);
  store.writeYaml(join(second.finalDir, "run_facts.yaml"), singleAttemptFacts(b, "files"));
  expect(await previous([codexMark("a", "t1")])).toEqual({ harness: "codex", profileId: "b" });
});

it("a legacy noChanges receipt without a mode keeps its mark", async () => {
  const { store, second, previous, receipt } = thread(null);
  receipt("run-1", "a01");
  store.writeYaml(join(second.finalDir, "run_facts.yaml"), {
    run_id: "run-2",
    outcome: { lifecycle: "succeeded", noChanges: true },
    deliverable: { present: false, producer_attempt_id: null },
  });
  const older = codexMark("a", "t1");
  expect(await previous([older, codexMark("b")])).toEqual({ harness: "codex", profileId: "b" });
  expect(await previous([older])).toEqual({ harness: "codex", profileId: "a" });
});

it("uses a migrated login's name in either order and leaves ambiguous marks alone", async () => {
  const { store, second, previous, receipt } = thread();
  receipt("run-2", "a01");
  store.writeYaml(join(second.finalDir, "telemetry.yaml"), selection("a01", "codex", [null]));
  const named = codexMark("named");
  const mirror = codexMark(null);
  const lane = { harness: "codex", profileId: "named" };
  expect(await previous([named, mirror])).toEqual(lane);
  expect(await previous([mirror, named], "claude")).toEqual(lane);
  expect(await previous([named, codexMark("other")])).toBeNull();
  expect(await previous([named, { ...mirror, harness: "claude" }])).toBeNull();
  expect(await previous([mirror])).toBeNull();
});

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
  store.writeYaml(join(second.finalDir, "telemetry.yaml"), selection("a01", "lane-b", [null]));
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
