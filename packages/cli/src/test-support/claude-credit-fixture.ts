import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { globalConfigDir, loadConfig, updateGlobalConfig } from "@claudexor/config";
import { createAccountEvidence, QuotaRegistry, type QuotaRefreshCycle } from "@claudexor/daemon";
import { CredentialProfile, GlobalConfig, type ControlAccountCredit } from "@claudexor/schema";
import { noProjectRepoRoot } from "@claudexor/util";
import {
  accountCreditsControlServices,
  codexCreditBindings,
  creditForProfile,
} from "../credit-admission.js";
import { refreshClaudeOauthUsageQuota } from "../claude-oauth-usage.js";
import { memoryEventLedger } from "./memory-event-ledger.js";

export const client = "synthetic";
export const model = "claude-sonnet-5-5";
export const target = (profile_id: string) => ({ harness: "claude", profile_id });
export const fableWeek = (at: number, percent = 100, offset = 3600000) => ({
  kind: "weekly_scoped",
  scope: { model: { display_name: "Fable" } },
  percent,
  resets_at: new Date(at + offset).toISOString(),
});
export const approval = (row: ControlAccountCredit) => ({ client, revisions: [row.revision!] });
export const patch = (row: ControlAccountCredit, enabled: boolean) => ({
  client,
  harnessId: "claude",
  profileId: row.profileId,
  payerId: row.payerId!,
  revision: row.revision!,
  enabled,
});

export function claudeCreditFixture(ids = ["a", "b"], accounts = createAccountEvidence()) {
  const root = mkdtempSync(join(globalConfigDir(), "claude-credits-"));
  process.env.CLAUDEXOR_CONFIG_DIR = root;
  const profiles = ids.map((id) =>
    CredentialProfile.parse({
      profile_id: id,
      harness_id: "claude",
      credential_kind: "config_dir_login",
      display_name: id,
      isolation_locator: join(root, "profiles", id),
      created_at: "2026-01-01T00:00:00Z",
    }),
  );
  const config = () => loadConfig(noProjectRepoRoot()).global;
  const change = (update: (cfg: GlobalConfig) => void) =>
    updateGlobalConfig((cfg) => {
      update(cfg);
      return GlobalConfig.parse(cfg);
    });
  const policy = (settings: object) =>
    change((cfg) => {
      cfg.harnesses.claude = GlobalConfig.parse({
        credential_profiles: cfg.credential_profiles,
        harnesses: { claude: { profile_policy: settings } },
      }).harnesses.claude!;
    });
  change((cfg) => {
    cfg.credential_profiles = profiles;
  });
  const writeLogin = (
    id: string,
    accountUuid = "fictional-user-" + id,
    organizationUuid = "fictional-org-" + id,
  ) => {
    const locator = profiles.find((p) => p.profile_id === id)!.isolation_locator!;
    mkdirSync(locator, { recursive: true });
    writeFileSync(
      join(locator, ".claude.json"),
      JSON.stringify({
        oauthAccount: {
          accountUuid,
          organizationUuid,
          emailAddress: "not-the-payer@example.invalid",
        },
      }),
    );
  };
  for (const id of ids) writeLogin(id);
  const at = Date.now();
  const state = {
    now: at,
    plan: "max" as string | null,
    tokenChanged: false,
    usage: new Map(
      ids.map((id) => [
        id,
        {
          five_hour: { utilization: 100, resets_at: new Date(at + 3600000).toISOString() },
          seven_day: { utilization: 25, resets_at: new Date(at + 86400000).toISOString() },
          extra_usage: { is_enabled: true, monthly_limit: 100, used_credits: 25, utilization: 25 },
        } as Record<string, unknown>,
      ]),
    ),
    prepaid: { amount: 100 } as Record<string, unknown> | null,
    prepaidCalls: [] as string[],
    paced: new Set<string>(),
    absent: new Set<string>(),
    onUsage: undefined as ((id: string) => void) | undefined,
  };
  const now = () => new Date(state.now);
  const poll = (cycle?: QuotaRefreshCycle) =>
    refreshClaudeOauthUsageQuota(
      {
        now,
        readCredential: async (dir) =>
          ids.includes(basename(dir)) && !state.absent.has(basename(dir))
            ? {
                accessToken: basename(dir) + (state.tokenChanged ? "-changed" : ""),
                subscriptionType: state.plan,
                expiresAtMs: state.now + 3600000,
                hasRefreshToken: false,
              }
            : null,
        fetchUsage: async (id) => {
          if (state.paced.has(id))
            throw Object.assign(new Error("paced"), { quotaAbsenceReason: "rate_limited" });
          state.onUsage?.(id);
          return state.usage.get(id);
        },
        fetchPrepaid: async (id, org) => {
          state.prepaidCalls.push(id + ":" + org);
          if (!state.prepaid) throw Object.assign(new Error("unavailable"), { status: 403 });
          return state.prepaid;
        },
      },
      cycle,
    );
  const journal = memoryEventLedger(now().toISOString());
  const build = () =>
    new QuotaRegistry(journal, [{ vendor: "claude", refresh: poll }], now, undefined, undefined, {
      ...codexCreditBindings,
      unusable: accounts.unusable,
    });
  const registry = build();
  const services = accountCreditsControlServices(() => registry);
  const row = async (who = client) => (await services.accountCredits({ client: who })).accounts[0]!;
  const set = async (enabled = true) =>
    (await services.updateAccountCredits(patch(await row(), enabled))).accounts[0]!;
  const read = (
    approved: ControlAccountCredit,
    requested = model,
    pinned = false,
    captured = config(),
  ) =>
    creditForProfile(
      registry,
      approval(approved),
      profiles[0]!,
      requested,
      captured,
      pinned ? "a" : null,
    );
  return {
    root,
    profiles,
    config,
    change,
    policy,
    writeLogin,
    state,
    registry,
    accounts,
    services,
    row,
    set,
    read,
    poll,
    build,
    journal,
    at,
  };
}
