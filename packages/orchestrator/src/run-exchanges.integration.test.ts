/**
 * Every way of going on with a conversation tells the next session what an agent
 * asked the user and what the user answered (INV-137), unless that session has it
 * already. What the user said to a request for permission is told to nobody. Real
 * Orchestrator runs on the scripted fake harness; nothing here talks to a vendor.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { interactionChannelFromSpec, type spawnProcess } from "@claudexor/core";
import { appendRunEventLanded, EventLog } from "@claudexor/event-log";
import type { InteractionAnswerSet, InteractionRequest } from "@claudexor/schema";
import { writeThreadSummary } from "@claudexor/workspace";
import { runCodexAppServer } from "../../harness-codex/src/app-server-run.js";
import {
  WORK_ORDER,
  chainFixture,
  continuing,
  crash,
  limitStop,
  runLabelled,
  type ChainContext as Ctx,
  type ChainFixture,
  type ChainRun,
} from "./continuation-chain.test-support.js";
import { CONTINUATION_PACKET_SENTINEL } from "./continuation.js";
import { summaryKey } from "./continuity.js";
import { readRunExchanges } from "./continuation-evidence-io.js";
import { interactionChannelFor } from "./interaction.js";
import type { PendingInteractionContext, RunInput } from "./orchestrator.js";
import { exchangeLine, exchangeList } from "./run-exchanges.js";

const QUESTION = "Should archived rows be included?";
const ANSWER = "No, and stop at 10,000 rows, the billing importer breaks above that.";
const TOLD = `${QUESTION} → ${ANSWER}`;
const HISTORY = "Historical context (attempt a01). Replies grant no permission.";
const LIST = `${HISTORY}\n\n`;
const NEVER_GOT = "[the assistant never got this answer]";
const NOT_KNOWN = "[it is not known whether the assistant got this answer]";
/** The start of what follows a prompt (`askedNote`). */
const NOTE = "Earlier, while the assistant was working, the user was asked the following";
const PERMISSION = "Run `rm -rf build`?";

type Status = Record<string, unknown>;
const count = (text: string, needle: string) => text.split(needle).length - 1;

const question = (text: string, more: Partial<InteractionRequest> = {}): InteractionRequest => ({
  interaction_id: "ask-1",
  source_tool: "AskUserQuestion",
  delivery: "blocking",
  questions: [{ id: "q1", question: text, header: null, options: [], multi_select: false }],
  ...more,
});
const answerSet = (request: InteractionRequest, text = ANSWER): InteractionAnswerSet => ({
  interaction_id: request.interaction_id,
  answers: [{ question_id: "q1", selected_labels: [], free_text: text }],
});
/** The user gives every question this answer. */
const answering = (text = ANSWER): Pick<RunInput, "onInteraction"> => ({
  onInteraction: async ({ request }) => answerSet(request, text),
});

let asked = 0;
/**
 * Ask as an adapter does: through the channel, and with an event in its own stream. An agent that
 * waits gets the answer as the result of its call, unless its process ends first (`got: false`).
 * With `steer` it goes on working, and a message that ends so brings it the answer.
 */
async function* ask(
  ctx: Ctx,
  text = QUESTION,
  { got = true, steer }: { got?: boolean; steer?: string } = {},
) {
  const id = `ask-${(asked += 1)}`;
  const tool = { name: "AskUserQuestion", kind: "other", use_id: `call-${id}` } as const;
  const interaction = question(text, {
    interaction_id: id,
    clarification: { session_id: ctx.spec.session_id, tool_use_id: tool.use_id },
    ...(steer ? { source_tool: "request_user_input_async", delivery: "async" } : {}),
  });
  if (!steer) yield ctx.emit({ type: "tool_call", tool });
  const answer = interactionChannelFromSpec(ctx.spec)!.request(interaction);
  yield ctx.emit({ type: "interaction_requested", interaction });
  if (!(await answer)) return;
  if (steer) {
    const message = { interaction_id: id, message_id: `interaction-answer:${id}` };
    yield status(ctx, { code: "interaction_answer_steer", ...message, outcome: steer });
  } else if (got) yield ctx.emit({ type: "tool_result", tool: { ...tool, status: "ok" } });
}
/** A request for permission has no mark of an ordinary question. */
async function* askPermission(ctx: Ctx) {
  const interaction = question(PERMISSION, {
    interaction_id: `ask-${(asked += 1)}`,
    source_tool: "item/commandExecution/requestApproval",
  });
  const answer = interactionChannelFromSpec(ctx.spec)!.request(interaction);
  yield ctx.emit({ type: "interaction_requested", interaction });
  await answer;
}

const started = (ctx: Ctx, sid?: string) => {
  if (sid) ctx.seed(sid);
  return ctx.emit({ type: "started", payload: sid ? { native_session_id: sid } : {} });
};
const status = (ctx: Ctx, payload: Status) => ctx.emit({ type: "status", payload });
function* done(ctx: Ctx, text = "Done") {
  yield ctx.emit({ type: "message", text, final: true });
  yield ctx.emit({ type: "completed" });
}
function* exhausted(ctx: Ctx) {
  yield ctx.emit({
    type: "context",
    context: {
      kind: "capacity_exhausted",
      cause: "repeated_refill",
      native_code: null,
      trigger: "auto",
      pre_tokens: null,
    },
  });
  yield ctx.emit({ type: "completed" });
}
const promptsOf = (f: ChainFixture, label: string) =>
  f.spawns.filter((spawn) => spawn.label === label).map((spawn) => spawn.prompt);

