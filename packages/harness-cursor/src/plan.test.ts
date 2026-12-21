import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  streamExpectationViolations,
  validateTypedStream,
  type FixtureStreamExpectations,
} from "@claudexor/core";
import { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { parse as parseYaml } from "yaml";
import { createCursorParser, type CursorEventParser } from "./parse.js";
import { createCursorAdapter } from "./index.js";

const PLAN_FIXTURES = fileURLToPath(new URL("../fixtures/plan", import.meta.url));
const fixtureManifest = parseYaml(
  readFileSync(fileURLToPath(new URL("../fixtures/manifest.yaml", import.meta.url)), "utf8"),
) as { fixtures: Record<string, { expectations?: FixtureStreamExpectations }> };

/** Replay a fixture through an explicit pair of parser modes. */
function replayFixture(
  fixture: string,
  planMode: boolean,
  nativePlanMode = planMode,
): HarnessEvent[] {
  return replay(
    fixture,
    createCursorParser("vendor_native", "native_session", planMode, nativePlanMode),
  );
}

function replay(fixture: string, parse: CursorEventParser): HarnessEvent[] {
  return readFileSync(join(PLAN_FIXTURES, fixture), "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => parse(JSON.parse(line), "ses-plan") ?? []);
}

/** Replay the createPlan fixtures through the plan-mode parser. */
function replayPlan(fixture: string, nativePlanMode = true): HarnessEvent[] {
  return replayFixture(fixture, true, nativePlanMode);
}

const isErrorResult = (e: HarnessEvent) => e.type === "tool_result" && e.tool?.status === "error";
const finalMessage = (events: HarnessEvent[]) =>
  events.find((e) => e.type === "message" && e.final === true);

describe("cursor plan-mode createPlan recovery (Defect 1)", () => {
  it("empty planUri + inline args → plan produced from inline content, disclosed", () => {
    const events = replayPlan("plan-empty-uri-inline.jsonl");
    for (const e of events) expect(() => HarnessEvent.parse(e)).not.toThrow();

    // The plan the model actually authored (inline createPlan args) is the
    // final answer — not cursor's thin trailing narration.
    const final = finalMessage(events);
    expect(final?.text).toContain("Change `-` to `+` in add.js");
    expect(final?.text).toContain("Edit add.js operator");
    expect(final?.text).not.toBe("I'll inspect add.js and draft the plan.");
    expect(final?.payload?.["final_source"]).toBe("cursor_plan_inline_args");
    expect(final?.payload?.["plan_recovered"]).toBe(true);

    // Provenance is disclosed, never fabricated as a vendor plan file.
    const disclosure = events.find((e) => e.payload?.["plan_uri_fallback"] === true);
    expect(disclosure?.type).toBe("thinking");
    expect(disclosure?.payload?.["plan_source"]).toBe("cursor_plan_inline_args");

    // The stray read-only probe miss is a disclosed benign thinking, NOT an
    // unrecovered error tool_result that would fail the read-only plan run.
    expect(events.some(isErrorResult)).toBe(false);
    const probe = events.find((e) => e.payload?.["plan_probe_miss"] === true);
    expect(probe?.type).toBe("thinking");
    expect(probe?.text).toContain("File not found");
  });

  it("valid planUri → unchanged (final is the assistant answer, no fallback)", () => {
    const events = replayPlan("plan-valid-uri.jsonl");
    for (const e of events) expect(() => HarnessEvent.parse(e)).not.toThrow();

    const final = finalMessage(events);
    expect(final?.text).toBe("Plan created.");
    expect(final?.payload?.["final_source"]).toBe("assistant_message");
    expect(final?.payload?.["plan_recovered"]).toBeUndefined();
    expect(events.some((e) => e.payload?.["plan_uri_fallback"] === true)).toBe(false);
  });

  it("does not recover a plan when both the URI and the text are missing", () => {
    const events = replayPlan("plan-no-plan.jsonl");
    for (const e of events) expect(() => HarnessEvent.parse(e)).not.toThrow();

    expect(events.map((e) => e.type)).toEqual(["started", "tool_call", "tool_result", "usage"]);
    expect(events[1]?.tool).toMatchObject({ name: "createPlan", use_id: "p1" });
    expect(events[2]?.tool).toMatchObject({ name: "createPlan", use_id: "p1", status: "ok" });
    expect(events[3]?.usage?.cost_usd).toBe(0.01);
    // Nothing to recover: no final plan message, no fabricated fallback.
    expect(events.some((e) => e.payload?.["plan_recovered"] === true)).toBe(false);
    expect(events.some((e) => e.payload?.["plan_uri_fallback"] === true)).toBe(false);
    const final = finalMessage(events);
    expect(final?.text?.trim() ?? "").toBe("");
  });

  it("read-only probe misses stay real errors in NON-plan (agent) mode", () => {
    const events = replayFixture("plan-empty-uri-inline.jsonl", false);
    const miss = events.find(
      (event) => event.type === "tool_result" && event.tool?.use_id === "r1",
    );
    expect(miss?.tool).toMatchObject({
      name: "read",
      target: "context/context_pack.yaml",
      status: "error",
      error_summary: expect.stringContaining("File not found"),
    });
  });

  it("read-only Ask transport never lets createPlan fallback replace the final WorkReport", async () => {
    const envelope =
      '```json\n{"work_report":{"state":"completed","required_inputs":[]},"output":"PLAN_OK"}\n```';
    const adapter = createCursorAdapter({
      cursorApiKey: () => null,
      nativeAuthOk: async () => ({ kind: "authenticated" }),
      runCliHarness: async function* ({ parseEvent }) {
        yield* replay("plan-ask-createplan-precedence.jsonl", parseEvent);
      },
    });
    const spec = HarnessRunSpec.parse({
      session_id: "ses-plan",
      intent: "plan",
      prompt: "make a plan",
      cwd: "/repo",
      access: "readonly",
      env: { AGENT_CLI_CREDENTIAL_STORE: "file" },
    });
    const events: HarnessEvent[] = [];
    for await (const event of adapter.run(spec)) events.push(event);
    expect(events.filter((e) => e.type === "message" && e.final)).toHaveLength(1);
    expect(events.find((e) => e.type === "tool_result")?.tool).toMatchObject({
      name: "createPlan",
      use_id: "p1",
    });
    const final = finalMessage(events);
    expect(final?.text).toBe(envelope);
    expect(final?.text).not.toContain("STALE_NATIVE_PLAN");
    expect(final?.payload?.["final_source"]).toBe("assistant_message");
    expect(final?.payload?.["plan_recovered"]).toBeUndefined();
    expect(events.some((event) => event.payload?.["plan_uri_fallback"] === true)).toBe(false);
  });

  it("replays the recorded native Ask WorkReport stream with conformance parity", () => {
    const fixture = "plan-ask-workreport-recorded.jsonl";
    const events = replayPlan(fixture, false);

    const expectations = fixtureManifest.fixtures[`plan/${fixture}`]?.expectations;
    expect(expectations).toBeTruthy();
    expect(streamExpectationViolations(events, expectations!)).toEqual([]);
    const stats = validateTypedStream(events);
    expect(stats.started).toBeGreaterThan(0);
    expect(stats.toolCalls).toBeGreaterThan(0);
    expect(stats.toolResults).toBeGreaterThan(0);
    expect(stats.statuslessToolResults).toBe(0);
    expect(stats.usageEvents).toBeGreaterThan(0);

    const final = finalMessage(events);
    expect(final?.text).toContain('"output":"PLAN_FIXTURE_OK"');
    expect(final?.payload?.["final_source"]).toBe("assistant_message");
    expect(events.some((event) => event.payload?.["plan_uri_fallback"] === true)).toBe(false);
  });

  it("replays the recorded Ask permission denial honestly in plan and non-plan modes", () => {
    const fixture = "plan-ask-permission-denied-recorded.jsonl";
    const expectations = fixtureManifest.fixtures[`plan/${fixture}`]?.expectations;
    expect(expectations).toBeTruthy();

    for (const planMode of [true, false]) {
      const events = replayFixture(fixture, planMode, false);
      expect(streamExpectationViolations(events, expectations!)).toEqual([]);

      const stats = validateTypedStream(events);
      expect(stats.started).toBe(1);
      expect(stats.toolCalls).toBe(1);
      expect(stats.toolResults).toBe(1);
      expect(stats.deniedToolResults).toBe(1);
      expect(stats.errorToolResults).toBe(0);
      expect(stats.statuslessToolResults).toBe(0);
      expect(stats.fileChanges).toBe(0);
      expect(stats.usageEvents).toBe(1);

      const denied = events.find(
        (event) => event.type === "tool_result" && event.tool?.status === "denied",
      );
      expect(denied?.tool?.kind).toBe("command");
      expect(denied?.tool?.command_outcome).toBeUndefined();
      expect(denied?.payload).toBeUndefined();
      expect(denied?.tool?.error_summary).toBeUndefined();
      expect(denied?.tool?.content_summary).toContain("permissionDenied");
      expect(denied?.tool?.content_summary).toContain("Ask mode");
      expect(denied?.tool?.content_summary?.length).toBeLessThanOrEqual(300);

      const final = finalMessage(events);
      expect(final?.text).toContain('"output":"PERMISSION_DENIAL_FIXTURE_OK"');
      expect(final?.payload?.["final_source"]).toBe("assistant_message");
      expect(events.find((event) => event.type === "usage")?.usage).toEqual({
        input_tokens: 18_240,
        output_tokens: 237,
        cached_input_tokens: 9_216,
        input_token_usage: {
          total_tokens: 27_456,
          cache_read_tokens: 9_216,
          cache_write_tokens: 0,
        },
      });
    }
  });
});
