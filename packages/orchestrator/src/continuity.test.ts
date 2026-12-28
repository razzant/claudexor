import { afterEach, describe, expect, it, vi } from "vitest";
import { retainedOutput } from "@claudexor/event-log";
import type { RunEvent } from "@claudexor/schema";
import * as workspace from "@claudexor/workspace";
import { OTHER_FOLDER_LINE } from "./continuation-evidence.js";
import { workspaceAnchor } from "./continuity-facts.js";
import {
  buildContinuation,
  planContinuation,
  summaryKey,
  PER_TURN_BUDGET_BYTES,
  SUMMARY_BUDGET_BYTES,
  TOTAL_BUDGET_BYTES,
  type ContinuityRequest,
  type ContinuityTurn,
} from "./continuity.js";
import { extractPlanQuestions } from "./planQuestions.js";
import type { Exchange, RunExchanges } from "./run-exchanges.js";

const LANE_A = { harness: "claude", profileId: null };
const LANE_B = { harness: "codex", profileId: null };

function turn(id: string, prompt: string, outputText = `output of ${id}`): ContinuityTurn {
  return { id, prompt, outputText };
}

function req(overrides: Partial<ContinuityRequest>): ContinuityRequest {
  return {
    lane: LANE_A,
    priorTurns: [],
    laneCheckpointTurnId: null,
    nativeResumeAvailable: false,
    priorHeadLane: null,
    activePlan: null,
    anchor: null,
    ...overrides,
  };
}

describe("continuity checkpoint math (INV-137)", () => {
  it("a gap (checkpoint older than head) carries only the delta as a packet", () => {
    const prior = [turn("t1", "one"), turn("t2", "two"), turn("t3", "three")];
    const r = buildContinuation(
      req({
        priorTurns: prior,
        laneCheckpointTurnId: "t1",
        nativeResumeAvailable: true,
      }),
    );
    expect(r.disclosure.kind).toBe("packet");
    // delta = turns AFTER t1 = [t2, t3]
    expect(r.disclosure.packetTurns).toBe(2);
    expect(r.packetMarkdown).toContain("two");
    expect(r.packetMarkdown).toContain("three");
    expect(r.packetMarkdown).not.toContain("### Turn 1\n\n**User asked:**\n\none");
  });

  it("without a reachable native session the stale checkpoint is ignored — full packet", () => {
    // A→B→A degenerate: lane A's checkpoint says t2, but its session is gone
    // (nativeResumeAvailable=false) so the whole conversation must be re-sent.
    const prior = [turn("t1", "one"), turn("t2", "two"), turn("t3", "three")];
    const r = buildContinuation(
      req({
        priorTurns: prior,
        laneCheckpointTurnId: "t2",
        nativeResumeAvailable: false,
      }),
    );
    expect(r.disclosure.kind).toBe("packet");
    expect(r.disclosure.packetTurns).toBe(3);
  });

  it("names the lane switched away from when the prior head ran on another lane", () => {
    const prior = [turn("t1", "one"), turn("t2", "two")];
    const r = buildContinuation(
      req({
        lane: LANE_A,
        priorTurns: prior,
        laneCheckpointTurnId: null,
        nativeResumeAvailable: false,
        priorHeadLane: LANE_B,
      }),
    );
    expect(r.disclosure.kind).toBe("packet");
    expect(r.disclosure.laneSwitchedFrom).toEqual(LANE_B);
  });

  it("does NOT report a lane switch for an in-lane continuation", () => {
    const prior = [turn("t1", "one"), turn("t2", "two")];
    const r = buildContinuation(
      req({
        lane: LANE_A,
        priorTurns: prior,
        laneCheckpointTurnId: null,
        nativeResumeAvailable: false,
        priorHeadLane: LANE_A,
      }),
    );
    expect(r.disclosure.laneSwitchedFrom).toBeNull();
  });
});

describe("continuity packet budget + fallback (INV-137)", () => {
  it("bounds a long thread's one-line entries, keeping the newest and naming the omitted oldest", () => {
    const line = "q".repeat(200);
    const prior = Array.from({ length: 120 }, (_, i) =>
      turn(`t${i + 1}`, `${i + 1} ${line}`, line),
    );
    const packet = buildContinuation(req({ priorTurns: prior })).inlineMarkdown ?? "";
    const omitted =
      /- Turns 1–(\d+): omitted from this packet to keep it within its size bound\./.exec(packet);
    expect(omitted).not.toBeNull();
    const first = Number(omitted![1]) + 1;
    expect(packet).toContain(`- Turn ${first} — user: ${first} q`);
    expect(packet).not.toContain(`- Turn ${first - 1} — user:`);
    expect(packet).toContain("### Turn 120");
    expect(Buffer.byteLength(packet, "utf8")).toBeLessThan(26 * 1024);
  });

  it("ends each one-line entry on a whole character within its 200-unit allowance (#577)", () => {
    // UTF-16 unit 200 cuts an emoji in half in `split`, falls between two
    // emoji in `aligned`, and is the exact end of `fits`.
    const split = `a${"😀".repeat(150)}`;
    const aligned = "😀".repeat(150);
    const fits = "😀".repeat(100);
    const big = "x".repeat(6 * 1024);
    const prior = [
      turn("t1", split, fits),
      turn("t2", aligned, "ok"),
      ...Array.from({ length: 4 }, (_, i) => turn(`t${i + 3}`, big, big)),
    ];
    const packet = buildContinuation(req({ priorTurns: prior })).packetMarkdown;
    expect(packet).toContain(`- Turn 1 — user: a${"😀".repeat(99)}… · assistant: ${fits}\n`);
    expect(packet).toContain(`- Turn 2 — user: ${"😀".repeat(100)}… · assistant: ok\n`);
    expect(packet).not.toMatch(/\p{Surrogate}/u);
  });

  it("keeps every turn verbatim and NOT summarized when under budget", () => {
    const prior = [turn("t1", "one", "short a"), turn("t2", "two", "short b")];
    const r = buildContinuation(
      req({ priorTurns: prior, laneCheckpointTurnId: null, nativeResumeAvailable: false }),
    );
    expect(r.disclosure).toMatchObject({ kind: "packet", packetTurns: 2, summarized: false });
    expect(r.packetMarkdown).toContain(
      "### Turn 1\n\n**User asked:**\n\none\n\n**The assistant answered:**\n\nshort a\n\n" +
        "### Turn 2\n\n**User asked:**\n\ntwo\n\n**The assistant answered:**\n\nshort b\n",
    );
    expect(r.packetMarkdown).not.toContain("condensed");
  });

  it("appends the active plan pointer and workspace anchor sections", () => {
    const prior = [turn("t1", "one", "a")];
    const r = buildContinuation(
      req({
        priorTurns: prior,
        laneCheckpointTurnId: null,
        nativeResumeAvailable: false,
        activePlan: { path: "/runs/run-1/final/plan.md", readiness: "ready", planRunId: "run-1" },
        anchor: { headSha: "abc1234", dirtyCount: 2 },
      }),
    );
    expect(r.packetMarkdown).toContain("## Active plan");
    expect(r.packetMarkdown).toContain("/runs/run-1/final/plan.md");
    expect(r.packetMarkdown).toContain("readiness: ready");
    expect(r.packetMarkdown).toContain("## Workspace anchor");
    expect(r.packetMarkdown).toContain("abc1234");
    expect(r.packetMarkdown).toContain("2 file(s)");
  });

  it.each([true, false])("speaks of another folder only when told to (%s)", (otherFolder) => {
    const r = buildContinuation(req({ priorTurns: [turn("t1", "one", "a")], otherFolder }));
    for (const packet of [r.packetMarkdown, r.inlineMarkdown])
      expect(packet?.includes(OTHER_FOLDER_LINE)).toBe(otherFolder);
  });
});

