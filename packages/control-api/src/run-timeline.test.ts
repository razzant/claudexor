import { describe, expect, it } from "vitest";
import {
  COMMAND_EXIT_OBSERVED,
  makeOutcomeFacts,
  previousRunUnconfirmed,
  revertUnavailable,
} from "@claudexor/schema";
import { timelineEvents } from "./run-timeline.js";

describe("interaction receipts", () => {
  it.each(["blocking", "async"])("separates acceptance and discard (%s)", (delivery) => {
    const payload = {
      attempt_id: "a01",
      harness_id: "codex",
      interaction_id: "q1",
      answers: [{ free_text: "the original words" }],
      delivery,
    };
    const rows = timelineEvents({}, [
      { type: "interaction.answered", payload },
      { type: "interaction.answer_discarded", payload: { ...payload, reason: "timed_out" } },
      {
        type: "interaction.answer_discarded",
        payload: {
          ...payload,
          reason: "journal_failed",
          title: "Answer discarded because the journal write failed",
        },
      },
    ]);
    expect(rows).toMatchObject([
      { title: "Answer accepted by Claudexor", severity: "info", outcome: null },
      { title: "Answer discarded (timed_out)", severity: "warning" },
      { title: "Answer discarded because the journal write failed", severity: "warning" },
    ]);
    for (const row of rows) expect(row.detail).toBe("Interaction q1");
    expect(JSON.stringify(rows)).not.toContain("the original words");
  });

  it("reports who closed a question without claiming it expired", () => {
    const rows = timelineEvents(
      {},
      ["declined", "run_cancelled", undefined].map((reason) => ({
        type: "interaction.withdrawn",
        payload: { reason },
      })),
    );
    expect(rows.map((row) => row.title)).toEqual([
      "Question declined",
      "Question closed because the run was cancelled",
      "Question withdrawn by the agent — no answer needed",
    ]);
    expect(rows.every((row) => row.severity === "info")).toBe(true);
  });
});

it("fix9 omits Claude's two writer records but keeps an ordinary status", () => {
  const events = ["claude_native_resume_open", "claude_native_writer_reaped", "other_status"].map(
    (code) => ({
      type: "harness.event",
      payload: { harness_id: "claude", type: "status", title: code, payload: { code } },
    }),
  );
  expect(timelineEvents({}, events).map((row) => row.title)).toEqual(["other_status"]);
  expect(events).toHaveLength(3);
});

it("shows an earlier run that may still have a process here as a warning (#888)", () => {
  const payload = previousRunUnconfirmed(["run-earlier"]);
  const rows = timelineEvents({}, [
    { type: "harness.event", payload },
    { type: "harness.event", payload: { ...payload, phase: "workspace.release_started" } },
  ]);
  expect(rows[0]).toMatchObject({
    severity: "warning",
    title: payload.title,
    detail: payload.text,
    harnessId: null,
    attemptId: null,
  });
  expect(rows[1]!.severity).toBe("info");
});

it("marks only the engine's Revert status as a warning", () => {
  const payload = revertUnavailable("reason");
  const rows = timelineEvents(
    {},
    [payload, { ...payload, source: "codex" }, { ...payload, type: "message" }].map((p) => ({
      type: "harness.event",
      payload: p,
    })),
  );
  expect(rows[0]).toMatchObject({
    severity: "warning",
    title: "Revert unavailable",
    detail: payload.text,
    harnessId: null,
  });
  expect(rows.slice(1).map((row) => row.severity)).toEqual(["info", "info"]);
});

