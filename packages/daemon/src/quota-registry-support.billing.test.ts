import { describe, expect, it } from "vitest";
import {
  REOPENING_UNKNOWN_COOLDOWN_ID,
  type HarnessEvent,
  type QuotaSnapshot,
} from "@claudexor/schema";
import {
  reactiveCooldownSnapshot,
  withoutSupersededQuotaConstraints,
} from "./quota-registry-support.js";

/**
 * Cursor billing refusal (#318), recording side. A confirmed billing event
 * (the classifier's typed output) becomes a reopening-unknown cooldown whose
 * readiness label names a prior invoice refusal on the profile (not a debt of
 * whoever is signed in now), whose `cooldown_until` is the engine's bounded
 * recheck — never a payment or reset date — and which no quota read retires
 * (cursor exposes no authenticated quota refresher). Synthetic fixtures only.
 */
const NOW = new Date("2026-11-30T12:00:00.000Z");
const RECHECK = new Date(NOW.getTime() + 5 * 60_000).toISOString();

function billingEvent(): HarnessEvent {
  return {
    type: "error",
    session_id: "ses-inv",
    ts: NOW.toISOString(),
    error: "ActionRequiredError: You have an unpaid invoice (team account).",
    credential_profile_id: "cursor/account-a",
    credential_route: "vendor_native",
    rate_limit: { resets_at: null, retry_delay_ms: null, reopening: "unknown" },
    status: { kind: "api_retry", error_category: "billing_error" },
    payload: { cursor_billing_refusal: true },
  } as HarnessEvent;
}

function snapshotOf(event: HarnessEvent, harness = "cursor"): QuotaSnapshot {
  return reactiveCooldownSnapshot(
    {
      harness,
      credentialRoute: "vendor_native",
      event,
      source: harness === "cursor" ? "cursor_rate_limit" : "codex_rollout",
      current: [],
    },
    NOW,
  );
}

describe("reactiveCooldownSnapshot: Cursor billing refusal (#318)", () => {
  it("labels a profile recheck after a prior invoice refusal, with a bounded recheck and no invented reset", () => {
    const snap = snapshotOf(billingEvent());
    expect(snap.subject).toMatchObject({
      harness: "cursor",
      credential_route: "vendor_native",
      subject_id: "cursor/account-a",
    });
    expect(snap.source).toBe("cursor_rate_limit");
    const constraint = snap.constraints.find((c) => c.id === REOPENING_UNKNOWN_COOLDOWN_ID);
    expect(constraint).toBeDefined();
    expect(constraint?.label).toBe("Profile recheck (prior Cursor invoice refusal)");
    expect(constraint?.resets_at).toBeNull(); // no vendor reset or debit invented
    expect(constraint?.used_ratio).toBeNull();
    expect(constraint?.applies_to_models).toBeUndefined(); // account-wide
    // The bounded engine recheck (now + 5 min), NOT a payment/reset date.
    expect(constraint?.cooldown_until).toBe(RECHECK);
  });

  it("an ordinary cursor usage-limit cooldown keeps the generic label", () => {
    const limit = {
      ...billingEvent(),
      rate_limit: {
        resets_at: null,
        retry_delay_ms: null,
        applies_to_models: ["gemini-3.7-flash-high"],
      },
      status: { kind: "api_retry", error_category: "rate_limit" },
      payload: { cursor_vendor_limit: true },
    } as HarnessEvent;
    const constraint = snapshotOf(limit).constraints[0];
    expect(constraint.label).toBe("Cooldown");
    expect(constraint.id).not.toBe(REOPENING_UNKNOWN_COOLDOWN_ID);
  });

  it("an unrelated provider's reopening-unknown refusal keeps the generic label", () => {
    // Same reopening-unknown shape, but no Cursor billing flag: the additive
    // label change must not touch any other provider.
    const codex = {
      ...billingEvent(),
      credential_profile_id: "codex/account-a",
      payload: {},
    } as HarnessEvent;
    const constraint = snapshotOf(codex, "codex").constraints.find(
      (c) => c.id === REOPENING_UNKNOWN_COOLDOWN_ID,
    );
    expect(constraint?.label).toBe("Cooldown");
  });

  it("no quota read retires the billing block; only its bounded recheck ends it", () => {
    const existing = snapshotOf(billingEvent());
    // cursor has no authenticated quota refresher (cursor_rate_limit is
    // vendorAuthenticated:false), so a later observation cannot supersede the
    // refusal: the block survives until its own cooldown_until.
    const laterRead: QuotaSnapshot = {
      subject: existing.subject,
      constraints: [],
      source: "cursor_rate_limit",
      observed_at: new Date(NOW.getTime() + 60_000).toISOString(),
      freshness: "fresh",
    };
    const kept = withoutSupersededQuotaConstraints(
      existing,
      laterRead,
      new Date(NOW.getTime() + 60_000),
    );
    const constraint = kept.constraints.find((c) => c.id === REOPENING_UNKNOWN_COOLDOWN_ID);
    expect(constraint).toBeDefined();
    expect(constraint?.label).toBe("Profile recheck (prior Cursor invoice refusal)");
    expect(constraint?.cooldown_until).toBe(RECHECK);
  });
});