describe("workspace anchor observations (INV-137)", () => {
  afterEach(() => vi.restoreAllMocks(), 0);

  it.each([
    { head: null, status: null, dirtyCount: null },
    { head: "abc1234", status: null, dirtyCount: null },
    { head: null, status: " M changed.txt\n?? new.txt\n", dirtyCount: 2 },
    { head: "abc1234", status: "", dirtyCount: 0 },
    { head: "abc1234", status: " M changed.txt\n?? new.txt\n", dirtyCount: 2 },
  ])("preserves independent readings: $head / $status", async ({ head, status, dirtyCount }) => {
    const readHead = vi.spyOn(workspace, "revParse");
    const readStatus = vi.spyOn(workspace, "statusPorcelain");
    if (head === null) readHead.mockRejectedValue(new Error("HEAD read failed"));
    else readHead.mockResolvedValue(head);
    if (status === null) readStatus.mockRejectedValue(new Error("status read failed"));
    else readStatus.mockResolvedValue(status);

    const anchor = await workspaceAnchor("/fixture/repo");
    expect(anchor).toEqual({ headSha: head, dirtyCount });
    expect(readHead).toHaveBeenCalledWith("/fixture/repo", "HEAD");
    expect(readStatus).toHaveBeenCalledWith("/fixture/repo");
    const result = buildContinuation(req({ priorTurns: [turn("t1", "one")], anchor }));
    expect(result.disclosure.kind).toBe("packet");
    expect(result.packetMarkdown).toContain("one");
    expect(result.packetMarkdown).toContain(
      `HEAD ${head ?? "(unknown)"} · ` +
        (dirtyCount === null
          ? "Uncommitted file count unknown"
          : `${dirtyCount} file(s) with uncommitted changes`) +
        " at the start of this turn.",
    );
    expect(result.packetMarkdown).not.toContain("(unborn)");
    if (dirtyCount === null) expect(result.packetMarkdown).not.toContain("0 file(s)");
  });

  it.each([
    {
      label: "absent",
      anchor: null,
      priorTurns: [turn("t1", "one"), turn("t2", "two")],
      checkpoint: "t2",
    },
    {
      label: "unknown",
      anchor: { headSha: null, dirtyCount: null },
      priorTurns: [turn("t1", "one")],
      checkpoint: "t1",
    },
  ])(
    "keeps fresh and current native turns packet-free with an $label anchor",
    ({ anchor, priorTurns, checkpoint }) => {
      const fresh = buildContinuation(req({ anchor }));
      expect(fresh.disclosure).toMatchObject({ kind: "fresh", packetTurns: 0 });
      expect(fresh.packetMarkdown).toBeNull();
      const native = buildContinuation(
        req({
          priorTurns,
          laneCheckpointTurnId: checkpoint,
          nativeResumeAvailable: true,
          anchor,
        }),
      );
      expect(native.disclosure).toMatchObject({ kind: "native_resume", packetTurns: 0 });
      expect(native.packetMarkdown).toBeNull();
    },
  );
});

