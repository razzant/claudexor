import { describe, expect, it } from "vitest";
import type { CreditAdmission, QuotaConstraint, QuotaSnapshot } from "@claudexor/schema";
import { BudgetLedger } from "./ledger.js";
import { rankHarnesses, type RouterCandidate, type RouteContext } from "./router.js";

const credit: CreditAdmission = {
  client: "fixture",
  harnessId: "codex",
  profileId: "s",
  payerId: "payer",
};
const native = {
  harnessId: "codex",
  available: true,
  model: "m1",
  credentialRoute: "vendor_native",
  credentialSubjectId: "s",
  authRoute: { route: "vendor_native", verification: "passed" },
} satisfies RouterCandidate;
const ordinary = {
  harnessId: "other",
  available: true,
  model: "m2",
  billingKnowledge: "subscription_entitlement",
} satisfies RouterCandidate;
function snapshot(now: number, override: Partial<QuotaConstraint> = {}): QuotaSnapshot {
  return {
    subject: {
      harness: "codex",
      credential_route: "vendor_native",
      subject_id: "s",
      plan_label: null,
    },
    source: "codex_app_server",
    freshness: "fresh",
    observed_at: new Date(now).toISOString(),
    constraints: [
      {
        id: "codex:primary",
        label: "Included",
        window_seconds: 3600,
        used_ratio: 1,
        resets_at: new Date(now + 600_000).toISOString(),
        cooldown_until: null,
        applies_to_request_kinds: ["text"],
        ...override,
      },
    ],
  };
}
const ids = (pool: RouterCandidate[], ctx: RouteContext) =>
  rankHarnesses(pool, ctx).map((r) => r.harnessId);

describe("budget router native account-credit eligibility", () => {
  it("a selected paid native primary may serve over a spent window without widening unrelated fallbacks", () => {
    const now = Date.now();
    const ledger = new BudgetLedger();
    const context = {
      intent: "explain",
      goal: "auto",
      qualityTiers: {},
      ledger,
      paidFallback: "when_unavailable",
      now,
    } satisfies RouteContext;
    ledger.observeQuotaSnapshot(snapshot(now));
    expect(ids([native, ordinary], context)).toEqual(["other"]);
    const paidNative = { ...native, accountCredit: credit };
    expect(ids([paidNative, ordinary], context)).toEqual(["other"]);
    expect(ids([paidNative, ordinary], { ...context, primaryHarness: "codex" })).toEqual(
      expect.arrayContaining(["codex", "other"]),
    );
    expect(
      ids([paidNative, ordinary], { ...context, primaryHarness: "codex", paidFallback: "never" }),
    ).toEqual(["other"]);
  });
  it("known independent model windows and live attempt refusals veto even the validated paid subject", () => {
    const now = Date.now();
    const ledger = new BudgetLedger();
    const context = {
      intent: "explain",
      goal: "auto",
      qualityTiers: {},
      ledger,
      paidFallback: "allowed_within_cap",
      now,
    } satisfies RouteContext;
    const paid = { ...native, accountCredit: credit };
    ledger.observeQuotaSnapshot(
      snapshot(now, { id: "codex:priority:primary", applies_to_models: ["m1"] }),
    );
    expect(ids([paid], context)).toEqual([]);
    ledger.observeQuotaSnapshot(snapshot(now));
    expect(ids([paid], context)).toEqual(["codex"]);
    ledger.observe({
      harness_id: "codex",
      credential_route: "vendor_native",
      subject_id: "s",
      ts: new Date(now).toISOString(),
      quality: "native",
      kind: "rate_limited",
      cooldown_until: new Date(now + 60_000).toISOString(),
    });
    expect(ids([paid], context)).toEqual([]);
  });
});
