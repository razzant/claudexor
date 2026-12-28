/** What a run asked the user and what became of it: the pairing, and the text other sessions get. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventLog } from "@claudexor/event-log";
import { noteUserQuestion, readRunExchanges, unheardAnswers } from "./continuation-evidence-io.js";
import {
  EXCHANGES_BUDGET_BYTES,
  exchangeLine,
  exchangeList,
  exchangesOf,
  type ExchangeScope,
} from "./run-exchanges.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

const LOG = "/runs/run-1/events.jsonl";
type Payload = Record<string, unknown>;
type Row = { type: string; payload: Payload };

/** Rows of attempt a01, unless they say otherwise. */
const rowsOf = (...rows: Row[]) =>
  rows.map(({ type, payload }) => ({ type, payload: { attempt_id: "a01", ...payload } }));
/** A question that call-1 of the process ses-1 asked, unless `more` says otherwise. */
const ask = (questions: string | Payload[], more: Payload = {}): Row => ({
  type: "interaction.requested",
  payload: {
    interaction_id: "i1",
    source_tool: "AskUserQuestion",
    questions:
      typeof questions === "string"
        ? [{ id: "q1", question: questions }]
        : questions.map((question, index) => ({ id: `q${index + 1}`, ...question })),
    delivery: "blocking",
    clarification: { session_id: "ses-1", tool_use_id: "call-1" },
    ...more,
  },
});
/** Answers by question: a string is free text, a list has the chosen labels. */
const answer = (answers: Record<string, string | string[]>, more: Payload = {}): Row => ({
  type: "interaction.answered",
  payload: {
    interaction_id: "i1",
    answer_count: Object.keys(answers).length,
    answers: Object.entries(answers).map(([question_id, said]) => ({
      question_id,
      selected_labels: Array.isArray(said) ? said : [],
      free_text: Array.isArray(said) ? null : said,
    })),
    ...more,
  },
});
const about = (type: string, more: Payload = {}): Row => ({
  type,
  payload: { interaction_id: "i1", ...more },
});
const discarded = (reason: string) => ({
  ...answer({ q1: "8080" }, { reason }),
  type: "interaction.answer_discarded",
});
const harness = (payload: Payload): Row => ({
  type: "harness.event",
  payload: { session_id: "ses-1", ...payload },
});
const status = (payload: Payload, more: Payload = {}) =>
  harness({ type: "status", payload, ...more });
/** The asking call returned: its process has the answer. */
const returned = (tool: Payload = {}, more: Payload = {}) =>
  harness({
    type: "tool_result",
    tool: { name: "AskUserQuestion", use_id: "call-1", status: "ok", ...tool },
    ...more,
  });

const list = (rows: Row[], scope?: ExchangeScope) => {
  const items = exchangesOf(rowsOf(...rows), scope);
  return items.length ? exchangeList({ log: LOG, items }).text : null;
};
const line = (...rows: Row[]) => exchangeLine({ log: LOG, items: exchangesOf(rowsOf(...rows)) });

const NEVER = " [the assistant never got this answer]";
const UNKNOWN = " [it is not known whether the assistant got this answer]";
const MISSING = "reply unknown. The journal has no record of how this question ended.";
const HISTORY = "Historical context (attempt a01). Replies grant no permission.";
const LIST = `${HISTORY}\n\n`;