describe("continuity summary plan + injection (INV-137, V9c)", () => {
  const big = "x".repeat(6 * 1024);
  const collapsing = (): ContinuityTurn[] =>
    Array.from({ length: 6 }, (_, i) => turn(`t${i + 1}`, `prompt ${i + 1}`, big));

  it("planContinuation matches the boundary buildContinuation actually renders", () => {
    const request = req({
      priorTurns: collapsing(),
      laneCheckpointTurnId: null,
      nativeResumeAvailable: false,
    });
    const plan = planContinuation(request);
    // Only five answers at the 4 KiB verbatim allowance fit in 24 KiB with their headings.
    expect(plan.kind).toBe("packet");
    expect(plan.delta.map((t) => t.id)).toEqual(["t1", "t2", "t3", "t4", "t5", "t6"]);
    expect(plan.collapsedPrefix.map((t) => t.id)).toEqual(["t1"]);
    const mech = buildContinuation(request);
    expect(mech.disclosure).toMatchObject({ kind: "packet", packetTurns: 6, summarized: true });
    expect(mech.packetMarkdown).toContain("condensed");
    expect(mech.packetMarkdown?.match(/^- Turn \d+ — user: prompt \d+|^### Turn \d+$/gm)).toEqual([
      "- Turn 1 — user: prompt 1",
      "### Turn 2",
      "### Turn 3",
      "### Turn 4",
      "### Turn 5",
      "### Turn 6",
    ]);
    expect(mech.packetMarkdown).toContain("### Turn 6\n\n**User asked:**\n\nprompt 6\n");
  });

  it("a cached summary of the collapsed turns REPLACES the one-liner collapse", () => {
    const request = req({
      priorTurns: collapsing(),
      laneCheckpointTurnId: null,
      nativeResumeAvailable: false,
    });
    const plan = planContinuation(request);
    const r = buildContinuation({
      ...request,
      cachedSummary: {
        key: summaryKey(plan.collapsedPrefix),
        text: "SUMMARY: decisions X, state Y, open item Z.",
      },
    });
    expect(r.disclosure.kind).toBe("packet");
    expect(r.disclosure.summarized).toBe(true);
    expect(r.packetMarkdown).toContain("## Earlier conversation (summary)");
    expect(r.packetMarkdown).toContain("SUMMARY: decisions X, state Y, open item Z.");
    expect(r.packetMarkdown).toContain("cached conversation summary below");
    // The collapsed prefix's one-liners are GONE (replaced by prose); the most
    // recent turn stays verbatim.
    expect(r.packetMarkdown).not.toMatch(/- Turn 1 — user: prompt 1/);
    expect(r.packetMarkdown).toContain("## Recent turns");
    // Every collapsed turn was answered: nothing is listed beside the summary (#405).
    expect(r.packetMarkdown).not.toContain("Recorded output of the summarized turns");
  });

  it("a STALE summary (boundary moved) is ignored — mechanical one-liners render", () => {
    const request = req({
      priorTurns: collapsing(),
      laneCheckpointTurnId: null,
      nativeResumeAvailable: false,
    });
    const r = buildContinuation({
      ...request,
      cachedSummary: { key: summaryKey([{ id: "some-other-turn" }]), text: "stale summary text" },
    });
    expect(r.packetMarkdown).not.toContain("stale summary text");
    expect(r.packetMarkdown).toMatch(/- Turn 1 — user: prompt 1/);
    expect(r.packetMarkdown).toContain("was unavailable");
  });

  it("a summary serves only the turns it was made from, though both packets collapse up to the same turn", () => {
    const decision = "DECISION: keep the retry loop";
    const thread = [
      turn("t1", decision, "ok"),
      ...["t2", "t3", "t4", "t5", "t6", "t7"].map((id) => turn(id, "x".repeat(4096), "ok")),
      turn("t8", "back", "ok"),
    ];
    // A lane that has seen turn 1 is told turns 2–7; a new session is told all eight.
    const missed = req({
      priorTurns: thread.slice(0, 7),
      laneCheckpointTurnId: "t1",
      nativeResumeAvailable: true,
    });
    const whole = req({ priorTurns: thread });
    const collapsed = (request: ContinuityRequest) => planContinuation(request).collapsedPrefix;
    expect(collapsed(missed).map((t) => t.id)).toEqual(["t2"]);
    expect(collapsed(whole).map((t) => t.id)).toEqual(["t1", "t2"]);
    const packet = (request: ContinuityRequest, madeFrom: ContinuityRequest) =>
      buildContinuation({
        ...request,
        cachedSummary: { key: summaryKey(collapsed(madeFrom)), text: "SUMMARY-PROSE" },
      }).packetMarkdown;
    expect(packet(missed, missed)).toContain("SUMMARY-PROSE");
    expect(packet(whole, whole)).toContain("SUMMARY-PROSE");
    expect(packet(missed, whole)).not.toContain("SUMMARY-PROSE");
    expect(packet(whole, missed)).not.toContain("SUMMARY-PROSE");
    expect(packet(whole, missed)).toContain(`- Turn 1 — user: ${decision} · assistant: ok\n`);
  });

  it("a summary is never applied when the packet does not collapse", () => {
    const request = req({
      priorTurns: [turn("t1", "one", "short"), turn("t2", "two", "short")],
      laneCheckpointTurnId: null,
      nativeResumeAvailable: false,
    });
    const plan = planContinuation(request);
    expect(plan.collapsedPrefix).toEqual([]);
    const r = buildContinuation({
      ...request,
      cachedSummary: { key: summaryKey(plan.collapsedPrefix), text: "should not appear" },
    });
    expect(r.disclosure.summarized).toBe(false);
    expect(r.packetMarkdown).not.toContain("should not appear");
    expect(r.packetMarkdown).not.toContain("(summary)");
  });
});

