import { describe, expect, it } from "vitest";
import { REOPENING_UNKNOWN_COOLDOWN_ID, quotaSnapshotAvailability } from "@claudexor/schema";
import type { QuotaConstraint, QuotaSnapshot } from "@claudexor/schema";
import { withoutSupersededQuotaConstraints } from "./quota-registry-support.js";

const now = new Date("2026-10-04T12:00:00Z");
const reset = "2026-10-11T12:00:00Z";
const oldTime = "2026-10-04T11:59:00Z";
const window = (id: string, extra: Partial<QuotaConstraint> = {}): QuotaConstraint => ({
  id,
  label: id,
  used_ratio: 0.2,
  window_seconds: 300 * 60,
  resets_at: reset,
  cooldown_until: null,
  ...extra,
});
const cooldown = window("cooldown", { used_ratio: null, cooldown_until: reset });
const snapshot = (extra: Partial<QuotaSnapshot> = {}): QuotaSnapshot => ({
  subject: {
    harness: "codex",
    credential_route: "vendor_native",
    subject_id: "work",
    plan_label: "pro",
  },
  source: "codex_rollout",
  observed_at: oldTime,
  freshness: "fresh",
  constraints: [cooldown],
  ...extra,
});
const primary = (extra: Partial<QuotaSnapshot> = {}): QuotaSnapshot =>
  snapshot({
    source: "codex_app_server",
    observed_at: now.toISOString(),
    constraints: [window("codex:primary")],
    ...extra,
  });

