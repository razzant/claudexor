import { describe, expect, it, vi } from "vitest";
import { observeClaudeAccountResources } from "./claude-resource-source.js";
import { mergeResources } from "../../daemon/src/quota-resources.js";
import { QuotaRegistry } from "../../daemon/src/quota-registry.js";
import { emptyResourceFacet } from "@claudexor/schema";
import { parseClaudeOauthUsage } from "./claude-oauth-codec.js";
import { memoryEventLedger } from "./test-support/memory-event-ledger.js";

const before = new Date("2026-10-09T10:00:00Z");
const after = new Date("2026-10-09T11:00:00Z");
const grant = { eligible: true, grants: [{ id: "grant", resets_left: 2, usable_now: true }] };
const refill = { eligible: true, arm: "reset", available: true };
const target = { harness: "claude", profile_id: "fixture" };
async function observe(
  usage: unknown,
  options: { foreground?: boolean; refill?: unknown; reject?: boolean; at?: Date } = {},
) {
  const fetchRefill = vi.fn(async () => {
    if (options.reject) throw new Error("fixture offline");
    return options.refill;
  });
  const observation = await observeClaudeAccountResources({
    usage,
    profileId: target.profile_id,
    configDir: "/fixture",
    accessToken: "fixture-only",
    requestStartedAt: options.at ?? after,
    deps: { fetchUsage: async () => usage, fetchRefill },
    cycle: { foreground: options.foreground ?? false, target },
    now: () => options.at ?? after,
    onRateLimited: vi.fn(),
    readNativeVersion: async () => null,
  });
  return { observation, fetchRefill };
}
async function initial() {
  return mergeResources(
    undefined,
    (
      await observe(
        { cedar_ember: grant },
        {
          foreground: true,
          refill: { juniper_tide: refill },
          at: before,
        },
      )
    ).observation,
  );
}

