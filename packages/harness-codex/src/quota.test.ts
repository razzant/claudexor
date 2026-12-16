import { describe, expect, it } from "vitest";
import { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { codexAppServerEvents } from "./app-server-protocol.js";
import { decorateCodexEvent } from "./event-decoration.js";
import { parseCodexRateLimitsResponse } from "./quota.js";

// Synthetic numeric values; conformance.test.ts replays the recorded wire envelope.
const measured = {
  rateLimits: {
    limitId: "codex",
    planType: "plus",
    primary: { usedPercent: 17, windowDurationMins: 300, resetsAt: 1791151200 },
    secondary: { usedPercent: 43, windowDurationMins: 10080, resetsAt: 1791751200 },
  },
};
const parse = (params: unknown) =>
  codexAppServerEvents({ method: "account/rateLimits/updated", params }, "session-quota", {});

describe("Codex native quota notifications", () => {
  it("retains measured windows as incremental observations, independent of full-reader inventory", () => {
    const full = parseCodexRateLimitsResponse(measured, new Date(), "account-a")[0]!;
    const events = parse(measured)!;
    expect(events).toHaveLength(2);
    expect(full.constraints).toMatchObject([
      {
        id: "codex:primary",
        applies_to_request_kinds: ["text"],
        used_ratio: 0.17,
        window_seconds: 18000,
        resets_at: "2026-10-04T22:00:00.000Z",
      },
      {
        id: "codex:secondary",
        applies_to_request_kinds: ["text"],
        used_ratio: 0.43,
        window_seconds: 604800,
        resets_at: "2026-10-11T20:40:00.000Z",
      },
    ]);
    expect(events.flatMap((event) => event.quota!.constraints)).toEqual(full.constraints);
    expect(full.source).toBe("codex_app_server");
    for (const event of events) {
      expect(event.type).toBe("status");
      expect(event.quota?.source).toBe("codex_app_server_event");
      expect(event.quota?.constraints).toHaveLength(1);
      expect(event.quota?.plan_label).toBe("plus");
      expect(event.usage).toBeUndefined();
      expect(event.rate_limit).toBeUndefined();
      expect(HarnessEvent.safeParse(event).success).toBe(true);
    }
  });

  it("translates only explicit depletion in the ordinary text notification", () => {
    const credits = { hasCredits: false, unlimited: false, balance: "0.00" };
    const notification = (bucket: unknown) => parse({ rateLimits: bucket })!;
    expect(notification({ limitId: "codex", credits })).toEqual([
      expect.objectContaining({ type: "status", payload: { codex_credits_depleted: true } }),
    ]);
    const withWindow = (credits: unknown) => ({ ...measured.rateLimits, credits });
    const events = notification(withWindow(credits));
    expect(events.map((e) => e.payload?.["codex_credits_depleted"])).toEqual([true, undefined]);
    expect(events.map((e) => e.quota?.constraints[0]?.used_ratio)).toEqual([0.17, 0.43]);
    for (const bucket of [
      withWindow(null),
      withWindow({ ...credits, balance: undefined }),
      withWindow({ unlimited: false, balance: null }),
      withWindow({ ...credits, hasCredits: true }),
      withWindow({ ...credits, hasCredits: true, balance: null }),
      withWindow({ ...credits, unlimited: true }),
      withWindow({ ...credits, balance: "12.50" }),
      withWindow({ ...credits, balance: "" }),
      { ...withWindow(credits), limitId: "image_gen" },
      { ...withWindow(credits), limitId: "future_bucket" },
    ])
      expect(notification(bucket).some((e) => e.payload?.["codex_credits_depleted"])).toBe(false);
    expect(
      parse({ rateLimitsByLimitId: { codex: withWindow(credits) } })!.some(
        (e) => e.payload?.["codex_credits_depleted"],
      ),
    ).toBe(false);
  });

  it("invalidates an older credit proof from both explicit false flags without inventing an amount", () => {
    expect(
      parse({
        rateLimits: {
          limitId: "codex",
          credits: { hasCredits: false, unlimited: false, balance: null },
        },
      }),
    ).toEqual([
      {
        type: "status",
        session_id: "session-quota",
        ts: expect.any(String),
        payload: { codex_credits_depleted: true },
      },
    ]);
  });

  it("keeps an additional bucket's unproven model applicability diagnostic", () => {
    const events = parse({
      rateLimitsByLimitId: {
        codex: measured.rateLimits,
        future_model: {
          primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1791151200 },
        },
      },
    })!;
    expect(events.filter((event) => event.quota)).toHaveLength(2);
    expect(events[2]?.quota).toBeUndefined();
    expect(events[2]?.payload?.["native_quota"]).toMatchObject({
      window_id: "future_model:primary",
      used_ratio: 1,
      applicability: "unknown",
    });
    expect(events[2]?.rate_limit).toBeUndefined();
  });

  it("preserves null numbers and malformed resets without throwing into the run lifecycle", () => {
    const [event] = parse({
      rateLimits: {
        limitId: "codex",
        primary: {
          usedPercent: null,
          windowDurationMins: Infinity,
          resetsAt: 1e300,
        },
      },
    })!;
    expect(event?.quota?.constraints[0]).toMatchObject({
      used_ratio: null,
      window_seconds: null,
      resets_at: null,
    });
    expect(parse({ rateLimits: [] })).toEqual([]);
  });

  it("decorates direct observations with the selected profile even under stream-only evidence", () => {
    const spec = HarnessRunSpec.parse({
      session_id: "session-quota",
      intent: "implement",
      cwd: process.cwd(),
      prompt: "test",
      evidence_policy: "stream_only",
      credential_profile: {
        profile_id: "work",
        harness_id: "codex",
        display_name: "Work",
        credential_kind: "config_dir_login",
        isolation_locator: "/fixture/profile",
      },
    });
    const [event] = parse(measured)!;
    const decorated = decorateCodexEvent(event!, {
      spec,
      env: {},
      credentialRoute: "vendor_native",
      credentialSource: "native_session",
      tempCodexHome: null,
      model: null,
    });
    expect(decorated).toMatchObject({
      credential_profile_id: "work",
      credential_route: "vendor_native",
      quota: { subject_id: "work", source: "codex_app_server_event" },
    });
    expect(decorated.usage).toBeUndefined();
  });
});
