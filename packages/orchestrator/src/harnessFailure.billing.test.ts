import { describe, expect, it } from "vitest";
import type { HarnessFailureCategory } from "@claudexor/schema";
import { failedAttemptsNextActions } from "./harnessFailure.js";
import type { TransientFailureObservation } from "./transientClassify.js";

const seen = (
  category: HarnessFailureCategory,
  adapterCode: string | null = null,
): TransientFailureObservation => ({
  kind: "unknown",
  category,
  retryable: false,
  retryDelayMs: null,
  httpStatus: null,
  signal: null,
  adapterCode,
});
const billing: TransientFailureObservation = {
  ...seen("config_error", "billing_error"),
  cursorUnpaidInvoice: true,
};
const row = (attemptId: string, transientFailures: TransientFailureObservation[]) => ({
  attemptId,
  telemetry: { transientFailures },
});
const INVOICE = /outstanding invoice/;

describe("failedAttemptsNextActions: an unpaid-invoice refusal leads to the invoice", () => {
  it("every failed attempt refused for billing: the invoice only, no reinstall", () => {
    // The exit report the vendor CLI wrote after refusing does not make it a crash.
    const rows = [row("p01", [billing, seen("process_crash")]), row("p02", [billing])];
    const actions = failedAttemptsNextActions(rows, rows);
    expect(actions[0]).toMatch(INVOICE);
    expect(actions.join(" ")).not.toMatch(/install|crashed/);
  });

  it("a declared config_error does not hide the billing refusal", () => {
    const rows = [row("p01", [billing])];
    const actions = failedAttemptsNextActions(rows, rows, "config_error");
    expect(actions).toHaveLength(2);
    expect(actions[0]).toMatch(INVOICE);
    expect(actions.join(" ")).not.toMatch(/install/);
  });

  it("mixed causes keep the other attempt's own guidance after the billing step", () => {
    const rows = [
      row("a01", [billing]),
      row("a02", [seen("auth_failed")]),
      row("a03", [seen("rate_limited")]),
    ];
    const actions = failedAttemptsNextActions(rows, rows);
    expect(actions[0]).toMatch(INVOICE);
    expect(actions.some((a) => /rate-limited/.test(a))).toBe(true);
    expect(actions.some((a) => /Re-authenticate/.test(a))).toBe(true);
    expect(actions.filter((a) => a === "Open diagnostics")).toHaveLength(1);
    expect(actions.join(" ")).not.toMatch(/retry/i);
  });

  it("an unclassified failure beside a billing refusal is not folded into it", () => {
    const rows = [row("s01", [billing]), row("s02", [])];
    expect(failedAttemptsNextActions(rows, rows)).toEqual([
      expect.stringMatching(INVOICE),
      "Open diagnostics",
      "Inspect the other failed attempts in diagnostics",
    ]);
  });

  it("only failed attempts speak: a recovered success elsewhere adds nothing", () => {
    const failed = [row("p01", [billing])];
    const all = [...failed, row("p02", [seen("rate_limited")])];
    expect(failedAttemptsNextActions(failed, all)).toEqual([
      expect.stringMatching(INVOICE),
      "Open diagnostics",
    ]);
  });

  it("without billing evidence the category guidance is unchanged", () => {
    const rows = [row("a01", [seen("auth_failed")])];
    expect(failedAttemptsNextActions(rows, rows)[0]).toMatch(/Re-authenticate/);
  });
});
