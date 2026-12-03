import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REOPENING_UNKNOWN_COOLDOWN_ID, type QuotaSnapshot } from "@claudexor/schema";
import {
  credentialPoolExhausted,
  profileQuotaBlock,
  type PoolExhaustionCandidate,
} from "./credential-cooldown.js";

// Unit coverage of block expiry and pool diagnostics. Actual adapter starts
// after registered Cursor billing evidence are checked in CLI's
// codex-usage-refusal-recheck.integration.test.ts.
const NOW = new Date("2026-11-30T12:00:00.000Z");
const RECHECK = new Date(NOW.getTime() + 5 * 60_000).toISOString();
const FUTURE = "2099-01-01T00:00:00.000Z";

/** The daemon's recorded billing cooldown for cursor/account-a (synthetic). */
function billingSnapshot(subjectId: string): QuotaSnapshot {
  return {
    subject: {
      harness: "cursor",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: subjectId,
    },
    constraints: [
      {
        id: REOPENING_UNKNOWN_COOLDOWN_ID,
        label: "Billing block (unpaid invoice)",
        used_ratio: null,
        window_seconds: null,
        resets_at: null,
        cooldown_until: RECHECK,
      },
    ],
    source: "cursor_rate_limit",
    observed_at: NOW.toISOString(),
    freshness: "fresh",
  };
}

// Decide one minute into the bounded recheck interval: the block is still live.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW.getTime() + 60_000);
});
afterEach(() => vi.useRealTimers());

describe("Cursor billing refusal (#318): consumer effects", () => {
  it("the recorded block reads as a reopening-unknown cooldown, a recheck not a reset", () => {
    const block = profileQuotaBlock(
      [billingSnapshot("cursor/account-a")],
      "cursor",
      "cursor/account-a",
      "local_session",
    );
    expect(block).toEqual({
      blocked: true,
      constraint_id: REOPENING_UNKNOWN_COOLDOWN_ID,
      resets_at: null,
      reopening: "unknown",
      recheck_at: RECHECK,
      kind: "cooldown",
    });
    // Past the bounded recheck the block lifts on its own; no reset was promised.
    expect(
      profileQuotaBlock(
        [billingSnapshot("cursor/account-a")],
        "cursor",
        "cursor/account-a",
        "local_session",
        null,
        new Date(NOW.getTime() + 5 * 60_000 + 1),
      ),
    ).toBeNull();
  });

  it("one billing-blocked member leaves the whole pool undated and not a quota claim", () => {
    const candidates: PoolExhaustionCandidate[] = [
      {
        profile_id: "cursor/account-a",
        rejected: "cooldown",
        headroom: null,
        cooldown: { resets_at: null, reopening: "unknown" },
      },
      {
        profile_id: "cursor/account-b",
        rejected: "headroom_exceeded",
        headroom: { resets_at: FUTURE },
        cooldown: null,
      },
    ];
    const error = credentialPoolExhausted({
      harnessId: "cursor",
      profileId: null,
      reason: "vendor_limit_rejected",
      candidates,
      subjectLimit: null,
    }) as Error & { resetsAt: string | null; problem: { context: Record<string, unknown> } };
    // account-b's dated window does not date the pool while account-a's billing
    // block names no reopening: the pool promises no reset.
    expect(error.resetsAt).toBeNull();
    const causes = error.problem.context["poolCauses"] as string[];
    expect(causes).toContain("unavailable");
    expect(causes).toContain("quota");
    expect(error.message).not.toContain("earliest pool reset");
  });
});