describe("timeline preparation stop disclosure", () => {
  it("keeps historical held paths separate from an empty terminal list", () => {
    const stop = { survivors: [], unresolved: [], reason: "output_held" };
    const rows = timelineEvents({}, [
      {
        type: "harness.completed",
        payload: {
          harness_id: "codex",
          attempt_id: "a01",
          status: "cancelled",
          phase: "workspace",
          termination_unconfirmed: stop,
          held: ["/kept/base"],
        },
      },
      {
        type: "run.failed",
        payload: {
          facts: makeOutcomeFacts("cancelled", { reason: "user_cancelled" }),
          detail: "Cancelled by the operator",
          termination_unconfirmed: stop,
          held: [],
        },
      },
    ]);
    expect(rows[0]).toMatchObject({ severity: "warning", attemptId: "a01", harnessId: "codex" });
    expect(rows[0]!.detail).toContain('Held paths at this event: "/kept/base"');
    expect(rows[1]!.detail).toContain("Cancelled by the operator");
    expect(rows[1]!.detail).toContain("No held paths reported in this event");
    expect(rows[1]!.detail).not.toContain("/kept/base");
    // The warning must never downgrade an error-shaped terminal.
    expect(rows[1]!.severity).toBe("error");
    for (const row of rows) {
      expect(row.detail).toContain("Termination unconfirmed at this event (output_held)");
      expect(row.detail).toContain("claudexor gc preparations");
      expect(row.detail).toContain(
        "claudexor gc release-preparation <selector> --digest <digest> --confirm-ended",
      );
    }
  });

  it("projects a terminal's own held list without erasing its error", () => {
    const [row] = timelineEvents({}, [
      {
        type: "run.failed",
        payload: {
          error: "preparation failed",
          termination_unconfirmed: { survivors: [42], unresolved: [], reason: "group_alive" },
          held: ["/kept/tree"],
        },
      },
    ]);
    expect(row).toMatchObject({ title: "preparation failed", severity: "error" });
    expect(row!.detail).toContain("preparation failed");
    expect(row!.detail).toContain('Held paths at this event: "/kept/tree"');
  });

  it("ordinary cancellation and malformed or prose-only stop facts add no warning", () => {
    for (const termination_unconfirmed of [
      undefined,
      true,
      "output_held",
      {},
      { survivors: [42], unresolved: [] }, // a harness stop, without preparation facts
    ]) {
      const [row] = timelineEvents({}, [
        {
          type: "harness.completed",
          payload: {
            status: "cancelled",
            detail: "termination_unconfirmed",
            termination_unconfirmed,
          },
        },
      ]);
      expect(row).toMatchObject({ detail: "termination_unconfirmed", severity: "info" });
    }
  });
});

// QA-070: an unsupported per-harness knob (INV-105) is disclosed on
// harness.started as `ignored_settings`, but the timeline projection dropped it
// — the macOS/Control timeline could only render a benign "harness · started"
// row, hiding that a requested cost/safety bound had no effect. The projection
// must carry the list AND make the row visibly warning-shaped.
describe("timelineEvents projects harness.started ignored_settings (QA-070)", () => {
  it("carries ignoredSettings and lifts severity to warning", () => {
    const rows = timelineEvents({}, [
      {
        type: "harness.started",
        payload: {
          harness_id: "codex",
          attempt_id: "a01",
          external_context_policy: "live",
          ignored_settings: ["max_turns=5 (manifest capabilities.max_turns=false for codex)"],
        },
      },
    ]);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.ignoredSettings).toEqual([
      "max_turns=5 (manifest capabilities.max_turns=false for codex)",
    ]);
    // Not indistinguishable from an ordinary start (acceptance #3).
    expect(row.severity).toBe("warning");
  });

  it("leaves an ordinary harness.started quiet (empty list, info severity)", () => {
    const rows = timelineEvents({}, [
      {
        type: "harness.started",
        payload: { harness_id: "codex", attempt_id: "a01", external_context_policy: "auto" },
      },
    ]);
    expect(rows[0]!.ignoredSettings).toEqual([]);
    expect(rows[0]!.severity).toBe("info");
  });
});

describe("timelineEvents projects partial Git initialization honestly", () => {
  it("uses an incomplete warning row with the failed stage", () => {
    const rows = timelineEvents({}, [
      {
        type: "project.git.initialized",
        payload: {
          repo_root: "/tmp/project",
          initialized: false,
          baseline_committed: false,
          partial: true,
          failed_stage: "init",
        },
      },
    ]);

    expect(rows[0]).toMatchObject({
      title: "Git repository initialization incomplete",
      detail: "Stopped during init at /tmp/project; partial Git metadata may remain.",
      severity: "warning",
    });
  });
});

describe("soft run time limit reached notification", () => {
  it("marks only the soft reached control event as warning", () => {
    const events = [
      {
        type: "control.applied",
        payload: {
          control: { kind: "time_limit", action: "reached" },
          timeLimit: { mode: "soft" },
        },
      },
      {
        type: "control.applied",
        payload: {
          control: { kind: "time_limit", action: "reached" },
          timeLimit: { mode: "hard" },
        },
      },
      {
        type: "control.applied",
        payload: { control: { kind: "time_limit", action: "extend" }, timeLimit: { mode: "soft" } },
      },
    ];
    expect(timelineEvents({}, events).map((row) => row.severity)).toEqual([
      "warning",
      "info",
      "info",
    ]);
  });
});

