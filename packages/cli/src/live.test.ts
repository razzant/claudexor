import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createSocketServer } from "node:net";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCaptureRaw } from "@claudexor/core";
import {
  makeOutcomeFacts,
  previousRunUnconfirmed,
  processScopeDescendantsStopped,
  RunEvent,
} from "@claudexor/schema";
import { canonicalDefaultSocketPath, DaemonClient } from "@claudexor/daemon";
import { followCommand } from "./ops-commands.js";
import { CLAUDEXOR_VERSION } from "@claudexor/util";
import { captureText } from "./test-support/command-output.js";
import { CliError, renderCliFailure } from "./cli-error.js";
import { ENGINE_STOP_REMEDY, observedEngineSkew, recordEngineSkew } from "./engine-skew.js";
import {
  controlApiAddress,
  controlApiFetch,
  createRunEventLineFormatter,
  formatRunEventLine,
  handshakeControlApi,
  collectInteractionAnswers,
} from "./live.js";

/** Stub control API speaking just enough SSE for the follow contract. */
function sseServer(
  handler: (lastEventId: number, res: import("node:http").ServerResponse) => void,
  handle = "run-f",
): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.url === "/healthz") return res.end('{"ok":true}');
      if (req.method === "POST" && req.url === "/v2/handshake") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            protocolMajor: 3,
            compatible: true,
            operationsPath: "/v2/operations",
            engine: { version: CLAUDEXOR_VERSION, sha: "unknown", entry: "/test" },
          }),
        );
        return;
      }
      expect(req.url).toBe(`/v2/runs/${handle}/events`);
      expect(req.headers["x-claudexor-protocol-major"]).toBe("3");
      expect(req.headers["x-claudexor-capabilities"]).toBe("1");
      expect(req.headers["x-claudexor-continuity-degraded"]).toBe("1");
      const lastEventId = Number(req.headers["last-event-id"] ?? 0);
      res.setHeader("content-type", "text/event-stream");
      handler(lastEventId, res);
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: (server.address() as { port: number }).port });
    });
  });
}

function frame(seq: number, type: string, payload: Record<string, unknown> = {}): string {
  const ev = { seq, ts: new Date().toISOString(), run_id: "run-f", task_id: "t", type, payload };
  return `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(ev)}\n\n`;
}

