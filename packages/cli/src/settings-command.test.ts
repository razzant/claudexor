import { describe, expect, it } from "vitest";
import {
  ControlHarnessSettingsPatch,
  ControlSettingsSnapshot,
  ControlSettingsUpdateRequest,
  INTERACTION_TIMEOUT_MAX_MS,
} from "@claudexor/schema";
import {
  formatAccountOrderSetting,
  formatAccountPolicySettings,
  formatInteractionTimeoutSetting,
  GLOBAL_SETTING_FIELDS,
  HARNESS_SETTING_FIELDS,
  settingPatch,
} from "./settings-command.js";

// Each example must both appear in CLI help and produce the independent
// wire key and value. The schema checks include fields added in the future.
describe("settings coverage sweep", () => {
  it("every global settable field is reachable via a CLI key", () => {
    const tiers = { implement: [[{ harness: "codex", model: "gpt-5.5", effort: "high" }]] };
    const examples = [
      ["routing_goal", "quality", "routingGoal", "quality"],
      ["paid_fallback", "never", "paidFallback", "never"],
      ["quality_tiers", JSON.stringify(tiers), "qualityTiers", tiers],
      ["interaction_timeout_ms", "90000", "interactionTimeoutMs", 90_000],
      ["primary_harness", "codex", "primaryHarness", "codex"],
      ["eligible_harnesses", "claude, codex", "eligibleHarnesses", ["claude", "codex"]],
      ["env_inheritance", "clean", "envInheritance", "clean"],
      ["paid_budget_per_run", "0.25", "paidBudgetPerRun", { kind: "finite", maxUsd: 0.25 }],
      ["auth_preference", "api_key", "authPreference", "api_key"],
    ] as const;
    expect(Object.values(GLOBAL_SETTING_FIELDS).sort()).toEqual(
      Object.keys(ControlSettingsUpdateRequest.shape)
        .filter((k) => k !== "harnesses")
        .sort(),
    );
    expect(Object.fromEntries(examples.map(([key, , field]) => [key, field]))).toEqual(
      GLOBAL_SETTING_FIELDS,
    );
    for (const [key, input, field, value] of examples)
      expect(settingPatch(key, input), key).toStrictEqual({ [field]: value });
  });

  it("every per-harness settable field is reachable via a CLI key", () => {
    const policy = { profileId: "work", role: "reserve", weeklyKeepPercent: 20 };
    const examples = [
      ["claude", "enabled", "false", "enabled", false],
      ["codex", "native_credentials_enabled", "false", "nativeCredentialsEnabled", false],
      ["codex", "default_model", "gpt-5.5", "defaultModel", "gpt-5.5"],
      ["claude", "fallback_model", "none", "fallbackModel", null],
      ["codex", "effort", "high", "effort", "high"],
      ["claude", "max_turns", "12", "maxTurns", 12],
      ["claude", "max_rounds", "none", "maxRounds", null],
      ["claude", "tools_allow", "read, write", "toolsAllow", ["read", "write"]],
      ["claude", "tools_deny", "edit", "toolsDeny", ["edit"]],
      ["codex", "web", "off", "web", "off"],
      ["codex", "auth_preference", "subscription", "authPreference", "subscription"],
      ["codex", "profile_limit_action", "rotate", "profileLimitAction", "rotate"],
      ["codex", "profile_order", "weekly_reset_first", "profileOrder", "weekly_reset_first"],
      ["codex", "account_policy", JSON.stringify(policy), "accountPolicy", policy],
      ["claude", "skip_extra_usage", "true", "skipExtraUsage", true],
      ["codex", "prioritize_expiring_bonus", "false", "prioritizeExpiringBonus", false],
    ] as const;
    expect(Object.values(HARNESS_SETTING_FIELDS).sort()).toEqual(
      Object.keys(ControlHarnessSettingsPatch.shape).sort(),
    );
    expect(Object.fromEntries(examples.map(([, key, , field]) => [key, field]))).toEqual(
      HARNESS_SETTING_FIELDS,
    );
    for (const [id, key, input, field, value] of examples)
      expect(settingPatch(`harness.${id}.${key}`, input), key).toStrictEqual({
        harnesses: { [id]: { [field]: value } },
      });
  });
});

