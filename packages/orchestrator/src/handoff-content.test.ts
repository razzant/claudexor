/** Read the file and the prompt a new session gets, including the engine's framing. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import type { RunEvent } from "@claudexor/schema";
import { collectEvidenceIndexInput } from "./continuation-evidence-io.js";
import {
  buildEvidenceIndex,
  EVIDENCE_SECTION_BUDGET_BYTES,
  EVIDENCE_TOTAL_BUDGET_BYTES,
  readlessWorkOrder,
} from "./continuation-evidence.js";
import { rebriefedPrompt, tellLane } from "./inrun-continuity-thread.js";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";
import { RetainedAttemptOutput } from "./inrun-retained-output.js";
import { turnPrompt } from "./prompt-framing.js";
import { EXCHANGES_BUDGET_BYTES } from "./run-exchanges.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

const prompt = "  Keep this layout:\n\n\n  café 🍐  \n";
const output = "\tPreview:\r\n\n\n  東京\t \n\n";
const question = "  Which?\n\n\n  Indent here:\n";
const option = "Keep\n  both";
const id = { attempt_id: "a01", interaction_id: "ask" };
const session = { attempt_id: "a01", session_id: "s1", harness_id: "fake" };
const live = { message_id: "m1", text: "  Put it in green.\n\n\n  🟢\n" };

function row(seq: number | undefined, type: RunEvent["type"], payload: RunEvent["payload"]) {
  return { seq, type, payload, ts: "2026-01-01T00:00:00Z", run_id: "run-before", task_id: "t" };
}
const ask = row(11, "interaction.requested", {
  ...id,
  source_tool: "AskUserQuestion",
  questions: [{ id: "q", question, options: [{ label: option }] }],
  clarification: { session_id: "s1", tool_use_id: "call" },
});
const reply = (text: string, seq?: number) =>
  row(seq, "interaction.answered", {
    ...id,
    answer_count: 1,
    answers: [{ question_id: "q", free_text: text }],
  });
const received = row(15, "harness.event", {
  ...session,
  type: "tool_result",
  tool: { name: "AskUserQuestion", use_id: "call", status: "ok" },
});
const permission = [
  row(1, "interaction.requested", {
    attempt_id: "a01",
    interaction_id: "approval",
    source_tool: "item/commandExecution/requestApproval",
    questions: [{ id: "p", question: "PRIVATE-PERMISSION-QUESTION" }],
  }),
  row(2, "interaction.answered", {
    attempt_id: "a01",
    interaction_id: "approval",
    answer_count: 1,
    answers: [{ question_id: "p", free_text: "PRIVATE-PERMISSION-ANSWER" }],
  }),
];

function fixture(...rows: RunEvent[]) {
  const repoRoot = mkdtempSync(join(tmpdir(), "cx-handoff-"));
  roots.push(repoRoot);
  const store = new ArtifactStore(repoRoot, { claudexorDir: repoRoot });
  const before = store.createRun("run-before");
  const next = store.createRun("run-next");
  const speech = row(40, "harness.event", { ...session, type: "message", text: output });
  const events = [...permission, ...rows, speech];
  writeFileSync(before.eventsPath, events.map((event) => JSON.stringify(event) + "\n").join(""));
  writeFileSync(join(before.finalDir, "answer.md"), output);

  const thread = async (implementationTransport: "workspace" | "git_patch_envelope") => {
    const record = await tellLane({
      input: {
        repoRoot,
        prompt: "NOW",
        threadId: "thread",
        threadContinuity: {
          turnId: "t2",
          profileId: null,
          priorTurns: [{ id: "t1", prompt, runId: before.runId }],
          laneCheckpoints: [],
        },
      },
      harnessId: "fake",
      adapter: undefined,
      profileId: null,
      attemptId: "a01",
      resumes: false,
      store,
      contextDir: next.contextDir,
      repoRoot,
      route: { implementationTransport },
      anchor: null,
      emit: () => {},
      summary: async () => null,
    });
    expect(record?.told).toMatchObject({ kind: "packet", packetTurns: 1, summarized: false });
    const sent = turnPrompt(record, "NOW");
    if (implementationTransport === "git_patch_envelope") return sent;
    const path = join(next.contextDir, "THREAD.md");
    expect(sent).toContain(path);
    return readFileSync(path, "utf8");
  };

  const evidence = async (workOrder = prompt) => {
    const retainedOutput = new RetainedAttemptOutput(before.root, "a01").text();
    const route = { implementationTransport: "git_patch_envelope" };
    const whole = readlessWorkOrder(route, workOrder, "NOW");
    const input = collectEvidenceIndexInput(
      {
        runDir: before.root,
        attemptId: "a01",
        workOrder,
        workOrderInPrompt: !!whole,
        steering: [],
      },
      { cause: "transport", retainedOutput, diffStat: null },
    );
    const index = buildEvidenceIndex(input);
    const attemptDir = join(next.attemptsDir, "a01");
    const sent = await rebriefedPrompt({ attemptDir } as InRunContinuityDeps, 1, null, {
      originalPrompt: "NOW",
      notice: "Continue.",
      evidenceMarkdown: index.markdown,
      workOrder: whole,
    });
    const path = join(attemptDir, "continuation", "evidence-index-try1.md");
    const file = readFileSync(path, "utf8");
    expect(sent.prompt).toContain(path);
    expect(sent.prompt.endsWith(file)).toBe(true);
    expect(Buffer.byteLength(file)).toBeLessThanOrEqual(EVIDENCE_TOTAL_BUDGET_BYTES);
    return { file, summarized: index.summarized, retainedOutput, sent: sent.prompt };
  };
  return { thread, evidence, log: before.eventsPath };
}

const replies = ["first\n\n\nsecond", "first\n\nsecond", "  文字\n\n\n  café 🐾\r\n\tend \n"];
const entry = (text: string) => `1. ${question}\n   → ${text}\n   Offered: 1) ${option}\n\n`;

it.each(["workspace", "git_patch_envelope"] as const)(
  "preserves the recent turn and clarification in the next thread packet (%s)",
  async (route) => {
    for (const text of replies) {
      const packet = await fixture(ask, reply(text, 13), received).thread(route);
      expect(packet).toContain(`${entry(text)}**The assistant`);
      expect(packet).toContain(`**User asked:**\n\n${prompt}\n\n**While working,`);
      const end = route === "workspace" ? "" : "\n## The question to answer now\n\nNOW";
      expect(packet.endsWith(`**The assistant answered:**\n\n${output}\n${end}`)).toBe(true);
      expect(packet).not.toContain("PRIVATE-PERMISSION");
    }
  },
);

it("keeps the work order, clarification and speech in the next evidence packet", async () => {
  for (const text of replies) {
    const run = fixture(ask, reply(text, 13), received);
    const { file, summarized, retainedOutput } = await run.evidence();
    expect(summarized).toBe(false);
    expect(file).toContain(`${entry(text)}## Retained`);
    expect(file).toContain(`## Original work order\n\n${prompt}\n\n## Questions`);
    expect(retainedOutput).toContain(output);
    expect(file).toContain(`## Retained assistant output\n\n${retainedOutput}\n\n## Tool calls`);
    expect(file).not.toContain("PRIVATE-PERMISSION");
  }
});

it.each([5, 19])("keeps admission event %i and reply order despite late receipts", async (seq) => {
  const admitted = row(seq, "message.accepted", live);
  const exchange = [ask, reply("Use blue.", 13)];
  const rows = seq < 13 ? [admitted, ...exchange] : [...exchange, admitted];
  const { file } = await fixture(
    ...rows,
    row(22, "message.delivered", { ...live, attempt_id: "a01" }),
    row(25, "interaction.answer_discarded", { ...id, reason: "run_cancelled" }),
  ).evidence();
  expect(file).toContain("### run-before\n\nHistorical context");
  expect(file).toContain(`[reply event 13] ${question}\n   → Use blue. [the assistant never got`);
  const label = `### Message 1 (delivered) [run-before, admission event ${seq}]`;
  expect(file).toContain(`${label}\n\n${live.text}\n\n## Retained`);
  expect(file).not.toContain("PRIVATE-PERMISSION");
});

it("leaves order unknown without a reply sequence or an admission", async () => {
  const { file } = await fixture(
    ask,
    reply("Use blue."),
    row(22, "message.delivered", { ...live, attempt_id: "a01" }),
  ).evidence();
  expect(file).toContain("Without both numbers their order is unknown");
  expect(file).toContain("Use blue.");
  expect(file).toContain(live.text);
  expect(file).not.toMatch(/(?:reply|admission) event \d/);
});

it("keeps Unicode cuts, the exchange log and the complete readless work order", async () => {
  const work = `\uFEFF${"🪁".repeat(EVIDENCE_SECTION_BUDGET_BYTES / 4)}\n`;
  const { evidence, log } = fixture(
    row(4, "message.accepted", { message_id: "m1", text: "🌐".repeat(3000) }),
    row(5, "message.accepted", { message_id: "m2", text: "🟢".repeat(3000) }),
    ask,
    reply("🍐".repeat(900), 13),
    received,
  );
  const { file, summarized, sent } = await evidence(work);
  expect(summarized).toBe(true);
  expect(file).toContain(`the whole work order is ${Buffer.byteLength(work)} bytes`);
  expect(file).toContain("## Original work order\n\n\uFEFF🪁");
  expect(file).toContain("…[truncated]\n\n## Full evidence");
  expect(file).toContain(`- Event log: ${log}`);
  expect(file).toContain(`Event log: ${log}]`);
  expect(file).not.toContain("�");
  const list = file.slice(file.indexOf("Historical context"), file.indexOf("\n\n[Long questions"));
  expect(list).toContain("[reply event 13]");
  expect(list).toContain("🍐…");
  expect(Buffer.byteLength(list)).toBeLessThanOrEqual(EXCHANGES_BUDGET_BYTES);
  expect(sent).toContain(`The complete work order:\n\n${work}\n\nEarlier work`);
});