describe("claudexor follow", () => {
  it("renders only the soft reached control event", () => {
    expect(
      formatRunEventLine({
        type: "control.applied",
        payload: {
          control: { kind: "time_limit", action: "reached" },
          timeLimit: { mode: "soft" },
          message:
            "Soft time limit reached; work continues. The controller may extend, disable, or stop the run.",
        },
      }),
    ).toContain("Soft time limit reached");
    expect(
      formatRunEventLine({
        type: "control.applied",
        payload: {
          control: { kind: "time_limit", action: "reached" },
          timeLimit: { mode: "hard" },
        },
      }),
    ).toBeNull();
    expect(
      formatRunEventLine({
        type: "control.applied",
        payload: { control: { kind: "pause", action: "reached" }, timeLimit: { mode: "soft" } },
      }),
    ).toBeNull();
    expect(
      formatRunEventLine({
        type: "control.applied",
        payload: { control: { kind: "time_limit", action: "extend" }, timeLimit: { mode: "soft" } },
      }),
    ).toBeNull();
  });

  it.each([
    [{ usd: 0.25, amount_kind: "cash" }, "spend +$0.2500"],
    [{ usd: 5, amount_kind: "valuation" }, "list-price valuation, not spend: +$5.0000"],
    [{ usd: 5, amount_kind: "unknown" }, "reported cost of unknown meaning: +$5.0000"],
    // An older engine's row does not say what its amount is.
    [{ usd: 5 }, "reported cost +$5.0000"],
    [
      { usd: 3, cash_usd: 1, valuation_usd: 2, unknown_usd: 0 },
      "review panel: spend +$1.0000; list-price valuation, not spend: +$2.0000",
    ],
    [{ usd: 0, cash_usd: 0, valuation_usd: 0, unknown_usd: 0 }, "reported cost +$0.0000"],
    [{ kind: "cooldown", detail: "hard cap mid-flight abort" }, null],
  ])("names a reported amount for what it is: %j", (payload, line) => {
    expect(formatRunEventLine({ type: "budget.observation", payload })).toBe(line);
  });

  it("renders per-lane browser effectiveness from the engine receipt", () => {
    expect(
      formatRunEventLine({
        type: "harness.started",
        payload: {
          harness_id: "cursor",
          attempt_id: "a02",
          external_context_policy: "auto",
          request_requirement: {
            capability: "browser",
            requested: true,
            effective: false,
            reason: "manifest_unsupported",
          },
        },
      }),
    ).toContain("browser=unavailable:manifest_unsupported");
  });

  it("renders partial Git initialization as incomplete rather than a baseline success", () => {
    expect(
      formatRunEventLine({
        type: "project.git.initialized",
        payload: {
          repo_root: "/tmp/project",
          initialized: false,
          baseline_committed: false,
          partial: true,
          failed_stage: "init",
        },
      }),
    ).toBe("git repository setup stopped during init at /tmp/project; partial metadata may remain");
  });

  it("replays a historical CLAUDE.md bridge event as a file creation, not a model read (CX590)", () => {
    // An events.jsonl line written before CX590 still parses and is labelled
    // only as what it recorded: Claudexor created a file.
    const historical = RunEvent.parse({
      seq: 3,
      ts: "2026-11-01T00:00:00.000Z",
      run_id: "run-1",
      task_id: "task-1",
      type: "project.claude_bridge.created",
      payload: { project_root: "/tmp/project", path: "CLAUDE.md", source: "AGENTS.md" },
    });
    expect(formatRunEventLine(historical)).toBe(
      "created instruction bridge AGENTS.md → CLAUDE.md (file creation; reading not confirmed)",
    );
  });

  it("warns about missing attachment reads without revealing file paths", () => {
    const observation = (count: number) => ({
      type: "harness.event",
      payload: {
        harness_id: "agy",
        type: "status",
        title: "read_file on /private/file.mp4",
        payload: { code: "agy_attachment_read_observation", unconfirmed_read_count: count },
      },
    });
    expect(formatRunEventLine(observation(1))).toBe(
      "[agy] WARNING: no read output observed for 1 attachment(s); the answer may omit them.",
    );
    expect(formatRunEventLine(observation(0))).toBeNull();
  });

  it("renders the release-started engine status as a dated fact about the released slot (#794)", () => {
    const frame = (releasedAttemptId: string) => ({
      type: "harness.event",
      payload: {
        type: "status",
        source: "claudexor",
        phase: "workspace.release_started",
        released_attempt_id: releasedAttemptId,
        envelope_id: "env-1",
        title: "workspace release started",
        text: "cleanup of this slot's temporary environment started",
      },
    });
    // The bracket id is the released envelope's slot, never a harness attempt
    // history row — the same shape covers a candidate attempt and the
    // synthesis/convergence slot.
    expect(formatRunEventLine(frame("a01"))).toBe(
      "[a01] claudexor: cleanup of this slot's temporary environment started",
    );
    expect(formatRunEventLine(frame("synth"))).toBe(
      "[synth] claudexor: cleanup of this slot's temporary environment started",
    );
  });

  it("shows a directory preparation status only from the engine", () => {
    const payload = {
      type: "status",
      phase: "workspace.directory_preparation",
      title: "Directory copy [a01]",
      text: "Cleanup started.",
    };
    expect(formatRunEventLine({ type: "harness.event", payload })).toBeNull();
    expect(
      formatRunEventLine({ type: "harness.event", payload: { ...payload, source: "claudexor" } }),
    ).toBe("Directory copy [a01] · Cleanup started.");
  });

  it("prints an earlier run that may still have a process here as a warning (#888)", () => {
    const payload = previousRunUnconfirmed(["run-earlier"]);
    expect(formatRunEventLine({ type: "harness.event", payload })).toBe(`WARNING: ${payload.text}`);
  });

  it("prints force-stopped Windows Job descendants as a warning", () => {
    const payload = processScopeDescendantsStopped();
    expect(formatRunEventLine({ type: "harness.event", payload })).toBe(`WARNING: ${payload.text}`);
  });

  it("renders deadline and operator cancellation from canonical terminal facts", () => {
    expect(
      formatRunEventLine({
        type: "run.failed",
        payload: {
          lifecycle: "cancelled",
          facts: makeOutcomeFacts("cancelled", { reason: "wall_clock_exceeded" }),
        },
      }),
    ).toBe("run ended: Time limit reached");
    expect(
      formatRunEventLine({
        type: "run.failed",
        payload: {
          lifecycle: "cancelled",
          facts: makeOutcomeFacts("cancelled", { reason: "user_cancelled" }),
        },
      }),
    ).toBe("run ended: Cancelled");
  });

  it("discloses a cancelled preparation's held paths as historical and offers current inspection", () => {
    const stop = { survivors: [], unresolved: [], reason: "output_held" };
    const attempt = formatRunEventLine({
      type: "harness.completed",
      payload: {
        harness_id: "codex",
        attempt_id: "a01",
        phase: "workspace",
        status: "cancelled",
        termination_unconfirmed: stop,
        held: ["/kept/base"],
      },
    });
    expect(attempt).toContain("completed: cancelled");
    expect(attempt).toContain("WARNING: Termination unconfirmed at this event (output_held)");
    expect(attempt).toContain('Held paths at this event: "/kept/base"');
    expect(attempt).toContain("claudexor gc preparations");
    expect(attempt).toContain(
      "claudexor gc release-preparation <selector> --digest <digest> --confirm-ended",
    );

    // The terminal filters paths released after the attempt event. Replaying
    // that earlier event must never repopulate the terminal's empty held list.
    const terminal = formatRunEventLine({
      type: "run.failed",
      payload: {
        lifecycle: "cancelled",
        facts: makeOutcomeFacts("cancelled", { reason: "user_cancelled" }),
        termination_unconfirmed: stop,
        held: [],
      },
    });
    expect(terminal).toContain("run ended: Cancelled — WARNING:");
    expect(terminal).toContain("No held paths reported in this event");
    expect(terminal).not.toContain("/kept/base");
    expect(terminal).not.toContain("Held paths at this event:");
  });

  it("keeps a deadline reason with held paths, and does not infer stop facts from prose", () => {
    const line = formatRunEventLine({
      type: "run.failed",
      payload: {
        facts: makeOutcomeFacts("cancelled", { reason: "wall_clock_exceeded" }),
        termination_unconfirmed: { survivors: [42], unresolved: [], reason: "group_alive" },
        held: ["/kept/tree"],
      },
    });
    expect(line).toContain("run ended: Time limit reached — WARNING:");
    expect(line).toContain('Held paths at this event: "/kept/tree"');
    for (const termination_unconfirmed of [
      undefined,
      true,
      "output_held",
      {},
      { survivors: [42], unresolved: [] }, // a harness stop, without preparation facts
    ]) {
      expect(
        formatRunEventLine({
          type: "harness.completed",
          payload: {
            status: "cancelled",
            error: "termination_unconfirmed",
            termination_unconfirmed,
          },
        }),
      ).not.toContain("gc preparations");
    }
  });

  it("discloses ignored_settings as a WARNING suffix on harness.started (QA-070)", () => {
    const line = formatRunEventLine({
      type: "harness.started",
      payload: {
        harness_id: "codex",
        attempt_id: "a01",
        external_context_policy: "auto",
        ignored_settings: ["max_turns=5 (manifest capabilities.max_turns=false for codex)"],
      },
    });
    expect(line).toContain("WARNING ignored: max_turns=5");
    // An ordinary start (nothing dropped) stays quiet — no false warning.
    expect(
      formatRunEventLine({
        type: "harness.started",
        payload: { harness_id: "codex", attempt_id: "a01", external_context_policy: "auto" },
      }),
    ).not.toContain("WARNING");
  });

  it("renders zero configured gates as n/a, never a vacuous 'gates passed'", () => {
    // gatesPassed([]) === true upstream, so the payload says passed: true —
    // the wording must still not claim verification that never ran.
    expect(
      formatRunEventLine({
        type: "gate.completed",
        payload: { attempt_id: "a01", gates: [], passed: true },
      }),
    ).toBe("[a01] gates n/a (none configured)");
    expect(
      formatRunEventLine({
        type: "gate.completed",
        payload: { attempt_id: "a01", gates: [{ id: "tests", status: "passed" }], passed: true },
      }),
    ).toBe("[a01] gates passed");
    expect(
      formatRunEventLine({
        type: "gate.completed",
        payload: { attempt_id: "a01", gates: [{ id: "tests", status: "failed" }], passed: false },
      }),
    ).toBe("[a01] gates failed");
  });

  it("does not relabel a cancelled interaction wait as an automatic expiry", () => {
    expect(
      formatRunEventLine({
        type: "interaction.timeout",
        payload: { harness_id: "claude", attempt_id: "a01", reason: "cancelled" },
      }),
    ).toBe("[a01/claude] question wait cancelled");
  });

  it("never calls an async question's run paused or waiting (#628)", () => {
    const who = { harness_id: "codex", attempt_id: "a01", interaction_id: "int-a" };
    expect(
      formatRunEventLine({ type: "interaction.requested", payload: { ...who, delivery: "async" } }),
    ).toBe("[a01/codex] QUESTION pending (interaction int-a) — the agent keeps working");
    expect(
      formatRunEventLine({
        type: "harness.event",
        payload: {
          harness_id: "codex",
          attempt_id: "a01",
          type: "interaction_requested",
          interaction: { interaction_id: "int-a", delivery: "async" },
        },
      }),
    ).toBe("[a01/codex] asked a question and keeps working (answer any time)");
    expect(
      formatRunEventLine({ type: "interaction.answered", payload: { ...who, delivery: "async" } }),
    ).toBe("[a01/codex] answer accepted by Claudexor (interaction int-a)");
    expect(
      formatRunEventLine({ type: "interaction.timeout", payload: { ...who, delivery: "async" } }),
    ).toBe("[a01/codex] question expired unanswered — nothing was sent; the agent kept working");
    // The historical Claude timeout may have no interaction id either.
    expect(
      formatRunEventLine({
        type: "interaction.timeout",
        payload: { harness_id: "claude", attempt_id: "a01" },
      }),
    ).toBe("[a01/claude] no answer in time — continuing with assumptions");
    // Blocking and historical answers have the same acceptance boundary.
    for (const delivery of ["blocking", undefined]) {
      const payload = { ...who, ...(delivery ? { delivery } : {}) };
      expect(formatRunEventLine({ type: "interaction.requested", payload })).toBe(
        "[a01/codex] QUESTION pending (interaction int-a)",
      );
      expect(formatRunEventLine({ type: "interaction.answered", payload })).toBe(
        "[a01/codex] answer accepted by Claudexor (interaction int-a)",
      );
      expect(formatRunEventLine({ type: "interaction.timeout", payload })).toBe(
        "[a01/codex] no answer in time — continuing with assumptions",
      );
    }
  });

  it("renders a harness-withdrawn interaction without expiry or cancellation wording", () => {
    expect(
      formatRunEventLine({
        type: "interaction.withdrawn",
        payload: { harness_id: "codex", attempt_id: "a01", interaction_id: "int-1" },
      }),
    ).toBe("[a01/codex] question withdrawn by the agent — no answer needed");
  });

  it("distinguishes a declined question and Stop from an agent withdrawal", () => {
    const closed = (reason: string) =>
      formatRunEventLine({
        type: "interaction.withdrawn",
        payload: { harness_id: "claude", attempt_id: "a01", reason },
      });
    expect(closed("declined")).toBe("[a01/claude] question declined");
    expect(closed("run_cancelled")).toBe(
      "[a01/claude] question closed because the run was cancelled",
    );
  });

  it.each(["journal_failed", "timed_out", "request_withdrawn", "run_cancelled"])(
    "names the discarded reply and its reason without repeating the answer (%s)",
    (reason) => {
      const payload = {
        harness_id: "codex",
        attempt_id: "a01",
        interaction_id: "int-a",
        answers: [{ free_text: "a long answer" }],
        reason,
      };
      expect(formatRunEventLine({ type: "interaction.answer_discarded", payload })).toBe(
        `[a01/codex] WARNING: answer discarded (${reason}, interaction int-a)`,
      );
    },
  );

  it.each(["interaction_answer_unavailable", "interaction_answer_steer"])(
    "keeps the adapter's separate receipt for %s visible",
    (code) => {
      const text = "The requesting process ended.";
      const payload = { harness_id: "codex", type: "status", text, payload: { code } };
      expect(formatRunEventLine({ type: "harness.event", payload })).toBe(`[codex] ${text}`);
    },
  );

  it("renders plan.brief.materialized with source run + short sha (QA-046)", () => {
    expect(
      formatRunEventLine({
        type: "plan.brief.materialized",
        payload: {
          plan_run_id: "run-47882099f27b",
          sha256: "00a73aeac4e4a11b81cb2d82fb94ac7f7c1fe086ff516972ebfb28c02f358511",
          path: "context/PLAN.md",
        },
      }),
    ).toBe("plan materialized from run-47882099f27b · sha256 00a73aeac4e4 → context/PLAN.md");
  });

  it("says when a lane ran without earlier messages, and never prints the raw reason (INV-137)", () => {
    const line = (payload: Record<string, unknown>) =>
      formatRunEventLine({
        type: "session.continuity",
        payload: { attempt_id: "a01", packet_turns: 0, summarized: false, ...payload },
      });
    const from = { lane_switched_from: { harness: "claude", profileId: "work" } };
    const failed = { degraded: true, reason: "EISDIR: rename '/runs/r/context/THREAD.md'" };
    expect(line({ kind: "fresh", ...from, ...failed })).toBe(
      "earlier messages could not be passed to the model · switched from claude (work)",
    );
    expect(line({ kind: "fresh", lane_switched_from: null, ...failed })).toBe(
      "earlier messages could not be passed to the model",
    );
    expect(line({ kind: "fresh" })).toBeNull();
    expect(line({ kind: "native_resume" })).toBeNull();
    expect(line({ kind: "packet", packet_turns: 2, ...from })).toBe(
      "continued with thread context · 2 turns · switched from claude (work)",
    );
    expect(line({ kind: "native_resume", moved: true, ...from })).toBe(
      "continued natively on another account · session moved from work",
    );
  });

  it("renders run.continuation, delegation.belt.unavailable, and route.pool.degraded", () => {
    expect(
      formatRunEventLine({
        type: "run.continuation",
        payload: {
          from_attempt: "a01",
          cause: "context_capacity_exhausted",
          continuation_count: 1,
          packet_turns: 3,
        },
      }),
    ).toBe("[a01] continuing in a fresh session (context_capacity_exhausted, continuation 1)");

    expect(
      formatRunEventLine({
        type: "delegation.belt.unavailable",
        payload: {
          attempt_id: "a02",
          harness_id: "claude",
          server_name: "belt-mcp",
          reason: "mcp_server_failed_to_start",
        },
      }),
    ).toBe("[a02/claude] delegation belt unavailable (belt-mcp: mcp_server_failed_to_start)");

    expect(
      formatRunEventLine({
        type: "delegation.belt.degraded",
        payload: { harness_id: "cursor", effective: true, reason: "manifest_unsupported" },
      }),
    ).toContain("another effective Delegate lane remains");
    expect(
      formatRunEventLine({
        type: "delegation.belt.degraded",
        payload: { harness_id: "cursor", effective: false, reason: "manifest_unsupported" },
      }),
    ).toContain("continued without Delegate");

    expect(
      formatRunEventLine({
        type: "route.pool.degraded",
        payload: {
          requested_harnesses: ["claude", "codex", "cursor"],
          effective_harnesses: ["claude", "codex"],
          requested_n: 3,
          effective_n: 2,
          dropped_lanes: [{ harness_id: "cursor", stage: "readiness", detail: "logged out" }],
        },
      }),
    ).toBe("route pool degraded: 2/3 lanes (dropped cursor)");

    expect(
      formatRunEventLine({
        type: "workspace.settlement_failed",
        payload: {
          attempt_id: "a01",
          envelope_id: "env-1",
          root: "/kept/tree",
          stage: "retain",
          cause: "EACCES: permission denied",
        },
      }),
    ).toBe(
      "[a01] WARNING: workspace settlement failed (retain): EACCES: permission denied; the run outcome stands and the tree may remain at /kept/tree",
    );
  });

  it("renders workspace.prepared with a warning only when nothing was copied or a selected path was not found (#563)", () => {
    const prepared = (scope: string[], files: number, missing: string[]) =>
      formatRunEventLine({
        type: "workspace.prepared",
        payload: {
          attempt_id: "a01",
          source_root: "/work/project",
          scope_paths: scope,
          copied: { files, directories: 0, symlinks: 0 },
          missing_paths: missing,
        },
      });
    expect(prepared([], 0, [])).toBe(
      "[a01] WARNING: Isolated copy prepared from /work/project: nothing copied (no input paths were selected).",
    );
    expect(prepared(["input.txt", "new.txt"], 1, ["new.txt"])).toBe(
      '[a01] WARNING: Isolated copy prepared from /work/project: 1 file copied from "input.txt", "new.txt".' +
        ' Not found there when the copy was prepared: "new.txt" (absent in the copy; may be created as new output).',
    );
    expect(prepared(["input.txt"], 1, [])).toBe(
      '[a01] Isolated copy prepared from /work/project: 1 file copied from "input.txt".',
    );
    // A malformed payload is not rendered as a fact.
    expect(formatRunEventLine({ type: "workspace.prepared", payload: { attempt_id: "a01" } })).toBe(
      null,
    );
  });

  async function follow(handler: Parameters<typeof sseServer>[0], json = true) {
    const cursors: number[] = [];
    const { server, port } = await sseServer((last, res) => {
      cursors.push(last);
      handler(last, res);
    });
    const stderr = captureStderr();
    const probe = vi.spyOn(DaemonClient.prototype, "health").mockResolvedValue({ ok: true });
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "claudexor-follow-"));
    try {
      vi.stubEnv("CLAUDEXOR_CONFIG_DIR", dir);
      const daemonDir = join(dir, "daemon");
      mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(daemonDir, "control-api.json"),
        JSON.stringify({ host: "127.0.0.1", port }),
        {
          mode: 0o600,
        },
      );
      writeFileSync(join(daemonDir, "token"), "tkn-follow", { mode: 0o600 });

      const output = await captureText(() => followCommand("run-f", json));
      expect(probe).toHaveBeenCalledOnce();
      return { ...output, cursors, diagnostic: stderr.chunks.join("") };
    } finally {
      probe.mockRestore();
      stderr.restore();
      vi.unstubAllEnvs();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.each(["SSE", "HTTP 503"])(
    "surfaces terminal recovery without reconnecting via %s",
    async (site) => {
      const problem = {
        code: "terminal_recovery_required",
        message: "ENOSPC. Restore storage and restart.",
        retryable: false,
        context: { runId: "run-f", lifecycle: "succeeded", reason: "ENOSPC" },
        fieldErrors: {},
        requiredActions: [],
        evidenceRefs: [],
      };
      let attempts = 0;
      await expect(
        follow((_last, res) => {
          if (++attempts > 1) return void res.end("event: end\ndata: {}\n\n");
          if (site === "SSE") res.end(`event: error\ndata: ${JSON.stringify(problem)}\n\n`);
          else {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify(problem));
          }
        }),
      ).rejects.toMatchObject({
        code: problem.code,
        message: problem.message,
        context: problem.context,
        retryable: false,
      });
      expect(attempts).toBe(1);
    },
  );

  it("resumes after a mid-stream drop via Last-Event-ID and exits 0 on the terminal", async () => {
    let first = true;
    const result = await follow((_last, res) => {
      if (first) {
        first = false;
        res.write(frame(1, "run.created"));
        res.write(frame(2, "harness.started"));
        setTimeout(() => res.destroy(), 50);
        return;
      }
      res.write(frame(3, "run.completed", { lifecycle: "succeeded" }));
      res.end("event: end\ndata: {}\n\n");
    });
    expect(result.code).toBe(0);
    expect(result.cursors).toEqual([0, 2]);
    expect(
      result.text
        .trimEnd()
        .split("\n")
        .map((line) => {
          const event = JSON.parse(line);
          return [event.seq, event.type];
        }),
    ).toEqual([
      [1, "run.created"],
      [2, "harness.started"],
      [3, "run.completed"],
    ]);
  }, 20_000);

  it.each([
    ["run.failed", "failed", 1],
    ["run.failed", "cancelled", 1],
    ["run.failed", "interrupted", 1],
    // A succeeded run awaiting a decision still exits zero.
    ["run.blocked", "succeeded", 0],
  ] as const)("follows %s with lifecycle %s to its terminal", async (type, lifecycle, code) => {
    const result = await follow((_last, res) => {
      res.write(frame(1, type, { lifecycle }));
      res.end("event: end\ndata: {}\n\n");
    });
    expect(result.code).toBe(code);
    expect(JSON.parse(result.text)).toMatchObject({ type, payload: { lifecycle } });
    expect(result.diagnostic).toBe("");
  });

  it.each([
    [{ lifecycle: "succeeded", newer: true }, 0],
    [{ lifecycle: "succeeded", reason: "future_reason" }, 0],
    [{ lifecycle: "succeeded", work_state: { state: "future" } }, 0],
    [{ lifecycle: "failed", newer: true }, 0],
    [
      {
        lifecycle: "succeeded",
        newer: true,
        work_state: { state: "needs_input", source: "validated" },
      },
      0,
    ],
    [{ lifecycle: "succeeded", work_state: { state: "needs_input", source: "validated" } }, 1],
  ] as const)(
    "uses strict terminal facts or the payload lifecycle (%j)",
    async (facts, expected) => {
      const result = await follow((_, res) => {
        res.write(frame(1, "run.completed", { lifecycle: "succeeded", facts }));
        res.end("event: end\ndata: {}\n\n");
      });
      expect(result.code).toBe(expected);
      expect(result.cursors).toEqual([0]);
      expect(JSON.parse(result.text).payload.facts).toEqual(facts);
      expect(result.diagnostic).toBe("");
    },
  );

  it("reports a lost stream after five reconnects without a terminal", async () => {
    const result = await follow((_last, res) => {
      res.write(frame(1, "run.created"));
      setTimeout(() => res.destroy(), 20);
    });
    expect(result.code).toBe(1);
    expect(result.cursors).toHaveLength(6);
    expect(result.diagnostic).toContain(
      "stream lost after 5 reconnects (no terminal event observed)",
    );
  }, 30_000);

  it("reports an explicit end without a terminal immediately", async () => {
    const result = await follow((_last, res) => {
      res.write(frame(1, "run.created"));
      res.end("event: end\ndata: {}\n\n");
    });
    expect(result.code).toBe(1);
    expect(result.cursors).toEqual([0]);
    expect(result.diagnostic).toContain("stream ended without a terminal event");
  });

  it("prints the narration before progress and suppresses its repeated final on the live stream", async () => {
    const answer = "The bug is in the retry loop.";
    const message = {
      type: "message",
      harness_id: "codex",
      attempt_id: "a01",
      text: answer,
      title: answer,
    };
    const result = await follow((_last, res) => {
      res.write(frame(1, "harness.event", message));
      res.write(frame(2, "output.ready", { path: "final/answer.md" }));
      res.write(
        frame(3, "harness.event", {
          ...message,
          final: true,
          final_source: "codex_last_agent_message",
        }),
      );
      res.write(frame(4, "run.completed", { lifecycle: "succeeded" }));
      res.end("event: end\ndata: {}\n\n");
    }, false);
    expect(result.code).toBe(0);
    expect(result.text).toBe(
      `[a01/codex] The bug is in the retry loop.\noutput ready: final/answer.md\nrun completed: succeeded\n`,
    );
  });
});

