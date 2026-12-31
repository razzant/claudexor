import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { describe, expect, it } from "vitest";
import { GlobalConfig } from "./config.js";
import { RunDefaultsSnapshot } from "./captured-run-start.js";
import { ControlSettingsSnapshot, ControlSettingsUpdateRequest } from "./control.js";
import { ControlHarnessAccountPool } from "./credential-profile.js";
import { AccountPolicies, ControlAccountPolicies, profilePolicySupport } from "./profile-policy.js";

describe("subscription policy contracts", () => {
  const config = (profile_policy: unknown, harness = "claude") =>
    GlobalConfig.safeParse({
      credential_profiles: [
        {
          profile_id: "work",
          display_name: "Work",
          harness_id: harness,
          credential_kind: "config_dir_login",
          isolation_locator: "/fixture/work",
        },
        {
          profile_id: "token",
          display_name: "Token",
          harness_id: harness,
          credential_kind: "oauth_token",
          secret_ref: "claude_oauth:token",
        },
        {
          profile_id: "paid",
          display_name: "Paid",
          harness_id: harness,
          credential_kind: "api_key",
          secret_ref: "anthropic:paid",
        },
      ],
      harnesses: { [harness]: { profile_policy } },
    }).success;

  it("advertises controls even for harnesses with no stored settings", () => {
    expect(profilePolicySupport()).toEqual({
      claude: ["role", "weeklyKeepPercent", "prioritizeExpiringBonus", "skipExtraUsage"],
      codex: ["role", "weeklyKeepPercent", "prioritizeExpiringBonus"],
      agy: ["role", "weeklyKeepPercent"],
      cursor: ["role"],
      grok: ["role"],
    });
    const legacy = ControlSettingsSnapshot.parse({ harnesses: { claude: {} } });
    expect(legacy).not.toHaveProperty("profilePolicySupport");
    expect(legacy.harnesses.claude).not.toHaveProperty("accountPolicies");
    expect(config({})).toBe(true);
  });

  it("checks the registry, supported controls and non-default storage even for hand-written config", () => {
    expect(
      GlobalConfig.safeParse({
        harnesses: { ["__proto__"]: { profile_policy: { skip_extra_usage: true } } },
      }).success,
    ).toBe(false);
    expect(
      config({
        accounts: { work: { role: "reserve", weekly_keep_percent: 100 } },
        prioritize_expiring_bonus: true,
        skip_extra_usage: true,
      }),
    ).toBe(true);
    expect(config({ accounts: { work: { weekly_keep_percent: 1 } } }, "agy")).toBe(true);
    expect(config({ accounts: { work: { role: "manual" } } }, "cursor")).toBe(true);
    expect(config({ accounts: { work: { weekly_keep_percent: 10 } } }, "cursor")).toBe(false);
    expect(config({ accounts: { work: { role: "manual" } } }, "unknown")).toBe(false);
    expect(config({ skip_extra_usage: true }, "codex")).toBe(false);
    expect(config({ prioritize_expiring_bonus: true }, "agy")).toBe(false);
    for (const policy of [
      { accounts: {} },
      { accounts: { paid: { role: "manual" } } },
      { accounts: { missing: { role: "manual" } } },
      { accounts: { work: { role: "auto" } } },
      { accounts: { work: {} } },
      { accounts: { work: { role: "manual", shared_key: "x" } } },
      { accounts: { work: { role: "manual" }, ["__proto__"]: { role: "manual" } } },
      { prioritize_expiring_bonus: false },
      { skip_extra_usage: false },
      ...[0, -1, 2.5, 101, "20"].map((weekly_keep_percent) => ({
        accounts: { work: { weekly_keep_percent } },
      })),
    ])
      expect(config(policy), JSON.stringify(policy)).toBe(false);
  });

  it("allows roles but no weekly reserve for a Claude setup token", () => {
    const forToken = (rule: unknown, harness = "claude") =>
      config({ accounts: { token: rule } }, harness);
    expect(forToken({ role: "manual" })).toBe(true);
    expect(forToken({ role: "reserve" })).toBe(true);
    expect(forToken({ weekly_keep_percent: 1 })).toBe(false);
    expect(forToken({ role: "reserve", weekly_keep_percent: 20 })).toBe(false);
    expect(forToken({ role: "manual" }, "codex")).toBe(false);
  });

  it("projects the nonempty storage rules without imposing them on settings reads", () => {
    function harness(name: string) {
      const url = new URL(`../generated/${name}.schema.json`, import.meta.url);
      const body = JSON.parse(readFileSync(url, "utf8"));
      return body.definitions[name].properties.harnesses.additionalProperties.properties;
    }
    const ajv = new Ajv();
    const stored = ajv.compile(harness("GlobalConfig").profile_policy.properties.accounts);
    const read = ajv.compile(harness("ControlSettingsSnapshot").accountPolicies);
    for (const rows of [{}, { work: {} }, { work: { role: "reserve" }, other: {} }]) {
      expect(AccountPolicies.safeParse(rows).success).toBe(false);
      expect(stored(rows)).toBe(false);
    }
    for (const rows of [{ work: { role: "manual" } }, { work: { weekly_keep_percent: 20 } }]) {
      expect(AccountPolicies.safeParse(rows).success).toBe(true);
      expect(stored(rows)).toBe(true);
    }
    expect(ControlAccountPolicies.safeParse({}).success).toBe(true);
    expect(read({})).toBe(true);
  });

  it("captures execution preferences without freezing account policy or registry references", () => {
    const harnesses = GlobalConfig.shape.harnesses.parse({
      claude: {
        default_model: "model",
        profile_policy: { accounts: { work: { role: "manual" } }, skip_extra_usage: true },
      },
    });
    const snapshot = RunDefaultsSnapshot.parse({
      harnesses,
      primaryHarness: "claude",
      eligibleHarnesses: [],
      authPreference: "auto",
    });
    expect(snapshot.harnesses.claude.default_model).toBe("model");
    expect(snapshot.harnesses.claude).not.toHaveProperty("profile_policy");
  });

  it("requires a profile id and at least one of role and weekly reserve", () => {
    const clear = { profileId: "work", role: "auto", weeklyKeepPercent: 0 };
    const valid = (claude: unknown) =>
      ControlSettingsUpdateRequest.safeParse({ harnesses: { claude } }).success;
    expect(valid({ accountPolicy: clear })).toBe(true);
    expect(valid({ accountPolicy: { profileId: "work", role: "auto" } })).toBe(true);
    expect(valid({ accountPolicy: { profileId: "work", weeklyKeepPercent: 0 } })).toBe(true);
    expect(valid({ accountPolicies: {} })).toBe(false);
    const expectedRegistration = { credential_kind: "config_dir_login", created_at: null };
    expect(valid({ accountPolicy: { ...clear, expectedRegistration } })).toBe(true);
    for (const accountPolicy of [
      null,
      { profileId: "work" },
      { profileId: "work", expectedRegistration },
      { ...clear, expectedRegistration: {} },
      { ...clear, expectedRegistration: { ...expectedRegistration, enabled: true } },
      { role: "manual" },
      { weeklyKeepPercent: 20 },
      { profileId: "work", role: null },
      { profileId: "work", weeklyKeepPercent: null },
      { ...clear, profileId: " " },
      { ...clear, profileId: "__proto__" },
      { ...clear, role: "unknown" },
      { ...clear, weeklyKeepPercent: 0.5 },
      { ...clear, weeklyKeepPercent: 101 },
      { ...clear, shared_key: "x" },
    ])
      expect(valid({ accountPolicy }), JSON.stringify(accountPolicy)).toBe(false);
    expect(
      ControlSettingsUpdateRequest.safeParse({
        harnesses: { ["__proto__"]: { accountPolicy: clear } },
      }).success,
    ).toBe(false);
  });

  it("only exposes aliases as profile ids and refuses internal evidence on the wire", () => {
    const pool = { harness_id: "codex", next_up: { kind: "profile", profileId: "work" } };
    const row = {
      profile_id: "work",
      role: "auto",
      weekly_keep_percent: 0,
      shared_with: ["second"],
      weekly_resets_at: "2027-01-03T11:00:00Z",
      bonus_expires_at: null,
      extra_usage_enabled: null,
      excluded_reason: null,
    };
    const policy = { accounts: [row], prioritize_expiring_bonus: true, skip_extra_usage: false };
    expect(ControlHarnessAccountPool.parse(pool)).toEqual(pool);
    expect(ControlHarnessAccountPool.parse({ ...pool, policy })).toEqual({ ...pool, policy });
    expect(
      ControlHarnessAccountPool.safeParse({
        ...pool,
        policy: { ...policy, accounts: [{ ...row, shared_key: "x" }] },
      }).success,
    ).toBe(false);
  });
});