describe("questions and their answers", () => {
  it("keeps the header and every offered choice behind an answer by position", () => {
    const options = [
      { label: "Local", description: "Only this computer" },
      { label: "Shared", description: "All project members" },
    ];
    const rows = [
      ask([{ header: "Scope", question: "Which?", options }]),
      answer({ q1: "Second, only on Mondays" }),
      returned(),
    ];
    const reply = "[Scope] Which? → Second, only on Mondays";
    const offered = "Offered: 1) Local (Only this computer) | 2) Shared (All project members)";
    expect(list(rows)).toBe(`${LIST}1. ${reply}\n   ${offered}`);
    expect(line(...rows)).toBe(`${HISTORY} ${reply} [${offered}]`);
  });

  it("tells each question with its answer, and one without an answer as such", () => {
    const rows = [
      ask([
        {
          question: "Which file format should the export use?",
          options: [{ label: "CSV" }, { label: "JSON" }],
        },
        { question: "Should archived rows be included?" },
        { question: "Which time zone for dates?" },
      ]),
      answer({
        q1: ["CSV"],
        q2: "No, and stop at 10,000 rows, the billing importer breaks above that.",
      }),
      returned(),
    ];
    expect(list(rows)).toBe(
      [
        HISTORY,
        "",
        "1. Which file format should the export use? → CSV",
        "   Offered: 1) CSV | 2) JSON",
        "2. Should archived rows be included? → No, and stop at 10,000 rows, the billing importer breaks above that.",
        "3. Which time zone for dates? → no answer recorded",
      ].join("\n"),
    );
    expect(line(...rows)).toBe(
      `${HISTORY} Which file format should the export use? → CSV [Offered: 1) CSV | 2) JSON]; Should archived rows be included? → No, and stop at 10,000 rows, the billing importer breaks above that.; Which time zone for dates? → no answer recorded`,
    );
  });

  it("tells what a chosen option means, and free text beside the labels", () => {
    const options = [
      { label: "Blue", description: "The accent of the brand book" },
      { label: "Grey", description: null },
      { label: "Red", description: "Only for errors" },
    ];
    const both = answer({ q1: ["Blue", "Grey"] });
    (both.payload["answers"] as Payload[])[0]!["free_text"] = "and nothing brighter";
    const question = ask([{ question: "Which colours?", options, multi_select: true }]);
    expect(list([question, both, returned()])).toBe(
      `${LIST}1. Which colours? → Blue, Grey; and nothing brighter [the native reply carried only the free text]\n` +
        "   Offered (multiple allowed): 1) Blue (The accent of the brand book) | 2) Grey | 3) Red (Only for errors)",
    );
  });

  it("indents the arrow without indenting any line of the question or answer", () => {
    const rows = [ask("Where to?\nThe table:\n\na | b"), answer({ q1: "Here:\nx" }), returned()];
    expect(list(rows)).toBe(`${LIST}1. Where to?\nThe table:\n\na | b\n   → Here:\nx`);
  });

  it.each([
    ["expired", [about("interaction.timeout")]],
    ["was declined", [about("interaction.withdrawn", { reason: "declined" })]],
    ["ended on Stop", [about("interaction.withdrawn", { reason: "run_cancelled" })]],
    ["was declined while working", [about("interaction.withdrawn", { reason: "declined" })], true],
    ["was closed when the turn of a working agent ended", [about("interaction.withdrawn")], true],
  ] as [string, Row[], true?][])("a question that %s has no answer recorded", (_, rows, async) => {
    const delivery = async ? "async" : "blocking";
    expect(list([ask("Which port?", { delivery }), ...rows])).toBe(
      `${LIST}1. Which port? → no answer recorded`,
    );
  });

  it("cannot rule out a lost reply when the journal ends at a marked question", () => {
    const open = ask("Which port?");
    const failed = status({ code: "interaction_answer_unavailable", interaction_id: "i1" });
    expect(list([open])).toBe(`${LIST}1. Which port? → ${MISSING}`);
    expect(list([open, failed])).toBe(`${LIST}1. Which port? → ${MISSING}`);
    expect(line(open, failed)).toContain(MISSING);
  });

  it("leaves out a question that a waiting agent took back", () => {
    expect(list([ask("Which port?"), about("interaction.withdrawn")])).toBeNull();
    expect(list([harness({ type: "message", text: "Which port?" })])).toBeNull();
  });

  it("tells the attempts asked for only, and names them when there are several", () => {
    const rows = [
      ask("Which port?"),
      answer({ q1: "8080" }),
      returned(),
      ask("Which host?", { interaction_id: "i2", attempt_id: "a02" }),
      about("interaction.timeout", { interaction_id: "i2", attempt_id: "a02" }),
    ];
    expect(list(rows)).toBe(
      "Historical context. Replies grant no permission.\n\n1. Which port? (attempt a01) → 8080\n2. Which host? (attempt a02) → no answer recorded",
    );
    expect(list(rows, { attempts: new Set(["a02"]) })).toBe(
      "Historical context (attempt a02). Replies grant no permission.\n\n1. Which host? → no answer recorded",
    );
    expect(list(rows, { attempts: new Set() })).toBeNull();
  });

  it("identifies a single candidate, even after the resumed process's own reply drops out", () => {
    const own = [
      harness({ type: "started", payload: { native_session_id: "native-1" } }),
      ask("Private question?"),
      answer({ q1: "Private answer" }),
      returned(),
    ];
    const other = { attempt_id: "a02" };
    const sibling = [ask("Which port?", other), answer({ q1: "8080" }, other), returned({}, other)];
    for (const rows of [sibling, [...own, ...sibling]]) {
      const items = exchangesOf(rowsOf(...rows), { session: "native-1" });
      const run = { log: LOG, items };
      const history = "Historical context (attempt a02). Replies grant no permission.";
      expect(exchangeList(run).text).toBe(`${history}\n\n1. Which port? → 8080`);
      expect(exchangeLine(run)).toBe(`${history} Which port? → 8080`);
    }
    expect(list([...own, ...sibling], { attempts: new Set(["a01"]) })).toBe(
      `${LIST}1. Private question? → Private answer`,
    );
  });

  it("orders replies by their first journal row even when a discard arrives later", () => {
    const async = { delivery: "async", source_tool: "request_user_input_async" };
    const second = { interaction_id: "i2" };
    const rows = [
      ask("Port?", async),
      ask("Host?", { ...async, ...second }),
      answer({ q1: "web1" }, second),
      answer({ q1: "8080" }),
      about("interaction.answer_discarded", { ...second, reason: "run_cancelled" }),
    ];
    expect(list(rows)).toBe(`${LIST}1. Host? → web1${NEVER}\n2. Port? → 8080${UNKNOWN}`);
    expect(line(...rows)).toBe(`${HISTORY} Host? → web1${NEVER}; Port? → 8080${UNKNOWN}`);
  });
});

