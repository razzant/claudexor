/** Where the questions of a run's earlier processes go in the prompt of a later one (INV-137). */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessRunSpec } from "@claudexor/schema";
import {
  afterAttempts,
  outsideCarrier,
  outsideSession,
  replayed,
  tellEarlierAnswers,
} from "./inrun-continuity-answers.js";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

const NOTE = "Earlier, while the assistant was working, the user was asked the following";
const spec = (prompt: string, resume: string | null = null) =>
  ({ prompt, resume_session_id: resume }) as HarnessRunSpec;

/** A run whose attempts asked one question each, in their own process and native session. */
function runWith(asked: Record<string, string>) {
  const runDir = mkdtempSync(join(tmpdir(), "cx-later-prompt-"));
  roots.push(runDir);
  const lines: string[] = [];
  const row = (type: string, payload: Record<string, unknown>) =>
    lines.push(JSON.stringify({ type, payload }));
  const add = (attempt_id: string, question: string) => {
    const session_id = `ses-${lines.length}`;
    const id = { attempt_id, interaction_id: `ask-${lines.length}` };
    row("harness.event", {
      attempt_id,
      session_id,
      type: "started",
      harness_id: "claude",
      payload: { native_session_id: `native-${attempt_id}` },
    });
    row("interaction.requested", {
      ...id,
      source_tool: "AskUserQuestion",
      questions: [{ id: "q1", question }],
      clarification: { session_id, tool_use_id: "call-1" },
    });
    const answers = [{ question_id: "q1", selected_labels: [], free_text: "yes" }];
    row("interaction.answered", { ...id, answer_count: 1, answers });
    writeFileSync(join(runDir, "events.jsonl"), `${lines.join("\n")}\n`);
  };
  mkdirSync(join(runDir, "context"));
  if (Object.keys(asked).length) writeFileSync(join(runDir, "context", "user-questions"), "");
  for (const [attempt, question] of Object.entries(asked)) add(attempt, question);
  /** The part of an attempt's dependencies that these functions read. */
  const deps = (over: Partial<InRunContinuityDeps> = {}) =>
    ({ runDir, attemptId: "a01", firstPrompt: "FIRST", ...over }) as InRunContinuityDeps;
  return { runDir, add, deps };
}

describe("an attempt that follows others", () => {
  it("is told their exchanges at the end of its prompt, whichever text sends that again", async () => {
    const { deps } = runWith({ a01: "Port?", a02: "Host?" });
    const framing: InRunContinuityDeps["framing"] = {
      record: null,
      promptWith: (record) => `${record ? "THREAD\n\n" : ""}FIRST`,
    };
    const told = await tellEarlierAnswers(deps({ earlier: "all", framing }), spec("FIRST"));
    const noted = told.spec.prompt;
    expect(noted).toMatch(new RegExp(`^FIRST\n\n${NOTE}`));
    expect(noted).toContain("1. Port? (attempt a01) → yes");
    expect(noted).toContain("2. Host? (attempt a02) → yes");
    expect(told.deps.firstPrompt).toBe(noted);
    expect(framing.promptWith(null)).toBe(noted);
    expect(framing.promptWith({} as never)).toBe(`THREAD\n\n${noted}`);
  });

  it("is told only of the attempts it follows, and nothing when it works beside others", async () => {
    const { deps } = runWith({ a01: "Port?", a02: "Host?" });
    const { spec: after } = await tellEarlierAnswers(deps({ earlier: ["a01"] }), spec("FIRST"));
    expect(after.prompt).toContain("1. Port? → yes");
    expect(after.prompt).not.toContain("Host?");
    const [alone, first] = [deps(), spec("FIRST")];
    const beside = await tellEarlierAnswers(alone, first);
    expect(beside.deps).toBe(alone);
    expect(beside.spec).toBe(first);
  });

  it("restores a confirmed exchange when a repair switches from native to a fresh packet", async () => {
    const { runDir, deps } = runWith({ a01: "Port?", a02: "Sibling?" });
    const result = {
      type: "tool_result",
      session_id: "ses-0",
      attempt_id: "a01",
      tool: { name: "AskUserQuestion", status: "ok", use_id: "call-1" },
    };
    appendFileSync(
      join(runDir, "events.jsonl"),
      JSON.stringify({ type: "harness.event", payload: result }) + "\n",
    );
    const framing = { record: null, promptWith: () => "FIRST" };
    const own = deps({
      attemptId: "a01-cont",
      earlier: ["a01"],
      adapter: { id: "claude" } as InRunContinuityDeps["adapter"],
      framing,
    });
    const told = await tellEarlierAnswers(own, spec("FIRST", "native-a01"));
    expect(told.spec.prompt).toBe("FIRST");
    expect(told.deps.firstPrompt).toContain("Port? → yes");
    expect(framing.promptWith()).toBe(told.deps.firstPrompt);
    expect(told.deps.firstPrompt).not.toContain("Sibling?");
  });

  it("gets its prompt unchanged when nobody asked", async () => {
    const { runDir, deps } = runWith({});
    const [alone, first] = [deps({ earlier: "all" }), spec("FIRST")];
    expect(await tellEarlierAnswers(alone, first)).toEqual({ deps: alone, spec: first });
    expect(await afterAttempts(runDir, "MERGE")).toBe("MERGE");
  });
});