/** A thread on the accounts a and b. As in the daemon's store, an account goes on in the session
 * it has, and its checkpoint is the last message to which that session gave the final answer. */
function threadOn(f: ChainFixture) {
  const turns: { id: string; prompt: string; runId: string | null }[] = [];
  const sessions = new Map<string, string>();
  const checkpoints = new Map<string, string>();
  const send = async (account: "a" | "b", input: Partial<RunInput> = {}) => {
    const id = `t${turns.length + 1}`;
    const session = sessions.get(account);
    const ran = await runLabelled(f, id, {
      ...answering(),
      mode: "ask",
      access: "readonly",
      prompt: `PROMPT-OF-${id}`,
      credentialProfileId: account,
      threadId: "th-1",
      threadContinuity: {
        turnId: id,
        profileId: account,
        priorTurns: [...turns],
        laneCheckpoints: [...checkpoints].map(([profileId, turnId]) => ({
          harness: "fake",
          profileId,
          turnId,
        })),
      },
      resumeSessions: session ? { fake: { sessionId: session, profileId: account } } : {},
      onSessionObserved: (_harness, sid) => void sessions.set(account, sid),
      onSessionAnswered: () => void checkpoints.set(account, id),
      ...input,
    });
    turns.push({ id, prompt: `PROMPT-OF-${id}`, runId: ran.result.runId });
    const file = join(ran.result.runDir, "context", "THREAD.md");
    return { ...ran, record: existsSync(file) ? readFileSync(file, "utf8") : "" };
  };
  return { turns, send };
}

describe("a later message of the thread", () => {
  it("on another account is told the exchange in full, and nothing of a permission", async () => {
    const f = chainFixture({ profiles: ["a", "b"], interactive: true }, async function* (ctx) {
      yield started(ctx, `sid-${ctx.profile}`);
      if (ctx.label === "t1") {
        yield* askPermission(ctx);
        yield* ask(ctx);
      }
      yield* done(ctx, `ANSWER-OF-${ctx.label}`);
    });
    const { send } = threadOn(f);
    await send("a");
    const { record } = await send("b");
    expect(record).toContain(
      `**User asked:**\n\nPROMPT-OF-t1\n\n**While working, the assistant asked the user:**\n\n${LIST}1. ${TOLD}\n\n**The assistant answered:**\n\n`,
    );
    expect(record).not.toContain("rm -rf");
  });

  it("in the same session is told only what it may lack, and that once", async () => {
    const f = chainFixture({ profiles: ["a"], interactive: true }, async function* (ctx) {
      yield started(ctx, "sid-a");
      if (ctx.label === "t1") yield* ask(ctx);
      if (ctx.label === "t2") yield* ask(ctx, "Which time zone?", { steer: "not_active" });
      if (ctx.label === "t3") yield* ask(ctx, "Which sheet?", { got: false });
      yield* done(ctx);
    });
    const { send } = threadOn(f);
    const records: string[] = [];
    for (let n = 1; n <= 5; n += 1) records.push((await send("a", answering(`REPLY-${n}`))).record);
    expect(f.spawns.map((spawn) => spawn.resume)).toEqual([null, ...Array(4).fill("sid-a")]);
    const section = "## Answers possibly missing from the retained history\n\n";
    expect(records[0]).toBe("");
    expect(records[1]).toBe("");
    expect(records[2]).toContain(`${section}${NOTE}`);
    expect(records[2]).toContain(`\n\n1. Which time zone? → REPLY-2 ${NEVER_GOT}\n`);
    expect(records[3]).toContain(`\n\n1. Which sheet? → REPLY-3 ${NOT_KNOWN}\n`);
    expect(records[3]).not.toContain("Which time zone?");
    expect(records[4]).toBe("");
    // The record is a file the prompt names; the prompt of an unchanged thread says nothing.
    expect(f.spawns[2]!.prompt).toContain("THREAD.md");
    for (const n of [1, 4]) expect(f.spawns[n]!.prompt).toBe(`PROMPT-OF-t${n + 1}`);
  });

  it("keeps the exchange of a summarized turn beside the saved summary, without another pass", async () => {
    const summary = { seen: [] as string[] };
    const f = chainFixture({ profiles: ["a", "b"], interactive: true }, async function* (ctx) {
      yield started(ctx);
      if (ctx.prompt.includes("successor agent")) {
        summary.seen.push(ctx.prompt);
        return yield* done(ctx, "UNEXPECTED SUMMARY");
      }
      if (ctx.label === "t1") yield* ask(ctx);
      yield* done(ctx, `ANSWER-OF-${ctx.label}`);
    });
    const { turns, send } = threadOn(f);
    await send("a");
    // Six long prompts outgrow the packet, so it collapses the turns 1 and 2.
    for (let n = 2; n <= 7; n += 1)
      turns.push({ id: `t${n}`, prompt: `PROMPT-OF-t${n} ${"f".repeat(6144)}`, runId: null });
    /** The record of the next message on account b, which has no session yet. */
    const record = async () => {
      const told = (await send("b", { resumeSessions: {} })).record;
      turns.pop();
      return told;
    };
    // Saved for the same two turns. No summary contains an exchange.
    const collapsed = [{ id: "t1" }, { id: "t2" }];
    writeThreadSummary(f.root, "th-1", summaryKey(collapsed), "SUMMARY-WITHOUT-THE-ANSWER");

    const lines = await record();
    expect(lines).toContain("## Earlier conversation (summary)\n\nSUMMARY-WITHOUT-THE-ANSWER\n");
    expect(lines).toContain(
      `- Turn 1 — user: PROMPT-OF-t1 · assistant asked: ${HISTORY} ${TOLD} · assistant`,
    );
    expect(lines).not.toContain("- Turn 2 — user:");
    expect(await record()).toContain(TOLD);
    expect(summary.seen).toEqual([]);
  });
});

