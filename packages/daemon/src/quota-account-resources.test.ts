import { legacyCommandFixture } from "./store/test-support/legacy-command-fixture.js";
import { journalFoldPolicy } from "./journal-fold-policy.js";
import { AccountResets } from "./account-resets.js";
import { CommandStore } from "./store/test-support/fixtures/legacy/daemon/command-store.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DurableJournal } from "./store/test-support/fixtures/legacy/journal/index.js";
import {
  emptyResourceFacet,
  observedResourceFacet,
  type AccountResourceObservation,
  type QuotaSnapshot,
  type AccountTarget,
} from "@claudexor/schema";
import { QuotaRegistry } from "./quota-registry.js";
import { mergeResources, ageResources } from "./quota-resources.js";
import { sha256 } from "@claudexor/util";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)
const target = { harness: "codex", profile_id: "codex-default" };
const sibling = { harness: "codex", profile_id: "other" };
const at = new Date("2026-10-09T12:00:00Z");
function journal() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "quota-resource-test-")));
  const j = new DurableJournal({ rootDir: root, partition: "global" });
  cleanup.push(() => {
    j.close();
    rmSync(root, { recursive: true, force: true });
  });
  return j;
}
function snapshot(target: AccountTarget, time = at): QuotaSnapshot {
  return {
    subject: {
      harness: target.harness,
      subject_id: target.profile_id,
      credential_route: "vendor_native",
      plan_label: null,
    },
    source: "codex_app_server",
    observed_at: time.toISOString(),
    freshness: "fresh",
    constraints: [
      {
        id: "primary",
        label: "5h",
        used_ratio: 1,
        window_seconds: 18000,
        resets_at: "2026-10-09T18:00:00Z",
        cooldown_until: null,
      },
    ],
  };
}
const balance = {
  id: "credits",
  label: "Credits",
  amount: "0",
  unit: "credits",
  currency: null,
  decimal_places: null,
  has_balance: false,
  unlimited: false,
};

describe("API-key resource rows", () => {
  const keyTarget = { harness: "openrouter", profile_id: null };
  const row = (used: string) => ({
    id: "openrouter_key_limit",
    label: "Key limit",
    enabled: null,
    used,
    limit: "50",
    unit: "USD",
    currency: "USD",
    decimal_places: null,
    resets_at: null,
    reason: null,
    capped: true,
    remaining: "1",
    window: "month" as const,
  });
  const failed = (fingerprint: string, time: Date): AccountResourceObservation => ({
    target: keyTarget,
    credential_fingerprint: fingerprint,
    spending: {
      value: null,
      source: null,
      observed_at: null,
      freshness: "unknown",
      last_attempt_at: time.toISOString(),
      last_error: "timeout",
    },
  });
  it("keeps one key's figures through its own failed read but never under another key", () => {
    const read = mergeResources(undefined, {
      target: keyTarget,
      credential_fingerprint: "aaaaaaaaaaaaaaaa",
      spending: observedResourceFacet([row("49")], "openrouter_key", at),
    });
    const later = new Date(at.getTime() + 1000);
    const sameKey = mergeResources(read, failed("aaaaaaaaaaaaaaaa", later));
    expect(sameKey.spending).toMatchObject({
      value: [row("49")],
      freshness: "stale",
      last_error: "timeout",
    });
    const otherKey = mergeResources(read, failed("bbbbbbbbbbbbbbbb", later));
    expect(otherKey.credential_fingerprint).toBe("bbbbbbbbbbbbbbbb");
    expect(otherKey.spending).toMatchObject({
      value: null,
      freshness: "unknown",
      last_error: "timeout",
    });
  });
  it("journals a default-route row with its binding and replays it exactly", async () => {
    const j = journal();
    const observation = {
      target: keyTarget,
      credential_fingerprint: "aaaaaaaaaaaaaaaa",
      spending: observedResourceFacet([row("49")], "openrouter_key", at),
    };
    const registry = new QuotaRegistry(
      j,
      [
        {
          vendor: "openrouter",
          refresh: async () => ({ snapshots: [], resources: [observation] }),
        },
      ],
      () => at,
      () => [],
    );
    await registry.refreshResources(keyTarget);
    const written = registry.readResources();
    expect(written[0]).toMatchObject({
      target: keyTarget,
      credential_fingerprint: "aaaaaaaaaaaaaaaa",
    });
    expect(new QuotaRegistry(j, [], () => at).readResources()).toEqual(written);
    // No quota subject or absence is derived from an API-key route.
    expect(registry.read()).toMatchObject({ snapshots: [], absences: [] });
  });
});