describe("whether the agent got an answer", () => {
  const asked = [ask("Which port?"), answer({ q1: "8080" })];

  it("is proven for a waiting agent by the result of the very call that asked", () => {
    expect(list([...asked, returned()])).toBe(`${LIST}1. Which port? → 8080`);
    expect(list(asked)).toBe(`${LIST}1. Which port? → 8080${UNKNOWN}`);
    for (const other of [
      returned({ status: "error" }),
      returned({ use_id: "call-2" }),
      returned({ use_id: null }),
      returned({ name: "Bash" }),
      returned({}, { attempt_id: "a02" }),
      returned({}, { session_id: "ses-2" }),
    ])
      expect(list([...asked, other])).toBe(`${LIST}1. Which port? → 8080${UNKNOWN}`);
  });

  it("reports a refused journal write whether the first line landed or not", () => {
    const failure = discarded("journal_failed");
    const expected = `${LIST}1. Which port? → 8080 [the engine accepted the reply but the journal write failed before it could reach the assistant]`;
    expect(list([...asked, failure])).toBe(expected);
    expect(list([ask("Which port?"), failure])).toBe(expected);
    const payload = { ...ask("Which port?").payload, ...failure.payload };
    expect(list([{ ...failure, payload }])).toBe(expected);
  });

  it("is ruled out when the answer was accepted and could not be passed on", () => {
    for (const row of [
      discarded("run_cancelled"),
      discarded("request_withdrawn"),
      status({ code: "interaction_answer_unavailable", interaction_id: "i1" }),
    ])
      expect(list([...asked, row])).toBe(`${LIST}1. Which port? → 8080${NEVER}`);
  });

  it("follows the reason of an answer that nobody was left to accept", () => {
    const question = ask("Which port?");
    expect(list([question, discarded("run_cancelled")])).toBe(
      `${LIST}1. Which port? → 8080${NEVER}`,
    );
    // The agent had gone on: what the user said then is told, and never as the decision.
    const late =
      "Which port? → no answer in time. A later reply never reached the assistant and decided nothing: 8080";
    expect(list([question, about("interaction.timeout"), discarded("timed_out")])).toBe(
      `${LIST}1. ${late}`,
    );
    const withdrawn = [question, about("interaction.withdrawn"), discarded("request_withdrawn")];
    expect(list(withdrawn)).toBe(`${LIST}1. ${late}`);
    expect(line(...withdrawn)).toBe(`${HISTORY} ${late}`);
    const stopped = about("interaction.withdrawn", { reason: "run_cancelled" });
    expect(list([question, stopped, discarded("run_cancelled")])).toBe(
      `${LIST}1. Which port? → 8080${NEVER}`,
    );
  });

  const working = ask("Which port?", {
    delivery: "async",
    source_tool: "request_user_input_async",
  });
  const steer = (outcome: string, more: Payload = {}) =>
    status(
      {
        code: "interaction_answer_steer",
        interaction_id: "i1",
        message_id: "interaction-answer:i1",
        outcome,
      },
      more,
    );
  const echo = status({ code: "live_input_delivered", message_id: "interaction-answer:i1" });

  it.each([
    ["delivered", [steer("delivered")], ""],
    ["echoed before the receipt", [echo, steer("accepted")], ""],
    ["accepted, and its echo came later", [steer("accepted"), echo], ""],
    ["of unknown delivery, and its echo came later", [steer("delivery_unknown"), echo], ""],
    ["accepted without an echo", [steer("accepted")], UNKNOWN],
    ["of unknown delivery", [steer("delivery_unknown")], UNKNOWN],
    ["cut off before any receipt", [], UNKNOWN],
    ["with the receipt of another process", [steer("delivered", { session_id: "x" })], UNKNOWN],
    ["not sent", [steer("not_sent")], NEVER],
    ["not sent despite a matching echo", [steer("not_sent"), echo], NEVER],
    ["rejected", [steer("rejected")], NEVER],
    ["refused by the turn", [steer("not_active")], NEVER],
  ] as [string, Row[], string][])(
    "is known of an agent that went on working for an answer %s",
    (_, rows, note) => {
      expect(list([working, answer({ q1: "8080" }), ...rows])).toBe(
        `${LIST}1. Which port? → 8080${note}`,
      );
    },
  );

  it("never substitutes an echo for a blocking result or a result for a steer echo", () => {
    const id = "interaction-answer:i1";
    const start = harness({ type: "started", payload: { native_session_id: "native-1" } });
    const session = { session: "native-1" };
    const call = ask("Which port?", { clarification: { session_id: "ses-1", tool_use_id: id } });
    const said = answer({ q1: "8080" });
    const result = returned({ use_id: id });
    const expected = `${LIST}1. Which port? → 8080${UNKNOWN}`;
    expect(list([start, call, said, echo], session)).toBe(expected);
    expect(list([start, working, said, steer("accepted"), result], session)).toBe(expected);
    expect(list([start, call, said, result], session)).toBeNull();
    expect(list([start, working, said, steer("accepted"), echo], session)).toBeNull();
    expect(list([start, result, call, said], session)).toBe(expected);
    expect(list([start, working, echo, said, steer("accepted")], session)).toBe(expected);
  });

  it("requires the echo of the same native turn when the steer names one", () => {
    const receipt = steer("accepted");
    (receipt.payload["payload"] as Payload)["native_turn_id"] = "t1";
    const rows = [working, answer({ q1: "8080" }), receipt];
    const delivered = (native_turn_id: string) =>
      status({ code: "live_input_delivered", message_id: "interaction-answer:i1", native_turn_id });
    expect(list([...rows, delivered("t2")])).toContain(UNKNOWN);
    expect(list([...rows, delivered("t1")])).toBe(`${LIST}1. Which port? → 8080`);
  });

  it("belongs to the newest question when a later process counts its requests from the start", () => {
    const second = { clarification: { session_id: "ses-2", tool_use_id: "call-1" } };
    const rows = [
      ...asked,
      returned(),
      ask("Which host?", second),
      answer({ q1: "web1" }),
      discarded("run_cancelled"),
    ];
    expect(list(rows)).toBe(`${LIST}1. Which port? → 8080\n2. Which host? → web1${NEVER}`);
  });
});

