import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountCreditGrantsPath, globalConfigDir, updateGlobalConfig } from "@claudexor/config";
import { codexCreditPayerId, createAccountEvidence, QuotaRegistry } from "@claudexor/daemon";
import {
  codexAccountFingerprint,
  defaultNativeCodexHome,
  parseCodexAccountResources,
  parseCodexRateLimitsResponse,
} from "@claudexor/harness-codex";
import { CredentialProfile, GlobalConfig, type ControlAccountCredit } from "@claudexor/schema";
import {
  accountCreditsControlServices,
  currentCodexCreditPayer,
  retireChangedCodexCreditGrants,
} from "../credit-admission.js";
import { ensureBootstrapProfile } from "../profile-registration.js";
import { memoryEventLedger } from "./memory-event-ledger.js";

export function setup(
  onBinding = retireChangedCodexCreditGrants,
  { bootstrap = false }: { bootstrap?: boolean } = {},
) {
  const root = mkdtempSync(join(globalConfigDir(), "credit-consent-"));
  process.env.CLAUDEXOR_CONFIG_DIR = root; // vitest.setup restores and reaps the enclosing suite sandbox.
  const named = CredentialProfile.parse({
    profile_id: bootstrap ? "codex-default" : "work",
    harness_id: "codex",
    credential_kind: "config_dir_login",
    display_name: "private-test@example.invalid",
    isolation_locator: join(root, "profiles", "codex-work"),
    created_at: "2026-12-01T00:00:00.000Z",
  });
  updateGlobalConfig(() =>
    GlobalConfig.parse({
      credential_profiles: [
        named,
        {
          ...named,
          profile_id: "claude-work",
          harness_id: "claude",
          isolation_locator: join(root, "claude"),
        },
        {
          ...named,
          profile_id: "unsupported",
          harness_id: "cursor",
          isolation_locator: join(root, "cursor"),
        },
      ],
    }),
  );
  const profile = bootstrap ? ensureBootstrapProfile("codex") : named;
  const home = bootstrap ? defaultNativeCodexHome() : named.isolation_locator!;
  const profileId = profile.profile_id;
  mkdirSync(home, { recursive: true });
  const authFile = join(home, "auth.json");
  function writeFixtureIdentity(account = "example-account", principal = "example-person") {
    const claims = {
      "https://api.openai.com/auth": {
        chatgpt_user_id: principal,
        chatgpt_account_id: account,
      },
      email: "private-test@example.invalid",
    };
    const access_token = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.not-a-signature`;
    writeFileSync(
      authFile,
      JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token, account_id: account } }),
    );
    return codexCreditPayerId(codexAccountFingerprint(home)!);
  }
  let payer = writeFixtureIdentity();
  let now = Date.now();
  let overrides: Record<string, unknown> = {};
  let stamp = true;
  let ordinaryUsageAllowed: boolean | null = false;
  const journal = memoryEventLedger(new Date(now).toISOString());
  const accounts = createAccountEvidence();
  const log: string[] = [];
  const refresh = async () => {
    const at = new Date(now);
    const resetsAt = Math.floor(now / 1000) + 3600;
    const codex = {
      limitId: "codex",
      primary: { usedPercent: 100, resetsAt },
      credits: { hasCredits: true, balance: "4.25" },
      spendControlReached: false,
      rateLimitReachedType: "rate_limit_reached",
      ...overrides,
    };
    const result = {
      rateLimits: codex,
      ordinaryUsageAllowed,
      rateLimitsByLimitId: {
        codex,
        image_gen: { primary: { usedPercent: 100, resetsAt } },
      },
    };
    return {
      snapshots: parseCodexRateLimitsResponse(result, at, profileId),
      resources: [parseCodexAccountResources(result, profileId, at)],
      ...(stamp && ordinaryUsageAllowed !== null
        ? {
            codexCreditPayers: [
              {
                profileId,
                payerId: payer,
                observedAt: at.toISOString(),
                ordinaryUsageAllowed,
              },
            ],
          }
        : {}),
    };
  };
  const buildRegistry = () =>
    new QuotaRegistry(journal, [refresh], () => new Date(now), undefined, undefined, {
      onBinding,
      currentPayer: currentCodexCreditPayer,
      log: (line) => log.push(line),
      unusable: accounts.unusable,
    });
  const registry = buildRegistry();
  const services = accountCreditsControlServices(() => registry);
  const read = (client = "claudexor") => services.accountCredits({ client });
  const row = async (client = "claudexor") =>
    (await read(client)).accounts.find((p) => p.profileId === profileId)!;
  const input = (entry: ControlAccountCredit, enabled: boolean, client = "claudexor") => ({
    client,
    harnessId: entry.harnessId,
    profileId: entry.profileId,
    payerId: entry.payerId!,
    revision: entry.revision!,
    enabled,
  });
  const set = async (enabled: boolean) =>
    services.updateAccountCredits(input(await row(), enabled));
  return {
    profile,
    registry,
    authFile,
    configPath: join(root, "config.yaml"),
    grantsPath: accountCreditGrantsPath(),
    read,
    row,
    input,
    set,
    services,
    writeFixtureIdentity,
    accounts,
    journal,
    buildRegistry,
    log,
    usePayer: (id: string) => {
      payer = id;
    },
    omitStamp: () => {
      stamp = false;
    },
    ordinaryUsage: (allowed: boolean | null) => {
      ordinaryUsageAllowed = allowed;
    },
    override: (o: Record<string, unknown>) => {
      overrides = o;
    },
    advance: (ms: number) => {
      now += ms;
    },
    time: () => now,
  };
}
