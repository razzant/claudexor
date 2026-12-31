import { mkdirSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { QuotaRegistry } from "@claudexor/daemon";
import * as claude from "@claudexor/harness-claude";
import { QUOTA_FRESHNESS_TTL_MS } from "@claudexor/schema";
import {
  creditProfileBinding,
  readAccountCreditGrants,
  updateAccountCreditGrants,
} from "@claudexor/config";
import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import {
  accountCreditsControlServices,
  codexCreditBindings,
  creditForProfile,
} from "./credit-admission.js";
import { bustLoginCredentialState } from "./credential-status-invalidation.js";
import {
  approval,
  client,
  claudeCreditFixture,
  fableWeek,
  model,
  patch,
  target,
} from "./test-support/claude-credit-fixture.js";

describe("Claude Extra usage on managed logins", () => {
  it("requires this client's exact enabled revision and the same live payer, without publishing the proof", async () => {
    const f = claudeCreditFixture();
    const path = join(f.root, "config.yaml");
    const before = readFileSync(path);
    expect(await f.row()).toMatchObject({ mode: "native_credits", payerId: null, revision: null });
    await f.registry.refresh();
    const off = await f.row();
    expect(off).toMatchObject({ enabled: false, reason: "consent_disabled" });
    expect(f.read(off)).toBeUndefined();
    const on = await f.set();
    expect(on).toMatchObject({ eligible: true, reason: null });
    expect(on.payerId).toMatch(/^sha256:/);
    expect(f.read(on)).toMatchObject({
      harnessId: "claude",
      profileId: "a",
      client: "synthetic",
      payerId: on.payerId,
    });
    expect(creditForProfile(f.registry, undefined, f.profiles[0]!, model)).toBeUndefined();
    expect(
      creditForProfile(f.registry, { ...approval(on), client: "elsewhere" }, f.profiles[0]!, model),
    ).toBeUndefined();
    expect(await f.row("elsewhere")).toMatchObject({ enabled: false });
    expect(JSON.stringify([on, f.registry.readResources(), f.registry.read()])).not.toMatch(
      /fictional|not-the-payer|claude_credit/,
    );
    expect(JSON.stringify(f.registry.readResources())).not.toContain(on.payerId!);
    const replay = f.build();
    expect(creditForProfile(replay, approval(on), f.profiles[0]!, model)).toBeUndefined();
    expect(
      (await accountCreditsControlServices(() => replay).accountCredits({ client: "synthetic" }))
        .accounts[0],
    ).toMatchObject({ enabled: true, eligible: false, reason: "payer_unconfirmed" });
    await f.set(false);
    expect(f.read(on)).toBeUndefined();
    await expect(f.services.updateAccountCredits(patch(off, true))).rejects.toMatchObject({
      status: 409,
    });
    expect(readFileSync(path)).toEqual(before);
  });

  it("retires enabled grants and the old OFF incarnation through a verified A to B to A login with no quota read", async () => {
    const f = claudeCreditFixture(["a"]);
    await f.registry.refresh();
    const off = await f.row();
    const on = await f.set();
    const change = () =>
      bustLoginCredentialState(
        () => f.registry,
        f.accounts,
        { invalidate() {} },
        "claude",
        "a",
        true,
      );
    f.writeLogin("a", "different-user");
    change();
    expect(readAccountCreditGrants()[0]).toMatchObject({ enabled: false });
    expect(f.registry.readResources()[0]).toMatchObject({
      spending: { freshness: "stale" },
      balances: { freshness: "stale" },
    });
    f.writeLogin("a");
    change();
    f.state.now++;
    await f.registry.refresh();
    expect(f.read(on)).toBeUndefined();
    expect(await f.row()).toMatchObject({ payerId: off.payerId, enabled: false });
    await expect(f.services.updateAccountCredits(patch(off, true))).rejects.toMatchObject({
      status: 409,
    });
  });

  it("reads both whole pools, including a reserve and a profile that disappeared during preparation", async () => {
    const f = claudeCreditFixture();
    await f.registry.refresh(target("a"));
    const on = await f.set();
    expect(on.reason).toBe("pool_not_exhausted");
    f.policy({ accounts: { b: { role: "reserve" } } });
    f.state.usage.get("b")!.five_hour = { utilization: 0 };
    await f.registry.refresh(target("b"));
    expect(f.read(on, model, true)).toBeUndefined();
    const captured = f.config();
    f.policy({ accounts: { b: { role: "manual" } } });
    expect(f.read(on)).toBeDefined();
    expect(f.read(on, model, false, captured)).toBeUndefined();
    const manual = f.config();
    f.policy({ accounts: { b: { role: "reserve" } } });
    expect(f.read(on, model, false, manual)).toBeUndefined();
    f.change((cfg) => {
      cfg.credential_profiles[1]!.enabled = false;
    });
    expect(f.read(on, model, false, captured)).toBeUndefined();
    expect(f.read(on)).toBeDefined();
    f.policy({ skip_extra_usage: true });
    expect(f.read(on)).toBeUndefined();
    expect(f.read(on, model, true)).toBeDefined();
    f.policy({ accounts: { a: { weekly_keep_percent: 1 } } });
    expect(f.read(on, model, true)).toBeUndefined();
    f.policy({ headroom_threshold: 0.9 });
    expect(f.read(on, model, true)).toBeUndefined();
    f.policy({});
    f.change((cfg) => {
      cfg.routing.paid_fallback = "never";
    });
    expect(f.read(on)).toBeUndefined();
  });

  it("keeps only a sibling's proven spent window through pacing, ending it at recovery, reset or login change", async () => {
    const f = claudeCreditFixture();
    await f.registry.refresh();
    const on = await f.set();
    f.state.now += 300000;
    expect(f.read(on)).toBeDefined();
    f.state.now++;
    expect(f.read(on)).toBeUndefined();
    f.state.paced.add("b");
    await f.registry.refresh();
    expect(f.read(on)).toBeDefined();
    f.writeLogin("b", "another");
    expect(f.read(on)).toBeUndefined();
    f.writeLogin("b");
    f.registry.ingest("claude", {
      type: "status",
      session_id: "s",
      ts: new Date(++f.state.now).toISOString(),
      credential_route: "vendor_native",
      credential_profile_id: "b",
      quota: {
        source: "claude_rate_limit_event",
        subject_id: null,
        plan_label: null,
        constraints: [
          {
            id: "five_hour",
            label: "5 hour",
            used_ratio: 0.2,
            window_seconds: 18000,
            resets_at: null,
            cooldown_until: null,
          },
        ],
      },
    });
    expect(f.read(on)).toBeUndefined();
  });

  it("keeps an absent login in the automatic pool until a new poll proves its quota spent", async () => {
    const f = claudeCreditFixture();
    f.policy({ accounts: { b: { role: "reserve" } } });
    await f.registry.refresh();
    const grant = await f.set();
    const allowed = () => [false, true].map((pin) => Boolean(f.read(grant, model, pin)));
    expect(allowed()).toEqual([true, true]);
    f.state.absent.add("b");
    f.state.now++;
    const missing = await f.poll({ foreground: true, target: target("b") });
    expect(missing.absences).toMatchObject([{ reason: "not_logged_in" }]);
    await f.registry.refresh(target("b"));
    expect(allowed()).toEqual([false, false]);
    f.state.absent.clear();
    bustLoginCredentialState(
      () => f.registry,
      f.accounts,
      { invalidate() {} },
      "claude",
      "b",
      true,
    );
    expect(allowed()).toEqual([false, false]);
    const usage = f.state.usage.get("b")!;
    const spent = usage.five_hour;
    usage.five_hour = { utilization: 1 };
    f.state.now++;
    await f.registry.refresh(target("b"));
    expect(allowed()).toEqual([false, false]);
    usage.five_hour = spent;
    f.state.now++;
    await f.registry.refresh(target("b"));
    expect(allowed()).toEqual([true, true]);
  });

  it("allows an opted-in background prepaid read only for the matching registration", async () => {
    const f = claudeCreditFixture();
    await f.poll({ foreground: false });
    expect(f.state.prepaidCalls).toEqual([]);
    await f.registry.refresh();
    const on = await f.set();
    f.state.prepaidCalls = [];
    await f.poll({ foreground: false });
    expect(f.state.prepaidCalls).toEqual(["a:fictional-org-a"]);
    f.writeLogin("a", "fictional-user-a", "new-org");
    expect(f.read(on)).toBeUndefined();
    await f.poll({ foreground: false });
    expect(f.state.prepaidCalls).toHaveLength(1);
  });

  it.each([
    ["enterprise", null],
    ["enterprise", { amount: 5 }],
    ["unknown", null],
    [null, { amount: 5 }],
  ] as const)(
    "withholds new grants on plan %s with balance %j but keeps a saved grant revocable",
    async (plan, balance) => {
      const f = claudeCreditFixture(["a"]);
      await f.registry.refresh();
      const off = await f.row("second");
      const grant = await f.set();
      f.state.plan = plan;
      f.state.prepaid = balance;
      f.state.usage.get("a")!.five_hour = { utilization: 10 };
      f.state.now++;
      await f.registry.refresh();
      const unavailable = {
        enabled: false,
        eligible: false,
        revision: null,
        reason: "subscription_unconfirmed",
      };
      expect(await f.row("second")).toMatchObject(unavailable);
      for (const enabled of [true, false]) {
        await expect(
          f.services.updateAccountCredits({ ...patch(off, enabled), client: "second" }),
        ).rejects.toMatchObject({ status: 403, code: "credits_not_allowed" });
      }
      expect(readAccountCreditGrants()).toHaveLength(1);
      expect(await f.row()).toMatchObject({
        enabled: true,
        eligible: false,
        revision: grant.revision,
        reason: "subscription_unconfirmed",
      });
      expect(f.read(grant)).toBeUndefined();
      expect(await f.set(false)).toMatchObject(unavailable);
      expect(readAccountCreditGrants()[0]?.enabled).toBe(false);
    },
  );

  it.each([
    ["max", null, false],
    ["pro", null, false],
    ["team", null, true],
    ["team", { amount: 0 }, false],
    ["team", { amount: "0" }, false],
    ["max", { amount: 0 }, false],
    ["max", { amount: 5, has_balance: false }, false],
    ["max", { amount: 5 }, true],
    ["team", { amount: 5 }, true],
  ] as const)("checks the cap separately from the %s balance %j", async (plan, balance, accept) => {
    const f = claudeCreditFixture(["a"]);
    f.state.plan = plan;
    f.state.prepaid = balance;
    await f.registry.refresh();
    const on = await f.set();
    expect(Boolean(f.read(on))).toBe(accept);
    expect(on.eligible).toBe(accept);
  });

  it.each([
    { is_enabled: false },
    { is_enabled: undefined },
    { used_credits: "25" },
    { used_credits: -1 },
    { monthly_limit: Infinity },
    { monthly_limit: null },
    { used_credits: 100 },
    { utilization: 100 },
    { utilization: "70" },
    { disabled_reason: "user_spend_limit_reached" },
    { allowed: false },
  ])("refuses missing, exhausted or contradictory amounts %j", async (fields) => {
    const f = claudeCreditFixture(["a"]);
    const usage = f.state.usage.get("a")!;
    Object.assign(usage.extra_usage as object, fields);
    await f.registry.refresh();
    expect(f.read(await f.set())).toBeUndefined();
  });

  it("does not borrow an earlier balance, another token, or another organization's identity", async () => {
    const f = claudeCreditFixture(["a"]);
    await f.registry.refresh();
    const on = await f.set();
    f.state.now++;
    f.state.prepaid = null;
    await f.registry.refresh();
    expect(f.read(on)).toBeUndefined();
    f.state.prepaid = { amount: 10 };
    f.state.onUsage = () => {
      f.state.tokenChanged = true;
    };
    await f.registry.refresh();
    expect(f.read(on)).toBeUndefined();
    f.state.tokenChanged = false;
    f.state.onUsage = () => f.writeLogin("a", "fictional-user-a", "org-b");
    await f.registry.refresh();
    f.writeLogin("a");
    expect(f.read(on)).toBeUndefined();
  });

  function notice(f: ReturnType<typeof claudeCreditFixture>, id: string, code: string) {
    f.registry.ingest("claude", {
      type: "status",
      session_id: "s",
      ts: new Date(++f.state.now).toISOString(),
      credential_route: "vendor_native",
      credential_profile_id: id,
      account_usage: [{ code, detail: null }],
    });
  }

  it("does not authorize from a stream and honors a newer organization-wide refusal across accounts", async () => {
    const f = claudeCreditFixture();
    f.writeLogin("b", "fictional-user-b", "fictional-org-a");
    await f.registry.refresh();
    const on = await f.set();
    notice(f, "b", "org_level_disabled");
    notice(f, "a", "allowed");
    expect(f.read(on)).toBeUndefined();
    f.state.now++;
    await f.registry.refresh(target("a"));
    expect(f.read(on)).toBeDefined();
    notice(f, "a", "rejected");
    expect(f.read(on)).toBeUndefined();
  });

  it.each(["poll", "event"])(
    "shares only an organization-wide spending refusal across Team members (%s)",
    async (source) => {
      const f = claudeCreditFixture();
      f.writeLogin("b", "fictional-user-b", "fictional-org-a");
      f.state.plan = "team";
      f.state.prepaid = null;
      await f.registry.refresh();
      const on = await f.set();
      const report = async (code: string) => {
        if (source === "event") return notice(f, "b", code);
        Object.assign(f.state.usage.get("b")!.extra_usage as object, { disabled_reason: code });
        f.state.now++;
        await f.registry.refresh(target("b"));
      };
      await report("user_spend_limit_reached");
      expect(f.registry.claudeCredits.coverage("b", model)).toBe("provider_spending_blocked");
      expect(f.read(on)).toBeDefined();
      await report("org_level_disabled_until");
      notice(f, "b", "is_using_overage");
      expect(f.read(on)).toBeUndefined();
      expect((await f.row()).reason).toBe("provider_spending_blocked");
      f.state.now++;
      await f.registry.refresh(target("a"));
      expect(f.read(on)).toBeUndefined();
      f.state.prepaid = { amount: 5 };
      f.state.now++;
      await f.registry.refresh(target("a"));
      expect(f.read(on)).toBeDefined();
    },
  );

  it("keeps an expired denial as a diagnostic when the new month's allowance arrives", async () => {
    const f = claudeCreditFixture(["a"]);
    f.state.plan = "team";
    f.state.prepaid = null;
    f.state.now = Date.parse("2026-12-31T23:59:00Z");
    const extra = { is_enabled: true, monthly_limit: 100, used_credits: 100, utilization: 100 };
    f.state.usage.set("a", {
      five_hour: { utilization: 100, resets_at: "2027-01-01T01:00:00Z" },
      extra_usage: extra,
    });
    await f.registry.refresh();
    const on = await f.set();
    notice(f, "a", "org_spend_limit_reached");
    f.state.now += QUOTA_FRESHNESS_TTL_MS;
    extra.used_credits = extra.utilization = 0;
    await f.registry.refresh();
    expect(f.read(on)).toBeUndefined();
    f.state.now++;
    expect(f.registry.readResources()[0]?.diagnostics).toMatchObject({
      freshness: "stale",
      value: [{ code: "org_spend_limit_reached" }],
    });
    expect(f.read(on)).toBeDefined();
  });

  it("retains only live Team denials across SQL folding, restart and hidden balances", async () => {
    const f = claudeCreditFixture(["a", "b", "c", "d"]);
    f.writeLogin("b", "fictional-user-b", "fictional-org-a");
    f.state.plan = "team";
    f.state.prepaid = null; // The balance endpoint returns 403.
    const clock = () => new Date(f.state.now);
    let sql = await sqlFixture(f.root, clock);
    const build = () =>
      new QuotaRegistry(
        sql.graph.globalEvents,
        [{ vendor: "claude", refresh: f.poll }],
        clock,
        undefined,
        undefined,
        { ...codexCreditBindings, unusable: sql.graph.accounts.unusable },
      );
    try {
      let registry = build();
      const service = accountCreditsControlServices(() => registry);
      await registry.refresh();
      const { accounts } = await service.accountCredits({ client, model });
      // A and B share an organization. C and D each have their own.
      const revisions: string[] = [];
      for (const i of [0, 2, 3]) {
        const enabled = await service.updateAccountCredits(patch(accounts[i]!, true));
        revisions.push(enabled.accounts[i]!.revision!);
      }
      const allowed = () =>
        [0, 2, 3].map(
          (i) =>
            !!creditForProfile(
              registry,
              { client, revisions },
              f.profiles[i]!,
              model,
              f.config(),
              i === 2 ? "c" : null,
            ),
        );
      expect(allowed()).toEqual([true, true, true]);
      f.state.prepaid = { amount: 0 };
      for (const id of ["b", "b", "c"]) {
        f.state.now++;
        await registry.refresh(target(id));
      }
      f.state.now++;
      f.state.prepaid = null;
      await registry.refresh();
      expect(allowed()).toEqual([false, false, true]);
      await sql.close();
      sql = await sqlFixture(f.root, clock);
      registry = build();
      expect(allowed()).toEqual([false, false, false]);
      f.state.now += 60000;
      await registry.refresh();
      expect(allowed()).toEqual([false, false, true]);
      const denials = sql.graph
        .journalEvents("global")
        .events.filter((row) => row.type === "quota.claude.organization_denials");
      expect(denials.map((row) => row.payload)).toEqual([null]);
      // The last zero on B was at +2, on C at +3. Reopening renews neither.
      f.state.now = f.at + QUOTA_FRESHNESS_TTL_MS + 2;
      expect(allowed()).toEqual([false, false, true]);
      f.state.now++;
      expect(allowed()).toEqual([true, false, true]);
      f.state.now++;
      expect(allowed()).toEqual([true, true, true]);
    } finally {
      await sql.close();
    }
  });

  it("reports an independent limit even with room in both ordinary windows", async () => {
    const f = claudeCreditFixture(["a"]);
    const usage = f.state.usage.get("a")!;
    const limit = { utilization: 100, resets_at: new Date(f.at + 3600000).toISOString() };
    usage.five_hour = { ...limit, utilization: 10 };
    usage.seven_day_opus = limit;
    await f.registry.refresh();
    const grant = await f.set();
    const reason = async (model: string) =>
      (await f.services.accountCredits({ client, model })).accounts[0]!.reason;
    expect(await reason("sonnet")).toBe("included_usage_remaining");
    expect.soft(await reason("opus")).toBe("quota_blocked");
    usage.limits = [{ kind: "weekly_scoped", percent: 100 }];
    f.state.now++;
    await f.registry.refresh();
    expect(await reason("sonnet")).toBe("quota_blocked");
    expect(f.read(grant)).toBeUndefined();
  });

  it("never pays through a scoped cap or cooldown, including an undated scoped cap", async () => {
    const f = claudeCreditFixture(["a"]);
    const usage = f.state.usage.get("a")!;
    usage.limits = [
      { kind: "weekly_scoped", percent: 100, scope: { model: { display_name: "Opus" } } },
    ];
    await f.registry.refresh();
    const on = await f.set();
    expect(f.read(on, "opus")).toBeUndefined();
    expect(f.read(on, "claude-opus-5-5")).toBeUndefined();
    expect(f.read(on, model)).toBeDefined();
    f.registry.ingest("claude", {
      type: "status",
      session_id: "s",
      ts: new Date(++f.state.now).toISOString(),
      credential_route: "vendor_native",
      credential_profile_id: "a",
      rate_limit: { resets_at: new Date(f.state.now + 600000).toISOString(), retry_delay_ms: null },
    });
    expect(f.read(on)).toBeUndefined();
  });

  it("uses a dated Fable week only for its matching model and an included plan", async () => {
    const f = claudeCreditFixture(["a"]);
    const usage = f.state.usage.get("a")!;
    usage.five_hour = { utilization: 15 };
    usage.limits = [
      {
        kind: "weekly_scoped",
        percent: 100,
        scope: { model: { display_name: "Fable" } },
        resets_at: new Date(f.at + 600000).toISOString(),
      },
    ];
    await f.registry.refresh();
    const on = await f.set();
    expect(f.read(on, model)).toBeUndefined();
    expect(f.read(on, "claude-fable-5-2")).toBeDefined();
    expect(f.read(on, "fable[1m]")).toBeDefined();
    f.state.plan = "team";
    f.state.now++;
    await f.registry.refresh();
    expect(f.read(on, "claude-fable-5-2")).toBeDefined();
    usage.limits = [];
    usage.five_hour = { utilization: 100, resets_at: new Date(f.at + 600000).toISOString() };
    f.state.now++;
    await f.registry.refresh();
    expect(f.read(on, "fable")).toBeUndefined();
    expect(f.read(on, "unknown")).toBeUndefined();
    expect(f.read(on, "sonnet")).toBeDefined();
  });

  it.each([
    { percentages: [101] },
    { percentages: [100, 25] },
    { percentages: [25, 100] },
    { percentages: [100, 100], secondReset: 7200000 },
  ])(
    "does not turn invalid or conflicting Fable readings ($percentages) into a spent week",
    async ({ percentages, secondReset }) => {
      const f = claudeCreditFixture();
      f.state.plan = "team";
      f.state.prepaid = null;
      const fable = "claude-fable-5-2";
      const bad = percentages.map((value, i) =>
        fableWeek(f.at, value, i === 1 ? secondReset : undefined),
      );
      const a = f.state.usage.get("a")!;
      const b = f.state.usage.get("b")!;
      const wall = a.five_hour;
      a.five_hour = b.five_hour = { utilization: 10 };
      a.limits = b.limits = [fableWeek(f.at)];
      await f.registry.refresh();
      const on = await f.set();
      expect(f.read(on, fable)).toBeDefined();
      for (const account of [a, b]) {
        account.limits = bad;
        f.state.now++;
        await f.registry.refresh();
        expect.soft(f.read(on, fable)).toBeUndefined();
        expect.soft(f.read(on, fable, true)).toBeUndefined();
        account.limits = [fableWeek(f.at)];
      }
      a.five_hour = b.five_hour = wall;
      a.limits = bad;
      f.state.now++;
      await f.registry.refresh();
      expect.soft(f.read(on, fable)).toBeUndefined();
      expect(f.read(on, model)).toBeDefined();
    },
  );

  it("accepts a spent seven_day without five_hour on both the payer and its sibling", async () => {
    const f = claudeCreditFixture();
    const week = { utilization: 100, resets_at: new Date(f.at + 3600000).toISOString() };
    for (const usage of f.state.usage.values()) {
      delete usage.five_hour;
      usage.seven_day = week;
    }
    await f.registry.refresh();
    const on = await f.set();
    expect(f.read(on)).toBeDefined();
    f.state.usage.get("b")!.seven_day = { ...week, utilization: 99 };
    f.state.now++;
    await f.registry.refresh(target("b"));
    expect(f.read(on)).toBeUndefined();
  });

  it("expires the exact spent ordinary window even if another percentage was clamped", async () => {
    const f = claudeCreditFixture();
    const b = f.state.usage.get("b")!;
    b.five_hour = { utilization: 100, resets_at: new Date(f.at + 1000).toISOString() };
    b.seven_day = { utilization: 101, resets_at: new Date(f.at + 3600000).toISOString() };
    await f.registry.refresh();
    const on = await f.set();
    expect(f.read(on)).toBeDefined();
    f.state.now += 1000;
    expect(f.read(on)).toBeUndefined();
  });

  it("compares spending direction without inferring exact rounding", async () => {
    const f = claudeCreditFixture(["a"]);
    const extra = f.state.usage.get("a")!.extra_usage as Record<string, unknown>;
    extra.utilization = 71;
    await f.registry.refresh();
    expect(f.read(await f.set())).toBeDefined();
  });
});

it("replays an interrupted retirement but never a positive poll or an old grant", async () => {
  const f = claudeCreditFixture(["a"]);
  await f.registry.refresh();
  const on = await f.set();
  const path = join(f.root, "account-credit-grants.json");
  renameSync(path, path + ".backup");
  mkdirSync(path);
  f.writeLogin("a", "second-payer");
  f.state.now++;
  await f.registry.refresh();
  rmdirSync(path);
  renameSync(path + ".backup", path);
  f.writeLogin("a");
  f.state.now++;
  const restarted = f.build();
  await restarted.refresh();
  expect(readAccountCreditGrants()[0]?.enabled).toBe(false);
  expect(creditForProfile(restarted, approval(on), f.profiles[0]!, model)).toBeUndefined();
});

it("expires the sibling's protection at its own reset and does not use future polls", async () => {
  const f = claudeCreditFixture();
  f.state.usage.get("b")!.five_hour = {
    utilization: 100,
    resets_at: new Date(f.at + 100).toISOString(),
  };
  await f.registry.refresh();
  const on = await f.set();
  expect(f.read(on)).toBeDefined();
  f.state.now = f.at - 1;
  expect(f.read(on)).toBeUndefined();
  f.state.now = f.at + 100;
  expect(f.read(on)).toBeUndefined();
});

it("does not fund an ordinary exhausted Pro or Team login's first Fable token", async () => {
  const f = claudeCreditFixture(["a"]);
  f.state.plan = "pro";
  await f.registry.refresh();
  const on = await f.set();
  for (const plan of ["pro", "team"]) {
    f.state.plan = plan;
    f.state.now++;
    await f.registry.refresh();
    expect(f.read(on, "fable[1m]")).toBeUndefined();
    expect(f.read(on, model)).toBeDefined();
  }
});

it("does not pair a poll across a credential generation change, even with identical login metadata", async () => {
  const f = claudeCreditFixture(["a"]);
  await f.registry.refresh();
  const grant = await f.set();
  f.state.onUsage = () => f.accounts.credentials.clearSubject("claude", "a");
  f.state.now++;
  await f.registry.refresh();
  expect(f.read(grant)).toBeUndefined();
  delete f.state.onUsage;
  await f.registry.refresh();
  expect(f.read(grant)).toBeDefined();
});

it("reads each managed identity and the depleted pool once per credit catalog, never across GETs", async () => {
  const ids = Array.from({ length: 16 }, (_, i) => "account-" + i);
  const f = claudeCreditFixture(ids);
  await f.registry.refresh();
  const query = { client: "synthetic", model };
  const off = (await f.services.accountCredits(query)).accounts;
  updateAccountCreditGrants(() =>
    off.map((row, i) => ({
      client: query.client,
      harness_id: "claude",
      profile_id: row.profileId,
      profile_binding: creditProfileBinding(f.profiles[i]!),
      payer_id: row.payerId!,
      enabled: true,
      revision: "fixture-" + i,
    })),
  );
  const identities = vi.spyOn(claude, "claudeCreditIdentity");
  const snapshots = vi.spyOn(f.registry, "readAdmissionSnapshots");
  try {
    expect(
      (await f.services.accountCredits(query)).accounts.filter((r) => r.eligible),
    ).toHaveLength(ids.length);
    expect(identities).toHaveBeenCalledTimes(ids.length);
    expect(snapshots).toHaveBeenCalledOnce();
    f.writeLogin(ids.at(-1)!, "changed");
    expect(
      (await f.services.accountCredits(query)).accounts.filter((r) => r.eligible),
    ).toHaveLength(0);
    expect(identities).toHaveBeenCalledTimes(2 * ids.length);
    expect(snapshots).toHaveBeenCalledTimes(2);
  } finally {
    identities.mockRestore();
    snapshots.mockRestore();
  }
});