describe("#405 a turn without a final answer, past the output allowance", () => {
  const SOURCE = "/runs/run-1/final/retained-output.md";
  const LATEST = "LATEST-STATE: the deadline check belongs in retry.ts";
  const STEPS = Array.from({ length: 300 }, (_, i) => `step ${i}: nothing new.`);
  const LONG = `${STEPS.join("\n")}\n${LATEST}`;
  const NO_BROKEN_CHAR = /\uFFFD|\p{Surrogate}/u;
  const row = (seq: number, payload: Record<string, unknown>): RunEvent =>
    ({ seq, ts: "t", run_id: "r", task_id: "k", type: "harness.event", payload }) as RunEvent;
  /** The retained file event-log writes for one attempt that said `speech`. */
  const retainedFile = (speech: string): string => {
    const meta = { attempt_id: "a01", harness_id: "claude", session_id: "s1" };
    const events = [
      row(1, { ...meta, type: "started" }),
      row(2, { ...meta, type: "message", text: speech }),
    ];
    return retainedOutput(events) ?? "";
  };
  const unfinished = (outputText: string): ContinuityTurn => ({
    id: "t1",
    prompt: "audit the retry loop",
    outputText,
    noFinalAnswer: "ended",
    outputSource: SOURCE,
  });
  const big = "x".repeat(6 * 1024);
  const collapsing = (first: ContinuityTurn): ContinuityTurn[] => [
    first,
    ...Array.from({ length: 5 }, (_, i) => turn(`t${i + 2}`, big, big)),
  ];
  const packetOf = (priorTurns: ContinuityTurn[]): string =>
    buildContinuation(req({ priorTurns })).packetMarkdown ?? "";
  const line1 = (packet: string) => packet.split("\n").find((l) => l.startsWith("- Turn 1 "));

  it("names the event log when the retained output is entirely blank", () => {
    const log = "/runs/run-1/events.jsonl";
    const packet = packetOf([{ ...unfinished(" \t\r\n "), outputSource: log }]);
    expect(packet).toContain(`_(no text was recorded; any commands it ran are in ${log},`);
  });

  it("keeps the newest end of its output in a verbatim entry and names the file holding it whole", () => {
    const whole = retainedFile(LONG);
    const packet = packetOf([unfinished(whole)]);
    const size = Buffer.byteLength(whole, "utf8");
    const mark = `[earlier output truncated; the whole output is ${size} bytes, complete in ${SOURCE}]\n…`;
    expect(packet).toContain(mark);
    const kept = packet.slice(packet.indexOf(mark) + mark.length, -1);
    expect(whole.endsWith(kept)).toBe(true);
    expect(Buffer.byteLength(kept, "utf8")).toBeLessThanOrEqual(PER_TURN_BUDGET_BYTES / 2);
    expect(kept).toContain(LATEST);
    // The retained file's fixed preamble no longer spends the allowance.
    expect(packet).not.toContain("Attempts and physical sessions are kept separate.");
  });

  it("starts the kept end on a whole UTF-8 character", () => {
    for (const char of ["Ж", "中", "😀"]) {
      // Trailing ASCII moves where the kept end begins inside the wide characters.
      for (let pad = 0; pad < 4; pad += 1) {
        const text = `${char.repeat(3000)}${"a".repeat(pad)}`;
        const packet = packetOf([unfinished(text)]);
        const kept = packet.split(`complete in ${SOURCE}]\n…`)[1]!.trimEnd();
        const keptBytes = Buffer.byteLength(kept, "utf8");
        expect(text.endsWith(kept)).toBe(true);
        expect(keptBytes).toBeLessThanOrEqual(PER_TURN_BUDGET_BYTES / 2);
        expect(keptBytes).toBeGreaterThan(PER_TURN_BUDGET_BYTES / 2 - Buffer.byteLength(char));
        expect(packet).not.toMatch(NO_BROKEN_CHAR);
      }
    }
  });

  it("an answer keeps its start and names its file where cut; without a file the mark is unchanged", () => {
    const answer = `ANSWER-HEAD ${"z".repeat(9000)} ANSWER-END`;
    const file = "/runs/run-2/final/answer.md";
    const named = packetOf([{ ...turn("t1", "q", answer), outputSource: file }]);
    const size = Buffer.byteLength(answer, "utf8");
    expect(named).toContain("**The assistant answered:**\n\nANSWER-HEAD ");
    expect(named).toContain(
      `z\n…[truncated; the whole output is ${size} bytes, complete in ${file}]\n`,
    );
    expect(named).not.toContain("ANSWER-END");
    expect(packetOf([turn("t1", "q", answer)])).toContain("z\n…[truncated]\n");
    const huge = "y".repeat(TOTAL_BUDGET_BYTES * 2);
    expect(packetOf([turn("t1", "big", huge)])).toContain(
      `\n\n${"y".repeat(4096)}\n…[truncated]\n`,
    );
  });

  it("a long plan keeps its open questions beside its start: the next message may answer them", () => {
    const [half, file] = [PER_TURN_BUDGET_BYTES / 4, "/runs/run-2/final/plan.md"];
    const asked = "## Open Questions\n\n- [single] Which store? :: SQLite :: Files";
    const shown = (plan: string) => {
      const [, output] = packetOf([{ ...turn("t1", "q", plan), outputSource: file }]).split(
        "**The assistant answered:**\n\n",
      );
      const whole = `the whole output is ${Buffer.byteLength(plan, "utf8")} bytes`;
      return output!.trimEnd().split(`\n…[truncated; ${whole}, complete in ${file}]`);
    };
    const [start, rest, ...none] = shown(`PLAN-START ${"z".repeat(9000)}\n\n${asked}`);
    expect({ rest, none }).toEqual({ rest: `\n\n${asked}`, none: [] });
    expect(start).toMatch(/^PLAN-START z+$/);
    expect(Buffer.byteLength(start! + asked, "utf8")).toBe(half * 2);
    // Questions that outgrow half of the allowance are cut there, and the cut names the file too.
    const [begins, questions, end] = shown(`PLAN-START ${"z".repeat(9000)}\n\n${asked.repeat(99)}`);
    expect(begins).toMatch(/^PLAN-START z+$/);
    expect(questions).toBe(`\n\n${asked.repeat(99).slice(0, half)}`);
    expect(end).toBe("");
    // An answer that opens with such a heading keeps as much of its text as any other.
    const early = `## Open questions, all settled\n\n${"z".repeat(9000)}`;
    expect(shown(early)).toEqual([early.slice(0, half * 2), ""]);
  });

  it("keeps the questions questions.json is read from, wherever they stand, and marks what is cut", () => {
    const file = "/runs/run-2/final/plan.md";
    const asked = "## Open Questions\n\n- [single] Which store? :: SQLite :: Files";
    const tail = `## Appendix\n\nTAIL-START ${"t".repeat(9000)} TAIL-END`;
    // A later heading that only mentions them: the last such heading is not the plan's block.
    const later = "## Why no open questions remain on naming\n\nDECOY settled.";
    const plan = `PLAN-START\n\n${asked}\n\n${tail}\n\n${later}`;
    expect(extractPlanQuestions(plan).questions.map((q) => q.prompt)).toEqual(["Which store?"]);
    const mark = (text: string) =>
      `…[truncated; the whole output is ${Buffer.byteLength(text, "utf8")} bytes, complete in ${file}]`;
    const planned = { ...turn("t1", "q", plan), outputSource: file };
    const verbatim = packetOf([planned]);
    expect(verbatim).toContain(`PLAN-START\n\n${asked}\n\n## Appendix\n\nTAIL-START t`);
    expect(verbatim).toContain(`t\n${mark(plan)}\n`);
    expect(verbatim).not.toContain("DECOY");
    // No room for what follows the questions: that it is missing is still said.
    const full = `PLAN-START ${"z".repeat(9000)}\n\n${asked}\n\nAFTER\n\n${later}`;
    const cut = packetOf([{ ...planned, outputText: full }]);
    expect(cut).toContain(`${asked}\n\nAFTER\n\n${mark(full)}\n`);
    expect(cut).not.toContain("DECOY");
    // In one line too, with the file where the questions themselves are cut.
    const collapsed = (text: string) =>
      line1(packetOf(collapsing({ ...planned, outputText: text })));
    expect(collapsed(plan)).toMatch(
      /^- Turn 1 — user: q · assistant: PLAN-START .+… · open questions: - \[single\] Which store\? :: SQLite :: Files$/,
    );
    expect(collapsed(`${"z".repeat(300)}\n\n${asked} ${"o".repeat(300)}`)).toMatch(
      / · open questions: - \[single\] Which store\? .+o… \(whole output: \/runs\/run-2\/final\/plan\.md\)$/,
    );
  });

  it("the latest plan is not called approved, and a turn that implemented one names its own", () => {
    const own = "/runs/run-3/context/PLAN.md";
    const activePlan = { path: "/runs/run-2/final/plan.md", readiness: "ready", planRunId: "r2" };
    const sent = { ...turn("t1", "Implement the plan"), implementedPlan: own };
    const packet = buildContinuation(req({ priorTurns: [sent], activePlan })).packetMarkdown!;
    expect(packet).toContain(
      `The thread's latest plan is at: ${activePlan.path} (readiness: ready)`,
    );
    expect(packet).not.toContain("approved plan");
    expect(packet).toContain(
      `Implement the plan\n\n_(The turn was sent to implement the plan in ${own}.)_`,
    );
    expect(line1(packetOf(collapsing(sent)))).toContain(
      `user: Implement the plan (implements the plan in ${own}) · assistant: output of t1`,
    );
  });

  it("a recorded output that could not be read is named, never told as nothing recorded", () => {
    const file = "/runs/run-2/final/answer.md";
    const lost: ContinuityTurn = { ...unfinished(""), noFinalAnswer: "unread", outputSource: file };
    const missing = `it is missing here; its file is ${file}`;
    expect(packetOf([lost])).toContain(`What this turn recorded could not be read.`);
    expect(packetOf([lost])).toContain(`_(${missing})_`);
    const thread = collapsing(lost);
    const { collapsedPrefix } = planContinuation(req({ priorTurns: thread }));
    const cachedSummary = { key: summaryKey(collapsedPrefix), text: "PROSE" };
    // Beside a summary as well, which was made without it.
    for (const summary of [null, cachedSummary])
      expect(
        line1(
          buildContinuation(req({ priorTurns: thread, cachedSummary: summary })).packetMarkdown!,
        ),
      ).toBe(
        `- Turn 1 — user: audit the retry loop · assistant (recorded output could not be read): (${missing})`,
      );
  });

  it("a collapsed entry keeps the end of its output, not the retained file's preamble, and names the file", () => {
    const speech = `PARTIAL-SPEECH the retry loop ignores the deadline. ${LATEST}`;
    const line = line1(packetOf(collapsing(unfinished(retainedFile(speech)))));
    expect(line).toContain("assistant (ended without a final answer): …");
    expect(line).toContain(speech);
    expect(line).not.toContain("# Retained output");
    expect(line?.endsWith(` (whole output: ${SOURCE})`)).toBe(true);
    // An unfinished output that fits is shown whole, with no address.
    expect(line1(packetOf(collapsing(unfinished("short partial"))))).toBe(
      "- Turn 1 — user: audit the retry loop · assistant (ended without a final answer): short partial",
    );
    // An answered line is unchanged: its start, and no address.
    const answered = {
      ...turn("t1", "q", "y".repeat(500)),
      outputSource: "/runs/run-2/final/answer.md",
    };
    expect(line1(packetOf(collapsing(answered)))).toBe(
      `- Turn 1 — user: q · assistant: ${"y".repeat(200)}…`,
    );
  });

  it("a collapsed entry's kept end starts on a whole character", () => {
    const text = `${"😀".repeat(150)}b`; // its last 200 UTF-16 units begin with a low surrogate
    const packet = packetOf(collapsing(unfinished(text)));
    expect(line1(packet)).toBe(
      `- Turn 1 — user: audit the retry loop · assistant (ended without a final answer): …${"😀".repeat(99)}b (whole output: ${SOURCE})`,
    );
    expect(packet).not.toMatch(NO_BROKEN_CHAR);
  });

  it("a summary of the collapsed turns keeps each unfinished turn's line beside it, whatever it says", () => {
    const priorTurns: ContinuityTurn[] = [
      unfinished(retainedFile(LONG)),
      { ...unfinished(`${"😀".repeat(150)}b`), id: "t2", noFinalAnswer: "unknown" },
      ...Array.from({ length: 5 }, (_, i) => turn(`t${i + 3}`, big, big)),
    ];
    const request = req({ priorTurns });
    const plan = planContinuation(request);
    expect(plan.collapsedPrefix.map((t) => t.id).slice(0, 3)).toEqual(["t1", "t2", "t3"]);
    const listed = (packet: string) => packet.split("\n").filter((l) => l.startsWith("- Turn "));
    // Without a summary the two unfinished turns are these lines; a summary keeps them.
    const kept = listed(packetOf(priorTurns)).slice(0, 2);
    expect(kept[0]).toContain(LATEST);
    expect(kept[0]?.endsWith(` (whole output: ${SOURCE})`)).toBe(true);
    // This summary says nothing of the partial output.
    const summary = { key: summaryKey(plan.collapsedPrefix), text: "OLD-SUMMARY: read." };
    const packet = buildContinuation({ ...request, cachedSummary: summary }).packetMarkdown ?? "";
    expect(packet).toContain(
      "## Earlier conversation (summary)\n\nOLD-SUMMARY: read.\n\n" +
        "Recorded output of the summarized turns that have no final answer (not a completion verdict):\n\n" +
        `${kept.join("\n")}\n\n## Recent turns\n`,
    );
    // The answered collapsed turns stay replaced by the summary.
    expect(listed(packet)).toEqual(kept);
    expect(packet).not.toMatch(NO_BROKEN_CHAR);
  });
});

