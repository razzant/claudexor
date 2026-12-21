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
  it.each([
    {
      rows: [row("p01", [billing, seen("process_crash")]), row("p02", [billing])],
      declared: undefined,
    },
    { rows: [row("p01", [billing])], declared: "config_error" as const },
  ])(
    "keeps only invoice and diagnostics for billing refusals (declared: $declared)",
    ({ rows, declared }) => {
      const actions = failedAttemptsNextActions(rows, rows, declared);
      expect(actions).toEqual([expect.stringMatching(INVOICE), "Open diagnostics"]);
      expect(actions.join(" ")).not.toMatch(/install|crashed|retry/i);
    },
  );

  it("puts the invoice first even after other failures and preserves their guidance", () => {
    const auth = row("a01", [seen("auth_failed")]);
    const limit = row("a02", [seen("rate_limited")]);
    const invoice = row("a03", [billing]);
    expect(failedAttemptsNextActions([auth], [auth])[0]).toMatch(/Re-authenticate/);
    for (const rows of [
      [auth, limit, invoice],
      [invoice, auth, limit],
    ]) {
      const actions = failedAttemptsNextActions(rows, rows);
      expect(actions[0]).toMatch(INVOICE);
      expect(actions.some((a) => /rate-limited/.test(a))).toBe(true);
      expect(actions.some((a) => /Re-authenticate/.test(a))).toBe(true);
      expect(actions.filter((a) => a === "Open diagnostics")).toHaveLength(1);
      expect(actions.join(" ")).not.toMatch(/retry/i);
    }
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
});