describe("Claude reset program read authority", () => {
  it("dates a granted weekly right before a limit without changing redemption", async () => {
    const expires = "2026-10-10T10:00:00.000Z";
    const weekly = {
      id: "scheduled",
      resets_left: 1,
      resets_total: 1,
      paused: false,
      usable_now: false,
      starts_at: before.toISOString(),
      ends_at: expires,
      clears: ["five_hour", "seven_day"],
    };
    const program = {
      eligible: true,
      exhausted: false,
      ineligible_reason: null,
      cooldown_until: null,
      next_grant_id: weekly.id,
      grants: [weekly],
    };
    let cedar: unknown = program;
    const journal = memoryEventLedger(after.toISOString());
    const registry = new QuotaRegistry(
      journal,
      [
        async () => {
          const usage = {
            five_hour: { utilization: 12, resets_at: "2026-10-09T15:30:00Z" },
            seven_day: { utilization: 62, resets_at: "2026-10-12T11:00:00Z" },
            cedar_ember: cedar,
          };
          const { observation } = await observe(usage);
          return {
            snapshots: [parseClaudeOauthUsage(usage, target.profile_id, "max", after)!],
            resources: [observation],
          };
        },
      ],
      () => after,
    );
    const read = async () => (await registry.refreshWithCursor()).admission.accountFacts?.[0];
    const expected = {
      harness_id: "claude",
      profile_id: target.profile_id,
      bonus_expires_at: expires,
    };
    expect(await read()).toEqual(expected);
    const [row] = registry.readResources();
    expect(row).not.toHaveProperty("claude_active_grants");
    expect(row!.resets.value?.[0]).toMatchObject({
      usable_now: false,
      grants: [{ usable_now: false }],
    });
    expect(new QuotaRegistry(journal, [], () => after).readAccountPolicyFacts()).toEqual([
      expected,
    ]);
    cedar = { ...program, grants: [{ ...weekly, usable_now: undefined }] };
    expect(await read()).toEqual(expected);
    expect(registry.readResources()[0]?.resets.value?.[0]?.usable_now).toBeNull();
    for (const change of [
      { eligible: false },
      { eligible: null },
      { exhausted: true },
      { cooldown_until: expires },
      { ineligible_reason: "surface" },
      { next_grant_id: "different" },
      { grants: [{ ...weekly, paused: true }] },
      { grants: [{ ...weekly, resets_left: 0 }] },
      { grants: [{ ...weekly, starts_at: "2026-10-09T19:00:00Z" }] },
      { grants: [{ ...weekly, starts_at: "invalid" }] },
      { grants: [{ ...weekly, clears: ["five_hour"] }] },
    ]) {
      cedar = { ...program, ...change };
      expect(await read(), JSON.stringify(change)).toBeUndefined();
    }
  });

  it("keeps a fresh weekly grant even when the foreground 5h refill is stale", async () => {
    let now = before;
    const journal = memoryEventLedger(before.toISOString());
    const clock = () => now;
    const end = (ms: number) => new Date(after.getTime() + ms).toISOString();
    const active = { id: "one", resets_left: 1, usable_now: true, clears: ["seven_day"] };
    const grants = [
      { ...active, id: "paused", paused: true, ends_at: end(1) },
      { ...active, id: "spent", resets_left: 0, ends_at: end(2) },
      { ...active, id: "session", clears: ["five_hour"], ends_at: end(3) },
      { ...active, id: "later", starts_at: end(1_000), ends_at: end(2_000) },
      { ...active, id: "expired", ends_at: end(0) },
      { ...active, id: "last", ends_at: end(600_000) },
      { ...active, ends_at: end(60_000) },
    ];
    const subject = {
      harness: "claude",
      subject_id: target.profile_id,
      credential_route: "vendor_native" as const,
      plan_label: null,
    };
    const registry = new QuotaRegistry(
      journal,
      [
        {
          vendor: "claude",
          refresh: async (cycle) => {
            const usage = {
              seven_day: { utilization: 70 },
              extra_usage: { is_enabled: true },
              cedar_ember: { eligible: true, grants: cycle?.foreground ? [] : grants },
            };
            const { observation } = await observe(usage, {
              at: now,
              foreground: cycle?.foreground,
              refill: { juniper_tide: refill },
            });
            return {
              snapshots: [parseClaudeOauthUsage(usage, target.profile_id, null, now)!],
              resources: [observation],
            };
          },
        },
      ],
      clock,
      () => [subject],
    );
    await registry.refresh();
    now = after;
    expect(await registry.pollStale()).toBe(true);
    expect(registry.readResources()[0]?.resets).toMatchObject({
      freshness: "stale",
      observed_at: before.toISOString(),
      value: [{ id: "claude_granted" }, { id: "claude_session_refill" }],
    });
    const replay = new QuotaRegistry(journal, [], clock);
    for (const owner of [registry, replay]) {
      expect(owner.readAdmission().accountFacts).toEqual([
        {
          harness_id: "claude",
          profile_id: target.profile_id,
          extra_usage_enabled: true,
          bonus_expires_at: end(60_000),
        },
      ]);
      expect(owner.readAccountPolicyFacts(after.getTime() + 60_000)[0]?.bonus_expires_at).toBe(
        end(600_000),
      );
      expect(owner.readAccountPolicyFacts(after.getTime() + 300_000)[0]).toEqual({
        harness_id: "claude",
        profile_id: target.profile_id,
        extra_usage_enabled: true,
      });
    }
    registry.noteCredentialChange(undefined, { harnessId: "claude", profileId: target.profile_id });
    expect(new QuotaRegistry(journal, [], clock).readAccountPolicyFacts()).toEqual([]);
  });

  it("recovers only the legacy Claude spending switch and respects later login and removal", async () => {
    const { observation } = await observe({ extra_usage: { is_enabled: true } });
    const row = mergeResources(undefined, observation);
    let journal = memoryEventLedger(after.toISOString());
    const save = (spending = row.spending) =>
      journal.append("quota.resources.observed", { version: 1, observation: { ...row, spending } });
    const reopen = () => new QuotaRegistry(journal, [], () => after);
    const facts = () => reopen().readAccountPolicyFacts();
    for (const spending of [
      { ...row.spending, source: "claude_prepaid" },
      { ...row.spending, freshness: "unknown" as const },
      { ...row.spending, observed_at: null },
      { ...row.spending, last_error: "auth_revoked" },
    ]) {
      save(spending);
      expect(facts()).toEqual([]);
    }
    const expected = [
      { harness_id: "claude", profile_id: target.profile_id, extra_usage_enabled: true },
    ];
    save({ ...row.spending, freshness: "stale", last_error: "refresh_failed" });
    expect(facts()).toEqual(expected);
    save();
    expect(facts()).toEqual(expected);
    expect(journal.records(0, ["quota.policy.poll"])).toEqual([]);
    const job = { harness: "claude", execution: { permitIssuedAt: after.toISOString() } };
    journal.append("setup.job.saved", { job: { ...job, profileId: "other" } });
    expect(facts()).toEqual(expected);
    journal.append("setup.job.saved", { job: { ...job, profileId: target.profile_id } });
    expect(facts()).toEqual([]);
    journal = memoryEventLedger(after.toISOString());
    save();
    journal.append("quota.poll.undated", {
      version: 1,
      target,
      scope: "any_request",
      observed_at: after.toISOString(),
    });
    expect(facts()).toEqual([]);
    journal = memoryEventLedger(after.toISOString());
    save();
    journal.append("quota.subject.removed", {
      harness: "claude",
      subject_id: target.profile_id,
      preserve_resources: true,
    });
    expect(facts()).toEqual([]);
    journal = memoryEventLedger(after.toISOString());
    save();
    const live = reopen();
    // Only the live observer can resolve an unnamed login to the other store.
    journal.append("setup.job.saved", { job: { ...job, profileId: null } });
    expect(facts()).toEqual([]);
    live.noteCredentialChange(undefined, { harnessId: "claude", profileId: "other" });
    expect(facts()).toEqual(expected);
    reopen().noteCredentialChange(undefined, { harnessId: "claude", profileId: target.profile_id });
    expect(facts()).toEqual([]);
  });

  it("retains a known extra-usage switch on failure and clears it on explicit null", async () => {
    const journal = memoryEventLedger(after.toISOString());
    let row = (await observe({ extra_usage: { is_enabled: true } })).observation;
    const registry = new QuotaRegistry(
      journal,
      [async () => ({ snapshots: [], resources: [row] })],
      () => after,
    );
    const read = async () => {
      const { admission } = await registry.refreshWithCursor();
      const replay = new QuotaRegistry(journal, [], () => after);
      expect(replay.readAccountPolicyFacts()).toEqual(admission.accountFacts ?? []);
      return admission.accountFacts?.[0]?.extra_usage_enabled;
    };
    expect(await read()).toBe(true);
    row = {
      target,
      spending: {
        ...emptyResourceFacet(),
        last_error: "offline",
        last_attempt_at: after.toISOString(),
      },
    };
    expect(await read()).toBe(true);
    for (const body of [
      {},
      { extra_usage: "invalid" },
      { extra_usage: {} },
      { extra_usage: { is_enabled: "true" } },
      { extra_usage: { used_credits: 20 } },
    ]) {
      row = (await observe(body)).observation;
      expect(await read()).toBe(true);
    }
    row = (await observe({ extra_usage: null })).observation;
    expect(await read()).toBeUndefined();
    expect(registry.readResources()[0]?.spending.value).toEqual([]);
    row = (await observe({ extra_usage: { used_credits: 20 } })).observation;
    expect(await read()).toBeUndefined();
    row = (await observe({ extra_usage: { is_enabled: false } })).observation;
    expect(await read()).toBe(false);
  });

  it("background null removes the resolved grant but retains the unread refill without a failed-check label", async () => {
    const { observation, fetchRefill } = await observe({ cedar_ember: null, juniper_tide: null });
    expect(fetchRefill).not.toHaveBeenCalled();
    expect(observation).toMatchObject({
      resets_resolved_ids: ["claude_granted"],
      resets: { value: [], freshness: "fresh" },
    });
    expect(mergeResources(await initial(), observation).resets).toMatchObject({
      value: [{ id: "claude_session_refill" }],
      observed_at: before.toISOString(),
      last_attempt_at: after.toISOString(),
      freshness: "stale",
      last_error: null,
    });
  });

  it("never takes the refill program from the ordinary usage body", async () => {
    const { observation } = await observe({ cedar_ember: grant, juniper_tide: refill });
    expect(observation.resets?.value?.map((offer) => offer.id)).toEqual(["claude_granted"]);
    expect(observation).toMatchObject({ resets_resolved_ids: ["claude_granted"] });
  });

  it("authoritative foreground null drops a refill even when usage still reports it", async () => {
    const { observation, fetchRefill } = await observe(
      { cedar_ember: grant, juniper_tide: refill },
      {
        foreground: true,
        refill: { juniper_tide: null },
      },
    );
    expect(fetchRefill).toHaveBeenCalledOnce();
    expect(observation).toMatchObject({
      resets_resolved_ids: ["claude_granted", "claude_session_refill"],
    });
    const merged = mergeResources(await initial(), observation);
    expect(merged.resets.value?.map((offer) => offer.id)).toEqual(["claude_granted"]);
    expect(merged.resets).toMatchObject({
      observed_at: after.toISOString(),
      freshness: "fresh",
      last_error: null,
    });
  });

  it("resolves both explicit null programs as a fresh empty inventory", async () => {
    const { observation } = await observe(
      { cedar_ember: null },
      { foreground: true, refill: { juniper_tide: null } },
    );
    expect(mergeResources(await initial(), observation).resets).toMatchObject({
      value: [],
      observed_at: after.toISOString(),
      freshness: "fresh",
      last_error: null,
    });
  });

  it("retains a refill after its supplemental read failed, even if usage contains another copy", async () => {
    const { observation } = await observe(
      { cedar_ember: grant, juniper_tide: { ...refill, available: false } },
      { foreground: true, reject: true },
    );
    expect(observation).toMatchObject({ resets_resolved_ids: ["claude_granted"] });
    const merged = mergeResources(await initial(), observation);
    expect(merged.resets).toMatchObject({
      observed_at: before.toISOString(),
      freshness: "stale",
      last_error: "refill_read_failed",
    });
    expect(
      merged.resets.value?.find((offer) => offer.id === "claude_session_refill")?.usable_now,
    ).toBe(true);
  });

  it.each(
    [
      undefined,
      null,
      [],
      "bad",
      {},
      { unrelated: true },
      { juniper_tide: {} },
      { juniper_tide: "bad" },
      { juniper_tide: { available: "bad" } },
    ].map((body) => ({ body })),
  )(
    "does not resolve absent refill from malformed or fieldless successful body $body",
    async ({ body }) => {
      const { observation } = await observe(
        { cedar_ember: grant, juniper_tide: null },
        { foreground: true, refill: body },
      );
      expect(observation).toMatchObject({ resets_resolved_ids: ["claude_granted"] });
      const merged = mergeResources(await initial(), observation);
      expect(
        merged.resets.value?.find((offer) => offer.id === "claude_session_refill")?.usable_now,
      ).toBe(true);
      expect(merged.resets).toMatchObject({
        observed_at: before.toISOString(),
        freshness: "stale",
        last_error: null,
      });
    },
  );

  it.each(
    [
      undefined,
      null,
      [],
      "bad",
      {},
      { unrelated: true },
      { cedar_ember: {} },
      { cedar_ember: "bad" },
      { cedar_ember: { grants: "bad" } },
    ].map((body) => ({ body })),
  )(
    "does not resolve absent grant from malformed or fieldless successful body $body",
    async ({ body }) => {
      const { observation } = await observe(body);
      expect(observation).toMatchObject({ resets_resolved_ids: [] });
      const merged = mergeResources(await initial(), observation);
      expect(merged.resets.value?.map((offer) => offer.id)).toEqual([
        "claude_granted",
        "claude_session_refill",
      ]);
      expect(merged.resets).toMatchObject({
        observed_at: before.toISOString(),
        freshness: "stale",
      });
    },
  );

  it("keeps a previously grant-only background inventory fresh", async () => {
    const first = (await observe({ cedar_ember: grant }, { at: before })).observation;
    const second = (await observe({ cedar_ember: grant, juniper_tide: null })).observation;
    const merged = mergeResources(mergeResources(undefined, first), second);
    expect(merged.resets.value?.map((offer) => offer.id)).toEqual(["claude_granted"]);
    expect(merged.resets).toMatchObject({
      observed_at: after.toISOString(),
      freshness: "fresh",
      last_error: null,
    });
  });
});