describe("another account after a limit in the middle of the run", () => {
  it("is told the exchange once, in the evidence index, and nothing of a permission", async () => {
    const f = chainFixture({ profiles: ["a", "b"], interactive: true }, async function* (ctx) {
      yield started(ctx);
      if (ctx.nth > 1) return yield* done(ctx);
      yield* askPermission(ctx);
      yield* ask(ctx);
      yield ctx.emit({ type: "message", text: "Exporting without the archived rows." });
      yield* limitStop(ctx.emit);
    });
    const a = await runLabelled(f, "A", { ...answering(), inPlace: true });
    expect(a.receipts).toMatchObject([{ carrier: "packet" }]);
    const [, second] = f.spawns;
    expect(second).toMatchObject({ profile: "b", resume: null });
    expect(second!.prompt).toContain(`## Questions it asked the user\n\n${LIST}1. ${TOLD}\n\n`);
    expect(count(second!.prompt, ANSWER)).toBe(1);
    expect(second!.prompt).not.toContain("rm -rf");
  });

  it("is told an answer that its moved session never got", async () => {
    const f = chainFixture({ profiles: ["a", "b"], interactive: true }, async function* (ctx) {
      yield started(ctx, "sid-A");
      if (ctx.nth > 1) return yield* done(ctx);
      yield* ask(ctx);
      yield* ask(ctx, "Which time zone for dates?", { steer: "not_active" });
      yield* limitStop(ctx.emit);
    });
    const a = await runLabelled(f, "A", { ...answering("UTC"), inPlace: true });
    expect(a.receipts).toMatchObject([{ carrier: "native_moved" }]);
    const [, second] = f.spawns;
    expect(second).toMatchObject({ profile: "b", resume: "sid-A" });
    expect(second!.prompt).toContain(NOTE);
    expect(second!.prompt).toContain(`\n\n1. Which time zone for dates? → UTC ${NEVER_GOT}`);
    // The session holds the other exchange itself.
    expect(second!.prompt).not.toContain(QUESTION);
  });

  it.each(["native", "native_moved"])(
    "%s dates a pending correction and reply",
    async (carrier) => {
      let source!: PendingInteractionContext;
      const profiles = carrier === "native" ? ["a"] : ["a", "b"];
      const f = chainFixture({ profiles, interactive: true }, async function* (ctx) {
        yield started(ctx, "sid-A");
        if (ctx.nth > 1 || ctx.label === "B") return yield* done(ctx);
        yield* ask(ctx);
        yield* ask(ctx, "Which color?", { steer: "not_active" });
        const log = join(ctx.spec.input_file_dir!, "..", "events.jsonl");
        await appendRunEventLanded(log, source.runId, source.taskId, "message.accepted", {
          message_id: "correction",
          text: "Use green.",
        });
        yield* limitStop(ctx.emit);
      });
      const a = await runLabelled(f, "A", {
        inPlace: true,
        continuation: { retain: true },
        onInteraction: async (ctx) => {
          source = ctx;
          return answerSet(ctx.request, "Use blue.");
        },
      });
      const reply = a.events.filter((e) => e.type === "interaction.answered").at(-1)!.seq!;
      const admitted = a.events.find((e) => e.type === "message.accepted")!.seq!;
      const resumed =
        carrier === "native"
          ? await runLabelled(f, "B", { inPlace: true, continuation: continuing(a, WORK_ORDER) })
          : a;
      expect(resumed.receipts).toMatchObject([{ carrier, inputDelivery: "uncertain" }]);
      const next = f.spawns[1]!;
      expect(next.resume).toBe("sid-A");
      expect(next.prompt).toContain(`[${a.result.runId}, admission event ${admitted}]\nUse green.`);
      expect(next.prompt).toContain(`[reply event ${reply}] Which color? → Use blue. ${NEVER_GOT}`);
      expect(next.prompt).toContain("within the same run. Higher numbers came later.");
      expect(next.prompt).not.toContain(QUESTION);
      expect(count(next.prompt, "Use green.")).toBe(1);
    },
  );

  it("before any work gets the same prompt with every answer so far, in one note", async () => {
    const f = chainFixture({ profiles: ["a", "b", "c"], interactive: true }, async function* (ctx) {
      yield started(ctx);
      if (ctx.profile === "c") return yield* done(ctx);
      yield* ask(ctx, `Question of ${ctx.profile}?`, { steer: "delivered" });
      yield* limitStop(ctx.emit);
    });
    const { send } = threadOn(f);
    await send("a", { ...answering("YES"), credentialProfileId: null });
    const [first, second, third] = f.spawns;
    expect(f.spawns.map(({ profile, resume }) => [profile, resume])).toEqual([
      ["a", null],
      ["b", null],
      ["c", null],
    ]);
    const noted = (list: string) => new RegExp(`^${first!.prompt}\n\n${NOTE}[^\n]+\n\n${list}$`);
    expect(first!.prompt).toBe("PROMPT-OF-t1");
    expect(second!.prompt).toMatch(noted("1\\. Question of a\\? → YES"));
    expect(third!.prompt).toMatch(
      noted("1\\. Question of a\\? → YES\n2\\. Question of b\\? → YES"),
    );
  });
});