describe("account resources inside quota owner", () => {
  it.each(["payer_unconfirmed", "not_reported_for_confirmed_payer"])(
    "does not carry named Codex financial values through a %s result",
    (reason) => {
      const source = "codex_app_server";
      const start = mergeResources(undefined, {
        target,
        balances: observedResourceFacet([balance], source, at),
        spending: observedResourceFacet([], source, at),
        resets: observedResourceFacet([], source, at),
      });
      const nextTime = new Date(at.getTime() + 1000).toISOString();
      const missing = {
        ...emptyResourceFacet(),
        source,
        last_attempt_at: nextTime,
        last_error: reason,
      };
      const incoming = { target, balances: missing, spending: missing, resets: missing };
      const result = mergeResources(start, incoming);
      expect(result).toMatchObject({ balances: missing, spending: missing, resets: missing });
      const failed = mergeResources(start, {
        target,
        balances: { ...missing, last_error: "refresh_failed" },
      });
      expect(failed.balances).toMatchObject({
        value: [balance],
        freshness: "stale",
        observed_at: at.toISOString(),
      });
      expect(
        mergeResources(failed, {
          ...incoming,
          balances: { ...missing, last_attempt_at: at.toISOString() },
        }).balances,
      ).toEqual(failed.balances);
    },
  );

  it("ages facets independently and retains last-known balance after a 403 or sparse read", () => {
    const original = mergeResources(undefined, {
      target,
      balances: observedResourceFacet([balance], "claude_prepaid", at),
    });
    const later = new Date(at.getTime() + 600_000);
    const next = mergeResources(original, {
      target,
      spending: observedResourceFacet([], "claude_oauth_usage", later),
    });
    expect(ageResources(next, later.getTime())).toMatchObject({
      balances: { freshness: "stale", value: [{ amount: "0" }], observed_at: at.toISOString() },
      spending: { freshness: "fresh" },
    });
    const failed = mergeResources(next, {
      target,
      balances: {
        value: null,
        source: "claude_prepaid",
        observed_at: null,
        freshness: "unknown",
        last_attempt_at: later.toISOString(),
        last_error: "balance_read_unavailable",
      },
    });
    expect(failed.balances).toMatchObject({
      value: [{ amount: "0" }],
      freshness: "stale",
      observed_at: at.toISOString(),
      last_error: "balance_read_unavailable",
    });
    const nonzero = mergeResources(undefined, {
      target,
      balances: observedResourceFacet([{ ...balance, amount: "25.5000" }], "claude_prepaid", at),
    });
    expect(
      mergeResources(nonzero, {
        target,
        balances: {
          value: null,
          source: "claude_prepaid",
          observed_at: null,
          freshness: "unknown",
          last_attempt_at: later.toISOString(),
          last_error: "balance_read_unavailable",
        },
      }).balances.value?.[0]?.amount,
    ).toBe("25.5000");
    expect(mergeResources(undefined, { target }).balances.value).toBeNull();
  });

  it("serializes disjoint exact targets and preserves other-account snapshots and absence claims", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const seen: string[] = [];
    const registry = new QuotaRegistry(
      journal(),
      [
        {
          vendor: "codex",
          refresh: async (cycle) => {
            const id = cycle!.target!.profile_id!;
            seen.push(id);
            if (id === target.profile_id) {
              await held;
              seen.push("target finished");
            }
            return {
              snapshots: id === target.profile_id ? [snapshot(target)] : [],
              absences:
                id === sibling.profile_id
                  ? [
                      {
                        subject: snapshot(sibling).subject,
                        reason: "not_logged_in" as const,
                        detail: null,
                        observed_at: at.toISOString(),
                      },
                    ]
                  : [],
            };
          },
        },
      ],
      () => at,
      () => [snapshot(target).subject, snapshot(sibling).subject],
    );
    const a = registry.refresh(target);
    const b = registry.refresh(sibling);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const whileHeld = seen.slice();
    release();
    await Promise.all([a, b]);
    expect(whileHeld).toEqual([target.profile_id]);
    expect(seen).toEqual([target.profile_id, "target finished", sibling.profile_id]);
    expect(registry.read().snapshots.map((s) => s.subject.subject_id)).toEqual([target.profile_id]);
    expect(registry.read().absences).toContainEqual(
      expect.objectContaining({
        reason: "not_logged_in",
        subject: expect.objectContaining({ subject_id: sibling.profile_id }),
      }),
    );
  });

  it("old poll completing after reset cannot make historical quota fresh when the new read fails, including replay", async () => {
    const j = journal();
    let now = at;
    let calls = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const registry = new QuotaRegistry(
      j,
      [
        {
          vendor: "codex",
          refresh: async () => {
            calls++;
            if (calls === 1) {
              await held;
              return {
                snapshots: [snapshot(target, now), snapshot(sibling)],
                resources: [
                  { target, balances: observedResourceFacet([balance], "codex_app_server", at) },
                ],
              };
            }
            throw new Error("post-reset offline");
          },
        },
      ],
      () => now,
    );
    const before = registry.refresh();
    now = new Date(at.getTime() + 1000);
    registry.invalidateAccountResources(target);
    const after = registry.refreshResources(target, true, true);
    now = new Date(at.getTime() + 2000);
    release();
    await before;
    await expect(after).rejects.toThrow("post-reset offline");
    expect(calls).toBe(2);
    for (const view of [registry, new QuotaRegistry(j, [], () => now)]) {
      expect(
        view.read().snapshots.find((s) => s.subject.subject_id === target.profile_id)?.freshness,
      ).toBe("stale");
      expect(
        view.read().snapshots.find((s) => s.subject.subject_id === sibling.profile_id)?.freshness,
      ).toBe("fresh");
      expect(view.readResources()[0]?.balances).toMatchObject({
        freshness: "stale",
        value: [{ amount: "0" }],
      });
    }
  });

  it.each([
    ["in the reset's own millisecond", 0],
    ["a second before the reset", 1000],
  ])(
    "calls quota read %s stale on display and unknown to routing, including replay",
    (_when, ms) => {
      const j = journal();
      let now = at;
      const registry = new QuotaRegistry(j, [], () => now);
      registry.upsert(snapshot(target));
      registry.upsert(snapshot(sibling));
      now = new Date(at.getTime() + ms);
      registry.invalidateAccountResources(target);
      const freshness = (snapshots: readonly QuotaSnapshot[]) =>
        Object.fromEntries(snapshots.map((s) => [s.subject.subject_id, s.freshness]));
      for (const view of [registry, new QuotaRegistry(j, [], () => now)]) {
        expect(freshness(view.read().snapshots)).toEqual({
          "codex-default": "stale",
          other: "fresh",
        });
        // A stale poll may still date a started week (INV-135); this one may not.
        const admission = view.readAdmission().snapshots;
        expect(freshness(admission)).toEqual({ "codex-default": "unknown", other: "fresh" });
        // What it saw spent keeps blocking the account until its own reset.
        expect(admission.find((s) => s.subject.subject_id === target.profile_id)).toMatchObject({
          constraints: snapshot(target).constraints,
        });
      }
    },
  );

  it("lets the Codex poll that denied ordinary usage date no week for it, and nothing else", async () => {
    let now = at;
    const poll = snapshot(target);
    poll.constraints[0]!.used_ratio = 0.9;
    const payerId = "a".repeat(64);
    const registry = new QuotaRegistry(
      journal(),
      [
        async () => ({
          snapshots: [poll],
          codexCreditPayers: [
            {
              profileId: target.profile_id,
              payerId,
              observedAt: poll.observed_at,
              ordinaryUsageAllowed: false,
            },
          ],
        }),
      ],
      () => now,
      undefined,
      undefined,
      { currentPayer: () => payerId },
    );
    await registry.refresh();
    // While the denial blocks, the row carries that fact alone and stays a plain reading besides.
    const [denied] = registry.readAdmission().snapshots;
    expect(denied).toMatchObject({ freshness: "fresh", includedUsageDenied: true });
    expect(denied).not.toHaveProperty("datesNoWeek");
    now = new Date(at.getTime() + 300_001);
    // The denial no longer blocks. The poll has only aged, like any other: the order alone
    // reads that it still dates no week for ordinary usage (INV-135).
    const [lapsed] = registry.readAdmission().snapshots;
    expect(lapsed).toMatchObject({ freshness: "stale", datesNoWeek: "ordinary_usage" });
    expect(lapsed).not.toHaveProperty("includedUsageDenied");
    const [shown] = registry.read().snapshots;
    expect(shown!.freshness).toBe("stale");
    expect(shown).not.toHaveProperty("datesNoWeek");
  });

  it("preserves fresh admission evidence after a confirmed no-effect reset and a failed source read", async () => {
    const j = journal();
    const registry = new QuotaRegistry(
      j,
      [
        async () => {
          throw new Error("offline");
        },
      ],
      () => at,
    );
    registry.upsert(snapshot(target));
    const store = new CommandStore(j);
    const operations = new AccountResets({
      commands: () => legacyCommandFixture({ current: () => store }).forRequest!({}),
      resolve: async () => ({
        harness: "codex",
        locator: "/fixture",
        fingerprint: "one",
        program: "rate_limit_reset_credit",
        grant_id: null,
        native_request_id: "one",
      }),
      verify: async () => {},
      consume: async () => ({ outcome: "no_credit", detail: null }),
      invalidate: (target) => registry.invalidateAccountResources(target),
      refresh: (target, effect) => registry.refreshResources(target, true, effect),
      read: () => ({ ...registry.read(), resources: registry.readResources() }),
      now: () => at,
    });
    const receipt = await operations.create({
      request: { target, offer_id: "codex_granted" },
      idempotencyKey: "one",
      clientId: "fixture",
    });
    expect(receipt.outcome).toBe("no_credit");
    expect(receipt.readback.state).toBe("failed");
    for (const response of [registry.read(), registry.readAdmission()]) {
      expect(response.snapshots[0]).toMatchObject({
        subject: snapshot(target).subject,
        freshness: "fresh",
        constraints: [{ used_ratio: 1 }],
      });
    }
  });

  it("accepts a successful post-reset read at the same millisecond, including journal replay", async () => {
    const j = journal();
    const registry = new QuotaRegistry(
      j,
      [
        async () => ({
          snapshots: [snapshot(target)],
          resources: [
            { target, balances: observedResourceFacet([balance], "codex_app_server", at) },
          ],
        }),
      ],
      () => at,
    );
    registry.upsert(snapshot(target));
    registry.invalidateAccountResources(target);
    expect(registry.read().snapshots[0]?.freshness).toBe("stale");
    await registry.refreshResources(target, true, true);
    for (const view of [registry, new QuotaRegistry(j, [], () => at)]) {
      expect(view.read().snapshots[0]?.freshness).toBe("fresh");
      expect(view.readResources()[0]?.balances.freshness).toBe("fresh");
    }
  });

  it("drains a failed old poll before making the reset readback attempt", async () => {
    const j = journal();
    const events: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const registry = new QuotaRegistry(
      j,
      [
        async () => {
          if (events.length === 0) {
            events.push("poll");
            await held;
            events.push("poll failed");
            throw new Error("old poll failed");
          }
          events.push("readback");
          return { snapshots: [snapshot(target)] };
        },
      ],
      () => at,
    );
    const before = registry.refresh().catch((error: unknown) => error);
    const after = registry.refreshResources(target, true, true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const whileHeld = events.slice();
    release();
    const [failure, result] = await Promise.all([before, after]);
    expect(whileHeld).toEqual(["poll"]);
    expect(events).toEqual(["poll", "poll failed", "readback"]);
    expect(failure).toMatchObject({
      code: "quota_refresh_unavailable",
      status: 503,
      message: expect.stringContaining("old poll failed"),
    });
    expect(result.snapshots[0]?.freshness).toBe("fresh");
  });
  it("folded journal retains independent facets and the reset cutoff", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "resource-fold-test-")));
    const original = new DurableJournal({ rootDir: root, partition: "global" });
    let reopened: DurableJournal | undefined;
    cleanup.push(() => {
      original.close();
      reopened?.close();
      rmSync(root, { recursive: true, force: true });
    });
    let iteration = 0;
    let now = at;
    const registry = new QuotaRegistry(
      original,
      [
        async () => ({
          snapshots: [snapshot(target)],
          resources: [
            iteration++ === 0
              ? { target, balances: observedResourceFacet([balance], "codex_app_server", at) }
              : { target, spending: observedResourceFacet([], "codex_app_server", now) },
          ],
        }),
      ],
      () => now,
    );
    await registry.refresh();
    now = new Date(at.getTime() + 1000);
    await registry.refresh();
    registry.invalidateAccountResources(target);
    const expected = registry.readResources();
    original.close();
    reopened = new DurableJournal({ rootDir: root, partition: "global", fold: journalFoldPolicy });
    expect(new QuotaRegistry(reopened, [], () => now).readResources()).toEqual(expected);
    expect(expected[0]?.balances).toMatchObject({
      value: [{ amount: "0" }],
      freshness: "stale",
      observed_at: at.toISOString(),
    });
    expect(expected[0]?.spending.value).toEqual([]);
  });
  it("captures resources at the quota epoch and uses the identical rows for its cursor marker", async () => {
    const j = journal();
    const registry = new QuotaRegistry(
      j,
      [
        async () => ({
          snapshots: [snapshot(target)],
          resources: [
            { target, balances: observedResourceFacet([balance], "codex_app_server", at) },
          ],
        }),
      ],
      () =>
        new Date(
          at.getTime() + (j.records(0, ["quota.projection.updated"]).length ? 300000 : 299999),
        ),
    );
    const result = await registry.refreshWithCursor();
    expect(result.response.snapshots[0]?.freshness).toBe("fresh");
    expect(result.resources[0]?.balances.freshness).toBe("fresh");
    expect(result.resources[0]?.balances.value?.[0]?.amount).toBe("0");
    expect(j.records().find((r) => r.type === "quota.resources.observed")?.payload).toMatchObject({
      version: 1,
    });
    expect(
      j.records().find((r) => r.type === "quota.snapshot.upserted")?.payload,
    ).not.toHaveProperty("resources");
    const marker = j
      .records<{ projection_signature: string }>()
      .findLast((record) => record.type === "quota.projection.updated")!;
    const { snapshots, absences } = result.response;
    expect(marker.payload.projection_signature).toBe(
      sha256(JSON.stringify({ snapshots, absences, resources: result.resources })),
    );
    expect(j.cursorFor(marker)).toBe(result.quotaEventCursor);
    expect(registry.readResources()[0]?.balances.freshness).toBe("stale");
    expect(new QuotaRegistry(j, [], () => at).readResources()[0]?.balances.value).toEqual([
      balance,
    ]);
    registry.removeSubject(target.harness, target.profile_id);
    expect(new QuotaRegistry(j, [], () => at).readResources()).toEqual([]);
  });
});