describe("settingPatch", () => {
  it("shows supported switches and turns a single profile back into a complete replacement", () => {
    expect(formatAccountPolicySettings(ControlSettingsSnapshot.parse({}))).toEqual([]);
    const settings = ControlSettingsSnapshot.parse({
      profilePolicySupport: {
        claude: ["role", "skipExtraUsage"],
        codex: ["prioritizeExpiringBonus"],
      },
      harnesses: {
        claude: { skipExtraUsage: true, accountPolicies: { "work.2": { role: "manual" } } },
      },
    });
    const key = "harness.claude.account_policy";
    const manual = { profileId: "work.2", role: "manual", weeklyKeepPercent: 0 };
    expect(formatAccountPolicySettings(settings)).toEqual([
      "harness.claude.skip_extra_usage: true",
      `${key}: ${JSON.stringify(manual)}`,
      "harness.codex.prioritize_expiring_bonus: false",
    ]);
    const clear = { ...manual, role: "auto" };
    expect(settingPatch(key, JSON.stringify(clear))).toStrictEqual({
      harnesses: { claude: { accountPolicy: clear } },
    });
    for (const accountPolicy of [
      { profileId: "work.2", role: "auto" },
      { profileId: "work.2", weeklyKeepPercent: 20 },
    ])
      expect(settingPatch(key, JSON.stringify(accountPolicy))).toStrictEqual({
        harnesses: { claude: { accountPolicy } },
      });
    expect(() => settingPatch(key, '{"profileId":"work"}')).toThrow();
    expect(() => settingPatch(key, "none")).toThrow(/JSON/);
    expect(() => settingPatch(key, '{"role":"manual"}')).toThrow();
    expect(() => settingPatch("harness.claude.skip_extra_usage", "on")).toThrow(/true or false/);
  });

  it("sets or disables the interactive-answer timeout without a magic number", () => {
    expect(settingPatch("interaction_timeout_ms", "60000")).toEqual({
      interactionTimeoutMs: 60_000,
    });
    expect(settingPatch("interaction_timeout_ms", "disabled")).toEqual({
      interactionTimeoutMs: null,
    });
    expect(formatInteractionTimeoutSetting(null)).toBe("disabled");
    expect(formatInteractionTimeoutSetting(60_000)).toBe("60000");
    expect(settingPatch("interaction_timeout_ms", String(INTERACTION_TIMEOUT_MAX_MS))).toEqual({
      interactionTimeoutMs: INTERACTION_TIMEOUT_MAX_MS,
    });
    expect(() => settingPatch("interaction_timeout_ms", "8640000000000000")).toThrow();
  });

  it("refuses the retired Active-account key loudly (F1: Active removed)", () => {
    // active_profile_id no longer exists — enabling/disabling profiles is the
    // only routing control, and explicit selection is a per-run --profile pin.
    expect(() => settingPatch("harness.claude.active_profile_id", "work")).toThrow(
      /unknown setting/,
    );
  });

  it("refuses an unknown key loudly", () => {
    expect(() => settingPatch("nonsense_key", "x")).toThrow(/unknown setting/);
  });

  it("refuses a bad typed value loudly (enabled must be boolean-like)", () => {
    expect(() => settingPatch("harness.claude.enabled", "maybe")).toThrow(/true or false/);
  });

  it("refuses an out-of-enum value loudly (web policy)", () => {
    expect(() => settingPatch("harness.claude.web", "bogus")).toThrow();
  });
});

describe("formatAccountOrderSetting", () => {
  it("names a stored account order that has no effect on its harness (INV-135)", () => {
    const weekly = { profileOrder: "weekly_reset_first" };
    const harnesses = { codex: weekly, cursor: weekly, claude: { profileOrder: "default" } };
    const settings = ControlSettingsSnapshot.parse({
      harnesses: { ...harnesses, grok: {} },
      profileOrders: { claude: ["default", "weekly_reset_first"], codex: ["weekly_reset_first"] },
    });
    const shown = (id: string) => formatAccountOrderSetting(settings, id);
    expect(shown("codex")).toBe("weekly_reset_first");
    expect(shown("claude")).toBe("default");
    expect(shown("cursor")).toBe(
      "weekly_reset_first (stored, not in effect: this harness reports no weekly usage)",
    );
    // An engine without the setting says neither what is stored nor what applies.
    expect(shown("grok")).toBe("(not disclosed by this engine)");
  });
});