describe("a run that continues another one", () => {
  it("orders another candidate's reply and correction by first record and admission", async () => {
    let source!: PendingInteractionContext;
    const message = { message_id: "correction", text: "Use green." };
    const f = chainFixture({ profiles: ["a"], interactive: true }, async function* (ctx) {
      const other = ctx.cwd.includes(`${sep}a02${sep}`);
      yield started(ctx, other ? "sid-a02" : "sid-a01");
      if (ctx.label === "B") return yield* done(ctx);
      if (other) {
        yield* askPermission(ctx);
        yield* ask(ctx, "Which color?", { got: false });
        const log = join(ctx.spec.input_file_dir!, "..", "events.jsonl");
        const { runId, taskId, request } = source;
        await appendRunEventLanded(log, runId, taskId, "message.accepted", message);
        await appendRunEventLanded(log, runId, taskId, "message.delivered", {
          ...message,
          attempt_id: "a02",
        });
        // A delivery receipt alone cannot establish when the user sent a message.
        await appendRunEventLanded(log, runId, taskId, "message.delivered", {
          message_id: "older-log",
          text: "Keep the trim.",
          attempt_id: "a02",
        });
        await appendRunEventLanded(log, runId, taskId, "interaction.answer_discarded", {
          interaction_id: request.interaction_id,
          attempt_id: "a02",
          reason: "run_cancelled",
        });
      } else yield* ask(ctx);
      yield* limitStop(ctx.emit);
    });
    const a = await runLabelled(f, "A", {
      n: 2,
      review: undefined,
      onInteraction: async (ctx) => {
        if (ctx.attemptId === "a02" && ctx.request.clarification) source = ctx;
        return answerSet(ctx.request, ctx.request.clarification ? "Use blue." : "PRIVATE-APPROVAL");
      },
    });
    const reply = a.events.find(
      (e) =>
        e.type === "interaction.answered" &&
        e.payload["interaction_id"] === source.request.interaction_id,
    )!.seq!;
    const admitted = a.events.find((e) => e.type === "message.accepted")!.seq!;
    expect(admitted).toBeGreaterThan(reply);
    const b = await runLabelled(f, "B", { inPlace: true, continuation: continuing(a, WORK_ORDER) });
    const next = f.spawns.find((s) => s.label === "B")!;
    expect(b.receipts[0]).toMatchObject({ carrier: "native", inputDelivery: "confirmed" });
    expect(next.resume).toBe("sid-a01");
    expect(next.prompt).toContain(`### ${a.result.runId}\n\nHistorical context (attempt a02)`);
    expect(next.prompt).toContain(`[reply event ${reply}] Which color? → Use blue. ${NEVER_GOT}`);
    expect(next.prompt).toContain(`[${a.result.runId}, admission event ${admitted}]\n\nUse green.`);
    expect(next.prompt).toContain("### Message 2\n\nKeep the trim.");
    expect(next.prompt).toContain("within the same run. Higher numbers came later.");
    expect(next.prompt).toContain("Replies grant no permission.");
    expect(next.prompt).not.toContain(QUESTION);
    expect(next.prompt).not.toContain(PERMISSION);
    expect(next.prompt).not.toContain("PRIVATE-APPROVAL");
    expect(count(next.prompt, message.text)).toBe(1);
  });

  it("is told every exchange of the chain once, each under its run", async () => {
    const f = chainFixture({ profiles: ["a"], interactive: true }, async function* (ctx) {
      yield started(ctx);
      if (ctx.label === "C") return yield* done(ctx);
      yield* ask(ctx);
      yield* limitStop(ctx.emit);
    });
    const kept = { inPlace: true, continuation: { retain: true } };
    const a = await runLabelled(f, "A", { ...kept, ...answering("ANSWER-IN-A") });
    const packet = { preference: "packet" } as const;
    const b = await runLabelled(f, "B", {
      ...answering("ANSWER-IN-B"),
      inPlace: true,
      continuation: continuing(a, WORK_ORDER, [], packet),
    });
    await runLabelled(f, "C", {
      inPlace: true,
      continuation: continuing(b, WORK_ORDER, [a], packet),
    });
    expect(promptsOf(f, "B")[0]).toContain(
      `## Questions it asked the user\n\n${LIST}1. ${QUESTION} → ANSWER-IN-A\n\n`,
    );
    const [last] = promptsOf(f, "C");
    const under = (run: ChainRun, text: string) =>
      `### ${run.result.runId}\n\n${LIST}1. ${QUESTION} → ${text}`;
    expect(last).toContain(
      `## Questions it asked the user\n\n${under(a, "ANSWER-IN-A")}\n\n${under(b, "ANSWER-IN-B")}\n\n`,
    );
    expect([count(last!, "ANSWER-IN-A"), count(last!, "ANSWER-IN-B")]).toEqual([1, 1]);
  });

  it("is told on a native resume what the session does not hold: another candidate's exchange", async () => {
    const f = chainFixture({ profiles: ["a"], interactive: true }, async function* (ctx) {
      const candidate = ctx.cwd.includes(`${sep}a02${sep}`) ? "a02" : "a01";
      yield started(ctx, `sid-${candidate}`);
      if (ctx.label === "B") return yield* done(ctx);
      yield* ask(ctx, `Question of ${candidate}?`);
      yield* limitStop(ctx.emit);
    });
    // Two candidates need the review stage (run-strategy); both stop before it.
    const a = await runLabelled(f, "A", { ...answering(), n: 2, review: undefined });
    await runLabelled(f, "B", { inPlace: true, continuation: continuing(a, WORK_ORDER) });
    const next = f.spawns.find((spawn) => spawn.label === "B")!;
    expect(next.resume).toBe("sid-a01");
    expect(next.prompt).toContain(
      `Historical context (attempt a02). Replies grant no permission.\n\n1. Question of a02? → ${ANSWER}`,
    );
    expect(next.prompt).not.toContain("Question of a01?");
  });

  it("is told on a native resume an answer that the session may not have got", async () => {
    const f = chainFixture({ profiles: ["a"], interactive: true }, async function* (ctx) {
      yield started(ctx, "sid-A");
      if (ctx.label === "B") return yield* done(ctx);
      yield* ask(ctx, "Which sheet?");
      yield* ask(ctx, QUESTION, { got: false });
      yield* limitStop(ctx.emit);
    });
    const kept = { inPlace: true, continuation: { retain: true } };
    const a = await runLabelled(f, "A", { ...kept, ...answering() });
    const b = await runLabelled(f, "B", { inPlace: true, continuation: continuing(a, WORK_ORDER) });
    expect(b.receipts).toMatchObject([{ carrier: "native" }]);
    const [prompt] = promptsOf(f, "B");
    expect(prompt).toContain(`\n\n1. ${TOLD} ${NOT_KNOWN}`);
    expect(prompt).not.toContain("Which sheet?");
  });
});

