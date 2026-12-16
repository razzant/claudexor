import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { streamExpectationViolations, type FixtureStreamExpectations } from "@claudexor/core";
import { HarnessEvent } from "@claudexor/schema";
import { createCursorParser, parseCursorEvent, parseCursorStderrFailure } from "./parse.js";

/**
 * A1 typed vendor-limit evidence. The prose is the VERBATIM live incident
 * stderr (2026-08-17, run-2a6fcadecb03) that died as a generic harness_error
 * and blocked credential rotation structurally: without a typed `rate_limit`
 * the orchestrator's reactive rotation predicate can never fire on cursor.
 * The fixture lives in fixtures/signals/ (out of the top-level conformance
 * loop, which asserts tool/usage shapes a limit-killed run cannot carry) and
 * is replayed here against its own manifest `expectations`.
 */
const FIXTURES = fileURLToPath(new URL("../fixtures", import.meta.url));
const INCIDENT_STDERR =
  "ActionRequiredError: You've hit your usage limit You've saved $567 on API model usage this " +
  "month with Ultra. Switch to a different model or set a Spend Limit to continue with Gemini. " +
  "Your usage limits will reset when your monthly cycle ends on 9/12/2026.";

function replayFixture(name: string, requestedModel?: string): HarnessEvent[] {
  const parse = createCursorParser(undefined, undefined, false, false, requestedModel);
  return readFileSync(join(FIXTURES, name), "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => parse(JSON.parse(line), "ses-signal") ?? []);
}

describe("cursor vendor-limit signals (A1)", () => {
  it.each([
    ["gemini-3.7-flash-high", "gemini-3.7-flash-high"],
    // The requested id wins even when both init and the incident mention Gemini.
    ["cursor-grok-4.6-high", "cursor-grok-4.6-high"],
    [undefined, "Gemini 3.7 Flash High"],
  ] as const)("limits only the requested model or its init fallback (%s)", (requested, scope) => {
    const manifest = parseYaml(readFileSync(join(FIXTURES, "manifest.yaml"), "utf8")) as {
      fixtures: Record<string, { expectations?: FixtureStreamExpectations }>;
    };
    const expectations = manifest.fixtures["signals/usage-limit-error.jsonl"]?.expectations;
    expect(
      expectations,
      "manifest expectations missing for signals/usage-limit-error.jsonl",
    ).toBeTruthy();
    const events = replayFixture("signals/usage-limit-error.jsonl", requested);
    expect(streamExpectationViolations(events, expectations!)).toEqual([]);
    const limited = events.filter((ev) => ev.rate_limit !== undefined);
    // A vendor-supplied day has neither a time of day nor a timezone.
    expect(limited).toMatchObject([
      {
        type: "error",
        rate_limit: { resets_at: null, applies_to_models: [scope] },
        payload: {
          cursor_vendor_limit: true,
          vendor_reset_day: "2026-09-12",
          vendor_reset_granularity: "day",
        },
      },
    ]);
  });

  it("types the stderr-only fatal (the exact incident shape) with profile stamping", () => {
    const event = parseCursorStderrFailure(
      INCIDENT_STDERR,
      "ses-incident",
      "gemini-3.7-flash-high",
      {
        profile_id: "cursor/sol-validator",
      },
    );
    expect(event).toMatchObject({
      type: "error",
      error: INCIDENT_STDERR,
      credential_profile_id: "cursor/sol-validator",
      rate_limit: {
        resets_at: null,
        retry_delay_ms: null,
        applies_to_models: ["gemini-3.7-flash-high"],
      },
      status: { kind: "api_retry", error_category: "rate_limit" },
    });
    expect(event?.payload?.["vendor_reset_day"]).toBe("2026-09-12");
    expect(() => HarnessEvent.parse(event)).not.toThrow();
  });

  it("returns null for unclassified stderr so the generic exit disclosure stays authoritative", () => {
    expect(
      parseCursorStderrFailure("segmentation fault", "ses-x", "gemini-3.7-flash-high"),
    ).toBeNull();
    // The bare ActionRequiredError wrapper is used for other required actions
    // (e.g. re-login) too — without limit prose it must NOT classify.
    expect(
      parseCursorStderrFailure("ActionRequiredError: Please log in again", "ses-x"),
    ).toBeNull();
    expect(parseCursorStderrFailure("segmentation fault", "ses-x")).toBeNull();
    // Word boundaries keep substrings honest: an unrelated numeric token
    // containing 429 is not an HTTP 429...
    expect(parseCursorStderrFailure("internal failure, code 4290 observed", "ses-x")).toBeNull();
    // ...and narrative prose ABOUT limits (gerund) is not a limit verdict.
    expect(
      parseCursorStderrFailure("see the docs about rate limiting for details", "ses-x"),
    ).toBeNull();
  });

  it("still classifies the genuine limit spellings after the word-boundary tightening", () => {
    for (const prose of [
      "You are being rate limited, retry later",
      "rate limit exceeded",
      "HTTP 429 Too Many Requests",
      "HTTP 429",
      "Too Many Requests",
      "quota exceeded for this billing cycle",
    ]) {
      expect(parseCursorStderrFailure(prose, "ses-x")?.rate_limit, prose).toBeTruthy();
    }
  });

  it("types a vendor limit arriving as a non-success result frame (sawError path)", () => {
    const out = parseCursorEvent(
      { type: "result", subtype: "error", is_error: true, result: INCIDENT_STDERR },
      "ses-result",
    );
    const failure = (out ?? []).find((ev) => ev.type === "error");
    expect(failure?.rate_limit).toMatchObject({ resets_at: null });
    expect(failure?.status?.error_category).toBe("rate_limit");
    // A3 deliverable hygiene: the prose surfaces as a STATUS event (timeline
    // visibility), never as a message the answer assembly could adopt.
    expect((out ?? []).some((ev) => ev.type === "message")).toBe(false);
    const status = (out ?? []).find(
      (ev) => ev.type === "status" && ev.payload?.["non_success_result"] === true,
    );
    expect(status?.text).toBe(INCIDENT_STDERR);
  });

  it.each(["13/40/2026", "13/12/2026", "9/40/2026"])(
    "keeps the usage limit without the invalid reset date %s",
    (date) => {
      const event = parseCursorStderrFailure(
        `You've hit your usage limit. Your usage limits will reset when your monthly cycle ends on ${date}.`,
        "ses-bad-date",
      );
      expect(event?.rate_limit?.resets_at).toBeNull();
      expect(event?.payload?.vendor_reset_day).toBeUndefined();
    },
  );
});