describe("a native session that goes on", () => {
  const started = (process: string, native: string) =>
    harness({ type: "started", session_id: process, payload: { native_session_id: native } });
  const second = { interaction_id: "i2" };
  const rows = [
    started("ses-1", "native-1"),
    ask("Which port?"),
    answer({ q1: "8080" }),
    returned(),
    ask("Which host?", { ...second, clarification: { session_id: "ses-1", tool_use_id: "c2" } }),
    answer({ q1: "web1" }, second),
  ];
  const unheard = `${LIST}1. Which host? → web1${UNKNOWN}`;

  it("is told only what it is not known to have", () => {
    expect(list(rows, { session: "native-1" })).toBe(unheard);
    // A new session, or one that none of the asking processes ran in, has none of it.
    const all = `${LIST}1. Which port? → 8080\n2. Which host? → web1${UNKNOWN}`;
    expect(list(rows)).toBe(all);
    expect(list(rows, { session: null })).toBe(all);
    expect(list(rows, { session: "native-2" })).toBe(all);
  });

  it("knows its own question that got no answer", () => {
    const open = [started("ses-1", "native-1"), ask("Which port?"), about("interaction.timeout")];
    expect(list(open, { session: "native-1" })).toBeNull();
    expect(list(open, { session: "native-2" })).toBe(`${LIST}1. Which port? → no answer recorded`);
  });

  it("keeps an uncertain reply and labels omitted from a confirmed native send", () => {
    const session = { session: "native-1" };
    const open = [started("ses-1", "native-1"), ask("Which port?")];
    expect(list(open, session)).toContain(MISSING);
    const both = answer({ q1: ["Other"] });
    (both.payload["answers"] as Payload[])[0]!["free_text"] = "8080";
    expect(list([...open, both, returned()], session)).toContain("Other; 8080 [the native reply");
  });

  it("keeps the individual replies sharing one AskUserQuestion field after success", () => {
    const start = started("ses-1", "native-1");
    const session = { session: "native-1" };
    const formats = ask([
      { question: "Format?", header: "Import" },
      { question: "Format?", header: "Export" },
      { question: "Where?" },
    ]);
    const replies = answer({ q2: "JSON", q3: "Local", q1: ["CSV"] });
    const events = [start, formats, replies, returned()];
    const items = exchangesOf(rowsOf(...events), session);
    expect(items).toEqual([
      { attempt: "a01", asked: "Format?", header: "Import", answer: "CSV", reached: "shared" },
      { attempt: "a01", asked: "Format?", header: "Export", answer: "JSON", reached: "shared" },
    ]);
    for (const text of [list(events, session), exchangeLine({ log: LOG, items })]) {
      expect(text).toContain("[Import] Format? → CSV");
      expect(text).toContain("[Export] Format? → JSON");
      expect(text).toContain("individual delivery unknown");
    }
    expect(list(events)).toContain("Where? → Local");
    const partial = [start, formats, answer({ q2: "JSON" }), returned()];
    expect(exchangesOf(rowsOf(...partial), session)).toEqual([items[1]]);
  });

  it("does not give another harness credit for a matching native id", () => {
    const start = harness({
      type: "started",
      harness_id: "claude",
      payload: { native_session_id: "shared-id" },
    });
    const same = [start, ask("Port?"), answer({ q1: "8080" }), returned()];
    expect(list(same, { session: "shared-id", harness: "claude" })).toBeNull();
    expect(list(same, { session: "shared-id", harness: "codex" })).toBe(`${LIST}1. Port? → 8080`);
  });

  it("is told what a process heard whose history the session does not have", () => {
    const moved = [started("ses-1", "native-1"), ask("Which port?"), answer({ q1: "8080" })];
    const lost = new Map([["ses-1", "a01"]]);
    expect(list([...moved, returned()], { session: "native-1", lost })).toBe(
      `${LIST}1. Which port? → 8080`,
    );
  });

  it("never takes a process without a native id for its own", () => {
    const nameless = [harness({ type: "started", payload: {} }), ...rows.slice(1, 4)];
    expect(list(nameless)).toBe(`${LIST}1. Which port? → 8080`);
    expect(list(nameless, { session: "native-1" })).toBe(`${LIST}1. Which port? → 8080`);
  });
});