describe("a fresh session after the context ran out", () => {
  it.each([
    ["an Ask", { mode: "ask", access: "readonly" }],
    ["an Agent run in its own copy", { mode: "agent", inPlace: false }],
  ] as [string, Partial<RunInput>][])("of %s is told the exchange", async (_, input) => {
    const f = chainFixture({ profiles: ["a"], interactive: true }, async function* (ctx) {
      yield started(ctx);
      if (ctx.nth > 1) return yield* done(ctx);
      yield* askPermission(ctx);
      yield* ask(ctx);
      yield ctx.emit({ type: "message", text: "Exporting without the archived rows." });
      yield* exhausted(ctx);
    });
    await runLabelled(f, "A", { ...input, ...answering() });
    const [, second] = f.spawns;
    expect(second!.prompt).toContain(CONTINUATION_PACKET_SENTINEL);
    expect(second!.prompt).toContain(NOTE);
    expect(second!.prompt.endsWith(`\n\n1. ${TOLD}`)).toBe(true);
    expect(count(second!.prompt, ANSWER)).toBe(1);
    expect(second!.prompt).not.toContain("rm -rf");
  });

  it("of a continued run is told each exchange once", async () => {
    const f = chainFixture({ profiles: ["a"], interactive: true }, async function* (ctx) {
      yield started(ctx, "sid-A");
      if (ctx.label === "B" && ctx.nth > 1) return yield* done(ctx);
      yield* ask(ctx);
      yield* ctx.label === "A" ? limitStop(ctx.emit) : exhausted(ctx);
    });
    const kept = { inPlace: true, continuation: { retain: true } };
    const a = await runLabelled(f, "A", { ...kept, ...answering("ANSWER-IN-A") });
    await runLabelled(f, "B", {
      ...answering(),
      mode: "ask",
      access: "readonly",
      continuation: continuing(a, WORK_ORDER),
    });
    const [, second] = promptsOf(f, "B");
    expect(second).toContain(`${QUESTION} → ANSWER-IN-A`);
    expect(second).toContain(TOLD);
    expect([count(second!, ANSWER), count(second!, "ANSWER-IN-A")]).toEqual([1, 1]);
  });
});

