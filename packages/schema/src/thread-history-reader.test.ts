import { describe, expect, it } from "vitest";
import {
  CLAUDE_RESUME_JOURNAL_UNAVAILABLE,
  RunFailure,
  runFactsForReader,
  threadHistoryForReader,
  type ThreadHistoryPage,
} from "./index.js";

const argumentFailure = RunFailure.parse({
  code: "process_argument_too_large",
  category: "validation",
  safeMessage: "Argument exceeds the synthetic fixture limit",
  nextActions: ["Shorten the argument"],
  requestRefusal: {
    kind: "process_argument_too_large",
    source: "linux_max_arg_strlen",
    argument: "--rules",
    unit: "utf8_bytes",
    actual: 200,
    limit: 100,
  },
});
const journalFailure = RunFailure.parse({
  code: CLAUDE_RESUME_JOURNAL_UNAVAILABLE,
  category: "internal",
  safeMessage: "Could not record a resume in the fixture journal",
});
const { requestRefusal: _refusal, ...argumentWithoutRefusal } = argumentFailure;
const unversionedArgument = { ...argumentWithoutRefusal, code: null };
const unversionedJournal = { ...journalFailure, code: null };

it("only a reader that opted in is told that a turn ran without earlier messages", () => {
  const laneSwitchedFrom = { harness: "claude", profileId: "work" };
  const released = { kind: "fresh", packetTurns: 0, summarized: false, laneSwitchedFrom };
  // This helper reads each row's disclosure; stub the rest of the bounded-page shape.
  const page = {
    header: { headRun: null },
    turns: [{ continuity: { ...released, degraded: true } }, { continuity: released }, {}],
  } as unknown as ThreadHistoryPage;
  const recorded = structuredClone(page);
  const read = (options: Partial<Parameters<typeof threadHistoryForReader>[1]>) =>
    threadHistoryForReader(page, { routeReceipt: false, ...options }).turns;
  expect(read({ readsDegraded: true })).toEqual(recorded.turns);
  const others = {
    routeReceipt: true,
    readsDeadline: true,
    readsClaudeReplies: true,
    failureCodes: "2",
  } as const;
  for (const options of [{}, { readsDegraded: false }, { readsDeadline: true }, others])
    expect(read(options)).toEqual([{ continuity: released }, { continuity: released }, {}]);
  expect(page).toEqual(recorded);
});

describe("public released failure projection helpers", () => {
  it("maps positional booleans to the unversioned reader and vocabulary 1", () => {
    const run = { failure: argumentFailure };
    expect(runFactsForReader(run, true, true, false).failure).toEqual(unversionedArgument);
    expect(runFactsForReader(run, true, true).failure).toEqual(unversionedArgument);
    expect(runFactsForReader(run, true, true, true).failure).toEqual(argumentFailure);
    expect(runFactsForReader(run, true, true, "1").failure).toEqual(argumentFailure);
    const journalRun = { failure: journalFailure };
    expect(runFactsForReader(journalRun, true, true, true).failure).toEqual(unversionedJournal);
    expect(runFactsForReader(journalRun, true, true, "2").failure).toEqual(journalFailure);
    expect(run.failure.code).toBe("process_argument_too_large");
    expect(run.failure.requestRefusal).toBeDefined();
    expect(journalRun.failure.code).toBe(CLAUDE_RESUME_JOURNAL_UNAVAILABLE);
  });

  it("reads the legacy history option unless an explicit vocabulary is supplied", () => {
    // This helper only projects run cards; stub the rest of the bounded-page shape.
    const page = {
      header: { headRun: null },
      turns: [{ run: { failure: argumentFailure } }, { run: { failure: journalFailure } }],
      olderCursor: "same-cursor",
    } as unknown as ThreadHistoryPage;
    const project = (
      options: Omit<Parameters<typeof threadHistoryForReader>[1], "routeReceipt">,
    ) => {
      const result = threadHistoryForReader(page, { routeReceipt: true, ...options });
      expect(result.olderCursor).toBe("same-cursor");
      return result.turns.map((turn) => turn.run?.failure);
    };
    expect(project({})).toEqual([unversionedArgument, unversionedJournal]);
    expect(project({ readsFailureCodes: false })).toEqual([
      unversionedArgument,
      unversionedJournal,
    ]);
    expect(project({ readsFailureCodes: true })).toEqual([argumentFailure, unversionedJournal]);
    expect(project({ readsFailureCodes: true, failureCodes: undefined })).toEqual([
      argumentFailure,
      unversionedJournal,
    ]);
    expect(project({ readsFailureCodes: true, failureCodes: "2" })).toEqual([
      argumentFailure,
      journalFailure,
    ]);
    expect(project({ readsFailureCodes: false, failureCodes: "1" })).toEqual([
      argumentFailure,
      unversionedJournal,
    ]);
    expect(page.turns.map((turn) => turn.run?.failure?.code)).toEqual([
      "process_argument_too_large",
      CLAUDE_RESUME_JOURNAL_UNAVAILABLE,
    ]);
  });

  it("projects claude_stdout provider_refused requestRefusal only for vocabulary 4 readers", () => {
    const claudeRefusal = RunFailure.parse({
      code: "provider_refused",
      category: "harness_error",
      safeMessage: "Claude refused this request due to content safety policy.",
      requestRefusal: {
        kind: "provider_refused",
        source: "claude_stdout",
        cause: "content_filter",
      },
    });
    const { requestRefusal: _r, ...withoutRefusal } = claudeRefusal;
    expect(runFactsForReader({ failure: claudeRefusal }, true, true).failure).toEqual({
      ...withoutRefusal,
      code: null,
    });
    for (const version of ["1", "2", "3"] as const) {
      expect(runFactsForReader({ failure: claudeRefusal }, true, true, version).failure).toEqual(
        withoutRefusal,
      );
    }
    expect(runFactsForReader({ failure: claudeRefusal }, true, true, "4").failure).toEqual(
      claudeRefusal,
    );
  });
});
