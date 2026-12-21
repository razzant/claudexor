import { ControlTimelineEvent, FallbackReason } from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { timelineEvents, type RunEventsIntegrity } from "./run-timeline.js";

// Track redaction calls separately from the work of projecting exact text (INV-146).
vi.mock("@claudexor/util", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@claudexor/util")>();
  return { ...actual, redactSecrets: vi.fn(actual.redactSecrets) };
});

const MAX = 500;
const SECRET = `sk-ant-${"a".repeat(40)}`;
const CLEAN: RunEventsIntegrity = {
  absent: false,
  unreadable: false,
  malformedLines: 0,
  nonObjectLines: 0,
};
const INTEGRITY: Array<RunEventsIntegrity | undefined> = [
  undefined,
  CLEAN,
  { ...CLEAN, malformedLines: 2, nonObjectLines: 1 },
  { ...CLEAN, unreadable: true },
];

const text = (i: number) => `row ${i}: ранний 🌿 é 漢字\n`;

function displayedRow(i: number, body = text(i)): Record<string, unknown> {
  return {
    ts: "2026-10-27T00:00:00.000Z",
    type: "harness.event",
    payload: {
      harness_id: "cursor",
      attempt_id: "a01",
      type: i % 2 ? "message" : "thinking",
      text: body,
      payload: { delta: i % 3 === 0 },
    },
  };
}

/** Cursor's per-call flush: retained evidence that is never a timeline row. */
function bufferedRow(i: number): Record<string, unknown> {
  return {
    type: "harness.event",
    payload: {
      harness_id: "cursor",
      attempt_id: "a01",
      type: "message",
      text: `buffered ${i}`,
      payload: { buffered: true, model_call_id: `call-${i}` },
    },
  };
}

/** `displayed` timeline rows with buffered rows before, between and after them;
 * the newest displayed row carries a secret. */
function history(displayed: number): Record<string, unknown>[] {
  const events = [bufferedRow(-1)];
  for (let i = 0; i < displayed; i++) {
    events.push(displayedRow(i, i === displayed - 1 ? `newest ${SECRET} ✓` : text(i)));
    if (i % 3 === 2) events.push(bufferedRow(i));
  }
  events.push(bufferedRow(displayed));
  return events;
}

/** The pre-window algorithm through the unchanged single-row projection:
 * project EVERY event first, then keep the newest 500 rows. */
function projectThenBound(
  events: Record<string, unknown>[],
  integrity?: RunEventsIntegrity,
): ControlTimelineEvent[] {
  const rows = events.flatMap((ev) => timelineEvents({}, [ev]));
  const kept = rows.slice(-MAX);
  if (rows.length > MAX) {
    kept.unshift(
      ControlTimelineEvent.parse({
        type: "timeline.truncated",
        title: `${rows.length - MAX} earlier event(s) omitted from this projection`,
        detail: "Full history remains in events.jsonl.",
        severity: "info",
        rawRef: "events.jsonl",
      }),
    );
  }
  return [...timelineEvents({}, [], integrity), ...kept];
}

