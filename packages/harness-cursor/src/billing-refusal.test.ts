import { describe, expect, it } from "vitest";
import type { HarnessEvent } from "@claudexor/schema";
import { createCursorParser, parseCursorEvent, parseCursorStderrFailure } from "./parse.js";

/**
 * Cursor billing refusal (#318), classifier side. Synthetic fixtures only — no
 * live account, no real profile name. The vendor's `ActionRequiredError: You
 * have an unpaid invoice …` fatal must become a TYPED account-wide billing
 * block (reopening-unknown rate_limit + billing_error), never a usage quota,
 * never a re-login, and never a refusal invented from successful content.
 */
const PROFILE = { profile_id: "cursor/account-a" };
const INVOICE =
  "ActionRequiredError: You have an unpaid invoice (team account). " +
  "Pay the outstanding invoice to continue using Cursor.";

function billingOf(events: HarnessEvent[] | null): HarnessEvent | undefined {
  return (events ?? []).find((event) => event.payload?.["cursor_billing_refusal"] === true);
}

describe("cursor billing refusal (#318): unpaid invoice is typed billing, not quota", () => {
  it("stderr fatal: reopening-unknown rate_limit, billing_error, account-wide, no invented reset", () => {
    const event = parseCursorStderrFailure(INVOICE, "ses-inv", "gemini-3.7-flash-high", PROFILE);
    expect(event).toMatchObject({
      type: "error",
      credential_profile_id: "cursor/account-a",
      rate_limit: { resets_at: null, retry_delay_ms: null, reopening: "unknown" },
      status: { kind: "api_retry", error_category: "billing_error" },
      payload: { cursor_billing_refusal: true },
    });
    // Account-level billing: never model-scoped, unlike the usage limit.
    expect(event?.rate_limit?.applies_to_models).toBeUndefined();
  });

  it("stream error frame carries the same typed billing refusal on its own route", () => {
    const parse = createCursorParser(
      "vendor_native",
      undefined,
      false,
      false,
      "gemini-3.7-flash-high",
    );
    const event = billingOf(parse({ type: "error", message: INVOICE }, "ses-stream"));
    expect(event).toMatchObject({
      type: "error",
      credential_route: "vendor_native",
      rate_limit: { reopening: "unknown", resets_at: null },
      status: { error_category: "billing_error" },
    });
    expect(event?.rate_limit?.applies_to_models).toBeUndefined();
  });

  it("non-success result prose carries the same typed billing refusal", () => {
    const parse = createCursorParser(
      "vendor_native",
      undefined,
      false,
      false,
      "gemini-3.7-flash-high",
    );
    const event = billingOf(
      parse({ type: "result", subtype: "error_during_execution", result: INVOICE }, "ses-result"),
    );
    expect(event).toMatchObject({
      type: "error",
      rate_limit: { reopening: "unknown", resets_at: null },
      status: { error_category: "billing_error" },
    });
  });

  it("a SUCCESS result that merely mentions an invoice is never a refusal", () => {
    const parse = createCursorParser("vendor_native");
    const out = parse(
      { type: "result", subtype: "success", result: "Here is how to pay an unpaid invoice." },
      "ses-ok",
    );
    expect(billingOf(out)).toBeUndefined();
    expect((out ?? []).some((event) => event.type === "error")).toBe(false);
  });

  it("the bare ActionRequiredError wrapper (re-login) still never classifies", () => {
    expect(
      parseCursorStderrFailure("ActionRequiredError: Please log in again", "ses-x"),
    ).toBeNull();
    expect(parseCursorStderrFailure("segmentation fault", "ses-x")).toBeNull();
    const stream = parseCursorEvent(
      { type: "error", message: "ActionRequiredError: Please log in again" },
      "ses-x",
    );
    expect(billingOf(stream)).toBeUndefined();
  });

  it("a usage limit is NOT relabelled as a billing refusal", () => {
    const event = parseCursorStderrFailure(
      "ActionRequiredError: You've hit your usage limit. " +
        "Your usage limits will reset when your monthly cycle ends on 9/12/2026.",
      "ses-lim",
      "gemini-3.7-flash-high",
    );
    expect(event?.status?.error_category).toBe("rate_limit");
    expect(event?.payload?.["cursor_billing_refusal"]).toBeUndefined();
    expect(event?.rate_limit?.reopening).toBeUndefined();
  });

  it.each([
    "ActionRequiredError: Cannot open the unpaid invoice fixture.",
    'Test assertion failed: expected "ActionRequiredError: You have an unpaid invoice".',
    `Test assertion failed: expected these lines:\n  ${INVOICE}`,
    `cursor-agent exited with code 1: unrelated error\n\u001b[31m${INVOICE}\u001b[0m`,
    `cursor-agent exited with code 1:\n${INVOICE}`,
  ])("an invoice mention in a vendor failure is not an account verdict: %s", (message) => {
    const parse = createCursorParser("vendor_native");
    expect(parseCursorStderrFailure(message, "ses-stderr")).toBeNull();
    const error = parse({ type: "error", message }, "ses-error");
    const result = parse(
      { type: "result", subtype: "error_during_execution", result: message },
      "ses-result",
    );
    for (const events of [error, result]) {
      expect((events ?? []).some((event) => event.type === "error")).toBe(true);
      expect(billingOf(events)).toBeUndefined();
    }
  });

  it("keeps a wrapped billing verdict account-wide even when its remedy mentions usage limits", () => {
    const event = parseCursorStderrFailure(
      `cursor-agent exited with code 1: ${INVOICE} This is separate from usage limits.`,
      "ses-wrapped",
      "gemini-3.7-flash-high",
      PROFILE,
    );
    expect(event?.status?.error_category).toBe("billing_error");
    expect(event?.rate_limit?.applies_to_models).toBeUndefined();
  });

  it.each([
    ["ANSI colour codes", `\u001b[31m${INVOICE}\u001b[0m`],
    ["leading blank lines and colour", `\n\r\n\u001b[31m${INVOICE}\u001b[0m`],
  ])("normalizes %s at the opening verdict", (_case, message) => {
    const event = parseCursorStderrFailure(message, "ses-real", "gemini-3.7-flash-high", PROFILE);
    expect(event?.status?.error_category).toBe("billing_error");
    expect(event?.payload?.["cursor_billing_refusal"]).toBe(true);
    expect(event?.rate_limit?.resets_at).toBeNull();
    expect(event?.rate_limit?.reopening).toBe("unknown");
    expect(event?.rate_limit?.applies_to_models).toBeUndefined();
  });
});
