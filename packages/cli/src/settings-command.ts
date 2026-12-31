/** `claudexor settings` is a thin projection of the daemon-owned /v2/settings surface. */
import {
  ControlSettingsSnapshot,
  ControlSettingsUpdateRequest,
  type ControlSettingsUpdateRequest as SettingsPatch,
} from "@claudexor/schema";
import type { ParsedArgs } from "./args.js";
import { print, printJson, printUsageError } from "./cli-io.js";
import { controlProblemError, renderCliFailure, usageError } from "./cli-error.js";
import { ensureDaemon } from "./daemon-run.js";
import { controlApiFetch, type ControlApiAddress } from "./live.js";

/**
 * CLI global setting key -> the ControlSettingsUpdateRequest field it writes.
 * The settings-coverage sweep test asserts every settable global field the
 * daemon honors is reachable here — a NEW schema field with no CLI key FAILS
 * the test (self-enforcing), so the surface can never silently lag the daemon.
 */
export const GLOBAL_SETTING_FIELDS = {
  routing_goal: "routingGoal",
  paid_fallback: "paidFallback",
  quality_tiers: "qualityTiers",
  interaction_timeout_ms: "interactionTimeoutMs",
  primary_harness: "primaryHarness",
  eligible_harnesses: "eligibleHarnesses",
  env_inheritance: "envInheritance",
  paid_budget_per_run: "paidBudgetPerRun",
  auth_preference: "authPreference",
} as const;

/**
 * CLI harness.<id>.<field> -> the ControlHarnessSettingsPatch field it writes.
 * Same self-enforcing contract as the global map.
 */
export const HARNESS_SETTING_FIELDS = {
  enabled: "enabled",
  native_credentials_enabled: "nativeCredentialsEnabled",
  default_model: "defaultModel",
  fallback_model: "fallbackModel",
  effort: "effort",
  max_turns: "maxTurns",
  max_rounds: "maxRounds",
  tools_allow: "toolsAllow",
  tools_deny: "toolsDeny",
  web: "web",
  auth_preference: "authPreference",
  profile_limit_action: "profileLimitAction",
  profile_order: "profileOrder",
  account_policy: "accountPolicy",
  prioritize_expiring_bonus: "prioritizeExpiringBonus",
  skip_extra_usage: "skipExtraUsage",
} as const;

const HARNESS_KEY_RE = new RegExp(
  `^harness\\.([^.]+)\\.(${Object.keys(HARNESS_SETTING_FIELDS).join("|")})$`,
);

const USAGE =
  "usage: claudexor settings set <key> <value>\n" +
  `  global keys: ${Object.keys(GLOBAL_SETTING_FIELDS).join(", ")}\n` +
  "  interaction_timeout_ms: positive milliseconds or disabled\n" +
  `  harness keys: harness.<id>.{${Object.keys(HARNESS_SETTING_FIELDS).join(",")}}\n` +
  '  account_policy updates role, weeklyKeepPercent or both, e.g. \'{"profileId":"work","role":"reserve"}\'\n' +
  '  Use "auto" to clear the role and 0 to clear the reserve. Include any margin in weeklyKeepPercent.';

export async function settingsCommand(args: ParsedArgs, json: boolean): Promise<number> {
  const sub = args._[1] ?? "show";
  if (sub !== "show" && sub !== "set")
    return printUsageError(json, "usage: claudexor settings show|set");
  const key = args._[2];
  const value = args._[3];
  if (sub === "set" && (!key || value === undefined)) return printUsageError(json, USAGE);
  try {
    // Validate caller-owned input before daemon bootstrap. A bad key/value is a
    // usage failure even when the engine is offline; starting the daemon cannot
    // make malformed input valid.
    const patch = sub === "set" ? settingPatch(key as string, value as string) : undefined;
    const { addr } = await ensureDaemon();
    if (sub === "show") {
      const snapshot = await settingsRequest(addr, "GET");
      if (json) printJson(snapshot);
      else printSettings(snapshot);
      return 0;
    }
    const snapshot = await settingsRequest(addr, "POST", patch);
    if (json) printJson(snapshot);
    else {
      print(`updated ${key}`);
      // A model its truth source could not verify (an advisory miss, or an
      // unreadable catalog under decision A): say so once.
      for (const note of snapshot.notes) print(`note: ${note}`);
    }
    return 0;
  } catch (error) {
    return renderCliFailure(json, error, { messagePrefix: "claudexor settings:" });
  }
}