describe("timelineEvents selects its display window before projecting", () => {
  it.each([0, 499, 500, 501])("matches project-then-bound with %i displayed rows", (n) => {
    const events = history(n);
    for (const integrity of INTEGRITY) {
      const rows = timelineEvents({}, events, integrity);
      expect(JSON.stringify(rows)).toBe(JSON.stringify(projectThenBound(events, integrity)));
      expect(rows.filter((row) => !row.type.startsWith("timeline."))).toHaveLength(
        Math.min(n, MAX),
      );
      expect(rows.some((row) => row.type === "timeline.truncated")).toBe(n > MAX);
    }
  });

  it("counts only displayed rows as omitted and keeps severity and exact text", () => {
    const events = history(620);
    events.push(
      {
        type: "route.fallback.auth_switched",
        payload: { reason: "readiness_preferred", text: "preferred route" },
      },
      { type: "route.fallback.started", payload: { reason: "rate_limited", text: `to ${SECRET}` } },
      { type: "run.failed", payload: { error: "boom" } },
      {
        type: "harness.event",
        payload: {
          harness_id: "codex",
          tool: { name: "shell", status: "error", error_summary: "1" },
        },
      },
      {
        type: "harness.started",
        payload: { harness_id: "codex", ignored_settings: ["max_turns"] },
      },
      {
        type: "project.git.initialized",
        payload: { partial: true, failed_stage: "init", repo_root: "/tmp/p" },
      },
    );
    const corrupt = { ...CLEAN, malformedLines: 1 };
    const rows = timelineEvents({}, events, corrupt);

    expect(JSON.stringify(rows)).toBe(JSON.stringify(projectThenBound(events, corrupt)));
    expect(rows.slice(0, 2).map((row) => [row.type, row.title])).toEqual([
      [
        "timeline.evidence_incomplete",
        "1 malformed run event line(s) omitted from this projection",
      ],
      ["timeline.truncated", "126 earlier event(s) omitted from this projection"],
    ]);
    expect(rows).toHaveLength(MAX + 2);
    expect(rows[2]).toMatchObject({ detail: text(126), textKind: "thinking", textDelta: true });
    expect(rows.slice(-6).map((row) => row.severity)).toEqual([
      "info",
      "warning",
      "error",
      "error",
      "warning",
      "warning",
    ]);
    // The displayed rows carry the journaled text exactly (INV-146).
    expect(rows.at(-7)?.detail).toBe(`newest ${SECRET} ✓`);
    expect(rows.at(-5)?.title).toBe(`to ${SECRET}`);
  });

  // Corrupted-log behavior: a row whose projection throws (String() of an
  // object without a callable toString; the engine writes strings here) still
  // fails the timeline inside the window but is only counted when omitted.
  // Selection converts every event's type, so a malformed type rejects anywhere.
  it("fails on an unprojectable row inside the window and counts it outside", () => {
    const unprintable = () => JSON.parse('{"toString":1}') as unknown;
    const brokenGit = () => ({
      type: "project.git.initialized",
      payload: { partial: true, failed_stage: unprintable(), repo_root: "/tmp/p" },
    });
    const displayed = history(MAX);

    expect(() => timelineEvents({}, [...displayed, brokenGit()], CLEAN)).toThrow(TypeError);
    const rows = timelineEvents({}, [brokenGit(), ...displayed], CLEAN);
    expect(rows[0]?.title).toBe("1 earlier event(s) omitted from this projection");
    expect(JSON.stringify(rows)).toBe(
      JSON.stringify(timelineEvents({}, [{ type: "run.created" }, ...displayed], CLEAN)),
    );

    const brokenType = { type: unprintable(), payload: {} };
    expect(() => timelineEvents({}, [brokenType, ...displayed], CLEAN)).toThrow(TypeError);
    expect(() => timelineEvents({}, [...displayed, brokenType], CLEAN)).toThrow(TypeError);
  });

  it("bounds validation and classification to the display window and preserves working text", () => {
    const work = (displayed: number) => {
      const events = history(displayed);
      const validate = vi.spyOn(ControlTimelineEvent, "parse");
      const classify = vi.spyOn(FallbackReason, "safeParse");
      vi.mocked(redactSecrets).mockClear();
      try {
        return {
          rows: timelineEvents({}, events, CLEAN).length,
          validations: validate.mock.calls.length,
          classifications: classify.mock.calls.length,
          redactions: vi.mocked(redactSecrets).mock.calls.length,
        };
      } finally {
        validate.mockRestore();
        classify.mockRestore();
      }
    };
    const short = work(MAX + 1);
    const long = work(10_000);

    // One validation per returned row: 500 projected rows + the truncation marker.
    expect(long.rows).toBe(MAX + 1);
    expect(long.validations).toBe(long.rows);
    expect(long.classifications).toBeGreaterThan(0);
    expect(long.redactions).toBe(0);
    expect(long).toEqual(short);
  });

  it("leaves the caller's whole event snapshot for the other projections", () => {
    const events = history(700);
    const before = [...events];
    const json = JSON.stringify(events);

    timelineEvents({}, events, CLEAN);

    expect(events).toHaveLength(before.length);
    events.forEach((ev, i) => expect(ev).toBe(before[i]));
    expect(JSON.stringify(events)).toBe(json);
  });
});

function mixedEvents(count: number, bufferedEvery: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => ({
    type: index % 23 === 0 ? "message.accepted" : "harness.event",
    ts: `t-${index}`,
    payload: {
      type: index % 2 ? "thinking" : "message",
      text: `row ${index}\n  literal spacing; sk-ant-${"x".repeat(40)}\n`,
      harness_id: "fixture",
      attempt_id: `a${index % 3}`,
      message_id: `m${index}`,
      outcome: "accepted",
      payload: {
        buffered: bufferedEvery > 0 && index % bufferedEvery === 0,
        delta: index % 3 === 0,
      },
      tool: index % 5 === 0 ? { name: "tool", status: "error", error_summary: "failed" } : null,
      ignored_settings: index % 19 === 0 ? ["unsupported setting"] : [],
    },
  }));
}