describe("a request that is no question", () => {
  const options = [{ label: "Approve once" }, { label: "Decline" }];
  const unmarked = (source_tool: string | null, more: Payload = {}) =>
    ask([{ question: "Approve this single native action?", options }], {
      source_tool,
      clarification: undefined,
      ...more,
    });

  it.each([
    ["a native tool", "Bash"],
    ["a command", "item/commandExecution/requestApproval"],
    ["a file change", "item/fileChange/requestApproval"],
    ["more permissions", "item/permissions/requestApproval"],
    ["an MCP elicitation", "mcpServer/elicitation/request"],
    ["a retry after a denial", "item/autoApprovalReview/completed"],
    ["a plan approval", "ExitPlanMode"],
    ["another try", "auto_review"],
    ["nothing its adapter named", null],
  ])("is never told, granted or refused: %s", (_, tool) => {
    const request = unmarked(tool);
    for (const outcome of [
      [answer({ q1: ["Approve once"] })],
      [answer({ q1: ["Decline"] })],
      [answer({ q1: "Not before the release notes are in" })],
      [discarded("run_cancelled")],
      [about("interaction.timeout"), discarded("timed_out")],
      [],
    ])
      expect(list([request, ...outcome, returned()])).toBeNull();
  });

  it("does not take the answer of an earlier question with its id", () => {
    const rows = [ask("Which port?"), unmarked("Bash"), answer({ q1: ["Decline"] })];
    expect(list(rows)).toBe(`${LIST}1. Which port? → ${MISSING}`);
  });

  it("is known by the mark of its adapter, never by the words of the options", () => {
    const question = ask([{ question: "How should the reviewer sign off?", options }]);
    expect(list([question, answer({ q1: ["Approve once"] }), returned()])).toBe(
      `${LIST}1. How should the reviewer sign off? → Approve once\n   Offered: 1) Approve once | 2) Decline`,
    );
  });
});

