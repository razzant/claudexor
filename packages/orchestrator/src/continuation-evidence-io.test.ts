/** When a run's log is searched for what its agents asked the user, and what spares the search. */
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventLog } from "@claudexor/event-log";
import {
  collectEvidenceIndexInput,
  noteUserQuestion,
  readRunExchanges,
  threadReversalCorrections,
  unheardAnswers,
} from "./continuation-evidence-io.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

type Payload = Record<string, unknown>;
type Row = { type: string; payload: Payload };
const row = (type: string, payload: Payload = {}): Row => ({
  type,
  payload: { attempt_id: "a01", interaction_id: "i1", ...payload },
});
const asked = (question = "Which port?", more: Payload = {}) =>
  row("interaction.requested", {
    source_tool: "AskUserQuestion",
    questions: [{ id: "q1", question }],
    delivery: "blocking",
    clarification: { session_id: "ses-1", tool_use_id: "call-1" },
    ...more,
  });
const answers = [{ question_id: "q1", selected_labels: [], free_text: "8080" }];
const answered = row("interaction.answered", { answer_count: 1, answers });
const expired = (more: Payload = {}) => row("interaction.timeout", more);
/** 6.11.0 marked no question and kept the number of answers. */
const OLD = [
  asked("Which port?", { clarification: undefined }),
  row("interaction.answered", { answer_count: 1 }),
];
const denied = row("run.completed", { asked_user: false, unaccepted_move: false });
const older = row("run.completed");
/** Longer than the end of a log that is read for its terminal. */
const work = row("harness.event", { type: "message", text: "x".repeat(150_000) });
const TOLD = "1. Which port? → 8080";

const logOf = (root: string) => join(root, "events.jsonl");
function runWith(...rows: Row[]): string {
  const root = mkdtempSync(join(tmpdir(), "cx-evidence-io-"));
  roots.push(root);
  writeFileSync(logOf(root), rows.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return root;
}

/** How often `act` reads a run's log from start to end, and how many bytes of ends it reads. */
async function reads(root: string, act: () => Promise<unknown>) {
  const [file, stream] = [vi.spyOn(fs, "readFileSync"), vi.spyOn(fs, "createReadStream")];
  const end = vi.spyOn(fs, "readSync");
  syncBuiltinESMExports();
  try {
    await act();
    const paths = [...file.mock.calls, ...stream.mock.calls].map(([path]) => String(path));
    return {
      whole: paths.filter((path) => path === logOf(root)).length,
      bytes: end.mock.results.reduce((sum, { value }) => sum + Number(value), 0),
    };
  } finally {
    for (const spy of [file, stream, end]) spy.mockRestore();
    syncBuiltinESMExports();
  }
}

describe("the search of a run's log", () => {
  it("is spared by a terminal that denies a question, from the end of the log alone", async () => {
    // A search would find these rows.
    const root = runWith(asked(), answered, work, denied);
    const read = await reads(root, async () => {
      expect(await readRunExchanges(root)).toEqual({ log: logOf(root), items: [] });
      expect(await unheardAnswers(root, { session: "native-1" })).toBe("");
      expect(threadReversalCorrections(root)).toEqual([]);
    });
    expect(read).toEqual({ whole: 0, bytes: 3 * 64 * 1024 });
  });

  it.each([
    ["an older run has no hint and no such statement", [older]],
    ["the run was cut off without a terminal", []],
    ["the hint could not be written", [row("run.completed", { asked_user: true })]],
  ])("is made when %s", async (_why, end) => {
    const root = runWith(asked(), answered, work, ...end);
    let note = "";
    const read = await reads(root, async () => {
      note = await unheardAnswers(root, { session: "native-1" });
    });
    expect(note).toContain(TOLD);
    expect(read.whole).toBe(1);
  });

  it("is made for a hint, whatever the terminal read before the question", async () => {
    const root = runWith(asked(), answered, denied);
    noteUserQuestion(root);
    expect(await unheardAnswers(root, { session: "native-1" })).toContain(TOLD);
  });

  it("finds the answers that 6.11.0 only counted, for a new session and a native one", async () => {
    const root = runWith(...OLD, older);
    const answer = "answered, but the words were not kept";
    expect((await readRunExchanges(root)).items).toEqual([
      { attempt: "a01", asked: "Which port?", answer, unkept: true },
    ]);
    expect(await unheardAnswers(root, { session: "native-1" })).toContain(answer);
  });

  it("is spared for a live run until it asks, or fails to write that it does", async () => {
    const root = runWith();
    // A file stands where the hint's folder would be.
    writeFileSync(join(root, "context"), "");
    const log = new EventLog(logOf(root), "run-1", "task-1");
    try {
      log.emit("harness.event", work.payload);
      const read = await reads(root, async () => expect(await unheardAnswers(root)).toBe(""));
      expect(read).toEqual({ whole: 0, bytes: 0 });
      expect(() => noteUserQuestion(root)).toThrow();
      const lost = { ...asked().payload, answer_count: 1, answers, reason: "journal_failed" };
      log.emit("interaction.answer_discarded", lost);
      expect(await unheardAnswers(root)).toContain(TOLD);
    } finally {
      log.dispose();
    }
  });
});

describe("a log without a question to tell", () => {
  it("is no failure when it was read: only announced, or asked by another attempt", async () => {
    const empty = runWith(older);
    noteUserQuestion(empty);
    expect(await readRunExchanges(empty)).toEqual({ log: logOf(empty), items: [] });
    const sibling = runWith(asked(), answered, older);
    noteUserQuestion(sibling);
    const attempts = new Set(["a02"]);
    expect(await readRunExchanges(sibling, { attempts })).toEqual({
      log: logOf(sibling),
      items: [],
    });
  });

  it("is a failure when it cannot be read, with or without a hint", async () => {
    const root = runWith();
    rmSync(logOf(root));
    mkdirSync(logOf(root));
    const unread = { log: logOf(root), items: [], unread: true };
    expect(await readRunExchanges(root)).toEqual(unread);
    const index = collectEvidenceIndexInput(
      { runDir: root, attemptId: "a01", workOrder: "Build it.", steering: [] },
      { cause: "other", retainedOutput: "", diffStat: null },
    );
    expect(index.questions).toEqual([unread]);
  });

  it("is a failure when it is gone and the run had asked, and none when it had not", async () => {
    const root = runWith();
    rmSync(logOf(root));
    expect(await readRunExchanges(root)).toEqual({ log: logOf(root), items: [] });
    noteUserQuestion(root);
    expect(await readRunExchanges(root)).toEqual({ log: logOf(root), items: [], unread: true });
  });
});

it("a native session is told what others asked without an answer, not what it asked itself", async () => {
  const other = { attempt_id: "a02", interaction_id: "i2" };
  const clarification = { session_id: "ses-2", tool_use_id: null };
  const root = runWith(
    row("harness.event", {
      type: "started",
      session_id: "ses-1",
      payload: { native_session_id: "native-1" },
    }),
    asked(),
    expired(),
    asked("Which host?", { ...other, clarification }),
    expired(other),
  );
  const note = await unheardAnswers(root, { session: "native-1" });
  expect(note).toContain("1. Which host? → no answer recorded");
  expect(note).not.toContain("Which port?");
});