async function settingsRequest(
  addr: ControlApiAddress,
  method: "GET" | "POST",
  body?: SettingsPatch,
) {
  const response = await controlApiFetch(addr, "/settings", {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let value: unknown = {};
  try {
    value = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`settings endpoint returned invalid JSON (HTTP ${response.status})`);
  }
  if (!response.ok) {
    throw controlProblemError(
      response.status,
      value,
      `settings request failed (HTTP ${response.status})`,
    );
  }
  return ControlSettingsSnapshot.parse(value);
}

/** Parse one harness.<id>.<field> value into a ControlHarnessSettingsPatch
 * partial. Enum/model values pass through to zod validation; typed fields
 * (boolean/number/array) convert first. `none` clears nullable/list fields. */
function harnessFieldPatch(field: keyof typeof HARNESS_SETTING_FIELDS, value: string): unknown {
  const cleared = value === "none";
  switch (field) {
    case "enabled":
    case "prioritize_expiring_bonus":
    case "skip_extra_usage":
    case "native_credentials_enabled": {
      if (value !== "true" && value !== "false")
        throw usageError(`harness ${field} must be true or false`);
      return { [HARNESS_SETTING_FIELDS[field]]: value === "true" };
    }
    case "account_policy":
      try {
        return { accountPolicy: JSON.parse(value) };
      } catch {
        throw usageError(
          "account_policy expects a JSON object with profileId and at least one of role or weeklyKeepPercent",
        );
      }
    case "default_model":
      return { defaultModel: cleared ? null : value };
    case "fallback_model":
      return { fallbackModel: cleared ? null : value };
    case "effort":
      return { effort: cleared ? null : value };
    case "max_turns":
    case "max_rounds": {
      const patchKey = field === "max_turns" ? "maxTurns" : "maxRounds";
      if (cleared) return { [patchKey]: null };
      const n = Number(value.trim());
      if (!Number.isInteger(n) || n <= 0)
        throw usageError(`harness ${field} must be a positive integer or none`);
      return { [patchKey]: n };
    }
    case "tools_allow":
    case "tools_deny": {
      const patchKey = field === "tools_allow" ? "toolsAllow" : "toolsDeny";
      const list = cleared
        ? []
        : value
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean);
      return { [patchKey]: list };
    }
    case "web":
      return { web: value };
    case "auth_preference":
      return { authPreference: value };
    case "profile_limit_action":
      return { profileLimitAction: value };
    case "profile_order":
      return { profileOrder: value };
  }
}

export function settingPatch(key: string, value: string): SettingsPatch {
  if (key === "default_model") {
    throw usageError(
      "the global default_model setting was removed (model choice is harness-scoped, INV-103); use `claudexor settings set harness.<id>.default_model <model>`",
    );
  }
  const harness = HARNESS_KEY_RE.exec(key);
  if (harness) {
    const id = harness[1] as string;
    const field = harness[2] as keyof typeof HARNESS_SETTING_FIELDS;
    return ControlSettingsUpdateRequest.parse({
      harnesses: { [id]: harnessFieldPatch(field, value) },
    });
  }
  if (key === "default_portfolio") {
    throw usageError("default_portfolio was removed in v2; use routing_goal");
  }
  if (key === "routing_goal") return ControlSettingsUpdateRequest.parse({ routingGoal: value });
  if (key === "paid_fallback") return ControlSettingsUpdateRequest.parse({ paidFallback: value });
  if (key === "auth_preference")
    return ControlSettingsUpdateRequest.parse({ authPreference: value });
  if (key === "quality_tiers") {
    let qualityTiers: unknown;
    try {
      qualityTiers = JSON.parse(value);
    } catch {
      throw usageError("quality_tiers must be a JSON object of per-intent ordered tiers");
    }
    return ControlSettingsUpdateRequest.parse({ qualityTiers });
  }
  if (key === "primary_harness")
    return ControlSettingsUpdateRequest.parse({ primaryHarness: value === "none" ? null : value });
  if (key === "eligible_harnesses") {
    const eligibleHarnesses =
      value === "none"
        ? []
        : value
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean);
    return ControlSettingsUpdateRequest.parse({ eligibleHarnesses });
  }
  if (key === "env_inheritance")
    return ControlSettingsUpdateRequest.parse({ envInheritance: value });
  if (key === "paid_budget_per_run") {
    if (value === "unlimited")
      return ControlSettingsUpdateRequest.parse({ paidBudgetPerRun: { kind: "unlimited" } });
    const maxUsd = Number(value.trim());
    if (!Number.isFinite(maxUsd) || maxUsd < 0 || value.trim() === "")
      throw usageError(`${key} must be a non-negative number or unlimited`);
    return ControlSettingsUpdateRequest.parse({
      paidBudgetPerRun: { kind: "finite", maxUsd },
    });
  }
  if (key === "interaction_timeout_ms") {
    if (value.trim() === "disabled") {
      return ControlSettingsUpdateRequest.parse({ interactionTimeoutMs: null });
    }
    const interactionTimeoutMs = Number(value.trim());
    return ControlSettingsUpdateRequest.parse({ interactionTimeoutMs });
  }
  throw usageError(`unknown setting: ${key}`);
}