describe("a run of 6.11.0 or older", () => {
  /** Its events have neither the mark nor the answers. */
  const old = (row: Row): Row => {
    const { answers: _answers, clarification: _clarification, ...payload } = row.payload;
    return { ...row, payload };
  };
  const closing = `\n\n[The version that ran this kept only the number of answers; the result of the asking tool may have a shortened copy. Event log: ${LOG}]`;

  it("says that the user answered, that the words were not kept, and names the log", () => {
    const rows = [old(ask("Which port?")), old(answer({ q1: "8080" }))];
    const said = "Which port? → answered, but the words were not kept";
    expect(list(rows)).toBe(`${LIST}1. ${said}${closing}`);
    expect(line(...rows)).toBe(`${HISTORY} ${said} (event log: ${LOG})`);
  });

  it("says how many of its questions were answered when that is not all", () => {
    const two = old(ask([{ question: "Which port?" }, { question: "Which host?" }]));
    const said = "1 of these 2 questions was answered, but the words were not kept";
    expect(list([two, old(answer({ q1: "8080" }))])).toBe(
      `${LIST}1. Which port? → ${said}\n2. Which host? → ${said}${closing}`,
    );
  });

  it("keeps what its receipts say of an agent that went on working", () => {
    const working = ask("Which port?", {
      delivery: "async",
      source_tool: "request_user_input_async",
    });
    expect(list([old(working), old(answer({ q1: "8080" }))])).toBe(
      `${LIST}1. Which port? → answered, but the words were not kept${UNKNOWN}${closing}`,
    );
    expect(list([old(working), old(discarded("run_cancelled"))])).toBe(
      `${LIST}1. Which port? → answered, but the words were not kept${NEVER}${closing}`,
    );
  });

  it("matches a legacy echo to a unique steer process without inferring session ownership", () => {
    const async = { delivery: "async", source_tool: "request_user_input_async" };
    const askOld = old(ask("Port?", async));
    const start = harness({ type: "started", payload: { native_session_id: "native-1" } });
    const answered = [start, askOld, old(answer({ q1: "8080" }))];
    const message = { message_id: "interaction-answer:i1", native_turn_id: "t1" };
    const receipt = status({
      code: "interaction_answer_steer",
      interaction_id: "i1",
      outcome: "accepted",
      ...message,
    });
    const echo = status({ code: "live_input_delivered", ...message });
    const other = (row: Row) => ({ ...row, payload: { ...row.payload, session_id: "ses-2" } });
    expect(list([...answered, echo, receipt], { session: "native-1" })).toBe(
      `${LIST}1. Port? → answered, but the words were not kept${closing}`,
    );
    expect(list([...answered, receipt, other(echo)])).toContain(UNKNOWN);
    expect(list([...answered, receipt, other(receipt), other(echo)])).toContain(UNKNOWN);
    expect(list([askOld, ...answered, receipt, echo])).toContain(UNKNOWN);
  });

  it.each([
    "Bash",
    "ExitPlanMode",
    "item/fileChange/requestApproval",
    "item/commandExecution/requestApproval",
    "item/permissions/requestApproval",
    "item/autoApprovalReview/completed",
    "mcpServer/elicitation/request",
    "other/AskUserQuestion",
  ])("leaves out the historical action request %s, including counts", (source_tool) => {
    const request = old(ask("Approve this single native action?", { source_tool }));
    const rows = [request, old(answer({ q1: ["Approve once"] })), returned()];
    expect(list(rows)).toBeNull();
    expect(line(...rows)).toBe("");
  });

  it("uses exact legacy question tool names to recover counts only", () => {
    const request = old(ask("Which port?"));
    const rows = [request, answer({ q1: "Approve once" })];
    expect(list(rows)).toContain("answered, but the words were not kept");
    expect(line(...rows)).not.toContain("Approve once");
  });
});