describe("a later step of the same run", () => {
  /** Runs in the workspace after each round, and passes once the second one has worked. */
  const passesOnceDone = {
    program: process.execPath,
    args: ["-e", "process.exit(+!require('node:fs').existsSync('done.txt'))"],
    envAllowlist: [],
  };
  it.each<[string, Partial<RunInput>, string | undefined]>([
    ["on the fallback model", { mode: "ask", access: "readonly" }, "m2"],
    ["that repairs a failed check", { inPlace: true, attempts: 2, tests: [passesOnceDone] }, ""],
    ["of a Plan that merges a Council's drafts", { mode: "plan", council: true, n: 2 }, ""],
  ])("%s is told the exchange once", async (_, input, fallbackModel) => {
    const options = { profiles: ["a"], fallbackModel: fallbackModel || undefined };
    const f = chainFixture({ ...options, interactive: true }, async function* (ctx) {
      yield started(ctx, `sid-${ctx.nth}`);
      if (ctx.nth === 1) {
        yield* askPermission(ctx);
        yield* ask(ctx);
        if (fallbackModel) return yield* crash(ctx.emit);
      }
      if (ctx.spec.access !== "readonly") {
        const file = ctx.nth === 1 ? "draft.txt" : "done.txt";
        writeFileSync(join(ctx.cwd, file), "work\n");
        yield ctx.emit({ type: "file_change", payload: { path: file } });
      }
      yield* done(ctx, "# Plan\n\nExport the rows.");
    });
    const { result } = await runLabelled(f, "A", { ...input, ...answering() });
    expect(result.lifecycle, result.summary).toBe("succeeded");
    expect(f.spawns.map(({ resume }) => resume)).toEqual([null, null]);
    const [, second] = f.spawns;
    expect(second!.prompt).toContain(NOTE);
    expect(second!.prompt).toContain(`\n\n1. ${TOLD}`);
    expect(count(second!.prompt, ANSWER)).toBe(1);
    expect(second!.prompt).not.toContain("rm -rf");
  });

  it("another harness that plans instead of the failed one is told the exchange", async () => {
    const f = chainFixture(
      { profiles: [], others: ["one", "two"], interactive: true },
      async function* (ctx) {
        yield started(ctx);
        if (ctx.nth > 1) return yield* done(ctx, "# Plan\n\nExport the rows.");
        yield* ask(ctx);
        yield* crash(ctx.emit);
      },
    );
    const { result } = await runLabelled(f, "A", {
      ...answering(),
      mode: "plan",
      harnesses: ["one", "two"],
      primaryHarness: "one",
      models: undefined,
    });
    expect(result.lifecycle, result.summary).toBe("succeeded");
    expect(f.spawns.map(({ harness }) => harness)).toEqual(["one", "two"]);
    expect(f.spawns[1]!.prompt.endsWith(`\n\n1. ${TOLD}`)).toBe(true);
  });
});

it("candidates that work side by side are told nothing of each other's exchanges, a reviewer nothing at all, and a synthesis both", async () => {
  let landed!: () => void;
  /** The first candidate has its answer before the second one goes on with another account. */
  const answered = new Promise<void>((resolve) => (landed = resolve));
  const options = { profiles: ["a", "b"], reviewers: ["reviewer"], interactive: true };
  const f = chainFixture(options, async function* (ctx) {
    const at = (id: string) => ctx.cwd.includes(`${sep}${id}${sep}`);
    const candidate = ["a02", "synth"].find(at) ?? "a01";
    yield started(ctx);
    if (ctx.harness === "reviewer") return yield* done(ctx, "```json\n[]\n```");
    if (candidate === "a01") {
      yield* ask(ctx, "Question of a01?");
      landed();
    } else if (
      candidate === "a02" &&
      !f.spawns.some((other) => other.cwd === ctx.cwd && other.nth < ctx.nth)
    ) {
      await answered;
      yield* ask(ctx, "Question of a02?");
      return yield* limitStop(ctx.emit);
    }
    writeFileSync(join(ctx.cwd, `${candidate}.txt`), "work\n");
    yield ctx.emit({ type: "file_change", payload: { path: `${candidate}.txt` } });
    yield* done(ctx);
  });
  await runLabelled(f, "A", { ...answering(), n: 2, review: undefined, synthesis: "always" });
  const told = f.spawns.filter(({ prompt }) =>
    /Question of a0[12]\?|billing importer/.test(prompt),
  );
  expect(told).toMatchObject([
    { harness: "fake", profile: "b", cwd: expect.stringContaining(`${sep}a02${sep}`) },
    { harness: "fake", cwd: expect.stringContaining(`${sep}synth${sep}`) },
  ]);
  expect(told[0]!.prompt).toContain(
    `Historical context (attempt a02). Replies grant no permission.\n\n1. Question of a02? → ${ANSWER}`,
  );
  expect(told[0]!.prompt).not.toContain("Question of a01?");
  expect(told[1]!.prompt).toContain(`1. Question of a01? (attempt a01) → ${ANSWER}`);
  expect(told[1]!.prompt).toContain(`2. Question of a02? (attempt a02) → ${ANSWER}`);
  expect(f.spawns.map(({ harness }) => harness)).toContain("reviewer");
}, 120_000);