afterEach(() => vi.restoreAllMocks());

describe("tail-first eligible timeline projection", () => {
  it("keeps an unknown send, late queue acceptance and consumption as distinct observations", () => {
    const status = (code: string) => ({
      type: "harness.event",
      payload: { type: "status", payload: { code, message_id: "m1" } },
    });
    const events = [
      { type: "message.refused", payload: { message_id: "m1", outcome: "delivery_unknown" } },
      status("live_input_accepted"),
      status("live_input_delivered"),
    ];
    expect(
      timelineEvents({}, events).map(({ messageId, outcome }) => [messageId, outcome]),
    ).toEqual([
      ["m1", "delivery_unknown"],
      ["m1", "accepted"],
      ["m1", "delivered"],
    ]);
  });

  const cases = [0, 1, 499, 500, 501, 750, 1200].flatMap((count) => {
    // With one row all positive periods mark the same message as buffered.
    const periods = count === 0 ? [0] : count === 1 ? [0, 1] : [0, 1, 2, 17];
    return periods.flatMap((bufferedEvery) =>
      [false, true].map((incomplete) => ({ count, bufferedEvery, incomplete })),
    );
  });
  it.each(cases)(
    "projects mixed events at count=$count bufferedEvery=$bufferedEvery incomplete=$incomplete",
    ({ count, bufferedEvery, incomplete }) => {
      const events = mixedEvents(count, bufferedEvery);
      const integrity = incomplete ? { ...CLEAN, malformedLines: 2, nonObjectLines: 1 } : CLEAN;
      const rows = timelineEvents({}, events, integrity);
      if (count < 2) {
        const expected = [];
        if (incomplete)
          expected.push({
            type: "timeline.evidence_incomplete",
            title: "3 malformed run event line(s) omitted from this projection",
          });
        if (count === 1)
          expected.push({ type: "message.accepted", messageId: "m0", outcome: "accepted" });
        expect(rows).toMatchObject(expected);
      } else expect(rows).toEqual(projectThenBound(events, integrity));
    },
  );

  it("rejects raw slice(-500) as a substitute for selecting 500 eligible rows", () => {
    const events = Array.from({ length: 650 }, (_, index) => ({
      type: "harness.event",
      payload: { text: `row ${index}`, payload: { buffered: index >= 150 && index < 180 } },
    }));
    const correct = timelineEvents({}, events);
    expect(correct).toHaveLength(501);
    expect(correct[0]?.title).toBe("120 earlier event(s) omitted from this projection");
    expect(correct[1]?.title).toBe("row 120");
    expect(correct.at(-1)?.title).toBe("row 649");
    const rawSlice = timelineEvents({}, events.slice(-500));
    expect(rawSlice).toHaveLength(470);
  });

  it("validates only the selected rows and explicit markers", () => {
    const parse = vi.spyOn(ControlTimelineEvent, "parse");
    const rows = timelineEvents({}, mixedEvents(6000, 17), {
      ...CLEAN,
      malformedLines: 2,
      nonObjectLines: 1,
    });
    expect(rows).toHaveLength(502);
    expect(parse).toHaveBeenCalledTimes(502);
    expect(rows[0]).toMatchObject({
      type: "timeline.evidence_incomplete",
      title: "3 malformed run event line(s) omitted from this projection",
      severity: "warning",
      textKind: null,
      textDelta: false,
    });
    expect(rows[1]?.type).toBe("timeline.truncated");
    // Selected rows are projected exactly (INV-146).
    expect(rows.slice(2).some((row) => row.detail?.includes(`sk-ant-${"x".repeat(40)}`))).toBe(
      true,
    );
  });

  it("does not disclose intentional truncation when every row is buffered", () => {
    const events = Array.from({ length: 600 }, () => ({
      type: "harness.event",
      payload: { payload: { buffered: true } },
    }));
    expect(timelineEvents({}, events, CLEAN)).toEqual([]);
    expect(timelineEvents({}, [], { ...CLEAN, unreadable: true })).toMatchObject([
      { type: "timeline.evidence_unavailable", severity: "error" },
    ]);
  });
});