describe("long exchanges", () => {
  const words = (count: number, word = "word") => Array(count).fill(word).join(" ");
  const body = (text: string) => text.split("\n\n[")[0]!;
  const told = (questions: string | Payload[], answers: Parameters<typeof answer>[0]) =>
    list([ask(questions), answer(answers), returned()])!;

  it("shortens the questions first, in the middle, and keeps every answer whole", () => {
    const said = `${words(120, "keep")} END`;
    const text = told(
      [
        { question: `Longest ${words(600)} so which one?` },
        { question: "Short one?" },
        { question: `Long ${words(300)}` },
      ],
      { q1: said, q2: "yes", q3: `${said} TOO` },
    );
    expect(Buffer.byteLength(body(text))).toBeLessThanOrEqual(EXCHANGES_BUDGET_BYTES);
    expect(Buffer.byteLength(body(text))).toBeGreaterThan(EXCHANGES_BUDGET_BYTES - 20);
    expect(text).toMatch(/\n\n1\. Longest word .*….* so which one\? → keep/);
    expect(text).toContain(`? → ${said}\n2. Short one? → yes\n3. Long word`);
    expect(text).toContain(`word → ${said} TOO`);
    expect(text).toContain(
      `\n\n[Long questions are shortened; the log has them whole. Event log: ${LOG}]`,
    );
  });

  it("drops the meaning of an option before it cuts an answer", () => {
    const options = [{ label: "Blue", description: words(200, "meaning") }];
    const text = told([{ question: words(200, "asked"), options }, { question: "Why?" }], {
      q1: ["Blue"],
      q2: `${words(300, "keep")} END`,
    });
    expect(text).not.toContain("meaning");
    expect(text).toMatch(/\n\n1\. asked .*….*asked → Blue\n   Offered: 1\) Blue\n2\. Why\? → keep/);
    expect(text).toContain("keep END");
  });

  it("points to a cut in the choices alone and keeps Unicode labels and the full reply", () => {
    const options = [
      { label: "🍏", description: "é".repeat(2000) },
      { label: "🍐", description: "🍐".repeat(2000) },
    ];
    const question = ask([{ header: "Fruit", question: "Which?", options }]);
    const reply = "Second, only on Mondays";
    const rows = [question, answer({ q1: reply }), returned()];
    const full = list(rows)!;
    const short = line(...rows);
    for (const text of [full, short]) {
      expect(text).toContain(`[Fruit] Which? → ${reply}`);
      expect(text).toContain("1) 🍏 | 2) 🍐");
      expect(text).not.toContain("�");
      expect(text).toContain(LOG);
    }
    expect(Buffer.byteLength(body(full))).toBeLessThanOrEqual(EXCHANGES_BUDGET_BYTES);
    expect(Buffer.byteLength(short)).toBeLessThanOrEqual(600);
  });

  it("cuts the answers last, and says so", () => {
    const text = told(words(400, "asked"), { q1: `${words(900, "said")} END` });
    expect(Buffer.byteLength(body(text))).toBeLessThanOrEqual(EXCHANGES_BUDGET_BYTES);
    expect(body(text)).toMatch(/\n\n1\. (asked ){5}…( asked){5} → said.*…$/);
    expect(text).toContain(
      `[Long questions and answers are shortened; the log has them whole. Event log: ${LOG}]`,
    );
  });

  it("leaves out the oldest when even the shortest form of all is too long", () => {
    const rows = Array.from({ length: 30 }, (_, index) => {
      const id = { interaction_id: `i${index}` };
      return [
        ask(`Question ${index} ${words(60)}`, id),
        answer({ q1: `Answer ${index} ${words(60)}` }, id),
      ];
    }).flat();
    const text = list([...rows, returned()])!;
    expect(Buffer.byteLength(body(text))).toBeLessThanOrEqual(EXCHANGES_BUDGET_BYTES);
    expect(text).toContain("Answer 29");
    expect(text).not.toContain("Question 0 ");
    const left = 30 - body(text).slice(LIST.length).split("\n").length;
    expect(text).toContain(
      `[${left} left out. Long questions and answers are shortened; the log has them whole.`,
    );
  });

  it("keeps the user's answer ahead of a long tail of unanswered questions", () => {
    const rows = [
      ask("Which port?"),
      answer({ q1: "8080" }),
      returned(),
      ...Array.from({ length: 50 }, (_, index) => {
        const id = { interaction_id: `other-${index}` };
        return [ask(`Question ${index}?`, id), about("interaction.timeout", id)];
      }).flat(),
    ];
    for (const text of [list(rows)!, line(...rows)]) {
      expect(text).toContain("Which port? → 8080");
      expect(text).toContain("Question 49?");
      expect(text).toContain("left out");
      expect(text).toContain(LOG);
    }
  });

  it("keeps one line short, and names the log on any cut", () => {
    const asked = ask(words(200, "asked"));
    const cut = line(asked, answer({ q1: `${words(50, "keep")} END` }), returned());
    expect(cut).toMatch(/asked .*….*asked → keep .*keep END \(event log:/);
    expect(cut).toContain(LOG);
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(600);
    const both = line(asked, answer({ q1: words(400, "said\n") }), returned());
    expect(both).toMatch(new RegExp(`asked .*….*asked → said .*… \\(event log: ${LOG}\\)$`));
    expect(Buffer.byteLength(both)).toBeLessThanOrEqual(600);
    expect(both).not.toContain("\n");
  });
});