/** A Codex app-server that asks permission to change a file, then asks the user a question
 * and goes on working. It stands for the vendor; the real adapter translates it. */
function codexPeer(cwd: string): typeof spawnProcess {
  return async function* (_bin, _args, options = {}) {
    const frames: string[] = [];
    let wake: (() => void) | undefined;
    let stopped = false;
    let close!: () => void;
    const closed = new Promise<void>((resolve) => (close = resolve));
    const push = (frame: Status) => {
      frames.push(JSON.stringify(frame));
      wake?.();
    };
    const inTurn = { threadId: "root", turnId: "turn-1" };
    const item = (method: string, about: Status) =>
      push({ method, params: { ...inTurn, item: about } });
    const turn = (method: string, more: Status = {}) =>
      push({ method, params: { threadId: "root", turn: { id: "turn-1", ...more } } });
    const changes = [{ path: join(cwd, "prices.csv"), kind: { type: "add" }, diff: "" }];
    const title = "Who should receive the launch update?";
    const replies: Record<string, Status> = {
      initialize: {},
      "thread/start": { thread: { id: "root" } },
      "turn/start": { turn: { id: "turn-1" } },
      "turn/steer": { turnId: "turn-1" },
      "thread/read": { thread: { status: { type: "idle" } } },
      "thread/goal/get": { goal: null },
      "thread/backgroundTerminals/list": { data: [] },
    };
    options.onSpawn?.({
      write(line) {
        const frame = JSON.parse(line) as { id?: unknown; method?: string; params?: Status };
        const reply = replies[frame.method ?? ""];
        if (reply) push({ id: frame.id, result: reply });
        if (frame.method === "turn/start") {
          turn("turn/started");
          item("item/started", { id: "patch", type: "fileChange", changes });
          const params = { ...inTurn, itemId: "patch" };
          push({ id: "approval", method: "item/fileChange/requestApproval", params });
        }
        if (frame.id === "approval")
          item("item/completed", {
            ...{ id: "audience", type: "agentMessage", text: title, delivery: "async" },
            questions: [{ title, options: ["Internal team", "Customers"] }],
          });
        if (frame.method === "turn/steer") {
          const { clientUserMessageId: clientId, input: content } = frame.params!;
          item("item/completed", { id: "echo", type: "userMessage", clientId, content });
          item("item/completed", {
            id: "said",
            type: "agentMessage",
            text: "Writing it for them.",
          });
          turn("turn/completed", { status: "completed", items: [] });
        }
      },
      end() {
        stopped = true;
        close();
        wake?.();
      },
      closed,
    });
    while (!stopped || frames.length) {
      if (frames.length) yield { type: "stdout", line: frames.shift()! };
      else await new Promise<void>((resolve) => (wake = resolve));
    }
    yield { type: "exit", code: 0, signal: null, durationMs: 0 };
  };
}

it("passes on the answer that Codex got as its next message, and not a refused permission", async () => {
  const requests: InteractionRequest[] = [];
  const f = chainFixture({ profiles: ["a", "b"], interactive: true }, async function* (ctx) {
    if (ctx.nth > 1) {
      yield started(ctx);
      return yield* done(ctx);
    }
    const native = runCodexAppServer({
      ...{ bin: "codex", args: [], env: {}, pollIntervalMs: 5 },
      spec: ctx.spec,
      spawn: codexPeer(ctx.cwd),
    });
    for await (const event of native) if (event.type !== "completed") yield ctx.emit(event);
    yield* limitStop(ctx.emit);
  });
  const run = await runLabelled(f, "A", {
    inPlace: true,
    onInteraction: async ({ request }) => {
      requests.push(request);
      return {
        interaction_id: request.interaction_id,
        answers: request.questions.map(({ id }) => ({
          question_id: id,
          selected_labels: request.clarification ? [] : ["Decline"],
          free_text: request.clarification ? "Second, only on Mondays" : null,
        })),
      };
    },
  });
  expect(requests.map(({ clarification }) => clarification?.tool_use_id)).toEqual([
    undefined,
    "audience",
  ]);
  const codes = run.events.map((event) => (event.payload["payload"] as Status)?.["code"]);
  expect(codes).toContain("live_input_delivered");
  const { prompt } = f.spawns[1]!;
  expect(prompt).toContain(
    `## Questions it asked the user\n\n${LIST}1. Who should receive the launch update? → Second, only on Mondays\n   Offered: 1) Internal team | 2) Customers\n\n`,
  );
  expect(count(prompt, "Second, only on Mondays")).toBe(1);
  expect(count(prompt, "Customers")).toBe(1);
  expect(prompt).not.toContain("Decline");
  expect(prompt).not.toContain("### Message 1");
});