describe("interactive TTY prompt lifetime", () => {
  it("selects only exact numeric grammar and preserves invalid single picks as prose", async () => {
    const inputs = ["1Password is required", "1,2", "1, 2"];
    let index = 0;
    const result = await collectInteractionAnswers(
      "int-choice-grammar",
      [
        {
          id: "q-prefix",
          question: "Prefix?",
          header: null,
          options: [
            { label: "A", description: null },
            { label: "B", description: null },
          ],
          multi_select: false,
        },
        {
          id: "q-single",
          question: "Single?",
          header: null,
          options: [
            { label: "A", description: null },
            { label: "B", description: null },
          ],
          multi_select: false,
        },
        {
          id: "q-multi",
          question: "Multi?",
          header: null,
          options: [
            { label: "A", description: null },
            { label: "B", description: null },
          ],
          multi_select: true,
        },
      ] as never,
      {
        reader: {
          question: async () => inputs[index++] ?? "",
          close: () => {},
        },
      },
    );

    expect(result?.answers).toEqual([
      { question_id: "q-prefix", selected_labels: [], free_text: "1Password is required" },
      { question_id: "q-single", selected_labels: [], free_text: "1,2" },
      { question_id: "q-multi", selected_labels: ["A", "B"], free_text: null },
    ]);
  });

  it("sends prose exactly as typed while blank lines answer nothing and padded numbers still pick", async () => {
    const inputs = ["  keep both spaces  ", " 2 ", " \t "];
    let index = 0;
    const question = (id: string) => ({
      id,
      question: `${id}?`,
      header: null,
      options: [
        { label: "A", description: null },
        { label: "B", description: null },
      ],
      multi_select: false,
    });
    const result = await collectInteractionAnswers(
      "int-exact-text",
      [question("q-prose"), question("q-pick"), question("q-blank")] as never,
      { reader: { question: async () => inputs[index++] ?? "", close: () => {} } },
    );

    expect(result?.answers).toEqual([
      { question_id: "q-prose", selected_labels: [], free_text: "  keep both spaces  " },
      { question_id: "q-pick", selected_labels: ["B"], free_text: null },
    ]);
  });

  it.each(["run ended", "question resolved"])(
    "closes a prompt without a deadline when %s",
    async (reason) => {
      const controller = new AbortController();
      const closed = vi.fn();
      const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      try {
        const pending = collectInteractionAnswers(
          reason === "run ended" ? "int-disabled" : "int-resolved",
          [{ id: "q1", question: "Continue?", header: "Choice", options: [], multi_select: false }],
          {
            signal: controller.signal,
            reader: {
              question: (_prompt, options) =>
                new Promise<string>((_resolve, reject) => {
                  options?.signal?.addEventListener(
                    "abort",
                    () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
                    { once: true },
                  );
                }),
              close: closed,
            },
          },
        );
        if (reason === "run ended") controller.abort();
        else controller.abort({ kind: "interaction_resolved", event: "interaction.answered" });
        await expect(pending).resolves.toBeNull();
        expect(closed).toHaveBeenCalledTimes(1);
        const output = write.mock.calls.map(([chunk]) => String(chunk)).join("");
        expect(output).toContain(`(${reason} — answer prompt closed)`);
        expect(output).not.toContain(reason === "run ended" ? "question resolved" : "run ended");
      } finally {
        write.mockRestore();
      }
    },
  );

  it("tells an async question's TTY that the agent keeps working and that silence sends nothing", async () => {
    const written: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string) => {
      written.push(String(chunk));
      return true;
    }) as never);
    try {
      const controller = new AbortController();
      const pending = collectInteractionAnswers(
        "int-async",
        [
          { id: "q1", question: "Who is it for?", header: null, options: [], multi_select: false },
        ] as never,
        {
          delivery: "async",
          signal: controller.signal,
          reader: {
            question: (_prompt, options) =>
              new Promise<string>((_resolve, reject) => {
                options?.signal?.addEventListener(
                  "abort",
                  () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
                  { once: true },
                );
              }),
            close: () => undefined,
          },
        },
      );
      controller.abort({ kind: "yield_to_blocking" });
      await expect(pending).resolves.toBeNull();
      const expired = await collectInteractionAnswers(
        "int-async-expired",
        [{ id: "q1", question: "Who?", header: null, options: [], multi_select: false }] as never,
        {
          delivery: "async",
          timeoutAt: new Date(Date.now() - 1_000).toISOString(),
          reader: { question: async () => "", close: () => undefined },
        },
      );
      expect(expired).toBeNull();
    } finally {
      write.mockRestore();
    }
    const text = written.join("");
    expect(text).toContain("the agent keeps working; this question does not pause it");
    expect(text).toContain(
      "a blocking question arrived — this prompt is set aside and asked again after it",
    );
    expect(text).toContain(
      "question already timed out — nothing is sent and the agent keeps working",
    );
    expect(text).not.toContain("assumptions");
  });

  it("chunks deadlines above Node's single-timer ceiling instead of expiring immediately", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-28T00:00:00.000Z"));
    let closed = false;
    try {
      const pending = collectInteractionAnswers(
        "int-large",
        [
          {
            id: "q1",
            question: "Continue?",
            header: "Choice",
            options: [],
            multi_select: false,
          },
        ] as never,
        {
          timeoutAt: new Date(Date.now() + 2_147_483_647 + 5_000).toISOString(),
          reader: {
            question: (_prompt, options) =>
              new Promise<string>((_resolve, reject) => {
                options?.signal?.addEventListener(
                  "abort",
                  () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
                  { once: true },
                );
              }),
            close: () => {
              closed = true;
            },
          },
        },
      );

      await vi.advanceTimersByTimeAsync(2_147_483_647);
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBeNull();
      expect(closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("live formatter typed-final dedup", () => {
  const message = (
    attemptId: string,
    text: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    type: "harness.event",
    payload: {
      type: "message",
      harness_id: "codex",
      attempt_id: attemptId,
      text,
      title: text,
      ...extra,
    },
  });

  it("prints a final that carries text the narration never showed", () => {
    const format = createRunEventLineFormatter();
    format(message("a01", "Looking at the retry loop…"));
    expect(format(message("a01", "The bug is in the retry loop.", { final: true }))).toBe(
      "[a01/codex] The bug is in the retry loop.",
    );
  });

  it("prints a final with no narration before it (claude/cursor result)", () => {
    const format = createRunEventLineFormatter();
    expect(format(message("a01", "Done.", { final: true }))).toBe("[a01/codex] Done.");
  });

  it("keeps a genuine repeat when neither copy is typed final", () => {
    const format = createRunEventLineFormatter();
    expect(format(message("a01", "Retrying."))).toBe("[a01/codex] Retrying.");
    expect(format(message("a01", "Retrying."))).toBe("[a01/codex] Retrying.");
  });

  it("dedups per lane: a final never suppresses another attempt's identical text", () => {
    const format = createRunEventLineFormatter();
    format(message("a01", "Same answer."));
    expect(format(message("a02", "Same answer.", { final: true }))).toBe(
      "[a02/codex] Same answer.",
    );
  });

  it("dedups on the rendered line: texts diverging past the 160-char cut never double-print", () => {
    // sol review of 00448bd8 (major): the printer truncates to 160 chars, so a
    // final whose full text differs only past the cut would render a line
    // byte-identical to the narration already on screen.
    const format = createRunEventLineFormatter();
    const first = format(message("a01", `${"A".repeat(200)}x`));
    expect(first).not.toBeNull();
    expect(format(message("a01", `${"A".repeat(200)}y`, { final: true }))).toBeNull();
    const large = "B".repeat(1_000_000);
    const line = format(message("a01", large));
    expect(line).not.toBeNull();
    expect(line!.length).toBeLessThan(200);
    expect(format(message("a01", large, { final: true }))).toBeNull();
  });

  it("dedups a whitespace-only final against its whitespace-only narration", () => {
    // sol review of 00448bd8 (minor): whitespace normalized to an empty
    // identity and skipped dedup entirely; line equality has no such hole.
    const format = createRunEventLineFormatter();
    const first = format(message("a01", "   "));
    expect(first).not.toBeNull();
    expect(format(message("a01", "   ", { final: true }))).toBeNull();
  });
});

it("opts into both the account order and account policy pool fields", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  try {
    await controlApiFetch(
      { baseUrl: "http://fixture.invalid", token: "fixture" },
      "/account-pools",
    );
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get("x-claudexor-account-order")).toBe("1");
    expect(headers.get("x-claudexor-account-policy")).toBe("1");
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("controlApiFetch create idempotency", () => {
  it.each(["/v2/threads", "/v2/setup/jobs"])("injects a key for %s", async (path) => {
    const server = createServer((req, res) => {
      expect(req.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const response = await controlApiFetch(
        { baseUrl: `http://127.0.0.1:${port}`, token: "token" },
        path,
        { method: "POST", body: "{}" },
      );
      expect(response.status).toBe(200);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});

it.each([undefined, "1", "2", "3", "4", "5"])(
  "selects a readable run-failure vocabulary for handshake advertisement %s",
  async (advertisement) => {
    const header = "x-claudexor-failure-codes";
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    try {
      const addr = { baseUrl: "http://fixture.invalid", token: "fixture-token" };
      fetch.mockResolvedValueOnce(
        new Response(handshakeBody(CLAUDEXOR_VERSION), {
          headers: advertisement ? { [header]: advertisement } : {},
        }),
      );
      await handshakeControlApi(addr);
      await controlApiFetch(addr, "/runs/fixture-run");
      await controlApiFetch(addr, "/threads/fixture-thread/history");
      // An unobserved connection keeps the prior CLI's v2 request.
      await controlApiFetch({ ...addr }, "/runs/fixture-run");
      expect(fetch).toHaveBeenCalledTimes(4);
      const sent = fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get(header));
      const expected =
        advertisement === "1" || advertisement === "3" || advertisement === "4"
          ? advertisement
          : "2";
      expect(sent).toEqual(["2", expected, expected, "2"]);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

/** Canonical ControlHandshakeResponse body for a serving engine identity. */
function handshakeBody(version: string, sha = "unknown"): string {
  return JSON.stringify({
    protocolMajor: 3,
    compatible: true,
    operationsPath: "/v2/operations",
    engine: { version, sha, entry: "/e" },
  });
}

function jsonServer(
  handler: (req: import("node:http").IncomingMessage) => {
    status: number;
    body: string;
  },
): Promise<{ server: Server; port: number; requests: string[] }> {
  const requests: string[] = [];
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      requests.push(req.url ?? "");
      if (req.url === "/healthz") return res.end('{"ok":true}');
      const out = handler(req);
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(out.body);
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: (server.address() as { port: number }).port, requests });
    });
  });
}

function captureStderr(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown): boolean => {
    chunks.push(String(chunk));
    return true;
  });
  return { chunks, restore: () => spy.mockRestore() };
}

describe("handshake engine identity (v3.0.3 S4c)", () => {
  afterEach(() => recordEngineSkew(null));

  it("discloses a daemon/CLI version skew on stderr once per handshake AND records the skew", async () => {
    let sha = "x";
    const { server, port, requests } = await jsonServer(() => ({
      status: 200,
      body: handshakeBody("9.9.9", sha),
    }));
    const stderr = captureStderr();
    try {
      for (sha of ["x", "not-a-sha"]) {
        stderr.chunks.length = 0;
        const identity = await handshakeControlApi({
          baseUrl: `http://127.0.0.1:${port}`,
          token: "t",
        });
        expect(identity).toEqual({
          engineVersion: "9.9.9",
          engineBuildSha: null,
          servingMode: "normal",
        });
        expect(stderr.chunks.join("")).toBe(
          `claudexor: daemon is engine 9.9.9 but this CLI is ${CLAUDEXOR_VERSION}.\n`,
        );
        expect(stderr.chunks.join("")).not.toContain("rerun");
        expect(observedEngineSkew()).toStrictEqual({
          daemonVersion: "9.9.9",
          cliVersion: CLAUDEXOR_VERSION,
        });
      }
    } finally {
      stderr.restore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(requests).toEqual(["/v2/handshake", "/v2/handshake"]);
  });

  it("overwrites a prior skew record on every successful handshake (clears when matching)", async () => {
    const { server, port } = await jsonServer(() => ({
      status: 200,
      body: handshakeBody(CLAUDEXOR_VERSION),
    }));
    recordEngineSkew({ daemonVersion: "9.9.9", cliVersion: CLAUDEXOR_VERSION });
    const stderr = captureStderr();
    try {
      const identity = await handshakeControlApi({
        baseUrl: `http://127.0.0.1:${port}`,
        token: "t",
      });
      expect(identity).toEqual({
        engineVersion: CLAUDEXOR_VERSION,
        engineBuildSha: "unknown",
        servingMode: "normal",
      });
      expect(stderr.chunks.join("")).toBe("");
    } finally {
      stderr.restore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    // A long-lived MCP/ACP process that reconnects to a FIXED daemon must not
    // keep annotating failures with the stale pre-fix skew.
    expect(observedEngineSkew()).toBeNull();
  });
});

/** Every projection-visible CliError field, for byte-identity comparisons. */
function projectCliError(e: CliError): Record<string, unknown> {
  return {
    category: e.category,
    message: e.message,
    code: e.code,
    retryable: e.retryable,
    fieldErrors: e.fieldErrors,
    requiredActions: e.requiredActions,
    details: e.details,
    context: e.context,
  };
}

describe("typed handshake refusal (#93)", () => {
  afterEach(() => recordEngineSkew(null));

  it.each(["daemon_stopping", "route_quarantined"])(
    "passes a typed %s problem through UNCHANGED — no advisory, no appended remedy (R2)",
    async (code) => {
      const wireBody = {
        code,
        message: "the daemon declined this handshake for its own typed reason",
        retryable: true,
        fieldErrors: {},
        requiredActions: ["reconnect"],
        evidenceRefs: [],
      };
      const { server, port } = await jsonServer(() => ({
        status: 503,
        body: JSON.stringify(wireBody),
      }));
      const stderrChunks: string[] = [];
      const stderrSpy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation((chunk: unknown): boolean => {
          stderrChunks.push(String(chunk));
          return true;
        });
      try {
        const err = await handshakeControlApi({
          baseUrl: `http://127.0.0.1:${port}`,
          token: "t",
        }).then(
          () => null,
          (thrown: unknown) => thrown,
        );
        expect(err).toBeInstanceOf(CliError);
        expect(projectCliError(err as CliError)).toStrictEqual({
          category: "operational",
          message: wireBody.message,
          code,
          retryable: true,
          fieldErrors: undefined,
          requiredActions: ["reconnect"],
          details: undefined,
          context: undefined,
        });
        expect(stderrChunks.join("")).toBe("");
      } finally {
        stderrSpy.mockRestore();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("names the daemon and the stop remedy for an ancient daemon without /v2/handshake", async () => {
    const { server, port } = await jsonServer(() => ({
      status: 404,
      body: "<html>not found</html>",
    }));
    const stderrChunks: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: unknown): boolean => {
        stderrChunks.push(String(chunk));
        return true;
      });
    try {
      const err = await handshakeControlApi({
        baseUrl: `http://127.0.0.1:${port}`,
        token: "t",
      }).then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(err).toBeInstanceOf(CliError);
      const problem = err as CliError;
      // Never the CLAUDEXOR_NO_CONTROL_API flatten, never echoed response text.
      expect(problem.message).toContain("daemon");
      expect(problem.message).toContain("claudexor daemon stop");
      expect(problem.message).not.toContain("<html>");
      expect(problem.requiredActions).toEqual([ENGINE_STOP_REMEDY]);
      // The untyped fallback's own message names the remedy, so the human
      // projector already shows it — no doubled advisory line (R1 C-C1).
      expect(stderrChunks.join("")).toBe("");
    } finally {
      stderrSpy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("follow surfaces typed refusals through the projector (#93 R1)", () => {
  let dir: string;
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    vi.spyOn(DaemonClient.prototype, "health").mockResolvedValue({ ok: true });
    dir = mkdtempSync(join(realpathSync(tmpdir()), "claudexor-follow-r1-"));
    prevConfigDir = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = dir;
    recordEngineSkew(null);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (prevConfigDir === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = prevConfigDir;
    recordEngineSkew(null);
    rmSync(dir, { recursive: true, force: true });
  }, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

  function writePointer(content: string): void {
    const daemonDir = join(dir, "daemon");
    mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(daemonDir, "control-api.json"), content, { mode: 0o600 });
    writeFileSync(join(daemonDir, "token"), "tkn-r1", { mode: 0o600 });
  }

  it("shows that Stop prevented the follow request", async () => {
    writePointer(JSON.stringify({ host: "127.0.0.1", port: 1 }));
    vi.mocked(DaemonClient.prototype.health).mockResolvedValue({ ok: true, stopping: true });
    const fetch = vi.spyOn(globalThis, "fetch");
    await expect(followCommand("run-r1", true)).rejects.toMatchObject({
      code: "daemon_stopping",
      retryable: true,
      requiredActions: ["reconnect"],
      message: "Follow request was not sent. daemon is stopping. Reconnect after shutdown.",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["all refused", "first disconnected", "HTTP reply", "last disconnected"])(
    "reports event request delivery after six attempts (%s)",
    async (scenario) => {
      writePointer(JSON.stringify({ host: "127.0.0.1", port: 1 }));
      vi.useFakeTimers();
      const stderr = captureStderr();
      const events: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === "/healthz") return Response.json({ ok: true });
        if (path === "/v2/handshake") return new Response(handshakeBody(CLAUDEXOR_VERSION));
        events.push(path);
        if (scenario === "HTTP reply" && events.length === 2)
          return new Response(null, { status: 503 });
        const disconnected =
          (scenario === "first disconnected" && events.length === 1) ||
          (scenario === "last disconnected" && events.length === 6);
        throw new TypeError("fetch failed", {
          cause: { code: disconnected ? "UND_ERR_SOCKET" : "ECONNREFUSED" },
        });
      });
      try {
        const pending = captureText(() => followCommand("run-r1", true));
        await vi.advanceTimersByTimeAsync(7500);
        expect(await pending).toEqual({ code: 1, text: "" });
        expect(events).toEqual(Array(6).fill("/v2/runs/run-r1/events"));
        expect(stderr.chunks.join("")).toBe(
          scenario === "all refused"
            ? "claudexor follow: Follow request was not sent. All 6 connections were refused.\n"
            : "claudexor follow: stream lost after 5 reconnects (no terminal event observed)\n",
        );
      } finally {
        stderr.restore();
        vi.useRealTimers();
      }
    },
  );

  it.each(["SSE", "reconnect 503", "initial 503", "text"])(
    "renders recovery through the follow command (%s)",
    async (site) => {
      const problem = {
        code: "terminal_recovery_required",
        message: "Restore storage and restart the daemon.",
        retryable: false,
        context: { runId: "run-f" },
      };
      const cursors: number[] = [];
      const { server, port } = await sseServer((last, res) => {
        cursors.push(last);
        if (site === "initial 503" || last) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify(problem));
          return;
        }
        res.write(frame(1, "run.created"));
        if (site === "reconnect 503") res.end();
        else res.end(`event: error\ndata: ${JSON.stringify(problem)}\n\n`);
      }, "job-f");
      // The built CLI probes the socket before it reads the Control API address.
      const health = createSocketServer((socket) => {
        createInterface({ input: socket }).once("line", (line) => {
          const request = JSON.parse(line);
          expect(request.method).toBe("claudexor.health");
          socket.end(JSON.stringify({ id: request.id, result: { ok: true } }) + "\n");
        });
      });
      try {
        writePointer(JSON.stringify({ host: "127.0.0.1", port }));
        const socket =
          process.platform === "win32" ? canonicalDefaultSocketPath() : join(dir, "rpc.sock");
        await new Promise<void>((done, fail) => {
          health.once("error", fail);
          health.listen(socket, done);
        });
        const args = [join(import.meta.dirname, "../dist/cli.js"), "follow", "job-f"];
        if (site !== "text") args.push("--json");
        const result = await runCaptureRaw(process.execPath, args, {
          env: { CLAUDEXOR_CONFIG_DIR: dir, CLAUDEXOR_DAEMON_SOCK: socket },
          timeoutMs: 20_000,
        });
        expect(result.code, result.stderr).toBe(1);
        expect(cursors).toEqual(site === "reconnect 503" ? [0, 1] : [0]);
        if (site === "text") {
          expect(result.stderr).toContain(problem.message);
          expect(result.stderr).toContain(problem.code);
          expect(result.stderr).toContain(problem.context.runId);
        } else if (site === "initial 503") {
          expect(result.stdout).toMatch(/^\{\n/);
          expect(JSON.parse(result.stdout)).toMatchObject(problem);
        } else {
          const rows = result.stdout
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line));
          expect(rows).toEqual([
            expect.objectContaining({ seq: 1, type: "run.created" }),
            expect.objectContaining({ ...problem, ok: false, exitCode: 1 }),
          ]);
          expect(result.stderr).toBe("");
        }
      } finally {
        if (health.listening) await new Promise<void>((done) => health.close(() => done()));
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it.each([true, false])(
    "follow --json preserves a typed 426 (server action: %s)",
    async (action) => {
      const actions = action ? ["use control protocol major 4"] : [];
      const { server, port, requests } = await jsonServer(() => ({
        status: 426,
        body: JSON.stringify({
          code: "incompatible_protocol_major",
          message: "control protocol major 3 is incompatible; server requires 4",
          retryable: false,
          fieldErrors: {},
          requiredActions: actions,
          evidenceRefs: [],
        }),
      }));
      writePointer(JSON.stringify({ host: "127.0.0.1", port }));
      recordEngineSkew({ daemonVersion: "3.2.1", cliVersion: CLAUDEXOR_VERSION });
      const stderr = captureStderr();
      const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      try {
        const err: unknown = await followCommand("run-r1", true).then(
          () => null,
          (thrown: unknown) => thrown,
        );
        // The typed CliError reaches the top-level projector intact — never the
        // pre-fix `claudexor follow: <message>` flatten (return 1).
        expect(err).toBeInstanceOf(CliError);
        const problem = err as CliError;
        expect(problem.category).toBe("operational");
        expect(problem.code).toBe("incompatible_protocol_major");
        expect(requests).toEqual(["/healthz", "/v2/handshake"]);
        const expectedMessage =
          "Follow request was not sent. control protocol major 3 is incompatible; server requires 4";
        expect(problem.message).toBe(expectedMessage);
        expect(problem.retryable).toBe(false);
        expect(problem.requiredActions).toEqual([...actions, ENGINE_STOP_REMEDY]);
        expect(problem.context).toBeUndefined();
        expect(observedEngineSkew()).toBeNull();
        expect(stderr.chunks.join("")).toBe(
          `claudexor: the daemon refused the control API handshake (HTTP 426); ${ENGINE_STOP_REMEDY}\n`,
        );
        // Exactly what `claudexor follow --json` prints: renderCliFailure is the
        // one projector the top-level catch feeds every thrown CliError into.
        expect(renderCliFailure(true, err)).toBe(1);
        const output = Buffer.concat(
          stdout.mock.calls.map(([chunk]) =>
            typeof chunk === "string" ? Buffer.from(chunk) : chunk,
          ),
        );
        const envelope = JSON.parse(output.toString("utf8")) as Record<string, unknown>;
        expect(envelope["exitCode"]).toBe(1);
        expect(envelope).not.toHaveProperty("context");
        expect(envelope["ok"]).toBe(false);
        expect(envelope["code"]).toBe("incompatible_protocol_major");
        expect(envelope["message"]).toBe(expectedMessage);
        expect(envelope["retryable"]).toBe(false);
        expect(envelope["requiredActions"]).toEqual([...actions, ENGINE_STOP_REMEDY]);
      } finally {
        stdout.mockRestore();
        stderr.restore();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("human path: the stop-remedy advisory reaches stderr before the rethrow", async () => {
    const { server, port } = await jsonServer(() => ({
      status: 426,
      body: JSON.stringify({
        code: "incompatible_protocol_major",
        message: "control protocol major 3 is incompatible; server requires 4",
        retryable: false,
        fieldErrors: {},
        requiredActions: [],
        evidenceRefs: [],
      }),
    }));
    writePointer(JSON.stringify({ host: "127.0.0.1", port }));
    const stderr = captureStderr();
    try {
      const err: unknown = await followCommand("run-r1", false).then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).message).toBe(
        "Follow request was not sent. control protocol major 3 is incompatible; server requires 4",
      );
      const advisory = stderr.chunks.join("");
      expect(advisory).toContain("refused the control API handshake (HTTP 426)");
      expect(advisory).toContain(ENGINE_STOP_REMEDY);
      // The rethrow means follow itself no longer prints the flatten line.
      expect(advisory).not.toContain("claudexor follow:");
    } finally {
      stderr.restore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("preserves a typed Control connection failure after socket health", async () => {
    const probe = await jsonServer(() => ({ status: 200, body: "{}" }));
    await new Promise<void>((resolve) => probe.server.close(() => resolve()));
    writePointer(JSON.stringify({ host: "127.0.0.1", port: probe.port }));
    await expect(followCommand("run-r1", false)).rejects.toMatchObject({
      code: "daemon_unavailable",
      message: expect.stringContaining("Follow request was not sent."),
    });
  });

  it("is LOUD and bounded on a corrupt control-api pointer (R1 C-C3a)", async () => {
    vi.mocked(DaemonClient.prototype.health).mockResolvedValue({
      ok: true,
      controlEndpoint: "http://127.0.0.1:1",
    });
    writePointer("{corrupt-not-json");
    const stderr = captureStderr();
    try {
      const err: unknown = await followCommand("run-r1", false).then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(err).toBeInstanceOf(CliError);
      const problem = err as CliError;
      expect(problem.code).toBe("control_pointer_invalid");
      expect(problem.category).toBe("operational");
      // Bounded: names the pointer path and the remedy, never the raw bytes.
      expect(problem.message).toMatch(/^Follow request was not sent\. .*control-api\.json/);
      expect(problem.message).toContain("claudexor daemon stop");
      expect(problem.message).not.toContain("{corrupt-not-json");
      expect(problem.context).toEqual({ pointer: join(dir, "daemon", "control-api.json") });
    } finally {
      stderr.restore();
    }
  });
});

describe("control-api pointer structural validation (#93 R2)", () => {
  let dir: string;
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(realpathSync(tmpdir()), "claudexor-pointer-r2-"));
    prevConfigDir = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = dir;
  });
  afterEach(() => {
    if (prevConfigDir === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = prevConfigDir;
    rmSync(dir, { recursive: true, force: true });
  }, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

  function writePointer(content: string): void {
    const daemonDir = join(dir, "daemon");
    mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(daemonDir, "control-api.json"), content, { mode: 0o600 });
    writeFileSync(join(daemonDir, "token"), "tkn-r2", { mode: 0o600 });
  }

  function thrownBy(fn: () => unknown): unknown {
    try {
      fn();
      return null;
    } catch (err) {
      return err;
    }
  }

  it.each([
    ["an empty object", "{}"],
    ["a JSON null literal", "null"],
    ["an empty host", '{"host":"","port":1}'],
    ["a string port", '{"host":"127.0.0.1","port":"80"}'],
    ["a non-integer port", '{"host":"127.0.0.1","port":80.5}'],
    ["an out-of-range port", '{"host":"127.0.0.1","port":0}'],
  ])("is LOUD control_pointer_invalid on %s (nonempty structural corruption)", (_name, content) => {
    writePointer(content);
    const err = thrownBy(() => controlApiAddress());
    expect(err).toBeInstanceOf(CliError);
    const problem = err as CliError;
    expect(problem.code).toBe("control_pointer_invalid");
    expect(problem.category).toBe("operational");
    // Bounded: the pointer path and a short cause ride along — never the raw
    // file content (the '"port"' key would only appear via a raw dump).
    expect(problem.message).toContain("control-api.json");
    expect(problem.message).toContain("structurally invalid");
    expect(problem.message).toContain("claudexor daemon stop");
    expect(problem.message).not.toContain('"port"');
    expect(problem.context).toEqual({ pointer: join(dir, "daemon", "control-api.json") });
  });

  it.each([
    ["zero-byte", ""],
    ["whitespace-only", " \n\t"],
  ])("keeps %s content as ABSENCE (adjudicated mid-write race window)", (_name, content) => {
    writePointer(content);
    const err = thrownBy(() => controlApiAddress());
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CliError);
    expect((err as Error).message).toContain("daemon control API is not available");
  });
});