function printSettings(settings: ReturnType<typeof ControlSettingsSnapshot.parse>): void {
  print(`sources: ${settings.sources.length ? settings.sources.join(", ") : "(defaults)"}`);
  print(`routing.goal: ${settings.routing.goal}`);
  print(`routing.paid_fallback: ${settings.routing.paidFallback}`);
  print(`routing.primary_harness: ${settings.routing.primaryHarness ?? "(none)"}`);
  print(
    `routing.eligible_harnesses: ${settings.routing.eligibleHarnesses.length ? settings.routing.eligibleHarnesses.join(", ") : "(auto)"}`,
  );
  print(`routing.env_inheritance: ${settings.routing.envInheritance}`);
  print(`routing.auth_preference: ${settings.routing.authPreference}`);
  print(
    `budget.paid_budget_per_run: ${settings.budget.paidBudgetPerRun.kind === "unlimited" ? "unlimited" : settings.budget.paidBudgetPerRun.maxUsd}`,
  );
  print(
    `interaction_timeout_ms: ${formatInteractionTimeoutSetting(settings.interactionTimeoutMs)}`,
  );
  print(`runtime.reviewer_timeout_ms: ${settings.runtime.reviewerTimeoutMs}`);
  const concurrency = settings.runtime.concurrency;
  if (concurrency) {
    print(
      `runtime.concurrency.configured: global=${concurrency.configured.maxConcurrent} non_model=${concurrency.configured.maxConcurrentNonModelJobs ?? "unknown"} model=${concurrency.configured.maxConcurrentModelOperations ?? "unknown"} candidates=${concurrency.configured.maxParallelCandidates} deep_scan=${concurrency.configured.maxDeepScanWidth} council=${concurrency.configured.maxCouncilMembers}`,
    );
    print(
      `runtime.concurrency.effective: global=${concurrency.effective.maxConcurrent} non_model=${concurrency.effective.maxConcurrentNonModelJobs ?? "unknown"} model=${concurrency.effective.maxConcurrentModelOperations ?? "unknown"} candidates=${concurrency.effective.maxParallelCandidates} deep_scan=${concurrency.effective.maxDeepScanWidth} council=${concurrency.effective.maxCouncilMembers} restart_required=${concurrency.restartRequired}`,
    );
    print(
      `runtime.concurrency.configured_sources: ${concurrency.configured.sources ? JSON.stringify(concurrency.configured.sources) : "unknown"}`,
    );
    print(
      `runtime.concurrency.effective_sources: ${concurrency.effective.sources ? JSON.stringify(concurrency.effective.sources) : "unknown"}`,
    );
  } else {
    print("runtime.concurrency: unknown (not disclosed by this engine)");
  }
  print(`runtime.transient_retry.max_retries: ${settings.runtime.transientRetry.maxRetries}`);
  print(
    `runtime.transient_retry.initial_delay_ms: ${settings.runtime.transientRetry.initialDelayMs}`,
  );
  print(`runtime.transient_retry.max_delay_ms: ${settings.runtime.transientRetry.maxDelayMs}`);
  for (const line of formatAccountPolicySettings(settings)) print(line);
  const harnesses = Object.entries(settings.harnesses);
  if (harnesses.length === 0) return;
  print("harnesses:");
  for (const [id, harness] of harnesses) {
    print(
      `  ${id}: enabled=${harness.enabled} cli_login=${harness.nativeCredentialsEnabled ? "on" : "off"} model=${harness.defaultModel ?? "(native)"} fallback=${harness.fallbackModel ?? "(none)"} effort=${harness.effort ?? "(native)"} web=${harness.web} max_turns=${harness.maxTurns ?? "(none)"} max_rounds=${harness.maxRounds ?? "(default)"} auth=${harness.authPreference} limit_action=${harness.profileLimitAction} order=${formatAccountOrderSetting(settings, id)}`,
    );
  }
}

/** Show only controls the engine supports. Each account value can be passed
 * straight back to settings set, including ids containing dots. */
export function formatAccountPolicySettings({
  harnesses,
  profilePolicySupport,
}: Pick<ControlSettingsSnapshot, "harnesses" | "profilePolicySupport">): string[] {
  const lines: string[] = [];
  for (const [id, controls] of Object.entries(profilePolicySupport ?? {})) {
    const settings = harnesses[id];
    if (controls.includes("prioritizeExpiringBonus"))
      lines.push(
        `harness.${id}.prioritize_expiring_bonus: ${settings?.prioritizeExpiringBonus ?? false}`,
      );
    if (controls.includes("skipExtraUsage"))
      lines.push(`harness.${id}.skip_extra_usage: ${settings?.skipExtraUsage ?? false}`);
    for (const [profileId, rule] of Object.entries(settings?.accountPolicies ?? {})) {
      const value = {
        profileId,
        role: rule.role ?? "auto",
        weeklyKeepPercent: rule.weeklyKeepPercent ?? 0,
      };
      lines.push(`harness.${id}.account_policy: ${JSON.stringify(value)}`);
    }
  }
  return lines;
}

/** The stored account order. A value written into the file by hand can sit on a
 * harness that has none to apply (INV-135): it stays visible, named as such. */
export function formatAccountOrderSetting(
  { harnesses, profileOrders }: Pick<ControlSettingsSnapshot, "harnesses" | "profileOrders">,
  id: string,
): string {
  const order = harnesses[id]?.profileOrder;
  if (!order) return "(not disclosed by this engine)";
  if (order === "default" || !profileOrders || profileOrders[id]?.includes(order)) return order;
  return `${order} (stored, not in effect: this harness reports no weekly usage)`;
}

export function formatInteractionTimeoutSetting(value: number | null): string {
  return value === null ? "disabled" : String(value);
}