describe("the inline copy a prompt carries beside a summary stays bounded (raw API)", () => {
  /** `count` turns of 200-character questions and outputs; `failed(n)` says which ended
   * without a final answer. */
  const thread = (count: number, failed: (n: number) => boolean): ContinuityTurn[] =>
    Array.from({ length: count }, (_, i) => {
      const n = i + 1;
      const t = turn(`t${n}`, `${n} ${"q".repeat(200)}`, `${n} ${"o".repeat(200)}`);
      if (!failed(n)) return t;
      return { ...t, noFinalAnswer: "ended", outputSource: `/runs/r${n}/final/retained-output.md` };
    });
  const summarized = (priorTurns: ContinuityTurn[], text = "SUMMARY: short.") => {
    const request = req({ priorTurns });
    const plan = planContinuation(request);
    const summary = { key: summaryKey(plan.collapsedPrefix), text };
    return { plan, r: buildContinuation({ ...request, cachedSummary: summary }) };
  };
  const size = (text: string | null) => Buffer.byteLength(text ?? "", "utf8");
  const lineOf = (packet: string, n: number) =>
    packet.split("\n").find((l) => l.startsWith(`- Turn ${n} — user:`));
  const OMITTED =
    /^- (\d+) older turns without a final answer \(between Turn (\d+) and Turn (\d+)\): omitted from this packet to keep it within its size bound\.$/m;

  it("keeps the complete mechanical turn list on disk and counts only turns sent inline", () => {
    const request = req({ priorTurns: thread(120, (n) => n === 1) });
    const withInline = buildContinuation(request);
    const fileOnly = buildContinuation(request, false);
    const inline = withInline.inlineMarkdown!;
    const full = fileOnly.packetMarkdown!;
    const count = (text: string) => text.match(/^(?:- Turn|### Turn) \d+\b/gm)?.length;
    expect(count(full)).toBe(120);
    expect(full).toContain("/runs/r1/final/retained-output.md");
    expect(withInline.packetMarkdown).toBe(full);
    expect(fileOnly.inlineMarkdown).toBeNull();
    expect(fileOnly.disclosure.packetTurns).toBe(120);
    expect(inline).not.toContain("/runs/r1/final/retained-output.md");
    expect(withInline.disclosure.packetTurns).toBe(count(inline));
    expect(withInline.disclosure.packetTurns).toBeLessThan(120);
    expect(size(inline)).toBeLessThan(TOTAL_BUDGET_BYTES + 1024);
  });

  it("keeps the newest unfinished lines, counts the rest as unanswered, and THREAD.md keeps every line", () => {
    for (const count of [120, 400]) {
      const { plan, r } = summarized(thread(count, () => true));
      const [inline, full] = [r.inlineMarkdown ?? "", r.packetMarkdown ?? ""];
      const collapsed = plan.collapsedPrefix.length;
      // The inline copy does not grow with the thread (THREAD.md was 58,685 B at 120).
      expect(size(inline)).toBeLessThan(TOTAL_BUDGET_BYTES + 2 * 1024);
      expect(size(full)).toBeGreaterThan(2 * TOTAL_BUDGET_BYTES);
      for (let n = 1; n <= collapsed; n += 1) expect(lineOf(full, n)).toBeDefined();
      expect(full).not.toMatch(OMITTED);
      const [, omitted, first, last] = OMITTED.exec(inline)!.map(Number);
      expect([first, last]).toEqual([1, omitted]);
      expect(lineOf(inline, omitted!)).toBeUndefined();
      for (let n = omitted! + 1; n <= collapsed; n += 1) {
        expect(inline).toContain(`${lineOf(full, n)}\n`);
      }
      // No turn is called answered, the summary stays, and the newest turn is verbatim.
      expect(inline).not.toContain("**The assistant answered:**");
      expect(inline).toContain("## Earlier conversation (summary)\n\nSUMMARY: short.\n");
      expect(inline).toMatch(/### Turn \d+\n\n\*\*User asked:\*\*/);
      expect(inline.indexOf("## Recent turns")).toBeGreaterThan(inline.search(OMITTED));
      expect(inline).toContain(`### Turn ${count}\n`);
    }
  });

  it("names the span of omitted unfinished turns among answered ones, and only those", () => {
    const { r } = summarized(thread(240, (n) => n % 2 === 0));
    const inline = r.inlineMarkdown ?? "";
    const [, omitted, first, last] = OMITTED.exec(inline)!.map(Number);
    expect([first, last]).toEqual([2, 2 * omitted!]);
    const listed = inline.split("\n").filter((l) => l.startsWith("- Turn "));
    expect(listed.length).toBeGreaterThan(0);
    for (const line of listed) expect(line).toContain("assistant (ended without a final answer)");
    const next = last! + 2;
    expect(listed[0]).toContain(`- Turn ${next} — user: ${next} q`);
    expect(listed[0]).toBe(lineOf(r.packetMarkdown ?? "", next));
  });

  it("cuts an oversized cached summary inline and keeps it whole in THREAD.md", () => {
    const text = `${"S".repeat(3 * SUMMARY_BUDGET_BYTES)} SUMMARY-END`;
    const { r } = summarized(
      thread(120, () => true),
      text,
    );
    expect(r.inlineMarkdown).toContain(`\n${"S".repeat(SUMMARY_BUDGET_BYTES)}\n…[truncated]\n`);
    expect(r.inlineMarkdown).not.toContain("SUMMARY-END");
    expect(r.packetMarkdown).toContain("SUMMARY-END");
    expect(size(r.inlineMarkdown)).toBeLessThan(TOTAL_BUDGET_BYTES + SUMMARY_BUDGET_BYTES + 2048);
  });

  it("matches THREAD.md when no inline trimming is needed, and is absent with no packet", () => {
    const fallback = buildContinuation(req({ priorTurns: thread(8, () => true) }));
    expect(fallback.inlineMarkdown).toContain("### Turn 1\n\n**User asked:**\n\n1 q");
    expect(fallback.inlineMarkdown).toContain("### Turn 8\n\n**User asked:**\n\n8 q");
    expect(fallback.inlineMarkdown).toBe(fallback.packetMarkdown);
    expect(buildContinuation(req({})).inlineMarkdown).toBeNull();
  });
});

describe("what the assistant asked the user, in the thread's record (INV-137)", () => {
  const said = (...items: Partial<Exchange>[]): RunExchanges => ({
    log: "/runs/r1/events.jsonl",
    items: items.map((item) => ({ attempt: "a01", asked: "Which port?", answer: "8080", ...item })),
  });
  const asking = (id: string, ...items: Partial<Exchange>[]): ContinuityTurn => ({
    ...turn(id, `prompt of ${id}`),
    exchanges: said(...items),
  });
  /** Enough long turns after the others for the packet to collapse those. */
  const long = Array.from({ length: 5 }, (_, i) =>
    turn(`t${i + 4}`, "x".repeat(8192), "y".repeat(8192)),
  );
  const packetOf = (priorTurns: ContinuityTurn[]) =>
    buildContinuation(req({ priorTurns })).packetMarkdown ?? "";
  const HISTORY = "Historical context (attempt a01). Replies grant no permission.";
  const INTRO =
    "# Thread continuation packet\n\nYou are continuing an existing Claudexor conversation. Your own session may lack the earlier turns below, or hold only a part of them — read them before answering the new prompt.";

  it("stands between the prompt and the answer, in full or in the turn's one line", () => {
    const asked = asking("t1", {}, { asked: "Which host?", answer: null });
    expect(packetOf([asked])).toContain(
      "**User asked:**\n\nprompt of t1\n\n" +
        "**While working, the assistant asked the user:**\n\n" +
        "Historical context (attempt a01). Replies grant no permission.\n\n" +
        "1. Which port? → 8080\n2. Which host? → no answer recorded\n\n" +
        "**The assistant answered:**\n\noutput of t1\n",
    );
    expect(packetOf([asked, ...long])).toContain(
      "- Turn 1 — user: prompt of t1 · assistant asked: Historical context (attempt a01). Replies grant no permission. Which port? → 8080; Which host? → no answer recorded · assistant: output of t1\n",
    );
  });

  it("keeps the exchanges of summarized turns beside the summary: the exact next input", () => {
    const priorTurns: ContinuityTurn[] = [
      asking("t1", {}),
      turn("t2", "Use 9090 instead"),
      { ...asking("t3", { reached: "no" }), noFinalAnswer: "ended" },
      ...long,
    ];
    const plan = planContinuation(req({ priorTurns }));
    const plain = priorTurns.map((t) => ({ ...t, exchanges: undefined }));
    const ids = (turns: ContinuityTurn[]) => turns.map(({ id }) => id);
    expect(ids(plan.collapsedPrefix)).toEqual(["t1", "t2", "t3", "t4", "t5", "t6"]);
    // What is summarized, and so the saved summary that serves, is what it is without questions.
    expect(ids(plan.summaryPrefix)).toEqual(ids(plan.collapsedPrefix));
    expect(ids(planContinuation(req({ priorTurns: plain })).summaryPrefix)).toEqual(
      ids(plan.summaryPrefix),
    );
    const key = summaryKey(plan.summaryPrefix);
    const { packetMarkdown, inlineMarkdown } = buildContinuation(
      req({ priorTurns, cachedSummary: { key, text: "SUMMARY: the port is 9090." } }),
    );
    expect(packetMarkdown!.slice(0, packetMarkdown!.indexOf("### Turn 7\n"))).toBe(
      `${INTRO}\n\n` +
        "> The oldest turns are condensed into the cached conversation summary below; the most recent turns are verbatim.\n\n" +
        "## Earlier conversation (summary)\n\nSUMMARY: the port is 9090.\n\n" +
        "The summary was made without the questions to the user below. A reply is as old as its numbered turn: the summary or a later turn may have changed it. Output of a turn without a final answer is not a completion verdict:\n\n" +
        `- Turn 1 — user: prompt of t1 · assistant asked: ${HISTORY} Which port? → 8080 · assistant: output of t1\n` +
        `- Turn 3 — user: prompt of t3 · assistant asked: ${HISTORY} Which port? → 8080 [the assistant never got this answer] · assistant (ended without a final answer): output of t3\n\n` +
        "## Recent turns\n\n",
    );
    expect(inlineMarkdown).toBe(packetMarkdown);
  });

  it("bounds what stands beside a summary, and counts and locates what it leaves out inline", () => {
    const priorTurns = Array.from({ length: 60 }, (_, i): ContinuityTurn => {
      const id = `t${i + 1}`;
      const exchanges = said({ answer: `REPLY-${i + 1} ${"界".repeat(240)}` });
      const prompt = `${id} ${"p".repeat(600)}`;
      return { ...turn(id, prompt), exchanges: { ...exchanges, log: `/runs/${id}/events.jsonl` } };
    });
    const request = req({ priorTurns });
    const plan = planContinuation(request);
    const [covered, collapsed] = [plan.summaryPrefix.length, plan.collapsedPrefix.length];
    expect(covered).toBeGreaterThan(1);
    expect(collapsed).toBeGreaterThan(covered);
    const text = "S".repeat(SUMMARY_BUDGET_BYTES);
    const cachedSummary = { key: summaryKey(plan.summaryPrefix), text };
    const result = buildContinuation({ ...request, cachedSummary });
    const inline = result.inlineMarkdown!;
    // Nothing is left out of the file.
    expect(result.packetMarkdown!.match(/Which port\? → REPLY-/g)).toHaveLength(60);
    expect(result.packetMarkdown).not.toContain("omitted from this packet");
    const cut = "omitted from this packet to keep it within its size bound.";
    const where = "Their newest questions to the user are in the event log";
    expect(inline).toContain(
      `- ${covered} older turns with questions to the user or without a final answer (between Turn 1 and Turn ${covered}): ${cut} ${where} /runs/t${covered}/events.jsonl\n\n` +
        "One-line entries of the turns after the summarized ones:\n\n" +
        `- Turns ${covered + 1}–`,
    );
    const last = Number(new RegExp(`- Turns ${covered + 1}–(\\d+): `).exec(inline)![1]);
    expect(last).toBeLessThan(collapsed);
    expect(inline).toContain(
      `–${last}: ${cut} ${where} /runs/t${last}/events.jsonl\n- Turn ${last + 1} — `,
    );
    expect(inline).not.toContain(`REPLY-${last} `);
    for (let n = last + 1; n <= 60; n += 1) expect(inline).toContain(`REPLY-${n} `);
    // The summary covers the first group, so only the second one is not told at all.
    expect(result.disclosure.packetTurns).toBe(60 - (last - covered));
    expect(Buffer.byteLength(inline)).toBeLessThan(
      TOTAL_BUDGET_BYTES + SUMMARY_BUDGET_BYTES + 2048,
    );
  });

  it("counts older entries omitted inline and keeps their exchanges in the file", () => {
    const priorTurns = Array.from({ length: 80 }, (_, i) =>
      asking(`t${i + 1}`, { answer: `REPLY-${i + 1} ${"界".repeat(240)}` }),
    );
    const result = buildContinuation(req({ priorTurns }));
    const inline = result.inlineMarkdown!;
    const full = result.packetMarkdown!;
    expect(full.match(/Which port\? → REPLY-/g)).toHaveLength(priorTurns.length);
    expect(full).not.toMatch(/\uFFFD|\p{Surrogate}/u);
    const omitted = Number(/Turns 1–(\d+): omitted/.exec(inline)?.[1]);
    expect(omitted).toBeGreaterThan(0);
    expect(inline).not.toContain(`REPLY-${omitted} `);
    expect(inline).toContain(`REPLY-${omitted + 1} `);
    expect(inline).toContain("### Turn 80\n");
    expect(result.disclosure.packetTurns).toBe(priorTurns.length - omitted);
    expect(Buffer.byteLength(inline)).toBeLessThan(TOTAL_BUDGET_BYTES + 1024);
  });

  describe("a reply of the checkpoint's turn that the session may lack", () => {
    const source = "/runs/r1/events.jsonl";
    const resumed = {
      priorTurns: [turn("t1", "one")],
      laneCheckpointTurnId: "t1",
      nativeResumeAvailable: true,
      unheardAnswers: { source, text: "1. Which port? → 8080" },
    };
    const correctionEvidence = [{ source, text: "Use port 9" }];
    const reply =
      "## Answers possibly missing from the retained history\n\n1. Which port? → 8080\n\n[From the last turn that history is known to hold";
    const corrections =
      "## User messages possibly missing from the retained history\n\n" +
      "These messages have uncertain delivery after a Claude session transfer. Reconcile them against the retained history and workspace before acting. Do not replay them automatically.\n\n" +
      `Source: ${source}\n\nUse port 9\n`;

    it("is told alone, with its source, to a session that has every turn", () => {
      const note = `${reply}. Source: ${source}]\n`;
      expect(buildContinuation(req(resumed))).toMatchObject({
        disclosure: { kind: "native_resume", packetTurns: 0 },
        packetMarkdown: note,
        inlineMarkdown: note,
      });
      const both = buildContinuation(req({ ...resumed, correctionEvidence }));
      expect(both.packetMarkdown).toBe(`${note}\n${corrections}`);
      expect(both.inlineMarkdown).toBe(both.packetMarkdown);
    });

    it("stands before the newer turns, which may correct it: the exact next input", () => {
      const priorTurns = [...resumed.priorTurns, turn("t2", "Use 9090, not 8080")];
      const told =
        `${INTRO}\n\n${reply}, before Turn 1 below. The turns below are newer and may have changed these replies. Source: ${source}]\n\n` +
        "## Earlier turns\n\n### Turn 1\n\n**User asked:**\n\nUse 9090, not 8080\n\n" +
        "**The assistant answered:**\n\noutput of t2\n";
      const alone = buildContinuation(req({ ...resumed, priorTurns }));
      expect(alone.packetMarkdown).toBe(told);
      expect(alone.inlineMarkdown).toBe(told);
      // The evidence of a reversed transfer keeps its own section.
      const both = buildContinuation(req({ ...resumed, priorTurns, correctionEvidence }));
      expect(both.packetMarkdown).toBe(`${told}\n\n${corrections}`);
      expect(both.inlineMarkdown).toBe(both.packetMarkdown);
    });
  });
});