describe("primary quota recovery", () => {
  it.each([
    { constraints: [window("codex:primary")] },
    { constraints: [] },
    { constraints: [window("codex:primary", { used_ratio: null })] },
  ])(
    "retires a generic refusal on a newer primary read and preserves both inputs (%j)",
    ({ constraints }) => {
      const old = snapshot();
      const current = primary({ constraints });
      const before = structuredClone({ old, current });
      const recovered = withoutSupersededQuotaConstraints(old, current, now);
      expect(recovered.constraints).toEqual([]);
      expect(recovered.observed_at).toBe(oldTime);
      expect({ old, current }).toEqual(before);
    },
  );

  it.each([
    { current: primary({ freshness: "unknown" }), refusedAt: oldTime },
    { current: primary({ freshness: "stale" }), refusedAt: oldTime },
    { current: primary({ observed_at: oldTime }), refusedAt: oldTime },
    { current: primary({ observed_at: "2026-10-04T11:58:00Z" }), refusedAt: oldTime },
    { current: primary({ observed_at: "2026-10-04T10:00:00Z" }), refusedAt: oldTime },
    { current: primary({ source: "codex_rollout" }), refusedAt: oldTime },
    { current: primary({ source: "claude_oauth_usage" }), refusedAt: oldTime },
    {
      current: primary({ constraints: [window("codex:primary", { resets_at: oldTime })] }),
      refusedAt: oldTime,
    },
    {
      current: primary({ observed_at: "2026-10-04T11:59:40Z" }),
      refusedAt: "2026-10-04T11:59:50Z",
    },
    // A newer empty read must age out even with no individual window to check.
    {
      current: primary({ observed_at: "2026-10-04T10:00:00Z", constraints: [] }),
      refusedAt: "2026-10-04T09:59:00Z",
    },
  ])("does not accept late, stale or non-primary evidence: %j", ({ current, refusedAt }) => {
    const old = snapshot({ observed_at: refusedAt });
    expect(withoutSupersededQuotaConstraints(old, current, now)).toBe(old);
  });

  it.each([
    { subject_id: "other" },
    { subject_id: null },
    { credential_route: "managed_api_key" as const },
    { harness: "claude" },
  ])("does not cross credential identity or route: %j", (subject) => {
    const old = snapshot();
    const current = primary({ subject: { ...old.subject, ...subject } });
    expect(withoutSupersededQuotaConstraints(old, current, now)).toBe(old);
    if ("harness" in subject) {
      const other = { ...current, source: "claude_oauth_usage" as const };
      expect(withoutSupersededQuotaConstraints(old, other, now)).toBe(old);
    }
  });

  it.each([
    window("codex:primary", { used_ratio: 1 }),
    window("throughput", { cooldown_until: reset }),
    window("model", { used_ratio: 1, applies_to_models: ["model-one"] }),
  ])("keeps the new known limit after retiring the older generic refusal: %j", (limit) => {
    const current = primary({ constraints: [limit] });
    const before = structuredClone(current.constraints);
    expect(withoutSupersededQuotaConstraints(snapshot(), current, now).constraints).toEqual([]);
    expect(current.constraints).toEqual(before);
    expect(
      quotaSnapshotAvailability(current, { now, model: limit.applies_to_models?.[0] }),
    ).toMatchObject({
      state: limit.cooldown_until ? "cooldown" : "exhausted",
      blocking_constraints: [limit.id],
      resets_at: reset,
    });
    if (limit.applies_to_models)
      expect(quotaSnapshotAvailability(current, { now, model: "other" }).state).toBe("available");
  });

  it("retires only the exact measured native window and preserves independent constraints", () => {
    const spent = window("primary", { used_ratio: 1 });
    const independent = window("throughput", { cooldown_until: reset });
    const scoped = window("cooldown:model-window", {
      applies_to_models: ["model-one"],
      cooldown_until: reset,
    });
    const old = snapshot({ constraints: [cooldown, spent, independent, scoped] });
    expect(withoutSupersededQuotaConstraints(old, primary(), now).constraints).toEqual([
      independent,
      scoped,
    ]);
  });

  it.each(["codex:primary", "default:primary", "primary"])(
    "recognizes the known native window spelling %s",
    (id) => {
      const old = snapshot({ constraints: [window("primary", { used_ratio: 1 })] });
      expect(
        withoutSupersededQuotaConstraints(old, primary({ constraints: [window(id)] }), now)
          .constraints,
      ).toEqual([]);
    },
  );

  it("does not conflate a review bucket with the native default or missing windows with recovery", () => {
    const old = snapshot({ constraints: [window("primary", { used_ratio: 1 })] });
    for (const constraints of [
      [],
      [window("review:primary")],
      [window("codex:primary", { used_ratio: null })],
    ]) {
      expect(withoutSupersededQuotaConstraints(old, primary({ constraints }), now)).toBe(old);
    }
  });

  it("requires the same model scope for a known cooldown, preserving every other scope", () => {
    const old = snapshot({
      constraints: [
        window("cooldown:known", { applies_to_models: ["a", "b"], cooldown_until: reset }),
      ],
    });
    const unrelated = primary({ constraints: [window("known", { applies_to_models: ["a"] })] });
    expect(withoutSupersededQuotaConstraints(old, unrelated, now)).toBe(old);
    const matching = primary({ constraints: [window("known", { applies_to_models: ["b", "a"] })] });
    expect(withoutSupersededQuotaConstraints(old, matching, now).constraints).toEqual([]);
  });

  describe("a usage refusal with no reopening time (#558) outlives every read (#318)", () => {
    // The engine's own bounded recheck: five minutes after the refusal.
    const recheck = "2026-10-04T12:04:00Z";
    const refusal = window(REOPENING_UNKNOWN_COOLDOWN_ID, {
      used_ratio: null,
      window_seconds: null,
      resets_at: null,
      cooldown_until: recheck,
      applies_to_request_kinds: ["text"],
    });
    const refused = (extra: Partial<QuotaSnapshot> = {}) =>
      snapshot({ constraints: [refusal], ...extra });
    const justBefore = new Date(Date.parse(recheck) - 1);

    it.each([
      { constraints: [window("codex:primary")] },
      { constraints: [window("codex:primary", { used_ratio: null })] },
      { constraints: [window("review:primary", { used_ratio: 0.1 })] },
      { constraints: [] },
    ])("a newer recognized read neither retires nor moves it: %j", ({ constraints }) => {
      const old = refused();
      const before = structuredClone(old);
      expect(withoutSupersededQuotaConstraints(old, primary({ constraints }), now)).toBe(old);
      expect(old).toEqual(before);
      expect(quotaSnapshotAvailability(old, { now: justBefore })).toMatchObject({
        state: "cooldown",
        resets_at: null,
        blocking_constraints: [REOPENING_UNKNOWN_COOLDOWN_ID],
      });
      // Its own recheck alone ends the block; the row may then try again.
      expect(quotaSnapshotAvailability(old, { now: new Date(recheck) }).state).toBe("available");
    });

    it("keeps a newer spent window's own date beside it", () => {
      const spent = window("codex:primary", { used_ratio: 1 });
      const current = primary({ constraints: [spent] });
      expect(withoutSupersededQuotaConstraints(refused(), current, now).constraints).toEqual([
        refusal,
      ]);
      expect(quotaSnapshotAvailability(current, { now })).toMatchObject({
        state: "exhausted",
        resets_at: reset,
      });
    });

    it("only a generic refusal beside it yields to the same read", () => {
      const old = snapshot({ constraints: [cooldown, refusal] });
      expect(
        withoutSupersededQuotaConstraints(old, primary({ constraints: [] }), now).constraints,
      ).toEqual([refusal]);
    });

    it("a model-scoped refusal is kept even by a measured read of its own scope", () => {
      const scoped = { ...refusal, applies_to_models: ["model-one"] };
      const old = refused({ constraints: [scoped] });
      const sameModel = { applies_to_models: ["model-one"] };
      const before = structuredClone(old);
      for (const limit of [
        window("reopening_unknown", sameModel),
        window("reopening_unknown", {
          ...sameModel,
          window_seconds: null,
          applies_to_request_kinds: ["text"],
        }),
      ]) {
        expect(withoutSupersededQuotaConstraints(old, primary({ constraints: [limit] }), now)).toBe(
          old,
        );
        expect(old).toEqual(before);
      }
    });
  });
});