describe("timelineEvents classifies a workspace settlement failure (#411f)", () => {
  it.each([
    ["dispose", "EBUSY: resource busy. Files may remain at /kept/tree"],
    ["custody", null],
    ["retain", null],
    ["resumable", null],
  ])("adds the cause and path only for disposal (stage %s)", (stage, detail) => {
    const rows = timelineEvents({}, [
      {
        type: "workspace.settlement_failed",
        payload: {
          attempt_id: "a01",
          envelope_id: "env-1",
          root: "/kept/tree",
          stage,
          cause: "EBUSY: resource busy",
        },
      },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.severity).toBe("warning");
    expect(rows[0]!.attemptId).toBe("a01");
    expect(rows[0]!.detail).toBe(detail);
  });
});

describe("timelineEvents projects workspace.prepared (#563)", () => {
  const row = (scope: string[], copied: Record<string, number>, missing: string[]) =>
    timelineEvents({}, [
      {
        type: "workspace.prepared",
        payload: {
          attempt_id: "a01",
          source_root: "/work/project",
          scope_paths: scope,
          copied: { files: 0, directories: 0, symlinks: 0, ...copied },
          missing_paths: missing,
        },
      },
    ])[0]!;

  it("is a warning naming the missing path and its root when a selection was not found", () => {
    for (const missing of [
      row(["new.txt"], {}, ["new.txt"]),
      row(["input.txt", "new.txt"], { files: 1 }, ["new.txt"]),
    ]) {
      expect(missing).toMatchObject({
        type: "workspace.prepared",
        attemptId: "a01",
        severity: "warning",
        title: "Isolated workspace copy prepared",
      });
      expect(missing.detail).toContain('Not found there when the copy was prepared: "new.txt"');
      expect(missing.detail).toContain("/work/project");
    }
    expect(row([], {}, []).severity).toBe("warning");
  });

  it("stays informational when every selection was copied, an empty directory included", () => {
    expect(row(["input.txt"], { files: 1 }, []).severity).toBe("info");
    expect(row(["empty"], { directories: 1 }, []).severity).toBe("info");
    const link = row(["link"], { symlinks: 1 }, []);
    expect(link.severity).toBe("info");
    expect(link.detail).toContain("copied as links, not followed");
  });
});

describe("timeline typed harness row facts", () => {
  const harness = (payload: Record<string, unknown>) => ({
    type: "harness.event",
    payload: { harness_id: "codex", attempt_id: "a01", session_id: "s1", ...payload },
  });
  const withFacts = (events: Record<string, unknown>[]) =>
    timelineEvents({}, events, undefined, { includeTimelineFacts: true });
  const facts = (rows: ReturnType<typeof timelineEvents>) =>
    rows.map(({ harnessEventType, toolStatus, toolExitCode, contextKind }) =>
      JSON.parse(JSON.stringify({ harnessEventType, toolStatus, toolExitCode, contextKind })),
    );

  it("projects the event type, reported status and exit code, and the context kind", () => {
    const events = [
      harness({
        type: "tool_call",
        text: "fixture-cmd --check",
        tool: { name: "command", kind: "command", use_id: "item-7", target: "fixture-cmd --check" },
      }),
      harness({
        type: "tool_result",
        text: "tool_result: error: fixture failure",
        tool: { name: "command", kind: "command", use_id: "item-7", status: "error", exit_code: 2 },
      }),
      harness({
        type: "status",
        text: "context compaction completed",
        context: {
          kind: "compaction_completed",
          cause: "unknown",
          trigger: null,
          pre_tokens: null,
        },
        payload: { code: "context_compaction_completed", item_id: "compact-1" },
      }),
      harness({
        type: "tool_result",
        text: "tool_result: error",
        tool: { name: "command", kind: "command", status: "error", exit_code: 2 },
      }),
    ];
    const rows = withFacts(events);
    expect(facts(rows)).toEqual([
      { harnessEventType: "tool_call" },
      { harnessEventType: "tool_result", toolStatus: "error", toolExitCode: 2 },
      { harnessEventType: "status", contextKind: "compaction_completed" },
      { harnessEventType: "tool_result", toolStatus: "error", toolExitCode: 2 },
    ]);
    // A use id is unique only within one native session: it is not a row fact.
    expect(rows[0]).not.toHaveProperty("toolUseId");
    const plain = timelineEvents({}, events);
    for (const i of [1, 3]) {
      for (const key of ["harnessEventType", "toolStatus", "toolExitCode", "contextKind"])
        expect(plain[i]).not.toHaveProperty(key);
      expect(rows[i]).toEqual({
        ...plain[i],
        harnessEventType: "tool_result",
        toolStatus: "error",
        toolExitCode: 2,
      });
    }
  });

  it("reads Claude's legacy PowerShell row as a command, the same name elsewhere as reported", () => {
    const row = (ids: Record<string, string>) => ({
      type: "harness.event",
      payload: {
        ...ids,
        type: "tool_result",
        text: "tool_result",
        // Claude journals before this release: kind `other`, no observed end.
        tool: { name: "PowerShell", kind: "other", use_id: "toolu-ps", status: "ok" },
      },
    });
    // Claude is identified as the row identifies its harness: `harness_id`, else `harness`.
    const rows = withFacts([
      row({ harness_id: "claude" }),
      row({ harness: "claude" }),
      row({ harness_id: "codex" }),
      row({ harness_id: "codex", harness: "claude" }),
    ]);
    expect(rows.map((r) => r.harnessId)).toEqual(["claude", "claude", "codex", "codex"]);
    expect(facts(rows)).toEqual([
      { harnessEventType: "tool_result" },
      { harnessEventType: "tool_result" },
      { harnessEventType: "tool_result", toolStatus: "ok" },
      { harnessEventType: "tool_result", toolStatus: "ok" },
    ]);
  });

  it("never reports ok or an exit code for a command whose exit was not observed (#450)", () => {
    const result = (tool: Record<string, unknown>) =>
      harness({
        type: "tool_result",
        text: "tool_result",
        tool: { name: "shell", kind: "command", ...tool },
      });
    const rows = withFacts([
      // Cursor: a successful handoff to a background shell, and an elapsed timeout.
      result({ status: "ok", command_outcome: { state: "backgrounded", shell_id: "3" } }),
      result({
        status: "ok",
        exit_code: 0,
        command_outcome: { state: "timed_out", timeout_ms: 30000 },
      }),
      result({ status: "error", command_outcome: { state: "unknown" } }),
      result({ status: "ok", exit_code: 0, command_outcome: { state: "exited" } }),
    ]);
    expect(facts(rows)).toEqual([
      { harnessEventType: "tool_result" },
      { harnessEventType: "tool_result" },
      { harnessEventType: "tool_result", toolStatus: "error" },
      { harnessEventType: "tool_result", toolStatus: "ok", toolExitCode: 0 },
    ]);
    expect(rows.map((row) => row.severity)).toEqual(["warning", "warning", "error", "info"]);
  });

  it("reports a command's ok only with an observed end, other tools' status as reported", () => {
    const result = (tool: Record<string, unknown>, payload?: Record<string, unknown>) =>
      harness({
        type: "tool_result",
        text: "tool_result",
        tool: { name: "Bash", kind: "command", use_id: "toolu-1", status: "ok", ...tool },
        ...(payload ? { payload } : {}),
      });
    const rows = withFacts([
      // The raw normalized Claude result as journaled before this release
      // (e.g. a background handoff): an ok with no evidence of an exit.
      result({}),
      // The same row with its foreground task's typed completion observed.
      result({}, { code: COMMAND_EXIT_OBSERVED }),
      // An observed exit code, and a typed exited outcome.
      result({ exit_code: 0 }),
      result({ command_outcome: { state: "exited" } }),
      // A failed command, and a non-command tool, keep their reported status.
      result({ status: "error" }),
      result({ name: "Read", kind: "file" }),
    ]);
    expect(facts(rows)).toEqual([
      { harnessEventType: "tool_result" },
      { harnessEventType: "tool_result", toolStatus: "ok" },
      { harnessEventType: "tool_result", toolStatus: "ok", toolExitCode: 0 },
      { harnessEventType: "tool_result", toolStatus: "ok" },
      { harnessEventType: "tool_result", toolStatus: "error" },
      { harnessEventType: "tool_result", toolStatus: "ok" },
    ]);
    // The ordinary rows are unchanged: only the opted-in fact reads the evidence.
    expect(rows.map((row) => row.severity)).toEqual([
      "info",
      "info",
      "info",
      "info",
      "error",
      "info",
    ]);
  });

  it("leaves unreported and unrecognized facts out, never reading them as success", () => {
    const rows = withFacts([
      // An older engine journaled a compaction without its typed signal.
      harness({ type: "context", title: "context" }),
      harness({
        type: "tool_result",
        text: "tool_result",
        tool: { name: "x", status: "maybe", exit_code: 1.5 },
      }),
      {
        type: "run.created",
        payload: {
          type: "tool_result",
          tool: { status: "ok" },
          context: { kind: "compaction_completed" },
        },
      },
    ]);
    expect(facts(rows)).toEqual([
      { harnessEventType: "context" },
      { harnessEventType: "tool_result" },
      {},
    ]);
    for (const key of ["toolStatus", "toolExitCode", "contextKind"])
      expect(rows[2]).not.toHaveProperty(key);
  });
});
