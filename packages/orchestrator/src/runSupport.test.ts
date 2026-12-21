import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  countsAsAgentProgress,
  HarnessInactivityTimeoutError,
  withInactivityWatchdog,
} from "@claudexor/core";
import { EventLog } from "@claudexor/event-log";
import { runGates } from "@claudexor/review";
import {
  ReviewFinding,
  type BudgetObservation,
  type HarnessEvent,
  type NativeWait,
} from "@claudexor/schema";
import { orderedAppender } from "@claudexor/util";
import { codexRateLimitEvents } from "../../harness-codex/src/quota.js";
import {
  harnessEventPayload,
  laneSuspension,
  observeAuthSwitch,
  observeBudgetSignals,
  promptWithEngineConstraints,
  safeErrorMessage,
  winnerNeedsHuman,
} from "./runSupport.js";

describe("native waits at the task lane watchdog seam", () => {
  it("carries a typed sleep past the old deadline and credits only the time before completion", async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const wait = (phase: NativeWait["phase"]): HarnessEvent => ({
        type: "status",
        session_id: "s",
        ts: new Date().toISOString(),
        native_wait: { kind: "sleep", item_id: "turn/sleep", phase, duration_ms: 1_000 },
      });
      const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      let firedAt: number | undefined;
      let finishSource: (() => void) | undefined;
      const ended = new Promise<void>((resolve) => {
        finishSource = resolve;
      });
      async function* source() {
        await pause(50);
        yield wait("started");
        await pause(70);
        yield wait("completed");
        await ended;
      }
      const seen: string[] = [];
      const consume = async () => {
        for await (const event of withInactivityWatchdog(source(), {
          ...laneSuspension({ waiting: false, version: 0 }),
          timeoutMs: 100,
          countsAsProgress: countsAsAgentProgress,
          now: () => Date.now(),
          cleanupDeadlineMs: 25,
          onTimeout() {
            firedAt = Date.now() - start;
            finishSource?.();
          },
        })) {
          if (event.native_wait) seen.push(event.native_wait.phase);
        }
      };
      const rejected = expect(consume()).rejects.toBeInstanceOf(HarnessInactivityTimeoutError);
      await vi.advanceTimersByTimeAsync(120);
      expect(firedAt).toBeUndefined();
      expect(seen).toEqual(["started", "completed"]);
      await vi.runAllTimersAsync();
      await rejected;
      // 50 ms elapsed before the wait, 50 ms remaining after it closed at 120 ms.
      expect(firedAt).toBe(170);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("safeErrorMessage (a thrown value never reports as no error)", () => {
  it("keeps a real message verbatim", () => {
    expect(safeErrorMessage(new Error("adapter exploded"))).toBe("adapter exploded");
    expect(safeErrorMessage("plain string throw")).toBe("plain string throw");
  });

  it("substitutes a generic message for a blank one, so the throw stays visible", () => {
    // Every error axis downstream folds with `??=` or tests `if (error)`, so an
    // empty message would read as "nothing went wrong".
    for (const thrown of [new Error(""), new Error("   \n\t "), "", "  "]) {
      const message = safeErrorMessage(thrown);
      expect(message.trim().length).toBeGreaterThan(0);
      expect(message).toBe("thrown error carried no message");
    }
  });

  it("still redacts secrets in a non-blank message", () => {
    // Assembled at run time: a token-shaped LITERAL in a tracked file trips the
    // repo's own secret scan (CI step 1), which is the same convention the
    // redaction tests below and in attemptFinalize.test.ts already follow.
    const fakeToken = ["sk-ant", "1234567890abcdefghij"].join("-");
    const message = safeErrorMessage(new Error(`token ${fakeToken}`));
    expect(message).not.toContain(fakeToken);
    expect(message).toBe("token [redacted]");
  });
});

describe("promptWithEngineConstraints (QA-022: protected paths + gate argv in one seam)", () => {
  it("renders protected-path constraints AND the gate argv together", () => {
    const out = promptWithEngineConstraints(
      "task",
      ["config/**"],
      ["test/**"],
      [],
      [{ program: "make", args: ["check"] }],
    );
    expect(out).toContain("Protected paths:");
    expect(out).toContain("- config/**");
    expect(out).toContain("Auto-protected paths:");
    expect(out.split("\n")).toContain("- test/**");
    expect(out).toContain('- ["make","check"]');
  });

  it("is a no-op when there are neither constraints nor gates", () => {
    expect(promptWithEngineConstraints("task", [])).toBe("task");
  });
});

describe("exact gate argv in the candidate prompt (QA-022)", () => {
  it("lists every gate in order without protected paths", () => {
    const out = promptWithEngineConstraints(
      "do the task",
      [],
      [],
      [],
      [
        { program: "node", args: ["--test"] },
        {
          program: "/Applications/Claudexor.app/Contents/Resources/node",
          args: ["--test", "test/counter.test.js"],
        },
        { program: "make", args: [] },
      ],
    );
    expect(out).toContain("do the task");
    expect(out.split("\n").filter((line) => line.startsWith("- ["))).toEqual([
      '- ["node","--test"]',
      '- ["/Applications/Claudexor.app/Contents/Resources/node","--test","test/counter.test.js"]',
      '- ["make"]',
    ]);
    // The exact program the deterministic gate runs must be reusable verbatim.
    expect(out).toContain("do not substitute a bare `node`/`npm`");
  });

  it("discloses a credential-shaped argv token exactly, as the gate runner executes it (INV-146)", async () => {
    // Assembled at runtime so the source never holds a contiguous token at rest.
    const fakeToken = ["sk-ant", "1234567890abcdefghij"].join("-");
    const args = [fakeToken, "second argument"];
    const gate = {
      id: "fixture",
      program: process.execPath,
      args: [
        "-e",
        `require("node:fs").appendFileSync("argv.jsonl",JSON.stringify(process.argv.slice(1))+"\\n")`,
        ...args,
      ],
    };
    const out = promptWithEngineConstraints("x", [], [], [], [gate]);
    const line = out.split("\n").find((entry) => entry.startsWith("- ["));
    expect(line).toBeDefined();
    const disclosed = JSON.parse(line!.slice(2)) as string[];
    expect(disclosed).toEqual([gate.program, ...gate.args]);
    // Reusing the disclosed argv verbatim runs exactly what the gate runner runs.
    const cwd = mkdtempSync(join(tmpdir(), "claudexor-gate-argv-"));
    try {
      const [actual, reused] = await runGates(
        [gate, { id: "reused", program: disclosed[0]!, args: disclosed.slice(1) }],
        { cwd },
      );
      expect(actual?.status).toBe("passed");
      expect(reused?.status).toBe("passed");
      expect(actual?.command).toBe(line!.slice(2));
      expect(reused?.command).toBe(actual?.command);
      const received = readFileSync(join(cwd, "argv.jsonl"), "utf8")
        .trimEnd()
        .split("\n")
        .map((row) => JSON.parse(row));
      expect(received).toEqual([args, args]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("harnessEventPayload keeps working content exact (#555)", () => {
  it("journals credential-shaped answer text and nested payload values unchanged", () => {
    // Assembled at runtime so the source never holds a contiguous token at rest.
    const token = ["sk-or-v1", "c".repeat(40)].join("-");
    const envelope = JSON.stringify({ output: token, work_report: { summary: token } });
    const ev: HarnessEvent = {
      type: "message",
      session_id: "ses-1",
      ts: "2026-07-17T00:00:00Z",
      text: `fixture ${token}`,
      final: true,
      // AnswerAssembly.machineText() reads this envelope verbatim: the answer
      // and the journal must carry the same bytes the harness produced.
      payload: { work_report_envelope: envelope },
    };
    const journaled = harnessEventPayload("codex", "a01", ev);
    expect(journaled["text"]).toBe(`fixture ${token}`);
    expect((journaled["payload"] as Record<string, unknown>)["work_report_envelope"]).toBe(
      envelope,
    );
    expect(JSON.stringify(journaled)).not.toContain("[redacted]");
  });
});

describe("harnessEventPayload (run-event projection)", () => {
  it("carries typed finality and status through to the live stream (F2.5 E2E gap)", () => {
    // The F2.5 live smoke caught this: the projection dropped `final`, so the
    // app never saw the typed answer marker on the live path (attempt-level
    // events had it; the run-level stream did not).
    const finalEvent: HarnessEvent = {
      type: "message",
      session_id: "ses-1",
      ts: "2026-07-17T00:00:00Z",
      text: "the answer",
      final: true,
      payload: { final_source: "last_agent_message" },
    };
    const finalMsg = harnessEventPayload("codex", "a01", finalEvent);
    expect(finalMsg["final"]).toBe(true);
    expect((finalMsg["payload"] as Record<string, unknown>)["final_source"]).toBe(
      "last_agent_message",
    );

    const statusEvent: HarnessEvent = {
      type: "status",
      session_id: "ses-1",
      ts: "2026-07-17T00:00:01Z",
      text: "api_retry: overloaded",
      status: { kind: "api_retry", retry_delay_ms: 2500 },
    };
    const statusMsg = harnessEventPayload("claude", "a01", statusEvent);
    expect((statusMsg["status"] as Record<string, unknown>)["kind"]).toBe("api_retry");

    // Plain narration stays unmarked — no fabricated finality.
    const narration: HarnessEvent = {
      type: "message",
      session_id: "ses-1",
      ts: "2026-07-17T00:00:02Z",
      text: "working on it",
    };
    expect(harnessEventPayload("codex", "a01", narration)["final"]).toBeUndefined();
  });

  it("carries the adapter-issued speech key and op beside finality and never invents one (issue1698)", () => {
    const fragment: HarnessEvent = {
      type: "message",
      session_id: "ses-1",
      ts: "2026-10-27T00:00:00Z",
      text: "Checking",
      speech: { key: "claude:0123456789ab:1:0", op: "fragment" },
      payload: { delta: true },
    };
    const projected = harnessEventPayload("claude", "a01", fragment);
    expect(projected["speech"]).toEqual({ key: "claude:0123456789ab:1:0", op: "fragment" });
    expect((projected["payload"] as Record<string, unknown>)["delta"]).toBe(true);
    const unkeyed: HarnessEvent = { ...fragment, speech: undefined, payload: undefined };
    expect(
      "speech" in JSON.parse(JSON.stringify(harnessEventPayload("claude", "a01", unkeyed))),
    ).toBe(false);
  });

  it("journals the typed context signal of an observed compaction, and no key without one", () => {
    const context = {
      kind: "compaction_completed",
      cause: "unknown",
      native_code: null,
      trigger: null,
      pre_tokens: null,
    } as const;
    const observed: HarnessEvent = {
      type: "status",
      session_id: "ses-1",
      ts: "2026-12-05T00:00:00Z",
      text: "context compaction completed",
      context,
    };
    expect(harnessEventPayload("codex", "a01", observed)["context"]).toEqual(context);
    const plain = harnessEventPayload("codex", "a01", { ...observed, context: undefined });
    expect("context" in JSON.parse(JSON.stringify(plain))).toBe(false);
  });

  it("bounds only the display title, with a visible cut on a whole character (#651)", () => {
    // The rocket starts at unit 499: a plain 500-unit slice would end on its lone half.
    const question = `${"q".repeat(499)}🚀 and the decisive condition after the cut`;
    const interaction = {
      interaction_id: "ask-1",
      source_tool: "AskUserQuestion",
      delivery: "blocking" as const,
      questions: [
        {
          id: "q1",
          question,
          header: null,
          options: [{ label: "Proceed", description: null }],
          multi_select: false,
        },
      ],
    };
    const projected = harnessEventPayload("claude", "a01", {
      type: "interaction_requested",
      session_id: "ses-1",
      ts: "2026-11-08T00:00:00Z",
      text: question,
      interaction,
    });
    expect(projected["title"]).toBe(`${"q".repeat(499)}…`);
    expect(projected["title"]).not.toMatch(/\p{Surrogate}/u);
    expect(projected["text"]).toBe(question);
    expect(projected["interaction"]).toEqual(interaction);
  });
});

describe("harnessEventPayload keeps the typed terminal facts (run-event journal)", () => {
  it("forwards harness_reported_error and the adapter's vendor_failure on a completed payload, redacted", () => {
    // Both facts ride `completed.payload`, so the journal/SSE keep them with no
    // dedicated projection field; the vendor's words are still secret-scanned.
    const token = ["sk-or-v1", "c".repeat(40)].join("-");
    const projected = harnessEventPayload("codex", "a01", {
      type: "completed",
      session_id: "ses-1",
      ts: "2026-09-21T00:00:00Z",
      payload: {
        exit_code: 1,
        harness_reported_error: true,
        vendor_failure: {
          code: "server_overloaded",
          message: `at capacity ${token}`,
          source: "codex_rollout",
        },
      },
    });
    const payload = projected["payload"] as Record<string, unknown>;
    expect(payload["harness_reported_error"]).toBe(true);
    expect(payload["vendor_failure"]).toEqual({
      code: "server_overloaded",
      message: "at capacity [redacted]",
      source: "codex_rollout",
    });
    expect(JSON.stringify(projected)).not.toContain(token);
  });

  it("adds neither key to a completion that carried none", () => {
    const projected = harnessEventPayload("codex", "a01", {
      type: "completed",
      session_id: "ses-1",
      ts: "2026-09-21T00:00:00Z",
      payload: { exit_code: 0 },
    });
    expect(projected["payload"]).toEqual({ exit_code: 0 });
  });
});

describe("harnessEventPayload hoists adapter ignored_settings (INV-105 from inside the run)", () => {
  it("lifts payload.ignored_settings to the projection top level, where the timeline reads it", () => {
    const disclosure: HarnessEvent = {
      type: "message",
      session_id: "ses-1",
      ts: "2026-07-25T00:00:00Z",
      text: "[effort] ignored: effort=ultra (not accepted by the resolved catalog)",
      payload: { ignored_settings: ["effort=ultra (not accepted by the resolved catalog)"] },
    };
    const projected = harnessEventPayload("codex", "a01", disclosure);
    // The timeline/live channel reads the TOP-LEVEL key (QA-070) — nested-only
    // would render a benign info row over a knob that silently went nowhere.
    expect(projected["ignored_settings"]).toEqual([
      "effort=ultra (not accepted by the resolved catalog)",
    ]);
  });

  it("adds no ignored_settings key for ordinary events", () => {
    const plain: HarnessEvent = {
      type: "message",
      session_id: "ses-1",
      ts: "2026-07-25T00:00:00Z",
      text: "working",
      payload: { note: "nothing ignored" },
    };
    expect("ignored_settings" in harnessEventPayload("codex", "a01", plain)).toBe(false);
  });
});

describe("winnerNeedsHuman (D9: winner-only NEEDS_HUMAN, fail-closed)", () => {
  const escalation = (id: string) =>
    ReviewFinding.parse({
      id,
      severity: "NEEDS_HUMAN",
      category: "security",
      claim: "high-risk change needs a human decision",
      reviewer: { harness_id: "claude" },
      status: "accepted",
    });

  it("blocks on the winner's own accepted NEEDS_HUMAN escalation", () => {
    expect(winnerNeedsHuman("a01", [{ attemptId: "a01", findings: [escalation("f1")] }])).toBe(
      true,
    );
  });

  it("does not let a losing candidate's escalation veto a clean winner", () => {
    expect(
      winnerNeedsHuman("a01", [
        { attemptId: "a01", findings: [] },
        { attemptId: "a02", findings: [escalation("f2")] },
      ]),
    ).toBe(false);
  });

  it("ignores a proposed (non-accepted) escalation on the winner", () => {
    const proposed = ReviewFinding.parse({
      id: "f3",
      severity: "NEEDS_HUMAN",
      category: "security",
      claim: "maybe risky",
      reviewer: { harness_id: "claude" },
      status: "proposed",
    });
    expect(winnerNeedsHuman("a01", [{ attemptId: "a01", findings: [proposed] }])).toBe(false);
  });

  it("fails closed when the winner has no review evidence record at all", () => {
    expect(winnerNeedsHuman("a01", [{ attemptId: "a02", findings: [] }])).toBe(true);
    expect(winnerNeedsHuman("a01", [])).toBe(true);
  });

  it("has nothing to gate when there is no winner", () => {
    expect(winnerNeedsHuman(null, [{ attemptId: "a01", findings: [escalation("f4")] }])).toBe(
      false,
    );
  });
});

describe("observeBudgetSignals (one-shot quota pressure describes the text run)", () => {
  const RESET = 1_800_000_000;
  /** The real Codex app-server notification producer, image or text bucket. */
  const notification = (limitId: string, usedPercent: number) =>
    codexRateLimitEvents(
      {
        rateLimits: { limitId, primary: { usedPercent, windowDurationMins: 300, resetsAt: RESET } },
      },
      "s",
    );
  function attempt() {
    const observed: BudgetObservation[] = [];
    const emitted: Array<[string, Record<string, unknown>]> = [];
    const state = { quotaPressureDisclosed: false };
    const observe = (events: HarnessEvent[]) => {
      for (const ev of events)
        observeBudgetSignals(
          { observe: (o) => observed.push(o) },
          { emit: (type, payload) => emitted.push([type, payload]) },
          "codex",
          "attempt-1",
          ev,
          state,
        );
    };
    return { observed, emitted, state, observe };
  }

  it("ledgers an image window but discloses the later text window as the run's pressure", () => {
    const run = attempt();
    run.observe(notification("image_gen", 90));
    expect(run.observed).toMatchObject([
      {
        kind: "quota_constraint",
        constraint_id: "image_gen:primary",
        applies_to_request_kinds: ["image"],
        used_ratio: 0.9,
      },
    ]);
    expect(run.emitted).toEqual([]);
    expect(run.state.quotaPressureDisclosed).toBe(false);
    run.observe(notification("codex", 60));
    run.observe(notification("codex", 80));
    expect(run.observed.map((o) => [o.constraint_id, o.used_ratio])).toEqual([
      ["image_gen:primary", 0.9],
      ["codex:primary", 0.6],
      ["codex:primary", 0.8],
    ]);
    expect(run.emitted).toEqual([
      [
        "budget.quota_pressure",
        {
          harness_id: "codex",
          attempt_id: "attempt-1",
          constraint_id: "codex:primary",
          used_ratio: 0.6,
          resets_at: new Date(RESET * 1000).toISOString(),
        },
      ],
    ]);
  });

  it("still discloses a window without request-kind scope once", () => {
    const run = attempt();
    const [event] = notification("codex", 70);
    const { applies_to_request_kinds: _kinds, ...unscoped } = event!.quota!.constraints[0]!;
    run.observe([{ ...event!, quota: { ...event!.quota!, constraints: [unscoped] } }]);
    run.observe(notification("codex", 90));
    expect(run.observed).toHaveLength(2);
    expect(run.emitted.map(([type, payload]) => [type, payload.used_ratio])).toEqual([
      ["budget.quota_pressure", 0.7],
    ]);
  });
});

describe("observeAuthSwitch journals its marker aside (#704)", () => {
  it.each([true, false])(
    "leaves another line's failure to the run and drops its own (another line lost: %s)",
    async (otherLost) => {
      const dir = mkdtempSync(join(tmpdir(), "cx-auth-switch-"));
      const path = join(dir, "events.jsonl");
      const markers: unknown[] = [];
      const log = new EventLog(
        path,
        "run-1",
        "task-1",
        (event) => {
          if (event.type === "route.fallback.auth_switched") markers.push(event.payload);
          const refused = otherLost
            ? event.payload["text"] === "lost"
            : event.type === "route.fallback.auth_switched";
          if (refused) throw new Error(`journal refused ${event.type}`);
        },
        undefined,
        undefined,
        { queued: true },
      );
      try {
        log.deferTerminal();
        await log.emitLanded("run.created", {});
        if (otherLost) {
          log.emit("harness.event", { text: "lost" });
          await orderedAppender.drained(path);
        }
        observeAuthSwitch(log, "codex", "a01", {
          session_id: "s1",
          ts: new Date().toISOString(),
          type: "message",
          payload: {
            auth_switched: true,
            from_auth_mode: "local_session",
            to_auth_mode: "api_key",
          },
        });
        const verdict = () => log.emit("run.completed", { lifecycle: "succeeded" });
        if (otherLost) {
          // Direction 1: the lost line is still the run's: its verdict hears it.
          expect(verdict).toThrow("journal refused harness.event");
        } else {
          // Direction 2: the marker's own loss is dropped, and the run commits.
          verdict();
          await expect(log.commitDeferredTerminal()).resolves.toMatchObject({
            type: "run.completed",
          });
        }
        await orderedAppender.drained(path);
        expect(markers).toMatchObject([
          {
            attempt_id: "a01",
            from_harness: "codex",
            to_harness: "codex",
            from_auth_mode: "local_session",
            to_auth_mode: "api_key",
            reason: "auth_unavailable",
          },
        ]);
      } finally {
        log.dispose();
        await orderedAppender.settledUnder(dir).catch(() => undefined);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