it("follows an unstarted native successor back to its own source once", async () => {
  const link = (runId: string, asked: Record<string, string>, source?: string) => ({
    runDir: runWith(asked).runDir,
    runId,
    attempts: ["a01"],
    uncovered: [],
    resumedFrom: source ? { runId: source } : null,
  });
  const first = link("run-one", { a01: "Port?" });
  const next = link("run-two", {}, "run-one");
  const old = link("run-older", { a01: "Already covered?" });
  const note = await outsideSession([next, first, old], next, "native-a01", "claude");
  expect(note.split("Port? → yes")).toHaveLength(2);
  expect(note).not.toContain("Already covered?");
});

describe("a prompt that is sent again after a try without work", () => {
  it("ends with one note, which the next one replaces", async () => {
    const { add, deps } = runWith({ a01: "Port?", a02: "Host?" });
    const own = deps();
    const once = await replayed(own, spec("FIRST"));
    expect(once.prompt).toMatch(
      new RegExp(`^FIRST\n\n${NOTE}[^\n]+\n\n1\\. Port\\? → yes [^\n]+$`),
    );
    add("a01", "Path?");
    const twice = await replayed(own, once);
    expect(twice.prompt.split(NOTE)).toHaveLength(2);
    expect(twice.prompt).toMatch(/\n\n1\. Port\? → yes [^\n]+\n2\. Path\? → yes [^\n]+$/);
    // A prompt built anew, such as for another account's record of the thread, has no note yet.
    expect((await replayed(own, spec("THREAD\n\nFIRST"))).prompt).toBe(
      twice.prompt.replace(/^FIRST/, "THREAD\n\nFIRST"),
    );
  });

  it("stays the same when the attempt did not ask", async () => {
    const { deps } = runWith({ a02: "Host?" });
    const next = spec("FIRST");
    expect(await replayed(deps(), next)).toBe(next);
  });
});

it("a session that goes on is told what it may lack, and an index has the answers itself", async () => {
  const { deps } = runWith({ a01: "Port?" });
  const own = deps({ adapter: { id: "codex" } as InRunContinuityDeps["adapter"] });
  const carried = new Set(["a01"]);
  expect(await outsideCarrier(own, carried, "native-a01")).toContain("1. Port? → yes [it is not");
  expect(await outsideCarrier(own, new Set(["a02"]), "native-a01")).toBe("");
  expect(await outsideCarrier(own, carried, null)).toBe("");
});