describe("the rows of the real channel", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }, 0);

  type Reply = InteractionAnswerSet | null;
  /** What is told after a reply from the surface, possibly after the wait is over. */
  async function toldAfter(
    reply: (request: InteractionRequest) => Reply,
    how: { ends?: "expired" | "withdrawn" | "stopped"; delivery?: "async" } = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), "cx-exchange-rows-"));
    roots.push(root);
    const log = new EventLog(join(root, "events.jsonl"), "run-1", "task-1");
    const [run, turn] = [new AbortController(), new AbortController()];
    let over!: () => void;
    const waitIsOver = new Promise<void>((resolve) => (over = resolve));
    const channel = interactionChannelFor(
      {
        interactionTimeoutMs: how.ends === "expired" ? 1 : null,
        signal: run.signal,
        onInteraction: async ({ request }) => {
          if (how.ends) await waitIsOver;
          return reply(request);
        },
      },
      ...([log, "run-1", "task-1", "a01", "fake", true] as const),
    )!;
    const request = question(QUESTION, {
      delivery: how.delivery ?? "blocking",
      clarification: { session_id: "ses-1", tool_use_id: "call-1" },
    });
    const wait = channel.request(request, turn.signal);
    if (how.ends === "withdrawn") turn.abort();
    if (how.ends === "stopped") run.abort();
    await wait;
    over();
    await new Promise(setImmediate);
    const { text } = exchangeList(await readRunExchanges(root));
    log.dispose();
    return text;
  }

  it("distinguishes an unclassified release from an explicit decline", async () => {
    // Only the empty set closes the journal entry as declined. With null
    // the log ends at the request, just as it might after a lost write.
    const unknown = "reply unknown. The journal has no record of how this question ended.";
    expect(await toldAfter(() => null)).toBe(`${LIST}1. ${QUESTION} → ${unknown}`);
    const decline = ({ interaction_id }: InteractionRequest) => ({ interaction_id, answers: [] });
    expect(await toldAfter(decline)).toBe(`${LIST}1. ${QUESTION} → no answer recorded`);
  });

  it("distinguishes answers before and after expiry, Stop and withdrawal", async () => {
    const answers = (request: InteractionRequest) => answerSet(request);
    const nothing = () => null;
    const none = "no answer recorded";
    const late = `no answer in time. A later reply never reached the assistant and decided nothing: ${ANSWER}`;
    expect(await toldAfter(answers)).toBe(`${LIST}1. ${TOLD} ${NOT_KNOWN}`);
    expect(await toldAfter(nothing, { ends: "stopped" })).toBe(`${LIST}1. ${QUESTION} → ${none}`);
    expect(await toldAfter(nothing, { ends: "expired" })).toBe(`${LIST}1. ${QUESTION} → ${none}`);
    expect(await toldAfter(answers, { ends: "expired" })).toBe(`${LIST}1. ${QUESTION} → ${late}`);
    expect(await toldAfter(answers, { ends: "stopped" })).toBe(`${LIST}1. ${TOLD} ${NEVER_GOT}`);
    expect(await toldAfter(nothing, { ends: "withdrawn" })).toBe("");
    expect(await toldAfter(answers, { ends: "withdrawn" })).toBe(`${LIST}1. ${QUESTION} → ${late}`);
    expect(await toldAfter(nothing, { ends: "withdrawn", delivery: "async" })).toBe(
      `${LIST}1. ${QUESTION} → ${none}`,
    );
  });

  it("carries concurrent clarifications in reply order through the journal", async () => {
    const root = mkdtempSync(join(tmpdir(), "cx-exchange-order-"));
    roots.push(root);
    const log = new EventLog(join(root, "events.jsonl"), "run-1", "task-1");
    let finish!: (answer: InteractionAnswerSet) => void;
    const pending = new Promise<InteractionAnswerSet>((resolve) => (finish = resolve));
    const channel = interactionChannelFor(
      {
        onInteraction: async ({ request }) =>
          request.interaction_id === "first" ? pending : answerSet(request, "Use UTC"),
      },
      ...([log, "run-1", "task-1", "a02", "fake", true] as const),
    )!;
    const askAsync = (id: string, text: string) =>
      question(text, {
        source_tool: "request_user_input_async",
        interaction_id: id,
        clarification: { session_id: "ses-2", tool_use_id: id },
        delivery: "async",
      });
    try {
      const first = askAsync("first", "Which time zone?");
      const waiting = channel.request(first);
      await channel.request(askAsync("second", "Default for exports?"));
      finish(answerSet(first, "Actually, use local time"));
      await waiting;
      const run = await readRunExchanges(root);
      expect(run.items.map(({ answer }) => answer)).toEqual([
        "Use UTC",
        "Actually, use local time",
      ]);
      for (const text of [exchangeList(run).text, exchangeLine(run)]) {
        expect(text).toContain("(attempt a02)");
        expect(text).toMatch(
          /Default for exports\? → Use UTC.*Which time zone\? → Actually, use local time/s,
        );
      }
    } finally {
      log.dispose();
    }
  });
});
