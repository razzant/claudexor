import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { timelineEvents, readRunEventsWithIntegrity } from "../../control-api/src/run-timeline.js";
import {
  OUTCOMES,
  linesOf,
  runFixture,
  storedRun,
  expectTranscript,
} from "../test-support/cursor-shell.js";
import { buildEvidenceIndex } from "./continuation-evidence.js";
import { collectEvidenceIndexInput } from "./continuation-evidence-io.js";

/**
 * #450 end to end: native Cursor shell frames (the SYNTHETIC fixture shared
 * with the adapter tests) through the real Cursor adapter and orchestrator
 * into the durable events.jsonl, then replayed by the Control timeline, the
 * ACP tool-update mapping and the continuation evidence packet exactly as
 * those consumers read it back from disk.
 */
const frames = linesOf(OUTCOMES).map((line) => JSON.parse(line) as Record<string, any>);
const nativeResult = (callId: string): unknown =>
  frames.find((f) => f.type === "tool_call" && f.subtype === "completed" && f.call_id === callId)
    ?.tool_call?.shellToolCall?.result;

async function commandRun() {
  const { result, read, harness } = await storedRun(OUTCOMES);
  const stored = new Map<string, Record<string, any>>();
  for (const payload of harness)
    if (payload["type"] === "tool_result") stored.set(String(payload["tool"]?.["use_id"]), payload);
  return { result, read, harness, stored };
}

describe("Cursor command outcomes through the durable event log (#450)", () => {
  it("persists typed facts and native evidence and replays them honestly", async () => {
    const { result, read, harness, stored } = await commandRun();
    // Unconfirmed commands never discard the delivered answer.
    expect(result.lifecycle, result.summary).toBe("succeeded");
    expect(readFileSync(join(result.runDir, "final", "answer.md"), "utf8")).toBe(
      "The log search and the dev server are still running in the background; the tests fail and the build timed out.\n",
    );
    expect(read.integrity.malformedLines).toBe(0);
    const handoff = stored.get("c-bg-timeout");
    expect(handoff?.["tool"]).toMatchObject({
      status: "ok",
      command_outcome: {
        state: "backgrounded",
        background_reason: "timeout",
        timeout_ms: 30000,
        shell_id: "3",
        pid: 4242,
      },
    });
    expect(handoff?.["tool"]?.["exit_code"]).toBeUndefined();
    // The complete native result survives persistence exactly.
    for (const id of ["c-bg-timeout", "c-bg-request", "c-timeout", "c-abort"])
      expect(stored.get(id)?.["payload"]?.["native_result"], id).toEqual(nativeResult(id));
    expect(stored.get("c-exit0")?.["tool"]).toMatchObject({
      status: "ok",
      exit_code: 0,
      command_outcome: { state: "exited" },
    });
    expect(stored.get("c-exit0")?.["payload"]).toBeUndefined();

    // Control timeline replay from disk: severity follows the typed facts.
    const rows = timelineEvents({ runDir: result.runDir }, read.events, read.integrity).filter(
      (row) => row.toolName === "shell" && row.title.startsWith("tool_result"),
    );
    expect(rows.map((row) => row.severity)).toEqual([
      "info",
      "error",
      "warning",
      "warning",
      "warning",
      "error",
      "error",
    ]);
    expect(rows[2]?.title).toBe(
      "tool_result: Handed off to background after its 30s timeout; completion not observed · shell 3 · pid 4242",
    );

    // ACP replay of the same stored rows: never `completed` for an unconfirmed command.
    const { toolResultUpdate } = await import("../../acp-server/src/tool-update.js");
    const statuses = Object.fromEntries(
      [...stored].map(([id, payload]) => [id, toolResultUpdate(id, payload["tool"]).status]),
    );
    expect(statuses).toEqual({
      "c-exit0": "completed",
      "c-exit1": "failed",
      "c-bg-timeout": "failed",
      "c-bg-request": "failed",
      "c-timeout": "failed",
      "c-abort": "failed",
      "c-spawn": "failed",
    });
    expectTranscript(harness, OUTCOMES, "cursor-command-outcome-transcript", 14);
  });

  // INV-146: a completed command carries no native payload, so its bounded
  // summary is the only copy of its output Claudexor keeps; it stays exact.
  it("keeps a completed command's output exact in the durable journal", async () => {
    const token = ["ghp", "E".repeat(36)].join("_");
    const withOutput = structuredClone(frames);
    const completed = withOutput.find(
      (f) => f.type === "tool_call" && f.subtype === "completed" && f.call_id === "c-exit0",
    );
    completed!.tool_call.shellToolCall.result.success.stdout = `token=${token}\n`;
    const result = await runFixture(OUTCOMES, {
      lines: withOutput.map((frame) => JSON.stringify(frame)),
    });
    const row = readRunEventsWithIntegrity({ runDir: result.runDir }).events.find(
      (event) =>
        event["type"] === "harness.event" &&
        (event["payload"] as Record<string, any>)?.["tool"]?.["use_id"] === "c-exit0" &&
        (event["payload"] as Record<string, any>)?.["type"] === "tool_result",
    );
    const tool = (row?.["payload"] as Record<string, any>)?.["tool"];
    expect(tool?.["status"]).toBe("ok");
    expect(String(tool?.["content_summary"])).toContain(`token=${token}`);
  });

  it("builds the continuation packet without calling an unconfirmed command completed", async () => {
    const { result, stored } = await commandRun();
    const attemptId = String(stored.get("c-bg-timeout")?.["attempt_id"]);
    const packet = buildEvidenceIndex(
      collectEvidenceIndexInput(
        { runDir: result.runDir, attemptId, workOrder: "Run the checks.", steering: [] },
        { cause: "transport", retainedOutput: "", diffStat: null },
      ),
    ).markdown;
    // Positive: each unconfirmed command names its state.
    expect(packet).toContain(
      "- shell — find /repo -name '*.log' (unconfirmed: Handed off to background after its 30s timeout; completion not observed · shell 3 · pid 4242)",
    );
    expect(packet).toContain(
      "- shell — pnpm dev (unconfirmed: Handed off to background; completion not observed · shell 4 · pid 4343)",
    );
    expect(packet).toContain(
      "- shell — sleep 120 (unconfirmed: Timed out after 30s · exit status unknown)",
    );
    expect(packet).toContain("- shell — pnpm build (unconfirmed: Timed out · exit status unknown)");
    // Negative: observed exits and results without command facts read as before;
    // a failed result keeps its ordinary error status beside completion (#410).
    expect(packet).toContain("- shell — ls (completed)");
    expect(packet).toContain("- shell — pnpm test (completed: error)");
    expect(packet).toContain("- shell — missing-tool --version (completed: error)");
    expect(packet).not.toContain("pnpm test (unconfirmed");
    expect(packet).not.toContain("find /repo -name '*.log' (completed)");
    expect(packet).toContain("Tool calls: 7; unresolved: 0.");
  });
});