describe("the log of a run", () => {
  const runDir = () => {
    const root = mkdtempSync(join(tmpdir(), "cx-run-exchanges-"));
    roots.push(root);
    return root;
  };
  const write = (root: string, ...rows: Row[]) =>
    writeFileSync(
      join(root, "events.jsonl"),
      rowsOf(...rows)
        .map((row) => `${JSON.stringify(row)}\n`)
        .join(""),
    );

  it("is read with the rows a live run has not written yet", async () => {
    const root = runDir();
    const path = join(root, "events.jsonl");
    expect(await readRunExchanges(root)).toEqual({ log: path, items: [] });
    const log = new EventLog(path, "run-1", "task-1");
    for (const { type, payload } of rowsOf(
      harness({ type: "message", text: "x".repeat(300_000) }),
      ask("Which port?"),
      answer({ q1: "8080" }),
    ))
      log.emit(type as "harness.event", payload);
    expect(await readRunExchanges(root)).toEqual({
      log: path,
      items: [
        { attempt: "a01", asked: "Which port?", answer: "8080", reached: "unknown", replySeq: 3 },
      ],
    });
    log.dispose();
  });

  it.each(["not_sent", "delivery_unknown", "accepted", "delivered"])(
    "keeps a %s answer when an ordinary live message could own its echo",
    async (outcome) => {
      const root = runDir();
      const message_id = "interaction-answer:i1";
      const details = { message_id, native_turn_id: "turn-1" };
      write(
        root,
        harness({ type: "started", payload: { native_session_id: "native-1" } }),
        ask("Port?", { delivery: "async", source_tool: "request_user_input_async" }),
        // The control API journals admission before targeting a live attempt.
        { type: "message.accepted", payload: { message_id, attempt_id: undefined, text: "Other" } },
        answer({ q1: "8080" }),
        status({ code: "interaction_answer_steer", ...details, interaction_id: "i1", outcome }),
        status({ code: "live_input_delivered", ...details }),
      );
      const run = await readRunExchanges(root, { session: "native-1", attempts: new Set(["a01"]) });
      expect(exchangeList(run).text).toBe(
        `${LIST}1. Port? → 8080${outcome === "not_sent" ? NEVER : UNKNOWN}`,
      );
    },
  );

  it("skips a scan on a negative terminal hint unless the question marker is present", async () => {
    const root = runDir();
    const terminal = { type: "run.completed", payload: { asked_user: false } };
    write(root, ask("Which port?"), answer({ q1: "8080" }), terminal);
    expect(await unheardAnswers(root, { session: "native-1" })).toBe("");
    await noteUserQuestion(root);
    expect(await unheardAnswers(root, { session: "native-1" })).toBe(
      `Earlier, while the assistant was working, the user was asked the following, and your history may lack it. ${LIST}1. Which port? → 8080${UNKNOWN}`,
    );
  });

  it("only skips settled questions of a process held by the resumed session", async () => {
    const root = runDir();
    const start = harness({ type: "started", payload: { native_session_id: "native-1" } });
    write(root, start, ask("Which port?"));
    await noteUserQuestion(root);
    expect(await unheardAnswers(root, { session: "native-1" })).toContain(MISSING);
    write(root, start, ask("Which port?"), about("interaction.timeout"));
    expect(await unheardAnswers(root, { session: "native-1" })).toBe("");
    for (const session of ["native-2", null])
      expect(await unheardAnswers(root, { session })).toContain(
        "1. Which port? → no answer recorded",
      );
  });

  it.each(["reversed", "kept"])(
    "tells a Claude session that a %s transfer left behind what was heard after it",
    async (move_outcome) => {
      const root = runDir();
      const rows = [
        harness({ type: "started", payload: { native_session_id: "native-1" } }),
        ask("Which port?"),
        answer({ q1: "8080" }),
        returned(),
      ];
      write(root, ...rows);
      await noteUserQuestion(root);
      expect(await unheardAnswers(root, { session: "native-1" })).toBe("");
      const move = { harness_id: "claude", session_id: "ses-1", move_outcome };
      write(root, ...rows, { type: "run.continuity", payload: move });
      expect(await unheardAnswers(root, { session: "native-1" })).toContain(
        "\n\n1. Which port? → 8080",
      );
    },
  );

  it("is named when the run asked something and it cannot be read", async () => {
    const root = runDir();
    await noteUserQuestion(root);
    const unread = `Earlier questions and replies could not be checked. Event log: ${join(root, "events.jsonl")}`;
    expect(await unheardAnswers(root)).toContain(unread);
    mkdirSync(join(root, "events.jsonl"));
    expect(await unheardAnswers(root, { session: "native-1" })).toContain(unread);
    expect(exchangeLine(await readRunExchanges(root))).toBe(
      `(could not be read; event log: ${join(root, "events.jsonl")})`,
    );
  });
});
